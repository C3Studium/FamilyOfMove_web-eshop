//! Možnost dopravy — `GET` a `POST /admin/shipping-options/:id` (jádro Medusy).
//!
//! Admin volá jen úpravu cen (stránka „Doprava a platba“: `{prices: [{id, currency_code |
//! region_id, amount}]}`) — `updateShippingOptionsWorkflow`:
//! - `validateShippingOptionPricesStep`: regiony z cen musí existovat, u počítané volby
//!   (`calculated`) se ceny zahodí,
//! - `upsertShippingOptionsStep`: název (jiné vlastnosti volby admin neposílá),
//! - `setShippingOptionsPricesStep` → `pricing.updatePriceSets(price_set_id, {prices})`:
//!   cena s `id` se přepíše (`updated_at` i beze změny), bez `id` se založí, ostatní ceny sady
//!   (bez ceníku) se smažou natvrdo; cena s `region_id` = měna regionu + pravidlo `region_id`.
//!   Sada ani volba se nezmění (ověřeno proti Meduse: `price_set.updated_at` zůstává).
//! - odpověď `refetchShippingOption` (výchozí pole jako seznam).

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, wdb};
use crate::{
    admin::{query::QueryError, retrieve_row, single, SHIPPING_OPTIONS},
    error::{ApiError, ApiResult},
    ids,
    store::catalog::query_pairs,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/shipping-options/{id}", get(retrieve).post(update))
}

async fn respond(state: &AppState, id: &str, q: &[(String, String)]) -> Response {
    match retrieve_row(state, &SHIPPING_OPTIONS, id, q, &[]).await {
        Ok(Some(v)) => single("shipping_option", v),
        Ok(None) => ApiError::NotFound(format!("Shipping Option with id: {id} not found")).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => ApiError::Invalid("Unsupported query parameters".into()).into_response(),
    }
}

async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let q = query_pairs(&req);
    respond(&state, &id, &q).await
}

/// Cena ze vstupu po `buildPrices`: měna (z regionu) + pravidla.
struct PriceIn {
    id: Option<String>,
    currency_code: String,
    amount: Value,
    rules: Vec<(String, String, String)>,
}

fn parse_prices(v: &Value) -> Result<Vec<(Option<String>, Option<String>, Option<String>, Value, Vec<(String, String, String)>)>, String> {
    let Some(a) = v.as_array() else { return Err("Expected type: 'array' for field 'prices'".into()) };
    let mut out = Vec::new();
    for (i, p) in a.iter().enumerate() {
        let Some(o) = p.as_object() else { return Err(format!("prices[{i}] must be an object")) };
        let s = |k: &str| -> Result<Option<String>, String> {
            match o.get(k) {
                None => Ok(None),
                Some(Value::String(s)) => Ok(Some(s.clone())),
                Some(_) => Err(format!("prices[{i}].{k} must be a string")),
            }
        };
        if o.keys().any(|k| !["id", "currency_code", "region_id", "amount", "rules"].contains(&k.as_str())) || (o.contains_key("currency_code") && o.contains_key("region_id")) {
            return Err(format!("prices[{i}] has unrecognized fields"));
        }
        let amount = match o.get("amount") {
            None => Value::Null,
            Some(Value::Number(n)) => Value::Number(n.clone()),
            Some(_) => return Err(format!("prices[{i}].amount must be a number")),
        };
        // `AdminPriceRules`: `[{attribute, operator, value}]`.
        let mut rules = Vec::new();
        if let Some(r) = o.get("rules") {
            let Some(ra) = r.as_array() else { return Err(format!("prices[{i}].rules must be an array")) };
            for x in ra {
                let (Some(a), Some(op), Some(val)) = (x.get("attribute").and_then(Value::as_str), x.get("operator").and_then(Value::as_str), x.get("value")) else {
                    return Err(format!("prices[{i}].rules must contain attribute, operator and value"));
                };
                rules.push((a.to_string(), op.to_string(), crate::body::js_string(val)));
            }
        }
        out.push((s("id")?, s("currency_code")?, s("region_id")?, amount, rules));
    }
    Ok(out)
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    // Admin posílá jen ceny (a případně název); ostatní vlastnosti volby (pravidla, typ,
    // poskytovatel, profil) se v adminu nemění.
    if let Some(k) = body.keys().find(|k| !["prices", "name"].contains(&k.as_str())) {
        return ApiError::Invalid(format!("Updating '{k}' of a shipping option is not supported")).into_response();
    }
    if body.get("name").is_some_and(|n| !n.is_string()) {
        return ApiError::Invalid("Expected type: 'string' for field 'name'".into()).into_response();
    }
    let prices = match body.get("prices").map(parse_prices).transpose() {
        Ok(p) => p,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    match update_option(&state, &id, body.get("name").and_then(Value::as_str), prices).await {
        Ok(()) => respond(&state, &id, &raw.query()).await,
        Err(e) => e.into_response(),
    }
}

type Prices = Vec<(Option<String>, Option<String>, Option<String>, Value, Vec<(String, String, String)>)>;

async fn update_option(state: &AppState, id: &str, name: Option<&str>, prices: Option<Prices>) -> ApiResult<()> {
    let mut tx = state.db.begin().await?;
    let Some(option) = wdb::get(&mut tx, "shipping_option", id).await?.filter(|o| o.get("deleted_at").is_none_or(Value::is_null)) else {
        // `upsertShippingOptions` s neexistujícím id.
        return Err(ApiError::NotFound(format!("ShippingOption with id \"{id}\" not found")));
    };
    // Regiony z cen (`validateShippingOptionPricesStep` — jen u ploché ceny).
    let calculated = option.get("price_type").and_then(Value::as_str) == Some("calculated");
    let mut regions: Map<String, Value> = Map::new();
    if let Some(p) = &prices {
        let ids: Vec<String> = p.iter().filter_map(|x| x.2.clone()).collect::<HashSet<_>>().into_iter().collect();
        if !ids.is_empty() {
            let rows = wdb::rows(&mut tx, "select id, currency_code from region where id = any($1) and deleted_at is null", &ids).await?;
            for r in rows {
                if let (Some(i), Some(c)) = (wdb::s(&r, "id"), r.get("currency_code")) {
                    regions.insert(i.to_string(), c.clone());
                }
            }
            if !calculated {
                let mut missing: Vec<&String> = ids.iter().filter(|i| !regions.contains_key(*i)).collect();
                missing.sort();
                if !missing.is_empty() {
                    let list = missing.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ");
                    return Err(ApiError::Invalid(format!("Cannot create prices for non-existent regions. Region with ids [{list}] were not found.")));
                }
            }
        }
    }
    if let Some(n) = name {
        let mut ch = Map::new();
        ch.insert("name".into(), json!(n));
        wdb::update(&mut tx, "shipping_option", &option, &ch).await?;
    }
    if let Some(prices) = prices {
        let input: Vec<PriceIn> = if calculated {
            Vec::new()
        } else {
            prices
                .into_iter()
                .map(|(pid, cur, region, amount, mut rules)| {
                    let currency_code = match &region {
                        Some(r) => regions.get(r).and_then(Value::as_str).unwrap_or("").to_string(),
                        None => cur.unwrap_or_default(),
                    };
                    if let Some(r) = region {
                        rules.insert(0, ("region_id".into(), "eq".into(), r));
                    }
                    PriceIn { id: pid, currency_code, amount, rules }
                })
                .collect()
        };
        let sets = wdb::strings(&mut tx, "select price_set_id from shipping_option_price_set where shipping_option_id = $1[1] and deleted_at is null", &[id.to_string()]).await?;
        if let Some(ps) = sets.first() {
            set_prices(&mut tx, ps, &input).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

fn raw_amount(v: &Value) -> Value {
    if v.is_null() {
        Value::Null
    } else {
        json!({ "value": crate::body::js_string(v), "precision": 20 })
    }
}

/// `pricing.updatePriceSets(ps, {prices})` pro ceny bez ceníku.
async fn set_prices(tx: &mut sqlx::PgConnection, ps: &str, prices: &[PriceIn]) -> ApiResult<()> {
    let existing = wdb::strings(tx, "select id from price where price_set_id = $1[1] and price_list_id is null and deleted_at is null", &[ps.to_string()]).await?;
    let mut keep = HashSet::new();
    for p in prices {
        let price_id = match p.id.as_deref().filter(|i| existing.iter().any(|e| e == i)) {
            Some(pid) => {
                keep.insert(pid.to_string());
                let mut ch = Map::new();
                ch.insert("currency_code".into(), json!(p.currency_code.to_lowercase()));
                ch.insert("amount".into(), p.amount.clone());
                ch.insert("raw_amount".into(), raw_amount(&p.amount));
                ch.insert("rules_count".into(), json!(p.rules.len()));
                wdb::force_update(tx, "price", pid, &ch).await?;
                pid.to_string()
            }
            None => {
                let pid = super::products::insert_price(tx, ps, &json!({ "currency_code": p.currency_code, "amount": p.amount }), None).await?;
                if !p.rules.is_empty() {
                    let mut ch = Map::new();
                    ch.insert("rules_count".into(), json!(p.rules.len()));
                    wdb::force_update(tx, "price", &pid, &ch).await?;
                }
                pid
            }
        };
        // Pravidla ceny se nahradí (`upsertWithReplace` s `price_rules`).
        let old = wdb::rows(tx, "select * from price_rule where price_id = $1[1] and deleted_at is null", &[price_id.clone()]).await?;
        let mut used = HashSet::new();
        for (attribute, operator, value) in &p.rules {
            let same = old.iter().find(|r| wdb::s(r, "attribute") == Some(attribute) && wdb::s(r, "operator") == Some(operator) && wdb::s(r, "value") == Some(value));
            match same.and_then(|r| wdb::s(r, "id")) {
                Some(rid) => {
                    used.insert(rid.to_string());
                }
                None => {
                    let mut row = Map::new();
                    row.insert("id".into(), json!(ids::entity_id("prule")));
                    row.insert("price_id".into(), json!(price_id));
                    row.insert("attribute".into(), json!(attribute));
                    row.insert("operator".into(), json!(operator));
                    row.insert("value".into(), json!(value));
                    row.insert("priority".into(), json!(0));
                    wdb::insert(tx, "price_rule", &row).await?;
                }
            }
        }
        let gone: Vec<String> = old.iter().filter_map(|r| wdb::s(r, "id")).filter(|i| !used.contains(*i)).map(String::from).collect();
        wdb::hard_delete_ids(tx, "price_rule", &gone).await?;
    }
    let gone: Vec<String> = existing.into_iter().filter(|e| !keep.contains(e)).collect();
    let rules = wdb::strings(tx, "select id from price_rule where price_id = any($1)", &gone).await?;
    wdb::hard_delete_ids(tx, "price_rule", &rules).await?;
    wdb::hard_delete_ids(tx, "price", &gone).await?;
    Ok(())
}
