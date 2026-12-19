//! Vlastní routy projektu kolem účtu (`backend/src/api/store/customers/**`,
//! `backend/src/api/store/password-reset`), které obchod volá při registraci,
//! přihlášení a správě účtu. Tvar odpovědí je jejich (`{"message": …}`), ne Medusy.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Query, State},
    http::StatusCode,
    Extension, Json,
};
use chrono::Utc;
use serde_json::{json, Map, Value};
use sqlx::Row;

use crate::{
    auth::{self, context::AuthContext, identity, password},
    body,
    customers,
    db::{iso, row_json},
    email::{self, Email},
    error::{ApiError, ApiResult},
    ids,
    store::customers::send_verification,
    AppState,
};

fn msg(status: StatusCode, m: &str) -> ApiError {
    ApiError::message(status, m)
}

/// `GET /store/customers/by-email?email=` — má adresa registrovaný účet? (hosté se nepočítají)
pub async fn by_email(State(state): State<Arc<AppState>>, Query(raw): Query<Vec<(String, String)>>) -> ApiResult<Json<Value>> {
    let email = raw.iter().find(|(k, _)| k == "email").map(|(_, v)| v.as_str()).unwrap_or("");
    if email.is_empty() {
        return Err(ApiError::Json(StatusCode::BAD_REQUEST, json!({ "error": "Email is required" })));
    }
    let registered: bool = sqlx::query_scalar(
        "select exists(select 1 from customer where email = $1 and has_account = true and deleted_at is null)",
    )
    .bind(email)
    .fetch_one(&state.db)
    .await?;
    Ok(Json(json!({ "registered": registered })))
}

/// Registrovaný zákazník s adresou (`listCustomers({ email, has_account: true })`).
async fn accounts_by_email(state: &AppState, email: &str) -> ApiResult<Vec<Map<String, Value>>> {
    let rows = sqlx::query("select * from customer where email = $1 and has_account = true and deleted_at is null")
        .bind(email)
        .fetch_all(&state.db)
        .await?;
    Ok(rows.iter().map(row_json).collect())
}

/// `POST /store/customers/resend-verification-email` `{email}`.
pub async fn resend_verification(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let b = body::parse(&bytes)?;
    let Some(email) = b.get("email").and_then(Value::as_str).filter(|e| !e.is_empty()).map(str::to_string) else {
        return Err(msg(StatusCode::BAD_REQUEST, "Chybí e-mailová adresa."));
    };
    let run = async {
        let Some(customer) = accounts_by_email(&state, &email).await?.into_iter().next() else {
            return Err(msg(StatusCode::NOT_FOUND, "K tomuto e-mailu nepatří žádný registrovaný účet."));
        };
        let meta = customer.get("metadata").cloned().filter(|m| !m.is_null());
        if meta.as_ref().and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true)) {
            return Ok(Json(json!({ "message": "E-mail už je ověřený — stačí se přihlásit." })));
        }
        let id = customer["id"].as_str().unwrap_or_default().to_string();
        // Platný token se použije znovu (starší e-mail funguje dál), prošlý se vymění.
        let current = meta.as_ref().and_then(|m| m.get("email_verification_token")).and_then(Value::as_str).map(str::to_string);
        let expires = meta
            .as_ref()
            .and_then(|m| m.get("email_verification_expires_at"))
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
        let expired = current.is_none() || expires.map_or(true, |t| t < Utc::now());
        let mut meta_now = meta.clone();
        let token = if expired {
            let token = ids::uuid_v4();
            let update = json!({
                "email_verification_token": token,
                "email_verification_expires_at": iso(Utc::now() + chrono::Duration::hours(24)),
                "email_verified": false,
            });
            let merged = customers::merge_metadata(meta.as_ref(), &update);
            sqlx::query("update customer set metadata = $2, updated_at = now() where id = $1")
                .bind(&id)
                .bind(&merged)
                .execute(&state.db)
                .await?;
            meta_now = Some(merged);
            token
        } else {
            current.unwrap_or_default()
        };
        if !send_verification(&state, &id, &email, &token, meta_now.as_ref()) {
            return Err(msg(StatusCode::INTERNAL_SERVER_ERROR, "Odkaz teď neumíme sestavit. Napište nám prosím."));
        }
        Ok(Json(json!({ "message": "Ověřovací e-mail je na cestě." })))
    };
    match run.await {
        Ok(r) => Ok(r),
        Err(e @ ApiError::Json(..)) => Err(e),
        Err(e) => {
            tracing::error!(error = %e, "resend-verification-email");
            Err(msg(StatusCode::INTERNAL_SERVER_ERROR, "Ověřovací e-mail se nepodařilo odeslat. Zkuste to prosím za chvíli."))
        }
    }
}

/// Věta o připojených objednávkách (`verify-email/route.ts`).
fn attached_message(n: usize) -> String {
    if n == 0 {
        return "E-mail je ověřený.".into();
    }
    let what = match n {
        1 => "vaši dřívější objednávku".to_string(),
        2..=4 => format!("{n} dřívější objednávky"),
        _ => format!("{n} dřívějších objednávek"),
    };
    format!("E-mail je ověřený. K účtu jsme připojili {what}.")
}

/// `POST /store/customers/verify-email` `{token, email}`.
pub async fn verify_email(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let b = body::parse(&bytes)?;
    let token = b.get("token").and_then(Value::as_str).filter(|s| !s.is_empty());
    let email = b.get("email").and_then(Value::as_str).filter(|s| !s.is_empty());
    let (Some(token), Some(email)) = (token, email) else {
        return Err(msg(StatusCode::BAD_REQUEST, "Chybí token nebo e-mail."));
    };
    let accounts = accounts_by_email(&state, email).await.unwrap_or_default();
    let token_of = |c: &Map<String, Value>| c.get("metadata").and_then(|m| m.get("email_verification_token")).and_then(Value::as_str).map(str::to_string);
    let customer = accounts.iter().find(|c| token_of(c).as_deref() == Some(token)).or(accounts.first()).cloned();
    let meta = customer.as_ref().and_then(|c| c.get("metadata")).cloned().filter(|m| !m.is_null());
    let Some(customer) = customer.filter(|c| token_of(c).is_some()) else {
        // Ověřený účet má token smazaný — druhé kliknutí na stejný odkaz je úspěch.
        if meta.as_ref().and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true)) {
            return Ok(Json(json!({ "ok": true, "message": "E-mail už je ověřený." })));
        }
        return Err(msg(StatusCode::NOT_FOUND, "Odkaz neplatí. Nechte si poslat nový."));
    };
    let matches = token_of(&customer).as_deref() == Some(token);
    let expired = meta
        .as_ref()
        .and_then(|m| m.get("email_verification_expires_at"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).map(|t| t < Utc::now()).unwrap_or(false));
    if !matches || expired {
        return Err(msg(StatusCode::BAD_REQUEST, "Odkaz už neplatí. Nechte si poslat nový."));
    }
    let id = customer["id"].as_str().unwrap_or_default().to_string();
    let update = json!({ "email_verified": true, "email_verification_token": null, "email_verification_expires_at": null });
    let saved = sqlx::query("update customer set metadata = $2, updated_at = now() where id = $1")
        .bind(&id)
        .bind(customers::merge_metadata(meta.as_ref(), &update))
        .execute(&state.db)
        .await;
    if let Err(e) = saved {
        tracing::error!(error = %e, "[VERIFY EMAIL] uložení");
        return Err(msg(StatusCode::INTERNAL_SERVER_ERROR, "Ověření se nepodařilo uložit."));
    }

    // Prokázaný e-mail → dřívější nákupy bez účtu patří k účtu (nesmí shodit ověření).
    let cust_email = customer.get("email").and_then(Value::as_str).unwrap_or(email).to_string();
    let attached = match customers::attach_guest_orders(&state.db, &id, &cust_email).await {
        Ok(n) => n,
        Err(e) => {
            tracing::error!(error = %e, "[VERIFY EMAIL] objednávky hosta se nepodařilo připojit");
            0
        }
    };

    // Uvítací e-mail patří k ověření adresy, ne k založení účtu (klíč na zákazníka = jednou).
    let locale = email::customer_locale_of(meta.as_ref());
    let mut data = Map::new();
    data.insert("customerName".into(), Value::from(customer.get("first_name").and_then(Value::as_str).unwrap_or("")));
    email::send_later(
        state.http.clone(),
        state.db.clone(),
        &state.cfg,
        Email {
            template: "welcome".into(),
            to: cust_email,
            data: email::with_locale(data, locale),
            locale: locale.map(str::to_string),
            idempotency_key: Some(format!("welcome:{id}")),
        },
    );

    let updated = sqlx::query("select * from customer where id = $1 and deleted_at is null")
        .bind(&id)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .map(|r| Value::Object(row_json(&r)));
    Ok(Json(json!({ "ok": true, "message": attached_message(attached), "pripojeno": attached, "customer": updated })))
}

/// `POST /store/password-reset` `{identifier}` — poctivá odpověď `sent` / `guest` / `no-account`.
pub async fn password_reset(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let b = body::parse(&bytes)?;
    auth::throttle_reset(&state, &b).await?;
    let email = b.get("identifier").and_then(Value::as_str).map(|s| s.trim().to_lowercase()).unwrap_or_default();
    let shape = {
        use std::sync::OnceLock;
        static RE: OnceLock<regex::Regex> = OnceLock::new();
        RE.get_or_init(|| regex::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$").expect("regex"))
    };
    if email.is_empty() || email.len() > 254 || !shape.is_match(&email) {
        return Err(msg(StatusCode::BAD_REQUEST, "Zadejte prosím platnou e-mailovou adresu."));
    }
    // stavAdresy: přihlášení (emailpass) → účet; jinak zákazník → host; jinak nikdo.
    if identity::find(&state.db, &email, identity::EMAILPASS).await?.is_none() {
        let guest: bool = sqlx::query_scalar("select exists(select 1 from customer where email = $1 and deleted_at is null)")
            .bind(&email)
            .fetch_one(&state.db)
            .await?;
        return Ok(Json(json!({ "status": if guest { "guest" } else { "no-account" } })));
    }
    auth::send_reset(&state, &email).await?;
    Ok(Json(json!({ "status": "sent" })))
}

/// `POST /store/customers/me/password` `{old_password, new_password}`.
///
/// Medusa to dělá oklikou (token obnovy přes vlastní HTTP volání a `updateProvider`)
/// a staré heslo tam ve skutečnosti neověřuje: `auth.authenticate("customer.emailpass", …)`
/// nikdy nevyhodí, jen vrátí `{success: false}`. Rust staré heslo ověřuje.
pub async fn change_password(
    State(state): State<Arc<AppState>>,
    Extension(ctx): Extension<AuthContext>,
    bytes: Bytes,
) -> ApiResult<Json<Value>> {
    let b = body::parse(&bytes).unwrap_or(Value::Null);
    let old = b.get("old_password").and_then(Value::as_str).filter(|s| !s.is_empty());
    let new = b.get("new_password").and_then(Value::as_str).filter(|s| !s.is_empty());
    let (Some(old), Some(new)) = (old, new) else {
        return Err(msg(StatusCode::BAD_REQUEST, "Missing required fields"));
    };
    let email: Option<String> = sqlx::query("select email from customer where id = $1 and deleted_at is null")
        .bind(ctx.actor_id())
        .fetch_optional(&state.db)
        .await?
        .and_then(|r| r.get::<Option<String>, _>("email"))
        .filter(|e| !e.is_empty());
    let Some(email) = email else {
        return Err(msg(StatusCode::BAD_REQUEST, "Customer email not found"));
    };
    let Some(identity) = identity::find(&state.db, &email, identity::EMAILPASS).await? else {
        // V Meduse se token neobjeví a route po 10 s vrátí 504.
        return Err(msg(StatusCode::GATEWAY_TIMEOUT, "Token se nepodařilo získat včas."));
    };
    let hash = identity.password_hash().map(str::to_string).unwrap_or_default();
    if !password::verify_async(hash, old.to_string()).await {
        return Err(msg(StatusCode::BAD_REQUEST, "Staré heslo není správné"));
    }
    let new_hash = password::hash_async(new.to_string()).await;
    identity::set_password(&state.db, &identity, &new_hash).await?;
    // V Meduse jde změna přes /auth/customer/emailpass/update → týž dovětek jako u obnovy.
    auth::after_password_set(state.clone(), email);
    Ok(Json(json!({ "ok": true })))
}
