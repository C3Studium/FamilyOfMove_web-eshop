//! Parametry admin seznamů jako `validateAndTransformQuery` Medusy: `limit`, `offset`,
//! `fields`, `order`, `with_deleted`, filtry routy (rovnost, pole, operátory
//! `$eq/$ne/$in/$nin/$gt/$gte/$lt/$lte/$like/$ilike`) a `q` (každé slovo zvlášť, OR
//! přes `.searchable()` sloupce, `ilike '%slovo%'`). Neznámý parametr = 400 jako Medusa.
//!
//! Také `$and`/`$or` (skupiny filtrů), `$in`/`$nin`/`$re`, zápis s tečkou (`a.b=` = `a[b]=`,
//! qs `allowDots`), řazení přes vztah (`order=countries.name`, `order_sql_ent`) a chyby jako
//! Medusa: operátor u textového filtru = chyba typu, neznámý operátor u data/čísla se zahodí
//! (vnořený `z.object` neznámé klíče tiše zahodí), záporný `limit`/`offset` a neznámý sloupec
//! v `order` = 500. `Unsupported` zbývá jen pro filtry `proxied` (výrobky, objednávky).

use std::collections::BTreeMap;

use sqlx::{postgres::PgArguments, Postgres};

use super::graph::Entity;
use crate::error::ApiError;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ty {
    Text,
    Bool,
    Date,
    Num,
}

#[derive(Clone, Copy, Debug)]
pub enum FKind {
    /// Sloupec kořenové tabulky.
    Col(&'static str, Ty),
    /// Podmínka podotázkou: `{a}` = alias kořene, `$X` = pole hodnot (text[]).
    /// Např. `{a}.id in (select x from t where y = any($X))`.
    Sub(&'static str),
    /// Jen `q` (fulltext podle `Entity::q`).
    Q,
    /// Parametr, který validátor přijme, ale modul ho nepoužije (např. `q` u profilů dopravy).
    Ignore,
    /// Platný parametr, který Rust zatím nepočítá → celý požadavek Meduse.
    Proxy,
    /// Jako `Proxy`, ale jen s hodnotou `true` (`include_descendants_tree`).
    ProxyIfTrue,
    /// Filtr, který validátor přijme, ale modul na něm spadne (Medusa odpoví 500).
    Broken,
}

#[derive(Clone, Copy, Debug)]
pub struct FilterDef {
    pub param: &'static str,
    pub kind: FKind,
}

pub const fn col(param: &'static str, ty: Ty) -> FilterDef {
    FilterDef { param, kind: FKind::Col(param, ty) }
}
pub const fn text(param: &'static str) -> FilterDef {
    col(param, Ty::Text)
}
pub const fn date(param: &'static str) -> FilterDef {
    col(param, Ty::Date)
}
pub const fn boolean(param: &'static str) -> FilterDef {
    col(param, Ty::Bool)
}
pub const fn sub(param: &'static str, sql: &'static str) -> FilterDef {
    FilterDef { param, kind: FKind::Sub(sql) }
}
pub const Q: FilterDef = FilterDef { param: "q", kind: FKind::Q };
pub const fn proxied(param: &'static str) -> FilterDef {
    FilterDef { param, kind: FKind::Proxy }
}
/// Filtr, na kterém Medusa spadne (500 „unknown error“) — např. `status` u reklamací.
pub const fn broken(param: &'static str) -> FilterDef {
    FilterDef { param, kind: FKind::Broken }
}
pub const fn proxied_if_true(param: &'static str) -> FilterDef {
    FilterDef { param, kind: FKind::ProxyIfTrue }
}
/// `q`, které Medusa přijme a nepoužije (modul nemá `.searchable()` / ho nepředá).
pub const Q_IGNORED: FilterDef = FilterDef { param: "q", kind: FKind::Ignore };

/// Prohledávané vztahy (`.searchable()` na vztahu v modelu Medusy): jejich
/// prohledávané sloupce se přidají do OR pro každé slovo.
fn q_relations(entity: &str) -> &'static [&'static str] {
    match entity {
        "reservation_item" => &["inventory_item"],
        "product" => &["variants"],
        "product_variant" => &["product"],
        "stock_location" => &["address"],
        "order" => &["billing_address", "shipping_address"],
        _ => &[],
    }
}

/// OR podmínky jednoho slova přes sloupce entity a její prohledávané vztahy.
fn q_ors(ent: &Entity, alias: &str, pat: &str, depth: usize) -> Vec<String> {
    let mut ors: Vec<String> = ent.q.iter().map(|c| format!("cast({alias}.{c} as text) ilike {pat}")).collect();
    if depth > 0 {
        return ors;
    }
    for name in q_relations(ent.name) {
        let Some(rel) = ent.rels.iter().find(|r| r.name == *name) else { continue };
        let target = super::graph::entity(rel.target);
        let r = format!("{alias}_{name}");
        let inner = q_ors(target, &r, pat, depth + 1);
        if inner.is_empty() {
            continue;
        }
        let alive = if target.soft { format!(" and {r}.deleted_at is null") } else { String::new() };
        let join = match rel.kind {
            super::graph::Kind::BelongsTo { fk } | super::graph::Kind::Ref { fk, .. } => format!("{r}.{} = {alias}.{fk}", target.pk),
            super::graph::Kind::HasMany { fk } | super::graph::Kind::HasOne { fk } => format!("{r}.{fk} = {alias}.{}", ent.pk),
            _ => continue,
        };
        ors.push(format!("exists (select 1 from \"{}\" {r} where {join}{alive} and ({}))", target.table, inner.join(" or ")));
    }
    ors
}

/// Jeden parametr: hodnoty bez operátoru (`x=a`, `x[]=a`) a s operátorem (`x[$gte]=…`).
#[derive(Debug, Default, Clone)]
pub struct Param {
    pub plain: Vec<String>,
    /// Zapsané jako pole (`x[]=`, `x[0]=`) i když je jedna hodnota.
    pub array: bool,
    pub ops: Vec<(String, String)>,
}

#[derive(Debug, Default)]
pub struct Parsed {
    pub limit: Option<i64>,
    pub offset: i64,
    pub fields: Option<String>,
    pub order: Option<String>,
    pub with_deleted: bool,
    pub params: BTreeMap<String, Param>,
    /// Pořadí parametrů, jak přišly (kvůli pořadí v chybě).
    pub seen: Vec<String>,
    /// Skupiny `$and`/`$or`: (je `$or`, prvky — každý vlastní parametry).
    pub groups: Vec<(bool, Vec<Vec<(String, String)>>)>,
}

/// 500 jako Medusa u chyby databáze (`An unknown error occurred.`).
pub fn server_error(why: &str) -> QueryError {
    QueryError::Api(ApiError::Other(anyhow::anyhow!("{why}")))
}

/// Chyba zodu u textového filtru, kterému přišel objekt (`x[$op]=`).
fn object_for_text(param: &str) -> QueryError {
    ApiError::Invalid(format!("Invalid request: Expected type: 'string, array' for field '{param}', got: '[object Object]'")).into()
}

pub enum QueryError {
    Api(ApiError),
    /// Platný požadavek, který Rust zatím neumí → Medusa.
    Unsupported,
}

impl From<ApiError> for QueryError {
    fn from(e: ApiError) -> Self {
        QueryError::Api(e)
    }
}

fn number(field: &str, v: &str) -> Result<i64, ApiError> {
    v.trim()
        .parse::<f64>()
        .ok()
        .filter(|n| n.fract() == 0.0)
        .map(|n| n as i64)
        .ok_or_else(|| ApiError::Invalid(format!("Invalid request: Expected type: 'number' for field '{field}', got: '{v}'")))
}

/// Klíč z URL po qs: `a.b[c]` = `a[b][c]` (`allowDots`). Vrací (základ, zbytek se závorkami).
fn split_key(k: &str) -> (String, Option<String>) {
    let (head, tail) = match k.find('[') {
        Some(i) => (&k[..i], &k[i..]),
        None => (k, ""),
    };
    let mut parts = head.split('.');
    let base = parts.next().unwrap_or("").to_string();
    let mut rest: String = parts.map(|s| format!("[{s}]")).collect();
    rest.push_str(tail);
    (base, (!rest.is_empty()).then_some(rest))
}

/// Rozebere dvojice z URL. `allowed` = jména filtrů routy (bez společných).
pub fn parse(raw: &[(String, String)], allowed: &[FilterDef], extra: &[&str]) -> Result<Parsed, QueryError> {
    let mut p = Parsed::default();
    let mut unknown: Vec<String> = Vec::new();
    for (k, v) in raw {
        let (base, rest) = split_key(k);
        let rest = rest.as_deref();
        match base.as_str() {
            "limit" => p.limit = Some(number("limit", v)?),
            "offset" => p.offset = number("offset", v)?,
            "fields" => p.fields = Some(v.clone()),
            "order" => p.order = Some(v.clone()),
            "with_deleted" => p.with_deleted = v == "true",
            // `$or[0][name]=x` — prvek skupiny s vlastními parametry (`name`, `name[$ilike]`…).
            "$and" | "$or" => {
                let is_or = base == "$or";
                let inner = rest.unwrap_or("").trim_start_matches('[');
                let Some((idx, after)) = inner.split_once(']') else { continue };
                let Ok(i) = idx.parse::<usize>() else { continue };
                let key = after.trim_start_matches('[');
                let key = match key.split_once(']') {
                    Some((name, more)) => format!("{name}{more}"),
                    None => continue,
                };
                let gi = match p.groups.iter().position(|(o, _)| *o == is_or) {
                    Some(g) => g,
                    None => {
                        p.groups.push((is_or, Vec::new()));
                        p.groups.len() - 1
                    }
                };
                let items = &mut p.groups[gi].1;
                while items.len() <= i.min(100) {
                    items.push(Vec::new());
                }
                if i <= 100 {
                    items[i].push((key, v.clone()));
                }
            }
            b if allowed.iter().any(|f| f.param == b) || extra.contains(&b) => {
                if !p.seen.iter().any(|s| s == b) {
                    p.seen.push(b.to_string());
                }
                let e = p.params.entry(b.to_string()).or_default();
                match rest {
                    None => e.plain.push(v.clone()),
                    Some(r) => {
                        let inner: Vec<&str> = r.trim_start_matches('[').trim_end_matches(']').split("][").collect();
                        match inner.first().copied() {
                            Some("") => {
                                e.array = true;
                                e.plain.push(v.clone())
                            }
                            Some(i) if i.chars().all(|c| c.is_ascii_digit()) => {
                                e.array = true;
                                e.plain.push(v.clone())
                            }
                            Some(op) => e.ops.push((op.to_string(), v.clone())),
                            None => e.plain.push(v.clone()),
                        }
                    }
                }
            }
            // Validátor výrobků neznámé parametry propustí a modul je zahodí.
            _ if extra.contains(&"*") => {}
            b => {
                if !unknown.iter().any(|u| u == b) {
                    unknown.push(b.to_string())
                }
            }
        }
    }
    if !unknown.is_empty() {
        let list = unknown.iter().map(|u| format!("'{u}'")).collect::<Vec<_>>().join(", ");
        return Err(ApiError::Invalid(format!("Invalid request: Unrecognized fields: {list}")).into());
    }
    if p.offset < 0 || p.limit.is_some_and(|l| l < 0) {
        // MikroORM pošle záporný LIMIT/OFFSET a Postgres ho odmítne → 500.
        return Err(server_error("záporný limit / offset"));
    }
    Ok(p)
}

/// Sestavená podmínka WHERE s parametry v pořadí `$1..`.
pub struct Where {
    pub sql: String,
    pub binds: Vec<Bind>,
}

#[derive(Clone, Debug)]
pub enum Bind {
    S(String),
    V(Vec<String>),
}

impl Where {
    pub fn new(ent: &Entity, alias: &str, with_deleted: bool) -> Self {
        let sql = if ent.soft && !with_deleted { format!("{alias}.deleted_at is null") } else { "true".into() };
        Where { sql, binds: Vec::new() }
    }

    pub fn bind_str(&mut self, v: String) -> String {
        self.binds.push(Bind::S(v));
        format!("${}", self.binds.len())
    }
    pub fn bind_vec(&mut self, v: Vec<String>) -> String {
        self.binds.push(Bind::V(v));
        format!("${}", self.binds.len())
    }
    pub fn and(&mut self, cond: String) {
        self.sql.push_str(" and ");
        self.sql.push_str(&cond);
    }

    /// Dotaz se všemi parametry podmínky.
    pub fn query<'q>(&'q self, sql: &'q str) -> sqlx::query::Query<'q, Postgres, PgArguments> {
        let mut q = sqlx::query(sql);
        for b in &self.binds {
            q = match b {
                Bind::S(s) => q.bind(s),
                Bind::V(v) => q.bind(v),
            };
        }
        q
    }

}

fn cast(ty: Ty) -> &'static str {
    match ty {
        Ty::Text => "",
        Ty::Bool => "::boolean",
        Ty::Date => "::timestamptz",
        Ty::Num => "::numeric",
    }
}

fn col_expr(alias: &str, col: &str, ty: Ty) -> String {
    match ty {
        Ty::Text => format!("{alias}.{col}::text"),
        _ => format!("{alias}.{col}"),
    }
}

/// Bool v dotazu jako zod `booleanString`: `true`/`false` (jinak chyba validace).
fn bool_value(param: &str, v: &str) -> Result<String, QueryError> {
    match v {
        "true" | "false" => Ok(v.to_string()),
        _ => Err(ApiError::Invalid(format!("Invalid request: Expected type: 'boolean' for field '{param}', got: '{v}'")).into()),
    }
}

/// Přidá filtry routy do podmínky (i skupiny `$and`/`$or`).
pub fn apply(w: &mut Where, ent: &Entity, alias: &str, p: &Parsed, defs: &[FilterDef]) -> Result<(), QueryError> {
    apply_params(w, ent, alias, p, defs)?;
    for (is_or, items) in &p.groups {
        let mut parts: Vec<String> = Vec::new();
        for item in items {
            // Prvek skupiny = schéma filtrů bez `.strict()` (neznámé klíče se zahodí).
            let sub = parse(item, defs, &["*"])?;
            let mut sw = Where { sql: "true".into(), binds: std::mem::take(&mut w.binds) };
            let r = apply(&mut sw, ent, alias, &sub, defs);
            w.binds = sw.binds;
            r?;
            parts.push(format!("({})", sw.sql));
        }
        if parts.is_empty() {
            continue;
        }
        w.and(format!("({})", parts.join(if *is_or { " or " } else { " and " })));
    }
    Ok(())
}

fn apply_params(w: &mut Where, ent: &Entity, alias: &str, p: &Parsed, defs: &[FilterDef]) -> Result<(), QueryError> {
    for def in defs {
        let Some(param) = p.params.get(def.param) else { continue };
        match def.kind {
            FKind::Q => {
                if !param.ops.is_empty() {
                    return Err(ApiError::Invalid("Invalid request: Expected type: 'string' for field 'q', got: '[object Object]'".into()).into());
                }
                let Some(q) = param.plain.first() else { continue };
                // Workflow (`WorkflowsModuleService.prepareFilters`): celý `q` (ne po slovech) jako
                // `ilike %q%` nad transaction_id / workflow_id / state / execution.runId.
                if ent.table == "workflow_execution" {
                    if !q.is_empty() {
                        let b = w.bind_str(format!("%{q}%"));
                        w.and(format!("({alias}.transaction_id ilike {b} or {alias}.workflow_id ilike {b} or {alias}.state::text ilike {b} or {alias}.execution->>'runId' ilike {b})"));
                    }
                    continue;
                }
                for token in q.split_whitespace() {
                    let ors = {
                        let pat = format!("%{token}%");
                        let n = w.binds.len() + 1;
                        let ors = q_ors(ent, alias, &format!("${n}"), 0);
                        if !ors.is_empty() {
                            w.bind_str(pat);
                        }
                        ors
                    };
                    // Entita bez prohledávaných sloupců: `q` modul nepoužije.
                    if ors.is_empty() {
                        continue;
                    }
                    w.and(format!("({})", ors.join(" or ")));
                }
            }
            FKind::Col(col, ty) => {
                // Textový filtr je `string | string[]` — objekt s operátorem validátor odmítne
                // (naměřeno: `name[$in][]=x` u regionů = 400).
                if ty == Ty::Text && !param.ops.is_empty() {
                    return Err(object_for_text(def.param));
                }
                let expr = col_expr(alias, col, ty);
                if !param.plain.is_empty() {
                    let vals: Vec<String> = if ty == Ty::Bool {
                        if param.plain.len() > 1 || param.array {
                            // `booleanString()` nebere pole.
                            let got = param.plain.join(",");
                            return Err(ApiError::Invalid(format!("Invalid request: Expected type: 'boolean, string' for field '{}', got: '{got}'", def.param)).into());
                        }
                        param.plain.iter().map(|v| bool_value(def.param, v)).collect::<Result<_, _>>()?
                    } else {
                        param.plain.clone()
                    };
                    if vals.len() == 1 && !param.array {
                        if vals[0] == "null" && ty == Ty::Text {
                            w.and(format!("{alias}.{col} is null"));
                        } else {
                            let b = w.bind_str(vals[0].clone());
                            w.and(format!("{expr} = {b}{}", cast(ty)));
                        }
                    } else {
                        let b = w.bind_vec(vals);
                        w.and(format!("{expr} = any({b}{})", array_cast(ty)));
                    }
                }
                let ins: Vec<String> = param.ops.iter().filter(|(o, _)| o == "$in").map(|(_, v)| v.clone()).collect();
                let nins: Vec<String> = param.ops.iter().filter(|(o, _)| o == "$nin").map(|(_, v)| v.clone()).collect();
                if !ins.is_empty() {
                    let b = w.bind_vec(ins);
                    w.and(format!("{expr} = any({b}{})", array_cast(ty)));
                }
                if !nins.is_empty() {
                    let b = w.bind_vec(nins);
                    w.and(format!("not ({expr} = any({b}{}))", array_cast(ty)));
                }
                for (op, v) in &param.ops {
                    let sql_op = match op.as_str() {
                        "$in" | "$nin" => continue,
                        "$eq" => "=",
                        "$ne" => "<>",
                        "$gt" => ">",
                        "$gte" => ">=",
                        "$lt" => "<",
                        "$lte" => "<=",
                        "$like" => "like",
                        "$ilike" => "ilike",
                        "$re" => "~",
                        "$contains" => return Err(ApiError::Invalid(format!("Invalid request: operator '$contains' is not supported for field '{}'", def.param)).into()),
                        // `createOperatorMap` je `z.object` bez `.strict()` — neznámý operátor zmizí.
                        _ => continue,
                    };
                    let b = w.bind_str(v.clone());
                    let textual = matches!(sql_op, "like" | "ilike" | "~");
                    let rhs = if textual { b } else { format!("{b}{}", cast(ty)) };
                    let lhs = if textual { format!("{alias}.{col}::text") } else { expr.clone() };
                    w.and(format!("{lhs} {sql_op} {rhs}"));
                }
            }
            FKind::Ignore => {}
            FKind::Proxy => return Err(QueryError::Unsupported),
            FKind::Broken => return Err(server_error("filtr, na kterém modul Medusy spadne")),
            FKind::ProxyIfTrue => {
                if param.plain.iter().any(|v| v == "true") || !param.ops.is_empty() {
                    return Err(QueryError::Unsupported);
                }
                for v in &param.plain {
                    bool_value(def.param, v)?;
                }
            }
            FKind::Sub(sql) => {
                // `customers[id]=x` / `customers[$in][]=x` (filtr přes id cíle vztahu) = `customers=x`.
                let mut values = param.plain.clone();
                for (op, v) in &param.ops {
                    if matches!(op.as_str(), "id" | "$in" | "$eq") {
                        values.push(v.clone());
                    }
                }
                let b = w.bind_vec(values);
                w.and(sql.replace("{a}", alias).replace("$X", &b));
            }
        }
    }
    Ok(())
}

/// Přetypování pole hodnot (`text[]` z URL) na typ sloupce.
fn array_cast(ty: Ty) -> &'static str {
    match ty {
        Ty::Text => "",
        Ty::Bool => "::boolean[]",
        Ty::Date => "::timestamptz[]",
        Ty::Num => "::numeric[]",
    }
}

/// `order=x` / `order=-x` → SQL. Jen sloupce kořene; tečky (vztahy) → Medusa.
pub fn order_sql(order: Option<&str>, alias: &str, columns: &[String], default: &str) -> Result<String, QueryError> {
    let Some(o) = order.filter(|o| !o.is_empty()) else { return Ok(default.to_string()) };
    let (c, dir) = match o.strip_prefix('-') {
        Some(c) => (c, "desc"),
        None => (o, "asc"),
    };
    if c.contains('.') || !columns.iter().any(|x| x == c) {
        return Err(QueryError::Unsupported);
    }
    Ok(format!("{alias}.{c} {dir}"))
}

/// `order` i přes vztah (`order=countries.name`, `-countries.name`): vztah k jednomu = sloupec
/// cíle, vztah k mnoha = nejmenší (vzestupně) / největší (sestupně) hodnota cíle — výsledek
/// spojení MikroORM s `distinct` stránkováním. Neznámý sloupec / vztah = 500 jako Medusa.
pub fn order_sql_ent(order: Option<&str>, alias: &str, ent: &Entity, columns: &[String], default: &str) -> Result<String, QueryError> {
    let Some(o) = order.filter(|o| !o.is_empty()) else { return Ok(default.to_string()) };
    let (c, dir) = match o.strip_prefix('-') {
        Some(c) => (c, "desc"),
        None => (o, "asc"),
    };
    let Some((rel_name, col)) = c.split_once('.') else {
        if !columns.iter().any(|x| x == c) {
            return Err(server_error("řazení podle neznámého sloupce"));
        }
        return Ok(format!("{alias}.{c} {dir}"));
    };
    let valid = |s: &str| !s.is_empty() && s.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_');
    let rel = ent.rels.iter().find(|r| r.name == rel_name).filter(|_| valid(col)).ok_or_else(|| server_error("řazení podle neznámého vztahu"))?;
    let target = super::graph::entity(rel.target);
    let alive = if target.soft { " and r.deleted_at is null" } else { "" };
    let expr = match rel.kind {
        super::graph::Kind::BelongsTo { fk } | super::graph::Kind::Ref { fk, .. } => {
            format!("(select r.{col} from \"{}\" r where r.{} = {alias}.{fk}{alive} limit 1)", target.table, target.pk)
        }
        super::graph::Kind::HasMany { fk } | super::graph::Kind::HasOne { fk } => {
            let agg = if dir == "desc" { "max" } else { "min" };
            format!("(select {agg}(r.{col}) from \"{}\" r where r.{fk} = {alias}.{}{alive})", target.table, ent.pk)
        }
        _ => return Err(server_error("řazení přes odkaz mezi moduly")),
    };
    Ok(format!("{expr} {dir} nulls last, {alias}.{} asc", ent.pk))
}

/// Sloupce tabulky (pro kontrolu řazení) — z prvního řádku nebo z katalogu Postgresu.
pub async fn columns(pool: &sqlx::PgPool, table: &str) -> Result<Vec<String>, sqlx::Error> {
    sqlx::query_scalar("select column_name::text from information_schema.columns where table_schema = current_schema() and table_name = $1")
        .bind(table)
        .fetch_all(pool)
        .await
}

