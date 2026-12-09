//! Zakázky — čtecí část pro zákazníka (`backend/src/api/store/made-to-order/[orderId]/notes`).
//!
//! `GET /store/made-to-order/:orderId/notes[?production_order_id=]` — deník zakázky, jak ho
//! smí vidět zákazník: jeho vlastní zápisy + co majitelka zveřejnila. Jako v Meduse bez
//! přihlášení i bez tokenu (klíčem je id objednávky — viz hlášení dílu 7).
//!
//! Zápis poznámky (POST, upozornění majitelce e-mailem), stav doplatku (`balance`),
//! zrušení (`cancellation`, `cancel`), fotky (`media`) a platby doplatku vyřizuje Medusa.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
};
use serde_json::{json, Map, Value};

use super::custom::commissions_of;
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    store::catalog::query_pairs,
    AppState,
};

/// `commissionIdFromRequest` (GET: jen z dotazu).
fn commission_id(raw: &[(String, String)]) -> Option<String> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == "production_order_id").map(|(_, v)| v).collect();
    match vals.as_slice() {
        [one] if !one.trim().is_empty() => Some(one.trim().to_string()),
        _ => None,
    }
}

/// `requireZakazka` → `pickCommission`.
async fn pick(db: &sqlx::PgPool, order_id: &str, wanted: Option<&str>) -> ApiResult<Map<String, Value>> {
    let commissions = commissions_of(db, order_id).await?;
    if commissions.is_empty() {
        return Err(ApiError::NotFound("K této objednávce není vedena zakázka.".into()));
    }
    if let Some(w) = wanted {
        return commissions
            .into_iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(w))
            .ok_or_else(|| ApiError::NotFound("Zakázka k této objednávce nebyla nalezena.".into()));
    }
    if commissions.len() == 1 {
        return Ok(commissions.into_iter().next().unwrap_or_default());
    }
    Err(ApiError::Invalid("Objednávka má víc zakázek — uveďte production_order_id.".into()))
}

/// Zápisy zakázky + staré zápisy bez zakázky, jen co zákazník smí vidět.
pub async fn customer_notes(db: &sqlx::PgPool, order_id: &str, production_order_id: &str) -> ApiResult<Vec<Value>> {
    let rows = sqlx::query("select * from production_note where order_id = $1 and deleted_at is null order by created_at desc limit 200")
        .bind(order_id)
        .fetch_all(db)
        .await?;
    Ok(rows
        .iter()
        .map(row_json)
        .filter(|n| match n.get("production_order_id").and_then(Value::as_str) {
            None | Some("") => true,
            Some(p) => p == production_order_id,
        })
        .filter(|n| n.get("created_by").and_then(Value::as_str) == Some("customer") || n.get("visible_to_customer") == Some(&Value::Bool(true)))
        .map(|n| {
            let images = match n.get("images") {
                Some(Value::Array(a)) => Value::Array(a.clone()),
                _ => match n.get("image_url") {
                    Some(Value::String(u)) if !u.is_empty() => json!([u]),
                    _ => json!([]),
                },
            };
            let author = if n.get("created_by").and_then(Value::as_str) == Some("customer") { "customer" } else { "atelier" };
            json!({
                "id": n.get("id"),
                "production_order_id": n.get("production_order_id").cloned().unwrap_or(Value::Null),
                "text": n.get("text").cloned().unwrap_or(Value::Null),
                "images": images,
                "author": author,
                "created_at": n.get("created_at"),
            })
        })
        .collect())
}

pub async fn notes(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    super::access::require_strict_order_access(&state, req.headers(), &order_id, &raw, &Value::Null).await?;
    let commission = pick(&state.db, &order_id, commission_id(&raw).as_deref()).await?;
    let pid = commission.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    let notes = customer_notes(&state.db, &order_id, &pid).await?;
    Ok(super::respond(json!({ "production_order_id": pid, "notes": notes })).into_response())
}

/// `GET /store/made-to-order/:orderId/balance` — stav zakázek objednávky pro potvrzení a účet
/// (`buildCommissionViews`); bez zakázky `{is_commission:false}`. Odkaz na doplatek z
/// `BACKEND_PUBLIC_URL`, jinak z hlavičky požadavku (`x-forwarded-proto` / `host`).
pub async fn balance(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    if let Err(e) = super::access::require_strict_order_access(&state, req.headers(), &order_id, &raw, &Value::Null).await {
        return e.into_response();
    }
    let (proto, host) = {
        let h = |k: &str| req.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
        (h("x-forwarded-proto").filter(|p| !p.is_empty()).unwrap_or_else(|| "https".into()), h("x-forwarded-host").filter(|p| !p.is_empty()).or_else(|| h("host")).unwrap_or_default())
    };
    drop(req);
    let st = state.clone();
    let oid = order_id.clone();
    let pay_url_for = move |po: &str| -> Option<String> {
        if let Some(u) = super::custom::balance_payment_url(&st, &oid, Some(po)) {
            return Some(u);
        }
        if host.is_empty() {
            return None;
        }
        let token = super::custom::sign_balance_token(&st, &oid);
        Some(format!("{proto}://{host}/made-to-order/{oid}/pay-balance?token={token}&production_order_id={}", crate::email::encode_uri_component(po)))
    };
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let (commissions, totals) = match crate::claims::production::commission_views(&ctx, &order_id, &pay_url_for).await {
        Ok(Some(v)) => v,
        Ok(None) => return super::respond(json!({ "is_commission": false })),
        Err(e) => return e.into_response(),
    };
    let first = commissions.first().cloned().unwrap_or(Value::Null);
    let open: Vec<&Value> = commissions.iter().filter(|c| c.get("pay_url").is_some_and(|u| !u.is_null())).collect();
    let max_days = commissions.iter().filter_map(|c| c.get("production_time_max_days").and_then(Value::as_i64)).max();
    let f = |k: &str| first.get(k).cloned().unwrap_or(Value::Null);
    let t = |k: &str| totals.get(k).cloned().unwrap_or(json!(0));
    super::respond(json!({
        "is_commission": true,
        "currency_code": f("currency_code"),
        "commissions": commissions,
        "totals": { "deposit_paid": t("deposit_paid"), "balance_paid": t("balance_paid"), "outstanding": t("outstanding") },
        "pay_url": if open.len() == 1 { open[0].get("pay_url").cloned().unwrap_or(Value::Null) } else { Value::Null },
        "stage": f("stage"),
        "deposit_paid": t("deposit_paid"),
        "balance_paid": t("balance_paid"),
        "outstanding": t("outstanding"),
        "deposit_amount": f("deposit_amount"),
        "deposit_percentage": f("deposit_percentage"),
        "production_start_notified_at": f("production_start_notified_at"),
        "cancelled_by": f("cancelled_by"),
        "cancellation_phase": f("cancellation_phase"),
        "cancellation_refund_amount": f("cancellation_refund_amount"),
        "confirmation_pdf_url": f("confirmation_pdf_url"),
        "confirmation_sent_at": f("confirmation_sent_at"),
        "production_time_max_days": max_days.map(Value::from).unwrap_or(Value::Null),
    }))
}

/// `GET /store/made-to-order/:orderId/cancellation` — přístup jako `loadCustomerOrder`
/// (vlastník nebo token objednávky); bez zakázky odpoví Rust, náhled zrušení zakázky Medusa.
pub async fn cancellation(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> Response {
    // Relace, kterou Rust nezná (`Err`), = nepřihlášený — Medusa, která by ji znala, už není.
    let customer = super::custom::optional_customer(&state, req.headers()).await.unwrap_or(None);
    let raw = query_pairs(&req);
    let tokens: Vec<&String> = raw.iter().filter(|(k, _)| k == "token").map(|(_, v)| v).collect();
    let token = match tokens.as_slice() {
        [one] if !one.is_empty() => Some(one.as_str()),
        _ => None,
    };
    let token_ok = super::access::verify_order_token(&state.cfg, &order_id, token);
    if customer.is_none() && !token_ok {
        return ApiError::Unauthorized("Přihlaste se prosím, nebo otevřete odkaz z e-mailu k objednávce.".into()).into_response();
    }
    let owner: Option<Option<String>> = match sqlx::query_scalar(r#"select customer_id from "order" where id = $1 and deleted_at is null"#)
        .bind(&order_id)
        .fetch_optional(&state.db)
        .await
    {
        Ok(o) => o,
        Err(e) => return ApiError::Db(e).into_response(),
    };
    let allowed = match &owner {
        None => false,
        Some(owner) => token_ok || (owner.is_some() && owner.as_deref() == customer.as_deref()),
    };
    if !allowed {
        return ApiError::NotFound("Objednávka nebyla nalezena.".into()).into_response();
    }
    match commissions_of(&state.db, &order_id).await {
        Ok(c) if c.is_empty() => super::respond(json!({
            "is_commission": false,
            "can_cancel": false,
            "blocked_reason": "K této objednávce není zakázková výroba.",
        })),
        Ok(_) => {
            let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
            match crate::claims::production::preview(&ctx, &order_id, commission_id(&raw).as_deref()).await {
                Ok(v) => super::respond(v),
                Err(e) => e.into_response(),
            }
        }
        Err(e) => e.into_response(),
    }
}

/// `POST /store/made-to-order/:orderId/cancel` — zrušení zakázky zákazníkem (OP, Z4/Z5):
/// potvrzení, přístup jako `loadCustomerOrder`, `cancelCommissionByCustomer`. Objednávku
/// s dalším zbožím odebere zakázkovou položku úpravou objednávky; e-mail v jazyce objednávky.
pub async fn cancel(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 16 * 1024 * 1024).await.unwrap_or_default();
    let body: Value = if bytes.iter().all(u8::is_ascii_whitespace) { json!({}) } else {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(v @ Value::Object(_)) => v,
            // Pole projde parserem Expressu (`strict`) — `body.confirm` je pak `undefined`.
            Ok(Value::Array(_)) => json!({}),
            _ => return ApiError::Invalid("Tělo požadavku musí být JSON objekt.".into()).into_response(),
        }
    };
    if body.get("confirm") != Some(&Value::Bool(true)) {
        return ApiError::Invalid("Zrušení zakázky je potřeba potvrdit (confirm: true) — až po přečtení, co se vrátí.".into()).into_response();
    }
    let customer = super::custom::optional_customer(&state, &parts.headers).await.unwrap_or(None);
    let raw: Vec<(String, String)> = parts.uri.query().map(|q| url::form_urlencoded::parse(q.as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect()).unwrap_or_default();
    let qtoken = raw.iter().find(|(k, _)| k == "token").map(|(_, v)| v.clone()).filter(|t| !t.is_empty());
    let token = qtoken.or_else(|| body.get("token").and_then(Value::as_str).map(String::from));
    let token_ok = super::access::verify_order_token(&state.cfg, &order_id, token.as_deref());
    if customer.is_none() && !token_ok {
        return ApiError::Unauthorized("Přihlaste se prosím, nebo otevřete odkaz z e-mailu k objednávce.".into()).into_response();
    }
    let owner: Option<Option<String>> = sqlx::query_scalar(r#"select customer_id from "order" where id = $1 and deleted_at is null"#).bind(&order_id).fetch_optional(&state.db).await.unwrap_or(None);
    let allowed = match &owner {
        None => false,
        Some(o) => token_ok || (o.is_some() && o.as_deref() == customer.as_deref()),
    };
    if !allowed {
        return ApiError::NotFound("Objednávka nebyla nalezena.".into()).into_response();
    }
    // `commissionIdFromRequest`: dotaz, pak tělo.
    let wanted = raw.iter().find(|(k, _)| k == "production_order_id").map(|(_, v)| v.trim().to_string()).filter(|v| !v.is_empty())
        .or_else(|| body.get("production_order_id").and_then(Value::as_str).map(|v| v.trim().to_string()).filter(|v| !v.is_empty()));
    let reason: Option<String> = body.get("reason").and_then(Value::as_str).map(|r| r.chars().take(2000).collect());
    match crate::claims::production::cancel_by_customer(&state, &order_id, wanted.as_deref(), reason.as_deref(), "customer").await {
        Ok(r) => super::respond(json!({
            "cancelled": true,
            "production_order_id": r.production_order_id,
            "title": r.title,
            "phase": r.phase,
            "currency_code": r.currency_code,
            "paid_total": crate::db::num_json(r.paid_total),
            "refund_amount": crate::db::num_json(r.refund_amount),
            "deposit_kept": crate::db::num_json(r.deposit_kept),
            "deposit_amount": crate::db::num_json(r.deposit_amount),
            "deposit_percentage": crate::db::num_json(r.deposit_percentage),
            "refund_method": r.refund_method,
            "protocol_url": r.protocol_url,
            "request_id": r.request_id,
            "order_cancelled": r.order_cancelled,
            "items_removed": r.items_removed,
            "message": crate::claims::production::customer_message(&r),
        })),
        Err(crate::claims::production::CancelError::Unsupported) => ApiError::Other(anyhow::anyhow!("zrušení zakázky {order_id}: nepodporovaný případ")).into_response(),
        Err(crate::claims::production::CancelError::Api(e)) => e.into_response(),
    }
}
