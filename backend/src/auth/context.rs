//! Kdo volá — `authenticate(actorType, authType, options)` z Medusy jako middleware.
//!
//! Pořadí jako v Meduse: nejdřív session (`connect.sid`), pak `Authorization: Bearer`.
//! Projde, kdo má `actor_id`; s `allow_unregistered` i ten, kdo má jen
//! `auth_identity_id` (token z registrace, ještě bez zákazníka). Jinak 401
//! `{"message":"Unauthorized"}`.
//!
//! Znovupoužitelné pro další routy (vlastnictví košíku, objednávek):
//! `route_layer(from_fn_with_state((state, CUSTOMER), authenticate))` a v handleru
//! `Extension<AuthContext>`.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::{Map, Value};

use crate::{auth::jwt, auth::session, error::ApiError, AppState};

/// Ověřený kontext — obsah JWT (nebo session) tak, jak ho vidí Medusa v `req.auth_context`.
#[derive(Clone, Debug)]
pub struct AuthContext(pub Map<String, Value>);

impl AuthContext {
    fn str(&self, k: &str) -> &str {
        self.0.get(k).and_then(Value::as_str).unwrap_or("")
    }
    pub fn actor_id(&self) -> &str {
        self.str("actor_id")
    }
    pub fn actor_type(&self) -> &str {
        self.str("actor_type")
    }
    pub fn auth_identity_id(&self) -> &str {
        self.str("auth_identity_id")
    }
    pub fn auth_provider(&self) -> Option<&str> {
        self.0.get("auth_provider").and_then(Value::as_str).filter(|s| !s.is_empty())
    }
}

/// Session, ze které kontext pochází (pro `DELETE /auth/session`).
#[derive(Clone, Debug)]
pub struct CurrentSession(pub String);

#[derive(Clone, Copy, Debug)]
pub struct AuthOpts {
    pub actors: &'static [&'static str],
    pub session: bool,
    pub bearer: bool,
    pub allow_unregistered: bool,
    /// Tajný API klíč (`Authorization: Basic sk_…`) — jen admin (`user`).
    pub api_key: bool,
}

/// `/store/customers/me*`: `authenticate("customer", ["session", "bearer"])`.
pub const CUSTOMER: AuthOpts = AuthOpts { actors: &["customer"], session: true, bearer: true, allow_unregistered: false, api_key: false };
/// `POST /store/customers`: i token z registrace.
pub const CUSTOMER_UNREGISTERED: AuthOpts = AuthOpts { allow_unregistered: true, ..CUSTOMER };
/// `/admin/*`: `authenticate("user", ["session", "bearer", "api-key"])`.
pub const ADMIN: AuthOpts = AuthOpts { actors: &["user"], session: true, bearer: true, allow_unregistered: false, api_key: true };
/// `POST /auth/session`: `authenticate("*", "bearer", { allowUnregistered: true })`.
pub const ANY_BEARER: AuthOpts = AuthOpts { actors: &["*"], session: false, bearer: true, allow_unregistered: true, api_key: false };
/// `DELETE /auth/session`: jen session.
pub const ANY_SESSION: AuthOpts = AuthOpts { actors: &["*"], session: true, bearer: false, allow_unregistered: true, api_key: false };
/// `POST /auth/token/refresh`: session i bearer.
pub const ANY: AuthOpts = AuthOpts { actors: &["*"], session: true, bearer: true, allow_unregistered: true, api_key: false };

fn permitted(opts: &AuthOpts, actor_type: &str) -> bool {
    opts.actors.iter().any(|a| *a == "*" || *a == actor_type)
}

/// Výsledek hledání kontextu.
pub struct Resolved {
    pub ctx: Option<AuthContext>,
    pub session: Option<String>,
    /// Podepsaná `connect.sid`, kterou Rust nezná — nejspíš session Medusy.
    pub foreign_session: bool,
    /// Platný token ValeCMS Studia, ale správce s tímto e-mailem v obchodu není.
    pub studio_unknown: Option<String>,
}

/// Token ValeCMS Studia (admin obchodu ve Studiu): HS256 se sdíleným `STUDIO_SHARED_SECRET`,
/// `{iss: "valecms-studio", sub: <e-mail správce>, role: "owner"|"admin", iat, exp}`,
/// platnost nejvýš 60 s (+ tolerance hodin ±30 s), nový token na každý požadavek. Správce se
/// najde podle e-mailu (emailpass identita) → kontext jako po přihlášení, `via: "studio"`.
/// `Ok(None)` = není to token Studia; `Err(e-mail)` = token platný, správce neexistuje.
async fn studio_context(state: &AppState, token: &str) -> Result<Option<AuthContext>, String> {
    const SKEW: i64 = 30;
    let Some(secret) = std::env::var("STUDIO_SHARED_SECRET").ok().filter(|s| s.len() >= 16) else { return Ok(None) };
    let now = chrono::Utc::now().timestamp();
    let Ok(claims) = jwt::verify_at(token, &secret, now - SKEW) else { return Ok(None) };
    if claims.get("iss").and_then(Value::as_str) != Some("valecms-studio") {
        return Ok(None);
    }
    let (Some(iat), Some(exp)) = (claims.get("iat").and_then(Value::as_i64), claims.get("exp").and_then(Value::as_i64)) else { return Ok(None) };
    if exp - iat > 60 || iat > now + SKEW || !matches!(claims.get("role").and_then(Value::as_str), Some("owner" | "admin")) {
        return Ok(None);
    }
    let Some(email) = claims.get("sub").and_then(Value::as_str).map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) else { return Ok(None) };
    let identity = match crate::auth::identity::find(&state.db, &email, "emailpass").await {
        Ok(Some(i)) => i,
        _ => return Err(email),
    };
    let mut c = crate::auth::identity::token_claims(&identity, "user", "emailpass", true);
    if c.get("actor_id").and_then(Value::as_str).unwrap_or("").is_empty() {
        return Err(email);
    }
    c.insert("via".into(), Value::from("studio"));
    // Role ve Studiu (`owner` / `admin`): zálohu obchodu smí jen majitel.
    c.insert("studio_role".into(), claims.get("role").cloned().unwrap_or(Value::Null));
    Ok(Some(AuthContext(c)))
}

/// Bearer token z hlavičky (`(\S+)\s+(\S+)`, typ bez ohledu na velikost písmen).
pub fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let h = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let mut it = h.split_whitespace();
    let (ty, token) = (it.next()?, it.next()?);
    ty.eq_ignore_ascii_case("bearer").then_some(token)
}

pub async fn resolve(state: &AppState, headers: &HeaderMap, opts: &AuthOpts) -> Resolved {
    let mut out = Resolved { ctx: None, session: None, foreign_session: false, studio_unknown: None };
    if opts.session {
        let cookie = headers.get_all(header::COOKIE).iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join("; ");
        if let Some(Ok(sid)) = session::sid_from_cookie_header(&cookie, &state.cfg.cookie_secret) {
            match state.auth.sessions.lookup(&sid).await {
                session::Lookup::Active(ctx) => {
                    let ctx = AuthContext(ctx);
                    if permitted(opts, ctx.actor_type()) {
                        out.ctx = Some(ctx);
                        out.session = Some(sid);
                    }
                }
                session::Lookup::Ended => {}
                session::Lookup::Unknown => out.foreign_session = true,
            }
        }
    }
    if out.ctx.is_none() && opts.bearer {
        if let Some(token) = bearer_token(headers) {
            if let Ok(claims) = jwt::verify(token, &state.cfg.jwt_secret) {
                let ctx = AuthContext(claims);
                if permitted(opts, ctx.actor_type()) {
                    out.ctx = Some(ctx);
                }
            } else if opts.actors == ["user"] {
                match studio_context(state, token).await {
                    Ok(Some(ctx)) => out.ctx = Some(ctx),
                    Ok(None) => {}
                    Err(email) => out.studio_unknown = Some(email),
                }
            }
        }
    }
    out
}

/// Middleware: `from_fn_with_state((state, CUSTOMER), authenticate)`.
pub async fn authenticate(State((state, opts)): State<(Arc<AppState>, AuthOpts)>, mut req: Request, next: Next) -> Response {
    // Tajný API klíč (Basic) má přednost před session i Bearer — jen u výhradně adminských rout.
    if opts.api_key && opts.actors == ["user"] {
        if let Some(ctx) = api_key_context(&state, req.headers()).await {
            req.extensions_mut().insert(ctx);
            return next.run(req).await;
        }
    }
    let r = resolve(&state, req.headers(), &opts).await;
    let ok = match &r.ctx {
        Some(c) if !c.actor_id().is_empty() => true,
        Some(c) => opts.allow_unregistered && !c.auth_identity_id().is_empty() && permitted(&opts, c.actor_type()),
        None => false,
    };
    if ok {
        if let Some(sid) = r.session {
            req.extensions_mut().insert(CurrentSession(sid));
        }
        req.extensions_mut().insert(r.ctx.expect("ověřeno výš"));
        return next.run(req).await;
    }
    if let Some(email) = &r.studio_unknown {
        return ApiError::message(StatusCode::UNAUTHORIZED, format!("Účet {email} v obchodu neexistuje.")).into_response();
    }
    // Tajný klíč poslaný jako Bearer: Medusa místo „Unauthorized“ poradí.
    if opts.api_key && bearer_token(req.headers()).is_some_and(|t| t.starts_with("sk_")) {
        return ApiError::message(
            StatusCode::UNAUTHORIZED,
            "A secret API key was passed as a Bearer token. Secret API keys must be sent using HTTP Basic authentication instead (Authorization: Basic <secret-api-key>).",
        )
        .into_response();
    }
    ApiError::message(StatusCode::UNAUTHORIZED, "Unauthorized").into_response()
}

/// Tajný API klíč z `Authorization: Basic …` (`getApiKeyInfo` + `apiKeyModule.authenticate`):
/// token `sk_…` (nebo base64 `sk_…:`), klíč typu `secret`, nezrušený (nebo zrušený až
/// v budoucnu), shoda `scrypt(token, sůl, 64)` (N = 16384, r = 8, p = 1) s uloženým hexem.
/// Kontext jako Medusa: `actor_type: "api-key"`, `actor_id` = id klíče.
pub async fn api_key_context(state: &AppState, headers: &HeaderMap) -> Option<AuthContext> {
    use base64::Engine;
    let h = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let mut parts = h.split(' ');
    let (ty, token) = (parts.next()?, parts.next()?);
    if !ty.eq_ignore_ascii_case("basic") || token.is_empty() {
        return None;
    }
    let mut token = if token.starts_with("sk_") {
        token.to_string()
    } else {
        // Buffer.from(…, "base64") je shovívavý: ignoruje neplatné znaky i chybějící `=`.
        let clean: String = token.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '-' | '_')).collect();
        let clean = clean.replace('-', "+").replace('_', "/");
        let engine = base64::engine::GeneralPurpose::new(
            &base64::alphabet::STANDARD,
            base64::engine::GeneralPurposeConfig::new().with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
        );
        String::from_utf8_lossy(&engine.decode(clean).ok()?).into_owned()
    };
    if token.ends_with(':') {
        token.pop();
    }
    if !token.starts_with("sk_") {
        return None;
    }
    // `redactKey`: prvních 6 a poslední 3 znaky (JS `slice` po UTF-16 jednotkách; klíč je ASCII).
    let chars: Vec<char> = token.chars().collect();
    let tail: String = chars[chars.len().saturating_sub(3)..].iter().collect();
    let redacted = format!("{}***{}", chars.iter().take(6).collect::<String>(), tail);
    let keys: Vec<(String, String, String)> = sqlx::query_as(
        "select id, token, salt from api_key where type = 'secret' and redacted = $1 and (revoked_at is null or revoked_at > now()) and deleted_at is null",
    )
    .bind(&redacted)
    .fetch_all(&state.db)
    .await
    .ok()?;
    for (id, hashed, salt) in keys {
        let t = token.clone();
        let ok = tokio::task::spawn_blocking(move || {
            let params = scrypt::Params::new(14, 8, 1, 64).ok()?;
            let mut out = [0u8; 64];
            scrypt::scrypt(t.as_bytes(), salt.as_bytes(), &params, &mut out).ok()?;
            Some(out.iter().map(|b| format!("{b:02x}")).collect::<String>() == hashed)
        })
        .await
        .ok()
        .flatten()
        .unwrap_or(false);
        if ok {
            let mut m = Map::new();
            m.insert("actor_id".into(), Value::String(id));
            m.insert("actor_type".into(), Value::String("api-key".into()));
            m.insert("auth_identity_id".into(), Value::String(String::new()));
            m.insert("app_metadata".into(), Value::Object(Map::new()));
            m.insert("user_metadata".into(), Value::Object(Map::new()));
            return Some(AuthContext(m));
        }
    }
    None
}
