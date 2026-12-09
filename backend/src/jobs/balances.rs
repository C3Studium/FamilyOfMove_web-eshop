//! `reconcile-balance-payments` (*/30 * * * *) — doptá se ComGate na doplatky
//! (a zálohy) zakázek, o kterých obchod neví (`backend/src/jobs/reconcile-balance-payments.ts`).
//!
//! - zaplaceno u brány → zaúčtovat, žádost `paid`, hotový kus `ready_to_ship`,
//!   událost „doplatek zaplacen“ (e-mail zákazníkovi + faktura), zpráva majitelce,
//! - zrušeno / chyba / vypršelo → žádost `expired` + důvod, urgentní zpráva majitelce,
//! - jinak jen razítko kontroly,
//! - druhý průchod: „Platba neprošla“ zákazníkovi 20 min – 24 h po neúspěchu
//!   (klíč `payfail:{žádost}`), když žádost nepřekryla novější.
//!
//! **Zaúčtování a událost** (`processPaymentWorkflow` + `made-to-order.balance-paid`)
//! dělá stejná cesta jako ověřené oznámení ComGate (`checkout::webhook::capture_verified`
//! → `reconcileMadeToOrderPayment` → e-mail „Doplatek přijat“ + doplatková faktura),
//! pak job zapíše totéž co TS (idempotentní s oznámením). Odchylka: když Medusa oznámení nepřijme,
//! Rust doplatek NEoznačí jako zaplacený a zkusí to při dalším běhu — jinak by
//! událost (e-mail a faktura) nevznikla nikdy. Stav brány `authorized`
//! (předautorizace, obchod ji nepoužívá) oznámení Medusy nezaúčtuje.

use anyhow::Result;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use sqlx::Row;

use super::payments;
use crate::provoz::{
    customer_email::{self, CustomerEmail, LocaleSource},
    notify::{self, Audience, MerchantNotification},
    Ctx,
};

const OPEN: &[&str] = &["pending", "sent"];
const FAILED_PROVIDER_STATUSES: &[&str] = &["CANCELED", "CANCELLED", "ERROR", "EXPIRED"];

#[derive(Clone, Debug)]
struct Request {
    id: String,
    kind: String,
    status: String,
    amount: f64,
    currency_code: Option<String>,
    session_id: Option<String>,
    production_order_id: Option<String>,
    provider_status: Option<String>,
    provider_error_reason: Option<String>,
    paid_at: Option<DateTime<Utc>>,
    updated_at: DateTime<Utc>,
}

fn failure_reason(status: &str) -> &'static str {
    match status {
        "canceled" | "cancelled" => "Platba byla zrušena",
        "expired" => "Platnost platebního odkazu vypršela",
        _ => "Platbu se nepodařilo dokončit",
    }
}

/// `balancePaymentUrl(orderId, productionOrderId)`.
fn balance_payment_url(ctx: &Ctx, order_id: &str, production_id: &str) -> String {
    let base = ctx.env.backend_public_url.trim_end_matches('/');
    if base.is_empty() {
        return String::new();
    }
    let secret = if ctx.cfg.jwt_secret.is_empty() { &ctx.cfg.cookie_secret } else { &ctx.cfg.jwt_secret };
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac");
    mac.update(format!("balance:{order_id}").as_bytes());
    let token: String = mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect::<String>()[..32].to_string();
    format!(
        "{base}/made-to-order/{order_id}/pay-balance?token={token}&production_order_id={}",
        crate::email::encode_uri_component(production_id)
    )
}

async fn notify_owner(ctx: &Ctx, key: String, title: &str, description: &str, urgent: bool, email: bool) -> Result<()> {
    notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key,
            title: title.into(),
            description: Some(description.into()),
            audience: Some(Audience::Owner),
            urgent,
            email,
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}

/// `emailCustomerAboutFailure(request, status)`.
async fn email_failure(ctx: &Ctx, r: &Request, status: &str) -> Result<()> {
    let Some(pid) = &r.production_order_id else { return Ok(()) };
    let order_id: Option<Option<String>> =
        sqlx::query_scalar("select order_id from production_order where id = $1 and deleted_at is null").bind(pid).fetch_optional(&ctx.db).await?;
    let Some(order_id) = order_id.flatten().filter(|o| !o.is_empty()) else { return Ok(()) };
    let o = sqlx::query(
        r#"select o.id, o.display_id, o.email, o.metadata, c.first_name as c_first, c.last_name as c_last,
                  sa.first_name as s_first, sa.last_name as s_last, sa.country_code as ship_cc, ba.country_code as bill_cc
             from "order" o left join customer c on c.id = o.customer_id and c.deleted_at is null
             left join order_address sa on sa.id = o.shipping_address_id
             left join order_address ba on ba.id = o.billing_address_id
            where o.id = $1 and o.deleted_at is null"#,
    )
    .bind(&order_id)
    .fetch_optional(&ctx.db)
    .await?;
    let Some(o) = o else { return Ok(()) };
    let locale = customer_email::email_locale_of(&LocaleSource { metadata: o.get("metadata"), shipping_country: o.get("ship_cc"), billing_country: o.get("bill_cc") });
    let display: Option<i32> = o.get("display_id");
    let reason = r.provider_error_reason.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| failure_reason(status).to_string());
    let retry = {
        let u = balance_payment_url(ctx, &order_id, pid);
        if u.is_empty() { customer_email::order_link(ctx, &order_id) } else { u }
    };
    let mut data = Map::new();
    data.insert("customerName".into(), json!(customer_email::customer_name(&[(o.get("c_first"), o.get("c_last")), (o.get("s_first"), o.get("s_last"))])));
    data.insert("orderNumber".into(), json!(format!("#{}", display.map(|d| d.to_string()).unwrap_or_default()).trim().to_string()));
    data.insert("paymentAmount".into(), json!(customer_email::format_money(r.amount, r.currency_code.as_deref(), locale)));
    if let Some(f) = payments::failure_reason_in(Some(&reason), locale) {
        data.insert("failureReason".into(), json!(f));
    }
    data.insert("retryLink".into(), json!(retry));
    customer_email::send_customer_email(
        ctx,
        CustomerEmail { template: "payment-failed".into(), to: o.get("email"), key: format!("payfail:{}", r.id), data, order_id: Some(order_id), locale: Some(locale) },
    )
    .await?;
    Ok(())
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    let requests: Vec<Request> = sqlx::query(
        "select id, type, status, amount::float8 as amount, currency_code, payment_session_id, production_order_id, provider_status,
                provider_error_reason, paid_at, updated_at
           from production_payment_request where deleted_at is null order by created_at, id",
    )
    .fetch_all(&ctx.db)
    .await?
    .iter()
    .map(|r| Request {
        id: r.get("id"),
        kind: r.get("type"),
        status: r.get("status"),
        amount: r.get::<Option<f64>, _>("amount").unwrap_or(0.0),
        currency_code: r.get("currency_code"),
        session_id: r.get::<Option<String>, _>("payment_session_id").filter(|s| !s.is_empty()),
        production_order_id: r.get("production_order_id"),
        provider_status: r.get("provider_status"),
        provider_error_reason: r.get("provider_error_reason"),
        paid_at: r.get("paid_at"),
        updated_at: r.get("updated_at"),
    })
    .collect();
    let now = ctx.now();

    for r in requests.iter().filter(|r| OPEN.contains(&r.status.as_str()) && r.session_id.is_some()) {
        let res: Result<()> = async {
            let s: Option<(String, Option<Value>)> =
                sqlx::query_as("select provider_id, data from payment_session where id = $1 and deleted_at is null")
                    .bind(r.session_id.as_deref())
                    .fetch_optional(&ctx.db)
                    .await?;
            let Some((provider, data)) = s else { return Ok(()) };
            let data = data.unwrap_or(Value::Null);
            let (status, details) = payments::comgate_status(ctx, &provider, &data).await?;
            let status = status.to_lowercase();
            if status == "captured" || status == "authorized" {
                if let Err(e) = payments::capture_via_verified_notification(ctx, &data).await {
                    tracing::warn!("[balance] Nativní zaúčtování doplatku {} se nepodařilo: {e} — zkusí se znovu.", r.id);
                    return Ok(());
                }
                sqlx::query(
                    "update production_payment_request set status = 'paid', provider_status = 'PAID', paid_at = coalesce(paid_at, $2),
                            last_checked_at = $2, updated_at = now() where id = $1",
                )
                .bind(&r.id)
                .bind(r.paid_at.unwrap_or(now))
                .execute(&ctx.db)
                .await?;
                if let Some(pid) = &r.production_order_id {
                    sqlx::query(
                        "update production_order set stage = 'ready_to_ship', ready_to_ship_at = coalesce(ready_to_ship_at, $2), updated_at = now()
                          where id = $1 and deleted_at is null and stage = 'awaiting_balance'",
                    )
                    .bind(pid)
                    .bind(now)
                    .execute(&ctx.db)
                    .await?;
                }
                tracing::info!("[balance] Doplatek {} byl u ComGate zaplacený, doplňujeme to zpětně.", r.id);
                // Událost `made-to-order.balance-paid` vydalo zaúčtování výš (`capture_verified`).
                notify_owner(
                    ctx,
                    format!("mn:balpaid:{}", r.id),
                    "Doplatek přijat",
                    "Potvrzení od platební brány dorazilo se zpožděním — zakázka je zaplacená a připravená k odeslání.",
                    false,
                    true,
                )
                .await?;
                return Ok(());
            }
            if ["canceled", "cancelled", "error", "expired"].contains(&status.as_str()) {
                let reason = payments::duvod_cesky(details.get("paymentErrorReason"));
                sqlx::query(
                    "update production_payment_request set status = 'expired', provider_status = $2, provider_error_reason = $3,
                            last_checked_at = $4, updated_at = now() where id = $1",
                )
                .bind(&r.id)
                .bind(status.to_uppercase())
                .bind(reason)
                .bind(now)
                .execute(&ctx.db)
                .await?;
                notify_owner(
                    ctx,
                    format!("mn:payfail:{}", r.id),
                    "Platba doplatku se nezdařila",
                    "Odkaz vypršel nebo byl zrušený. Zákazníkovi odejde e-mail s odkazem na opakování platby; nový odkaz můžete poslat i přes tlačítko Požádat o doplatek.",
                    true,
                    false,
                )
                .await?;
                return Ok(());
            }
            sqlx::query("update production_payment_request set last_checked_at = $2, updated_at = now() where id = $1")
                .bind(&r.id)
                .bind(now)
                .execute(&ctx.db)
                .await?;
            Ok(())
        }
        .await;
        if let Err(e) = res {
            tracing::warn!("[balance] Stav doplatku {} se nepodařilo ověřit: {e}", r.id);
        }
    }

    // „Neprošla“ zákazníkovi — ze seznamu načteného na začátku (jako TS).
    for r in requests.iter().filter(|r| {
        r.kind == "balance"
            && r.status == "expired"
            && r.session_id.is_some()
            && FAILED_PROVIDER_STATUSES.contains(&r.provider_status.as_deref().unwrap_or("").to_uppercase().as_str())
            && payments::failed_payment_email_due(r.updated_at, now)
    }) {
        let superseded = requests.iter().any(|o| {
            o.id != r.id
                && o.kind == "balance"
                && o.production_order_id == r.production_order_id
                && (o.status == "paid" || OPEN.contains(&o.status.as_str()))
        });
        if superseded {
            continue;
        }
        if let Err(e) = email_failure(ctx, r, &r.provider_status.clone().unwrap_or_default().to_lowercase()).await {
            tracing::warn!("[balance] E-mail o neúspěšném doplatku {} se nepodařilo zařadit: {e}", r.id);
        }
    }
    Ok(())
}
