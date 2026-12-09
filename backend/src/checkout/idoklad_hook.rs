//! Hlášení o úhradách z iDokladu — `POST /hooks/idoklad` (`api/hooks/idoklad/route.ts`,
//! `lib/idoklad-webhook.ts`): automatická verze tlačítka „Peníze přišly (dobírka)“.
//!
//! Veřejné, takže se každé hlášení prokazuje podpisem `X-idoklad-signature: sha256=<HEX>`
//! (HMAC-SHA256 surového těla klíčem `IDOKLAD_WEBHOOK_SECRET`):
//! - 503 — tajemství není nastavené, 401 — podpis chybí / nesedí,
//! - 200 — ověřené; jiné události, neznámé faktury, částečné úhrady a objednávky mimo
//!   dobírku se jen zalogují (částečná jde majitelce), duplicity se potvrdí bez druhého zápisu,
//! - 500 — skutečná chyba zpracování (iDoklad to zkusí znovu).
//!
//! `PaymentCreated` na `IssuedInvoice` → faktura z iDokladu → objednávka podle VS (= číslo
//! objednávky) A razítka `idoklad_invoice_id` v metadatech → `idoklad_invoice_paid_at` (ať se
//! faktura neplatí v iDokladu podruhé) → zachycení platby dobírky.

use std::sync::{atomic::AtomicBool, Arc};

use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

use crate::{
    admin::write::payments::{capture_dobirka, Dobirka},
    integrations::idoklad::Client,
    provoz::notify::{notify_merchant, Audience, MerchantNotification},
    AppState,
};

pub const SIGNATURE_HEADER: &str = "x-idoklad-signature";

/// `verifyIdokladSignature` — `sha256=<64 hex>` (velikost písmen nerozhoduje), porovnání
/// v konstantním čase.
pub fn verify_signature(secret: &str, header: Option<&str>, payload: &[u8]) -> bool {
    if secret.is_empty() {
        return false;
    }
    let Some(h) = header.map(str::trim) else { return false };
    let Some(hex) = h.strip_prefix("sha256=").filter(|x| x.len() == 64 && x.bytes().all(|b| b.is_ascii_hexdigit())) else { return false };
    let Ok(provided) = (0..32).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)).collect::<Result<Vec<u8>, _>>() else { return false };
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC bere klíč libovolné délky");
    mac.update(payload);
    mac.verify_slice(&provided).is_ok()
}

struct Event {
    entity: Value,
    action: Value,
    entity_id: Option<i64>,
}

fn pos_int(v: Option<&Value>) -> Option<i64> {
    let f = match v? {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse().ok()? }
        }
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Null => 0.0,
        _ => return None,
    };
    (f.is_finite() && f > 0.0).then_some(f.trunc() as i64)
}

fn first<'a>(o: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()))
}

fn read_event(o: &serde_json::Map<String, Value>) -> Event {
    Event {
        entity: first(o, &["EntityType", "entityType"]).cloned().unwrap_or(Value::Null),
        action: first(o, &["EventType", "eventType", "ActionType", "actionType"]).cloned().unwrap_or(Value::Null),
        entity_id: pos_int(first(o, &["EntityId", "entityId"])),
    }
}

/// `extractIdokladDelivery` → (id doručení, události).
fn extract(body: &Value) -> (Option<String>, Vec<Event>) {
    let events = |a: &Vec<Value>| a.iter().filter_map(Value::as_object).map(read_event).collect::<Vec<_>>();
    match body {
        Value::Array(a) => (None, events(a)),
        Value::Object(o) => {
            let id = first(o, &["DeliveryId", "deliveryId"]).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            if let Some(Value::Array(a)) = first(o, &["Events", "events"]) {
                return (id, events(a));
            }
            if o.contains_key("EntityType") || o.contains_key("EventType") || o.contains_key("EntityId") {
                return (id, vec![read_event(o)]);
            }
            (id, vec![])
        }
        _ => (None, vec![]),
    }
}

fn is_issued_invoice(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.as_f64() == Some(0.0),
        Value::String(s) => s == "0" || s.trim().eq_ignore_ascii_case("issuedinvoice"),
        _ => false,
    }
}

fn is_payment_created(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.as_f64() == Some(4.0),
        Value::String(s) => s == "4" || s.trim().eq_ignore_ascii_case("paymentcreated"),
        _ => false,
    }
}

/// `Number(x)` jako v JS (jen co dává smysl u čísel z iDokladu a metadat).
fn js_number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse().unwrap_or(f64::NAN) }
        }
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Null) => 0.0,
        _ => f64::NAN,
    }
}

/// `invoicePaymentVerdict` — `PaymentStatus` 1/3 = celá, 2 = částečná.
fn verdict(invoice: &Value) -> &'static str {
    match js_number(invoice.get("PaymentStatus")) {
        s if s == 1.0 || s == 3.0 => "paid",
        s if s == 2.0 => "partial",
        _ => "unpaid",
    }
}

static WARNED_MISSING_SECRET: AtomicBool = AtomicBool::new(false);

pub async fn hook(State(state): State<Arc<AppState>>, headers: HeaderMap, raw: Bytes) -> Response {
    let secret = std::env::var("IDOKLAD_WEBHOOK_SECRET").unwrap_or_default();
    if secret.is_empty() {
        if !WARNED_MISSING_SECRET.swap(true, std::sync::atomic::Ordering::Relaxed) {
            tracing::warn!("[idoklad] IDOKLAD_WEBHOOK_SECRET není nastaven — hlášení o úhradách z iDokladu se zatím nepřijímají a dobírky se párují jen ručně.");
        }
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "ok": false }))).into_response();
    }
    let header = headers.get(SIGNATURE_HEADER).and_then(|v| v.to_str().ok());
    if !verify_signature(&secret, header, &raw) {
        tracing::warn!("[idoklad] Odmítnuto hlášení s neplatným podpisem ({}).", if header.is_some() { "podpis nesedí" } else { "bez podpisu" });
        return (StatusCode::UNAUTHORIZED, Json(json!({ "ok": false }))).into_response();
    }
    // express.json čte jen JSON; jiné tělo = `{}` (žádná událost).
    let is_json = headers.get(axum::http::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).is_some_and(|c| c.to_ascii_lowercase().contains("json"));
    let body: Value = if is_json {
        match serde_json::from_slice(&raw) {
            Ok(b) => b,
            Err(_) => {
                tracing::warn!("[idoklad] Podepsané hlášení nešlo přečíst — přeskočeno.");
                return Json(json!({ "received": true })).into_response();
            }
        }
    } else {
        json!({})
    };
    let (delivery_id, events) = extract(&body);
    let payments: Vec<i64> = events.iter().filter(|e| is_issued_invoice(&e.entity) && is_payment_created(&e.action)).filter_map(|e| e.entity_id).collect();
    let did = delivery_id.unwrap_or_default();
    if payments.is_empty() {
        tracing::info!("[idoklad] Hlášení {did} jiného typu než úhrada faktury — přeskočeno.");
        return Json(json!({ "received": true })).into_response();
    }
    for invoice_id in payments {
        if let Err(e) = invoice_payment(&state, invoice_id).await {
            tracing::error!("[idoklad] Hlášení o úhradě {did} se nepodařilo zpracovat: {e}");
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false }))).into_response();
        }
    }
    Json(json!({ "received": true })).into_response()
}

async fn invoice_payment(state: &Arc<AppState>, invoice_id: i64) -> anyhow::Result<()> {
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let Some(cfg) = ctx.env.idoklad.as_ref() else {
        tracing::warn!("[idoklad] Hlášení o úhradě faktury {invoice_id} přišlo, ale iDoklad není nakonfigurován — přeskočeno.");
        return Ok(());
    };
    let invoice = match (Client { http: &ctx.http, cfg }).get_invoice(invoice_id).await {
        Ok(i) => i,
        Err(e) => {
            // Faktura jiné agendy / smazaná — opakování by nic nezměnilo.
            tracing::warn!("[idoklad] Fakturu {invoice_id} z hlášení o úhradě se nepodařilo načíst — přeskočeno. ({e})");
            return Ok(());
        }
    };
    let vs_text = match invoice.get("VariableSymbol") {
        None | Some(Value::Null) => String::new(),
        Some(v) => crate::body::js_string(v).trim().to_string(),
    };
    let vs = js_number(Some(&json!(vs_text)));
    if !(vs.is_finite() && vs > 0.0) {
        tracing::warn!("[idoklad] Faktura {invoice_id} nemá variabilní symbol s číslem objednávky — přeskočeno.");
        return Ok(());
    }
    let vs_disp = crate::body::js_string(&crate::db::num_json(vs));
    // Razítko v metadatech je rozhodující — samotná shoda čísla objednávky peníze nehýbe.
    let rows = if vs.fract() == 0.0 && vs < i32::MAX as f64 {
        sqlx::query(r#"select id, display_id, metadata from "order" where display_id = $1 and deleted_at is null"#).bind(vs as i32).fetch_all(&ctx.db).await?
    } else {
        Vec::new()
    };
    let order = rows.iter().map(crate::db::row_json).find(|o| js_number(o.get("metadata").and_then(|m| m.get("idoklad_invoice_id"))) == invoice_id as f64);
    let Some(order) = order else {
        tracing::warn!("[idoklad] K faktuře {invoice_id} (VS {vs_disp}) nepatří žádná objednávka — přeskočeno.");
        return Ok(());
    };
    let oid = order.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let disp = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    let owner = |key: String, title: String, description: &str| MerchantNotification {
        key,
        title,
        description: Some(description.into()),
        audience: Some(Audience::Owner),
        email: true,
        resource: Some((oid.clone(), "order".into())),
        ..Default::default()
    };

    // `PaymentCreated` chodí i na částečnou úhradu — dobírka se zapisuje jen celá.
    let v = verdict(&invoice);
    if v != "paid" {
        if v == "partial" {
            let n = owner(
                format!("mn:dobirka-castecne:{oid}:{invoice_id}"),
                format!("Objednávka #{disp}: iDoklad hlásí jen částečnou úhradu faktury"),
                "K faktuře přišla platba, ale ne celá částka. Dobírka se proto NEZAPSALA jako přijatá — zkontrolujte výpis a případně použijte „Peníze přišly (dobírka)“.",
            );
            let _ = notify_merchant(&ctx, &n).await;
        }
        tracing::info!("[idoklad] Objednávka #{disp}: faktura {invoice_id} není uhrazená celá ({v}) — nic se nezapisuje.");
        return Ok(());
    }

    // iDoklad o úhradě ví — razítko PŘED zachycením, ať ji `payment.captured` neplatí podruhé.
    let paid_at = order.get("metadata").and_then(|m| m.get("idoklad_invoice_paid_at"));
    if !crate::admin::merchant_orders::truthy(paid_at) {
        sqlx::query(r#"update "order" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('idoklad_invoice_paid_at', $2::text), updated_at = now() where id = $1"#)
            .bind(&oid)
            .bind(crate::db::iso(chrono::Utc::now()))
            .execute(&ctx.db)
            .await?;
    }
    match capture_dobirka(state, &oid, Some("idoklad-webhook")).await.map_err(|e| anyhow::anyhow!(e.to_string()))? {
        Dobirka::Captured => {
            let n = owner(
                format!("mn:dobirka-sparovana:{oid}"),
                format!("Dobírka u objednávky #{disp} spárována s platbou"),
                "iDoklad ohlásil úhradu faktury a peníze z dobírky jsou zapsané jako přijaté.",
            );
            let _ = notify_merchant(&ctx, &n).await;
        }
        Dobirka::Already => tracing::info!("[idoklad] Objednávka #{disp}: úhrada z hlášení už byla zapsaná dřív — nic se nemění."),
        Dobirka::NotDobirka | Dobirka::NotFound => tracing::info!("[idoklad] Objednávka #{disp}: hlášení o úhradě se netýká dobírky — přeskočeno."),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn podpis_jako_ts() {
        let body = br#"{"EntityType":0,"EventType":4,"EntityId":42}"#;
        let mut mac = Hmac::<Sha256>::new_from_slice(b"tajne").unwrap();
        mac.update(body);
        let hex: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02X}")).collect();
        assert!(verify_signature("tajne", Some(&format!("sha256={hex}")), body));
        assert!(verify_signature("tajne", Some(&format!(" sha256={} ", hex.to_lowercase())), body));
        assert!(!verify_signature("jine", Some(&format!("sha256={hex}")), body));
        assert!(!verify_signature("tajne", None, body));
        let (_, ev) = extract(&serde_json::from_slice(body).unwrap());
        assert!(is_issued_invoice(&ev[0].entity) && is_payment_created(&ev[0].action) && ev[0].entity_id == Some(42));
    }
}
