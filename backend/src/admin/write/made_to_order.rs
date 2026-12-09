//! Zakázky — poznámky výroby v adminu (`api/admin/made-to-order/notes/[noteId]`):
//!
//! - `PATCH` `{visible_to_customer}` — zda zápis vidí zákazník (`updateProductionNotes`),
//! - `DELETE` — smaže zápis natvrdo (`deleteProductionNotes`; neexistující = totéž `deleted`).
//!
//! Neexistující poznámka u `PATCH` → 404 modulu (`ProductionNote with id "…" not found`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::patch,
    Json, Router,
};
use serde_json::{json, Value};

use super::{products::raw, wdb};

pub(crate) mod money;
pub(crate) mod shipping;
use crate::{error::{ApiError, ApiResult}, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/made-to-order/notes/{id}", patch(update).delete(remove))
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return invalid("Chybí, zda má být zápis vidět.") };
    let Some(visible) = body.get("visible_to_customer").and_then(Value::as_bool) else {
        return ApiError::Invalid("Chybí, zda má být zápis vidět.".into()).into_response();
    };
    let r: ApiResult<Option<Value>> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::rows(&mut tx, "select * from production_note where id = $1[1] and deleted_at is null", &[id.clone()]).await?.into_iter().next() else {
            return Ok(None);
        };
        let mut ch = wdb::Obj::new();
        ch.insert("visible_to_customer".into(), json!(visible));
        wdb::update(&mut tx, "production_note", &cur, &ch).await?;
        let note = wdb::get(&mut tx, "production_note", &id).await?;
        tx.commit().await?;
        Ok(note.map(Value::Object))
    }
    .await;
    match r {
        Ok(Some(note)) => Json(json!({ "note": note })).into_response(),
        Ok(None) => ApiError::NotFound(format!("ProductionNote with id \"{id}\" not found")).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn remove(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match sqlx::query("delete from production_note where id = $1").bind(&id).execute(&state.db).await {
        Ok(_) => Json(json!({ "id": id, "deleted": true })).into_response(),
        Err(e) => ApiError::Db(e).into_response(),
    }
}

// ── akce zakázky (admin díl 5) ──────────────────────────────────────────────────
//
// `POST /admin/made-to-order/orders/:id/actions` — Rust: poznámka pro dílnu, příplatek
// (+ kolekce doplatku), oznámení příplatku, potvrzení zadání (fáze Zpracovává se),
// dokončení výroby, posunutí termínu; e-maily zákazníkovi jako subscriber
// `customer-emails` (commission-confirmed, surcharge-confirmed, order-delayed,
// commission-completed s potvrzením zakázky v PDF), připomínka doplatku (díl 6, `payment-pending`
// s klíčem kliknutí); díl 7 (`money`): zahájení výroby (synchronní e-mail Z3), výzva k doplatku
// (ComGate), zaplaceno mimo bránu, cena po domluvě; díl „feat-store“: cena po domluvě s výměnou
// dopravy (`shipping_option_id` → `shipping::apply_shipping_choice` napřed, pak cena); díl
// „fwd-mto“: zrušení zakázky (`cancel`).

type Obj = serde_json::Map<String, Value>;

fn round_money(v: f64) -> f64 {
    (v * 100.0 + 0.5).floor() / 100.0
}

fn tn(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

/// bigNumber sloupec zakázky: hodnota + `raw_*`.
fn big(ch: &mut Obj, k: &str, v: f64) {
    let n = crate::db::num_json(v);
    ch.insert(format!("raw_{k}"), json!({ "value": crate::body::js_string(&n), "precision": 20 }));
    ch.insert(k.into(), n);
}

/// `new Date(text)` pro termín dokončení.
fn parse_when(v: &Value) -> Option<chrono::DateTime<chrono::Utc>> {
    v.as_str().and_then(super::vyprodeje::js_date)
}

fn start_of_today() -> chrono::DateTime<chrono::Utc> {
    chrono::Utc::now().date_naive().and_hms_opt(0, 0, 0).expect("půlnoc").and_utc()
}

pub fn action_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/made-to-order/orders/{id}/actions", axum::routing::post(action))
}

enum Out {
    Ok(Value),
    /// Odpověď jiného tvaru než `{production_order}` (`remind_balance`).
    Raw(Value),
    Err(ApiError),
}

async fn action(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, auth: Option<axum::Extension<crate::auth::context::AuthContext>>, req: axum::extract::Request) -> Response {
    let raw = raw(req).await;
    // `req.body || {}` — pole i objekt; nečitelné tělo = 400.
    let Some(body) = super::shipping_label_form::body_json(&raw.body) else { return ApiError::Invalid("Tělo požadavku není platný JSON objekt.".into()).into_response() };
    let b = body.as_object().cloned().unwrap_or_default();
    let kind = b.get("action").and_then(Value::as_str).unwrap_or("").to_string();
    if !["set_internal_note", "adjust_surcharge", "notify_surcharge", "announce_delay", "confirm_specification", "complete_production", "remind_balance", "start_production", "request_balance", "settle_balance_offline", "send_agreed_price", "cancel"].contains(&kind.as_str()) {
        return ApiError::Invalid("Neplatná akce zakázky.".into()).into_response();
    }
    let by = auth.map(|axum::Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let r = run_action(&ctx, &order_id, &kind, &b, by.as_deref()).await;
    match r {
        Ok(Out::Ok(po)) => Json(json!({ "production_order": po })).into_response(),
        Ok(Out::Raw(v)) => Json(v).into_response(),
        Ok(Out::Err(e)) | Err(e) => e.into_response(),
    }
}

async fn run_action(ctx: &crate::provoz::Ctx, order_id: &str, kind: &str, b: &Obj, by: Option<&str>) -> ApiResult<Out> {
    let pool = &ctx.db;
    // `commissionOfOrder` — zakázky objednávky podle založení, výběr podle id.
    let mut list: Vec<Obj> = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null").bind(order_id).fetch_all(pool).await?.iter().map(crate::db::row_json).collect();
    let ms = |o: &Obj| o.get("created_at").and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()).unwrap_or(0);
    list.sort_by(|a, c| ms(a).cmp(&ms(c)).then_with(|| a.get("id").and_then(Value::as_str).unwrap_or("").cmp(c.get("id").and_then(Value::as_str).unwrap_or(""))));
    let wanted = b.get("production_order_id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let po = match (list.len(), wanted) {
        (0, _) => return Ok(Out::Err(ApiError::NotFound("Zakázková výroba nebyla pro tuto objednávku nalezena.".into()))),
        (_, Some(w)) => match list.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(w)) {
            Some(p) => p.clone(),
            None => return Ok(Out::Err(ApiError::NotFound("Zakázka k této objednávce nebyla nalezena.".into()))),
        },
        (1, None) => list[0].clone(),
        _ => return Ok(Out::Err(ApiError::Invalid("Objednávka má víc zakázek — uveďte production_order_id.".into()))),
    };
    let po_id = po.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let stage = po.get("stage").and_then(Value::as_str).unwrap_or("").to_string();
    let not_allowed = || Out::Err(ApiError::NotAllowed("Tato akce není v aktuálním stavu zakázky dostupná.".into()));
    let now = crate::db::iso(chrono::Utc::now());
    let paid_of = |pool: sqlx::PgPool, id: String| async move {
        let v: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null").bind(id).fetch_all(&pool).await?.iter().map(|r| Value::Object(crate::db::row_json(r))).collect();
        ApiResult::Ok(v.iter().filter(|r| r.get("status").and_then(Value::as_str) == Some("paid")).fold(0.0, |a, r| a + tn(r.get("amount"))))
    };
    let agreed = tn(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total")));
    let save = |ch: Obj| {
        let po = po.clone();
        async move {
            let mut tx = pool.begin().await?;
            wdb::update(&mut tx, "production_order", &po, &ch).await?;
            tx.commit().await?;
            let row = sqlx::query("select * from production_order where id = $1").bind(po.get("id").and_then(Value::as_str)).fetch_one(pool).await?;
            ApiResult::Ok(Value::Object(crate::db::row_json(&row)))
        }
    };
    match kind {
        "set_internal_note" => {
            let note = b.get("internal_note").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
            let mut ch = Obj::new();
            ch.insert("internal_note".into(), json!(note));
            Ok(Out::Ok(save(ch).await?))
        }
        "adjust_surcharge" => {
            let n = crate::admin::merchant_orders::js_number(b.get("surcharge"));
            let surcharge = round_money(n);
            if !surcharge.is_finite() || surcharge < 0.0 {
                return Ok(Out::Err(ApiError::Invalid("Příplatek musí být nula nebo kladná částka.".into())));
            }
            let mut ch = Obj::new();
            big(&mut ch, "surcharge", surcharge);
            let saved = save(ch).await?;
            let paid = paid_of(pool.clone(), po_id.clone()).await?;
            let owed = round_money((agreed + surcharge - paid).max(0.0));
            if owed > 0.005 {
                let order = crate::checkout::graph::order(pool, order_id, &["id", "payment_collections.id", "payment_collections.amount", "payment_collections.status", "payment_collections.metadata", "payment_collections.captured_amount"]).await;
                match order {
                    Ok(Some(o)) => {
                        if let Err(e) = crate::checkout::commission::ensure_balance_collection(ctx, order_id, &o, owed, Some(&po_id)).await {
                            tracing::warn!("[zakázka] Kolekci doplatku u {order_id} se po příplatku nepodařilo srovnat: {e}");
                        }
                    }
                    _ => tracing::warn!("[zakázka] Kolekci doplatku u {order_id} se po příplatku nepodařilo srovnat: objednávka nenalezena"),
                }
            }
            Ok(Out::Ok(saved))
        }
        "notify_surcharge" => {
            if !["specification_pending", "confirmed", "in_production", "awaiting_balance"].contains(&stage.as_str()) {
                return Ok(not_allowed());
            }
            let surcharge = tn(po.get("surcharge"));
            if surcharge <= 0.005 {
                return Ok(Out::Err(ApiError::NotAllowed("Zakázka nemá žádný příplatek, o kterém by šlo informovat.".into())));
            }
            let exists: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#).bind(order_id).fetch_one(pool).await?;
            if !exists {
                return Ok(Out::Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())));
            }
            let paid = paid_of(pool.clone(), po_id.clone()).await?;
            let outstanding = round_money((agreed + surcharge - paid).max(0.0));
            let reason = b.get("reason").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let (c2, oid, pid, token) = (ctx.clone(), order_id.to_string(), po_id.clone(), now.clone());
            tokio::spawn(async move {
                if let Err(e) = mto_email(&c2, &oid, &pid, Mail::Surcharge { surcharge: round_money(surcharge), outstanding, reason, token }).await {
                    tracing::warn!("[emails] příplatek {oid}: {e}");
                }
            });
            Ok(Out::Ok(Value::Object(po)))
        }
        "announce_delay" => {
            if !["confirmed", "in_production", "awaiting_balance"].contains(&stage.as_str()) {
                return Ok(not_allowed());
            }
            let Some(raw_when) = b.get("estimated_completion_at").filter(|v| crate::admin::merchant_orders::truthy(Some(v))) else {
                return Ok(Out::Err(ApiError::Invalid("Nový termín dokončení je povinný.".into())));
            };
            let Some(when) = parse_when(raw_when) else {
                return Ok(Out::Err(ApiError::Invalid("Nový termín dokončení není platné datum.".into())));
            };
            if when < start_of_today() {
                return Ok(Out::Err(ApiError::Invalid("Nový termín dokončení nemůže být v minulosti.".into())));
            }
            let original = po.get("estimated_completion_at").and_then(Value::as_str).map(str::to_string);
            let mut ch = Obj::new();
            ch.insert("estimated_completion_at".into(), json!(crate::db::iso(when)));
            let saved = save(ch).await?;
            let reason = b.get("delay_reason").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let (c2, oid, pid) = (ctx.clone(), order_id.to_string(), po_id.clone());
            let new_at = crate::db::iso(when);
            tokio::spawn(async move {
                if let Err(e) = mto_email(&c2, &oid, &pid, Mail::Delay { original, new_at, reason }).await {
                    tracing::warn!("[emails] zpoždění {oid}: {e}");
                }
            });
            Ok(Out::Ok(saved))
        }
        "confirm_specification" => {
            if stage != "specification_pending" {
                return Ok(not_allowed());
            }
            let when = match b.get("estimated_completion_at").filter(|v| crate::admin::merchant_orders::truthy(Some(v))) {
                Some(v) => {
                    let Some(d) = parse_when(v) else { return Ok(Out::Err(ApiError::Invalid("Termín dokončení není platné datum.".into()))) };
                    if d < start_of_today() {
                        return Ok(Out::Err(ApiError::Invalid("Termín dokončení nemůže být v minulosti.".into())));
                    }
                    Some(crate::db::iso(d))
                }
                None => None,
            };
            let mut ch = Obj::new();
            ch.insert("stage".into(), json!("confirmed"));
            big(&mut ch, "agreed_total", agreed);
            ch.insert("final_total_confirmed_at".into(), json!(now));
            ch.insert("specification_confirmed_at".into(), json!(now));
            ch.insert("estimated_completion_at".into(), when.map(Value::String).unwrap_or_else(|| po.get("estimated_completion_at").cloned().unwrap_or(Value::Null)));
            if b.contains_key("internal_note") {
                let note = b.get("internal_note").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
                ch.insert("internal_note".into(), json!(note));
            }
            let saved = save(ch).await?;
            crate::admin::write::merchant_orders::reconcile_stage_by(ctx, order_id, "working", by).await.map_err(ApiError::Other)?;
            let (c2, oid, pid) = (ctx.clone(), order_id.to_string(), po_id.clone());
            tokio::spawn(async move {
                if let Err(e) = mto_email(&c2, &oid, &pid, Mail::Confirmed).await {
                    tracing::warn!("[emails] potvrzení zadání {oid}: {e}");
                }
            });
            Ok(Out::Ok(saved))
        }
        "complete_production" => {
            if stage != "in_production" {
                return Ok(not_allowed());
            }
            let paid = paid_of(pool.clone(), po_id.clone()).await?;
            let total = agreed + tn(po.get("surcharge"));
            let fully = paid >= total - 0.005;
            let mut ch = Obj::new();
            ch.insert("stage".into(), json!(if fully { "ready_to_ship" } else { "awaiting_balance" }));
            ch.insert("production_completed_at".into(), json!(now));
            ch.insert("ready_to_ship_at".into(), if fully { json!(now) } else { Value::Null });
            let saved = save(ch).await?;
            let outstanding = round_money((total - paid).max(0.0));
            let (c2, oid, pid) = (ctx.clone(), order_id.to_string(), po_id.clone());
            tokio::spawn(async move {
                if let Err(e) = mto_email(&c2, &oid, &pid, Mail::Completed { fully, outstanding }).await {
                    tracing::warn!("[emails] dokončení zakázky {oid}: {e}");
                }
            });
            Ok(Out::Ok(saved))
        }
        // „Poslat připomínku“ — týž odkaz k doplacení, nový e-mail (klíč s časem kliknutí).
        "remind_balance" => {
            if !["specification_pending", "confirmed", "in_production", "awaiting_balance"].contains(&stage.as_str()) {
                return Ok(not_allowed());
            }
            let reqs: Vec<Obj> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null order by created_at, id").bind(&po_id).fetch_all(pool).await?.iter().map(crate::db::row_json).collect();
            let Some(open) = reqs.iter().find(|r| r.get("type").and_then(Value::as_str) == Some("balance") && ["pending", "sent"].contains(&r.get("status").and_then(Value::as_str).unwrap_or(""))).cloned() else {
                return Ok(Out::Err(ApiError::NotAllowed("Není o co připomínat — u zakázky není otevřená žádost o doplatek.".into())));
            };
            let mut ch = Obj::new();
            ch.insert("status".into(), json!("sent"));
            ch.insert("sent_at".into(), json!(now));
            ch.insert("notification_sent_at".into(), json!(now));
            let mut tx = pool.begin().await?;
            wdb::force_update(&mut tx, "production_payment_request", open.get("id").and_then(Value::as_str).unwrap_or(""), &ch).await?;
            tx.commit().await?;
            let (c2, oid, req, token) = (ctx.clone(), order_id.to_string(), open.clone(), now.clone());
            tokio::spawn(async move {
                if let Err(e) = balance_requested_email(&c2, &oid, &req, Some(&token)).await {
                    tracing::warn!("[emails] připomínka doplatku {oid}: {e}");
                }
            });
            Ok(Out::Raw(json!({ "reminded": true, "payment_url": open.get("payment_url").cloned().unwrap_or(Value::Null) })))
        }
        "start_production" => money::start_production(ctx, order_id, &po, by).await,
        "request_balance" => money::request_balance(ctx, order_id, &po, b, by).await,
        "settle_balance_offline" => money::settle_offline(ctx, order_id, &po, b, by).await,
        "send_agreed_price" => {
            // Doprava napřed: Potvrzení zakázky i text e-mailu berou způsob dopravy z objednávky.
            // Když výměna selže, cena se neposílá.
            if crate::admin::merchant_orders::truthy(b.get("shipping_option_id")) {
                let option = crate::body::js_string(b.get("shipping_option_id").unwrap_or(&Value::Null));
                if let Err(e) = shipping::apply_shipping_choice(ctx, order_id, &option).await {
                    return Ok(Out::Err(e));
                }
            }
            money::send_agreed_price(ctx, order_id, &po, b).await
        }
        "cancel" => cancel_commission(ctx, order_id, &po, by).await,
        _ => Ok(Out::Err(ApiError::Invalid("Neplatná akce zakázky.".into()))),
    }
}

/// Neplatné tělo → 400 `invalid_data` (krátká hláška).
fn invalid(m: &str) -> Response {
    ApiError::Invalid(m.into()).into_response()
}

/// Akce `cancel` — zrušení zakázky majitelkou (Z7): jen bez zbylých peněz na objednávce
/// (`assertNoMoneyLeft`), výrobní strana (`cancelProductionStage`, `seller`); objednávka
/// s další zakázkou nebo zbožím zůstává (zmizí jen otevřená kolekce doplatku zakázky),
/// jinak fáze Zrušeno, nativní zrušení objednávky a zbylé zachycené peníze do `refund_due`.
async fn cancel_commission(ctx: &crate::provoz::Ctx, order_id: &str, po: &Obj, by: Option<&str>) -> ApiResult<Out> {
    use crate::claims::money as cm;
    let pool = &ctx.db;
    let stage = po.get("stage").and_then(Value::as_str).unwrap_or("");
    if !["specification_pending", "confirmed", "in_production", "awaiting_balance"].contains(&stage) {
        return Ok(Out::Err(ApiError::NotAllowed("Tato akce není v aktuálním stavu zakázky dostupná.".into())));
    }
    if let Some(m) = cm::money_left_message(pool, order_id).await? {
        return Ok(Out::Err(ApiError::NotAllowed(m)));
    }
    let before = crate::store::orders::claims::order::load(pool, order_id).await?;
    let refunded = match &before {
        Some(o) => Some(cm::money_state(o, &cm::order_requests(pool, order_id).await?).refunded),
        None => None,
    };
    let po_id = po.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let phase = if crate::store::orders::claims::rules::to_date(po.get("production_start_notified_at")).is_some() { "after_production" } else { "before_production" };
    crate::claims::production::cancel_stage(pool, &po_id, Some(("seller", phase, refunded))).await?;
    let updated = sqlx::query("select * from production_order where id = $1").bind(&po_id).fetch_one(pool).await?;
    let updated = Value::Object(crate::db::row_json(&updated));

    let siblings: bool = sqlx::query_scalar("select exists(select 1 from production_order where order_id = $1 and id <> $2 and deleted_at is null and stage <> 'cancelled')")
        .bind(order_id)
        .bind(&po_id)
        .fetch_one(pool)
        .await?;
    let line_id = po.get("line_item_id").and_then(Value::as_str).filter(|s| !s.is_empty());
    let items: Vec<Value> = crate::store::orders::claims::order::load(pool, order_id).await?.and_then(|o| o.get("items").and_then(Value::as_array).cloned()).unwrap_or_default();
    let other_goods = items.iter().any(|i| {
        !crate::provoz::customer_email::is_service_line(i)
            && i.get("id").and_then(Value::as_str) != line_id
            && (line_id.is_some() || !crate::admin::merchant_orders::truthy(i.get("metadata").and_then(|m| m.get("made_to_order"))))
    });
    if siblings || other_goods {
        if let Some(pc) = crate::checkout::commission::open_balance_collection(pool, order_id, Some(&po_id)).await? {
            let tag: Option<String> = sqlx::query_scalar("select metadata->>'production_order_id' from payment_collection where id = $1").bind(&pc).fetch_one(pool).await?;
            if tag.as_deref() == Some(po_id.as_str()) {
                let _ = crate::claims::cancel_production::delete_collection(ctx, &pc).await;
            }
        }
        return Ok(Out::Raw(json!({
            "production_order": updated,
            "message": "Zakázka zrušena. Objednávka zůstává — má další položky; zakázkový řádek odeberte úpravou objednávky nebo v Reklamace a zrušení.",
        })));
    }

    crate::admin::write::merchant_orders::reconcile_stage_by(ctx, order_id, "cancelled", by).await.map_err(ApiError::Other)?;
    let state = std::sync::Arc::new(crate::AppState { cfg: ctx.cfg.clone(), db: ctx.db.clone(), http: ctx.http.clone(), keys: Default::default(), auth: Default::default() });
    // Už zrušená / nezrušitelná objednávka výrobní zrušení nevrací (`.catch(() => {})`).
    if let Ok(Some(done)) = crate::order_engine::fulfillment::cancel_order(ctx, order_id, None).await {
        crate::order_engine::events::emit_stock(&state, &[], &done.reservations_deleted);
        crate::order_engine::events::dispatch(&state, crate::order_engine::events::OrderEvent::OrderCanceled { order_id: order_id.to_string() }).await;
    }
    if let Some(o) = crate::store::orders::claims::order::load(pool, order_id).await? {
        let captured: f64 = cm::captured_payments(&o)
            .iter()
            .map(|p| {
                let refunded: f64 = p.get("refunds").and_then(Value::as_array).map(|a| a.iter().map(|r| tn(r.get("amount"))).sum()).unwrap_or(0.0);
                (tn(p.get("amount")) - refunded).max(0.0)
            })
            .sum();
        if captured > 0.0 {
            let due = json!({
                "amount": (captured * 100.0).round() / 100.0,
                "currency_code": o.get("currency_code").and_then(Value::as_str).filter(|c| !c.is_empty()).unwrap_or("czk"),
                "reason": "mto_cancelled",
                "created_at": crate::db::iso(chrono::Utc::now()),
            });
            sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('refund_due', $2::jsonb), updated_at = now() where id = $1"#)
                .bind(order_id)
                .bind(due)
                .execute(pool)
                .await?;
        }
    }
    Ok(Out::Ok(updated))
}

/// `onBalanceRequested` (`customer-emails`) — e-mail `payment-pending` s odkazem k doplacení
/// zakázky; s `reminder_token` jde jako nový e-mail (připomínka).
async fn balance_requested_email(ctx: &crate::provoz::Ctx, order_id: &str, request: &Obj, reminder: Option<&str>) -> anyhow::Result<()> {
    use crate::{checkout::captured, provoz::customer_email as ce};
    let Some((o, items, locale)) = captured::email_order(ctx, order_id).await? else { return Ok(()) };
    let po_id = request.get("production_order_id").and_then(Value::as_str);
    let production = captured::commission_for(ctx, order_id, po_id).await;
    let siblings: Vec<Obj> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null").bind(po_id.unwrap_or("")).fetch_all(&ctx.db).await?.iter().map(crate::db::row_json).collect();
    let deposit_paid: f64 = siblings.iter().filter(|r| r.get("type").and_then(Value::as_str) == Some("deposit") && r.get("status").and_then(Value::as_str) == Some("paid")).map(|r| tn(r.get("amount"))).sum();
    let currency = request.get("currency_code").and_then(Value::as_str).map(str::to_string);
    let money = |x: f64| ce::format_money(x, currency.as_deref(), locale);
    let meta = o.get("metadata").cloned().unwrap_or(Value::Null);
    let (title, image) = production.as_ref().map(|p| captured::commission_title_and_image(&items, p, locale)).unwrap_or((None, Value::Null));
    let mut data = captured::common(ctx, &o);
    data.insert("paymentAmount".into(), json!(money(tn(request.get("amount")))));
    data.insert("paymentMethod".into(), json!(if locale == "en" { "Card or bank transfer" } else { "Platební karta nebo převod" }));
    let link = request
        .get("payment_url")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| crate::checkout::confirmation::balance_payment_url(ctx, order_id, po_id, false))
        .or_else(|| data.get("orderLink").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    data.insert("paymentLink".into(), json!(link));
    data.insert(
        "estimatedConfirmationTime".into(),
        json!(if locale == "en" { "Payments are usually confirmed within a few minutes." } else { "Platba se obvykle potvrdí do několika minut." }),
    );
    data.insert("productTitle".into(), json!(title));
    data.insert("makingPhotoUrl".into(), image);
    data.insert("depositPaid".into(), if deposit_paid > 0.0 { json!(money(deposit_paid)) } else { Value::Null });
    data.insert("depositInvoiceUrl".into(), meta.get("idoklad_invoice_pdf_url").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null));
    data.insert("depositInvoiceNumber".into(), meta.get("idoklad_invoice_number").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null));
    let rid = request.get("id").and_then(Value::as_str).unwrap_or("");
    let key = match reminder {
        Some(t) => format!("paylink:{rid}:{t}"),
        None => format!("paylink:{rid}"),
    };
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "payment-pending".into(), to: o.get("email").and_then(Value::as_str).map(str::to_string), key, data, order_id: Some(order_id.to_string()), locale: Some(locale) }).await?;
    Ok(())
}

enum Mail {
    Confirmed,
    Surcharge { surcharge: f64, outstanding: f64, reason: Option<String>, token: String },
    Delay { original: Option<String>, new_at: String, reason: Option<String> },
    Completed { fully: bool, outstanding: f64 },
}

/// Subscriber `customer-emails` pro události zakázky (`onSpecificationConfirmed`,
/// `onSurchargeNotified`, `onDelayAnnounced`, `onProductionCompleted`).
async fn mto_email(ctx: &crate::provoz::Ctx, order_id: &str, po_id: &str, mail: Mail) -> anyhow::Result<()> {
    use crate::{checkout::captured, provoz::customer_email as ce};
    let Some((o, items, locale)) = captured::email_order(ctx, order_id).await? else { return Ok(()) };
    let production = captured::commission_for(ctx, order_id, Some(po_id)).await;
    let currency = o.get("currency_code").and_then(Value::as_str).map(str::to_string);
    let money = |x: f64| ce::format_money(x, currency.as_deref(), locale);
    let date = |iso: &str| chrono::DateTime::parse_from_rfc3339(iso).map(|d| crate::jobs::privacy::email_date(d.with_timezone(&chrono::Utc), locale)).unwrap_or_else(|_| "—".into());
    let (title, image) = production.as_ref().map(|p| captured::commission_title_and_image(&items, p, locale)).unwrap_or((None, Value::Null));
    let mut data = captured::common(ctx, &o);
    let mut attachments: Vec<Value> = vec![];
    let (template, key) = match &mail {
        Mail::Confirmed => {
            if let Some(p) = &production {
                let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null").bind(po_id).fetch_all(&ctx.db).await?.iter().map(|r| Value::Object(crate::db::row_json(r))).collect();
                let m = crate::admin::mto_read::commission_money_full(&Value::Object(p.clone()), &reqs);
                let total = m.0 + m.1;
                data.insert("totalPrice".into(), if total > 0.0 { json!(money(total)) } else { Value::Null });
                data.insert("depositPaid".into(), if m.2 > 0.0 { json!(money(m.2)) } else { Value::Null });
                data.insert("balanceDue".into(), if m.3 > 0.005 { json!(money(m.3)) } else { Value::Null });
                data.insert("estimatedCompletion".into(), p.get("estimated_completion_at").and_then(Value::as_str).map(|d| json!(date(d))).unwrap_or(Value::Null));
            }
            data.insert("productTitle".into(), json!(title));
            data.insert("productImageUrl".into(), image.clone());
            ("commission-confirmed", format!("spec-ok:{po_id}"))
        }
        Mail::Surcharge { surcharge, outstanding, reason, token } => {
            data.insert("productTitle".into(), json!(title));
            data.insert("surchargeAmount".into(), json!(money(*surcharge)));
            data.insert("newBalance".into(), json!(money(*outstanding)));
            if let Some(r) = reason {
                data.insert("reason".into(), json!(r));
            }
            ("surcharge-confirmed", format!("surcharge:{po_id}:{token}"))
        }
        Mail::Delay { original, new_at, reason } => {
            data.insert("isCommission".into(), json!(true));
            if let Some(t) = &title {
                data.insert("delayedItems".into(), json!([t]));
            }
            if let Some(o) = original {
                data.insert("originalDeliveryDate".into(), json!(date(o)));
            }
            data.insert("newDeliveryDate".into(), json!(date(new_at)));
            if let Some(r) = reason {
                data.insert("delayReason".into(), json!(r));
            }
            ("order-delayed", format!("delay:{po_id}:{}", &new_at[..10]))
        }
        Mail::Completed { fully, outstanding } => {
            match crate::checkout::documents::build_commission_confirmation(ctx, order_id, po_id).await {
                Ok(b) => attachments.push(b.attachment.json()),
                Err(e) => tracing::warn!("[zakázka hotová] Závěrečné potvrzení k objednávce {order_id} se nepodařilo vyrobit: {e} — e-mail jde bez něj."),
            }
            data.insert("contractAttached".into(), json!(!attachments.is_empty()));
            data.insert("fullyPaid".into(), json!(fully));
            data.insert("balanceDue".into(), if !fully && *outstanding > 0.0 { json!(money(*outstanding)) } else { Value::Null });
            data.insert("productTitle".into(), json!(title));
            data.insert("makingPhotoUrl".into(), image.clone());
            ("commission-completed", format!("mto-done:{po_id}"))
        }
    };
    if !attachments.is_empty() {
        data.insert("__attachments".into(), Value::Array(attachments));
    }
    ce::send_customer_email(ctx, ce::CustomerEmail { template: template.into(), to: o.get("email").and_then(Value::as_str).map(str::to_string), key, data, order_id: Some(order_id.to_string()), locale: Some(locale) }).await?;
    Ok(())
}

// ── nový zápis výroby (admin díl 5) ─────────────────────────────────────────────

pub fn note_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/made-to-order/orders/{id}/notes", axum::routing::post(add_note))
}

/// `serialize(note)` z `made-to-order/orders/:id/notes`.
pub(crate) fn note_json(n: &Obj) -> Value {
    let images = match n.get("images") {
        Some(Value::Array(a)) => Value::Array(a.clone()),
        _ => match n.get("image_url").filter(|v| crate::admin::merchant_orders::truthy(Some(v))) {
            Some(u) => json!([u]),
            None => json!([]),
        },
    };
    json!({
        "id": n.get("id"),
        "production_order_id": n.get("production_order_id").cloned().unwrap_or(Value::Null),
        "text": n.get("text"),
        "image_url": n.get("image_url"),
        "images": images,
        "visible_to_customer": crate::admin::merchant_orders::truthy(n.get("visible_to_customer")),
        "author": if n.get("created_by").and_then(Value::as_str) == Some("customer") { "customer" } else { "atelier" },
        "created_at": n.get("created_at"),
    })
}

/// `POST /admin/made-to-order/orders/:id/notes` — zápis dílny (text / fotka), viditelný
/// zákazníkovi → e-mail `commission-message`.
async fn add_note(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, auth: Option<axum::Extension<crate::auth::context::AuthContext>>, req: axum::extract::Request) -> Response {
    let raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let text_ok = match b.get("text") {
        None => true,
        Some(Value::String(s)) => s.encode_utf16().count() <= 2000,
        _ => false,
    };
    let img_ok = match b.get("image_url") {
        None => true,
        Some(Value::String(s)) => url::Url::parse(s).is_ok(),
        _ => false,
    };
    let vis_ok = matches!(b.get("visible_to_customer"), None | Some(Value::Bool(_)));
    let po_ok = matches!(b.get("production_order_id"), None | Some(Value::Null) | Some(Value::String(_)));
    let text = b.get("text").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();
    let image = b.get("image_url").and_then(Value::as_str).map(str::to_string);
    if !(text_ok && img_ok && vis_ok && po_ok) {
        return invalid("Neplatný zápis.");
    }
    if text.is_empty() && image.is_none() {
        return invalid("Zápis potřebuje text nebo fotku.");
    }
    let visible = b.get("visible_to_customer") == Some(&Value::Bool(true));
    let by = auth.map(|axum::Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
    let r: ApiResult<Result<(Obj, Obj), ApiError>> = async {
        let pool = &state.db;
        let mut list: Vec<Obj> = sqlx::query("select * from production_order where order_id = $1 and deleted_at is null").bind(&order_id).fetch_all(pool).await?.iter().map(crate::db::row_json).collect();
        let ms = |o: &Obj| o.get("created_at").and_then(Value::as_str).and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()).unwrap_or(0);
        list.sort_by(|a, c| ms(a).cmp(&ms(c)).then_with(|| a.get("id").and_then(Value::as_str).unwrap_or("").cmp(c.get("id").and_then(Value::as_str).unwrap_or(""))));
        let wanted = b.get("production_order_id").and_then(Value::as_str).filter(|s| !s.is_empty());
        let po = match (list.len(), wanted) {
            (0, _) => return Ok(Err(ApiError::NotFound("K této objednávce žádná zakázka neexistuje.".into()))),
            (_, Some(w)) => match list.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(w)) {
                Some(p) => p.clone(),
                None => return Ok(Err(ApiError::NotFound("Zakázka k této objednávce nebyla nalezena.".into()))),
            },
            (1, None) => list[0].clone(),
            _ => return Ok(Err(ApiError::Invalid("Objednávka má víc zakázek — uveďte production_order_id.".into()))),
        };
        let id = crate::ids::ulid();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("order_id".into(), json!(order_id));
        row.insert("production_order_id".into(), po.get("id").cloned().unwrap_or(Value::Null));
        row.insert("text".into(), if text.is_empty() { Value::Null } else { json!(text) });
        row.insert("images".into(), image.as_ref().map(|u| json!([u])).unwrap_or(Value::Null));
        row.insert("image_url".into(), json!(image));
        row.insert("visible_to_customer".into(), json!(visible));
        row.insert("created_by".into(), json!(by));
        let mut tx = pool.begin().await?;
        wdb::insert(&mut tx, "production_note", &row).await?;
        let saved = wdb::get(&mut tx, "production_note", &id).await?.unwrap_or_default();
        tx.commit().await?;
        Ok(Ok((saved, po)))
    }
    .await;
    let (note, po) = match r {
        Ok(Ok(x)) => x,
        Ok(Err(e)) | Err(e) => return e.into_response(),
    };
    if visible {
        let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
        if let Err(e) = note_email(&ctx, &order_id, &po, note.get("id").and_then(Value::as_str).unwrap_or(""), &text, image.as_deref().unwrap_or("")).await {
            tracing::warn!("[zakázka] zpráva zákazníkovi {order_id}: {e}");
        }
    }
    (axum::http::StatusCode::CREATED, Json(json!({ "note": note_json(&note) }))).into_response()
}

async fn note_email(ctx: &crate::provoz::Ctx, order_id: &str, po: &Obj, note_id: &str, text: &str, photo: &str) -> anyhow::Result<()> {
    use crate::{checkout::captured, provoz::customer_email as ce};
    let Some((o, items, locale)) = captured::email_order(ctx, order_id).await? else { return Ok(()) };
    let Some(email) = o.get("email").and_then(Value::as_str).filter(|e| !e.is_empty()).map(str::to_string) else { return Ok(()) };
    let mut data = captured::common(ctx, &o);
    let title = if locale == "cs" {
        po.get("line_title").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null)
    } else {
        json!(captured::commission_title_and_image(&items, po, locale).0)
    };
    data.insert("productTitle".into(), title);
    data.insert("message".into(), json!(text));
    data.insert("photoUrl".into(), json!(photo));
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "commission-message".into(), to: Some(email), key: format!("commission-msg:{note_id}"), data, order_id: Some(order_id.to_string()), locale: Some(locale) }).await?;
    Ok(())
}

// ── výrobní profil výrobku (admin díl 5) ────────────────────────────────────────

pub fn profile_routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/made-to-order/products/{id}", axum::routing::patch(profile_patch).delete(profile_delete))
}

/// `mirrorMadeToOrderFlag` — příznak v metadatech výrobku (bez události, jen modul).
async fn mirror_flag(state: &AppState, product_id: &str, on: bool) -> ApiResult<()> {
    let exists: bool = sqlx::query_scalar("select exists(select 1 from product where id = $1 and deleted_at is null)").bind(product_id).fetch_one(&state.db).await?;
    if !exists {
        return Ok(());
    }
    let mut upd = Obj::new();
    upd.insert("metadata".into(), if on { json!({ "made_to_order": true }) } else { json!({ "made_to_order": "", "made_to_order_prompt": "" }) });
    super::products::update_product(state, product_id, &upd).await?;
    Ok(())
}

async fn profile_response(state: &Arc<AppState>, product_id: &str, profile: Option<Value>) -> Response {
    let r = crate::admin::mto_read::product(State(state.clone()), Path(product_id.to_string()), axum::extract::Request::new(axum::body::Body::empty())).await;
    let (parts, body) = r.into_parts();
    let bytes = axum::body::to_bytes(body, 64 * 1024 * 1024).await.unwrap_or_default();
    let Ok(mut v) = serde_json::from_slice::<Value>(&bytes) else { return axum::response::Response::from_parts(parts, axum::body::Body::from(bytes)) };
    if let (Some(p), Some(prod)) = (profile, v.get_mut("product")) {
        prod["profile"] = p;
    }
    Json(v).into_response()
}

async fn profile_patch(State(state): State<Arc<AppState>>, Path(product_id): Path<String>, req: axum::extract::Request) -> Response {
    let raw = raw(req).await;
    let Some(b) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let int0 = |k: &str| match b.get(k) {
        None => Some(None),
        Some(Value::Number(n)) if n.as_f64().is_some_and(|f| f.fract() == 0.0 && f >= 0.0) => Some(n.as_i64()),
        _ => None,
    };
    let bool_ok = ["enabled", "specification_required", "contact_customer_after_order", "allow_final_price_adjustment", "allow_full_prepayment"].iter().all(|k| matches!(b.get(*k), None | Some(Value::Bool(_))));
    let prompt_ok = matches!(b.get("specification_prompt"), None | Some(Value::Null) | Some(Value::String(_)));
    let deposit = match b.get("default_deposit_percentage") {
        None => Some(None),
        Some(Value::Number(n)) if n.as_f64().is_some_and(|f| (1.0..=50.0).contains(&f)) => Some(Some(n.clone())),
        _ => None,
    };
    let (Some(min), Some(max), Some(deposit)) = (int0("production_time_min_days"), int0("production_time_max_days"), deposit) else { return invalid("Neplatný výrobní profil.") };
    if min.is_some_and(|a| max.is_some_and(|b| a > b)) || !bool_ok || !prompt_ok {
        return invalid("Neplatný výrobní profil.");
    }
    let variants: Option<Vec<Obj>> = match b.get("variants") {
        None => None,
        Some(Value::Array(a)) => {
            let ok = a.iter().all(|v| {
                v.get("variant_id").and_then(Value::as_str).is_some()
                    && match v.get("deposit_percentage_override") {
                        None | Some(Value::Null) => true,
                        Some(x) => x.as_f64().is_some_and(|f| (1.0..=50.0).contains(&f)),
                    }
                    && ["production_time_min_days_override", "production_time_max_days_override"].iter().all(|k| matches!(v.get(*k), None | Some(Value::Null) | Some(Value::Number(_))))
            });
            if !ok {
                return invalid("Neplatný výrobní profil.");
            }
            Some(a.iter().filter_map(|v| v.as_object().cloned()).collect())
        }
        Some(_) => return invalid("Neplatný výrobní profil."),
    };
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let mut tx = pool.begin().await?;
        let existing = wdb::rows(&mut tx, "select * from product_production_profile where product_id = $1[1] and deleted_at is null order by id limit 1", &[product_id.clone()]).await?.into_iter().next();
        let saved = existing.clone().unwrap_or_default();
        let keep = |k: &str, d: Value| -> Value { b.get(k).filter(|v| !v.is_null()).cloned().or_else(|| saved.get(k).filter(|v| !v.is_null()).cloned()).unwrap_or(d) };
        let mut p = Obj::new();
        p.insert("enabled".into(), b.get("enabled").filter(|v| !v.is_null()).cloned().unwrap_or(json!(true)));
        p.insert("specification_required".into(), keep("specification_required", json!(true)));
        p.insert(
            "specification_prompt".into(),
            match b.get("specification_prompt") {
                None => saved.get("specification_prompt").cloned().unwrap_or(Value::Null),
                Some(v) => v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or(Value::Null),
            },
        );
        p.insert("production_time_min_days".into(), keep("production_time_min_days", json!(14)));
        p.insert("production_time_max_days".into(), keep("production_time_max_days", json!(42)));
        p.insert("default_deposit_percentage".into(), keep("default_deposit_percentage", json!(25)));
        p.insert("contact_customer_after_order".into(), keep("contact_customer_after_order", json!(true)));
        p.insert("allow_final_price_adjustment".into(), keep("allow_final_price_adjustment", json!(true)));
        p.insert("allow_full_prepayment".into(), keep("allow_full_prepayment", json!(true)));
        let _ = deposit;
        let enabled = p["enabled"] == Value::Bool(true);
        let pid = match &existing {
            Some(cur) => {
                wdb::update(&mut tx, "product_production_profile", cur, &p).await?;
                cur.get("id").and_then(Value::as_str).unwrap_or("").to_string()
            }
            None => {
                let id = crate::ids::ulid();
                let mut row = p.clone();
                row.insert("id".into(), json!(id));
                row.insert("product_id".into(), json!(product_id));
                wdb::insert(&mut tx, "product_production_profile", &row).await?;
                id
            }
        };
        for v in variants.iter().flatten() {
            let vid = v.get("variant_id").and_then(Value::as_str).unwrap_or("").to_string();
            let mut payload = Obj::new();
            for k in ["deposit_percentage_override", "production_time_min_days_override", "production_time_max_days_override"] {
                payload.insert(k.into(), v.get(k).cloned().unwrap_or(Value::Null));
            }
            match wdb::rows(&mut tx, "select * from variant_production_profile where variant_id = $1[1] and deleted_at is null order by id limit 1", &[vid.clone()]).await?.into_iter().next() {
                Some(cur) => {
                    wdb::update(&mut tx, "variant_production_profile", &cur, &payload).await?;
                }
                None => {
                    payload.insert("id".into(), json!(crate::ids::ulid()));
                    payload.insert("variant_id".into(), json!(vid));
                    wdb::insert(&mut tx, "variant_production_profile", &payload).await?;
                }
            }
        }
        let profile = wdb::get(&mut tx, "product_production_profile", &pid).await?.map(Value::Object).unwrap_or(Value::Null);
        tx.commit().await?;
        mirror_flag(&state, &product_id, enabled).await?;
        Ok(profile)
    }
    .await;
    match r {
        Ok(profile) => profile_response(&state, &product_id, Some(profile)).await,
        Err(e) => e.into_response(),
    }
}

async fn profile_delete(State(state): State<Arc<AppState>>, Path(product_id): Path<String>) -> Response {
    let r: ApiResult<bool> = async {
        let id: Option<String> = sqlx::query_scalar("select id from product_production_profile where product_id = $1 and deleted_at is null order by id limit 1").bind(&product_id).fetch_optional(&state.db).await?;
        if let Some(id) = &id {
            sqlx::query("delete from product_production_profile where id = $1").bind(id).execute(&state.db).await?;
        }
        mirror_flag(&state, &product_id, false).await?;
        Ok(id.is_some())
    }
    .await;
    match r {
        Ok(d) => Json(json!({ "id": product_id, "deleted": d })).into_response(),
        Err(e) => e.into_response(),
    }
}
