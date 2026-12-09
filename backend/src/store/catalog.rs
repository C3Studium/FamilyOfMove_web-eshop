//! Společné kousky katalogu (výrobky, kategorie, kolekce).
//!
//! Tvar JSONu vnořených entit kopíruje serializaci Medusy (MikroORM `EntitySerializer`
//! s `populate: true, forceObject: true, preventCircularRef: true`):
//!
//! - vztah „k jednomu“ s prázdným cizím klíčem → `null`,
//! - nenačtený vztah „k jednomu“ → jen `{ "id": … }`, načtený → celá entita,
//! - nenačtená kolekce (1:n, m:n) → klíč chybí, načtená → pole,
//! - vztah na typ entity, který už je výš v cestě, se vynechá (žádné cykly).

use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{Duration, Instant},
};

use axum::extract::Request;
use serde_json::{json, Map, Value};
use sqlx::PgPool;
use tokio::sync::RwLock;

/// Den v Praze (`yyyy-mm-dd`) — jako `Intl.DateTimeFormat(..., { timeZone: "Europe/Prague" })`.
/// Pravidla EU: letní čas (UTC+2) od poslední neděle v březnu 01:00 UTC do poslední
/// neděle v říjnu 01:00 UTC, jinak UTC+1. Bez tabulky časových pásem (žádná další crate).
pub fn prague_day(t: chrono::DateTime<chrono::Utc>) -> String {
    use chrono::{Datelike, Duration as D, NaiveDate, TimeZone, Utc, Weekday};
    let last_sunday = |y: i32, m: u32| {
        let first_next = if m == 12 { NaiveDate::from_ymd_opt(y + 1, 1, 1) } else { NaiveDate::from_ymd_opt(y, m + 1, 1) };
        let mut d = first_next.unwrap_or_default() - D::days(1);
        while d.weekday() != Weekday::Sun {
            d -= D::days(1);
        }
        Utc.from_utc_datetime(&d.and_hms_opt(1, 0, 0).unwrap_or_default())
    };
    let y = t.year();
    let summer = t >= last_sunday(y, 3) && t < last_sunday(y, 10);
    (t + D::hours(if summer { 2 } else { 1 })).format("%Y-%m-%d").to_string()
}

/// Seznam hodnot jako SQL literály: `'a', 'b'`.
///
/// Proč ne `= any($1)`: vnořené kolekce (varianty, výrobky v kategorii…) Medusa
/// načítá bez `order by`, takže pořadí určuje plán dotazu (sekvenční čtení vs. index).
/// Stejný tvar dotazu se stejnými konstantami dá stejný plán, a tedy stejné pořadí.
/// Hodnoty jsou id z databáze; apostrof se přesto zdvojí.
pub fn lit_list(ids: &[String]) -> String {
    ids.iter().map(|s| format!("'{}'", s.replace('\'', "''"))).collect::<Vec<_>>().join(", ")
}

/// Dotaz se seznamem literálů — bez uložení připraveného příkazu (každý je jiný).
pub async fn fetch_lit(pool: &PgPool, sql: &str) -> Result<Vec<Map<String, Value>>, sqlx::Error> {
    Ok(sqlx::query(sql).persistent(false).fetch_all(pool).await?.iter().map(crate::db::row_json).collect())
}

/// `null`, nebo `{ id }` pro nenačtenou entitu.
pub fn stub(id: Option<&str>) -> Value {
    match id {
        Some(id) => json!({ "id": id }),
        None => Value::Null,
    }
}

pub fn str_of<'a>(m: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    m.get(k).and_then(Value::as_str)
}

/// Výrobek vnořený v kategorii / kolekci: všechny sloupce, `type` a `collection` jako
/// odkazy (ty se v těch dotazech nenačítají). `with_collection = false` u kolekce
/// (vztah zpět na rodiče se vynechává).
pub fn nested_product(mut row: Map<String, Value>, with_collection: bool) -> Value {
    let type_id = str_of(&row, "type_id").map(String::from);
    row.insert("type".into(), stub(type_id.as_deref()));
    if with_collection {
        let col = str_of(&row, "collection_id").map(String::from);
        row.insert("collection".into(), stub(col.as_deref()));
    }
    Value::Object(row)
}

/// Seskupí řádky podle klíče (pořadí v rámci skupiny zůstává).
pub fn group_by(rows: Vec<Map<String, Value>>, key: &str) -> HashMap<String, Vec<Map<String, Value>>> {
    let mut out: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    for mut r in rows {
        let k = match r.get(key) {
            Some(Value::String(s)) => s.clone(),
            _ => continue,
        };
        if key.starts_with("__") {
            r.remove(key);
        }
        out.entry(k).or_default().push(r);
    }
    out
}

/// Vzor pro `ilike` jako v Meduse (`%token%`, bez escapování — `_` a `%` jsou zástupné).
pub fn ilike(token: &str) -> String {
    format!("%{token}%")
}

/// Kolik je prodejních kanálů. Medusa u `/store/products` filtruje podle kanálů klíče
/// jen když jich existuje víc než jeden. Drží se minutu.
pub async fn sales_channel_count(pool: &PgPool) -> Result<i64, sqlx::Error> {
    static CACHE: OnceLock<RwLock<Option<(Instant, i64)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(None));
    if let Some((at, n)) = *cache.read().await {
        if at.elapsed() < Duration::from_secs(60) {
            return Ok(n);
        }
    }
    let n: i64 = sqlx::query_scalar("select count(*) from sales_channel where deleted_at is null").fetch_one(pool).await?;
    *cache.write().await = Some((Instant::now(), n));
    Ok(n)
}

/// Existují ceny / ceníky s pravidly na skupiny zákazníků? Bez nich je cena
/// přihlášeného zákazníka stejná jako anonymní. Drží se minutu.
pub async fn has_customer_group_pricing(pool: &PgPool) -> Result<bool, sqlx::Error> {
    static CACHE: OnceLock<RwLock<Option<(Instant, bool)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(None));
    if let Some((at, b)) = *cache.read().await {
        if at.elapsed() < Duration::from_secs(60) {
            return Ok(b);
        }
    }
    let b: bool = sqlx::query_scalar(
        "select exists(select 1 from price_rule where attribute like 'customer%' and deleted_at is null) \
             or exists(select 1 from price_list_rule where attribute like 'customer%' and deleted_at is null)",
    )
    .fetch_one(pool)
    .await?;
    *cache.write().await = Some((Instant::now(), b));
    Ok(b)
}

/// Dvojice parametrů z URL (`a=1&b[]=2` → [("a","1"),("b[]","2")]).
pub fn query_pairs(req: &Request) -> Vec<(String, String)> {
    url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

/// Filtr data (`created_at=…`, `created_at[$gte]=…`) — `createOperatorMap` Medusy pro
/// sloupce s časem: (sloupec, SQL operátor, hodnota).
pub type DateFilter = (String, &'static str, String);

/// Vytáhne z parametrů filtry dat nad `cols` (`$eq $ne $gt $gte $lt $lte` nebo holá
/// hodnota = rovnost); zbytek vrátí beze změny. Jiný operátor (`$in`, `$exists`…) zůstane
/// ve zbytku (volající s ním naloží jako dřív).
pub fn take_date_filters(raw: Vec<(String, String)>, cols: &[&str]) -> (Vec<DateFilter>, Vec<(String, String)>) {
    let mut dates = Vec::new();
    let mut rest = Vec::new();
    for (k, v) in raw {
        let (base, op) = match k.split_once('[') {
            Some((b, r)) => (b.to_string(), Some(r.trim_end_matches(']').to_string())),
            None => (k.clone(), None),
        };
        let sql = match op.as_deref() {
            None | Some("$eq") => Some("="),
            Some("$ne") => Some("<>"),
            Some("$gt") => Some(">"),
            Some("$gte") => Some(">="),
            Some("$lt") => Some("<"),
            Some("$lte") => Some("<="),
            Some(_) => None,
        };
        match sql {
            Some(sql) if cols.contains(&base.as_str()) => dates.push((base, sql, v)),
            _ => rest.push((k, v)),
        }
    }
    (dates, rest)
}

/// `and <alias>.<sloupec> <op> $n::timestamptz` pro každý filtr data.
pub fn push_date_filters(qb: &mut sqlx::QueryBuilder<'_, sqlx::Postgres>, alias: &str, dates: &[DateFilter]) {
    for (col, op, v) in dates {
        qb.push(format!(" and {alias}.{col} {op} "));
        qb.push_bind(v.clone());
        qb.push("::timestamptz");
    }
}

/// Je parametr (bez `[]` / `[0]` / `[op]`) v seznamu?
pub fn has_param(raw: &[(String, String)], names: &[&str]) -> bool {
    raw.iter().any(|(k, _)| {
        let base = k.split('[').next().unwrap_or(k);
        names.contains(&base) || base.starts_with('$')
    })
}

/// Parametr s operátorem / vnořením (`created_at[$gt]`, `variants[options][value]`)?
pub fn has_nested_param(raw: &[(String, String)]) -> bool {
    raw.iter().any(|(k, _)| {
        let Some(rest) = k.split_once('[').map(|(_, r)| r) else { return false };
        let inner = rest.trim_end_matches(']');
        !(inner.is_empty() || inner.chars().all(|c| c.is_ascii_digit()))
    })
}

/// Přihlášený zákazník (Bearer nebo session cookie).
pub fn has_customer_auth(h: &axum::http::HeaderMap) -> bool {
    h.get("authorization").is_some() || h.get("cookie").and_then(|c| c.to_str().ok()).is_some_and(|c| c.contains("connect.sid"))
}
