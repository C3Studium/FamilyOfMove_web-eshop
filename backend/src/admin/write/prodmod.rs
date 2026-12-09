//! Jádro modulu výrobků a cen, které sdílí výrobky, varianty, možnosti a ceníky —
//! přepis `ProductModuleService` (`@medusajs/product`), `ProductRepository`
//! a `PricingModuleService.normalizePrices` / `updatePriceSets_` (`@medusajs/pricing`) 2.18.
//!
//! - **možnosti**: `addProductOptionToProduct_` (kontrola „už přiřazená“ / „výlučná jinde“,
//!   pivoty `product_product_option` + `_value`), `removeProductOptionFromProduct_`
//!   (natvrdo pivoty, osiřelá výlučná možnost měkce i s hodnotami),
//!   `updateProductOptionValuesOnProduct_` (povolit / zakázat hodnoty, nové hodnoty
//!   založí `updateOptions_`), `createOptions_`,
//! - **varianty**: `createVariants_` (+ `createProductVariantsWorkflow`: skladové položky,
//!   sada cen, odkazy), `updateVariants_` (`upsertWithReplace`), `deleteProductVariantsWorkflow`,
//!   ověření možností variant (`assignOptionsToVariants`, `resolveAllowedOptionValues`,
//!   duplicitní kombinace),
//! - **ceny**: `normalizePrices` (sloučení podle `hashPrice`, pravidla `price_rule`,
//!   `rules_count`), `createPriceSets_`, `updatePriceSets_`.
//!
//! Chyby nesou texty Medusy (`MedusaError`); chyby Postgresu převádí `wdb::medusa_db_error`.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use sqlx::{PgConnection, Row};

use super::{
    products::as_bool,
    wdb::{self, s, Obj},
};
use crate::{
    error::{ApiError, ApiResult},
    ids,
};

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::Invalid(msg.into())
}

/// Hodnota v šabloně JS (`${x}`): `undefined` pro chybějící.
fn js(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(v) => crate::body::js_string(v),
    }
}

// ── ceny ────────────────────────────────────────────────────────────────────────

/// `hashPrice`: části podle přítomných klíčů, seřazené, spojené `|`.
fn hash_price(p: &Obj) -> String {
    let mut parts: Vec<String> = Vec::new();
    if p.contains_key("currency_code") {
        parts.push(format!("cc:{}", p.get("currency_code").and_then(Value::as_str).unwrap_or("").to_lowercase()));
    }
    if p.contains_key("price_set_id") {
        parts.push(format!("ps:{}", p.get("price_set_id").and_then(Value::as_str).unwrap_or("")));
    }
    if p.contains_key("price_list_id") {
        parts.push(format!("pl:{}", p.get("price_list_id").and_then(Value::as_str).unwrap_or("")));
    }
    for (k, tag) in [("min_quantity", "min"), ("max_quantity", "max")] {
        if let Some(v) = p.get(k) {
            parts.push(format!("{tag}:{}", if v.is_null() { String::new() } else { crate::body::js_string(v) }));
        }
    }
    if let Some(Value::Array(rules)) = p.get("price_rules") {
        if !rules.is_empty() {
            let r: Vec<String> = rules.iter().map(|r| format!("{}={}", js(r.get("attribute")), js(r.get("value")))).collect();
            parts.push(format!("rules:{}", r.join(",")));
        }
    }
    parts.sort();
    parts.join("|")
}

/// `normalizePrices(data, [], priceListId)`: `rules` → `price_rules` + `rules_count`
/// (jen když nějaká pravidla jsou), měna malými písmeny, stejné ceny (hash) sloučené —
/// pořadí prvního výskytu, obsah posledního.
pub fn normalize_prices(prices: &[Value], price_set: Option<&str>, price_list: Option<&str>) -> Vec<Obj> {
    let mut order: Vec<String> = Vec::new();
    let mut by_hash: HashMap<String, Obj> = HashMap::new();
    for p in prices {
        let mut e = p.as_object().cloned().unwrap_or_default();
        if let Some(ps) = price_set {
            e.insert("price_set_id".into(), json!(ps));
        }
        e.insert("price_list_id".into(), price_list.map(|x| json!(x)).unwrap_or(Value::Null));
        let rules: Vec<Value> = e
            .get("rules")
            .and_then(Value::as_object)
            .map(|r| r.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| json!({ "attribute": k, "value": v })).collect())
            .unwrap_or_default();
        // `isPresent(rules)`: neprázdný objekt.
        if e.get("rules").and_then(Value::as_object).is_some_and(|r| !r.is_empty()) {
            e.insert("rules_count".into(), json!(rules.len()));
            e.insert("price_rules".into(), Value::Array(rules));
            e.remove("rules");
        }
        if let Some(c) = e.get("currency_code").and_then(Value::as_str).map(str::to_lowercase) {
            e.insert("currency_code".into(), json!(c));
        }
        let h = hash_price(&e);
        if !by_hash.contains_key(&h) {
            order.push(h.clone());
        }
        by_hash.insert(h, e);
    }
    order.into_iter().filter_map(|h| by_hash.remove(&h)).collect()
}

fn raw_num(v: &Value) -> Value {
    if v.is_null() {
        Value::Null
    } else {
        json!({ "value": crate::body::js_string(v), "precision": 20 })
    }
}

/// Řádek `price` (+ `price_rule`) z normalizované ceny.
async fn insert_normalized(tx: &mut PgConnection, price_set: &str, e: &Obj, price_list: Option<&str>) -> ApiResult<String> {
    let id = ids::entity_id("price");
    let amount = e.get("amount").cloned().unwrap_or(Value::Null);
    let mut row = Obj::new();
    row.insert("id".into(), json!(id));
    row.insert("title".into(), e.get("title").cloned().unwrap_or(Value::Null));
    row.insert("price_set_id".into(), json!(price_set));
    row.insert("currency_code".into(), e.get("currency_code").cloned().unwrap_or(Value::Null));
    row.insert("raw_amount".into(), raw_num(&amount));
    row.insert("amount".into(), amount);
    for k in ["min_quantity", "max_quantity"] {
        let v = e.get(k).cloned().unwrap_or(Value::Null);
        row.insert(format!("raw_{k}"), raw_num(&v));
        row.insert(k.into(), v);
    }
    row.insert("rules_count".into(), e.get("rules_count").cloned().unwrap_or(json!(0)));
    row.insert("price_list_id".into(), price_list.map(|x| json!(x)).unwrap_or(Value::Null));
    wdb::insert(tx, "price", &row).await?;
    insert_rules(tx, &id, e.get("price_rules")).await?;
    Ok(id)
}

async fn insert_rules(tx: &mut PgConnection, price_id: &str, rules: Option<&Value>) -> ApiResult<()> {
    for r in rules.and_then(Value::as_array).into_iter().flatten() {
        let mut row = Obj::new();
        row.insert("id".into(), json!(ids::entity_id("prule")));
        row.insert("price_id".into(), json!(price_id));
        row.insert("attribute".into(), r.get("attribute").cloned().unwrap_or(json!("")));
        row.insert("value".into(), json!(js(r.get("value"))));
        row.insert("operator".into(), json!("eq"));
        row.insert("priority".into(), json!(0));
        wdb::insert(tx, "price_rule", &row).await?;
    }
    Ok(())
}

/// Ceny do sady (ceník = `price_list`) přes `normalizePrices`.
pub async fn insert_prices(tx: &mut PgConnection, price_set: &str, prices: &[Value], price_list: Option<&str>) -> ApiResult<Vec<String>> {
    let mut out = Vec::new();
    for e in normalize_prices(prices, Some(price_set), price_list) {
        out.push(insert_normalized(tx, price_set, &e, price_list).await?);
    }
    Ok(out)
}

/// `createPriceSets_` (jedna sada): nová sada + ceny.
pub async fn create_price_set(tx: &mut PgConnection, prices: &[Value]) -> ApiResult<String> {
    let ps = ids::entity_id("pset");
    let mut row = Obj::new();
    row.insert("id".into(), json!(ps));
    wdb::insert(tx, "price_set", &row).await?;
    for e in normalize_prices(prices, None, None) {
        insert_normalized(tx, &ps, &e, None).await?;
    }
    Ok(ps)
}

/// `updatePriceSets_` (jedna sada): základní ceny (bez ceníku) — s existujícím `id` upravit,
/// ostatní založit, nezmíněné smazat natvrdo. Pravidla upravované ceny se nahradí.
pub async fn update_price_set(tx: &mut PgConnection, ps: &str, prices: &[Value]) -> ApiResult<()> {
    let normalized = normalize_prices(prices, Some(ps), None);
    let existing = wdb::strings(tx, "select id from price where price_set_id = $1[1] and price_list_id is null and deleted_at is null", &[ps.to_string()]).await?;
    let mut incoming: HashSet<String> = HashSet::new();
    for e in &normalized {
        if let Some(id) = s(e, "id") {
            incoming.insert(id.to_string());
        }
    }
    for e in &normalized {
        match s(e, "id").filter(|i| existing.iter().any(|x| x == i)) {
            None => {
                insert_normalized(tx, ps, e, None).await?;
            }
            Some(pid) => {
                let mut ch = Obj::new();
                if let Some(c) = e.get("currency_code") {
                    ch.insert("currency_code".into(), c.clone());
                }
                if let Some(a) = e.get("amount") {
                    ch.insert("amount".into(), a.clone());
                    ch.insert("raw_amount".into(), raw_num(a));
                }
                for k in ["min_quantity", "max_quantity"] {
                    if let Some(v) = e.get(k) {
                        ch.insert(k.into(), v.clone());
                        ch.insert(format!("raw_{k}"), raw_num(v));
                    }
                }
                if let Some(Value::Array(rules)) = e.get("price_rules") {
                    if !rules.is_empty() {
                        sqlx::query("delete from price_rule where price_id = $1 and deleted_at is null").bind(pid).execute(&mut *tx).await?;
                        insert_rules(tx, pid, e.get("price_rules")).await?;
                        ch.insert("rules_count".into(), json!(rules.len()));
                    }
                }
                wdb::force_update(tx, "price", pid, &ch).await?;
            }
        }
    }
    let gone: Vec<String> = existing.into_iter().filter(|e| !incoming.contains(e)).collect();
    wdb::hard_delete_ids(tx, "price", &gone).await?;
    Ok(())
}

// ── možnosti ────────────────────────────────────────────────────────────────────

/// Možnost s hodnotami (`id`, `value`).
#[derive(Clone, Debug)]
pub struct Opt {
    pub id: String,
    pub title: String,
    pub values: Vec<(String, String)>,
}

/// Možnosti přiřazené výrobku (`product_product_option`) s hodnotami možnosti.
pub async fn product_options(tx: &mut PgConnection, pid: &str) -> ApiResult<Vec<Opt>> {
    let rows = sqlx::query(
        "select o.id, o.title from product_product_option ppo join product_option o on o.id = ppo.product_option_id and o.deleted_at is null
          where ppo.product_id = $1 and ppo.deleted_at is null order by ppo.id",
    )
    .bind(pid)
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::new();
    for r in rows {
        let id: String = r.get("id");
        let values = option_values(tx, &id).await?;
        out.push(Opt { id, title: r.get("title"), values });
    }
    Ok(out)
}

async fn option_values(tx: &mut PgConnection, option_id: &str) -> ApiResult<Vec<(String, String)>> {
    let vals = sqlx::query("select id, value from product_option_value where option_id = $1 and deleted_at is null order by id")
        .bind(option_id)
        .fetch_all(&mut *tx)
        .await?;
    Ok(vals.iter().map(|v| (v.get("id"), v.get("value"))).collect())
}

/// `getOptionValueIdsByProductIds` — hodnoty povolené výrobku; `None` = výrobek nemá žádné.
pub async fn allowed_values(tx: &mut PgConnection, pid: &str) -> ApiResult<Option<HashSet<String>>> {
    let ids = wdb::strings(
        tx,
        "select ppov.product_option_value_id from product_product_option_value ppov
           join product_product_option ppo on ppo.id = ppov.product_product_option_id and ppo.deleted_at is null
          where ppo.product_id = $1[1] and ppov.deleted_at is null",
        &[pid.to_string()],
    )
    .await?;
    Ok((!ids.is_empty()).then(|| ids.into_iter().collect()))
}

/// `resolveAllowedOptionValues`.
fn resolve_value(opt: Option<&Opt>, title: &str, value: &Value, allowed: Option<&HashSet<String>>) -> ApiResult<String> {
    let found = opt.and_then(|o| {
        o.values.iter().filter(|(id, _)| allowed.is_none_or(|a| a.contains(id))).find(|(_, v)| Some(v.as_str()) == value.as_str()).map(|(id, _)| id.clone())
    });
    found.ok_or_else(|| invalid(format!("Option value {} does not exist for option {title}", js(Some(value)))))
}

/// `assignOptionsToVariants` pro jednu variantu: `None` = bez možností, jinak id hodnot.
pub fn assign_options(v: &Obj, opts: &[Opt], allowed: Option<&HashSet<String>>) -> ApiResult<Option<Vec<String>>> {
    let Some(o) = v.get("options").and_then(Value::as_object) else { return Ok(None) };
    if !o.is_empty() && opts.len() != o.len() {
        return Err(invalid(format!(
            "Product has {} option values but there were {} provided option values for the variant: {}.",
            opts.len(),
            o.len(),
            js(v.get("title"))
        )));
    }
    if o.is_empty() {
        return Ok(None);
    }
    let mut ids = Vec::new();
    for (k, val) in o {
        ids.push(resolve_value(opts.iter().find(|x| &x.title == k), k, val, allowed)?);
    }
    Ok(Some(ids))
}

/// Řádky `product_product_option` výrobku s danou možností (nesmazané).
async fn ppo_of(tx: &mut PgConnection, pid: &str, oid: &str) -> ApiResult<Option<String>> {
    Ok(wdb::strings(tx, "select id from product_product_option where product_id = $1[1] and product_option_id = $1[2] and deleted_at is null", &[pid.into(), oid.into()])
        .await?
        .into_iter()
        .next())
}

/// `addProductOptionToProduct_`: dvojice (možnost, povolené hodnoty — `None` = všechny).
pub async fn add_options(tx: &mut PgConnection, pid: &str, pairs: &[(String, Option<Vec<String>>)]) -> ApiResult<()> {
    if pairs.is_empty() {
        return Ok(());
    }
    // `canAssignProductOptionToProduct`
    let mut seen = HashSet::new();
    let dups: Vec<String> = pairs.iter().filter(|(o, _)| !seen.insert(o.clone())).map(|(o, _)| format!("{pid}_{o}")).collect();
    if !dups.is_empty() {
        return Err(invalid(format!("Duplicate product option assignments are not allowed; remove duplicate pairs: {}", dups.join(", "))));
    }
    let option_ids: Vec<String> = pairs.iter().map(|(o, _)| o.clone()).collect();
    let linked = wdb::strings(tx, "select distinct product_option_id from product_product_option where product_id = $1[1] and product_option_id = any($1[2:]) and deleted_at is null", &[vec![pid.to_string()], option_ids.clone()].concat()).await?;
    let linked: Vec<String> = option_ids.iter().filter(|o| linked.contains(o)).cloned().collect();
    if !linked.is_empty() {
        return Err(invalid(format!("Product options are already linked to products: {}", linked.join(", "))));
    }
    let exclusive = wdb::strings(
        tx,
        "select distinct po.id from product_option po where po.is_exclusive = true and po.id = any($1[2:])
           and exists (select 1 from product_product_option ppo where ppo.product_option_id = po.id and ppo.deleted_at is null and ppo.product_id <> $1[1])",
        &[vec![pid.to_string()], option_ids.clone()].concat(),
    )
    .await?;
    let exclusive: Vec<String> = option_ids.iter().filter(|o| exclusive.contains(o)).cloned().collect();
    if !exclusive.is_empty() {
        return Err(invalid(format!("Product options are already assigned to another product: {}", exclusive.join(", "))));
    }
    for (oid, value_ids) in pairs {
        let ppo = ids::entity_id("prodopt");
        let mut l = Obj::new();
        l.insert("id".into(), json!(ppo));
        l.insert("product_id".into(), json!(pid));
        l.insert("product_option_id".into(), json!(oid));
        wdb::insert(tx, "product_product_option", &l).await?;
        let vals = match value_ids {
            Some(v) => v.clone(),
            None => wdb::strings(tx, "select id from product_option_value where option_id = $1[1] and deleted_at is null", std::slice::from_ref(oid)).await?,
        };
        for vid in vals {
            insert_ppov(tx, &ppo, &vid).await?;
        }
    }
    Ok(())
}

async fn insert_ppov(tx: &mut PgConnection, ppo: &str, vid: &str) -> ApiResult<()> {
    let mut lv = Obj::new();
    lv.insert("id".into(), json!(ids::entity_id("prodoptval")));
    lv.insert("product_product_option_id".into(), json!(ppo));
    lv.insert("product_option_value_id".into(), json!(vid));
    wdb::insert(tx, "product_product_option_value", &lv).await
}

/// Varianty výrobku, které používají některou z hodnot: (id, název) bez duplicit.
async fn variants_using(tx: &mut PgConnection, pid: &str, value_ids: &[String]) -> ApiResult<Vec<(String, Option<String>)>> {
    if value_ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query(
        "select distinct pvo.variant_id, pv.title from product_variant_option pvo join product_variant pv on pv.id = pvo.variant_id
          where pv.product_id = $1 and pv.deleted_at is null and pvo.option_value_id = any($2)",
    )
    .bind(pid)
    .bind(value_ids)
    .fetch_all(&mut *tx)
    .await?;
    let mut out: Vec<(String, Option<String>)> = Vec::new();
    for r in rows {
        let id: String = r.get("variant_id");
        if !out.iter().any(|(x, _)| x == &id) {
            out.push((id, r.get("title")));
        }
    }
    Ok(out)
}

/// `removeProductOptionFromProduct_`: `validate` = `validateOptionRemoval_` (varianta nesmí
/// možnost používat).
pub async fn remove_options(tx: &mut PgConnection, pid: &str, option_ids: &[String], validate: bool) -> ApiResult<()> {
    let mut ppos: Vec<(String, String)> = Vec::new();
    for oid in option_ids {
        if let Some(p) = ppo_of(tx, pid, oid).await? {
            ppos.push((p, oid.clone()));
        }
    }
    if validate {
        for (_, oid) in &ppos {
            let vals: Vec<String> = option_values(tx, oid).await?.into_iter().map(|(id, _)| id).collect();
            if !variants_using(tx, pid, &vals).await?.is_empty() {
                return Err(invalid("Cannot unassign product option from product which has variants for that option"));
            }
        }
    }
    let ppo_ids: Vec<String> = ppos.iter().map(|(p, _)| p.clone()).collect();
    sqlx::query("delete from product_product_option_value where product_product_option_id = any($1)").bind(&ppo_ids).execute(&mut *tx).await?;
    wdb::hard_delete_ids(tx, "product_product_option", &ppo_ids).await?;
    let unlinked: Vec<String> = ppos.iter().map(|(_, o)| o.clone()).collect::<HashSet<_>>().into_iter().collect();
    if unlinked.is_empty() {
        return Ok(());
    }
    let orphans = wdb::strings(
        tx,
        "select o.id from product_option o where o.id = any($1) and o.deleted_at is null and o.is_exclusive
           and not exists (select 1 from product_product_option l where l.product_option_id = o.id and l.deleted_at is null)",
        &unlinked,
    )
    .await?;
    soft_delete_options(tx, &orphans).await
}

/// Možnosti měkce i s hodnotami (kaskáda `values`).
pub async fn soft_delete_options(tx: &mut PgConnection, option_ids: &[String]) -> ApiResult<()> {
    if option_ids.is_empty() {
        return Ok(());
    }
    let vals = wdb::strings(tx, "select id from product_option_value where option_id = any($1) and deleted_at is null", option_ids).await?;
    wdb::soft_delete_ids(tx, "product_option_value", &vals).await?;
    wdb::soft_delete_ids(tx, "product_option", option_ids).await?;
    Ok(())
}

/// Nová možnost (`createOptions_`): hodnoty v pořadí, `ranks` podle názvu hodnoty.
pub async fn create_option(tx: &mut PgConnection, o: &Obj, default_exclusive: bool) -> ApiResult<String> {
    let values: Vec<Value> = o.get("values").and_then(Value::as_array).cloned().unwrap_or_default();
    let ranks = o.get("ranks").and_then(Value::as_object).cloned();
    if let Some(r) = &ranks {
        for k in r.keys() {
            if !values.iter().any(|v| v.as_str() == Some(k.as_str())) {
                return Err(invalid(format!("Value \"{k}\" is assigned a rank but is not defined in the list of values.")));
            }
        }
    }
    let oid = ids::entity_id("opt");
    let mut row = Obj::new();
    row.insert("id".into(), json!(oid));
    row.insert("title".into(), o.get("title").cloned().unwrap_or(Value::Null));
    row.insert("is_exclusive".into(), json!(o.get("is_exclusive").and_then(Value::as_bool).unwrap_or(default_exclusive)));
    row.insert("metadata".into(), o.get("metadata").cloned().unwrap_or(Value::Null));
    wdb::insert(tx, "product_option", &row).await?;
    for v in &values {
        let name = v.as_str().unwrap_or("");
        insert_value(tx, &oid, name, ranks.as_ref().and_then(|r| r.get(name)).cloned().unwrap_or(Value::Null)).await?;
    }
    Ok(oid)
}

async fn insert_value(tx: &mut PgConnection, oid: &str, value: &str, rank: Value) -> ApiResult<String> {
    let vid = ids::entity_id("optval");
    let mut r = Obj::new();
    r.insert("id".into(), json!(vid));
    r.insert("value".into(), json!(value));
    r.insert("option_id".into(), json!(oid));
    r.insert("metadata".into(), Value::Null);
    r.insert("rank".into(), rank);
    wdb::insert(tx, "product_option_value", &r).await?;
    Ok(vid)
}

/// Úprava povolených hodnot výrobku (`updateProductOptionValuesOnProduct_`): `add` = id
/// hodnot nebo `{value}` (chybějící hodnota se v možnosti založí), `remove` = id hodnot.
pub struct ValueUpdate {
    pub option_id: String,
    pub add: Vec<Value>,
    pub remove: Vec<String>,
}

pub async fn update_option_values(tx: &mut PgConnection, pid: &str, updates: &[ValueUpdate]) -> ApiResult<()> {
    let effective: Vec<&ValueUpdate> = updates.iter().filter(|u| !u.add.is_empty() || !u.remove.is_empty()).collect();
    if effective.is_empty() {
        return Ok(());
    }
    let mut ppo_by_option: HashMap<String, String> = HashMap::new();
    let mut missing = Vec::new();
    for u in &effective {
        match ppo_of(tx, pid, &u.option_id).await? {
            Some(p) => {
                ppo_by_option.insert(u.option_id.clone(), p);
            }
            None => missing.push(format!("{pid}:{}", u.option_id)),
        }
    }
    if !missing.is_empty() {
        return Err(invalid(format!("Some product options are not linked to products: [{}]", missing.join(", "))));
    }
    // `validateOptionRemoval_` s konkrétními hodnotami.
    for u in effective.iter().filter(|u| !u.remove.is_empty()) {
        let exists: bool = sqlx::query_scalar("select exists (select 1 from product_option where id = $1 and deleted_at is null)").bind(&u.option_id).fetch_one(&mut *tx).await?;
        if !exists {
            continue;
        }
        let using = variants_using(tx, pid, &u.remove).await?;
        if !using.is_empty() {
            let names: Vec<String> = using.iter().map(|(id, t)| t.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| id.clone())).collect();
            return Err(invalid(format!("Cannot unassign option values from product because the following variant(s) are using it: {}", names.join(", "))));
        }
    }
    // `normalizeProductOptionValueUpdates_`: názvy hodnot → id (chybějící založit).
    let mut names_by_option: Vec<(String, Vec<String>)> = Vec::new();
    for u in &effective {
        for a in &u.add {
            let Some(n) = a.get("value").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty()) else { continue };
            match names_by_option.iter_mut().find(|(o, _)| o == &u.option_id) {
                Some((_, names)) => {
                    if !names.iter().any(|x| x == n) {
                        names.push(n.to_string());
                    }
                }
                None => names_by_option.push((u.option_id.clone(), vec![n.to_string()])),
            }
        }
    }
    let mut value_ids: HashMap<String, HashMap<String, String>> = HashMap::new();
    if !names_by_option.is_empty() {
        let oids: Vec<String> = names_by_option.iter().map(|(o, _)| o.clone()).collect();
        let found = wdb::strings(tx, "select id from product_option where id = any($1) and deleted_at is null", &oids).await?;
        if let Some(m) = oids.iter().find(|o| !found.contains(o)) {
            return Err(invalid(format!("Cannot find product option with id: {m}")));
        }
        for (oid, names) in &names_by_option {
            let existing = option_values(tx, oid).await?;
            let new: Vec<&String> = names.iter().filter(|n| !existing.iter().any(|(_, v)| v == *n)).collect();
            if !new.is_empty() {
                // `updateOptions_` (`upsertWithReplace`): nové hodnoty, možnost i stávající
                // hodnoty dostanou `updated_at`.
                for n in &new {
                    insert_value(tx, oid, n, Value::Null).await?;
                }
                sqlx::query("update product_option set updated_at = now() where id = $1").bind(oid).execute(&mut *tx).await?;
                let ids: Vec<String> = existing.iter().map(|(id, _)| id.clone()).collect();
                sqlx::query("update product_option_value set updated_at = now() where id = any($1)").bind(&ids).execute(&mut *tx).await?;
            }
            value_ids.insert(oid.clone(), option_values(tx, oid).await?.into_iter().map(|(id, v)| (v, id)).collect());
        }
    }
    for u in &effective {
        let ppo = &ppo_by_option[&u.option_id];
        let mut add: Vec<String> = Vec::new();
        for a in &u.add {
            let id = match a {
                Value::String(id) => Some(id.clone()),
                _ => a.get("value").and_then(Value::as_str).map(str::trim).and_then(|n| value_ids.get(&u.option_id).and_then(|m| m.get(n)).cloned()),
            };
            if let Some(id) = id {
                if !add.contains(&id) {
                    add.push(id);
                }
            }
        }
        let have = wdb::strings(tx, "select product_option_value_id from product_product_option_value where product_product_option_id = $1[1] and deleted_at is null", std::slice::from_ref(ppo)).await?;
        let mut removed = HashSet::new();
        for v in &u.remove {
            if removed.insert(v.clone()) {
                sqlx::query("delete from product_product_option_value where product_product_option_id = $1 and product_option_value_id = $2").bind(ppo).bind(v).execute(&mut *tx).await?;
            }
        }
        for vid in add.iter().filter(|v| !have.contains(v)) {
            insert_ppov(tx, ppo, vid).await?;
        }
    }
    Ok(())
}

// ── varianty ────────────────────────────────────────────────────────────────────

/// Pole varianty, která se zapisují (kromě cen, možností a skladu).
pub const VARIANT_FIELDS: [&str; 19] = [
    "title", "sku", "barcode", "ean", "upc", "hs_code", "origin_country", "mid_code", "material", "weight", "length", "height", "width", "metadata",
    "thumbnail", "allow_backorder", "manage_inventory", "variant_rank", "product_id",
];

/// Řádek varianty (výchozí hodnoty modelu) + `product_variant_option`.
pub async fn insert_variant(tx: &mut PgConnection, pid: &str, v: &Obj, option_values: Option<&[String]>, manage_default: bool) -> ApiResult<String> {
    let vid = s(v, "id").map(String::from).unwrap_or_else(|| ids::entity_id("variant"));
    let mut row = Obj::new();
    row.insert("id".into(), json!(vid));
    for k in ["title", "sku", "barcode", "ean", "upc", "hs_code", "origin_country", "mid_code", "material", "weight", "length", "height", "width", "metadata", "thumbnail"] {
        row.insert(k.into(), v.get(k).cloned().unwrap_or(Value::Null));
    }
    row.insert("allow_backorder".into(), json!(v.get("allow_backorder").map(as_bool).unwrap_or(false)));
    row.insert("manage_inventory".into(), json!(v.get("manage_inventory").map(as_bool).unwrap_or(manage_default)));
    row.insert("variant_rank".into(), v.get("variant_rank").cloned().unwrap_or(json!(0)));
    row.insert("product_id".into(), json!(pid));
    wdb::insert(tx, "product_variant", &row).await?;
    for ov in option_values.unwrap_or(&[]) {
        sqlx::query("insert into product_variant_option (variant_id, option_value_id) values ($1, $2)").bind(&vid).bind(ov).execute(&mut *tx).await?;
    }
    Ok(vid)
}

/// Kombinace hodnot nesmí patřit jiné variantě výrobku (`checkIfVariantWithOptionsAlreadyExists`).
async fn check_not_existing(tx: &mut PgConnection, pid: &str, self_id: Option<&str>, values: &[String]) -> ApiResult<()> {
    if values.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(
        "select v.id, v.title, coalesce((select array_agg(vo.option_value_id) from product_variant_option vo where vo.variant_id = v.id), '{}') as vals
           from product_variant v where v.product_id = $1 and v.deleted_at is null order by v.id",
    )
    .bind(pid)
    .fetch_all(&mut *tx)
    .await?;
    for r in rows {
        let id: String = r.get("id");
        if Some(id.as_str()) == self_id {
            continue;
        }
        let have: Vec<String> = r.get("vals");
        if values.iter().all(|x| have.contains(x)) {
            let title: Option<String> = r.get("title");
            return Err(invalid(format!("Variant ({}) with provided options already exists.", title.unwrap_or_else(|| "undefined".into()))));
        }
    }
    Ok(())
}

/// `createProductVariantsWorkflow` — varianty jednoho výrobku (vstup s `prices`,
/// `options`, `inventory_items`). Vrací id nových variant.
pub async fn create_variants(tx: &mut PgConnection, pid: &str, variants: &[Obj]) -> ApiResult<Vec<String>> {
    if variants.is_empty() {
        return Ok(vec![]);
    }
    let opts = product_options(tx, pid).await?;
    let allowed = allowed_values(tx, pid).await?;
    let mut resolved = Vec::new();
    for v in variants {
        let vals = assign_options(v, &opts, allowed.as_ref())?;
        if let Some(vals) = &vals {
            check_not_existing(tx, pid, None, vals).await?;
        }
        resolved.push(vals);
    }
    let mut created = Vec::new();
    for (v, vals) in variants.iter().zip(&resolved) {
        created.push(insert_variant(tx, pid, v, vals.as_deref(), true).await?);
    }
    // Skladové položky (`validateInventoryItems`, výchozí položka pro `manage_inventory`).
    let given: Vec<String> = variants
        .iter()
        .flat_map(|v| v.get("inventory_items").and_then(Value::as_array).cloned().unwrap_or_default())
        .filter_map(|i| i.get("inventory_item_id").and_then(Value::as_str).map(String::from))
        .collect();
    if !given.is_empty() {
        let found = wdb::strings(tx, "select id from inventory_item where id = any($1) and deleted_at is null", &given).await?;
        let diff: Vec<String> = given.iter().filter(|g| !found.contains(g)).cloned().collect();
        if !diff.is_empty() {
            return Err(invalid(format!("Inventory Items with ids: {} was not found", diff.join(", "))));
        }
    }
    let dup_variants: Vec<String> = variants
        .iter()
        .zip(&created)
        .filter(|(v, _)| {
            let ids: Vec<&str> = v.get("inventory_items").and_then(Value::as_array).into_iter().flatten().filter_map(|i| i.get("inventory_item_id").and_then(Value::as_str)).collect();
            ids.iter().collect::<HashSet<_>>().len() != ids.len()
        })
        .map(|(_, id)| id.clone())
        .collect();
    if !dup_variants.is_empty() {
        return Err(invalid(format!("Cannot associate duplicate inventory items to variant(s) {}", dup_variants.join("\n"))));
    }
    for (v, vid) in variants.iter().zip(&created) {
        if !v.get("manage_inventory").map(as_bool).unwrap_or(true) {
            continue;
        }
        let items: Vec<Value> = v.get("inventory_items").and_then(Value::as_array).cloned().unwrap_or_default();
        if items.is_empty() {
            let iid = ids::entity_id("iitem");
            let mut it = Obj::new();
            it.insert("id".into(), json!(iid));
            it.insert("sku".into(), v.get("sku").cloned().unwrap_or(Value::Null));
            it.insert("title".into(), v.get("title").cloned().unwrap_or(Value::Null));
            it.insert("description".into(), v.get("title").cloned().unwrap_or(Value::Null));
            for k in ["origin_country", "mid_code", "material", "weight", "length", "height", "width", "hs_code"] {
                it.insert(k.into(), v.get(k).cloned().unwrap_or(Value::Null));
            }
            it.insert("requires_shipping".into(), json!(true));
            it.insert("thumbnail".into(), Value::Null);
            it.insert("metadata".into(), Value::Null);
            wdb::insert(tx, "inventory_item", &it).await?;
            let mut extra = Obj::new();
            extra.insert("required_quantity".into(), json!(1));
            wdb::link_create(tx, "product_variant_inventory_item", "pvitem", ("variant_id", vid), ("inventory_item_id", &iid), &extra).await?;
        } else {
            for i in items {
                let mut extra = Obj::new();
                extra.insert("required_quantity".into(), i.get("required_quantity").cloned().unwrap_or(json!(1)));
                let iid = i.get("inventory_item_id").and_then(Value::as_str).unwrap_or("");
                wdb::link_create(tx, "product_variant_inventory_item", "pvitem", ("variant_id", vid), ("inventory_item_id", iid), &extra).await?;
            }
        }
    }
    for (v, vid) in variants.iter().zip(&created) {
        let prices: Vec<Value> = v.get("prices").and_then(Value::as_array).cloned().unwrap_or_default();
        let ps = create_price_set(tx, &prices).await?;
        wdb::link_create(tx, "product_variant_price_set", "pvps", ("variant_id", vid), ("price_set_id", &ps), &Obj::new()).await?;
    }
    Ok(created)
}

/// `updateProductVariantsWorkflow` pro varianty s `id` (`product_id` jen u dávky):
/// `updateVariants_` (`upsertWithReplace` zapíše vždy), zrušení skladu u
/// `manage_inventory: false`, ceny (`updatePriceSets_`). Vrací upravené id.
pub async fn update_variants(tx: &mut PgConnection, updates: &[Obj]) -> ApiResult<Vec<String>> {
    if updates.is_empty() {
        return Ok(vec![]);
    }
    let ids: Vec<String> = updates.iter().filter_map(|u| s(u, "id").map(String::from)).collect();
    let rows = sqlx::query("select id, product_id from product_variant where id = any($1) and deleted_at is null").bind(&ids).fetch_all(&mut *tx).await?;
    let found: HashMap<String, Option<String>> = rows.iter().map(|r| (r.get("id"), r.get("product_id"))).collect();
    if found.len() != updates.len() {
        let missing: Vec<String> = ids.iter().filter(|i| !found.contains_key(*i)).cloned().collect();
        return Err(invalid(format!("Cannot update non-existing variants with ids: {}", missing.join(", "))));
    }
    let has_options = updates.iter().any(|u| u.get("options").is_some_and(|o| !o.is_null()));
    let mut option_sets: HashMap<String, Option<Vec<String>>> = HashMap::new();
    if has_options {
        for u in updates {
            let vid = s(u, "id").unwrap_or("").to_string();
            let pid = s(u, "product_id").map(String::from).or_else(|| found.get(&vid).cloned().flatten()).unwrap_or_default();
            let opts = product_options(tx, &pid).await?;
            let allowed = allowed_values(tx, &pid).await?;
            let vals = assign_options(u, &opts, allowed.as_ref())?;
            if let Some(vals) = &vals {
                check_not_existing(tx, &pid, Some(&vid), vals).await?;
            }
            option_sets.insert(vid, vals);
        }
    }
    let mut out = Vec::new();
    for u in updates {
        let vid = s(u, "id").unwrap_or("").to_string();
        let mut ch = Obj::new();
        for k in VARIANT_FIELDS {
            if let Some(v) = u.get(k) {
                let v = if matches!(k, "allow_backorder" | "manage_inventory") { json!(as_bool(v)) } else { v.clone() };
                ch.insert(k.into(), v);
            }
        }
        wdb::force_update(tx, "product_variant", &vid, &ch).await?;
        if let Some(Some(vals)) = option_sets.get(&vid) {
            sqlx::query("delete from product_variant_option where variant_id = $1").bind(&vid).execute(&mut *tx).await?;
            for ov in vals {
                sqlx::query("insert into product_variant_option (variant_id, option_value_id) values ($1, $2)").bind(&vid).bind(ov).execute(&mut *tx).await?;
            }
        }
        // `dismissProductVariantsInventoryStep` (`manage_inventory === false`).
        if u.get("manage_inventory") == Some(&Value::Bool(false)) {
            dismiss_inventory(tx, &vid).await?;
        }
        if let Some(prices) = u.get("prices").and_then(Value::as_array) {
            if let Some(ps) = price_set_of(tx, &vid).await? {
                update_price_set(tx, &ps, prices).await?;
            }
        }
        out.push(vid);
    }
    Ok(out)
}

pub async fn price_set_of(tx: &mut PgConnection, vid: &str) -> ApiResult<Option<String>> {
    Ok(wdb::strings(tx, "select price_set_id from product_variant_price_set where variant_id = $1[1] and deleted_at is null", &[vid.to_string()]).await?.into_iter().next())
}

/// Odkazy varianty na skladové položky měkce pryč (položky zůstávají).
pub async fn dismiss_inventory(tx: &mut PgConnection, vid: &str) -> ApiResult<()> {
    let items = wdb::strings(tx, "select inventory_item_id from product_variant_inventory_item where variant_id = $1[1] and deleted_at is null", &[vid.to_string()]).await?;
    for item in items {
        wdb::link_dismiss(tx, "product_variant_inventory_item", ("variant_id", vid), ("inventory_item_id", &item)).await?;
    }
    Ok(())
}

/// `removeRemoteLink({variant_id})`: odkazy na sady cen (s kaskádou cen a pravidel)
/// a na skladové položky měkce.
pub async fn remove_variant_links(tx: &mut PgConnection, variant_ids: &[String]) -> ApiResult<()> {
    if variant_ids.is_empty() {
        return Ok(());
    }
    let psets = wdb::strings(tx, "select price_set_id from product_variant_price_set where variant_id = any($1) and deleted_at is null", variant_ids).await?;
    for table in ["product_variant_price_set", "product_variant_inventory_item"] {
        let ids = wdb::strings(tx, &format!("select id from {table} where variant_id = any($1) and deleted_at is null"), variant_ids).await?;
        wdb::soft_delete_ids(tx, table, &ids).await?;
    }
    let prices = wdb::strings(tx, "select id from price where price_set_id = any($1) and deleted_at is null", &psets).await?;
    wdb::soft_delete_ids(tx, "price", &prices).await?;
    let rules = wdb::strings(tx, "select id from price_rule where price_id = any($1) and deleted_at is null", &prices).await?;
    wdb::soft_delete_ids(tx, "price_rule", &rules).await?;
    wdb::soft_delete_ids(tx, "price_set", &psets).await?;
    Ok(())
}

/// Skladové položky spravovaných variant, které po smazání `deleting` nikomu nezůstanou
/// (`inventory.variants.every(v => mazané)`); s rezervací → chyba Medusy.
pub async fn inventory_to_delete(tx: &mut PgConnection, deleting: &[String]) -> ApiResult<Vec<String>> {
    let items = wdb::strings(
        tx,
        "select distinct l.inventory_item_id from product_variant_inventory_item l
           join product_variant v on v.id = l.variant_id and v.deleted_at is null and v.manage_inventory
           join inventory_item i on i.id = l.inventory_item_id and i.deleted_at is null
          where l.variant_id = any($1) and l.deleted_at is null
            and not exists (select 1 from product_variant_inventory_item o join product_variant ov on ov.id = o.variant_id and ov.deleted_at is null
                             where o.inventory_item_id = l.inventory_item_id and o.deleted_at is null and not (o.variant_id = any($1)))
          order by 1",
        deleting,
    )
    .await?;
    let reserved = wdb::strings(
        tx,
        "select inventory_item_id from inventory_level where inventory_item_id = any($1) and deleted_at is null
          group by inventory_item_id having sum(reserved_quantity) > 0 order by 1",
        &items,
    )
    .await?;
    if !reserved.is_empty() {
        return Err(invalid(format!("Cannot remove following inventory item(s) since they have reservations: [{}].", reserved.join(", "))));
    }
    Ok(items)
}

/// `deleteInventoryItemWorkflow`: úrovně a položky měkce.
pub async fn delete_inventory_items(tx: &mut PgConnection, items: &[String]) -> ApiResult<()> {
    let levels = wdb::strings(tx, "select id from inventory_level where inventory_item_id = any($1) and deleted_at is null", items).await?;
    wdb::soft_delete_ids(tx, "inventory_level", &levels).await?;
    wdb::soft_delete_ids(tx, "inventory_item", items).await?;
    Ok(())
}

/// `deleteProductVariantsWorkflow`.
pub async fn delete_variants(tx: &mut PgConnection, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let items = inventory_to_delete(tx, ids).await?;
    remove_variant_links(tx, ids).await?;
    delete_inventory_items(tx, &items).await?;
    wdb::soft_delete_ids(tx, "product_variant", ids).await?;
    Ok(())
}

/// Seznam objektů z pole těla.
pub fn objects(v: Option<&Value>) -> Vec<Obj> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_object().cloned()).collect()).unwrap_or_default()
}

/// Seznam textů z pole těla.
pub fn strings_of(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prices_merge_by_hash() {
        let p = vec![
            json!({ "currency_code": "CZK", "amount": 100 }),
            json!({ "currency_code": "eur", "amount": 4 }),
            json!({ "currency_code": "czk", "amount": 120 }),
            json!({ "currency_code": "czk", "amount": 90, "rules": { "region_id": "reg_1" } }),
        ];
        let n = normalize_prices(&p, Some("pset_1"), None);
        assert_eq!(n.len(), 3);
        assert_eq!(n[0]["amount"], json!(120));
        assert_eq!(n[0]["currency_code"], json!("czk"));
        assert_eq!(n[2]["rules_count"], json!(1));
    }
}

/// Ceny ceníku (`addPriceListPrices`): každá cena nese `price_set_id` (sada varianty),
/// `normalizePrices` přes všechny, pak řádky `price` (+ pravidla).
pub async fn insert_list_prices(tx: &mut PgConnection, list_id: &str, prices: &[Value]) -> ApiResult<Vec<String>> {
    let mut out = Vec::new();
    for e in normalize_prices(prices, None, Some(list_id)) {
        let ps = s(&e, "price_set_id").unwrap_or("").to_string();
        out.push(insert_normalized(tx, &ps, &e, Some(list_id)).await?);
    }
    Ok(out)
}
