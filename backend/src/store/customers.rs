//! `/store/customers*` jako Medusa 2.18: založení zákazníka tokenem z registrace,
//! vlastní účet (`/me`) a adresy. Zápisy jen s `ENGINE_WRITE=1`, jinak je vyřídí Medusa.

use std::{sync::Arc, time::Instant};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    middleware,
    routing::{get, post},
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    auth::context::{self, AuthContext, CUSTOMER, CUSTOMER_UNREGISTERED},
    body::{self, Kind},
    customers::{self, merge_metadata, ADDRESS_DEFAULTS, DEFAULTS},
    db::row_json,
    email::{self, Email},
    error::{ApiError, ApiResult},
    fields, ids, keys, proxy,
    store::{account, list_params},
    AppState,
};

const CREATE_SPEC: &[(&str, Kind)] = &[
    ("email", Kind::NullishEmail),
    ("company_name", Kind::NullishStr),
    ("first_name", Kind::NullishStr),
    ("last_name", Kind::NullishStr),
    ("phone", Kind::NullishStr),
    ("metadata", Kind::NullishRecord),
];

const UPDATE_SPEC: &[(&str, Kind)] = &[
    ("company_name", Kind::NullishStr),
    ("first_name", Kind::NullishStr),
    ("last_name", Kind::NullishStr),
    ("phone", Kind::NullishStr),
    ("metadata", Kind::NullishRecord),
];

/// `AddressPayload` + jméno adresy a výchozí příznaky.
const ADDRESS_SPEC: &[(&str, Kind)] = &[
    ("first_name", Kind::NullishStr),
    ("last_name", Kind::NullishStr),
    ("phone", Kind::NullishStr),
    ("company", Kind::NullishStr),
    ("address_1", Kind::NullishStr),
    ("address_2", Kind::NullishStr),
    ("city", Kind::NullishStr),
    ("country_code", Kind::NullishStr),
    ("province", Kind::NullishStr),
    ("postal_code", Kind::NullishStr),
    ("metadata", Kind::NullishRecord),
    ("address_name", Kind::NullishStr),
    ("is_default_shipping", Kind::OptBool),
    ("is_default_billing", Kind::OptBool),
];

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    let auth = |opts| middleware::from_fn_with_state((state.clone(), opts), context::authenticate);
    Router::new()
        .route("/store/customers", post(create).route_layer(auth(CUSTOMER_UNREGISTERED)).route_layer(writes()))
        .route(
            "/store/customers/me",
            get(me).route_layer(auth(CUSTOMER)).merge(post(update_me).route_layer(auth(CUSTOMER)).route_layer(writes())),
        )
        .route(
            "/store/customers/me/addresses",
            get(list_addresses)
                .route_layer(auth(CUSTOMER))
                .merge(post(create_address).route_layer(auth(CUSTOMER)).route_layer(writes())),
        )
        .route(
            "/store/customers/me/addresses/{address_id}",
            get(retrieve_address).route_layer(auth(CUSTOMER)).merge(
                post(update_address).delete(delete_address).route_layer(auth(CUSTOMER)).route_layer(writes()),
            ),
        )
        // Vlastní routy projektu (backend/src/api/store/customers/**, store/password-reset).
        .route("/store/customers/by-email", get(account::by_email))
        .route("/store/customers/resend-verification-email", post(account::resend_verification).route_layer(writes()))
        .route("/store/customers/verify-email", post(account::verify_email).route_layer(writes()))
        .route("/store/customers/me/password", post(account::change_password).route_layer(auth(CUSTOMER)).route_layer(writes()))
        .route("/store/password-reset", post(account::password_reset).route_layer(writes()))
        .route_layer(middleware::from_fn_with_state(state.clone(), keys::require_publishable_key))
        .route_layer(middleware::from_fn_with_state(state.clone(), crate::auth::shop_server_gate))
        .layer(crate::cors(&state.cfg.store_cors))
}

/// `createSelectParams()`: jen `fields`, cokoli jiného je neznámé pole.
pub fn select_params(raw: &[(String, String)]) -> ApiResult<Option<String>> {
    let mut fields = None;
    let mut unknown: Vec<&str> = Vec::new();
    for (k, v) in raw {
        if k == "fields" {
            fields = Some(v.clone());
        } else if !unknown.contains(&k.as_str()) {
            unknown.push(k);
        }
    }
    if !unknown.is_empty() {
        return Err(ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{}'", unknown.join(", "))));
    }
    Ok(fields)
}

async fn respond_customer(state: &AppState, id: &str, fields: Option<&str>) -> ApiResult<Json<Value>> {
    let sel = fields::parse(fields, DEFAULTS);
    let customer = customers::load(&state.db, id, &sel).await?;
    // `res.json({ customer: undefined })` → `{}`.
    Ok(Json(match customer {
        Some(c) => json!({ "customer": c }),
        None => json!({}),
    }))
}

/// `POST /store/customers` — zákazník k identitě z registrace (`createCustomerAccountWorkflow`).
async fn create(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Query(raw): Query<Vec<(String, String)>>,
    bytes: Bytes,
) -> ApiResult<Json<Value>> {
    let v = body::validate(&body::parse(&bytes)?, CREATE_SPEC)?;
    let fields = select_params(&raw)?;
    if !ctx.actor_id().is_empty() {
        return Err(ApiError::Invalid("Request already authenticated as a customer.".into()));
    }
    let email = v.get("email").and_then(Value::as_str).filter(|e| !e.is_empty());
    let Some(email) = email else {
        return Err(ApiError::Invalid("Email is required to create a customer".into()));
    };
    let auth_identity_id = ctx.auth_identity_id();
    let existing: Vec<bool> = sqlx::query_scalar("select has_account from customer where email = $1 and deleted_at is null")
        .bind(email)
        .fetch_all(&state.db)
        .await?;
    let has_account = existing.iter().any(|a| *a);
    if has_account && !auth_identity_id.is_empty() {
        return Err(ApiError::Duplicate("Customer with this email already has an account".into()));
    }
    if !existing.is_empty() && !has_account && auth_identity_id.is_empty() {
        return Err(ApiError::Duplicate("Guest customer with this email already exists".into()));
    }

    let id = ids::entity_id("cus");
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let metadata = v.get("metadata").filter(|m| !m.is_null()).cloned();
    let mut tx = state.db.begin().await?;
    sqlx::query(
        "insert into customer (id, company_name, first_name, last_name, email, phone, has_account, metadata, created_at, updated_at) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())",
    )
    .bind(&id)
    .bind(s("company_name"))
    .bind(s("first_name"))
    .bind(s("last_name"))
    .bind(email)
    .bind(s("phone"))
    .bind(!auth_identity_id.is_empty())
    .bind(&metadata)
    .execute(&mut *tx)
    .await?;
    crate::auth::identity::link_actor(&mut tx, auth_identity_id, "customer", &id).await?;
    tx.commit().await?;

    // `createCustomersWorkflow` vydá `customer.created` → `provoz-events` (provozní deník).
    crate::provoz::hlidka::zapis_provoz(
        &crate::checkout::ctx(&state.db),
        crate::provoz::hlidka::Zapis {
            druh: "prihlaseni",
            akce: "customer.created".into(),
            stav: "ok",
            kdo: Some("systém".into()),
            ceho_se_tyka: Some(("customer".into(), id.clone())),
            popis: Some("nový zákazník".into()),
            ..Default::default()
        },
    )
    .await;
    // `customer.created` → subscriber handle-email-verification: registrace z obchodu nese token.
    if let Some(token) = metadata.as_ref().and_then(|m| m.get("email_verification_token")).and_then(Value::as_str) {
        send_verification(&state, &id, email, token, metadata.as_ref());
    }
    respond_customer(&state, &id, fields.as_deref()).await
}

/// E-mail `email-verification` (subscriber `handle-email-verification` a `resend-verification-email`).
pub fn send_verification(state: &AppState, customer_id: &str, to: &str, token: &str, metadata: Option<&Value>) -> bool {
    let Some(url) = email::verify_email_link(&state.cfg, token, to) else {
        tracing::error!("[email-verification] chybí STOREFRONT_PUBLIC_URL — odkaz na ověření nejde sestavit.");
        return false;
    };
    let url = email::with_customer_country(&state.cfg, url, email::customer_country_of(metadata).as_deref());
    let locale = email::customer_locale_of(metadata);
    let mut data = Map::new();
    data.insert("verification_url".into(), Value::from(url));
    data.insert("email".into(), Value::from(to));
    email::send_later(
        state.http.clone(),
        state.db.clone(),
        &state.cfg,
        Email {
            template: "email-verification".into(),
            to: to.to_string(),
            data: email::with_locale(data, locale),
            locale: locale.map(str::to_string),
            idempotency_key: Some(format!("email-verification:{customer_id}:{token}")),
        },
    );
    true
}

/// `GET /store/customers/me` (+ poslední návštěva účtu jako `stampCustomerLastSeen`).
async fn me(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Query(raw): Query<Vec<(String, String)>>,
) -> ApiResult<axum::response::Response> {
    use axum::response::IntoResponse;
    let fields = select_params(&raw)?;
    let id = ctx.actor_id().to_string();
    let sel = fields::parse(fields.as_deref(), DEFAULTS);
    let customer = customers::load(&state.db, &id, &sel)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("Customer with id: {id} was not found")))?;
    if state.cfg.writes {
        let due = {
            let mut recent = state.auth.last_seen.lock().await;
            let now = Instant::now();
            let fresh = recent.get(&id).is_some_and(|t| now.duration_since(*t).as_secs() < 24 * 3600);
            if !fresh {
                recent.insert(id.clone(), now);
            }
            !fresh
        };
        if due {
            let pool = state.db.clone();
            tokio::spawn(async move {
                // Jen evidence používání účtu — nepovedený zápis se zkusí zítra.
                let _ = customers::stamp_last_seen(&pool, &id).await;
            });
        }
    }
    Ok(Json(json!({ "customer": customer })).into_response())
}

/// SET část UPDATE z ověřeného těla (jen přítomné klíče; `metadata` se slučuje).
fn assignments(v: &Map<String, Value>, old_metadata: Option<&Value>) -> Vec<(String, Value)> {
    v.iter()
        .map(|(k, val)| {
            if k == "metadata" {
                (k.clone(), merge_metadata(old_metadata, val))
            } else {
                (k.clone(), val.clone())
            }
        })
        .collect()
}

/// UPDATE s hodnotami jako JSON (`$n::jsonb ->> 0` pro text, bool a jsonb zvlášť).
async fn apply_update(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    table: &str,
    id: &str,
    sets: &[(String, Value)],
) -> ApiResult<()> {
    if sets.is_empty() {
        return Ok(());
    }
    let mut sql = format!("update {table} set updated_at = now()");
    for (i, (col, val)) in sets.iter().enumerate() {
        let n = i + 2;
        let expr = match (col.as_str(), val) {
            ("metadata", _) => format!("${n}::jsonb"),
            (_, Value::Bool(_)) => format!("(${n}::jsonb)::boolean"),
            _ => format!("(${n}::jsonb ->> 0)"),
        };
        sql += &format!(", {col} = {expr}");
    }
    sql += " where id = $1";
    let mut q = sqlx::query(&sql).bind(id);
    for (col, val) in sets {
        q = match (col.as_str(), val) {
            ("metadata", Value::Null) => q.bind(Option::<Value>::None),
            ("metadata", v) => q.bind(v.clone()),
            (_, Value::Bool(_)) => q.bind(val.clone()),
            (_, v) => q.bind(json!([v])),
        };
    }
    q.execute(&mut **tx).await?;
    Ok(())
}

/// `POST /store/customers/me` (`updateCustomersWorkflow`).
async fn update_me(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Query(raw): Query<Vec<(String, String)>>,
    bytes: Bytes,
) -> ApiResult<Json<Value>> {
    let v = body::validate(&body::parse(&bytes)?, UPDATE_SPEC)?;
    let fields = select_params(&raw)?;
    let id = ctx.actor_id();
    let mut tx = state.db.begin().await?;
    let old: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from customer where id = $1 and deleted_at is null for update")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(old) = old {
        apply_update(&mut tx, "customer", id, &assignments(&v, old.as_ref())).await?;
    }
    tx.commit().await?;
    respond_customer(&state, id, fields.as_deref()).await
}

/// Adresa zákazníka (nesmazaná), jinak 404 jako `validateCustomerAddress`.
async fn own_address(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    customer_id: &str,
    address_id: &str,
) -> ApiResult<Option<Value>> {
    let row = sqlx::query("select metadata from customer_address where id = $1 and customer_id = $2 and deleted_at is null for update")
        .bind(address_id)
        .bind(customer_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("Address with id: {address_id} was not found")))?;
    Ok(row.get("metadata"))
}

/// `maybeUnsetDefault…AddressesStep`: nová výchozí adresa ruší dosavadní výchozí.
async fn unset_defaults(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, customer_id: &str, v: &Map<String, Value>) -> ApiResult<()> {
    for flag in ["is_default_shipping", "is_default_billing"] {
        if v.get(flag) == Some(&Value::Bool(true)) {
            sqlx::query(&format!(
                "update customer_address set {flag} = false, updated_at = now() where customer_id = $1 and {flag} = true and deleted_at is null"
            ))
            .bind(customer_id)
            .execute(&mut **tx)
            .await?;
        }
    }
    Ok(())
}

/// `POST /store/customers/me/addresses`.
async fn create_address(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Query(raw): Query<Vec<(String, String)>>,
    bytes: Bytes,
) -> ApiResult<Json<Value>> {
    let v = body::validate(&body::parse(&bytes)?, ADDRESS_SPEC)?;
    let fields = select_params(&raw)?;
    let customer_id = ctx.actor_id();
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let b = |k: &str| v.get(k).and_then(Value::as_bool).unwrap_or(false);
    let mut tx = state.db.begin().await?;
    unset_defaults(&mut tx, customer_id, &v).await?;
    sqlx::query(
        "insert into customer_address (id, customer_id, address_name, is_default_shipping, is_default_billing, company, first_name, \
         last_name, address_1, address_2, city, country_code, province, postal_code, phone, metadata, created_at, updated_at) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now(), now())",
    )
    .bind(ids::entity_id("cuaddr"))
    .bind(customer_id)
    .bind(s("address_name"))
    .bind(b("is_default_shipping"))
    .bind(b("is_default_billing"))
    .bind(s("company"))
    .bind(s("first_name"))
    .bind(s("last_name"))
    .bind(s("address_1"))
    .bind(s("address_2"))
    .bind(s("city"))
    .bind(s("country_code"))
    .bind(s("province"))
    .bind(s("postal_code"))
    .bind(s("phone"))
    .bind(v.get("metadata").filter(|m| !m.is_null()).cloned())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    respond_customer(&state, customer_id, fields.as_deref()).await
}

/// `POST /store/customers/me/addresses/:address_id`.
async fn update_address(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Path(address_id): Path<String>,
    Query(raw): Query<Vec<(String, String)>>,
    bytes: Bytes,
) -> ApiResult<Json<Value>> {
    let customer_id = ctx.actor_id();
    let v = body::validate(&body::parse(&bytes)?, ADDRESS_SPEC)?;
    let fields = select_params(&raw)?;
    let mut tx = state.db.begin().await?;
    let old_meta = own_address(&mut tx, customer_id, &address_id).await?;
    unset_defaults(&mut tx, customer_id, &v).await?;
    apply_update(&mut tx, "customer_address", &address_id, &assignments(&v, old_meta.as_ref())).await?;
    tx.commit().await?;
    respond_customer(&state, customer_id, fields.as_deref()).await
}

/// `DELETE /store/customers/me/addresses/:address_id` (adresa se maže natvrdo, jako v Meduse).
async fn delete_address(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Path(address_id): Path<String>,
    Query(raw): Query<Vec<(String, String)>>,
) -> ApiResult<Json<Value>> {
    let customer_id = ctx.actor_id();
    let fields = select_params(&raw)?;
    let mut tx = state.db.begin().await?;
    own_address(&mut tx, customer_id, &address_id).await?;
    sqlx::query("delete from customer_address where id = $1").bind(&address_id).execute(&mut *tx).await?;
    tx.commit().await?;
    let sel = fields::parse(fields.as_deref(), DEFAULTS);
    let parent = customers::load(&state.db, customer_id, &sel).await?;
    Ok(Json(json!({ "id": customer_id, "object": "address", "deleted": true, "parent": parent })))
}

/// `GET /store/customers/me/addresses` (q, city, country_code, postal_code, stránkování).
async fn list_addresses(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Query(raw): Query<Vec<(String, String)>>,
) -> ApiResult<Json<Value>> {
    let p = list_params(&raw, &["q", "city", "country_code", "postal_code", "with_deleted"], 50)?;
    let sel = fields::parse(p.fields.as_deref(), ADDRESS_DEFAULTS);
    let mut where_ = String::from("customer_id = $1 and deleted_at is null");
    let mut args: Vec<String> = vec![ctx.actor_id().to_string()];
    for col in ["city", "country_code", "postal_code"] {
        if let Some(vals) = p.filters.get(col) {
            args.push(serde_json::to_string(vals).unwrap_or_default());
            where_ += &format!(" and {col} in (select jsonb_array_elements_text(${}::jsonb))", args.len());
        }
    }
    if let Some(q) = p.filters.get("q").and_then(|v| v.first()) {
        args.push(format!("%{}%", q.replace('%', "\\%").replace('_', "\\_")));
        let n = args.len();
        let cols = ["address_name", "company", "first_name", "last_name", "address_1", "address_2", "city", "province", "postal_code"];
        where_ += &format!(" and ({})", cols.iter().map(|c| format!("{c} ilike ${n}")).collect::<Vec<_>>().join(" or "));
    }
    let order = match p.order.as_deref() {
        Some(_) => format!(" order by {}", p.order_sql(&["id", "city", "country_code", "postal_code", "created_at", "updated_at"], "id asc")),
        None => String::new(),
    };
    let count_sql = format!("select count(*) from customer_address where {where_}");
    let mut cq = sqlx::query_scalar::<_, i64>(&count_sql);
    for a in &args {
        cq = cq.bind(a);
    }
    let count = cq.fetch_one(&state.db).await?;
    let sql = format!("select * from customer_address where {where_}{order} limit {} offset {}", p.limit, p.offset);
    let mut q = sqlx::query(&sql);
    for a in &args {
        q = q.bind(a);
    }
    let rows = q.fetch_all(&state.db).await?;
    let addresses: Vec<Value> = rows.iter().map(|r| fields::project(&Value::Object(row_json(r)), &sel)).collect();
    Ok(Json(json!({ "addresses": addresses, "count": count, "offset": p.offset, "limit": p.limit })))
}

/// `GET /store/customers/me/addresses/:address_id`.
async fn retrieve_address(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    Path(address_id): Path<String>,
    Query(raw): Query<Vec<(String, String)>>,
) -> ApiResult<Json<Value>> {
    let fields = select_params(&raw)?;
    let sel = fields::parse(fields.as_deref(), ADDRESS_DEFAULTS);
    let row = sqlx::query("select * from customer_address where id = $1 and customer_id = $2 and deleted_at is null")
        .bind(&address_id)
        .bind(ctx.actor_id())
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("Address with id: {address_id} was not found")))?;
    Ok(Json(json!({ "address": fields::project(&Value::Object(row_json(&row)), &sel) })))
}
