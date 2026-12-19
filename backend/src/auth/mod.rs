//! Přihlášení zákazníků (`/auth/*`) jako Medusa 2.18 — emailpass provider, JWT,
//! session cookie, obnova hesla.
//!
//! | Routa | Co dělá |
//! |---|---|
//! | `POST /auth/customer/emailpass` | přihlášení → `{token}` |
//! | `POST /auth/customer/emailpass/register` | nová identita (nebo „nedokončená“ bez zákazníka) → token bez `actor_id` |
//! | `POST /auth/customer/emailpass/reset-password` | token obnovy + e-mail `password-reset`, vždy 201 |
//! | `POST /auth/customer/emailpass/update` | nové heslo s tokenem obnovy, pak ověřený e-mail a objednávky hosta |
//! | `POST/DELETE /auth/session` | session cookie z Bearer tokenu / odhlášení |
//! | `POST /auth/token/refresh` | nový token (s `actor_id`, když už zákazník existuje) |
//!
//! `POST /auth/user/emailpass` (správci) jde stejnou cestou s `actor_type: "user"`.
//! `GET /auth/mfa/factors` (seznam faktorů) a `GET /cloud/auth` vyřídí Rust.
//! Ostatní (registrace a obnova hesla správců, jiní provideři, zápisy MFA, `/auth/verification/*`) vyřizuje Medusa.

pub mod context;
pub mod identity;
pub mod jwt;
pub mod password;
pub mod session;
pub mod throttle;

use std::{collections::HashMap, sync::Arc, time::Instant};

use axum::{
    body::Bytes,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};
use tokio::sync::Mutex;

use self::{
    context::{AuthContext, CurrentSession, ANY, ANY_BEARER, ANY_SESSION},
    identity::EMAILPASS,
};
use crate::{
    body::{self, Kind},
    customers,
    email::{self, Email},
    error::{ApiError, ApiResult},
    proxy, AppState,
};

const ACTOR: &str = "customer";

/// Stav přihlašování v paměti procesu.
#[derive(Default)]
pub struct AuthState {
    pub sessions: session::SessionStore,
    pub throttle: throttle::Throttle,
    /// Kdy se naposled zapisovala poslední návštěva (jako `recent` v `customer-last-seen.ts`).
    pub last_seen: Mutex<HashMap<String, Instant>>,
}

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    let auth = |opts| middleware::from_fn_with_state((state.clone(), opts), context::authenticate);
    Router::new()
        .route("/auth/customer/emailpass", post(login).get(login))
        .route("/auth/user/emailpass", post(login_user).get(login_user))
        .route("/auth/customer/emailpass/register", post(register).route_layer(writes()))
        .route("/auth/customer/emailpass/reset-password", post(reset_password).route_layer(writes()))
        .route("/auth/customer/emailpass/update", post(update).route_layer(writes()))
        .route(
            "/auth/session",
            post(session_create).route_layer(auth(ANY_BEARER)).merge(axum::routing::delete(session_destroy).route_layer(auth(ANY_SESSION))),
        )
        .route("/auth/token/refresh", post(refresh).route_layer(auth(ANY)))
        // Přehled druhých faktorů (admin se ptá po přihlášení); zakládání a ověření dělá Medusa.
        .route("/auth/mfa/factors", get(mfa_factors).route_layer(auth(ANY)))
        .route_layer(middleware::from_fn_with_state(state.clone(), shop_server_gate))
        .layer(crate::cors(&state.cfg.auth_cors))
}

/// S2 (`backend/src/lib/store-gate.ts`): s `STORE_API_PRIVATE=1` jen s hlavičkou
/// `x-shop-server` = `SERVICE_PAIR_SECRET`. Platí pro /store a /auth/customer.
pub async fn shop_server_gate(State(state): State<Arc<AppState>>, req: Request, next: Next) -> Response {
    if !state.cfg.store_api_private {
        return next.run(req).await;
    }
    let path = req.uri().path();
    if !(path.starts_with("/store/") || path.starts_with("/auth/customer/")) {
        return next.run(req).await;
    }
    let Some(secret) = state.cfg.service_pair_secret.as_deref() else {
        return ApiError::message(
            StatusCode::SERVICE_UNAVAILABLE,
            "STORE_API_PRIVATE=1, ale chybí SERVICE_PAIR_SECRET i REVALIDATE_SECRET.",
        )
        .into_response();
    };
    let presented = req.headers().get("x-shop-server").and_then(|v| v.to_str().ok()).unwrap_or("").trim();
    let same = presented.len() == secret.len()
        && presented.bytes().zip(secret.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0;
    if presented.is_empty() || !same {
        return ApiError::message(StatusCode::FORBIDDEN, "Obchodní API je dostupné jen přes web obchodu.").into_response();
    }
    next.run(req).await
}

/// Neprázdný řetězec (`!x || !isString(x)` v emailpass provideru).
fn non_empty_str<'a>(b: &'a Value, k: &str) -> Option<&'a str> {
    b.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// Tělo přihlášení/registrace: express.json bere jen objekt nebo pole.
fn credentials(bytes: &Bytes) -> ApiResult<(String, String)> {
    let b = body::parse(bytes)?;
    if !(b.is_object() || b.is_array()) {
        return Err(ApiError::Invalid(format!("Unexpected JSON body: {}", body::js_string(&b))));
    }
    let password = non_empty_str(&b, "password").ok_or_else(|| ApiError::Unauthorized("Password should be a string".into()))?;
    let email = non_empty_str(&b, "email").ok_or_else(|| ApiError::Unauthorized("Email should be a string".into()))?;
    Ok((email.to_string(), password.to_string()))
}

fn token_response(state: &AppState, claims: Map<String, Value>) -> Json<Value> {
    Json(json!({ "token": jwt::issue(claims, &state.cfg.jwt_secret, &state.cfg.jwt_expires_in, None) }))
}

/// `POST /auth/customer/emailpass` — jen čte, zápis nepotřebuje.
async fn login(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Response> {
    login_as(&state, ACTOR, bytes).await
}

/// `POST /auth/user/emailpass` — přihlášení správce (admin). Stejná identita emailpass
/// jako u zákazníka (podle e-mailu), token nese `actor_type: "user"` a `app_metadata.user_id`.
async fn login_user(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Response> {
    login_as(&state, "user", bytes).await
}

/// `/auth/:actor_type/emailpass` (Medusa `auth/[actor_type]/[auth_provider]/route`).
async fn login_as(state: &AppState, actor: &str, bytes: Bytes) -> ApiResult<Response> {
    let (email, password) = credentials(&bytes)?;
    let invalid = || ApiError::Unauthorized("Invalid email or password".into());
    let identity = identity::find(&state.db, &email, EMAILPASS).await?.ok_or_else(invalid)?;
    let hash = identity.password_hash().map(str::to_string).ok_or_else(invalid)?;
    if !password::verify_async(hash, password).await {
        return Err(invalid());
    }
    // Druhý faktor (MFA) Rust neumí — zakládání faktorů v Rustu není a v obchodě je žádná
    // identita nemá. Kdyby přece: přihlášení odmítnout, ne vydat token bez druhého faktoru.
    if identity::has_mfa(&state.db, &identity.auth_identity_id).await? {
        return Err(ApiError::Unauthorized("Přihlášení s druhým faktorem (MFA) backend nepodporuje.".into()));
    }
    Ok(token_response(state, identity::token_claims(&identity, actor, EMAILPASS, true)).into_response())
}

/// `POST /auth/customer/emailpass/register`.
async fn register(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let (email, password) = credentials(&bytes)?;
    let identity = match identity::find(&state.db, &email, EMAILPASS).await? {
        Some(existing) => {
            // Bez přiřazeného zákazníka je identita „k převzetí“: heslo se přepíše.
            let present = match &existing.app_metadata {
                Some(Value::Object(m)) => !m.is_empty(),
                Some(Value::Null) | None => false,
                Some(_) => true,
            };
            if present {
                return Err(ApiError::Unauthorized("Identity with email already exists".into()));
            }
            let hash = password::hash_async(password).await;
            identity::set_password(&state.db, &existing, &hash).await?;
            existing
        }
        None => {
            let hash = password::hash_async(password).await;
            identity::create(&state.db, &email, EMAILPASS, &hash).await?
        }
    };
    Ok(token_response(&state, identity::token_claims(&identity, ACTOR, EMAILPASS, true)))
}

/// Odpověď `res.sendStatus(201)`.
fn created() -> Response {
    let mut r = (StatusCode::CREATED, "Created").into_response();
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    r
}

/// Strop žádostí podle adresy (před validací, jako middleware v Meduse).
pub async fn throttle_reset(state: &AppState, b: &Value) -> ApiResult<()> {
    if let Some(id) = b.get("identifier").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        if !state.auth.throttle.allow(id).await {
            tracing::warn!(otisk = %throttle::fingerprint(id), "obnova hesla: příliš mnoho žádostí");
            return Err(ApiError::message(StatusCode::TOO_MANY_REQUESTS, throttle::TOO_MANY));
        }
    }
    Ok(())
}

/// Token obnovy + e-mail (`generateResetPasswordTokenWorkflow` + subscriber `handle-reset-password`).
/// Neznámá adresa = nic (bez chyby, ať se z odpovědi nedá poznat, kdo má účet).
pub async fn send_reset(state: &AppState, entity_id: &str) -> ApiResult<()> {
    let Some(identity) = identity::find(&state.db, entity_id, EMAILPASS).await? else { return Ok(()) };
    let (token, jti) = identity::create_reset_token(&state.db, &identity, ACTOR, EMAILPASS, &state.cfg.jwt_secret).await?;

    // Jazyk a země odkazu podle zákazníka s touto adresou (účet má přednost před hostem).
    let meta: Option<Value> = sqlx::query_scalar(
        "select metadata from customer where email = $1 and deleted_at is null order by has_account desc limit 1",
    )
    .bind(entity_id)
    .fetch_optional(&state.db)
    .await?
    .flatten();
    let locale = email::customer_locale_of(meta.as_ref());
    let country = email::customer_country_of(meta.as_ref());
    let Some(url) = email::reset_password_link(&state.cfg, &token, entity_id) else {
        tracing::error!("E-mail s obnovou hesla NEODESLÁN: chybí STOREFRONT_PUBLIC_URL, odkaz nejde sestavit.");
        return Ok(());
    };
    let url = email::with_customer_country(&state.cfg, url, country.as_deref());
    let mut data = Map::new();
    data.insert("reset_url".into(), Value::from(url));
    data.insert("email".into(), Value::from(entity_id));
    email::send_later(
        state.http.clone(),
        state.db.clone(),
        &state.cfg,
        Email {
            template: "password-reset".into(),
            to: entity_id.to_string(),
            data: email::with_locale(data, locale),
            locale: locale.map(str::to_string),
            idempotency_key: Some(format!("password-reset:{jti}")),
        },
    );
    Ok(())
}

/// `POST /auth/customer/emailpass/reset-password` — vždy 201 „Created“.
async fn reset_password(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Response> {
    let b = body::parse(&bytes)?;
    throttle_reset(&state, &b).await?;
    let v = body::validate(&b, &[("identifier", Kind::Str), ("metadata", Kind::NullishRecord)])?;
    let identifier = v["identifier"].as_str().unwrap_or_default().to_string();
    if let Err(e) = send_reset(&state, &identifier).await {
        // throwOnError: false — chyba nesmí prozradit, jestli účet existuje.
        tracing::error!(error = %e, "obnova hesla selhala");
    }
    Ok(created())
}

/// Ověří token obnovy (`validateToken`): `purpose: "reset"`, `jti`, jednorázový řádek v DB.
async fn reset_token_identity(state: &AppState, headers: &HeaderMap) -> ApiResult<identity::Identity> {
    let invalid = || ApiError::Unauthorized("Invalid token".into());
    let token = context::bearer_token(headers).ok_or_else(invalid)?;
    let claims = jwt::verify(token, &state.cfg.jwt_secret).map_err(|_| invalid())?;
    if claims.get("actor_type").and_then(Value::as_str) != Some(ACTOR) {
        return Err(invalid());
    }
    let entity_id = claims.get("entity_id").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(invalid)?;
    let jti = claims.get("jti").and_then(Value::as_str).filter(|s| !s.is_empty());
    let (Some("reset"), Some(jti)) = (claims.get("purpose").and_then(Value::as_str), jti) else { return Err(invalid()) };
    if !identity::consume_reset_token(&state.db, jti, EMAILPASS, entity_id).await? {
        return Err(invalid());
    }
    identity::find(&state.db, entity_id, EMAILPASS).await?.ok_or_else(invalid)
}

/// Po novém hesle (`overitEmailPoObnoveMiddleware`): e-mail je prokázaný → ověřený
/// u všech záznamů s adresou a objednávky hosta patří k účtu. Na pozadí, chyba jen do logu.
pub fn after_password_set(state: Arc<AppState>, email: String) {
    tokio::spawn(async move {
        let email = email.to_lowercase();
        let run = async {
            customers::mark_email_verified(&state.db, &email, false).await?;
            let accounts: Vec<String> =
                sqlx::query_scalar("select id from customer where email = $1 and has_account = true and deleted_at is null")
                    .bind(&email)
                    .fetch_all(&state.db)
                    .await?;
            for id in accounts {
                customers::attach_guest_orders(&state.db, &id, &email).await?;
            }
            Ok::<_, ApiError>(())
        };
        if let Err(e) = run.await {
            tracing::warn!(error = %e, "[obnova hesla] e-mail se nepodařilo označit jako ověřený");
        }
    });
}

/// `POST /auth/customer/emailpass/update` (nové heslo z odkazu v e-mailu).
async fn update(State(state): State<Arc<AppState>>, headers: HeaderMap, bytes: Bytes) -> ApiResult<Json<Value>> {
    let identity = reset_token_identity(&state, &headers).await?;
    let b = body::parse(&bytes)?;
    // Bez hesla provider vrátí úspěch bez identity → route odpoví 401 (token je už spotřebovaný).
    let password = non_empty_str(&b, "password").ok_or_else(|| ApiError::Unauthorized("Unauthorized".into()))?;
    let hash = password::hash_async(password.to_string()).await;
    identity::set_password(&state.db, &identity, &hash).await?;
    after_password_set(state.clone(), identity.entity_id.clone());
    Ok(Json(json!({ "success": true })))
}

/// `POST /auth/session` — session cookie z ověřeného Bearer tokenu.
async fn session_create(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>) -> Response {
    let sid = state.auth.sessions.create(ctx.0.clone()).await;
    let cookie = session::set_cookie(&sid, &state.cfg.cookie_secret, state.cfg.production);
    let mut r = Json(json!({ "user": Value::Object(ctx.0) })).into_response();
    if let Ok(v) = HeaderValue::from_str(&cookie) {
        r.headers_mut().insert(header::SET_COOKIE, v);
    }
    r
}

/// `DELETE /auth/session` — odhlášení session.
async fn session_destroy(State(state): State<Arc<AppState>>, Extension(CurrentSession(sid)): Extension<CurrentSession>) -> Response {
    state.auth.sessions.destroy(&sid).await;
    let mut r = Json(json!({ "success": true })).into_response();
    if let Ok(v) = HeaderValue::from_str(&session::clear_cookie()) {
        r.headers_mut().insert(header::SET_COOKIE, v);
    }
    r
}

/// `POST /auth/token/refresh`.
async fn refresh(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
) -> ApiResult<Response> {
    let provider = ctx
        .auth_provider()
        .ok_or_else(|| ApiError::Unauthorized("The auth provider is not set while refreshing token".into()))?
        .to_string();
    let auth_identity_id = ctx.auth_identity_id().to_string();
    let identity = match identity::find_by_auth_identity(&state.db, &auth_identity_id, &provider).await? {
        Some(i) => i,
        None => {
            // Identita bez tohoto providera: token se vydá jen z app_metadata.
            let app = identity::app_metadata(&state.db, &auth_identity_id)
                .await?
                .ok_or_else(|| ApiError::NotFound(format!("AuthIdentity with id: {auth_identity_id} was not found")))?;
            identity::Identity {
                auth_identity_id: auth_identity_id.clone(),
                app_metadata: app,
                provider_identity_id: String::new(),
                entity_id: String::new(),
                provider_metadata: None,
                user_metadata: None,
            }
        }
    };
    if ctx.actor_id().is_empty() && identity::has_mfa(&state.db, &auth_identity_id).await? {
        return Err(ApiError::Unauthorized("Přihlášení s druhým faktorem (MFA) backend nepodporuje.".into()));
    }
    Ok(token_response(&state, identity::token_claims(&identity, ctx.actor_type(), &provider, true)).into_response())
}

/// `GET /auth/mfa/factors` (Medusa `auth/mfa/factors/route.js` → `listAuthMfa`): nesmazané
/// faktory identity podle `id`, bez `provider_metadata` (`serializeMfaFactor_`). Serializace
/// MikroORM přidá nenačtenou vazbu jako `auth_identity: {id}` hned za `auth_identity_id`.
async fn mfa_factors(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query(
        "select id, auth_identity_id, provider, status, metadata, created_at, updated_at, deleted_at
           from auth_mfa_factor where auth_identity_id = $1 and deleted_at is null order by id asc",
    )
    .bind(ctx.auth_identity_id())
    .fetch_all(&state.db)
    .await?;
    let factors: Vec<Value> = rows
        .iter()
        .map(|r| {
            let mut out = Map::new();
            for (k, v) in crate::db::row_json(r) {
                let identity = (k == "auth_identity_id").then(|| json!({ "id": v.clone() }));
                out.insert(k, v);
                if let Some(identity) = identity {
                    out.insert("auth_identity".into(), identity);
                }
            }
            Value::Object(out)
        })
        .collect();
    Ok(Json(json!({ "mfa_factors": factors })))
}

/// `GET /cloud/auth` (Medusa `cloud/auth/route.js`): přihlášení přes Medusa Cloud je zapnuté,
/// jen když `projectConfig.http.authMethodsPerActor.user` obsahuje `cloud` — `medusa-config.js`
/// projektu `authMethodsPerActor` nenastavuje, takže vždy vypnuto. Bez přihlášení.
pub async fn cloud_auth() -> Json<Value> {
    Json(json!({ "enabled": false }))
}
