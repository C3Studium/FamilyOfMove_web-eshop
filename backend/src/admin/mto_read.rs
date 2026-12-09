//! Zakázky a iDoklad v adminu — čtení (admin díl 5):
//!
//! - `GET /admin/made-to-order/products/:id` — výrobní profil výrobku, profily provedení
//!   a výrobek (`query.graph` s `variants.*`),
//! - `GET /admin/made-to-order/orders/:id` — zakázky objednávky s penězi (`commissionMoney`),
//!   zadáním zákazníka po kusech a řádkem objednávky,
//! - `GET /admin/idoklad/orders/:id` — uložený stav faktur v metadatech objednávky
//!   (iDoklad se nevolá).

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{merchant_orders::{epsilon_for, jn, js_number, round2, DOBIRKA_PROVIDER_ID}, wb::module_rows};
use crate::{
    error::{ApiError, ApiResult},
    provoz::customer_email::to_number,
    proxy,
    AppState,
};

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn present(v: Option<&Value>) -> bool {
    v.is_some_and(|v| !v.is_null())
}

// ── GET /admin/made-to-order/products/:id ────────────────────────────────────────

pub async fn product(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = vec![("fields".to_string(), "id,title,handle,thumbnail,status,*variants".to_string())];
    let product = match super::retrieve_row(&state, &super::catalog::PRODUCTS, &id, &raw, &[]).await {
        Ok(p) => p,
        Err(_) => return proxy::forward(&state, req).await,
    };
    let r: ApiResult<Value> = async {
        let profiles = module_rows(&state.db, "product_production_profile", "").await?;
        let profile = profiles.into_iter().find(|p| s(p, "product_id") == Some(id.as_str()));
        let ids: Vec<String> = product.as_ref().and_then(|p| p.get("variants")).and_then(Value::as_array).map(|a| a.iter().filter_map(|v| s(v, "id").map(str::to_string)).collect()).unwrap_or_default();
        let variants: Vec<Value> = module_rows(&state.db, "variant_production_profile", "").await?.into_iter().filter(|v| s(v, "variant_id").is_some_and(|x| ids.iter().any(|i| i == x))).collect();
        Ok(json!({ "product": { "profile": profile, "variants": variants, "product": product } }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/made-to-order/orders/:id ──────────────────────────────────────────

const MTO_ORDER_FIELDS: &[&str] = &[
    "id",
    "items.id",
    "items.title",
    "items.product_title",
    "items.variant_title",
    "items.thumbnail",
    "items.metadata",
    "items.variant_id",
    "items.product_id",
    "items.product.metadata",
    "items.quantity",
    "items.raw_quantity",
    "items.detail.quantity",
    "items.detail.raw_quantity",
    "shipping_methods.data",
    "shipping_methods.name",
    "shipping_methods.shipping_option_id",
];

/// `commissionMoney(po, requests)` — částky, které detail zakázky ukazuje.
pub fn commission_money(po: &Value, requests: &[Value]) -> Map<String, Value> {
    let tn = |k: &str| to_number(po.get(k));
    let legacy = !present(po.get("line_item_id"));
    let checkout_extras = if legacy || !present(po.get("line_total")) { 0.0 } else { round2(tn("original_total") - tn("line_total")).max(0.0) };
    let agreed_extras = round2(tn("shipping_total") + tn("packaging_total"));
    let extras_total = round2(checkout_extras + agreed_extras);
    let extras_paid = extras_total.min(round2(tn("order_extras_paid")).max(0.0));
    let total = to_number(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total")));
    let mut p = po.clone();
    p["payment_requests"] = Value::Array(requests.to_vec());
    let outstanding = round2(super::merchant_orders::production_outstanding(Some(&p)).max(0.0));
    let extras_outstanding = outstanding.min(round2(extras_total - extras_paid).max(0.0));
    let mut m = Map::new();
    m.insert("item_total".into(), jn(round2(total - checkout_extras).max(0.0)));
    m.insert("extras_total".into(), jn(extras_total));
    m.insert("extras_outstanding".into(), jn(extras_outstanding));
    m.insert("item_outstanding".into(), jn(round2((outstanding - extras_outstanding).max(0.0))));
    m.insert("carries_order_extras".into(), json!(extras_total > 0.0));
    m
}

/// `sortCommissions` — podle `created_at`, pak `id`.
fn sort_commissions(v: &mut [Value]) {
    let t = |x: &Value| s(x, "created_at").and_then(|c| chrono::DateTime::parse_from_rfc3339(c).ok()).map(|d| d.timestamp_millis()).unwrap_or(0);
    v.sort_by(|a, b| t(a).cmp(&t(b)).then_with(|| s(a, "id").unwrap_or("").cmp(s(b, "id").unwrap_or(""))));
}

pub async fn mto_order(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let mut commissions: Vec<Value> = module_rows(pool, "production_order", "").await?.into_iter().filter(|p| s(p, "order_id") == Some(id.as_str())).collect();
    sort_commissions(&mut commissions);
    if commissions.is_empty() {
        return Ok(Json(json!({ "production_order": null, "production_orders": [] })));
    }
    let ids: Vec<String> = commissions.iter().filter_map(|c| s(c, "id").map(str::to_string)).collect();
    let mut by_c: HashMap<String, Vec<Value>> = ids.iter().map(|i| (i.clone(), vec![])).collect();
    for r in sqlx::query("select * from production_payment_request where production_order_id = any($1) and deleted_at is null order by created_at, id").bind(&ids).fetch_all(pool).await? {
        let v = Value::Object(crate::db::row_json(&r));
        by_c.entry(s(&v, "production_order_id").unwrap_or_default().to_string()).or_default().push(v);
    }
    let order = crate::checkout::graph::order(pool, &id, MTO_ORDER_FIELDS).await.ok().flatten();
    let order_v = order.clone().map(Value::Object);
    let pure = order_v.as_ref().is_some_and(crate::store::orders::claims::rules::all_made_to_order);
    let pickup = order_v.as_ref().is_some_and(super::merchant_orders::is_personal_pickup);
    let first_method = order_v.as_ref().and_then(|o| o.get("shipping_methods")).and_then(Value::as_array).and_then(|a| a.first()).cloned();
    let rows: Vec<Value> = commissions
        .iter()
        .map(|po| {
            let payments = by_c.get(s(po, "id").unwrap_or_default()).cloned().unwrap_or_default();
            let paid: f64 = payments.iter().filter(|p| s(p, "status") == Some("paid")).fold(0.0, |a, p| a + to_number(p.get("amount")));
            let surcharge = to_number(po.get("surcharge"));
            let extras = to_number(po.get("shipping_total")) + to_number(po.get("packaging_total"));
            let final_total = to_number(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total"))) + surcharge + extras;
            let outstanding = (final_total - paid).max(0.0);
            let can_fulfill = matches!(s(po, "stage"), Some("ready_to_ship" | "completed")) && outstanding <= 0.005;
            let money = commission_money(po, &payments);
            let line = order.as_ref().and_then(|o| crate::checkout::documents::commission_line_of(o, po)).cloned();
            let source: Vec<Value> = if present(po.get("line_item_id")) && s(po, "line_item_id") != Some("") {
                line.iter().cloned().collect()
            } else {
                order_v.as_ref().and_then(|o| o.get("items")).and_then(Value::as_array).cloned().unwrap_or_default()
            };
            let mut photos: Vec<String> = vec![];
            let mut spec: Option<String> = None;
            let mut pieces: Vec<Value> = vec![];
            for item in &source {
                let Some(mto) = item.pointer("/metadata/made_to_order").filter(|m| m.is_object()) else { continue };
                if let Some(a) = mto.get("photos").and_then(Value::as_array) {
                    photos.extend(a.iter().filter_map(|u| u.as_str().filter(|u| !u.is_empty()).map(str::to_string)));
                }
                let sp = mto.get("specification").and_then(Value::as_str).or_else(|| mto.get("note").and_then(Value::as_str));
                if let Some(sp) = sp.filter(|x| !x.trim().is_empty()) {
                    if spec.is_none() {
                        spec = Some(sp.trim().to_string());
                    }
                }
                let qty = match item.get("quantity") {
                    None | Some(Value::Null) => 1.0,
                    q => js_number(q),
                };
                for (sp, ph) in crate::checkout::workshop::read_pieces(item.get("metadata"), qty) {
                    pieces.push(json!({ "specification": sp, "photos": ph }));
                }
            }
            let mut m = po.as_object().cloned().unwrap_or_default();
            m.insert("surcharge".into(), jn(surcharge));
            m.insert("final_total".into(), jn(final_total));
            m.insert(
                "payment_requests".into(),
                Value::Array(
                    payments
                        .iter()
                        .map(|p| {
                            let mut x = p.as_object().cloned().unwrap_or_default();
                            x.insert("is_deposit".into(), json!(crate::checkout::documents::is_deposit_request(p)));
                            Value::Object(x)
                        })
                        .collect(),
                ),
            );
            m.insert("paid_amount".into(), jn(paid));
            m.insert("outstanding_amount".into(), jn(outstanding));
            m.insert("can_fulfill".into(), json!(can_fulfill));
            let lt = s(po, "line_title").map(str::trim).filter(|t| !t.is_empty()).map(|_| po["line_title"].clone());
            let line_title = lt
                .or_else(|| line.as_ref().and_then(|l| l.get("product_title")).filter(|v| super::merchant_orders::truthy(Some(v))).cloned())
                .or_else(|| line.as_ref().and_then(|l| l.get("title")).filter(|v| super::merchant_orders::truthy(Some(v))).cloned())
                .unwrap_or(Value::Null);
            m.insert("line_title".into(), line_title);
            m.insert("line_variant_title".into(), line.as_ref().and_then(|l| l.get("variant_title")).cloned().unwrap_or(Value::Null));
            m.insert("line_thumbnail".into(), line.as_ref().and_then(|l| l.get("thumbnail")).cloned().unwrap_or(Value::Null));
            m.insert("item_total".into(), money["item_total"].clone());
            m.insert("item_outstanding".into(), money["item_outstanding"].clone());
            m.insert("order_extras_total".into(), money["extras_total"].clone());
            m.insert("order_extras_outstanding".into(), money["extras_outstanding"].clone());
            m.insert("carries_order_extras".into(), money["carries_order_extras"].clone());
            m.insert("customer_photos".into(), json!(photos));
            m.insert("customer_pieces".into(), Value::Array(pieces));
            m.insert("customer_specification".into(), spec.map(Value::String).or_else(|| po.get("customer_note").filter(|v| !v.is_null()).cloned()).unwrap_or(Value::Null));
            m.insert("pure_commission".into(), json!(pure));
            m.insert("personal_pickup".into(), json!(pickup));
            m.insert("order_shipping_option_id".into(), first_method.as_ref().and_then(|f| f.get("shipping_option_id")).cloned().unwrap_or(Value::Null));
            m.insert("order_shipping_name".into(), first_method.as_ref().and_then(|f| f.get("name")).cloned().unwrap_or(Value::Null));
            let agreed_price = if present(po.get("line_total")) { to_number(po.get("line_total")) <= 0.005 } else { to_number(po.get("original_total")) <= 0.005 };
            m.insert("price_on_request".into(), json!(agreed_price));
            let at = po.get("agreed_total").map(|v| v.get("value").cloned().unwrap_or_else(|| v.clone()));
            let at = js_number(at.as_ref().filter(|v| !v.is_null()).or(Some(&json!(0))));
            m.insert("agreed_price_sent_at".into(), if at > 0.0 { po.get("final_total_confirmed_at").cloned().unwrap_or(Value::Null) } else { Value::Null });
            Value::Object(m)
        })
        .collect();
    Ok(Json(json!({ "production_order": rows[0], "production_orders": rows })))
}

// ── GET /admin/idoklad/orders/:id ───────────────────────────────────────────────

const INVOICE_FIELDS: &str = "id,display_id,email,currency_code,total,shipping_total,metadata,*items,*shipping_methods,*billing_address,*shipping_address,customer.first_name,customer.last_name,*payment_collections,*payment_collections.payments";

fn invoice_state(meta: Option<&Value>, prefix: &str) -> Value {
    let get = |k: &str| meta.and_then(|m| m.get(format!("idoklad_{prefix}{k}")));
    let text = |k: &str| get(k).and_then(Value::as_str).filter(|t| !t.trim().is_empty()).map(|t| json!(t)).unwrap_or(Value::Null);
    let n = js_number(get("invoice_id"));
    json!({
        "invoice_id": if n.is_finite() && n > 0.0 { jn(n) } else { Value::Null },
        "invoice_number": text("invoice_number"),
        "pdf_url": text("invoice_pdf_url"),
        "issued_at": text("invoice_issued_at"),
        "paid_at": text("invoice_paid_at"),
        "error": text("invoice_error"),
    })
}

pub async fn idoklad_order(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let Some(mut plan) = super::orders::plan(Some(INVOICE_FIELDS), false, super::orders::RETRIEVE_DEFAULTS) else { return proxy::forward(&state, req).await };
    plan.packaging_under_products = false;
    let r: ApiResult<Value> = async {
        let rows: Vec<_> = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(&id).fetch_all(&state.db).await?.iter().map(crate::db::row_json).collect();
        let Some(order) = super::orders::build(&state, rows, &plan, None, false).await?.into_iter().next() else {
            return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
        };
        let cfg = crate::integrations::idoklad::Config::from_env();
        let meta = order.get("metadata");
        // `idoklad_invoice_*`, doplatek zakázky `idoklad_balance_invoice_*`.
        let main = invoice_state(meta, "");
        let balance = invoice_state(meta, "balance_");
        let balance = if balance["invoice_id"].is_null() && balance["invoice_number"].is_null() && balance["error"].is_null() { Value::Null } else { balance };
        let pcs = order.get("payment_collections").and_then(Value::as_array).cloned().unwrap_or_default();
        let dobirka = pcs.iter().any(|c| c.get("payments").and_then(Value::as_array).is_some_and(|ps| ps.iter().any(|p| s(p, "provider_id") == Some(DOBIRKA_PROVIDER_ID))));
        let captured: f64 = pcs.iter().fold(0.0, |a, c| a + to_number(c.get("captured_amount")));
        let fully = captured >= to_number(order.get("total")) - epsilon_for(s(&order, "currency_code"));
        Ok(json!({
            "configured": cfg.is_some(),
            "test_mode": cfg.as_ref().is_some_and(|c| c.test_mode),
            "invoice": main,
            "balance_invoice": balance,
            "dobirka": dobirka,
            "fully_captured": fully,
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `commissionMoney` pro e-maily: (cena položky, příplatek, záloha bez extra, zbývá za položku).
pub fn commission_money_full(po: &Value, requests: &[Value]) -> (f64, f64, f64, f64) {
    let tn = |k: &str| to_number(po.get(k));
    let legacy = !present(po.get("line_item_id"));
    let checkout_extras = if legacy || !present(po.get("line_total")) { 0.0 } else { round2(tn("original_total") - tn("line_total")).max(0.0) };
    let agreed_extras = round2(tn("shipping_total") + tn("packaging_total"));
    let extras_total = round2(checkout_extras + agreed_extras);
    let extras_paid = extras_total.min(round2(tn("order_extras_paid")).max(0.0));
    let total = to_number(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total")));
    let deposit_raw = round2(requests.iter().filter(|r| s(r, "type") == Some("deposit") && s(r, "status") == Some("paid")).fold(0.0, |a, r| a + to_number(r.get("amount"))));
    let mut p = po.clone();
    p["payment_requests"] = Value::Array(requests.to_vec());
    let outstanding = round2(super::merchant_orders::production_outstanding(Some(&p)).max(0.0));
    let extras_outstanding = outstanding.min(round2(extras_total - extras_paid).max(0.0));
    (round2(total - checkout_extras).max(0.0), round2(tn("surcharge")), round2(deposit_raw - extras_paid).max(0.0), round2((outstanding - extras_outstanding).max(0.0)))
}

// ── GET /admin/made-to-order/orders ─────────────────────────────────────────────

/// `PRODUCTION_STAGE_ORDER` — fáze, jak jimi majitelka prochází, koncové na konci.
pub const PRODUCTION_STAGE_ORDER: [&str; 7] = ["specification_pending", "confirmed", "in_production", "awaiting_balance", "ready_to_ship", "completed", "cancelled"];

/// `query.graph` objednávek fronty — jen co řádek potřebuje.
const QUEUE_ORDER_FIELDS: &[&str] = &["id", "display_id", "email", "created_at", "customer.first_name", "customer.last_name", "shipping_methods.data"];

/// `x === null || x === undefined ? null : toNumber(x)`.
fn num_or_null(v: Option<&Value>) -> Value {
    if present(v) { jn(to_number(v)) } else { Value::Null }
}

/// `x ?? null`.
fn or_null(v: Option<&Value>) -> Value {
    v.filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null)
}

/// Fronta zakázek (`admin/made-to-order/orders/route.ts`, §7.2, §22): zakázky po stránkách
/// (`created_at` sestupně, `limit` ≤ 200, výchozí 100), u každé peníze z žádostí o platbu
/// (`commissionMoney`, `outstandingFor`), zákazník a číslo z nativní objednávky, osobní
/// odběr, cena po domluvě; `summary` = počty zakázek v každé fázi.
pub async fn queue(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let raw = crate::store::catalog::query_pairs(&req);
    let limit = super::merchant_orders::as_positive_int(&raw, "limit", 100).min(200);
    let offset = super::merchant_orders::as_positive_int(&raw, "offset", 0);
    // `typeof stage === "string"` a známá fáze, jinak bez filtru.
    let stage = super::merchant_orders::single_param(&raw, "stage").filter(|s| PRODUCTION_STAGE_ORDER.contains(s));

    // `listAndCountProductionOrders(filter, { take, skip, order: { created_at: "DESC" } })`.
    let filter = if stage.is_some() { " and stage = $1" } else { "" };
    let list_sql = format!("select * from production_order where deleted_at is null{filter} order by created_at desc limit {limit} offset {offset}");
    let count_sql = format!("select count(*)::bigint from production_order where deleted_at is null{filter}");
    let (rows, count): (Vec<sqlx::postgres::PgRow>, i64) = match stage {
        Some(st) => (sqlx::query(&list_sql).bind(st).fetch_all(pool).await?, sqlx::query_scalar(&count_sql).bind(st).fetch_one(pool).await?),
        None => (sqlx::query(&list_sql).fetch_all(pool).await?, sqlx::query_scalar(&count_sql).fetch_one(pool).await?),
    };
    let productions: Vec<Value> = rows.iter().map(|r| Value::Object(crate::db::row_json(r))).collect();

    let ids: Vec<String> = productions.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let requests = super::wb::requests_by_production(pool, &ids).await?;

    // Zakázka nemá vlastní údaje zákazníka — je nadstavbou nativní objednávky.
    let order_ids: Vec<String> = productions.iter().filter_map(|p| s(p, "order_id").map(str::to_string)).collect();
    let mut order_by_id: HashMap<String, Value> = HashMap::new();
    if !order_ids.is_empty() {
        let plan = crate::checkout::graph::plan(QUEUE_ORDER_FIELDS).ok_or_else(|| ApiError::Other(anyhow::anyhow!("graph: nepodporovaná pole fronty zakázek")))?;
        let rows: Vec<_> = sqlx::query(r#"select t.* from "order" t where t.id = any($1) and t.deleted_at is null"#).bind(&order_ids).fetch_all(pool).await?.iter().map(crate::db::row_json).collect();
        for o in super::orders::build_pool(pool, rows, &plan, None, false).await? {
            if let Some(id) = s(&o, "id") {
                order_by_id.insert(id.to_string(), o);
            }
        }
    }

    let empty: Vec<Value> = vec![];
    let rows: Vec<Value> = productions
        .iter()
        .map(|po| {
            let reqs = requests.get(s(po, "id").unwrap_or_default()).unwrap_or(&empty);
            let paid = reqs.iter().filter(|r| s(r, "status") == Some("paid")).fold(0.0, |a, r| a + to_number(r.get("amount")));
            let agreed = to_number(po.get("agreed_total").filter(|v| !v.is_null()).or(po.get("original_total")));
            let surcharge = to_number(po.get("surcharge"));
            let order = s(po, "order_id").and_then(|id| order_by_id.get(id));
            let text = |o: Option<&Value>| o.filter(|v| super::merchant_orders::truthy(Some(v))).map(crate::body::js_string);
            let customer = order.and_then(|o| o.get("customer"));
            let name = [text(customer.and_then(|c| c.get("first_name"))), text(customer.and_then(|c| c.get("last_name")))].into_iter().flatten().collect::<Vec<_>>().join(" ");
            let name = name.trim();
            let customer_name = if !name.is_empty() {
                json!(name)
            } else {
                order.and_then(|o| o.get("email")).filter(|e| super::merchant_orders::truthy(Some(e))).cloned().unwrap_or(Value::Null)
            };
            let open_balance = reqs.iter().any(|r| s(r, "type") == Some("balance") && matches!(s(r, "status"), Some("draft" | "pending" | "sent")));
            let money = commission_money(po, reqs);
            let siblings = productions.iter().filter(|c| c.get("order_id") == po.get("order_id")).count();
            // `isPersonalPickupOrder(order)` nad `shipping_methods.data` (jiná pole dotaz nečte).
            let pickup = order.is_some_and(|o| {
                let methods: Vec<Value> = o.get("shipping_methods").and_then(Value::as_array).map(|a| a.iter().map(|m| json!({ "data": m.get("data").cloned().unwrap_or(Value::Null) })).collect()).unwrap_or_default();
                super::merchant_orders::is_personal_pickup(&json!({ "shipping_methods": methods }))
            });
            let agreed_price = if present(po.get("line_total")) { to_number(po.get("line_total")) <= 0.005 } else { to_number(po.get("original_total")) <= 0.005 };
            let currency = po.get("currency_code").filter(|v| super::merchant_orders::truthy(Some(v))).map(crate::body::js_string).unwrap_or_else(|| "czk".into());
            json!({
                "id": po["id"],
                "order_id": po["order_id"],
                "display_id": or_null(order.and_then(|o| o.get("display_id"))),
                "customer_name": customer_name,
                "created_at": order.and_then(|o| o.get("created_at")).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| or_null(po.get("created_at"))),
                "stage": po["stage"],
                "price_on_request": agreed_price,
                "currency_code": currency,
                "line_item_id": or_null(po.get("line_item_id")),
                "line_title": or_null(po.get("line_title")),
                "line_quantity": num_or_null(po.get("line_quantity")),
                "item_total": money["item_total"],
                "item_outstanding": money["item_outstanding"],
                "carries_order_extras": money["carries_order_extras"],
                "commissions_in_order": siblings,
                "agreed_total": jn(agreed),
                "surcharge": jn(surcharge),
                "paid_total": jn(paid),
                "outstanding": jn(super::wb::outstanding_for(po, reqs)),
                "deposit_percentage": jn(to_number(po.get("deposit_percentage"))),
                "deposit_amount": num_or_null(po.get("deposit_amount")),
                "production_start_notified_at": or_null(po.get("production_start_notified_at")),
                "cancelled_by": or_null(po.get("cancelled_by")),
                "cancellation_phase": or_null(po.get("cancellation_phase")),
                "cancellation_refund_amount": num_or_null(po.get("cancellation_refund_amount")),
                "confirmation_pdf_url": or_null(po.get("confirmation_pdf_url")),
                "confirmation_sent_at": or_null(po.get("confirmation_sent_at")),
                "has_open_balance_request": open_balance,
                "balance_requested_at": or_null(po.get("balance_requested_at")),
                "estimated_completion_at": or_null(po.get("estimated_completion_at")),
                "customer_note": or_null(po.get("customer_note")),
                "internal_note": or_null(po.get("internal_note")),
                "is_personal_pickup": pickup,
            })
        })
        .collect();

    // Počty ve všech fázích, ať stránka popíše oddíly bez načítání každého.
    let mut per_stage: HashMap<String, i64> = HashMap::new();
    for r in sqlx::query("select stage::text as stage, count(*)::bigint as n from production_order where deleted_at is null group by stage").fetch_all(pool).await? {
        use sqlx::Row as _;
        per_stage.insert(r.get::<Option<String>, _>("stage").unwrap_or_default(), r.get("n"));
    }
    let mut summary = Map::new();
    for st in PRODUCTION_STAGE_ORDER {
        summary.insert(st.into(), json!(per_stage.get(st).copied().unwrap_or(0)));
    }

    Ok(Json(json!({
        "production_orders": rows,
        "count": count,
        "limit": limit,
        "offset": offset,
        "summary": summary,
    })))
}
