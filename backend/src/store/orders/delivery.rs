//! `POST /store/orders/:id/delivery` — změna doručení v úpravě objednávky přes podepsaný
//! token (`backend/src/api/store/orders/[id]/delivery/route.ts`):
//!
//! - `balikovna`: nová výdejna z widgetu → `metadata.balikovna_point_*` + doručovací adresa
//!   odvozená na výdejnu (`balikovnaShippingAddress`),
//! - `address` (i bez `kind`): nová adresa pro poštu domů; země zůstává.
//!
//! Dopravu nemění, jen cíl. Brána = `editabilityMode` (dokud není expedice). Majitelce
//! zvonek (bez e-mailu).
//!
//! Pasti (jako Medusa):
//! - `updateOrders({shipping_address})` založí **nový** řádek `order_address` (starý zůstane
//!   viset) a objednávka na něj ukáže,
//! - metadata se slučují a `""` klíč maže (`balikovna_point_subtype: ""` = neznámý typ),
//! - typ výdejny bez `subtype` z widgetu se dohledá přes veřejné API widgetu ČP
//!   (`B` + PSČ, v testech mock), nedostupné = neznámý,
//! - klíč zvonku nese čas (`delivery-change:<id>:<ms>`) → každá změna = nový zvonek.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::access::verify_order_token;
use crate::{
    error::{ApiError, ApiResult},
    provoz::{self, notify},
    AppState,
};

type Obj = Map<String, Value>;

const BAD_LINK: &str = "Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo se nám ozvěte.";
const DOBIRKA_BOX_MESSAGE: &str = "Do boxu nejde poslat zásilku na dobírku — v boxu se dobírka platí jen předem kartou online. Vyberte prosím výdejnu na poště nebo u partnera, nebo zaplaťte kartou.";
const POINT_API: &str = "https://b2c.cpost.cz/locations/api/points";

/// `str()` z routy: řetězec oříznutý, cokoli jiného prázdné.
fn st(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).map(|x| x.trim().to_string()).unwrap_or_default()
}

/// `str()` z `lib/balikovna-point.ts`: i čísla jako text.
fn st_any(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(x)) => x.trim().to_string(),
        Some(other) => crate::body::js_string(other).trim().to_string(),
    }
}

fn is_box(subtype: &str) -> bool {
    let t = subtype.trim().to_ascii_lowercase();
    t == "box" || t == "bbox"
}

/// `balikovnaPointIdFrom`: uložené id `B…`, jinak `B` + PSČ.
fn point_id_from(meta: &Obj) -> Option<String> {
    let id = st_any(meta.get("balikovna_point_id"));
    if id.len() > 1 && (id.starts_with('B') || id.starts_with('b')) && id[1..].chars().all(|c| c.is_ascii_digit()) {
        return Some(id.to_uppercase());
    }
    let zip: String = st_any(meta.get("balikovna_point_zip")).chars().filter(|c| !c.is_whitespace()).collect();
    (zip.len() == 5 && zip.chars().all(|c| c.is_ascii_digit())).then(|| format!("B{zip}"))
}

/// `resolveBalikovnaPointSubtype` (uložený typ, jinak API widgetu; chyba = neznámý).
async fn resolve_subtype(http: &reqwest::Client, meta: &Obj) -> Option<String> {
    let stored = st_any(meta.get("balikovna_point_subtype"));
    if !stored.is_empty() {
        return Some(stored.to_uppercase());
    }
    let id = point_id_from(meta)?;
    let url = crate::checkout::confirmation::ext_url(&format!("{POINT_API}/{id}"));
    let r = http.get(url).timeout(std::time::Duration::from_millis(4000)).send().await.ok()?;
    if !r.status().is_success() {
        return None;
    }
    let body: Value = r.json().await.ok()?;
    let t = st_any(body.get("subtype"));
    (!t.is_empty()).then(|| t.to_uppercase())
}

pub async fn post(State(state): State<Arc<AppState>>, Path(id): Path<String>, body: axum::body::Bytes) -> Response {
    match run(&state, &id, &body).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn run(state: &AppState, id: &str, raw: &[u8]) -> ApiResult<Value> {
    let body: Obj = serde_json::from_slice::<Value>(raw).ok().and_then(|v| v.as_object().cloned()).unwrap_or_default();
    if !verify_order_token(&state.cfg, id, body.get("token").and_then(Value::as_str)) {
        return Err(ApiError::Unauthorized(BAD_LINK.into()));
    }
    let fields = [
        "id", "display_id", "metadata", "shipping_address.*", "billing_address.*", "shipping_methods.name", "shipping_methods.data",
        "fulfillments.id", "fulfillments.canceled_at", "payment_collections.payments.provider_id", "payment_collections.payments.canceled_at",
    ];
    let Some(order) = crate::checkout::graph::order(&state.db, id, &fields).await.map_err(ApiError::Other)? else {
        return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
    };
    let order = Value::Object(order);
    let (mode, reason) = super::edit::mode_of(&state.db, &order).await?;
    if mode == "none" {
        return Err(ApiError::NotAllowed(
            reason.unwrap_or("Objednávku už nejde upravit — je připravená k odeslání. Ozvěte se nám prosím.").into(),
        ));
    }
    let is_balikovna = order.get("shipping_methods").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object).any(crate::checkout::project::is_balikovna_pickup);
    let home = order.get("shipping_address").and_then(Value::as_object).cloned().unwrap_or_default();
    let metadata = order.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
    let hs = |k: &str| home.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let kind = body.get("kind").and_then(Value::as_str);
    let kind_out = body.get("kind").cloned().filter(|v| !v.is_null()).unwrap_or(json!("address"));

    let (address, meta_update, summary): (Vec<(&str, String)>, Option<Obj>, String) = if kind == Some("balikovna") {
        if !is_balikovna {
            return Err(ApiError::Invalid("Tahle objednávka nejde na výdejnu Balíkovny.".into()));
        }
        let point = body.get("point").and_then(Value::as_object).cloned().unwrap_or_default();
        let zip = st(point.get("zip"));
        let name = st(point.get("name"));
        if zip.is_empty() || name.is_empty() {
            return Err(ApiError::Invalid("Vyberte prosím výdejní místo.".into()));
        }
        let point_address = st(point.get("address"));
        let point_id = st(point.get("id"));
        let mut subtype = st(point.get("subtype")).to_uppercase();
        if subtype.is_empty() {
            let mut lookup = Obj::new();
            lookup.insert("balikovna_point_id".into(), json!(point_id));
            lookup.insert("balikovna_point_zip".into(), json!(zip));
            subtype = resolve_subtype(&state.http, &lookup).await.unwrap_or_default();
        }
        let pays_by_dobirka = order
            .get("payment_collections")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .flat_map(|c| c.get("payments").and_then(Value::as_array).cloned().unwrap_or_default())
            .any(|p| p.get("provider_id").and_then(Value::as_str) == Some(crate::checkout::providers::DOBIRKA) && p.get("canceled_at").is_none_or(Value::is_null));
        if pays_by_dobirka && is_box(&subtype) {
            return Err(ApiError::NotAllowed(DOBIRKA_BOX_MESSAGE.into()));
        }
        let country = Some(hs("country_code")).filter(|c| !c.is_empty()).unwrap_or_else(|| "cz".into());
        let address = vec![
            ("first_name", hs("first_name")),
            ("last_name", hs("last_name")),
            ("phone", hs("phone")),
            ("company", String::new()),
            ("address_1", "Balíkovna".to_string()),
            ("address_2", [name.as_str(), point_address.as_str()].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", ")),
            ("city", name.clone()),
            ("postal_code", zip.clone()),
            ("country_code", country),
        ];
        let mut m = metadata.clone();
        let old_id = st_any(metadata.get("balikovna_point_id"));
        m.insert("balikovna_point_id".into(), json!(if !point_id.is_empty() { point_id } else { old_id }));
        m.insert("balikovna_point_zip".into(), json!(zip));
        m.insert("balikovna_point_name".into(), json!(name));
        m.insert("balikovna_point_address".into(), json!(point_address));
        m.insert("balikovna_point_subtype".into(), json!(subtype));
        m.insert("pickup_address_applied".into(), json!(true));
        (address, Some(m), format!("Nová výdejna Balíkovny: {name} (PSČ {zip})."))
    } else {
        if is_balikovna {
            return Err(ApiError::Invalid("Tahle objednávka míří na výdejnu — změňte výdejní místo, ne adresu.".into()));
        }
        let a = body.get("address").and_then(Value::as_object).cloned().unwrap_or_default();
        let (first_name, last_name, address_1, city, postal_code) = (st(a.get("first_name")), st(a.get("last_name")), st(a.get("address_1")), st(a.get("city")), st(a.get("postal_code")));
        if first_name.is_empty() || last_name.is_empty() || address_1.is_empty() || city.is_empty() || postal_code.is_empty() {
            return Err(ApiError::Invalid("Vyplňte prosím jméno, adresu, město a PSČ.".into()));
        }
        // `home.company ?? ""`, `home.country_code || a.country_code || "cz"`, `a.phone || home.phone || ""`.
        let company = home.get("company").and_then(Value::as_str).unwrap_or("").to_string();
        let country = [hs("country_code"), st(a.get("country_code"))].into_iter().find(|c| !c.is_empty()).unwrap_or_else(|| "cz".into());
        let phone = [st(a.get("phone")), hs("phone")].into_iter().find(|c| !c.is_empty()).unwrap_or_default();
        let summary = format!("Nová doručovací adresa: {address_1}, {postal_code} {city}.");
        let address = vec![
            ("first_name", first_name),
            ("last_name", last_name),
            ("company", company),
            ("address_1", address_1),
            ("address_2", st(a.get("address_2"))),
            ("city", city),
            ("postal_code", postal_code),
            ("country_code", country),
            ("phone", phone),
        ];
        (address, None, summary)
    };

    // `updateOrders([{ id, shipping_address, metadata }])`: nový řádek adresy.
    let mut row = Obj::new();
    let addr_id = crate::ids::entity_id("ordaddr");
    row.insert("id".into(), json!(addr_id));
    for (k, v) in address {
        row.insert(k.into(), json!(v));
    }
    let mut tx = state.db.begin().await?;
    crate::checkout::dbx::insert(&mut *tx, "order_address", &row).await?;
    match meta_update {
        Some(m) => {
            let merged = crate::customers::merge_metadata(Some(&Value::Object(metadata.clone())), &Value::Object(m));
            sqlx::query(r#"update "order" set shipping_address_id = $2, metadata = $3, updated_at = now() where id = $1"#).bind(id).bind(&addr_id).bind(merged).execute(&mut *tx).await?;
        }
        None => {
            sqlx::query(r#"update "order" set shipping_address_id = $2, updated_at = now() where id = $1"#).bind(id).bind(&addr_id).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;

    // Zvonek majitelce (best-effort).
    let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let display = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    let n = notify::MerchantNotification {
        key: format!("delivery-change:{id}:{}", chrono::Utc::now().timestamp_millis()),
        title: format!("Objednávka #{display}: změna doručení"),
        description: Some(format!("{summary} Zkontrolujte prosím před odesláním / vytvořením štítku.")),
        audience: Some(notify::Audience::Owner),
        email: false,
        ..Default::default()
    };
    if let Err(e) = notify::notify_merchant(&ctx, &n).await {
        tracing::warn!("[doručení] zvonek: {e:#}");
    }
    Ok(json!({ "ok": true, "kind": kind_out }))
}
