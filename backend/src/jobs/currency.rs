//! Měny a doprava do zahraničí:
//!
//! - `sync-currency-prices` (35 13 * * *) — ceny variant v cizích měnách obchodu
//!   (jen EUR, `lib/currencies.ts`) z koruny kurzem ČNB, pak přepočet dopravy do
//!   zahraničí týmž lístkem (`backend/src/jobs/sync-currency-prices.ts`,
//!   `lib/cnb-rates.ts`, `lib/international-shipping.ts`).
//! - `cp-cenik-zive` (0 * * * *, pracuje jen v 1:00 pražského času) — ceník České
//!   pošty do zahraničí z veřejné kalkulačky postaonline.cz
//!   (`backend/src/jobs/cp-cenik-zive.ts`, `lib/cp-kalkulacka/zive.ts`).
//!
//! **Zápis cen variant** = `updateProductVariantsWorkflow` s `prices`: modul cen
//! (`updatePriceSets_`) smaže všechny základní ceny sady (bez ceníku) a založí
//! nové podle vstupu — ceny z ceníků zůstávají. Medusa pak vydá
//! `product-variant.updated`; v Meduse na ni slyší přepočet slevy u výrobku
//! (`product-sale-refresh`, za každou variantu) a výprodeje. Rust slevu u výrobku
//! přepočítá hned po zápisu (za každou zapsanou variantu jako odběratel), výprodeje dožene
//! `sync-vyprodeje` do 15 minut (otisk cen se změní, ceny ceníku se přepíší). Obchod se
//! obnoví hned.

use std::time::Duration;

use anyhow::Result;
use chrono::{Timelike, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{cas, products, watches::cs_compare};
use crate::{
    ids,
    integrations::cnb::{self, Sheet},
    provoz::{
        hlidka,
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
};

/// Obchod prodává jen v korunách a eurech (`MENY_OBCHODU`).
const MENY_OBCHODU: &[&str] = &["czk", "eur"];

pub(crate) fn markup_percent() -> f64 {
    std::env::var("CNB_PRICE_MARKUP_PERCENT").ok().and_then(|v| v.trim().parse::<f64>().ok()).filter(|v| v.is_finite()).unwrap_or(0.0)
}

fn js_num_str(v: f64) -> String {
    match crate::db::num_json(v) {
        Value::Number(n) => n.to_string(),
        _ => "NaN".into(),
    }
}

// ---------------------------------------------------------------------------
// Kalkulačka ČP — tabulka zálohy (`lib/cp-kalkulacka/data.ts`, vygenerováno
// skriptem `backend/scripts/cp-kalkulacka-data.mjs`; JSON vedle tohoto souboru).

struct CpData {
    services: Vec<String>,
    countries: Map<String, Value>,
}

fn cp_data() -> &'static CpData {
    static DATA: std::sync::OnceLock<CpData> = std::sync::OnceLock::new();
    DATA.get_or_init(|| {
        let v: Value = serde_json::from_str(include_str!("cp_kalkulacka.json")).expect("cp_kalkulacka.json");
        CpData {
            services: v["services"].as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default(),
            countries: v["countries"].as_object().cloned().unwrap_or_default(),
        }
    })
}

/// `cpCountryName(code)`.
pub(crate) fn cp_country_name(code: &str) -> String {
    cp_data().countries.get(&code.to_lowercase()).and_then(|c| c.get("n")).and_then(Value::as_str).map(String::from).unwrap_or_else(|| code.to_uppercase())
}

/// `zalohaZeme(country)` — tabulka z 19. 11. 2026 po službách (jen neprázdné).
fn zaloha_zeme(country: &str) -> Map<String, Value> {
    let d = cp_data();
    let mut out = Map::new();
    for (i, service) in d.services.iter().enumerate() {
        let tiers = d.countries.get(&country.to_lowercase()).and_then(|c| c.pointer(&format!("/s/{i}"))).cloned().unwrap_or(json!([]));
        if tiers.as_array().is_some_and(|a| !a.is_empty()) {
            out.insert(service.clone(), tiers);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Volba dopravy do zahraničí (`lib/international-shipping.ts`)

pub const INTERNATIONAL_OPTION_NAME: &str = "Česká pošta – na adresu zahraničí";

struct CountryRow {
    country_code: String,
    currency_code: String,
}

/// `listForeignCountries` — země regionů kromě Česka, podle českého názvu.
async fn list_foreign_countries(ctx: &Ctx) -> Result<Vec<CountryRow>> {
    let rows = sqlx::query(
        "select c.iso_2, r.currency_code from region r join region_country c on c.region_id = r.id and c.deleted_at is null
          where r.deleted_at is null order by r.created_at, r.id, c.iso_2",
    )
    .fetch_all(&ctx.db)
    .await?;
    let mut out: Vec<(String, CountryRow)> = rows
        .iter()
        .filter_map(|r| {
            let code = r.get::<String, _>("iso_2").to_lowercase();
            if code.is_empty() || code == "cz" {
                return None;
            }
            Some((cp_country_name(&code), CountryRow { country_code: code, currency_code: r.get::<String, _>("currency_code").to_lowercase() }))
        })
        .collect();
    out.sort_by(|a, b| cs_compare(&a.0, &b.0));
    Ok(out.into_iter().map(|(_, r)| r).collect())
}

/// `findInternationalOption` — první volba s `data.international === true`.
pub(crate) async fn find_international_option(ctx: &Ctx) -> Result<Option<(String, Value)>> {
    let row = sqlx::query(
        "select id, data from shipping_option where deleted_at is null and data->'international' = 'true'::jsonb order by created_at, id limit 1",
    )
    .fetch_optional(&ctx.db)
    .await?;
    Ok(row.map(|r| (r.get("id"), r.get::<Option<Value>, _>("data").unwrap_or(Value::Null))))
}

/// `writeOptionData` — název i data volby. Modul plnění JSON `data` slučuje
/// (MikroORM `mergeObjects`, nejvyšší úroveň) — klíče, které nové data nemají, zůstanou.
pub(crate) async fn write_option_data(ctx: &Ctx, id: &str, data: &Value) -> Result<()> {
    sqlx::query("update shipping_option set name = $2, data = coalesce(data, '{}'::jsonb) || $3, updated_at = now() where id = $1 and deleted_at is null")
        .bind(id)
        .bind(INTERNATIONAL_OPTION_NAME)
        .bind(data)
        .execute(&ctx.db)
        .await?;
    Ok(())
}

/// `ratesFor(currencies, sheet)`.
pub(crate) fn rates_for(currencies: &[String], sheet: &Sheet) -> Map<String, Value> {
    let mut out = Map::new();
    for c in currencies {
        let code = c.to_uppercase();
        if code == "CZK" {
            continue;
        }
        if let Some(r) = sheet.rates.get(&code) {
            out.insert(code, json!({"amount": crate::db::num_json(r.amount), "rate": crate::db::num_json(r.rate)}));
        }
    }
    out
}

/// `refreshInternationalShippingRates(container, sheet)` → počet zemí.
async fn refresh_international_shipping_rates(ctx: &Ctx, sheet: &Sheet) -> Result<usize> {
    let Some((id, data)) = find_international_option(ctx).await? else { return Ok(0) };
    let rows = list_foreign_countries(ctx).await?;
    let countries: Vec<String> = data
        .get("countries")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|c| c.as_str().map(String::from)).filter(|c| rows.iter().any(|r| &r.country_code == c)).collect())
        .unwrap_or_default();
    let mut currencies: Vec<String> = vec![];
    for r in rows.iter().filter(|r| countries.contains(&r.country_code)) {
        if !currencies.contains(&r.currency_code) {
            currencies.push(r.currency_code.clone());
        }
    }
    let or = |k: &str, d: Value| data.get(k).filter(|v| !v.is_null()).cloned().unwrap_or(d);
    let parcel = data.get("parcel_weight_kg").and_then(Value::as_f64).filter(|v| *v != 0.0 && !v.is_nan());
    let mut currency_by_country = Map::new();
    for r in &rows {
        currency_by_country.insert(r.country_code.clone(), json!(r.currency_code));
    }
    let built = json!({
        "id": "cp-international",
        "service_code": "INT",
        "international": true,
        "countries": countries,
        "overrides_czk": or("overrides_czk", json!({})),
        "services": or("services", json!([])),
        "parcel_weight_kg": parcel.map(crate::db::num_json).unwrap_or(json!(3)),
        "packaging_kg": or("packaging_kg", json!(0)),
        "currency_by_country": currency_by_country,
        "rates": rates_for(&currencies, sheet),
        "rates_date": sheet.date,
        "markup_percent": crate::db::num_json(markup_percent()),
        "cenik_zive": or("cenik_zive", Value::Null),
        "cenik_stav": or("cenik_stav", Value::Null),
    });
    write_option_data(ctx, &id, &built).await?;
    Ok(countries.len())
}

// ---------------------------------------------------------------------------
// sync-currency-prices

async fn fetch_sheet(ctx: &Ctx) -> Result<Sheet, cnb::CnbError> {
    cnb::fetch(&ctx.http, &ctx.env.cnb, Duration::from_secs(15)).await
}

/// `syncCurrencyPrices` — vrací, zda se něco zapsalo.
async fn sync_prices(ctx: &Ctx) -> Result<bool> {
    let store: Option<String> =
        sqlx::query_scalar("select id from store where deleted_at is null order by created_at, id limit 1").fetch_optional(&ctx.db).await?;
    let supported: Vec<(String, bool)> = match &store {
        Some(id) => sqlx::query_as("select currency_code, is_default from store_currency where store_id = $1 and deleted_at is null order by created_at, id")
            .bind(id)
            .fetch_all(&ctx.db)
            .await?,
        None => vec![],
    };
    let povolene: Vec<String> = supported.iter().map(|(c, _)| c.to_lowercase()).filter(|c| c != "czk").collect();
    let nechtene: Vec<&String> = povolene.iter().filter(|c| !MENY_OBCHODU.contains(&c.as_str())).collect();
    if !nechtene.is_empty() {
        tracing::warn!(
            "[cnb] Obchod má zapnuté měny mimo CZK a EUR: {} — ceny se pro ně nepočítají. Vypněte je v Nastavení → Store.",
            nechtene.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ").to_uppercase()
        );
    }
    let targets: Vec<String> = povolene.iter().filter(|c| MENY_OBCHODU.contains(&c.as_str())).cloned().collect();
    if let Some((d, _)) = supported.iter().find(|(_, d)| *d) {
        if d.to_lowercase() != "czk" {
            tracing::warn!("[cnb] Výchozí měna obchodu není CZK ({d}) — kurzy ČNB jsou vztažené ke koruně, přepočet se neprovede.");
            return Ok(false);
        }
    }
    if targets.is_empty() {
        tracing::info!("[cnb] Obchod má zapnutou jen korunu — žádné měny k přepočtu. Zapněte je v Nastavení → Store.");
        return Ok(false);
    }
    let sheet = match fetch_sheet(ctx).await {
        Ok(s) => s,
        Err(e) => {
            tracing::error!("[cnb] {e}");
            return Ok(false);
        }
    };
    let missing: Vec<&String> = targets.iter().filter(|c| !sheet.rates.contains_key(&c.to_uppercase())).collect();
    if !missing.is_empty() {
        tracing::warn!(
            "[cnb] Lístek ČNB nezná měny: {} — přeskočeny.",
            missing.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ").to_uppercase()
        );
    }
    let convertible: Vec<String> = targets.iter().filter(|c| sheet.rates.contains_key(&c.to_uppercase())).cloned().collect();
    if convertible.is_empty() {
        return Ok(false);
    }
    let markup = markup_percent();

    // Varianty a všechny ceny jejich sady (i z ceníků — `variant.prices` v Meduse).
    let variants: Vec<String> =
        sqlx::query_scalar("select id from product_variant where deleted_at is null order by id limit 5000").fetch_all(&ctx.db).await?;
    let price_rows = sqlx::query(
        "select l.variant_id, l.price_set_id, p.currency_code, p.amount::text as amount from product_variant_price_set l
           join price_set s on s.id = l.price_set_id and s.deleted_at is null
           join price p on p.price_set_id = s.id and p.deleted_at is null
          where l.variant_id = any($1) and l.deleted_at is null order by p.id",
    )
    .bind(&variants)
    .fetch_all(&ctx.db)
    .await?;
    let mut updates: Vec<(String, Vec<(String, f64)>)> = vec![];
    for v in &variants {
        let prices: Vec<(String, f64)> = price_rows
            .iter()
            .filter(|r| &r.get::<String, _>("variant_id") == v)
            .map(|r| (r.get::<String, _>("currency_code").to_lowercase(), r.get::<String, _>("amount").parse::<f64>().unwrap_or(f64::NAN)))
            .collect();
        let Some(czk) = prices.iter().find(|(c, _)| c == "czk") else { continue };
        let amount_czk = czk.1;
        if !amount_czk.is_finite() || amount_czk <= 0.0 {
            continue;
        }
        let mut next: Vec<(String, f64)> = vec![("czk".into(), amount_czk)];
        for code in &convertible {
            let rate = &sheet.rates[&code.to_uppercase()];
            next.push((code.clone(), cnb::convert_from_czk(amount_czk, rate, markup, Some(cas::decimal_digits(code)))));
        }
        next.extend(prices.iter().filter(|(c, _)| c != "czk" && !convertible.contains(c)).cloned());
        let unchanged = next.iter().all(|(c, a)| prices.iter().any(|(pc, pa)| pc == c && pa == a));
        if unchanged && next.len() == prices.len() {
            continue;
        }
        updates.push((v.clone(), next));
    }

    let mut written = 0;
    let mut written_variants: Vec<String> = vec![];
    for (i, chunk) in updates.chunks(25).enumerate() {
        let r: Result<()> = async {
            let mut tx = ctx.db.begin().await?;
            for (variant, next) in chunk {
                let Some(set): Option<String> = sqlx::query_scalar(
                    "select price_set_id from product_variant_price_set where variant_id = $1 and deleted_at is null order by created_at, id limit 1",
                )
                .bind(variant)
                .fetch_optional(&mut *tx)
                .await?
                else {
                    continue;
                };
                sqlx::query("delete from price where price_set_id = $1 and price_list_id is null and deleted_at is null")
                    .bind(&set)
                    .execute(&mut *tx)
                    .await?;
                for (currency, amount) in next {
                    sqlx::query(
                        "insert into price (id, price_set_id, currency_code, amount, raw_amount, rules_count) values ($1, $2, $3, $4::numeric, $5, 0)",
                    )
                    .bind(ids::entity_id("price"))
                    .bind(&set)
                    .bind(currency)
                    .bind(js_num_str(*amount))
                    .bind(json!({"value": js_num_str(*amount), "precision": 20}))
                    .execute(&mut *tx)
                    .await?;
                }
            }
            tx.commit().await?;
            Ok(())
        }
        .await;
        match r {
            Ok(()) => {
                written += chunk.len();
                written_variants.extend(chunk.iter().map(|(v, _)| v.clone()));
            }
            Err(e) => tracing::error!("[cnb] Zápis cen selhal u dávky {}: {e}", i + 1),
        }
    }
    // `product-sale-refresh` na `product-variant.updated` (za každou variantu).
    let mut sale_refreshed = false;
    for v in &written_variants {
        let product: Option<String> = sqlx::query_scalar("select product_id from product_variant where id = $1").bind(v).fetch_optional(&ctx.db).await?.flatten();
        let Some(product) = product else { continue };
        match crate::admin::write::pricelists::refresh_sale(&ctx.db, &product).await {
            Ok(true) => {
                tracing::info!("[sleva] Cena výrobku {product} se změnila — akční cena přepočtena.");
                sale_refreshed = true;
            }
            Ok(false) => {}
            Err(e) => tracing::warn!("[sleva] Přepočet slevy po změně {v} se nepodařil: {e:#}"),
        }
    }
    if sale_refreshed {
        products::revalidate_storefront(ctx, "product-sale.refreshed").await;
    }
    tracing::info!(
        "[cnb] Kurzy z {}: přepočteno {written} variant do měn {}{}; beze změny {}.",
        sheet.date,
        convertible.join(", ").to_uppercase(),
        if markup != 0.0 { format!(" (přirážka {} %)", js_num_str(markup)) } else { String::new() },
        variants.len() - updates.len()
    );
    Ok(written > 0)
}

/// `sync-currency-prices`.
pub async fn sync_currency_prices(ctx: &Ctx) -> Result<()> {
    if sync_prices(ctx).await? {
        // Za odběratele `revalidate-storefront` na `product-variant.updated`.
        products::revalidate_storefront(ctx, "product-variant.updated").await;
    }
    // Doprava do zahraničí — lístek se stahuje znovu (jako v TS).
    match fetch_sheet(ctx).await {
        Err(e) => tracing::error!("[cnb] Přepočet dopravy do zahraničí selhal: {e}"),
        Ok(sheet) => match refresh_international_shipping_rates(ctx, &sheet).await {
            Ok(0) => {}
            Ok(n) => tracing::info!("[cnb] Doprava do zahraničí přepočtena kurzem z {} ({n} zemí).", sheet.date),
            Err(e) => tracing::error!("[cnb] Přepočet dopravy do zahraničí selhal: {e}"),
        },
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// cp-cenik-zive

const NS: &str = "_calcsspconsignment_WAR_calcsspportlet_";
const QUERY_BASE: &str = "?p_p_id=calcsspconsignment_WAR_calcsspportlet&p_p_lifecycle=2&p_p_state=normal&p_p_mode=view&p_p_cacheability=cacheLevelPage&p_p_col_id=column-1&p_p_col_count=1&p_p_resource_id=";

fn kalkulacka_url() -> String {
    std::env::var("CP_KALKULACKA_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "https://www.postaonline.cz/kalkulacka-postovneho".into())
}

/// `encodeURIComponent`.
fn encode_uri_component(s: &str) -> String {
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

fn headers(r: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    r.header("user-agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36")
        .header("x-requested-with", "XMLHttpRequest")
        .header("accept", "application/json")
        .header("accept-language", "cs-CZ,cs;q=0.9")
        .header("referer", "https://www.postaonline.cz/kalkulacka-postovneho")
}

/// Pauza mezi dotazy (1,5–3 s, náhodně).
fn nahodna_pauza() -> Duration {
    let r = u16::from_le_bytes(ids::random_bytes::<2>()) as f64 / 65535.0;
    Duration::from_millis((1500.0 + r * 1500.0) as u64)
}

/// `dotaz(url, init, {pokusy: 3}, zadnyProduktJePrazdno)`.
async fn dotaz(ctx: &Ctx, url: &str, post: bool, zadny_produkt_je_prazdno: bool) -> Result<Value, String> {
    let mut posledni = String::new();
    for pokus in 1..=3u64 {
        let req = if post {
            headers(ctx.http.post(url)).header("content-type", "application/json").body("{}")
        } else {
            headers(ctx.http.get(url))
        };
        let r: Result<Value, String> = async {
            let res = req.timeout(Duration::from_secs(20)).send().await.map_err(|e| e.to_string())?;
            let status = res.status();
            let text = res.text().await.map_err(|e| e.to_string())?;
            let json: Value = serde_json::from_str(&text).map_err(|_| {
                let ukazka: String = text.chars().take(120).collect();
                let ukazka = regex::Regex::new(r"\s+").expect("regex").replace_all(&ukazka, " ").to_string();
                format!("odpověď není JSON (HTTP {}): {ukazka}", status.as_u16())
            })?;
            if status.is_success() {
                return Ok(json);
            }
            let msg = json.pointer("/error/0/value").map(|v| match v {
                Value::String(s) => s.clone(),
                o => o.to_string(),
            });
            if zadny_produkt_je_prazdno && msg.as_deref().unwrap_or("").contains("neodpovídá") {
                return Ok(json!({"parcelProducts": [], "expressProducts": []}));
            }
            let text_or = msg.unwrap_or(text);
            Err(format!("HTTP {}: {}", status.as_u16(), text_or.chars().take(120).collect::<String>()))
        }
        .await;
        match r {
            Ok(v) => return Ok(v),
            Err(e) => posledni = e,
        }
        if pokus < 3 {
            tokio::time::sleep(Duration::from_millis(3000 * pokus)).await;
        }
    }
    Err(if posledni.is_empty() { "bez odpovědi".into() } else { posledni })
}

/// `stahniZemi(country)` → služba → [[kg, cena]] (pořadí služeb jako v odpovědích).
async fn stahni_zemi(ctx: &Ctx, country: &str) -> Result<Map<String, Value>, String> {
    let code = country.to_uppercase();
    let base = format!("{}{QUERY_BASE}", kalkulacka_url());
    let weights = dotaz(ctx, &format!("{base}weights&{NS}targetCountry={code}&{NS}type=1"), false, false).await?;
    let mut vahy: Vec<String> = weights.as_object().map(|o| o.keys().cloned().collect()).unwrap_or_default();
    let num = |s: &str| s.trim().parse::<f64>().unwrap_or(f64::NAN);
    vahy.sort_by(|a, b| num(a).partial_cmp(&num(b)).unwrap_or(std::cmp::Ordering::Equal));
    let mut sluzby: Map<String, Value> = Map::new();
    for vaha in &vahy {
        tokio::time::sleep(nahodna_pauza()).await;
        let form = json!({
            "type": 1, "targetCountry": code, "size": null, "weight": vaha, "insuranceAmount": 1,
            "length": "", "width": "", "height": "", "dimensions": "", "weightUnits": "1", "insurance": "0",
            "confirmation": true, "hasCustomerCard": false, "nonStandard": false, "eData": false, "dimensionsUnits": "1",
        });
        let url = format!("{base}consignments&{NS}data={}", encode_uri_component(&form.to_string()));
        let json = dotaz(ctx, &url, true, true).await?;
        let products = json.get("parcelProducts").and_then(Value::as_array).into_iter().flatten()
            .chain(json.get("expressProducts").and_then(Value::as_array).into_iter().flatten());
        for p in products {
            let nazev = p.get("productName").map(|v| match v { Value::String(s) => s.trim().to_string(), Value::Null => String::new(), o => o.to_string() }).unwrap_or_default();
            let cena = crate::provoz::customer_email::to_number(p.get("roundedPriceWithVat"));
            let cena_ok = matches!(p.get("roundedPriceWithVat"), Some(Value::Number(_)) | Some(Value::String(_)));
            if nazev.is_empty() || !cena_ok || !cena.is_finite() || cena <= 0.0 {
                continue;
            }
            let tiers = sluzby.entry(nazev).or_insert_with(|| json!([]));
            if let Some(a) = tiers.as_array_mut() {
                a.push(json!([crate::db::num_json(num(vaha)), crate::db::num_json(cena)]));
            }
        }
    }
    for tiers in sluzby.values_mut() {
        if let Some(a) = tiers.as_array_mut() {
            a.sort_by(|x, y| x[0].as_f64().partial_cmp(&y[0].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
        }
    }
    Ok(sluzby)
}

/// `rozdilCeniku(stary, novy)` → (počet, ukázka).
fn rozdil_ceniku(stary: &Map<String, Value>, novy: &Map<String, Value>) -> (usize, Vec<String>) {
    let (mut pocet, mut ukazka) = (0, vec![]);
    for (country, sluzby) in novy {
        for (sluzba, stupne) in sluzby.as_object().into_iter().flatten() {
            for t in stupne.as_array().into_iter().flatten() {
                let (kg, cena) = (&t[0], &t[1]);
                let predtim = stary
                    .get(country)
                    .and_then(|c| c.get(sluzba))
                    .and_then(Value::as_array)
                    .and_then(|a| a.iter().find(|x| x[0].as_f64() == kg.as_f64()))
                    .map(|x| x[1].clone());
                if let Some(p) = predtim {
                    if p.as_f64() != cena.as_f64() {
                        pocet += 1;
                        if ukazka.len() < 8 {
                            ukazka.push(format!("{} {sluzba} do {kg} kg: {p} → {cena} Kč", country.to_uppercase()));
                        }
                    }
                }
            }
        }
    }
    (pocet, ukazka)
}

/// `obnovCenikCp`.
pub(crate) async fn obnov_cenik_cp(ctx: &Ctx) -> Result<()> {
    let Some((id, data)) = find_international_option(ctx).await? else {
        tracing::info!("[cp-cenik] Doprava do zahraničí ještě není uložená — ceník se nestahuje.");
        return Ok(());
    };
    let rows = list_foreign_countries(ctx).await?;
    let mut countries: Vec<String> = vec![];
    for r in &rows {
        if !countries.contains(&r.country_code) {
            countries.push(r.country_code.clone());
        }
    }
    let start = std::time::Instant::now();
    let mut zeme = Map::new();
    let mut chyby: Vec<(String, String)> = vec![];
    for c in &countries {
        match stahni_zemi(ctx, c).await {
            Ok(d) => {
                tracing::info!("[cp-cenik] {}: {} služeb", c.to_uppercase(), d.len());
                zeme.insert(c.to_lowercase(), Value::Object(d));
            }
            Err(e) => {
                tracing::info!("[cp-cenik] {}: CHYBA — {e}", c.to_uppercase());
                chyby.push((c.to_lowercase(), e));
            }
        }
    }
    let aktualni = find_international_option(ctx).await?.map(|o| o.1).unwrap_or(data);
    let predtim: Map<String, Value> = aktualni.pointer("/cenik_zive/countries").and_then(Value::as_object).cloned().unwrap_or_default();
    let srovnani: Map<String, Value> =
        zeme.keys().map(|c| (c.clone(), predtim.get(c).cloned().unwrap_or_else(|| Value::Object(zaloha_zeme(c))))).collect();
    let (pocet, ukazka) = rozdil_ceniku(&srovnani, &zeme);
    let ted = crate::db::iso(ctx.now());
    let mut novy = aktualni.as_object().cloned().unwrap_or_default();
    let cenik_zive = if !zeme.is_empty() {
        let mut all = predtim.clone();
        for (k, v) in &zeme {
            all.insert(k.clone(), v.clone());
        }
        json!({"fetched_at": ted, "countries": all})
    } else {
        aktualni.get("cenik_zive").filter(|v| !v.is_null()).cloned().unwrap_or(Value::Null)
    };
    novy.insert("cenik_zive".into(), cenik_zive);
    novy.insert(
        "cenik_stav".into(),
        json!({"checked_at": ted, "ok": chyby.is_empty(), "chyby": chyby.iter().map(|(c, e)| json!({"country": c, "chyba": e})).collect::<Vec<_>>()}),
    );
    write_option_data(ctx, &id, &Value::Object(novy)).await?;
    tracing::info!(
        "[cp-cenik] Hotovo za {} s: staženo {}/{} zemí, chyb {}, změněných cen {pocet}.",
        start.elapsed().as_secs(),
        zeme.len(),
        countries.len(),
        chyby.len()
    );
    let den = &ted[..10];
    if !chyby.is_empty() {
        let posledni = aktualni
            .pointer("/cenik_zive/fetched_at")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|t| {
                let p = cas::prague(t.with_timezone(&Utc));
                format!("{} {}:{:02}:{:02}", cas::cs_date(p), p.hour(), p.minute(), p.second())
            })
            .unwrap_or_else(|| "tabulky z 19. 11. 2026".into());
        let input = MerchantNotification {
            key: format!("cp-cenik-chyba:{den}"),
            title: format!("Ceník České pošty do zahraničí se nepodařilo stáhnout ({} z {} zemí)", chyby.len(), countries.len()),
            description: Some(format!(
                "{}\n\nPokladna dál počítá dopravu do těchto zemí z posledních dat ({posledni}). Další pokus proběhne příští noc v 1:00, nebo ručně v Nastavení obchodu › Doprava a platba › „Stáhnout ceník teď“.",
                chyby.iter().map(|(c, e)| format!("{}: {e}", c.to_uppercase())).collect::<Vec<_>>().join("\n")
            )),
            audience: Some(Audience::Dev),
            urgent: true,
            email: true,
            souhrn: true,
            ..Default::default()
        };
        let _ = notify::notify_merchant(ctx, &input).await;
    }
    if pocet > 0 {
        let input = MerchantNotification {
            key: format!("cp-cenik-zmena:{den}"),
            title: format!("Česká pošta změnila ceník do zahraničí ({pocet} cen)"),
            description: Some(format!(
                "{}{}\n\nPokladna už počítá s novými cenami.",
                ukazka.join("\n"),
                if pocet > ukazka.len() { "\n…" } else { "" }
            )),
            audience: Some(Audience::Dev),
            email: true,
            souhrn: true,
            ..Default::default()
        };
        let _ = notify::notify_merchant(ctx, &input).await;
    }
    Ok(())
}

/// `cp-cenik-zive` — běží každou celou hodinu, pracuje jen když je v Praze 1:00;
/// do deníku jde jen skutečný běh (proto bez obalu v rozvrhu).
pub async fn cp_cenik_zive(ctx: &Ctx) -> Result<()> {
    if cas::prague(ctx.now()).hour() != 1 {
        return Ok(());
    }
    static BEZI: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if BEZI.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Ok(());
    }
    let r = hlidka::s_ulohou(ctx, "cp-cenik-zive", || obnov_cenik_cp(ctx)).await;
    BEZI.store(false, std::sync::atomic::Ordering::SeqCst);
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_like_js() {
        assert_eq!(
            encode_uri_component(&json!({"a": null, "b": "0.5", "c": true, "d": ""}).to_string()),
            "%7B%22a%22%3Anull%2C%22b%22%3A%220.5%22%2C%22c%22%3Atrue%2C%22d%22%3A%22%22%7D"
        );
        assert_eq!(cp_country_name("de"), "Německo");
        assert_eq!(cp_country_name("xx"), "XX");
        assert!(!zaloha_zeme("de").is_empty());
    }

    #[test]
    fn price_diff_sample() {
        let stary = json!({"de": {"EMS": [[1, 500], [2, 600]]}}).as_object().cloned().unwrap();
        let novy = json!({"de": {"EMS": [[1, 520], [2, 600], [5, 900]]}}).as_object().cloned().unwrap();
        assert_eq!(rozdil_ceniku(&stary, &novy), (1, vec!["DE EMS do 1 kg: 500 → 520 Kč".to_string()]));
    }
}
