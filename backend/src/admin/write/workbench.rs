//! Vlastní zápisy obrazovek „Produkty+“ (`backend/src/api/admin/workbench/**`).
//!
//! - `POST /admin/workbench/products/:id/flags` — přepínače výrobku v `metadata`
//!   (`PatchFlagsSchema`): přečíst, sloučit, zapsat přímo do modulu (bez `product.updated`),
//!   u `no_promo` / `gift_voucher` / `clearance` srovnat `discountable`, obnovit obchod
//!   (cesty katalogu) a vrátit `{id, metadata}` — `metadata` jak se poslala do modulu
//!   (prázdné texty v ní zůstanou, v databázi je `mergeMetadata` smaže).
//!   `price_on_request: true` (zakládá profil zakázkové výroby) → Medusa.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{
    discountable, events,
    products::{merge_metadata, raw},
    wdb,
};
use crate::{error::ApiError, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/products/{id}/flags", post(flags))
}

/// Klíče `PatchFlagsSchema` v pořadí schématu (výstup zodu je v tomto pořadí).
const FLAG_KEYS: &[&str] = &[
    "clearance", "cod_allowed", "fragile", "packaging_price", "archived", "is_personalized", "backorder_note", "dimensions",
    "clearance_damage", "made_to_order_prompt", "detail_images", "seo_image", "frost_resistant", "no_promo", "price_on_request",
    "gift_voucher", "shipping_class",
];

/// JS `trim()`.
fn trim(s: &str) -> String {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}').to_string()
}

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Ověří a převede tělo jako zod (`trim`, meze); `None` = chyba validace (→ Medusa s přesnou hláškou).
fn parse_flags(body: &Map<String, Value>) -> Option<Map<String, Value>> {
    let mut out = Map::new();
    for k in FLAG_KEYS {
        let Some(v) = body.get(*k) else { continue };
        let ok = match *k {
            "clearance" | "cod_allowed" | "fragile" | "archived" | "is_personalized" | "frost_resistant" | "no_promo" | "price_on_request"
            | "gift_voucher" => v.is_boolean(),
            "packaging_price" => v.is_null() || v.as_f64().is_some_and(|n| n >= 0.0),
            "backorder_note" | "dimensions" | "clearance_damage" | "made_to_order_prompt" => {
                let max = match *k {
                    "backorder_note" => 300,
                    "dimensions" => 200,
                    _ => 2000,
                };
                match v {
                    Value::Null => true,
                    Value::String(s) => {
                        let t = trim(s);
                        if js_len(&t) > max {
                            return None;
                        }
                        out.insert((*k).into(), Value::String(t));
                        continue;
                    }
                    _ => false,
                }
            }
            "detail_images" => match v {
                Value::Null => true,
                Value::Array(a) if a.len() <= 12 => {
                    let mut t = Vec::new();
                    for x in a {
                        let s = trim(x.as_str()?);
                        if s.is_empty() || js_len(&s) > 1000 {
                            return None;
                        }
                        t.push(Value::String(s));
                    }
                    out.insert((*k).into(), Value::Array(t));
                    continue;
                }
                _ => false,
            },
            "seo_image" => match v {
                Value::Null => true,
                Value::String(s) => {
                    let t = trim(s);
                    if t.is_empty() || js_len(&t) > 1000 {
                        return None;
                    }
                    out.insert((*k).into(), Value::String(t));
                    continue;
                }
                _ => false,
            },
            "shipping_class" => matches!(v.as_str(), Some("male" | "velke" | "poukaz")),
            _ => false,
        };
        if !ok {
            return None;
        }
        out.insert((*k).into(), v.clone());
    }
    // `.refine(... > 0)` — prázdná změna je chyba (ta už se počítá po vyřazení neznámých klíčů).
    (!out.is_empty()).then_some(out)
}

async fn flags(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = raw.json().unwrap_or_default();
    let Some(parsed) = parse_flags(&body) else {
        // `issues[0].message`: vlastní texty schématu, jinak obecná hláška.
        let bad_class = body.get("shipping_class").is_some_and(|v| !matches!(v.as_str(), Some("male" | "velke" | "poukaz")));
        let empty = FLAG_KEYS.iter().all(|k| !body.contains_key(*k));
        let m = if empty {
            "Neposlali jste žádnou změnu."
        } else if bad_class {
            "Velikost zásilky musí být Malé, Velké, nebo Poukaz."
        } else {
            "Neplatná změna."
        };
        return ApiError::Invalid(m.into()).into_response();
    };
    let price_on_request = parsed.get("price_on_request") == Some(&Value::Bool(true));
    let r: Result<Option<Value>, ApiError> = async {
        let mut tx = state.db.begin().await?;
        let Some(product) = wdb::get(&mut tx, "product", &id).await?.filter(|p| p.get("deleted_at").is_none_or(Value::is_null)) else {
            return Ok(None);
        };
        let mut metadata = product.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
        for (k, v) in &parsed {
            metadata.insert(k.clone(), v.clone());
        }
        // Cena po domluvě = vždy zakázka: profil zakázkové výroby (výchozí hodnoty,
        // existující se jen zapne) a zrcadlo `metadata.made_to_order`.
        if price_on_request {
            let profiles = wdb::rows(&mut tx, "select * from product_production_profile where product_id = $1[1] and deleted_at is null order by id", &[id.clone()]).await?;
            match profiles.first() {
                Some(p) => {
                    if p.get("enabled") != Some(&Value::Bool(true)) {
                        let mut ch = wdb::Obj::new();
                        ch.insert("enabled".into(), json!(true));
                        wdb::update(&mut tx, "product_production_profile", p, &ch).await?;
                    }
                }
                None => {
                    let mut row = wdb::Obj::new();
                    row.insert("id".into(), json!(crate::ids::ulid()));
                    row.insert("product_id".into(), json!(id));
                    row.insert("enabled".into(), json!(true));
                    row.insert("specification_required".into(), json!(true));
                    row.insert("specification_prompt".into(), Value::Null);
                    row.insert("production_time_min_days".into(), json!(14));
                    row.insert("production_time_max_days".into(), json!(42));
                    row.insert("default_deposit_percentage".into(), json!(25));
                    row.insert("contact_customer_after_order".into(), json!(true));
                    row.insert("allow_final_price_adjustment".into(), json!(true));
                    row.insert("allow_full_prepayment".into(), json!(true));
                    wdb::insert(&mut tx, "product_production_profile", &row).await?;
                }
            }
            metadata.insert("made_to_order".into(), json!(true));
        }
        // `updateProducts(id, {metadata})` → `deepUpdate` (mergeMetadata s uloženým).
        let mut ch = wdb::Obj::new();
        ch.insert("metadata".into(), merge_metadata(product.get("metadata"), &metadata));
        wdb::update(&mut tx, "product", &product, &ch).await?;
        tx.commit().await?;
        Ok(Some(Value::Object(metadata)))
    }
    .await;
    let metadata = match r {
        Ok(Some(m)) => m,
        Ok(None) => return ApiError::NotFound("Produkt nebyl nalezen.".into()).into_response(),
        Err(e) => return e.into_response(),
    };
    if ["no_promo", "gift_voucher", "clearance"].iter().any(|k| parsed.contains_key(*k)) {
        if let Err(e) = discountable::apply(&state.db, std::slice::from_ref(&id)).await {
            tracing::warn!("[discountable] Přepočet po změně příznaků se nepodařil: {e:#}");
        }
    }
    events::refresh_storefront(&state.http, &json!({ "paths": events::CESTY_KATALOGU })).await;
    Json(json!({ "id": id, "metadata": metadata })).into_response()
}
