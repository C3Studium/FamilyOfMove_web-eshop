//! Soukromé doklady v odpovědích obchodu — `lib/private-files(-middleware).ts`.
//!
//! V databázi je trvalá adresa `<backend>/admin/soubory?klic=<klíč>`; obchod ji nikdy
//! nedostane — každý řetězec s ní se nahradí podepsanou adresou soukromého bucketu
//! (S3 SigV4 „presigned GET“ jako `minio.presignedGetObject`, platnost 24 h).
//! Bez `R2_PRIVATE_BUCKET` (+ endpoint a klíče) se nic nemění.

use std::sync::OnceLock;

use chrono::Utc;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

pub const PRIVATE_FILE_PATH: &str = "/admin/soubory";
/// `PRIVATE_TTL.store`
pub const STORE_TTL: u64 = 24 * 60 * 60;

struct Signer {
    bucket: String,
    /// `http://host:port` / `https://host`
    scheme: &'static str,
    /// Hlavička `host` (port jen když není výchozí).
    host: String,
    access_key: String,
    secret_key: String,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn signer() -> Option<&'static Signer> {
    static S: OnceLock<Option<Signer>> = OnceLock::new();
    S.get_or_init(|| {
        let bucket = env("R2_PRIVATE_BUCKET")?;
        let endpoint = env("R2_ENDPOINT")?;
        let access_key = env("R2_ACCESS_KEY_ID")?;
        let secret_key = env("R2_SECRET_ACCESS_KEY")?;
        // connectionOf: holý hostitel = https
        let raw = if endpoint.to_ascii_lowercase().starts_with("http") { endpoint } else { format!("https://{endpoint}") };
        let url = url::Url::parse(&raw).ok()?;
        let tls = url.scheme() == "https";
        let host = url.host_str()?.to_string();
        let host = match url.port() {
            Some(p) if !((tls && p == 443) || (!tls && p == 80)) => format!("{host}:{p}"),
            _ => host,
        };
        Some(Signer { bucket, scheme: if tls { "https:" } else { "http:" }, host, access_key, secret_key })
    })
    .as_ref()
}

/// `uriEscape` z minio (encodeURIComponent + `!'()*`).
fn uri_escape(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("HMAC bere libovolný klíč");
    m.update(data.as_bytes());
    m.finalize().into_bytes().to_vec()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Podepsaná adresa objektu (`presignSignatureV4`, region `auto`, služba `s3`).
fn presign(s: &Signer, key: &str, ttl: u64, now: chrono::DateTime<Utc>) -> String {
    presign_method(s, "GET", key, ttl, now)
}

fn presign_method(s: &Signer, method: &str, key: &str, ttl: u64, now: chrono::DateTime<Utc>) -> String {
    let long = now.format("%Y%m%dT%H%M%SZ").to_string();
    let short = now.format("%Y%m%d").to_string();
    let scope = format!("{short}/auto/s3/aws4_request");
    let credential = format!("{}/{scope}", s.access_key);
    let resource = format!("/{}/{}", s.bucket, key.split('/').map(uri_escape).collect::<Vec<_>>().join("/"));
    let query = [
        "X-Amz-Algorithm=AWS4-HMAC-SHA256".to_string(),
        format!("X-Amz-Credential={}", uri_escape(&credential)),
        format!("X-Amz-Date={long}"),
        format!("X-Amz-Expires={ttl}"),
        "X-Amz-SignedHeaders=host".to_string(),
    ];
    let mut sorted = query.to_vec();
    sorted.sort();
    let canonical = format!("{method}\n{resource}\n{}\nhost:{}\n\nhost\nUNSIGNED-PAYLOAD", sorted.join("&"), s.host);
    let to_sign = format!("AWS4-HMAC-SHA256\n{long}\n{scope}\n{}", hex(&Sha256::digest(canonical.as_bytes())));
    let k = hmac(format!("AWS4{}", s.secret_key).as_bytes(), &short);
    let k = hmac(&k, "auto");
    let k = hmac(&k, "s3");
    let k = hmac(&k, "aws4_request");
    let signature = hex(&hmac(&k, &to_sign));
    format!("{}//{}{resource}?{}&X-Amz-Signature={signature}", s.scheme, s.host, query.join("&"))
}

/// `privateKeyFromUrl`: klíč z trvalé adresy, nebo nic.
fn private_key(v: &str) -> Option<String> {
    if !v.contains(&format!("{PRIVATE_FILE_PATH}?")) {
        return None;
    }
    let url = url::Url::parse(v).ok()?;
    if url.path() != PRIVATE_FILE_PATH {
        return None;
    }
    let key = url.query_pairs().find(|(k, _)| k == "klic").map(|(_, v)| v.into_owned())?;
    let safe = !key.is_empty() && !key.starts_with('/') && !key.split('/').any(|p| p == "..") && !key.contains('\\');
    safe.then_some(key)
}

/// Middleware jako `signPrivateFilesInStoreResponses`: JSON odpovědi Rustu s trvalou adresou
/// dokladu se přepíšou na podepsané odkazy. Odpovědi přeposlané Meduse (`x-engine: medusa`)
/// už podepsala ona.
pub async fn sign_layer(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    use axum::response::IntoResponse;
    let res = next.run(req).await;
    if signer().is_none() || res.headers().get("x-engine").is_some_and(|v| v == "medusa") {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let needle = format!("{PRIVATE_FILE_PATH}?");
    if !String::from_utf8_lossy(&bytes).contains(&needle) {
        return axum::response::Response::from_parts(parts, axum::body::Body::from(bytes));
    }
    // Jen řetězce, ne celé JSON znovu: serde_json bez `float_roundtrip` by při novém
    // čtení posunul poslední číslici desetinných čísel (1368.4021005251313 → …311).
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let out = sign_json_text(&text);
    parts.headers.remove(axum::http::header::CONTENT_LENGTH);
    axum::response::Response::from_parts(parts, axum::body::Body::from(out))
}

/// `PRIVATE_TTL.email` — odkaz v e-mailu platí 7 dní (víc SigV4 neumí).
pub const EMAIL_TTL: u64 = 7 * 24 * 60 * 60;
/// `PRIVATE_TTL.admin` — přesměrování z administrace platí 5 minut.
pub const ADMIN_TTL: u64 = 5 * 60;

/// `GET /admin/soubory?klic=<klíč>` (`api/admin/soubory/route.ts`): otevře soukromý doklad
/// (štítek, faktura, protokol, fotka reklamace) — přihlášení hlídá vrstva `/admin/*`, odpověď
/// je 302 na podepsaný odkaz do soukromého bucketu platný 5 minut.
pub async fn admin_file(req: axum::extract::Request) -> axum::response::Response {
    use axum::{http::{header, StatusCode}, response::IntoResponse, Json};
    let key = url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes())
        .find(|(k, _)| k == "klic")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    if key.is_empty() || key.starts_with('/') || key.contains('\\') || key.split('/').any(|p| p == "..") {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({ "message": "Neplatný klíč souboru." }))).into_response();
    }
    let Some(s) = signer() else {
        return (StatusCode::NOT_FOUND, Json(serde_json::json!({ "message": "Soukromé úložiště není nastavené (R2_PRIVATE_BUCKET)." }))).into_response();
    };
    let url = presign(s, &key, ADMIN_TTL, Utc::now());
    (StatusCode::FOUND, [(header::CACHE_CONTROL, "private, no-store".to_string()), (header::LOCATION, url.clone())], format!("Found. Redirecting to {url}")).into_response()
}

// ── soukromé doklady z práce na pozadí (modul souborů `minio-file`) ─────────────

/// `privateFileUrl(BACKEND_URL, key)` — trvalá adresa dokladu (`BACKEND_PUBLIC_URL`,
/// jinak `http://localhost:9000` jako `lib/constants.ts`).
pub fn private_file_url(key: &str) -> String {
    let base = env("BACKEND_PUBLIC_URL").or_else(|| env("RAILWAY_PUBLIC_DOMAIN_VALUE")).unwrap_or_else(|| "http://localhost:9000".into());
    format!("{}{PRIVATE_FILE_PATH}?klic={}", base.trim_end_matches('/'), crate::email::encode_uri_component(key))
}

/// `objectExistsAtKey(key, { access: "private" })` (HEAD na podepsanou adresu).
pub async fn private_exists(http: &reqwest::Client, key: &str) -> Result<bool, String> {
    let s = signer().ok_or("soukromé úložiště není nastavené (R2_PRIVATE_BUCKET)")?;
    let url = presign_method(s, "HEAD", key, 300, Utc::now());
    let res = http.head(&url).timeout(std::time::Duration::from_secs(30)).send().await.map_err(|e| e.to_string())?;
    match res.status().as_u16() {
        200..=299 => Ok(true),
        404 => Ok(false),
        s => Err(format!("HEAD {key}: HTTP {s}")),
    }
}

/// `putObjectAtKey(key, bytes, mime, { access: "private" })` → trvalá adresa.
pub async fn private_put(http: &reqwest::Client, key: &str, bytes: Vec<u8>, mime: &str) -> Result<String, String> {
    if key.is_empty() || key.starts_with('/') || key.contains("..") {
        return Err(format!("Neplatný klíč souboru: {key}"));
    }
    let s = signer().ok_or("soukromé úložiště není nastavené (R2_PRIVATE_BUCKET)")?;
    let url = presign_method(s, "PUT", key, 300, Utc::now());
    let res = http
        .put(&url)
        .header("content-type", mime)
        .body(bytes)
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| format!("Failed to upload file: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("Failed to upload file: HTTP {}", res.status().as_u16()));
    }
    tracing::info!("Successfully uploaded file {key} to bucket {}", s.bucket);
    Ok(private_file_url(key))
}

/// `resolvePrivateUrls(value, ttl, signer)` — každý řetězec s trvalou adresou dokladu
/// se nahradí podepsanou adresou (data e-mailu před odesláním).
pub fn sign_value(v: &mut serde_json::Value, ttl: u64) {
    let Some(s) = signer() else { return };
    let now = Utc::now();
    fn walk(v: &mut serde_json::Value, s: &Signer, ttl: u64, now: chrono::DateTime<Utc>) {
        match v {
            serde_json::Value::String(t) => {
                if let Some(key) = private_key(t) {
                    *t = presign(s, &key, ttl, now);
                }
            }
            serde_json::Value::Array(a) => a.iter_mut().for_each(|x| walk(x, s, ttl, now)),
            serde_json::Value::Object(o) => o.values_mut().for_each(|x| walk(x, s, ttl, now)),
            _ => {}
        }
    }
    walk(v, s, ttl, now);
}

/// Přepíše JSON řetězce s trvalou adresou dokladu přímo v textu odpovědi.
fn sign_json_text(text: &str) -> String {
    sign_json_text_ttl(text, STORE_TTL)
}

fn sign_json_text_ttl(text: &str, ttl: u64) -> String {
    use std::sync::OnceLock;
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r#""((?:[^"\\]|\\.)*)""#).expect("regex"));
    let Some(s) = signer() else { return text.to_string() };
    let now = Utc::now();
    re.replace_all(text, |c: &regex::Captures| {
        let whole = c.get(0).map(|m| m.as_str()).unwrap_or_default();
        if !whole.contains(PRIVATE_FILE_PATH) {
            return whole.to_string();
        }
        match serde_json::from_str::<String>(whole).ok().and_then(|v| private_key(&v)) {
            Some(key) => serde_json::to_string(&presign(s, &key, ttl, now)).unwrap_or_else(|_| whole.to_string()),
            None => whole.to_string(),
        }
    })
    .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn presign_matches_aws_example_shape() {
        let s = Signer {
            bucket: "eshop-private".into(),
            scheme: "http:",
            host: "127.0.0.1:9900".into(),
            access_key: "AK".into(),
            secret_key: "SK".into(),
        };
        let t = Utc.with_ymd_and_hms(2026, 12, 5, 1, 2, 3).unwrap();
        let u = presign(&s, "orders/order_1/potvrzeni objednavky.pdf", 86400, t);
        assert!(u.starts_with("http://127.0.0.1:9900/eshop-private/orders/order_1/potvrzeni%20objednavky.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AK%2F20261205%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20261205T010203Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature="));
    }

    #[test]
    fn keys() {
        assert_eq!(private_key("http://localhost:9000/admin/soubory?klic=orders%2Fa.pdf").as_deref(), Some("orders/a.pdf"));
        assert_eq!(private_key("http://localhost:9000/admin/soubory?klic=..%2Fa"), None);
        assert_eq!(private_key("http://x/jinde?klic=a"), None);
    }
}

/// Podepsaný odkaz ke stažení soukromého souboru (`ttl` sekund) — `None` bez nastaveného úložiště.
pub fn presigned_get(key: &str, ttl: u64) -> Option<String> {
    signer().map(|s| presign(s, key, ttl, Utc::now()))
}
