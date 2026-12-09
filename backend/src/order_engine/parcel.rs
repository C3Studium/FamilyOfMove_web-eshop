//! Sledování zásilek České pošty (`backend/src/lib/parcel-tracking/*`,
//! `docs/sledovani-zasilek.md`): číselník stavů → fáze (`classify.ts`), čistý plánovač
//! přechodů (`plan.ts`), zápis a vedlejší účinky (`apply.ts`), založení / reset
//! sledování (`start.ts`). Jedna cesta pro job `watch-parcel-tracking`, „Obnovit“
//! i simulaci z widgetu na detailu objednávky (`merchant-orders/:id/tracking`).
//!
//! Pasti (jako Medusa):
//! - razítka `*_at` jen jednou, fáze jen vpřed, `problem` nepřepíše hotovou zásilku,
//! - `-3` / `-4` („není v evidenci“) se do historie nepíše, jen se počítá pokus;
//!   30 dnů od štítku bez skutečné události = vzdáno,
//! - první předání: brána odeslání PŘED shipmentem (nezaplacená objednávka nedostane
//!   „odesláno“), pak shipment otevřené expedice (`created_by: cp-tracking`) a fáze
//!   Odesláno (`reconcile`); fáze už Odesláno = jen doplnit shipment,
//! - každá změna fáze = e-mail majitelce (klíč na fázi), převzato = objednávka
//!   `completed`, vrácení / problém / „neobjevila se“ = urgentní upozornění.

use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    admin::write::merchant_orders as mo,
    db::row_json,
    error::ApiResult,
    integrations::ceska_posta::{self, ParcelEvent},
    provoz::{self, notify},
    AppState,
};

type Obj = Map<String, Value>;

pub const CP_CARRIER: &str = "ceska-posta";
pub const TRACKING_ACTOR: &str = "cp-tracking";
const CP_TRACKING_URL_BASE: &str = "https://www.postaonline.cz/trackandtrace/-/zasilka/cislo?parcelNumbers=";
pub const GIVE_UP_AFTER_DAYS: i64 = 30;

// ── číselník (`classify.ts`) ────────────────────────────────────────────────────

pub fn state_text(id: &str) -> Option<&'static str> {
    Some(match id {
        "-M" => "Obdrženy údaje k zásilce",
        "21" => "Podaná zásilka",
        "75" => "Přepravovaná zásilka",
        "51" => "Vstup na dodací poštu",
        "8D" => "Dosílka na jinou adresu",
        "8T" => "Chybně směrovaná",
        "82" => "Uložená",
        "91" => "Doručená",
        "95" => "Vrácená",
        "9V" => "Doručená odesílateli",
        "8E" => "Poškozená",
        "88" => "Vyšlá z evidence",
        "-3" => "Zásilka tohoto podacího čísla není v evidenci.",
        "-4" => "Zásilka se nezobrazuje.",
        _ => return None,
    })
}

fn known_kind(id: &str) -> Option<&'static str> {
    Some(match id {
        "-M" => "label",
        "21" => "handed_over",
        "75" | "51" | "8D" | "8T" => "in_transit",
        "82" => "stored",
        "91" => "delivered",
        "95" | "9V" => "returned",
        "8E" => "problem",
        "88" => "out_of_register",
        "-3" | "-4" => "not_found",
        _ => return None,
    })
}

pub const SIMULATABLE: [&str; 6] = ["21", "75", "82", "91", "95", "8E"];

/// `SIMULATED_NAPI_EVENTS`.
pub fn simulated_napi(state: &str) -> (&'static str, &'static str) {
    match state {
        "21" => ("cis:21/00", "PODÁNO"),
        "75" => ("cis:44/01", "V PŘEPRAVĚ"),
        "82" => ("cis:51/20", "ULOŽENO"),
        "91" => ("cis:91/00", "DORUČENO"),
        "95" => ("cis:95/00", "VRACÍ SE"),
        _ => ("cis:99/00", "ÚLOŽNA BALÍKOVNA"),
    }
}

fn fold(v: &str) -> String {
    crate::checkout::project::fold(v)
}

/// `classifyByText`.
pub fn classify_by_text(text: &str) -> &'static str {
    let t = fold(text);
    if t.is_empty() {
        return "in_transit";
    }
    if t.contains("data") || t.contains("udaje") {
        return "label";
    }
    if t.contains("ulozna") {
        return "problem";
    }
    if t.contains("vrac") || t.contains("odesilatel") {
        return "returned";
    }
    if t.contains("uloz") {
        return "stored";
    }
    if t.contains("doruc") || t.contains("dodan") {
        return "delivered";
    }
    if t.contains("podan") || t.contains("prevzat") {
        return "handed_over";
    }
    if t.contains("poskoz") || t.contains("problem") {
        return "problem";
    }
    "in_transit"
}

/// `classifyState` → (druh, chybně směrovaná).
pub fn classify(id: &str, text: &str) -> (&'static str, bool) {
    let key = id.trim();
    match known_kind(key) {
        Some(k) => (k, key == "8T"),
        None => (classify_by_text(text), false),
    }
}

fn rank(phase: &str) -> i32 {
    match phase {
        "label" => 0,
        "handed_over" => 1,
        "in_transit" | "problem" => 2,
        "stored" => 3,
        "delivered" | "returned" => 4,
        _ => 0,
    }
}

fn terminal(phase: &str) -> bool {
    phase == "delivered" || phase == "returned"
}

pub fn phase_label(phase: &str) -> &'static str {
    match phase {
        "label" => "Štítek",
        "handed_over" => "Předáno dopravci",
        "in_transit" => "Na cestě",
        "stored" => "Uloženo k vyzvednutí",
        "delivered" => "Převzato zákazníkem",
        "returned" => "Vráceno",
        _ => "Problém",
    }
}

/// `nextPhase`.
pub fn next_phase(current: &str, kind: &str) -> String {
    if kind == "problem" {
        return if terminal(current) { current.into() } else { "problem".into() };
    }
    if kind == "returned" {
        return if current == "delivered" { current.into() } else { "returned".into() };
    }
    let candidate = match kind {
        "label" | "handed_over" | "in_transit" | "stored" | "delivered" => kind,
        _ => return current.into(),
    };
    if rank(candidate) > rank(current) {
        candidate.into()
    } else {
        current.into()
    }
}

// ── plánovač (`plan.ts`) ────────────────────────────────────────────────────────

#[derive(Debug, Default, Clone, Copy)]
pub struct Triggers {
    pub handed_over: bool,
    pub delivered: bool,
    pub returned: bool,
    pub damaged: bool,
    pub never_appeared: bool,
}

pub struct Plan {
    pub patch: Obj,
    pub new_events: Vec<Value>,
    pub triggers: Triggers,
}

fn event_json(e: &ParcelEvent) -> Value {
    json!({ "id": e.id, "text": e.text, "date": e.date, "postoffice": e.postoffice, "postcode": e.postcode })
}

fn sv(v: &Value, k: &str) -> String {
    match v.get(k) {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(o) => o.to_string(),
    }
}

fn event_key(v: &Value) -> String {
    format!("{}|{}|{}", sv(v, "id"), sv(v, "date"), sv(v, "text"))
}

fn to_date(v: Option<&Value>) -> Option<DateTime<Utc>> {
    v.and_then(Value::as_str).and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc))
}

/// `eventTimestamp`: dnešní událost = teď, starší = poledne UTC toho dne.
pub fn event_timestamp(date: &str, now: DateTime<Utc>) -> DateTime<Utc> {
    let day: String = date.chars().take(10).collect();
    let valid = day.len() == 10 && chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d").is_ok();
    if !valid || day == now.format("%Y-%m-%d").to_string() {
        return now;
    }
    DateTime::parse_from_rfc3339(&format!("{day}T12:00:00.000Z")).map(|d| d.with_timezone(&Utc)).unwrap_or(now)
}

fn iso(d: Option<DateTime<Utc>>) -> Value {
    d.map(|d| json!(crate::db::iso(d))).unwrap_or(Value::Null)
}

/// `planParcelUpdate(tracking, events, source, now)`.
pub fn plan(tracking: &Obj, events: &[ParcelEvent], source: &str, now: DateTime<Utc>) -> Plan {
    let existing: Vec<Value> = tracking.get("events").and_then(Value::as_array).map(|a| a.iter().filter(|e| e.is_object()).cloned().collect()).unwrap_or_default();
    let mut seen: Vec<String> = existing.iter().map(event_key).collect();
    let mut phase = tracking.get("phase").and_then(Value::as_str).unwrap_or("label").to_string();
    let mut handed = to_date(tracking.get("handed_over_at"));
    let mut stored = to_date(tracking.get("stored_at"));
    let mut delivered = to_date(tracking.get("delivered_at"));
    let mut returned = to_date(tracking.get("returned_at"));
    let mut done = tracking.get("done").and_then(Value::as_bool).unwrap_or(false);
    let mut note: Option<String> = tracking.get("note").and_then(Value::as_str).map(str::to_string);
    let mut last_id = tracking.get("last_state_id").and_then(Value::as_str).map(str::to_string);
    let mut last_text = tracking.get("last_state_text").and_then(Value::as_str).map(str::to_string);
    let mut t = Triggers::default();
    let mut new_events = Vec::new();
    let seen_at = crate::db::iso(now);
    let add_note = |note: &mut Option<String>, text: &str| match note {
        None => *note = Some(text.to_string()),
        Some(n) if n.is_empty() => *note = Some(text.to_string()),
        Some(n) if !n.contains(text) => *note = Some(format!("{n} · {text}")),
        _ => {}
    };

    for e in events {
        let (kind, misrouted) = classify(&e.id, &e.text);
        last_id = (!e.id.is_empty()).then(|| e.id.clone());
        last_text = (!e.text.is_empty()).then(|| e.text.clone());
        if kind == "not_found" {
            continue;
        }
        let ev = event_json(e);
        let key = event_key(&ev);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        let mut stored_ev = ev.as_object().cloned().unwrap_or_default();
        stored_ev.insert("source".into(), json!(source));
        stored_ev.insert("seen_at".into(), json!(seen_at));
        new_events.push(Value::Object(stored_ev));
        let at = event_timestamp(&e.date, now);
        // Na cestě / uloženo / doručeno = dopravce zásilku má, i když „21“ chybělo.
        macro_rules! hand {
            () => {
                if handed.is_none() {
                    handed = Some(at);
                    t.handed_over = true;
                    phase = next_phase(&phase, "handed_over");
                }
            };
        }
        match kind {
            "handed_over" => {
                if handed.is_none() {
                    handed = Some(at);
                    t.handed_over = true;
                }
            }
            "in_transit" => {
                hand!();
                if misrouted {
                    add_note(&mut note, "ČP: chybně směrovaná zásilka");
                }
            }
            "stored" => {
                hand!();
                if stored.is_none() {
                    stored = Some(at);
                }
            }
            "delivered" => {
                hand!();
                if delivered.is_none() {
                    delivered = Some(at);
                    t.delivered = true;
                }
                done = true;
            }
            "returned" => {
                if returned.is_none() {
                    returned = Some(at);
                    t.returned = true;
                }
                done = true;
            }
            "problem" => t.damaged = true,
            "out_of_register" => done = true,
            _ => {}
        }
        phase = next_phase(&phase, kind);
    }

    let is_check = source == "cp";
    let check_count = tracking.get("check_count").and_then(Value::as_i64).unwrap_or(0) + if is_check { 1 } else { 0 };
    let created = to_date(tracking.get("created_at"));
    let has_real = existing.iter().chain(new_events.iter()).any(|e| classify(&sv(e, "id"), &sv(e, "text")).0 != "label");
    if is_check && !done && !has_real && created.is_some_and(|c| (now - c).num_milliseconds() >= GIVE_UP_AFTER_DAYS * 24 * 3600 * 1000) {
        done = true;
        t.never_appeared = true;
        add_note(&mut note, &format!("vzdáno po {GIVE_UP_AFTER_DAYS} dnech — zásilka se u ČP neobjevila"));
    }

    let mut all = existing;
    all.extend(new_events.iter().cloned());
    let mut patch = Obj::new();
    patch.insert("phase".into(), json!(phase));
    patch.insert("events".into(), Value::Array(all));
    patch.insert("handed_over_at".into(), iso(handed));
    patch.insert("stored_at".into(), iso(stored));
    patch.insert("delivered_at".into(), iso(delivered));
    patch.insert("returned_at".into(), iso(returned));
    patch.insert("last_state_id".into(), json!(last_id));
    patch.insert("last_state_text".into(), json!(last_text));
    patch.insert("last_checked_at".into(), json!(crate::db::iso(now)));
    patch.insert("check_count".into(), json!(check_count));
    patch.insert("done".into(), json!(done));
    patch.insert("note".into(), json!(note));
    Plan { patch, new_events, triggers: t }
}

// ── záznam sledování (`start.ts`) ───────────────────────────────────────────────

pub async fn find(pool: &sqlx::PgPool, order_id: &str) -> ApiResult<Option<Obj>> {
    let r = sqlx::query("select * from parcel_tracking where order_id = $1 and deleted_at is null order by created_at limit 1").bind(order_id).fetch_optional(pool).await?;
    Ok(r.as_ref().map(row_json))
}

async fn get(pool: &sqlx::PgPool, id: &str) -> ApiResult<Obj> {
    let r = sqlx::query("select * from parcel_tracking where id = $1").bind(id).fetch_one(pool).await?;
    Ok(row_json(&r))
}

async fn update(pool: &sqlx::PgPool, id: &str, patch: &Obj) -> ApiResult<Obj> {
    let mut conn = pool.acquire().await?;
    crate::admin::write::wdb::force_update(&mut conn, "parcel_tracking", id, patch).await?;
    drop(conn);
    get(pool, id).await
}

fn st(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// `parcelCodeOf(order)`: metadata `cp_label_tracking`, jinak expedice (data, štítky).
pub fn parcel_code_of(order: &Value) -> Option<String> {
    if let Some(c) = st(order.get("metadata").and_then(|m| m.get("cp_label_tracking"))) {
        return Some(c);
    }
    for f in order.get("fulfillments").and_then(Value::as_array).into_iter().flatten() {
        if f.get("canceled_at").is_some_and(|v| !v.is_null()) {
            continue;
        }
        if let Some(c) = st(f.get("data").and_then(|d| d.get("parcel_code"))) {
            return Some(c);
        }
        for l in f.get("labels").and_then(Value::as_array).into_iter().flatten() {
            if let Some(c) = st(l.get("tracking_number")) {
                return Some(c);
            }
        }
    }
    None
}

/// `serviceCodeOf(order)`: `NB` / `DR` z expedice, jinak z dopravy (bez `PICKUP`).
pub fn service_code_of(order: &Value) -> Option<String> {
    for f in order.get("fulfillments").and_then(Value::as_array).into_iter().flatten() {
        if f.get("canceled_at").is_some_and(|v| !v.is_null()) {
            continue;
        }
        if let Some(c) = st(f.get("data").and_then(|d| d.get("service_code"))) {
            return Some(c.to_uppercase());
        }
    }
    for m in order.get("shipping_methods").and_then(Value::as_array).into_iter().flatten() {
        if let Some(c) = st(m.get("data").and_then(|d| d.get("service_code"))) {
            if c.to_uppercase() != "PICKUP" {
                return Some(c.to_uppercase());
            }
        }
    }
    None
}

/// `ensureParcelTracking`.
pub async fn ensure(pool: &sqlx::PgPool, order_id: &str, parcel_code: &str, service_code: Option<String>, note: Option<Option<String>>) -> ApiResult<Obj> {
    let code = parcel_code.trim().to_string();
    let Some(existing) = find(pool, order_id).await? else {
        let id = crate::ids::ulid();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("order_id".into(), json!(order_id));
        row.insert("carrier".into(), json!(CP_CARRIER));
        row.insert("parcel_code".into(), json!(code));
        row.insert("service_code".into(), json!(service_code));
        row.insert("phase".into(), json!("label"));
        row.insert("events".into(), json!([]));
        row.insert("check_count".into(), json!(0));
        row.insert("done".into(), json!(false));
        row.insert("note".into(), json!(note.flatten()));
        let mut conn = pool.acquire().await?;
        crate::admin::write::wdb::insert(&mut conn, "parcel_tracking", &row).await?;
        drop(conn);
        return get(pool, &id).await;
    };
    let id = existing.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    if existing.get("parcel_code").and_then(Value::as_str) == Some(code.as_str()) {
        let mut patch = Obj::new();
        if let Some(sc) = &service_code {
            if existing.get("service_code").and_then(Value::as_str) != Some(sc.as_str()) {
                patch.insert("service_code".into(), json!(sc));
            }
        }
        if let Some(n) = &note {
            if existing.get("note").and_then(Value::as_str) != n.as_deref() {
                patch.insert("note".into(), json!(n));
            }
        }
        if patch.is_empty() {
            return Ok(existing);
        }
        return update(pool, &id, &patch).await;
    }
    let mut patch = reset_patch();
    patch.insert("parcel_code".into(), json!(code));
    patch.insert("service_code".into(), json!(service_code.or_else(|| existing.get("service_code").and_then(Value::as_str).map(str::to_string))));
    patch.insert("note".into(), json!(note.flatten()));
    update(pool, &id, &patch).await
}

fn reset_patch() -> Obj {
    let mut p = Obj::new();
    p.insert("phase".into(), json!("label"));
    p.insert("events".into(), json!([]));
    for k in ["handed_over_at", "stored_at", "delivered_at", "returned_at", "last_state_id", "last_state_text", "last_checked_at"] {
        p.insert(k.into(), Value::Null);
    }
    p.insert("check_count".into(), json!(0));
    p.insert("done".into(), json!(false));
    p
}

/// `resetParcelTracking`.
pub async fn reset(pool: &sqlx::PgPool, id: &str) -> ApiResult<Obj> {
    update(pool, id, &reset_patch()).await
}

// ── zápis a účinky (`apply.ts`) ─────────────────────────────────────────────────

fn ctx_of(state: &AppState) -> provoz::Ctx {
    provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

async fn notify_owner(state: &AppState, key: String, title: String, description: String, urgent: bool, email: bool, order_id: &str) -> anyhow::Result<()> {
    let n = notify::MerchantNotification {
        key,
        title,
        description: Some(description),
        audience: Some(notify::Audience::Owner),
        urgent,
        email,
        resource: Some((order_id.to_string(), "order".into())),
        ..Default::default()
    };
    notify::notify_merchant(&ctx_of(state), &n).await.map(|_| ())
}

async fn order_brief(pool: &sqlx::PgPool, order_id: &str) -> Option<(i64, String)> {
    sqlx::query(r#"select display_id::bigint as d, status::text as s from "order" where id = $1 and deleted_at is null"#)
        .bind(order_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .map(|r| (r.get::<i64, _>("d"), r.get::<String, _>("s")))
}

/// Shipment otevřené expedice (`createShipmentForOpenFulfillment`) — (vznikl, důvod).
async fn shipment_for_open_fulfillment(state: &Arc<AppState>, order_id: &str) -> ApiResult<(bool, String)> {
    let fulfillments = sqlx::query(
        "select f.id, f.shipped_at is null as open from order_fulfillment ofu join fulfillment f on f.id = ofu.fulfillment_id and f.deleted_at is null
          where ofu.order_id = $1 and ofu.deleted_at is null and f.canceled_at is null order by f.created_at",
    )
    .bind(order_id)
    .fetch_all(&state.db)
    .await?;
    let total: i64 = sqlx::query_scalar("select count(*) from order_fulfillment where order_id = $1 and deleted_at is null").bind(order_id).fetch_one(&state.db).await?;
    let Some(open) = fulfillments.iter().find(|r| r.get::<bool, _>("open")) else {
        return Ok((false, format!("bez otevřeného fulfillmentu (fulfillmentů {total})")));
    };
    let fid: String = open.get("id");
    let items: Vec<String> = sqlx::query_scalar(
        r#"select li.id from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where oi.order_id = $1 and oi.deleted_at is null and li.requires_shipping and oi.quantity > coalesce(oi.shipped_quantity, 0) order by oi.ctid"#,
    )
    .bind(order_id)
    .fetch_all(&state.db)
    .await?;
    if items.is_empty() {
        return Ok((false, "žádné položky k odeslání".into()));
    }
    crate::order_engine::fulfillment::create_shipment(&state.db, order_id, &fid, &items, &[], Some(TRACKING_ACTOR.into())).await?;
    crate::order_engine::events::dispatch(state, crate::order_engine::events::OrderEvent::ShipmentCreated { fulfillment_id: fid.clone(), order_id: order_id.to_string() }).await;
    Ok((true, format!("shipment {fid}, položek {}", items.len())))
}

async fn on_handed_over(state: &Arc<AppState>, order_id: &str, parcel_code: &str, actions: &mut Vec<String>) -> anyhow::Result<()> {
    let Some((display, status)) = order_brief(&state.db, order_id).await else {
        tracing::warn!("[sledování] Zásilka {parcel_code} podaná, ale objednávka {order_id} neexistuje.");
        return Ok(());
    };
    let number = format!("#{display}");
    if status == "canceled" {
        actions.push("objednávka zrušená — bez změny".into());
        notify_owner(
            state,
            format!("mn:cp-handover-cancelled:{order_id}"),
            format!("ČP převzala zásilku zrušené objednávky {number}"),
            "Objednávka je zrušená, ale Česká pošta hlásí podání zásilky. Zkontrolujte, co odešlo.".into(),
            true,
            false,
            order_id,
        )
        .await?;
        return Ok(());
    }
    let stage: Option<String> = sqlx::query_scalar("select stage from merchant_order_state where order_id = $1 and deleted_at is null order by created_at limit 1")
        .bind(order_id)
        .fetch_optional(&state.db)
        .await?;
    let stage = stage.unwrap_or_else(|| "received".into());
    if stage == "cancelled" {
        actions.push("fronta: zrušeno — bez změny".into());
        return Ok(());
    }
    if stage == "shipped" {
        let (created, reason) = shipment_for_open_fulfillment(state, order_id).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
        actions.push(if created { format!("shipment doplněn (fáze už odesláno; {reason})") } else { format!("fáze už odesláno; {reason}") });
        return Ok(());
    }
    let (code, reason) = mo::ship_gate_verdict(&state.db, order_id).await.unwrap_or((Some("chyba"), Some("Objednávku se nepodařilo načíst.".into())));
    if code.is_some() {
        actions.push(format!("brána: {} — fáze beze změny", code.unwrap_or("chyba")));
        notify_owner(
            state,
            format!("mn:cp-handover-unpaid:{order_id}"),
            format!("ČP převzala zásilku {number}, ale objednávka není zaplacená"),
            format!(
                "{} Fáze zůstává beze změny a zákazníkovi „předáno dopravci\" neodešlo. Až bude zaplaceno, použijte „Označit jako odeslané\".",
                reason.unwrap_or_else(|| "Platba není v pořádku.".into())
            ),
            true,
            false,
            order_id,
        )
        .await?;
        return Ok(());
    }
    // Fáze dřív než odběratelé shipmentu (Medusa: workflow přechodu běží hned, subscriber
    // `shipment.created` po něm) — srovnání fáze z odběratele je pak beze změny.
    let saved = mo::transition_state(&state.db, order_id, "shipped", Some(TRACKING_ACTOR.into()), None, false, None, true).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let (created, reason) = shipment_for_open_fulfillment(state, order_id).await.map_err(|e| anyhow::anyhow!("{e:?}"))?;
    actions.push(if created { format!("shipment vytvořen ({reason})") } else { reason });
    if let Some((saved, _)) = saved {
        let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        mo::stage_changed(state, order_id, &sid, "shipped").await;
    }
    actions.push("fáze → odesláno".into());
    Ok(())
}

pub struct Applied {
    pub tracking: Obj,
    pub plan: Plan,
    pub actions: Vec<String>,
}

/// `applyParcelEvents(container, tracking, events, source)`.
pub async fn apply(state: &Arc<AppState>, tracking: &Obj, events: &[ParcelEvent], source: &str, now: DateTime<Utc>) -> ApiResult<Applied> {
    let p = plan(tracking, events, source, now);
    let id = tracking.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let updated = update(&state.db, &id, &p.patch).await?;
    let order_id = updated.get("order_id").and_then(Value::as_str).unwrap_or("").to_string();
    let code = updated.get("parcel_code").and_then(Value::as_str).unwrap_or("").to_string();
    let mut actions: Vec<String> = Vec::new();
    if !p.new_events.is_empty() {
        actions.push(format!("{} nových událostí", p.new_events.len()));
    }
    let fallback = format!("#{order_id}");

    macro_rules! run {
        ($label:expr, $body:expr) => {{
            let r: anyhow::Result<()> = $body;
            if let Err(e) = r {
                let message = format!("{e:#}");
                tracing::error!("[sledování] {} u zásilky {code} selhalo: {message}", $label);
                actions.push(format!("{}: chyba", $label));
                let n = notify::MerchantNotification {
                    key: format!("mn:cp-tracking-fail:{order_id}:{}", $label),
                    title: format!("Sledování zásilky: {} selhalo", $label),
                    description: Some(format!("Objednávka {order_id}, zásilka {code}: {message}")),
                    audience: Some(notify::Audience::Dev),
                    urgent: true,
                    resource: Some((order_id.clone(), "order".into())),
                    ..Default::default()
                };
                let _ = notify::notify_merchant(&ctx_of(state), &n).await;
            }
        }};
    }

    if p.triggers.handed_over {
        let mut acts = Vec::new();
        let r = on_handed_over(state, &order_id, &code, &mut acts).await;
        actions.extend(acts);
        run!("předání dopravci", r);
    }

    let previous = tracking.get("phase").and_then(Value::as_str).unwrap_or("label").to_string();
    let current = updated.get("phase").and_then(Value::as_str).unwrap_or(&previous).to_string();
    let display_of = |b: Option<(i64, String)>| b.map(|(d, _)| format!("#{d}")).unwrap_or_else(|| fallback.clone());
    if current != previous {
        let display = display_of(order_brief(&state.db, &order_id).await);
        let last = p.new_events.last();
        let when = [last.map(|e| sv(e, "date")), last.map(|e| sv(e, "postoffice"))].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", ");
        let said = last.map(|e| sv(e, "text")).filter(|x| !x.is_empty()).or_else(|| updated.get("last_state_text").and_then(Value::as_str).map(str::to_string)).unwrap_or_else(|| phase_label(&current).into());
        let r = notify_owner(
            state,
            format!("mn:cp-phase:{order_id}:{current}"),
            format!("Zásilka {display} ({code}): {}{}", phase_label(&current), if source == "simulated" { " — simulace" } else { "" }),
            format!("Česká pošta hlásí: {said}{}. Sledování: {}", if when.is_empty() { String::new() } else { format!(" ({when})") }, tracking_url(&code)),
            false,
            true,
            &order_id,
        )
        .await;
        if r.is_ok() {
            actions.push(format!("majitelka: {}", phase_label(&current)));
        }
        run!("e-mail majitelce o fázi", r);
    }

    if p.triggers.delivered {
        let r: anyhow::Result<()> = async {
            let brief = order_brief(&state.db, &order_id).await;
            match &brief {
                Some((_, s)) if s != "canceled" && s != "completed" => {
                    sqlx::query(r#"update "order" set status = 'completed', updated_at = now() where id = $1"#).bind(&order_id).execute(&state.db).await?;
                    crate::order_engine::events::dispatch(state, crate::order_engine::events::OrderEvent::OrderCompleted { order_id: order_id.clone() }).await;
                    actions.push("objednávka dokončena".into());
                }
                other => actions.push(format!("objednávka {} — bez dokončení", other.as_ref().map(|(_, s)| s.as_str()).unwrap_or("neznámá"))),
            }
            Ok(())
        }
        .await;
        run!("dokončení objednávky", r);
    }

    if p.triggers.returned {
        let display = display_of(order_brief(&state.db, &order_id).await);
        let text = updated.get("last_state_text").and_then(Value::as_str).unwrap_or("vrácená zásilka").to_string();
        let r = notify_owner(
            state,
            format!("mn:cp-returned:{order_id}"),
            format!("Zásilka {display} se vrací / vrátila"),
            format!("Česká pošta hlásí: {text}. Zásilka {code}."),
            true,
            false,
            &order_id,
        )
        .await;
        if r.is_ok() {
            actions.push("majitelka: vrácení".into());
        }
        run!("upozornění na vrácení", r);
    }

    if p.triggers.damaged {
        let display = display_of(order_brief(&state.db, &order_id).await);
        let ev = p.new_events.iter().rev().find(|e| classify(&sv(e, "id"), &sv(e, "text")).0 == "problem").or(p.new_events.last());
        let text = ev.map(|e| sv(e, "text")).filter(|t| !t.is_empty()).unwrap_or_else(|| "Poškozená".into());
        let date = ev.map(|e| sv(e, "date")).filter(|t| !t.is_empty()).unwrap_or_else(|| "x".into());
        let r = notify_owner(
            state,
            format!("mn:cp-damaged:{order_id}:{date}"),
            format!("ČP hlásí problém se zásilkou {display}: {text}"),
            format!("Zásilka {code}: {text}. Sledování pokračuje — zjistěte u ČP, co se stalo."),
            true,
            false,
            &order_id,
        )
        .await;
        if r.is_ok() {
            actions.push("majitelka: poškození".into());
        }
        run!("upozornění na poškození", r);
    }

    if p.triggers.never_appeared {
        let display = display_of(order_brief(&state.db, &order_id).await);
        let r = notify_owner(
            state,
            format!("mn:cp-never-appeared:{order_id}"),
            format!("Zásilka {display} se u České pošty neobjevila"),
            format!("Štítek {code} je 30 dnů starý a ČP zásilku stále nezná. Balík nejspíš neodešel — zkontrolujte, zda nezůstal v provozovně. Sledování skončilo."),
            true,
            false,
            &order_id,
        )
        .await;
        if r.is_ok() {
            actions.push("majitelka: neobjevila se".into());
        }
        run!("upozornění: zásilka se neobjevila", r);
    }

    if !actions.is_empty() {
        tracing::info!("[sledování] {code}: {}.", actions.join(", "));
    }
    Ok(Applied { tracking: updated, plan: p, actions })
}

/// `cpTrackingUrl`.
pub fn tracking_url(code: &str) -> String {
    let c = code.trim();
    if c.is_empty() {
        return String::new();
    }
    let enc: String = url::form_urlencoded::byte_serialize(c.as_bytes()).collect::<String>().replace('+', "%20");
    format!("{CP_TRACKING_URL_BASE}{enc}")
}

/// `fetchParcelEvents` (nAPI s přístupy, jinak veřejné sledování; v testech mock).
pub async fn fetch_events(ctx: &provoz::Ctx, code: &str) -> Result<Vec<ParcelEvent>, ceska_posta::CpError> {
    let url = crate::checkout::confirmation::ext_url(&ctx.env.cp_tracking_url);
    ceska_posta::fetch_parcel_events(&ctx.http, ctx.env.ceska_posta.as_ref(), &url, code).await
}
