//! Nastavení obchodu (`store.metadata.merchant_settings`) jako `lib/merchant-settings.ts`:
//! uzavřený seznam klíčů s výchozími hodnotami; uložená hodnota platí, jen když projde
//! schématem svého klíče (zod 4), jinak výchozí. Neznámé klíče se zahodí.
//! `GET /admin/merchant-settings` → `{ settings }`. Zápis (POST) dál Medusa.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde_json::{json, Map, Value};

use crate::{error::ApiResult, AppState};

/// `MERCHANT_SETTINGS_DEFAULTS`.
pub fn defaults() -> Map<String, Value> {
    let v = json!({
        "vacation_enabled": false,
        "vacation_until": "",
        "vacation_message": "",
        "announcement_enabled": false,
        "announcement_text": "",
        "announcement_link": "",
        "owner_notification_email": "",
        "dev_notification_email": "",
        "return_address": "Radek Keclík\nMírové náměstí 1396\n397 01 Písek",
        "return_instructions": "",
        "company_purchase_enabled": true,
        "courses_enabled": true,
        "test_mode_enabled": false,
        "dobirka_fee_czk": 39,
        "dobirka_enabled": true,
        "low_stock_default_threshold": 3,
        "default_parcel_weight_kg": 2.5,
        "international_parcel_weight_kg": 3,
        "international_cp_service": "Standardní balík do zahraničí - prioritní",
        "international_cp_services": [
            "Standardní balík do zahraničí - prioritní",
            "Standardní balík do zahraničí - ekonomický",
            "Obchodní balík do zahraničí",
            "EMS do zahraničí",
        ],
        "international_packaging_kg": 0,
        "review_request_days": 7,
        "production_started_email_enabled": false,
        "daily_digest_enabled": true,
        "onboarding_dismissals": {},
        "legal_facts": {},
        "legal_facts_updated_at": "",
        "shop_texts": {},
        "shop_texts_off": {},
        "shop_texts_updated_at": "",
        "email_texts": {},
        "loyalty_code": { "auto_enabled": false, "after_orders": 3, "percentage": 10, "valid_days": 60 },
    });
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// Délka řetězce jako v JS (UTF-16 jednotky) — `z.string().max(n)`.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn str_max(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|s| js_len(s) <= max)
}

fn num_in(v: &Value, min: f64, max: f64, min_exclusive: bool) -> bool {
    v.as_f64().is_some_and(|n| n.is_finite() && (if min_exclusive { n > min } else { n >= min }) && n <= max)
}

fn int_in(v: &Value, min: f64, max: f64) -> bool {
    num_in(v, min, max, false) && v.as_f64().is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
}

/// zod 4 `z.email()`: `^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`.
fn is_email(s: &str) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$").unwrap());
    !s.starts_with('.') && !s.contains("..") && re.is_match(s)
}

fn is_url(s: &str) -> bool {
    url::Url::parse(s).is_ok()
}

fn iso_or_empty(v: &Value) -> bool {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$").unwrap());
    v.as_str().is_some_and(|s| s.is_empty() || re.is_match(s))
}

/// `ocistiFakt`: u platnosti poukazu se odřízne koncovka „od nákupu".
fn clean_fact(key: &str, value: &str) -> String {
    if key != "voucher.validity" {
        return value.to_string();
    }
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?i)\s*,?\s*od\s+(?:data\s+)?(?:nákupu|zakoupení|koupě)\s*$").unwrap());
    re.replace(value, "").trim().to_string()
}

/// Hodnota klíče po čtecím schématu, `None` = neplatná (zůstane výchozí).
pub fn read_value(key: &str, v: &Value) -> Option<Value> {
    let ok = |b: bool| b.then(|| v.clone());
    match key {
        "low_stock_default_threshold" => ok(int_in(v, 0.0, 10_000.0)),
        "default_parcel_weight_kg" => ok(num_in(v, 0.0, 50.0, true)),
        "international_parcel_weight_kg" => ok(num_in(v, 0.0, 30.0, true)),
        "international_packaging_kg" => ok(num_in(v, 0.0, 10.0, false)),
        "international_cp_service" => ok(v.as_str().is_some_and(|s| (1..=80).contains(&js_len(s)))),
        "international_cp_services" => ok(v
            .as_array()
            .is_some_and(|a| a.len() <= 10 && a.iter().all(|x| x.as_str().is_some_and(|s| (1..=80).contains(&js_len(s)))))),
        "review_request_days" => ok(int_in(v, 1.0, 365.0)),
        "production_started_email_enabled" | "daily_digest_enabled" | "vacation_enabled" | "company_purchase_enabled" | "courses_enabled"
        | "test_mode_enabled" | "dobirka_enabled" | "announcement_enabled" => ok(v.is_boolean()),
        "onboarding_dismissals" => ok(v.as_object().is_some_and(|m| m.values().all(Value::is_boolean))),
        "vacation_until" => ok(v.as_str().is_some_and(|s| {
            s.is_empty() || (s.len() == 10 && s.chars().enumerate().all(|(i, c)| if i == 4 || i == 7 { c == '-' } else { c.is_ascii_digit() }))
        })),
        "vacation_message" | "announcement_text" => ok(str_max(v, 300)),
        "dobirka_fee_czk" => ok(num_in(v, 0.0, 2000.0, false)),
        "announcement_link" => ok(v.as_str().is_some_and(|s| s.is_empty() || is_url(s))),
        "owner_notification_email" | "dev_notification_email" => ok(v.as_str().is_some_and(|s| s.is_empty() || is_email(s))),
        "return_address" => ok(str_max(v, 500)),
        "return_instructions" => ok(str_max(v, 1000)),
        "legal_facts_updated_at" | "shop_texts_updated_at" => ok(iso_or_empty(v)),
        // Čtení shovívavější než zápis: jen známé klíče s textem (`pickStored…`).
        "legal_facts" => {
            let src = v.as_object()?;
            let mut out = Map::new();
            for k in crate::store::texty::pravni_udaje().keys() {
                if let Some(Value::String(s)) = src.get(k) {
                    out.insert(k.clone(), Value::String(clean_fact(k, s)));
                }
            }
            Some(Value::Object(out))
        }
        "shop_texts" | "shop_texts_off" => {
            let src = v.as_object()?;
            let want_bool = key == "shop_texts_off";
            let mut out = Map::new();
            for k in &crate::store::texty::vychozi().shop_text_keys {
                match src.get(k) {
                    Some(x @ Value::String(_)) if !want_bool => {
                        out.insert(k.clone(), x.clone());
                    }
                    Some(x @ Value::Bool(_)) if want_bool => {
                        out.insert(k.clone(), x.clone());
                    }
                    _ => {}
                }
            }
            Some(Value::Object(out))
        }
        "email_texts" => {
            static T: std::sync::OnceLock<(regex::Regex, regex::Regex)> = std::sync::OnceLock::new();
            let (tk, fk) = T.get_or_init(|| (regex::Regex::new(r"^[a-z0-9-]{2,60}$").unwrap(), regex::Regex::new(r"^[A-Za-z0-9_]{1,60}$").unwrap()));
            ok(v.as_object().is_some_and(|m| {
                m.iter().all(|(t, fields)| {
                    tk.is_match(t) && fields.as_object().is_some_and(|f| f.iter().all(|(k, s)| fk.is_match(k) && str_max(s, 5000)))
                })
            }))
        }
        "loyalty_code" => {
            let m = v.as_object()?;
            let keys_ok = m.keys().all(|k| matches!(k.as_str(), "auto_enabled" | "after_orders" | "percentage" | "valid_days"));
            let g = |k: &str| m.get(k).unwrap_or(&Value::Null);
            ok(keys_ok
                && g("auto_enabled").is_boolean()
                && int_in(g("after_orders"), 2.0, 50.0)
                && int_in(g("percentage"), 1.0, 50.0)
                && int_in(g("valid_days"), 1.0, 365.0))
        }
        _ => None,
    }
}

/// `parseMerchantSettings`: výchozí hodnoty + platné uložené.
pub fn parse(raw: Option<&Value>) -> Map<String, Value> {
    let mut settings = defaults();
    let Some(Value::Object(src)) = raw else { return settings };
    for (k, v) in src {
        if !settings.contains_key(k) || (k == "return_address" && crate::provoz::settings::is_placeholder_address(v)) {
            continue;
        }
        if let Some(parsed) = read_value(k, v) {
            settings.insert(k.clone(), parsed);
        }
    }
    settings
}

/// `GET /admin/merchant-settings` (`getMerchantSettings`: obchod nejstarší podle `created_at`).
pub async fn get(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1").fetch_optional(&state.db).await?;
    let stored = meta.flatten();
    let mut settings = parse(stored.as_ref().and_then(|m| m.get("merchant_settings")));
    // Studio má ukázat to, co web opravdu tiskne: neuložený údaj platí ve výchozím znění, není „chybějící“.
    let facts = crate::provoz::legal_facts::resolve(settings.get("legal_facts"));
    settings.insert("legal_facts".into(), facts);
    Ok(Json(json!({
        "settings": Value::Object(settings),
        "legal_facts_meta": legal_facts_meta(),
        "legal_facts_groups": crate::store::texty::pravni_udaje_soubor()["groups"],
        "legal_facts_nahledy": legal_facts_nahledy(),
        "legal_facts_vydane": legal_facts_vydane(),
    })))
}

/// Popisky a omezení právních údajů pro Studio. Údaj, který v `assets/pravni-udaje.json` není,
/// web nikde neukazuje a Studio ho nenabízí.
fn legal_facts_meta() -> Value {
    let mut meta = crate::store::texty::pravni_udaje().clone();
    for fact in meta.values_mut().filter_map(Value::as_object_mut) {
        fact.remove("default");
        fact.remove("page");
    }
    Value::Object(meta)
}

/// Kde je který právní údaj vidět na webu (19. 12. 2026): klíč faktu → `"/cz/stránka#kapitola"`.
/// Studio podle toho v Právních údajích otevře stránku a odroluje na kapitolu.
fn legal_facts_nahledy() -> Value {
    crate::store::texty::pravni_udaje().iter().filter(|(_, f)| f["page"].is_string()).map(|(k, f)| (k.clone(), f["page"].clone())).collect::<Map<_, _>>().into()
}

/// Fakta, jejichž stránka z `legal_facts_nahledy` je dnes vydaná (zmrazená) verze.
fn legal_facts_vydane() -> Vec<String> {
    let published = crate::checkout::legal::published_paths();
    let map = legal_facts_nahledy();
    map.as_object()
        .into_iter()
        .flatten()
        .filter(|(_, p)| p.as_str().and_then(|p| p.strip_prefix("/cz")).and_then(|p| p.split('#').next()).is_some_and(|p| published.iter().any(|x| x == p)))
        .map(|(k, _)| k.clone())
        .collect()
}

#[cfg(test)]
mod nahledy_tests {
    #[test]
    fn legal_facts_nahledy_se_nactou() {
        let v = super::legal_facts_nahledy();
        let m = v.as_object().expect("objekt");
        assert!(m.len() > 10);
        assert!(m.values().all(|p| p.as_str().is_some_and(|s| s.starts_with("/cz/") && s.contains('#'))));
        super::legal_facts_vydane();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pravni_udaje_maji_popis_i_skupinu() {
        let groups = crate::store::texty::pravni_udaje_soubor()["groups"].as_array().unwrap();
        for (key, fact) in crate::store::texty::pravni_udaje() {
            assert!(groups.contains(&fact["group"]), "{key}: skupina chybí v groups");
            assert!(fact["label"].is_string() && fact["maxLength"].is_u64() && fact.get("default").is_some(), "{key}: neúplný popis");
        }
        assert!(legal_facts_meta()["seller.name"].get("default").is_none());
    }

    #[test]
    fn bad_values_fall_back_to_defaults() {
        let s = parse(Some(&json!({
            "dobirka_fee_czk": 5000, "low_stock_default_threshold": 5, "foo": 1,
            "owner_notification_email": "spatny", "dev_notification_email": "dev@example.cz",
            "legal_facts": {"seller.name": "X", "neznamy": "Y", "voucher.validity": "12 měsíců od nákupu"},
            "loyalty_code": {"auto_enabled": true, "after_orders": 3, "percentage": 10, "valid_days": 60, "x": 1}
        })));
        assert_eq!(s["dobirka_fee_czk"], json!(39));
        assert_eq!(s["low_stock_default_threshold"], json!(5));
        assert!(!s.contains_key("foo"));
        assert_eq!(s["owner_notification_email"], json!(""));
        assert_eq!(s["dev_notification_email"], json!("dev@example.cz"));
        assert_eq!(s["legal_facts"], json!({"seller.name": "X", "voucher.validity": "12 měsíců"}));
        assert_eq!(s["loyalty_code"]["auto_enabled"], json!(false));
    }
}
