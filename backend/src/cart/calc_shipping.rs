//! Počítaná cena dopravy — `calculatePrice` poskytovatele České pošty
//! (`modules/ceskaPostaFulfillment/service.ts`):
//!
//! - **tuzemsko** (`lib/shipping-rates.ts`): skupina cen podle id volby, třída
//!   zásilky z razítek řádků (`ship_class`, `ship_fragile`), příplatek za křehké;
//! - **zahraničí** (`lib/international-shipping-price.ts`, `lib/cp-kalkulacka`):
//!   hmotnost košíku (součet `ship_weight_g`, jinak průměr z dat volby) →
//!   nejlevnější služba ČP pro zemi (živý ceník z dat volby, jinak tabulka
//!   z 19. 11. 2026) nebo ruční cena → měna regionu země kurzem z dat volby.
//!   Bez ceny chyba — volba se v pokladně nenabídne.
//!
//! Tabulka ČP je tatáž, kterou čte job `cp-cenik-zive` (`jobs/cp_kalkulacka.json`,
//! vygenerovaná z `lib/cp-kalkulacka/data.ts`).

use serde_json::{Map, Value};

use super::model::Obj;

/// Kontext řádku pro výpočet (`items` po `filterCartItemsByShippingProfile`).
pub type Line = Obj;

const CP_FALLBACK_ORDER: [&str; 4] = [
    "Standardní balík do zahraničí - prioritní",
    "Standardní balík do zahraničí - ekonomický",
    "Obchodní balík do zahraničí",
    "EMS do zahraničí",
];
pub const INTERNATIONAL_OPTION_NAME: &str = "Česká pošta – na adresu zahraničí";

struct CpData {
    fetched_at: String,
    services: Vec<String>,
    countries: Map<String, Value>,
}

/// `cpServices()` — služby v ceníku (pořadí tabulky).
pub(crate) fn cp_services() -> Vec<String> {
    cp_data().services.clone()
}

/// `cpFetchedAt()` — kdy se tabulka zálohy stáhla.
pub(crate) fn cp_fetched_at() -> String {
    cp_data().fetched_at.clone()
}

fn cp_data() -> &'static CpData {
    static DATA: std::sync::OnceLock<CpData> = std::sync::OnceLock::new();
    DATA.get_or_init(|| {
        let v: Value = serde_json::from_str(include_str!("../jobs/cp_kalkulacka.json")).expect("cp_kalkulacka.json");
        CpData {
            fetched_at: v["fetched_at"].as_str().unwrap_or_default().to_string(),
            services: v["services"].as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect()).unwrap_or_default(),
            countries: v["countries"].as_object().cloned().unwrap_or_default(),
        }
    })
}

/// `Number(x)` z JS (`undefined` → NaN).
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(a)) if a.is_empty() => 0.0,
        Some(Value::Array(a)) if a.len() == 1 => js_number(a.first()),
        Some(_) => f64::NAN,
    }
}

/// `Math.round` z JS.
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

pub fn is_international(data: &Value) -> bool {
    data.get("international") == Some(&Value::Bool(true))
}

// ── tuzemsko ─────────────────────────────────────────────────────────────────────────

/// `rateGroupOf` → výchozí ceny skupiny (`DEFAULT_RATES`).
fn default_rates(option_data: &Value) -> Map<String, Value> {
    let id = option_data.get("id").map(crate::body::js_string).unwrap_or_default();
    let code = option_data.get("service_code").map(crate::body::js_string).unwrap_or_default();
    let (small, large, fragile, poukaz) = if id == "balikovna" || code == "NB" {
        (60, 60, Value::Null, 60)
    } else {
        (90, 130, Value::from(60), 90)
    };
    let mut m = Map::new();
    m.insert("small".into(), Value::from(small));
    m.insert("large".into(), Value::from(large));
    m.insert("fragile".into(), fragile);
    m.insert("poukaz".into(), Value::from(poukaz));
    m
}

/// `money(value, fallback)`.
fn money(v: Option<&Value>, fallback: f64) -> f64 {
    let n = js_number(v);
    if n.is_finite() && n >= 0.0 {
        n
    } else {
        fallback
    }
}

/// Balné a doběrečné nejsou zboží v balíku (`shipping-rates.ts`).
fn is_rate_service_line(l: &Line) -> bool {
    let meta = l.get("metadata");
    truthy(meta.and_then(|m| m.get("packaging_fee"))) || truthy(meta.and_then(|m| m.get("dobirka_fee")))
}

/// `shipmentPrice(rates, lines)` s `rates = {...DEFAULT_RATES[skupina], ...optionData.rates}`.
pub fn domestic_price(option_data: &Value, items: &[Line]) -> f64 {
    let mut rates = default_rates(option_data);
    if let Some(Value::Object(own)) = option_data.get("rates") {
        for (k, v) in own {
            rates.insert(k.clone(), v.clone());
        }
    }
    let small = money(rates.get("small"), 0.0);
    let large = money(rates.get("large"), small);
    let goods: Vec<&Line> = items
        .iter()
        .filter(|l| !is_rate_service_line(l) && l.get("requires_shipping") != Some(&Value::Bool(false)))
        .collect();
    let classes: Vec<String> = goods
        .iter()
        .map(|l| {
            let st = l.get("metadata").and_then(|m| m.get("ship_class")).map(crate::body::js_string).unwrap_or_default();
            if ["male", "velke", "poukaz"].contains(&st.as_str()) {
                st
            } else {
                "male".into()
            }
        })
        .collect();
    let mut base = small;
    if !classes.is_empty() && classes.iter().all(|c| c == "poukaz") {
        base = money(rates.get("poukaz"), small);
    } else if classes.iter().any(|c| c == "velke") {
        base = large;
    }
    let fragile = goods.iter().any(|l| l.get("metadata").and_then(|m| m.get("ship_fragile")) == Some(&Value::Bool(true)));
    let surcharge = if fragile { money(rates.get("fragile"), 0.0) } else { 0.0 };
    js_round((base + surcharge) * 100.0) / 100.0
}

// ── zahraničí ────────────────────────────────────────────────────────────────────────

/// `cpTiers(country, service, zive)`.
pub(crate) fn cp_tiers(country: &str, service: &str, zive: Option<&Value>) -> Vec<(f64, f64)> {
    let code = country.to_lowercase();
    let parse = |v: Option<&Value>| -> Vec<(f64, f64)> {
        v.and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|t| Some((t.get(0)?.as_f64()?, t.get(1)?.as_f64()?))).collect())
            .unwrap_or_default()
    };
    if let Some(live) = zive.and_then(|z| z.get(&code)).filter(|l| !l.is_null()) {
        return parse(live.get(service));
    }
    let d = cp_data();
    let Some(i) = d.services.iter().position(|s| s == service) else { return vec![] };
    parse(d.countries.get(&code).and_then(|c| c.pointer(&format!("/s/{i}"))))
}

pub(crate) fn services_for(country: &str, zive: Option<&Value>) -> Vec<String> {
    match zive.and_then(|z| z.get(country.to_lowercase())).and_then(Value::as_object) {
        Some(live) => live.keys().cloned().collect(),
        None => cp_data().services.clone(),
    }
}

/// `cpCheapest` → (cena Kč, služba, stupeň „do kg“).
pub(crate) fn cp_cheapest(country: &str, kg: f64, services: &[String], zive: Option<&Value>) -> Option<(f64, String, f64)> {
    if !(kg.is_finite() && kg > 0.0) {
        return None;
    }
    let mut known: Vec<String> = cp_data().services.clone();
    for s in services_for(country, zive) {
        if !known.contains(&s) {
            known.push(s);
        }
    }
    let pool: Vec<String> = if services.is_empty() { known.clone() } else { services.to_vec() }.into_iter().filter(|n| known.contains(n)).collect();
    let mut order: Vec<String> = CP_FALLBACK_ORDER.iter().filter(|n| pool.iter().any(|p| p == *n)).map(|s| s.to_string()).collect();
    order.extend(pool.iter().filter(|n| !CP_FALLBACK_ORDER.contains(&n.as_str())).cloned());
    let mut best: Option<(f64, String, f64)> = None;
    for name in order {
        if let Some((up_to, price)) = cp_tiers(country, &name, zive).into_iter().find(|(up, _)| up + 1e-9 >= kg) {
            if best.as_ref().is_none_or(|b| price < b.0) {
                best = Some((price, name, up_to));
            }
        }
    }
    best
}

/// `parcelWeightOf(items, option)` → kg.
pub fn parcel_weight(items: &[Line], option: &Value) -> f64 {
    let quantity = |l: &Line| {
        let q = js_number(l.get("quantity"));
        if q.is_finite() && q > 0.0 {
            q
        } else {
            0.0
        }
    };
    let is_service = |l: &Line| {
        let meta = l.get("metadata");
        let packaging = meta.and_then(|m| m.get("packaging_fee")) == Some(&Value::Bool(true));
        packaging || (truthy(meta.and_then(|m| m.get("dobirka_fee"))) && !truthy(l.get("variant_id")) && !truthy(l.get("product_id")))
    };
    let goods: Vec<&Line> = items
        .iter()
        .filter(|l| !is_service(l) && (truthy(l.get("product_id")) || truthy(l.get("variant_id"))) && quantity(l) > 0.0)
        .collect();
    let avg = js_number(option.get("parcel_weight_kg"));
    let fallback = if avg > 0.0 { avg } else { 3.0 };
    let grams: Vec<f64> = goods
        .iter()
        .map(|l| {
            let g = l.get("metadata").and_then(|m| m.get("ship_weight_g"));
            match g {
                None | Some(Value::Null) => 0.0,
                some => js_number(some),
            }
        })
        .collect();
    let round3 = |v: f64| js_round(v * 1000.0) / 1000.0;
    if goods.is_empty() || grams.iter().any(|g| !(*g > 0.0)) {
        return round3(fallback);
    }
    let summed: f64 = goods.iter().zip(grams.iter()).map(|(l, g)| g * quantity(l) / 1000.0).sum();
    let pk = js_number(option.get("packaging_kg"));
    round3(summed + if pk > 0.0 { pk } else { 0.0 })
}

/// `InternationalQuote`.
#[derive(Clone, Debug, PartialEq)]
pub struct Quote {
    pub price_czk: f64,
    pub service: Option<String>,
    pub up_to_kg: Option<f64>,
    pub currency_code: String,
    pub amount: f64,
}

/// `internationalQuoteFor(data, country, kg)`.
pub fn quote_for(option: &Value, country: Option<&str>, kg: f64) -> Option<Quote> {
    if !is_international(option) {
        return None;
    }
    let country = country.unwrap_or("").trim().to_lowercase();
    let countries: Vec<String> = option.get("countries").and_then(Value::as_array).map(|a| a.iter().filter_map(|c| c.as_str().map(String::from)).collect()).unwrap_or_default();
    if country.is_empty() || !countries.contains(&country) {
        return None;
    }
    let manual = option.get("overrides_czk").and_then(|o| o.get(&country)).filter(|v| truthy(Some(v))).map(|v| js_number(Some(v)));
    let services: Vec<String> = option.get("services").and_then(Value::as_array).map(|a| a.iter().map(crate::body::js_string).collect()).unwrap_or_default();
    let zive = option.get("cenik_zive").and_then(|c| c.get("countries"));
    let quote = if manual.is_some() { None } else { cp_cheapest(&country, kg, &services, zive) };
    let price = manual.or(quote.as_ref().map(|q| q.0))?;
    if !(price > 0.0) {
        return None;
    }
    let currency = option.get("currency_by_country").and_then(|c| c.get(&country)).map(crate::body::js_string).unwrap_or_default().to_lowercase();
    if currency.is_empty() {
        return None;
    }
    let mut amount = price;
    if currency != "czk" {
        let rate = option.get("rates").and_then(|r| r.get(currency.to_uppercase()))?;
        let r = js_number(rate.get("rate"));
        if !(r > 0.0) {
            return None;
        }
        let per = {
            let a = js_number(rate.get("amount"));
            if a.is_nan() || a == 0.0 {
                1.0
            } else {
                a
            }
        };
        let markup_pct = match option.get("markup_percent") {
            None | Some(Value::Null) => 0.0,
            v => js_number(v),
        };
        let markup = 1.0 + markup_pct / 100.0;
        let digits = crate::jobs::cas::decimal_digits(&currency.to_uppercase());
        let raw = (price / (r / per)) * markup;
        let factor = 10f64.powi(digits as i32);
        amount = js_round(raw * factor) / factor;
    }
    Some(Quote {
        price_czk: price,
        service: quote.as_ref().map(|q| q.1.clone()),
        up_to_kg: quote.as_ref().map(|q| q.2),
        currency_code: currency,
        amount,
    })
}

/// `internationalMethodName(quote)`.
pub fn method_name(q: Option<&Quote>) -> String {
    match q.and_then(|q| q.service.as_ref().map(|s| (s, q.up_to_kg))) {
        Some((service, up_to)) => {
            let suffix = match up_to.filter(|u| *u != 0.0) {
                Some(u) => {
                    let v = js_round(u * 10.0) / 10.0;
                    let text = match crate::db::num_json(v) {
                        Value::Number(n) => n.to_string(),
                        _ => v.to_string(),
                    };
                    format!(" (do {} kg)", text.replace('.', ","))
                }
                None => String::new(),
            };
            format!("Česká pošta – {service}{suffix}")
        }
        None => INTERNATIONAL_OPTION_NAME.to_string(),
    }
}

/// `calculatePrice` poskytovatele ČP → (částka, s DPH). `Err` = text výjimky (jen zahraničí).
pub fn calculate(option_data: &Value, items: &[Line], country: Option<&str>) -> Result<(f64, bool), String> {
    if is_international(option_data) {
        let kg = parcel_weight(items, option_data);
        return match quote_for(option_data, country, kg) {
            Some(q) => Ok((q.amount, true)),
            None => Err(format!(
                "Do země {} Česká pošta takový balík z obchodu nevozí (chybí cena nebo je moc těžký).",
                country.unwrap_or("?").to_uppercase()
            )),
        };
    }
    Ok((domestic_price(option_data, items), true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(meta: Value, qty: i64) -> Line {
        json!({"product_id": "prod_1", "variant_id": "variant_1", "quantity": qty, "requires_shipping": true, "metadata": meta}).as_object().unwrap().clone()
    }

    #[test]
    fn domestic_classes_and_fragile() {
        let cp = json!({"id": "cp-address", "service_code": "DR"});
        assert_eq!(domestic_price(&cp, &[line(json!({}), 1)]), 90.0);
        assert_eq!(domestic_price(&cp, &[line(json!({"ship_class": "velke", "ship_fragile": true}), 1)]), 190.0);
        assert_eq!(domestic_price(&json!({"id": "balikovna"}), &[line(json!({"ship_fragile": true}), 1)]), 60.0);
        assert_eq!(domestic_price(&json!({"id": "cp-address", "rates": {"small": 99.5, "fragile": null}}), &[line(json!({"ship_fragile": true}), 1)]), 99.5);
        assert_eq!(domestic_price(&cp, &[line(json!({"ship_class": "poukaz"}), 1)]), 90.0);
    }

    #[test]
    fn international_weight_and_quote() {
        let opt = json!({"international": true, "countries": ["de", "at"], "overrides_czk": {"at": 650}, "parcel_weight_kg": 2, "packaging_kg": 0.3,
                         "currency_by_country": {"de": "eur", "at": "eur"}, "rates": {"EUR": {"amount": 1, "rate": 25}}, "services": []});
        let items = vec![line(json!({"ship_weight_g": 800}), 2), line(json!({"ship_weight_g": 450}), 1)];
        assert_eq!(parcel_weight(&items, &opt), 2.35);
        assert_eq!(parcel_weight(&[line(json!({}), 1)], &opt), 2.0);
        let at = quote_for(&opt, Some("AT"), 2.35).unwrap();
        assert_eq!((at.amount, at.service.clone()), (26.0, None));
        assert_eq!(method_name(Some(&at)), INTERNATIONAL_OPTION_NAME);
        let de = quote_for(&opt, Some("de"), 2.35).unwrap();
        assert!(de.service.is_some() && de.up_to_kg.is_some());
        assert!(method_name(Some(&de)).starts_with("Česká pošta – "));
        assert!(quote_for(&opt, Some("pl"), 2.0).is_none());
        assert!(calculate(&opt, &items, Some("pl")).unwrap_err().contains("Do země PL"));
    }
}
