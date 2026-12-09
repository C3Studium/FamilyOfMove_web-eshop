//! `POST /store/consent-log` — záznam o volbě v liště cookies (právní brief E5), přepis
//! `backend/src/api/store/consent-log/route.ts` a `backend/src/lib/consent-log.ts`.
//!
//! Ukládá jen to, co návštěvník zvolil: náhodný `consent_id` (leží i v jeho cookie), verzi
//! lišty, tři kategorie a čas → `consent_record` (id = holý ULID, `model.id()` bez prefixu).
//! Žádná IP, prohlížeč ani e-mail. Odpověď 204 bez těla; neplatný záznam 400, víc než 30
//! záznamů za hodinu z jedné adresy 429, chyba databáze 503.
//!
//! Strop drží paměť procesu jako `recent` v TS. Klíč = `req.ip` Expressu s `trust proxy = 1`:
//! poslední adresa z `X-Forwarded-For`, jinak adresa spojení; když ji server nezná (Rust
//! běží bez `ConnectInfo`), `consent_id` — totéž, co TS dělá při `req.ip == undefined`.

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex, OnceLock},
};

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Request, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde_json::{json, Value};

use crate::AppState;

const WINDOW_MS: i64 = 60 * 60 * 1000;
const LIMIT: usize = 30;
/// Čas z prohlížeče beru, jen když je věrohodný — jinak serverový.
const SKEW_MS: i64 = 10 * 60 * 1000;

fn recent() -> &'static Mutex<HashMap<String, Vec<i64>>> {
    static RECENT: OnceLock<Mutex<HashMap<String, Vec<i64>>>> = OnceLock::new();
    RECENT.get_or_init(Default::default)
}

#[derive(Debug, PartialEq)]
pub struct ConsentRecord {
    pub consent_id: String,
    pub version: i32,
    pub preferences: bool,
    pub analytics: bool,
    pub marketing: bool,
    pub decided_at: DateTime<Utc>,
}

/// Bílé znaky jako `String.prototype.trim` (Unicode White_Space + BOM).
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `Number(řetězec)` v JavaScriptu: prázdný = 0, `0x`/`0o`/`0b`, `Infinity`, desetinný zápis.
pub fn js_number_str(s: &str) -> f64 {
    let t = js_trim(s);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(rest) = t.strip_prefix(prefix) {
            if rest.is_empty() || !rest.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return rest.chars().fold(0.0, |acc, c| acc * radix as f64 + c.to_digit(radix).unwrap_or(0) as f64);
        }
    }
    let (sign, body) = match t.as_bytes()[0] {
        b'+' => (1.0, &t[1..]),
        b'-' => (-1.0, &t[1..]),
        _ => (1.0, t),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    // Desetinný zápis: číslice, nejvýš jedna tečka, aspoň jedna číslice, volitelný exponent.
    let b = body.as_bytes();
    let mut i = 0;
    let mut digits = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return f64::NAN;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return f64::NAN;
        }
    }
    if i != b.len() {
        return f64::NAN;
    }
    body.parse::<f64>().map(|v| sign * v).unwrap_or(f64::NAN)
}

/// `Number(hodnota)` pro hodnotu z JSON těla.
pub fn js_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number_str(s),
        // Pole → řetězec (`[5]` → "5", `[]` → "" → 0, `[1,2]` → "1,2" → NaN).
        Value::Array(_) => js_number_str(&crate::body::js_string(v)),
        Value::Object(_) => f64::NAN,
    }
}

/// `new Date(řetězec)` pro zápisy ISO 8601, které posílá prohlížeč (`toISOString()`):
/// s časovou zónou, bez ní (místní čas jako v JS) i holé datum (UTC). Jiné tvary = neplatné.
fn js_date(s: &str) -> Option<DateTime<Utc>> {
    if let Ok(t) = DateTime::parse_from_rfc3339(s) {
        return Some(t.with_timezone(&Utc));
    }
    for f in ["%Y-%m-%dT%H:%M:%S%.f%:z", "%Y-%m-%dT%H:%M%:z", "%Y-%m-%dT%H:%M:%S%.fZ", "%Y-%m-%dT%H:%MZ"] {
        if let Ok(t) = DateTime::parse_from_str(&s.replace('Z', "+00:00"), &f.replace('Z', "%:z")) {
            return Some(t.with_timezone(&Utc));
        }
    }
    for f in ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"] {
        if let Ok(n) = NaiveDateTime::parse_from_str(s, f) {
            return Local.from_local_datetime(&n).earliest().map(|t| t.with_timezone(&Utc));
        }
    }
    NaiveDate::parse_from_str(s, "%Y-%m-%d").ok().and_then(|d| d.and_hms_opt(0, 0, 0)).map(|n| Utc.from_utc_datetime(&n))
}

/// Čas na milisekundy (JS `Date`).
fn ms(t: DateTime<Utc>) -> DateTime<Utc> {
    Utc.timestamp_millis_opt(t.timestamp_millis()).single().unwrap_or(t)
}

/// `consentRecordFrom(body, now)`.
pub fn consent_record_from(body: &Value, now: DateTime<Utc>) -> Option<ConsentRecord> {
    let empty = json!({});
    let raw = if body.is_null() { &empty } else { body };
    let id = raw.get("consent_id").and_then(Value::as_str).map(js_trim).unwrap_or("");
    let id_ok = (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if !id_ok {
        return None;
    }
    let version = raw.get("version").map(js_number).unwrap_or(f64::NAN);
    if !(version.is_finite() && version.fract() == 0.0 && (1.0..=1000.0).contains(&version)) {
        return None;
    }
    let flag = |k: &str| raw.get(k).and_then(Value::as_bool);
    let (Some(preferences), Some(analytics), Some(marketing)) = (flag("preferences"), flag("analytics"), flag("marketing")) else {
        return None;
    };
    let claimed = raw.get("decided_at").and_then(Value::as_str).and_then(js_date).map(ms);
    let decided_at = claimed
        .filter(|c| (c.timestamp_millis() - now.timestamp_millis()).abs() <= SKEW_MS)
        .unwrap_or(now);
    Some(ConsentRecord { consent_id: id.to_string(), version: version as i32, preferences, analytics, marketing, decided_at })
}

/// `req.ip` (Express, `trust proxy = 1`): poslední položka `X-Forwarded-For`, jinak spojení.
fn client_ip(headers: &HeaderMap, connect: Option<SocketAddr>) -> Option<String> {
    let forwarded: Vec<String> = headers
        .get_all("x-forwarded-for")
        .iter()
        .map(|v| v.as_bytes().iter().map(|b| *b as char).collect::<String>())
        .collect();
    if !forwarded.is_empty() {
        let joined = forwarded.join(", ");
        return joined.rsplit(',').next().map(|s| s.trim_matches(' ').to_string());
    }
    connect.map(|c| match c.ip() {
        std::net::IpAddr::V4(v4) => format!("::ffff:{v4}"),
        v6 => v6.to_string(),
    })
}

/// `express.json` (body-parser, `strict`): prázdné tělo = `{}`, jinak musí první znak (bez
/// mezer) být `{` nebo `[`. Jinak 400 s hláškou, kterou body-parser vyrobí z `JSON.parse`
/// náhradního řetězce (`Unexpected token 'x', "…" is not valid JSON`, kontext jako V8:
/// do 21 znaků celý, jinak 10 znaků kolem pozice s `...`). Poškozený JSON → `body::parse`.
fn parse_body(bytes: &Bytes) -> Result<Value, Response> {
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    let text = String::from_utf8_lossy(bytes);
    let units: Vec<u16> = text.encode_utf16().collect();
    let first = units.iter().position(|u| !matches!(u, 0x20 | 0x09 | 0x0a | 0x0d));
    let strict_error = |m: String| (StatusCode::BAD_REQUEST, Json(json!({ "message": m, "type": "invalid_data" }))).into_response();
    match first.map(|i| (i, units[i])) {
        Some((_, u)) if u == u16::from(b'{') || u == u16::from(b'[') => crate::body::parse(bytes).map_err(IntoResponse::into_response),
        None => Err(strict_error("Unexpected end of JSON input".into())),
        Some((pos, _)) => {
            const CTX: usize = 10;
            let n = units.len();
            let slice = |a: usize, b: usize| String::from_utf16_lossy(&units[a..b.min(n)]);
            let token = slice(pos, pos + 1);
            let m = if n <= CTX * 2 + 1 {
                format!("Unexpected token '{token}', \"{}\" is not valid JSON", slice(0, n))
            } else if pos < CTX {
                format!("Unexpected token '{token}', \"{}\"... is not valid JSON", slice(0, pos + CTX))
            } else if pos < n - CTX {
                format!("Unexpected token '{token}', ...\"{}\"... is not valid JSON", slice(pos - CTX, pos + CTX))
            } else {
                format!("Unexpected token '{token}', ...\"{}\" is not valid JSON", slice(pos - CTX, n))
            };
            Err(strict_error(m))
        }
    }
}

fn message(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

pub async fn post(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let connect = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    let (parts, body) = req.into_parts();
    let bytes: Bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return message(StatusCode::PAYLOAD_TOO_LARGE, "request entity too large"),
    };
    // express.json čte jen JSON; jiný typ obsahu = prázdné tělo.
    let is_json = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"));
    let body = if is_json {
        match parse_body(&bytes) {
            Ok(b) => b,
            Err(r) => return r,
        }
    } else {
        json!({})
    };
    let now = ms(Utc::now());
    let Some(record) = consent_record_from(&body, now) else {
        return message(StatusCode::BAD_REQUEST, "Neplatný záznam o souhlasu.");
    };
    let key = client_ip(&parts.headers, connect).unwrap_or_else(|| record.consent_id.clone());
    {
        let now_ms = now.timestamp_millis();
        let mut recent = recent().lock().unwrap_or_else(|e| e.into_inner());
        let mut hits: Vec<i64> = recent.get(&key).map(|h| h.iter().copied().filter(|s| now_ms - s < WINDOW_MS).collect()).unwrap_or_default();
        if hits.len() >= LIMIT {
            return message(StatusCode::TOO_MANY_REQUESTS, "Příliš mnoho záznamů.");
        }
        hits.push(now_ms);
        recent.insert(key, hits);
    }
    let saved = sqlx::query(
        "insert into consent_record (id, consent_id, version, preferences, analytics, marketing, decided_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $8)",
    )
    .bind(crate::ids::ulid())
    .bind(&record.consent_id)
    .bind(record.version)
    .bind(record.preferences)
    .bind(record.analytics)
    .bind(record.marketing)
    .bind(record.decided_at)
    .bind(now)
    .execute(&state.db)
    .await;
    match saved {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => {
            tracing::warn!("[souhlas] záznam o volbě se nepodařilo uložit: {e}");
            message(StatusCode::SERVICE_UNAVAILABLE, "Záznam se teď nepodařilo uložit.")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-05T12:00:00.000Z").unwrap().with_timezone(&Utc)
    }

    fn base() -> Value {
        json!({ "consent_id": "abcd-1234", "version": 3, "preferences": true, "analytics": false, "marketing": false })
    }

    #[test]
    fn number_like_js() {
        assert_eq!(js_number(&json!("3")), 3.0);
        assert_eq!(js_number(&json!(" 0x10 ")), 16.0);
        assert_eq!(js_number(&json!(true)), 1.0);
        assert_eq!(js_number(&json!([5])), 5.0);
        assert_eq!(js_number(&json!([])), 0.0);
        assert!(js_number(&json!([1, 2])).is_nan());
        assert!(js_number(&json!({})).is_nan());
        assert_eq!(js_number(&json!("1e2")), 100.0);
        assert_eq!(js_number(&json!(".5")), 0.5);
        assert!(js_number(&json!("1.2.3")).is_nan());
        assert!(js_number(&json!("12px")).is_nan());
    }

    #[test]
    fn record_validation() {
        assert!(consent_record_from(&base(), now()).is_some());
        let mut b = base();
        b["version"] = json!("7");
        assert_eq!(consent_record_from(&b, now()).unwrap().version, 7);
        b["version"] = json!(1.5);
        assert!(consent_record_from(&b, now()).is_none());
        let mut b = base();
        b["consent_id"] = json!("  short ");
        assert!(consent_record_from(&b, now()).is_none());
        b["consent_id"] = json!("  long-enough-id  ");
        assert_eq!(consent_record_from(&b, now()).unwrap().consent_id, "long-enough-id");
        let mut b = base();
        b["analytics"] = json!("false");
        assert!(consent_record_from(&b, now()).is_none());
        assert!(consent_record_from(&json!([]), now()).is_none());
        assert!(consent_record_from(&Value::Null, now()).is_none());
    }

    #[test]
    fn decided_at_only_when_plausible() {
        let mut b = base();
        b["decided_at"] = json!("2026-12-05T11:55:00.123456Z");
        assert_eq!(consent_record_from(&b, now()).unwrap().decided_at.to_rfc3339(), "2026-12-05T11:55:00.123+00:00");
        b["decided_at"] = json!("2026-12-05T11:45:00Z");
        assert_eq!(consent_record_from(&b, now()).unwrap().decided_at, now());
        b["decided_at"] = json!("nesmysl");
        assert_eq!(consent_record_from(&b, now()).unwrap().decided_at, now());
    }

    #[test]
    fn ip_like_express() {
        let mut h = HeaderMap::new();
        assert_eq!(client_ip(&h, None), None);
        h.append("x-forwarded-for", "1.1.1.1, 2.2.2.2".parse().unwrap());
        assert_eq!(client_ip(&h, None).as_deref(), Some("2.2.2.2"));
    }
}
