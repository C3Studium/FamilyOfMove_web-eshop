//! iDoklad API v3 — přepis `backend/src/modules/idoklad/{service,utils}.ts`
//! (transport a volání). Sestavení faktury z objednávky (`lib/idoklad-invoice.ts`,
//! `buildInvoicePayload`) patří k fakturaci po zaplacení a přijde s pokladnou;
//! tady je typovaný klient, který ji i dobropisy a kurzy obslouží.
//!
//! - Přihlášení: OAuth client credentials (`application_id` → identity v2, jinak
//!   starší adresa), token v paměti procesu do `expires_in − 60 s` (nejméně 60 s),
//!   souběžné žádosti o token sdílí jednu.
//! - Odpověď je obálka `{Data, IsSuccess, Message, ErrorCode}`; `IsSuccess: false`
//!   i HTTP ≠ 2xx = chyba s `Message`.
//! - Bez opakování (jako TS): vystavení dokladu není idempotentní.

use std::{sync::Arc, time::Duration};

use serde_json::{json, Value};
use tokio::sync::Mutex;

pub const API_URL: &str = "https://api.idoklad.cz/v3";
pub const TOKEN_URL_V2: &str = "https://identity.idoklad.cz/server/v2/connect/token";
pub const TOKEN_URL_LEGACY: &str = "https://identity.idoklad.cz/server/connect/token";
/// `REPORT_LANGUAGE_CZ` (iDoklad `Language` 1 = čeština).
pub const REPORT_LANGUAGE_CZ: i64 = 1;

#[derive(Clone, Debug)]
pub struct Config {
    pub client_id: String,
    pub client_secret: String,
    pub application_id: Option<String>,
    pub vat_payer: bool,
    pub test_mode: bool,
    pub numeric_sequence_id: Option<i64>,
    pub api_url: String,
    /// Přepis adresy tokenu (mock); jinak podle `application_id`.
    pub token_url: Option<String>,
    pub timeout: Duration,
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// `resolveBooleanOption`.
pub fn bool_option(v: Option<&str>) -> bool {
    matches!(v.map(|s| s.trim().to_lowercase()).as_deref(), Some("1" | "true" | "yes" | "on"))
}

/// `resolveNumericOption`: kladné číslo, useknuté na celé.
pub fn numeric_option(v: Option<&str>) -> Option<i64> {
    let f: f64 = v?.trim().parse().ok()?;
    (f.is_finite() && f > 0.0).then_some(f.trunc() as i64)
}

impl Config {
    pub fn from_env() -> Option<Self> {
        Some(Self {
            client_id: var("IDOKLAD_CLIENT_ID")?,
            client_secret: var("IDOKLAD_CLIENT_SECRET")?,
            application_id: var("IDOKLAD_APPLICATION_ID"),
            vat_payer: bool_option(var("IDOKLAD_VAT_PAYER").as_deref()),
            test_mode: bool_option(var("IDOKLAD_TEST_MODE").as_deref()),
            numeric_sequence_id: numeric_option(var("IDOKLAD_NUMERIC_SEQUENCE_ID").as_deref()),
            api_url: var("IDOKLAD_API_URL").unwrap_or_else(|| API_URL.into()),
            token_url: var("IDOKLAD_TOKEN_URL"),
            timeout: Duration::from_millis(var("IDOKLAD_REQUEST_TIMEOUT_MS").and_then(|v| v.parse().ok()).unwrap_or(15_000)),
        })
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct IdokladError {
    pub message: String,
    pub http_status: Option<u16>,
    pub error_code: Option<i64>,
}

fn err(message: impl Into<String>, http_status: Option<u16>) -> IdokladError {
    IdokladError { message: message.into(), http_status, error_code: None }
}

/// `createTokenRequest`: adresa a tělo formuláře.
pub fn token_request(cfg: &Config) -> (String, Vec<(&'static str, String)>) {
    let mut body = vec![
        ("grant_type", "client_credentials".to_string()),
        ("client_id", cfg.client_id.clone()),
        ("client_secret", cfg.client_secret.clone()),
        ("scope", "idoklad_api".to_string()),
    ];
    let default_url = match &cfg.application_id {
        Some(app) => {
            body.push(("application_id", app.clone()));
            TOKEN_URL_V2
        }
        None => TOKEN_URL_LEGACY,
    };
    (cfg.token_url.clone().unwrap_or_else(|| default_url.into()), body)
}

struct CachedToken {
    token: String,
    expires_at: std::time::Instant,
}

/// Token v paměti procesu (jako `tokenCache_` služby); zámek = sdílená žádost.
static TOKEN: std::sync::OnceLock<Arc<Mutex<std::collections::HashMap<String, CachedToken>>>> = std::sync::OnceLock::new();

pub struct Client<'a> {
    pub http: &'a reqwest::Client,
    pub cfg: &'a Config,
}

impl Client<'_> {
    async fn access_token(&self) -> Result<String, IdokladError> {
        let cell = TOKEN.get_or_init(|| Arc::new(Mutex::new(Default::default()))).clone();
        let mut guard = cell.lock().await;
        if let Some(t) = guard.get(&self.cfg.client_id) {
            if t.expires_at > std::time::Instant::now() {
                return Ok(t.token.clone());
            }
        }
        let (url, form) = token_request(self.cfg);
        // Tělo předem: dočasný `Serializer` (není `Send`) nesmí žít přes `await`.
        let form_body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(form.iter().map(|(k, v)| (*k, v.as_str()))).finish();
        let res = self
            .http
            .post(&url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .body(form_body)
            .timeout(self.cfg.timeout)
            .send()
            .await
            .map_err(|e| {
                err(if e.is_timeout() { "iDoklad: požadavek o token vypršel." } else { "iDoklad: požadavek o token selhal." }, None)
            })?;
        let status = res.status();
        let payload: Value = serde_json::from_str(&res.text().await.unwrap_or_default()).unwrap_or(json!({}));
        let token = payload.get("access_token").and_then(Value::as_str);
        let (Some(token), true) = (token, status.is_success()) else {
            let detail = payload.get("error").and_then(Value::as_str).map(|e| format!(" ({e})")).unwrap_or_default();
            return Err(err(
                format!(
                    "iDoklad: přihlášení k API selhalo, HTTP {}{detail}. Zkontrolujte IDOKLAD_CLIENT_ID, IDOKLAD_CLIENT_SECRET a IDOKLAD_APPLICATION_ID.",
                    status.as_u16()
                ),
                Some(status.as_u16()),
            ));
        };
        let expires_in = payload.get("expires_in").and_then(Value::as_f64).unwrap_or(0.0);
        let secs = (expires_in - 60.0).max(60.0);
        guard.insert(self.cfg.client_id.clone(), CachedToken {
            token: token.to_string(),
            expires_at: std::time::Instant::now() + Duration::from_secs_f64(secs),
        });
        Ok(token.to_string())
    }

    /// `requestIdokladJson(path, {method, body, query})` → `Data`.
    pub async fn request(&self, method: reqwest::Method, path: &str, query: &[(&str, String)], body: Option<&Value>) -> Result<Value, IdokladError> {
        if !path.starts_with('/') {
            return Err(err("iDoklad API path must be absolute", None));
        }
        let token = self.access_token().await?;
        let qs = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(query.iter().map(|(k, v)| (*k, v.as_str()))).finish();
        let url = format!("{}{path}{}", self.cfg.api_url.trim_end_matches('/'), if qs.is_empty() { String::new() } else { format!("?{qs}") });
        let mut req = self
            .http
            .request(method, &url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/json")
            .timeout(self.cfg.timeout);
        if let Some(b) = body {
            req = req.header("Content-Type", "application/json").body(b.to_string());
        }
        let res = req.send().await.map_err(|e| {
            err(if e.is_timeout() { "iDoklad: požadavek vypršel; výsledek není známý." } else { "iDoklad: požadavek selhal." }, None)
        })?;
        let status = res.status();
        let raw = res.text().await.unwrap_or_default();
        let payload: Value = if raw.is_empty() {
            json!({})
        } else {
            serde_json::from_str(&raw)
                .map_err(|_| err(format!("iDoklad: neplatná odpověď serveru (HTTP {}).", status.as_u16()), Some(status.as_u16())))?
        };
        if !status.is_success() || payload.get("IsSuccess") == Some(&Value::Bool(false)) {
            let message = payload
                .get("Message")
                .and_then(Value::as_str)
                .filter(|m| !m.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            return Err(IdokladError {
                message: format!("iDoklad: {message}"),
                http_status: Some(status.as_u16()),
                error_code: payload.get("ErrorCode").and_then(Value::as_i64),
            });
        }
        Ok(payload.get("Data").cloned().unwrap_or(Value::Null))
    }

    async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value, IdokladError> {
        self.request(reqwest::Method::GET, path, query, None).await
    }

    fn first_item(page: Value) -> Option<Value> {
        page.get("Items").and_then(Value::as_array).and_then(|a| a.first().cloned())
    }

    pub async fn invoice_default(&self) -> Result<Value, IdokladError> {
        self.get("/IssuedInvoices/Default", &[]).await
    }

    pub async fn find_contact_by_email(&self, email: &str) -> Result<Option<Value>, IdokladError> {
        let e = email.trim();
        if e.is_empty() {
            return Ok(None);
        }
        Ok(Self::first_item(self.get("/Contacts", &[("filter", format!("Email~eq~{e}")), ("pagesize", "1".into())]).await?))
    }

    pub async fn create_contact(&self, payload: &Value) -> Result<Value, IdokladError> {
        self.request(reqwest::Method::POST, "/Contacts", &[], Some(payload)).await
    }

    async fn id_by_code(&self, path: &str, code: &str) -> Result<Option<i64>, IdokladError> {
        let c = code.trim().to_uppercase();
        if c.is_empty() {
            return Ok(None);
        }
        Ok(Self::first_item(self.get(path, &[("filter", format!("Code~eq~{c}")), ("pagesize", "1".into())]).await?)
            .and_then(|i| i.get("Id").and_then(Value::as_i64)))
    }

    pub async fn find_country_id(&self, code: &str) -> Result<Option<i64>, IdokladError> {
        self.id_by_code("/Countries", code).await
    }

    pub async fn find_currency_id(&self, code: &str) -> Result<Option<i64>, IdokladError> {
        self.id_by_code("/Currencies", code).await
    }

    pub async fn bank_accounts(&self) -> Result<Vec<Value>, IdokladError> {
        Ok(self.get("/BankAccounts", &[("pagesize", "100".into())]).await?.get("Items").and_then(Value::as_array).cloned().unwrap_or_default())
    }

    /// Kurz měny z lístku iDokladu (nejnovější podle Id).
    pub async fn find_exchange_rate(&self, currency_id: i64) -> Result<Option<Value>, IdokladError> {
        Ok(Self::first_item(
            self.get(
                "/ExchangeRates",
                &[("filter", format!("CurrencyId~eq~{currency_id}")), ("sort", "Id~desc".into()), ("pagesize", "1".into())],
            )
            .await?,
        ))
    }

    pub async fn payment_options(&self) -> Result<Vec<Value>, IdokladError> {
        Ok(self.get("/PaymentOptions", &[("pagesize", "100".into())]).await?.get("Items").and_then(Value::as_array).cloned().unwrap_or_default())
    }

    pub async fn create_invoice(&self, payload: &Value) -> Result<Value, IdokladError> {
        self.request(reqwest::Method::POST, "/IssuedInvoices", &[], Some(payload)).await
    }

    pub async fn get_invoice(&self, id: i64) -> Result<Value, IdokladError> {
        self.get(&format!("/IssuedInvoices/{id}"), &[]).await
    }

    pub async fn fully_pay_invoice(&self, id: i64, date_of_payment: &str) -> Result<(), IdokladError> {
        self.request(reqwest::Method::PUT, &format!("/IssuedDocumentPayments/FullyPay/{id}"), &[("dateOfPayment", date_of_payment.into())], None)
            .await
            .map(|_| ())
    }

    fn pdf(v: Value) -> Result<Vec<u8>, IdokladError> {
        use base64::Engine;
        let s = v.as_str().unwrap_or("");
        base64::engine::general_purpose::STANDARD.decode(s).map_err(|_| err("iDoklad: PDF není platné base64", None))
    }

    pub async fn invoice_pdf(&self, id: i64, language: i64) -> Result<Vec<u8>, IdokladError> {
        Self::pdf(self.get(&format!("/Reports/IssuedInvoice/{id}/Pdf"), &[("compressed", "false".into()), ("language", language.to_string())]).await?)
    }

    /// Dobropis k faktuře: koncept `/CreditNotes/Default/{id}`, úprava, `POST /CreditNotes`.
    pub async fn create_credit_note_for_invoice(&self, invoice_id: i64, modify: Option<&dyn Fn(Value) -> Value>) -> Result<Value, IdokladError> {
        let draft = self.get(&format!("/CreditNotes/Default/{invoice_id}"), &[]).await?;
        let body = match modify {
            Some(f) => f(draft),
            None => draft,
        };
        self.request(reqwest::Method::POST, "/CreditNotes", &[], Some(&body)).await
    }

    pub async fn credit_note_pdf(&self, id: i64, language: i64) -> Result<Vec<u8>, IdokladError> {
        Self::pdf(self.get(&format!("/Reports/CreditNote/{id}/Pdf"), &[("compressed", "false".into()), ("language", language.to_string())]).await?)
    }

    pub async fn webhooks(&self) -> Result<Vec<Value>, IdokladError> {
        Ok(self.get("/Webhooks", &[("pagesize", "100".into())]).await?.get("Items").and_then(Value::as_array).cloned().unwrap_or_default())
    }
}

#[cfg(test)]
pub(crate) fn reset_token_cache() {
    if let Some(c) = TOKEN.get() {
        if let Ok(mut g) = c.try_lock() {
            g.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::mock::{MockServer, Reply};

    fn cfg(url: &str, client: &str) -> Config {
        Config {
            client_id: client.into(),
            client_secret: "tajne".into(),
            application_id: Some("app-1".into()),
            vat_payer: false,
            test_mode: true,
            numeric_sequence_id: None,
            api_url: format!("{url}/v3"),
            token_url: Some(format!("{url}/connect/token")),
            timeout: Duration::from_secs(2),
        }
    }

    #[test]
    fn options_and_token_request() {
        assert!(bool_option(Some(" Yes ")));
        assert!(!bool_option(Some("0")));
        assert_eq!(numeric_option(Some("12.9")), Some(12));
        assert_eq!(numeric_option(Some("-1")), None);
        let mut c = cfg("http://x", "id");
        c.token_url = None;
        assert_eq!(token_request(&c).0, TOKEN_URL_V2);
        c.application_id = None;
        let (u, body) = token_request(&c);
        assert_eq!(u, TOKEN_URL_LEGACY);
        assert!(!body.iter().any(|(k, _)| *k == "application_id"));
    }

    #[tokio::test]
    async fn token_once_then_requests_with_envelope() {
        let mock = MockServer::start(vec![
            Reply::json("POST /connect/token", 200, json!({"access_token": "tok-1", "expires_in": 3600, "token_type": "Bearer"})),
            Reply::json("GET /v3/Currencies", 200, json!({"Data": {"Items": [{"Id": 2, "Code": "EUR"}], "TotalItems": 1}, "IsSuccess": true})),
            Reply::json("GET /v3/ExchangeRates", 200, json!({"Data": {"Items": [{"Id": 99, "CurrencyId": 2, "Rate": 24.285, "Amount": 1}]}, "IsSuccess": true})),
            Reply::json("POST /v3/IssuedInvoices", 200, json!({"Data": null, "IsSuccess": false, "Message": "Neplatné DIČ", "ErrorCode": 400})),
            Reply::json("GET /v3/CreditNotes/Default/55", 200, json!({"Data": {"Items": [], "Description": "Dobropis"}, "IsSuccess": true})),
            Reply::json("POST /v3/CreditNotes", 200, json!({"Data": {"Id": 77, "DocumentNumber": "D2026001"}, "IsSuccess": true})),
        ])
        .await;
        reset_token_cache();
        let http = reqwest::Client::new();
        let c = cfg(&mock.url, "client-envelope");
        let cl = Client { http: &http, cfg: &c };
        assert_eq!(cl.find_currency_id(" eur ").await.unwrap(), Some(2));
        let rate = cl.find_exchange_rate(2).await.unwrap().unwrap();
        assert_eq!(rate["Rate"], 24.285);
        let e = cl.create_invoice(&json!({"PartnerId": 1})).await.unwrap_err();
        assert_eq!((e.message.as_str(), e.error_code), ("iDoklad: Neplatné DIČ", Some(400)));
        let note = cl
            .create_credit_note_for_invoice(55, Some(&|mut d: Value| {
                d["Description"] = json!("Dobropis k #1042");
                d
            }))
            .await
            .unwrap();
        assert_eq!(note["DocumentNumber"], "D2026001");

        let calls = mock.calls();
        assert_eq!(calls.iter().filter(|c| c.path == "/connect/token").count(), 1, "token se má sdílet");
        let tok = &calls[0];
        assert_eq!(tok.header("content-type").as_deref(), Some("application/x-www-form-urlencoded"));
        assert_eq!(
            tok.text(),
            "grant_type=client_credentials&client_id=client-envelope&client_secret=tajne&scope=idoklad_api&application_id=app-1"
        );
        let cur = &calls[1];
        assert_eq!(cur.query, "filter=Code%7Eeq%7EEUR&pagesize=1");
        assert_eq!(cur.header("authorization").as_deref(), Some("Bearer tok-1"));
        assert_eq!(mock.calls_to("GET /v3/ExchangeRates")[0].query, "filter=CurrencyId%7Eeq%7E2&sort=Id%7Edesc&pagesize=1");
        assert_eq!(mock.calls_to("POST /v3/CreditNotes")[0].json()["Description"], "Dobropis k #1042");
    }

    #[tokio::test]
    async fn bad_credentials_message() {
        let mock = MockServer::start(vec![Reply::json("POST /connect/token", 400, json!({"error": "invalid_client"}))]).await;
        let http = reqwest::Client::new();
        let c = cfg(&mock.url, "client-bad");
        let e = Client { http: &http, cfg: &c }.invoice_default().await.unwrap_err();
        assert_eq!(
            e.message,
            "iDoklad: přihlášení k API selhalo, HTTP 400 (invalid_client). Zkontrolujte IDOKLAD_CLIENT_ID, IDOKLAD_CLIENT_SECRET a IDOKLAD_APPLICATION_ID."
        );
    }
}
