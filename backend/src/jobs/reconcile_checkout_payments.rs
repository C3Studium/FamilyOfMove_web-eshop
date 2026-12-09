//! `reconcile-checkout-payments` (*/10 * * * *) — doptá se ComGate na platby
//! z pokladny, o kterých obchod neví. Přepis
//! `backend/src/jobs/reconcile-checkout-payments.ts`.
//!
//! - čekající relace ComGate z posledních 3 dnů,
//! - zaplaceno u brány → zaúčtovat stejnou cestou jako ověřené oznámení
//!   (`payments::capture_via_verified_notification`),
//! - zrušeno (a 20 min – 24 h od vzniku) → e-mail „Platba neprošla“ s důvodem,
//!   klíč `payfail:{relace}` (opakovaný běh nic nepošle dvakrát),
//! - chyba jedné relace nezastaví ostatní.

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde_json::Value;
use sqlx::Row;

use super::payments::{self, Session};
use crate::provoz::Ctx;

const DNU_ZPET: i64 = 3;

pub async fn run(ctx: &Ctx) -> Result<()> {
    let od = ctx.now() - Duration::days(DNU_ZPET);
    let rows = sqlx::query(
        "select id, provider_id, amount, data, created_at, payment_collection_id from payment_session
          where status = 'pending' and created_at >= $1 and deleted_at is null",
    )
    .bind(od)
    .fetch_all(&ctx.db)
    .await?;
    let sessions: Vec<Session> = rows
        .iter()
        .map(|r| Session {
            id: r.get("id"),
            provider_id: r.get("provider_id"),
            amount: r.get::<rust_decimal::Decimal, _>("amount").to_string().parse().unwrap_or(0.0),
            data: r.get::<Option<Value>, _>("data").unwrap_or(Value::Null),
            created_at: r.get::<DateTime<Utc>, _>("created_at"),
            payment_collection_id: r.get("payment_collection_id"),
        })
        .filter(|s| s.provider_id.contains("comgate"))
        .collect();
    if sessions.is_empty() {
        return Ok(());
    }
    let (mut dokonceno, mut selhalo) = (0, 0);
    let ted = ctx.now();
    for s in &sessions {
        let r: Result<()> = async {
            let (stav, data) = payments::comgate_status(ctx, &s.provider_id, &s.data).await?;
            let stav = stav.to_lowercase();
            if stav == "captured" {
                payments::capture_via_verified_notification(ctx, &s.data).await?;
                dokonceno += 1;
                tracing::info!("[comgate-dohled] Relace {} byla u brány zaplacená, ale obchod o tom nevěděl — dokončeno.", s.id);
                return Ok(());
            }
            if stav == "canceled" && payments::failed_payment_email_due(s.created_at, ted) {
                let kod = data.get("paymentErrorReason").filter(|v| !v.is_null()).or_else(|| s.data.get("paymentErrorReason"));
                let duvod = payments::duvod_cesky(kod);
                if payments::email_failed_checkout_payment(ctx, s, duvod).await? {
                    selhalo += 1;
                }
            }
            Ok(())
        }
        .await;
        if let Err(e) = r {
            tracing::warn!("[comgate-dohled] Relaci {} se nepodařilo ověřit: {e}", s.id);
        }
    }
    if dokonceno > 0 || selhalo > 0 {
        tracing::info!(
            "[comgate-dohled] Prošlo {} nevyřízených relací: {dokonceno} dodatečně dokončeno, u {selhalo} zrušených zařazen e-mail „neprošla\" (už odeslaný notifikace přeskočí).",
            sessions.len()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        integrations::mock::Reply,
        jobs::testkit::{self, Kit},
    };
    use serde_json::json;

    fn comgate(trans: &str, status: &str, reason: Option<&str>) -> Reply {
        let mut body = json!({"code": 0, "message": "OK", "test": "true", "price": 129000, "curr": "CZK", "label": "Objednávka",
                              "refId": match trans { "PAID-1" => "payses_paid", "CANC-1" => "payses_cancel", _ => "payses_young" }, "transId": trans, "status": status});
        if let Some(r) = reason {
            body["paymentErrorReason"] = json!(r);
        }
        Reply::json(&format!("GET /comgate/payment/transId/{trans}.json"), 200, body)
    }

    const FIXTURE: &str = r#"
        insert into payment_collection (id, currency_code, amount, raw_amount, status) values
          ('pay_col_paid', 'czk', 1290, '{"value":"1290","precision":20}', 'not_paid'),
          ('pay_col_cancel', 'czk', 1290, '{"value":"1290","precision":20}', 'not_paid'),
          ('pay_col_young', 'czk', 1290, '{"value":"1290","precision":20}', 'not_paid');
        insert into cart (id, email, currency_code, metadata) values
          ('cart_cancel', 'jana@example.test', 'czk', '{"locale":"cs"}');
        insert into cart_address (id, first_name, last_name, country_code) values ('caaddr_1', 'Jana', 'Nováková', 'cz');
        update cart set shipping_address_id = 'caaddr_1' where id = 'cart_cancel';
        insert into cart_line_item (id, cart_id, title, product_title, quantity, unit_price, raw_unit_price, variant_id, product_id, variant_title, thumbnail) values
          ('cali_1', 'cart_cancel', 'Hrnek', 'Hrnek modrý', 2, 645, '{"value":"645","precision":20}', 'variant_1', 'prod_1', 'Default variant', 'https://img.test/h.jpg');
        insert into cart_payment_collection (cart_id, payment_collection_id, id) values ('cart_cancel', 'pay_col_cancel', 'capaycol_1');
        insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id, created_at) values
          ('payses_paid', 'czk', 1290, '{"value":"1290","precision":20}', 'pp_comgate_comgate', '{"transId":"PAID-1"}', 'pending', 'pay_col_paid', '2026-12-05T11:00:00Z'),
          ('payses_cancel', 'czk', 1290, '{"value":"1290","precision":20}', 'pp_comgate_comgate', '{"transId":"CANC-1"}', 'pending', 'pay_col_cancel', '2026-12-05T11:00:00Z'),
          ('payses_young', 'czk', 1290, '{"value":"1290","precision":20}', 'pp_comgate_comgate', '{"transId":"CANC-2"}', 'pending', 'pay_col_young', '2026-12-05T11:55:00Z'),
          ('payses_old', 'czk', 1290, '{"value":"1290","precision":20}', 'pp_comgate_comgate', '{"transId":"OLD-1"}', 'pending', 'pay_col_young', '2026-12-01T11:00:00Z'),
          ('payses_cod', 'czk', 1290, '{"value":"1290","precision":20}', 'pp_dobirka_ceska-posta', '{}', 'pending', 'pay_col_young', '2026-12-05T11:00:00Z');
    "#;

    #[tokio::test]
    async fn paid_goes_to_verified_hook_cancelled_gets_one_email() {
        let kit = Kit::start(&[
            comgate("PAID-1", "PAID", None),
            comgate("CANC-1", "CANCELLED", Some("NO_FUNDS")),
            comgate("CANC-2", "CANCELLED", None),
            Reply::json("POST /hooks/payment/pp_comgate_comgate", 200, json!({"received": true})),
        ])
        .await;
        let ctx = kit.ctx_at("2026-12-05T12:00:00Z");
        testkit::exec(&ctx, FIXTURE).await;
        run(&ctx).await.unwrap();

        // Dotaz jen na relace ComGate z posledních 3 dnů.
        let asked: Vec<String> = kit.mock.calls().iter().filter(|c| c.path.starts_with("/comgate/")).map(|c| c.path.clone()).collect();
        assert!(asked.len() >= 3, "{asked:?}");
        assert!(!asked.iter().any(|p| p.contains("OLD-1")));
        // Zaplacená relace → ověřeno u ComGate a zaúčtováno v Rustu (stejně jako oznámení brány).
        assert!(kit.mock.calls_to("POST /hooks/payment/pp_comgate_comgate").is_empty());
        let captured: Vec<String> = sqlx::query_scalar("select payment_session_id from payment where captured_at is not null and deleted_at is null order by 1")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
        assert_eq!(captured, vec!["payses_paid".to_string()]);
        // Zrušená a dost stará → e-mail; mladá (5 min) ne.
        let mails = kit.emails();
        assert_eq!(mails.len(), 1);
        assert_eq!(mails[0]["template"], "payment-failed");
        assert_eq!(mails[0]["to"], "jana@example.test");
        assert_eq!(
            mails[0]["data"],
            json!({
                "checkout": true,
                "customerName": "Jana Nováková",
                "paymentAmount": "1\u{a0}290,00\u{a0}Kč",
                "paidFor": [{"title": "Hrnek modrý", "subtitle": null, "quantity": 2, "amount": "0,00\u{a0}Kč", "thumbnail": "https://img.test/h.jpg"}],
                "failureReason": "na účtu nebyl dostatek prostředků",
                "retryLink": "https://obchod.test/cz/cart/recover/cart_cancel?step=payment"
            })
        );
        let n = testkit::notifications(&ctx).await;
        assert_eq!(n.len(), 1);
        assert_eq!((n[0]["idempotency_key"].as_str(), n[0]["status"].as_str(), n[0]["provider_id"].as_str()), (Some("payfail:payses_cancel"), Some("success"), Some("resend")));
        assert_eq!(n[0]["trigger_type"], "payment-failed");

        // Druhý běh: klíč už je odeslaný → žádný další e-mail.
        run(&ctx).await.unwrap();
        assert_eq!(kit.emails().len(), 1);
    }
}
