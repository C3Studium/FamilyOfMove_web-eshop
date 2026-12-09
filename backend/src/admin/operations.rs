//! Přehled provozu — čtení (`backend/src/api/admin/operations/**`).
//!
//! - `GET /admin/operations/emails` — odeslané e-maily (`notification`, kanál `email`),
//!   `?status=failure` jen nezdařené, které se později nepodařilo odeslat znovu
//!   (`lib/email-retries.ts`: řetěz pokusů přes `original_notification_id`),
//!   `?order_id=` e-maily jedné objednávky; počet nezdařených pro hlavičku.

use std::{collections::HashSet, sync::Arc};

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use super::merchant_orders::single_param;
use crate::{db::row_json, error::ApiResult, store::catalog::query_pairs, AppState};

/// Strop načtení (`STROP_FILTRU`).
const STROP: i64 = 1000;

fn s(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_string)
}

/// `jeVyresena(radek, koreny)`.
fn vyresena(row: &Value, koreny: &HashSet<String>) -> bool {
    s(row, "id").is_some_and(|i| koreny.contains(&i)) || s(row, "original_notification_id").is_some_and(|o| !o.is_empty() && koreny.contains(&o))
}

/// `asPositiveInt(req.query[key], fallback)` — `Number(hodnota)` konečné a ≥ 0 → dolů zaokrouhlené,
/// jinak výchozí (`""` = 0, opakovaný parametr = pole → `NaN` → výchozí).
pub fn pos_int(raw: &[(String, String)], key: &str, fallback: i64) -> i64 {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key || k.strip_prefix(key).is_some_and(|r| r.starts_with('['))).map(|(_, v)| v).collect();
    let n = match vals.as_slice() {
        [] => return fallback,
        [v] => {
            let t = v.trim();
            if t.is_empty() { 0.0 } else { t.parse::<f64>().unwrap_or(f64::NAN) }
        }
        _ => f64::NAN,
    };
    if n.is_finite() && n >= 0.0 { n.floor() as i64 } else { fallback }
}

/// `GET /admin/operations/emails`.
pub async fn emails(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let (limit, offset) = (pos_int(&raw, "limit", 50), pos_int(&raw, "offset", 0));
    match emails_inner(&state, &raw, limit.min(100), offset).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn emails_inner(state: &AppState, raw: &[(String, String)], limit: i64, offset: i64) -> ApiResult<Value> {
    let pool = &state.db;
    let only_failures = single_param(raw, "status") == Some("failure");
    let order_id = single_param(raw, "order_id").filter(|o| !o.is_empty()).map(str::to_string);

    let uspesne = sqlx::query("select id, original_notification_id from notification where channel = 'email' and status = 'success' limit $1")
        .bind(STROP)
        .fetch_all(pool)
        .await?;
    let mut koreny: HashSet<String> = HashSet::new();
    for r in uspesne.iter().map(row_json) {
        let id = r.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        let root = r.get("original_notification_id").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| id.clone());
        koreny.insert(root);
        koreny.insert(id);
    }

    // `$1` = id objednávky, nebo "" (bez filtru) — parametr se váže vždy.
    let mut cond = String::from("channel = 'email' and ($1 = '' or resource_id = $1)");
    if only_failures {
        cond.push_str(" and status = 'failure'");
    }
    let bind = order_id.clone().unwrap_or_default();
    let (rows, count): (Vec<Value>, i64) = if only_failures {
        let all: Vec<Value> = sqlx::query(&format!("select * from notification where {cond} order by created_at desc limit {STROP}"))
            .bind(&bind)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| Value::Object(row_json(r)))
            .filter(|r| !vyresena(r, &koreny))
            .collect();
        let count = all.len() as i64;
        (all.into_iter().skip(offset as usize).take(limit as usize).collect(), count)
    } else {
        let page: Vec<Value> = sqlx::query(&format!("select * from notification where {cond} order by created_at desc limit {limit} offset {offset}"))
            .bind(&bind)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| Value::Object(row_json(r)))
            .collect();
        let count: i64 = sqlx::query_scalar(&format!("select count(*) from notification where {cond}")).bind(&bind).fetch_one(pool).await?;
        (page, count)
    };

    let failures = sqlx::query("select id, original_notification_id from notification where channel = 'email' and status = 'failure' limit $1")
        .bind(STROP)
        .fetch_all(pool)
        .await?;
    let failure_count = failures.iter().map(|r| Value::Object(row_json(r))).filter(|r| !vyresena(r, &koreny)).count();

    let emails: Vec<Value> = rows
        .iter()
        .map(|r| {
            let g = |k: &str| r.get(k).cloned().unwrap_or(Value::Null);
            json!({
                "id": g("id"),
                "to": g("to"),
                "template": g("template"),
                "status": g("status"),
                "created_at": g("created_at"),
                "resource_id": g("resource_id"),
                "resource_type": g("resource_type"),
                "original_notification_id": g("original_notification_id"),
                "vyreseno": s(r, "status").as_deref() == Some("failure") && vyresena(r, &koreny),
                "subject": r.get("data").and_then(|d| d.get("subject")).filter(|v| v.is_string()).cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    Ok(json!({ "emails": emails, "count": count, "failure_count": failure_count, "limit": limit, "offset": offset }))
}
