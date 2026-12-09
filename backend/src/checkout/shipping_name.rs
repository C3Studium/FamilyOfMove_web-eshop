//! Název zahraniční dopravy objednávky — `ensureInternationalOrderMethodName`
//! (`backend/src/lib/international-shipping.ts`, subscriber `international-shipping-name`):
//! doprava „Česká pošta – na adresu zahraničí“ dostane jméno služby ČP, kterou
//! kalkulačka vybrala (`Česká pošta – Standardní balík do zahraničí - prioritní (do 5 kg)`).
//!
//! Kalkulačka (`lib/cp-kalkulacka`, `lib/international-shipping-price.ts`): hmotnost zásilky
//! ze součtu výrobků (`ship_weight_g`) nebo průměrná, nejlevnější povolená služba podle
//! ceníku ČP (živý z nastavení dopravy, jinak `assets/cp-kalkulacka.json`).

use std::sync::OnceLock;

use serde_json::{json, Value};

use super::graph;
use crate::{
    cart::project::truthy_js,
    provoz::{customer_email::is_service_line, Ctx},
};

pub const OPTION_NAME: &str = "Česká pošta – na adresu zahraničí";
const FALLBACK_ORDER: &[&str] = &[
    "Standardní balík do zahraničí - prioritní",
    "Standardní balík do zahraničí - ekonomický",
    "Obchodní balík do zahraničí",
    "EMS do zahraničí",
];

fn data() -> &'static Value {
    static D: OnceLock<Value> = OnceLock::new();
    D.get_or_init(|| serde_json::from_str(include_str!("../../assets/cp-kalkulacka.json")).expect("cp-kalkulacka.json"))
}

fn services() -> Vec<String> {
    data()["services"].as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn tiers(country: &str, service: &str, zive: Option<&Value>) -> Vec<(f64, f64)> {
    let code = country.to_lowercase();
    let parse = |v: &Value| v.as_array().map(|a| a.iter().filter_map(|t| Some((t.get(0)?.as_f64()?, t.get(1)?.as_f64()?))).collect()).unwrap_or_default();
    if let Some(live) = zive.and_then(|z| z.get(&code)).filter(|l| !l.is_null()) {
        return live.get(service).map(parse).unwrap_or_default();
    }
    let Some(i) = services().iter().position(|s| s == service) else { return vec![] };
    data()["countries"][&code]["s"].get(i.to_string()).map(parse).unwrap_or_default()
}

fn services_for(country: &str, zive: Option<&Value>) -> Vec<String> {
    match zive.and_then(|z| z.get(country.to_lowercase())).and_then(Value::as_object) {
        Some(live) => live.keys().cloned().collect(),
        None => services(),
    }
}

/// `cpCheapest` → (služba, do kg, cena Kč).
pub fn cp_cheapest(country: &str, kg: f64, allowed: &[String], zive: Option<&Value>) -> Option<(String, f64, f64)> {
    if !(kg.is_finite() && kg > 0.0) {
        return None;
    }
    let mut known = services();
    for s in services_for(country, zive) {
        if !known.contains(&s) {
            known.push(s);
        }
    }
    let pool: Vec<String> = if allowed.is_empty() { known.clone() } else { allowed.iter().filter(|s| known.contains(s)).cloned().collect() };
    let mut order: Vec<String> = FALLBACK_ORDER.iter().filter(|n| pool.iter().any(|p| p == *n)).map(|s| s.to_string()).collect();
    order.extend(pool.iter().filter(|p| !FALLBACK_ORDER.contains(&p.as_str())).cloned());
    let mut best: Option<(String, f64, f64)> = None;
    for name in order {
        if let Some((up, price)) = tiers(country, &name, zive).into_iter().find(|(up, _)| up + 1e-9 >= kg) {
            if best.as_ref().is_none_or(|b| price < b.2) {
                best = Some((name, up, price));
            }
        }
    }
    best
}

fn round3(x: f64) -> f64 {
    (x * 1000.0 + 0.5).floor() / 1000.0
}

/// `parcelWeightOf(items, settings).kg`.
pub fn parcel_kg(items: &[Value], option: &Value) -> f64 {
    let qty = |i: &Value| {
        let q = match i.get("quantity") {
            Some(Value::Object(o)) => o.get("numeric").or(o.get("value")).and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0.0),
            Some(v) => crate::provoz::customer_email::to_number(Some(v)),
            None => 0.0,
        };
        if q.is_finite() && q > 0.0 { q } else { 0.0 }
    };
    let goods: Vec<&Value> = items
        .iter()
        .filter(|i| !i.is_null() && !is_service_line(i) && (truthy_js(&i["product_id"]) || truthy_js(&i["variant_id"])) && qty(i) > 0.0)
        .collect();
    let num = |v: &Value| v.as_f64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).unwrap_or(0.0);
    let fallback = if num(&option["parcel_weight_kg"]) > 0.0 { num(&option["parcel_weight_kg"]) } else { 3.0 };
    let grams: Vec<f64> = goods.iter().map(|i| num(i.get("metadata").and_then(|m| m.get("ship_weight_g")).unwrap_or(&Value::Null))).collect();
    if goods.is_empty() || grams.iter().any(|g| !(*g > 0.0)) {
        return round3(fallback);
    }
    let summed: f64 = goods.iter().zip(&grams).map(|(i, g)| g * qty(i) / 1000.0).sum();
    let packaging = if num(&option["packaging_kg"]) > 0.0 { num(&option["packaging_kg"]) } else { 0.0 };
    round3(summed + packaging)
}

/// `internationalQuoteFor(...)` → `Some((služba, do kg))` (služba `None` = ruční cena).
fn quote(option: &Value, country: &str, kg: f64) -> Option<(Option<String>, Option<f64>)> {
    let country = country.trim().to_lowercase();
    if country.is_empty() || !option["countries"].as_array().is_some_and(|a| a.iter().any(|c| c.as_str() == Some(country.as_str()))) {
        return None;
    }
    let manual = option["overrides_czk"].get(&country).and_then(Value::as_f64).filter(|v| *v != 0.0);
    let allowed: Vec<String> = option["services"].as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_string)).collect()).unwrap_or_default();
    let q = if manual.is_some() { None } else { cp_cheapest(&country, kg, &allowed, option.get("cenik_zive").and_then(|c| c.get("countries"))) };
    let price = manual.or(q.as_ref().map(|q| q.2));
    if !price.is_some_and(|p| p > 0.0) {
        return None;
    }
    let currency = option["currency_by_country"].get(&country).map(crate::body::js_string).unwrap_or_default().to_lowercase();
    if currency.is_empty() {
        return None;
    }
    if currency != "czk" {
        let rate = &option["rates"][currency.to_uppercase()];
        if !rate.get("rate").and_then(Value::as_f64).is_some_and(|r| r > 0.0) {
            return None;
        }
    }
    Some((q.as_ref().map(|q| q.0.clone()), q.as_ref().map(|q| q.1)))
}

/// `internationalMethodName(quote)`.
pub fn method_name(service: Option<&str>, up_to_kg: Option<f64>) -> String {
    match service {
        Some(s) if !s.is_empty() => {
            let kg = up_to_kg.filter(|k| *k != 0.0).map(|k| format!(" (do {} kg)", crate::db::num_json((k * 10.0 + 0.5).floor() / 10.0).to_string().replace('.', ","))).unwrap_or_default();
            format!("Česká pošta – {s}{kg}")
        }
        _ => OPTION_NAME.into(),
    }
}

/// `ensureInternationalOrderMethodName` — nikdy nevyhodí.
pub async fn ensure_international_method_name(ctx: &Ctx, order_id: &str) -> Option<String> {
    match inner(ctx, order_id).await {
        Ok(n) => n,
        Err(e) => {
            tracing::warn!("[zahraničí] Název dopravy objednávky {order_id} se nepodařilo srovnat: {e}");
            None
        }
    }
}

async fn inner(ctx: &Ctx, order_id: &str) -> anyhow::Result<Option<String>> {
    let Some(order) = graph::order(&ctx.db, order_id, &["id", "shipping_address.country_code", "items.*", "shipping_methods.id", "shipping_methods.name", "shipping_methods.shipping_option_id"]).await? else { return Ok(None) };
    let methods: Vec<Value> = order.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default().into_iter().filter(|m| truthy_js(&m["shipping_option_id"])).collect();
    if methods.is_empty() {
        return Ok(None);
    }
    let items: Vec<Value> = order
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mut i| {
            let q = crate::provoz::customer_email::line_quantity_of(&i);
            i["quantity"] = json!(q);
            i
        })
        .collect();
    let country = order.get("shipping_address").and_then(|a| a.get("country_code")).and_then(Value::as_str).unwrap_or("").to_string();
    for m in methods {
        let oid = m["shipping_option_id"].as_str().unwrap_or("");
        let data: Option<Value> = sqlx::query_scalar("select data from shipping_option where id = $1").bind(oid).fetch_optional(&ctx.db).await?.flatten();
        let Some(data) = data.filter(|d| d.get("international").and_then(Value::as_bool) == Some(true)) else { continue };
        let kg = parcel_kg(&items, &data);
        let (service, up) = quote(&data, &country, kg).unwrap_or((None, None));
        let name = method_name(service.as_deref(), up);
        if Some(name.as_str()) != m["name"].as_str() {
            sqlx::query("update order_shipping_method set name = $2, updated_at = now() where id = $1").bind(m["id"].as_str().unwrap_or("")).bind(&name).execute(&ctx.db).await?;
        }
        return Ok(Some(name));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_and_cheapest() {
        assert_eq!(method_name(None, None), OPTION_NAME);
        assert_eq!(method_name(Some("EMS do zahraničí"), Some(2.0)), "Česká pošta – EMS do zahraničí (do 2 kg)");
        assert_eq!(method_name(Some("X"), Some(0.5)), "Česká pošta – X (do 0,5 kg)");
        let q = cp_cheapest("sk", 2.0, &[], None).expect("Slovensko má ceník");
        assert!(q.1 >= 2.0 && q.2 > 0.0);
    }
}
