//! Poptávky zakázek (`lib/commission-inquiry-records.ts`) — čtení i stav:
//!
//! - `GET /admin/commission-inquiries` → `{inquiries, counts}`, `GET …/counts` → `{new}`,
//! - `POST /admin/commission-inquiries/:id/status {status}` → `{inquiry}`.
//!
//! Poptávka = řádek zvonku (`notification`, kanál `feed`, `trigger_type: commission-inquiry`).
//! Novější mají údaje v `data.inquiry`, starší jen text oznámení (`parseOwnerDescription`).
//! Opakované pokusy (`…:rN`) se počítají jednou (nejstarší), řazení od nejnovější.

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use regex::Regex;
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::products::raw;
use crate::{error::ApiError, provoz, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/commission-inquiries", get(list))
        .route("/admin/commission-inquiries/counts", get(counts))
        .route("/admin/commission-inquiries/{id}/status", post(status))
        .route("/admin/commission-inquiries/{id}/create-order", post(super::inquiry_order::create_order))
}

const STATUSES: [&str; 3] = ["new", "answered", "done"];

fn clean(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|s| s.trim().to_string()).unwrap_or_default()
}

fn or_null(v: Option<&Value>) -> Value {
    let c = clean(v);
    if c.is_empty() { Value::Null } else { Value::String(c) }
}

/// `new Date(x).toISOString()`, neplatné = `""`.
fn iso_of(s: &str) -> String {
    DateTime::parse_from_rfc3339(s).map(|d| crate::db::iso(d.with_timezone(&Utc))).unwrap_or_default()
}

fn line_after<'a>(lines: &[&'a str], prefix: &str) -> Option<&'a str> {
    lines.iter().find_map(|l| l.strip_prefix(prefix))
}

fn field_value(v: Option<&str>) -> Value {
    let t = v.map(str::trim).unwrap_or("");
    if t.is_empty() || t == "neuvedeno" || t == "neuveden" { Value::Null } else { Value::String(t.to_string()) }
}

/// `parseOwnerDescription` — text oznámení majitelce zpátky na údaje.
fn parse_owner(text: &str) -> Option<Map<String, Value>> {
    if text.trim().is_empty() {
        return None;
    }
    let n = text.replace("\r\n", "\n");
    let lines: Vec<&str> = n.split('\n').collect();
    let from_re = Regex::new(r"^(.*) <([^<>\s]+@[^<>\s]+)>$").ok()?;
    let from = from_re.captures(line_after(&lines, "Od: ").unwrap_or(""))?;
    let ds_mark = "\nCo si představuje:\n";
    let ds = n.find(ds_mark)?;
    let de = n.rfind("\n\nRozměry: ")?;
    if de < ds {
        return None;
    }
    let description = n[ds + ds_mark.len()..de].trim().to_string();
    let head: Vec<&str> = n[..ds].split('\n').collect();
    let tail: Vec<&str> = n[de + 2..].split('\n').collect();
    let product_raw = line_after(&head, "K výrobku: ").map(str::trim).unwrap_or("").to_string();
    let pm = Regex::new(r"^(.*?) — (https?://\S+)$").ok()?.captures(&product_raw).map(|c| (c[1].trim().to_string(), c[2].to_string()));
    let url_re = Regex::new(r"^https?://\S+$").ok()?;
    let mut photos = Vec::new();
    if let Some(h) = tail.iter().position(|l| l.starts_with("Fotografie místa (")) {
        for l in &tail[h + 1..] {
            let l = l.trim();
            if !url_re.is_match(l) {
                break;
            }
            photos.push(Value::String(l.to_string()));
        }
    }
    let failed = tail
        .iter()
        .find(|l| l.starts_with("Pozor: "))
        .and_then(|l| Regex::new(r"^Pozor: (\d+) fot").ok()?.captures(l).map(|c| c[1].parse::<i64>().unwrap_or(0)))
        .unwrap_or(0);
    let mut m = Map::new();
    m.insert("name".into(), json!(from[1].trim()));
    m.insert("email".into(), json!(from[2].trim()));
    m.insert("phone".into(), field_value(line_after(&head, "Telefon: ")));
    m.insert("description".into(), json!(description));
    m.insert("dimensions".into(), field_value(line_after(&tail, "Rozměry: ")));
    m.insert("motif".into(), field_value(line_after(&tail, "Motiv / text / číslo: ")));
    m.insert("deadline".into(), field_value(line_after(&tail, "Termín: ")));
    let title = match &pm {
        Some((t, _)) => if t.is_empty() { Value::Null } else { json!(t) },
        None => if product_raw.is_empty() { Value::Null } else { json!(product_raw) },
    };
    m.insert("product_title".into(), title);
    m.insert("product_url".into(), pm.map(|(_, u)| json!(u)).unwrap_or(Value::Null));
    m.insert("photo_urls".into(), Value::Array(photos));
    m.insert("photos_failed".into(), json!(failed));
    Some(m)
}

/// `inquiryFromNotification`.
pub(super) fn record(ctx: &provoz::Ctx, id: &str, created: &str, data: &Value) -> Option<Value> {
    let status = data.get("inquiry_status").and_then(Value::as_str).filter(|s| STATUSES.contains(s)).unwrap_or("new");
    let mut m = Map::new();
    m.insert("id".into(), json!(id));
    let stored = data.get("inquiry").filter(|s| s.is_object() && !clean(s.get("email")).is_empty() && !clean(s.get("description")).is_empty());
    if let Some(s) = stored {
        let recv = s.get("received_at").and_then(Value::as_str).map(iso_of).filter(|x| !x.is_empty()).unwrap_or_else(|| created.to_string());
        m.insert("received_at".into(), json!(recv));
        m.insert("status".into(), json!(status));
        m.insert("name".into(), json!(clean(s.get("name"))));
        m.insert("email".into(), json!(clean(s.get("email"))));
        m.insert("phone".into(), or_null(s.get("phone")));
        m.insert("description".into(), json!(clean(s.get("description"))));
        for k in ["dimensions", "motif", "deadline", "product_title"] {
            m.insert(k.into(), or_null(s.get(k)));
        }
        let handle = clean(s.get("product_handle"));
        let base = provoz::customer_email::storefront_base(ctx);
        let url = if base.is_empty() || handle.is_empty() { Value::Null } else { json!(format!("{base}/products/{handle}")) };
        m.insert("product_url".into(), url);
        let photos: Vec<Value> = s.get("photo_urls").and_then(Value::as_array).map(|a| a.iter().filter(|u| u.as_str().is_some_and(|x| !x.is_empty())).cloned().collect()).unwrap_or_default();
        m.insert("photo_urls".into(), Value::Array(photos));
        let pf = s.get("photos_failed").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|x| x.trim().parse().ok()))).filter(|x| x.is_finite()).unwrap_or(0.0);
        m.insert("photos_failed".into(), crate::db::num_json(pf));
    } else {
        let parsed = parse_owner(data.get("description").and_then(Value::as_str).unwrap_or(""))?;
        m.insert("received_at".into(), json!(created));
        m.insert("status".into(), json!(status));
        m.extend(parsed);
    }
    // `inquiryOrderOf`.
    if let Some(r) = data.get("inquiry_order").filter(|r| r.is_object() && !clean(r.get("order_id")).is_empty()) {
        let d = r.get("display_id").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|x| x.trim().parse().ok()))).filter(|d| d.is_finite() && *d > 0.0);
        m.insert("order_id".into(), json!(clean(r.get("order_id"))));
        m.insert("order_display_id".into(), d.map(crate::db::num_json).unwrap_or(Value::Null));
    }
    Some(Value::Object(m))
}

/// `listInquiries` (500 nejnovějších řádků) + `collectInquiries`.
async fn load(state: &AppState) -> Result<Vec<Value>, ApiError> {
    let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let rows = sqlx::query(
        "select id, created_at, idempotency_key, data from notification
          where channel = 'feed' and trigger_type = 'commission-inquiry' and deleted_at is null
          order by created_at desc limit 500",
    )
    .fetch_all(&state.db)
    .await?;
    let mut items: Vec<(String, String, String, Value)> = rows
        .iter()
        .map(|r| {
            let created: DateTime<Utc> = r.get("created_at");
            let key: Option<String> = r.get("idempotency_key");
            let data: Option<Value> = r.get("data");
            (r.get::<String, _>("id"), crate::db::iso(created), key.unwrap_or_default(), data.unwrap_or(Value::Null))
        })
        .collect();
    items.sort_by(|a, b| a.1.cmp(&b.1));
    let re = Regex::new(r":r\d+$").map_err(|e| ApiError::Other(e.into()))?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (id, created, key, data) in &items {
        let base = re.replace(key, "").to_string();
        let k = if base.is_empty() { id.clone() } else { base };
        if seen.contains(&k) {
            continue;
        }
        if let Some(rec) = record(&ctx, id, created, data) {
            seen.insert(k);
            out.push(rec);
        }
    }
    out.sort_by(|a, b| b["received_at"].as_str().unwrap_or("").cmp(a["received_at"].as_str().unwrap_or("")));
    Ok(out)
}

fn count(records: &[Value]) -> Value {
    let mut c = Map::new();
    for s in STATUSES {
        c.insert(s.into(), json!(records.iter().filter(|r| r["status"] == s).count()));
    }
    Value::Object(c)
}

async fn list(State(state): State<Arc<AppState>>) -> Response {
    match load(&state).await {
        Ok(items) => {
            let counts = count(&items);
            Json(json!({ "inquiries": items, "counts": counts })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

async fn counts(State(state): State<Arc<AppState>>) -> Response {
    match load(&state).await {
        Ok(items) => Json(json!({ "new": count(&items)["new"] })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `setInquiryStatus`: `data.inquiry_status` (notifikace `updateNotifications`).
async fn status(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    // `StatusSchema.safeParse(req.body ?? {})` — cokoli jiného než známý stav = 400 (i pole).
    // Nečitelné tělo = 400.
    let Some(body) = super::shipping_label_form::body_json(&raw.body) else { return ApiError::Invalid("Tělo požadavku není platný JSON objekt.".into()).into_response() };
    let Some(st) = body.get("status").and_then(Value::as_str).filter(|s| STATUSES.contains(s)).map(String::from) else {
        return ApiError::Invalid("Neznámý stav poptávky.".into()).into_response();
    };
    let row = sqlx::query(
        "select id, created_at, data from notification where id = $1 and channel = 'feed' and trigger_type = 'commission-inquiry' and deleted_at is null",
    )
    .bind(&id)
    .fetch_optional(&state.db)
    .await;
    let row = match row {
        Ok(Some(r)) => r,
        Ok(None) => return ApiError::NotFound("Tahle poptávka už neexistuje.".into()).into_response(),
        Err(e) => return ApiError::Db(e).into_response(),
    };
    let mut data = row.get::<Option<Value>, _>("data").and_then(|d| d.as_object().cloned()).unwrap_or_default();
    data.insert("inquiry_status".into(), json!(st));
    let data = Value::Object(data);
    if let Err(e) = sqlx::query("update notification set data = $2, updated_at = now() where id = $1").bind(&id).bind(&data).execute(&state.db).await {
        return ApiError::Db(e).into_response();
    }
    let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let created: DateTime<Utc> = row.get("created_at");
    Json(json!({ "inquiry": record(&ctx, &id, &crate::db::iso(created), &data) })).into_response()
}
