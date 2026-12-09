//! `watch-production-deadlines` (`backend/src/jobs/watch-production-deadlines.ts`): termíny
//! výroby (prošlé / do 3 dnů), čekající doplatky (týdně připomínka majitelce, po 30 dnech
//! upozornění) a větev Z6 — doplatek nezaplacený 30 dnů po výzvě **a** po připomínce zruší
//! zakázku jako zákazník po zahájení výroby (`claims::production::cancel_by_customer`,
//! `trigger = unpaid_balance`: žádost, vrácení nad zálohu přes ComGate, dobropis, protokol,
//! e-mail „Zakázka zrušena“).
//!
//! Zakázku v objednávce s dalším zbožím zruší Rust stejně jako Medusa (řádek zakázky odebere
//! nativní úpravou objednávky). Selhání zrušení = upozornění majitelce jako v Meduse
//! („zrušte ji ručně v Reklamace a zrušení“).

use std::sync::Arc;

use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::{
    claims::production::{cancel_by_customer, CancelError},
    provoz::{
        notify::{notify_merchant, Audience, MerchantNotification},
        Ctx,
    },
    store::orders::claims::rules::{s, to_date},
};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const BALANCE_CANCEL_DAYS: i64 = 30;

async fn note(ctx: &Ctx, n: MerchantNotification) {
    if let Err(e) = notify_merchant(ctx, &n).await {
        tracing::warn!("[production] upozornění {}: {e:#}", n.key);
    }
}

fn cs_date(t: DateTime<Utc>) -> String {
    // `new Intl.DateTimeFormat("cs-CZ").format(d)` v pásmu procesu (UTC).
    use chrono::Datelike;
    format!("{}. {}. {}", t.day(), t.month(), t.year())
}

pub async fn run(ctx: &Ctx) -> anyhow::Result<()> {
    let now = ctx.now();
    let today = now.format("%Y-%m-%d").to_string();
    let pos: Vec<Value> = sqlx::query("select * from production_order where deleted_at is null order by created_at, id")
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(|r| Value::Object(crate::db::row_json(r)))
        .collect();
    let reqs: Vec<Value> = sqlx::query("select * from production_payment_request where deleted_at is null order by created_at, id")
        .fetch_all(&ctx.db)
        .await?
        .iter()
        .map(|r| Value::Object(crate::db::row_json(r)))
        .collect();
    let state = Arc::new(crate::AppState { cfg: ctx.cfg.clone(), db: ctx.db.clone(), http: ctx.http.clone(), keys: Default::default(), auth: Default::default() });
    for po in &pos {
        let id = s(po, "id").unwrap_or("").to_string();
        let stage = s(po, "stage").unwrap_or("");
        if matches!(stage, "confirmed" | "in_production") {
            if let Some(deadline) = to_date(po.get("estimated_completion_at")) {
                let diff = (deadline - now).num_milliseconds();
                let days_left = (diff as f64 / DAY_MS as f64).ceil() as i64;
                if days_left < 0 {
                    note(
                        ctx,
                        MerchantNotification {
                            key: format!("mn:mto-over:{id}:{today}"),
                            title: "Termín výroby už uplynul".into(),
                            description: Some(format!("Zakázka měla být hotová {}. Dejte prosím zákazníkovi vědět, nebo termín posuňte.", cs_date(deadline))),
                            audience: Some(Audience::Owner),
                            urgent: true,
                            ..Default::default()
                        },
                    )
                    .await;
                } else if days_left <= 3 {
                    note(
                        ctx,
                        MerchantNotification {
                            key: format!("mn:mto-due:{id}:{today}"),
                            title: if days_left == 0 { "Zakázka má být hotová dnes".into() } else { format!("Zakázka má být hotová za {days_left} dní") },
                            description: Some("Blíží se slíbený termín dokončení.".into()),
                            audience: Some(Audience::Owner),
                            ..Default::default()
                        },
                    )
                    .await;
                }
            }
        }
        let Some(requested) = to_date(po.get("balance_requested_at")).filter(|_| stage == "awaiting_balance") else { continue };
        let waiting = ((now - requested).num_milliseconds() as f64 / DAY_MS as f64).floor() as i64;
        let order_id = s(po, "order_id").unwrap_or("").to_string();
        if waiting >= BALANCE_CANCEL_DAYS {
            let open = reqs.iter().find(|r| s(r, "production_order_id") == Some(id.as_str()) && s(r, "type") == Some("balance") && matches!(s(r, "status"), Some("pending" | "sent")));
            if open.is_some_and(|r| r.get("notification_sent_at").is_some_and(|v| !v.is_null())) {
                // Z6: zrušení jako zákazník po zahájení výroby.
                let err = match cancel_by_customer(&state, &order_id, Some(&id), None, "unpaid_balance").await {
                    Ok(r) => {
                        tracing::info!("[production] Zakázka {id} zrušena pro nezaplacený doplatek (Z6): vráceno {}, záloha ponechána {}.", r.refund_amount, r.deposit_kept);
                        None
                    }
                    Err(CancelError::Unsupported) => Some("Zrušení zakázky teď Rust neumí".to_string()),
                    Err(CancelError::Api(e)) => Some(match &e {
                        crate::error::ApiError::Json(_, v) => s(v, "message").unwrap_or("").to_string(),
                        other => other.to_string(),
                    }),
                };
                if let Some(detail) = err {
                    tracing::warn!("[production] Zrušení zakázky {id} pro nezaplacený doplatek selhalo: {detail}");
                    note(
                        ctx,
                        MerchantNotification {
                            key: format!("mn:baldue-cancel-failed:{id}:{today}"),
                            title: "Doplatek nezaplacen 30 dnů — automatické zrušení selhalo".into(),
                            description: Some(format!("Zakázku se nepodařilo zrušit automaticky ({detail}). Zrušte ji ručně v Reklamace a zrušení.")),
                            audience: Some(Audience::Owner),
                            urgent: true,
                            email: true,
                            resource: Some((order_id.clone(), "order".into())),
                            ..Default::default()
                        },
                    )
                    .await;
                }
                continue;
            }
            if open.is_some() {
                note(
                    ctx,
                    MerchantNotification {
                        key: format!("mn:baldue-30:{id}"),
                        title: format!("Doplatek čeká už {waiting} dní — bez připomínky se zakázka neruší"),
                        description: Some("Podle obchodních podmínek se zakázka s doplatkem nezaplaceným 30 dnů po výzvě a připomenutí ruší (záloha zůstává). Připomínka zákazníkovi zatím neodešla — pošlete ji tlačítkem „Poslat připomínku“ v Zakázkách; zrušení pak proběhne samo.".into()),
                        audience: Some(Audience::Owner),
                        email: true,
                        resource: Some((order_id.clone(), "order".into())),
                        ..Default::default()
                    },
                )
                .await;
            }
        }
        if waiting >= 7 {
            note(
                ctx,
                MerchantNotification {
                    key: format!("mn:baldue:{id}:{}", waiting / 7),
                    title: format!("Doplatek čeká už {waiting} dní"),
                    description: Some("Zákazník zatím nedoplatil. Připomenout mu to můžete tlačítkem v Zakázkách — samo se nic neodešle.".into()),
                    audience: Some(Audience::Owner),
                    ..Default::default()
                },
            )
            .await;
        }
    }
    tracing::info!("[production] Zkontrolováno {} zakázek na termíny a doplatky.", pos.len());
    Ok(())
}
