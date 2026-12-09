//! Drobné vlastní akce s objednávkou, které dřív znala jen Medusa:
//!
//! - `POST /admin/merchant-orders/:id/review-request {force?}` — prosba o recenzi hned
//!   (`api/admin/merchant-orders/[orderId]/review-request`): stejná šablona a klíč jako job
//!   `request-reviews`, `force` = vědomé opakování s vlastním klíčem. Zrušená objednávka,
//!   zamítnutá / vrácená reklamace a odmítnuté prosby zůstávají zamčené i s `force`.
//! - `GET|POST /admin/idoklad/webhooks` — napojení webhooku iDokladu (stav, přihlášení agendy
//!   `subscribe`, zkušební doručení `test` na vlastní `/hooks/idoklad`).
//! - `GET /admin/payments/payment-providers` — seznam poskytovatelů plateb (detail objednávky).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::Sha256;

use super::products::raw;
use crate::{
    admin::merchant_orders::js_number,
    body::js_string,
    error::{ApiError, ApiResult},
    integrations::idoklad,
    jobs::reviews,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-orders/{id}/review-request", post(review_request))
        .route("/admin/idoklad/webhooks", get(webhooks_status).post(webhooks_action))
        .route(
            "/admin/payments/payment-providers",
            get(|State(s): State<Arc<AppState>>, req: Request| async move { crate::admin::list(s, &PAYMENT_PROVIDERS, req).await }),
        )
}

/// `GET /admin/payments/payment-providers` (`AdminGetPaymentProvidersParams`: `id`,
/// `is_enabled`, výchozí `limit` 20, pole `id,is_enabled`) — volá detail objednávky v adminu.
pub static PAYMENT_PROVIDERS: crate::admin::Cfg = crate::admin::Cfg {
    entity: "payment_provider",
    plural: "payment_providers",
    single: "payment_provider",
    defaults: &["id", "is_enabled"],
    retrieve_defaults: None,
    limit: 20,
    filters: &[crate::admin::query::text("id"), crate::admin::query::boolean("is_enabled")],
    not_found: crate::admin::NotFound::Msg("Payment provider with id: {id} not found"),
};

/// Tělo jako `req.body ?? {}` za `express.json`: neplatný JSON = chyba parseru, jiný tvar
/// než objekt = bez klíčů.
fn body_object(bytes: &axum::body::Bytes) -> ApiResult<Map<String, Value>> {
    Ok(match crate::body::parse(bytes)? {
        Value::Object(m) => m,
        _ => Map::new(),
    })
}

/// Pravdivost hodnoty v JS (`!body.force`).
fn truthy(v: Option<&Value>) -> bool {
    crate::admin::merchant_orders::truthy(v)
}

// ── prosba o recenzi ────────────────────────────────────────────────────────────

async fn review_request(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    match review_request_inner(&state, &order_id, &raw.body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn review_request_inner(state: &AppState, order_id: &str, bytes: &axum::body::Bytes) -> ApiResult<Value> {
    let body = body_object(bytes)?;
    let force = truthy(body.get("force"));
    let row: Option<(String, String, Option<String>)> = sqlx::query_as(r#"select id, status::text, email from "order" where id = $1 and deleted_at is null"#)
        .bind(order_id)
        .fetch_optional(&state.db)
        .await?;
    let Some((id, status, email)) = row else {
        return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
    };
    if status == "canceled" {
        return Err(ApiError::NotAllowed("Zrušené objednávce se o recenzi neprosí.".into()));
    }
    let claims: Vec<(String, Option<f64>, Option<Value>)> =
        sqlx::query_as("select coalesce(status, ''), refund_amount::float8, refunds from return_request where order_id = $1 and deleted_at is null")
            .bind(&id)
            .fetch_all(&state.db)
            .await?;
    match reviews::claim_verdict(&claims) {
        "never" => return Err(ApiError::NotAllowed("K objednávce byla zamítnutá nebo vrácená reklamace — o recenzi neprosíme.".into())),
        "defer" if !force => {
            return Err(ApiError::NotAllowed("K objednávce běží reklamace — prosbu pošlete až po jejím vyřízení (nebo vědomě s force).".into()));
        }
        _ => {}
    }
    let ctx = crate::checkout::ctx(&state.db);
    if reviews::review_request_opted_out(&ctx, email.as_deref()).await.map_err(ApiError::Other)? {
        return Err(ApiError::NotAllowed("Zákazník prosby o recenzi odmítl odkazem z e-mailu — neposíláme je.".into()));
    }
    let key = if force { format!("{}:manual:{}", reviews::review_request_key(&id), chrono::Utc::now().timestamp_millis()) } else { reviews::review_request_key(&id) };
    let sent = reviews::send_review_request(&ctx, &id, &key).await.map_err(ApiError::Other)?;
    let message = if !sent {
        "Objednávka nemá e-mailovou adresu — není kam poslat."
    } else if force {
        "Prosba o recenzi odeslána (vědomé opakování)."
    } else {
        "Prosba o recenzi odeslána. Pokud už jednou odešla, dedupe ji podruhé nepustí — použijte force."
    };
    Ok(json!({ "sent": sent, "key": key, "google_review": reviews::google_review_url().is_some(), "message": message }))
}

// ── webhook iDokladu ────────────────────────────────────────────────────────────

const ENTITY_ISSUED_INVOICE: f64 = 0.0;
const ACTION_PAYMENT_CREATED: f64 = 4.0;

/// `BACKEND_URL` (`lib/constants`: `BACKEND_PUBLIC_URL ?? RAILWAY_PUBLIC_DOMAIN_VALUE ??
/// 'http://localhost:9000'`) bez koncových lomítek + `/hooks/idoklad`.
fn target_url() -> String {
    let base = std::env::var("BACKEND_PUBLIC_URL")
        .ok()
        .or_else(|| std::env::var("RAILWAY_PUBLIC_DOMAIN_VALUE").ok())
        .unwrap_or_else(|| "http://localhost:9000".into());
    format!("{}/hooks/idoklad", base.trim_end_matches('/'))
}

fn public_id() -> Option<String> {
    std::env::var("IDOKLAD_WEBHOOK_PUBLIC_ID").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn secret() -> Option<String> {
    std::env::var("IDOKLAD_WEBHOOK_SECRET").ok().filter(|s| !s.is_empty())
}

/// `describe(subscription)`.
fn describe(s: &Value) -> Value {
    let field = |k: &str| s.get(k).cloned().unwrap_or(Value::Null);
    let is_invoice_payment = js_number(s.get("EntityType")) == ENTITY_ISSUED_INVOICE && js_number(s.get("ActionType")) == ACTION_PAYMENT_CREATED;
    json!({
        "id": field("Id"),
        "public_id": field("PublicId"),
        "entity_type": field("EntityType"),
        "action_type": field("ActionType"),
        "is_invoice_payment": is_invoice_payment,
    })
}

/// `status(req)` — co je nastavené a jaká přihlášení agenda má.
async fn status(ctx: &crate::provoz::Ctx) -> Map<String, Value> {
    let public = public_id();
    let mut subscriptions: Vec<Value> = Vec::new();
    let mut list_error = Value::Null;
    if let Some(cfg) = ctx.env.idoklad.as_ref() {
        match (idoklad::Client { http: &ctx.http, cfg }).webhooks().await {
            Ok(list) => subscriptions = list.iter().map(describe).collect(),
            Err(e) => list_error = json!(e.message),
        }
    }
    let subscribed = subscriptions.iter().any(|e| {
        e["is_invoice_payment"] == json!(true)
            && public.as_ref().is_some_and(|p| e["public_id"].as_str().is_some_and(|x| x.to_lowercase() == p.to_lowercase()))
    });
    let mut m = Map::new();
    m.insert("target_url".into(), json!(target_url()));
    m.insert("idoklad_configured".into(), json!(ctx.env.idoklad.is_some()));
    m.insert("secret_configured".into(), json!(secret().is_some()));
    m.insert("public_id".into(), json!(public));
    m.insert("subscriptions".into(), Value::Array(subscriptions));
    m.insert("subscribed".into(), json!(subscribed));
    m.insert("list_error".into(), list_error);
    m
}

async fn webhooks_status(State(state): State<Arc<AppState>>) -> Response {
    let ctx = crate::checkout::ctx(&state.db);
    Json(Value::Object(status(&ctx).await)).into_response()
}

async fn webhooks_action(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    match webhooks_action_inner(&state, &raw.body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `signIdokladPayload(secret, payload)` — `sha256=` + HMAC velkými písmeny.
pub fn sign_payload(secret: &str, payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere klíč libovolné délky");
    mac.update(payload.as_bytes());
    let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02X}")).collect();
    format!("sha256={hex}")
}

async fn webhooks_action_inner(state: &AppState, bytes: &axum::body::Bytes) -> ApiResult<Value> {
    let body = body_object(bytes)?;
    // `body.action ?? "subscribe"`
    let action = match body.get("action") {
        None | Some(Value::Null) => "subscribe".to_string(),
        Some(v) => js_string(v),
    };
    let action_is = |name: &str| matches!(body.get("action"), None | Some(Value::Null)) && name == "subscribe" || body.get("action") == Some(&json!(name));
    let ctx = crate::checkout::ctx(&state.db);
    let Some(cfg) = ctx.env.idoklad.as_ref() else {
        return Err(ApiError::NotAllowed("iDoklad není nakonfigurovaný (IDOKLAD_CLIENT_ID / SECRET).".into()));
    };
    let client = idoklad::Client { http: &ctx.http, cfg };

    if action_is("subscribe") {
        let Some(public) = public_id() else {
            return Err(ApiError::NotAllowed("Chybí IDOKLAD_WEBHOOK_PUBLIC_ID — PublicId webhooku z Developer portálu iDokladu.".into()));
        };
        let mut current = status(&ctx).await;
        if current.get("subscribed") == Some(&json!(true)) {
            current.insert("message".into(), json!("Agenda už je k webhooku přihlášená."));
            return Ok(Value::Object(current));
        }
        client
            .request(
                reqwest::Method::POST,
                "/Webhooks",
                &[],
                Some(&json!({ "PublicId": public, "EntityType": 0, "ActionType": 4 })),
            )
            .await
            .map_err(|e| ApiError::Other(anyhow::anyhow!(e.message)))?;
        let mut after = status(&ctx).await;
        after.insert("message".into(), json!("Agenda přihlášená: úhrady vydaných faktur teď chodí na webhook."));
        return Ok(Value::Object(after));
    }

    if action_is("test") {
        let Some(secret) = secret() else {
            return Err(ApiError::NotAllowed("Chybí IDOKLAD_WEBHOOK_SECRET — bez něj webhook nic nepřijme.".into()));
        };
        let order_id = body.get("order_id").filter(|v| truthy(Some(v))).cloned();
        let Some(order_id) = order_id else {
            return Err(ApiError::Invalid("Chybí order_id.".into()));
        };
        // `filters: { id: body.order_id }` — jiné než řetězec v Meduse nic nenajde.
        let row: Option<(String, Option<i32>, Option<Value>)> = match order_id.as_str() {
            Some(id) => sqlx::query_as(r#"select id, display_id, metadata from "order" where id = $1 and deleted_at is null"#).bind(id).fetch_optional(&state.db).await?,
            None => None,
        };
        let invoice_id = row.as_ref().map(|(_, _, m)| js_number(m.as_ref().and_then(|m| m.get("idoklad_invoice_id")))).unwrap_or(f64::NAN);
        let Some((id, display_id, _)) = row.filter(|_| invoice_id.is_finite() && invoice_id > 0.0) else {
            return Err(ApiError::NotAllowed("Objednávka nemá vystavenou fakturu v iDokladu — není co hlásit.".into()));
        };
        let invoice_json = crate::db::num_json(invoice_id);
        // Přesně dokumentovaný tvar doručení (api.idoklad.cz/Help/v3, „Webhooky").
        let payload = serde_json::to_string(&json!({
            "DeliveryId": crate::ids::uuid_v4(),
            "Events": [{
                "AgendaId": 0,
                "EntityId": invoice_json,
                "EntityType": "IssuedInvoice",
                "EventDate": crate::db::iso(chrono::Utc::now()),
                "EventType": "PaymentCreated",
            }],
        }))
        .unwrap_or_default();
        let invoice = if invoice_id.fract() == 0.0 { client.get_invoice(invoice_id as i64).await.ok() } else { None };
        let res = ctx
            .http
            .post(target_url())
            .header("content-type", "application/json")
            .header("x-idoklad-signature", sign_payload(&secret, &payload))
            .body(payload)
            .send()
            .await
            .map_err(|e| ApiError::Other(anyhow::anyhow!("fetch failed: {e}")))?;
        let webhook_status = res.status().as_u16();
        let webhook_body = res.text().await.unwrap_or_default();
        return Ok(json!({
            "target_url": target_url(),
            "order": { "id": id, "display_id": display_id },
            "invoice_id": invoice_json,
            "invoice_payment_status": invoice.as_ref().and_then(|i| i.get("PaymentStatus")).cloned().unwrap_or(Value::Null),
            "webhook_status": webhook_status,
            "webhook_body": webhook_body,
        }));
    }

    Err(ApiError::Invalid(format!("Neznámá akce „{action}\" — použijte subscribe nebo test.")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_like_idoklad() {
        // HMAC-SHA256("tajne", "{}") velkými písmeny.
        let s = sign_payload("tajne", "{}");
        assert!(s.starts_with("sha256="));
        assert_eq!(s.len(), 7 + 64);
        assert_eq!(s[7..], s[7..].to_uppercase());
    }
}
