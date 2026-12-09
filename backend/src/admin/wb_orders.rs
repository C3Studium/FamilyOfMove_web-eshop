//! Objednávky a Zákazníci v Produkty+ (`backend/src/api/admin/workbench/**`, admin díl 5):
//!
//! - `GET /admin/workbench/orders` (+ `/statistics`) — objednávka × platby × fáze × zakázky,
//! - `GET /admin/workbench/customers` (+ `/statistics`, `/:id`, `/:id/emails`) — lidé
//!   (záznamy se stejným e-mailem, hosté se stejným jménem a telefonem) s útratou a dluhem,
//! - `GET /admin/workbench/discounts` — slevové kódy, kampaně, sezónní výběry a ceníky
//!   se statistikou z posledních 1000 objednávek.
//!
//! Objednávky jako `query.graph` (`orders::build` — součty, položky, platby). Datum
//! v `query.graph` je `Date`: `String(created_at)` dává „Sat Dec 05 2026 …“ — kde ho Medusa
//! srovnává jako text, Rust taky (`js_date_str`).

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Datelike, Utc};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row as _};

use super::{
    merchant_orders::{is_personal_pickup, jn, js_number, round2, truthy},
    orders::{self, LIST_DEFAULTS},
    wb::{js_slice, module_rows, num_or, outstanding_for, qs, requests_by_production},
};
use crate::{
    db::{iso, row_json},
    error::{ApiError, ApiResult},
    provoz::customer_email::to_number,
    store::catalog::query_pairs,
    AppState,
};

type Obj = Map<String, Value>;

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn arr<'a>(v: Option<&'a Value>) -> &'a [Value] {
    v.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// `String(date)` v JS (Node, TZ=UTC): „Sat Dec 05 2026 18:55:10 GMT+0000 (Coordinated Universal Time)“.
pub fn js_date_str(iso_str: &str) -> String {
    match DateTime::parse_from_rfc3339(iso_str) {
        Ok(d) => d.with_timezone(&Utc).format("%a %b %d %Y %H:%M:%S GMT+0000 (Coordinated Universal Time)").to_string(),
        Err(_) => iso_str.to_string(),
    }
}

/// Měsíc `YYYY-MM` (Node s TZ=UTC).
fn month_key(t: DateTime<Utc>) -> String {
    format!("{}-{:02}", t.year(), t.month())
}

/// Posledních 12 měsíců (`date.setMonth(date.getMonth() - i)`), nejstarší první.
fn last_months(now: DateTime<Utc>, n: i32) -> Vec<String> {
    (0..n).rev().map(|i| month_key(months_back(now, i))).collect()
}

/// `setMonth` s přetečením dne jako v JS.
fn months_back(now: DateTime<Utc>, n: i32) -> DateTime<Utc> {
    let total = now.year() * 12 + now.month0() as i32 - n;
    let (y, m0) = (total.div_euclid(12), total.rem_euclid(12) as u32);
    let first = chrono::NaiveDate::from_ymd_opt(y, m0 + 1, 1).expect("platné datum");
    (first + chrono::Duration::days(i64::from(now.day()) - 1)).and_time(now.time()).and_utc()
}

// ── objednávky jako `query.graph` ───────────────────────────────────────────────

/// Objednávky podle id (v pořadí `ids`) s poli `fields`; u metod dopravy doplní
/// `shipping_option.provider_id` (odkaz na možnost dopravy).
pub async fn graph_orders(state: &AppState, ids: &[String], fields: &str, with_option: bool) -> ApiResult<Option<Vec<Value>>> {
    if ids.is_empty() {
        return Ok(Some(vec![]));
    }
    let Some(mut plan) = orders::plan(Some(fields), true, LIST_DEFAULTS) else { return Ok(None) };
    plan.packaging_under_products = false;
    let rows: Vec<_> = sqlx::query(r#"select * from "order" where id = any($1) and deleted_at is null"#).bind(ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let built = orders::build(state, rows, &plan, None, true).await?;
    finish_graph_orders(state, ids, built, with_option).await.map(Some)
}

/// Řádky přesně jako `query.graph` (bez doplňků workflow seznamu adminu) — `raw` v režimu
/// expert (`?expert=1`).
async fn graph_orders_raw(state: &AppState, ids: &[String], fields: &str, with_option: bool) -> ApiResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let list: Vec<&str> = fields.split(',').filter(|f| !f.is_empty()).collect();
    let Some(plan) = crate::checkout::graph::plan(&list) else {
        return Err(ApiError::Other(anyhow::anyhow!("query.graph objednávek: nepodporovaná pole")));
    };
    let rows: Vec<_> = sqlx::query(r#"select * from "order" where id = any($1) and deleted_at is null"#).bind(ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let built = orders::build_pool(&state.db, rows, &plan, None, true).await?;
    finish_graph_orders(state, ids, built, with_option).await
}

/// Pořadí podle `ids` + `shipping_methods.shipping_option.provider_id` (odkaz na možnost dopravy).
async fn finish_graph_orders(state: &AppState, ids: &[String], built: Vec<Value>, with_option: bool) -> ApiResult<Vec<Value>> {
    let mut by_id: HashMap<String, Value> = built.into_iter().filter_map(|o| s(&o, "id").map(str::to_string).map(|id| (id, o.clone()))).collect();
    if with_option {
        let opt_ids: Vec<String> = by_id.values().flat_map(|o| arr(o.get("shipping_methods")).iter().filter_map(|m| s(m, "shipping_option_id").map(str::to_string))).collect();
        let providers: HashMap<String, Option<String>> = sqlx::query("select id, provider_id from shipping_option where id = any($1) and deleted_at is null")
            .bind(&opt_ids)
            .fetch_all(&state.db)
            .await?
            .iter()
            .map(|r| (r.get("id"), r.get("provider_id")))
            .collect();
        for o in by_id.values_mut() {
            if let Some(ms) = o.get_mut("shipping_methods").and_then(Value::as_array_mut) {
                for m in ms {
                    let opt = s(m, "shipping_option_id").and_then(|id| providers.get(id).map(|p| (id.to_string(), p.clone())));
                    if let Some(mo) = m.as_object_mut() {
                        match opt {
                            Some((id, p)) => {
                                mo.insert("shipping_option".into(), json!({ "id": id, "provider_id": p }));
                            }
                            None => {
                                mo.insert("shipping_option".into(), Value::Null);
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
}

/// Id objednávek (bez smazaných) podle podmínky, nejnovější první.
async fn order_ids(pool: &PgPool, cond: &str, binds: &[Vec<String>], limit: Option<i64>, offset: i64) -> ApiResult<(Vec<String>, i64)> {
    let lim = limit.map(|l| format!(" limit {l} offset {offset}")).unwrap_or_default();
    let sql = format!(r#"select id from "order" where deleted_at is null{cond} order by created_at desc, id{lim}"#);
    let mut q = sqlx::query_scalar::<_, String>(&sql);
    for b in binds {
        q = q.bind(b);
    }
    let ids = q.fetch_all(pool).await?;
    let csql = format!(r#"select count(*) from "order" where deleted_at is null{cond}"#);
    let mut c = sqlx::query_scalar::<_, i64>(&csql);
    for b in binds {
        c = c.bind(b);
    }
    Ok((ids, c.fetch_one(pool).await?))
}

fn group_by(rows: &[Value], key: &str) -> HashMap<String, Vec<Value>> {
    let mut m: HashMap<String, Vec<Value>> = HashMap::new();
    for r in rows {
        m.entry(s(r, key).unwrap_or_default().to_string()).or_default().push(r.clone());
    }
    m
}

// ── GET /admin/workbench/orders ─────────────────────────────────────────────────

const WB_ORDER_FIELDS: &str = "id,display_id,status,email,currency_code,created_at,total,customer.id,customer.first_name,customer.last_name,\
billing_address.first_name,billing_address.last_name,shipping_address.first_name,shipping_address.last_name,version,items.*,shipping_methods.*,\
shipping_methods.name,fulfillments.id,fulfillments.shipped_at,fulfillments.delivered_at,fulfillments.canceled_at,\
payment_collections.payments.amount,payment_collections.payments.captured_at,payment_collections.payments.refunds.amount";

/// `limit` / `offset` jako kladná celá čísla (záporné, desetinné… stránkování neumí → 400).
fn int_ok(v: f64) -> bool {
    v.is_finite() && v.fract() == 0.0 && v >= 0.0
}

/// Zdroj „nepodporovaných polí“ v pevném výběru — nenastane; kdyby ano, 500 (ne Medusa).
fn no_plan() -> ApiError {
    ApiError::Other(anyhow::anyhow!("objednávky Produkty+: nepodporovaná pole výběru"))
}

pub async fn orders(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let limit = num_or(&raw, "limit", 50.0).min(200.0);
    let offset = num_or(&raw, "offset", 0.0).max(0.0);
    if !int_ok(limit) || limit == 0.0 || !int_ok(offset) {
        return ApiError::Invalid("limit a offset musí být nezáporná celá čísla.".into()).into_response();
    }
    let expert = qs(&raw, "expert").as_deref() == Some("1");
    match orders_inner(&state, &raw, limit as i64, offset as i64, expert).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(e) => e.into_response(),
    }
}

async fn orders_inner(state: &AppState, raw: &[(String, String)], limit: i64, offset: i64, expert: bool) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let stage = qs(raw, "stage");
    let search = qs(raw, "q").map(|q| q.trim().to_string()).unwrap_or_default();
    let kind = qs(raw, "kind").filter(|k| k == "goods" || k == "commission");
    let all_production = module_rows(pool, "production_order", "").await?;
    let mut commission_ids: Vec<String> = vec![];
    for p in &all_production {
        if let Some(o) = s(p, "order_id").filter(|o| !o.is_empty()) {
            if !commission_ids.iter().any(|x| x == o) {
                commission_ids.push(o.to_string());
            }
        }
    }
    let production_param: Vec<String> = qs(raw, "production").map(|p| p.split(',').map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).collect()).unwrap_or_default();
    let in_production = |stages: &[String]| -> Vec<String> {
        let mut out: Vec<String> = vec![];
        for p in &all_production {
            let st = p.get("stage").map(crate::body::js_string).unwrap_or_default();
            if stages.contains(&st) {
                if let Some(o) = s(p, "order_id").filter(|o| !o.is_empty()) {
                    if !out.iter().any(|x| x == o) {
                        out.push(o.to_string());
                    }
                }
            }
        }
        out
    };
    let mut production_counts = Map::new();
    for p in &all_production {
        let st = p.get("stage").map(crate::body::js_string).unwrap_or_default();
        if !production_counts.contains_key(&st) {
            production_counts.insert(st.clone(), json!(in_production(std::slice::from_ref(&st)).len()));
        }
    }
    let commission_scope = if production_param.is_empty() { commission_ids.clone() } else { in_production(&production_param) };
    // Filtr druhu nad sloupcem (`id` / `order_id`) jako SQL + vazby.
    let kind_cond = |col: &str, binds: &mut Vec<Vec<String>>| -> String {
        match kind.as_deref() {
            Some("commission") => {
                binds.push(if commission_scope.is_empty() { vec!["__zadna__".into()] } else { commission_scope.clone() });
                format!(" and {col} = any(${})", binds.len())
            }
            Some("goods") if !commission_ids.is_empty() => {
                binds.push(commission_ids.clone());
                format!(" and not ({col} = any(${}))", binds.len())
            }
            _ => String::new(),
        }
    };
    // Hledání i podle názvu výrobku na řádcích objednávky.
    let product_ids: Vec<String> = if search.chars().count() >= 2 {
        let needle = format!("%{}%", search.replace('%', "\\%").replace('_', "\\_"));
        sqlx::query_scalar::<_, Option<String>>(
            "select distinct oi.order_id from order_item oi join order_line_item li on li.id = oi.item_id where oi.deleted_at is null and (li.title ilike $1 or li.product_title ilike $1) limit 500",
        )
        .bind(&needle)
        .fetch_all(pool)
        .await?
        .into_iter()
        .flatten()
        .collect()
    } else {
        vec![]
    };
    let search_cond = |binds: &mut Vec<Vec<String>>| -> String {
        if search.is_empty() {
            return String::new();
        }
        binds.push(vec![format!("%{search}%")]);
        let mut c = format!(" and (email ilike (${})[1]", binds.len());
        if !product_ids.is_empty() {
            binds.push(product_ids.clone());
            c.push_str(&format!(" or id = any(${})", binds.len()));
        }
        let n = js_number(Some(&Value::String(search.trim_start_matches('#').to_string()).clone()));
        let n = if search.starts_with('#') { js_number(Some(&Value::String(search[1..].to_string()))) } else { n };
        if n.is_finite() && n.fract() == 0.0 && n > 0.0 {
            c.push_str(&format!(" or display_id = {}", n as i64));
        }
        c.push(')');
        c
    };

    let owing_only = qs(raw, "owing").as_deref() == Some("true");
    let (ids, total_count): (Vec<String>, i64) = if let Some(st) = stage.as_deref().filter(|s| *s != "dluzi") {
        let mut binds: Vec<Vec<String>> = vec![vec![st.to_string()]];
        let kc = kind_cond("order_id", &mut binds);
        let cond = format!("deleted_at is null and stage = ($1)[1]{kc}");
        let page = if search.is_empty() { format!(" limit {limit} offset {offset}") } else { " limit 1000".into() };
        let mut q = sqlx::query_scalar::<_, Option<String>>(Box::leak(format!("select order_id from merchant_order_state where {cond} order by created_at desc, id{page}").into_boxed_str()));
        for b in &binds {
            q = q.bind(b);
        }
        let state_ids: Vec<String> = q.fetch_all(pool).await?.into_iter().flatten().collect();
        let mut c = sqlx::query_scalar::<_, i64>(Box::leak(format!("select count(*) from merchant_order_state where {cond}").into_boxed_str()));
        for b in &binds {
            c = c.bind(b);
        }
        let state_count = c.fetch_one(pool).await?;
        if state_ids.is_empty() {
            (vec![], state_count)
        } else {
            let mut ob: Vec<Vec<String>> = vec![state_ids];
            let sc = search_cond(&mut ob);
            let cond = format!(" and id = any($1){sc}");
            if search.is_empty() {
                (order_ids(pool, &cond, &ob, None, 0).await?.0, state_count)
            } else {
                order_ids(pool, &cond, &ob, Some(limit), offset).await?
            }
        }
    } else {
        let mut binds: Vec<Vec<String>> = vec![];
        let kc = kind_cond("id", &mut binds);
        let sc = search_cond(&mut binds);
        let (take, skip) = if owing_only { (500, 0) } else { (limit, offset) };
        order_ids(pool, &format!("{kc}{sc}"), &binds, Some(take), skip).await?
    };

    let Some(orders) = graph_orders(state, &ids, WB_ORDER_FIELDS, true).await? else { return Ok(None) };
    // Expert (`?expert=1`): celý řádek `query.graph` jede s sebou (`raw`).
    let raw_rows: HashMap<String, Value> = if expert {
        graph_orders_raw(state, &ids, WB_ORDER_FIELDS, true).await?.into_iter().map(|o| (s(&o, "id").unwrap_or_default().to_string(), o)).collect()
    } else {
        HashMap::new()
    };
    let states: HashMap<String, Value> = if ids.is_empty() {
        HashMap::new()
    } else {
        sqlx::query("select * from merchant_order_state where order_id = any($1) and deleted_at is null order by id")
            .bind(&ids)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| {
                let v = Value::Object(row_json(r));
                (s(&v, "order_id").unwrap_or_default().to_string(), v)
            })
            .collect()
    };
    let productions: Vec<Value> = if ids.is_empty() { vec![] } else { all_production.iter().filter(|p| s(p, "order_id").is_some_and(|o| ids.iter().any(|i| i == o))).cloned().collect() };
    let parcels: HashMap<String, Value> = if ids.is_empty() {
        HashMap::new()
    } else {
        sqlx::query("select order_id, phase, stored_at, delivered_at, returned_at from parcel_tracking where order_id = any($1) and deleted_at is null order by id")
            .bind(&ids)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| {
                let v = Value::Object(row_json(r));
                (s(&v, "order_id").unwrap_or_default().to_string(), v)
            })
            .collect()
    };
    let by_order = group_by(&productions, "order_id");
    let po_ids: Vec<String> = productions.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let reqs = requests_by_production(pool, &po_ids).await?;

    let mut rows = vec![];
    for o in &orders {
        let oid = s(o, "id").unwrap_or_default();
        let payments: Vec<&Value> = arr(o.get("payment_collections")).iter().flat_map(|c| arr(c.get("payments")).iter()).collect();
        let captured = round2(payments.iter().filter(|p| truthy(p.get("captured_at"))).fold(0.0, |a, p| a + to_number(p.get("amount"))));
        let refunded = round2(payments.iter().flat_map(|p| arr(p.get("refunds")).iter()).fold(0.0, |a, r| a + to_number(r.get("amount"))));
        let commissions = by_order.get(oid).cloned().unwrap_or_default();
        let production = commissions.iter().find(|c| s(c, "stage") != Some("cancelled")).or(commissions.first());
        let outstanding = round2(commissions.iter().fold(0.0, |a, c| a + outstanding_for(c, reqs.get(s(c, "id").unwrap_or_default()).map(Vec::as_slice).unwrap_or(&[]))));
        let fulfillments = arr(o.get("fulfillments"));
        let st = states.get(oid);
        let name = [o.get("customer"), o.get("billing_address"), o.get("shipping_address")]
            .iter()
            .map(|w| {
                let w = w.cloned().unwrap_or(Value::Null);
                [w.get("first_name"), w.get("last_name")].iter().filter(|x| truthy(**x)).map(|x| crate::body::js_string(x.expect("pravdivé"))).collect::<Vec<_>>().join(" ").trim().to_string()
            })
            .find(|n| !n.is_empty());
        let commission_total = round2(commissions.iter().filter(|c| s(c, "stage") != Some("cancelled")).fold(0.0, |a, c| {
            let agreed = c.get("agreed_total").filter(|v| !v.is_null()).or(c.get("original_total"));
            a + to_number(agreed) + to_number(c.get("surcharge")) + to_number(c.get("shipping_total")) + to_number(c.get("packaging_total"))
        }));
        let row = json!({
            "id": oid,
            "display_id": o.get("display_id"),
            "created_at": o.get("created_at"),
            "email": o.get("email"),
            "customer_id": o.pointer("/customer/id").cloned().unwrap_or(Value::Null),
            "customer_name": name,
            "currency_code": o.get("currency_code"),
            "total": jn(round2(to_number(o.get("total")))),
            "captured": jn(captured),
            "refunded": jn(refunded),
            "paid": jn(round2(captured - refunded)),
            "items_count": arr(o.get("items")).len(),
            "stage": st.and_then(|x| x.get("stage")).cloned().unwrap_or(Value::Null),
            "stage_changed_at": st.and_then(|x| x.get("stage_changed_at")).cloned().unwrap_or(Value::Null),
            "made_to_order": production.is_some(),
            "production_stage": production.and_then(|p| p.get("stage")).cloned().unwrap_or(Value::Null),
            "commission_total": jn(commission_total),
            "commissions_count": commissions.len(),
            "outstanding": jn(outstanding),
            "is_personal_pickup": is_personal_pickup(o),
            "parcel": parcels.get(oid).map(|p| json!({ "phase": p.get("phase"), "stored_at": p.get("stored_at"), "delivered_at": p.get("delivered_at"), "returned_at": p.get("returned_at") })),
            "shipped": fulfillments.iter().any(|f| truthy(f.get("shipped_at"))),
            "delivered": fulfillments.iter().any(|f| truthy(f.get("delivered_at"))),
            "awaiting_handover": st.and_then(|x| s(x, "stage")) == Some("shipping") && fulfillments.iter().any(|f| !truthy(f.get("shipped_at")) && !truthy(f.get("canceled_at"))),
        });
        if owing_only && outstanding <= 0.0 {
            continue;
        }
        let mut row = row;
        if expert {
            row["raw"] = raw_rows.get(oid).cloned().unwrap_or(Value::Null);
        }
        rows.push(row);
    }

    let mut counts = Map::new();
    for st in ["received", "working", "shipping", "shipped", "payment_problem"] {
        let mut binds: Vec<Vec<String>> = vec![vec![st.to_string()]];
        let kc = kind_cond("order_id", &mut binds);
        let mut c = sqlx::query_scalar::<_, i64>(Box::leak(format!("select count(*) from merchant_order_state where deleted_at is null and stage = ($1)[1]{kc}").into_boxed_str()));
        for b in &binds {
            c = c.bind(b);
        }
        counts.insert(st.into(), json!(c.fetch_one(pool).await?));
    }
    let all_ids: Vec<String> = all_production.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let all_reqs = requests_by_production(pool, &all_ids).await?;
    let mut owing: Vec<Value> = vec![];
    for p in &all_production {
        if outstanding_for(p, all_reqs.get(s(p, "id").unwrap_or_default()).map(Vec::as_slice).unwrap_or(&[])) > 0.0 {
            let k = p.get("order_id").cloned().unwrap_or(Value::Null);
            if !owing.contains(&k) {
                owing.push(k);
            }
        }
    }
    let all_count: i64 = sqlx::query_scalar(r#"select count(*) from "order" where deleted_at is null"#).fetch_one(pool).await?;
    let goods_count: i64 = if commission_ids.is_empty() {
        all_count
    } else {
        sqlx::query_scalar(r#"select count(*) from "order" where deleted_at is null and not (id = any($1))"#).bind(&commission_ids).fetch_one(pool).await?
    };
    let vse = match kind.as_deref() {
        Some("commission") => commission_ids.len() as i64,
        Some("goods") => goods_count,
        _ => all_count,
    };
    counts.insert("vse".into(), json!(vse));
    counts.insert("dluzi".into(), json!(if kind.as_deref() == Some("goods") { 0 } else { owing.len() }));
    Ok(Some(json!({
        "counts": counts,
        "kinds": { "vse": all_count, "goods": goods_count, "commission": commission_ids.len() },
        "production_counts": production_counts,
        "orders": rows,
        "count": total_count,
        "limit": limit,
        "offset": offset,
    })))
}

// ── GET /admin/workbench/orders/statistics ──────────────────────────────────────

pub async fn order_statistics(State(state): State<Arc<AppState>>) -> Response {
    match order_statistics_inner(&state).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": "Statistiky selhaly." }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": e.to_string() }))).into_response(),
    }
}

async fn order_statistics_inner(state: &AppState) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let now = Utc::now();
    let (ids, _) = order_ids(pool, "", &[], Some(1000), 0).await?;
    let Some(orders) = graph_orders(
        state,
        &ids,
        "id,created_at,total,shipping_methods.name,payment_collections.payments.provider_id,payment_collections.payments.captured_at,\
payment_collections.payments.amount,payment_collections.payments.refunds.amount,shipping_total",
        false,
    )
    .await?
    else {
        return Ok(None);
    };
    let states = sqlx::query("select stage_history from merchant_order_state where deleted_at is null order by id limit 1000").fetch_all(pool).await?;
    let months = last_months(now, 12);
    let mut by_month: Vec<(String, i64, f64)> = months.iter().map(|m| (m.clone(), 0, 0.0)).collect();
    let (mut revenue, mut refunded, mut pickup) = (0.0, 0.0, 0);
    let mut providers: Vec<(String, i64)> = vec![];
    // `String(order.created_at) >= yearAgoIso` — text Date vždy „větší“ než ISO → všechny.
    for o in &orders {
        // Medusa načte u metod dopravy jen `name` (bez `amount`) — doprava pak do součtu
        // nevstoupí (`total` = bez poštovného).
        let total = to_number(o.get("total")) - to_number(o.get("shipping_total"));
        revenue = round2(revenue + total);
        if let Some(at) = s(o, "created_at").and_then(|t| DateTime::parse_from_rfc3339(t).ok()) {
            let key = month_key(at.with_timezone(&Utc));
            if let Some(b) = by_month.iter_mut().find(|b| b.0 == key) {
                b.1 += 1;
                b.2 = round2(b.2 + total);
            }
        }
        if arr(o.get("shipping_methods")).iter().any(|m| m.pointer("/shipping_option/provider_id").map(crate::body::js_string).unwrap_or_default().contains("pickup")) {
            pickup += 1;
        }
        for p in arr(o.get("payment_collections")).iter().flat_map(|c| arr(c.get("payments")).iter()) {
            if let Some(pr) = p.get("provider_id").filter(|x| truthy(Some(x))) {
                let pr = crate::body::js_string(pr);
                match providers.iter_mut().find(|x| x.0 == pr) {
                    Some(x) => x.1 += 1,
                    None => providers.push((pr, 1)),
                }
            }
            refunded = round2(refunded + arr(p.get("refunds")).iter().fold(0.0, |a, r| a + to_number(r.get("amount"))));
        }
    }
    let mut lead: Vec<f64> = vec![];
    for r in &states {
        let h: Option<Value> = r.get("stage_history");
        let h = h.as_ref().and_then(Value::as_array).cloned().unwrap_or_default();
        let shipped = h.iter().find(|e| s(e, "to") == Some("shipped"));
        if let (Some(sh), Some(start)) = (shipped, h.first()) {
            let t = |v: &Value| v.get("at").and_then(Value::as_str).and_then(|x| DateTime::parse_from_rfc3339(x).ok()).map(|d| d.timestamp_millis() as f64);
            if let (Some(a), Some(b)) = (t(sh), t(start)) {
                let days = (a - b) / 86_400_000.0;
                if days.is_finite() && days >= 0.0 {
                    lead.push(days);
                }
            }
        }
    }
    lead.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = orders.len();
    providers.sort_by(|a, b| b.1.cmp(&a.1));
    Ok(Some(json!({
        "months": by_month.iter().map(|b| json!({ "month": b.0, "orders": b.1, "revenue": jn(b.2) })).collect::<Vec<_>>(),
        "orders_365d": n,
        "revenue_365d": jn(revenue),
        "average_order": if n > 0 { jn(round2(revenue / n as f64)) } else { Value::Null },
        "refunded_365d": jn(refunded),
        "pickup_share": if n > 0 { jn(((pickup as f64 / n as f64) * 100.0 + 0.5).floor()) } else { Value::Null },
        "payment_providers": providers.iter().map(|p| json!({ "provider": p.0, "count": p.1 })).collect::<Vec<_>>(),
        "lead_time_days_median": if lead.is_empty() { Value::Null } else { jn((lead[lead.len() / 2] * 10.0 + 0.5).floor() / 10.0) },
        "lead_times_measured": lead.len(),
        "orders_scanned": n,
    })))
}

// ── GET /admin/workbench/customers ──────────────────────────────────────────────

#[derive(Clone)]
struct Person {
    email: Option<String>,
    emails: Vec<String>,
    name: Option<String>,
    phone: Option<String>,
    record_ids: Vec<String>,
    /// Expert: celé záznamy zákazníka (`query.graph`).
    records: Vec<Value>,
    has_account: bool,
    email_verified: bool,
    registered_at: String,
    orders_count: i64,
    lifetime_value: f64,
    last_order_at: Option<String>,
    outstanding: f64,
    wishlist_size: i64,
    reviews_written: i64,
}

fn normalize_phone(p: Option<&str>) -> Option<String> {
    let digits: String = p?.chars().filter(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    Some(if digits.len() > 9 { digits[digits.len() - 9..].to_string() } else { digits })
}

pub async fn customers(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    match customers_inner(&state, &raw).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(e) => e.into_response(),
    }
}

async fn customers_inner(state: &AppState, raw: &[(String, String)]) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let limit = num_or(raw, "limit", 50.0).min(200.0);
    let offset = num_or(raw, "offset", 0.0).max(0.0);
    let search = qs(raw, "q").map(|q| q.trim().to_lowercase());
    let expert = qs(raw, "expert").as_deref() == Some("1");
    let records = sqlx::query("select id, email, first_name, last_name, phone, has_account, metadata, created_at from customer where deleted_at is null order by id limit 1000").fetch_all(pool).await?;
    let (ids, _) = order_ids(pool, "", &[], Some(1000), 0).await?;
    let Some(orders) = graph_orders(state, &ids, "id,customer_id,email,total,created_at,status,canceled_at,items.*,shipping_methods.*,version", false).await? else { return Ok(None) };
    let production = module_rows(pool, "production_order", "").await?;
    let wish = sqlx::query("select w.customer_id, count(i.id) n from wishlist w left join wishlist_item i on i.wishlist_id = w.id and i.deleted_at is null where w.deleted_at is null group by w.id, w.customer_id order by w.id").fetch_all(pool).await?;
    let reviews = sqlx::query("select customer_id from review where deleted_at is null order by id").fetch_all(pool).await?;
    let subscribers: Vec<String> = sqlx::query_scalar::<_, Option<String>>("select email from newsletter_subscriber where deleted_at is null and unsubscribed_at is null order by id")
        .fetch_all(pool)
        .await?
        .into_iter()
        .map(|e| e.unwrap_or_else(|| "null".into()).to_lowercase())
        .collect();

    let mut persons: Vec<Person> = vec![];
    let mut key_index: HashMap<String, usize> = HashMap::new();
    let mut by_record: HashMap<String, usize> = HashMap::new();
    for r in &records {
        let id: String = r.get("id");
        let email: Option<String> = r.get::<Option<String>, _>("email").filter(|e| !e.is_empty()).map(|e| e.to_lowercase());
        let created: DateTime<Utc> = r.get("created_at");
        let created = iso(created);
        let key = email.clone().unwrap_or_else(|| format!("id:{id}"));
        let idx = *key_index.entry(key).or_insert_with(|| {
            persons.push(Person {
                email: email.clone(),
                emails: vec![],
                name: None,
                phone: None,
                record_ids: vec![],
                records: vec![],
                has_account: false,
                email_verified: false,
                registered_at: created.clone(),
                orders_count: 0,
                lifetime_value: 0.0,
                last_order_at: None,
                outstanding: 0.0,
                wishlist_size: 0,
                reviews_written: 0,
            });
            persons.len() - 1
        });
        let p = &mut persons[idx];
        p.record_ids.push(id.clone());
        if expert {
            p.records.push(Value::Object(row_json(r)));
        }
        let has_account: bool = r.get::<Option<bool>, _>("has_account").unwrap_or(false);
        p.has_account = p.has_account || has_account;
        let meta: Option<Value> = r.get("metadata");
        if has_account && meta.as_ref().and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true)) {
            p.email_verified = true;
        }
        if let Some(e) = &email {
            if !p.emails.contains(e) {
                p.emails.push(e.clone());
            }
        }
        let phone: Option<String> = r.get::<Option<String>, _>("phone").filter(|x| !x.is_empty());
        if phone.is_some() && p.phone.is_none() {
            p.phone = phone;
        }
        if created < p.registered_at {
            p.registered_at = created.clone();
        }
        let name = [r.get::<Option<String>, _>("first_name"), r.get::<Option<String>, _>("last_name")].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ");
        if !name.is_empty() && p.name.is_none() {
            p.name = Some(name);
        }
        by_record.insert(id, idx);
    }
    let mut person_by_order: HashMap<String, usize> = HashMap::new();
    for o in &orders {
        let email = s(o, "email").filter(|e| !e.is_empty()).map(str::to_lowercase);
        let idx = email.as_ref().and_then(|e| key_index.get(e).copied()).or_else(|| s(o, "customer_id").filter(|c| !c.is_empty()).and_then(|c| by_record.get(c).copied()));
        let Some(idx) = idx else { continue };
        person_by_order.insert(s(o, "id").unwrap_or_default().to_string(), idx);
        if s(o, "status") == Some("canceled") || truthy(o.get("canceled_at")) {
            continue;
        }
        let p = &mut persons[idx];
        p.orders_count += 1;
        p.lifetime_value = round2(p.lifetime_value + to_number(o.get("total")));
        let at = s(o, "created_at").map(str::to_string);
        if p.last_order_at.is_none() || at > p.last_order_at {
            p.last_order_at = at;
        }
    }
    let po_ids: Vec<String> = production.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let reqs = requests_by_production(pool, &po_ids).await?;
    for po in &production {
        let Some(idx) = s(po, "order_id").and_then(|o| person_by_order.get(o).copied()) else { continue };
        let owed = outstanding_for(po, reqs.get(s(po, "id").unwrap_or_default()).map(Vec::as_slice).unwrap_or(&[]));
        if owed > 0.0 {
            persons[idx].outstanding = round2(persons[idx].outstanding + owed);
        }
    }
    for w in &wish {
        if let Some(idx) = w.get::<Option<String>, _>("customer_id").and_then(|c| by_record.get(&c).copied()) {
            persons[idx].wishlist_size += w.get::<i64, _>("n");
        }
    }
    for r in &reviews {
        if let Some(idx) = r.get::<Option<String>, _>("customer_id").filter(|c| !c.is_empty()).and_then(|c| by_record.get(&c).copied()) {
            persons[idx].reviews_written += 1;
        }
    }

    // Hosté se stejným jménem a telefonem = jeden člověk (účty se neslučují).
    let mut merged: Vec<Person> = vec![];
    let mut guest_by: HashMap<String, usize> = HashMap::new();
    for p in persons {
        let phone = normalize_phone(p.phone.as_deref());
        let name = p.name.clone().unwrap_or_default().trim().to_lowercase();
        if p.has_account || phone.is_none() || name.is_empty() {
            merged.push(p);
            continue;
        }
        let identity = format!("{name}|{}", phone.unwrap_or_default());
        match guest_by.get(&identity) {
            None => {
                guest_by.insert(identity, merged.len());
                merged.push(p);
            }
            Some(&i) => {
                let e = &mut merged[i];
                e.record_ids.extend(p.record_ids.iter().cloned());
                if expert {
                    e.records.extend(p.records.iter().cloned());
                }
                for m in &p.emails {
                    if !e.emails.contains(m) {
                        e.emails.push(m.clone());
                    }
                }
                e.orders_count += p.orders_count;
                e.lifetime_value = round2(e.lifetime_value + p.lifetime_value);
                e.outstanding = round2(e.outstanding + p.outstanding);
                e.wishlist_size += p.wishlist_size;
                e.reviews_written += p.reviews_written;
                if p.last_order_at.is_some() && (e.last_order_at.is_none() || p.last_order_at > e.last_order_at) {
                    e.last_order_at = p.last_order_at.clone();
                }
                if p.registered_at < e.registered_at {
                    e.registered_at = p.registered_at.clone();
                }
            }
        }
    }
    let group = qs(raw, "skupina");
    let (owing, newsletter_only, repeat) = (qs(raw, "owing").as_deref() == Some("true"), qs(raw, "newsletter").as_deref() == Some("true"), qs(raw, "repeat").as_deref() == Some("true"));
    let mut rows: Vec<(f64, Value)> = vec![];
    for p in &merged {
        let newsletter = p.emails.iter().any(|e| subscribers.contains(e));
        if group.as_deref() == Some("registrovani") && !p.has_account || group.as_deref() == Some("neregistrovani") && p.has_account {
            continue;
        }
        if owing && p.outstanding <= 0.0 || newsletter_only && !newsletter || repeat && p.orders_count < 2 {
            continue;
        }
        if let Some(q) = search.as_ref().filter(|q| !q.is_empty()) {
            let compact: String = q.chars().filter(|c| !c.is_whitespace()).collect();
            let phone: String = p.phone.clone().unwrap_or_else(|| "null".into()).chars().filter(|c| !c.is_whitespace()).collect();
            if !p.emails.iter().any(|e| e.contains(q.as_str())) && !p.name.clone().unwrap_or_else(|| "null".into()).to_lowercase().contains(q.as_str()) && !phone.contains(&compact) {
                continue;
            }
        }
        rows.push((
            p.lifetime_value,
            json!({
                "id": p.record_ids.last(),
                "email": p.email,
                "emails": p.emails,
                "name": p.name,
                "phone": p.phone,
                "registered_at": p.registered_at,
                "has_account": p.has_account,
                "email_verified": if p.has_account { json!(p.email_verified) } else { Value::Null },
                "records_count": p.record_ids.len(),
                "record_ids": p.record_ids,
                "orders_count": p.orders_count,
                "lifetime_value": jn(p.lifetime_value),
                "last_order_at": p.last_order_at,
                "outstanding": jn(p.outstanding),
                "wishlist_size": p.wishlist_size,
                "reviews_written": p.reviews_written,
                "newsletter": newsletter,
            }),
        ));
        if expert {
            if let Some((_, row)) = rows.last_mut() {
                row["records"] = Value::Array(p.records.clone());
            }
        }
    }
    rows.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let rows: Vec<Value> = rows.into_iter().map(|r| r.1).collect();
    Ok(Some(json!({
        "customers": js_slice(&rows, offset, offset + limit),
        "count": rows.len(),
        "groups": { "registrovani": merged.iter().filter(|p| p.has_account).count(), "neregistrovani": merged.iter().filter(|p| !p.has_account).count() },
        "limit": jn(limit),
        "offset": jn(offset),
    })))
}

// ── GET /admin/workbench/customers/statistics ───────────────────────────────────

pub async fn customer_statistics(State(state): State<Arc<AppState>>) -> Response {
    let r: ApiResult<Option<Value>> = async {
        let pool = &state.db;
        let now = Utc::now();
        let customers = sqlx::query("select id, email, first_name, last_name, has_account, created_at from customer where deleted_at is null order by id limit 1000").fetch_all(pool).await?;
        let (ids, _) = order_ids(pool, "", &[], Some(1000), 0).await?;
        let Some(orders) = graph_orders(&state, &ids, "id,email,customer_id,total,created_at,version,items.*,shipping_methods.*", false).await? else { return Ok(None) };
        let subs: Vec<String> = sqlx::query_scalar::<_, Option<String>>("select email from newsletter_subscriber where deleted_at is null and unsubscribed_at is null order by id")
            .fetch_all(pool)
            .await?
            .into_iter()
            .map(|e| e.unwrap_or_else(|| "null".into()).to_lowercase())
            .collect();
        let mut buyers: Vec<(String, i64, f64, Option<String>)> = vec![];
        for o in &orders {
            let key = o.get("email").filter(|v| !v.is_null()).or(o.get("customer_id")).filter(|v| !v.is_null()).map(crate::body::js_string).unwrap_or_default().to_lowercase();
            if key.is_empty() {
                continue;
            }
            let total = to_number(o.get("total"));
            match buyers.iter_mut().find(|b| b.0 == key) {
                Some(b) => {
                    b.1 += 1;
                    b.2 = round2(b.2 + total);
                }
                None => buyers.push((key, 1, round2(total), None)),
            }
        }
        for c in &customers {
            let key = c.get::<Option<String>, _>("email").unwrap_or_default().to_lowercase();
            if let Some(b) = buyers.iter_mut().find(|b| b.0 == key) {
                let n = [c.get::<Option<String>, _>("first_name"), c.get::<Option<String>, _>("last_name")].into_iter().flatten().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ");
                b.3 = (!n.is_empty()).then_some(n);
            }
        }
        let repeat = buyers.iter().filter(|b| b.1 >= 2).count();
        let months = last_months(now, 12);
        let mut reg: Vec<(String, i64)> = months.iter().map(|m| (m.clone(), 0)).collect();
        for c in &customers {
            if !c.get::<Option<bool>, _>("has_account").unwrap_or(false) {
                continue;
            }
            let key = month_key(c.get::<DateTime<Utc>, _>("created_at"));
            if let Some(x) = reg.iter_mut().find(|x| x.0 == key) {
                x.1 += 1;
            }
        }
        let on_newsletter = customers.iter().filter(|c| subs.contains(&c.get::<Option<String>, _>("email").unwrap_or_default().to_lowercase())).count();
        let mut emails: Vec<String> = customers.iter().map(|c| c.get::<Option<String>, _>("email").unwrap_or_default().to_lowercase()).filter(|e| !e.is_empty()).collect();
        emails.sort();
        emails.dedup();
        let mut top = buyers.clone();
        top.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
        Ok(Some(json!({
            "customers_total": emails.len(),
            "accounts_total": customers.iter().filter(|c| c.get::<Option<bool>, _>("has_account").unwrap_or(false)).count(),
            "buyers_total": buyers.len(),
            "repeat_buyers": repeat,
            "repeat_rate": if buyers.is_empty() { Value::Null } else { jn(((repeat as f64 / buyers.len() as f64) * 100.0 + 0.5).floor()) },
            "top_customers": top.iter().take(10).map(|b| json!({ "email": b.0, "name": b.3, "orders": b.1, "total": jn(b.2) })).collect::<Vec<_>>(),
            "registrations_by_month": reg.iter().map(|r| json!({ "month": r.0, "count": r.1 })).collect::<Vec<_>>(),
            "newsletter_subscribers": subs.len(),
            "customers_on_newsletter": on_newsletter,
            "orders_scanned": orders.len(),
        })))
    }
    .await;
    match r {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": "Statistiky selhaly." }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": e.to_string() }))).into_response(),
    }
}

// ── GET /admin/workbench/customers/:id (+ /emails) ──────────────────────────────

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({ "message": "Zákazník nebyl nalezen." }))).into_response()
}

pub async fn customer_emails(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<Option<Value>> = async {
        let Some(email) = sqlx::query_scalar::<_, Option<String>>("select email from customer where id = $1 and deleted_at is null").bind(&id).fetch_optional(&state.db).await?.flatten().filter(|e| !e.is_empty()) else {
            return Ok(None);
        };
        let rows = sqlx::query("select template, status, channel, created_at from notification where \"to\" = $1 order by created_at desc, id limit 100").bind(&email).fetch_all(&state.db).await?;
        let emails: Vec<Value> = rows
            .iter()
            .filter(|r| r.get::<Option<String>, _>("channel").as_deref() == Some("email"))
            .map(|r| json!({ "template": r.get::<Option<String>, _>("template"), "status": r.get::<Option<String>, _>("status"), "created_at": r.get::<Option<DateTime<Utc>>, _>("created_at").map(iso) }))
            .collect();
        Ok(Some(json!({ "customer_id": id, "email": email, "emails": emails })))
    }
    .await;
    match r {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => not_found(),
        Err(e) => e.into_response(),
    }
}

const CUSTOMER_ORDER_FIELDS: &str = "id,display_id,created_at,total,currency_code,status,canceled_at,items.*,shipping_methods.*,version,payment_collections.status,payment_collections.payments.captured_at";

pub async fn customer_detail(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match customer_detail_inner(&state, &id).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(ApiError::NotFound(_)) => not_found(),
        Err(e) => e.into_response(),
    }
}

/// `isPaidOrder`.
fn is_paid_order(o: &Value) -> bool {
    if s(o, "id").is_none() || s(o, "status") == Some("canceled") || truthy(o.get("canceled_at")) {
        return false;
    }
    arr(o.get("payment_collections")).iter().any(|c| matches!(s(c, "status"), Some("completed" | "partially_captured")) || arr(c.get("payments")).iter().any(|p| truthy(p.get("captured_at"))))
}

async fn customer_detail_inner(state: &AppState, id: &str) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let Some(c) = sqlx::query("select * from customer where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else {
        return Err(ApiError::NotFound(String::new()));
    };
    let customer = Value::Object(row_json(&c));
    let email = s(&customer, "email").filter(|e| !e.is_empty()).map(str::to_string);
    let by_id = sqlx::query_scalar::<_, String>(r#"select id from "order" where deleted_at is null and customer_id = $1 order by created_at desc, id limit 100"#).bind(id).fetch_all(pool).await?;
    let by_email = match &email {
        Some(e) => sqlx::query_scalar::<_, String>(r#"select id from "order" where deleted_at is null and email = $1 order by created_at desc, id limit 100"#).bind(e).fetch_all(pool).await?,
        None => vec![],
    };
    let mut ids: Vec<String> = vec![];
    for i in by_id.iter().chain(by_email.iter()) {
        if !ids.contains(i) {
            ids.push(i.clone());
        }
    }
    let Some(mut orders) = graph_orders(state, &ids, CUSTOMER_ORDER_FIELDS, false).await? else { return Ok(None) };
    // `sort((a, b) => a.created_at < b.created_at ? 1 : -1)`.
    orders.sort_by(|a, b| if s(a, "created_at") < s(b, "created_at") { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less });
    let oids: Vec<String> = orders.iter().filter_map(|o| s(o, "id").map(str::to_string)).collect();
    let stages: HashMap<String, Value> = sqlx::query("select order_id, stage from merchant_order_state where order_id = any($1) and deleted_at is null order by id")
        .bind(&oids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get::<Option<String>, _>("order_id").unwrap_or_default(), json!(r.get::<Option<String>, _>("stage"))))
        .collect();
    let productions: Vec<Value> = if oids.is_empty() { vec![] } else { module_rows(pool, "production_order", "").await?.into_iter().filter(|p| s(p, "order_id").is_some_and(|o| oids.iter().any(|i| i == o))).collect() };
    let by_order = group_by(&productions, "order_id");
    let po_ids: Vec<String> = productions.iter().filter_map(|p| s(p, "id").map(str::to_string)).collect();
    let reqs = requests_by_production(pool, &po_ids).await?;
    let rows: Vec<Value> = orders
        .iter()
        .map(|o| {
            let oid = s(o, "id").unwrap_or_default();
            let commissions = by_order.get(oid).cloned().unwrap_or_default();
            let owed = commissions.iter().fold(0.0, |a, p| a + outstanding_for(p, reqs.get(s(p, "id").unwrap_or_default()).map(Vec::as_slice).unwrap_or(&[])));
            let total = js_number(o.get("total"));
            json!({
                "id": oid,
                "display_id": o.get("display_id"),
                "created_at": o.get("created_at"),
                "total": jn(if total.is_nan() { 0.0 } else { total }),
                "stage": stages.get(oid).cloned().unwrap_or(Value::Null),
                "made_to_order": !commissions.is_empty(),
                "canceled": s(o, "status") == Some("canceled") || truthy(o.get("canceled_at")),
                "paid": is_paid_order(o),
                "outstanding": jn(round2(owed)),
            })
        })
        .collect();
    let live: Vec<&Value> = rows.iter().filter(|r| r["canceled"] != Value::Bool(true)).collect();
    let summary = json!({
        "orders_count": live.len(),
        "paid_orders_count": live.iter().filter(|r| r["paid"] == Value::Bool(true)).count(),
        "total_spent": jn(round2(live.iter().fold(0.0, |a, r| a + r["total"].as_f64().unwrap_or(0.0)))),
        "last_order_at": live.first().map(|r| r["created_at"].clone()).unwrap_or(Value::Null),
        "outstanding": jn(round2(live.iter().fold(0.0, |a, r| a + r["outstanding"].as_f64().unwrap_or(0.0)))),
        "canceled_count": rows.len() - live.len(),
    });

    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let person = crate::checkout::captured::load_person(&ctx, Some(id), None).await.ok().flatten();
    let emails: Vec<String> = match person.as_ref().and_then(|p| p.email.clone()) {
        Some(e) => vec![e],
        None => email.iter().map(|e| e.to_lowercase()).collect(),
    };
    let customer_ids = person.as_ref().map(|p| p.customer_ids.clone()).unwrap_or_else(|| vec![id.to_string()]);

    let claims = if oids.is_empty() {
        json!({ "count": 0, "open": 0, "last": null })
    } else {
        let rows = sqlx::query("select * from return_request where order_id = any($1) and deleted_at is null order by created_at desc, id limit 100").bind(&oids).fetch_all(pool).await?;
        let rows: Vec<Value> = rows.iter().map(|r| Value::Object(row_json(r))).collect();
        let open = rows.iter().filter(|r| !["resolved", "rejected", "cancelled"].contains(&r.get("status").map(crate::body::js_string).unwrap_or_default().as_str())).count();
        json!({
            "count": rows.len(),
            "open": open,
            "last": rows.first().map(|l| json!({ "created_at": l.get("created_at"), "kind": l.get("kind").cloned().unwrap_or(Value::Null), "status": l.get("status").cloned().unwrap_or(Value::Null), "order_display_id": l.get("order_display_id").cloned().unwrap_or(Value::Null) })),
        })
    };
    let courses = {
        let like: Vec<String> = emails.iter().map(|e| e.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")).collect();
        let rows = sqlx::query("select status, created_at from course_reservation where deleted_at is null and (customer_id = any($1) or email ilike any($2)) order by created_at desc, id limit 100")
            .bind(&customer_ids)
            .bind(&like)
            .fetch_all(pool)
            .await?;
        let active: Vec<_> = rows.iter().filter(|r| r.get::<Option<String>, _>("status").as_deref() != Some("cancelled")).collect();
        json!({ "count": active.len(), "last_at": active.first().map(|r| iso(r.get("created_at"))) })
    };
    let vouchers = if emails.is_empty() {
        json!({ "count": 0, "total": 0 })
    } else {
        let like: Vec<String> = emails.iter().map(|e| e.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")).collect();
        let rows = sqlx::query("select payment_status, status, initial_value from gift_voucher where deleted_at is null and buyer_email ilike any($1) order by id limit 100").bind(&like).fetch_all(pool).await?;
        let paid: Vec<_> = rows.iter().filter(|r| r.get::<Option<String>, _>("payment_status").as_deref() == Some("paid") && r.get::<Option<String>, _>("status").as_deref() != Some("cancelled")).collect();
        let total = paid.iter().fold(0.0, |a, r| {
            let v = Value::Object(row_json(r));
            let n = js_number(v.get("initial_value"));
            a + if n.is_nan() { 0.0 } else { n }
        });
        json!({ "count": paid.len(), "total": jn(round2(total)) })
    };
    let news_email = person.as_ref().and_then(|p| p.email.clone()).or(email.clone()).map(|e| e.trim().to_lowercase()).unwrap_or_default();
    let newsletter: Option<(Option<&str>, bool)> = if news_email.is_empty() {
        Some((None, false))
    } else {
        let sub = sqlx::query("select email, confirmed_at, unsubscribed_at from newsletter_subscriber where email = $1 and deleted_at is null order by id limit 1").bind(&news_email).fetch_optional(pool).await?;
        Some(match sub {
            None => (None, false),
            Some(r) => {
                let confirmed: Option<DateTime<Utc>> = r.get("confirmed_at");
                let unsub: Option<DateTime<Utc>> = r.get("unsubscribed_at");
                let e: Option<String> = r.get("email");
                let st = if unsub.is_some() { "unsubscribed" } else if confirmed.is_some() { "confirmed" } else { "pending" };
                (Some(st), e.is_some_and(|e| !e.trim().is_empty()) && confirmed.is_some() && unsub.is_none())
            }
        })
    };
    let codes = match &person {
        Some(p) => issued_codes(pool, p).await?,
        None => vec![],
    };
    let settings = crate::provoz::settings::load(pool).await.ok();
    let ls = crate::checkout::captured::loyalty_settings(settings.as_ref().and_then(|s| s.raw.get("loyalty_code")));
    let block = newsletter.map(|(st, eligible)| {
        if person.as_ref().and_then(|p| p.email.as_ref()).is_none_or(|e| e.is_empty()) {
            json!("Zákazník nemá e-mailovou adresu.")
        } else if !eligible {
            json!(match st {
                Some("pending") => "Zákazník se přihlásil k newsletteru, ale odběr zatím nepotvrdil. Slevový kód posíláme jen potvrzeným odběratelům.",
                Some("unsubscribed") => "Zákazník se z newsletteru odhlásil. Slevový kód mu poslat nesmíme.",
                _ => "Zákazník neodebírá newsletter. Slevový kód posíláme jen odběratelům (je to obchodní sdělení).",
            })
        } else {
            Value::Null
        }
    });
    let meta = customer.get("metadata").cloned().unwrap_or(json!({}));
    let note = match (meta.get("note"), meta.get("poznamka")) {
        (Some(Value::String(n)), _) if !n.trim().is_empty() => json!(n),
        (_, Some(Value::String(p))) => json!(p),
        _ => Value::Null,
    };
    let name = [customer.get("first_name"), customer.get("last_name")].iter().filter(|x| truthy(**x)).map(|x| crate::body::js_string(x.expect("pravdivé"))).collect::<Vec<_>>().join(" ");
    Ok(Some(json!({
        "id": customer.get("id"),
        "email": customer.get("email"),
        "name": if name.is_empty() { Value::Null } else { json!(name) },
        "note": note,
        "has_account": person.as_ref().map(|p| p.registered).unwrap_or_else(|| truthy(customer.get("has_account"))),
        "summary": summary,
        "claims": claims,
        "courses": courses,
        "vouchers": vouchers,
        "newsletter_state": newsletter.and_then(|n| n.0),
        "codes": codes,
        "loyalty": { "auto_enabled": ls.auto_enabled, "after_orders": ls.after_orders, "percentage": ls.percentage, "valid_days": ls.valid_days },
        "code_blocked_reason": block,
        "orders": rows,
    })))
}

/// `listIssuedLoyaltyCodes` — kampaně `shop-kod-<kotva>-…` (+ staré „Poděkování — e-mail“).
async fn issued_codes(pool: &PgPool, p: &crate::checkout::captured::Person) -> ApiResult<Vec<Value>> {
    let prefix = format!("shop-kod-{}-", p.anchor_id);
    let like = format!("{}%", prefix.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
    let legacy = p.email.as_ref().map(|e| format!("Poděkování — {e}"));
    let rows = sqlx::query(
        "select c.id, c.campaign_identifier, c.created_at, c.ends_at, b.used, b.\"limit\" from promotion_campaign c
           left join promotion_campaign_budget b on b.campaign_id = c.id and b.deleted_at is null
          where c.deleted_at is null and (c.campaign_identifier like $1 or ($2::text is not null and c.name = $2)) order by c.created_at desc, c.id limit 50",
    )
    .bind(&like)
    .bind(&legacy)
    .fetch_all(pool)
    .await?;
    let mut out = vec![];
    for r in rows {
        let cid: String = r.get("id");
        let promo = sqlx::query("select p.code, p.status::text as status, m.value from promotion p left join promotion_application_method m on m.promotion_id = p.id and m.deleted_at is null where p.campaign_id = $1 and p.deleted_at is null order by p.id limit 1")
            .bind(&cid)
            .fetch_optional(pool)
            .await?;
        let ident: String = r.get::<Option<String>, _>("campaign_identifier").unwrap_or_default();
        let ends: Option<DateTime<Utc>> = r.get("ends_at");
        let created: Option<DateTime<Utc>> = r.get("created_at");
        let num = |c: &str| r.try_get::<Option<rust_decimal::Decimal>, _>(c).ok().flatten().map(|d| d.to_string().parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0);
        let (used, limit) = (num("used"), num("limit"));
        let state = if promo.as_ref().is_some_and(|p| p.get::<Option<String>, _>("status").as_deref() != Some("active")) {
            "expired"
        } else if limit > 0.0 && used >= limit {
            "used"
        } else if ends.is_some_and(|e| e < Utc::now()) {
            "expired"
        } else {
            "active"
        };
        let value = promo.as_ref().and_then(|p| p.try_get::<Option<rust_decimal::Decimal>, _>("value").ok().flatten()).map(|d| d.to_string().parse::<f64>().unwrap_or(f64::NAN));
        out.push(json!({
            "code": promo.as_ref().and_then(|p| p.get::<Option<String>, _>("code")).unwrap_or_default(),
            "percentage": value.filter(|v| v.is_finite()).map(jn),
            "kind": if ident.starts_with(&format!("{prefix}po-")) { "auto" } else { "manual" },
            "created_at": created.map(iso),
            "ends_at": ends.map(iso),
            "state": state,
        }));
    }
    Ok(out)
}

// ── GET /admin/workbench/discounts ──────────────────────────────────────────────

struct Scan {
    created: String,
    total: f64,
    items: Vec<(Option<String>, f64, Vec<(Option<String>, f64)>)>,
}

pub async fn discounts(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let expert = qs(&raw, "expert").as_deref() == Some("1");
    match discounts_inner(&state, expert).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => no_plan().into_response(),
        Err(e) => e.into_response(),
    }
}

fn describe_method(m: Option<&Obj>) -> Value {
    let Some(m) = m else { return Value::Null };
    let v = js_number(m.get("value"));
    let v = if v.is_nan() { 0.0 } else { v };
    let num = crate::body::js_string(&jn(v));
    let amount = if m.get("type").and_then(Value::as_str) == Some("percentage") {
        format!("{num} %")
    } else {
        let cur = m.get("currency_code").filter(|c| truthy(Some(c))).map(crate::body::js_string).unwrap_or_else(|| "czk".into());
        format!("{num} {}", cur.to_uppercase())
    };
    let target = if m.get("target_type").and_then(Value::as_str) == Some("shipping_methods") { "na dopravu" } else { "na zboží" };
    json!(format!("−{amount} {target}"))
}

async fn discounts_inner(state: &AppState, expert: bool) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let promos: Vec<Value> = sqlx::query("select * from promotion where deleted_at is null order by id limit 200").fetch_all(pool).await?.iter().map(|r| Value::Object(row_json(r))).collect();
    let camps: Vec<Value> = sqlx::query("select * from promotion_campaign where deleted_at is null order by id limit 100").fetch_all(pool).await?.iter().map(|r| Value::Object(row_json(r))).collect();
    let all_camps: HashMap<String, Value> = sqlx::query("select * from promotion_campaign where deleted_at is null").fetch_all(pool).await?.iter().map(|r| {
        let v = Value::Object(row_json(r));
        (s(&v, "id").unwrap_or_default().to_string(), v)
    }).collect();
    let methods: HashMap<String, Obj> = sqlx::query("select * from promotion_application_method where deleted_at is null order by id").fetch_all(pool).await?.iter().map(|r| {
        let m = row_json(r);
        (m.get("promotion_id").and_then(Value::as_str).unwrap_or_default().to_string(), m)
    }).collect();
    let budgets: HashMap<String, Obj> = sqlx::query("select * from promotion_campaign_budget where deleted_at is null order by id").fetch_all(pool).await?.iter().map(|r| {
        let m = row_json(r);
        (m.get("campaign_id").and_then(Value::as_str).unwrap_or_default().to_string(), m)
    }).collect();
    let is_voucher = |c: Option<&Value>| c.and_then(|c| s(c, "campaign_identifier")).is_some_and(|i| i.starts_with("gift-voucher-"));
    let promos: Vec<Value> = promos.into_iter().filter(|p| !is_voucher(s(p, "campaign_id").and_then(|c| all_camps.get(c)))).collect();
    let camps: Vec<Value> = camps.into_iter().filter(|c| !is_voucher(Some(c))).collect();
    let lists = sqlx::query("select id, title, description, status::text as status, starts_at, ends_at, (select count(*) from price p where p.price_list_id = pl.id and p.deleted_at is null) n from price_list pl where deleted_at is null order by id limit 100").fetch_all(pool).await?;
    let selections = module_rows(pool, "seasonal_selection", "").await?;
    let sel_items = module_rows(pool, "seasonal_selection_item", "").await?;

    // Posledních 1000 objednávek s položkami, jejich součty a slevami (kódy).
    // Naměřeno: Medusa tenhle `query.graph` (`total` bez `version` a metod dopravy) nevyřídí,
    // route chybu spolkne a statistika kódů je vždy prázdná (`orders_scanned: 0`). Rust totéž
    // — výpočet níž zůstává pro den, kdy se dotaz v Meduse opraví.
    let orders: Vec<Value> = Vec::new();
    let scan: Vec<Scan> = orders
        .iter()
        .map(|o| Scan {
            created: js_date_str(s(o, "created_at").unwrap_or_default()),
            total: num0(o.get("total")),
            items: arr(o.get("items"))
                .iter()
                .map(|i| (s(i, "product_id").map(str::to_string), num0(i.get("total")), arr(i.get("adjustments")).iter().map(|a| (s(a, "code").filter(|c| !c.is_empty()).map(str::to_string), num0(a.get("amount")))).collect()))
                .collect(),
        })
        .collect();
    // statsByCode
    let mut stats: Vec<(String, i64, f64, f64)> = vec![];
    for o in &scan {
        let mut in_order: Vec<(String, f64)> = vec![];
        for it in &o.items {
            for (code, amount) in &it.2 {
                let Some(code) = code else { continue };
                match in_order.iter_mut().find(|x| &x.0 == code) {
                    Some(x) => x.1 = round2(x.1 + amount),
                    None => in_order.push((code.clone(), round2(*amount))),
                }
            }
        }
        for (code, d) in in_order {
            match stats.iter_mut().find(|x| x.0 == code) {
                Some(x) => {
                    x.1 += 1;
                    x.2 = round2(x.2 + o.total);
                    x.3 = round2(x.3 + d);
                }
                None => stats.push((code, 1, round2(o.total), round2(d))),
            }
        }
    }
    let stat = |code: &str| stats.iter().find(|x| x.0 == code);
    let promo_rows: Vec<Value> = promos
        .iter()
        .map(|p| {
            let code = p.get("code").filter(|c| truthy(Some(c))).map(crate::body::js_string);
            let camp = s(p, "campaign_id").and_then(|c| all_camps.get(c));
            let st = code.as_deref().and_then(stat);
            let mut row = Map::new();
            if expert {
                // Řádek `query.graph` akce (kampaň a způsob uplatnění jen s vybranými poli).
                let g = |k: &str| p.get(k).cloned().unwrap_or(Value::Null);
                let method = methods.get(s(p, "id").unwrap_or_default()).map(|m| {
                    json!({ "id": m.get("id"), "type": m.get("type"), "value": m.get("value"), "target_type": m.get("target_type"), "currency_code": m.get("currency_code") })
                });
                row.insert(
                    "raw".into(),
                    json!({
                        "id": g("id"),
                        "code": g("code"),
                        "status": g("status"),
                        "is_automatic": g("is_automatic"),
                        "created_at": g("created_at"),
                        "campaign_id": g("campaign_id"),
                        "campaign": camp.map(|c| json!({ "id": c.get("id"), "name": c.get("name"), "campaign_identifier": c.get("campaign_identifier") })),
                        "application_method": method,
                    }),
                );
            }
            let body = json!({
                "id": p.get("id"),
                "code": p.get("code"),
                "is_automatic": truthy(p.get("is_automatic")),
                "status": p.get("status"),
                "effect": describe_method(methods.get(s(p, "id").unwrap_or_default())),
                "campaign": camp.map(|c| json!({ "id": c.get("id"), "name": c.get("name") })),
                "used_count": code.as_ref().map(|_| json!(st.map(|x| x.1).unwrap_or(0))),
                "revenue": code.as_ref().map(|_| jn(st.map(|x| x.2).unwrap_or(0.0))),
                "discount_given": code.as_ref().map(|_| jn(st.map(|x| x.3).unwrap_or(0.0))),
                "created_at": p.get("created_at"),
            });
            if let Value::Object(b) = body {
                row.extend(b);
            }
            Value::Object(row)
        })
        .collect();
    let mut camp_rows = vec![];
    for c in &camps {
        let cid = s(c, "id").unwrap_or_default();
        let (mut revenue, mut given, mut used) = (0.0, 0.0, 0);
        for p in promos.iter().filter(|p| s(p, "campaign_id") == Some(cid)) {
            let Some(code) = p.get("code").filter(|c| truthy(Some(c))).map(crate::body::js_string) else { continue };
            if let Some(e) = stat(&code) {
                revenue = round2(revenue + e.2);
                given = round2(given + e.3);
                used += e.1;
            }
        }
        let n: i64 = sqlx::query_scalar("select count(*) from promotion where campaign_id = $1 and deleted_at is null").bind(cid).fetch_one(pool).await?;
        let b = budgets.get(cid);
        camp_rows.push(json!({
            "id": cid,
            "name": c.get("name"),
            "description": c.get("description").cloned().unwrap_or(Value::Null),
            "starts_at": c.get("starts_at"),
            "ends_at": c.get("ends_at"),
            "budget": b.map(|b| json!({ "type": b.get("type"), "limit": b.get("limit"), "used": b.get("used") })),
            "promotions_count": n,
            "used_orders": used,
            "revenue": jn(revenue),
            "discount_given": jn(given),
        }));
    }
    let sel_rows: Vec<Value> = selections
        .iter()
        .map(|sel| {
            let sid = s(sel, "id").unwrap_or_default();
            let mut pids: Vec<String> = vec![];
            for it in sel_items.iter().filter(|i| s(i, "selection_id") == Some(sid)) {
                if let Some(p) = s(it, "product_id").filter(|p| !p.is_empty()) {
                    if !pids.iter().any(|x| x == p) {
                        pids.push(p.to_string());
                    }
                }
            }
            let starts = s(sel, "starts_at").map(js_date_str);
            let ends = s(sel, "ends_at").map(js_date_str);
            let (mut orders_n, mut revenue) = (0, 0.0);
            for o in &scan {
                if starts.as_ref().is_some_and(|st| o.created < *st) || ends.as_ref().is_some_and(|e| o.created > *e) {
                    continue;
                }
                let mut matched = false;
                for it in &o.items {
                    if it.0.as_ref().is_some_and(|p| pids.contains(p)) {
                        matched = true;
                        revenue = round2(revenue + it.1);
                    }
                }
                if matched {
                    orders_n += 1;
                }
            }
            json!({
                "id": sid,
                "title": sel.get("title"),
                "status": sel.get("publication_status"),
                "starts_at": sel.get("starts_at"),
                "ends_at": sel.get("ends_at"),
                "products_count": pids.len(),
                "orders": orders_n,
                "revenue": jn(revenue),
            })
        })
        .collect();
    let list_rows: Vec<Value> = lists
        .iter()
        .filter(|l| super::wb::parse_sale_description(l.get::<Option<String>, _>("description").as_deref()).is_none())
        .map(|l| {
            json!({
                "id": l.get::<String, _>("id"),
                "title": l.get::<Option<String>, _>("title"),
                "description": l.get::<Option<String>, _>("description"),
                "status": l.get::<Option<String>, _>("status"),
                "starts_at": l.get::<Option<DateTime<Utc>>, _>("starts_at").map(iso),
                "ends_at": l.get::<Option<DateTime<Utc>>, _>("ends_at").map(iso),
                "prices_count": l.get::<i64, _>("n"),
            })
        })
        .collect();
    Ok(Some(json!({
        "promotions": promo_rows,
        "campaigns": camp_rows,
        "seasonal_selections": sel_rows,
        "orders_scanned": scan.len(),
        "price_lists": list_rows,
    })))
}

/// `Number(x?.value ?? x?.numeric_ ?? x) || 0`.
fn num0(v: Option<&Value>) -> f64 {
    let inner = match v {
        Some(Value::Object(o)) => o.get("value").filter(|x| !x.is_null()).or(o.get("numeric_").filter(|x| !x.is_null())).or(v),
        other => other,
    };
    let n = js_number(inner);
    if n.is_nan() {
        0.0
    } else {
        n
    }
}
