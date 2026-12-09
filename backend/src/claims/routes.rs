//! `POST /admin/return-requests/:id/*` — rozhodnutí, přijetí zboží, vyřízení, storno,
//! účet pro vrácení, vrácení peněz, dobropis znovu, zrušení objednávky
//! (`backend/src/api/admin/return-requests/[id]/**`).
//!
//! Rust předá Meduse beze změny jen při vypnutém zápisu. E-maily a protokol jdou v jazyce
//! objednávky (`copy.rs` = `email-copy.ts`, od `rs/leftovers`).
//! „Zrušit zakázku“ (`cancel-production`): `cancel_production::cancel_for_claim`.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use chrono::Utc;
use serde_json::{json, Map, Value};

use super::{
    admin::{self as adm, text},
    copy,
    refund::{self, Body},
    request,
};
use crate::{
    admin::write::Raw,
    auth::context::AuthContext,
    error::{ApiError, ApiResult},
    provoz::{customer_email as ce, Ctx},
    store::orders::claims::rules::{goods_shipped, parse_refund_account, s, withdrawal_return_address, MONEY_EPSILON},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/return-requests", axum::routing::get(super::list::list))
        .route("/admin/return-requests/{id}/detail", axum::routing::get(super::detail::detail))
        .route("/admin/return-requests/{id}/cancel", post(cancel))
        .route("/admin/return-requests/{id}/refund-account", post(refund_account))
        .route("/admin/return-requests/{id}/received", post(received))
        .route("/admin/return-requests/{id}/resolve", post(resolve))
        .route("/admin/return-requests/{id}/decide", post(decide))
        .route("/admin/return-requests/{id}/refund", post(refund_route))
        .route("/admin/return-requests/{id}/refunds/{refund_id}/credit-note", post(credit_note))
        .route("/admin/return-requests/{id}/cancel-order", post(cancel_order))
        .route("/admin/return-requests/{id}/cancel-production", post(cancel_production))
}

async fn raw(req: Request) -> Raw {
    let (parts, body) = req.into_parts();
    let body = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default();
    Raw { method: parts.method, uri: parts.uri, headers: parts.headers, body }
}

fn ctx_of(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

fn actor(a: &Option<Extension<AuthContext>>) -> Option<String> {
    a.as_ref().map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

/// Společný začátek: zápis povolený (jinak Meduse), tělo objekt (jinak 400).
async fn prepare(state: &AppState, id: &str, req: Request) -> Result<(Raw, Map<String, Value>, Option<Value>), Response> {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return Err(raw.forward(state).await);
    }
    // Tělo, které není objekt → 400 (bez Medusy; `rs/feat-admin`).
    let Some(body) = raw.json() else { return Err(ApiError::Invalid("Neplatné tělo požadavku — očekává se objekt JSON.".into()).into_response()) };
    let r = request::retrieve(&state.db, id).await.ok();
    Ok((raw, body, r))
}

fn note_of(b: &Map<String, Value>) -> String {
    b.get("note").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string()
}

fn respond(r: ApiResult<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

fn found(r: Option<Value>) -> ApiResult<Value> {
    r.ok_or_else(|| ApiError::NotFound(request::NOT_FOUND.into()))
}

// ── cancel-production ───────────────────────────────────────────────────────────

/// `POST /admin/return-requests/:id/cancel-production` — tělo `{production_order_id?, keep_deposit?, note?}`.
async fn cancel_production(State(state): State<Arc<AppState>>, Path(id): Path<String>, auth: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, b, _r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let mut body = super::cancel_production::Body::default();
    for (k, v) in &b {
        match (k.as_str(), v) {
            (_, Value::Null) => {}
            ("production_order_id", Value::String(p)) => body.production_order_id = Some(p.clone()),
            ("keep_deposit", v) => body.keep_deposit = v == &Value::Bool(true),
            ("note", Value::String(n)) => body.note = Some(n.clone()),
            ("note", _) => {}
            // Záznam o zrušení posílá jen server (zákazník / doplatek), ne admin.
            _ => return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response(),
        }
    }
    let ctx = ctx_of(&state);
    match super::cancel_production::cancel_for_claim(&state, &ctx, &id, &body, actor(&auth), true).await {
        Ok(o) => Json(o.value).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── cancel ──────────────────────────────────────────────────────────────────────

async fn cancel(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    respond(async {
        let r = found(r)?;
        if request::is_final(s(&r, "status")) {
            return Err(ApiError::NotAllowed("Žádost je už uzavřená.".into()));
        }
        let note = note_of(&b);
        let mut p = Map::new();
        p.insert("status".into(), json!("cancelled"));
        p.insert("resolution_note".into(), json!(if note.is_empty() { text(&r, "resolution_note") } else { Some(note) }));
        Ok(json!({ "return_request": request::update(&state.db, &id, p).await? }))
    }
    .await)
}

// ── refund-account ──────────────────────────────────────────────────────────────

async fn refund_account(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    respond(async {
        found(r)?;
        let raw_acc = b.get("account").filter(|v| v.is_string()).cloned().unwrap_or(json!(""));
        let display = match parse_refund_account(Some(&raw_acc)) {
            Some(Err(m)) => return Err(ApiError::Invalid(m.into())),
            Some(Ok(d)) => Some(d),
            None => None,
        };
        let mut p = Map::new();
        p.insert("refund_account".into(), json!(display));
        let updated = request::update(&state.db, &id, p).await?;
        Ok(json!({
            "return_request": updated,
            "message": match &display { Some(d) => format!("Účet pro vrácení uložen: {d}."), None => "Účet pro vrácení smazán.".into() },
        }))
    }
    .await)
}

// ── received ────────────────────────────────────────────────────────────────────

async fn received(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let ctx = ctx_of(&state);
    respond(async {
        let r = found(r)?;
        match s(&r, "status") {
            Some("approved") => {}
            Some("received") => return Err(ApiError::NotAllowed("Zboží už je označené jako přijaté.".into())),
            Some("pending") => return Err(ApiError::NotAllowed("Žádost napřed schvalte — přijetí zboží přichází po rozhodnutí.".into())),
            _ => return Err(ApiError::NotAllowed("Žádost je už uzavřená.".into())),
        }
        let now = Utc::now();
        let mut p = Map::new();
        p.insert("status".into(), json!("received"));
        p.insert("goods_received_at".into(), json!(crate::db::iso(now)));
        let updated = request::update(&state.db, &id, p).await?;
        // Jazyk objednávky; poznámka majitelky jde, jak ji napsala.
        let ec = copy::load(&ctx, s(&r, "order_id")).await;
        let mut data = adm::claim_email_base(&ctx, &updated, s(&updated, "protocol_url"), &ec);
        data.insert("receivedAt".into(), json!(copy::email_date(now, ec.locale)));
        let note = note_of(&b);
        if !note.is_empty() {
            data.insert("note".into(), json!(note));
        }
        let _ = ce::send_customer_email(
            &ctx,
            ce::CustomerEmail { template: "return-received".into(), to: s(&r, "email").map(String::from), key: format!("return-received:{id}"), data, order_id: s(&r, "order_id").map(String::from), locale: Some(ec.locale) },
        )
        .await;
        Ok(json!({ "return_request": updated }))
    }
    .await)
}

// ── resolve ─────────────────────────────────────────────────────────────────────

async fn resolve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let ctx = ctx_of(&state);
    respond(async {
        let r = found(r)?;
        if request::is_final(s(&r, "status")) {
            return Err(ApiError::NotAllowed("Žádost je už uzavřená.".into()));
        }
        if s(&r, "status") == Some("pending") {
            return Err(ApiError::NotAllowed("Žádost napřed schvalte, nebo zamítněte — vyřízení přichází po rozhodnutí.".into()));
        }
        let now = Utc::now();
        let note = note_of(&b);
        let mut p = Map::new();
        p.insert("status".into(), json!("resolved"));
        p.insert("resolved_at".into(), json!(crate::db::iso(now)));
        p.insert("resolution_note".into(), json!(if note.is_empty() { text(&r, "resolution_note") } else { Some(note) }));
        p.insert("resolution".into(), json!(text(&r, "resolution").or_else(|| (s(&r, "kind") != Some("reklamace")).then(|| "refund".to_string()))));
        let updated = request::update(&state.db, &id, p).await?;
        let currency: String = sqlx::query_scalar(r#"select currency_code from "order" where id = $1"#).bind(s(&r, "order_id")).fetch_optional(&state.db).await?.unwrap_or_else(|| "czk".into());
        let url = adm::regenerate_protocol(
            &ctx,
            &updated,
            adm::Regen { outcome: adm::decision_outcome(&updated), note: text(&updated, "resolution_note"), decided_at: now, confirmation: true, refunds: adm::protocol_refunds_of(&updated, &currency) },
        )
        .await;
        adm::send_resolved_email(&ctx, &updated, url.as_deref(), &currency, text(&updated, "resolution_note").as_deref(), None).await;
        let mut out = updated.clone();
        if let Some(u) = url {
            out["protocol_url"] = json!(u);
        }
        Ok(json!({ "return_request": out }))
    }
    .await)
}

// ── refund ──────────────────────────────────────────────────────────────────────

async fn refund_route(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b, _r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let Some(body) = Body::parse(&b) else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let ctx = ctx_of(&state);
    respond(refund::refund_claim(&ctx, &id, &body, refund::Opts { send_email: true }).await)
}

// ── refunds/:refundId/credit-note ───────────────────────────────────────────────

async fn credit_note(State(state): State<Arc<AppState>>, Path((id, refund_id)): Path<(String, String)>, req: Request) -> Response {
    let (_raw, _b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let ctx = ctx_of(&state);
    let res: ApiResult<(u16, Value)> = async {
        let r = found(r)?;
        let refunds = r.get("refunds").and_then(Value::as_array).cloned().unwrap_or_default();
        let Some(entry) = refunds.iter().find(|e| s(e, "id") == Some(refund_id.as_str())).cloned() else {
            return Err(ApiError::NotFound("Refundace s tímhle id u žádosti není.".into()));
        };
        let cn = entry.get("credit_note").cloned().unwrap_or(Value::Null);
        if matches!(s(&cn, "status"), Some("issued" | "exists")) {
            return Ok((200, json!({ "credit_note": cn, "message": format!("Dobropis {} už existuje.", s(&cn, "number").unwrap_or("")) })));
        }
        let order_id = s(&r, "order_id").unwrap_or("").to_string();
        let exists: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#).bind(&order_id).fetch_one(&state.db).await?;
        if !exists {
            return Err(ApiError::NotFound("Objednávka k této žádosti nebyla nalezena.".into()));
        }
        let lines = entry.get("lines").and_then(Value::as_array).cloned().unwrap_or_default();
        let amount = crate::provoz::customer_email::to_number(entry.get("amount"));
        let created = crate::checkout::invoice::issue_credit_note_for_refund(&ctx, &order_id, &refund_id, amount, &lines, adm::kind_label(s(&r, "kind"))).await;
        let with: Vec<Value> = refunds
            .iter()
            .map(|e| {
                let mut e = e.clone();
                if s(&e, "id") == Some(refund_id.as_str()) {
                    e["credit_note"] = created.clone();
                }
                e
            })
            .collect();
        let mut p = Map::new();
        p.insert("refunds".into(), Value::Array(with));
        request::update(&state.db, &id, p).await?;
        let st = s(&created, "status").unwrap_or("");
        let message = match st {
            "issued" => format!("Dobropis {} vystaven.", s(&created, "number").unwrap_or("")),
            "exists" => "Dobropis už byl vystaven.".into(),
            "skipped" => format!("Dobropis se nevystavil: {}", s(&created, "reason").unwrap_or("")),
            _ => format!("Dobropis se nepodařilo vystavit — {}", s(&created, "reason").unwrap_or("neznámá chyba")),
        };
        Ok((if st == "error" { 502 } else { 200 }, json!({ "credit_note": created, "message": message })))
    }
    .await;
    match res {
        Ok((code, v)) => (axum::http::StatusCode::from_u16(code).unwrap_or(axum::http::StatusCode::OK), Json(v)).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── cancel-order (`cancelOrderForClaim`) ────────────────────────────────────────

/// `cancelOrderNatively` — nativní zrušení (s vrácením zachycených plateb a zrušením
/// nezachycených u brány), fáze Zrušeno (reconcile), zakázky k objednávce uzavřené. Chyba
/// nativního zrušení (dokončená objednávka, nezrušená expedice…) jde do zprávy.
pub async fn cancel_order_natively(state: &Arc<AppState>, order_id: &str, display: &str, actor: Option<String>) -> Value {
    let ctx = ctx_of(state);
    let mut cancelled = true;
    let mut message = format!("Objednávka #{display} zrušena, sklad uvolněn.");
    let mut done_events = None;
    match crate::order_engine::fulfillment::cancel_order(&ctx, order_id, actor.clone()).await {
        Ok(Some(done)) => done_events = Some(done),
        Ok(None) => {
            cancelled = false;
            message = format!("Objednávku se nepodařilo zrušit nativně (order id not found: {order_id}). Fáze ve frontě je nastavená na „Zrušeno\" — sklad případně upravte ručně.");
        }
        Err(e) => {
            cancelled = false;
            message = format!("Objednávku se nepodařilo zrušit nativně ({e}). Fáze ve frontě je nastavená na „Zrušeno\" — sklad případně upravte ručně.");
        }
    }
    // `transitionMerchantOrderWorkflow({ stage: "cancelled", changed_by, reconcile: true })` routy
    // a souběžně odběratel `order.canceled` (`reconcile-merchant-order`): v Meduse přečte fázi
    // dřív, než ji routa uloží, a vydá `merchant-order.stage-changed` podruhé (naměřeno vždy
    // dvakrát; kdo z nich fázi zapíše — a tedy `stage_changed_by` —, je v Meduse náhoda).
    match crate::admin::write::merchant_orders::transition_state(&state.db, order_id, "cancelled", actor.clone(), None, false, None, true).await {
        Ok(Some((saved, _))) => {
            let sid = saved.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            crate::admin::write::merchant_orders::stage_changed(state, order_id, &sid, "cancelled").await;
            if done_events.is_some() {
                crate::admin::write::merchant_orders::stage_changed(state, order_id, &sid, "cancelled").await;
            }
        }
        Ok(None) => {}
        Err(e) => tracing::warn!("[fáze] zrušení {order_id}: {e:?}"),
    }
    // Zakázky k objednávce (zrušená objednávka = zrušená zakázka, `cancelProductionStage`).
    // Best-effort: chyba uprostřed ukončí smyčku a jde do zprávy (`try/catch` kolem celé).
    let closed: Result<u32, ApiError> = async {
        let mut closed = 0;
        for p in super::production::load_all(&state.db, order_id).await? {
            if s(&p.block, "stage") == Some("cancelled") {
                continue;
            }
            super::production::cancel_stage(&state.db, s(&p.po, "id").unwrap_or(""), None).await?;
            closed += 1;
        }
        Ok(closed)
    }
    .await;
    match closed {
        Ok(0) => {}
        Ok(1) => message.push_str(" Zakázka k objednávce je zrušená."),
        Ok(n) => message.push_str(&format!(" Zakázky k objednávce ({n}) jsou zrušené.")),
        Err(e) => message.push_str(&format!(" Zakázku k objednávce se nepodařilo zrušit ({}) — zrušte ji v modulu zakázek.", error_message(&e))),
    }
    if let Some(done) = done_events {
        crate::order_engine::events::emit_stock(state, &[], &done.reservations_deleted);
        // Odběratelé `order.canceled` hned (v Meduse doběhnou dřív, než volající žádost
        // uzavře — e-mail „Objednávka zrušena“ proto u zrušení zakázky odejde).
        crate::order_engine::events::dispatch(state, crate::order_engine::events::OrderEvent::OrderCanceled { order_id: order_id.to_string() }).await;
    }
    json!({ "cancelled": cancelled, "message": message })
}

/// `cancelOrderForClaim` (pravidla žádosti).
async fn cancel_order_for_claim(state: &Arc<AppState>, r: &Value, actor: Option<String>) -> ApiResult<Value> {
    if !matches!(s(r, "kind"), Some("odstoupeni" | "vraceni")) {
        return Err(ApiError::NotAllowed("Objednávku lze zrušit jen u odstoupení od smlouvy nebo vrácení zboží — u reklamace objednávka zůstává.".into()));
    }
    if matches!(s(r, "status"), Some("rejected" | "cancelled")) {
        return Err(ApiError::NotAllowed("Žádost byla zamítnuta nebo stornována — objednávka se neruší.".into()));
    }
    let ctx = ctx_of(state);
    let order_id = s(r, "order_id").unwrap_or("").to_string();
    let Some(m) = refund::load(&ctx, &order_id).await? else {
        return Err(ApiError::NotFound("Objednávka k této žádosti nebyla nalezena.".into()));
    };
    if m.state.remaining > MONEY_EPSILON {
        return Err(ApiError::NotAllowed(format!(
            "Nejdřív vraťte zbytek — na objednávce zbývá {} (košík vrácení: položky / poštovné / jiná částka). Nativní zrušení by ho vrátilo samo, bez dobropisu.",
            ce::format_money(m.state.remaining, s(&m.order, "currency_code"), "cs")
        )));
    }
    let display = crate::body::js_string(m.order.get("display_id").unwrap_or(&Value::Null));
    Ok(cancel_order_natively(state, &order_id, &display, actor).await)
}

async fn cancel_order(State(state): State<Arc<AppState>>, Path(id): Path<String>, auth: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, _b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    respond(async { cancel_order_for_claim(&state, &found(r)?, actor(&auth)).await }.await)
}

// ── decide ──────────────────────────────────────────────────────────────────────

async fn decide(State(state): State<Arc<AppState>>, Path(id): Path<String>, auth: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, b, r) = match prepare(&state, &id, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let refund_now = b.get("refund_now").is_some_and(crate::cart::project::truthy_js);
    let cancel_now = b.get("cancel_order").is_some_and(crate::cart::project::truthy_js);
    let ctx = ctx_of(&state);
    respond(
        async {
            let decision = b.get("decision").and_then(Value::as_str);
            if !matches!(decision, Some("approve" | "reject")) {
                return Err(ApiError::Invalid("Neplatné rozhodnutí — očekává se „approve“, nebo „reject“.".into()));
            }
            let approve = decision == Some("approve");
            let note = note_of(&b);
            if !approve && note.is_empty() {
                return Err(ApiError::Invalid("Důvod zamítnutí je povinný — zákazník ho uvidí v e-mailu i v protokolu.".into()));
            }
            let r = found(r)?;
            if s(&r, "status") != Some("pending") {
                return Err(ApiError::NotAllowed("Žádost už byla rozhodnuta.".into()));
            }
            let kind = s(&r, "kind").map(String::from);
            let resolution: Option<String> = if approve {
                if kind.as_deref() == Some("reklamace") {
                    match b.get("resolution").and_then(Value::as_str) {
                        Some(x @ ("repair" | "replace" | "discount" | "refund")) => Some(x.to_string()),
                        _ => return Err(ApiError::Invalid("U reklamace zvolte způsob vyřízení — oprava, výměna, sleva, nebo vrácení peněz.".into())),
                    }
                } else {
                    Some("refund".into())
                }
            } else {
                None
            };
            let items_text = adm::claim_items_text(&r);
            let now = Utc::now();
            let mut p = Map::new();
            p.insert("status".into(), json!(if approve { "approved" } else { "rejected" }));
            p.insert("decision_note".into(), json!((!note.is_empty()).then(|| note.clone())));
            p.insert("decided_at".into(), json!(crate::db::iso(now)));
            p.insert("resolution".into(), json!(resolution));
            let updated = request::update(&state.db, &id, p).await?;
            let protocol = adm::regenerate_protocol(
                &ctx,
                &updated,
                adm::Regen { outcome: adm::decision_outcome(&updated), note: (!note.is_empty()).then(|| note.clone()), decided_at: now, confirmation: false, refunds: vec![] },
            )
            .await;
            let order_id = s(&r, "order_id").unwrap_or("").to_string();
            let withdrawal = matches!(kind.as_deref(), Some("odstoupeni" | "vraceni"));
            let mut resolved_now = false;
            let mut nothing_to_return = false;
            if approve {
                let settings = crate::provoz::settings::load(&state.db).await.ok();
                let effective = resolution.clone().unwrap_or_else(|| "refund".into());
                let money = if withdrawal { refund::load(&ctx, &order_id).await.ok().flatten() } else { None };
                nothing_to_return = money.as_ref().is_some_and(|m| !goods_shipped(&m.order));
                let nothing_to_refund = money.as_ref().is_some_and(|m| m.state.remaining <= MONEY_EPSILON);
                resolved_now = nothing_to_return && nothing_to_refund;
                if resolved_now {
                    let mut p = Map::new();
                    p.insert("status".into(), json!("resolved"));
                    p.insert("resolved_at".into(), json!(crate::db::iso(now)));
                    p.insert("resolution_note".into(), json!("Objednávka neodešla a nebylo nic zaplaceno — není co vracet; zbývá zrušit objednávku."));
                    request::update(&state.db, &id, p).await?;
                }
                // Jazyk objednávky — důvod zákazníka, adresa a pokyny z nastavení jdou, jak jsou.
                let ec = copy::load(&ctx, Some(&order_id)).await;
                let locale = ec.locale;
                let email_items = if ec.cs() { items_text.clone() } else { copy::claim_items_text_in(&r, &ec) };
                let mut data = Map::new();
                data.insert("subject".into(), json!(copy::approved_subject(kind.as_deref(), locale)));
                data.extend(adm::claim_email_base(&ctx, &updated, protocol.as_deref(), &ec));
                data.insert("returnReason".into(), r.get("reason").cloned().unwrap_or(Value::Null));
                if let Some(t) = &email_items {
                    data.insert("approvedItems".into(), json!(t));
                }
                data.insert("returnMethod".into(), json!(copy::return_method_text(locale)));
                data.insert("goodsReturnRequired".into(), json!(effective != "discount" && !nothing_to_return));
                data.insert("nothingToReturn".into(), json!(nothing_to_return));
                let raw_settings = settings.as_ref().map(|s| Value::Object(s.raw.clone())).unwrap_or(Value::Null);
                data.insert("returnAddress".into(), json!(withdrawal_return_address(raw_settings.get("return_address").and_then(Value::as_str))));
                if let Some(i) = raw_settings.get("return_instructions").and_then(Value::as_str).map(str::trim).filter(|i| !i.is_empty()) {
                    data.insert("returnInstructions".into(), json!(i));
                }
                data.insert("returnDeadline".into(), json!(copy::approved_deadline_text(kind.as_deref(), &effective, nothing_to_return, nothing_to_refund, locale)));
                let _ = ce::send_customer_email(
                    &ctx,
                    ce::CustomerEmail { template: "return-approved".into(), to: s(&r, "email").map(String::from), key: format!("return-approved:req:{id}"), data, order_id: Some(order_id.clone()), locale: Some(locale) },
                )
                .await;
            } else {
                let ec = copy::load(&ctx, Some(&order_id)).await;
                let locale = ec.locale;
                let email_items = if ec.cs() { items_text.clone() } else { copy::claim_items_text_in(&r, &ec) };
                let mut data = Map::new();
                data.insert("subject".into(), json!(copy::rejected_subject(kind.as_deref(), locale)));
                data.extend(adm::claim_email_base(&ctx, &updated, protocol.as_deref(), &ec));
                data.insert("rejectionReason".into(), json!(note));
                if let Some(t) = &email_items {
                    data.insert("rejectedItems".into(), json!(t));
                }
                let _ = ce::send_customer_email(
                    &ctx,
                    ce::CustomerEmail { template: "return-rejected".into(), to: s(&r, "email").map(String::from), key: format!("return-rejected:{id}"), data, order_id: Some(order_id.clone()), locale: Some(locale) },
                )
                .await;
            }
            let can_chain = approve && withdrawal;
            let mut refund_v = Value::Null;
            let mut cancel_v = Value::Null;
            let mut messages = vec!["Žádost schválena — zákazníkovi odešel e-mail.".to_string()];
            if can_chain && refund_now && !resolved_now {
                let body = Body {
                    scope: Some(Some("all".into())),
                    skip_goods_check: !nothing_to_return,
                    mark_resolved: true,
                    note: (!note.is_empty()).then(|| note.clone()),
                    ..Default::default()
                };
                match refund::refund_claim(&ctx, &id, &body, refund::Opts { send_email: true }).await {
                    Ok(v) => {
                        messages.push(s(&v, "message").unwrap_or("").to_string());
                        refund_v = v;
                    }
                    Err(e) => messages.push(format!("Peníze se nepodařilo vrátit: {} Dokončete to tlačítkem „Vrátit peníze\".", error_message(&e))),
                }
            }
            if can_chain && cancel_now {
                let latest = request::retrieve(&state.db, &id).await?;
                match cancel_order_for_claim(&state, &latest, actor(&auth)).await {
                    Ok(v) => {
                        messages.push(s(&v, "message").unwrap_or("").to_string());
                        cancel_v = v;
                    }
                    Err(e) => messages.push(format!("Objednávka nebyla zrušena: {}", error_message(&e))),
                }
            }
            let mut latest = request::retrieve(&state.db, &id).await.unwrap_or(updated.clone());
            if latest.get("protocol_url").is_none_or(Value::is_null) {
                latest["protocol_url"] = protocol.map(Value::from).or_else(|| updated.get("protocol_url").cloned()).unwrap_or(Value::Null);
            }
            Ok(json!({ "return_request": latest, "refund": refund_v, "cancel": cancel_v, "message": messages.join(" ") }))
        }
        .await,
    )
}

/// `error.message` z výjimky (u JSON odpovědi text `message`).
fn error_message(e: &ApiError) -> String {
    match e {
        ApiError::Json(_, v) => s(v, "message").unwrap_or("").to_string(),
        other => other.to_string(),
    }
}
