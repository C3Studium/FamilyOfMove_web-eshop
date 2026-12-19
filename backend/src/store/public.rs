//! Vlastní routy projektu, které dřív vyřizovala jen Medusa (přepis 1:1 z `backend/src/api/**`):
//!
//! | Routa | TS |
//! |---|---|
//! | `POST /store/contact` | `store/contact/route.ts` (+ `lib/order-change-request.ts`) |
//! | `POST /store/customers/delete-account` | `store/customers/delete-account/route.ts` (`lib/customer-erasure.ts`) |
//! | `POST /store/customers/me/password/token` | `store/customers/me/password/token/route.ts` |
//! | `POST /store/reviews` | `store/reviews/route.ts` + `workflows/create-review.ts` |
//! | `GET/POST /email-optout` | `email-optout/route.ts` (`lib/email-optout*.ts`) |
//! | `GET /key-exchange` | `key-exchange/route.ts` |
//! | `GET /shop-version` | `shop-version/route.ts` |
//! | `GET /hooks/parovani` | `hooks/parovani/route.ts` |
//! | `POST /hooks/provoz` | `hooks/provoz/route.ts` |
//!
//! Tvar odpovědí je jejich (`{"message": …}`, `{ok}`…), ne chyby Medusy.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use chrono::Utc;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use sqlx::Row;

use crate::{
    auth::{
        context::{self, AuthContext, CUSTOMER},
        identity, password,
    },
    body,
    error::{ApiError, ApiResult},
    keys,
    provoz::{
        customer_email::{self, CustomerEmail},
        hlidka,
        notify::{self, Audience, MerchantNotification},
    },
    proxy, AppState,
};

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let auth = |opts| middleware::from_fn_with_state((state.clone(), opts), context::authenticate);
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    let store = Router::new()
        .route("/store/contact", post(contact).route_layer(writes()))
        .route("/store/customers/delete-account", post(delete_account).route_layer(auth(CUSTOMER)).route_layer(writes()))
        .route("/store/customers/me/password/token", post(password_token).route_layer(auth(CUSTOMER)).route_layer(writes()))
        .route("/store/reviews", post(create_review).route_layer(auth(CUSTOMER)).route_layer(writes()))
        .route("/store/reviews/{id}/report", post(report_review).route_layer(writes()))
        .route("/store/customers/me/reviews", get(my_reviews).route_layer(auth(CUSTOMER)))
        .route("/store/promotions/{code}", get(promotion_status))
        .route("/store/restock-subscriptions", post(restock_subscribe).route_layer(writes()))
        .route("/store/variants/{id}/price", post(variant_price))
        .route("/store/navod/klipy", get(navod_klipy))
        .route("/store/documents/{key}", get(site_document))
        .route_layer(middleware::from_fn_with_state(state.clone(), keys::require_publishable_key))
        .route_layer(middleware::from_fn_with_state(state.clone(), crate::auth::shop_server_gate))
        .layer(crate::cors(&state.cfg.store_cors));
    Router::new()
        .route("/email-optout", get(email_optout_get).post(email_optout_post).route_layer(writes()))
        .route("/key-exchange", get(key_exchange))
        .route("/shop-version", get(shop_version))
        .route("/hooks/parovani", get(parovani))
        .route("/hooks/provoz", post(provoz).route_layer(writes()))
        .merge(store)
}

fn ctx(state: &AppState) -> crate::provoz::Ctx {
    crate::checkout::ctx(&state.db)
}

/// `String.prototype.trim` (Unicode White_Space + BOM).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Délka řetězce v JavaScriptu (UTF-16 jednotky) — `min`/`max` v zodu.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// zod `z.string().trim().min(min).max(max)` (nepovinný = `.optional()`): oříznutá hodnota,
/// `Err` = nevyhovuje. Chybějící klíč u nepovinného = `Ok(None)`.
fn zstr(o: &Map<String, Value>, k: &str, min: usize, max: usize, trim: bool, optional: bool) -> Result<Option<String>, ()> {
    match o.get(k) {
        None if optional => Ok(None),
        Some(Value::String(s)) => {
            let t = if trim { js_trim(s) } else { s.as_str() };
            let n = js_len(t);
            if n < min || n > max {
                return Err(());
            }
            Ok(Some(t.to_string()))
        }
        _ => Err(()),
    }
}

// ── POST /store/contact ─────────────────────────────────────────────────────────

const INVALID_INPUT: &str = "Zkontrolujte prosím vyplněné údaje — něco chybí, nebo je v jiném tvaru.";
const TOO_MANY: &str = "Přišlo příliš mnoho zpráv krátce po sobě. Zkuste to prosím za chvíli.";
const WINDOW_MS: i64 = 10 * 60 * 1000;
const WINDOW_LIMIT: usize = 3;

/// `withinLimit` — klouzavé okno v paměti procesu (jako `recentByEmail` v TS).
fn within_limit(key: &str, now: i64) -> bool {
    static RECENT: OnceLock<Mutex<HashMap<String, Vec<i64>>>> = OnceLock::new();
    let mut map = RECENT.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner());
    let hits: Vec<i64> = map.get(key).map(|h| h.iter().copied().filter(|t| now - t < WINDOW_MS).collect()).unwrap_or_default();
    if hits.len() >= WINDOW_LIMIT {
        map.insert(key.to_string(), hits);
        return false;
    }
    let mut hits = hits;
    hits.push(now);
    map.insert(key.to_string(), hits);
    true
}

fn sha1_hex(s: &str) -> String {
    Sha1::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn bad(status: StatusCode, m: &str) -> ApiError {
    ApiError::message(status, m)
}

fn ok() -> Json<Value> {
    Json(json!({ "ok": true }))
}

/// `notifyMerchant` s `replyTo` (pole `reply_to` v datech e-mailu).
async fn notify_with_reply_to(c: &crate::provoz::Ctx, n: &MerchantNotification, reply_to: Option<&str>) -> anyhow::Result<()> {
    let mut payloads = vec![notify::feed_notification(n)];
    let (dev, owner) = crate::provoz::settings::notification_addresses(&c.db, &c.env).await;
    match notify::resolve_recipient(Audience::Owner, &dev, &owner) {
        Some(to) => {
            let mut e = notify::email_notification(n, &to);
            if let (Some(d), Some(r)) = (e.data.as_object_mut(), reply_to) {
                d.insert("reply_to".into(), json!(r));
            }
            payloads.push(e);
        }
        None => tracing::warn!(
            "Skipping the owner e-mail for \"{}\" — OWNER_NOTIFICATION_EMAIL is not set. The bell entry was still created.",
            n.title
        ),
    }
    notify::create_notifications(c, payloads).await.map(|_| ())
}

/// `localeForCountry` — Česko a Slovensko česky, jiná země anglicky, neplatná česky.
fn locale_for_country(cc: &str) -> &'static str {
    let code = cc.trim().to_lowercase();
    if code.len() != 2 || !code.chars().all(|c| c.is_ascii_lowercase()) {
        return "cs";
    }
    if code == "cz" || code == "sk" { "cs" } else { "en" }
}

/// `isDialablePhone` — aspoň 6 číslic.
fn is_dialable(s: &str) -> bool {
    s.chars().filter(char::is_ascii_digit).count() >= 6
}

async fn contact(State(state): State<Arc<AppState>>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let b = body::parse(&bytes)?;
    let o = b.as_object().cloned().unwrap_or_default();
    if o.get("kind").and_then(Value::as_str) == Some("order_change") {
        return order_change(&state, &o).await;
    }
    let parsed = (|| {
        if !b.is_object() {
            return Err(());
        }
        let name = zstr(&o, "name", 1, 200, true, false)?.unwrap_or_default();
        let email = zstr(&o, "email", 0, 320, true, false)?.unwrap_or_default();
        if !body::is_email(&email) {
            return Err(());
        }
        let phone = zstr(&o, "phone", 0, 40, true, true)?;
        let message = zstr(&o, "message", 1, 5000, true, false)?.unwrap_or_default();
        let website = zstr(&o, "website", 0, 400, false, true)?;
        let country = zstr(&o, "country_code", 0, 8, true, true)?;
        Ok((name, email, phone, message, website, country))
    })();
    let Ok((name, email, phone, message, website, country)) = parsed else {
        return Err(bad(StatusCode::BAD_REQUEST, INVALID_INPUT));
    };
    if website.as_deref().is_some_and(|w| !w.is_empty()) {
        return Ok(ok());
    }
    if !within_limit(&email.to_lowercase(), Utc::now().timestamp_millis()) {
        return Err(bad(StatusCode::TOO_MANY_REQUESTS, TOO_MANY));
    }
    let digest = sha1_hex(&format!("{email}|{message}"));
    let c = ctx(&state);
    let tel = phone.as_deref().filter(|p| !p.is_empty()).map(|p| format!(", tel. {p}")).unwrap_or_default();
    let n = MerchantNotification {
        key: format!("mn:contact:{digest}"),
        title: format!("Zpráva z webu — {name}"),
        description: Some([format!("Od: {name} <{email}>{tel}"), String::new(), message.clone()].join("\n")),
        audience: Some(Audience::Owner),
        email: true,
        ..Default::default()
    };
    notify_with_reply_to(&c, &n, Some(&email)).await?;
    // Potvrzení zákazníkovi — selhání zprávu nezruší.
    let mut data = Map::new();
    data.insert("customer_name".into(), json!(name));
    data.insert("customerName".into(), json!(name));
    data.insert("message".into(), json!(message));
    let sent = customer_email::send_customer_email(
        &c,
        CustomerEmail {
            template: "contact-received".into(),
            to: Some(email),
            key: format!("contact-received:{digest}"),
            data,
            order_id: None,
            locale: Some(locale_for_country(country.as_deref().unwrap_or("cz"))),
        },
    )
    .await;
    if let Err(e) = sent {
        tracing::warn!("[contact] Potvrzení zákazníkovi se nepodařilo odeslat: {e}");
    }
    Ok(ok())
}

/// `handleOrderChange` — „Potřebuji změnit objednávku" ze stránky úpravy.
async fn order_change(state: &AppState, o: &Map<String, Value>) -> ApiResult<Json<Value>> {
    let parsed = (|| {
        let order_id = zstr(o, "order_id", 1, 120, true, false)?.unwrap_or_default();
        let token = zstr(o, "token", 1, 200, true, false)?.unwrap_or_default();
        let phone = zstr(o, "phone", 1, 40, true, false)?.unwrap_or_default();
        if !is_dialable(&phone) {
            return Err(());
        }
        let message = zstr(o, "message", 1, 5000, true, false)?.unwrap_or_default();
        let website = zstr(o, "website", 0, 400, false, true)?;
        Ok((order_id, token, phone, message, website))
    })();
    let Ok((order_id, token, phone, message, website)) = parsed else {
        return Err(bad(StatusCode::BAD_REQUEST, INVALID_INPUT));
    };
    if website.as_deref().is_some_and(|w| !w.is_empty()) {
        return Ok(ok());
    }
    if !crate::store::orders::access::verify_order_token(&state.cfg, &order_id, Some(&token)) {
        return Err(bad(
            StatusCode::UNAUTHORIZED,
            "Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo nám napište.",
        ));
    }
    let row = sqlx::query(
        r#"select o.id, o.display_id, o.email,
                  c.first_name as c_first, c.last_name as c_last,
                  s.first_name as s_first, s.last_name as s_last,
                  b.first_name as b_first, b.last_name as b_last
             from "order" o
             left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address s on s.id = o.shipping_address_id and s.deleted_at is null
             left join order_address b on b.id = o.billing_address_id and b.deleted_at is null
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(&order_id)
    .fetch_optional(&state.db)
    .await?;
    let Some(row) = row else {
        return Err(bad(StatusCode::NOT_FOUND, "Objednávka nebyla nalezena."));
    };
    let id: String = row.get("id");
    if !within_limit(&format!("order:{id}"), Utc::now().timestamp_millis()) {
        return Err(bad(StatusCode::TOO_MANY_REQUESTS, TOO_MANY));
    }
    let s = |k: &str| row.try_get::<Option<String>, _>(k).ok().flatten();
    let name = customer_email::customer_name(&[(s("c_first"), s("c_last")), (s("s_first"), s("s_last")), (s("b_first"), s("b_last"))]);
    let name = if name == "Vážený zákazníku" { String::new() } else { name };
    let display: Option<i32> = row.try_get("display_id").ok().flatten();
    let email = s("email").map(|e| js_trim(&e).to_string()).unwrap_or_default();
    // `buildOrderChangeNotification`
    let number = format!("#{}", display.map(|d| d.to_string()).unwrap_or_default());
    let number = number.trim().to_string();
    let digest = sha1_hex(&format!("{id}|{phone}|{message}"));
    let admin_base = std::env::var("BACKEND_PUBLIC_URL")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var("MEDUSA_BACKEND_URL").ok())
        .unwrap_or_default();
    let admin_root = admin_base.trim().trim_end_matches('/').to_string();
    let admin_url = if admin_root.is_empty() { String::new() } else { format!("{admin_root}/app/orders/{id}") };
    let mut lines = vec![
        format!("Zákazník žádá o změnu objednávky {number} — ozvěte se mu prosím telefonem nebo e-mailem (odpověď na tento e-mail půjde rovnou jemu)."),
        String::new(),
        format!("Od: {}{}", if name.is_empty() { "zákazník" } else { &name }, if email.is_empty() { String::new() } else { format!(" <{email}>") }),
        format!("Telefon: {phone}"),
    ];
    if !admin_url.is_empty() {
        lines.push(format!("Objednávka v administraci: {admin_url}"));
    }
    lines.extend([String::new(), "Zpráva:".into(), message.clone()]);
    let n = MerchantNotification {
        key: format!("mn:order-change:{id}:{digest}"),
        title: format!("Žádost o změnu objednávky {number}"),
        description: Some(lines.join("\n")),
        audience: Some(Audience::Owner),
        email: true,
        resource: Some((id.clone(), "order".into())),
        ..Default::default()
    };
    notify_with_reply_to(&ctx(state), &n, (!email.is_empty()).then_some(email.as_str())).await?;
    Ok(ok())
}

// ── POST /store/customers/delete-account ────────────────────────────────────────

async fn delete_account(State(state): State<Arc<AppState>>, Extension(auth): Extension<AuthContext>) -> Response {
    let customer_id = auth.actor_id().to_string();
    if customer_id.is_empty() {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "success": false, "message": "Unauthorized." }))).into_response();
    }
    let c = ctx(&state);
    let before = sqlx::query("select email, first_name, metadata from customer where id = $1 and deleted_at is null")
        .bind(&customer_id)
        .fetch_optional(&state.db)
        .await;
    let erased = match before {
        Ok(Some(row)) => {
            let email: Option<String> = row.get("email");
            let first: Option<String> = row.get("first_name");
            let meta: Option<Value> = row.get("metadata");
            match crate::jobs::privacy::erase_customer_account(&c, &customer_id, email.as_deref(), meta.as_ref()).await {
                Ok(()) => Some((email, first, meta)),
                Err(e) => {
                    tracing::error!("[delete-account] výmaz {customer_id}: {e}");
                    None
                }
            }
        }
        _ => None,
    };
    let Some((email, first, meta)) = erased else {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "success": false, "message": "Failed to delete customer." })))
            .into_response();
    };
    if let Some(email) = email.filter(|e| !e.is_empty()) {
        let locale = crate::email::customer_locale_of(meta.as_ref());
        let mut data = Map::new();
        data.insert("customerName".into(), json!(first.unwrap_or_default()));
        data.insert("email".into(), json!(email));
        data.insert("deletionDate".into(), json!(crate::jobs::privacy::email_date(Utc::now(), locale.unwrap_or("cs"))));
        let _ = customer_email::send_customer_email(
            &c,
            CustomerEmail {
                template: "account-deleted".into(),
                to: Some(email),
                key: format!("account-deleted:{customer_id}:{}", &crate::db::iso(Utc::now())[..10]),
                data,
                order_id: None,
                locale,
            },
        )
        .await;
    }
    Json(json!({ "success": true, "message": "Customer deleted." })).into_response()
}

// ── POST /store/customers/me/password/token ─────────────────────────────────────

/// Token obnovy hesla bez e-mailu — jen se správným starým heslem (`verifyCustomerPassword`).
async fn password_token(State(state): State<Arc<AppState>>, Extension(auth): Extension<AuthContext>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let customer_id = auth.actor_id().to_string();
    if customer_id.is_empty() {
        return Err(bad(StatusCode::UNAUTHORIZED, "Unauthorized"));
    }
    let b = body::parse(&bytes).unwrap_or(Value::Null);
    let email: Option<String> = sqlx::query_scalar::<_, Option<String>>("select email from customer where id = $1 and deleted_at is null")
        .bind(&customer_id)
        .fetch_optional(&state.db)
        .await?
        .flatten()
        .filter(|e| !e.is_empty());
    let Some(email) = email else {
        return Err(bad(StatusCode::BAD_REQUEST, "Customer email not found"));
    };
    let old = b.get("old_password").and_then(Value::as_str).filter(|s| !s.is_empty());
    let wrong = || bad(StatusCode::BAD_REQUEST, "Staré heslo není správné");
    let Some(old) = old else { return Err(wrong()) };
    let Some(ident) = identity::find(&state.db, &email, identity::EMAILPASS).await? else { return Err(wrong()) };
    let hash = ident.password_hash().map(str::to_string).unwrap_or_default();
    if !password::verify_async(hash, old.to_string()).await {
        return Err(wrong());
    }
    let owner = ident.app_metadata.as_ref().and_then(|m| m.get("customer_id")).and_then(Value::as_str).filter(|s| !s.is_empty());
    if owner.is_some_and(|o| o != customer_id) {
        return Err(wrong());
    }
    // Medusa volá sama sebe (`sdk.auth.resetPassword`) a tichý subscriber jen chytí token —
    // e-mail neodchází. Výsledek je tentýž token obnovy.
    let (token, _) = identity::create_reset_token(&state.db, &ident, "customer", identity::EMAILPASS, &state.cfg.jwt_secret).await?;
    // `auth.password_reset` → provozní deník (`provoz-events`).
    hlidka::zapis_provoz(
        &ctx(&state),
        hlidka::Zapis {
            druh: "prihlaseni",
            akce: "auth.password_reset".into(),
            stav: "ok",
            kdo: Some("systém".into()),
            popis: Some("obnova hesla".into()),
            ..Default::default()
        },
    )
    .await;
    Ok(Json(json!({ "token": token })))
}

// ── POST /store/reviews ─────────────────────────────────────────────────────────

/// `PostStoreReviewSchema` (zod, nestriktní): text `title?`, `content`, `rating` 1–5 (text se
/// převede `parseInt`), `product_id`, `first_name`, `last_name`.
fn review_input(b: &Value) -> ApiResult<(Option<String>, String, f64, String, String, String)> {
    let Value::Object(o) = b else {
        return Err(ApiError::Invalid(format!("Invalid request: Expected type: 'object' for field '', got: '{}'", body::js_string(b))));
    };
    let mut issues: Vec<String> = Vec::new();
    let expected = |f: &str, ty: &str, v: &Value| format!("Expected type: '{ty}' for field '{f}', got: '{}'", body::js_string(v));
    let req_str = |k: &str, issues: &mut Vec<String>| match o.get(k) {
        Some(Value::String(s)) => s.clone(),
        None => {
            issues.push(format!("Field '{k}' is required"));
            String::new()
        }
        Some(v) => {
            issues.push(expected(k, "string", v));
            String::new()
        }
    };
    let title = match o.get("title") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(v) => {
            issues.push(expected("title", "string", v));
            None
        }
    };
    let content = req_str("content", &mut issues);
    // `preprocess`: neprázdný text → parseInt (NaN zůstane číslem NaN).
    let rating = match o.get("rating") {
        Some(Value::String(s)) if !s.is_empty() => Some(Value::from(js_parse_int(s))),
        x => x.cloned(),
    };
    let rating_n = match &rating {
        None => {
            issues.push("Field 'rating' is required".into());
            0.0
        }
        Some(Value::Number(n)) => {
            let x = n.as_f64().unwrap_or(f64::NAN);
            if x < 1.0 {
                issues.push("Value for field 'rating' too small, expected at least: '1'".into());
            } else if x > 5.0 {
                issues.push("Value for field 'rating' too big, expected at most: '5'".into());
            }
            x
        }
        Some(Value::Null) if matches!(o.get("rating"), Some(Value::String(_))) => {
            issues.push("Expected type: 'number' for field 'rating', got: 'NaN'".into());
            0.0
        }
        Some(v) => {
            issues.push(expected("rating", "number", v));
            0.0
        }
    };
    let product_id = req_str("product_id", &mut issues);
    let first_name = req_str("first_name", &mut issues);
    let last_name = req_str("last_name", &mut issues);
    if !issues.is_empty() {
        issues.truncate(3);
        return Err(ApiError::Invalid(format!("Invalid request: {}", issues.join("; "))));
    }
    Ok((title, content, rating_n, product_id, first_name, last_name))
}

/// `parseInt(s)` — vedoucí celé číslo, jinak `null` (NaN v JSONu).
fn js_parse_int(s: &str) -> Option<f64> {
    let t = js_trim(s);
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1.0, r),
        None => (1.0, t.strip_prefix('+').unwrap_or(t)),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<f64>().ok().map(|d| sign * d)
}

/// Koupil recenzent výrobek? (`resolveVerifiedPurchase` + `isVerifiedPurchase`)
async fn verified_purchase(state: &AppState, product_id: &str, customer_id: &str) -> Result<bool, sqlx::Error> {
    let counts = "o.deleted_at is null and coalesce(o.is_draft_order, false) = false and lower(coalesce(o.status::text, '')) not in ('canceled', 'draft')
                  and exists (select 1 from order_item oi join order_line_item li on li.id = oi.item_id
                               where oi.order_id = o.id and oi.deleted_at is null and li.deleted_at is null and li.product_id = $1)";
    let mine: bool = sqlx::query_scalar(&format!(r#"select exists(select 1 from "order" o where o.customer_id = $2 and {counts})"#))
        .bind(product_id)
        .bind(customer_id)
        .fetch_one(&state.db)
        .await?;
    if mine {
        return Ok(true);
    }
    let cust: Option<(Option<String>, Option<Value>)> = sqlx::query_as("select email, metadata from customer where id = $1 and deleted_at is null")
        .bind(customer_id)
        .fetch_optional(&state.db)
        .await?;
    let Some((Some(email), meta)) = cust else { return Ok(false) };
    let email = js_trim(&email).to_string();
    let verified = meta.as_ref().and_then(|m| m.get("email_verified")) == Some(&Value::Bool(true));
    if email.is_empty() || !verified {
        return Ok(false);
    }
    sqlx::query_scalar(&format!(r#"select exists(select 1 from "order" o where lower(trim(o.email)) = lower($2) and {counts})"#))
        .bind(product_id)
        .bind(&email)
        .fetch_one(&state.db)
        .await
}

async fn create_review(State(state): State<Arc<AppState>>, Extension(auth): Extension<AuthContext>, bytes: Bytes) -> ApiResult<Response> {
    let b = body::parse(&bytes)?;
    let (title, content, rating, product_id, first_name, last_name) = review_input(&b)?;
    let customer_id = auth.actor_id().to_string();
    if customer_id.is_empty() {
        return Err(bad(StatusCode::UNAUTHORIZED, "Unauthorized"));
    }
    let fail = |m: String| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "message": "An error occurred while creating review", "detail": m }))).into_response()
    };
    // `useQueryGraphStep({ entity: "product", throwIfKeyNotFound })`
    let product: Option<Option<String>> = sqlx::query_scalar("select title from product where id = $1 and deleted_at is null")
        .bind(&product_id)
        .fetch_optional(&state.db)
        .await?;
    let Some(product_title) = product else {
        let detail = format!("product id not found: {product_id}");
        return Ok((StatusCode::NOT_FOUND, Json(json!({ "message": format!("Product with id {product_id} not found"), "detail": detail })))
            .into_response());
    };
    // `guardReviewSpamStep`
    let again: bool = sqlx::query_scalar("select exists(select 1 from review where product_id = $1 and customer_id = $2 and deleted_at is null)")
        .bind(&product_id)
        .bind(&customer_id)
        .fetch_one(&state.db)
        .await?;
    if again {
        return Ok(fail("Tento produkt už jste hodnotili. Děkujeme!".into()));
    }
    let recent: i64 = sqlx::query_scalar(
        "select count(*) from review where first_name = $1 and last_name = $2 and created_at >= now() - interval '24 hours' and deleted_at is null",
    )
    .bind(&first_name)
    .bind(&last_name)
    .fetch_one(&state.db)
    .await?;
    if recent >= 3 {
        return Ok(fail("Dnes jste už poslali několik hodnocení. Zkuste to prosím zítra.".into()));
    }
    let verified = match verified_purchase(&state, &product_id, &customer_id).await {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("[reviews] Nákup se nepodařilo ověřit, recenze bude bez štítku: {e}");
            false
        }
    };
    let id = crate::ids::ulid();
    let row = sqlx::query(
        "insert into review (id, title, content, rating, first_name, last_name, status, product_id, customer_id, verified_purchase, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, 'čeká na schválení', $7, $8, $9, now(), now()) returning *",
    )
    .bind(&id)
    .bind(&title)
    .bind(&content)
    .bind(rating)
    .bind(&first_name)
    .bind(&last_name)
    .bind(&product_id)
    .bind(&customer_id)
    .bind(verified)
    .fetch_one(&state.db)
    .await;
    let row = match row {
        Ok(r) => r,
        Err(e) => return Ok(fail(e.to_string())),
    };
    // Pořadí polí jako serializace modelu `review` v Meduse (ne pořadí sloupců tabulky).
    let cols = crate::db::row_json(&row);
    let mut review = Map::new();
    for k in [
        "id", "title", "content", "rating", "first_name", "last_name", "status", "product_id", "customer_id", "verified_purchase", "created_at",
        "updated_at", "deleted_at",
    ] {
        review.insert(k.into(), cols.get(k).cloned().unwrap_or(Value::Null));
    }
    // `review.created` → zvonek majitelce (`merchant-notifications`) a provozní deník.
    let c = ctx(&state);
    let stars = if rating.is_finite() { format!("★{}", body::js_string(&json!(rating))) } else { String::new() };
    let prod = product_title.map(|t| format!(" — {t}")).unwrap_or_default();
    let rid = id.clone();
    tokio::spawn(async move {
        let n = MerchantNotification {
            key: format!("mn:review:{rid}"),
            title: format!("Nová recenze ke schválení {stars}{prod}").trim().to_string(),
            description: Some("Schvalte nebo zamítněte ji v sekci Recenze.".into()),
            audience: Some(Audience::Owner),
            resource: Some((rid.clone(), "review".into())),
            ..Default::default()
        };
        if let Err(e) = notify::notify_merchant(&c, &n).await {
            tracing::warn!("[reviews] upozornění majitelce: {e}");
        }
        hlidka::zapis_provoz(
            &c,
            hlidka::Zapis {
                druh: "obchod",
                akce: "review.created".into(),
                stav: "ok",
                kdo: Some("systém".into()),
                ceho_se_tyka: Some(("review".into(), rid)),
                popis: Some("nová recenze".into()),
                ..Default::default()
            },
        )
        .await;
    });
    Ok(Json(json!({ "review": review })).into_response())
}

// ── /email-optout ───────────────────────────────────────────────────────────────

const OPTOUT_KINDS: &[(&str, &str)] = &[
    ("review_request", "prosby o hodnocení nákupu"),
    ("price_drop", "upozornění na nižší cenu výrobků v oblíbených"),
    ("abandoned_cart", "připomenutí nedokončeného nákupu"),
];

fn optout_label(kind: Option<&str>) -> &'static str {
    kind.and_then(|k| OPTOUT_KINDS.iter().find(|(x, _)| *x == k)).map(|(_, l)| *l).unwrap_or("tyto e-maily")
}

fn fallback_text(status: &str, kind: Option<&str>) -> String {
    match status {
        "odhlaseno-upozorneni" => format!("Hotovo — {} vám už posílat nebudeme.", optout_label(kind)),
        "neplatny-odkaz" => "Odkaz pro odhlášení není platný. Napište nám prosím na eshop@familyofmove.cz.".into(),
        _ => "Odhlášení se nepodařilo dokončit. Zkuste odkaz otevřít znovu, nebo nám napište na eshop@familyofmove.cz.".into(),
    }
}

fn text(status: StatusCode, t: String) -> Response {
    let mut r = (status, t).into_response();
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    r
}

fn bounce(state: &AppState, status: &str, kind: Option<&str>) -> Response {
    let base = state.cfg.storefront_public_url.as_deref().unwrap_or("").trim_end_matches('/').to_string();
    if base.is_empty() {
        return text(StatusCode::OK, fallback_text(status, kind));
    }
    let country = std::env::var("STOREFRONT_COUNTRY").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "cz".into()).to_lowercase();
    let druh = kind.map(|k| format!("&druh={}", crate::email::encode_uri_component(k))).unwrap_or_default();
    let to = format!("{base}/{country}/newsletter?stav={status}{druh}");
    let mut r = (StatusCode::FOUND, format!("Found. Redirecting to {to}")).into_response();
    if let Ok(v) = HeaderValue::from_str(&to) {
        r.headers_mut().insert(header::LOCATION, v);
    }
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    r.headers_mut().insert(header::VARY, HeaderValue::from_static("Accept"));
    r
}

/// Parametry odkazu: `(email normalizovaný, druh, platný token?)`. Hodnota z dotazu se bere jen
/// jako řetězec (`?email[]=…` je v Expressu pole → prázdné).
fn optout_params(state: &AppState, q: &[(String, String)]) -> (String, String, bool) {
    let one = |k: &str| {
        let vals: Vec<&String> = q.iter().filter(|(x, _)| x == k).map(|(_, v)| v).collect();
        if vals.len() == 1 { Some(vals[0].clone()) } else { None }
    };
    let email = one("email").map(|e| e.trim().to_lowercase()).unwrap_or_default();
    let kind = one("kind").unwrap_or_default();
    let known = OPTOUT_KINDS.iter().any(|(k, _)| *k == kind);
    let valid = !email.is_empty()
        && known
        && one("token").filter(|t| !t.is_empty()).is_some_and(|t| {
            let want = crate::jobs::abandoned_cart::sign_token(&state.cfg.jwt_secret, &format!("email-optout:{kind}"), &email);
            t.len() == want.len() && t.bytes().zip(want.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
        });
    (email, kind, valid)
}

/// `recordEmailOptOut` — idempotentní (unikátní index email+kind).
async fn record_optout(state: &AppState, email: &str, kind: &str) -> Result<(), sqlx::Error> {
    let exists = |db: sqlx::PgPool| async move {
        sqlx::query_scalar::<_, bool>("select exists(select 1 from email_opt_out where email = any($1) and kind = $2 and deleted_at is null)")
            .bind(vec![email.to_string()])
            .bind(kind)
            .fetch_one(&db)
            .await
    };
    if exists(state.db.clone()).await? {
        return Ok(());
    }
    let r = sqlx::query("insert into email_opt_out (id, email, kind, created_at, updated_at) values ($1, $2, $3, now(), now())")
        .bind(crate::ids::ulid())
        .bind(email)
        .bind(kind)
        .execute(&state.db)
        .await;
    match r {
        Ok(_) => Ok(()),
        Err(e) => {
            if exists(state.db.clone()).await? {
                Ok(())
            } else {
                Err(e)
            }
        }
    }
}

async fn email_optout_get(State(state): State<Arc<AppState>>, Query(q): Query<Vec<(String, String)>>) -> Response {
    let (email, kind, valid) = optout_params(&state, &q);
    if !valid {
        return bounce(&state, "neplatny-odkaz", None);
    }
    match record_optout(&state, &email, &kind).await {
        Ok(()) => bounce(&state, "odhlaseno-upozorneni", Some(&kind)),
        Err(e) => {
            tracing::error!("[email-optout] Odmítnutí „{kind}\" pro {email} se nepodařilo uložit: {e}");
            bounce(&state, "chyba", None)
        }
    }
}

/// Jednoklikové odhlášení z poštovního klienta (RFC 8058) — odpověď čte stroj.
async fn email_optout_post(State(state): State<Arc<AppState>>, Query(q): Query<Vec<(String, String)>>) -> Response {
    let (email, kind, valid) = optout_params(&state, &q);
    if !valid {
        return text(StatusCode::BAD_REQUEST, "Neplatný odkaz pro odhlášení.".into());
    }
    match record_optout(&state, &email, &kind).await {
        Ok(()) => text(StatusCode::OK, fallback_text("odhlaseno-upozorneni", Some(&kind))),
        Err(e) => {
            tracing::error!("[email-optout] Jednoklikové odmítnutí „{kind}\" pro {email} se nepodařilo uložit: {e}");
            text(StatusCode::INTERNAL_SERVER_ERROR, fallback_text("chyba", Some(&kind)))
        }
    }
}

// ── GET /key-exchange, /shop-version ────────────────────────────────────────────

async fn key_exchange(State(state): State<Arc<AppState>>) -> Response {
    let token: Result<Option<String>, _> =
        sqlx::query_scalar("select token from api_key where title = 'Webshop' and type = 'publishable' and deleted_at is null limit 1")
            .fetch_optional(&state.db)
            .await;
    match token {
        Ok(Some(t)) if !t.is_empty() => ([(header::CACHE_CONTROL, "no-store")], Json(json!({ "publishableApiKey": t }))).into_response(),
        Ok(_) => (StatusCode::NOT_FOUND, Json(json!({ "error": "The Webshop publishable API key is not configured" }))).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

async fn shop_version() -> Response {
    let commit: String = std::env::var("RAILWAY_GIT_COMMIT_SHA").unwrap_or_default().chars().take(12).collect();
    let deployment = std::env::var("RAILWAY_DEPLOYMENT_ID").ok().filter(|d| !d.is_empty());
    (
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({ "commit": if commit.is_empty() { Value::Null } else { json!(commit) }, "deployment": deployment })),
    )
        .into_response()
}

// ── /hooks/parovani, /hooks/provoz ──────────────────────────────────────────────

fn env_nonempty(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.is_empty())
}

fn bez_lomitka(v: Option<String>) -> Value {
    match v {
        Some(s) => json!(s.trim_end_matches('/')),
        None => Value::Null,
    }
}

async fn parovani(headers: HeaderMap) -> Response {
    let tajemstvi = env_nonempty("SERVICE_PAIR_SECRET").or_else(|| env_nonempty("REVALIDATE_SECRET")).unwrap_or_default();
    if tajemstvi.is_empty() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "ok": false, "zprava": "Není nastavené SERVICE_PAIR_SECRET ani REVALIDATE_SECRET — spárování nejde ověřit." })),
        )
            .into_response();
    }
    let poslane: Vec<&str> = headers.get_all("x-pair-secret").iter().filter_map(|v| v.to_str().ok()).collect();
    if poslane.len() != 1 || poslane[0] != tajemstvi {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "ok": false, "zprava": "Neplatné tajemství." }))).into_response();
    }
    Json(json!({
        "ok": true,
        "sluzba": "backend",
        "ja": bez_lomitka(env_nonempty("BACKEND_PUBLIC_URL")),
        "storefront": bez_lomitka(env_nonempty("STOREFRONT_PUBLIC_URL").or_else(|| env_nonempty("MEDUSA_STOREFRONT_URL"))),
        "obrazky": bez_lomitka(env_nonempty("R2_PUBLIC_URL")),
        "revalidace": env_nonempty("REVALIDATE_SECRET").is_some(),
    }))
    .into_response()
}

fn tajemstvi_sedi(h: Option<&str>) -> bool {
    let tajemstvi = std::env::var("ADMIN_BRIDGE_SECRET").unwrap_or_default();
    let tajemstvi = js_trim(&tajemstvi);
    if tajemstvi.is_empty() {
        return false;
    }
    // `.replace(/^Bearer\s+/i, "").trim()`
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?i)^Bearer\s+").expect("regex"));
    let bez = re.replace(h.unwrap_or(""), "");
    let poslane = js_trim(&bez);
    !poslane.is_empty() && poslane.len() == tajemstvi.len() && poslane.bytes().zip(tajemstvi.bytes()).fold(0u8, |a, (x, y)| a | (x ^ y)) == 0
}

async fn provoz(State(state): State<Arc<AppState>>, headers: HeaderMap, bytes: Bytes) -> Response {
    let auth = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    if !tajemstvi_sedi(auth) {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "prijato": false }))).into_response();
    }
    let reject = || (StatusCode::BAD_REQUEST, Json(json!({ "prijato": false }))).into_response();
    let Ok(Value::Object(o)) = body::parse(&bytes) else { return reject() };
    let field = |k: &str, max: usize, default: Option<&str>| -> Result<Option<String>, ()> {
        match o.get(k) {
            None => Ok(default.map(str::to_string)),
            Some(Value::String(s)) if js_len(s) <= max => Ok(Some(s.clone())),
            _ => Err(()),
        }
    };
    let parsed = (|| {
        let kde = field("kde", 40, Some("web"))?.unwrap_or_default();
        let cesta = field("cesta", 500, Some(""))?.unwrap_or_default();
        let zprava = field("zprava", 2000, None)?.ok_or(())?;
        let stopa = field("stopa", 4000, None)?;
        let uroven = match o.get("uroven") {
            None => "error".to_string(),
            Some(Value::String(s)) if s == "error" || s == "warning" => s.clone(),
            _ => return Err(()),
        };
        Ok((kde, cesta, zprava, stopa, uroven))
    })();
    let Ok((kde, cesta, zprava, stopa, uroven)) = parsed else { return reject() };
    let c = ctx(&state);
    let mut detail = Map::new();
    detail.insert("cesta".into(), json!(cesta));
    detail.insert("chyba".into(), json!(zprava));
    if let Some(s) = &stopa {
        detail.insert("stopa".into(), json!(s));
    }
    hlidka::zapis_provoz(
        &c,
        hlidka::Zapis {
            druh: "web",
            akce: format!("web:{kde}"),
            stav: if uroven == "error" { "chyba" } else { "ok" },
            kdo: Some("obchod".into()),
            popis: Some(zprava.encode_utf16().take(300).collect::<Vec<u16>>()).map(|u| String::from_utf16_lossy(&u)),
            detail: Some(detail),
            bez_alarmu: true,
            ..Default::default()
        },
    )
    .await;
    if uroven == "error" {
        let mut d = vec![
            format!("Kde: {kde}"),
            format!("Cesta: {}", if cesta.is_empty() { "neuvedena" } else { &cesta }),
            format!("Chyba: {zprava}"),
        ];
        if let Some(s) = stopa.filter(|s| !s.is_empty()) {
            d.push(s);
        }
        let p = hlidka::Podnet {
            klic: format!("web-{kde}"),
            nazev: "Chyba na webu".into(),
            zprava: format!("{}: {zprava}", if cesta.is_empty() { "neznámá stránka" } else { &cesta }),
            podpis: Some(vec![format!("{}: {zprava}", if cesta.is_empty() { "neznámá stránka" } else { &cesta })]),
            detail: d,
            ceho_se_tyka: None,
        };
        hlidka::posli_alarm(&c, &p, Utc::now()).await;
    }
    Json(json!({ "prijato": true })).into_response()
}

// ── recenze: nahlášení a vlastní recenze ────────────────────────────────────────

/// Klíč stropu nahlášení: `req.ip` (poslední adresa `X-Forwarded-For`), jinak e-mail.
fn client_ip(headers: &HeaderMap) -> Option<String> {
    let xff = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok())?;
    xff.split(',').map(str::trim).filter(|s| !s.is_empty()).last().map(str::to_string)
}

/// `withinReportLimit` — 5 nahlášení za hodinu z jedné adresy.
fn within_report_limit(key: &str, now: i64) -> bool {
    static HITS: OnceLock<Mutex<HashMap<String, Vec<i64>>>> = OnceLock::new();
    let mut map = HITS.get_or_init(Default::default).lock().unwrap_or_else(|p| p.into_inner());
    let mut recent: Vec<i64> = map.get(key).map(|h| h.iter().copied().filter(|t| now - t < 60 * 60 * 1000).collect()).unwrap_or_default();
    if recent.len() >= 5 {
        return false;
    }
    recent.push(now);
    map.insert(key.to_string(), recent);
    true
}

/// `POST /store/reviews/:id/report` — „Nahlásit recenzi" (DSA čl. 16, `lib/review-moderation.ts`).
async fn report_review(State(state): State<Arc<AppState>>, Path(id): Path<String>, headers: HeaderMap, bytes: Bytes) -> Response {
    let b = body::parse(&bytes).unwrap_or(Value::Null);
    let o = b.as_object().cloned().unwrap_or_default();
    let parsed = (|| {
        if !b.is_object() {
            return Err(());
        }
        let reason = zstr(&o, "reason", 3, 1000, true, false)?.unwrap_or_default();
        let email = zstr(&o, "email", 0, 320, true, false)?.unwrap_or_default();
        if !body::is_email(&email) {
            return Err(());
        }
        let website = zstr(&o, "website", 0, 400, false, true)?;
        Ok((reason, email, website))
    })();
    let Ok((reason, email, website)) = parsed else {
        return bad(StatusCode::BAD_REQUEST, "Napište prosím důvod (aspoň pár slov) a e-mail, na který vám odpovíme.").into_response();
    };
    if website.as_deref().is_some_and(|w| !w.is_empty()) {
        return Json(json!({ "received": true })).into_response();
    }
    let key = client_ip(&headers).unwrap_or_else(|| email.clone());
    if !within_report_limit(&key, Utc::now().timestamp_millis()) {
        return bad(StatusCode::TOO_MANY_REQUESTS, "Nahlášení přišlo několikrát po sobě. Zkuste to prosím později.").into_response();
    }
    let run = async {
        let review = sqlx::query("select title, rating::float8 as rating, first_name, last_name, content, status, product_id from review where id = $1 and deleted_at is null")
            .bind(&id)
            .fetch_optional(&state.db)
            .await?;
        let Some(review) = review.filter(|r| r.get::<Option<String>, _>("status").as_deref() == Some("schváleno")) else {
            return anyhow::Ok(());
        };
        let pid: Option<String> = review.get("product_id");
        let title: Option<String> = sqlx::query_scalar::<_, Option<String>>("select title from product where id = $1 and deleted_at is null")
            .bind(&pid)
            .fetch_optional(&state.db)
            .await?
            .flatten();
        let stamp = Utc::now().timestamp_millis();
        let s = |k: &str| review.try_get::<Option<String>, _>(k).ok().flatten().unwrap_or_default();
        let rating = review.try_get::<Option<f64>, _>("rating").ok().flatten().map(|r| body::js_string(&json!(r))).unwrap_or_default();
        let content: String = s("content").chars().take(600).collect();
        let n = MerchantNotification {
            key: format!("mn:review-report:{id}:{stamp}"),
            title: format!("Nahlášená recenze — {}", title.clone().unwrap_or_else(|| "výrobek".into())),
            description: Some(
                [
                    format!("Recenze: „{}\" ({rating}/5) od {} {}", s("title"), s("first_name"), s("last_name")).trim().to_string(),
                    format!("Text recenze: {content}"),
                    format!("Důvod nahlášení: {reason}"),
                    format!("Nahlásil(a): {email} — odpovězte na tento e-mail, jak jste rozhodla. Recenzi skryjete v Přehled › Recenze."),
                ]
                .join("\n"),
            ),
            audience: Some(Audience::Owner),
            urgent: true,
            ..Default::default()
        };
        let c = ctx(&state);
        notify_with_reply_to(&c, &n, Some(&email)).await?;
        let mut data = Map::new();
        data.insert("customerName".into(), json!(""));
        data.insert("message".into(), json!(format!("Nahlášení recenze u výrobku {}\nDůvod: {reason}", title.unwrap_or_default())));
        customer_email::send_customer_email(
            &c,
            CustomerEmail {
                template: "contact-received".into(),
                to: Some(email.clone()),
                key: format!("review-report-received:{id}:{stamp}"),
                data,
                order_id: None,
                locale: Some("cs"),
            },
        )
        .await?;
        Ok(())
    };
    match run.await {
        Ok(()) => Json(json!({ "received": true })).into_response(),
        Err(e) => {
            tracing::error!("[recenze] nahlášení se nepodařilo zpracovat: {e}");
            bad(StatusCode::INTERNAL_SERVER_ERROR, "Nahlášení se teď nepodařilo odeslat. Zkuste to prosím znovu.").into_response()
        }
    }
}

const REVIEW_COLUMNS: &[&str] = &[
    "id", "title", "content", "rating", "first_name", "last_name", "status", "product_id", "customer_id", "verified_purchase", "created_at",
    "updated_at", "deleted_at",
];

/// `GET /store/customers/me/reviews` — recenze přihlášeného zákazníka + výrobek (název, adresa, náhled).
async fn my_reviews(State(state): State<Arc<AppState>>, Extension(auth): Extension<AuthContext>, Query(q): Query<Vec<(String, String)>>) -> ApiResult<Json<Value>> {
    let customer_id = auth.actor_id().to_string();
    if customer_id.is_empty() {
        return Err(bad(StatusCode::UNAUTHORIZED, "Unauthorized"));
    }
    let get = |k: &str| q.iter().rev().find(|(x, _)| x == k).map(|(_, v)| v.clone());
    let num = |k: &str, d: i64| -> ApiResult<i64> {
        match get(k) {
            None => Ok(d),
            Some(v) => v.parse().map_err(|_| ApiError::Invalid(format!("Parametr `{k}` musí být číslo."))),
        }
    };
    let (limit, offset) = (num("limit", 50)?, num("offset", 0)?);
    let defaults = ["id", "title", "content", "rating", "first_name", "last_name", "status", "product_id", "created_at", "updated_at"];
    let (mut plain, star) = crate::fields::parse_list(get("fields").as_deref(), &defaults);
    if !star.is_empty() || plain.iter().any(|f| !REVIEW_COLUMNS.contains(&f.as_str())) {
        return Err(ApiError::Invalid("U recenzí jdou vybrat jen jejich vlastní pole.".into()));
    }
    if !plain.iter().any(|f| f == "id") {
        plain.insert(0, "id".into());
    }
    let order_sql = match get("order").filter(|o| !o.is_empty()) {
        None => "id asc".to_string(),
        Some(o) => {
            let (col, dir) = o.strip_prefix('-').map(|c| (c.to_string(), "desc")).unwrap_or((o.clone(), "asc"));
            if !REVIEW_COLUMNS.contains(&col.as_str()) {
                return Err(ApiError::Invalid(format!("Podle `{col}` recenze řadit nejde.")));
            }
            format!("{col} {dir}")
        }
    };
    let count: i64 = sqlx::query_scalar("select count(*) from review where customer_id = $1 and deleted_at is null")
        .bind(&customer_id)
        .fetch_one(&state.db)
        .await?;
    let rows = sqlx::query(&format!(
        "select * from review where customer_id = $1 and deleted_at is null order by {order_sql} limit {limit} offset {offset}"
    ))
    .bind(&customer_id)
    .fetch_all(&state.db)
    .await?;
    let reviews: Vec<Map<String, Value>> = rows.iter().map(crate::db::row_json).collect();
    let pids: Vec<String> = reviews.iter().filter_map(|r| r.get("product_id").and_then(Value::as_str)).filter(|s| !s.is_empty()).map(str::to_string).collect();
    let products: HashMap<String, Value> = if pids.is_empty() {
        HashMap::new()
    } else {
        sqlx::query_as::<_, (String, Option<String>, Option<String>, Option<String>)>(
            "select id, title, handle, thumbnail from product where id = any($1) and deleted_at is null",
        )
        .bind(&pids)
        .fetch_all(&state.db)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|(id, t, h, th)| (id.clone(), json!({ "id": id, "title": t, "handle": h, "thumbnail": th })))
        .collect()
    };
    let out: Vec<Value> = reviews
        .iter()
        .map(|r| {
            let mut m = Map::new();
            for f in &plain {
                m.insert(f.clone(), r.get(f).cloned().unwrap_or(Value::Null));
            }
            if let Some(p) = r.get("product_id").and_then(Value::as_str).and_then(|pid| products.get(pid)) {
                m.insert("product".into(), p.clone());
            }
            Value::Object(m)
        })
        .collect();
    Ok(Json(json!({ "reviews": out, "count": count, "limit": limit, "offset": offset })))
}

// ── GET /store/promotions/:code ─────────────────────────────────────────────────

/// Stav slevového kódu — jen `exists`/`valid`/`reason`, nikdy podmínky ani výše slevy.
async fn promotion_status(State(state): State<Arc<AppState>>, Path(code): Path<String>) -> ApiResult<Json<Value>> {
    let code = js_trim(&code).to_string();
    if code.is_empty() {
        return Err(bad(StatusCode::BAD_REQUEST, "Chybí kód."));
    }
    let row: Option<(Option<String>, Option<chrono::DateTime<Utc>>, Option<chrono::DateTime<Utc>>)> = sqlx::query_as(
        "select p.status::text, c.starts_at, c.ends_at from promotion p
           left join promotion_campaign c on c.id = p.campaign_id and c.deleted_at is null
          where p.code = $1 and p.deleted_at is null limit 1",
    )
    .bind(&code)
    .fetch_optional(&state.db)
    .await?;
    let Some((status, starts, ends)) = row else { return Ok(Json(json!({ "exists": false }))) };
    let now = Utc::now();
    let reason = if status.as_deref() != Some("active") {
        Some("inactive")
    } else if starts.is_some_and(|s| s > now) {
        Some("not-started")
    } else if ends.is_some_and(|e| e < now) {
        Some("expired")
    } else {
        None
    };
    Ok(Json(match reason {
        Some(r) => json!({ "exists": true, "valid": false, "reason": r }),
        None => json!({ "exists": true, "valid": true }),
    }))
}

// ── POST /store/restock-subscriptions ───────────────────────────────────────────

/// „Dejte mi vědět, až bude skladem" (`createRestockSubscriptionWorkflow`). Routa nemá
/// přihlášení (`authenticate` v middlewares chybí), takže e-mail je vždy z těla.
async fn restock_subscribe(State(state): State<Arc<AppState>>, Extension(key): Extension<keys::PublishableKey>, bytes: Bytes) -> ApiResult<Response> {
    let b = body::parse(&bytes)?;
    let Value::Object(o) = &b else { return Err(ApiError::Invalid("Tělo musí být objekt.".into())) };
    let variant_id = match o.get("variant_id") {
        Some(Value::String(s)) => s.clone(),
        _ => return Err(ApiError::Invalid("Chybí `variant_id`.".into())),
    };
    let email = match o.get("email") {
        None => None,
        Some(Value::String(s)) if body::is_email(s) => Some(s.clone()),
        Some(_) => return Err(ApiError::Invalid("Neplatný e-mail.".into())),
    };
    let channel = match o.get("sales_channel_id") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()).filter(|s| !s.is_empty()),
        Some(_) => return Err(ApiError::Invalid("`sales_channel_id` musí být text.".into())),
    };
    let Some(channel) = channel.or_else(|| key.sales_channel_ids.first().cloned()) else {
        return Err(ApiError::Invalid(
            "At least one sales channel ID is required, either associated with the publishable API key or in the request body.".into(),
        ));
    };
    let Some(email) = email else {
        return Err(ApiError::Invalid("Zadejte prosím e-mail, na který máme napsat.".into()));
    };
    // `validateVariantOutOfStockStep`
    let avail = crate::store::inventory::for_channel(&state.db, std::slice::from_ref(&variant_id), &channel).await?;
    if avail.get(&variant_id).copied().flatten().is_some_and(|a| a > 0) {
        return Err(ApiError::Invalid("Variant isn't out of stock.".into()));
    }
    let existing: Option<String> = sqlx::query_scalar(
        "select id from restock_subscription where email = $1 and variant_id = $2 and sales_channel_id = $3 and deleted_at is null limit 1",
    )
    .bind(&email)
    .bind(&variant_id)
    .bind(&channel)
    .fetch_optional(&state.db)
    .await?;
    if existing.is_none() {
        sqlx::query(
            "insert into restock_subscription (id, variant_id, sales_channel_id, email, customer_id, created_at, updated_at) values ($1, $2, $3, $4, null, now(), now())",
        )
        .bind(crate::ids::ulid())
        .bind(&variant_id)
        .bind(&channel)
        .bind(&email)
        .execute(&state.db)
        .await?;
    }
    let mut r = (StatusCode::CREATED, "Created").into_response();
    r.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    Ok(r)
}

// ── POST /store/variants/:id/price ──────────────────────────────────────────────

/// Cena výrobku na míru podle rozměrů (`getCustomPriceWorkflow` → `cart::project::custom_price`).
async fn variant_price(State(state): State<Arc<AppState>>, Path(variant_id): Path<String>, bytes: Bytes) -> ApiResult<Json<Value>> {
    let b = body::parse(&bytes)?;
    let region_id = b.get("region_id").and_then(Value::as_str).map(str::to_string);
    let dim = |k: &str| b.get("metadata").and_then(|m| m.get(k)).and_then(Value::as_f64).filter(|x| *x > 0.0 && *x <= 300.0);
    let (Some(region_id), Some(_), Some(_)) = (region_id, dim("height"), dim("width")) else {
        return Err(ApiError::Invalid("Zadejte `region_id` a rozměry `metadata.height`/`width` (kladná čísla do 300).".into()));
    };
    let currency: Option<String> = sqlx::query_scalar("select currency_code from region where id = $1 and deleted_at is null")
        .bind(&region_id)
        .fetch_optional(&state.db)
        .await?;
    let Some(currency) = currency else { return Err(ApiError::NotFound(format!("region id not found: {region_id}"))) };
    let variants = crate::cart::pricing::load_variants(&state.db, std::slice::from_ref(&variant_id)).await?;
    let Some(variant) = variants.get(&variant_id) else { return Err(ApiError::NotFound(format!("variant id not found: {variant_id}"))) };
    let calc = match &variant.price_set_id {
        Some(ps) => crate::store::pricing::calculate(&state.db, std::slice::from_ref(ps), None, &currency).await?.remove(ps),
        None => None,
    };
    let calculated = calc.as_ref().and_then(|c| c.get("calculated_amount")).and_then(Value::as_f64);
    let calc_currency = calc.as_ref().and_then(|c| c.get("currency_code")).and_then(Value::as_str);
    let product_meta = variant.product.get("metadata").cloned();
    let price = crate::cart::project::custom_price(product_meta.as_ref(), b.get("metadata"), calculated, calc_currency)?;
    Ok(Json(json!({ "price": crate::db::num_json(price) })))
}

// ── GET /store/navod/klipy, /store/documents/:key ───────────────────────────────

/// Návod pro zákazníky — jen klipy obchodu (`area = store`).
async fn navod_klipy(State(state): State<Arc<AppState>>) -> ApiResult<Response> {
    let rows: Vec<(String, String, Option<f64>, Option<f64>)> = sqlx::query_as(
        "select key, url, width::float8, height::float8 from navod_klip where area = 'store' and deleted_at is null limit 500",
    )
    .fetch_all(&state.db)
    .await?;
    let mut klipy = Map::new();
    for (k, url, w, h) in rows {
        klipy.insert(k, json!({ "url": url, "width": w.map(crate::db::num_json), "height": h.map(crate::db::num_json) }));
    }
    Ok(([(header::CACHE_CONTROL, "public, max-age=300")], Json(json!({ "klipy": klipy }))).into_response())
}

/// Jeden dokument webu podle jména; chybí → 404.
async fn site_document(State(state): State<Arc<AppState>>, Path(key): Path<String>) -> ApiResult<Response> {
    let row = sqlx::query("select key, title, file_url, file_name, mime_type, size::float8 as size from site_document where key = $1 and deleted_at is null limit 1")
        .bind(&key)
        .fetch_optional(&state.db)
        .await?;
    let Some(r) = row else {
        return Err(bad(StatusCode::NOT_FOUND, &format!("Dokument „{key}\" není nahraný.")));
    };
    let s = |k: &str| r.try_get::<Option<String>, _>(k).ok().flatten();
    Ok(Json(json!({
        "document": {
            "key": s("key"),
            "title": s("title"),
            "url": s("file_url"),
            "file_name": s("file_name"),
            "mime_type": s("mime_type"),
            "size": r.try_get::<Option<f64>, _>("size").ok().flatten().map(crate::db::num_json),
        }
    }))
    .into_response())
}
