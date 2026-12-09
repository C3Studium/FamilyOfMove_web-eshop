//! Čtení účtu zákazníka, které chtěl storefront bez Medusy (díl „ftgaps“):
//!
//! - `GET /store/customers/me/photo` — profilová fotka (`lib/customer-photo.ts`
//!   `getCustomerPhoto`): `{ photo: { url, updated_at } | null }`. Nahrání a smazání
//!   v `me_writes.rs`.
//! - `GET /store/customers/me/wishlists` — oblíbené (`api/store/customers/me/wishlists`):
//!   `query.graph` seznamu s položkami a variantou (read-only odkaz na produkt, `*` = všechny
//!   sloupce varianty), první seznam zákazníka; žádný → 404 „No wishlist found for customer“.
//!   Zápisy oblíbených v `me_writes.rs`; varianta nese i `product: {id}`.
//!
//! Obojí za `authenticate("customer", ["session", "bearer"])` jako `/store/customers/me*`.

use std::sync::Arc;

use axum::{extract::State, response::IntoResponse, response::Response, Extension, Json};
use serde_json::{json, Value};

use crate::{auth::context::AuthContext, db::row_json, error::ApiError, AppState};

fn unauthorized() -> Response {
    (axum::http::StatusCode::UNAUTHORIZED, Json(json!({ "message": "Unauthorized" }))).into_response()
}

/// `GET /store/customers/me/photo`.
pub async fn photo(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>) -> Response {
    let id = ctx.actor_id().to_string();
    if id.is_empty() {
        return unauthorized();
    }
    // `listCustomerPhotos({ customer_id }, { take: 1 })` — MikroORM bez řazení.
    let row = match sqlx::query("select url, updated_at from customer_photo where customer_id = $1 and deleted_at is null limit 1")
        .bind(&id)
        .fetch_optional(&state.db)
        .await
    {
        Ok(r) => r.map(|r| row_json(&r)),
        Err(e) => return ApiError::from(e).into_response(),
    };
    let photo = row
        .filter(|r| r.get("url").and_then(Value::as_str).is_some_and(|u| !u.is_empty()))
        .map(|r| json!({ "url": r["url"], "updated_at": r.get("updated_at").cloned().unwrap_or(Value::Null) }))
        .unwrap_or(Value::Null);
    Json(json!({ "photo": photo })).into_response()
}

/// `GET /store/customers/me/wishlists`.
pub async fn wishlists(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>) -> Response {
    let id = ctx.actor_id().to_string();
    if id.is_empty() {
        return unauthorized();
    }
    let r = super::me_writes::wishlist_graph(&state.db, "customer_id", &id).await;
    match r {
        Ok(Some(w)) => Json(json!({ "wishlist": w })).into_response(),
        Ok(None) => ApiError::NotFound("No wishlist found for customer".into()).into_response(),
        Err(e) => ApiError::from(e).into_response(),
    }
}
