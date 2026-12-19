//! Reklamační protokol jako PDF — `backend/src/lib/reklamacni-protokol.ts`
//! (`generateProtocolPdf`, `buildAndStoreProtocol`).
//!
//! PDF kreslí storefront (`POST /api/internal/pdf/render`, doklad `claim-protocol` =
//! `storefront/src/lib/pdf/claim-protocol.ts`, kopie kódu Medusy): stejný vstup → stejné
//! bajty jako pdf-lib v Meduse (kromě času vytvoření, který pdf-lib do PDF zapisuje).
//! Data a prodávajícího skládá Rust. Soubor jde do soukromého bucketu stejně jako
//! v Meduse (`Protokol-<číslo>.pdf` → klíč `protokol-<číslo>-<ULID>.pdf`).

use chrono::{DateTime, Utc};
use serde_json::{json, Value};

use crate::provoz::Ctx;

/// Jedna refundace v protokolu (`ProtocolRefund`).
#[derive(Clone, Debug)]
pub struct Refund {
    pub amount: f64,
    pub currency: String,
    pub method: String,
    pub at: DateTime<Utc>,
    pub note: Option<String>,
    /// Řádky košíku vrácení („název · ks · částka“).
    pub lines: Option<Vec<String>>,
    /// Číslo dobropisu, nebo věta, proč není.
    pub credit_note: Option<String>,
}

pub struct Data {
    pub locale: &'static str,
    pub number: String,
    pub kind: Option<String>,
    pub order_display_id: String,
    pub customer_name: Option<String>,
    pub email: String,
    pub created_at: DateTime<Utc>,
    pub reason: String,
    pub items: Option<String>,
    pub damage_cause: Option<String>,
    pub requested_resolution: Option<String>,
    /// (výsledek, poznámka, datum rozhodnutí)
    pub resolution: Option<(String, Option<String>, DateTime<Utc>)>,
    pub refunds: Vec<Refund>,
    /// „Potvrzení o vyřízení“ (§ 19/3 ZOS).
    pub confirmation: bool,
}

/// Prodávající z právních údajů (`protocolSeller`), jinak záloha z prostředí.
async fn seller(ctx: &Ctx) -> Value {
    let facts = crate::provoz::settings::load(&ctx.db)
        .await
        .ok()
        .map(|s| crate::provoz::legal_facts::resolve(s.raw.get("legal_facts")))
        .unwrap_or(Value::Null);
    let pick = |k: &str, env: &str, d: &str| {
        facts
            .get(k)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(String::from)
            .or_else(|| std::env::var(env).ok().filter(|v| !v.is_empty()))
            .unwrap_or_else(|| d.into())
    };
    json!({
        "name": pick("seller.name", "SELLER_NAME", "Family of Move — Radek Keclík"),
        "address": pick("seller.address", "SELLER_ADDRESS", "Mírové náměstí 1396, 397 01 Písek"),
        "ico": pick("seller.ico", "SELLER_ICO", ""),
        "email": pick("seller.email", "SELLER_EMAIL", "eshop@familyofmove.cz"),
        "phone": pick("seller.phone", "SELLER_PHONE", "+420 728 181 288"),
    })
}

/// `ProtocolData` jako JSON pro storefront (data ISO řetězce).
pub fn input(data: &Data) -> Value {
    let iso = |t: &DateTime<Utc>| json!(crate::db::iso(*t));
    json!({
        "locale": data.locale,
        "protocolNumber": data.number,
        "kind": data.kind,
        "orderDisplayId": data.order_display_id,
        "customerName": data.customer_name,
        "email": data.email,
        "createdAt": iso(&data.created_at),
        "reason": data.reason,
        "items": data.items,
        "damageCause": data.damage_cause,
        "requestedResolution": data.requested_resolution,
        "resolution": data.resolution.as_ref().map(|(outcome, note, at)| json!({ "outcome": outcome, "note": note, "decidedAt": iso(at) })),
        "refunds": data.refunds.iter().map(|r| json!({
            "amount": crate::db::num_json(r.amount),
            "currency": r.currency,
            "method": r.method,
            "at": iso(&r.at),
            "note": r.note,
            "lines": r.lines,
            "creditNote": r.credit_note,
        })).collect::<Vec<_>>(),
        "confirmation": data.confirmation,
    })
}

/// `generateProtocolPdf` (vykreslí storefront).
pub async fn generate(ctx: &Ctx, data: &Data) -> anyhow::Result<Vec<u8>> {
    let body = json!({ "data": input(data), "seller": seller(ctx).await });
    crate::checkout::documents::render_pdf(ctx, "claim-protocol", &body, None, None).await
}

/// `buildAndStoreProtocol` — adresa uloženého PDF, při chybě `None` (žádost to neshodí).
pub async fn build_and_store(ctx: &Ctx, data: &Data) -> Option<String> {
    let bytes = generate(ctx, data).await.map_err(|e| tracing::warn!(error = %e, "protokol se nepodařilo vykreslit")).ok()?;
    crate::store::orders::upload::create_file(&ctx.http, &format!("Protokol-{}.pdf", data.number), "application/pdf", bytes, true)
        .await
        .map_err(|e| tracing::warn!(error = %e, "protokol se nepodařilo uložit"))
        .ok()
}
