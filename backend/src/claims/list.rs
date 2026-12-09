//! `GET /admin/return-requests` — seznam žádostí modulu „Reklamace a zrušení“
//! (`backend/src/api/admin/return-requests/route.ts` + `enrichWithMoney` z `lib/claims/admin.ts`).
//!
//! Filtr: `status` (`pending` výchozí, `open`, `decided`, `all`, jinak jeden stav), `kind`,
//! `order_id`, `q` (číslo objednávky / e-mail / jméno, `#` na začátku se zahodí). Řádek je
//! entita žádosti (MikroORM: `refund_amount` řetězcem) + peníze objednávky ze všech jejích
//! žádostí, výchozí částka refundace, odeslané zboží a případ (`classifyClaimCase` nad
//! vlajkami `claimFlagsOf`).

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{money, request};
use crate::{
    admin::merchant_orders::suggested_refund_amount,
    checkout::legal::is_made_to_order_item,
    error::ApiResult,
    store::{
        catalog::query_pairs,
        orders::claims::{order as claim_order, rules::goods_shipped},
    },
    AppState,
};

const CLAIM_STATUSES: &[&str] = &["pending", "approved", "received", "resolved", "rejected", "cancelled"];
const CLAIM_KINDS: &[&str] = &["reklamace", "vraceni", "odstoupeni"];
const EDIT_REFUND_KIND: &str = "uprava";
const COMMISSION_CANCEL_KIND: &str = "zruseni_zakazky";

/// `asPositiveInt(value, fallback)`: `Number(x)` konečné a ≥ 0 → dolů, jinak výchozí.
fn as_positive_int(v: Option<&str>, fallback: i64) -> i64 {
    let Some(v) = v else { return fallback };
    let t = v.trim();
    // `Number("")` = 0
    if t.is_empty() {
        return 0;
    }
    // `inf`/`nan` Rust přečte, JS ne — obojí ale není konečné → výchozí hodnota.
    match t.parse::<f64>() {
        Ok(n) if n.is_finite() && n >= 0.0 => n.floor().min(i64::MAX as f64) as i64,
        _ => fallback,
    }
}

/// Vlajky případu (`claimFlagsOf`) — jen ty, které seznam potřebuje.
pub struct Flags {
    pub goods_shipped: bool,
    pub is_commission: bool,
    pub is_mixed: bool,
    pub nothing_captured: bool,
}

pub fn flags_of(order: &Value, captured: f64, has_production: bool) -> Flags {
    let items: Vec<&Value> = order.get("items").and_then(Value::as_array).map(|a| a.iter().filter(|i| !i.is_null()).collect()).unwrap_or_default();
    let mto = items.iter().filter(|i| is_made_to_order_item(i)).count();
    Flags {
        goods_shipped: goods_shipped(order),
        is_commission: has_production || mto > 0,
        is_mixed: mto > 0 && mto < items.len(),
        nothing_captured: captured <= crate::store::orders::claims::rules::MONEY_EPSILON,
    }
}

/// `classifyClaimCase` (`lib/claims/case.ts`).
pub fn classify(kind: Option<&str>, f: &Flags) -> &'static str {
    if kind == Some(EDIT_REFUND_KIND) {
        return "edit_refund";
    }
    if kind == Some(COMMISSION_CANCEL_KIND) {
        return "commission_cancel";
    }
    if !matches!(kind, Some("odstoupeni" | "vraceni")) {
        return "claim";
    }
    if f.is_mixed {
        return "mixed_cancel";
    }
    if f.is_commission {
        return "commission_cancel";
    }
    if f.goods_shipped {
        return if kind == Some("vraceni") { "return_shipped" } else { "withdrawal_shipped" };
    }
    if f.nothing_captured {
        "cancel_unpaid"
    } else {
        "cancel_paid_unshipped"
    }
}

/// `GET /admin/return-requests`.
pub async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let one = |k: &str| -> Result<Option<String>, ()> {
        let v: Vec<&String> = raw.iter().filter(|(x, _)| x == k).map(|(_, v)| v).collect();
        match v.as_slice() {
            [] => Ok(None),
            [v] => Ok(Some((*v).clone())),
            // pole z `qs` (`?x=1&x=2`) — vzácné, Medusa
            _ => Err(()),
        }
    };
    let (Ok(limit), Ok(offset), Ok(status), Ok(kind), Ok(q), Ok(order_id)) = (one("limit"), one("offset"), one("status"), one("kind"), one("q"), one("order_id")) else {
        let _ = req;
        return crate::error::ApiError::Invalid("Neplatný dotaz — parametr je uveden víckrát.".into()).into_response();
    };
    let limit = as_positive_int(limit.as_deref(), 50).min(200);
    let offset = as_positive_int(offset.as_deref(), 0);
    let status = status.unwrap_or_default();
    let kind = kind.filter(|k| CLAIM_KINDS.contains(&k.as_str()) || k == EDIT_REFUND_KIND);
    // `"#1234".replace(/^#/, "")` odstraní jen jeden znak
    let q: String = q.map(|q| { let t = q.trim(); t.strip_prefix('#').unwrap_or(t).chars().take(120).collect() }).unwrap_or_default();
    let order_id = order_id.map(|o| o.trim().to_string()).filter(|o| !o.is_empty());
    match list_inner(&state, limit, offset, &status, kind.as_deref(), &q, order_id.as_deref()).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn list_inner(state: &AppState, limit: i64, offset: i64, status: &str, kind: Option<&str>, q: &str, order_id: Option<&str>) -> ApiResult<Value> {
    let statuses: Option<Vec<String>> = match status {
        "all" => None,
        "open" => Some(vec!["pending".into(), "approved".into(), "received".into()]),
        "decided" => Some(vec!["approved".into(), "rejected".into()]),
        s if CLAIM_STATUSES.contains(&s) => Some(vec![s.into()]),
        _ => Some(vec!["pending".into()]),
    };
    let needle = (!q.is_empty()).then(|| format!("%{q}%"));
    let filter = "deleted_at is null and ($1::text[] is null or status = any($1)) and ($2::text is null or kind = $2) and ($3::text is null or order_id = $3)
                  and ($4::text is null or order_display_id ilike $4 or email ilike $4 or customer_name ilike $4)";
    let rows = sqlx::query(&format!("select *, refund_amount::text as refund_amount_text from return_request where {filter} order by created_at desc limit $5 offset $6"))
        .bind(&statuses)
        .bind(kind)
        .bind(order_id)
        .bind(&needle)
        .bind(limit)
        .bind(offset)
        .fetch_all(&state.db)
        .await?;
    let count: i64 = sqlx::query_scalar(&format!("select count(*) from return_request where {filter}"))
        .bind(&statuses)
        .bind(kind)
        .bind(order_id)
        .bind(&needle)
        .fetch_one(&state.db)
        .await?;
    let requests: Vec<Value> = rows.iter().map(|r| request::entity(r, None)).collect();
    let enriched = enrich_with_money(state, requests).await?;
    Ok(json!({ "return_requests": enriched, "count": count, "limit": limit, "offset": offset }))
}

/// `enrichWithMoney` — peníze, výchozí částka, odeslání a případ ke každému řádku.
pub async fn enrich_with_money(state: &AppState, requests: Vec<Value>) -> ApiResult<Vec<Value>> {
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let mut order_ids: Vec<String> = Vec::new();
    for r in &requests {
        if let Some(o) = s(r, "order_id").filter(|o| !o.is_empty()) {
            if !order_ids.contains(&o) {
                order_ids.push(o);
            }
        }
    }
    let mut orders: HashMap<String, Value> = HashMap::new();
    let mut siblings: HashMap<String, Vec<Value>> = HashMap::new();
    let mut production: HashMap<String, bool> = HashMap::new();
    for id in &order_ids {
        if let Some(o) = claim_order::load(&state.db, id).await? {
            orders.insert(id.clone(), o);
        }
        siblings.insert(id.clone(), money::order_requests(&state.db, id).await?);
        let has: bool = sqlx::query_scalar("select exists(select 1 from production_order where order_id = $1 and deleted_at is null)").bind(id).fetch_one(&state.db).await?;
        production.insert(id.clone(), has);
    }
    Ok(requests
        .into_iter()
        .map(|request| {
            let oid = s(&request, "order_id").unwrap_or_default();
            let order = orders.get(&oid);
            let own = [request.clone()];
            let sibs: &[Value] = siblings.get(&oid).filter(|v| !v.is_empty()).map(Vec::as_slice).unwrap_or(&own);
            let st = order.map(|o| money::money_state(o, sibs)).unwrap_or_default();
            let flags = order.map(|o| flags_of(o, st.captured, production.get(&oid).copied().unwrap_or(false)));
            let case = flags.as_ref().map(|f| classify(request.get("kind").and_then(Value::as_str), f));
            let mut m: Map<String, Value> = request.as_object().cloned().unwrap_or_default();
            m.insert("currency_code".into(), order.and_then(|o| o.get("currency_code")).filter(|v| !v.is_null()).cloned().unwrap_or(json!("czk")));
            m.insert("captured_total".into(), crate::db::num_json(st.captured));
            m.insert("refunded_total".into(), crate::db::num_json(st.refunded));
            m.insert("remaining".into(), crate::db::num_json(st.remaining));
            m.insert("suggested_amount".into(), crate::db::num_json(suggested_refund_amount(st.remaining, request.get("line_items"))));
            m.insert("goods_shipped".into(), json!(flags.as_ref().is_some_and(|f| f.goods_shipped)));
            m.insert("case".into(), case.map(|c| json!(c)).unwrap_or(Value::Null));
            m.insert("is_commission".into(), json!(flags.as_ref().is_some_and(|f| f.is_commission)));
            m.insert("is_mixed".into(), json!(flags.as_ref().is_some_and(|f| f.is_mixed)));
            Value::Object(m)
        })
        .collect())
}
