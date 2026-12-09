//! Zápisy zákazníka nad zakázkou a žádostí — vlastní routy projektu:
//!
//! - `POST /store/made-to-order/:orderId/notes` — zpráva zákazníka do deníku zakázky
//!   (`made-to-order/[orderId]/notes/route.ts`), zvonek + e-mail majitelce,
//! - `POST /store/orders/:id/request-tweak` — „Prosím o úpravu“ (přihlášený vlastník),
//! - `POST /store/orders/:id/claims/:claimId/tracking` — číslo vrácené zásilky (token).
//!
//! Upozornění majitelce = `provoz::notify::notify_merchant` (zvonek + e-mail s ochranou
//! proti dvojímu odeslání přes klíč idempotence). Chyba upozornění zápis nikdy neshodí.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Extension, Json,
};
use chrono::Utc;
use serde_json::{json, Value};

use super::{
    access::{self, verify_order_token},
    custom::commissions_of,
    denik::js_slice,
    made_to_order::customer_notes,
};
use crate::{
    auth::context::AuthContext,
    error::{ApiError, ApiResult},
    ids,
    provoz::notify::{notify_merchant, Audience, MerchantNotification},
    store::catalog::query_pairs,
    AppState,
};

const BAD_LINK: &str = "Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo se nám ozvěte.";

/// `commissionIdFromRequest`: nejdřív dotaz (jen jedna hodnota), pak tělo.
pub fn commission_id(raw: &[(String, String)], body: &Value) -> Option<String> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == "production_order_id").map(|(_, v)| v).collect();
    if let [one] = vals.as_slice() {
        if !one.trim().is_empty() {
            return Some(one.trim().to_string());
        }
    }
    body.get("production_order_id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
}

/// `pickCommission` (+ „není vedena zakázka“, když objednávka žádnou nemá).
pub async fn pick_commission(db: &sqlx::PgPool, order_id: &str, wanted: Option<&str>) -> ApiResult<serde_json::Map<String, Value>> {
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

/// Nový řádek deníku zakázky (`createProductionNotes`, id = holý ULID jako `model.id()`).
pub async fn insert_note(
    db: &sqlx::PgPool,
    order_id: &str,
    production_order_id: Option<&str>,
    text: Option<&str>,
    images: Option<Value>,
    image_url: Option<&str>,
    visible: bool,
) -> ApiResult<String> {
    let id = ids::ulid();
    sqlx::query(
        "insert into production_note (id, order_id, production_order_id, text, images, image_url, visible_to_customer, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, 'customer')",
    )
    .bind(&id)
    .bind(order_id)
    .bind(production_order_id)
    .bind(text)
    .bind(images)
    .bind(image_url)
    .bind(visible)
    .execute(db)
    .await?;
    Ok(id)
}

/// Upozornění majitelce, jehož chyba nic neshodí (`.catch(() => undefined)`).
pub async fn notify_quietly(state: &AppState, n: MerchantNotification) {
    let ctx = crate::checkout::ctx(&state.db);
    if let Err(e) = notify_merchant(&ctx, &n).await {
        tracing::warn!(error = %e, key = %n.key, "upozornění majitelce se nepodařilo");
    }
}

/// `z.string().url()` (zod 4): `new URL()` projde a má schéma i hostitele.
fn is_url(s: &str) -> bool {
    url::Url::parse(s).is_ok_and(|u| u.has_host() || u.scheme() == "mailto" || u.scheme() == "data" || u.scheme() == "file")
}

// ── POST /store/made-to-order/:orderId/notes ───────────────────────────────────────────

/// `PostNoteSchema` → text, fotky, nebo chybová hláška zodu.
fn parse_note(body: &Value) -> Result<(String, Vec<String>), String> {
    let Value::Object(o) = body else {
        return Err(format!("Invalid input: expected object, received {}", js_type(body)));
    };
    let text = match o.get("text") {
        None => String::new(),
        Some(Value::String(s)) if s.encode_utf16().count() > 2000 => return Err("Too big: expected string to have <=2000 characters".into()),
        Some(Value::String(s)) => s.clone(),
        Some(v) => return Err(format!("Invalid input: expected string, received {}", js_type(v))),
    };
    let images = match o.get("image_urls") {
        None => vec![],
        Some(Value::Array(a)) => {
            if let Some(bad) = a.iter().find(|v| !v.is_string()) {
                return Err(format!("Invalid input: expected string, received {}", js_type(bad)));
            }
            if a.iter().any(|v| !is_url(v.as_str().unwrap_or_default())) {
                return Err("Invalid URL".into());
            }
            if a.len() > 6 {
                return Err("Too big: expected array to have <=6 items".into());
            }
            a.iter().filter_map(Value::as_str).map(String::from).collect()
        }
        Some(v) => return Err(format!("Invalid input: expected array, received {}", js_type(v))),
    };
    match o.get("production_order_id") {
        None | Some(Value::Null) | Some(Value::String(_)) => {}
        Some(v) => return Err(format!("Invalid input: expected string, received {}", js_type(v))),
    }
    if text.trim().is_empty() && images.is_empty() {
        return Err("Napište prosím poznámku, nebo přiložte fotku.".into());
    }
    Ok((text, images))
}

/// Typ hodnoty ve hláškách zodu 4.
pub fn js_type(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

pub async fn notes_post(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let headers = req.headers().clone();
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await.unwrap_or_default();
    let body = crate::body::parse(&bytes)?;
    let (text, images) = parse_note(&body).map_err(ApiError::Invalid)?;
    access::require_strict_order_access(&state, &headers, &order_id, &raw, &body).await?;
    let commission = pick_commission(&state.db, &order_id, commission_id(&raw, &body).as_deref()).await?;
    let pid = commission.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
    let trimmed = text.trim().to_string();
    let note_id = insert_note(
        &state.db,
        &order_id,
        Some(&pid),
        (!trimmed.is_empty()).then_some(trimmed.as_str()),
        (!images.is_empty()).then(|| json!(images)),
        images.first().map(String::as_str),
        true,
    )
    .await?;

    let display: Option<i64> = sqlx::query_scalar(r#"select display_id::bigint from "order" where id = $1 and deleted_at is null"#)
        .bind(&order_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    let preview = if !trimmed.is_empty() {
        js_slice(&trimmed, 180)
    } else {
        format!("{} {}", images.len(), if images.len() == 1 { "fotka" } else { "fotky" })
    };
    let title = commission
        .get("line_title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(|t| format!(" ({t})"))
        .unwrap_or_default();
    notify_quietly(
        &state,
        MerchantNotification {
            key: format!("mn:cust-msg:{note_id}"),
            title: format!("Nová zpráva od zákazníka k zakázce #{}{title}", display.map(|d| d.to_string()).unwrap_or_else(|| "?".into())),
            description: Some(preview),
            audience: Some(Audience::Owner),
            email: true,
            resource: Some((order_id.clone(), "order".into())),
            ..Default::default()
        },
    )
    .await;

    let notes = customer_notes(&state.db, &order_id, &pid).await?;
    Ok((StatusCode::CREATED, super::respond(json!({ "production_order_id": pid, "notes": notes }))).into_response())
}

// ── POST /store/orders/:id/request-tweak ───────────────────────────────────────────────

fn not_found(msg: &str) -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "message": msg }))).into_response()
}

pub async fn request_tweak(
    State(state): State<Arc<AppState>>,
    Path(order_id): Path<String>,
    Extension(ctx): Extension<AuthContext>,
    req: Request,
) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await.unwrap_or_default();
    let body = crate::body::parse(&bytes)?;
    let customer_id = ctx.actor_id().to_string();
    if customer_id.is_empty() {
        return Ok((StatusCode::UNAUTHORIZED, Json(json!({ "message": "Přihlaste se prosím." }))).into_response());
    }
    // `PostTweakSchema`: message trim 5–1000, production_order_id nepovinné.
    let message = match body.get("message") {
        Some(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    };
    let pid_ok = matches!(body.get("production_order_id"), None | Some(Value::Null) | Some(Value::String(_)));
    let len = message.encode_utf16().count();
    if !body.is_object() || !(5..=1000).contains(&len) || !pid_ok {
        return Err(ApiError::Invalid("Napište prosím pár slov o tom, co upravit.".into()));
    }
    let order = sqlx::query_as::<_, (i64, Option<String>)>(r#"select display_id::bigint, customer_id from "order" where id = $1 and deleted_at is null"#)
        .bind(&order_id)
        .fetch_optional(&state.db)
        .await?;
    let Some((display_id, owner)) = order.filter(|(_, owner)| owner.as_deref() == Some(customer_id.as_str())) else {
        return Ok(not_found("Objednávka nebyla nalezena."));
    };
    let _ = owner;
    let commissions = commissions_of(&state.db, &order_id).await?;
    if commissions.is_empty() {
        return Ok(not_found("Objednávka nebyla nalezena."));
    }
    let requested = commission_id(&raw, &body);
    let production = match &requested {
        Some(r) => commissions.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(r.as_str())),
        None if commissions.len() == 1 => commissions.first(),
        None => None,
    };
    if requested.is_some() && production.is_none() {
        return Ok(not_found("Zakázka nebyla nalezena."));
    }
    let production_id = production.and_then(|p| p.get("id")).and_then(Value::as_str).map(String::from);

    // Jedna otevřená prosba: poslední zápis zákazníka mladší 24 h = už ji máme.
    let last: Option<chrono::DateTime<Utc>> = sqlx::query_scalar(
        "select created_at from production_note where order_id = $1 and created_by = 'customer' and deleted_at is null
         order by created_at desc limit 1",
    )
    .bind(&order_id)
    .fetch_optional(&state.db)
    .await?;
    if let Some(at) = last {
        if (Utc::now() - at).num_milliseconds() < 1000 * 60 * 60 * 24 {
            return Ok(Json(json!({
                "received": true,
                "message": "Vaši předchozí prosbu už máme — ozveme se, jakmile ji vyřídíme.",
            }))
            .into_response());
        }
    }

    let text = format!("Zákazník prosí o úpravu: {message}");
    insert_note(&state.db, &order_id, production_id.as_deref(), Some(&text), None, None, false).await?;
    notify_quietly(
        &state,
        MerchantNotification {
            key: format!("tweak-request:{order_id}:{}", Utc::now().format("%Y-%m-%d")),
            title: format!("Zákazník prosí o úpravu zakázky #{display_id}"),
            description: Some(js_slice(&message, 140)),
            audience: Some(Audience::Owner),
            urgent: false,
            email: true,
            resource: Some((order_id.clone(), "order".into())),
            ..Default::default()
        },
    )
    .await;
    Ok((StatusCode::CREATED, Json(json!({ "received": true, "message": "Děkujeme, ozveme se co nejdřív." }))).into_response())
}

// ── POST /store/orders/:id/claims/:claimId/tracking ────────────────────────────────────

/// `kindLabel` (lib/claims/constants.ts).
pub fn kind_label(kind: Option<&str>) -> &'static str {
    match kind {
        Some("reklamace") => "Reklamace",
        Some("vraceni") => "Vrácení zboží",
        Some("odstoupeni") => "Odstoupení od smlouvy",
        Some("uprava") => "Vrácení rozdílu po úpravě objednávky",
        Some("zruseni_zakazky") => "Zrušení zakázky",
        _ => "Žádost o vrácení",
    }
}

pub async fn claim_tracking(State(state): State<Arc<AppState>>, Path((order_id, claim_id)): Path<(String, String)>, bytes: Bytes) -> ApiResult<Response> {
    let body = crate::body::parse(&bytes)?;
    let token = body.get("token").and_then(Value::as_str).filter(|t| !t.is_empty());
    let tracking = body.get("tracking").and_then(Value::as_str).map(str::trim).map(String::from);
    let ok = body.is_object()
        && token.is_some()
        && tracking.as_ref().is_some_and(|t| (2..=120).contains(&t.encode_utf16().count()));
    if !ok {
        return Err(ApiError::Invalid("Zadejte prosím číslo zásilky.".into()));
    }
    let tracking = tracking.unwrap_or_default();
    if !verify_order_token(&state.cfg, &order_id, token) {
        return Err(ApiError::Unauthorized(BAD_LINK.into()));
    }
    let row = sqlx::query_as::<_, (String, String, Option<String>, String)>(
        "select order_id, status, kind, order_display_id from return_request where id = $1 and deleted_at is null",
    )
    .bind(&claim_id)
    .fetch_optional(&state.db)
    .await?;
    let Some((owner, status, kind, display)) = row.filter(|r| r.0 == order_id) else {
        return Err(ApiError::NotFound("Žádost nebyla nalezena.".into()));
    };
    if status != "approved" {
        return Err(ApiError::NotAllowed(
            if status == "received" || status == "resolved" {
                "Zásilka už k nám dorazila — číslo není třeba."
            } else {
                "Číslo zásilky jde zapsat až po schválení žádosti."
            }
            .into(),
        ));
    }
    sqlx::query("update return_request set goods_tracking = $2, updated_at = now() where id = $1")
        .bind(&claim_id)
        .bind(&tracking)
        .execute(&state.db)
        .await?;
    notify_quietly(
        &state,
        MerchantNotification {
            key: format!("mn:return-tracking:{claim_id}:{tracking}"),
            title: format!("{} #{display}: zboží je na cestě zpět", kind_label(kind.as_deref())),
            description: Some(format!("Číslo zásilky od zákazníka: {tracking}")),
            audience: Some(Audience::Owner),
            resource: Some((owner, "order".into())),
            ..Default::default()
        },
    )
    .await;
    Ok(Json(json!({ "saved": true, "goods_tracking": tracking })).into_response())
}

// ── POST /store/made-to-order/media ────────────────────────────────────────────────────

/// Fotky k zakázce (`made-to-order/media/route.ts`): base64 v JSON, 1–6 souborů po max.
/// 6 MB, jen obrázky; košík nebo objednávka musí existovat; do veřejného bucketu.
pub async fn media(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Response> {
    use base64::Engine;
    let headers = req.headers().clone();
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await.unwrap_or_default();
    let body = crate::body::parse(&bytes)?;
    let invalid = |m: &str| ApiError::Invalid(m.to_string());
    let Value::Object(o) = &body else {
        return Err(invalid(&format!("Invalid input: expected object, received {}", js_type(&body))));
    };
    for k in ["cart_id", "order_id"] {
        if let Some(v) = o.get(k).filter(|v| !v.is_string()) {
            return Err(invalid(&format!("Invalid input: expected string, received {}", js_type(v))));
        }
    }
    let files = match o.get("files") {
        Some(Value::Array(a)) if a.is_empty() => return Err(invalid("Too small: expected array to have >=1 items")),
        Some(Value::Array(a)) if a.len() > 6 => return Err(invalid("Too big: expected array to have <=6 items")),
        Some(Value::Array(a)) => a.clone(),
        None => return Err(invalid("Invalid input: expected array, received undefined")),
        Some(v) => return Err(invalid(&format!("Invalid input: expected array, received {}", js_type(v)))),
    };
    let mut parsed = Vec::new();
    for f in &files {
        let (Some(name), Some(mime), Some(data)) = (f.get("filename").and_then(Value::as_str), f.get("mime_type").and_then(Value::as_str), f.get("data").and_then(Value::as_str)) else {
            return Err(invalid("Invalid input: expected string, received undefined"));
        };
        if name.is_empty() || mime.is_empty() || data.is_empty() {
            return Err(invalid("Too small: expected string to have >=1 characters"));
        }
        if name.encode_utf16().count() > 255 {
            return Err(invalid("Too big: expected string to have <=255 characters"));
        }
        parsed.push((name.to_string(), mime.to_string(), data.to_string()));
    }
    let cart_id = o.get("cart_id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let order_id = o.get("order_id").and_then(Value::as_str).filter(|s| !s.is_empty());
    if cart_id.is_none() && order_id.is_none() {
        return Err(invalid("Chybí košík nebo objednávka, ke které fotky patří."));
    }
    if let Some(cart) = cart_id {
        let ok: bool = sqlx::query_scalar("select exists(select 1 from cart where id = $1 and deleted_at is null)").bind(cart).fetch_one(&state.db).await?;
        if !ok {
            return Err(ApiError::NotFound("Košík nebyl nalezen.".into()));
        }
    } else if let Some(order) = order_id {
        let ok: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#).bind(order).fetch_one(&state.db).await?;
        if !ok {
            return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
        }
        access::require_strict_order_access(&state, &headers, order, &[], &body).await?;
    }
    let mut prepared = Vec::new();
    for (name, mime, data) in parsed {
        if !matches!(mime.to_lowercase().as_str(), "image/jpeg" | "image/png" | "image/webp" | "image/heic") {
            return Err(invalid("Přiložte prosím fotku ve formátu JPG, PNG nebo WEBP."));
        }
        let payload = match (data.starts_with("data:"), data.find(',')) {
            (true, Some(i)) => &data[i + 1..],
            _ => data.as_str(),
        };
        let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
        let buf = base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned.trim_end_matches('=')).unwrap_or_default();
        if buf.is_empty() {
            return Err(invalid("Jedna z fotek dorazila prázdná. Zkuste ji přidat znovu."));
        }
        if buf.len() > 6 * 1024 * 1024 {
            return Err(invalid("Fotka je příliš velká — pošlete prosím menší než 6 MB."));
        }
        prepared.push((super::upload::safe_name(&name, "zakazka-foto"), mime, buf));
    }
    let mut out = Vec::new();
    for (name, mime, buf) in prepared {
        let (id, url) = super::upload::create_file_with_key(&state.http, &name, &mime, buf, false).await.map_err(ApiError::Other)?;
        out.push(json!({ "id": id, "url": url }));
    }
    Ok(Json(json!({ "files": out })).into_response())
}


// ── dorovnání doplatku po návratu z brány ───────────────────────────────────────────

/// `POST /store/made-to-order/:orderId/reconcile-balance` (`reconcileOrderBalance` v
/// `lib/balance-payment.ts`): každá otevřená žádost o doplatek s relací se doptá brány;
/// zaplaceno → `processPaymentWorkflow` (captured) + `markBalanceRequestPaid` (žádost `paid`,
/// fáze „připraveno“ u `awaiting_balance`, `made-to-order.balance-paid`), zrušeno / chyba /
/// vypršelo → žádost `expired` s důvodem. Výsledek za objednávku: zaplaceno > selhalo >
/// čeká > nic. Přísný režim přístupu jako dřív; bez `ENGINE_WRITE` zastaví `require_writes` v routeru.
pub async fn reconcile_balance(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 16 * 1024 * 1024).await.unwrap_or_default();
    let json_body = crate::body::parse(&bytes).unwrap_or(Value::Null);
    access::require_strict_order_access(&state, &parts.headers, &order_id, &raw, &json_body).await?;
    Ok(Json(reconcile_order_balance(&state, &order_id).await?).into_response())
}

async fn reconcile_order_balance(state: &AppState, order_id: &str) -> ApiResult<Value> {
    let none = json!({ "status": "none", "request_id": null });
    let pos: Vec<serde_json::Map<String, Value>> = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null")
        .bind(order_id)
        .fetch_all(&state.db)
        .await?
        .iter()
        .map(crate::db::row_json)
        .collect();
    if pos.is_empty() {
        return Ok(none);
    }
    let po_ids: Vec<String> = pos.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(String::from)).collect();
    let requests: Vec<serde_json::Map<String, Value>> =
        sqlx::query("select *, amount::float8 as amount_f from production_payment_request where production_order_id = any($1) and deleted_at is null")
            .bind(&po_ids)
            .fetch_all(&state.db)
            .await?
            .iter()
            .map(crate::db::row_json)
            .collect();
    let s = |m: &serde_json::Map<String, Value>, k: &str| m.get(k).and_then(Value::as_str).map(str::to_string);
    let open: Vec<&serde_json::Map<String, Value>> = requests
        .iter()
        .filter(|r| s(r, "type").as_deref() == Some("balance") && matches!(s(r, "status").as_deref(), Some("pending" | "sent")) && s(r, "payment_session_id").is_some_and(|x| !x.is_empty()))
        .collect();
    if open.is_empty() {
        let balances: Vec<String> = requests
            .iter()
            .filter(|r| s(r, "type").as_deref() == Some("balance"))
            .map(|r| format!("{}/{}{}", s(r, "status").unwrap_or_default(), s(r, "create_state").unwrap_or_default(), if s(r, "payment_session_id").is_some() { "+session" } else { "-session" }))
            .collect();
        tracing::info!("[balance] reconcile {order_id}: žádný otevřený doplatek k dorovnání (balance žádostí: {}; stavy: {}).", balances.len(), if balances.is_empty() { "—".into() } else { balances.join(", ") });
        return Ok(none);
    }
    let rank = |st: &str| match st {
        "paid" => 3,
        "failed" => 2,
        "pending" => 1,
        _ => 0,
    };
    let ctx = crate::checkout::ctx(&state.db);
    let mut best = ("none".to_string(), Value::Null);
    for r in open {
        let Some(po) = pos.iter().find(|p| p.get("id") == r.get("production_order_id")) else { continue };
        let st = reconcile_balance_request(&ctx, order_id, po, r).await?;
        if rank(&st) > rank(&best.0) {
            best = (st, r.get("id").cloned().unwrap_or(Value::Null));
        }
    }
    Ok(json!({ "status": best.0, "request_id": best.1 }))
}

/// `reconcileBalanceRequest` → stav (`paid` / `failed` / `pending`).
async fn reconcile_balance_request(ctx: &crate::provoz::Ctx, order_id: &str, po: &serde_json::Map<String, Value>, r: &serde_json::Map<String, Value>) -> ApiResult<String> {
    let rid = r.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let sid = r.get("payment_session_id").and_then(Value::as_str).unwrap_or("").to_string();
    let session: Option<(String, Option<Value>)> = sqlx::query_as("select provider_id, data from payment_session where id = $1 and deleted_at is null").bind(&sid).fetch_optional(&ctx.db).await?;
    let Some((provider, data)) = session else { return Ok("pending".into()) };
    let (status, details) = match crate::jobs::payments::comgate_status(ctx, &provider, &data.unwrap_or(Value::Null)).await {
        Ok(x) => x,
        Err(e) => {
            tracing::warn!("[balance] Stav doplatku {rid} se při návratu nepodařilo ověřit: {e}");
            return Ok("pending".into());
        }
    };
    let status = status.to_lowercase();
    tracing::info!("[balance] reconcile {order_id}: doplatek {rid}, relace {sid} — brána hlásí stav „{status}“.");
    let now = crate::db::iso(Utc::now());
    if status == "captured" || status == "authorized" {
        // 1 — `processPaymentWorkflow({ action: "captured", data: { session_id, amount } })`, best-effort.
        let amount = r.get("raw_amount").and_then(|x| x.get("value")).and_then(Value::as_str).and_then(crate::cart::bn::Bn::parse).or_else(|| r.get("amount_f").and_then(Value::as_f64).map(crate::cart::bn::Bn::from_f64));
        match crate::checkout::webhook::process_captured(ctx, &sid, amount).await {
            Ok(Some(pid)) => {
                let (c2, p2) = (ctx.clone(), pid);
                tokio::spawn(async move { crate::checkout::effects::after_payment_captured(&c2, &p2).await });
            }
            Ok(None) => {}
            Err(e) => tracing::warn!("[balance] Nativní zaúčtování doplatku {rid} se nepodařilo: {e:?}"),
        }
        // 2+3 — `markBalanceRequestPaid` (brána).
        sqlx::query(
            "update production_payment_request set status = 'paid', provider_status = 'PAID', paid_at = coalesce(paid_at, $2::timestamptz),
                    last_checked_at = $2::timestamptz, updated_at = now() where id = $1",
        )
        .bind(&rid)
        .bind(&now)
        .execute(&ctx.db)
        .await?;
        if po.get("stage").and_then(Value::as_str) == Some("awaiting_balance") {
            sqlx::query("update production_order set stage = 'ready_to_ship', ready_to_ship_at = coalesce(ready_to_ship_at, $2::timestamptz), updated_at = now() where id = $1")
                .bind(po.get("id").and_then(Value::as_str))
                .bind(&now)
                .execute(&ctx.db)
                .await?;
        }
        let ev = crate::checkout::captured::BalancePaid {
            order_id: order_id.to_string(),
            production_order_id: po.get("id").and_then(Value::as_str).map(String::from),
            payment_request_id: rid.clone(),
            amount: r.get("amount_f").and_then(Value::as_f64).map(crate::db::num_json).unwrap_or(Value::Null),
            currency_code: r.get("currency_code").and_then(Value::as_str).map(String::from),
        };
        let c2 = ctx.clone();
        tokio::spawn(async move { crate::admin::write::made_to_order::money::on_balance_paid_all(&c2, &ev).await });
        tracing::info!("[balance] Doplatek {rid} dorovnán po návratu z brány (objednávka {order_id}).");
        return Ok("paid".into());
    }
    if ["canceled", "cancelled", "error", "expired"].contains(&status.as_str()) {
        sqlx::query(
            "update production_payment_request set status = 'expired', provider_status = $2, provider_error_reason = $3,
                    last_checked_at = $4::timestamptz, updated_at = now() where id = $1",
        )
        .bind(&rid)
        .bind(status.to_uppercase())
        .bind(crate::jobs::payments::duvod_cesky(details.get("paymentErrorReason")))
        .bind(&now)
        .execute(&ctx.db)
        .await?;
        return Ok("failed".into());
    }
    tracing::info!("[balance] reconcile {order_id}: doplatek {rid} zatím nedorovnán — brána hlásí „{status}“ (čeká se na zaplacení).");
    Ok("pending".into())
}
