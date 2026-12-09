//! Vlastní čtecí routy projektu (`backend/src/api/admin/**`) — admin díl 2.
//! Jen ty, které jsou čisté čtení z databáze (bez externích služeb).

use std::sync::Arc;

use axum::{extract::State, Json};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};

use crate::{error::ApiResult, AppState};

/// `CLAIM_STATUSES` (`lib/claims/constants.ts`).
const CLAIM_STATUSES: &[&str] = &["pending", "approved", "received", "resolved", "rejected", "cancelled"];
/// `OPEN_STATUSES`.
const OPEN_STATUSES: &[&str] = &["pending", "approved", "received"];

/// `GET /admin/return-requests/counts` — počty žádostí podle stavu a otevřené po lhůtě.
pub async fn return_requests_counts(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let rows: Vec<(Option<String>, Option<DateTime<Utc>>)> =
        sqlx::query_as("select status::text, resolve_by from return_request where deleted_at is null").fetch_all(&state.db).await?;
    let mut counts = Map::new();
    for s in CLAIM_STATUSES {
        counts.insert((*s).into(), json!(0));
    }
    let now = Utc::now();
    let mut overdue = 0;
    for (status, resolve_by) in rows {
        let status = status.unwrap_or_default();
        if let Some(Value::Number(n)) = counts.get(&status) {
            let n = n.as_i64().unwrap_or(0) + 1;
            counts.insert(status.clone(), json!(n));
        }
        if OPEN_STATUSES.contains(&status.as_str()) && resolve_by.is_some_and(|d| d < now) {
            overdue += 1;
        }
    }
    counts.insert("overdue".into(), json!(overdue));
    Ok(Json(Value::Object(counts)))
}

/// `GET /admin/merchant-orders/backfill` — kolik objednávek nemá stav pro přehled
/// (`merchant_order_state`). Medusa prochází nejnovější objednávky po 200, nejvýš 5 000.
pub async fn merchant_orders_backfill(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    const MAX: i64 = 5_000;
    let (scanned, missing): (i64, i64) = sqlx::query_as(
        r#"with o as (select id from "order" where is_draft_order = false and deleted_at is null order by created_at desc limit $1)
           select (select count(*) from o),
                  (select count(*) from o where not exists (
                      select 1 from merchant_order_state s where s.order_id = o.id and s.deleted_at is null))"#,
    )
    .bind(MAX)
    .fetch_one(&state.db)
    .await?;
    Ok(Json(json!({ "scanned": scanned, "missing": missing, "truncated": scanned >= MAX })))
}

// ── dárkové poukazy (`/admin/gift-vouchers`, `lib/gift-voucher-view.ts`) ──────────────

/// `signGiftVoucherToken`: HMAC-SHA256(`gift-voucher:<id>`), prvních 32 hex znaků.
fn voucher_token(id: &str) -> Option<String> {
    use hmac::{Hmac, Mac};
    let secret = std::env::var("JWT_SECRET").ok().filter(|s| !s.is_empty()).or_else(|| std::env::var("COOKIE_SECRET").ok().filter(|s| !s.is_empty()))?;
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(format!("gift-voucher:{id}").as_bytes());
    let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    Some(hex[..32].to_string())
}

/// `giftVoucherLink(id) || giftVoucherPath(id)`.
fn voucher_page_url(state: &AppState, id: &str) -> Value {
    let Some(token) = voucher_token(id) else { return Value::Null };
    let country = std::env::var("STOREFRONT_COUNTRY").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "cz".into()).to_lowercase();
    let base = state.cfg.storefront_public_url.as_deref().map(|b| b.trim_end_matches('/').to_string()).filter(|b| !b.is_empty());
    Value::String(match base {
        Some(b) => format!("{b}/{country}/poukaz/{id}?token={token}"),
        None => format!("/{country}/poukaz/{id}?token={token}"),
    })
}

pub(crate) fn voucher_state(v: &Map<String, Value>, now: DateTime<Utc>) -> &'static str {
    let truthy = |k: &str| v.get(k).is_some_and(|x| !x.is_null() && x != &Value::Bool(false) && x != &json!(""));
    if truthy("refunded_at") {
        return "refunded";
    }
    if v.get("status").and_then(Value::as_str) == Some("cancelled") {
        return "cancelled";
    }
    if v.get("payment_status").and_then(Value::as_str) != Some("paid") {
        return "pending_payment";
    }
    if v.get("balance").and_then(Value::as_f64).unwrap_or(0.0) <= 0.0 {
        return "used";
    }
    let until = v.get("valid_until").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok());
    if until.is_none_or(|u| u < now) {
        return "expired";
    }
    "active"
}

pub(crate) fn serialize_voucher(state: &AppState, v: &Map<String, Value>, redemptions: &[Map<String, Value>], now: DateTime<Utc>) -> Value {
    let g = |k: &str| v.get(k).cloned().unwrap_or(Value::Null);
    let st = voucher_state(v, now);
    let label = match st {
        "pending_payment" => "Čeká na platbu",
        "active" => "Platný",
        "used" => "Vyčerpaný",
        "expired" => "Propadlý",
        "cancelled" => "Zrušený",
        _ => "Peníze vráceny",
    };
    let method = v.get("payment_method").and_then(Value::as_str).unwrap_or_default();
    let method_label = match method {
        "cash" => json!("Hotově"),
        "transfer" => json!("Převodem na účet"),
        "comgate" => json!("Online platebním odkazem"),
        "order" => json!("Objednávkou v obchodě"),
        _ => g("payment_method"),
    };
    let mut reds: Vec<&Map<String, Value>> = redemptions.iter().collect();
    // Stabilní řazení podle času (nejnovější první) jako `Array#sort` v JS.
    reds.sort_by(|a, b| {
        let t = |m: &Map<String, Value>| m.get("created_at").and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp_millis()).unwrap_or(0);
        t(b).cmp(&t(a))
    });
    let reds: Vec<Value> = reds
        .into_iter()
        .map(|r| {
            let g = |k: &str| r.get(k).cloned().unwrap_or(Value::Null);
            json!({ "id": g("id"), "amount": g("amount"), "order_id": g("order_id"), "note": g("note"), "created_at": g("created_at"),
                    "reversed_at": g("reversed_at"), "reverse_note": g("reverse_note") })
        })
        .collect();
    let id = v.get("id").and_then(Value::as_str).unwrap_or_default();
    json!({
        "id": g("id"), "code": g("code"), "kind": g("kind"), "initial_value": g("initial_value"), "balance": g("balance"),
        "currency_code": g("currency_code"), "valid_until": g("valid_until"), "recipient_name": g("recipient_name"),
        "recipient_email": g("recipient_email"), "dedication": g("dedication"), "buyer_name": g("buyer_name"), "buyer_email": g("buyer_email"),
        "buyer_phone": g("buyer_phone"), "note": g("note"), "payment_method": g("payment_method"), "payment_method_label": method_label,
        "payment_status": g("payment_status"), "paid_at": g("paid_at"), "payment_url": g("payment_url"), "order_id": g("order_id"),
        "status": g("status"), "cancelled_at": g("cancelled_at"), "refunded_at": g("refunded_at"), "refund_note": g("refund_note"),
        "order_line_item_id": g("order_line_item_id"), "sent_at": g("sent_at"), "sent_to": g("sent_to"), "created_at": g("created_at"),
        "state": st, "state_label": label, "page_url": voucher_page_url(state, id), "redemptions": reds,
    })
}

/// `GET /admin/gift-vouchers/:id` — jeden poukaz s historií uplatnění, stavem a odkazem na stránku poukazu.
pub async fn gift_voucher(State(state): State<Arc<AppState>>, axum::extract::Path(id): axum::extract::Path<String>) -> ApiResult<Json<Value>> {
    use crate::db::row_json;
    let pool = &state.db;
    let v = sqlx::query("select * from gift_voucher where id = $1 and deleted_at is null").bind(&id).fetch_optional(pool).await?.map(|r| row_json(&r));
    let Some(v) = v else {
        return Err(crate::error::ApiError::NotFound(format!("Dárkový poukaz {id} nenalezen.")));
    };
    let reds: Vec<Map<String, Value>> = sqlx::query("select * from gift_voucher_redemption where voucher_id = $1 and deleted_at is null order by id").bind(&id).fetch_all(pool).await?.iter().map(row_json).collect();
    Ok(Json(json!({ "gift_voucher": serialize_voucher(&state, &v, &reds, Utc::now()) })))
}

/// `GET /admin/gift-vouchers` (`?q=`, `?order_id=` koupené v objednávce, `?used_in_order_id=` uplatněné).
pub async fn gift_vouchers(State(state): State<Arc<AppState>>, axum::extract::Query(q): axum::extract::Query<std::collections::HashMap<String, String>>) -> ApiResult<Json<Value>> {
    use crate::db::row_json;
    let pool = &state.db;
    let now = Utc::now();
    let used_in = q.get("used_in_order_id").map(|s| s.trim().to_string()).unwrap_or_default();
    let order_id = q.get("order_id").map(|s| s.trim().to_string()).unwrap_or_default();
    let vouchers: Vec<Map<String, Value>> = if !used_in.is_empty() {
        sqlx::query(
            "select * from gift_voucher where deleted_at is null and id in (select voucher_id from gift_voucher_redemption where order_id = $1 and deleted_at is null) \
             order by created_at desc",
        )
        .bind(&used_in)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .collect()
    } else if !order_id.is_empty() {
        sqlx::query("select * from gift_voucher where deleted_at is null and order_id = $1 order by created_at desc").bind(&order_id).fetch_all(pool).await?.iter().map(row_json).collect()
    } else {
        sqlx::query("select * from gift_voucher where deleted_at is null order by created_at desc").fetch_all(pool).await?.iter().map(row_json).collect()
    };
    let ids: Vec<String> = vouchers.iter().filter_map(|v| v.get("id").and_then(Value::as_str).map(String::from)).collect();
    let mut reds: std::collections::HashMap<String, Vec<Map<String, Value>>> = Default::default();
    for r in sqlx::query("select * from gift_voucher_redemption where voucher_id = any($1) and deleted_at is null order by id").bind(&ids).fetch_all(pool).await?.iter().map(row_json) {
        if let Some(v) = r.get("voucher_id").and_then(Value::as_str) {
            reds.entry(v.to_string()).or_default().push(r.clone());
        }
    }
    let ser = |v: &Map<String, Value>| {
        let id = v.get("id").and_then(Value::as_str).unwrap_or_default();
        serialize_voucher(&state, v, reds.get(id).map(Vec::as_slice).unwrap_or(&[]), now)
    };
    if !used_in.is_empty() || !order_id.is_empty() {
        return Ok(Json(json!({ "gift_vouchers": vouchers.iter().map(ser).collect::<Vec<_>>() })));
    }
    let needle_raw = q.get("q").map(|s| s.trim().to_string()).unwrap_or_default();
    let needle = needle_raw.to_lowercase();
    let code_needle: String = needle_raw.to_uppercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let all: Vec<Value> = vouchers.iter().map(ser).collect();
    let filtered: Vec<Value> = if needle_raw.is_empty() {
        all.clone()
    } else {
        vouchers
            .iter()
            .zip(all.iter())
            .filter(|(v, _)| {
                ["code", "recipient_name", "recipient_email", "buyer_name", "buyer_email", "buyer_phone"].iter().any(|k| {
                    v.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()).is_some_and(|f| f.to_lowercase().contains(&needle) || f == code_needle)
                })
            })
            .map(|(_, s)| s.clone())
            .collect()
    };
    let active: Vec<&Value> = all.iter().filter(|v| v["state"] == "active").collect();
    let outstanding: f64 = active.iter().map(|v| v["balance"].as_f64().unwrap_or(0.0)).sum();
    Ok(Json(json!({
        "gift_vouchers": filtered,
        "summary": {
            "count": all.len(),
            "active": active.len(),
            "pending_payment": all.iter().filter(|v| v["state"] == "pending_payment").count(),
            "outstanding_balance": crate::db::num_json(outstanding),
        },
    })))
}
