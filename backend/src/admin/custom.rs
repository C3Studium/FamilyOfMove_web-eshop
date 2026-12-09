//! Vlastní admin routy projektu (`backend/src/api/admin/**`), které admin volá
//! nejčastěji a které jsou jen čtení bez logiky navíc.

use std::sync::Arc;

use axum::{extract::State, routing::get, Json, Router};
use serde_json::{json, Map, Value};

use crate::{db::row_json, error::ApiResult, AppState};

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

/// `GET /admin/workbench/cms-config` — kde je Studio (`CMS_STUDIO_URL` bez koncových `/`).
async fn cms_config() -> Json<Value> {
    Json(json!({ "studio_url": env("CMS_STUDIO_URL").trim().trim_end_matches('/') }))
}

/// Uložené nastavení obchodu (`store.metadata.merchant_settings`) — obchod nejstarší podle `created_at`.
async fn stored_settings(state: &AppState) -> ApiResult<Option<Value>> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(&state.db).await?;
    Ok(meta.flatten().and_then(|m| m.get("merchant_settings").cloned()))
}

/// `GET /admin/workbench/test-mode` (`lib/test-mode.ts`): uložený přepínač + skutečnost z prostředí.
async fn test_mode(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    // `jeZkusebniRezim`: chyba čtení = false; neplatná hodnota = výchozí false.
    let zkusebni = stored_settings(&state).await.ok().flatten().and_then(|s| s.get("test_mode_enabled").cloned()) == Some(Value::Bool(true));
    let comgate = matches!(env("COMGATE_TEST").trim().to_lowercase().as_str(), "1" | "true" | "yes" | "on");
    let idoklad = !env("IDOKLAD_CLIENT_ID").is_empty() && !env("IDOKLAD_CLIENT_SECRET").is_empty();
    Ok(Json(json!({
        "test_mode_enabled": zkusebni,
        "comgate_test": comgate,
        "idoklad_configured": idoklad,
        "idoklad_active": !zkusebni && idoklad,
    })))
}

/// `GET /admin/navod/klipy` — mapa klíč → `{key, area, url, width, height}` (modul `navod`).
async fn navod_klipy(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("select key, area, url, width, height from navod_klip where deleted_at is null limit 1000").fetch_all(&state.db).await?;
    let mut map = Map::new();
    for r in rows.iter().map(row_json) {
        if let Some(k) = r.get("key").and_then(Value::as_str) {
            map.insert(k.to_string(), Value::Object(r.clone()));
        }
    }
    Ok(Json(json!({ "klipy": Value::Object(map) })))
}

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/cms-config", get(cms_config))
        .route("/admin/workbench/test-mode", get(test_mode))
        .route("/admin/navod/klipy", get(navod_klipy))
}
