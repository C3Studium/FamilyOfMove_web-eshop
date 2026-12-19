//! Texty obchodu (`api/admin/texty`, `lib/shop-texty.ts`):
//!
//! - `GET /admin/texty` — znění (výchozí + uložené), uložené přepisy, vypnuté věty, kdy se
//!   texty naposledy změnily, adresa obchodu,
//! - `POST /admin/texty` `{texty?, vypnute?}` — uloží přes `setMerchantSettings` (kontrola
//!   délky a povinných značek `shopTextProblem`, sloučení, razítko změny) a obchod si texty
//!   obnoví hned (`refreshStorefront` se štítkem `shop-texty`).
//!
//! Neplatné tělo (neznámý klíč, chybějící povinná značka, moc dlouhý text) → Medusa i s hláškou.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, Raw};
use crate::{
    admin::merchant_settings::parse,
    error::ApiResult,
    store::texty::{katalog, vychozi},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/texty", get(read).post(save))
}

fn storefront_url() -> String {
    let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    var("STOREFRONT_PUBLIC_URL").or_else(|| var("MEDUSA_STOREFRONT_URL")).unwrap_or_default().trim_end_matches('/').to_string()
}

/// `resolveShopTexts` — výchozí znění + uložené (oříznuté), bez vypínání.
fn resolve(stored: Option<&Value>) -> Map<String, Value> {
    crate::store::texty::resolve_visible(stored, None)
}

fn odpoved(settings: &Map<String, Value>) -> Value {
    let off: Map<String, Value> = settings.get("shop_texts_off").and_then(Value::as_object).map(|o| o.iter().filter(|(_, v)| v.is_boolean()).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default();
    let updated = settings.get("shop_texts_updated_at").and_then(Value::as_str).filter(|s| !s.is_empty());
    // Nabízejí se jen věty se stránkou; proč ostatní ne, stojí ve storefrontu `src/lib/texts.ts`.
    let k = katalog();
    let nabizene = |m: &Value| -> Map<String, Value> { m.as_object().into_iter().flatten().filter(|(key, _)| k["nahledy"].get(key.as_str()).is_some()).map(|(a, b)| (a.clone(), b.clone())).collect() };
    json!({
        "texty": nabizene(&Value::Object(resolve(settings.get("shop_texts")))),
        "meta": nabizene(&k["meta"]),
        "vychozi": nabizene(&k["vychozi"]),
        "oblasti": k["oblasti"],
        "skupiny": k["skupiny"],
        "ulozene": settings.get("shop_texts").cloned().unwrap_or(json!({})),
        "vypnute": off,
        "updated_at": updated,
        "storefront_url": storefront_url(),
        // Kde se která věta ukazuje — stránka (u pokladny i krok) pro náhled ve Studiu.
        "nahledy": k["nahledy"],
        "nahledy_nazvy": k["nahledy_nazvy"],
    })
}

async fn load(state: &AppState) -> ApiResult<Map<String, Value>> {
    let meta: Option<Option<Value>> = sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(&state.db).await?;
    let Some(meta) = meta else { return Err(crate::error::ApiError::NotFound("No store found — merchant settings are stored on the store record.".into())) };
    Ok(parse(meta.as_ref().and_then(|m| m.get("merchant_settings"))))
}

async fn read(State(state): State<Arc<AppState>>) -> Response {
    match load(&state).await {
        Ok(s) => Json(odpoved(&s)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `shopTextProblem(key, value)` — délka (UTF-16 po oříznutí) a povinné značky.
fn text_ok(key: &str, value: &str) -> bool {
    let Some((max, _, znacky)) = vychozi().shop_text_meta.get(key) else { return false };
    let t = value.trim();
    if t.encode_utf16().count() > *max {
        return false;
    }
    t.is_empty() || znacky.iter().all(|(z, _)| t.contains(z.as_str()))
}

/// `shopTextsWriteSchema` / `shopTextsOffWriteSchema` (`strictObject`).
pub(super) fn valid(texty: Option<&Value>, vypnute: Option<&Value>) -> bool {
    let keys = &vychozi().shop_text_keys;
    let t_ok = match texty {
        None => true,
        Some(Value::Object(m)) => m.iter().all(|(k, v)| keys.contains(k) && v.as_str().is_some_and(|s| text_ok(k, s))),
        Some(_) => false,
    };
    let o_ok = match vypnute {
        None => true,
        Some(Value::Object(m)) => m.iter().all(|(k, v)| keys.contains(k) && v.is_boolean()),
        Some(_) => false,
    };
    t_ok && o_ok
}

async fn save(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let b = raw.json().unwrap_or_default();
    // `req.body?.texty as …` — jen objekt (pole / text by Medusa pustila do validátoru).
    let texty = b.get("texty").filter(|v| !v.is_null());
    let vypnute = b.get("vypnute").filter(|v| !v.is_null());
    if !valid(texty, None) {
        return super::settings::patch_error("shop_texts").into_response();
    }
    if !valid(None, vypnute) {
        return super::settings::patch_error("shop_texts_off").into_response();
    }
    let mut patch = Map::new();
    if let Some(t) = texty {
        patch.insert("shop_texts".into(), t.clone());
    }
    if let Some(v) = vypnute {
        patch.insert("shop_texts_off".into(), v.clone());
    }
    match super::settings::apply_patch(&state, &patch).await {
        Ok(Value::Object(settings)) => {
            super::events::refresh_storefront(&state.http, &json!({ "tags": ["shop-texty"], "everything": true })).await;
            Json(odpoved(&settings)).into_response()
        }
        Ok(_) => crate::error::ApiError::Other(anyhow::anyhow!("nastavení")).into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nabizi_jen_vety_se_strankou() {
        let o = odpoved(&Default::default());
        let texty = o["texty"].as_object().unwrap();
        assert_eq!(texty.len(), 111);
        assert!(texty.get("kosik.prazdny").is_none());
        assert_eq!(o["nahledy"]["pokladna.platba_uvod"], "/cz/checkout?step=payment&ukazka=1");
        for k in texty.keys() {
            let stranka = o["nahledy"][k].as_str().expect(k);
            assert!(o["nahledy_nazvy"][stranka].is_string() && o["meta"][k]["label"].is_string() && o["vychozi"][k].is_string(), "{k}");
        }
    }
}
