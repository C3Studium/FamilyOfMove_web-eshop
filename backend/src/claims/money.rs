//! Peníze objednávky pro modul reklamací (`lib/claims/money.ts`, `refund-rules.ts`):
//! zachyceno / vráceno / zbývá a „pojistka proti skryté refundaci“ na nativním zrušení
//! objednávky (`requireRefundedBeforeCancel`).
//!
//! Objednávka je JSON ve tvaru `query.graph` (`store::orders::claims::order::load`).

use serde_json::Value;
use sqlx::PgPool;

use crate::{
    error::ApiResult,
    provoz::customer_email::to_number,
    store::orders::claims::rules::{captured_total, money_min0, request_refunded_total, round2, s, truthy, MONEY_EPSILON},
};

#[derive(Clone, Copy, Debug, Default)]
pub struct MoneyState {
    pub captured: f64,
    pub refunded: f64,
    pub remaining: f64,
}

fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// `capturedPayments` — zachycené a nezrušené platby.
pub fn captured_payments(order: &Value) -> Vec<&Value> {
    arr(order, "payment_collections")
        .iter()
        .flat_map(|c| arr(c, "payments").iter())
        .filter(|p| truthy(p.get("captured_at")) && !truthy(p.get("canceled_at")))
        .collect()
}

/// `paymentRemaining` — částka platby minus vratky.
pub fn payment_remaining(p: &Value) -> f64 {
    round2(to_number(p.get("amount")) - arr(p, "refunds").iter().map(|r| to_number(r.get("amount"))).sum::<f64>())
}

pub fn native_refunded_total(order: &Value) -> f64 {
    round2(captured_payments(order).iter().map(|p| arr(p, "refunds").iter().map(|r| to_number(r.get("amount"))).sum::<f64>()).sum())
}

/// `refundHistoryOf` — `metadata.refund_history` (jen objekty).
pub fn refund_history_of(order: &Value) -> Vec<Value> {
    order.get("metadata").and_then(|m| m.get("refund_history")).and_then(Value::as_array).map(|a| a.iter().filter(|e| e.is_object()).cloned().collect()).unwrap_or_default()
}

/// `refundedTotal` — větší z nativních vratek a (historie mimo žádosti + žádosti).
pub fn refunded_total(order: &Value, requests: &[Value]) -> f64 {
    let history = refund_history_of(order);
    let ids: Vec<&str> = requests.iter().filter_map(|r| s(r, "id")).collect();
    let other: f64 = history
        .iter()
        .filter(|e| match s(e, "return_request_id") {
            Some(id) if !id.is_empty() => !ids.contains(&id),
            _ => true,
        })
        .map(|e| to_number(e.get("amount")))
        .sum();
    let module: f64 = requests
        .iter()
        .map(|r| {
            let in_history: f64 = history.iter().filter(|e| s(e, "return_request_id").is_some() && s(e, "return_request_id") == s(r, "id")).map(|e| to_number(e.get("amount"))).sum();
            in_history.max(request_refunded_total(r))
        })
        .sum();
    round2(native_refunded_total(order).max(other + module))
}

pub fn money_state(order: &Value, requests: &[Value]) -> MoneyState {
    let captured = captured_total(order);
    let refunded = refunded_total(order, requests);
    MoneyState { captured, refunded, remaining: round2(captured - refunded).max(0.0) }
}

/// Všechny žádosti objednávky (`listReturnRequests({ order_id })`).
pub async fn order_requests(db: &PgPool, order_id: &str) -> ApiResult<Vec<Value>> {
    let rows = sqlx::query("select * from return_request where order_id = $1 and deleted_at is null order by id").bind(order_id).fetch_all(db).await?;
    Ok(rows.iter().map(|r| Value::Object(crate::db::row_json(r))).collect())
}

/// `cancelBlockedMessage` (částka celá, bez haléřů).
pub fn cancel_blocked_message(remaining: f64, currency: Option<&str>) -> String {
    format!(
        "Objednávka má zaplaceno {} — vrácení peněz vyřiďte v Reklamace a zrušení, pak ji zrušte.",
        money_min0(remaining.round(), currency.unwrap_or("czk"), "cs")
    )
}

/// `assertNoMoneyLeft` — `Some(hláška)`, když na objednávce zbývá zachycená částka.
pub async fn money_left_message(db: &PgPool, order_id: &str) -> ApiResult<Option<String>> {
    let Some(order) = crate::store::orders::claims::order::load(db, order_id).await? else { return Ok(None) };
    let requests = order_requests(db, order_id).await?;
    let state = money_state(&order, &requests);
    Ok((state.remaining > MONEY_EPSILON).then(|| cancel_blocked_message(state.remaining, s(&order, "currency_code"))))
}
