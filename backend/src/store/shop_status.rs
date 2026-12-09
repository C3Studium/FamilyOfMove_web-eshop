//! GET /store/shop-status — přepis `backend/src/api/store/shop-status/route.ts`.
//!
//! Čte `store.metadata.merchant_settings` (první obchod podle `created_at`) a z něj
//! jen klíče, které routa potřebuje. Každý klíč se ověří zvlášť jako v
//! `parseMerchantSettings`: neplatná hodnota = výchozí, ostatní klíče platí dál.
//! Bez obchodu / bez nastavení → výchozí hodnoty (Medusa: `.catch(() => null)`).

use std::sync::Arc;

use axum::{extract::State, Json};
use serde_json::{json, Map, Value};

use crate::{db::num_json, error::ApiResult, store::catalog::prague_day, AppState};

const DEFAULT_VACATION_MESSAGE: &str = "Mám dovolenou — objednávky přijímám dál a vyřídím je po návratu.";

/// Délka řetězce jako v JS (UTF-16 jednotky) — `z.string().max(n)`.
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Ověřené nastavení (jen klíče pro tuhle routu).
#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub vacation_enabled: bool,
    pub vacation_until: String,
    pub vacation_message: String,
    pub announcement_enabled: bool,
    pub announcement_text: String,
    pub announcement_link: String,
    pub company_purchase_enabled: bool,
    pub courses_enabled: bool,
    pub dobirka_fee_czk: f64,
    pub dobirka_enabled: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            vacation_enabled: false,
            vacation_until: String::new(),
            vacation_message: String::new(),
            announcement_enabled: false,
            announcement_text: String::new(),
            announcement_link: String::new(),
            company_purchase_enabled: true,
            courses_enabled: true,
            dobirka_fee_czk: 39.0,
            dobirka_enabled: true,
        }
    }
}

fn is_day(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
}

/// `parseMerchantSettings` pro náš výběr klíčů.
pub fn parse(raw: Option<&Value>) -> Settings {
    let mut s = Settings::default();
    let Some(Value::Object(m)) = raw else { return s };
    let get = |k: &str| m.get(k);
    let boolean = |k: &str| get(k).and_then(Value::as_bool);
    let text = |k: &str, max: usize| get(k).and_then(Value::as_str).filter(|v| js_len(v) <= max).map(String::from);
    if let Some(b) = boolean("vacation_enabled") {
        s.vacation_enabled = b;
    }
    if let Some(v) = get("vacation_until").and_then(Value::as_str).filter(|v| v.is_empty() || is_day(v)) {
        s.vacation_until = v.to_string();
    }
    if let Some(v) = text("vacation_message", 300) {
        s.vacation_message = v;
    }
    if let Some(b) = boolean("announcement_enabled") {
        s.announcement_enabled = b;
    }
    if let Some(v) = text("announcement_text", 300) {
        s.announcement_text = v;
    }
    // `z.string().url().or(z.literal(""))` — zod zkouší `new URL()`, url crate je též WHATWG.
    if let Some(v) = get("announcement_link").and_then(Value::as_str).filter(|v| v.is_empty() || url::Url::parse(v).is_ok()) {
        s.announcement_link = v.to_string();
    }
    if let Some(b) = boolean("company_purchase_enabled") {
        s.company_purchase_enabled = b;
    }
    if let Some(b) = boolean("courses_enabled") {
        s.courses_enabled = b;
    }
    if let Some(n) = get("dobirka_fee_czk").and_then(Value::as_f64).filter(|n| (0.0..=2000.0).contains(n)) {
        s.dobirka_fee_czk = n;
    }
    if let Some(b) = boolean("dobirka_enabled") {
        s.dobirka_enabled = b;
    }
    s
}

/// `isVacationActive`: zapnutá a (bez data, nebo dnes v Praze ještě před dnem návratu).
pub fn vacation_active(s: &Settings, today: &str) -> bool {
    if !s.vacation_enabled {
        return false;
    }
    let until = s.vacation_until.trim();
    until.is_empty() || today < until
}

pub fn body(s: &Settings, today: &str) -> Value {
    let vacation = if vacation_active(s, today) {
        let msg = s.vacation_message.trim();
        json!({
            "until": if s.vacation_until.is_empty() { Value::Null } else { Value::String(s.vacation_until.clone()) },
            "message": if msg.is_empty() { DEFAULT_VACATION_MESSAGE } else { msg },
        })
    } else {
        Value::Null
    };
    let text = s.announcement_text.trim();
    let announcement = if s.announcement_enabled && !text.is_empty() {
        let link = s.announcement_link.trim();
        json!({ "message": text, "link": if link.is_empty() { Value::Null } else { Value::String(link.to_string()) } })
    } else {
        Value::Null
    };
    json!({
        "vacation": vacation,
        "announcement": announcement,
        "commissions_paused": false,
        "company_purchase": s.company_purchase_enabled,
        "courses_enabled": s.courses_enabled,
        "dobirka_fee_czk": num_json(s.dobirka_fee_czk),
        "dobirka_enabled": s.dobirka_enabled,
    })
}

pub async fn get(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar("select metadata from store where deleted_at is null order by created_at asc limit 1")
            .fetch_optional(&state.db)
            .await
            .unwrap_or(None);
    let meta: Option<Map<String, Value>> = meta.flatten().and_then(|m| m.as_object().cloned());
    let settings = parse(meta.as_ref().and_then(|m| m.get("merchant_settings")));
    Ok(Json(body(&settings, &prague_day(chrono::Utc::now()))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_when_missing() {
        let b = body(&parse(None), "2026-12-05");
        assert_eq!(b["vacation"], Value::Null);
        assert_eq!(b["dobirka_fee_czk"], json!(39));
        assert_eq!(b["company_purchase"], true);
    }

    #[test]
    fn vacation_ends_on_return_day_and_bad_keys_fall_back() {
        let raw = json!({"vacation_enabled": true, "vacation_until": "2026-12-06", "vacation_message": "  ",
                         "dobirka_fee_czk": 5000, "announcement_enabled": true, "announcement_text": " Trh ",
                         "announcement_link": "neni url"});
        let s = parse(Some(&raw));
        assert_eq!(s.dobirka_fee_czk, 39.0);
        let b = body(&s, "2026-12-05");
        assert_eq!(b["vacation"]["message"], DEFAULT_VACATION_MESSAGE);
        assert_eq!(b["vacation"]["until"], "2026-12-06");
        assert_eq!(b["announcement"], json!({"message": "Trh", "link": null}));
        assert_eq!(body(&s, "2026-12-06")["vacation"], Value::Null);
    }
}
