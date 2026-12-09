//! Ceníky v adminu (`/admin/price-lists`, `/:id`, `/:id/prices`).
//!
//! Odpověď ceníku = `transformPriceList`: `price_list_rules` → `rules` (`{atribut: hodnoty}`),
//! `prices` → `buildPriceSetPricesForCore` (bez `price_set`, `price_rules`; s `variant_id`
//! a `rules`, když se načetly).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{
    list_rows, not_found, retrieve_row, single, Cfg, NotFound,
    query::{date, proxied, text, FilterDef, QueryError, Q},
};
use crate::{store::catalog::query_pairs, AppState};

pub static PRICE_LISTS: Cfg = Cfg {
    entity: "price_list",
    plural: "price_lists",
    single: "price_list",
    defaults: &[
        "id", "type", "description", "title", "status", "starts_at", "ends_at", "created_at", "updated_at", "deleted_at", "metadata",
        "price_list_rules.value", "price_list_rules.attribute",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[Q, text("id"), date("starts_at"), date("ends_at"), text("status"), proxied("rules_count")],
    not_found: NotFound::Msg("Price list with id: {id} was not found"),
};

pub static PRICE_LIST_PRICES: Cfg = Cfg {
    entity: "price",
    plural: "prices",
    single: "price",
    defaults: &[
        "id", "currency_code", "amount", "min_quantity", "max_quantity", "created_at", "deleted_at", "updated_at", "price_set.variant.id",
        "price_rules.value", "price_rules.attribute",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[] as &[FilterDef],
    not_found: NotFound::Empty,
};

/// `buildPriceListRules` + `buildPriceSetPricesForCore`.
fn transform(mut v: Value) -> Value {
    let Some(m) = v.as_object_mut() else { return v };
    if let Some(Value::Array(rules)) = m.remove("price_list_rules") {
        let mut out = Map::new();
        for r in rules {
            if let Some(attr) = r.get("attribute").and_then(Value::as_str) {
                let val = match r.get("value") {
                    Some(Value::Null) | None => json!([]),
                    Some(v) => v.clone(),
                };
                out.insert(attr.to_string(), val);
            }
        }
        m.insert("rules".into(), Value::Object(out));
    }
    if let Some(Value::Array(prices)) = m.get_mut("prices") {
        for p in prices.iter_mut() {
            let Some(pm) = p.as_object_mut() else { continue };
            let rules = pm.remove("price_rules").map(|r| {
                let mut out = Map::new();
                if let Value::Array(list) = r {
                    for x in list {
                        if let Some(attr) = x.get("attribute").and_then(Value::as_str) {
                            out.insert(attr.to_string(), x.get("value").cloned().unwrap_or(Value::Null));
                        }
                    }
                }
                Value::Object(out)
            });
            let variant = pm.remove("price_set").and_then(|ps| ps.get("variant").and_then(|v| v.get("id")).cloned());
            if let Some(v) = variant {
                pm.insert("variant_id".into(), v);
            }
            if let Some(r) = rules {
                pm.insert("rules".into(), r);
            }
        }
    }
    v
}

async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    match list_rows(&state, &PRICE_LISTS, &raw, None).await {
        Ok((items, count, offset, limit)) => {
            let items: Vec<Value> = items.into_iter().map(transform).collect();
            Json(json!({ "price_lists": items, "count": count, "offset": offset, "limit": limit })).into_response()
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    match retrieve_row(&state, &PRICE_LISTS, &id, &raw, &[]).await {
        Ok(Some(v)) => single("price_list", transform(v)),
        Ok(None) => not_found(PRICE_LISTS.not_found, &id),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

async fn prices(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let extra = format!("{{a}}.price_list_id = '{}'", id.replace('\'', "''"));
    match list_rows(&state, &PRICE_LIST_PRICES, &raw, Some(extra)).await {
        Ok((items, count, offset, limit)) => Json(json!({ "prices": items, "count": count, "offset": offset, "limit": limit })).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/price-lists", get(list))
        .route("/admin/price-lists/{id}", get(retrieve))
        .route("/admin/price-lists/{id}/prices", get(prices))
}
