//! Objednávky zákazníka (`/store/orders*`) — díl 7.
//!
//! - `GET /store/orders` (přihlášený zákazník, jen jeho objednávky) a
//!   `GET /store/orders/:id` jako Medusa 2.18 (`model.rs`, součty `totals.rs`).
//! - Vlastní čtecí routy projektu nad objednávkou (`access.rs` = kdo smí: vlastník
//!   nebo podepsaný token z e-mailu).
//!
//! - Zápisy zákazníka (díl „zápisy objednávek“): zprávy a prosby k zakázce, číslo
//!   vrácené zásilky (`writes.rs`), reklamace / vrácení / odstoupení (`claims/`), kurzy
//!   (`course_writes.rs`), úprava objednávky (`edit/`), zrušení zakázky. Bez
//!   `ENGINE_WRITE=1` je přepošle Meduse `proxy::require_writes`; deník HTTP = `denik.rs`.
//! - `ORDER_ACCESS_STRICT=1` zavře přístup podle holého id (`access.rs`).

pub mod access;
pub mod claims;
pub mod course_book;
pub mod course_money;
pub mod course_writes;
pub mod courses;
pub mod custom;
pub mod denik;
pub mod delivery;
pub mod documents;
pub mod edit;
pub mod edit_add;
pub mod gift_vouchers;
pub mod inquiry;
pub mod made_to_order;
pub mod pay_links;
pub mod me;
pub mod me_writes;
pub mod model;
pub mod totals;
pub mod upload;
pub mod writes;

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde_json::{json, Value};

use crate::{
    auth::context::{self, AuthContext, CUSTOMER},
    db::row_json,
    error::{ApiError, ApiResult},
    keys, proxy,
    store::{
        catalog::{has_nested_param, has_param, query_pairs},
        customers::select_params,
        list_params,
    },
    AppState,
};

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let auth = |opts| middleware::from_fn_with_state((state.clone(), opts), context::authenticate);
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    // Deník HTTP (`zapisovacProvozu`): `true` = routa má v Meduse (volitelné) přihlášení.
    let denik = |s_prihlasenim: bool| middleware::from_fn_with_state((state.clone(), s_prihlasenim), denik::zapisovac);
    Router::new()
        .route("/store/orders", get(list).route_layer(auth(CUSTOMER)))
        .route("/store/orders/{id}", get(retrieve))
        // Vlastní routy projektu (jen čtení; zápisy na týchž cestách vyřídí Medusa).
        .route("/store/orders/{id}/self-service", get(custom::self_service))
        .route("/store/orders/{id}/guest-refund", get(custom::guest_refund))
        .route("/store/orders/{id}/progress", get(custom::progress))
        // Úprava objednávky zákazníkem (`edit.rs`); zápisy jen s `ENGINE_WRITE`.
        .route(
            "/store/orders/{id}/guest-edit",
            get(edit::guest_edit).merge(post(edit::guest_edit).delete(edit::guest_edit).route_layer(writes())).route_layer(denik(true)),
        )
        .route(
            "/store/orders/{id}/edit",
            get(edit::customer_edit).merge(post(edit::customer_edit).delete(edit::customer_edit).route_layer(writes())).route_layer(denik(true)),
        )
        .route("/store/orders/{id}/guest-edit/catalog", get(edit::catalog))
        .route("/store/orders/{id}/documents", get(documents::get))
        .route("/store/orders/{id}/delivery", post(delivery::post).route_layer(denik(true)).route_layer(writes()))
        .route(
            "/store/made-to-order/{order_id}/notes",
            get(made_to_order::notes).merge(post(writes::notes_post).route_layer(denik(false)).route_layer(writes())),
        )
        .route(
            "/store/orders/{id}/request-tweak",
            post(writes::request_tweak).route_layer(auth(CUSTOMER)).route_layer(denik(true)).route_layer(writes()),
        )
        .route(
            "/store/orders/{id}/claims",
            get(claims::context).merge(post(claims::intake::post_claim).route_layer(denik(true)).route_layer(writes())),
        )
        .route("/store/courses/waitlist", post(course_writes::waitlist).route_layer(denik(false)).route_layer(writes()))
        .route("/store/courses/reservations", post(course_book::create).route_layer(denik(true)).route_layer(writes()))
        .route("/store/courses/reservations/{id}/confirm", post(course_book::confirm).route_layer(denik(false)).route_layer(writes()))
        .route("/store/courses/reservations/{id}/pay", post(course_book::pay).route_layer(denik(false)).route_layer(writes()))
        .route("/store/courses/reservations/{id}/cancel", post(course_writes::cancel).route_layer(denik(true)).route_layer(writes()))
        .route("/store/courses/reservations/{id}/edit", post(course_writes::edit).route_layer(denik(true)).route_layer(writes()))
        .route("/store/courses/reservations/{id}/edit/preview", post(course_writes::edit_preview).route_layer(denik(false)).route_layer(writes()))
        .route("/store/courses/reservations/{id}/edit/discard", post(course_writes::edit_discard).route_layer(denik(false)).route_layer(writes()))
        .route("/store/made-to-order/{order_id}/reconcile-balance", post(writes::reconcile_balance).route_layer(writes()))
        .route("/store/made-to-order/media", post(writes::media).route_layer(denik(false)).route_layer(writes()))
        .route("/store/return-requests", post(claims::intake::return_request).route_layer(denik(false)).route_layer(writes()))
        .route("/store/withdrawals", post(claims::public_withdrawal::post).route_layer(denik(false)).route_layer(writes()))
        .route(
            "/store/orders/{id}/claims/{claim_id}/tracking",
            post(writes::claim_tracking).route_layer(denik(true)).route_layer(writes()),
        )
        .route("/store/made-to-order/{order_id}/balance", get(made_to_order::balance))
        .route("/store/made-to-order/{order_id}/cancellation", get(made_to_order::cancellation))
        .route("/store/made-to-order/{order_id}/cancel", post(made_to_order::cancel).route_layer(denik(true)).route_layer(writes()))
        .route("/store/gift-vouchers/{id}/pay", post(pay_links::gift_voucher_pay).route_layer(writes()))
        .route("/store/gift-vouchers/{id}", get(gift_vouchers::retrieve))
        .route("/store/gift-vouchers/{id}/pdf", get(gift_vouchers::pdf))
        .route("/store/gift-voucher-codes/{code}", get(gift_vouchers::by_code))
        // Ukázková data pro náhled ve Studiu (ValeCMS).
        .route("/store/studio-preview", get(crate::store::studio_preview::get))
        .route("/store/made-to-order/payment-session/{session_id}", get(pay_links::payment_session))
        .route("/store/made-to-order/{order_id}/pay-balance", get(pay_links::pay_balance).route_layer(writes()))
        .route("/store/courses/terms", get(courses::terms))
        .route("/store/courses/terms/{id}/quote", get(courses::quote))
        .route("/store/courses/reservations/{id}", get(courses::reservation))
        .route("/store/customers/me/course-reservations", get(courses::my_reservations).route_layer(auth(CUSTOMER)))
        // Účet zákazníka: fotka a oblíbené (čtení i zápisy, `me.rs`, `me_writes.rs`).
        .route(
            "/store/customers/me/photo",
            get(me::photo).merge(post(me_writes::photo_upload).delete(me_writes::photo_remove).route_layer(writes())).route_layer(auth(CUSTOMER)),
        )
        .route(
            "/store/customers/me/wishlists",
            get(me::wishlists).merge(post(me_writes::create_wishlist).route_layer(writes())).route_layer(auth(CUSTOMER)),
        )
        .route("/store/customers/me/wishlists/items", post(me_writes::add_item).route_layer(writes()).route_layer(auth(CUSTOMER)))
        .route("/store/customers/me/wishlists/items/{id}", axum::routing::delete(me_writes::remove_item).route_layer(writes()).route_layer(auth(CUSTOMER)))
        .route("/store/customers/me/wishlists/share", post(me_writes::share).route_layer(auth(CUSTOMER)))
        .route("/store/wishlists/{token}", get(me_writes::shared))
        // Poptávka zakázky ze stránky Výroba (`inquiry.rs`).
        .route("/store/commission-inquiries", post(inquiry::post).route_layer(writes()))
        .route_layer(middleware::from_fn(crate::store::private_files::sign_layer))
        .route_layer(middleware::from_fn_with_state(state.clone(), keys::require_publishable_key))
        .route_layer(middleware::from_fn_with_state(state.clone(), crate::auth::shop_server_gate))
        .layer(crate::cors(&state.cfg.store_cors))
        // Odkazy z e-mailů (mimo `/store`, bez publishable klíče).
        .route("/made-to-order/{order_id}/pay-balance", get(pay_links::pay_balance).route_layer(writes()))
        .route("/kurzy/rezervace/{id}/zaplatit", get(course_book::pay_from_email).route_layer(writes()))
}

/// Sloupce, podle kterých umí Rust řadit seznam (jinak řadí Medusa).
const ORDER_BY: &[&str] = &["created_at", "updated_at", "display_id", "id", "status", "email", "currency_code"];

/// `GET /store/orders/:id` — bez přihlášení (jako Medusa: id objednávky je klíč).
async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let fields = match select_params(&raw) {
        Ok(f) => f,
        Err(e) => return e.into_response(),
    };
    let Some(plan) = model::plan(fields.as_deref(), false) else {
        return unsupported_fields();
    };
    match retrieve_inner(&state, &id, &plan).await {
        Ok(v) => respond(json!({ "order": v })),
        Err(e) => e.into_response(),
    }
}

async fn retrieve_inner(state: &AppState, id: &str, plan: &model::Plan) -> ApiResult<Value> {
    let row = sqlx::query(r#"select *, status::text as status from "order" where id = $1 and is_draft_order = false and deleted_at is null"#)
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("Order id not found: {id}")))?;
    let mut out = model::build(&state.db, vec![row_json(&row)], plan).await?;
    Ok(out.pop().unwrap_or(Value::Null))
}

/// `GET /store/orders` — objednávky přihlášeného zákazníka (`customer_id = actor_id`).
async fn list(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, req: Request) -> Response {
    let raw = query_pairs(&req);
    // `$and` / `$or` a operátory (`status[$in]`) obchod neposílá.
    if has_param(&raw, &[]) || has_nested_param(&raw) {
        return ApiError::Invalid("Filtry s operátory ($and, $or, [$in]…) seznam objednávek nepodporuje.".into()).into_response();
    }
    let p = match list_params(&raw, &["id", "status"], 50) {
        Ok(p) => p,
        Err(e) => return e.into_response(),
    };
    let order_sql = match p.order.as_deref().filter(|o| !o.is_empty()) {
        None => "id asc".to_string(),
        Some(o) => {
            let (col, dir) = match o.strip_prefix('-') {
                Some(c) => (c, "desc"),
                None => (o, "asc"),
            };
            if !ORDER_BY.contains(&col) && !model::ORDER_COLUMNS.contains(&col) {
                return ApiError::Invalid(format!("Podle {col} seznam objednávek řadit neumí.")).into_response();
            }
            format!("{col} {dir}, id asc")
        }
    };
    let Some(plan) = model::plan(p.fields.as_deref(), true) else {
        return unsupported_fields();
    };
    match list_inner(&state, ctx.actor_id(), &p, &order_sql, &plan).await {
        Ok(v) => respond(v),
        Err(e) => e.into_response(),
    }
}

async fn list_inner(state: &AppState, customer_id: &str, p: &crate::store::ListParams, order_sql: &str, plan: &model::Plan) -> ApiResult<Value> {
    let ids: Option<Vec<String>> = p.filters.get("id").cloned();
    let statuses: Option<Vec<String>> = p.filters.get("status").cloned();
    let where_ = r#"customer_id = $1 and is_draft_order = false and deleted_at is null
        and ($2::text[] is null or id = any($2)) and ($3::text[] is null or status::text = any($3))"#;
    let count: i64 = sqlx::query_scalar(&format!(r#"select count(*) from "order" where {where_}"#))
        .bind(customer_id)
        .bind(&ids)
        .bind(&statuses)
        .fetch_one(&state.db)
        .await?;
    let rows = sqlx::query(&format!(r#"select *, status::text as status from "order" where {where_} order by {order_sql} limit $4 offset $5"#))
        .bind(customer_id)
        .bind(&ids)
        .bind(&statuses)
        .bind(p.limit)
        .bind(p.offset)
        .fetch_all(&state.db)
        .await?;
    let orders = model::build(&state.db, rows.iter().map(row_json).collect(), plan).await?;
    Ok(json!({ "orders": orders, "count": count, "offset": p.offset, "limit": p.limit }))
}

/// `fields` s vztahem, který Rust na objednávce nezná (obchod ho neposílá) → 400.
fn unsupported_fields() -> Response {
    ApiError::Invalid("Tahle pole (vztahy) objednávka v obchodě nevrací.".into()).into_response()
}

/// Odpověď obchodu (soukromé doklady podepíše `private_files::sign_layer`).
pub fn respond(body: Value) -> Response {
    Json(body).into_response()
}
