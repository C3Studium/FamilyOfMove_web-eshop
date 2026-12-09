//! ComGate — stav platby (`GET /v2.0/payment/transId/{id}.json`), přepis
//! `backend/src/modules/comgate/utils.ts` (`requestComgateJson`) a
//! `service.ts` (`retrieveDetails`, `getPaymentStatus`, `medusaStatus`).
//!
//! Bez opakování (jako TS): výsledek nedoběhlého dotazu je „neznámý“ a volající
//! (smiřovací job) to zkusí příště.

use std::time::Duration;

use base64::Engine;
use serde_json::{Map, Value};

pub const API_URL: &str = "https://payments.comgate.cz/v2.0";

#[derive(Clone, Debug)]
pub struct Config {
    pub merchant: String,
    pub secret: String,
    /// `https://payments.comgate.cz/v2.0`; v testech mock.
    pub base_url: String,
    pub timeout: Duration,
}

#[derive(Debug, thiserror::Error)]
pub enum ComgateError {
    #[error("{message}")]
    Api { message: String, code: Option<i64>, http_status: Option<u16> },
    #[error("{0}")]
    Invalid(String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Pending,
    Paid,
    Cancelled,
    Authorized,
}

impl Status {
    pub fn parse(v: &Value) -> Result<Self, ComgateError> {
        let s = match v {
            Value::String(s) => s.trim().to_uppercase(),
            Value::Null => String::new(),
            other => other.to_string().to_uppercase(),
        };
        match s.as_str() {
            "PENDING" => Ok(Self::Pending),
            "PAID" => Ok(Self::Paid),
            "CANCELLED" => Ok(Self::Cancelled),
            "AUTHORIZED" => Ok(Self::Authorized),
            _ => Err(ComgateError::Invalid(format!(
                "Unsupported Comgate payment status: {}",
                if s.is_empty() { "empty" } else { &s }
            ))),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Paid => "PAID",
            Self::Cancelled => "CANCELLED",
            Self::Authorized => "AUTHORIZED",
        }
    }

    /// Stav platby Medusy (`medusaStatus`): jen PAID je zaplacené.
    pub fn medusa(&self) -> &'static str {
        match self {
            Self::Paid => "captured",
            Self::Cancelled => "canceled",
            Self::Authorized => "pending_authorization",
            Self::Pending => "pending",
        }
    }
}

/// Ověřené údaje o transakci.
#[derive(Clone, Debug)]
pub struct Details {
    pub trans_id: String,
    pub status: Status,
    pub price: i64,
    pub curr: String,
    pub ref_id: String,
    pub raw: Map<String, Value>,
}

impl Details {
    pub fn payment_error_reason(&self) -> Option<&str> {
        self.raw.get("paymentErrorReason").and_then(Value::as_str)
    }
}

/// `resolveComgateTransactionId` — první platné z `transId`, `id`, `payment_id`, `paymentId`.
pub fn transaction_id(data: &Value) -> Option<String> {
    for key in ["transId", "id", "payment_id", "paymentId"] {
        if let Some(s) = data.get(key).and_then(Value::as_str) {
            let t = s.trim();
            if (1..=80).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                return Some(t.to_string());
            }
        }
    }
    None
}

/// `fromComgateMinorUnits`: 12350 → "123.5", 10000 → "100".
pub fn from_minor_units(minor: i64) -> String {
    let s = format!("{:.2}", minor as f64 / 100.0);
    s.strip_suffix(".00").map(String::from).unwrap_or(s)
}

pub struct Client<'a> {
    pub http: &'a reqwest::Client,
    pub cfg: &'a Config,
}

impl Client<'_> {
    /// `requestComgateJson(path)`.
    async fn get_json(&self, path: &str) -> Result<Map<String, Value>, ComgateError> {
        self.request(reqwest::Method::GET, path, None).await
    }

    /// `requestComgateJson(path, { method, body })` — JSON tělo, Basic, bez opakování
    /// (výsledek nedoběhlého založení platby je „neznámý“, TS také neopakuje).
    pub async fn request(&self, method: reqwest::Method, path: &str, body: Option<&Value>) -> Result<Map<String, Value>, ComgateError> {
        let auth = format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", self.cfg.merchant, self.cfg.secret))
        );
        let mut req = self
            .http
            .request(method, format!("{}{path}", self.cfg.base_url.trim_end_matches('/')))
            .header("Authorization", auth);
        if let Some(b) = body {
            req = req.header("Content-Type", "application/json").body(b.to_string());
        }
        let res = req
            .header("Accept", "application/json")
            .timeout(self.cfg.timeout)
            .send()
            .await
            .map_err(|e| ComgateError::Api {
                message: if e.is_timeout() {
                    "Comgate request timed out; the transaction result is unknown".into()
                } else {
                    "Comgate request failed; the transaction result is unknown".into()
                },
                code: None,
                http_status: None,
            })?;
        let status = res.status();
        let raw = res.text().await.unwrap_or_default();
        let payload: Map<String, Value> = if raw.is_empty() {
            Map::new()
        } else {
            serde_json::from_str(&raw).map_err(|_| ComgateError::Api {
                message: "Comgate returned an invalid JSON response".into(),
                code: None,
                http_status: Some(status.as_u16()),
            })?
        };
        let code = payload.get("code").filter(|c| !c.is_null()).map(|c| match c {
            Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
            Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
            _ => f64::NAN,
        });
        if !status.is_success() || code.is_some_and(|c| c != 0.0) {
            let message = match payload.get("message").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                Some(m) => format!("Comgate request failed: {m}"),
                None => format!("Comgate request failed with HTTP {}", status.as_u16()),
            };
            return Err(ComgateError::Api {
                message,
                code: code.filter(|c| c.is_finite()).map(|c| c as i64),
                http_status: Some(status.as_u16()),
            });
        }
        Ok(payload)
    }

    /// `retrieveDetails(transId)` — odpověď musí sedět na dotaz a být úplná.
    pub async fn details(&self, trans_id: &str) -> Result<Details, ComgateError> {
        let payload = self.get_json(&format!("/payment/transId/{}.json", crate::email::encode_uri_component(trans_id))).await?;
        let status = Status::parse(payload.get("status").unwrap_or(&Value::Null))?;
        let returned = transaction_id(&Value::Object(payload.clone()));
        let price = match payload.get("price") {
            Some(Value::Number(n)) => n.as_f64(),
            Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
            _ => None,
        };
        let ref_id = payload.get("refId").and_then(Value::as_str).unwrap_or("");
        let curr = payload.get("curr").and_then(Value::as_str).unwrap_or("");
        let price_ok = price.filter(|p| p.fract() == 0.0 && *p > 0.0 && *p < 9.0e15);
        if returned.as_deref() != Some(trans_id) || price_ok.is_none() || ref_id.is_empty() || curr.is_empty() {
            return Err(ComgateError::Invalid("Comgate returned incomplete or mismatched payment data".into()));
        }
        Ok(Details {
            trans_id: trans_id.to_string(),
            status,
            price: price_ok.unwrap_or(0.0) as i64,
            curr: curr.to_uppercase(),
            ref_id: ref_id.to_string(),
            raw: payload,
        })
    }

    /// `getPaymentStatus({data})` — stav Medusy a ověřené údaje.
    pub async fn payment_status(&self, session_data: &Value) -> Result<(String, Details), ComgateError> {
        let trans_id =
            transaction_id(session_data).ok_or_else(|| ComgateError::Invalid("Comgate transaction ID is required".into()))?;
        let d = self.details(&trans_id).await?;
        Ok((d.status.medusa().to_string(), d))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::mock::{MockServer, Reply};
    use serde_json::json;

    fn cfg(url: &str) -> Config {
        Config { merchant: "123".into(), secret: "tajne".into(), base_url: url.into(), timeout: Duration::from_millis(500) }
    }

    #[test]
    fn helpers() {
        // JS: (123.5).toFixed(2) = "123.50", ořízne se jen ".00".
        assert_eq!(from_minor_units(12350), "123.50");
        assert_eq!(from_minor_units(10000), "100");
        assert_eq!(from_minor_units(1), "0.01");
        assert_eq!(transaction_id(&json!({"id": "  AB12-CD34-EF56 "})), Some("AB12-CD34-EF56".into()));
        assert_eq!(transaction_id(&json!({"transId": "bad id", "paymentId": "X1"})), Some("X1".into()));
    }

    #[tokio::test]
    async fn paid_status_with_basic_auth() {
        let mock = MockServer::start(vec![Reply::json(
            "GET /payment/transId/AB12-CD34-EF56.json",
            200,
            json!({"code": 0, "message": "OK", "test": "true", "price": 45000, "curr": "czk", "label": "Objednávka",
                   "refId": "payses_01", "method": "CARD_CZ_CSOB_2", "transId": "AB12-CD34-EF56", "status": "PAID"}),
        )])
        .await;
        let http = reqwest::Client::new();
        let c = cfg(&mock.url);
        let (status, d) = Client { http: &http, cfg: &c }.payment_status(&json!({"transId": "AB12-CD34-EF56"})).await.unwrap();
        assert_eq!(status, "captured");
        assert_eq!((d.price, d.curr.as_str(), d.ref_id.as_str()), (45000, "CZK", "payses_01"));
        let calls = mock.calls();
        assert_eq!(calls[0].header("authorization").as_deref(), Some("Basic MTIzOnRham5l"));
        assert_eq!(calls[0].header("accept").as_deref(), Some("application/json"));
    }

    #[tokio::test]
    async fn api_error_code_and_mismatch() {
        let mock = MockServer::start(vec![
            Reply::json("GET /payment/transId/A1.json", 200, json!({"code": 1400, "message": "Chybný dotaz"})),
            Reply::json("GET /payment/transId/A2.json", 200, json!({"code": 0, "transId": "JINA", "status": "PAID", "price": 100, "curr": "CZK", "refId": "x"})),
            Reply::text("GET /payment/transId/A3.json", 502, "<html>"),
        ])
        .await;
        let http = reqwest::Client::new();
        let c = cfg(&mock.url);
        let cl = Client { http: &http, cfg: &c };
        let e = cl.details("A1").await.unwrap_err();
        assert!(matches!(&e, ComgateError::Api { code: Some(1400), .. }), "{e:?}");
        assert_eq!(e.to_string(), "Comgate request failed: Chybný dotaz");
        assert_eq!(cl.details("A2").await.unwrap_err().to_string(), "Comgate returned incomplete or mismatched payment data");
        assert_eq!(cl.details("A3").await.unwrap_err().to_string(), "Comgate returned an invalid JSON response");
    }

    #[tokio::test]
    async fn timeout_is_unknown_result() {
        let mock = MockServer::start(vec![Reply::json("GET /payment/transId/T1.json", 200, json!({})).delay_ms(2000)]).await;
        let http = reqwest::Client::new();
        let c = cfg(&mock.url);
        let e = Client { http: &http, cfg: &c }.details("T1").await.unwrap_err();
        assert_eq!(e.to_string(), "Comgate request timed out; the transaction result is unknown");
    }
}
