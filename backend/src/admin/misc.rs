//! Drobné vlastní routy adminu, které dřív vyřizovala jen Medusa (`backend/src/api/admin/**`):
//!
//! - `GET /admin/storefront-bridge` — podepsaný odkaz „Otevřít web jako správce“,
//! (`/admin/search` a `/admin/inventory-alerts` jsou v `order_reads.rs`, díl „fwd-orders2“.)
//! - `GET /admin/workbench/stahnout` — fotka z úložiště obchodu jako příloha,
//! - `POST /admin/workbench/zkusebni-emaily` — zkušební provozní e-maily,
//! - `POST /admin/workbench/vyprodej-preview` — náhled výprodeje (nic nezapisuje),
//! - `POST /admin/merchant-catalog/seasonal-selections/:id/discount` — sleva k sezónní akci.

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Path, Request, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use base64::Engine;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use sqlx::Row;

use crate::{
    auth::context::AuthContext,
    db::row_json,
    error::{ApiError, ApiResult},
    provoz::{
        notify::{notify_merchant, Audience, EmailOutcome, MerchantNotification},
        Ctx,
    },
    store::catalog::query_pairs,
    AppState,
};

/// Tělo jako JSON objekt (prázdné = `{}`), jinak `None`.
async fn body_of(req: Request) -> Option<Map<String, Value>> {
    let bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024).await.ok()?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Some(Map::new());
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(m)) => Some(m),
        _ => None,
    }
}

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

fn msg(status: StatusCode, m: &str) -> Response {
    (status, Json(json!({ "message": m }))).into_response()
}

// ── most na web (`lib/admin-bridge-token.ts`) ───────────────────────────────────

const ADMIN_BRIDGE_TTL_SECONDS: i64 = 7 * 24 * 60 * 60;

fn b64url(b: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

/// `signAdminBridgeToken({email, exp}, secret)`.
pub fn sign_admin_bridge(email: &str, exp: i64, secret: &str) -> String {
    let payload = b64url(json!({ "email": email, "exp": exp }).to_string().as_bytes());
    let mut m = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere libovolný klíč");
    m.update(payload.as_bytes());
    format!("{payload}.{}", b64url(&m.finalize().into_bytes()))
}

/// `encodeURIComponent` (nechává `A-Z a-z 0-9 - _ . ! ~ * ' ( )`).
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub async fn storefront_bridge(State(state): State<Arc<AppState>>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let actor = ctx.as_ref().map(|c| c.actor_id().to_string()).unwrap_or_default();
    if actor.is_empty() {
        return msg(StatusCode::UNAUTHORIZED, "Unauthorized");
    }
    let Some(secret) = std::env::var("ADMIN_BRIDGE_SECRET").ok().filter(|s| !s.is_empty()) else {
        return msg(
            StatusCode::SERVICE_UNAVAILABLE,
            "Propojení s webem není nastavené — chybí ADMIN_BRIDGE_SECRET. Doplňte ho na backendu i ve storefrontu (stejnou hodnotu).",
        );
    };
    let origin = state.cfg.storefront_public_url.clone().unwrap_or_default();
    if origin.is_empty() {
        return msg(StatusCode::SERVICE_UNAVAILABLE, "Propojení s webem není nastavené — chybí STOREFRONT_PUBLIC_URL na backendu.");
    }
    let requested = query_pairs(&req).into_iter().find(|(k, _)| k == "path").map(|(_, v)| v).unwrap_or_else(|| "/".into());
    let path = if requested.starts_with('/') && !requested.starts_with("//") { requested } else { "/".into() };
    let email: String = sqlx::query_scalar("select email from \"user\" where id = $1 and deleted_at is null")
        .bind(&actor)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let exp = Utc::now().timestamp() + ADMIN_BRIDGE_TTL_SECONDS;
    let token = sign_admin_bridge(&email, exp, &secret);
    let url = format!("{origin}/api/admin-bridge?token={}&redirect={}", encode_uri_component(&token), encode_uri_component(&path));
    let mut res = Json(json!({ "url": url, "expires_in": ADMIN_BRIDGE_TTL_SECONDS })).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, "no-store".parse().expect("hlavička"));
    res
}

// ── stažení fotky (`api/admin/workbench/stahnout`) ──────────────────────────────

fn host_of(u: &str) -> Option<String> {
    let url = url::Url::parse(u).ok()?;
    let host = url.host_str()?.to_string();
    Some(match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host,
    })
}

/// Písmeno bez diakritiky (NFD + zahodit kombinující znaky) pro latinku.
fn strip_accent(c: char) -> char {
    const FROM: &str = "ÀÁÂÃÄÅàáâãäåĀāĂăĄąÇçĆćĈĉĊċČčĎďĐđÈÉÊËèéêëĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥÌÍÎÏìíîïĨĩĪīĬĭĮįİĴĵĶķĹĺĻļĽľÑñŃńŅņŇňÒÓÔÕÖòóôõöŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšŢţŤťÙÚÛÜùúûüŨũŪūŬŭŮůŰűŲųŴŵÝýÿŶŷŸŹźŻżŽž";
    const TO: &str = "AAAAAAaaaaaaAaAaAaCcCcCcCcCcDdĐđEEEEeeeeEeEeEeEeEeGgGgGgGgHhIIIIiiiiIiIiIiIiIJjKkLlLlLlNnNnNnNnOOOOOoooooOoOoOoRrRrRrSsSsSsSsTtTtUUUUuuuuUuUuUuUuUuUuWwYyyYyYZzZzZz";
    match FROM.chars().position(|x| x == c) {
        Some(i) => TO.chars().nth(i).unwrap_or(c),
        None => c,
    }
}

/// `nazevSouboru` — bez diakritiky, malými, `-` místo jiných znaků, nejvýš 80.
fn nazev_souboru(text: &str) -> String {
    let plain: String = text.chars().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).map(strip_accent).collect::<String>().to_lowercase();
    let mut out = String::new();
    let mut dash = false;
    for c in plain.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !dash {
            out.push('-');
            dash = true;
        }
    }
    let t = out.trim_matches('-');
    let t: String = t.chars().take(80).collect();
    if t.is_empty() { "fotka".into() } else { t }
}

pub async fn stahnout(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let q = query_pairs(&req);
    let get = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    let url = get("url").unwrap_or_default();
    let Ok(cil) = url::Url::parse(&url) else { return msg(StatusCode::BAD_REQUEST, "Neplatná adresa fotky.") };
    let mut hosty: Vec<String> = vec!["media.familyofmove.cz".into()];
    for k in ["R2_PUBLIC_URL", "MINIO_PUBLIC_URL", "MEDUSA_BACKEND_URL", "BACKEND_URL"] {
        if let Some(h) = std::env::var(k).ok().and_then(|v| host_of(&v)) {
            hosty.push(h);
        }
    }
    if let Some(h) = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()) {
        hosty.push(h.to_string());
    }
    let cil_host = host_of(cil.as_str()).unwrap_or_default();
    if !matches!(cil.scheme(), "http" | "https") || !hosty.contains(&cil_host) {
        return msg(StatusCode::BAD_REQUEST, "Stáhnout jde jen fotku z úložiště obchodu.");
    }
    // `toFetchableUrl`: soukromý soubor obchodu → podepsaný odkaz (5 min).
    let mut fetchable = Value::String(cil.to_string());
    crate::store::private_files::sign_value(&mut fetchable, 5 * 60);
    let fetchable = fetchable.as_str().unwrap_or("").to_string();
    let Ok(odpoved) = state.http.get(&fetchable).send().await else { return msg(StatusCode::BAD_GATEWAY, "Fotku se nepodařilo načíst z úložiště.") };
    if !odpoved.status().is_success() {
        return msg(StatusCode::BAD_GATEWAY, "Fotku se nepodařilo načíst z úložiště.");
    }
    let typ = odpoved.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").split(';').next().unwrap_or("").trim().to_string();
    if !typ.starts_with("image/") {
        return msg(StatusCode::BAD_REQUEST, "Na té adrese není obrázek.");
    }
    let pripona = match typ.as_str() {
        "image/jpeg" => "jpg".to_string(),
        "image/png" => "png".into(),
        "image/webp" => "webp".into(),
        "image/gif" => "gif".into(),
        "image/avif" => "avif".into(),
        _ => cil.path().rsplit('.').next().unwrap_or("jpg").to_lowercase().chars().take(5).collect(),
    };
    let nazev = format!("{}.{pripona}", nazev_souboru(&get("nazev").unwrap_or_else(|| "fotka".into())));
    let Ok(data) = odpoved.bytes().await else { return msg(StatusCode::BAD_GATEWAY, "Fotku se nepodařilo načíst z úložiště.") };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, typ)
        .header(header::CONTENT_LENGTH, data.len().to_string())
        .header(header::CONTENT_DISPOSITION, format!("attachment; filename=\"{nazev}\""))
        .header(header::CACHE_CONTROL, "private, no-store")
        .body(Body::from(data))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// `date.toLocaleString("cs-CZ", {timeZone: "Europe/Prague"})` → `7. 12. 2026 2:05:09`.
fn cs_locale_string(t: DateTime<Utc>) -> String {
    use chrono::Timelike;
    let p = crate::jobs::cas::prague(t);
    format!("{} {}:{:02}:{:02}", crate::jobs::cas::cs_date(p), p.hour(), p.minute(), p.second())
}

// ── zkušební e-maily (`lib/zkusebni-emaily.ts`) ─────────────────────────────────

fn outcome_name(o: &EmailOutcome) -> &'static str {
    match o {
        EmailOutcome::Sent => "sent",
        EmailOutcome::Queued => "queued",
        EmailOutcome::NotRequested => "not-requested",
        EmailOutcome::NoRecipient => "no-recipient",
    }
}

async fn stav_doruceni(state: &AppState, klic: &str) -> (Value, Value) {
    let r = sqlx::query("select status::text as status, external_id from notification where idempotency_key = $1 order by created_at limit 1")
        .bind(format!("{klic}:email"))
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten();
    match r {
        Some(r) => (json!(r.get::<Option<String>, _>("status")), json!(r.get::<Option<String>, _>("external_id"))),
        None => (Value::Null, Value::Null),
    }
}

pub async fn zkusebni_emaily(State(state): State<Arc<AppState>>) -> Response {
    let c = ctx(&state);
    let now = Utc::now();
    let stamp = crate::db::iso(now).replace([':', '.'], "-");
    let kdy = cs_locale_string(now);
    let (dev, owner) = crate::provoz::settings::notification_addresses(&state.db, &c.env).await;
    let klic_obchod = format!("test-provoz-owner:{stamp}");
    let obchod = notify_merchant(
        &c,
        &MerchantNotification {
            key: klic_obchod.clone(),
            title: "Zkušební zpráva — e-maily obchodu fungují".into(),
            description: Some(format!("Dobrý den, tohle je jen zkouška: ověřujeme, že vám provozní zprávy z obchodu (nová objednávka, zakázka, doplatek, souhrny) dorazí na tuhle adresu. Nic se nestalo a nic nemusíte dělat. Odesláno {kdy}.")),
            audience: Some(Audience::Owner),
            email: true,
            ..Default::default()
        },
    )
    .await;
    let klic_vyvojar = format!("test-provoz-dev:{stamp}");
    let vyvojar = notify_merchant(
        &c,
        &MerchantNotification {
            key: klic_vyvojar.clone(),
            title: "Zkušební zpráva — vývojářská hlídka".into(),
            description: Some(format!("Kontrola routingu: tahle zpráva míří na vývojářskou adresu (nezdařené e-maily, chyby dopravce, technický souhrn). Odesláno {kdy}.")),
            audience: Some(Audience::Dev),
            email: true,
            souhrn: true,
            ..Default::default()
        },
    )
    .await;
    let (obchod, vyvojar) = match (obchod, vyvojar) {
        (Ok(a), Ok(b)) => (a, b),
        (Err(e), _) | (_, Err(e)) => return ApiError::Other(e).into_response(),
    };
    let (so, ro) = stav_doruceni(&state, &klic_obchod).await;
    let (sv, rv) = stav_doruceni(&state, &klic_vyvojar).await;
    let adresa = |a: Option<String>| a.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    Json(json!({
        "obchod": { "adresa": adresa(owner), "odeslani": outcome_name(&obchod), "stav": so, "resend_id": ro },
        "vyvojar": { "adresa": adresa(dev), "odeslani": outcome_name(&vyvojar), "stav": sv, "resend_id": rv },
    }))
    .into_response()
}

// ── náhled výprodeje (`previewVyprodej`) ────────────────────────────────────────

fn id_list(b: &Map<String, Value>, k: &str, max: usize) -> Result<Vec<String>, String> {
    match b.get(k) {
        None => Ok(vec![]),
        Some(Value::Array(a)) if a.len() <= max => a.iter().map(|x| x.as_str().map(String::from).ok_or_else(|| format!("{k} must contain strings"))).collect(),
        Some(Value::Array(_)) => Err(format!("{k} may have at most {max} items")),
        Some(_) => Err(format!("{k} must be an array")),
    }
}

pub async fn vyprodej_preview(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = body_of(req).await;
    let Some(b) = raw else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    let stock = match b.get("type").and_then(Value::as_str) {
        Some("time") => false,
        Some("stock") => true,
        _ => return ApiError::Invalid("Invalid option: expected one of \"time\"|\"stock\"".into()).into_response(),
    };
    let parsed = (|| -> Result<_, String> {
        let ignore = match b.get("ignore_id") {
            None => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => return Err("ignore_id must be a string".into()),
        };
        Ok((id_list(&b, "collection_ids", 200)?, id_list(&b, "category_ids", 500)?, id_list(&b, "product_ids", 2000)?, ignore))
    })();
    let (collection_ids, category_ids, product_ids, ignore) = match parsed {
        Ok(p) => p,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let input = crate::jobs::vyprodej::PreviewInput { stock, collection_ids, category_ids, product_ids, ignore_id: ignore };
    match crate::jobs::vyprodej::preview(&ctx(&state), &input).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => ApiError::Other(e).into_response(),
    }
}

// ── sleva k sezónní akci (`seasonal-selections/:id/discount`) ───────────────────

fn round_money(v: f64) -> f64 {
    // `Math.round(value * 100) / 100`
    ((v * 100.0) + 0.5).floor() / 100.0
}

pub async fn seasonal_discount(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = body_of(req).await;
    let Some(b) = raw else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    if let Some(k) = b.keys().find(|k| *k != "percentage") {
        return ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{k}'")).into_response();
    }
    let Some(pct) = b.get("percentage").and_then(Value::as_f64) else { return ApiError::Invalid("percentage must be a number".into()).into_response() };
    if !(1.0..=90.0).contains(&pct) {
        return ApiError::Invalid("percentage must be between 1 and 90".into()).into_response();
    }
    match seasonal_discount_inner(&state, &id, pct).await {
        Ok((status, v)) => (status, Json(v)).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn seasonal_discount_inner(state: &Arc<AppState>, id: &str, pct: f64) -> ApiResult<(StatusCode, Value)> {
    let pool = &state.db;
    let Some(sel) = sqlx::query("select id, title, starts_at, ends_at, linked_price_list_id from seasonal_selection where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else {
        return Err(ApiError::NotFound("Akce nebyla nalezena.".into()));
    };
    let sel = row_json(&sel);
    let product_ids: Vec<String> = sqlx::query_scalar("select product_id from seasonal_selection_item where selection_id = $1 and deleted_at is null and product_id is not null and product_id <> ''")
        .bind(id)
        .fetch_all(pool)
        .await?;
    if product_ids.is_empty() {
        return Err(ApiError::Invalid("Akce zatím nemá žádné produkty, takže není co zlevnit.".into()));
    }
    // `product_variant.prices` = všechny ceny sady varianty (i ceníků).
    let price_rows = sqlx::query(
        "select v.id as variant_id, p.currency_code, p.amount::float8 as amount from product_variant v
           join product_variant_price_set l on l.variant_id = v.id and l.deleted_at is null
           join price p on p.price_set_id = l.price_set_id and p.deleted_at is null
          where v.product_id = any($1) and v.deleted_at is null order by v.id, p.id",
    )
    .bind(&product_ids)
    .fetch_all(pool)
    .await?;
    let prices: Vec<crate::admin::write::pricelists::ListPrice> = price_rows
        .iter()
        .filter_map(|r| {
            let a: Option<f64> = r.get("amount");
            let a = a.filter(|a| a.is_finite())?;
            Some(crate::admin::write::pricelists::ListPrice {
                variant_id: r.get("variant_id"),
                currency_code: r.get("currency_code"),
                amount: crate::db::num_json(round_money(a * (100.0 - pct) / 100.0)),
            })
        })
        .collect();
    if prices.is_empty() {
        return Err(ApiError::Invalid("Produkty v akci nemají nastavenou cenu, ze které by šlo slevu spočítat.".into()));
    }
    let title = sel.get("title").and_then(Value::as_str).unwrap_or("").to_string();
    let pct_txt = crate::body::js_string(&crate::db::num_json(pct));
    let list_title = format!("{title} – sleva {pct_txt} %");
    let starts = sel.get("starts_at").cloned().unwrap_or(Value::Null);
    let ends = sel.get("ends_at").cloned().unwrap_or(Value::Null);
    let pct_json = crate::db::num_json(pct);
    if let Some(list) = sel.get("linked_price_list_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        // `updatePriceListsWorkflow`: název, stav, časy.
        let mut tx = pool.begin().await?;
        let Some(cur) = crate::admin::write::wdb::get(&mut tx, "price_list", list).await?.filter(|p| p.get("deleted_at").is_none_or(Value::is_null)) else {
            return Err(ApiError::NotFound(format!("Price lists with ids: '{list}' not found")));
        };
        let mut ch = Map::new();
        ch.insert("title".into(), json!(list_title));
        ch.insert("status".into(), json!("active"));
        for (k, v) in [("starts_at", &starts), ("ends_at", &ends)] {
            let same = match (v.as_str(), cur.get(k).and_then(Value::as_str)) {
                (Some(a), Some(b)) => DateTime::parse_from_rfc3339(a).ok() == DateTime::parse_from_rfc3339(b).ok(),
                (None, None) => true,
                _ => false,
            };
            if !same {
                ch.insert(k.into(), v.clone());
            }
        }
        crate::admin::write::wdb::update(&mut tx, "price_list", &cur, &ch).await?;
        tx.commit().await?;
        crate::admin::write::events::emit(state, vec![crate::admin::write::events::Event::new("price-list.updated", vec![list.to_string()])]);
        return Ok((StatusCode::OK, json!({ "price_list_id": list, "updated": true, "percentage": pct_json, "prices": prices.len() })));
    }
    let mut tx = pool.begin().await?;
    let mut row = Map::new();
    row.insert("title".into(), json!(list_title));
    row.insert("description".into(), json!(format!("Automaticky vytvořeno k sezónní akci {title}.")));
    row.insert("status".into(), json!("active"));
    row.insert("starts_at".into(), starts);
    row.insert("ends_at".into(), ends);
    let Some(list_id) = crate::admin::write::pricelists::create_list(&mut tx, row, &prices).await? else {
        return Err(ApiError::Invalid("Variant without a price set.".into()));
    };
    // `updateSeasonalSelectionWorkflow({id, linked_price_list_id})`.
    let cur = crate::admin::write::wdb::get(&mut tx, "seasonal_selection", id).await?.unwrap_or_default();
    let mut ch = Map::new();
    ch.insert("linked_price_list_id".into(), json!(list_id));
    crate::admin::write::wdb::update(&mut tx, "seasonal_selection", &cur, &ch).await?;
    tx.commit().await?;
    crate::admin::write::events::emit(state, vec![crate::admin::write::events::Event::new("price-list.created", vec![list_id.clone()])]);
    Ok((StatusCode::CREATED, json!({ "price_list_id": list_id, "created": true, "percentage": pct_json, "prices": prices.len() })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_name() {
        assert_eq!(nazev_souboru("Hrnek Žlutý — velký!"), "hrnek-zluty-velky");
        assert_eq!(nazev_souboru("!!!"), "fotka");
    }
}
