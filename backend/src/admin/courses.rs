//! Kurzy v adminu — čtení (`backend/src/api/admin/courses/**`, admin díl 5):
//! `terms` (+ `/:id`), `cancellation-requests`, `reservation-requests`.
//! Tvar řádků = `serializeAdminTerm` / `serializeAdminReservation` (`courses/helpers.ts`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::DateTime;
use serde_json::{json, Map, Value};

use super::{merchant_orders::jn, wb::qv};
use crate::{db::row_json, error::ApiResult, provoz::customer_email::to_number, store::catalog::query_pairs, AppState};

type Obj = Map<String, Value>;

fn g(m: &Obj, k: &str) -> Value {
    m.get(k).cloned().unwrap_or(Value::Null)
}

fn amt(m: &Obj, k: &str) -> f64 {
    to_number(m.get(k))
}

fn opt_amt(m: &Obj, k: &str, trunc: bool) -> Value {
    match m.get(k) {
        None | Some(Value::Null) => Value::Null,
        Some(v) => {
            let n = to_number(Some(v));
            jn(if trunc { n.trunc() } else { n })
        }
    }
}

fn ms(m: &Obj, k: &str) -> i64 {
    m.get(k).and_then(Value::as_str).and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()).unwrap_or(0)
}

pub fn reservation_json(r: &Obj) -> Obj {
    let mut m = Obj::new();
    m.insert("id".into(), g(r, "id"));
    m.insert("name".into(), g(r, "name"));
    m.insert("email".into(), g(r, "email"));
    m.insert("phone".into(), g(r, "phone"));
    m.insert("party_size".into(), jn(amt(r, "party_size").trunc()));
    m.insert("pricing_tier".into(), g(r, "pricing_tier"));
    m.insert("total_price".into(), jn(amt(r, "total_price")));
    m.insert("paid_amount".into(), jn(amt(r, "paid_amount")));
    m.insert("amount_due".into(), jn(amt(r, "amount_due")));
    m.insert("payment_method".into(), g(r, "payment_method"));
    m.insert("payment_status".into(), g(r, "payment_status"));
    m.insert("payment_choice_pending".into(), json!(super::merchant_orders::truthy(r.get("payment_choice_pending"))));
    for k in [
        "paid_at",
        "status",
        "cancelled_at",
        "cancel_reason",
        "refunded_at",
        "idoklad_invoice_number",
        "idoklad_pdf_url",
        "cancel_request_status",
        "cancel_requested_at",
        "cancel_request_note",
        "cancel_decided_at",
        "cancel_decision_note",
        "source",
        "note",
        "customer_id",
        "created_at",
    ] {
        m.insert(k.into(), g(r, k));
    }
    m
}

fn waitlist_json(w: &Obj) -> Value {
    json!({ "id": g(w, "id"), "name": g(w, "name"), "email": g(w, "email"), "party_size": jn(amt(w, "party_size").trunc()), "notified_at": g(w, "notified_at"), "created_at": g(w, "created_at") })
}

/// `serializeAdminTerm`.
pub fn term_json(t: &Obj, reservations: &[Obj], waitlist: &[Obj]) -> Value {
    let taken: f64 = reservations.iter().filter(|r| r.get("status").and_then(Value::as_str) != Some("cancelled")).map(|r| amt(r, "party_size").trunc().max(0.0)).sum();
    let mut res: Vec<&Obj> = reservations.iter().collect();
    res.sort_by(|a, b| ms(b, "created_at").cmp(&ms(a, "created_at")));
    let mut wl: Vec<&Obj> = waitlist.iter().collect();
    wl.sort_by(|a, b| ms(a, "created_at").cmp(&ms(b, "created_at")));
    json!({
        "id": g(t, "id"),
        "title": g(t, "title"),
        "location": g(t, "location"),
        "starts_at": g(t, "starts_at"),
        "duration_minutes": g(t, "duration_minutes"),
        "capacity": jn(amt(t, "capacity").trunc()),
        "seats_taken": jn(taken),
        "seats_left": jn((amt(t, "capacity").trunc() - taken).max(0.0)),
        "price_single": jn(amt(t, "price_single")),
        "price_two": opt_amt(t, "price_two", false),
        "group_min": opt_amt(t, "group_min", true),
        "price_group_per_person": opt_amt(t, "price_group_per_person", false),
        "volume_pricing_enabled": t.get("volume_pricing_enabled") != Some(&Value::Bool(false)),
        "price_child": opt_amt(t, "price_child", false),
        "child_max_age": opt_amt(t, "child_max_age", true),
        "status": g(t, "status"),
        "note": g(t, "note"),
        "created_at": g(t, "created_at"),
        "reservations": res.into_iter().map(|r| Value::Object(reservation_json(r))).collect::<Vec<_>>(),
        "waitlist": wl.iter().map(|w| waitlist_json(w)).collect::<Vec<_>>(),
        "waitlist_waiting": waitlist.iter().filter(|w| !super::merchant_orders::truthy(w.get("notified_at"))).count(),
    })
}

async fn rows(pool: &sqlx::PgPool, sql: &str, ids: &[String]) -> ApiResult<Vec<Obj>> {
    Ok(sqlx::query(sql).bind(ids).fetch_all(pool).await?.iter().map(row_json).collect())
}

async fn children(pool: &sqlx::PgPool, term_ids: &[String]) -> ApiResult<(Vec<Obj>, Vec<Obj>)> {
    Ok((
        rows(pool, "select * from course_reservation where term_id = any($1) and deleted_at is null order by id", term_ids).await?,
        rows(pool, "select * from course_waitlist where term_id = any($1) and deleted_at is null order by id", term_ids).await?,
    ))
}

fn of_term<'a>(v: &'a [Obj], id: &str) -> Vec<Obj> {
    v.iter().filter(|r| r.get("term_id").and_then(Value::as_str) == Some(id)).cloned().collect()
}

pub async fn terms(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let terms: Vec<Obj> = sqlx::query("select * from course_term where deleted_at is null order by starts_at asc, id").fetch_all(pool).await?.iter().map(row_json).collect();
    let ids: Vec<String> = terms.iter().filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    let (res, wl) = children(pool, &ids).await?;
    let out: Vec<Value> = terms
        .iter()
        .map(|t| {
            let id = t.get("id").and_then(Value::as_str).unwrap_or_default();
            term_json(t, &of_term(&res, id), &of_term(&wl, id))
        })
        .collect();
    Ok(Json(json!({ "terms": out })))
}

pub async fn term(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<Option<Value>> = async {
        let pool = &state.db;
        let Some(t) = sqlx::query("select * from course_term where id = $1 and deleted_at is null").bind(&id).fetch_optional(pool).await? else { return Ok(None) };
        let t = row_json(&t);
        let (res, wl) = children(pool, std::slice::from_ref(&id)).await?;
        Ok(Some(json!({ "term": term_json(&t, &res, &wl) })))
    }
    .await;
    match r {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Termín nebyl nalezen." }))).into_response(),
        Err(e) => e.into_response(),
    }
}

fn stav_vse(req: &Request) -> bool {
    let raw = query_pairs(req);
    match qv(&raw, "stav") {
        Some(Value::String(s)) => s == "vse",
        Some(Value::Array(a)) => a.iter().map(crate::body::js_string).collect::<Vec<_>>().join(",") == "vse",
        _ => false,
    }
}

pub async fn cancellation_requests(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let vse = stav_vse(&req);
    let cond = if vse { "cancel_request_status in ('pending', 'approved', 'denied')" } else { "cancel_request_status = 'pending'" };
    let res: Vec<Obj> = sqlx::query(&format!("select * from course_reservation where deleted_at is null and {cond} order by id")).fetch_all(pool).await?.iter().map(row_json).collect();
    let term_ids: Vec<String> = res.iter().filter_map(|r| r.get("term_id").and_then(Value::as_str).map(str::to_string)).collect();
    let terms: Vec<Obj> = rows(pool, "select * from course_term where id = any($1) and deleted_at is null", &term_ids).await?;
    let mut list: Vec<(&Obj, &Obj)> = res.iter().filter_map(|r| terms.iter().find(|t| t.get("id") == r.get("term_id")).map(|t| (r, t))).collect();
    list.sort_by(|a, b| ms(a.0, "cancel_requested_at").cmp(&ms(b.0, "cancel_requested_at")));
    let rows: Vec<Value> = list
        .iter()
        .map(|(r, t)| {
            let mut m = reservation_json(r);
            m.insert("term".into(), term_json(t, &[], &[]));
            Value::Object(m)
        })
        .collect();
    let pending = rows.iter().filter(|r| r["cancel_request_status"] == "pending").count();
    Ok(Json(json!({ "requests": rows, "pending_count": pending })))
}

pub async fn reservation_requests(State(state): State<Arc<AppState>>, req: Request) -> ApiResult<Response> {
    let pool = &state.db;
    let vse = stav_vse(&req);
    let cond = if vse { "" } else { " and status = 'waiting'" };
    let entries: Vec<Obj> = sqlx::query(&format!("select * from course_waitlist where deleted_at is null{cond} order by id")).fetch_all(pool).await?.iter().map(row_json).collect();
    let term_ids: Vec<String> = entries.iter().filter_map(|r| r.get("term_id").and_then(Value::as_str).map(str::to_string)).collect();
    let terms: Vec<Obj> = rows(pool, "select * from course_term where id = any($1) and deleted_at is null", &term_ids).await?;
    let res = rows(pool, "select * from course_reservation where term_id = any($1) and deleted_at is null order by id", &term_ids).await?;
    let mut list: Vec<(&Obj, &Obj)> = entries.iter().filter_map(|e| terms.iter().find(|t| t.get("id") == e.get("term_id")).map(|t| (e, t))).collect();
    list.sort_by(|a, b| ms(a.0, "created_at").cmp(&ms(b.0, "created_at")));
    let rows: Vec<Value> = list
        .iter()
        .map(|(e, t)| {
            let tid = t.get("id").and_then(Value::as_str).unwrap_or_default();
            json!({
                "id": g(e, "id"),
                "name": g(e, "name"),
                "email": g(e, "email"),
                "phone": g(e, "phone"),
                "party_size": jn(amt(e, "party_size").trunc()),
                "note": g(e, "note"),
                "status": e.get("status").filter(|v| !v.is_null()).cloned().unwrap_or(json!("waiting")),
                "decided_at": g(e, "decided_at"),
                "decision_note": g(e, "decision_note"),
                "reservation_id": g(e, "reservation_id"),
                "notified_at": g(e, "notified_at"),
                "created_at": g(e, "created_at"),
                "term": term_json(t, &of_term(&res, tid), &[]),
            })
        })
        .collect();
    let pending = rows.iter().filter(|r| r["status"] == "waiting").count();
    let mut resp = Json(json!({ "requests": rows, "pending_count": pending })).into_response();
    resp.headers_mut().insert("cache-control", axum::http::HeaderValue::from_static("no-store"));
    Ok(resp)
}
