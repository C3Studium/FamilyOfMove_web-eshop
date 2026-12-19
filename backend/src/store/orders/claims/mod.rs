//! Reklamace, vrácení a odstoupení — zákaznická strana modulu „Reklamace a zrušení“
//! (`backend/src/api/store/orders/[id]/claims`, `store/return-requests`,
//! `store/withdrawals`, `lib/claims/*`).
//!
//! - `GET /store/orders/:id/claims?token=` — kontext stránky (brána odstoupení, položky,
//!   žádosti) — `buildClaimsContext`,
//! - `POST /store/orders/:id/claims` — založení žádosti (`intake.rs`),
//! - `POST /store/return-requests` — záložní cesta (číslo objednávky + e-mail),
//! - `POST /store/withdrawals` — veřejný formulář odstoupení (`public_withdrawal.rs`).
//!
//! Auto-zrušení (§ 13.1: odstoupení / vrácení nezaplacené a neodeslané objednávky
//! se rovnou schválí a objednávka zruší) potřebuje `cancelOrderWorkflow` Medusy se všemi
//! jeho subscribery — takový požadavek Rust pozná předem a celý ho předá Meduse.

pub mod intake;
pub mod order;
pub mod protocol;
pub mod public_withdrawal;
pub mod rules;

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use serde_json::{json, Map, Value};

use self::rules::*;
use super::access::{single_param, verify_order_token};
use crate::{
    error::{ApiError, ApiResult},
    store::catalog::query_pairs,
    AppState,
};

pub const BAD_LINK: &str = "Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo se nám ozvěte.";

fn iso_of(v: Option<&Value>) -> Value {
    iso(to_date(v))
}

/// `serializeClaim`.
pub fn serialize_claim(r: &Value) -> Value {
    let refunded = request_refunded_total(r);
    let line_items = match r.get("line_items") {
        Some(Value::Array(a)) if !a.is_empty() => json!(claim_line_items_of(r.get("line_items"))),
        _ => Value::Null,
    };
    json!({
        "id": r["id"],
        "kind": r.get("kind").cloned().unwrap_or(Value::Null),
        "status": r.get("status").cloned().unwrap_or(Value::Null),
        "created_at": iso_of(r.get("created_at")),
        "submitted_at": match iso_of(r.get("submitted_at")) { Value::Null => iso_of(r.get("created_at")), v => v },
        "channel": r.get("channel").cloned().unwrap_or(Value::Null),
        "takeover_at": iso_of(r.get("takeover_at")),
        "resolve_by": iso_of(r.get("resolve_by")),
        "requested_resolution": r.get("requested_resolution").cloned().unwrap_or(Value::Null),
        "resolution": r.get("resolution").cloned().unwrap_or(Value::Null),
        "protocol_url": r.get("protocol_url").cloned().unwrap_or(Value::Null),
        "refund_amount": if refunded != 0.0 { crate::db::num_json(refunded) } else { Value::Null },
        "refunds": request_refunds(r),
        "goods_received_at": iso_of(r.get("goods_received_at")),
        "goods_tracking": r.get("goods_tracking").cloned().unwrap_or(Value::Null),
        "resolved_at": iso_of(r.get("resolved_at")),
        "decision_note": if s(r, "status") == Some("rejected") { r.get("decision_note").cloned().unwrap_or(Value::Null) } else { Value::Null },
        "reason": r.get("reason").cloned().unwrap_or(Value::Null),
        "line_items": line_items,
        "damage_cause": if is_damage_cause(s(r, "damage_cause")) { r["damage_cause"].clone() } else { Value::Null },
        "refund_account": stored_refund_account(r.get("refund_account")).map(Value::from).unwrap_or(Value::Null),
    })
}

/// `orderCustomerName`.
pub fn order_customer_name(order: &Value) -> Option<String> {
    for k in ["customer", "shipping_address", "billing_address"] {
        let src = order.get(k);
        let name = ["first_name", "last_name"]
            .iter()
            .filter_map(|f| src.and_then(|s| s.get(*f)).and_then(Value::as_str).filter(|p| !p.trim().is_empty()))
            .collect::<Vec<_>>()
            .join(" ");
        let name = name.trim();
        if !name.is_empty() {
            return Some(name.to_string());
        }
    }
    None
}

/// Nastavení obchodu: adresa a pokyny pro vrácení (`getMerchantSettings`).
pub async fn return_settings(db: &sqlx::PgPool) -> (Option<String>, Option<String>) {
    match crate::provoz::settings::load(db).await {
        Ok(s) => {
            let addr = s.raw.get("return_address").and_then(Value::as_str).map(String::from).unwrap_or_else(|| "Radek Keclík\nMírové náměstí 1396\n397 01 Písek".into());
            let instr = s.raw.get("return_instructions").and_then(Value::as_str).map(String::from).unwrap_or_default();
            (Some(addr), Some(instr))
        }
        Err(_) => (None, None),
    }
}

/// `buildWithdrawalContext`.
fn withdrawal_context(order: &Value, return_address: &str) -> Value {
    let t = withdrawal_timing(order);
    let refund = refund_method_kind(order);
    let display = match order.get("display_id") {
        Some(Value::Null) | None => String::new(),
        Some(v) => crate::body::js_string(v),
    };
    json!({
        "order_display_id": display,
        "currency_code": currency_of(order),
        "order_date": iso_of(order.get("created_at")),
        "order_date_text": prague_date(to_date(order.get("created_at"))),
        "customer_name": order_customer_name(order),
        "email": order.get("email").cloned().unwrap_or(Value::Null),
        "goods_shipped": goods_shipped(order),
        "takeover_at": iso(t.takeover_at),
        "takeover_basis": t.basis,
        "takeover_text": takeover_text(&t, "cs"),
        "shipped_at": iso(t.shipped_at),
        "deadline": iso(t.deadline),
        "deadline_text": t.deadline.map(|d| json!(prague_datetime(Some(d)))).unwrap_or(Value::Null),
        "items": withdrawal_items_of(order),
        "refund_method": refund,
        "refund_method_text": refund_method_text(refund, None, "cs"),
        "return_address": return_address,
    })
}

/// `buildClaimsContext`.
pub async fn build_context(db: &sqlx::PgPool, order: &Value, rows: &[Value]) -> Value {
    let (addr, instr) = return_settings(db).await;
    let mut out: Map<String, Value> = withdrawal_gate(order, rows, Utc::now());
    let address = withdrawal_return_address(addr.as_deref());
    out.insert("return_address".into(), json!(address));
    out.insert(
        "return_instructions".into(),
        instr.map(|i| i.trim().to_string()).filter(|i| !i.is_empty()).map(Value::from).unwrap_or(Value::Null),
    );
    out.insert("all_made_to_order".into(), json!(all_made_to_order(order)));
    let items = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let views: Vec<Value> = order_items_for_claims(order)
        .into_iter()
        .map(|mut v| {
            let src = items.iter().find(|i| i.get("id") == v.get("id"));
            v["is_made_to_order"] = json!(is_mto_item(src));
            v
        })
        .collect();
    out.insert("order_items".into(), json!(views));
    out.insert("refund_account_needed".into(), json!(refund_account_needed(order)));
    out.insert("order_status".into(), order.get("status").cloned().unwrap_or(Value::Null));
    out.insert("withdrawal".into(), withdrawal_context(order, &address));
    out.insert("requests".into(), json!(rows.iter().map(serialize_claim).collect::<Vec<_>>()));
    Value::Object(out)
}

/// `GET /store/orders/:id/claims?token=`.
pub async fn context(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    if !verify_order_token(&state.cfg, &order_id, single_param(&raw, "token")) {
        return Err(ApiError::Unauthorized(BAD_LINK.into()));
    }
    let order = order::load(&state.db, &order_id).await?.ok_or_else(|| ApiError::NotFound("Objednávka nebyla nalezena.".into()))?;
    let rows = order::list_claims(&state.db, &order_id).await?;
    Ok(Json(build_context(&state.db, &order, &rows).await).into_response())
}

/// Množství z těla jako `z.coerce.number()` (číslo, text čísla).
pub fn coerce_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok()
            }
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
    .filter(|f| f.is_finite())
}

