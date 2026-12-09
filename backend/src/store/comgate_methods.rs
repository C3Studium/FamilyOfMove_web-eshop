//! `GET /store/comgate/methods` — platební metody ComGate pro pokladnu, přepis
//! `backend/src/api/store/comgate/methods/route.ts`.
//!
//! Dotaz `GET {COMGATE_API_URL}/method.json?curr&country&lang[&price][&userAgent]` (Basic
//! z `COMGATE_MERCHANT`/`COMGATE_SECRET`), metody se přečistí (`sanitizeMethod`: id podle
//! vzoru metody, texty oříznuté, loga jen https). Neprázdný seznam se drží 5 minut v paměti
//! podle dotazu (nejvýš 200 klíčů, pak se celá paměť zahodí). Odpovědi:
//! - z paměti i z ComGate: 200 `{methods}` + `Cache-Control`,
//! - ComGate 204: 200 `{methods: []}` (bez `Cache-Control`),
//! - chyba ComGate / sítě / JSON / chybí přístupy: 502 `{methods: [], message}`.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

use axum::{
    extract::{RawQuery, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::Engine;
use serde_json::{json, Value};

use crate::AppState;

const TTL: Duration = Duration::from_secs(5 * 60);
const CACHE_MAX: usize = 200;
const CACHE_CONTROL: &str = "public, max-age=60, s-maxage=300, stale-while-revalidate=600";
const FAILED: &str = "Platební metody se nyní nepodařilo načíst.";

const CURRENCIES: &[&str] = &["CZK", "EUR", "PLN", "HUF", "USD", "GBP", "RON", "HRK", "NOK", "SEK"];
const COUNTRIES: &[&str] = &[
    "AT", "BE", "CY", "CZ", "DE", "EE", "EL", "ES", "FI", "FR", "GB", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "NO", "PL",
    "PT", "RO", "SI", "SL", "SK", "SE", "US",
];
const LANGUAGES: &[&str] = &[
    "bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "hr", "hu", "it", "lt", "lv", "nl", "no", "pl", "pt", "ro", "ru", "sl",
    "sk", "sv", "uk", "vi",
];

type Cache = HashMap<String, (Instant, Vec<Value>)>;

fn cache() -> &'static Mutex<Cache> {
    static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

/// `firstQueryValue(req.query.x)` nad dotazem rozebraným jako `qs`: `x`, `x[]` i `x[0]`
/// dají řetězec (první z pole), `x[klíč]` objekt → `"[object Object]"`.
fn first_query_value(pairs: &[(String, String)], name: &str) -> Option<String> {
    let mut values: Vec<&str> = Vec::new();
    let mut object = false;
    for (k, v) in pairs {
        if k == name {
            values.push(v);
        } else if let Some(rest) = k.strip_prefix(name).and_then(|r| r.strip_prefix('[')).and_then(|r| r.strip_suffix(']')) {
            if rest.is_empty() || rest.bytes().all(|b| b.is_ascii_digit()) {
                values.push(v);
            } else {
                object = true;
            }
        }
    }
    if object {
        return Some("[object Object]".into());
    }
    values.first().map(|v| v.to_string())
}

/// Bílé znaky jako `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `s.slice(0, n)` v UTF-16 jednotkách.
fn js_slice(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// `safeText`: řetězec oříznutý a zkrácený, jinak "".
fn safe_text(v: Option<&Value>, max: usize) -> String {
    match v {
        Some(Value::String(s)) => js_slice(js_trim(s), max),
        _ => String::new(),
    }
}

/// `safeLogo`: jen platná https adresa (normalizovaná jako `new URL().toString()`).
fn safe_logo(v: Option<&Value>) -> String {
    let candidate = safe_text(v, 1000);
    match url::Url::parse(&candidate) {
        Ok(u) if u.scheme() == "https" => u.to_string(),
        _ => String::new(),
    }
}

/// `resolveComgateMethod(value, "")`.
fn method_id(v: Option<&Value>) -> Option<String> {
    let s = js_trim(v?.as_str()?).to_uppercase();
    let b = s.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 128
        && (b[0].is_ascii_uppercase() || b[0].is_ascii_digit())
        && b[1..].iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || matches!(c, b'_' | b'.' | b'+' | b'-'));
    ok.then_some(s)
}

/// `sanitizeMethod`.
fn sanitize(method: &Value) -> Option<Value> {
    let src = method.as_object()?;
    let id = method_id(src.get("id"))?;
    let text = |k: &str, n| safe_text(src.get(k), n);
    let logo = |k: &str| safe_logo(src.get(k));
    Some(json!({
        "id": id,
        "group": text("group", 80),
        "groupLabel": text("groupLabel", 120),
        "name": text("name", 160),
        "name_short": text("name_short", 100),
        "description": text("description", 320),
        "logo": logo("logo"),
        "logo_120c": logo("logo_120c"),
        "logo_240": logo("logo_240"),
        "logo_240c": logo("logo_240c"),
        "logo_150s": logo("logo_150s"),
        "logo_100s": logo("logo_100s"),
    }))
}

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| default.into()).to_uppercase()
}

/// Čerstvý záznam z paměti (zámek se drží jen tady, ne přes `await`).
fn cached(key: &str) -> Option<Vec<Value>> {
    let c = cache().lock().unwrap_or_else(|e| e.into_inner());
    c.get(key).filter(|(at, _)| at.elapsed() < TTL).map(|(_, m)| m.clone())
}

fn remember(key: String, methods: Vec<Value>) {
    let mut c = cache().lock().unwrap_or_else(|e| e.into_inner());
    if c.len() >= CACHE_MAX {
        c.clear();
    }
    c.insert(key, (Instant::now(), methods));
}

fn cached_ok(methods: Vec<Value>) -> Response {
    let mut r = Json(json!({ "methods": methods })).into_response();
    r.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static(CACHE_CONTROL));
    r
}

fn failed() -> Response {
    (StatusCode::BAD_GATEWAY, Json(json!({ "methods": [], "message": FAILED }))).into_response()
}

pub async fn get(State(state): State<Arc<AppState>>, RawQuery(raw): RawQuery, headers: HeaderMap) -> Response {
    let pairs: Vec<(String, String)> = url::form_urlencoded::parse(raw.as_deref().unwrap_or("").as_bytes()).into_owned().collect();
    let requested_currency = first_query_value(&pairs, "curr").map(|s| s.to_uppercase());
    let requested_country = first_query_value(&pairs, "country").map(|s| s.to_uppercase());
    let requested_language = first_query_value(&pairs, "lang").map(|s| s.to_lowercase());
    let requested_price = first_query_value(&pairs, "price").map(|s| super::consent_log::js_number_str(&s)).unwrap_or(f64::NAN);

    let curr = requested_currency.filter(|c| CURRENCIES.contains(&c.as_str())).unwrap_or_else(|| env_or("COMGATE_CURRENCY", "CZK"));
    let country = requested_country.filter(|c| COUNTRIES.contains(&c.as_str())).unwrap_or_else(|| env_or("COMGATE_COUNTRY", "CZ"));
    let lang = requested_language.filter(|l| LANGUAGES.contains(&l.as_str())).unwrap_or_else(|| "cs".into());

    // Serializer není Send — klíč se poskládá v bloku před prvním `await`.
    let key = {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("curr", &curr).append_pair("country", &country).append_pair("lang", &lang);
        // `Number.isSafeInteger(price) && price > 0`
        if requested_price.is_finite() && requested_price.fract() == 0.0 && requested_price > 0.0 && requested_price <= 9_007_199_254_740_991.0 {
            query.append_pair("price", &format!("{}", requested_price as i64));
        }
        // Hlavička jako v Node (latin1), prvních 512 UTF-16 jednotek.
        if let Some(ua) = headers.get("x-shopper-user-agent") {
            let ua = js_slice(&ua.as_bytes().iter().map(|b| *b as char).collect::<String>(), 512);
            if !ua.is_empty() {
                query.append_pair("userAgent", &ua);
            }
        }
        query.finish()
    };

    if let Some(methods) = cached(&key) {
        return cached_ok(methods);
    }

    // `createComgateAuthorization` bez přístupů hází → 502 jako ostatní chyby.
    let ctx = crate::checkout::ctx(&state.db);
    let Some(cfg) = ctx.env.comgate.as_ref() else {
        tracing::error!("Comgate methods request failed: Comgate credentials are not configured");
        return failed();
    };
    let auth = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", cfg.merchant, cfg.secret)));
    let res = ctx
        .http
        .get(format!("{}/method.json?{key}", cfg.base_url.trim_end_matches('/')))
        .header("Authorization", auth)
        .header("Accept", "application/json")
        .timeout(cfg.timeout)
        .send()
        .await;
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "Comgate methods request failed");
            return failed();
        }
    };
    let status = res.status();
    if status == StatusCode::NO_CONTENT {
        return Json(json!({ "methods": [] })).into_response();
    }
    if !status.is_success() {
        tracing::error!("Comgate methods request failed with status {}", status.as_u16());
        return failed();
    }
    let payload: Value = match res.bytes().await.ok().and_then(|b| serde_json::from_slice(&b).ok()) {
        // `payload.methods` na `null` hází TypeError → 502.
        Some(Value::Null) | None => {
            tracing::error!("Comgate methods request failed: neplatná odpověď");
            return failed();
        }
        Some(v) => v,
    };
    let methods: Vec<Value> = match payload.get("methods") {
        Some(Value::Array(list)) => list.iter().filter_map(sanitize).collect(),
        _ => Vec::new(),
    };
    if !methods.is_empty() {
        remember(key, methods.clone());
    }
    cached_ok(methods)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_like_ts() {
        let m = sanitize(&json!({ "id": " card_cz_csob_2 ", "name": "  Karta  ", "logo": "http://x.cz/a.png", "logo_240": "https://Example.com/a b.png", "group": 5 })).unwrap();
        assert_eq!(m["id"], "CARD_CZ_CSOB_2");
        assert_eq!(m["name"], "Karta");
        assert_eq!(m["logo"], "");
        assert_eq!(m["logo_240"], "https://example.com/a%20b.png");
        assert_eq!(m["group"], "");
        assert!(sanitize(&json!({ "id": "_X" })).is_none());
        assert!(sanitize(&json!("ALL")).is_none());
    }

    #[test]
    fn query_values_like_qs() {
        let p = |q: &str| url::form_urlencoded::parse(q.as_bytes()).into_owned().collect::<Vec<_>>();
        assert_eq!(first_query_value(&p("curr=eur&curr=czk"), "curr").as_deref(), Some("eur"));
        assert_eq!(first_query_value(&p("curr[]=pln"), "curr").as_deref(), Some("pln"));
        assert_eq!(first_query_value(&p("curr[a]=pln"), "curr").as_deref(), Some("[object Object]"));
        assert_eq!(first_query_value(&p("currency=x"), "curr"), None);
    }
}
