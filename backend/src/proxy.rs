//! Všechno, co Rust ještě neumí, se přepošle Meduse (`MEDUSA_URL`) beze změny.
//! Storefront tak může mířit na Rust a fungovat celý, zatímco se routy přepisují.
//! Každá odpověď nese `x-engine: rust` nebo `x-engine: medusa`.
//!
//! `ENGINE_NO_MEDUSA=1` — režim bez Medusy: žádné přeposlání, místo něj 501
//! `{"type":"not_ported","message":"<METODA> <cesta> — Rust nemá"}`, řádek `[no-medusa]` v logu
//! a záznam do `target/no-medusa.jsonl` (`ENGINE_NO_MEDUSA_LOG=<soubor>` jinam) s místem v kódu,
//! odkud se přeposílalo (`site`). Tak jde najít každé zbylé přeposlání.

use std::{future::Future, panic::Location, sync::Arc};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

use crate::{error::ApiError, AppState};

const HOP: &[&str] = &["connection", "keep-alive", "transfer-encoding", "upgrade", "host", "content-length"];

pub async fn fallback(State(state): State<Arc<AppState>>, req: Request) -> Response {
    forward_from(&state, req, "router fallback (src/proxy.rs)".into()).await
}

/// `ENGINE_NO_MEDUSA=1` (přečte se jednou při prvním přeposlání).
pub fn no_medusa() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("ENGINE_NO_MEDUSA").is_ok_and(|v| matches!(v.trim(), "1" | "true" | "yes")))
}

/// Odpověď režimu bez Medusy + záznam, odkud se přeposílalo.
fn not_ported(method: &axum::http::Method, uri: &axum::http::Uri, site: &str) -> Response {
    let path = uri.path();
    tracing::warn!("[no-medusa] {method} {path} ← {site}");
    let file = std::env::var("ENGINE_NO_MEDUSA_LOG")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/target/no-medusa.jsonl").to_string());
    let line = serde_json::json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "method": method.as_str(),
        "path": path,
        "query": uri.query(),
        "site": site,
    });
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&file) {
        use std::io::Write;
        let _ = writeln!(f, "{line}");
    }
    let body = serde_json::json!({ "type": "not_ported", "message": format!("{method} {path} — Rust nemá") });
    (StatusCode::NOT_IMPLEMENTED, axum::Json(body)).into_response()
}

/// Zápisové routy: bez `ENGINE_WRITE=1` Rust nezapisuje a požadavek vyřídí Medusa
/// (sdílená databáze zůstává v rukou Medusy). Bez `MEDUSA_URL` 503.
pub async fn require_writes(State(state): State<Arc<AppState>>, req: Request, next: axum::middleware::Next) -> Response {
    if state.cfg.writes {
        return next.run(req).await;
    }
    if state.cfg.medusa_url.is_none() {
        return ApiError::message(StatusCode::SERVICE_UNAVAILABLE, "Zápis je vypnutý (ENGINE_WRITE) a MEDUSA_URL chybí.")
            .into_response();
    }
    forward_from(&state, req, "require_writes (ENGINE_WRITE vypnutý)".into()).await
}

/// Místo v kódu volajícího (`#[track_caller]`) pro záznam režimu bez Medusy.
pub fn site(loc: &Location<'_>) -> String {
    format!("{}:{}", loc.file().replace('\\', "/"), loc.line())
}

/// Přepošle požadavek, jehož tělo už handler přečetl (rozhodnutí až za běhu).
#[track_caller]
pub fn forward_parts(
    state: &AppState,
    method: axum::http::Method,
    uri: axum::http::Uri,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> impl Future<Output = Response> + '_ {
    let site = site(Location::caller());
    let mut req = Request::new(Body::from(body));
    *req.method_mut() = method;
    *req.uri_mut() = uri;
    *req.headers_mut() = headers;
    forward_from(state, req, site)
}

/// Přepošle požadavek Meduse beze změny (i z handleru, který se rozhodne až za běhu).
#[track_caller]
pub fn forward(state: &AppState, req: Request) -> impl Future<Output = Response> + '_ {
    forward_from(state, req, site(Location::caller()))
}

/// `forward` s místem volajícího (pro obaly, které ho mají samy z `#[track_caller]`).
pub async fn forward_from(state: &AppState, req: Request, site: String) -> Response {
    if no_medusa() {
        return not_ported(req.method(), req.uri(), &site);
    }
    let Some(base) = state.cfg.medusa_url.as_deref() else {
        return ApiError::NotFound(format!("Route {} {} not found", req.method(), req.uri().path())).into_response();
    };
    let path = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let url = format!("{base}{path}");
    let admin_asset = req.uri().path().starts_with("/app");
    // Adresa, pod kterou prohlížeč mluví s Rustem — admin z /app ji dostane místo Medusiny.
    let own_origin = req.headers().get("host").and_then(|h| h.to_str().ok()).map(|h| format!("http://{h}"));
    let mut out = proxy_client(state).request(req.method().clone(), &url);
    for (k, v) in req.headers() {
        // Soubory adminu chceme nekomprimované (přepis adresy backendu).
        if !HOP.contains(&k.as_str()) && !(admin_asset && k == "accept-encoding") {
            out = out.header(k, v);
        }
    }
    // Session vydaná Rustem (admin se přihlásil přes Rust): Medusa ji nezná, a tak
    // dostane tentýž kontext jako Bearer token (podepsaný stejným `JWT_SECRET`).
    if !req.headers().contains_key("authorization") {
        if let Some(token) = session_bearer(state, req.headers()).await {
            out = out.header("authorization", format!("Bearer {token}"));
        }
    }
    let body = match axum::body::to_bytes(req.into_body(), 64 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::PAYLOAD_TOO_LARGE, "body too large").into_response(),
    };
    let res = match out.body(body).send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, url, "Medusa neodpověděla");
            return (StatusCode::BAD_GATEWAY, "Medusa unavailable").into_response();
        }
    };
    let mut builder = Response::builder().status(res.status().as_u16());
    for (k, v) in res.headers() {
        if !HOP.contains(&k.as_str()) {
            builder = builder.header(k.as_str(), v.as_bytes());
        }
    }
    builder = builder.header("x-engine", "medusa");
    let text_asset = admin_asset
        && res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.contains("javascript") || ct.contains("html"));
    if let (true, Some(origin)) = (text_asset, own_origin) {
        // Admin (vývojový i sestavený) má adresu backendu zapečenou (`__BACKEND_URL__`
        // = `backendUrl` z medusa-config). Servíruje-li ho Rust, musí volat Rust.
        let Ok(bytes) = res.bytes().await else { return StatusCode::BAD_GATEWAY.into_response() };
        let body = match std::str::from_utf8(&bytes) {
            Ok(t) if t.contains(base) => Body::from(t.replace(base, &origin)),
            _ => Body::from(bytes),
        };
        return builder.body(body).unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    }
    builder
        .body(Body::from_stream(res.bytes_stream()))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

/// Klient pro přeposílání: přesměrování (302 z Medusy, např. odkaz na doplatek z e-mailu
/// → obchod) se NESMÍ následovat — patří prohlížeči. Výchozí klient reqwest by ho
/// následoval a vrátil 502, když cíl z backendu není dostupný.
fn proxy_client(state: &AppState) -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| state.http.clone())
    })
}

/// Bearer token pro Medusu z platné session Rustu (`connect.sid`), jinak nic.
async fn session_bearer(state: &AppState, headers: &axum::http::HeaderMap) -> Option<String> {
    let cookie = headers.get_all("cookie").iter().filter_map(|v| v.to_str().ok()).collect::<Vec<_>>().join("; ");
    let sid = crate::auth::session::sid_from_cookie_header(&cookie, &state.cfg.cookie_secret)?.ok()?;
    match state.auth.sessions.lookup(&sid).await {
        crate::auth::session::Lookup::Active(ctx) => Some(crate::auth::jwt::sign(&ctx, &state.cfg.jwt_secret)),
        _ => None,
    }
}

/// Odpovědi, které vyřídil Rust, dostanou `x-engine: rust` (když tam ještě není `medusa`).
pub async fn mark_rust(req: Request, next: axum::middleware::Next) -> Response {
    let mut res = next.run(req).await;
    let h = HeaderName::from_static("x-engine");
    if !res.headers().contains_key(&h) {
        res.headers_mut().insert(h, HeaderValue::from_static("rust"));
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn no_medusa_answer_and_log() {
        let file = std::env::temp_dir().join(format!("no-medusa-test-{}.jsonl", std::process::id()));
        std::env::set_var("ENGINE_NO_MEDUSA_LOG", &file);
        let uri: axum::http::Uri = "/admin/products?limit=1".parse().unwrap();
        let here = site(Location::caller());
        let res = not_ported(&axum::http::Method::POST, &uri, &here);
        assert_eq!(res.status(), StatusCode::NOT_IMPLEMENTED);
        let body = axum::body::to_bytes(res.into_body(), 1 << 16).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v, serde_json::json!({"type": "not_ported", "message": "POST /admin/products — Rust nemá"}));
        let line: serde_json::Value = serde_json::from_str(std::fs::read_to_string(&file).unwrap().lines().last().unwrap()).unwrap();
        assert_eq!(line["method"], "POST");
        assert_eq!(line["path"], "/admin/products");
        assert_eq!(line["query"], "limit=1");
        assert!(line["site"].as_str().unwrap().starts_with("src/proxy.rs:"), "{line}");
        let _ = std::fs::remove_file(&file);
    }
}
