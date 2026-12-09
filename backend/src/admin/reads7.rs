//! Admin díl 7 — poslední drobná čtení:
//!
//! - `GET /admin/made-to-order/orders/:id/notes` — deník výroby objednávky (`listProductionNotes`,
//!   od nejnovějšího, nejvýš 200; s `production_order_id` jen zápisy té zakázky + staré bez zakázky),
//! - `GET /admin/made-to-order/shipping-options` — volby dopravy pro zakázku s cenou po domluvě
//!   (osobní odběr napřed, pak česky podle názvu; cena = ceník bez podmínek v měně),
//! - `GET /admin/fulfillment-providers` — nativní seznam (`fulfillment_provider` přes `graph`,
//!   `stock_location_id` přes odkaz `location_fulfillment_provider`),
//! - `GET /admin/translations/settings` — Medusa 2.18 tuhle routu nemá (překlady vypnuté):
//!   express odpoví 404 „Cannot GET …“ v HTML.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use super::{
    query::{boolean, sub, text, Q},
    Cfg, NotFound,
};
use crate::{db::row_json, error::ApiResult, store::catalog::query_pairs, AppState};

// ── deník výroby ─────────────────────────────────────────────────────────────────

/// `commissionIdFromRequest` — `production_order_id` z dotazu (ořezaný text, jinak nic).
fn commission_id(raw: &[(String, String)]) -> Option<String> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == "production_order_id").map(|(_, v)| v).collect();
    // Opakovaný parametr je v expressu pole → není to text.
    match vals.as_slice() {
        [v] if !v.trim().is_empty() => Some(v.trim().to_string()),
        _ => None,
    }
}

pub async fn mto_notes(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> ApiResult<Json<Value>> {
    let raw = query_pairs(&req);
    let po = commission_id(&raw);
    let rows = sqlx::query("select * from production_note where order_id = $1 and deleted_at is null order by created_at desc limit 200")
        .bind(&order_id)
        .fetch_all(&state.db)
        .await?;
    let notes: Vec<Value> = rows
        .iter()
        .map(row_json)
        .filter(|n| match (&po, n.get("production_order_id").and_then(Value::as_str)) {
            (None, _) | (_, None) | (_, Some("")) => true,
            (Some(w), Some(p)) => p == w,
        })
        .map(|n| super::write::note_json(&n))
        .collect();
    Ok(Json(json!({ "production_order_id": po, "notes": notes })))
}

// ── volby dopravy pro zakázku ────────────────────────────────────────────────────

pub async fn mto_shipping_options(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Json<Value>> {
    let raw = query_pairs(&req);
    // `String(req.query.currency_code ?? "czk").toLowerCase()` — pole → „a,b“.
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == "currency_code").map(|(_, v)| v).collect();
    let currency = if vals.is_empty() { "czk".to_string() } else { vals.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(",").to_lowercase() };
    let opts = sqlx::query("select id, name, provider_id, data from shipping_option where deleted_at is null order by id").fetch_all(&state.db).await?;
    let prices = sqlx::query(
        "select l.shipping_option_id, p.id, p.amount::float8 as amount, p.currency_code,
                exists(select 1 from price_rule r where r.price_id = p.id and r.deleted_at is null) as has_rules
           from shipping_option_price_set l join price p on p.price_set_id = l.price_set_id and p.deleted_at is null
          where l.deleted_at is null order by p.id",
    )
    .fetch_all(&state.db)
    .await?;
    let mut out: Vec<(bool, String, Value)> = Vec::new();
    for o in opts.iter().map(row_json) {
        if o.get("data").and_then(|d| d.get("is_return")) == Some(&Value::Bool(true)) {
            continue;
        }
        let id = o.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let pickup = o.get("provider_id").and_then(Value::as_str).unwrap_or("").contains("pickup");
        let name = o.get("name").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| "Doprava".into());
        let price = prices
            .iter()
            .map(row_json)
            .find(|p| {
                p.get("shipping_option_id").and_then(Value::as_str) == Some(id.as_str())
                    && p.get("currency_code").and_then(Value::as_str).unwrap_or("").to_lowercase() == currency
                    && p.get("has_rules") != Some(&Value::Bool(true))
            })
            .and_then(|p| p.get("amount").and_then(Value::as_f64))
            .map(super::merchant_orders::jn)
            .unwrap_or(Value::Null);
        out.push((pickup, name.clone(), json!({ "id": id, "name": name, "personal_pickup": pickup, "price": price })));
    }
    // Osobní odběr napřed, pak `localeCompare(…, "cs")` (stabilní řazení jako V8).
    out.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| crate::jobs::watches::cs_compare(&a.1, &b.1)));
    Ok(Json(json!({ "shipping_options": out.into_iter().map(|x| x.2).collect::<Vec<_>>() })))
}

// ── poskytovatelé dopravy ────────────────────────────────────────────────────────

pub static FULFILLMENT_PROVIDERS: Cfg = Cfg {
    entity: "fulfillment_provider",
    plural: "fulfillment_providers",
    single: "fulfillment_provider",
    defaults: &["id", "is_enabled"],
    retrieve_defaults: None,
    limit: 50,
    filters: &[
        Q,
        text("id"),
        boolean("is_enabled"),
        // `maybeApplyLinkFilter` přes odkaz skladu → `id` poskytovatelů.
        sub("stock_location_id", "{a}.id in (select l.fulfillment_provider_id from location_fulfillment_provider l where l.deleted_at is null and l.stock_location_id = any($X))"),
    ],
    not_found: NotFound::Msg("Fulfillment provider with id: {id} not found"),
};

// ── překlady (v 2.18 neexistuje) ─────────────────────────────────────────────────

/// express `finalhandler`: 404 s HTML „Cannot GET <cesta>“ (cesta bez dotazu).
pub async fn translations_settings(req: Request) -> Response {
    let path = req.uri().path().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;");
    let body = format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot GET {path}</pre>\n</body>\n</html>\n"
    );
    (
        StatusCode::NOT_FOUND,
        [
            (header::CONTENT_SECURITY_POLICY, "default-src 'none'"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
        ],
        body,
    )
        .into_response()
}
