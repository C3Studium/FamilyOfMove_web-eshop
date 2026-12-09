//! Poskytovatelé plateb projektu (`backend/src/modules/*Payment`, `comgate`) a
//! systémový poskytovatel Medusy (`pp_system_default`). Stejné vstupy a výstupy jako
//! `AbstractPaymentProvider`: `data` relace / platby a stav relace.

use chrono::Utc;
use serde_json::{json, Map, Value};

use crate::{
    cart::bn::Bn,
    error::{ApiError, ApiResult},
    integrations::comgate::{self, ComgateError, Details, Status},
    provoz::Ctx,
};

pub const SYSTEM: &str = "pp_system_default";
pub const PICKUP: &str = "pp_osobni-odber_pickup";
pub const DOBIRKA: &str = "pp_dobirka_ceska-posta";
pub const COMGATE: &str = "pp_comgate_comgate";

/// Poskytovatel, kterého Rust zná (jinak Medusa „Could not resolve“ → 500).
pub fn known(id: &str) -> bool {
    [SYSTEM, PICKUP, DOBIRKA, COMGATE].contains(&id)
}

fn now_iso() -> String {
    crate::db::iso(Utc::now())
}

fn obj(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

fn plain_err(msg: impl Into<String>) -> ApiError {
    ApiError::Other(anyhow::anyhow!(msg.into()))
}

fn cg_err(e: ComgateError) -> ApiError {
    plain_err(e.to_string())
}

fn comgate_cfg(ctx: &Ctx) -> ApiResult<&comgate::Config> {
    ctx.env.comgate.as_ref().ok_or_else(|| plain_err("Comgate credentials are not configured"))
}

/// Vstup `initiatePayment`.
pub struct Initiate<'a> {
    pub amount: Bn,
    pub currency_code: &'a str,
    pub data: Map<String, Value>,
    /// `context.customer` (přihlášený zákazník) — e-mail a jméno pro ComGate.
    pub customer: Option<&'a Value>,
    pub idempotency_key: &'a str,
}

/// `initiatePayment` → (`data` poskytovatele, stav — `None` = `pending`).
pub async fn initiate(ctx: &Ctx, provider: &str, input: &Initiate<'_>) -> ApiResult<(Map<String, Value>, Option<&'static str>)> {
    match provider {
        SYSTEM => Ok((Map::new(), None)),
        PICKUP => Ok((
            obj(&json!({ "pickup": true, "amount": input.amount.json(), "currency_code": input.currency_code, "collected": false })),
            None,
        )),
        DOBIRKA => Ok((
            obj(&json!({ "dobirka": true, "amount": input.amount.json(), "currency_code": input.currency_code, "collected": false })),
            None,
        )),
        COMGATE => comgate_initiate(ctx, input).await,
        other => Err(plain_err(format!("Could not resolve '{other}'"))),
    }
}

/// `authorizePayment` → (stav, `data`).
pub async fn authorize(ctx: &Ctx, provider: &str, data: &Value) -> ApiResult<(String, Map<String, Value>)> {
    match provider {
        SYSTEM => Ok(("authorized".into(), Map::new())),
        PICKUP | DOBIRKA => {
            let mut d = obj(data);
            d.insert("collected".into(), json!(false));
            Ok(("authorized".into(), d))
        }
        COMGATE => comgate_status(ctx, data).await,
        other => Err(plain_err(format!("Could not resolve '{other}'"))),
    }
}

/// `getPaymentStatus`.
pub async fn status(ctx: &Ctx, provider: &str, data: &Value) -> ApiResult<(String, Map<String, Value>)> {
    match provider {
        PICKUP | DOBIRKA => {
            let collected = data.get("collected").is_some_and(crate::cart::project::truthy_js);
            Ok((if collected { "captured" } else { "authorized" }.into(), obj(data)))
        }
        COMGATE => comgate_status(ctx, data).await,
        _ => Ok(("authorized".into(), obj(data))),
    }
}

/// `capturePayment` → `data`.
pub async fn capture(ctx: &Ctx, provider: &str, data: &Value) -> ApiResult<Map<String, Value>> {
    match provider {
        SYSTEM => Ok(Map::new()),
        PICKUP | DOBIRKA => {
            let mut d = obj(data);
            d.insert("collected".into(), json!(true));
            d.insert("collected_at".into(), json!(now_iso()));
            Ok(d)
        }
        COMGATE => comgate_capture(ctx, data).await,
        other => Err(plain_err(format!("Could not resolve '{other}'"))),
    }
}

/// `cancelPayment` → `data`.
pub async fn cancel(ctx: &Ctx, provider: &str, data: &Value) -> ApiResult<Map<String, Value>> {
    match provider {
        SYSTEM => Ok(Map::new()),
        PICKUP | DOBIRKA => {
            let mut d = obj(data);
            d.insert("canceled".into(), json!(true));
            Ok(d)
        }
        COMGATE => comgate_cancel(ctx, data).await,
        other => Err(plain_err(format!("Could not resolve '{other}'"))),
    }
}

/// `refundPayment` → `data`. `amount` = `refund.raw_amount`, `key` = id vratky (idempotence).
pub async fn refund(ctx: &Ctx, provider: &str, data: &Value, amount: &crate::cart::bn::Bn, key: &str) -> ApiResult<Map<String, Value>> {
    let raw = json!({ "value": crate::body::js_string(&amount.json()), "precision": 20 });
    match provider {
        SYSTEM => Ok(Map::new()),
        PICKUP => {
            let mut d = obj(data);
            d.insert("refunded_amount".into(), raw);
            d.insert("refunded_at".into(), json!(now_iso()));
            Ok(d)
        }
        DOBIRKA => {
            let mut d = obj(data);
            d.insert("refunded".into(), json!(true));
            d.insert("refunded_at".into(), json!(now_iso()));
            Ok(d)
        }
        COMGATE => comgate_refund(ctx, data, amount, key).await,
        other => Err(plain_err(format!("Could not resolve '{other}'"))),
    }
}

/// ComGate `refundPayment`: jen zaplacená platba, nejvýš zaplacená částka (součet vratek
/// v `refundedAmountMinor`), opakovaný klíč nic nepošle.
async fn comgate_refund(ctx: &Ctx, data: &Value, amount: &crate::cart::bn::Bn, key: &str) -> ApiResult<Map<String, Value>> {
    let trans = comgate::transaction_id(data).ok_or_else(|| plain_err("Comgate transaction ID is required for refund"))?;
    let d = details(ctx, &trans).await?;
    if d.status != Status::Paid {
        return Err(plain_err(format!("Only PAID Comgate payments can be refunded; {trans} is {}", d.status.as_str())));
    }
    if !key.is_empty() && data.get("lastRefundIdempotencyKey").and_then(Value::as_str) == Some(key) {
        return Ok(obj(data));
    }
    let minor = minor_units(amount, &d.curr)?;
    let before = data.get("refundedAmountMinor").map(|v| crate::provoz::customer_email::to_number(Some(v))).unwrap_or(0.0);
    if before < 0.0 || before.fract() != 0.0 || before as i64 + minor > d.price {
        return Err(plain_err("Comgate refund cannot exceed the original payment amount"));
    }
    let before = before as i64;
    let mut body = json!({ "transId": trans, "amount": minor, "test": test_mode_value(d.raw.get("test").unwrap_or(&Value::Null)) });
    if !key.is_empty() {
        body["refId"] = json!(key);
    }
    let cfg = comgate_cfg(ctx)?;
    comgate::Client { http: &ctx.http, cfg }.request(reqwest::Method::POST, "/refund.json", Some(&body)).await.map_err(cg_err)?;
    let mut extra = Map::new();
    extra.insert("lastRefundAmount".into(), json!(comgate::from_minor_units(minor)));
    extra.insert("lastRefundAmountMinor".into(), json!(minor));
    extra.insert("lastRefundIdempotencyKey".into(), if key.is_empty() { Value::Null } else { json!(key) });
    extra.insert("lastRefundRequestedAt".into(), json!(now_iso()));
    extra.insert("refundedAmountMinor".into(), json!(before + minor));
    Ok(provider_data(&obj(data), &d, extra))
}

/// `deletePayment` (zahození relace) → `data`.
pub async fn delete(ctx: &Ctx, provider: &str, data: &Value) -> ApiResult<Map<String, Value>> {
    match provider {
        SYSTEM => Ok(Map::new()),
        PICKUP | DOBIRKA => Ok(obj(data)),
        COMGATE => comgate_delete(ctx, data).await,
        other => Err(plain_err(format!("Could not resolve '{other}'"))),
    }
}

// ── ComGate (`modules/comgate/service.ts`) ───────────────────────────────────────

fn opt_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

const COUNTRIES: &[&str] = &[
    "ALL", "AT", "BE", "CY", "CZ", "DE", "EE", "EL", "ES", "FI", "FR", "GB", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "NO", "PL", "PT",
    "RO", "SI", "SK", "SE", "US",
];

fn country(v: Option<&Value>, fallback: &str) -> String {
    let n = match v {
        Some(Value::String(s)) => s.trim().to_uppercase(),
        Some(Value::Null) | None => String::new(),
        Some(o) => o.to_string().trim().to_uppercase(),
    };
    if COUNTRIES.contains(&n.as_str()) {
        n
    } else {
        fallback.to_string()
    }
}

fn method(v: Option<&Value>, fallback: &str) -> String {
    let Some(Value::String(s)) = v else { return fallback.to_string() };
    let n = s.trim().to_uppercase();
    let ok = !n.is_empty()
        && n.len() <= 128
        && n.chars().next().is_some_and(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && n.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || "_.+-".contains(c));
    if ok {
        n
    } else {
        fallback.to_string()
    }
}

fn test_mode(v: Option<&str>) -> bool {
    matches!(v.map(|s| s.trim().to_lowercase()).as_deref(), Some("1" | "true" | "yes" | "on"))
}

fn test_mode_value(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::String(s) => test_mode(Some(s)),
        Value::Null => false,
        other => test_mode(Some(&other.to_string())),
    }
}

/// `toComgateMinorUnits`.
pub fn minor_units(amount: &Bn, currency: &str) -> ApiResult<i64> {
    let limits: &[(&str, i64, i64)] = &[
        ("CZK", 100, 100_000_000),
        ("EUR", 10, 4_000_000),
        ("PLN", 100, 17_000_000),
        ("HUF", 10_000, 1_250_000_000),
        ("USD", 100, 4_500_000),
        ("GBP", 100, 3_500_000),
        ("RON", 500, 19_000_000),
        ("HRK", 100, 2_147_483_647),
        ("NOK", 50, 40_000_000),
        ("SEK", 50, 39_000_000),
    ];
    let cur = currency.to_uppercase();
    let numeric = amount.to_f64();
    let Some(&(_, min, max)) = limits.iter().find(|(c, _, _)| *c == cur) else {
        return Err(plain_err(format!("Unsupported or invalid Comgate amount for {cur}")));
    };
    if !numeric.is_finite() || numeric <= 0.0 {
        return Err(plain_err(format!("Unsupported or invalid Comgate amount for {cur}")));
    }
    let minor = (numeric * 100.0).round();
    if (minor / 100.0 - numeric).abs() > 1e-8 {
        return Err(plain_err(format!("Comgate amount has too many decimal places for {cur}")));
    }
    let minor = minor as i64;
    if minor < min || minor > max {
        return Err(plain_err(format!("Comgate amount is outside the supported {cur} range")));
    }
    if cur == "HUF" && minor % 100 != 0 {
        return Err(plain_err("Comgate HUF amounts must be whole forints"));
    }
    Ok(minor)
}

/// `resolveStorefrontReturnUrl`.
fn return_url(ctx: &Ctx, path: Option<&Value>, fallback: &str) -> ApiResult<String> {
    let base = ctx.cfg.storefront_public_url.as_deref().ok_or_else(|| plain_err("STOREFRONT_PUBLIC_URL is required for Comgate payments"))?;
    let base = url::Url::parse(base).map_err(|_| plain_err("STOREFRONT_PUBLIC_URL must use HTTP or HTTPS"))?;
    if !["http", "https"].contains(&base.scheme()) {
        return Err(plain_err("STOREFRONT_PUBLIC_URL must use HTTP or HTTPS"));
    }
    let p = match path.and_then(Value::as_str) {
        Some(p) if p.starts_with('/') && !p.starts_with("//") => p.to_string(),
        _ => fallback.to_string(),
    };
    Ok(base.join(&p).map(|u| u.to_string()).unwrap_or_else(|_| format!("{}{p}", base.as_str().trim_end_matches('/'))))
}

/// `cleanRecord` — bez `undefined`/`null`/`""`.
fn clean(m: Map<String, Value>) -> Map<String, Value> {
    m.into_iter().filter(|(_, v)| !(v.is_null() || v.as_str() == Some(""))).collect()
}

/// `providerData(existing, details, extra)`.
pub fn provider_data(existing: &Map<String, Value>, d: &Details, extra: Map<String, Value>) -> Map<String, Value> {
    let mut m = existing.clone();
    let price = d.price;
    for (k, v) in [
        ("id", json!(d.trans_id)),
        ("transId", json!(d.trans_id)),
        ("session_id", json!(d.ref_id)),
        ("refId", json!(d.ref_id)),
        ("method", d.raw.get("method").cloned().unwrap_or(Value::Null)),
        ("providerStatus", json!(d.status.as_str())),
        ("provider_status", json!(d.status.as_str())),
        ("amount", json!(comgate::from_minor_units(price))),
        ("price", json!(price)),
        ("currency", json!(d.curr.to_lowercase())),
        ("curr", json!(d.curr)),
        ("test", json!(test_mode_value(d.raw.get("test").unwrap_or(&Value::Null)))),
        ("paymentErrorReason", d.raw.get("paymentErrorReason").cloned().unwrap_or(Value::Null)),
        ("lastCheckedAt", json!(now_iso())),
    ] {
        // `cleanRecord` maže i klíče, které by `existing` jinak neslo dál.
        m.insert(k.to_string(), v);
    }
    for (k, v) in extra {
        m.insert(k, v);
    }
    clean(m)
}

async fn details(ctx: &Ctx, trans_id: &str) -> ApiResult<Details> {
    let cfg = comgate_cfg(ctx)?;
    comgate::Client { http: &ctx.http, cfg }.details(trans_id).await.map_err(cg_err)
}

async fn comgate_status(ctx: &Ctx, data: &Value) -> ApiResult<(String, Map<String, Value>)> {
    let trans = comgate::transaction_id(data).ok_or_else(|| plain_err("Comgate transaction ID is required"))?;
    let d = details(ctx, &trans).await?;
    Ok((d.status.medusa().to_string(), provider_data(&obj(data), &d, Map::new())))
}

async fn comgate_initiate(ctx: &Ctx, input: &Initiate<'_>) -> ApiResult<(Map<String, Value>, Option<&'static str>)> {
    let cfg = comgate_cfg(ctx)?;
    let data = &input.data;
    let dv = Value::Object(data.clone());
    if let Some(existing) = comgate::transaction_id(&dv) {
        let d = details(ctx, &existing).await?;
        let status = d.status.medusa();
        return Ok((provider_data(data, &d, Map::new()), Some(status)));
    }
    let opt_currency = std::env::var("COMGATE_CURRENCY").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "CZK".into());
    let currency = if input.currency_code.is_empty() { opt_currency } else { input.currency_code.to_string() }.trim().to_uppercase();
    let price = minor_units(&input.amount, &currency)?;
    let session_id = opt_str(data.get("session_id")).unwrap_or_else(|| input.idempotency_key.to_string());
    let cart_id = opt_str(data.get("cart_id"));
    let opt_country = std::env::var("COMGATE_COUNTRY").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "CZ".into());
    let country = country(data.get("country_code"), &country(Some(&json!(opt_country)), "CZ"));
    let opt_method = std::env::var("COMGATE_METHOD").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "ALL".into());
    let method = method(data.get("method"), &method(Some(&json!(opt_method)), "ALL"));
    let cust = |k: &str| input.customer.and_then(|c| opt_str(c.get(k)));
    let email = cust("email").or_else(|| opt_str(data.get("email")));
    let phone = cust("phone").or_else(|| opt_str(data.get("phone")));
    if email.is_none() && phone.is_none() {
        return Err(plain_err("Comgate requires a customer email address or phone number"));
    }
    let first = cust("first_name").or_else(|| opt_str(data.get("first_name"))).unwrap_or_default();
    let last = cust("last_name").or_else(|| opt_str(data.get("last_name"))).unwrap_or_default();
    let full = opt_str(data.get("full_name"))
        .or_else(|| Some(format!("{first} {last}").trim().to_string()).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "Zákazník".into());
    let delivery_raw = match data.get("delivery") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => "undefined".into(),
        Some(o) => o.to_string(),
    };
    let delivery = if ["HOME_DELIVERY", "PICKUP", "ELECTRONIC_DELIVERY"].contains(&delivery_raw.as_str()) { delivery_raw } else { "HOME_DELIVERY".into() };
    let category = if data.get("category").and_then(Value::as_str) == Some("OTHER") { "OTHER" } else { "PHYSICAL_GOODS_ONLY" };
    let fallback = match &cart_id {
        Some(c) => format!("/{}/cart/{c}", country.to_lowercase()),
        None => format!("/{}/payment/{session_id}", country.to_lowercase()),
    };
    let paid = return_url(ctx, data.get("url_paid"), &format!("{fallback}/confirmed"))?;
    let cancelled = return_url(ctx, data.get("url_cancelled"), &format!("{fallback}/canceled"))?;
    let pending = return_url(ctx, data.get("url_pending"), &format!("{fallback}/pending"))?;
    let expiration = match data.get("expirationTime") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(v) => {
            let n = v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()).trim().to_lowercase();
            let (num, unit) = n.split_at(n.len().saturating_sub(1));
            let q: i64 = num.parse().ok().filter(|q| *q > 0 && !num.starts_with('0')).ok_or_else(|| plain_err("Invalid Comgate expirationTime"))?;
            let minutes = match unit {
                "d" => q * 1440,
                "h" => q * 60,
                "m" => q,
                _ => return Err(plain_err("Invalid Comgate expirationTime")),
            };
            if !(30..=10_080).contains(&minutes) {
                return Err(plain_err("Comgate expirationTime must be between 30m and 7d"));
            }
            Some(n)
        }
    };
    let test = test_mode(std::env::var("COMGATE_TEST").ok().as_deref());
    let home = delivery == "HOME_DELIVERY";
    let label: String = opt_str(data.get("label")).unwrap_or_else(|| "E-shop".into()).chars().take(16).collect();
    let mut payload = Map::new();
    let mut put = |k: &str, v: Value| {
        payload.insert(k.to_string(), v);
    };
    put("test", json!(test));
    put("country", json!(country));
    put("price", json!(price));
    put("curr", json!(currency));
    put("label", json!(label));
    put("refId", json!(session_id));
    put("payerId", cart_id.clone().map(Value::String).unwrap_or(Value::Null));
    put("method", json!(method));
    put("email", email.map(Value::String).unwrap_or(Value::Null));
    put("phone", phone.map(Value::String).unwrap_or(Value::Null));
    put("fullName", json!(full));
    put("billingAddrCity", opt_str(data.get("billing_city")).map(Value::String).unwrap_or(Value::Null));
    put("billingAddrStreet", opt_str(data.get("billing_street")).map(Value::String).unwrap_or(Value::Null));
    put("billingAddrPostalCode", opt_str(data.get("billing_postal_code")).map(Value::String).unwrap_or(Value::Null));
    put("billingAddrCountry", json!(country));
    put("delivery", json!(delivery));
    let home_v = |k: &str| if home { opt_str(data.get(k)).map(Value::String).unwrap_or(Value::Null) } else { Value::Null };
    put("homeDeliveryCity", home_v("shipping_city"));
    put("homeDeliveryStreet", home_v("shipping_street"));
    put("homeDeliveryPostalCode", home_v("shipping_postal_code"));
    put("homeDeliveryCountry", if home { json!(country) } else { Value::Null });
    put("category", json!(category));
    put("name", opt_str(data.get("name")).map(Value::String).unwrap_or(Value::Null));
    put("lang", json!(opt_str(data.get("lang")).unwrap_or_else(|| "cs".into())));
    put("preauth", if data.get("preauth") == Some(&Value::Bool(true)) { json!(true) } else { Value::Null });
    put("expirationTime", expiration.map(Value::String).unwrap_or(Value::Null));
    put("enableApplePayGooglePay", json!(data.get("enableApplePayGooglePay") != Some(&Value::Bool(false))));
    put("url_paid", json!(paid));
    put("url_cancelled", json!(cancelled));
    put("url_pending", json!(pending));
    let payload = Value::Object(clean(payload));
    let res = comgate::Client { http: &ctx.http, cfg }.request(reqwest::Method::POST, "/payment.json", Some(&payload)).await.map_err(cg_err)?;
    let res_v = Value::Object(res.clone());
    let trans = comgate::transaction_id(&res_v);
    let redirect = res.get("redirect").and_then(Value::as_str).filter(|r| r.starts_with("https://"));
    let (Some(_), Some(redirect)) = (trans, redirect) else {
        return Err(plain_err("Comgate returned an invalid payment creation response"));
    };
    let trans_id = res.get("transId").cloned().unwrap_or(Value::Null);
    let out = json!({
        "id": trans_id,
        "transId": trans_id,
        "redirectUrl": redirect,
        "method": method,
        "session_id": session_id,
        "refId": session_id,
        "providerStatus": "PENDING",
        "provider_status": "PENDING",
        "amount": comgate::from_minor_units(price),
        "price": price,
        "currency": currency.to_lowercase(),
        "curr": currency,
        "test": test,
        "idempotency_key": input.idempotency_key,
        "createdAt": now_iso(),
    });
    Ok((obj(&out), Some("pending")))
}

async fn comgate_capture(ctx: &Ctx, data: &Value) -> ApiResult<Map<String, Value>> {
    let trans = comgate::transaction_id(data).ok_or_else(|| plain_err("Comgate transaction ID is required for capture"))?;
    let mut d = details(ctx, &trans).await?;
    if d.status == Status::Paid {
        return Ok(provider_data(&obj(data), &d, Map::new()));
    }
    if d.status != Status::Authorized {
        return Err(plain_err(format!("Comgate payment {trans} cannot be captured from {}", d.status.as_str())));
    }
    let cfg = comgate_cfg(ctx)?;
    comgate::Client { http: &ctx.http, cfg }
        .request(reqwest::Method::PUT, &format!("/preauth/transId/{}.json", crate::email::encode_uri_component(&trans)), Some(&json!({ "amount": d.price })))
        .await
        .map_err(cg_err)?;
    d = details(ctx, &trans).await?;
    if d.status != Status::Paid {
        return Err(plain_err(format!("Comgate pre-authorization {trans} has not reached PAID status")));
    }
    Ok(provider_data(&obj(data), &d, Map::new()))
}

async fn comgate_cancel(ctx: &Ctx, data: &Value) -> ApiResult<Map<String, Value>> {
    let Some(trans) = comgate::transaction_id(data) else { return Ok(obj(data)) };
    let d = details(ctx, &trans).await?;
    if d.status == Status::Cancelled {
        return Ok(provider_data(&obj(data), &d, Map::new()));
    }
    if d.status == Status::Paid {
        return Err(plain_err(format!("Paid Comgate payment {trans} cannot be cancelled; use a refund")));
    }
    let kind = if d.status == Status::Authorized { "preauth" } else { "payment" };
    let cfg = comgate_cfg(ctx)?;
    comgate::Client { http: &ctx.http, cfg }
        .request(reqwest::Method::DELETE, &format!("/{kind}/transId/{}.json", crate::email::encode_uri_component(&trans)), None)
        .await
        .map_err(cg_err)?;
    let mut cancelled = d.clone();
    cancelled.status = Status::Cancelled;
    Ok(provider_data(&obj(data), &cancelled, Map::new()))
}

async fn comgate_delete(ctx: &Ctx, data: &Value) -> ApiResult<Map<String, Value>> {
    let Some(trans) = comgate::transaction_id(data) else { return Ok(obj(data)) };
    let d = match details(ctx, &trans).await {
        Ok(d) => d,
        Err(e) => {
            tracing::warn!("Comgate transaction {trans} could not be read while dropping its session ({e}); leaving it be");
            return Ok(obj(data));
        }
    };
    if matches!(d.status, Status::Paid | Status::Authorized) {
        return Err(plain_err(format!(
            "Comgate payment {trans} is {}; refusing to drop the Medusa session it belongs to",
            d.status.as_str()
        )));
    }
    if d.status != Status::Cancelled {
        let cfg = comgate_cfg(ctx)?;
        if let Err(e) = (comgate::Client { http: &ctx.http, cfg })
            .request(reqwest::Method::DELETE, &format!("/payment/transId/{}.json", crate::email::encode_uri_component(&trans)), None)
            .await
        {
            tracing::warn!("Comgate transaction {trans} could not be cancelled ({e}); leaving it to expire");
        }
    }
    Ok(provider_data(&obj(data), &d, Map::new()))
}

/// Ověření oznámení ComGate (`getWebhookActionAndData`) → (akce, relace, částka, ověřené údaje).
pub enum Webhook {
    NotSupported,
    Action { action: &'static str, session_id: String, amount: String, details: Details },
}

pub async fn comgate_webhook(ctx: &Ctx, callback: &Map<String, Value>) -> ApiResult<Webhook> {
    let cfg = comgate_cfg(ctx)?;
    let present = |k: &str| callback.get(k).is_some_and(|v| v.as_str() != Some("") && !v.is_null());
    let js = |k: &str| callback.get(k).map(crate::body::js_string).unwrap_or_default();
    // Porovnání bez časového kanálu (TS: sha256 obou stran + timingSafeEqual).
    let same = |a: &str, b: &str| {
        use sha2::{Digest, Sha256};
        let (x, y) = (Sha256::digest(a.as_bytes()), Sha256::digest(b.as_bytes()));
        x.iter().zip(y.iter()).fold(0u8, |acc, (p, q)| acc | (p ^ q)) == 0
    };
    if (present("secret") && !same(&js("secret"), &cfg.secret)) || (present("merchant") && !same(&js("merchant"), &cfg.merchant)) {
        tracing::warn!("Rejected an unauthenticated Comgate push notification");
        return Ok(Webhook::NotSupported);
    }
    let Some(trans) = comgate::transaction_id(&Value::Object(callback.clone())) else {
        tracing::warn!("Rejected a Comgate push notification without transId");
        return Ok(Webhook::NotSupported);
    };
    let d = details(ctx, &trans).await?;
    let mismatch = callback.get("price").is_some_and(|p| crate::body::js_string(p).trim().parse::<f64>().ok() != Some(d.price as f64))
        || callback.get("curr").is_some_and(|c| crate::body::js_string(c).to_uppercase() != d.curr)
        || callback.get("refId").is_some_and(|r| crate::body::js_string(r) != d.ref_id)
        || callback.get("test").is_some_and(|t| test_mode_value(t) != test_mode_value(d.raw.get("test").unwrap_or(&Value::Null)));
    if mismatch {
        tracing::warn!("Rejected mismatched Comgate push notification for {trans}");
        return Ok(Webhook::NotSupported);
    }
    if !d.ref_id.starts_with("payses_") {
        tracing::warn!("Ignored Comgate transaction {trans} without a Medusa payment-session reference");
        return Ok(Webhook::NotSupported);
    }
    let action = match d.status {
        Status::Paid => "captured",
        Status::Cancelled => "canceled",
        Status::Authorized => "pending_authorization",
        Status::Pending => "pending",
    };
    Ok(Webhook::Action { action, session_id: d.ref_id.clone(), amount: comgate::from_minor_units(d.price), details: d })
}
