//! `POST /admin/reviews/status` — schválení / skrytí recenzí (`updateReviewWorkflow`)
//! a odůvodnění autorovi (`lib/review-moderation.ts`: jen u „zamítnuto“/„archivováno“
//! s důvodem, e-mail `review-hidden`). Odpověď `{reviews: [...]}` (upravené řádky modulu).

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::products::raw;
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    provoz::{self, customer_email},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/reviews/status", post(status))
}

const STATUSES: &[&str] = &["čeká na schválení", "schváleno", "zamítnuto", "archivováno"];

async fn status(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = raw.json().unwrap_or_default();
    if let Some(k) = body.keys().find(|k| !["ids", "status", "reason"].contains(&k.as_str())) {
        return ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{k}'")).into_response();
    }
    let ids: Option<Vec<String>> = body.get("ids").and_then(Value::as_array).and_then(|a| a.iter().map(|x| x.as_str().map(String::from)).collect());
    let status = body.get("status").and_then(Value::as_str).filter(|s| STATUSES.contains(s)).map(String::from);
    let reason = match body.get("reason") {
        None => Some(None),
        Some(Value::String(s)) => {
            let t = s.trim().to_string();
            (t.encode_utf16().count() <= 500).then_some(Some(t))
        }
        Some(_) => None,
    };
    let Some(ids) = ids else { return ApiError::Invalid("Invalid request: 'ids' must be an array of strings".into()).into_response() };
    let Some(status) = status else { return ApiError::Invalid(format!("Invalid request: 'status' must be one of: {}", STATUSES.join(", "))).into_response() };
    let Some(reason) = reason else { return ApiError::Invalid("Invalid request: 'reason' must be text of at most 500 characters".into()).into_response() };
    // Neexistující recenze → `updateReviews` (MedusaInternalService) „Review with id "…" not found“.
    let found: Vec<String> = match sqlx::query_scalar("select id from review where id = any($1) and deleted_at is null").bind(&ids).fetch_all(&state.db).await {
        Ok(f) => f,
        Err(e) => return ApiError::Db(e).into_response(),
    };
    let mut missing: Vec<&str> = Vec::new();
    for id in &ids {
        if !found.contains(id) && !missing.contains(&id.as_str()) {
            missing.push(id);
        }
    }
    if !missing.is_empty() {
        return ApiError::NotFound(format!("Review with id \"{}\" not found", missing.join(", "))).into_response();
    }
    let r: ApiResult<(Vec<Value>, HashMap<String, String>)> = async {
        let mut tx = state.db.begin().await?;
        let before: HashMap<String, String> = sqlx::query_as::<_, (String, String)>("select id, status::text from review where id = any($1)")
            .bind(&ids)
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .collect();
        let mut out = Vec::new();
        for id in &ids {
            let row = sqlx::query("update review set status = $2, updated_at = now() where id = $1 returning *")
                .bind(id)
                .bind(&status)
                .fetch_one(&mut *tx)
                .await?;
            out.push(Value::Object(row_json(&row)));
        }
        tx.commit().await?;
        Ok((out, before))
    }
    .await;
    let (reviews, before) = match r {
        Ok(x) => x,
        Err(e) => return e.into_response(),
    };
    if matches!(status.as_str(), "zamítnuto" | "archivováno") && reason.as_deref().is_some_and(|t| !t.is_empty()) {
        let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
        for id in &ids {
            if let Err(e) = notify_author(&ctx, id, &status, reason.as_deref().unwrap_or(""), before.get(id).map(String::as_str)).await {
                tracing::warn!("[recenze] odůvodnění k recenzi {id} se nepodařilo poslat: {e:#}");
            }
        }
    }
    Json(json!({ "reviews": reviews })).into_response()
}

/// `notifyReviewAuthors` pro jednu recenzi.
async fn notify_author(ctx: &provoz::Ctx, id: &str, status: &str, reason: &str, previous: Option<&str>) -> anyhow::Result<()> {
    let review = sqlx::query("select * from review where id = $1").bind(id).fetch_optional(&ctx.db).await?.map(|r| row_json(&r));
    let Some(review) = review else { return Ok(()) };
    let Some(cid) = review.get("customer_id").and_then(Value::as_str) else { return Ok(()) };
    let customer = sqlx::query("select email, first_name, metadata from customer where id = $1 and deleted_at is null")
        .bind(cid)
        .fetch_optional(&ctx.db)
        .await?
        .map(|r| row_json(&r));
    let Some(customer) = customer else { return Ok(()) };
    let Some(email) = customer.get("email").and_then(Value::as_str).filter(|e| !e.is_empty()) else { return Ok(()) };
    let title: Option<String> = sqlx::query_scalar("select title from product where id = $1")
        .bind(review.get("product_id").and_then(Value::as_str).unwrap_or(""))
        .fetch_optional(&ctx.db)
        .await?
        .flatten();
    let name = customer.get("first_name").and_then(Value::as_str).filter(|s| !s.is_empty()).or_else(|| review.get("first_name").and_then(Value::as_str)).unwrap_or("");
    let mut data = Map::new();
    data.insert("customerName".into(), json!(name));
    data.insert("productTitle".into(), title.map(Value::String).unwrap_or(Value::Null));
    data.insert("reviewTitle".into(), review.get("title").cloned().unwrap_or(Value::Null));
    data.insert("action".into(), json!(if previous == Some("schváleno") { "hidden" } else { "rejected" }));
    data.insert("reason".into(), json!(reason));
    let locale = crate::email::customer_locale_of(customer.get("metadata")).unwrap_or("cs");
    customer_email::send_customer_email(
        ctx,
        customer_email::CustomerEmail {
            template: "review-hidden".into(),
            to: Some(email.to_string()),
            key: format!("review-hidden:{id}:{status}:{}", chrono::Utc::now().timestamp_millis()),
            data,
            order_id: None,
            locale: Some(locale),
        },
    )
    .await?;
    Ok(())
}
