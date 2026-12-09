//! `reconcile-gift-voucher-payments` (*/10 * * * *) — dárkové poukazy placené
//! přes ComGate, o jejichž zaplacení obchod neví. Přepis
//! `backend/src/jobs/reconcile-gift-voucher-payments.ts`.
//!
//! TS bere za hotové `captured` i `authorized`; poskytovatel ComGate ale
//! `authorized` nikdy nevrací (AUTHORIZED = `pending_authorization`), takže
//! v praxi jen zaplacené. Zaúčtování jde přes ověřené oznámení
//! (`payments::capture_via_verified_notification`).

use anyhow::Result;
use serde_json::Value;
use sqlx::Row;

use super::payments;
use crate::provoz::Ctx;

const HOTOVO: [&str; 2] = ["captured", "authorized"];

pub async fn run(ctx: &Ctx) -> Result<()> {
    let open = sqlx::query(
        "select code, payment_session_id from gift_voucher
          where payment_status = 'pending' and payment_method = 'comgate' and status = 'active' and deleted_at is null
            and payment_session_id is not null and payment_session_id <> ''",
    )
    .fetch_all(&ctx.db)
    .await?;
    for v in &open {
        let code: String = v.get("code");
        let session_id: String = v.get("payment_session_id");
        let r: Result<()> = async {
            let s = sqlx::query("select provider_id, data from payment_session where id = $1 and deleted_at is null")
                .bind(&session_id)
                .fetch_optional(&ctx.db)
                .await?;
            let Some(s) = s else { return Ok(()) };
            let provider: String = s.get("provider_id");
            let data: Value = s.get::<Option<Value>, _>("data").unwrap_or(Value::Null);
            let (status, _) = payments::comgate_status(ctx, &provider, &data).await?;
            let status = status.to_lowercase();
            if !HOTOVO.contains(&status.as_str()) {
                return Ok(());
            }
            payments::capture_via_verified_notification(ctx, &data).await?;
            tracing::info!("[poukazy] Dohled srovnal platbu poukazu {code} — ComGate hlásí {status}.");
            Ok(())
        }
        .await;
        if let Err(e) = r {
            tracing::warn!("[poukazy] Platbu poukazu {code} se nepodařilo ověřit: {e}");
        }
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

    #[tokio::test]
    async fn only_paid_pending_comgate_vouchers_are_captured() {
        let status = |t: &str, s: &str| {
            Reply::json(
                &format!("GET /comgate/payment/transId/{t}.json"),
                200,
                json!({"code": 0, "transId": t, "status": s, "price": 100000, "curr": "CZK", "refId": if t == "V-PAID" { "payses_v1" } else { "payses_v2" }}),
            )
        };
        let kit = Kit::start(&[
            status("V-PAID", "PAID"),
            status("V-PEND", "PENDING"),
            Reply::json("POST /hooks/payment/pp_comgate_comgate", 200, json!({"received": true})),
        ])
        .await;
        let ctx = kit.ctx_at("2026-12-05T12:00:00Z");
        testkit::exec(
            &ctx,
            r#"
            insert into payment_collection (id, currency_code, amount, raw_amount) values ('pc_v', 'czk', 1000, '{}');
            insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, status, payment_collection_id) values
              ('payses_v1', 'czk', 1000, '{"value":"1000"}', 'pp_comgate_comgate', '{"transId":"V-PAID"}', 'pending', 'pc_v'),
              ('payses_v2', 'czk', 1000, '{"value":"1000"}', 'pp_comgate_comgate', '{"transId":"V-PEND"}', 'pending', 'pc_v'),
              ('payses_v3', 'czk', 1000, '{"value":"1000"}', 'pp_comgate_comgate', '{"transId":"V-OTHER"}', 'pending', 'pc_v');
            insert into gift_voucher (id, code, initial_value, balance, valid_until, buyer_name, payment_method, payment_status, status, payment_session_id) values
              ('gv_1', 'KZ-AAAA', 1000, 1000, '2027-12-05', 'Jan', 'comgate', 'pending', 'active', 'payses_v1'),
              ('gv_2', 'KZ-BBBB', 1000, 1000, '2027-12-05', 'Jan', 'comgate', 'pending', 'active', 'payses_v2'),
              ('gv_3', 'KZ-CCCC', 1000, 1000, '2027-12-05', 'Jan', 'comgate', 'paid', 'active', 'payses_v3'),
              ('gv_4', 'KZ-DDDD', 1000, 1000, '2027-12-05', 'Jan', 'transfer', 'pending', 'active', 'payses_v3'),
              ('gv_5', 'KZ-EEEE', 1000, 1000, '2027-12-05', 'Jan', 'comgate', 'pending', 'active', 'payses_neni');
            "#,
        )
        .await;
        run(&ctx).await.unwrap();
        // Platba mimo košík (koupě poukazu): ověří a zaúčtuje Rust (`checkout::vouchers`) —
        // Meduse se nic nepředává; zachycená je jen zaplacená relace.
        assert!(kit.mock.calls_to("POST /hooks/payment/pp_comgate_comgate").is_empty());
        let captured: Vec<String> = sqlx::query_scalar("select payment_session_id from payment where captured_at is not null and deleted_at is null order by 1")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
        assert_eq!(captured, vec!["payses_v1".to_string()]);
        let asked = kit.mock.calls().iter().filter(|c| c.path.starts_with("/comgate/")).count();
        assert!(asked >= 2);
    }
}
