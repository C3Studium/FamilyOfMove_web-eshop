//! Oznámení ComGate (`api/hooks/payment/pp_comgate_comgate/route.ts`) a
//! `processPaymentWorkflow` (core-flows) — zaplacená relace se zachytí (nebo
//! autorizuje a zachytí) a košík se dokončí. Platí pro košík i platby mimo něj
//! (kurz i doplatek kurzu po změně počtu osob, poukaz, záloha / doplatek zakázky, doplatek
//! úpravy objednávky).
//!
//! Bezpečnost (oproti TS přísnější, viz hlášení dílu 6):
//! - stav i částku říká jen ověřený dotaz na ComGate (`/payment/transId/…`), tělo je
//!   jen upozornění; `secret`/`merchant` v těle, pokud přijdou, musí sedět,
//! - ověřená částka a měna musí sedět s relací — jinak se nic nezachytí
//!   (TS by zachytil, co ComGate řekl, a dokončil objednávku i při nedoplatku),
//! - opakované oznámení nic nezdvojí: zachycení je pod zámkem řádku platby,
//!   transakce objednávky jsou bez duplicit podle `reference_id`.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{complete, dbx, order, payment, providers};
use crate::{cart::bn::Bn, error::ApiResult, provoz::Ctx, AppState};

/// `POST /hooks/payment/pp_comgate_comgate`.
pub async fn comgate(State(state): State<Arc<AppState>>, body: Bytes) -> Response {
    let ctx = super::ctx(&state.db);
    // Tělo: formulář (ComGate) nebo JSON.
    let callback: Map<String, Value> = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_else(|| url::form_urlencoded::parse(&body).map(|(k, v)| (k.into_owned(), Value::String(v.into_owned()))).collect());
    let show = |k: &str| callback.get(k).map(crate::body::js_string).unwrap_or_else(|| "-".into());
    tracing::info!("[comgate] oznámení přijato: transId={} stav={} refId={}", show("transId"), show("status"), show("refId"));
    match handle(&ctx, &callback).await {
        Ok(true) => (StatusCode::OK, Json(json!({ "received": true }))).into_response(),
        Ok(false) => {
            tracing::warn!("[comgate] oznámení nerozpoznáno (transId={}) — nepatří nám", show("transId"));
            (StatusCode::BAD_REQUEST, Json(json!({ "received": false }))).into_response()
        }
        Err(e) => {
            tracing::error!("[comgate] zpracování oznámení selhalo (transId={}): {e}", show("transId"));
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "received": false }))).into_response()
        }
    }
}

/// `Ok(false)` = oznámení nepatří nám (400).
async fn handle(ctx: &Ctx, callback: &Map<String, Value>) -> ApiResult<bool> {
    let providers::Webhook::Action { action, session_id, amount, details } = providers::comgate_webhook(ctx, callback).await? else {
        return Ok(false);
    };
    tracing::info!("[comgate] ověřeno u brány: akce={action} relace={session_id}");
    if action != "captured" {
        return Ok(true);
    }
    // Ověřená částka a měna musí sedět s relací, ke které se platba hlásí.
    let Some(sess) = payment::session(&ctx.db, &session_id).await? else {
        return Err(anyhow::anyhow!("Payment session {session_id} not found").into());
    };
    let expected = providers::minor_units(&payment::bn(&sess, "amount"), sess.get("currency_code").and_then(Value::as_str).unwrap_or("")).ok();
    let cur_ok = sess.get("currency_code").and_then(Value::as_str).is_some_and(|c| c.eq_ignore_ascii_case(&details.curr));
    if expected != Some(details.price) || !cur_ok {
        tracing::error!(
            "[comgate] částka u brány ({} {}) nesedí s relací {session_id} — platbu nezachycuji, prověřit ručně",
            details.price,
            details.curr
        );
        return Ok(false);
    }
    capture_and_reconcile(ctx, &session_id, Bn::parse(&amount).unwrap_or(Bn::ZERO), &details.trans_id).await?;
    tracing::info!("[comgate] platba zaúčtována, relace {session_id}");
    Ok(true)
}

/// `processPaymentWorkflow` + `reconcileMadeToOrderPayment`, pak (po odpovědi) odběratelé
/// `payment.captured` — až po zápisu žádosti o platbu zakázky, ať e-mail „Platba přijata“
/// pozná doplatek (ten má vlastní e-mail).
async fn capture_and_reconcile(ctx: &Ctx, session_id: &str, amount: Bn, trans_id: &str) -> ApiResult<()> {
    let captured = process_captured(ctx, session_id, Some(amount)).await;
    let reconciled = match &captured {
        Ok(_) => reconcile_made_to_order(ctx, session_id, trans_id).await,
        Err(_) => Ok(()),
    };
    if let Ok(Some(pid)) = &captured {
        let (ctx2, pid) = (ctx.clone(), pid.clone());
        tokio::spawn(async move { super::effects::after_payment_captured(&ctx2, &pid).await });
    }
    captured?;
    reconciled
}

/// `processPaymentWorkflow({ action: "captured", data: { session_id, amount } })`.
/// Vrací platbu, za kterou má volající (po odpovědi) pustit odběratele `payment.captured`
/// — u košíku bez objednávky nic (dokončení košíku je pustí samo).
pub async fn process_captured(ctx: &Ctx, session_id: &str, amount: Option<Bn>) -> ApiResult<Option<String>> {
    let db = &ctx.db;
    let pc_id: String = sqlx::query_scalar("select payment_collection_id from payment_session where id = $1 and deleted_at is null")
        .bind(session_id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Cannot read properties of undefined (reading 'payment_collection_id')"))?;
    let cart_id: Option<String> = sqlx::query_scalar("select cart_id from cart_payment_collection where payment_collection_id = $1 and deleted_at is null limit 1")
        .bind(&pc_id)
        .fetch_optional(db)
        .await?;
    let has_order = match &cart_id {
        Some(c) => sqlx::query_scalar::<_, bool>("select exists(select 1 from order_cart where cart_id = $1 and deleted_at is null)").bind(c).fetch_one(db).await?,
        None => false,
    };
    let lock = match &cart_id {
        Some(c) => complete::Lock::acquire(db, &format!("cart:{c}"), std::time::Duration::from_secs(30)).await?,
        None => None,
    };
    let r = async {
        let mut captured_now = None;
        if let Some(p) = payment::payment_of_session(db, session_id).await? {
            let pid = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            capture_workflow(ctx, &pid, amount).await?;
            captured_now = Some(pid);
        } else {
            match payment::authorize_session(ctx, session_id).await {
                Ok(payment::Authorized::Payment(p)) => {
                    let pid = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    capture_workflow(ctx, &pid, amount).await?;
                    captured_now = Some(pid);
                }
                Ok(payment::Authorized::Deferred) => {}
                Err(e) => return Err(e.into_api()),
            }
        }
        Ok::<_, crate::error::ApiError>(captured_now)
    }
    .await;
    if let Some(l) = lock {
        l.release().await;
    }
    let captured = r?;
    if let (Some(c), false) = (&cart_id, has_order) {
        // `completeCartAfterPaymentStep` (`continueOnPermanentFailure`).
        if let Err(e) = complete::complete(ctx, c).await {
            tracing::warn!("[platby] košík {c} se po zaplacení nepodařilo dokončit: {e}");
        }
        // Medusa vydá `payment.captured` dvakrát: `capturePaymentWorkflow` tady a znovu
        // `emit-capture-on-order-placed` po vzniku objednávky (to v Rustu pouští dokončení
        // košíku). Odběratelé jsou idempotentní (klíče e-mailů, faktura jednou), stopu ale
        // nechá každá událost — deník má dva řádky jako v Meduse.
        if let Some(pid) = &captured {
            super::effects::activity(ctx, "payment.captured", "platba", "platba zachycena", pid).await;
        }
        return Ok(None);
    }
    Ok(captured)
}

/// `capturePaymentWorkflow`: zachycení + transakce objednávky (když kolekce patří objednávce).
pub async fn capture_workflow(ctx: &Ctx, payment_id: &str, amount: Option<Bn>) -> ApiResult<()> {
    capture_workflow_by(ctx, payment_id, amount, None).await
}

/// `capturePaymentWorkflow({ payment_id, amount, captured_by })` (zachycení z administrace).
pub async fn capture_workflow_by(ctx: &Ctx, payment_id: &str, amount: Option<Bn>, captured_by: Option<&str>) -> ApiResult<()> {
    let p = payment::capture_payment_by(ctx, payment_id, amount, false, captured_by).await?;
    let pc_id = p.get("payment_collection_id").and_then(Value::as_str).unwrap_or("");
    let order_id: Option<String> = sqlx::query_scalar("select order_id from order_payment_collection where payment_collection_id = $1 and deleted_at is null limit 1")
        .bind(pc_id)
        .fetch_optional(&ctx.db)
        .await?;
    if let Some(oid) = order_id {
        let caps = dbx::rows(&ctx.db, "select * from capture where payment_id = $1 and deleted_at is null order by created_at", payment_id).await?;
        let caps: Vec<(String, Bn)> = caps
            .iter()
            .map(|c| (c.get("id").and_then(Value::as_str).unwrap_or("").to_string(), amount.unwrap_or_else(|| payment::bn(c, "amount"))))
            .collect();
        let currency = p.get("currency_code").and_then(Value::as_str).unwrap_or("").to_string();
        let mut conn = ctx.db.acquire().await?;
        order::add_transactions(&mut conn, &oid, &currency, &caps).await?;
    }
    Ok(())
}

/// `reconcileMadeToOrderPayment` — žádost o platbu zakázky (záloha / doplatek) zaplacena.
async fn reconcile_made_to_order(ctx: &Ctx, session_id: &str, trans_id: &str) -> ApiResult<()> {
    let rows = dbx::rows(
        &ctx.db,
        "select r.*, o.stage as po_stage, o.order_id as po_order_id, o.ready_to_ship_at as po_ready from production_payment_request r
           left join production_order o on o.id = r.production_order_id
          where r.payment_session_id = $1 and r.deleted_at is null",
        session_id,
    )
    .await?;
    if rows.is_empty() {
        return Ok(());
    }
    if rows.len() != 1 {
        return Err(anyhow::anyhow!("Expected one made-to-order payment request for session {session_id}").into());
    }
    let r = &rows[0];
    let s = |k: &str| r.get(k).and_then(Value::as_str).map(str::to_string);
    if let Some(t) = s("provider_transaction_id") {
        if t != trans_id {
            return Err(anyhow::anyhow!("Comgate transaction does not match made-to-order request {}", s("id").unwrap_or_default()).into());
        }
    }
    let now = crate::db::iso(chrono::Utc::now());
    let mut ch = Map::new();
    ch.insert("status".into(), json!("paid"));
    ch.insert("provider_transaction_id".into(), json!(trans_id));
    ch.insert("provider_status".into(), json!("PAID"));
    ch.insert("provider_error_reason".into(), Value::Null);
    ch.insert("create_state".into(), json!("created"));
    ch.insert("paid_at".into(), r.get("paid_at").filter(|v| !v.is_null()).cloned().unwrap_or(json!(now)));
    ch.insert("last_checked_at".into(), json!(now));
    dbx::update(&ctx.db, "production_payment_request", &s("id").unwrap_or_default(), &ch).await?;
    if s("type").as_deref() != Some("balance") {
        return Ok(());
    }
    let Some(po) = s("production_order_id") else {
        return Err(anyhow::anyhow!("Made-to-order balance request {} has no production order", s("id").unwrap_or_default()).into());
    };
    // `stageAfterBalancePaid`: hotový kus čekající na peníze → „připraveno k odeslání“.
    if s("po_stage").as_deref() == Some("awaiting_balance") {
        let mut c = Map::new();
        c.insert("stage".into(), json!("ready_to_ship"));
        c.insert("ready_to_ship_at".into(), r.get("po_ready").filter(|v| !v.is_null()).cloned().unwrap_or(json!(now)));
        dbx::update(&ctx.db, "production_order", &po, &c).await?;
    }
    tracing::info!("[zakázka] doplatek zaplacen: objednávka {}", s("po_order_id").unwrap_or_default());
    // `made-to-order.balance-paid` → e-mail „Doplatek přijat“ + doplatková faktura (po odpovědi).
    let ev = super::captured::BalancePaid {
        order_id: s("po_order_id").unwrap_or_default(),
        production_order_id: Some(po),
        payment_request_id: s("id").unwrap_or_default(),
        amount: r.get("amount").cloned().unwrap_or(Value::Null),
        currency_code: s("currency_code"),
    };
    let ctx2 = ctx.clone();
    tokio::spawn(async move { super::captured::on_balance_paid(&ctx2, &ev).await });
    Ok(())
}

/// Zaplacená relace zjištěná dotazem na ComGate (smiřovací job `reconcile-checkout-payments`,
/// dřív přes ověřené oznámení Medusy): ověří stav PAID a částku proti relaci a zaúčtuje
/// stejnou cestou jako oznámení (`processPaymentWorkflow`).
pub async fn capture_verified(ctx: &Ctx, session_id: &str) -> ApiResult<bool> {
    let Some(sess) = payment::session(&ctx.db, session_id).await? else { return Ok(false) };
    let data = sess.get("data").cloned().unwrap_or(json!({}));
    let Some(trans) = crate::integrations::comgate::transaction_id(&data) else { return Ok(false) };
    let mut cb = Map::new();
    cb.insert("transId".into(), json!(trans));
    let providers::Webhook::Action { action, session_id: verified, amount, details } = providers::comgate_webhook(ctx, &cb).await? else {
        return Ok(false);
    };
    if action != "captured" || verified != session_id {
        return Ok(false);
    }
    let expected = providers::minor_units(&payment::bn(&sess, "amount"), sess.get("currency_code").and_then(Value::as_str).unwrap_or("")).ok();
    if expected != Some(details.price) || !sess.get("currency_code").and_then(Value::as_str).is_some_and(|c| c.eq_ignore_ascii_case(&details.curr)) {
        tracing::error!("[comgate-dohled] částka u brány nesedí s relací {session_id} — nezachycuji");
        return Ok(false);
    }
    capture_and_reconcile(ctx, session_id, Bn::parse(&amount).unwrap_or(Bn::ZERO), &details.trans_id).await?;
    Ok(true)
}
