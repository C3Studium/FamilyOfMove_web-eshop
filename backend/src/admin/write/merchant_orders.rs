//! Fáze objednávky v Denní práci — `PATCH /admin/merchant-orders/:id {stage}`
//! (`transitionMerchantOrderWorkflow`, `modules/merchant-order/stages.ts`).
//!
//! Všechny fáze (`received` / `working` / `shipping` / `shipped` / `payment_problem` /
//! `cancelled`) i slovesa `handover_confirmed` (předáno dopravci) a `pickup_collected`
//! (vyzvednuto a zaplaceno). Zápis `merchant_order_state` (fáze, kdo, kdy, historie,
//! pozornost), nepovolený přechod = 400 s hláškou workflow, neexistující objednávka dostane
//! stav jako v Meduse. Odběratelé `merchant-order.stage-changed`:
//! - `provoz-events` — řádek deníku „fáze zakázky“,
//! - `customer-emails` — `working`: „Připravujeme“ (`order-preparing`, ne u zakázky),
//!   `shipping`: „Připraveno k odeslání“ (`order-ready`), u osobního odběru „Připraveno
//!   k vyzvednutí“ (`order-ready-pickup` s adresou provozovny a doplatkem), `shipped`: „Odesláno“,
//! - `merchant-notifications` — `shipping`: zvonek + e-mail majitelce „připravená k odeslání“.
//!
//! (`cancelled` = jen fáze; objednávku samotnou ruší `return-requests/:id/cancel-order`.)

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::patch,
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{products::raw, wdb};
use crate::{
    auth::context::AuthContext,
    db::row_json,
    error::{ApiError, ApiResult},
    ids,
    provoz::{self, customer_email, hlidka, notify},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-orders/{id}", patch(transition))
        .route("/admin/merchant-orders/mark-shipped", axum::routing::post(mark_shipped))
}

fn allowed(from: &str, to: &str) -> bool {
    let next: &[&str] = match from {
        "received" => &["working", "shipping", "payment_problem", "cancelled"],
        "working" => &["shipping", "payment_problem", "cancelled"],
        "shipping" => &["shipped", "payment_problem", "cancelled"],
        "payment_problem" => &["received", "working", "cancelled"],
        _ => &[],
    };
    next.contains(&to)
}

/// `isPersonalPickupOrder` nad dopravami objednávky.
pub async fn is_pickup(pool: &sqlx::PgPool, order_id: &str) -> anyhow::Result<bool> {
    let rows = sqlx::query(
        "select sm.name, sm.data, so.provider_id from order_shipping os join order_shipping_method sm on sm.id = os.shipping_method_id
           left join shipping_option so on so.id = sm.shipping_option_id
          where os.order_id = $1 and os.deleted_at is null and sm.deleted_at is null",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().any(|r| {
        let data: Option<Value> = r.get("data");
        let data = data.unwrap_or(Value::Null);
        let code = data.get("service_code").map(crate::body::js_string).unwrap_or_default();
        let code = if data.get("service_code").is_none() || data.get("service_code") == Some(&Value::Null) { String::new() } else { code };
        if !code.is_empty() && code != "PICKUP" {
            return false;
        }
        if data.get("personal_pickup") == Some(&Value::Bool(true)) || code == "PICKUP" {
            return true;
        }
        let provider: String = r.get::<Option<String>, _>("provider_id").unwrap_or_default();
        let name = crate::admin::write::events::ascii_handle(&r.get::<Option<String>, _>("name").unwrap_or_default());
        provider.contains("pickup") || name.contains("osobni") || name.contains("odber")
    }))
}

/// Hodnota poznámky tak, jak ji uloží textový sloupec (`internal_note` / `attention_reason`
/// bez validátoru): text beze změny, číslo a logická hodnota jako text, jiné jako JSON.
fn note_text(v: Option<&Value>) -> Option<String> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Number(_) | Value::Bool(_)) => v.map(crate::body::js_string),
        Some(other) => Some(other.to_string()),
    }
}

/// `MedusaError(NOT_ALLOWED)` workflow při nepovoleném přechodu.
pub fn transition_not_allowed(from: &str, to: &str) -> ApiError {
    ApiError::NotAllowed(format!("Objednávku nelze přesunout ze stavu {from} do stavu {to}."))
}

/// Aktuální fáze (`received`, když stav ještě nevznikl) a jestli stav existuje.
async fn current_stage(pool: &sqlx::PgPool, order_id: &str) -> ApiResult<(String, bool)> {
    let cur: Option<String> = sqlx::query_scalar("select stage from merchant_order_state where order_id = $1 and deleted_at is null order by created_at limit 1")
        .bind(order_id)
        .fetch_optional(pool)
        .await?;
    Ok((cur.clone().unwrap_or_else(|| "received".into()), cur.is_some()))
}

/// `transitionMerchantOrderWorkflow` s odběrateli `merchant-order.stage-changed` na pozadí
/// (u `ship_packed` po nich i `shipPackedFulfillment` — pořadí e-mailů jako dřív).
/// Nepovolený přechod = 400 (hláška workflow).
#[allow(clippy::too_many_arguments)]
pub async fn transition_and_emit(
    state: &Arc<AppState>,
    order_id: &str,
    stage: &str,
    by: Option<String>,
    note: Option<String>,
    note_present: bool,
    attention_reason: Option<String>,
    then_ship_packed: bool,
) -> ApiResult<Value> {
    match transition_state(&state.db, order_id, stage, by.clone(), note, note_present, attention_reason, false).await? {
        Some((saved, _)) => {
            let (st2, oid) = (state.clone(), order_id.to_string());
            let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let st = saved.get("stage").and_then(Value::as_str).unwrap_or("").to_string();
            tokio::spawn(async move {
                stage_changed(&st2, &oid, &sid, &st).await;
                if then_ship_packed {
                    ship_packed(&st2, &oid, by).await;
                }
            });
            Ok(saved)
        }
        None => {
            let (from, _) = current_stage(&state.db, order_id).await?;
            Err(transition_not_allowed(&from, stage))
        }
    }
}

async fn transition(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        // Rust bez `ENGINE_WRITE` nezapisuje (souběh s Medusou nad sdílenou DB).
        return raw.forward(&state).await;
    }
    let by = ctx.map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
    match transition_inner(&state, &order_id, by, &raw.body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn transition_inner(state: &Arc<AppState>, order_id: &str, by: Option<String>, bytes: &axum::body::Bytes) -> ApiResult<Value> {
    // `req.body.stage` bez validátoru: jiné tělo než objekt = bez fáze.
    let body = match crate::body::parse(bytes)? {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    let stage = body.get("stage").and_then(Value::as_str).unwrap_or("").to_string();
    if !matches!(stage.as_str(), "received" | "working" | "shipping" | "payment_problem" | "cancelled" | "shipped" | "handover_confirmed" | "pickup_collected") {
        return Err(ApiError::Invalid("Neplatný stav objednávky.".into()));
    }
    // „Vyzvednuto a zaplaceno“ (`completePersonalPickupWorkflow`).
    if stage == "pickup_collected" {
        collect_pickup(state, order_id, by).await?;
        return Ok(json!({ "collected": true }));
    }
    // „Zásilku jsem předala dopravci“ (`confirmMerchantHandoverWorkflow`).
    if stage == "handover_confirmed" {
        return Ok(if handover(state, order_id, by).await? {
            json!({ "confirmed": true })
        } else {
            json!({ "confirmed": false, "message": "Tato zásilka už je předaná dopravci." })
        });
    }
    // „Označit jako odeslané“: brána A2 (nezaplacené → 400 s důvodem), fáze, pak nativní
    // odeslání už zabalené zásilky (`shipPackedFulfillment` — chyba se jen zapíše).
    if stage == "shipped" {
        let (code, reason) = ship_gate_verdict(&state.db, order_id).await.map_err(ApiError::Other)?;
        if code.is_some() {
            return Err(ApiError::NotAllowed(reason.unwrap_or_else(|| "Objednávku zatím nelze označit za odeslanou.".into())));
        }
    }
    let note_present = body.get("internal_note").is_some_and(|v| !v.is_null());
    let note = note_text(body.get("internal_note"));
    let reason = note_text(body.get("attention_reason"));
    let saved = transition_and_emit(state, order_id, &stage, by, note, note_present, reason, stage == "shipped").await?;
    Ok(json!({ "merchant_order_state": saved }))
}

/// `shipPackedFulfillment`: odeslání už zabalené zásilky; chyba se jen zapíše do logu.
pub async fn ship_packed(state: &Arc<AppState>, order_id: &str, by: Option<String>) {
    if let Err(e) = handover(state, order_id, by).await {
        tracing::warn!("[objednávky] {order_id}: nativní zásilka po „Odesláno“ nevznikla — {e}");
    }
}

/// `updateMerchantOrderStateStep` (`transitionMerchantOrderWorkflow`): zápis fáze.
/// `Ok(None)` = nepovolený přechod (volající ho pošle Meduse kvůli přesné chybě).
/// `reconcile` = fakt ze světa (expedice, zrušení…) — bez kontroly přechodu, v historii
/// `reconciled: true`. Vrací (uložený řádek, jestli se něco změnilo).
#[allow(clippy::too_many_arguments)]
pub async fn transition_state(
    pool: &sqlx::PgPool,
    order_id: &str,
    stage: &str,
    by: Option<String>,
    note: Option<String>,
    note_present: bool,
    attention_reason: Option<String>,
    reconcile: bool,
) -> ApiResult<Option<(Value, bool)>> {
    let mut tx = pool.begin().await?;
    let current = wdb::rows(&mut tx, "select * from merchant_order_state where order_id = $1[1] and deleted_at is null order by created_at limit 1", &[order_id.to_string()]).await?.into_iter().next();
    let prev = current.as_ref().and_then(|c| wdb::s(c, "stage")).unwrap_or("received").to_string();
    if current.is_some() && prev == stage {
        return Ok(Some((Value::Object(current.unwrap_or_default()), false)));
    }
    if !reconcile && !allowed(&prev, stage) {
        return Ok(None);
    }
    let now = crate::db::iso(chrono::Utc::now());
    let mut history = current.as_ref().and_then(|c| c.get("stage_history")).and_then(Value::as_array).cloned().unwrap_or_default();
    let note_h = note.as_deref().filter(|s| !s.is_empty());
    history.push(json!({
        "from": if current.is_some() { json!(prev) } else { Value::Null },
        "to": stage,
        "at": now,
        "by": by,
        "note": note_h,
        "reconciled": reconcile,
    }));
    let mut payload = Map::new();
    payload.insert("stage".into(), json!(stage));
    payload.insert("stage_changed_at".into(), json!(now));
    payload.insert("stage_changed_by".into(), json!(by));
    payload.insert("stage_history".into(), Value::Array(history));
    let internal = if note_present { json!(note) } else { current.as_ref().and_then(|c| c.get("internal_note")).cloned().unwrap_or(Value::Null) };
    payload.insert("internal_note".into(), internal);
    payload.insert("requires_attention".into(), json!(stage == "payment_problem"));
    payload.insert(
        "attention_reason".into(),
        if stage == "payment_problem" { json!(attention_reason.as_deref().filter(|s| !s.is_empty()).unwrap_or("Platba vyžaduje kontrolu.")) } else { Value::Null },
    );
    let row = match &current {
        Some(c) => {
            let id = wdb::s(c, "id").unwrap_or("").to_string();
            wdb::force_update(&mut tx, "merchant_order_state", &id, &payload).await?;
            id
        }
        None => {
            let id = ids::ulid();
            payload.insert("id".into(), json!(id));
            payload.insert("order_id".into(), json!(order_id));
            wdb::insert(&mut tx, "merchant_order_state", &payload).await?;
            id
        }
    };
    let saved = sqlx::query("select * from merchant_order_state where id = $1").bind(&row).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Some((Value::Object(row_json(&saved)), true)))
}

/// `reconcile-merchant-order`: fáze podle skutečnosti (`reconcile: true`), jen když objednávka
/// fázi už má a není v jedné z `skip`. Vydá `merchant-order.stage-changed` (i bez změny).
pub async fn reconcile(state: &AppState, order_id: &str, stage: &str, skip: &[&str]) {
    let current: Option<String> = sqlx::query_scalar("select stage from merchant_order_state where order_id = $1 and deleted_at is null order by created_at limit 1")
        .bind(order_id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    let Some(current) = current else { return };
    if skip.contains(&current.as_str()) {
        return;
    }
    match transition_state(&state.db, order_id, stage, None, None, false, None, true).await {
        Ok(Some((saved, _))) => {
            let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let st = saved.get("stage").and_then(Value::as_str).unwrap_or("").to_string();
            stage_changed(state, order_id, &sid, &st).await;
        }
        Ok(None) => {}
        Err(e) => tracing::warn!("[fáze] srovnání {order_id} → {stage}: {e:?}"),
    }
}

/// `transitionMerchantOrderWorkflow({ reconcile: true })` z odběratelů na pozadí (platba
/// dorazila, objednávka zrušena…): bez tabulky přechodů, historie s `reconciled: true`.
/// Stejná fáze = beze změny, odběratelé `merchant-order.stage-changed` i tak (jako workflow).
pub async fn reconcile_stage(ctx: &provoz::Ctx, order_id: &str, stage: &str) -> anyhow::Result<()> {
    reconcile_stage_by(ctx, order_id, stage, None).await
}

/// `reconcile_stage` se správcem, který změnu vyvolal (`changed_by` akce v adminu).
pub async fn reconcile_stage_by(ctx: &provoz::Ctx, order_id: &str, stage: &str, by: Option<&str>) -> anyhow::Result<()> {
    let state = AppState { cfg: ctx.cfg.clone(), db: ctx.db.clone(), http: ctx.http.clone(), keys: Default::default(), auth: Default::default() };
    if let Some((saved, _)) = transition_state(&ctx.db, order_id, stage, by.map(str::to_string), None, false, None, true).await.map_err(|e| anyhow::anyhow!("{e:?}"))? {
        let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        stage_changed(&state, order_id, &sid, stage).await;
    }
    Ok(())
}

/// Subscribery `merchant-order.stage-changed`.
pub async fn stage_changed(state: &AppState, order_id: &str, _state_id: &str, stage: &str) {
    let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    hlidka::zapis_provoz(
        &ctx,
        hlidka::Zapis {
            druh: "zakazka",
            akce: "merchant-order.stage-changed".into(),
            stav: "ok",
            kdo: Some("systém".into()),
            popis: Some("fáze zakázky".into()),
            ..Default::default()
        },
    )
    .await;
    if let Err(e) = customer_emails(&ctx, order_id, stage).await {
        tracing::warn!("[emails] fáze {stage} objednávky {order_id}: {e:#}");
    }
    if stage == "shipping" {
        let display: Option<i32> = sqlx::query_scalar("select display_id from \"order\" where id = $1").bind(order_id).fetch_optional(&state.db).await.ok().flatten();
        if let Some(d) = display {
            let n = notify::MerchantNotification {
                key: format!("mn:ready:{order_id}"),
                title: format!("Objednávka #{d} je připravená k odeslání"),
                description: Some("Najdete ji v Denní práci → K odeslání.".into()),
                audience: Some(notify::Audience::Owner),
                resource: Some((order_id.to_string(), "order".to_string())),
                ..Default::default()
            };
            if let Err(e) = notify::notify_merchant(&ctx, &n).await {
                tracing::warn!("[oznámení] {e:#}");
            }
        }
    }
}

/// `onMerchantStageChanged` (`customer-emails.ts`) pro `working` a `shipping`.
async fn customer_emails(ctx: &provoz::Ctx, order_id: &str, stage: &str) -> anyhow::Result<()> {
    if stage == "shipped" {
        // „Označit jako odeslané“ = e-mail „odesláno“ (klíč sdílený s `shipment.created`);
        // osobní odběr má vlastní tok.
        if is_pickup(&ctx.db, order_id).await.unwrap_or(true) {
            return Ok(());
        }
        crate::order_engine::events::send_shipment_email(ctx, order_id, None).await?;
        return Ok(());
    }
    if stage != "working" && stage != "shipping" {
        return Ok(());
    }
    let o = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.metadata, c.first_name c_first, c.last_name c_last,
                  sa.first_name s_first, sa.last_name s_last, sa.country_code ship_cc, ba.country_code bill_cc
             from "order" o left join customer c on c.id = o.customer_id
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?;
    let Some(o) = o else { return Ok(()) };
    let locale = customer_email::email_locale_of(&customer_email::LocaleSource {
        metadata: o.get("metadata"),
        shipping_country: o.get("ship_cc"),
        billing_country: o.get("bill_cc"),
    });
    if stage == "working" {
        let items = sqlx::query("select li.metadata, li.title from order_item oi join order_line_item li on li.id = oi.item_id join \"order\" o on o.id = oi.order_id and oi.version = o.version where oi.order_id = $1 and oi.deleted_at is null")
            .bind(order_id)
            .fetch_all(&ctx.db)
            .await?;
        let commission = items.iter().any(|r| {
            let meta: Option<Value> = r.get("metadata");
            let item = json!({ "metadata": meta, "title": r.get::<Option<String>, _>("title") });
            !customer_email::is_service_line(&item) && meta.as_ref().and_then(|m| m.get("made_to_order")).is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)) && v.as_str() != Some("") && v.as_f64() != Some(0.0))
        });
        if commission {
            return Ok(());
        }
    }
    let pair = |f: &str, l: &str| -> (Option<String>, Option<String>) { (o.get(f), o.get(l)) };
    let mut data = Map::new();
    data.insert("customerName".into(), json!(customer_email::customer_name(&[pair("c_first", "c_last"), pair("s_first", "s_last")])));
    let display: Option<i32> = o.get("display_id");
    data.insert("orderNumber".into(), json!(format!("#{}", display.map(|d| d.to_string()).unwrap_or_default()).trim().to_string()));
    data.insert("orderLink".into(), json!(customer_email::order_link(ctx, order_id)));
    // Osobní odběr: „připraveno k vyzvednutí“ s adresou provozovny a tím, co zbývá zaplatit.
    if stage == "shipping" && is_pickup(&ctx.db, order_id).await? {
        let facts = crate::checkout::legal::live_facts(ctx).await.unwrap_or_else(|| crate::provoz::legal_facts::resolve(None));
        let fact = |k: &str| facts.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let pickup_location = match locale {
            "sk" => "Dielňa Demo Shop, Město",
            "pl" => "Pracownia Demo Shop, Město",
            "de" => "Werkstatt Demo Shop, Město",
            "en" => "Demo Shop studio, Město",
            _ => "Dílna Demo Shop, Město",
        };
        data.insert("pickupLocation".into(), json!(pickup_location));
        data.insert("pickupAddress".into(), json!(fact("seller.address").unwrap_or_else(|| "Ulice 1, 100 00 Praha".into())));
        data.insert("readyDate".into(), json!(crate::jobs::privacy::email_date(chrono::Utc::now(), locale)));
        let printed: bool = sqlx::query_scalar(
            "select exists(select 1 from order_item oi join \"order\" o on o.id = oi.order_id and oi.version = o.version
               join order_line_item li on li.id = oi.item_id where oi.order_id = $1 and oi.deleted_at is null and li.metadata->>'gift_voucher_kind' = 'physical')",
        )
        .bind(order_id)
        .fetch_one(&ctx.db)
        .await?;
        data.insert("printedVoucher".into(), json!(printed));
        let currency: Option<String> = sqlx::query_scalar("select currency_code from \"order\" where id = $1").bind(order_id).fetch_optional(&ctx.db).await?;
        let outstanding = pickup_outstanding(&ctx.db, order_id).await?;
        data.insert(
            "amountDue".into(),
            if outstanding > 0.0 { json!(customer_email::format_money(outstanding, currency.as_deref(), locale)) } else { Value::Null },
        );
        data.insert("bankAccount".into(), json!(fact("bank.account")));
        customer_email::send_customer_email(
            ctx,
            customer_email::CustomerEmail {
                template: "order-ready-pickup".into(),
                to: o.get("email"),
                key: format!("ready-pickup:{order_id}"),
                data,
                order_id: Some(order_id.to_string()),
                locale: Some(locale),
            },
        )
        .await?;
        return Ok(());
    }
    let (template, key) = if stage == "working" { ("order-preparing", format!("working:{order_id}")) } else { ("order-ready", format!("ready:{order_id}")) };
    customer_email::send_customer_email(
        ctx,
        customer_email::CustomerEmail { template: template.into(), to: o.get("email"), key, data, order_id: Some(order_id.to_string()), locale: Some(locale) },
    )
    .await?;
    Ok(())
}

/// `pickupOutstanding` — co na objednávce zbývá zaplatit (kolekce mimo zrušené a neúspěšné,
/// částka − zachyceno), pod `epsilonFor` měny 0.
async fn pickup_outstanding(pool: &sqlx::PgPool, order_id: &str) -> anyhow::Result<f64> {
    let rows = sqlx::query(
        "select pc.status::text as status, pc.amount, pc.captured_amount, o.currency_code
           from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null
           join \"order\" o on o.id = l.order_id
          where l.order_id = $1 and l.deleted_at is null",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?;
    let mut due = 0.0;
    let mut currency: Option<String> = None;
    for r in &rows {
        let m = row_json(r);
        currency = wdb::s(&m, "currency_code").map(str::to_string);
        if matches!(wdb::s(&m, "status"), Some("canceled" | "failed")) {
            continue;
        }
        due += amount(m.get("amount")) - amount(m.get("captured_amount"));
    }
    Ok(if due > epsilon_for(currency.as_deref()) { due } else { 0.0 })
}

/// `epsilonFor(měna)` — 1 / 10^`decimal_digits` z číselníku měn Medusy; obchod má jen
/// CZK a EUR (obě 2 desetinná místa) → 0,01.
fn epsilon_for(_currency: Option<&str>) -> f64 {
    0.01
}

// ── odeslání: brána A2, předání dopravci, hromadné „Odesláno“ ──────────────────────

fn amount(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

/// `evaluateShipGate` s kódem a důvodem (`None` kód = smí se odeslat).
pub async fn ship_gate_verdict(pool: &sqlx::PgPool, order_id: &str) -> anyhow::Result<(Option<&'static str>, Option<String>)> {
    let deny = |code: &'static str, reason: String| -> anyhow::Result<(Option<&'static str>, Option<String>)> { Ok((Some(code), Some(reason))) };
    let eps = 0.01;
    let open_change: bool = sqlx::query_scalar("select exists(select 1 from order_change where order_id = $1 and status::text in ('pending','requested') and deleted_at is null)")
        .bind(order_id)
        .fetch_one(pool)
        .await?;
    if open_change {
        return deny("order_change", "Na objednávce probíhá úprava. Nejdřív ji dokončete nebo zrušte, pak půjde odeslat.".into());
    }
    let Some(order) = crate::checkout::graph::order(pool, order_id, &["id", "currency_code", "total", "items.*", "summary.*", "payment_collections.status", "payment_collections.amount", "payment_collections.captured_amount", "payment_collections.refunded_amount", "payment_collections.payments.provider_id"]).await? else {
        return Ok((None, None));
    };
    let currency = order.get("currency_code").and_then(Value::as_str).map(str::to_string);
    let money = |v: f64| crate::provoz::customer_email::format_money(v, currency.as_deref(), "cs");
    let prod = sqlx::query(
        "select po.stage, po.agreed_total, po.original_total, po.surcharge, po.shipping_total, po.packaging_total,
                (select coalesce(sum(pr.amount), 0)::float8 from production_payment_request pr where pr.production_order_id = po.id and pr.status = 'paid' and pr.deleted_at is null) as paid
           from production_order po where po.order_id = $1 and po.deleted_at is null order by po.created_at limit 1",
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    let production_outstanding = prod.map(|r| {
        let m = row_json(&r);
        if wdb::s(&m, "stage") == Some("cancelled") {
            return 0.0;
        }
        let base = if m.get("agreed_total").is_some_and(|v| !v.is_null()) { amount(m.get("agreed_total")) } else { amount(m.get("original_total")) };
        base + amount(m.get("surcharge")) + amount(m.get("shipping_total")) + amount(m.get("packaging_total")) - amount(m.get("paid"))
    });
    let cols = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
    let dobirka = cols.iter().any(|c| c.get("payments").and_then(Value::as_array).is_some_and(|p| p.iter().any(|p| p.get("provider_id").and_then(Value::as_str) == Some("pp_dobirka_ceska-posta"))));
    let outstanding = production_outstanding.unwrap_or(0.0);
    if dobirka {
        if outstanding > eps {
            return deny("mto_outstanding", format!("Zakázka není doplacená — chybí {}. Odeslat ji půjde, jakmile peníze dorazí.", money(outstanding)));
        }
        return Ok((None, None));
    }
    let captured: f64 = cols.iter().map(|c| amount(c.get("captured_amount"))).sum();
    let refunded: f64 = cols.iter().map(|c| amount(c.get("refunded_amount"))).sum();
    let shortfall = amount(order.get("total")) - (captured - refunded);
    if shortfall > eps {
        return deny("unpaid", format!("Objednávka není celá zaplacená — chybí {}. Odeslat ji půjde, jakmile peníze dorazí.", money(shortfall)));
    }
    let pending = order.get("summary").map(|s| if s.is_array() { s.get(0).cloned().unwrap_or(Value::Null) } else { s.clone() }).map(|s| amount(s.get("pending_difference"))).unwrap_or(0.0);
    if pending > eps {
        return deny("pending_difference", format!("U objednávky zbývá doplatit {}.", money(pending)));
    }
    let open = cols.iter().any(|c| {
        let st = c.get("status").and_then(Value::as_str).unwrap_or("");
        !["completed", "canceled", "failed"].contains(&st) && amount(c.get("amount")) - amount(c.get("captured_amount")) > eps
    });
    if open {
        return deny("open_collection", "U objednávky čeká nezaplacená platba. Odeslat ji půjde, jakmile bude zaplacená.".into());
    }
    if outstanding > eps {
        return deny("mto_outstanding", format!("Zakázka není doplacená — chybí {}. Požádejte zákazníka o doplatek.", money(outstanding)));
    }
    Ok((None, None))
}

/// Otevřená (nezrušená, neodeslaná, s dopravou) expedice objednávky.
async fn open_fulfillment(pool: &sqlx::PgPool, order_id: &str) -> anyhow::Result<Option<(String, String, bool)>> {
    let r = sqlx::query(
        "select f.id, f.provider_id, coalesce(f.data->>'mode', '') = 'api' as api from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null
          where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null and f.shipped_at is null and f.requires_shipping is distinct from false
          order by f.created_at limit 1",
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    Ok(r.map(|r| (r.get("id"), r.get::<Option<String>, _>("provider_id").unwrap_or_default(), r.get("api"))))
}

/// `confirmMerchantHandoverWorkflow`: otevřená expedice + zboží k odeslání → zásilka
/// (`createOrderShipmentWorkflow`) a fáze Odesláno. `false` = není co potvrdit.
pub async fn handover(state: &Arc<AppState>, order_id: &str, by: Option<String>) -> ApiResult<bool> {
    let exists: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#).bind(order_id).fetch_one(&state.db).await?;
    if !exists {
        return Err(crate::order_engine::fulfillment::order_not_found(order_id));
    }
    let Some((fid, _provider, _)) = open_fulfillment(&state.db, order_id).await? else { return Ok(false) };
    let items = sqlx::query(
        "select li.id from order_item oi join \"order\" o on o.id = oi.order_id and oi.version = o.version
           join order_line_item li on li.id = oi.item_id and li.deleted_at is null
          where oi.order_id = $1 and oi.deleted_at is null and li.requires_shipping and oi.quantity > coalesce(oi.shipped_quantity, 0) order by oi.ctid",
    )
    .bind(order_id)
    .fetch_all(&state.db)
    .await?;
    if items.is_empty() {
        return Ok(false);
    }
    let current: Option<String> = sqlx::query_scalar("select stage from merchant_order_state where order_id = $1 and deleted_at is null order by created_at limit 1")
        .bind(order_id)
        .fetch_optional(&state.db)
        .await?;
    let cur = current.clone().unwrap_or_else(|| "received".into());
    // Nepovolený přechod: workflow zásilku kompenzací vrátí → nic se nezapíše.
    if current.is_some() && cur != "shipped" && !allowed(&cur, "shipped") || current.is_none() && !allowed("received", "shipped") {
        return Err(transition_not_allowed(&cur, "shipped"));
    }
    let ids: Vec<String> = items.iter().map(|r| r.get::<String, _>("id")).collect();
    crate::order_engine::fulfillment::create_shipment(&state.db, order_id, &fid, &ids, &[], by.clone()).await?;
    let saved = transition_state(&state.db, order_id, "shipped", by, None, false, None, false).await?;
    if let Some((saved, _)) = saved {
        let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        stage_changed(state, order_id, &sid, "shipped").await;
    }
    crate::order_engine::events::emit(state, vec![crate::order_engine::events::OrderEvent::ShipmentCreated { fulfillment_id: fid, order_id: order_id.to_string() }]);
    Ok(true)
}

/// `POST /admin/merchant-orders/mark-shipped {order_ids}` — hromadné „Odesláno“.
async fn mark_shipped(State(state): State<Arc<AppState>>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        // Rust bez `ENGINE_WRITE` nezapisuje (souběh s Medusou nad sdílenou DB).
        return raw.forward(&state).await;
    }
    let by = ctx.map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
    match mark_shipped_inner(&state, by, &raw.body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn mark_shipped_inner(state: &Arc<AppState>, by: Option<String>, bytes: &axum::body::Bytes) -> ApiResult<Value> {
    let body = match crate::body::parse(bytes)? {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    // `[...new Set(order_ids.filter(neprázdný řetězec))]`
    let mut ids: Vec<String> = Vec::new();
    if let Some(Value::Array(a)) = body.get("order_ids") {
        for v in a {
            if let Some(s) = v.as_str().filter(|s| !s.is_empty()) {
                if !ids.iter().any(|x| x == s) {
                    ids.push(s.to_string());
                }
            }
        }
    }
    if ids.is_empty() {
        return Err(ApiError::Invalid("Vyberte aspoň jednu objednávku k označení za odeslanou.".into()));
    }
    if ids.len() > 100 {
        return Err(ApiError::Invalid("Najednou lze označit nejvýš 100 objednávek.".into()));
    }
    let mut results = Vec::new();
    for id in &ids {
        // Brána A2 (neexistující objednávka projde — workflow jí založí stav).
        let (code, reason) = match ship_gate_verdict(&state.db, id).await {
            Ok(v) => v,
            Err(e) => {
                results.push(json!({ "order_id": id, "shipped": false, "reason": e.to_string() }));
                continue;
            }
        };
        if code.is_some() {
            results.push(json!({ "order_id": id, "shipped": false, "reason": reason.unwrap_or_else(|| "Objednávku zatím nelze označit za odeslanou.".into()) }));
            continue;
        }
        match transition_and_emit(state, id, "shipped", by.clone(), None, false, None, true).await {
            Ok(_) => results.push(json!({ "order_id": id, "shipped": true })),
            // Chyba z workflow není `Error` (serializovaná) → „Označení se nepodařilo.“ (naměřeno).
            Err(e) => {
                tracing::warn!("[odesláno] {id}: {e}");
                results.push(json!({ "order_id": id, "shipped": false, "reason": "Označení se nepodařilo." }))
            }
        }
    }
    let shipped = results.iter().filter(|r| r["shipped"] == json!(true)).count();
    Ok(json!({ "shipped": shipped, "total": ids.len(), "results": results }))
}

/// „Vyzvednuto a zaplaceno“ — `completePersonalPickupWorkflow`: zámek, jen osobní odběr
/// (`assertPersonalPickup`), zachycení autorizované platby (dluh bez platby = chyba), expedice
/// zboží k vyskladnění, shipment, fáze Odesláno (`reconcile`) a dokončení objednávky.
async fn collect_pickup(state: &Arc<AppState>, order_id: &str, by: Option<String>) -> ApiResult<()> {
    let db = &state.db;
    let Some(lock) = crate::checkout::complete::Lock::acquire(db, &format!("merchant-order:{order_id}"), std::time::Duration::from_secs(10)).await? else {
        return Err(ApiError::Other(anyhow::anyhow!("Timed-out acquiring lock.")));
    };
    // Zachycená platba: `payment.captured` (faktura s e-mailem) až po celém workflow — Medusa
    // vydá události kroku zachycení spolu s ostatními na konci, faktura pak vidí objednávku
    // vyřízenou (`completed`, odeslané zboží), ne rozpracovanou.
    let mut captured: Option<String> = None;
    let r: ApiResult<Vec<crate::order_engine::events::OrderEvent>> = async {
        let Some(order) = sqlx::query(r#"select id, status::text as status, currency_code from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_optional(db).await? else {
            return Err(crate::order_engine::fulfillment::order_not_found(order_id));
        };
        let status: String = order.get("status");
        let currency: String = order.get("currency_code");
        if !is_pickup(db, order_id).await.map_err(ApiError::Other)? {
            return Err(ApiError::NotAllowed("Tuto akci lze použít jen u objednávek s osobním odběrem.".into()));
        }
        // `payments.find(!captured && !canceled)` a dluh kolekcí mimo zrušené / neúspěšné.
        let collections = sqlx::query(
            "select pc.id, pc.status::text as status, pc.amount::float8 as amount, coalesce(pc.captured_amount, 0)::float8 as captured
               from order_payment_collection l join payment_collection pc on pc.id = l.payment_collection_id and pc.deleted_at is null
              where l.order_id = $1 and l.deleted_at is null",
        )
        .bind(order_id)
        .fetch_all(db)
        .await?;
        let payment: Option<String> = sqlx::query_scalar(
            "select p.id from order_payment_collection l join payment p on p.payment_collection_id = l.payment_collection_id and p.deleted_at is null
              where l.order_id = $1 and l.deleted_at is null and p.captured_at is null and p.canceled_at is null order by p.created_at, p.id limit 1",
        )
        .bind(order_id)
        .fetch_optional(db)
        .await?;
        let due: f64 = collections
            .iter()
            .filter(|c| !matches!(c.get::<String, _>("status").as_str(), "canceled" | "failed"))
            .map(|c| c.get::<Option<f64>, _>("amount").unwrap_or(0.0) - c.get::<f64, _>("captured"))
            .sum();
        if payment.is_none() && due > 0.005 {
            return Err(ApiError::NotAllowed(format!(
                "Zůstatek {} není zaplacený — nejdřív ho zaznamenejte tlačítkem „Zaplaceno na místě\" (zakázka) nebo pošlete výzvu k doplacení.",
                customer_email::format_money(due, Some(&currency), "cs")
            )));
        }
        // 1 — peníze.
        if let (Some(pid), true) = (&payment, due > 0.005) {
            crate::checkout::webhook::capture_workflow_by(&crate::checkout::ctx(db), pid, None, by.as_deref()).await?;
            captured = Some(pid.clone());
        }
        // Plán z objednávky před zápisy (`fulfillmentItemsOf` / `shipmentItemsOf`).
        let rows = sqlx::query(
            r#"select li.id, oi.quantity::float8 as q, coalesce(oi.fulfilled_quantity, 0)::float8 as f, coalesce(oi.shipped_quantity, 0)::float8 as s
                 from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
                 join order_line_item li on li.id = oi.item_id and li.deleted_at is null
                where oi.order_id = $1 and oi.deleted_at is null and li.requires_shipping order by oi.ctid"#,
        )
        .bind(order_id)
        .fetch_all(db)
        .await?;
        let outstanding = |col: &str| -> Vec<(String, f64)> {
            rows.iter().map(|r| (r.get::<String, _>("id"), r.get::<f64, _>("q") - r.get::<f64, _>(col))).filter(|(_, q)| *q > 0.0).collect()
        };
        let to_fulfill = outstanding("f");
        let to_ship = outstanding("s");
        let open: Option<String> = sqlx::query_scalar(
            "select f.id from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null
              where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null and f.shipped_at is null and f.requires_shipping is distinct from false
              order by f.created_at limit 1",
        )
        .bind(order_id)
        .fetch_optional(db)
        .await?;
        let mut events = Vec::new();
        // 2 — zboží ze skladu.
        let mut fid = open;
        if !to_fulfill.is_empty() {
            let input = crate::order_engine::fulfillment::FulfillInput {
                items: to_fulfill.into_iter().map(|(i, q)| (i, crate::db::num_json(q))).collect(),
                created_by: by.clone(),
                cp_book: true,
                ..Default::default()
            };
            let done = crate::order_engine::fulfillment::create_fulfillment(db, order_id, &input).await?;
            let mut res = done.reservations_deleted.clone();
            res.extend(done.reservations_updated.clone());
            crate::order_engine::events::emit_stock(state, &done.level_ids, &res);
            fid = Some(done.fulfillment_id);
        }
        // 3 — a je pryč: shipment + fáze Odesláno jako zápis skutečnosti.
        if let (Some(fid), false) = (&fid, to_ship.is_empty()) {
            let ids: Vec<String> = to_ship.into_iter().map(|(i, _)| i).collect();
            crate::order_engine::fulfillment::create_shipment(db, order_id, fid, &ids, &[], by.clone()).await?;
            events.push(crate::order_engine::events::OrderEvent::ShipmentCreated { fulfillment_id: fid.clone(), order_id: order_id.to_string() });
            // Zákazník si zboží převzal → plnění je doručené, ne jen „Odesláno“ (Studio
            // u odběru ukazovalo štítek „Odesláno“; test 12. 12. 2026). Bez události
            // DeliveryCreated: e-mail o převzetí už posílá fáze níž.
            crate::order_engine::fulfillment::mark_delivered(db, order_id, fid).await?;
            if let Some((saved, _)) = transition_state(db, order_id, "shipped", by.clone(), None, false, None, true).await? {
                let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let (st, oid) = (state.clone(), order_id.to_string());
                tokio::spawn(async move { stage_changed(&st, &oid, &sid, "shipped").await });
            }
        }
        // 4 — vyzvednuto = hotová objednávka (`completeOrderWorkflow`).
        if status != "completed" && status != "canceled" {
            sqlx::query(r#"update "order" set status = 'completed', updated_at = now() where id = $1"#).bind(order_id).execute(db).await?;
            events.push(crate::order_engine::events::OrderEvent::OrderCompleted { order_id: order_id.to_string() });
        }
        Ok(events)
    }
    .await;
    lock.release().await;
    crate::order_engine::events::emit(state, r?);
    if let Some(pid) = captured {
        let ctx = crate::checkout::ctx(&state.db);
        tokio::spawn(async move { crate::checkout::effects::after_payment_captured(&ctx, &pid).await });
    }
    Ok(())
}
