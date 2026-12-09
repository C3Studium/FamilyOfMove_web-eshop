//! Zachycení plateb z administrace:
//!
//! - `POST /admin/payments/:id/capture {amount?}` — `capturePaymentWorkflow`: zachycení
//!   (kdo: `captured_by` = přihlášený uživatel), transakce objednávky, `payment.captured`
//!   (faktura, „Platba přijata“ po 5 min, poukazy, věrnostní kód, návrat z „problému s platbou“),
//!   odpověď `refetchPayment` s výchozími poli adminu,
//! - `POST /admin/merchant-orders/:id/dobirka-paid` — peníze z dobírky přijaté
//!   (`lib/dobirka-capture.ts`),
//! - `POST /admin/merchant-orders/:id/pickup-paid` — „Objednávka zaplacena“ u osobního
//!   odběru (`lib/pickup-capture.ts`).
//!
//! - `POST /admin/payments/:id/refund {amount?, refund_reason_id?, note?}` —
//!   `refundPaymentWorkflow` (`checkout::refunds`): vratka u poskytovatele, transakce,
//!   dobropisová řádka objednávky (nová verze), `payment.refunded` (e-mail zákazníkovi),
//! - `POST /admin/merchant-orders/:id/refund-difference` — vrácení rozdílu po úpravě
//!   objednávky (`metadata.refund_due`): kartou přes ComGate, jinak záznam k ručnímu vrácení,
//!   historie vrácení v metadatech a e-mail `order-refunded`.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};

use super::products::raw;
use crate::{
    auth::context::AuthContext,
    cart::bn::Bn,
    checkout::{self, providers},
    db::row_json,
    error::{ApiError, ApiResult},
    provoz, AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/payments/{id}/capture", post(capture))
        .route("/admin/payments/{id}/refund", post(refund))
        .route("/admin/merchant-orders/{id}/refund-difference", post(refund_difference))
        .route("/admin/merchant-orders/{id}/dobirka-paid", post(dobirka_paid))
        .route("/admin/merchant-orders/{id}/pickup-paid", post(pickup_paid))
}

/// `defaultAdminPaymentFields`.
static PAYMENT_FIELDS: &[&str] = &[
    "id",
    "currency_code",
    "amount",
    "captured_at",
    "payment_collection_id",
    "payment_session_id",
    "captures.id",
    "captures.amount",
    "refunds.id",
    "refunds.amount",
    "refunds.note",
    "refunds.payment_id",
    "refunds.refund_reason.label",
    "refunds.refund_reason.code",
];

fn actor(ctx: &Option<Extension<AuthContext>>) -> Option<String> {
    ctx.as_ref().map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

/// `capturePaymentWorkflow({ payment_id, captured_by, amount })` → zachycená platba
/// (odběratelé `payment.captured` běží po odpovědi).
pub async fn capture_workflow(ctx: &provoz::Ctx, payment_id: &str, amount: Option<Bn>, captured_by: Option<&str>) -> ApiResult<()> {
    checkout::webhook::capture_workflow_by(ctx, payment_id, amount, captured_by).await?;
    let (ctx2, pid) = (ctx.clone(), payment_id.to_string());
    tokio::spawn(async move { checkout::effects::after_payment_captured(&ctx2, &pid).await });
    Ok(())
}

async fn capture(State(state): State<Arc<AppState>>, Path(id): Path<String>, auth: Option<Extension<AuthContext>>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = match crate::body::parse(&raw.body) {
        Ok(Value::Object(m)) => m,
        Ok(_) => return ApiError::Invalid("Tělo požadavku musí být objekt.".into()).into_response(),
        Err(e) => return e.into_response(),
    };
    // Validátor `AdminCreatePaymentCapture` (`amount` kladné číslo, strict) — vlastní krátké hlášky.
    if let Some(k) = body.keys().find(|k| *k != "amount") {
        return ApiError::Invalid(format!("Neznámé pole '{k}'.")).into_response();
    }
    if !body.get("amount").is_none_or(|a| a.as_f64().is_some_and(|x| x.is_finite() && x > 0.0)) {
        return ApiError::Invalid("amount musí být kladné číslo.".into()).into_response();
    }
    let ctx = checkout::ctx(&state.db);
    let amount = body.get("amount").and_then(|a| Bn::parse(&crate::body::js_string(a)));
    let r: ApiResult<()> = async {
        let exists: bool = sqlx::query_scalar("select exists(select 1 from payment where id = $1 and deleted_at is null)").bind(&id).fetch_one(&state.db).await?;
        if !exists {
            return Err(ApiError::NotFound(format!("Payment with id: {id} was not found")));
        }
        capture_workflow(&ctx, &id, amount, actor(&auth).as_deref()).await
    }
    .await;
    if let Err(e) = r {
        return e.into_response();
    }
    // `refetchPayment(id, fields)`.
    let q = raw.query();
    let fields = q.iter().find(|(k, _)| k == "fields").map(|(_, v)| v.clone());
    refetch_payment(&state, &id, fields.as_deref()).await
}

/// `POST /admin/payments/:id/refund`.
async fn refund(State(state): State<Arc<AppState>>, Path(id): Path<String>, auth: Option<Extension<AuthContext>>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = match crate::body::parse(&raw.body) {
        Ok(Value::Object(m)) => m,
        Ok(_) => return ApiError::Invalid("Tělo požadavku musí být objekt.".into()).into_response(),
        Err(e) => return e.into_response(),
    };
    // `AdminCreatePaymentRefund` (strict): kladná částka, texty — vlastní krátké hlášky.
    for (k, v) in &body {
        let ok = match k.as_str() {
            "amount" => v.as_f64().is_some_and(|x| x.is_finite() && x > 0.0),
            "refund_reason_id" | "note" => v.is_string(),
            _ => return ApiError::Invalid(format!("Neznámé pole '{k}'.")).into_response(),
        };
        if !ok {
            return ApiError::Invalid(format!("Neplatná hodnota pole '{k}'.")).into_response();
        }
    }
    let ctx = checkout::ctx(&state.db);
    // `refundPaymentWorkflow`: platba, objednávka její kolekce a důvod vratky (`throw_if_key_not_found`).
    let exists: bool = match sqlx::query_scalar("select exists(select 1 from payment where id = $1 and deleted_at is null)").bind(&id).fetch_one(&state.db).await {
        Ok(b) => b,
        Err(e) => return ApiError::from(e).into_response(),
    };
    if !exists {
        return ApiError::NotFound(format!("Payment id not found: {id}")).into_response();
    }
    match checkout::refunds::order_of_payment(&ctx, &id).await {
        Ok(Some(_)) => {}
        Ok(None) => return ApiError::NotFound(format!("Order of payment {id} not found")).into_response(),
        Err(e) => return e.into_response(),
    }
    if let Some(r) = body.get("refund_reason_id").and_then(Value::as_str) {
        let ok = sqlx::query_scalar::<_, bool>("select exists(select 1 from refund_reason where id = $1 and deleted_at is null)").bind(r).fetch_one(&state.db).await.unwrap_or(false);
        if !ok {
            return ApiError::NotFound(format!("RefundReason id not found: {r}")).into_response();
        }
    }
    let input = checkout::refunds::Input {
        payment_id: id.clone(),
        amount: body.get("amount").and_then(|a| Bn::parse(&crate::body::js_string(a))),
        refund_reason_id: body.get("refund_reason_id").and_then(Value::as_str).map(str::to_string),
        note: body.get("note").and_then(Value::as_str).map(str::to_string),
        created_by: actor(&auth),
    };
    if let Err(e) = checkout::refunds::refund_workflow(&ctx, input).await {
        return e.into_response();
    }
    let (ctx2, pid) = (ctx.clone(), id.clone());
    tokio::spawn(async move { checkout::refunds::after_payment_refunded(&ctx2, &pid).await });
    let q = raw.query();
    let fields = q.iter().find(|(k, _)| k == "fields").map(|(_, v)| v.clone());
    refetch_payment(&state, &id, fields.as_deref()).await
}

/// `refetchPayment(id, fields)`. Výchozí pole chtějí `refunds.refund_reason.label/code` —
/// dotaz Medusy k vratce přidá i cizí klíč `refund_reason_id` a `refund_reason.id`.
async fn refetch_payment(state: &AppState, id: &str, fields: Option<&str>) -> Response {
    let ent = crate::admin::graph::entity("payment");
    let sel = crate::fields::parse(fields, PAYMENT_FIELDS);
    let p = match crate::admin::retrieve_sel(state, ent, id, &sel, false).await {
        Ok(p) => p.unwrap_or(Value::Null),
        Err(e) => return e.into_response(),
    };
    let mut p = p;
    if fields.is_none() {
        let reasons: Vec<(String, Option<String>)> = sqlx::query_as("select id, refund_reason_id from refund where payment_id = $1 and deleted_at is null").bind(id).fetch_all(&state.db).await.unwrap_or_default();
        if let Some(list) = p.get_mut("refunds").and_then(Value::as_array_mut) {
            for r in list.iter_mut().filter_map(Value::as_object_mut) {
                let rid = r.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let reason = reasons.iter().find(|(i, _)| *i == rid).and_then(|(_, x)| x.clone());
                r.insert("refund_reason_id".into(), json!(reason));
                if let (Some(rr), Some(x)) = (r.get_mut("refund_reason").and_then(Value::as_object_mut), &reason) {
                    rr.insert("id".into(), json!(x));
                }
            }
        }
    }
    Json(json!({ "payment": p })).into_response()
}

/// `POST /admin/merchant-orders/:id/refund-difference`.
async fn refund_difference(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    let ctx = checkout::ctx(&state.db);
    let r: ApiResult<Value> = async {
        let Some((o, _, payments)) = order_payments(&state, &order_id).await? else {
            return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
        };
        let row: (Option<Value>, Option<String>, Option<String>, Option<String>, Option<String>) = sqlx::query_as(
            r#"select o.metadata, o.email, c.first_name, sa.country_code, ba.country_code from "order" o left join customer c on c.id = o.customer_id
                 left join order_address sa on sa.id = o.shipping_address_id left join order_address ba on ba.id = o.billing_address_id where o.id = $1"#,
        )
        .bind(&order_id)
        .fetch_one(&state.db)
        .await?;
        let (meta, email, first_name, ship_cc, bill_cc) = row;
        let meta = meta.and_then(|m| m.as_object().cloned()).unwrap_or_default();
        let due = meta.get("refund_due").cloned().unwrap_or(Value::Null);
        let amount = crate::provoz::customer_email::to_number(due.get("amount"));
        if due.is_null() || !due.is_object() || !(amount > 0.0) {
            return Err(ApiError::NotFound("U téhle objednávky není evidovaný žádný rozdíl k vrácení.".into()));
        }
        let card = payments.iter().find(|p| {
            p.get("provider_id").and_then(Value::as_str) == Some(providers::COMGATE)
                && !p.get("captured_at").is_none_or(Value::is_null)
                && p.get("canceled_at").is_none_or(Value::is_null)
        });
        let disp = disp(&o);
        let method = match card {
            Some(p) => {
                let pid = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                checkout::refunds::refund_workflow(
                    &ctx,
                    checkout::refunds::Input {
                        payment_id: pid.clone(),
                        amount: Bn::parse(&crate::body::js_string(&crate::db::num_json(amount))),
                        refund_reason_id: None,
                        note: Some(format!("Vrácení rozdílu po úpravě objednávky #{disp}")),
                        created_by: None,
                    },
                )
                .await?;
                let ctx2 = ctx.clone();
                tokio::spawn(async move { checkout::refunds::after_payment_refunded(&ctx2, &pid).await });
                "comgate"
            }
            None => "manual",
        };
        let currency = due.get("currency_code").and_then(Value::as_str).map(str::to_string).or_else(|| o.get("currency_code").and_then(Value::as_str).map(str::to_string));
        let history = meta.get("refund_history").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut entry = Map::new();
        entry.insert("amount".into(), crate::db::num_json(amount));
        entry.insert("currency_code".into(), json!(currency));
        entry.insert("reason".into(), due.get("reason").filter(|v| !v.is_null()).cloned().unwrap_or(json!("customer_edit")));
        entry.insert("method".into(), json!(method));
        entry.insert("refunded_at".into(), json!(crate::db::iso(chrono::Utc::now())));
        let mut new_history = history.clone();
        new_history.push(Value::Object(entry));
        sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('refund_due', null, 'refund_history', $2::jsonb), updated_at = now() where id = $1"#)
            .bind(&order_id)
            .bind(Value::Array(new_history))
            .execute(&state.db)
            .await?;
        if let Some(to) = email.filter(|e| !e.is_empty()) {
            let locale = crate::provoz::customer_email::email_locale_of(&crate::provoz::customer_email::LocaleSource {
                metadata: Some(Value::Object(meta.clone())),
                shipping_country: ship_cc,
                billing_country: bill_cc,
            });
            let en = locale == "en";
            let mut data = Map::new();
            if locale != "cs" {
                data.insert("locale".into(), json!(locale));
            }
            if let Some(n) = first_name {
                data.insert("customerName".into(), json!(n));
            }
            data.insert("orderNumber".into(), json!(format!("#{disp}")));
            data.insert("refundAmount".into(), json!(crate::provoz::customer_email::format_money(amount, currency.as_deref(), locale)));
            let mto = due.get("reason").and_then(Value::as_str) == Some("mto_cancelled");
            data.insert(
                "refundReason".into(),
                json!(match (mto, en) {
                    (true, false) => "Zrušená zakázka",
                    (true, true) => "Cancelled commission",
                    (false, false) => "Vrácení rozdílu po úpravě objednávky",
                    (false, true) => "Refund of the difference after your order was changed",
                }),
            );
            let link = crate::provoz::customer_email::order_link(&ctx, &order_id);
            if !link.is_empty() {
                data.insert("orderLink".into(), json!(link));
            }
            let _ = crate::provoz::notify::create_notifications(
                &ctx,
                vec![crate::provoz::notify::NewNotification {
                    to,
                    channel: "email".into(),
                    template: "order-refunded".into(),
                    data: Value::Object(data),
                    idempotency_key: Some(format!("refund-difference:{order_id}:{}", history.len())),
                    ..Default::default()
                }],
            )
            .await;
        }
        let shown = crate::body::js_string(&crate::db::num_json(amount));
        Ok(json!({
            "refunded": true,
            "method": method,
            "amount": crate::db::num_json(amount),
            "message": if method == "comgate" { format!("Vráceno {shown} Kč na kartu přes ComGate.") } else { format!("Zaznamenáno {shown} Kč k ručnímu vrácení (objednávka nebyla placená kartou).") },
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

type Obj = Map<String, Value>;

async fn order_payments(state: &AppState, order_id: &str) -> ApiResult<Option<(Obj, Vec<Obj>, Vec<Obj>)>> {
    let Some(o) = sqlx::query(r#"select id, display_id, currency_code from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(&state.db).await?.as_ref().map(row_json) else {
        return Ok(None);
    };
    let collections: Vec<Obj> = sqlx::query(
        "select pc.id, pc.status::text as status, pc.amount, pc.captured_amount from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id
          where l.order_id = $1 and l.deleted_at is null and pc.deleted_at is null",
    )
    .bind(order_id)
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let payments: Vec<Obj> = sqlx::query(
        "select p.id, p.provider_id, p.captured_at, p.canceled_at, p.payment_collection_id from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id
          where l.order_id = $1 and l.deleted_at is null and p.deleted_at is null order by p.created_at, p.id",
    )
    .bind(order_id)
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    Ok(Some((o, collections, payments)))
}

fn open(p: &Obj) -> bool {
    p.get("captured_at").is_none_or(Value::is_null) && p.get("canceled_at").is_none_or(Value::is_null)
}

fn disp(o: &Obj) -> String {
    o.get("display_id").map(crate::body::js_string).unwrap_or_else(|| o.get("id").and_then(Value::as_str).unwrap_or("").to_string())
}

/// Výsledek `captureDobirkaPayment`.
pub(crate) enum Dobirka {
    Captured,
    Already,
    NotDobirka,
    NotFound,
}

/// `captureDobirkaPayment(orderId, {capturedBy})` — otevřená platba dobírky → zachycená
/// (`capturePaymentWorkflow`); sdílí tlačítko „Peníze přišly“ a webhook iDokladu.
pub(crate) async fn capture_dobirka(state: &AppState, order_id: &str, captured_by: Option<&str>) -> ApiResult<Dobirka> {
    let Some((o, _, payments)) = order_payments(state, order_id).await? else { return Ok(Dobirka::NotFound) };
    let cod: Vec<&Obj> = payments.iter().filter(|p| p.get("provider_id").and_then(Value::as_str) == Some(providers::DOBIRKA)).collect();
    if cod.is_empty() {
        return Ok(Dobirka::NotDobirka);
    }
    let Some(p) = cod.into_iter().find(|p| open(p)) else { return Ok(Dobirka::Already) };
    let pid = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    capture_workflow(&checkout::ctx(&state.db), &pid, None, captured_by).await?;
    tracing::info!("[dobirka] Objednávka #{}: peníze z dobírky zapsané jako přijaté.", disp(&o));
    Ok(Dobirka::Captured)
}

/// `POST /admin/merchant-orders/:id/dobirka-paid` (`captureDobirkaPayment`).
async fn dobirka_paid(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, auth: Option<Extension<AuthContext>>) -> Response {
    let r: ApiResult<Value> = async {
        match capture_dobirka(&state, &order_id, actor(&auth).as_deref()).await? {
            Dobirka::NotFound => Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())),
            Dobirka::NotDobirka => Err(ApiError::NotAllowed("Tato objednávka není na dobírku — peníze se zapisují jen u dobírkových objednávek.".into())),
            Dobirka::Already => Ok(json!({ "captured": false, "message": "Peníze u této objednávky už jsou zapsané." })),
            Dobirka::Captured => Ok(json!({ "captured": true })),
        }
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `POST /admin/merchant-orders/:id/pickup-paid` (`capturePickupPayment`).
async fn pickup_paid(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, auth: Option<Extension<AuthContext>>) -> Response {
    let r: ApiResult<Value> = async {
        let Some((o, collections, payments)) = order_payments(&state, &order_id).await? else {
            return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
        };
        if !super::merchant_orders::is_pickup(&state.db, &order_id).await? {
            return Err(ApiError::NotAllowed("Tahle objednávka se nevyzvedává osobně — platbu na místě lze zapsat jen u osobního odběru.".into()));
        }
        let live: Vec<&Obj> = collections.iter().filter(|c| !matches!(c.get("status").and_then(Value::as_str), Some("canceled" | "failed"))).collect();
        let num = |c: &Obj, k: &str| crate::provoz::customer_email::to_number(c.get(k));
        let due: f64 = live.iter().map(|c| num(c, "amount") - num(c, "captured_amount")).sum();
        let live_ids: Vec<&str> = live.iter().filter_map(|c| c.get("id").and_then(Value::as_str)).collect();
        let pay_later = |p: &&Obj| matches!(p.get("provider_id").and_then(Value::as_str), Some(providers::PICKUP | providers::DOBIRKA | "pp_pickup_pickup"));
        let candidate = payments.iter().filter(|p| p.get("payment_collection_id").and_then(Value::as_str).is_some_and(|c| live_ids.contains(&c))).filter(pay_later).find(|p| open(p));
        let currency = o.get("currency_code").and_then(Value::as_str).unwrap_or("czk").to_string();
        let epsilon = if matches!(currency.to_lowercase().as_str(), "jpy" | "krw" | "huf") { 0.5 } else { 0.005 };
        let Some(p) = candidate else {
            if due <= epsilon {
                return Ok(json!({ "captured": false, "message": "Peníze u této objednávky už jsou zapsané." }));
            }
            return Err(ApiError::NotAllowed(format!(
                "Zbývá {}, ke kterým tu není co zachytit — zapište je prosím tlačítkem „Zaplaceno na místě\" v panelu zakázky.",
                crate::provoz::customer_email::format_money(due, Some(&currency), "cs")
            )));
        };
        let pid = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        capture_workflow(&checkout::ctx(&state.db), &pid, None, actor(&auth).as_deref()).await?;
        tracing::info!("[odber] Objednávka #{}: platba na místě zapsaná jako přijatá.", disp(&o));
        Ok(json!({ "captured": true }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}
