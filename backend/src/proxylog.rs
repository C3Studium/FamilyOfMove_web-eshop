//! Záznam pokrytí (`ENGINE_PROXY_LOG=<soubor>`): za každý požadavek jeden řádek JSON
//! — metoda, cesta i s parametry, vzor routy (id → `:id`), stav, čas v ms a kdo
//! odpověděl (`rust` / `medusa`). Z něj se měří, co admin (a obchod) opravdu volá,
//! a `tools/admin-check.mjs` z něj přehraje všechna GET proti Meduse i Rustu.
//!
//! Statické soubory adminu (`/app/*`) a `/health` se nezapisují.

use std::{
    io::Write,
    sync::{Mutex, OnceLock},
    time::Instant,
};

use axum::{extract::Request, middleware::Next, response::Response};
use regex::Regex;
use serde_json::json;

struct Log {
    file: Mutex<std::fs::File>,
}

fn log() -> Option<&'static Log> {
    static LOG: OnceLock<Option<Log>> = OnceLock::new();
    LOG.get_or_init(|| {
        let path = std::env::var("ENGINE_PROXY_LOG").ok().filter(|p| !p.trim().is_empty())?;
        match std::fs::OpenOptions::new().create(true).append(true).open(path.trim()) {
            Ok(file) => {
                tracing::info!(soubor = %path, "záznam pokrytí zapnutý (ENGINE_PROXY_LOG)");
                Some(Log { file: Mutex::new(file) })
            }
            Err(e) => {
                tracing::warn!(error = %e, soubor = %path, "ENGINE_PROXY_LOG nejde otevřít");
                None
            }
        }
    })
    .as_ref()
}

/// Je článek cesty identifikátor? (`prod_01…`, holý ULID, číslo, UUID.)
fn is_id(seg: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"^(?:[a-z]+(?:_[a-z]+)*_[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}|[0-9A-HJKMNP-TV-Z]{26}|\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$",
        )
        .expect("regex")
    });
    re.is_match(seg)
}

/// `/admin/products/prod_01…/variants/variant_01…` → `/admin/products/:id/variants/:id`.
pub fn route_pattern(path: &str) -> String {
    path.split('/').map(|s| if is_id(s) { ":id" } else { s }).collect::<Vec<_>>().join("/")
}

pub async fn record(req: Request, next: Next) -> Response {
    let Some(log) = log() else { return next.run(req).await };
    let path = req.uri().path().to_string();
    if path.starts_with("/app") || path == "/health" {
        return next.run(req).await;
    }
    let method = req.method().to_string();
    let full = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| path.clone());
    let started = Instant::now();
    let res = next.run(req).await;
    let line = json!({
        "ts": chrono::Utc::now().timestamp_millis(),
        "method": method,
        "route": route_pattern(&path),
        "path": full,
        "status": res.status().as_u16(),
        "ms": started.elapsed().as_millis() as u64,
        "engine": res.headers().get("x-engine").and_then(|v| v.to_str().ok()).unwrap_or(""),
    });
    if let Ok(mut f) = log.file.lock() {
        let _ = writeln!(f, "{line}");
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_become_placeholders() {
        assert_eq!(
            route_pattern("/admin/products/prod_01M91SZNPTPTZC4VMEKR3EBM8K/variants/variant_01M91SZNPTPTZC4VMEKR3EBM8K"),
            "/admin/products/:id/variants/:id"
        );
        assert_eq!(route_pattern("/admin/orders/order_01M91SZNPTPTZC4VMEKR3EBM8K/preview"), "/admin/orders/:id/preview");
        assert_eq!(route_pattern("/admin/stock-locations/sloc_01M91SZNPTPTZC4VMEKR3EBM8K"), "/admin/stock-locations/:id");
        assert_eq!(route_pattern("/admin/merchant-orders/42"), "/admin/merchant-orders/:id");
        assert_eq!(route_pattern("/admin/products"), "/admin/products");
        assert_eq!(route_pattern("/admin/price-preferences"), "/admin/price-preferences");
    }
}
