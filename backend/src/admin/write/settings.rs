//! `POST /admin/merchant-settings` — `setMerchantSettings` (`lib/merchant-settings.ts`).
//!
//! Záplata se ověří schématem každého klíče (stejným jako čtení, `merchant_settings::read_value`),
//! sloučí s platným nastavením (`email_texts` po šablonách: prázdná šablona zmizí) a zapíše
//! do `store.metadata.merchant_settings` nejstaršího obchodu (`updateStoresWorkflow`).
//! Odpověď `{settings}`.
//!
//! Právní údaje (`legal_facts`): kontrola každého údaje (délka, e-mail, odkaz), sloučení,
//! razítko `legal_facts_updated_at` při skutečné změně a obnova obchodu se štítky.
//! Texty obchodu (`shop_texts`, `shop_texts_off`, routa `/admin/texty`) mají povinné značky
//! a výchozí znění — ty zatím vyřídí Medusa. Neplatná záplata → Medusa (přesná chyba se seznamem klíčů).

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, wdb};
use crate::{
    admin::merchant_settings::{defaults, parse, read_value},
    provoz::legal_facts,
    error::ApiError,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-settings", post(save))
}

/// `SERVER_OWNED_KEYS` — razítka zapisuje jen server, záplata s nimi je chyba.
const SERVER_OWNED: &[&str] = &["legal_facts_updated_at", "shop_texts_updated_at"];

/// Chyba `applyMerchantSettingsPatch` (neznámý klíč / neplatná hodnota).
pub(super) fn patch_error(key: &str) -> ApiError {
    let keys: Vec<String> = defaults().keys().cloned().collect();
    ApiError::Invalid(format!("Invalid merchant settings patch — {key}: Invalid value. Allowed keys: {}.", keys.join(", ")))
}

/// `LEGAL_FACT_META`: nejvyšší délka a tvar (e-mail / odkaz) každého údaje.
const LEGAL_META: &[(&str, usize, &str)] = &[
    ("seller.name", 120, ""), ("seller.address", 200, ""), ("seller.register", 120, ""), ("seller.ico", 20, ""),
    ("seller.email", 120, "email"), ("seller.phone", 40, ""), ("seller.web", 120, ""), ("seller.webUrl", 200, "url"),
    ("bank.account", 200, ""), ("vat.status", 200, ""), ("delivery.dispatchTime", 400, ""), ("withdrawal.returnCostEstimate", 200, ""),
    ("mto.deposit", 60, ""), ("course.cancellation", 2000, ""), ("course.minAge", 120, ""), ("course.pickupDeadline", 150, ""),
    ("course.organizerCancellation", 400, ""), ("course.payment", 600, ""), ("course.children", 600, ""), ("course.products", 400, ""),
    ("course.photos", 400, ""), ("voucher.validity", 100, ""), ("voucher.remainder", 400, ""), ("privacy.newsletterTool", 300, ""),
    ("privacy.hosting", 800, ""), ("privacy.analyticsTransfer", 600, ""),
];

/// JS `trim()`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `legalFactsWriteSchema` (strict, `trim`, `legalFactProblem`) → oříznuté texty, jinak `None`.
fn legal_facts_patch(v: &Value) -> Option<Map<String, Value>> {
    let email = regex::Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]+$").ok()?;
    let url = regex::Regex::new(r"(?i)^https?://[^\s/]+\.[^\s]+$").ok()?;
    let mut out = Map::new();
    for (k, x) in v.as_object()? {
        let (_, max, format) = LEGAL_META.iter().find(|(n, _, _)| n == k)?;
        let t = js_trim(x.as_str()?).to_string();
        if t.encode_utf16().count() > *max {
            return None;
        }
        if !t.is_empty() && ((*format == "email" && !email.is_match(&t)) || (*format == "url" && !url.is_match(&t))) {
            return None;
        }
        out.insert(k.clone(), Value::String(t));
    }
    Some(out)
}

async fn save(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let patch = raw.json().unwrap_or_default();
    let known = defaults();
    let bad = patch.iter().find(|(k, v)| {
        !(known.contains_key(*k)
            && !SERVER_OWNED.contains(&k.as_str())
            && match k.as_str() {
                "legal_facts" => legal_facts_patch(v).is_some(),
                "shop_texts" => super::texty::valid(Some(v), None),
                "shop_texts_off" => super::texty::valid(None, Some(v)),
                _ => read_value(k, v).is_some(),
            })
    });
    if let Some((k, _)) = bad {
        return patch_error(k).into_response();
    }
    let r: Result<Value, ApiError> = apply_patch(&state, &patch).await;
    match r {
        Ok(settings) => {
            // Právní údaje jsou v patičce, pokladně i podmínkách — obchod si je obnoví hned.
            if patch.contains_key("legal_facts") || patch.contains_key("shop_texts") || patch.contains_key("shop_texts_off") {
                super::events::refresh_storefront(&state.http, &json!({ "tags": ["legal-facts", "shop-texty"], "everything": true })).await;
            }
            Json(json!({ "settings": settings })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

/// `setMerchantSettings(patch)` nad ověřenou záplatou: sloučí právní údaje, texty e-mailů
/// a texty obchodu (`shop_texts` / `shop_texts_off`, razítko `shop_texts_updated_at` při
/// skutečné změně) a zapíše do nejstaršího obchodu. Vrací nové nastavení.
pub(crate) async fn apply_patch(state: &AppState, patch: &Map<String, Value>) -> Result<Value, ApiError> {
    {
        let mut tx = state.db.begin().await?;
        let stores: Vec<wdb::Obj> = sqlx::query("select * from store where deleted_at is null order by created_at asc limit 1")
            .fetch_all(&mut *tx)
            .await?
            .iter()
            .map(crate::db::row_json)
            .collect();
        let Some(store) = stores.into_iter().next() else {
            return Err(ApiError::NotFound("No store found — merchant settings are stored on the store record.".into()));
        };
        let current = parse(store.get("metadata").and_then(|m| m.get("merchant_settings")));
        let mut next = current.clone();
        for (k, v) in patch {
            next.insert(k.clone(), v.clone());
        }
        if let Some(sent) = patch.get("legal_facts").and_then(legal_facts_patch) {
            // Jen poslané údaje (`pickStoredLegalFacts` = `ocistiFakt`), ostatní zůstávají.
            let mut merged = current.get("legal_facts").and_then(Value::as_object).cloned().unwrap_or_default();
            if let Some(Value::Object(picked)) = read_value("legal_facts", &Value::Object(sent)) {
                for (k, v) in picked {
                    merged.insert(k, v);
                }
            }
            let merged = Value::Object(merged);
            if legal_facts::resolve(current.get("legal_facts")) != legal_facts::resolve(Some(&merged)) {
                next.insert("legal_facts_updated_at".into(), json!(crate::db::iso(chrono::Utc::now())));
            }
            next.insert("legal_facts".into(), merged);
        }
        if let Some(Value::Object(sent)) = patch.get("email_texts") {
            let mut merged = current.get("email_texts").and_then(Value::as_object).cloned().unwrap_or_default();
            for (template, fields) in sent {
                let kept: Map<String, Value> = fields
                    .as_object()
                    .map(|f| f.iter().filter(|(_, v)| v.as_str().is_some_and(|s| !s.trim().is_empty())).map(|(k, v)| (k.clone(), v.clone())).collect())
                    .unwrap_or_default();
                if kept.is_empty() {
                    merged.remove(template);
                } else {
                    merged.insert(template.clone(), Value::Object(kept));
                }
            }
            next.insert("email_texts".into(), Value::Object(merged));
        }
        // Texty obchodu: jen poslané klíče, ostatní zůstávají; razítko při skutečné změně.
        let mut texts_changed = false;
        for (key, resolve) in [("shop_texts", true), ("shop_texts_off", false)] {
            let Some(sent) = patch.get(key).and_then(|v| read_value(key, v)) else { continue };
            let mut merged = current.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
            if let Value::Object(picked) = sent {
                for (k, v) in picked {
                    merged.insert(k, v);
                }
            }
            let merged = Value::Object(merged);
            let differs = if resolve {
                crate::store::texty::resolve_visible(current.get(key), None) != crate::store::texty::resolve_visible(Some(&merged), None)
            } else {
                let on = |m: Option<&Value>| -> Vec<String> {
                    m.and_then(Value::as_object).map(|o| o.iter().filter(|(_, v)| v == &&Value::Bool(true)).map(|(k, _)| k.clone()).collect::<Vec<_>>()).unwrap_or_default()
                };
                let (mut a, mut b) = (on(current.get(key)), on(Some(&merged)));
                a.sort();
                b.sort();
                a != b
            };
            texts_changed |= differs;
            next.insert(key.into(), merged);
        }
        if texts_changed {
            next.insert("shop_texts_updated_at".into(), json!(crate::db::iso(chrono::Utc::now())));
        }
        let mut metadata = store.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
        metadata.insert("merchant_settings".into(), Value::Object(next.clone()));
        let mut ch = wdb::Obj::new();
        ch.insert("metadata".into(), Value::Object(metadata));
        // `updateStoresWorkflow` zapíše vždy (i beze změny) → `updated_at`.
        wdb::force_update(&mut tx, "store", wdb::s(&store, "id").unwrap_or(""), &ch).await?;
        tx.commit().await?;
        Ok(Value::Object(next))
    }
}
