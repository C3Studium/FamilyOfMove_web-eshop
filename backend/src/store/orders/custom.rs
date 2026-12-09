//! Vlastní čtecí routy projektu nad objednávkou (`backend/src/api/store/orders/[id]/*`):
//!
//! - `GET /self-service` — podepsaný token pro stránky úpravy / reklamace (bez přihlášení),
//! - `GET /guest-refund` — předvyplnění stránky reklamace z e-mailu (token),
//! - `GET /progress` — „kde je moje objednávka" (vlastník nebo token).
//!
//! Přístup: přihlášení je volitelné (`authenticate(..., { allowUnauthenticated: true })`),
//! vlastnictví / token ověřuje handler stejně jako Medusa.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::access::{sign_order_token, verify_order_token};
use crate::{
    auth::context::{self, CUSTOMER},
    db::row_json,
    error::{ApiError, ApiResult},
    store::catalog::query_pairs,
    AppState,
};

/// Volitelné přihlášení zákazníka (nikdy `Err`; `Result` kvůli volajícím).
pub async fn optional_customer(state: &AppState, headers: &axum::http::HeaderMap) -> Result<Option<String>, ()> {
    let r = context::resolve(state, headers, &CUSTOMER).await;
    match r.ctx {
        Some(c) if !c.actor_id().is_empty() => Ok(Some(c.actor_id().to_string())),
        // Relace, kterou Rust nezná (dřív vydaná Medusou), = nepřihlášený — Medusa už ji nevyřídí.
        _ => Ok(None),
    }
}

fn token_of(raw: &[(String, String)]) -> Option<String> {
    // Express (qs): `?token=a&token=b` je pole → `typeof !== "string"` → žádný token.
    let all: Vec<&String> = raw.iter().filter(|(k, _)| k == "token").map(|(_, v)| v).collect();
    match all.as_slice() {
        [one] => Some((*one).clone()),
        _ => None,
    }
}

/// `toNumber` z `lib/amount.ts`.
pub fn to_number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => js_number(s),
        Some(Value::Object(o)) => {
            let inner = ["value", "numeric_", "numeric", "raw_", "raw"].iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()));
            to_number(inner)
        }
        _ => 0.0,
    }
}

/// `Number("…")` v JS (prázdný řetězec = 0, nesmysl = NaN → 0).
fn js_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    t.parse::<f64>().ok().filter(|f| f.is_finite()).unwrap_or(0.0)
}

/// Hodnota číselného sloupce modulu (`raw_x` má přednost, jako BigNumber v Meduse).
pub fn amount(m: &Map<String, Value>, k: &str) -> Option<f64> {
    match m.get(&format!("raw_{k}")) {
        Some(Value::Object(o)) if o.get("value").is_some_and(|v| !v.is_null()) => Some(to_number(o.get("value"))),
        _ => m.get(k).filter(|v| !v.is_null()).map(|v| to_number(Some(v))),
    }
}

/// Číslo do JSONu jako JS (celé bez `.0`).
pub fn js(v: f64) -> Value {
    crate::db::num_json(v)
}

fn round_money(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

// ── GET /store/orders/:id/self-service ──────────────────────────────────────────────────

/// Token pro self-service stránky — vydá se každému, kdo zná id (jako Medusa; viz hlášení).
/// S `ORDER_ACCESS_STRICT=1` jen vlastníkovi nebo s `?cart_id=` (`access::self_service_allowed`).
pub async fn self_service(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let exists: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#)
        .bind(&id)
        .fetch_one(&state.db)
        .await?;
    let raw = query_pairs(&req);
    if !exists || !super::access::self_service_allowed(&state, req.headers(), &id, &raw).await? {
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nenalezena." }))).into_response());
    }
    Ok(Json(json!({ "token": sign_order_token(&state.cfg, &id) })).into_response())
}

// ── GET /store/orders/:id/guest-refund ──────────────────────────────────────────────────

const BAD_LINK: &str = "Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo se nám ozvěte.";

/// Položky objednávky v aktuální verzi (řádek + množství z `order_item`), seřazené podle id řádku.
async fn order_lines(db: &sqlx::PgPool, order_id: &str) -> ApiResult<Vec<Map<String, Value>>> {
    let rows = sqlx::query(
        r#"select li.id, li.title, li.product_title, li.variant_title, li.thumbnail, li.metadata, li.variant_id, li.product_id,
                  oi.quantity, oi.raw_quantity, p.metadata as product_metadata
           from order_item oi
           join "order" o on o.id = oi.order_id and o.version = oi.version
           join order_line_item li on li.id = oi.item_id and li.deleted_at is null
           left join product p on p.id = li.product_id and p.deleted_at is null
           where oi.order_id = $1 and oi.deleted_at is null
           order by li.id"#,
    )
    .bind(order_id)
    .fetch_all(db)
    .await?;
    Ok(rows.iter().map(row_json).collect())
}

/// `isServiceLine` (balné, doběrečné): značka v metadatech a žádný výrobek za řádkem.
pub fn is_service_line(item: &Map<String, Value>) -> bool {
    let meta = item.get("metadata").and_then(Value::as_object);
    let flag = |k: &str| meta.and_then(|m| m.get(k)).is_some_and(truthy);
    let no_product = item.get("variant_id").is_none_or(|v| !truthy(v)) && item.get("product_id").is_none_or(|v| !truthy(v));
    (flag("packaging_fee") || flag("dobirka_fee")) && no_product
}

/// JS pravdivost hodnoty.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `lineQuantityOf`: první kladné z quantity / raw_quantity.
fn line_quantity(item: &Map<String, Value>) -> f64 {
    for k in ["quantity", "raw_quantity"] {
        let q = to_number(item.get(k));
        if q > 0.0 {
            return q;
        }
    }
    0.0
}

pub async fn guest_refund(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> ApiResult<Response> {
    let raw = query_pairs(&req);
    if !verify_order_token(&state.cfg, &id, token_of(&raw).as_deref()) {
        return Err(ApiError::Unauthorized(BAD_LINK.into()));
    }
    let order = sqlx::query(r#"select id, display_id, email, created_at, currency_code from "order" where id = $1 and deleted_at is null"#)
        .bind(&id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound("Objednávka nebyla nalezena.".into()))?;
    let order = row_json(&order);
    let items: Vec<Value> = order_lines(&state.db, &id)
        .await?
        .into_iter()
        .filter(|i| !is_service_line(i))
        .map(|i| {
            let mto = i.get("metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy)
                || i.get("product_metadata").and_then(|m| m.get("made_to_order")).is_some_and(truthy);
            let title = i.get("product_title").filter(|t| truthy(t)).or(i.get("title")).cloned().unwrap_or(Value::Null);
            json!({ "id": i.get("id"), "title": title, "quantity": js(line_quantity(&i)), "is_made_to_order": mto })
        })
        .collect();
    let all_mto = !items.is_empty() && items.iter().all(|i| i["is_made_to_order"] == Value::Bool(true));
    let display = match order.get("display_id") {
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => "null".into(),
    };
    Ok(Json(json!({
        "order_display_id": display,
        "email": order.get("email"),
        "created_at": order.get("created_at"),
        "currency_code": order.get("currency_code"),
        "items": items,
        "all_made_to_order": all_mto,
    }))
    .into_response())
}

// ── GET /store/orders/:id/progress ──────────────────────────────────────────────────────

/// Podpis odkazu na doplatek (`lib/balance-payment-link.ts`): HMAC `balance:<id>`.
pub fn sign_balance_token(state: &AppState, order_id: &str) -> String {
    use hmac::{Hmac, Mac};
    let secret = if !state.cfg.jwt_secret.is_empty() { &state.cfg.jwt_secret } else { &state.cfg.cookie_secret };
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere libovolný klíč");
    mac.update(format!("balance:{order_id}").as_bytes());
    let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect();
    hex[..32].to_string()
}

/// `balancePaymentUrl(orderId, productionOrderId)` — adresa backendu z `BACKEND_PUBLIC_URL`
/// / `MEDUSA_BACKEND_URL`, bez ní `null`.
pub fn balance_payment_url(state: &AppState, order_id: &str, production_order_id: Option<&str>) -> Option<String> {
    let base = ["BACKEND_PUBLIC_URL", "MEDUSA_BACKEND_URL"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()))?;
    let base = base.trim_end_matches('/');
    let po = production_order_id
        .map(|p| format!("&production_order_id={}", crate::email::encode_uri_component(p)))
        .unwrap_or_default();
    Some(format!("{base}/made-to-order/{order_id}/pay-balance?token={}{po}", sign_balance_token(state, order_id)))
}

/// Zakázky objednávky seřazené jako `sortCommissions` (čas vzniku, pak id).
pub async fn commissions_of(db: &sqlx::PgPool, order_id: &str) -> ApiResult<Vec<Map<String, Value>>> {
    let rows = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null order by created_at asc, id asc")
        .bind(order_id)
        .fetch_all(db)
        .await?;
    Ok(rows.iter().map(row_json).collect())
}

/// `productionOutstanding` → `outstandingFor` (zaokrouhleno, nikdy pod nulu).
pub fn outstanding_for(po: &Map<String, Value>, requests: &[Map<String, Value>]) -> f64 {
    if po.get("stage").and_then(Value::as_str) == Some("cancelled") {
        return 0.0;
    }
    let base = amount(po, "agreed_total").or_else(|| amount(po, "original_total")).unwrap_or(0.0);
    let total = base + amount(po, "surcharge").unwrap_or(0.0) + amount(po, "shipping_total").unwrap_or(0.0) + amount(po, "packaging_total").unwrap_or(0.0);
    let paid = requests
        .iter()
        .filter(|r| r.get("status").and_then(Value::as_str) == Some("paid"))
        .fold(0.0, |s, r| s + amount(r, "amount").unwrap_or(0.0));
    round_money((total - paid).max(0.0))
}

fn status(key: &str, label: &str, detail: Option<&str>) -> Value {
    json!({ "key": key, "label": label, "detail": detail })
}

/// `customerOrderStatus` (lib/order-customer-status.ts).
fn customer_order_status(
    canceled: bool,
    merchant_stage: Option<&str>,
    production_stage: Option<&str>,
    pickup: bool,
    shipped: bool,
    delivered: bool,
    fully_refunded: bool,
    claims: &[Map<String, Value>],
) -> Value {
    let time = |c: &Map<String, Value>| {
        c.get("created_at")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| t.timestamp_millis())
            .unwrap_or(0)
    };
    let mut sorted: Vec<&Map<String, Value>> = claims.iter().collect();
    sorted.sort_by_key(|c| std::cmp::Reverse(time(c)));
    let st = |c: &Map<String, Value>| c.get("status").and_then(Value::as_str).unwrap_or("").to_string();
    let kind = |c: &Map<String, Value>| c.get("kind").and_then(Value::as_str).map(str::to_string);
    let noun = |k: Option<&str>| match k {
        Some("odstoupeni") => "Odstoupení",
        Some("vraceni") => "Vrácení",
        _ => "Reklamace",
    };
    if let Some(open) = sorted.iter().find(|c| ["pending", "approved", "received"].contains(&st(c).as_str())) {
        let k = kind(open);
        let reklamace = k.as_deref().unwrap_or("reklamace") == "reklamace";
        let n = noun(k.as_deref());
        return match st(open).as_str() {
            "approved" => status(
                "claim_approved",
                &if reklamace { "Reklamace uznána".to_string() } else { format!("{n} schváleno") },
                Some(if reklamace {
                    "Vyřizujeme ji — podrobnosti a další postup najdete u žádosti níž."
                } else {
                    "Čekáme na vrácené zboží. Adresu a postup najdete u žádosti níž."
                }),
            ),
            "received" => status("claim_received", "Zboží máme zpět", Some(if reklamace { "Reklamaci dokončujeme." } else { "Vracíme peníze." })),
            _ => status(
                "claim_pending",
                &if reklamace { "Reklamaci posuzujeme".to_string() } else { format!("{n} přijato") },
                Some("Žádost máme a brzy se ozveme."),
            ),
        };
    }
    if canceled || merchant_stage == Some("cancelled") {
        return status("canceled", "Zrušeno", fully_refunded.then_some("Peníze jsme vrátili."));
    }
    if let Some(resolved) = sorted.iter().find(|c| st(c) == "resolved") {
        let refunded = to_number(resolved.get("refund_amount")) > 0.005;
        if kind(resolved).as_deref().unwrap_or("reklamace") == "reklamace" {
            return status("claim_resolved", "Reklamace vyřízena", refunded.then_some("Peníze jsme vrátili."));
        }
        return status("returned", if refunded { "Vráceno — peníze vráceny" } else { "Vráceno" }, None);
    }
    if fully_refunded {
        return status("refunded", "Peníze vráceny", None);
    }
    if delivered {
        return if pickup { status("picked_up", "Vyzvednuto", None) } else { status("delivered", "Doručeno", None) };
    }
    if shipped || merchant_stage == Some("shipped") {
        return if pickup {
            status("picked_up", "Vyzvednuto", None)
        } else {
            status("shipped", "Odesláno", Some("Zásilka je na cestě."))
        };
    }
    match production_stage {
        Some("specification_pending") => {
            return status(
                "production_specification",
                "Posuzujeme zadání",
                Some("Projdeme, co si představujete, a potvrdíme zakázku e-mailem."),
            )
        }
        Some("confirmed") => return status("production_confirmed", "Zadání potvrzeno", Some("Do výroby se pustíme brzy — dáme vědět.")),
        Some("in_production") => return status("production_in_progress", "Ve výrobě", Some("Zakázka vzniká v provozovně.")),
        Some("awaiting_balance") => {
            return status("production_awaiting_balance", "Hotovo — čeká na doplatek", Some("Po doplacení zakázku zabalíme a pošleme."))
        }
        _ => {}
    }
    match merchant_stage {
        Some("shipping") if pickup => status("ready_pickup", "Připraveno k vyzvednutí", Some("Můžete si pro objednávku přijít.")),
        Some("shipping") => status("ready", "Chystáme k odeslání", Some("Zabaleno, čeká na předání dopravci.")),
        Some("working") => status("working", "Připravujeme", None),
        Some("payment_problem") => status("payment_pending", "Čeká na platbu", None),
        _ => status("received", "Přijato", None),
    }
}

/// `isPersonalPickupOrder` nad `shipping_methods.data` (jméno a poskytovatel se nenačítají).
fn is_pickup(methods: &[Value]) -> bool {
    methods.iter().any(|data| {
        let code = match data.get("service_code") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(v) => crate::body::js_string(v),
        };
        if !code.is_empty() && code != "PICKUP" {
            return false;
        }
        data.get("personal_pickup") == Some(&Value::Bool(true)) || code == "PICKUP"
    })
}

pub async fn progress(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let customer = optional_customer(&state, req.headers()).await.ok().flatten();
    let raw = query_pairs(&req);
    match progress_inner(&state, &id, customer.as_deref(), token_of(&raw).as_deref()).await {
        Ok(r) => r,
        Err(e) => e.into_response(),
    }
}

async fn progress_inner(state: &AppState, id: &str, customer: Option<&str>, token: Option<&str>) -> ApiResult<Response> {
    let token_ok = verify_order_token(&state.cfg, id, token);
    if customer.is_none() && !token_ok {
        return Ok((StatusCode::UNAUTHORIZED, Json(json!({ "message": "Přihlaste se prosím." }))).into_response());
    }
    let db = &state.db;
    let order = sqlx::query(r#"select id, customer_id, currency_code, status::text as status from "order" where id = $1 and deleted_at is null"#)
        .bind(id)
        .fetch_optional(db)
        .await?
        .map(|r| row_json(&r));
    let Some(order) = order.filter(|o| token_ok || o.get("customer_id").and_then(Value::as_str) == customer) else {
        // Cizí i neexistující objednávka stejně — neprozradit, že id existuje.
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nebyla nalezena." }))).into_response());
    };

    let merchant = sqlx::query("select * from merchant_order_state where order_id = $1 and deleted_at is null order by created_at, id limit 1")
        .bind(id)
        .fetch_optional(db)
        .await?
        .map(|r| row_json(&r));
    let productions = commissions_of(db, id).await?;
    let production = productions
        .iter()
        .find(|p| p.get("stage").and_then(Value::as_str) != Some("cancelled"))
        .or(productions.first());

    let mut outstanding = 0.0;
    let mut making: Vec<Value> = Vec::new();
    let mut commissions: Vec<Value> = Vec::new();
    if !productions.is_empty() {
        let notes = sqlx::query(
            "select * from production_note where order_id = $1 and visible_to_customer = true and deleted_at is null \
             order by created_at desc limit 20",
        )
        .bind(id)
        .fetch_all(db)
        .await?;
        making = notes
            .iter()
            .map(row_json)
            .map(|n| {
                json!({
                    "text": n.get("text").cloned().unwrap_or(Value::Null),
                    "image_url": n.get("image_url").cloned().unwrap_or(Value::Null),
                    "at": n.get("created_at").cloned().unwrap_or(Value::Null),
                    "production_order_id": n.get("production_order_id").cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
        let ids: Vec<String> = productions.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string)).collect();
        let requests: Vec<Map<String, Value>> = sqlx::query(
            "select * from production_payment_request where production_order_id = any($1) and deleted_at is null order by created_at asc",
        )
        .bind(&ids)
        .fetch_all(db)
        .await?
        .iter()
        .map(row_json)
        .collect();
        let mut sum = 0.0;
        for p in &productions {
            let pid = p.get("id").and_then(Value::as_str).unwrap_or_default();
            let reqs: Vec<Map<String, Value>> =
                requests.iter().filter(|r| r.get("production_order_id").and_then(Value::as_str) == Some(pid)).cloned().collect();
            let owed = outstanding_for(p, &reqs);
            sum += owed;
            let title = p.get("line_title").filter(|t| t.is_string()).cloned().unwrap_or(Value::Null);
            let stage = match p.get("stage") {
                Some(Value::String(s)) => s.clone(),
                Some(v) => crate::body::js_string(v),
                None => "undefined".into(),
            };
            commissions.push(json!({
                "production_order_id": pid,
                "title": title,
                "stage": stage,
                "outstanding": js(owed),
                "payment_url": if owed > 0.0 { balance_payment_url(state, id, Some(pid)).map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
            }));
        }
        outstanding = round_money(sum);
    }

    let stage = merchant.as_ref().and_then(|m| m.get("stage")).and_then(Value::as_str).map(str::to_string);
    let fuls: Vec<Map<String, Value>> = sqlx::query(
        "select f.shipped_at, f.delivered_at, f.canceled_at from order_fulfillment ofu \
         join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null \
         where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null",
    )
    .bind(id)
    .fetch_all(db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let set = |f: &Map<String, Value>, k: &str| f.get(k).is_some_and(|v| !v.is_null());
    // Zaplaceno a vráceno jako v Meduse: součet čísel v JS (nezrušené platby, jejich refundace).
    let payments: Vec<Map<String, Value>> = sqlx::query(
        "select p.id, p.amount, p.raw_amount from order_payment_collection opc \
         join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null \
         join payment p on p.payment_collection_id = pc.id and p.deleted_at is null and p.canceled_at is null \
         where opc.order_id = $1 and opc.deleted_at is null order by pc.id, p.id",
    )
    .bind(id)
    .fetch_all(db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let payment_ids: Vec<String> = payments.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    let paid = payments.iter().fold(0.0, |s, p| s + amount(p, "amount").unwrap_or(0.0));
    let refunded = sqlx::query("select amount, raw_amount from refund where payment_id = any($1) and deleted_at is null order by id")
        .bind(&payment_ids)
        .fetch_all(db)
        .await?
        .iter()
        .map(row_json)
        .fold(0.0, |s, r| s + amount(&r, "amount").unwrap_or(0.0));
    let methods: Vec<Value> = sqlx::query_scalar::<_, Option<Value>>(
        r#"select sm.data from order_shipping os join "order" o on o.id = os.order_id and o.version = os.version
           join order_shipping_method sm on sm.id = os.shipping_method_id and sm.deleted_at is null
           where os.order_id = $1 and os.deleted_at is null"#,
    )
    .bind(id)
    .fetch_all(db)
    .await?
    .into_iter()
    .map(|d| d.unwrap_or(Value::Null))
    .collect();
    let claims: Vec<Map<String, Value>> =
        sqlx::query("select kind, status, refund_amount, resolution, created_at from return_request where order_id = $1 and deleted_at is null order by created_at desc")
            .bind(id)
            .fetch_all(db)
            .await
            .map(|rows| rows.iter().map(row_json).collect())
            .unwrap_or_default();

    let st = customer_order_status(
        order.get("status").and_then(Value::as_str) == Some("canceled"),
        stage.as_deref(),
        production.and_then(|p| p.get("stage")).and_then(Value::as_str),
        is_pickup(&methods),
        fuls.iter().any(|f| set(f, "shipped_at")),
        fuls.iter().any(|f| set(f, "delivered_at")),
        paid > 0.005 && refunded >= paid - 0.01,
        &claims,
    );
    let label = st.get("label").cloned().unwrap_or(Value::Null);
    let balance = if outstanding > 0.0 {
        let currency = production
            .and_then(|p| p.get("currency_code"))
            .filter(|c| truthy(c))
            .or(order.get("currency_code").filter(|c| truthy(c)))
            .and_then(Value::as_str)
            .unwrap_or("czk")
            .to_string();
        let url = commissions
            .iter()
            .find_map(|c| c.get("payment_url").and_then(Value::as_str).map(str::to_string))
            .or_else(|| balance_payment_url(state, id, None));
        json!({ "outstanding": js(outstanding), "currency_code": currency, "payment_url": url })
    } else {
        Value::Null
    };
    Ok(Json(json!({
        "stage": stage,
        "stage_label": label,
        "status": st,
        "stage_changed_at": merchant.as_ref().and_then(|m| m.get("stage_changed_at")).cloned().unwrap_or(Value::Null),
        "made_to_order": production.is_some(),
        "promised_at": production.and_then(|p| p.get("estimated_completion_at")).cloned().unwrap_or(Value::Null),
        "making": making,
        "balance": balance,
        "commissions": commissions,
    }))
    .into_response())
}
