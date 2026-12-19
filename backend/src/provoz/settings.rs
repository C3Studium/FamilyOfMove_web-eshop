//! Nastavení obchodu pro práci na pozadí — `getMerchantSettings` z
//! `backend/src/lib/merchant-settings.ts`: `store.metadata.merchant_settings`
//! prvního obchodu (podle `created_at`), každý klíč ověřený zvlášť; neplatná
//! hodnota = výchozí, ostatní platí dál. Bez obchodu Medusa vyhodí chybu.

use anyhow::{anyhow, Result};
use serde_json::{Map, Value};
use sqlx::PgPool;

#[derive(Clone, Debug, PartialEq)]
pub struct MerchantSettings {
    pub owner_notification_email: String,
    pub dev_notification_email: String,
    pub daily_digest_enabled: bool,
    pub test_mode_enabled: bool,
    pub low_stock_default_threshold: i64,
    pub review_request_days: i64,
    pub production_started_email_enabled: bool,
    /// `email_texts[šablona][pole]` — vlastní znění e-mailů z administrace.
    pub email_texts: Map<String, Value>,
    /// Celé uložené nastavení (pro klíče, které tu typované nejsou).
    pub raw: Map<String, Value>,
}

impl Default for MerchantSettings {
    fn default() -> Self {
        Self {
            owner_notification_email: String::new(),
            dev_notification_email: String::new(),
            daily_digest_enabled: true,
            test_mode_enabled: false,
            low_stock_default_threshold: 3,
            review_request_days: 7,
            production_started_email_enabled: false,
            email_texts: Map::new(),
            raw: Map::new(),
        }
    }
}

/// `z.string().email()` — stačí tvar `něco@něco.tld` bez mezer (zod je přísnější
/// jen u okrajových znaků, které v nastavení obchodu nebývají).
fn is_email(s: &str) -> bool {
    let Some((local, domain)) = s.split_once('@') else { return false };
    !local.is_empty()
        && !s.chars().any(char::is_whitespace)
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !domain.contains('@')
}

fn int_in(v: &Value, min: i64, max: i64) -> Option<i64> {
    let f = v.as_f64()?;
    (f.fract() == 0.0 && f >= min as f64 && f <= max as f64).then_some(f as i64)
}

fn template_key(k: &str) -> bool {
    (2..=60).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn field_key(k: &str) -> bool {
    (1..=60).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn email_texts(v: &Value) -> Option<Map<String, Value>> {
    let m = v.as_object()?;
    for (t, fields) in m {
        let f = fields.as_object()?;
        if !template_key(t) || !f.iter().all(|(k, v)| field_key(k) && v.as_str().is_some_and(|s| s.encode_utf16().count() <= 5000)) {
            return None;
        }
    }
    Some(m.clone())
}

/// Vymyšlená adresa ze šablony, kterou si databáze uložila s prvním uložením nastavení.
/// Nikdy nikomu nepatřila — čte se, jako by uložená nebyla (platí výchozí adresa prodejce).
pub fn is_placeholder_address(v: &Value) -> bool {
    let joined = v.as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    matches!(joined.as_str(), "Alex Novak Ulice 1 100 00 Praha" | "Demo Shop Ulice 1 100 00 Praha")
}

pub fn parse(raw: Option<&Value>) -> MerchantSettings {
    let mut s = MerchantSettings::default();
    let Some(Value::Object(m)) = raw else { return s };
    s.raw = m.clone();
    if s.raw.get("return_address").is_some_and(is_placeholder_address) {
        s.raw.remove("return_address");
    }
    if let Some(v) = m.get("owner_notification_email").and_then(Value::as_str).filter(|v| v.is_empty() || is_email(v)) {
        s.owner_notification_email = v.to_string();
    }
    if let Some(v) = m.get("dev_notification_email").and_then(Value::as_str).filter(|v| v.is_empty() || is_email(v)) {
        s.dev_notification_email = v.to_string();
    }
    if let Some(b) = m.get("daily_digest_enabled").and_then(Value::as_bool) {
        s.daily_digest_enabled = b;
    }
    if let Some(b) = m.get("test_mode_enabled").and_then(Value::as_bool) {
        s.test_mode_enabled = b;
    }
    if let Some(b) = m.get("production_started_email_enabled").and_then(Value::as_bool) {
        s.production_started_email_enabled = b;
    }
    if let Some(n) = m.get("low_stock_default_threshold").and_then(|v| int_in(v, 0, 10_000)) {
        s.low_stock_default_threshold = n;
    }
    if let Some(n) = m.get("review_request_days").and_then(|v| int_in(v, 1, 365)) {
        s.review_request_days = n;
    }
    if let Some(t) = m.get("email_texts").and_then(email_texts) {
        s.email_texts = t;
    }
    s
}

/// `getMerchantSettings(container)`.
pub async fn load(db: &PgPool) -> Result<MerchantSettings> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1")
            .fetch_optional(db)
            .await?;
    let Some(meta) = meta else {
        return Err(anyhow!("No store found — merchant settings are stored on the store record."));
    };
    Ok(parse(meta.as_ref().and_then(|m| m.get("merchant_settings"))))
}

/// Adresy pro oznámení (`getNotificationAddresses`): nastavení má přednost,
/// prázdné spadne na env. Nastavení, které nejde přečíst, = jen env.
pub async fn notification_addresses(db: &PgPool, env: &super::Env) -> (Option<String>, Option<String>) {
    let s = load(db).await.unwrap_or_default();
    let pick = |setting: &str, fallback: &Option<String>| {
        let t = setting.trim();
        if t.is_empty() { fallback.clone() } else { Some(t.to_string()) }
    };
    (pick(&s.dev_notification_email, &env.dev_email), pick(&s.owner_notification_email, &env.owner_email))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn vymyslena_adresa_se_nepouzije() {
        let raw = json!({ "return_address": "Alex Novak\nUlice 1\n100 00 Praha" });
        assert!(!parse(Some(&raw)).raw.contains_key("return_address"));
        let skutecna = json!({ "return_address": "Radek Keclík\nJinde 5" });
        assert!(parse(Some(&skutecna)).raw.contains_key("return_address"));
    }

    #[test]
    fn invalid_key_falls_back_alone() {
        let s = parse(Some(&json!({
            "owner_notification_email": "majitelka@obchod.test",
            "dev_notification_email": "neni e-mail",
            "daily_digest_enabled": "ano",
            "low_stock_default_threshold": 5,
            "email_texts": {"order-placed": {"intro": "Ahoj"}}
        })));
        assert_eq!(s.owner_notification_email, "majitelka@obchod.test");
        assert_eq!(s.dev_notification_email, "");
        assert!(s.daily_digest_enabled);
        assert_eq!(s.low_stock_default_threshold, 5);
        assert_eq!(s.email_texts["order-placed"]["intro"], "Ahoj");
    }
}
