//! E-maily zákazníkům. Backend je neposílá sám (žádný Resend) — předá je obchodu:
//!
//! ```text
//! POST {STOREFRONT_INTERNAL_URL | STOREFRONT_PUBLIC_URL}/api/internal/email/send
//! authorization: Bearer <SERVICE_PAIR_SECRET>
//! {"template": "...", "to": "...", "data": {...}, "locale": "cs"?, "idempotency_key": "..."?}
//! → 200 {"id": string|null, "status": "sent"|"dry_run"|"skipped", "subject": string}
//! ```
//!
//! Šablony a data jsou tytéž, jaké dnes Medusa předává notifikačnímu modulu
//! (`template` = id šablony, `data` beze změny), aby obchod vykreslil stejný e-mail.
//! Odkazy do obchodu staví stejně jako `backend/src/lib/storefront-url.ts`.

use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::config::Config;

/// Jeden e-mail pro obchod.
#[derive(Clone, Debug, PartialEq)]
pub struct Email {
    pub template: String,
    pub to: String,
    pub data: Value,
    pub locale: Option<String>,
    pub idempotency_key: Option<String>,
}

/// Hotový požadavek: adresa, tajemství a tělo (oddělené od odeslání kvůli testům).
#[derive(Debug, PartialEq)]
pub struct Prepared {
    pub url: String,
    pub bearer: String,
    pub body: Value,
}

/// `texts` = vlastní znění z administrace → E-maily (předmět i věty).
pub fn prepare(cfg: &Config, email: &Email, texts: Option<Value>) -> Result<Prepared, &'static str> {
    let base = cfg
        .storefront_internal_url
        .as_deref()
        .or(cfg.storefront_public_url.as_deref())
        .ok_or("chybí STOREFRONT_INTERNAL_URL i STOREFRONT_PUBLIC_URL")?;
    let bearer = cfg.service_pair_secret.clone().ok_or("chybí SERVICE_PAIR_SECRET")?;
    let mut body = Map::new();
    body.insert("template".into(), Value::from(email.template.clone()));
    body.insert("to".into(), Value::from(email.to.clone()));
    body.insert("data".into(), email.data.clone());
    if let Some(l) = &email.locale {
        body.insert("locale".into(), Value::from(l.clone()));
    }
    if let Some(k) = &email.idempotency_key {
        body.insert("idempotency_key".into(), Value::from(k.clone()));
    }
    if let Some(t) = texts {
        body.insert("texts".into(), t);
    }
    Ok(Prepared { url: format!("{}/api/internal/email/send", base.trim_end_matches('/')), bearer, body: Value::Object(body) })
}

/// Vlastní znění šablony z nastavení obchodu — jen u českého e-mailu a jen když nějaké je.
pub fn own_texts(all: &Map<String, Value>, email: &Email) -> Option<Value> {
    if email.locale.as_deref().is_some_and(|l| l != "cs") {
        return None;
    }
    all.get(&email.template).filter(|v| v.as_object().is_some_and(|o| !o.is_empty())).cloned()
}

/// Odešle na pozadí — chyba e-mailu nesmí shodit požadavek (jako subscriber v Meduse).
/// Vlastní znění z administrace se přečte tady; když nejde přečíst, odejde výchozí.
pub fn send_later(http: reqwest::Client, db: sqlx::PgPool, cfg: &Config, email: Email) {
    let cfg = cfg.clone();
    tokio::spawn(async move {
        let texts = match crate::provoz::settings::load(&db).await {
            Ok(s) => own_texts(&s.email_texts, &email),
            Err(e) => {
                tracing::warn!(template = %email.template, error = %e, "vlastní znění e-mailu nejde přečíst, odejde výchozí");
                None
            }
        };
        let prepared = match prepare(&cfg, &email, texts) {
            Ok(p) => p,
            Err(why) => {
                tracing::warn!(template = %email.template, "e-mail neodeslán: {why}");
                return;
            }
        };
        let res = http
            .post(&prepared.url)
            .bearer_auth(&prepared.bearer)
            .json(&prepared.body)
            .timeout(Duration::from_secs(15))
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => {
                let body: Value = r.json().await.unwrap_or(Value::Null);
                tracing::info!(template = %email.template, status = %body["status"], "e-mail předán obchodu");
            }
            Ok(r) => tracing::warn!(template = %email.template, status = %r.status(), "obchod e-mail nepřijal"),
            Err(e) => tracing::warn!(template = %email.template, error = %e, "obchod nedostupný, e-mail neodeslán"),
        }
    });
}

/// `encodeURIComponent` z JavaScriptu.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// `storefrontBase()`: adresa obchodu se zemí, nebo `None` bez nastavení.
pub fn storefront_base(cfg: &Config) -> Option<String> {
    cfg.storefront_public_url.as_ref().map(|b| format!("{b}/{}", cfg.storefront_country))
}

fn link(cfg: &Config, path: &str, token: &str, email: &str) -> Option<String> {
    let base = storefront_base(cfg)?;
    if token.is_empty() || email.is_empty() {
        return None;
    }
    Some(format!("{base}/{path}?token={}&email={}", encode_uri_component(token), encode_uri_component(email)))
}

/// `verifyEmailLink(token, email)`.
pub fn verify_email_link(cfg: &Config, token: &str, email: &str) -> Option<String> {
    link(cfg, "verify-email", token, email)
}

/// `resetPasswordLink(token, email)`.
pub fn reset_password_link(cfg: &Config, token: &str, email: &str) -> Option<String> {
    link(cfg, "reset-password", token, email)
}

/// `withCustomerCountry`: `…/cz/reset-password` → `…/sk/reset-password`.
pub fn with_customer_country(cfg: &Config, url: String, country: Option<&str>) -> String {
    let Some(target) = country.map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty()) else { return url };
    let current = &cfg.storefront_country;
    if &target == current {
        return url;
    }
    let Ok(mut parsed) = url::Url::parse(&url) else { return url };
    let mut segments: Vec<String> = parsed.path().split('/').map(str::to_string).collect();
    if segments.get(1).map(|s| s.to_lowercase()) != Some(current.clone()) {
        return url;
    }
    segments[1] = target;
    parsed.set_path(&segments.join("/"));
    parsed.to_string()
}

/// `parseEmailLocale`: jazyk z metadat → `cs` / `en` (sbalené), jinak `None`.
pub fn parse_email_locale(value: Option<&Value>) -> Option<&'static str> {
    let v = value?.as_str()?.trim().to_lowercase();
    let base = v.split(['-', '_']).next().unwrap_or("");
    match base {
        "cz" | "cs" | "sk" => Some("cs"),
        "pl" | "de" | "en" => Some("en"),
        _ => None,
    }
}

/// `customerLocaleOf(customer)`.
pub fn customer_locale_of(metadata: Option<&Value>) -> Option<&'static str> {
    parse_email_locale(metadata.and_then(|m| m.get("locale")))
}

/// `customerCountryOf(customer)`.
pub fn customer_country_of(metadata: Option<&Value>) -> Option<String> {
    let v = metadata?.get("country_code")?.as_str()?.trim().to_lowercase();
    (v.len() == 2 && v.chars().all(|c| c.is_ascii_alphabetic())).then_some(v)
}

/// Data e-mailu s jazykem jako v Meduse: `locale` jen když není čeština.
pub fn with_locale(mut data: Map<String, Value>, locale: Option<&str>) -> Value {
    if let Some(l) = locale.filter(|l| *l != "cs") {
        data.insert("locale".into(), json!(l));
    }
    Value::Object(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> Config {
        Config {
            database_url: "postgres://x@127.0.0.1/x".into(),
            port: 0,
            jwt_secret: "s".into(),
            cookie_secret: "c".into(),
            store_cors: vec![],
            admin_cors: vec![],
            auth_cors: vec![],
            medusa_url: None,
            studio_url: None,
            studio_key: None,
            writes: false,
            db_is_local: true,
            jwt_expires_in: "30d".into(),
            production: false,
            storefront_public_url: Some("https://obchod.test".into()),
            storefront_internal_url: Some("http://storefront.internal:8000".into()),
            storefront_country: "cz".into(),
            service_pair_secret: Some("pair".into()),
            store_api_private: false,
        }
    }

    #[test]
    fn encode_like_js() {
        assert_eq!(encode_uri_component("rs-test+1@localhost.test"), "rs-test%2B1%40localhost.test");
        assert_eq!(encode_uri_component("a b/č"), "a%20b%2F%C4%8D");
    }

    #[test]
    fn links_like_storefront_url_ts() {
        let c = cfg();
        assert_eq!(
            reset_password_link(&c, "t.k", "a+b@c.cz").unwrap(),
            "https://obchod.test/cz/reset-password?token=t.k&email=a%2Bb%40c.cz"
        );
        let sk = with_customer_country(&c, verify_email_link(&c, "x", "a@b.cz").unwrap(), Some("sk"));
        assert_eq!(sk, "https://obchod.test/sk/verify-email?token=x&email=a%40b.cz");
    }

    #[test]
    fn request_contract() {
        let p = prepare(
            &cfg(),
            &Email {
                template: "password-reset".into(),
                to: "a@b.cz".into(),
                data: json!({"reset_url": "u", "email": "a@b.cz"}),
                locale: Some("cs".into()),
                idempotency_key: Some("password-reset:1".into()),
            },
            None,
        )
        .unwrap();
        assert_eq!(p.url, "http://storefront.internal:8000/api/internal/email/send");
        assert_eq!(p.bearer, "pair");
        assert_eq!(
            p.body,
            json!({"template":"password-reset","to":"a@b.cz","data":{"reset_url":"u","email":"a@b.cz"},
                   "locale":"cs","idempotency_key":"password-reset:1"})
        );
    }

    #[test]
    fn own_texts_only_czech_and_only_this_template() {
        let all = json!({"welcome": {"subject": "Ahoj", "title": "Vítám vás"}, "password-reset": {}});
        let all = all.as_object().unwrap();
        let mail = |template: &str, locale: Option<&str>| Email {
            template: template.into(),
            to: "a@b.cz".into(),
            data: json!({}),
            locale: locale.map(Into::into),
            idempotency_key: None,
        };
        let own = own_texts(all, &mail("welcome", Some("cs")));
        assert_eq!(own, Some(json!({"subject": "Ahoj", "title": "Vítám vás"})));
        assert_eq!(own_texts(all, &mail("welcome", None)), own);
        assert_eq!(own_texts(all, &mail("welcome", Some("en"))), None);
        assert_eq!(own_texts(all, &mail("password-reset", None)), None);
        assert_eq!(own_texts(all, &mail("email-verification", None)), None);
        let p = prepare(&cfg(), &mail("welcome", None), own).unwrap();
        assert_eq!(p.body["texts"]["title"], "Vítám vás");
    }

    #[test]
    fn locales_collapse() {
        assert_eq!(parse_email_locale(Some(&json!("sk"))), Some("cs"));
        assert_eq!(parse_email_locale(Some(&json!("de-DE"))), Some("en"));
        assert_eq!(parse_email_locale(Some(&json!("xx"))), None);
        assert_eq!(customer_country_of(Some(&json!({"country_code": "SK"}))), Some("sk".into()));
    }
}
