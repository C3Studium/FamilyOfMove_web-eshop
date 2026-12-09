//! Objednávky+ / Denní práce — čtení (`backend/src/api/admin/merchant-orders/**`).
//!
//! - `GET /admin/merchant-orders` — stavy (`merchant_order_state`) po stránkách, k nim
//!   objednávky jako `getOrdersListWorkflow` (admin díl 2: `orders::build`), zakázky,
//!   úpravy objednávky a žádosti modulu reklamací; řádek = `toMerchantOrderRow`
//!   (`projection.ts`): brána odeslání (`lib/ship-gate.ts`), platba u pultu, dobírka,
//!   peníze žádostí (`lib/claims/refund-rules.ts`), důvod zrušení,
//! - `GET /admin/merchant-orders/:id` — totéž pro jednu objednávku (`getOrderDetailWorkflow`)
//!   + celá zakázka a historie fází,
//! - `GET /admin/merchant-orders/:id/product-links` — odkazy řádků na výrobky v obchodě.
//!
//! Čísla jako v JS (`Number`, součty v pořadí položek, `Math.round`). Co Rust neumí
//! (neobvyklé `limit`/`offset`, neexistující objednávka) → Medusa.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::Row as _;

use super::orders::{self, LIST_DEFAULTS};
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    jobs::cas::cs_money,
    provoz::customer_email::to_number,
    store::catalog::query_pairs,
    AppState,
};

pub const STAGES: [&str; 6] = ["received", "working", "shipping", "shipped", "payment_problem", "cancelled"];

pub const DOBIRKA_PROVIDER_ID: &str = "pp_dobirka_ceska-posta";
const PICKUP_PAYMENT_PROVIDER_ID: &str = "pp_osobni-odber_pickup";
const RETIRED_PICKUP_PAYMENT_PROVIDER_IDS: &[&str] = &["pp_pickup_pickup"];

/// Pole objednávky pro seznam (`ORDER_FIELDS` v `merchant-orders/route.ts`).
const LIST_ORDER_FIELDS: &str = "id,display_id,status,created_at,email,currency_code,total,metadata,items.*,summary.*,shipping_methods.*,\
shipping_address.first_name,shipping_address.last_name,customer.first_name,customer.last_name,payment_collections.status,\
payment_collections.amount,payment_collections.captured_amount,payment_collections.refunded_amount,payment_collections.payments.id,\
payment_collections.payments.provider_id,payment_collections.payments.captured_at,payment_collections.payments.canceled_at,\
payment_collections.payments.amount,payment_collections.payments.refunds.amount,fulfillments.id,fulfillments.packed_at,\
fulfillments.shipped_at,fulfillments.delivered_at,fulfillments.canceled_at";

/// Pole objednávky pro detail (`[orderId]/route.ts`).
const DETAIL_ORDER_FIELDS: &str = "id,display_id,status,created_at,email,currency_code,total,items.*,summary.*,shipping_methods.*,\
shipping_address.*,billing_address.*,customer.first_name,customer.last_name,payment_collections.*,payment_collections.payments.*,fulfillments.*";

// ── JS čísla ─────────────────────────────────────────────────────────────────────

/// JSON číslo jako z JS (celé bez `.0`).
pub fn jn(v: f64) -> Value {
    if v.is_finite() && v.fract() == 0.0 && v.abs() < 9.0e15 {
        Value::from(v as i64)
    } else {
        serde_json::Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// `Number(x)` v JS nad JSON hodnotou (`NaN` jako `f64::NAN`).
pub fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(a)) => match a.as_slice() {
            [] => 0.0,
            [one] => js_number(Some(&Value::String(crate::body::js_string(one)))),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// `Boolean(x)` / pravdivost v JS.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

pub fn round2(v: f64) -> f64 {
    // `Math.round(v * 100) / 100` (Math.round = floor(x + 0.5)).
    (v * 100.0 + 0.5).floor() / 100.0
}

fn arr<'a>(v: Option<&'a Value>) -> &'a [Value] {
    v.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

// ── brána odeslání (`lib/ship-gate.ts`) ─────────────────────────────────────────

/// `epsilonFor` — `getEpsilonFromDecimalPrecision(decimal_digits)`; CZK i EUR mají 2.
pub fn epsilon_for(currency: Option<&str>) -> f64 {
    let code = currency.filter(|c| !c.is_empty()).unwrap_or("CZK").to_ascii_uppercase();
    let digits = match code.as_str() {
        "JPY" | "KRW" | "HUF" | "ISK" | "CLP" | "VND" | "XAF" | "XOF" | "UGX" | "PYG" | "RWF" | "KMF" | "GNF" | "DJF" | "BIF" | "XPF" | "VUV" => 0,
        "BHD" | "JOD" | "KWD" | "OMR" | "TND" | "IQD" | "LYD" => 3,
        _ => 2,
    };
    1.0 / 10f64.powi(digits)
}

pub fn is_pay_later(provider: Option<&str>) -> bool {
    matches!(provider, Some(p) if p == PICKUP_PAYMENT_PROVIDER_ID || p == DOBIRKA_PROVIDER_ID || RETIRED_PICKUP_PAYMENT_PROVIDER_IDS.contains(&p))
}

/// `productionOutstanding`.
pub fn production_outstanding(po: Option<&Value>) -> f64 {
    let Some(po) = po else { return 0.0 };
    if s(po, "stage") == Some("cancelled") {
        return 0.0;
    }
    let agreed = po.get("agreed_total").filter(|v| !v.is_null()).or_else(|| po.get("original_total"));
    let total = to_number(agreed) + to_number(po.get("surcharge")) + to_number(po.get("shipping_total")) + to_number(po.get("packaging_total"));
    let paid: f64 = arr(po.get("payment_requests")).iter().filter(|r| s(r, "status") == Some("paid")).fold(0.0, |a, r| a + to_number(r.get("amount")));
    total - paid
}

/// `evaluateShipGate` → důvod blokace (nebo `None`).
pub fn ship_gate_reason(order: &Value, changes: &[Value], po: Option<&Value>) -> Option<String> {
    let currency = s(order, "currency_code");
    let eps = epsilon_for(currency);
    let money = |v: f64| cs_money(v, &currency.filter(|c| !c.is_empty()).unwrap_or("CZK").to_ascii_uppercase());
    if changes.iter().any(|c| matches!(s(c, "status"), Some("pending" | "requested"))) {
        return Some("Na objednávce probíhá úprava. Nejdřív ji dokončete nebo zrušte, pak půjde odeslat.".into());
    }
    let collections = arr(order.get("payment_collections"));
    let is_dobirka = collections.iter().any(|c| arr(c.get("payments")).iter().any(|p| s(p, "provider_id") == Some(DOBIRKA_PROVIDER_ID)));
    if is_dobirka {
        let out = production_outstanding(po);
        if out > eps {
            return Some(format!("Zakázka není doplacená — chybí {}. Odeslat ji půjde, jakmile peníze dorazí.", money(out)));
        }
        return None;
    }
    let captured = collections.iter().fold(0.0, |a, c| a + to_number(c.get("captured_amount")));
    let refunded = collections.iter().fold(0.0, |a, c| a + to_number(c.get("refunded_amount")));
    let shortfall = to_number(order.get("total")) - (captured - refunded);
    if shortfall > eps {
        return Some(format!("Objednávka není celá zaplacená — chybí {}. Odeslat ji půjde, jakmile peníze dorazí.", money(shortfall)));
    }
    let summary = match order.get("summary") {
        Some(Value::Array(a)) => a.first(),
        other => other,
    };
    let pending = to_number(summary.and_then(|x| x.get("pending_difference")));
    if pending > eps {
        return Some(format!("U objednávky zbývá doplatit {}.", money(pending)));
    }
    let open = collections.iter().any(|c| {
        let st = c.get("status").map(crate::body::js_string).unwrap_or_default();
        if ["completed", "canceled", "failed"].contains(&st.as_str()) {
            return false;
        }
        to_number(c.get("amount")) - to_number(c.get("captured_amount")) > eps
    });
    if open {
        return Some("U objednávky čeká nezaplacená platba. Odeslat ji půjde, jakmile bude zaplacená.".into());
    }
    let out = production_outstanding(po);
    if out > eps {
        return Some(format!("Zakázka není doplacená — chybí {}. Požádejte zákazníka o doplatek.", money(out)));
    }
    None
}

/// `isPersonalPickupOrder` (doprava bez načtené volby — `provider_id` prázdné).
pub fn is_personal_pickup(order: &Value) -> bool {
    let methods: Vec<(Map<String, Value>, String)> = arr(order.get("shipping_methods"))
        .iter()
        .filter_map(|m| {
            let provider = m.get("shipping_option").and_then(|o| o.get("provider_id")).map(crate::body::js_string).unwrap_or_default();
            m.as_object().map(|o| (o.clone(), provider))
        })
        .collect();
    crate::checkout::project::is_personal_pickup(&methods)
}

/// `pickPickupPayment(order).payment_id`.
pub fn pickup_payment_id(order: &Value) -> Option<String> {
    if !is_personal_pickup(order) {
        return None;
    }
    arr(order.get("payment_collections"))
        .iter()
        .filter(|c| !matches!(c.get("status").map(crate::body::js_string).as_deref(), Some("canceled" | "failed")))
        .flat_map(|c| arr(c.get("payments")).iter())
        .find(|p| is_pay_later(s(p, "provider_id")) && !truthy(p.get("captured_at")) && !truthy(p.get("canceled_at")))
        .and_then(|p| p.get("id").and_then(Value::as_str).map(str::to_string))
}

// ── peníze žádostí (`lib/claims/refund-rules.ts`) ───────────────────────────────

fn captured_payments(order: &Value) -> Vec<&Value> {
    arr(order.get("payment_collections"))
        .iter()
        .flat_map(|c| arr(c.get("payments")).iter())
        .filter(|p| truthy(p.get("captured_at")) && !truthy(p.get("canceled_at")))
        .collect()
}

/// `requestRefundedTotal`.
pub fn request_refunded_total(request: &Value) -> f64 {
    let sum = match request.get("refunds") {
        Some(Value::Array(list)) => list.iter().filter(|e| e.is_object()).fold(0.0, |a, e| a + to_number(e.get("amount"))),
        _ => {
            let legacy = to_number(request.get("refund_amount"));
            if legacy > 0.0 {
                legacy
            } else {
                0.0
            }
        }
    };
    round2(sum)
}

/// `moneyState(order, requests)` → (zachyceno, vráceno, zbývá).
pub fn money_state(order: &Value, requests: &[Value]) -> (f64, f64, f64) {
    let payments = captured_payments(order);
    let captured = round2(payments.iter().fold(0.0, |a, p| a + to_number(p.get("amount"))));
    let native = round2(payments.iter().fold(0.0, |a, p| a + arr(p.get("refunds")).iter().fold(0.0, |b, r| b + to_number(r.get("amount")))));
    let history: Vec<&Value> = arr(order.get("metadata").and_then(|m| m.get("refund_history"))).iter().filter(|e| e.is_object()).collect();
    let ids: Vec<&str> = requests.iter().filter_map(|r| s(r, "id")).collect();
    let history_other = history
        .iter()
        .filter(|e| {
            let rid = e.get("return_request_id");
            !truthy(rid) || !rid.and_then(Value::as_str).is_some_and(|x| ids.contains(&x))
        })
        .fold(0.0, |a, e| a + to_number(e.get("amount")));
    let module_total = requests.iter().fold(0.0, |a, r| {
        let id = r.get("id");
        let in_history = history.iter().filter(|e| e.get("return_request_id") == id).fold(0.0, |b, e| b + to_number(e.get("amount")));
        a + in_history.max(request_refunded_total(r))
    });
    let refunded = round2(native.max(history_other + module_total));
    (captured, refunded, round2(captured - refunded).max(0.0))
}

/// `suggestedRefundAmount(remaining, line_items)`.
pub fn suggested_refund_amount(remaining: f64, line_items: Option<&Value>) -> f64 {
    let safe = round2(remaining).max(0.0);
    let items: Vec<&Value> = arr(line_items).iter().filter(|e| e.is_object()).collect();
    if items.is_empty() {
        return safe;
    }
    let total = round2(items.iter().fold(0.0, |a, e| a + to_number(e.get("total"))));
    if total <= 0.005 {
        return safe;
    }
    safe.min(total)
}

fn time_of(v: Option<&Value>) -> f64 {
    v.and_then(Value::as_str)
        .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.timestamp_millis() as f64)
        .unwrap_or(0.0)
}

/// `latestRequestOf` — nejnovější podle `created_at` (stabilní řazení).
fn latest_request<'a>(requests: &[&'a Value]) -> Option<&'a Value> {
    let mut v: Vec<&Value> = requests.to_vec();
    v.sort_by(|a, b| time_of(b.get("created_at")).partial_cmp(&time_of(a.get("created_at"))).unwrap_or(std::cmp::Ordering::Equal));
    v.first().copied()
}

/// `claimSummaryFor`.
fn claim_summary(order: Option<&Value>, requests: &[Value]) -> Value {
    let refs: Vec<&Value> = requests.iter().collect();
    let Some(latest) = latest_request(&refs) else { return Value::Null };
    let empty = json!({});
    let (_, _, remaining) = money_state(order.unwrap_or(&empty), requests);
    let damage = s(latest, "damage_cause").filter(|c| crate::store::orders::claims::rules::is_damage_cause(Some(c)));
    json!({
        "id": latest.get("id").cloned().unwrap_or(Value::Null),
        "kind": latest.get("kind").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
        "status": latest.get("status").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
        "reason": latest.get("reason").filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
        "damage_cause": damage.map(|d| json!(d)).unwrap_or(Value::Null),
        "refund_amount": jn(request_refunded_total(latest)),
        "remaining": jn(remaining),
        "suggested_amount": jn(suggested_refund_amount(remaining, latest.get("line_items"))),
        "created_at": latest.get("created_at").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
    })
}

/// `cancelReasonFor`.
fn cancel_reason(state: &Value, requests: Option<&[Value]>) -> Value {
    if s(state, "stage") != Some("cancelled") {
        return Value::Null;
    }
    let withdrawals: Vec<&Value> = requests.unwrap_or(&[]).iter().filter(|r| matches!(s(r, "kind"), Some("odstoupeni" | "vraceni"))).collect();
    if let Some(w) = latest_request(&withdrawals) {
        if let Some(r) = s(w, "reason").map(str::trim).filter(|r| !r.is_empty()) {
            return json!(r);
        }
    }
    for e in arr(state.get("stage_history")).iter().rev() {
        if s(e, "to") == Some("cancelled") {
            if let Some(n) = s(e, "note").map(str::trim).filter(|n| !n.is_empty()) {
                return json!(n);
            }
        }
    }
    Value::Null
}

fn payment_problem_reason(status: Option<&str>) -> Option<&'static str> {
    match status? {
        "not_paid" => Some("Platba zatím nedorazila."),
        "awaiting" => Some("Čekáme na potvrzení platby."),
        "requires_action" => Some("Platba vyžaduje zásah."),
        "canceled" => Some("Platba byla zrušena."),
        _ => None,
    }
}

fn customer_name(order: &Value) -> Value {
    for rel in ["customer", "shipping_address"] {
        let o = order.get(rel);
        let parts: Vec<String> = ["first_name", "last_name"]
            .iter()
            .filter_map(|k| o.and_then(|x| x.get(*k)).filter(|v| truthy(Some(v))).map(crate::body::js_string))
            .collect();
        let name = parts.join(" ");
        let name = name.trim();
        if !name.is_empty() {
            return json!(name);
        }
    }
    Value::Null
}

/// `toMerchantOrderRow(state, order, production, changes, requests)`.
pub fn to_row(state: &Value, order: Option<&Value>, po: Option<&Value>, changes: &[Value], requests: Option<&[Value]>) -> Value {
    let stage = s(state, "stage").unwrap_or("");
    let o = order.cloned().unwrap_or(Value::Null);
    let derived = payment_problem_reason(s(&o, "payment_status"));
    let collections = arr(o.get("payment_collections"));
    let captured_total = collections.iter().fold(0.0, |a, c| {
        let v = c.get("captured_amount");
        a + if truthy(v) { js_number(v) } else { 0.0 }
    });
    let gate = match order {
        Some(ord) if !["shipped", "cancelled"].contains(&stage) => ship_gate_reason(ord, changes, po),
        _ => None,
    };
    let items = arr(o.get("items"));
    let item_count = items.iter().fold(0.0, |a, i| {
        let q = i.get("quantity");
        a + if truthy(q) { js_number(q) } else { 0.0 }
    });
    let mut thumbs: Vec<String> = Vec::new();
    for i in items {
        if truthy(i.get("product_id")) && truthy(i.get("thumbnail")) {
            let t = crate::body::js_string(&i["thumbnail"]);
            if !thumbs.contains(&t) {
                thumbs.push(t);
            }
        }
    }
    thumbs.truncate(3);
    let shipping_method = arr(o.get("shipping_methods")).first().and_then(|m| {
        [m.get("name"), m.get("title")].into_iter().flatten().find(|v| truthy(Some(v))).cloned()
    });
    let fulfillments = arr(o.get("fulfillments"));
    let payments: Vec<&Value> = collections.iter().flat_map(|c| arr(c.get("payments")).iter()).collect();
    let meta = o.get("metadata");
    let refund_due = meta.and_then(|m| m.get("refund_due")).filter(|rd| rd.is_object() || rd.is_array()).filter(|rd| js_number(rd.get("amount")) > 0.0).map(|rd| {
        let cur = [rd.get("currency_code"), o.get("currency_code")].into_iter().flatten().find(|v| truthy(Some(v))).map(crate::body::js_string).unwrap_or_else(|| "czk".into());
        let mut m = Map::new();
        m.insert("amount".into(), jn(js_number(rd.get("amount"))));
        m.insert("currency_code".into(), json!(cur));
        if let Some(r) = rd.get("reason") {
            m.insert("reason".into(), r.clone());
        }
        Value::Object(m)
    });
    let edits: Vec<&Value> = arr(meta.and_then(|m| m.get("customer_edits"))).iter().filter(|e| e.is_object()).collect();
    let customer_edit = edits.last().map(|last| {
        let d = js_number(last.get("difference"));
        json!({
            "count": edits.len(),
            "last_at": last.get("at").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
            "last_difference": jn(if d.is_nan() || d == 0.0 { 0.0 } else { d }),
        })
    });
    let currency = o.get("currency_code").filter(|v| truthy(Some(v))).map(crate::body::js_string).unwrap_or_else(|| "czk".into());
    let opt = |k: &str| o.get(k).cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null);
    json!({
        "id": state.get("id").cloned().unwrap_or(Value::Null),
        "order_id": state.get("order_id").cloned().unwrap_or(Value::Null),
        "stage": state.get("stage").cloned().unwrap_or(Value::Null),
        "requires_attention": derived.is_some(),
        "attention_reason": derived.map(|d| json!(d)).or_else(|| state.get("attention_reason").cloned().filter(|v| !v.is_null())).unwrap_or(Value::Null),
        "internal_note": state.get("internal_note").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
        "stage_changed_at": state.get("stage_changed_at").cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
        "display_id": opt("display_id"),
        "created_at": opt("created_at"),
        "email": opt("email"),
        "customer_name": customer_name(&o),
        "currency_code": currency,
        "total": opt("total"),
        "paid_total": if order.is_some() { jn(captured_total) } else { Value::Null },
        "item_count": jn(item_count),
        "thumbnails": thumbs,
        "shipping_method": shipping_method.unwrap_or(Value::Null),
        "payment_status": opt("payment_status"),
        "fulfillment_status": opt("fulfillment_status"),
        "has_fulfillment": fulfillments.iter().any(|f| !truthy(f.get("canceled_at"))),
        "is_personal_pickup": is_personal_pickup(&o),
        "pickup_payment_due": stage != "cancelled" && pickup_payment_id(&o).is_some_and(|p| !p.is_empty()),
        "dobirka_waiting": stage == "shipped"
            && payments.iter().any(|p| s(p, "provider_id") == Some(DOBIRKA_PROVIDER_ID) && !truthy(p.get("captured_at")) && !truthy(p.get("canceled_at"))),
        "awaiting_handover": stage == "shipping" && fulfillments.iter().any(|f| !truthy(f.get("canceled_at")) && !truthy(f.get("shipped_at"))),
        "is_made_to_order": po.is_some(),
        "production_stage": po.and_then(|p| p.get("stage")).cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null),
        "production_outstanding": po.map(|_| jn(round2(production_outstanding(po).max(0.0)))).unwrap_or(Value::Null),
        "ship_block_reason": gate.map(Value::String).unwrap_or(Value::Null),
        "refund_due": refund_due.unwrap_or(Value::Null),
        "customer_edit": customer_edit.unwrap_or(Value::Null),
        "claim": match requests { Some(r) => claim_summary(order, r), None => Value::Null },
        "cancel_reason": cancel_reason(state, requests),
    })
}


// ── načtení ──────────────────────────────────────────────────────────────────────

/// Objednávky přes admin `orders::build` (stejné jako `getOrdersListWorkflow` / detail).
async fn load_orders(state: &AppState, ids: &[String], fields: &str, list: bool) -> ApiResult<Option<HashMap<String, Value>>> {
    let Some(mut plan) = orders::plan(Some(fields), list, LIST_DEFAULTS) else { return Ok(None) };
    // Balné pod výrobkem dělá middleware routy `/admin/orders/:id`, ne workflow.
    plan.packaging_under_products = false;
    let rows: Vec<_> = sqlx::query(r#"select * from "order" where id = any($1) and deleted_at is null order by id"#)
        .bind(ids)
        .fetch_all(&state.db)
        .await?
        .iter()
        .map(row_json)
        .collect();
    let built = orders::build(state, rows, &plan, None, list).await?;
    Ok(Some(built.into_iter().filter_map(|o| o.get("id").and_then(Value::as_str).map(|id| (id.to_string(), o.clone()))).collect()))
}

/// Zakázky k objednávkám (`production_order` + `payment_requests`) — celé řádky.
async fn load_production(state: &AppState, ids: &[String]) -> ApiResult<HashMap<String, Value>> {
    let rows = sqlx::query("select * from production_order where order_id = any($1) and deleted_at is null order by id").bind(ids).fetch_all(&state.db).await?;
    let mut out: HashMap<String, Value> = HashMap::new();
    for r in rows {
        let mut po = row_json(&r);
        let id = po.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null order by id")
            .bind(&id)
            .fetch_all(&state.db)
            .await?
            .iter()
            .map(|x| Value::Object(row_json(x)))
            .collect();
        po.insert("payment_requests".into(), Value::Array(reqs));
        let oid = po.get("order_id").and_then(Value::as_str).unwrap_or_default().to_string();
        // `new Map(…)` — u dvou zakázek jedné objednávky vyhraje poslední.
        out.insert(oid, Value::Object(po));
    }
    Ok(out)
}

pub(crate) async fn load_changes(state: &AppState, ids: &[String]) -> ApiResult<HashMap<String, Vec<Value>>> {
    let rows = sqlx::query("select id, order_id, status from order_change where order_id = any($1) and deleted_at is null order by id")
        .bind(ids)
        .fetch_all(&state.db)
        .await?;
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    for r in rows {
        let oid: String = r.get("order_id");
        out.entry(oid.clone()).or_default().push(json!({ "id": r.get::<String, _>("id"), "order_id": oid, "status": r.get::<Option<String>, _>("status") }));
    }
    Ok(out)
}

/// Kladné celé číslo z dotazu (`asPositiveInt`); jiný tvar → `None` (Medusa).
#[allow(dead_code)] // volající přešli na `operations::pos_int` (`asPositiveInt`)
pub fn int_param(raw: &[(String, String)], key: &str, fallback: i64) -> Option<i64> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key).map(|(_, v)| v).collect();
    match vals.as_slice() {
        [] => Some(fallback),
        [v] if !v.is_empty() && v.len() < 10 && v.bytes().all(|b| b.is_ascii_digit()) => v.parse().ok(),
        _ => None,
    }
}

pub fn single_param<'a>(raw: &'a [(String, String)], key: &str) -> Option<&'a str> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key).map(|(_, v)| v).collect();
    match vals.as_slice() {
        [v] => Some(v.as_str()),
        _ => None,
    }
}

/// `GET /admin/merchant-orders`.
pub async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    // `stage[]=…` / `category[x]=…` nejsou text → bez filtru (`single_param` je nevidí).
    let limit = as_positive_int(&raw, "limit", 50).min(100);
    let offset = as_positive_int(&raw, "offset", 0);
    match list_inner(&state, &raw, limit, offset).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(e) => e.into_response(),
    }
}

/// `asPositiveInt(value, fallback)`: `Number(value)` konečné a ≥ 0 → `Math.floor`, jinak
/// výchozí (opakovaný parametr = pole → `NaN`).
pub(crate) fn as_positive_int(raw: &[(String, String)], key: &str, fallback: i64) -> i64 {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key).map(|(_, v)| v).collect();
    let n = match vals.as_slice() {
        [] => return fallback,
        [v] => js_number(Some(&Value::String((*v).clone()))),
        _ => f64::NAN,
    };
    if n.is_finite() && n >= 0.0 { n.floor().min(i64::MAX as f64 / 2.0) as i64 } else { fallback }
}

/// Pevný výběr polí, který `orders::plan` nezná — nenastane; kdyby ano, 500 (ne Medusa).
fn no_plan() -> ApiError {
    ApiError::Other(anyhow::anyhow!("objednávky majitelky: nepodporovaná pole výběru"))
}

async fn list_inner(state: &AppState, raw: &[(String, String)], limit: i64, offset: i64) -> ApiResult<Option<Value>> {
    let category = single_param(raw, "category").filter(|c| ["cancelled", "refunds", "claims"].contains(c));
    let stage = if category == Some("cancelled") {
        Some("cancelled")
    } else {
        single_param(raw, "stage").filter(|s| STAGES.contains(s))
    };
    let all_requests = sqlx::query("select id, order_id, kind from return_request where deleted_at is null order by id").fetch_all(&state.db).await?;
    let ids_by_kinds = |kinds: &[&str]| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for r in &all_requests {
            let kind: Option<String> = r.get("kind");
            let oid: Option<String> = r.get("order_id");
            if kinds.contains(&kind.as_deref().unwrap_or("")) {
                if let Some(o) = oid.filter(|o| !o.is_empty()) {
                    if !out.contains(&o) {
                        out.push(o);
                    }
                }
            }
        }
        out
    };
    let mut cond = String::from("deleted_at is null");
    let mut filter_ids: Option<Vec<String>> = None;
    let mut empty = false;
    if let Some(st) = stage {
        cond.push_str(&format!(" and stage = '{st}'"));
    }
    if let Some(c @ ("refunds" | "claims")) = category {
        let ids = ids_by_kinds(if c == "refunds" { &["vraceni", "odstoupeni"] } else { &["reklamace"] });
        if ids.is_empty() {
            empty = true;
        } else {
            cond.push_str(" and order_id = any($1)");
            filter_ids = Some(ids);
        }
    }
    // `q` (rozšíření pro ValeCMS Studio, Medusa ho tu nemá): číslo objednávky (i s `#`), e-mail,
    // jméno v adrese doručení / fakturace nebo u zákazníka, telefon — `ilike` na celý výraz.
    if let Some(q) = single_param(raw, "q").map(str::trim).filter(|q| !q.is_empty()) {
        let num = q.trim_start_matches('#').to_string();
        let pat = format!("%{}%", q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
        let matched: Vec<String> = sqlx::query_scalar(
            r#"select o.id from "order" o
                 left join order_address sa on sa.id = o.shipping_address_id
                 left join order_address ba on ba.id = o.billing_address_id
                 left join customer c on c.id = o.customer_id
               where o.deleted_at is null and (
                 o.display_id::text = $2 or o.email ilike $1 or sa.phone ilike $1
                 or concat_ws(' ', sa.first_name, sa.last_name) ilike $1
                 or concat_ws(' ', ba.first_name, ba.last_name) ilike $1
                 or concat_ws(' ', c.first_name, c.last_name) ilike $1)
               limit 5000"#,
        )
        .bind(&pat)
        .bind(&num)
        .fetch_all(&state.db)
        .await?;
        let ids: Vec<String> = match filter_ids.take() {
            Some(prev) => prev.into_iter().filter(|i| matched.contains(i)).collect(),
            None => {
                cond.push_str(" and order_id = any($1)");
                matched
            }
        };
        if ids.is_empty() {
            empty = true;
        }
        filter_ids = Some(ids);
    }
    let (states, count): (Vec<Value>, i64) = if empty {
        (vec![], 0)
    } else {
        let ids = filter_ids.unwrap_or_default();
        let rows = sqlx::query(&format!("select * from merchant_order_state where {cond} order by created_at desc limit {limit} offset {offset}"))
            .bind(&ids)
            .fetch_all(&state.db)
            .await?;
        let count: i64 = sqlx::query_scalar(&format!("select count(*) from merchant_order_state where {cond}")).bind(&ids).fetch_one(&state.db).await?;
        (rows.iter().map(|r| Value::Object(row_json(r))).collect(), count)
    };
    let order_ids: Vec<String> = states.iter().filter_map(|s| s.get("order_id").and_then(Value::as_str).map(str::to_string)).collect();

    let mut requests_by_order: HashMap<String, Vec<Value>> = HashMap::new();
    if !order_ids.is_empty() {
        for r in sqlx::query("select * from return_request where order_id = any($1) and deleted_at is null order by id").bind(&order_ids).fetch_all(&state.db).await? {
            let v = Value::Object(row_json(&r));
            let oid = s(&v, "order_id").unwrap_or_default().to_string();
            requests_by_order.entry(oid).or_default().push(v);
        }
    }
    let orders = if order_ids.is_empty() {
        HashMap::new()
    } else {
        match load_orders(state, &order_ids, LIST_ORDER_FIELDS, true).await? {
            Some(o) => o,
            None => return Ok(None),
        }
    };
    let production = if order_ids.is_empty() { HashMap::new() } else { load_production(state, &order_ids).await? };
    let changes = if order_ids.is_empty() { HashMap::new() } else { load_changes(state, &order_ids).await? };

    let rows: Vec<Value> = states
        .iter()
        .map(|st| {
            let oid = s(st, "order_id").unwrap_or_default();
            let reqs = requests_by_order.get(oid).map(Vec::as_slice).unwrap_or(&[]);
            to_row(st, orders.get(oid), production.get(oid), changes.get(oid).map(Vec::as_slice).unwrap_or(&[]), Some(reqs))
        })
        .collect();

    let mut summary = Map::new();
    for st in STAGES {
        let n: i64 = sqlx::query_scalar("select count(*) from merchant_order_state where stage = $1 and deleted_at is null").bind(st).fetch_one(&state.db).await?;
        summary.insert(st.into(), json!(n));
    }
    let categories = json!({
        "cancelled": summary.get("cancelled").cloned().unwrap_or(json!(0)),
        "refunds": ids_by_kinds(&["vraceni", "odstoupeni"]).len(),
        "claims": ids_by_kinds(&["reklamace"]).len(),
    });
    Ok(Some(json!({ "orders": rows, "count": count, "limit": limit, "offset": offset, "summary": summary, "categories": categories })))
}

/// `GET /admin/merchant-orders/:id`.
pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match retrieve_inner(&state, &id).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(e) => e.into_response(),
    }
}

async fn retrieve_inner(state: &AppState, id: &str) -> ApiResult<Option<Value>> {
    let ids = vec![id.to_string()];
    let Some(orders) = load_orders(state, &ids, DETAIL_ORDER_FIELDS, false).await? else { return Ok(None) };
    // Neexistující objednávka: chyba `getOrderDetailWorkflow` (jako `GET /admin/orders/:id`).
    let Some(order) = orders.get(id) else { return Err(ApiError::NotFound(format!("Order id not found: {id}"))) };
    let st = sqlx::query("select * from merchant_order_state where order_id = $1 and deleted_at is null order by id limit 1").bind(id).fetch_optional(&state.db).await?;
    let st = st.map(|r| Value::Object(row_json(&r)));
    let production = load_production(state, &ids).await?;
    // Detail bere první zakázku (`productionOrders[0]`), ne poslední.
    let first_po = sqlx::query_scalar::<_, String>("select id from production_order where order_id = $1 and deleted_at is null order by id limit 1")
        .bind(id)
        .fetch_optional(&state.db)
        .await?;
    let po = match first_po {
        Some(pid) if production.get(id).and_then(|p| s(p, "id")) == Some(pid.as_str()) => production.get(id).cloned(),
        Some(pid) => {
            let r = sqlx::query("select * from production_order where id = $1").bind(&pid).fetch_one(&state.db).await?;
            let mut m = row_json(&r);
            let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where production_order_id = $1 and deleted_at is null order by id")
                .bind(&pid)
                .fetch_all(&state.db)
                .await?
                .iter()
                .map(|x| Value::Object(row_json(x)))
                .collect();
            m.insert("payment_requests".into(), Value::Array(reqs));
            Some(Value::Object(m))
        }
        None => None,
    };
    let changes = load_changes(state, &ids).await?.remove(id).unwrap_or_default();
    // Detail posílá změny jen s `id` a `status`.
    let changes: Vec<Value> = changes.into_iter().map(|c| json!({ "id": c["id"], "status": c["status"] })).collect();
    let row = st.as_ref().map(|st| to_row(st, Some(order), po.as_ref(), &changes, None)).unwrap_or(Value::Null);
    let history = st.as_ref().and_then(|x| x.get("stage_history")).filter(|h| h.is_array()).cloned().unwrap_or(json!([]));
    Ok(Some(json!({
        "merchant_order": row,
        "order": order,
        "production_order": po.unwrap_or(Value::Null),
        "stage_history": history,
    })))
}

/// `GET /admin/merchant-orders/:id/product-links`.
pub async fn product_links(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match product_links_inner(&state, &id).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(e) => e.into_response(),
    }
}

/// `productLink(handle)` z `lib/storefront-url.ts`.
pub fn product_link(cfg: &crate::config::Config, handle: Option<&str>) -> String {
    let base = cfg.storefront_public_url.as_deref().unwrap_or("").trim_end_matches('/');
    match handle.filter(|h| !h.is_empty()) {
        Some(h) if !base.is_empty() => format!("{base}/{}/products/{h}", cfg.storefront_country.to_lowercase()),
        _ => String::new(),
    }
}

async fn product_links_inner(state: &AppState, id: &str) -> ApiResult<Option<Value>> {
    let ids = vec![id.to_string()];
    let Some(mut plan) = orders::plan(Some("id,items.id,items.title,items.product_id"), true, LIST_DEFAULTS) else { return Ok(None) };
    plan.admin = false;
    let rows: Vec<_> = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(id).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let built = orders::build(state, rows, &plan, None, true).await?;
    let items: Vec<Value> = built.first().map(|o| arr(o.get("items")).to_vec()).unwrap_or_default();
    let _ = ids;
    let pids: Vec<String> = items.iter().filter_map(|i| s(i, "product_id").filter(|p| !p.is_empty()).map(str::to_string)).collect();
    let mut products: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
    if !pids.is_empty() {
        for r in sqlx::query("select id, handle, status::text as status from product where id = any($1) and deleted_at is null").bind(&pids).fetch_all(&state.db).await? {
            products.insert(r.get("id"), (r.get("handle"), r.get("status")));
        }
    }
    let out: Vec<Value> = items
        .iter()
        .map(|i| {
            let p = s(i, "product_id").filter(|p| !p.is_empty()).and_then(|p| products.get(p).map(|x| (p, x)));
            let store_url = p
                .filter(|(_, (_, st))| st.as_deref() == Some("published"))
                .map(|(_, (h, _))| product_link(&state.cfg, h.as_deref()))
                .filter(|u| !u.is_empty());
            json!({
                "id": i.get("id").cloned().unwrap_or(Value::Null),
                "title": i.get("title").cloned().filter(|v| !v.is_null()).unwrap_or(json!("")),
                "product_id": p.map(|(id, _)| json!(id)).unwrap_or(Value::Null),
                "store_url": store_url.map(Value::String).unwrap_or(Value::Null),
            })
        })
        .collect();
    Ok(Some(json!({ "items": out })))
}
