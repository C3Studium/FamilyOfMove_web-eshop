//! Zakázky v modulu „Reklamace a zrušení“: blok zakázky (`lib/claims/production.ts`),
//! plán zrušení (`made-to-order/cancellation.ts`), náhled zrušení pro zákazníka
//! (`GET /store/made-to-order/:id/cancellation`) a zrušení zakázky zákazníkem / po
//! nezaplaceném doplatku (`made-to-order/customer-cancel.ts` → `cancelProductionForClaim`).
//!
//! Zrušení zakázky jde přes `cancel_production::cancel_for_claim`: čistá zakázka objednávku
//! zruší (nebo se ponechanou zálohou dokončí), u objednávky s dalším zbožím se řádek zakázky
//! odebere nativní úpravou objednávky. (`Err(Unsupported)` zůstává pro volající mimo modul,
//! Rust ho od `rs/leftovers` nevrací vůbec.)

use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};

use super::{
    admin::{self as adm, fmt, text},
    money::order_requests,
    refund, request,
};
use crate::{
    error::{ApiError, ApiResult},
    provoz::{
        customer_email::{self as ce, to_number},
        notify::{notify_merchant, Audience, MerchantNotification},
        Ctx,
    },
    store::orders::claims::rules::{goods_shipped, is_mto_item, prague_datetime, round2, s, to_date, MONEY_EPSILON},
};

type Obj = Map<String, Value>;

pub const COMMISSION_CANCEL_DECISION_NOTE: &str = "Automaticky — zrušení zakázky zákazníkem (OP, čl. Výroba na zakázku)";
pub const UNPAID_BALANCE_DECISION_NOTE: &str = "Automaticky — doplatek nezaplacen 30 dnů po výzvě a připomenutí (OP, čl. Výroba na zakázku)";
const REASON_CUSTOMER: &str = "Zrušení zakázky zákazníkem (obchodní podmínky, čl. Výroba na zakázku).";
const REASON_UNPAID: &str = "Doplatek nezaplacen do 30 dnů od výzvy ani po připomenutí — zakázka zrušena podle obchodních podmínek (čl. Výroba na zakázku, zrušení po zahájení výroby).";

fn n(v: &Value, k: &str) -> f64 {
    to_number(v.get(k))
}

fn iso_of(v: Option<&Value>) -> Value {
    to_date(v).map(|t| json!(crate::db::iso(t))).unwrap_or(Value::Null)
}

/// `contractDepositAmountOf`.
fn contract_deposit(po: &Value) -> f64 {
    if po.get("deposit_amount").is_some_and(|v| !v.is_null()) {
        return round2(n(po, "deposit_amount")).max(0.0);
    }
    let total = to_number(po.get("original_total").filter(|v| !v.is_null()).or(po.get("agreed_total")));
    let p = n(po, "deposit_percentage");
    let pct = (if p > 0.0 { p } else { 30.0 }).clamp(1.0, 50.0);
    round2(total * pct / 100.0).max(0.0)
}

/// Zakázka s platebními požadavky a blokem (`LoadedClaimProduction`).
#[derive(Clone)]
pub struct Loaded {
    pub po: Value,
    pub requests: Vec<Value>,
    pub block: Value,
}

/// `productionBlockOf`.
pub fn block_of(po: &Value, requests: &[Value]) -> Value {
    let paid = |t: &str| round2(requests.iter().filter(|r| s(r, "type") == Some(t) && s(r, "status") == Some("paid")).map(|r| n(r, "amount")).sum());
    let mut balance: Vec<&Value> = requests.iter().filter(|r| s(r, "type") == Some("balance")).collect();
    balance.sort_by_key(|r| std::cmp::Reverse(to_date(r.get("created_at")).map(|t| t.timestamp_millis()).unwrap_or(0)));
    let pom = po.as_object().cloned().unwrap_or_default();
    let rq: Vec<Obj> = requests.iter().filter_map(|r| r.as_object().cloned()).collect();
    json!({
        "id": po["id"],
        "stage": s(po, "stage").unwrap_or(""),
        "agreed_total": round2(to_number(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total")))),
        "surcharge": round2(n(po, "surcharge")),
        "deposit_paid": paid("deposit"),
        "balance_paid": paid("balance"),
        "outstanding": crate::store::orders::custom::outstanding_for(&pom, &rq),
        "deposit_contract": contract_deposit(po),
        "deposit_percentage": round2(n(po, "deposit_percentage")),
        "production_start_notified_at": iso_of(po.get("production_start_notified_at")),
        "deposit_refunded": round2(n(po, "deposit_refunded").max(0.0)),
        "deposit_refunded_at": iso_of(po.get("deposit_refunded_at")),
        "cancelled_at": iso_of(po.get("cancelled_at")),
        "cancelled_by": po.get("cancelled_by").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "cancellation_phase": po.get("cancellation_phase").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "cancellation_refund_amount": match po.get("cancellation_refund_amount") { None | Some(Value::Null) => Value::Null, v => crate::db::num_json(round2(to_number(v))) },
        "balance_request_status": balance.first().and_then(|r| r.get("status")).cloned().unwrap_or(Value::Null),
    })
}

fn num(b: &Value, k: &str) -> f64 {
    to_number(b.get(k))
}

/// `commissionPaidRemaining`.
pub fn paid_remaining(b: &Value) -> f64 {
    round2(num(b, "deposit_paid") + num(b, "balance_paid") - num(b, "deposit_refunded")).max(0.0)
}

/// `depositRefundable`.
pub fn deposit_refundable(b: &Value) -> f64 {
    round2(num(b, "deposit_paid") - num(b, "deposit_refunded")).max(0.0)
}

/// `loadClaimProductions`.
pub async fn load_all(db: &sqlx::PgPool, order_id: &str) -> ApiResult<Vec<Loaded>> {
    let pos = crate::store::orders::custom::commissions_of(db, order_id).await?;
    let ids: Vec<String> = pos.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(String::from)).collect();
    let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = any($1) and deleted_at is null order by created_at, id")
        .bind(&ids)
        .fetch_all(db)
        .await?
        .iter()
        .map(|r| Value::Object(crate::db::row_json(r)))
        .collect();
    Ok(pos
        .into_iter()
        .map(|p| {
            let po = Value::Object(p);
            let requests: Vec<Value> = reqs.iter().filter(|r| s(r, "production_order_id") == s(&po, "id")).cloned().collect();
            let block = block_of(&po, &requests);
            Loaded { po, requests, block }
        })
        .collect())
}

/// `loadClaimProduction` + `requireSingleCommission(what)`; `Ok(None)` = bez zakázky.
pub async fn load_single(db: &sqlx::PgPool, order_id: &str, wanted: Option<&str>, what: &str) -> ApiResult<Option<Loaded>> {
    let all = load_all(db, order_id).await?;
    if all.is_empty() {
        return Ok(None);
    }
    if let Some(w) = wanted {
        return all.into_iter().find(|l| s(&l.po, "id") == Some(w)).map(Some).ok_or_else(|| ApiError::NotFound("Zakázka k této objednávce nebyla nalezena.".into()));
    }
    if all.len() == 1 {
        return Ok(all.into_iter().next());
    }
    Err(ApiError::Invalid(format!("Objednávka má víc zakázek — pro {what} uveďte production_order_id.")))
}

/// `cancellationEligibility`.
pub fn eligibility(stage: &str, shipped: bool) -> (bool, Option<&'static str>) {
    match stage {
        "cancelled" => (false, Some("Zakázka je už zrušená.")),
        "completed" | "ready_to_ship" => (false, Some("Zakázka je hotová a zaplacená — zrušit ji už nejde. Má-li vadu, můžete ji reklamovat.")),
        _ if shipped => (false, Some("Zásilka už odešla — zakázku nejde zrušit. Má-li vadu, můžete ji reklamovat.")),
        _ => (true, None),
    }
}

pub struct Plan {
    pub phase: &'static str,
    pub refund_amount: f64,
    pub deposit_kept: f64,
}

/// `cancellationPlan` (zákazník).
pub fn plan(started: Option<DateTime<Utc>>, paid: f64, contract: f64) -> Plan {
    let paid = round2(paid).max(0.0);
    let contract = round2(contract).max(0.0);
    if started.is_none() {
        return Plan { phase: "before_production", refund_amount: paid, deposit_kept: 0.0 };
    }
    Plan { phase: "after_production", refund_amount: round2(paid - contract).max(0.0), deposit_kept: round2(paid.min(contract)) }
}

/// Zboží objednávky mimo tuto zakázku (`otherGoods`).
fn other_goods(order: &Value, po: &Value) -> usize {
    let items = order.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let goods: Vec<&Value> = items.iter().filter(|i| !ce::is_service_line(i)).collect();
    match s(po, "line_item_id").filter(|x| !x.is_empty()) {
        Some(l) => goods.iter().filter(|i| s(i, "id") != Some(l)).count(),
        None => goods.iter().filter(|i| !is_mto_item(Some(i))).count(),
    }
}

/// `commissionLineOf`.
fn line_of<'a>(order: &'a Value, po: &Value) -> Option<&'a Value> {
    let items = order.get("items").and_then(Value::as_array)?;
    let goods: Vec<&Value> = items.iter().filter(|i| !ce::is_service_line(i)).collect();
    match s(po, "line_item_id").filter(|x| !x.is_empty()) {
        Some(l) => goods.into_iter().find(|i| s(i, "id") == Some(l)),
        None => goods.iter().find(|i| crate::store::orders::claims::rules::truthy(i.get("metadata").and_then(|m| m.get("made_to_order")))).copied().or(goods.first().copied()),
    }
}

/// `commissionTitleOf`.
fn title_of(order: &Value, po: &Value) -> Option<String> {
    text(po, "line_title").or_else(|| line_of(order, po).and_then(|i| text(i, "product_title").or_else(|| text(i, "title"))))
}

/// Zaplaceno za tuto zakázku (`commissionRefundablePaid`).
fn refundable_paid(l: &Loaded, last_item: bool) -> f64 {
    let rem = paid_remaining(&l.block);
    if last_item {
        return rem.max(0.0);
    }
    let money = crate::admin::mto_read::commission_money(&l.po, &l.requests);
    let extras_paid = round2(to_number(money.get("extras_total")) - to_number(money.get("extras_outstanding"))).max(0.0);
    round2(rem - extras_paid).max(0.0)
}

/// `GET /store/made-to-order/:id/cancellation` — tělo náhledu (přístup ověřil volající).
pub async fn preview(ctx: &Ctx, order_id: &str, wanted: Option<&str>) -> ApiResult<Value> {
    let Some(l) = load_single(&ctx.db, order_id, wanted, "náhled zrušení zakázky").await? else {
        return Ok(json!({ "is_commission": false, "can_cancel": false, "blocked_reason": "K této objednávce není zakázková výroba." }));
    };
    let Some(m) = refund::load(ctx, order_id).await? else { return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())) };
    let order = &m.order;
    let (can, blocked) = eligibility(s(&l.block, "stage").unwrap_or(""), goods_shipped(order));
    let last = other_goods(order, &l.po) == 0;
    let money = crate::admin::mto_read::commission_money(&l.po, &l.requests);
    let paid = refundable_paid(&l, last);
    let p = plan(to_date(l.block.get("production_start_notified_at")), paid, num(&l.block, "deposit_contract"));
    let line = line_of(order, &l.po);
    Ok(json!({
        "is_commission": true,
        "production_order_id": l.po["id"],
        "line_item_id": l.po.get("line_item_id").cloned().unwrap_or(Value::Null),
        "title": title_of(order, &l.po),
        "variant_title": line.and_then(|i| i.get("variant_title")).cloned().unwrap_or(Value::Null),
        "can_cancel": can,
        "blocked_reason": blocked,
        "phase": p.phase,
        "production_start_notified_at": l.block["production_start_notified_at"],
        "stage": l.block["stage"],
        "currency_code": s(order, "currency_code").or(s(&l.po, "currency_code")).unwrap_or("czk"),
        "item_total": money.get("item_total").cloned().unwrap_or(json!(0)),
        "paid_total": crate::db::num_json(paid),
        "deposit_amount": l.block["deposit_contract"],
        "deposit_percentage": l.block["deposit_percentage"],
        "refund_amount": crate::db::num_json(p.refund_amount),
        "deposit_kept": crate::db::num_json(p.deposit_kept),
        "last_item_in_order": last,
        "cancelled_by": l.block["cancelled_by"],
        "cancellation_phase": l.block["cancellation_phase"],
        "cancellation_refund_amount": l.block["cancellation_refund_amount"],
        "cancelled_at": l.block["cancelled_at"],
    }))
}

/// Výsledek zrušení zakázky (`CustomerCancelResult`).
pub struct CancelResult {
    pub production_order_id: String,
    pub title: Option<String>,
    pub phase: &'static str,
    pub paid_total: f64,
    pub refund_amount: f64,
    pub deposit_kept: f64,
    pub deposit_amount: f64,
    pub deposit_percentage: f64,
    pub currency_code: String,
    pub request_id: String,
    pub protocol_url: Option<String>,
    pub refund_method: Option<String>,
    pub order_cancelled: bool,
    pub items_removed: u32,
}

/// Chyba zrušení. `Unsupported` dnes nic nevrací (volající ho ještě rozlišují).
pub enum CancelError {
    #[allow(dead_code)]
    Unsupported,
    Api(ApiError),
}

impl From<ApiError> for CancelError {
    fn from(e: ApiError) -> Self {
        CancelError::Api(e)
    }
}

/// `MedusaError.CONFLICT` → 409; obsluha chyb Medusy text hlášky nahradí obecným.
fn conflict(_m: &str) -> ApiError {
    ApiError::Json(
        axum::http::StatusCode::CONFLICT,
        json!({ "code": "invalid_state_error", "type": "conflict", "message": "The request conflicted with another request. You may retry the request with the provided Idempotency-Key." }),
    )
}

/// `cancelCommissionByCustomer` (`trigger` = `customer` | `unpaid_balance`).
pub async fn cancel_by_customer(state: &std::sync::Arc<crate::AppState>, order_id: &str, wanted: Option<&str>, reason: Option<&str>, trigger: &str) -> Result<CancelResult, CancelError> {
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let now = Utc::now();
    let Some(l) = load_single(&ctx.db, order_id, wanted, "zrušení zakázky").await? else {
        return Err(ApiError::NotFound("K této objednávce není zakázková výroba — není co rušit.".into()).into());
    };
    let Some(m) = refund::load(&ctx, order_id).await? else { return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()).into()) };
    let order = m.order.clone();
    let stage = s(&l.block, "stage").unwrap_or("").to_string();
    let (can, blocked) = eligibility(&stage, goods_shipped(&order));
    if !can {
        let msg = blocked.unwrap_or("Zakázku teď zrušit nejde.");
        return Err(if stage == "cancelled" { conflict(msg) } else { ApiError::NotAllowed(msg.into()) }.into());
    }
    let line_id = s(&l.po, "line_item_id").filter(|x| !x.is_empty()).map(String::from);
    let existing = order_requests(&ctx.db, order_id).await?;
    let open = existing.iter().any(|r| {
        s(r, "kind") == Some("zruseni_zakazky")
            && !matches!(s(r, "status"), Some("rejected" | "cancelled"))
            && match (r.get("line_items").and_then(Value::as_array).filter(|a| !a.is_empty()), &line_id) {
                (Some(lines), Some(lid)) => lines.iter().any(|x| s(x, "line_item_id") == Some(lid.as_str())),
                _ => true,
            }
    });
    if open {
        return Err(conflict("Žádost o zrušení zakázky už evidujeme — ozveme se vám, jakmile bude vyřízená.").into());
    }
    let last_item = other_goods(&order, &l.po) == 0;
    let currency = s(&order, "currency_code").or(s(&l.po, "currency_code")).unwrap_or("czk").to_string();
    let display = crate::body::js_string(order.get("display_id").unwrap_or(&Value::Null));
    let money = crate::admin::mto_read::commission_money(&l.po, &l.requests);
    let paid = refundable_paid(&l, last_item);
    let started = to_date(l.block.get("production_start_notified_at"));
    let p = plan(started, paid, num(&l.block, "deposit_contract"));
    let after = p.phase == "after_production";
    let decision = if trigger == "unpaid_balance" { UNPAID_BALANCE_DECISION_NOTE } else { COMMISSION_CANCEL_DECISION_NOTE };
    let reason_text = if trigger == "unpaid_balance" { REASON_UNPAID.to_string() } else { reason.map(str::trim).filter(|r| !r.is_empty()).map(String::from).unwrap_or_else(|| REASON_CUSTOMER.into()) };
    let phase_note = if after {
        format!("zrušení po zahájení výroby (e-mail Z3 {}) — záloha {} se nevrací, nad zálohu vráceno {}", prague_datetime(started), fmt(p.deposit_kept, &currency), fmt(p.refund_amount, &currency))
    } else {
        format!("zrušení před zahájením výroby — vráceno vše ({})", fmt(p.refund_amount, &currency))
    };
    // `protocolNumberFor("zruseni_zakazky", č., teď, nextProtocolSequence)`.
    let year = chrono::Datelike::year(&now);
    let seq = existing.iter().filter(|r| to_date(r.get("created_at")).is_some_and(|t| chrono::Datelike::year(&t) == year)).count() + 1;
    let number = format!("ZAK-{year}-{display}{}", if seq > 1 { format!("-{seq}") } else { String::new() });
    let title = title_of(&order, &l.po);
    let own = line_of(&order, &l.po);
    let line_items = line_id.as_ref().map(|lid| {
        json!([{
            "line_item_id": lid,
            "title": title,
            "variant_title": own.and_then(|i| i.get("variant_title")).cloned().unwrap_or(Value::Null),
            "thumbnail": own.and_then(|i| i.get("thumbnail")).cloned().unwrap_or(Value::Null),
            "quantity": crate::db::num_json(if n(&l.po, "line_quantity") != 0.0 { n(&l.po, "line_quantity") } else { 1.0 }),
            "total": money.get("item_total").cloned().unwrap_or(json!(0)),
            "currency_code": currency,
        }])
    });
    let request_id = crate::ids::ulid();
    let customer_name = crate::store::orders::claims::order_customer_name(&order).filter(|n| n != "Vážený zákazníku");
    sqlx::query(
        r#"insert into return_request (id, order_id, order_display_id, email, customer_name, kind, line_items, resolve_by, submitted_at, channel, reason, status, resolution,
                                       decision_note, decided_at, protocol_number, created_at, updated_at)
           values ($1, $2, $3, $4, $5, 'zruseni_zakazky', $6, $7, $8, 'online', $9, 'approved', 'refund', $10, $8, $11, $8, $8)"#,
    )
    .bind(&request_id)
    .bind(order_id)
    .bind(&display)
    .bind(s(&order, "email").unwrap_or(""))
    .bind(&customer_name)
    .bind(&line_items)
    .bind(now + Duration::days(14))
    .bind(now)
    .bind(&reason_text)
    .bind(decision)
    .bind(&number)
    .execute(&ctx.db)
    .await
    .map_err(ApiError::Db)?;

    let mut refund_method: Option<String> = None;
    if p.refund_amount > MONEY_EPSILON {
        let body = refund::Body { scope: Some(Some("all".into())), amount: Some(p.refund_amount), skip_goods_check: true, note: Some(phase_note.clone()), ..Default::default() };
        match refund::refund_claim(&ctx, &request_id, &body, refund::Opts { send_email: false }).await {
            Ok(v) => refund_method = s(&v, "method").map(String::from),
            Err(e) => {
                let detail = match &e {
                    ApiError::Json(_, v) => s(v, "message").unwrap_or("").to_string(),
                    other => other.to_string(),
                };
                tracing::warn!("[zakázka] Refund při zrušení zakázky {} (objednávka {order_id}) selhal: {detail}", s(&l.po, "id").unwrap_or(""));
                let mut pt = Map::new();
                pt.insert("resolution_note".into(), json!(format!("Automatický refund selhal: {detail} — vraťte {} ručně v Reklamace a zrušení a zakázku zrušte.", fmt(p.refund_amount, &currency))));
                let _ = request::update(&ctx.db, &request_id, pt).await;
                let _ = notify_merchant(
                    &ctx,
                    &MerchantNotification {
                        key: format!("mn:mto-cancel-refund-failed:{request_id}"),
                        title: format!("Zrušení zakázky #{display} — refund {} selhal", fmt(p.refund_amount, &currency)),
                        description: Some(
                            [detail, format!("Fáze: {}; {phase_note}.", if after { "po zahájení výroby" } else { "před zahájením výroby" }), "Vraťte peníze ručně v Reklamace a zrušení a zakázku zrušte tam („Zrušit zakázku“).".into()].join("\n"),
                        ),
                        audience: Some(Audience::Owner),
                        urgent: true,
                        email: true,
                        resource: Some((order_id.to_string(), "order".into())),
                        ..Default::default()
                    },
                )
                .await;
                return Err(ApiError::Json(
                    axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                    json!({ "type": "unexpected_state", "message": "Peníze se nepodařilo vrátit automaticky. Žádost o zrušení evidujeme a ozveme se vám — nic dalšího dělat nemusíte." }),
                )
                .into());
            }
        }
    }

    let refunded_now = round2(num(&l.block, "deposit_paid") - p.deposit_kept).max(0.0);
    let po_id = s(&l.po, "id").unwrap_or("").to_string();
    if refunded_now > num(&l.block, "deposit_refunded") + MONEY_EPSILON {
        let _ = sqlx::query("update production_order set deposit_refunded = $2, raw_deposit_refunded = jsonb_build_object('value', $3::text, 'precision', 20), deposit_refunded_at = $4, updated_at = now() where id = $1")
            .bind(&po_id)
            .bind(rust_decimal::Decimal::try_from(refunded_now).unwrap_or_default())
            .bind(crate::body::js_string(&crate::db::num_json(refunded_now)))
            .bind(now)
            .execute(&ctx.db)
            .await;
    }

    // `cancelProductionForClaim` (výroba, objednávka, žádost) bez e-mailu o vyřízení.
    let body = super::cancel_production::Body {
        production_order_id: Some(po_id.clone()),
        keep_deposit: p.deposit_kept > MONEY_EPSILON,
        note: Some(phase_note.clone()),
        cancellation: Some(super::cancel_production::Record { cancelled_by: "customer".into(), phase: Some(p.phase.into()), refund_amount: p.refund_amount }),
    };
    let outcome = super::cancel_production::cancel_for_claim(state, &ctx, &request_id, &body, None, false).await?;
    let cancel_msg = (s(&outcome.value, "message").unwrap_or("").to_string(), outcome.order_cancelled);
    // 7) vyřízeno + protokol (smíšená objednávka ji mohla nechat otevřenou).
    let mut resolved = request::retrieve(&ctx.db, &request_id).await?;
    let mut protocol_url = text(&resolved, "protocol_url");
    if s(&resolved, "status") != Some("resolved") {
        let note = text(&resolved, "resolution_note").unwrap_or_else(|| phase_note.clone());
        let mut pt = Map::new();
        pt.insert("status".into(), json!("resolved"));
        pt.insert("resolved_at".into(), json!(crate::db::iso(now)));
        pt.insert("resolution".into(), json!("refund"));
        pt.insert("resolution_note".into(), json!(note));
        resolved = request::update(&ctx.db, &request_id, pt).await?;
        let url = adm::regenerate_protocol(&ctx, &resolved, adm::Regen { outcome: adm::decision_outcome(&resolved), note: Some(note), decided_at: now, confirmation: true, refunds: adm::protocol_refunds_of(&resolved, &currency) }).await;
        protocol_url = url.or(protocol_url);
    }

    // E-mail „Zakázka zrušena“ — zákazníkovi v jeho jazyce (`emailLocaleForOrder`): částky,
    // časy, název výrobku i způsob vrácení peněz; majitelce dál česky.
    let locale = match ce::order_locale_source(&ctx, order_id).await {
        Some(src) => ce::email_locale_of(&src),
        None => "cs",
    };
    let customer_title = if locale == "cs" {
        title.clone()
    } else {
        match crate::checkout::captured::email_order(&ctx, order_id).await {
            Ok(Some((_, items, _))) => crate::checkout::captured::commission_title_and_image(&items, l.po.as_object().unwrap_or(&Map::new()), locale).0.or_else(|| title.clone()),
            _ => title.clone(),
        }
    };
    let fmt_c = |v: f64| ce::format_money(v, Some(&currency), locale);
    let mut data = Map::new();
    let names: Vec<(Option<String>, Option<String>)> = ["customer", "shipping_address", "billing_address"]
        .iter()
        .map(|k| (order.get(*k).and_then(|c| c.get("first_name")).and_then(Value::as_str).map(String::from), order.get(*k).and_then(|c| c.get("last_name")).and_then(Value::as_str).map(String::from)))
        .collect();
    data.insert("customerName".into(), json!(ce::customer_name(&names)));
    data.insert("orderNumber".into(), json!(format!("#{display}").trim().to_string()));
    data.insert("orderLink".into(), json!(ce::order_link(&ctx, order_id)));
    data.insert("productTitle".into(), json!(customer_title));
    data.insert("phase".into(), json!(p.phase));
    data.insert("trigger".into(), json!(trigger));
    data.insert("cancelledAtText".into(), json!(crate::admin::write::made_to_order::money::started_at_text(now, locale)));
    data.insert("productionStartedAtText".into(), started.map(|t| json!(crate::admin::write::made_to_order::money::started_at_text(t, locale))).unwrap_or(Value::Null));
    data.insert("paidTotal".into(), if paid > MONEY_EPSILON { json!(fmt_c(paid)) } else { Value::Null });
    data.insert("refundAmount".into(), if p.refund_amount > MONEY_EPSILON { json!(fmt_c(p.refund_amount)) } else { Value::Null });
    data.insert("depositKept".into(), if p.deposit_kept > MONEY_EPSILON { json!(fmt_c(p.deposit_kept)) } else { Value::Null });
    data.insert("depositPercentage".into(), if num(&l.block, "deposit_percentage") > 0.0 { json!(crate::body::js_string(&l.block["deposit_percentage"])) } else { Value::Null });
    data.insert("refundMethodText".into(), refund_method.as_deref().map(|m| json!(adm::refund_method_label_in(Some(m), None, locale))).unwrap_or(Value::Null));
    data.insert("protocolUrl".into(), protocol_url.clone().map(Value::from).unwrap_or(Value::Null));
    let _ = ce::send_customer_email(
        &ctx,
        ce::CustomerEmail { template: "commission-cancelled".into(), to: s(&order, "email").map(String::from), key: format!("mto-cancel:{po_id}"), data, order_id: Some(order_id.to_string()), locale: Some(locale) },
    )
    .await
    .map_err(|e| tracing::warn!("[zakázka] E-mail „Zakázka zrušena\" u {order_id} neodešel: {e:#}"));

    let user_reason = reason.map(str::trim).filter(|r| !r.is_empty());
    let desc: Vec<String> = [
        Some(if after {
            format!("Fáze: po zahájení výroby (e-mail {}). Záloha {} zůstává, vráceno {}.", prague_datetime(started), fmt(p.deposit_kept, &currency), fmt(p.refund_amount, &currency))
        } else {
            format!("Fáze: před zahájením výroby. Vráceno vše: {}.", fmt(p.refund_amount, &currency))
        }),
        title.as_ref().map(|t| format!("Výrobek: {t}")),
        (trigger == "customer").then_some(user_reason).flatten().map(|r| format!("Důvod zákazníka: {r}")),
        Some(cancel_msg.0.clone()),
    ]
    .into_iter()
    .flatten()
    .collect();
    let _ = notify_merchant(
        &ctx,
        &MerchantNotification {
            key: format!("mn:mto-cancel:{po_id}"),
            title: if trigger == "unpaid_balance" { format!("Zakázka #{display} zrušena — doplatek nezaplacen 30 dnů po výzvě") } else { format!("Zakázka #{display} zrušena zákazníkem") },
            description: Some(desc.join("\n")),
            audience: Some(Audience::Owner),
            urgent: false,
            email: true,
            resource: Some((order_id.to_string(), "order".into())),
            ..Default::default()
        },
    )
    .await;

    Ok(CancelResult {
        production_order_id: po_id,
        title,
        phase: p.phase,
        paid_total: paid,
        refund_amount: p.refund_amount,
        deposit_kept: p.deposit_kept,
        deposit_amount: num(&l.block, "deposit_contract"),
        deposit_percentage: num(&l.block, "deposit_percentage"),
        currency_code: currency,
        request_id,
        protocol_url,
        refund_method,
        order_cancelled: cancel_msg.1,
        items_removed: outcome.items_removed,
    })
}

/// `cancelProductionStage` — výrobní příkaz `cancelled`, nezaplacené požadavky zrušené.
pub async fn cancel_stage(db: &sqlx::PgPool, po_id: &str, record: Option<(&str, &str, Option<f64>)>) -> ApiResult<()> {
    let already: bool = sqlx::query_scalar("select cancelled_at is not null from production_order where id = $1").bind(po_id).fetch_one(db).await?;
    match record.filter(|_| !already) {
        Some((by, phase, amount)) => {
            sqlx::query(
                "update production_order set stage = 'cancelled', cancelled_at = coalesce(cancelled_at, now()), cancelled_by = $2, cancellation_phase = $3,
                        cancellation_refund_amount = $4, raw_cancellation_refund_amount = case when $5::text is null then null else jsonb_build_object('value', $5::text, 'precision', 20) end, updated_at = now() where id = $1",
            )
            .bind(po_id)
            .bind(by)
            .bind(phase)
            .bind(amount.map(|a| rust_decimal::Decimal::try_from(a).unwrap_or_default()))
            .bind(amount.map(|a| crate::body::js_string(&crate::db::num_json(a))))
            .execute(db)
            .await?;
        }
        None => {
            sqlx::query("update production_order set stage = 'cancelled', cancelled_at = coalesce(cancelled_at, now()), updated_at = now() where id = $1").bind(po_id).execute(db).await?;
        }
    }
    sqlx::query("update production_payment_request set status = 'cancelled', updated_at = now() where production_order_id = $1 and deleted_at is null and status not in ('paid', 'cancelled')")
        .bind(po_id)
        .execute(db)
        .await?;
    Ok(())
}

/// `buildCommissionViews` (`lib/made-to-order/commission-view.ts`) — zakázky objednávky pro
/// `GET /store/made-to-order/:id/balance`: položka, fáze, záloha, zaplaceno / zbývá, odkaz na
/// doplatek, lhůta výroby, zrušení a náhled zrušení (Z4/Z5). `None` = objednávka bez zakázky.
/// Vrací (zakázky, součty `sumCommissionMoney`).
pub async fn commission_views(ctx: &Ctx, order_id: &str, pay_url_for: &(dyn Fn(&str) -> Option<String> + Sync)) -> ApiResult<Option<(Vec<Value>, Value)>> {
    let all = load_all(&ctx.db, order_id).await?;
    if all.is_empty() {
        return Ok(None);
    }
    let order = crate::store::orders::claims::order::load(&ctx.db, order_id).await?.unwrap_or_else(|| json!({ "id": order_id, "items": [] }));
    let shipped = goods_shipped(&order);
    let mut out = Vec::new();
    let (mut dep, mut bal, mut outst) = (0.0, 0.0, 0.0);
    for l in &all {
        let po = &l.po;
        let money = crate::admin::mto_read::commission_money(po, &l.requests);
        let (_, _, deposit_paid, _) = crate::admin::mto_read::commission_money_full(po, &l.requests);
        let line = line_of(&order, po);
        let stage = s(po, "stage").unwrap_or("").to_string();
        let (can, blocked) = eligibility(&stage, shipped);
        let last = other_goods(&order, po) == 0;
        let paid = refundable_paid(l, last);
        let p = plan(to_date(po.get("production_start_notified_at")), paid, num(&l.block, "deposit_contract"));
        let outstanding = num(&l.block, "outstanding").max(0.0);
        let outstanding = round2(outstanding);
        let can_pay = outstanding > 0.005 && !matches!(stage.as_str(), "cancelled" | "completed");
        let variant_title = line.and_then(|i| s(i, "variant_title")).map(str::trim).filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("default") && !t.eq_ignore_ascii_case("default variant") && !t.eq_ignore_ascii_case("default title"));
        let quantity = {
            let q = n(po, "line_quantity");
            if q != 0.0 { q } else { line.map(ce::line_quantity_of).filter(|q| *q != 0.0).unwrap_or(1.0) }
        };
        // Lhůta výroby: přepis varianty, jinak profil výrobku (kladné celé číslo).
        let max_days = match line.and_then(|i| s(i, "product_id")) {
            None => Value::Null,
            Some(pid) => {
                let over: Option<f64> = match line.and_then(|i| s(i, "variant_id")) {
                    Some(vid) => sqlx::query_scalar::<_, Option<f64>>("select production_time_max_days_override::float8 from variant_production_profile where variant_id = $1 and deleted_at is null order by created_at, id limit 1")
                        .bind(vid)
                        .fetch_optional(&ctx.db)
                        .await?
                        .flatten(),
                    None => None,
                };
                let prof: Option<f64> = sqlx::query_scalar::<_, Option<f64>>("select production_time_max_days::float8 from product_production_profile where product_id = $1 and deleted_at is null order by created_at, id limit 1")
                    .bind(pid)
                    .fetch_optional(&ctx.db)
                    .await?
                    .flatten();
                match over.or(prof) {
                    Some(d) if d.is_finite() && d > 0.0 => json!(d.round() as i64),
                    _ => Value::Null,
                }
            }
        };
        let paid_raw = round2(l.requests.iter().filter(|r| s(r, "type") == Some("deposit") && s(r, "status") == Some("paid")).map(|r| n(r, "amount")).sum());
        let balance_paid = num(&l.block, "balance_paid");
        dep = round2(dep + paid_raw);
        bal = round2(bal + balance_paid);
        outst = round2(outst + outstanding);
        let title = text(po, "line_title").map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).or_else(|| line.and_then(|i| text(i, "product_title"))).or_else(|| line.and_then(|i| text(i, "title")));
        let pid = s(po, "id").unwrap_or("").to_string();
        out.push(json!({
            "production_order_id": pid,
            "line_item_id": po.get("line_item_id").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
            "title": title,
            "variant_title": variant_title,
            "thumbnail": line.and_then(|i| text(i, "thumbnail")),
            "quantity": crate::db::num_json(quantity),
            "stage": stage,
            "currency_code": s(po, "currency_code").filter(|c| !c.is_empty()).or(s(&order, "currency_code")).unwrap_or("czk"),
            "item_total": money.get("item_total").cloned().unwrap_or(json!(0)),
            "deposit_percentage": crate::db::num_json(n(po, "deposit_percentage")),
            "deposit_amount": crate::db::num_json(contract_deposit(po)),
            "deposit_paid": crate::db::num_json(deposit_paid),
            "balance_paid": crate::db::num_json(balance_paid),
            "outstanding": crate::db::num_json(outstanding),
            "pay_url": if can_pay { pay_url_for(&pid).map(Value::from).unwrap_or(Value::Null) } else { Value::Null },
            "production_start_notified_at": iso_of(po.get("production_start_notified_at")),
            "estimated_completion_at": iso_of(po.get("estimated_completion_at")),
            "production_time_max_days": max_days,
            "cancelled_by": po.get("cancelled_by").cloned().unwrap_or(Value::Null),
            "cancellation_phase": po.get("cancellation_phase").cloned().unwrap_or(Value::Null),
            "cancellation_refund_amount": l.block.get("cancellation_refund_amount").cloned().unwrap_or(Value::Null),
            "cancelled_at": iso_of(po.get("cancelled_at")),
            "confirmation_pdf_url": po.get("confirmation_pdf_url").cloned().unwrap_or(Value::Null),
            "confirmation_sent_at": iso_of(po.get("confirmation_sent_at")),
            "can_cancel": can,
            "blocked_reason": blocked,
            "cancellation_preview": {
                "phase": p.phase,
                "paid_total": crate::db::num_json(paid),
                "refund_amount": crate::db::num_json(p.refund_amount),
                "deposit_kept": crate::db::num_json(p.deposit_kept),
            },
        }));
    }
    Ok(Some((out, json!({ "deposit_paid": crate::db::num_json(dep), "balance_paid": crate::db::num_json(bal), "outstanding": crate::db::num_json(outst) }))))
}

/// Hláška odpovědi `POST /store/made-to-order/:id/cancel`.
pub fn customer_message(r: &CancelResult) -> &'static str {
    match (r.phase == "before_production", r.refund_amount > 0.0) {
        (true, true) => "Zakázka je zrušená. Vše, co jste za ni zaplatili, vrátíme do 14 dnů stejnou cestou.",
        (true, false) => "Zakázka je zrušená. Nebylo nic zaplaceno — není co vracet.",
        (false, true) => "Zakázka je zrušená. Záloha se po zahájení výroby nevrací; částku nad zálohu vrátíme do 14 dnů stejnou cestou.",
        (false, false) => "Zakázka je zrušená. Záloha se po zahájení výroby nevrací; nad zálohu nebylo zaplaceno nic.",
    }
}

/// `aggregateProductionBlocks` — součet bloků víc zakázek jedné objednávky (volající
/// nejmenoval žádnou): peníze se sčítají, `cancelled` jen když jsou zrušené všechny,
/// zahájení výroby = nejstarší, vrácení zálohy = nejpozdější.
pub fn aggregate_blocks(blocks: &[Value]) -> Value {
    let sum = |k: &str| round2(blocks.iter().map(|b| num(b, k)).sum());
    let all_cancelled = !blocks.is_empty() && blocks.iter().all(|b| s(b, "stage") == Some("cancelled"));
    let active: Vec<&Value> = blocks.iter().filter(|b| s(b, "stage") != Some("cancelled")).collect();
    let uniq = |k: &str| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for b in blocks {
            if let Some(v) = s(b, k).filter(|v| !v.is_empty()) {
                if !out.iter().any(|x| x == v) {
                    out.push(v.to_string());
                }
            }
        }
        out
    };
    let isos = |k: &str| -> Vec<String> {
        let mut v: Vec<String> = blocks.iter().filter_map(|b| s(b, k).filter(|x| !x.is_empty()).map(str::to_string)).collect();
        v.sort();
        v
    };
    let cancelled_by = uniq("cancelled_by");
    let phases = uniq("cancellation_phase");
    let refunds: Vec<f64> = blocks.iter().filter_map(|b| b.get("cancellation_refund_amount").and_then(Value::as_f64)).collect();
    let stage = if all_cancelled {
        json!("cancelled")
    } else {
        active.first().map(|b| b["stage"].clone()).or_else(|| blocks.first().map(|b| b["stage"].clone())).unwrap_or(json!(""))
    };
    let pct = if blocks.is_empty() { 0.0 } else { blocks.iter().map(|b| num(b, "deposit_percentage")).sum::<f64>() / blocks.len() as f64 };
    let balance_status = blocks
        .iter()
        .filter_map(|b| s(b, "balance_request_status"))
        .find(|st| !st.is_empty() && *st != "paid")
        .map(|st| json!(st))
        .or_else(|| blocks.first().and_then(|b| b.get("balance_request_status")).cloned())
        .unwrap_or(Value::Null);
    let n = crate::db::num_json;
    json!({
        "id": blocks.iter().map(|b| s(b, "id").unwrap_or("").to_string()).collect::<Vec<_>>().join(","),
        "stage": stage,
        "agreed_total": n(sum("agreed_total")),
        "surcharge": n(sum("surcharge")),
        "deposit_paid": n(sum("deposit_paid")),
        "balance_paid": n(sum("balance_paid")),
        "outstanding": n(sum("outstanding")),
        "deposit_contract": n(sum("deposit_contract")),
        "deposit_percentage": n(round2(pct)),
        "production_start_notified_at": isos("production_start_notified_at").first().cloned().map(Value::String).unwrap_or(Value::Null),
        "deposit_refunded": n(sum("deposit_refunded")),
        "deposit_refunded_at": isos("deposit_refunded_at").last().cloned().map(Value::String).unwrap_or(Value::Null),
        "cancelled_at": if all_cancelled { isos("cancelled_at").last().cloned().map(Value::String).unwrap_or(Value::Null) } else { Value::Null },
        "cancelled_by": if all_cancelled && cancelled_by.len() == 1 { json!(cancelled_by[0]) } else { Value::Null },
        "cancellation_phase": if all_cancelled && phases.len() == 1 { json!(phases[0]) } else { Value::Null },
        "cancellation_refund_amount": if all_cancelled && !refunds.is_empty() { n(round2(refunds.iter().sum())) } else { Value::Null },
        "balance_request_status": balance_status,
    })
}

/// `loadClaimProduction(orderId, productionOrderId)`: jmenovaná zakázka (jinak 404), jediná,
/// nebo součet víc zakázek (`aggregate = true`, `po` = první zakázka). `Ok(None)` = bez zakázky.
pub async fn load_claim(db: &sqlx::PgPool, order_id: &str, wanted: Option<&str>) -> ApiResult<Option<(Loaded, bool, Vec<Loaded>)>> {
    let all = load_all(db, order_id).await?;
    if all.is_empty() {
        return Ok(None);
    }
    if let Some(w) = wanted {
        let one = all.iter().find(|l| s(&l.po, "id") == Some(w)).cloned().ok_or_else(|| ApiError::NotFound("Zakázka k této objednávce nebyla nalezena.".into()))?;
        return Ok(Some((one, false, all)));
    }
    if all.len() == 1 {
        return Ok(Some((all[0].clone(), false, all)));
    }
    let blocks: Vec<Value> = all.iter().map(|l| l.block.clone()).collect();
    let agg = Loaded { po: all[0].po.clone(), requests: all.iter().flat_map(|l| l.requests.clone()).collect(), block: aggregate_blocks(&blocks) };
    Ok(Some((agg, true, all)))
}

/// `commissionIdFromRequestLines` — zakázka podle řádku vybraného v žádosti (právě jedna).
pub fn commission_from_request_lines(request: &Value, all: &[Loaded]) -> Option<String> {
    let lines: Vec<String> = request.get("line_items").and_then(Value::as_array).into_iter().flatten().filter_map(|l| l.get("line_item_id").map(crate::body::js_string)).filter(|x| !x.is_empty()).collect();
    let matched: Vec<&Loaded> = all.iter().filter(|l| s(&l.po, "line_item_id").is_some_and(|li| lines.iter().any(|x| x == li))).collect();
    (matched.len() == 1).then(|| s(&matched[0].po, "id").unwrap_or("").to_string())
}
