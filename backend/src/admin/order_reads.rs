//! Čtecí routy adminu kolem objednávek, které dřív vyřizovala jen Medusa:
//!
//! - `GET /admin/search?q=` — hledání odkudkoli (`api/admin/search/route.ts`,
//!   `lib/admin-search.ts`): objednávky, zásilky ČP, poukazy, rezervace kurzů, výrobky,
//! - `GET /admin/inventory-alerts?type=low|out|ok` (`lib/inventory-alerts.ts`),
//! - `GET /admin/workbench/orders/:orderId` — rozbalený řádek Objednávek+ (platby,
//!   časová osa, e-maily, další objednávky téhož člověka),
//! - `GET /admin/merchant-orders/:orderId/self-service` — odkazy zákaznické samoobsluhy,
//! - `GET /admin/orders/:id/workshop-sheet` — list pro dílnu (PDF, `checkout::workshop`).

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};

use super::merchant_orders::js_number;
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    jobs::cas,
    provoz::customer_email::line_quantity_of,
    store::{catalog::query_pairs, orders::access::sign_order_token},
    AppState,
};

type Obj = Map<String, Value>;

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn arr(v: Option<&Value>) -> &[Value] {
    v.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// JS pravdivost (`filter(Boolean)`).
fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `Number(x) || 0`.
fn num_or_zero(v: Option<&Value>) -> f64 {
    let n = js_number(v);
    if n.is_nan() { 0.0 } else { n }
}

/// Jediná hodnota parametru (opakovaný = pole → `String(pole)` v JS je „a,b“).
fn param(raw: &[(String, String)], name: &str) -> Option<String> {
    let all: Vec<&str> = raw.iter().filter(|(k, _)| k == name || k == &format!("{name}[]")).map(|(_, v)| v.as_str()).collect();
    (!all.is_empty()).then(|| all.join(","))
}

fn param_single(raw: &[(String, String)], name: &str) -> Option<String> {
    let all: Vec<&String> = raw.iter().filter(|(k, _)| k == name).map(|(_, v)| v).collect();
    (all.len() == 1).then(|| all[0].clone())
}

// ── GET /admin/inventory-alerts ─────────────────────────────────────────────────

pub async fn inventory_alerts(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let r: ApiResult<Value> = async {
        let (low, out, ok, default_threshold) = super::workbench::inventory_alerts(&state.db).await?;
        let ty = match param_single(&raw, "type").as_deref() {
            Some("out") => "out",
            Some("ok") => "ok",
            _ => "low",
        };
        let rows = match ty {
            "out" => &out,
            "ok" => &ok,
            _ => &low,
        };
        Ok(json!({
            "type": ty,
            "items": rows.iter().map(|a| Value::Object(super::wb::alert_json(a))).collect::<Vec<_>>(),
            "low_count": low.len(),
            "out_count": out.len(),
            "ok_count": ok.len(),
            "default_threshold": default_threshold,
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/merchant-orders/:orderId/self-service ────────────────────────────

pub async fn self_service(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Json<Value> {
    let token = sign_order_token(&state.cfg, &order_id);
    let url = |page: &str| -> Value {
        match crate::email::storefront_base(&state.cfg) {
            Some(b) if !b.is_empty() && !order_id.is_empty() => json!(format!("{b}/order/{order_id}/{page}?token={token}")),
            _ => Value::Null,
        }
    };
    Json(json!({ "token": token, "edit_url": url("edit"), "refund_url": url("refund"), "claims_url": url("claims") }))
}

// ── GET /admin/orders/:id/workshop-sheet ────────────────────────────────────────

pub async fn workshop_sheet(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    match crate::checkout::workshop::build(&ctx, &order_id).await {
        Ok(Some((bytes, filename))) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "application/pdf".to_string()),
                (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{filename}\"")),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nebyla nalezena." }))).into_response(),
        Err(e) => {
            tracing::error!("[list pro dílnu] PDF objednávky {order_id} se nepodařilo vytvořit: {e}");
            (StatusCode::BAD_GATEWAY, Json(json!({ "message": "List pro dílnu se teď nepodařilo vytvořit. Zkuste to prosím za chvíli." })))
                .into_response()
        }
    }
}

// ── GET /admin/workbench/orders/:orderId ────────────────────────────────────────

const DETAIL_FIELDS: &[&str] = &[
    "id",
    "display_id",
    "email",
    "currency_code",
    "customer.id",
    "shipping_address.first_name",
    "shipping_address.last_name",
    "shipping_address.address_1",
    "shipping_address.city",
    "shipping_address.postal_code",
    "shipping_methods.name",
    "items.id",
    "items.title",
    "items.thumbnail",
    "items.variant_title",
    "items.quantity",
    "items.raw_quantity",
    "items.detail.quantity",
    "items.detail.raw_quantity",
    "items.unit_price",
    "items.total",
    "items.metadata",
    "payment_collections.payments.id",
    "payment_collections.payments.amount",
    "payment_collections.payments.provider_id",
    "payment_collections.payments.created_at",
    "payment_collections.payments.captured_at",
    "payment_collections.payments.refunds.amount",
    "payment_collections.payments.refunds.created_at",
];

/// Notifikace (`query.graph` s `take: 50`) podle podmínky.
async fn notifications(state: &AppState, col: &str, value: &str) -> ApiResult<Vec<Value>> {
    let sql = format!(r#"select id, "to", channel, template, status, created_at from notification where {col} = $1 order by id limit 50"#);
    Ok(sqlx::query(&sql).bind(value).fetch_all(&state.db).await?.iter().map(|r| Value::Object(row_json(r))).collect())
}

/// Objednávky (`id, display_id, created_at, total, customer_id, email`) podle sloupce, nejnovější první, 50.
async fn history_rows(state: &AppState, col: &str, value: &str) -> ApiResult<Vec<Value>> {
    let ids: Vec<String> = sqlx::query_scalar(&format!(r#"select id from "order" where {col} = $1 and deleted_at is null order by created_at desc limit 50"#))
        .bind(value)
        .fetch_all(&state.db)
        .await?;
    let Some(rows) = super::wb_orders::graph_orders(state, &ids, "id,display_id,created_at,total,customer_id,email", false).await? else {
        return Err(ApiError::Other(anyhow::anyhow!("historie objednávek: nepodporovaná pole")));
    };
    Ok(rows)
}

pub async fn workbench_order(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    match workbench_order_inner(&state, &order_id).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "message": "Objednávka nebyla nalezena." }))).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn workbench_order_inner(state: &AppState, order_id: &str) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let Some(order) = crate::checkout::graph::order(pool, order_id, DETAIL_FIELDS).await.map_err(ApiError::Other)? else { return Ok(None) };
    let order = Value::Object(order);
    // `listMerchantOrderStates({order_id})[0]`.
    let state_row: Option<Value> = sqlx::query("select * from merchant_order_state where order_id = $1 and deleted_at is null order by id limit 1")
        .bind(order_id)
        .fetch_optional(pool)
        .await?
        .map(|r| Value::Object(row_json(&r)));
    let email = s(&order, "email").filter(|e| !e.is_empty()).map(str::to_string);
    let customer_id = order.pointer("/customer/id").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_string);

    let mut history: Vec<Value> = vec![];
    if customer_id.is_some() || email.is_some() {
        let by_email = match &email {
            Some(e) => history_rows(state, "email", e).await.unwrap_or_default(),
            None => vec![],
        };
        let by_id = match &customer_id {
            Some(c) => history_rows(state, "customer_id", c).await.unwrap_or_default(),
            None => vec![],
        };
        // `Map` — pořadí prvního výskytu, hodnota poslední.
        let mut seen: Vec<(String, Value)> = vec![];
        for row in by_email.into_iter().chain(by_id) {
            let id = s(&row, "id").unwrap_or_default().to_string();
            match seen.iter_mut().find(|(k, _)| *k == id) {
                Some(slot) => slot.1 = row,
                None => seen.push((id, row)),
            }
        }
        let at = |v: &Value| s(v, "created_at").and_then(|t| DateTime::parse_from_rfc3339(t).ok()).map(|d| d.timestamp_millis()).unwrap_or(0);
        let mut others: Vec<Value> = seen.into_iter().map(|(_, v)| v).collect();
        others.sort_by_key(|o| std::cmp::Reverse(at(o)));
        let others: Vec<Value> = others.into_iter().filter(|o| s(o, "id") != s(&order, "id")).collect();
        let other_ids: Vec<String> = others.iter().filter_map(|o| s(o, "id").map(str::to_string)).collect();
        let mut stage_by: HashMap<String, Value> = HashMap::new();
        if !other_ids.is_empty() {
            for r in sqlx::query("select order_id, stage from merchant_order_state where order_id = any($1) and deleted_at is null order by id")
                .bind(&other_ids)
                .fetch_all(pool)
                .await?
            {
                let v = Value::Object(row_json(&r));
                stage_by.insert(s(&v, "order_id").unwrap_or_default().to_string(), v.get("stage").cloned().unwrap_or(Value::Null));
            }
        }
        history = others
            .iter()
            .map(|o| {
                json!({
                    "id": o.get("id"),
                    "display_id": o.get("display_id"),
                    "created_at": o.get("created_at"),
                    "total": super::merchant_orders::jn(num_or_zero(o.get("total"))),
                    "stage": s(o, "id").and_then(|i| stage_by.get(i)).cloned().unwrap_or(Value::Null),
                })
            })
            .collect();
    }

    let mut emails = notifications(state, "resource_id", order_id).await.unwrap_or_default();
    if emails.is_empty() {
        if let Some(e) = &email {
            emails = notifications(state, "\"to\"", e).await.unwrap_or_default();
        }
    }

    let payments: Vec<&Value> = arr(order.get("payment_collections")).iter().flat_map(|c| arr(c.get("payments")).iter()).collect();
    let addr = order.get("shipping_address").cloned().unwrap_or(Value::Null);
    let join = |keys: &[&str], sep: &str| -> Value {
        let parts: Vec<String> = keys.iter().filter_map(|k| addr.get(*k)).filter(|v| truthy(Some(v))).map(crate::body::js_string).collect();
        let t = parts.join(sep);
        if t.is_empty() { Value::Null } else { Value::String(t) }
    };
    let jn = super::merchant_orders::jn;
    Ok(Some(json!({
        "id": order.get("id"),
        "display_id": order.get("display_id"),
        "currency_code": order.get("currency_code"),
        "customer": {
            "id": customer_id,
            "email": order.get("email"),
            "previous_orders": history.len(),
            "history": history.iter().take(5).cloned().collect::<Vec<_>>(),
        },
        "shipping": {
            "name": join(&["first_name", "last_name"], " "),
            "address": join(&["address_1", "postal_code", "city"], ", "),
            "method": arr(order.get("shipping_methods")).first().and_then(|m| m.get("name")).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
        },
        "items": arr(order.get("items")).iter().map(|i| json!({
            "id": i.get("id"),
            "title": i.get("title"),
            "variant_title": i.get("variant_title").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
            "thumbnail": i.get("thumbnail").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
            "quantity": jn(line_quantity_of(i)),
            "unit_price": jn(num_or_zero(i.get("unit_price"))),
            "total": jn(num_or_zero(i.get("total"))),
            "specification": i.pointer("/metadata/made_to_order/specification").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
        })).collect::<Vec<_>>(),
        "ledger": payments.iter().map(|p| json!({
            "id": p.get("id"),
            "provider_id": p.get("provider_id"),
            "amount": jn(num_or_zero(p.get("amount"))),
            "created_at": p.get("created_at"),
            "captured_at": p.get("captured_at"),
            "refunded": jn(arr(p.get("refunds")).iter().fold(0.0, |a, r| a + num_or_zero(r.get("amount")))),
        })).collect::<Vec<_>>(),
        "stage": state_row.as_ref().and_then(|r| r.get("stage")).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
        "internal_note": state_row.as_ref().and_then(|r| r.get("internal_note")).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null),
        "timeline": state_row.as_ref().and_then(|r| r.get("stage_history")).filter(|v| v.is_array()).cloned().unwrap_or_else(|| json!([])),
        "emails": emails.iter().filter(|n| s(n, "channel") == Some("email")).map(|n| json!({
            "template": n.get("template"),
            "status": n.get("status"),
            "created_at": n.get("created_at"),
        })).collect::<Vec<_>>(),
    })))
}

// ── GET /admin/search ───────────────────────────────────────────────────────────

const SEARCH_LIMIT: i64 = 5;

struct Parsed {
    text: String,
    order_number: Option<i64>,
    voucher_code: Option<String>,
    parcel_code: Option<String>,
    words: Option<String>,
}

/// `parseSearchQuery` (`lib/admin-search.ts`).
fn parse_search(raw: Option<&str>) -> Parsed {
    let empty = Parsed { text: String::new(), order_number: None, voucher_code: None, parcel_code: None, words: None };
    // `String(raw ?? "").trim().slice(0, 80)` — `slice` počítá UTF-16 jednotky.
    let trimmed = raw.unwrap_or("").trim();
    let mut units = 0;
    let text: String = trimmed
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 80
        })
        .collect();
    let len16: usize = text.chars().map(char::len_utf16).sum();
    let all_digits = |t: &str| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit());
    let num_like = all_digits(text.strip_prefix('#').unwrap_or(&text));
    if len16 < 2 && !num_like {
        return empty;
    }
    // `/^#?\s*(\d{1,9})$/`
    let rest = text.strip_prefix('#').unwrap_or(&text).trim_start_matches(|c: char| c.is_whitespace());
    let order_number = (all_digits(rest) && rest.len() <= 9).then(|| rest.parse::<i64>().unwrap_or(0));
    let compact: String = text.to_uppercase().chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).collect();
    let allowed = text.chars().all(|c| c.is_ascii_alphanumeric() || c.is_whitespace() || c == '-');
    let voucher_code = (order_number.is_none_or(|n| n == 0) && (3..=16).contains(&compact.len()) && allowed).then(|| compact.clone());
    // `/^[A-Z]{2}\d{6,}[A-Z]{0,2}$/`
    let parcel_code = {
        let b = compact.as_bytes();
        let ok = b.len() >= 8 && b[..2].iter().all(u8::is_ascii_uppercase) && {
            let digits = b[2..].iter().take_while(|c| c.is_ascii_digit()).count();
            let tail = &b[2 + digits..];
            digits >= 6 && tail.len() <= 2 && tail.iter().all(u8::is_ascii_uppercase)
        };
        ok.then(|| compact.clone())
    };
    let truthy_number = order_number.filter(|n| *n > 0);
    Parsed {
        words: if truthy_number.is_some() { None } else { Some(text.clone()) },
        order_number: truthy_number,
        voucher_code,
        parcel_code,
        text,
    }
}

/// `likePattern`: `%…%`, zástupné znaky doslova.
fn like_pattern(v: &str) -> String {
    let mut out = String::from("%");
    for c in v.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// `dateFormat` (cs-CZ, Europe/Prague, d. m. yyyy).
fn format_date(v: Option<&Value>) -> Option<String> {
    let t = v.and_then(Value::as_str).and_then(|t| DateTime::parse_from_rfc3339(t).ok())?;
    Some(cas::cs_date(cas::prague(t.with_timezone(&Utc))))
}

fn full_name(p: Option<&Value>) -> String {
    let Some(p) = p else { return String::new() };
    [p.get("first_name"), p.get("last_name")].into_iter().filter(|v| truthy(*v)).map(|v| crate::body::js_string(v.expect("pravdivé"))).collect::<Vec<_>>().join(" ").trim().to_string()
}

/// `join(parts)` — „ · “ mezi neprázdnými částmi, jinak `null`.
fn join_parts(parts: &[Option<String>]) -> Value {
    let t = parts.iter().flatten().filter(|p| !p.is_empty()).cloned().collect::<Vec<_>>().join(" · ");
    if t.is_empty() { Value::Null } else { Value::String(t) }
}

/// `PHASE_LABEL[phase] ?? null` (`lib/parcel-tracking/classify.ts`).
fn phase_label(phase: &str) -> Option<&'static str> {
    match phase {
        "label" | "handed_over" | "in_transit" | "stored" | "delivered" | "returned" | "problem" => {
            Some(crate::order_engine::parcel::phase_label(phase))
        }
        _ => None,
    }
}

fn rows_json(rows: Vec<sqlx::postgres::PgRow>) -> Vec<Value> {
    rows.iter().map(|r| Value::Object(row_json(r))).collect()
}

/// Jeden spadlý druh nesmí shodit celé hledání.
fn safe(label: &str, r: ApiResult<Vec<Value>>) -> Vec<Value> {
    r.unwrap_or_else(|e| {
        tracing::warn!("[admin-search] {label}: {e}");
        vec![]
    })
}

pub async fn search(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let p = parse_search(param(&raw, "q").as_deref());
    if p.text.is_empty() {
        return Json(json!({ "q": "", "results": [] })).into_response();
    }
    let pool = &state.db;

    let orders = safe("objednávky", async {
        let ids: Vec<String> = if let Some(n) = p.order_number {
            sqlx::query_scalar(r#"select id from "order" where deleted_at is null and is_draft_order = false and display_id = $1 order by created_at desc limit $2"#)
                .bind(n)
                .bind(SEARCH_LIMIT)
                .fetch_all(pool)
                .await?
        } else if let Some(w) = &p.words {
            let mut wh = super::query::Where::new(super::graph::entity("order"), "t", false);
            wh.and("t.is_draft_order = false".into());
            super::orders::q_condition(&mut wh, w);
            let sql = format!(r#"select t.id from "order" t where {} order by t.created_at desc limit {SEARCH_LIMIT}"#, wh.sql);
            wh.query(&sql).fetch_all(pool).await?.iter().map(|r| sqlx::Row::get::<String, _>(r, 0)).collect()
        } else {
            vec![]
        };
        let mut out = vec![];
        for id in ids {
            let o = crate::checkout::graph::order(
                pool,
                &id,
                &["id", "display_id", "email", "created_at", "customer.first_name", "customer.last_name", "shipping_address.first_name", "shipping_address.last_name"],
            )
            .await
            .map_err(ApiError::Other)?;
            if let Some(o) = o {
                out.push(Value::Object(o));
            }
        }
        Ok(out)
    }
    .await);

    let products = safe("produkty", async {
        let Some(w) = &p.words else { return Ok(vec![]) };
        Ok(rows_json(
            sqlx::query("select id, title, status::text as status from product where deleted_at is null and title ilike $1 order by title asc limit $2")
                .bind(like_pattern(w))
                .bind(SEARCH_LIMIT)
                .fetch_all(pool)
                .await?,
        ))
    }
    .await);

    let vouchers = safe("poukazy", async {
        let Some(code) = &p.voucher_code else { return Ok(vec![]) };
        let pat = format!("%{}%", code.chars().map(String::from).collect::<Vec<_>>().join("%"));
        let rows = rows_json(sqlx::query("select * from gift_voucher where deleted_at is null and code ilike $1 order by created_at desc limit 50").bind(pat).fetch_all(pool).await?);
        Ok(rows
            .into_iter()
            .filter(|v| s(v, "code").unwrap_or_default().to_uppercase().chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).collect::<String>().contains(code.as_str()))
            .take(SEARCH_LIMIT as usize)
            .collect())
    }
    .await);

    let reservations = safe("rezervace kurzů", async {
        let Some(w) = &p.words else { return Ok(vec![]) };
        let pat = like_pattern(w);
        let mut rows = rows_json(
            sqlx::query("select * from course_reservation where deleted_at is null and (name ilike $1 or email ilike $1) order by created_at desc limit $2")
                .bind(&pat)
                .bind(SEARCH_LIMIT)
                .fetch_all(pool)
                .await?,
        );
        let term_ids: Vec<String> = rows.iter().filter_map(|r| s(r, "term_id").map(str::to_string)).collect();
        let terms: HashMap<String, Value> = rows_json(sqlx::query("select * from course_term where id = any($1) and deleted_at is null").bind(&term_ids).fetch_all(pool).await?)
            .into_iter()
            .map(|t| (s(&t, "id").unwrap_or_default().to_string(), t))
            .collect();
        for r in rows.iter_mut() {
            let t = s(r, "term_id").and_then(|id| terms.get(id)).cloned().unwrap_or(Value::Null);
            r["term"] = t;
        }
        Ok(rows)
    }
    .await);

    let parcels = safe("zásilky", async {
        let Some(code) = &p.parcel_code else { return Ok(vec![]) };
        Ok(rows_json(
            sqlx::query("select * from parcel_tracking where deleted_at is null and parcel_code ilike $1 order by id limit $2")
                .bind(like_pattern(code))
                .bind(SEARCH_LIMIT)
                .fetch_all(pool)
                .await?,
        ))
    }
    .await);

    let parcel_order_ids: Vec<String> = parcels.iter().filter_map(|x| s(x, "order_id").filter(|o| !o.is_empty()).map(str::to_string)).collect();
    let mut display_by_id: HashMap<String, Value> = HashMap::new();
    if !parcel_order_ids.is_empty() {
        let rows = safe("čísla objednávek", async {
            Ok(rows_json(sqlx::query(r#"select id, display_id from "order" where id = any($1) and deleted_at is null"#).bind(&parcel_order_ids).fetch_all(pool).await?))
        }
        .await);
        for r in rows {
            display_by_id.insert(s(&r, "id").unwrap_or_default().to_string(), r.get("display_id").cloned().unwrap_or(Value::Null));
        }
    }

    let now = Utc::now();
    let mut results: Vec<Value> = vec![];
    for o in &orders {
        let name = {
            let n = full_name(o.get("customer"));
            if n.is_empty() { full_name(o.get("shipping_address")) } else { n }
        };
        let display = o.get("display_id").map(crate::body::js_string).unwrap_or_else(|| "undefined".into());
        results.push(json!({
            "type": "order",
            "id": o.get("id"),
            "title": format!("Objednávka #{display}"),
            "subtitle": join_parts(&[Some(name), s(o, "email").map(str::to_string), format_date(o.get("created_at"))]),
            "to": format!("/orders/{}", s(o, "id").unwrap_or_default()),
        }));
    }
    for x in &parcels {
        let display = s(x, "order_id").and_then(|id| display_by_id.get(id)).filter(|d| truthy(Some(d)));
        results.push(json!({
            "type": "parcel",
            "id": x.get("id"),
            "title": format!("Zásilka {}", x.get("parcel_code").map(crate::body::js_string).unwrap_or_default()),
            "subtitle": join_parts(&[
                display.map(|d| format!("objednávka #{}", crate::body::js_string(d))),
                s(x, "phase").and_then(phase_label).map(str::to_string),
            ]),
            "to": format!("/orders/{}", x.get("order_id").map(crate::body::js_string).unwrap_or_else(|| "undefined".into())),
        }));
    }
    for v in &vouchers {
        let obj: Obj = v.as_object().cloned().unwrap_or_default();
        let st = super::project::voucher_state(&obj, now);
        let label = match st {
            "pending_payment" => "Čeká na platbu",
            "active" => "Platný",
            "used" => "Vyčerpaný",
            "expired" => "Propadlý",
            "cancelled" => "Zrušený",
            _ => "Peníze vráceny",
        };
        let balance = js_number(v.get("balance"));
        let currency = v.get("currency_code").filter(|c| truthy(Some(c))).map(crate::body::js_string).unwrap_or_else(|| "czk".into());
        let who = [v.get("recipient_name"), v.get("buyer_name")].into_iter().find(|x| truthy(*x)).flatten().map(crate::body::js_string);
        let code = s(v, "code").unwrap_or_default();
        results.push(json!({
            "type": "voucher",
            "id": v.get("id"),
            "title": format!("Poukaz {code}"),
            "subtitle": join_parts(&[
                Some(label.to_string()),
                Some(format!("zůstatek {}", cas::cs_money_whole(if balance.is_finite() { balance } else { 0.0 }, &currency))),
                who,
            ]),
            "to": format!("/poukazy?q={}", crate::email::encode_uri_component(code)),
        }));
    }
    for r in &reservations {
        let term = r.get("term").filter(|t| !t.is_null());
        let term_id = term.and_then(|t| s(t, "id")).filter(|i| !i.is_empty());
        results.push(json!({
            "type": "course",
            "id": r.get("id"),
            "title": format!("Rezervace kurzu — {}", r.get("name").map(crate::body::js_string).unwrap_or_else(|| "undefined".into())),
            "subtitle": join_parts(&[
                term.and_then(|t| t.get("title")).filter(|x| truthy(Some(x))).map(crate::body::js_string),
                format_date(term.and_then(|t| t.get("starts_at"))),
                (s(r, "status") == Some("cancelled")).then(|| "zrušená".to_string()),
            ]),
            "to": match term_id {
                Some(id) => format!("/kurzy-sprava/{id}"),
                None => "/kurzy-sprava".to_string(),
            },
        }));
    }
    for x in &products {
        let status = match s(x, "status") {
            Some("published") => Some("zveřejněný"),
            Some("draft") => Some("koncept"),
            Some("proposed") => Some("návrh"),
            Some("rejected") => Some("zamítnutý"),
            _ => None,
        };
        let title = x.get("title").filter(|t| truthy(Some(t))).map(crate::body::js_string).unwrap_or_else(|| "Bez názvu".into());
        results.push(json!({
            "type": "product",
            "id": x.get("id"),
            "title": title,
            "subtitle": join_parts(&[Some("produkt".to_string()), status.map(str::to_string)]),
            "to": format!("/produkt/{}", s(x, "id").unwrap_or_default()),
        }));
    }
    ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "q": p.text, "results": results }))).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hledani_rozpozna_cislo_kod_a_zasilku() {
        let p = parse_search(Some("#123"));
        assert_eq!(p.order_number, Some(123));
        assert!(p.words.is_none() && p.voucher_code.is_none());
        let p = parse_search(Some("7hq4-m2xp"));
        assert_eq!(p.voucher_code.as_deref(), Some("7HQ4M2XP"));
        assert_eq!(p.words.as_deref(), Some("7hq4-m2xp"));
        let p = parse_search(Some("DR1234567890U"));
        assert_eq!(p.parcel_code.as_deref(), Some("DR1234567890U"));
        assert!(parse_search(Some("a")).text.is_empty());
        assert_eq!(parse_search(Some("5")).order_number, Some(5));
        let p = parse_search(Some("Novák"));
        assert!(p.voucher_code.is_none());
        assert_eq!(like_pattern("a%_b"), "%a\\%\\_b%");
    }
}
