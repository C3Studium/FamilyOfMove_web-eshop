//! E-maily zákazníkům z práce na pozadí — `backend/src/lib/customer-email.ts`
//! (`sendCustomerEmail`, `customerName`, `orderNumber`, `formatMoney`),
//! `lib/email-locale.ts` (jazyk), `lib/email-items.ts` (řádky do e-mailu)
//! a `lib/storefront-url.ts` (odkazy).
//!
//! Jazyky e-mailů jsou od 19. 11. jen dva: `cs` (CZ+SK) a `en` (ostatní).

use anyhow::Result;
use serde_json::{json, Map, Value};

use super::{
    notify::{self, NewNotification},
    Ctx,
};
use crate::jobs::cas::{cs_money, en_money};

/// Zdroj jazyka: metadata, země doručovací a fakturační adresy.
#[derive(Clone, Debug, Default)]
pub struct LocaleSource {
    pub metadata: Option<Value>,
    pub shipping_country: Option<String>,
    pub billing_country: Option<String>,
}

fn parse_language(v: Option<&Value>) -> Option<&'static str> {
    let s = v?.as_str()?.trim().to_lowercase();
    if s.is_empty() {
        return None;
    }
    let base = s.split(['-', '_']).next().unwrap_or("");
    Some(match base {
        "cz" | "cs" => "cs",
        "sk" => "sk",
        "pl" => "pl",
        "de" => "de",
        "en" => "en",
        _ => return None,
    })
}

fn collapse(l: &str) -> &'static str {
    if l == "cs" || l == "sk" { "cs" } else { "en" }
}

/// `languageForCountry`.
fn language_for_country(cc: Option<&str>) -> &'static str {
    let code = cc.map(|c| c.trim().to_lowercase()).unwrap_or_default();
    if code.len() != 2 || !code.chars().all(|c| c.is_ascii_lowercase()) {
        return "cs";
    }
    match code.as_str() {
        "cz" => "cs",
        "sk" => "sk",
        "pl" => "pl",
        "de" | "at" => "de",
        _ => "en",
    }
}

/// `emailLocaleOf(source)` → `cs` | `en`.
pub fn email_locale_of(src: &LocaleSource) -> &'static str {
    if let Some(l) = parse_language(src.metadata.as_ref().and_then(|m| m.get("locale"))) {
        return collapse(l);
    }
    let ship = src.shipping_country.as_deref().filter(|s| !s.is_empty());
    if let Some(s) = ship {
        if language_for_country(Some(s)) != "cs" {
            return collapse(language_for_country(Some(s)));
        }
    }
    collapse(language_for_country(src.billing_country.as_deref().or(ship)))
}

/// `formatEmailMoney(amount, currency, locale)`.
pub fn format_money(amount: f64, currency: Option<&str>, locale: &str) -> String {
    let code = currency.filter(|c| !c.is_empty()).unwrap_or("CZK").to_uppercase();
    if !amount.is_finite() {
        return "—".into();
    }
    if locale == "en" { en_money(amount, &code) } else { cs_money(amount, &code) }
}

/// `customerName(x)`: zákazník, doručovací, fakturační adresa, jinak oslovení.
pub fn customer_name(candidates: &[(Option<String>, Option<String>)]) -> String {
    for (first, last) in candidates {
        let name = [first, last].iter().filter_map(|x| x.as_deref()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
        let name = name.trim();
        if !name.is_empty() {
            return name.to_string();
        }
    }
    "Vážený zákazníku".into()
}

/// `storefrontBase()` (bez země z kontextu — joby ji nenastavují).
pub fn storefront_base(ctx: &Ctx) -> String {
    match &ctx.cfg.storefront_public_url {
        Some(b) if !b.is_empty() => format!("{}/{}", b.trim_end_matches('/'), ctx.cfg.storefront_country),
        _ => String::new(),
    }
}

pub fn order_link(ctx: &Ctx, order_id: &str) -> String {
    let b = storefront_base(ctx);
    if b.is_empty() || order_id.is_empty() { String::new() } else { format!("{b}/order/{order_id}/confirmed") }
}

pub fn cart_recover_link(ctx: &Ctx, cart_id: &str) -> String {
    let b = storefront_base(ctx);
    if b.is_empty() || cart_id.is_empty() { String::new() } else { format!("{b}/cart/recover/{cart_id}") }
}

/// `toNumber` z `lib/amount.ts`: číslo, text čísla, nebo BigNumber objekt.
pub fn to_number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|f| f.is_finite()).unwrap_or(0.0),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse::<f64>().ok().filter(|f| f.is_finite()).unwrap_or(0.0) }
        }
        Some(Value::Object(o)) => {
            let inner = ["value", "numeric_", "numeric", "raw_", "raw"].iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()));
            to_number(inner.or(Some(&json!(0))))
        }
        _ => 0.0,
    }
}

/// `lineQuantityOf(item)`.
pub fn line_quantity_of(item: &Value) -> f64 {
    for c in [item.get("quantity"), item.get("raw_quantity"), item.pointer("/detail/quantity"), item.pointer("/detail/raw_quantity")] {
        let n = to_number(c);
        if n > 0.0 {
            return n;
        }
    }
    0.0
}

fn meta_flag(item: &Value, key: &str) -> bool {
    match item.pointer(&format!("/metadata/{key}")) {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(_) => true,
    }
}

fn no_ref(item: &Value) -> bool {
    let empty = |k: &str| item.get(k).map(|v| v.is_null() || v.as_str() == Some("")).unwrap_or(true);
    empty("variant_id") && empty("product_id")
}

pub fn is_packaging_line(item: &Value) -> bool {
    meta_flag(item, "packaging_fee") && no_ref(item)
}

pub fn is_service_line(item: &Value) -> bool {
    is_packaging_line(item) || (meta_flag(item, "dobirka_fee") && no_ref(item))
}

fn packaging_variant_of(item: &Value) -> Option<String> {
    if !is_packaging_line(item) {
        return None;
    }
    let v = match item.pointer("/metadata/packaging_variant_id") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    (!v.is_empty()).then_some(v)
}

/// `withPackagingUnderProducts`: balné pod výrobek své varianty.
pub fn with_packaging_under_products(items: &[Value]) -> Vec<Value> {
    let packaging: Vec<usize> = (0..items.len()).filter(|i| is_packaging_line(&items[*i])).collect();
    let mut used = vec![false; items.len()];
    let mut out = vec![];
    for (i, item) in items.iter().enumerate() {
        if is_packaging_line(item) {
            continue;
        }
        out.push(item.clone());
        let vid = item.get("variant_id").and_then(Value::as_str).filter(|s| !s.is_empty());
        for &p in &packaging {
            if !used[p] && vid.is_some() && packaging_variant_of(&items[p]).as_deref() == vid {
                out.push(items[p].clone());
                used[p] = true;
            }
        }
        let _ = i;
    }
    out.extend(packaging.iter().filter(|p| !used[**p]).map(|p| items[*p].clone()));
    out
}

/// `localizedLineTitle(item, locale)` — bez paměti překladů Google (ta v Rustu
/// není; bez uloženého `title_en` zůstává český název).
pub fn localized_line_title(item: &Value, locale: &str) -> String {
    let czech = item
        .get("product_title")
        .filter(|v| !v.is_null())
        .or_else(|| item.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if locale == "cs" {
        return czech;
    }
    if let Some(s) = item.pointer(&format!("/metadata/title_{locale}")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        return s.to_string();
    }
    czech
}

pub(crate) fn service_title(title: &str, locale: &str) -> String {
    if locale == "cs" {
        return title.to_string();
    }
    let en = match title.trim() {
        "Balné" => Some("Packaging fee"),
        "Doběrečné" => Some("Cash on delivery fee"),
        "Poštovné" => Some("Postage"),
        "Doprava" => Some("Shipping"),
        "Záloha" => Some("Deposit"),
        "Služba" => Some("Service"),
        "Položka" => Some("Item"),
        _ => None,
    };
    if let Some(e) = en {
        return e.to_string();
    }
    match title.strip_prefix("Balné — ") {
        Some(rest) => format!("Packaging fee — {rest}"),
        None => title.to_string(),
    }
}

/// `emailLineItems({items, currency_code}, locale)`.
pub fn email_line_items(items: &[Value], currency: Option<&str>, locale: &str) -> Vec<Value> {
    if items.is_empty() {
        return vec![];
    }
    let mut variant_names: std::collections::HashMap<String, String> = Default::default();
    for item in items {
        if let Some(v) = item.get("variant_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            let n = localized_line_title(item, locale);
            if !n.is_empty() {
                variant_names.insert(v.to_string(), n);
            }
        }
    }
    let default_variant = regex::Regex::new(r"(?i)^(default\s+variant|default)$").expect("regex");
    let czech_default = regex::Regex::new(r"(?i)^(standardní|standard|výchozí)$").expect("regex");
    with_packaging_under_products(items)
        .iter()
        .map(|item| {
            let service = is_service_line(item);
            let quantity = line_quantity_of(item);
            let total = to_number(item.get("total"));
            let title = if service {
                if is_packaging_line(item) {
                    let product = packaging_variant_of(item).and_then(|v| variant_names.get(&v).cloned());
                    match (locale, product) {
                        ("cs", Some(p)) if !p.trim().is_empty() => format!("Balné — {}", p.trim()),
                        ("cs", _) => "Balné".to_string(),
                        (_, Some(p)) => format!("{} — {p}", service_title("Balné", locale)),
                        (_, None) => service_title("Balné", locale),
                    }
                } else {
                    let t = item.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
                    service_title(if t.is_empty() { "Služba" } else { &t }, locale)
                }
            } else {
                let t = localized_line_title(item, locale);
                if t.is_empty() { service_title("Položka", locale) } else { t }
            };
            let variant_raw = item.get("variant_title").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let variant = if locale != "cs" && czech_default.is_match(&variant_raw) { String::new() } else { variant_raw };
            let mut m = Map::new();
            m.insert("title".into(), json!(title));
            m.insert(
                "subtitle".into(),
                if !service && !variant.is_empty() && !default_variant.is_match(&variant) { json!(variant) } else { Value::Null },
            );
            m.insert("quantity".into(), if quantity > 0.0 { crate::db::num_json(quantity) } else { Value::Null });
            m.insert("amount".into(), json!(format_money(total, currency, locale)));
            m.insert(
                "thumbnail".into(),
                if service { Value::Null } else { item.get("thumbnail").cloned().unwrap_or(Value::Null) },
            );
            if service {
                m.insert("service".into(), json!(true));
            }
            Value::Object(m)
        })
        .collect()
}

/// Jedna zpráva pro zákazníka (`CustomerEmailInput`).
pub struct CustomerEmail {
    pub template: String,
    pub to: Option<String>,
    pub key: String,
    pub data: Map<String, Value>,
    pub order_id: Option<String>,
    pub locale: Option<&'static str>,
}

/// `storefrontCountryOf(order)`.
pub fn storefront_country_of(metadata: Option<&Value>, ship: Option<&str>, bill: Option<&str>) -> Option<String> {
    let cands = [metadata.and_then(|m| m.get("country_code")).and_then(Value::as_str), ship, bill];
    cands
        .into_iter()
        .flatten()
        .map(|c| c.trim().to_lowercase())
        .find(|c| c.len() == 2 && c.chars().all(|x| x.is_ascii_lowercase()))
}

/// Jazyk a země objednávky z databáze (`emailLocaleForOrder`, `storefrontCountryForOrder`).
pub async fn order_locale_source(ctx: &Ctx, order_id: &str) -> Option<LocaleSource> {
    let row: Option<(Option<Value>, Option<String>, Option<String>)> = sqlx::query_as(
        r#"select o.metadata, sa.country_code, ba.country_code from "order" o
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await
    .ok()
    .flatten();
    row.map(|(metadata, s, b)| LocaleSource { metadata, shipping_country: s, billing_country: b })
}

/// `sendCustomerEmail(container, input)` — `false` bez adresy.
pub async fn send_customer_email(ctx: &Ctx, input: CustomerEmail) -> Result<bool> {
    let recipient = input.to.as_deref().map(str::trim).unwrap_or("").to_string();
    if recipient.is_empty() {
        tracing::warn!("[emails] Přeskakuji „{}\" ({}) — objednávka nemá e-mailovou adresu.", input.template, input.key);
        return Ok(false);
    }
    let czech_only = input.template.starts_with("course-") || input.template.starts_with("activity-");
    let locale: Option<&str> = if czech_only {
        None
    } else if let Some(l) = input.locale {
        Some(l)
    } else if let Some(l) = crate::email::parse_email_locale(input.data.get("locale")) {
        Some(l)
    } else if let Some(id) = &input.order_id {
        Some(order_locale_source(ctx, id).await.map(|s| email_locale_of(&s)).unwrap_or("cs"))
    } else {
        None
    };
    let mut data = input.data;
    if let Some(l) = locale.filter(|l| *l != "cs") {
        let link_country = match (&input.order_id, data.contains_key("link_country")) {
            (Some(id), false) => order_locale_source(ctx, id).await.and_then(|s| {
                storefront_country_of(s.metadata.as_ref(), s.shipping_country.as_deref(), s.billing_country.as_deref())
            }),
            _ => None,
        };
        data.insert("locale".into(), json!(l));
        if let Some(c) = link_country {
            data.insert("link_country".into(), json!(c));
        }
    }
    notify::create_notifications(
        ctx,
        vec![NewNotification {
            to: recipient,
            channel: "email".into(),
            template: input.template.clone(),
            data: Value::Object(data),
            trigger_type: Some(input.template),
            resource_id: input.order_id.clone(),
            resource_type: input.order_id.map(|_| "order".to_string()),
            idempotency_key: Some(input.key),
            ..Default::default()
        }],
    )
    .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locale_rules() {
        let src = |m: Value, s: Option<&str>, b: Option<&str>| LocaleSource {
            metadata: Some(m),
            shipping_country: s.map(String::from),
            billing_country: b.map(String::from),
        };
        assert_eq!(email_locale_of(&src(json!({"locale": "de-AT"}), Some("cz"), None)), "en");
        assert_eq!(email_locale_of(&src(json!({}), Some("sk"), None)), "cs");
        assert_eq!(email_locale_of(&src(json!({}), Some("cz"), Some("pl"))), "en");
        assert_eq!(email_locale_of(&src(json!({}), None, None)), "cs");
    }

    #[test]
    fn line_items_with_packaging() {
        let items = vec![
            json!({"title": "Balné", "metadata": {"packaging_fee": true, "packaging_variant_id": "v1"}, "quantity": 1, "total": 30}),
            json!({"title": "Hrnek", "product_title": "Hrnek modrý", "variant_id": "v1", "product_id": "p1", "variant_title": "Default variant", "quantity": 2, "thumbnail": "t.jpg"}),
        ];
        let out = email_line_items(&items, Some("czk"), "cs");
        assert_eq!(out[0], json!({"title": "Hrnek modrý", "subtitle": null, "quantity": 2, "amount": "0,00\u{a0}Kč", "thumbnail": "t.jpg"}));
        assert_eq!(out[1], json!({"title": "Balné — Hrnek modrý", "subtitle": null, "quantity": 1, "amount": "30,00\u{a0}Kč", "thumbnail": null, "service": true}));
        assert_eq!(email_line_items(&items, Some("eur"), "en")[1]["title"], "Packaging fee — Hrnek modrý");
    }
}
