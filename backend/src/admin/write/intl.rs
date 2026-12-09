//! Česká pošta – na adresu zahraničí (Nastavení obchodu › Doprava a platba;
//! `api/admin/international-shipping`, `lib/international-shipping.ts`):
//!
//! - `GET /admin/international-shipping` — nastavení a země z regionů mimo Česko s cenou pro
//!   průměrnou váhu (`?kg=&sluzby=a|b` = náhled toho, co majitelka právě píše),
//!   `?zeme=de&kg=2.5` = malá kalkulačka (všechny služby ČP pro zemi a váhu),
//! - `POST /admin/international-shipping` — uloží nastavení obchodu, data volby dopravy
//!   (první uložení založí zónu „Zahraničí“ i volbu, `createShippingOptionsWorkflow`)
//!   a geo zóny = povolené země,
//! - `GET/POST …/cenik` — stahuje se ceník? / stáhnout teď (na pozadí, job `cp-cenik-zive`),
//! - `POST …/cenik/zkusebni-email` — zkušební upozornění vývojáři.
//!
//! Ceník ČP = tabulka zálohy (`jobs/cp_kalkulacka.json`) nebo živá data z volby; výpočty
//! sdílí s košíkem (`cart::calc_shipping`). Kurz ČNB se stahuje jen přes `ext_url`
//! (srovnávací testy → mock), bez kurzu tabulka ukáže jen koruny.

use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{products::raw, wdb, Raw};
use crate::{
    admin::merchant_settings::parse,
    cart::calc_shipping as calc,
    error::{ApiError, ApiResult},
    integrations::cnb,
    jobs::currency,
    provoz::{
        notify::{self, Audience, EmailOutcome, MerchantNotification},
        Ctx,
    },
    store::catalog::query_pairs,
    AppState,
};

const OPTION_ID: &str = "cp-international";
const SERVICE_CODE: &str = "INT";
const ZONE_NAME: &str = "Zahraničí";
const DEFAULT_OFF: &[&str] = &["gb"];
const PRICE_MAX_CZK: f64 = 20_000.0;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/international-shipping", get(read).post(save))
        .route("/admin/international-shipping/cenik", get(cenik_stav).post(cenik_stahnout))
        .route("/admin/international-shipping/cenik/zkusebni-email", post(zkusebni_email))
}

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

/// `Number(text)` z JS (prázdné = 0, nesmysl = NaN).
fn js_num(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if t.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E')) => t.parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `Number(String(v).replace(",", "."))`.
fn js_num_comma(v: Option<&Value>, undefined_as: &str) -> f64 {
    let s = match v {
        None | Some(Value::Null) => undefined_as.to_string(),
        Some(x) => crate::body::js_string(x),
    };
    js_num(&s.replacen(',', ".", 1))
}

/// `Math.round(x * 10) / 10`.
fn round1(x: f64) -> f64 {
    ((x * 10.0) + 0.5).floor() / 10.0
}

fn num(v: f64) -> Value {
    crate::db::num_json(v)
}

struct CountryRow {
    country_code: String,
    currency_code: String,
    region: String,
    display_name: String,
}

impl CountryRow {
    fn json(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("country_code".into(), json!(self.country_code));
        m.insert("currency_code".into(), json!(self.currency_code));
        m.insert("region".into(), json!(self.region));
        m.insert("display_name".into(), json!(self.display_name));
        m
    }
}

/// `listForeignCountries` — země všech regionů kromě Česka, podle českého názvu ČP.
async fn foreign_countries(state: &AppState) -> ApiResult<Vec<CountryRow>> {
    let rows = sqlx::query(
        "select r.name, r.currency_code, c.iso_2 from region r join region_country c on c.region_id = r.id and c.deleted_at is null
          where r.deleted_at is null order by r.id, c.iso_2",
    )
    .fetch_all(&state.db)
    .await?;
    let mut out: Vec<CountryRow> = rows
        .iter()
        .filter_map(|r| {
            let code = r.get::<String, _>("iso_2").to_lowercase();
            if code.is_empty() || code == "cz" {
                return None;
            }
            Some(CountryRow {
                display_name: currency::cp_country_name(&code),
                country_code: code,
                currency_code: r.get::<String, _>("currency_code").to_lowercase(),
                region: r.get("name"),
            })
        })
        .collect();
    out.sort_by(|a, b| crate::jobs::watches::cs_compare(&a.display_name, &b.display_name));
    Ok(out)
}

/// `cpShipsTo(country, zive)`.
fn ships_to(country: &str, zive: Option<&Value>) -> bool {
    calc::services_for(country, zive).iter().any(|s| !calc::cp_tiers(country, s, zive).is_empty())
}

/// `cpCheapest` jako `CpQuote`.
fn cheapest_json(country: &str, kg: f64, services: &[String], zive: Option<&Value>) -> Value {
    match calc::cp_cheapest(country, kg, services, zive) {
        Some((price, service, up_to)) => json!({ "price_czk": num(price), "service": service, "up_to_kg": num(up_to), "fallback": false }),
        None => Value::Null,
    }
}

/// `internationalQuoteFor(data, country, kg)` jako JSON.
fn quote_json(data: &Value, country: &str, kg: f64) -> Value {
    match calc::quote_for(data, Some(country), kg) {
        Some(q) => json!({
            "country": country.trim().to_lowercase(),
            "kg": num(kg),
            "price_czk": num(q.price_czk),
            "service": q.service,
            "up_to_kg": q.up_to_kg.map(num),
            "fallback": false,
            "manual": q.service.is_none(),
            "currency_code": q.currency_code,
            "amount": num(q.amount),
        }),
        None => Value::Null,
    }
}

/// `ratesFor(currencies, sheet)` — bez lístku prázdné.
fn rates_for(currencies: &[String], sheet: Option<&cnb::Sheet>) -> Map<String, Value> {
    sheet.map(|s| currency::rates_for(currencies, s)).unwrap_or_default()
}

/// `fetchCnbRates()` — přes `ext_url` (srovnávací testy → mock).
async fn fetch_rates(c: &Ctx) -> Result<cnb::Sheet, cnb::CnbError> {
    let cfg = cnb::Config { url: crate::checkout::confirmation::ext_url(&c.env.cnb.url) };
    cnb::fetch(&c.http, &cfg, Duration::from_secs(15)).await
}

struct BuildIn<'a> {
    countries: Vec<String>,
    overrides: Map<String, Value>,
    services: &'a [String],
    parcel: f64,
    packaging: f64,
    rows: &'a [CountryRow],
    rates: Map<String, Value>,
    rates_date: Option<String>,
    cenik_zive: Value,
    cenik_stav: Value,
}

/// `buildData(input)` — data volby dopravy.
fn build_data(i: BuildIn) -> Value {
    let mut by = Map::new();
    for r in i.rows {
        by.insert(r.country_code.clone(), json!(r.currency_code));
    }
    json!({
        "id": OPTION_ID,
        "service_code": SERVICE_CODE,
        "international": true,
        "countries": i.countries,
        "overrides_czk": i.overrides,
        "services": i.services,
        "parcel_weight_kg": num(i.parcel),
        "packaging_kg": num(i.packaging),
        "currency_by_country": by,
        "rates": i.rates,
        "rates_date": i.rates_date,
        "markup_percent": num(currency::markup_percent()),
        "cenik_zive": i.cenik_zive,
        "cenik_stav": i.cenik_stav,
    })
}

async fn merchant_settings(state: &AppState) -> ApiResult<Map<String, Value>> {
    let meta: Option<Option<Value>> = sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(&state.db).await?;
    Ok(parse(meta.flatten().as_ref().and_then(|m| m.get("merchant_settings"))))
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}

/// `getInternationalShipping(container, nahled)`.
async fn state_json(state: &AppState, nahled_kg: Option<f64>, nahled_services: Option<Vec<String>>) -> ApiResult<Value> {
    let c = ctx(state);
    let rows = foreign_countries(state).await?;
    let option = currency::find_international_option(&c).await.map_err(ApiError::Other)?;
    let settings = merchant_settings(state).await?;
    let stored = option.as_ref().map(|o| o.1.clone()).filter(|d| d.is_object());
    let all = calc::cp_services();
    let services: Vec<String> = match nahled_services.filter(|s| !s.is_empty()) {
        Some(s) => s,
        None => strings(settings.get("international_cp_services")),
    }
    .into_iter()
    .filter(|n| all.contains(n))
    .collect();
    let parcel = match nahled_kg {
        Some(kg) if kg > 0.0 && kg <= 30.0 => kg,
        _ => settings.get("international_parcel_weight_kg").and_then(Value::as_f64).unwrap_or(3.0),
    };
    let packaging = settings.get("international_packaging_kg").and_then(Value::as_f64).unwrap_or(0.0);
    let sget = |k: &str| stored.as_ref().and_then(|s| s.get(k)).filter(|v| !v.is_null());
    let enabled: HashSet<String> = match sget("countries") {
        Some(c) => strings(Some(c)).into_iter().collect(),
        None => rows.iter().filter(|r| ships_to(&r.country_code, None) && !DEFAULT_OFF.contains(&r.country_code.as_str())).map(|r| r.country_code.clone()).collect(),
    };
    let mut rates = sget("rates").and_then(Value::as_object).cloned().unwrap_or_default();
    let mut rates_date = sget("rates_date").and_then(Value::as_str).map(str::to_string);
    if rates.is_empty() {
        let mut currencies: Vec<String> = vec![];
        for r in &rows {
            if !currencies.contains(&r.currency_code) {
                currencies.push(r.currency_code.clone());
            }
        }
        let sheet = fetch_rates(&c).await.ok();
        rates = rates_for(&currencies, sheet.as_ref());
        rates_date = sheet.map(|s| s.date);
    }
    let cenik_zive = sget("cenik_zive").cloned().unwrap_or(Value::Null);
    let zive = cenik_zive.get("countries").filter(|v| !v.is_null());
    let preview = build_data(BuildIn {
        countries: rows.iter().map(|r| r.country_code.clone()).collect(),
        overrides: sget("overrides_czk").and_then(Value::as_object).cloned().unwrap_or_default(),
        services: &services,
        parcel,
        packaging,
        rows: &rows,
        rates,
        rates_date: rates_date.clone(),
        cenik_zive: cenik_zive.clone(),
        cenik_stav: Value::Null,
    });
    let countries: Vec<Value> = rows
        .iter()
        .map(|r| {
            let code = r.country_code.as_str();
            let ships = ships_to(code, zive);
            let mut m = r.json();
            m.insert("enabled".into(), json!(enabled.contains(code)));
            m.insert("cp_ships".into(), json!(ships));
            m.insert("override_czk".into(), sget("overrides_czk").and_then(|o| o.get(code)).cloned().filter(|v| !v.is_null()).unwrap_or(Value::Null));
            m.insert("quote".into(), quote_json(&preview, code, parcel));
            m.insert("cp".into(), if ships { cheapest_json(code, parcel, &services, zive) } else { Value::Null });
            Value::Object(m)
        })
        .collect();
    Ok(json!({
        "option_id": option.as_ref().map(|o| o.0.clone()),
        "rates_date": rates_date,
        "fetched_at": cenik_zive.get("fetched_at").cloned().filter(|v| !v.is_null()).unwrap_or_else(|| json!(calc::cp_fetched_at())),
        "cenik_zdroj": if cenik_zive.is_null() || cenik_zive == json!(false) { "tabulka" } else { "zive" },
        "cenik_stav": sget("cenik_stav").cloned().unwrap_or(Value::Null),
        "all_services": all,
        "services": services,
        "parcel_weight_kg": num(parcel),
        "packaging_kg": num(packaging),
        "countries": countries,
    }))
}

async fn read(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let q = query_pairs(&req);
    let one = |k: &str| -> Option<String> {
        let mut it = q.iter().filter(|(a, _)| a == k);
        let first = it.next()?;
        // Opakovaný parametr = pole (ne text) → jako by chyběl / `String(pole)`.
        if it.next().is_some() {
            return None;
        }
        Some(first.1.clone())
    };
    // `String(req.query.kg ?? "")`: opakovaný parametr (pole) = hodnoty spojené čárkou,
    // `kg[klíč]=` (objekt) = `[object Object]`; `zeme`/`sluzby` jen jako text.
    let kg_text = {
        // `kg[]` / `kg[0]` = prvek pole, jiný `kg[…]` = objekt.
        let index = |a: &str| a.strip_prefix("kg[").and_then(|r| r.strip_suffix(']')).map(|i| i.chars().all(|c| c.is_ascii_digit()));
        if q.iter().any(|(a, _)| index(a) == Some(false)) {
            "[object Object]".to_string()
        } else {
            q.iter().filter(|(a, _)| a == "kg" || index(a) == Some(true)).map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(",")
        }
    };
    let kg = js_num(&kg_text.replacen(',', ".", 1));
    if let Some(zeme) = one("zeme").filter(|z| !z.is_empty()) {
        let ok_code = zeme.len() == 2 && zeme.chars().all(|c| c.is_ascii_alphabetic());
        if !ok_code || !(kg > 0.0 && kg <= 30.0) {
            return ApiError::Invalid("Zadejte zemi a váhu od 0,1 do 30 kg.".into()).into_response();
        }
        let c = ctx(&state);
        let option = match currency::find_international_option(&c).await {
            Ok(o) => o,
            Err(e) => return ApiError::Other(e).into_response(),
        };
        let zive = option.as_ref().and_then(|o| o.1.pointer("/cenik_zive/countries")).filter(|v| !v.is_null()).cloned();
        let code = zeme.to_lowercase();
        let quotes: Vec<Value> = calc::cp_services()
            .iter()
            .map(|service| {
                let tiers = calc::cp_tiers(&code, service, zive.as_ref());
                let tier = tiers.iter().find(|(up, _)| up + 1e-9 >= kg);
                json!({
                    "service": service,
                    "price_czk": tier.map(|t| num(t.1)),
                    "up_to_kg": tier.map(|t| num(t.0)),
                    "max_kg": tiers.last().map(|t| num(t.0)).unwrap_or(json!(0)),
                })
            })
            .collect();
        return Json(json!({ "country": code, "name": currency::cp_country_name(&zeme), "kg": num(kg), "quotes": quotes })).into_response();
    }
    let sluzby = one("sluzby").filter(|s| !s.is_empty()).map(|s| s.split('|').map(str::to_string).collect::<Vec<_>>());
    match state_json(&state, (kg > 0.0).then_some(kg), sluzby).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `normalizePricesCzk(input)`.
fn normalize_prices(input: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(Value::Object(m)) = input else { return out };
    for (raw, v) in m {
        let code = raw.trim().to_lowercase();
        if code.len() != 2 || !code.chars().all(|c| c.is_ascii_lowercase()) || code == "cz" {
            continue;
        }
        if matches!(v, Value::Null) || v.as_str() == Some("") {
            continue;
        }
        let n = js_num_comma(Some(v), "");
        let value = (n + 0.5).floor();
        if !value.is_finite() || value <= 0.0 || value > PRICE_MAX_CZK {
            continue;
        }
        out.insert(code, num(value));
    }
    out
}

async fn save(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let b = raw.json().unwrap_or_default();
    let rows = match foreign_countries(&state).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let known: HashSet<String> = rows.iter().map(|r| r.country_code.clone()).collect();
    let all = calc::cp_services();
    let services: Vec<String> = match b.get("services") {
        Some(Value::Array(a)) => {
            let mut out: Vec<String> = vec![];
            for x in a {
                let s = crate::body::js_string(x);
                if !out.contains(&s) {
                    out.push(s);
                }
            }
            out.into_iter().filter(|n| all.contains(n)).collect()
        }
        _ => all.clone(),
    };
    if services.is_empty() {
        return ApiError::Invalid("Vyberte aspoň jednu službu České pošty.".into()).into_response();
    }
    let parcel = js_num_comma(b.get("parcel_weight_kg"), "");
    if !(parcel > 0.0 && parcel <= 30.0) {
        return ApiError::Invalid("Průměrná váha balíku musí být od 0,1 do 30 kg.".into()).into_response();
    }
    let p = js_num_comma(b.get("packaging_kg"), "0");
    let packaging = if p.is_nan() || p == 0.0 { 0.0 } else { p };
    if !(0.0..=10.0).contains(&packaging) {
        return ApiError::Invalid("Obal musí být od 0 do 10 kg.".into()).into_response();
    }
    // Zaokrouhlená váha 0 (0,04 kg) by schéma nastavení odmítlo (Medusa až po zápisu).
    if round1(parcel) <= 0.0 || services.len() > 10 {
        return ApiError::Invalid("Průměrná váha balíku musí být od 0,1 do 30 kg.".into()).into_response();
    }
    let overrides: Map<String, Value> = normalize_prices(b.get("overrides_czk")).into_iter().filter(|(k, _)| known.contains(k)).collect();
    let mut requested: Vec<String> = vec![];
    if let Some(Value::Array(a)) = b.get("countries") {
        for x in a {
            let s = crate::body::js_string(x).trim().to_lowercase();
            if !requested.contains(&s) {
                requested.push(s);
            }
        }
    }
    let countries: Vec<String> = requested.into_iter().filter(|c| known.contains(c) && (ships_to(c, None) || overrides.contains_key(c))).collect();
    match save_inner(&state, &rows, countries, overrides, services, round1(parcel), round1(packaging)).await {
        Ok(v) => Json(v).into_response(),
        Err(ApiError::Invalid(m)) => ApiError::Invalid(m).into_response(),
        // `MedusaError.UNEXPECTED_STATE` → 500 `{type, message}` i s textem chyby.
        Err(ApiError::Other(e)) => {
            tracing::warn!("[zahraničí] Nastavení se nepodařilo uložit: {e}");
            ApiError::Json(axum::http::StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": format!("Nastavení se nepodařilo uložit: {e}") })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

async fn save_inner(state: &AppState, rows: &[CountryRow], countries: Vec<String>, overrides: Map<String, Value>, services: Vec<String>, parcel: f64, packaging: f64) -> ApiResult<Value> {
    let c = ctx(state);
    let mut patch = Map::new();
    patch.insert("international_cp_services".into(), json!(services));
    patch.insert("international_parcel_weight_kg".into(), num(parcel));
    patch.insert("international_packaging_kg".into(), num(packaging));
    super::settings::apply_patch(state, &patch).await?;
    let mut currencies: Vec<String> = vec![];
    for r in rows.iter().filter(|r| countries.contains(&r.country_code)) {
        if !currencies.contains(&r.currency_code) {
            currencies.push(r.currency_code.clone());
        }
    }
    let sheet = if currencies.iter().any(|c| c != "czk") { Some(fetch_rates(&c).await.map_err(|e| ApiError::Other(anyhow::anyhow!(e.0)))?) } else { None };
    let existing = currency::find_international_option(&c).await.map_err(ApiError::Other)?;
    let ex = |k: &str| existing.as_ref().and_then(|o| o.1.get(k)).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null);
    let data = build_data(BuildIn {
        countries: countries.clone(),
        overrides,
        services: &services,
        parcel,
        packaging,
        rows,
        rates: rates_for(&currencies, sheet.as_ref()),
        rates_date: sheet.as_ref().map(|s| s.date.clone()),
        cenik_zive: ex("cenik_zive"),
        cenik_stav: ex("cenik_stav"),
    });
    let (option_id, zone_id) = match existing {
        Some((id, _)) => {
            let zone: String = sqlx::query_scalar("select service_zone_id from shipping_option where id = $1").bind(&id).fetch_one(&state.db).await?;
            (id, zone)
        }
        None => create_option(state, &data).await?,
    };
    write_option_data(state, &option_id, &data).await?;
    sync_geo_zones(state, &zone_id, &countries).await?;
    state_json(state, None, None).await
}

/// Hluboké sloučení JSON jako modul plnění (`updateShippingOptions`, naměřeno): objekty
/// se slučují po klíčích do hloubky, pole a ostatní hodnoty (i `null`) se přepíší.
fn deep_merge(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(b), Value::Object(p)) => {
            for (k, v) in p {
                match b.get_mut(k) {
                    Some(cur) if cur.is_object() && v.is_object() => deep_merge(cur, v),
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, p) => *b = p.clone(),
    }
}

/// `writeOptionData` — název a data volby (data hluboce sloučená s uloženými).
async fn write_option_data(state: &AppState, id: &str, data: &Value) -> ApiResult<()> {
    let mut tx = state.db.begin().await?;
    let Some(cur) = wdb::get(&mut tx, "shipping_option", id).await? else { return Ok(()) };
    let mut merged = cur.get("data").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
    deep_merge(&mut merged, data);
    let mut ch = wdb::Obj::new();
    ch.insert("name".into(), json!(calc::INTERNATIONAL_OPTION_NAME));
    ch.insert("data".into(), merged);
    wdb::update(&mut tx, "shipping_option", &cur, &ch).await?;
    tx.commit().await?;
    Ok(())
}

/// `ensureInternationalOption` — zóna „Zahraničí“ pod sadou tuzemské ČP a volba dopravy
/// (`createShippingOptionsWorkflow`: typ, volba, pravidla, výpočet ceny = calculated).
async fn create_option(state: &AppState, data: &Value) -> ApiResult<(String, String)> {
    let opts: Vec<wdb::Obj> = sqlx::query(
        "select o.id, o.data, o.provider_id, o.shipping_profile_id, z.fulfillment_set_id from shipping_option o
           left join service_zone z on z.id = o.service_zone_id and z.deleted_at is null
          where o.deleted_at is null order by o.id",
    )
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(crate::db::row_json)
    .collect();
    let is_cp = |o: &wdb::Obj| wdb::s(o, "provider_id").unwrap_or("").starts_with("ceska-posta-fulfillment");
    let intl = |o: &wdb::Obj| o.get("data").is_some_and(calc::is_international);
    let domestic = opts
        .iter()
        .find(|o| is_cp(o) && o.get("data").and_then(|d| d.get("id")).and_then(Value::as_str) == Some("cp-address"))
        .or_else(|| opts.iter().find(|o| is_cp(o) && !intl(o)));
    let Some(domestic) = domestic.filter(|d| wdb::s(d, "fulfillment_set_id").is_some()) else {
        return Err(ApiError::Other(anyhow::anyhow!("Nenašla jsem tuzemskou Českou poštu, ke které bych dopravu do zahraničí připojila.")));
    };
    let set_id = wdb::s(domestic, "fulfillment_set_id").unwrap_or("").to_string();
    let mut tx = state.db.begin().await?;
    let zone_id = match wdb::strings(&mut tx, "select id from service_zone where fulfillment_set_id = $1[1] and name = $1[2] and deleted_at is null order by id limit 1", &[set_id.clone(), ZONE_NAME.into()]).await?.into_iter().next() {
        Some(z) => z,
        None => {
            let id = crate::ids::entity_id("serzo");
            let mut z = wdb::Obj::new();
            z.insert("id".into(), json!(id));
            z.insert("name".into(), json!(ZONE_NAME));
            z.insert("fulfillment_set_id".into(), json!(set_id));
            z.insert("metadata".into(), Value::Null);
            wdb::insert(&mut tx, "service_zone", &z).await?;
            id
        }
    };
    let type_id = crate::ids::entity_id("sotype");
    let mut t = wdb::Obj::new();
    t.insert("id".into(), json!(type_id));
    t.insert("label".into(), json!("Do zahraničí"));
    t.insert("description".into(), json!("Česká pošta – balík na adresu do zahraničí"));
    t.insert("code".into(), json!("international"));
    wdb::insert(&mut tx, "shipping_option_type", &t).await?;
    let option_id = crate::ids::entity_id("so");
    let mut o = wdb::Obj::new();
    o.insert("id".into(), json!(option_id));
    o.insert("name".into(), json!(calc::INTERNATIONAL_OPTION_NAME));
    o.insert("price_type".into(), json!("calculated"));
    o.insert("service_zone_id".into(), json!(zone_id));
    o.insert("shipping_profile_id".into(), domestic.get("shipping_profile_id").cloned().unwrap_or(Value::Null));
    o.insert("provider_id".into(), domestic.get("provider_id").cloned().unwrap_or(Value::Null));
    o.insert("data".into(), data.clone());
    o.insert("metadata".into(), Value::Null);
    o.insert("shipping_option_type_id".into(), json!(type_id));
    wdb::insert(&mut tx, "shipping_option", &o).await?;
    // Workflow založí sadu cen i u počítané ceny (prázdnou) a odkaz na ni.
    let pset = crate::ids::entity_id("pset");
    let mut ps = wdb::Obj::new();
    ps.insert("id".into(), json!(pset));
    wdb::insert(&mut tx, "price_set", &ps).await?;
    wdb::link_create(&mut tx, "shipping_option_price_set", "sops", ("shipping_option_id", &option_id), ("price_set_id", &pset), &wdb::Obj::new()).await?;
    for (attr, value) in [("enabled_in_store", "true"), ("is_return", "false")] {
        let mut r = wdb::Obj::new();
        r.insert("id".into(), json!(crate::ids::entity_id("sorul")));
        r.insert("attribute".into(), json!(attr));
        r.insert("operator".into(), json!("eq"));
        r.insert("value".into(), json!(value));
        r.insert("shipping_option_id".into(), json!(option_id));
        wdb::insert(&mut tx, "shipping_option_rule", &r).await?;
    }
    tx.commit().await?;
    Ok((option_id, zone_id))
}

/// `syncGeoZones` — geo zóny „Zahraničí“ = přesně zadané země.
async fn sync_geo_zones(state: &AppState, zone_id: &str, countries: &[String]) -> ApiResult<()> {
    let mut tx = state.db.begin().await?;
    let current = wdb::rows(&mut tx, "select * from geo_zone where service_zone_id = $1[1] and deleted_at is null order by id", &[zone_id.to_string()]).await?;
    let code = |z: &wdb::Obj| wdb::s(z, "country_code").unwrap_or("").to_lowercase();
    let is_country = |z: &wdb::Obj| wdb::s(z, "type") == Some("country");
    let stale: Vec<String> = current.iter().filter(|z| !is_country(z) || !countries.contains(&code(z))).filter_map(|z| wdb::s(z, "id").map(str::to_string)).collect();
    // `deleteGeoZones` maže natvrdo.
    wdb::hard_delete_ids(&mut tx, "geo_zone", &stale).await?;
    let have: HashSet<String> = current.iter().filter(|z| is_country(z)).map(code).collect();
    for c in countries.iter().filter(|c| !have.contains(*c)) {
        let mut g = wdb::Obj::new();
        g.insert("id".into(), json!(crate::ids::entity_id("fgz")));
        g.insert("type".into(), json!("country"));
        g.insert("country_code".into(), json!(c));
        g.insert("province_code".into(), Value::Null);
        g.insert("city".into(), Value::Null);
        g.insert("service_zone_id".into(), json!(zone_id));
        g.insert("postal_expression".into(), Value::Null);
        g.insert("metadata".into(), Value::Null);
        wdb::insert(&mut tx, "geo_zone", &g).await?;
    }
    tx.commit().await?;
    Ok(())
}

// ── ceník ČP: ruční stažení ─────────────────────────────────────────────────────

/// `beziObnova` — stahuje se zrovna ceník (ruční běh v tomto procesu)?
static BEZI: AtomicBool = AtomicBool::new(false);

async fn cenik_stav() -> Json<Value> {
    Json(json!({ "bezi": BEZI.load(Ordering::SeqCst) }))
}

async fn cenik_stahnout(State(state): State<Arc<AppState>>) -> Response {
    if BEZI.swap(true, Ordering::SeqCst) {
        return (axum::http::StatusCode::ACCEPTED, Json(json!({ "bezi": true, "zprava": "Ceník se už stahuje." }))).into_response();
    }
    let c = ctx(&state);
    tokio::spawn(async move {
        if let Err(e) = currency::obnov_cenik_cp(&c).await {
            tracing::error!("[cp-cenik] Ruční stažení selhalo: {e}");
        }
        BEZI.store(false, Ordering::SeqCst);
    });
    (axum::http::StatusCode::ACCEPTED, Json(json!({ "bezi": true, "zprava": "Stahuji ceník České pošty — potrvá to několik minut." }))).into_response()
}

/// `posliChybuCeniku` se zkouškou — e-mail vývojáři, nic se nestahuje.
async fn zkusebni_email(State(state): State<Arc<AppState>>) -> Response {
    let c = ctx(&state);
    let now = chrono::Utc::now();
    let p = crate::jobs::cas::prague(now);
    use chrono::Timelike;
    let posledni = format!("{} {}:{:02}:{:02}", crate::jobs::cas::cs_date(p), p.hour(), p.minute(), p.second());
    let chyby = [("de", "HTTP 403: Access denied (ukázka — kalkulačka ČP odmítla dotaz)"), ("fr", "odpověď není JSON (HTTP 503): Service Unavailable (ukázka)")];
    let input = MerchantNotification {
        key: format!("cp-cenik-chyba-zkouska:{}", now.timestamp_millis()),
        title: format!("[ZKOUŠKA] Ceník České pošty do zahraničí se nepodařilo stáhnout ({} z {} zemí)", chyby.len(), 10),
        description: Some(format!(
            "Tohle je zkušební e-mail — takhle bude vypadat upozornění, když noční stažení ceníku selže. Nic se nestalo.\n\n{}\n\nPokladna dál počítá dopravu do těchto zemí z posledních dat ({posledni}). Další pokus proběhne příští noc v 1:00, nebo ručně v Nastavení obchodu › Doprava a platba › „Stáhnout ceník teď“.",
            chyby.iter().map(|(c, e)| format!("{}: {e}", c.to_uppercase())).collect::<Vec<_>>().join("\n")
        )),
        audience: Some(Audience::Dev),
        urgent: true,
        email: true,
        souhrn: true,
        ..Default::default()
    };
    let odeslano = match notify::notify_merchant(&c, &input).await {
        Ok(EmailOutcome::Sent) => json!("sent"),
        Ok(EmailOutcome::Queued) => json!("queued"),
        Ok(EmailOutcome::NotRequested) => json!("not-requested"),
        Ok(EmailOutcome::NoRecipient) => json!("no-recipient"),
        Err(_) => json!("nevím"),
    };
    Json(json!({ "odeslano": odeslano })).into_response()
}
