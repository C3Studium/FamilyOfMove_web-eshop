//! `watch-failed-emails` (*/15 * * * *) — nezdařené e-maily: automaticky znovu
//! po 10, 60 a 360 minutách (klíč `…:r2`, `…:r3`, `…:r4`, řetěz přes
//! `original_notification_id`), po posledním pokusu zvonek vývojáři, a ke každé
//! nové chybě z posledních 90 minut zvonek (+ fronta souhrnu).
//! Přepis `backend/src/jobs/watch-failed-emails.ts` a `lib/email-retry.ts`.

use std::time::Duration as StdDuration;

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use serde_json::Value;
use sqlx::Row;

use crate::provoz::{
    notify::{self, Audience, MerchantNotification, NewNotification},
    Ctx,
};

pub const RETRY_DELAYS_MIN: [i64; 3] = [10, 60, 360];
pub const MAX_ATTEMPTS: usize = RETRY_DELAYS_MIN.len() + 1;
const LOOKBACK_MINUTES: i64 = 90;
const RETRY_LOOKBACK_MINUTES: i64 = 24 * 60;
const MAX_RETRIES_PER_RUN: usize = 10;
const RETRY_GAP: StdDuration = StdDuration::from_millis(250);
const FAILURE_ALERT_TITLE: &str = "E-mail se nepodařilo odeslat";

/// `nextAttemptKey(key)`: `x` → `x:r2`, `x:r2` → `x:r3`.
pub fn next_attempt_key(key: Option<&str>) -> Option<String> {
    let key = key.filter(|k| !k.is_empty())?;
    let re = Regex::new(r"^(.*):r(\d+)$").expect("regex");
    Some(match re.captures(key) {
        Some(c) => format!("{}:r{}", &c[1], c[2].parse::<u64>().unwrap_or(1) + 1),
        None => format!("{key}:r2"),
    })
}

/// `attemptOf(key)`.
pub fn attempt_of(key: Option<&str>) -> usize {
    key.and_then(|k| Regex::new(r":r(\d+)$").expect("regex").captures(k).map(|c| c[1].parse().unwrap_or(1))).unwrap_or(1)
}

#[derive(Clone, Debug)]
pub struct Row_ {
    pub id: String,
    pub to: String,
    pub channel: String,
    pub template: Option<String>,
    pub data: Value,
    pub trigger_type: Option<String>,
    pub resource_id: Option<String>,
    pub resource_type: Option<String>,
    pub receiver_id: Option<String>,
    pub original_notification_id: Option<String>,
    pub idempotency_key: Option<String>,
    pub status: String,
    pub created_at: DateTime<Utc>,
}

/// `planEmailRetries(notifications, now)` → (k opakování, vyčerpané).
pub fn plan(rows: &[Row_], now: DateTime<Utc>) -> (Vec<Row_>, Vec<Row_>) {
    let mut chains: Vec<(String, Vec<&Row_>)> = vec![];
    for n in rows {
        if n.channel != "email" || n.to.trim().is_empty() {
            continue;
        }
        let root = n.original_notification_id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| n.id.clone());
        match chains.iter_mut().find(|(r, _)| *r == root) {
            Some((_, c)) => c.push(n),
            None => chains.push((root, vec![n])),
        }
    }
    let (mut retry, mut exhausted) = (vec![], vec![]);
    for (_, chain) in chains {
        if chain.iter().any(|i| i.status == "success") {
            continue;
        }
        let mut sorted = chain.clone();
        sorted.sort_by(|a, b| {
            attempt_of(b.idempotency_key.as_deref())
                .cmp(&attempt_of(a.idempotency_key.as_deref()))
                .then(b.created_at.cmp(&a.created_at))
        });
        let latest = sorted[0];
        if latest.status != "failure" {
            continue;
        }
        let attempt = attempt_of(latest.idempotency_key.as_deref());
        if attempt >= MAX_ATTEMPTS {
            exhausted.push(latest.clone());
            continue;
        }
        let wait = RETRY_DELAYS_MIN[attempt - 1];
        if now - latest.created_at >= Duration::minutes(wait) {
            retry.push(latest.clone());
        }
    }
    (retry, exhausted)
}

fn is_failure_alert(n: &Row_) -> bool {
    n.template.as_deref() == Some("merchant-notification")
        && n.data.get("title").and_then(Value::as_str).unwrap_or("").starts_with(FAILURE_ALERT_TITLE)
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let since = now - Duration::minutes(RETRY_LOOKBACK_MINUTES);
    let rows = sqlx::query(
        r#"select id, "to", channel, template, data, trigger_type, resource_id, resource_type, receiver_id,
                  original_notification_id, idempotency_key, status, created_at
             from notification where channel = 'email' and created_at >= $1 and deleted_at is null
            order by created_at asc limit 1000"#,
    )
    .bind(since)
    .fetch_all(&ctx.db)
    .await?;
    let recent: Vec<Row_> = rows
        .iter()
        .map(|r| Row_ {
            id: r.get("id"),
            to: r.get("to"),
            channel: r.get("channel"),
            template: r.get("template"),
            data: r.get::<Option<Value>, _>("data").unwrap_or(Value::Null),
            trigger_type: r.get("trigger_type"),
            resource_id: r.get("resource_id"),
            resource_type: r.get("resource_type"),
            receiver_id: r.get("receiver_id"),
            original_notification_id: r.get("original_notification_id"),
            idempotency_key: r.get("idempotency_key"),
            status: r.get("status"),
            created_at: r.get("created_at"),
        })
        .collect();

    let (retry, exhausted) = plan(&recent, now);
    for f in retry.iter().take(MAX_RETRIES_PER_RUN) {
        let root = f.original_notification_id.clone().unwrap_or_else(|| f.id.clone());
        let next = next_attempt_key(f.idempotency_key.as_deref());
        let r = notify::create_notifications(
            ctx,
            vec![NewNotification {
                to: f.to.clone(),
                channel: f.channel.clone(),
                template: f.template.clone().unwrap_or_default(),
                data: f.data.clone(),
                trigger_type: f.trigger_type.clone(),
                resource_id: f.resource_id.clone(),
                resource_type: f.resource_type.clone(),
                receiver_id: f.receiver_id.clone(),
                original_notification_id: Some(root),
                idempotency_key: next.clone(),
            }],
        )
        .await;
        match r {
            Ok(_) => tracing::info!(
                "[emails] Automaticky posláno znovu: {} → {} (pokus {}).",
                f.template.as_deref().unwrap_or(""),
                f.to,
                next.as_deref().unwrap_or("2")
            ),
            Err(e) => tracing::warn!("[emails] Opakované odeslání {} → {} zase selhalo: {e}", f.template.as_deref().unwrap_or(""), f.to),
        }
        if ctx.clock.is_none() {
            tokio::time::sleep(RETRY_GAP).await;
        }
    }

    for last in &exhausted {
        if is_failure_alert(last) {
            continue;
        }
        let root = last.original_notification_id.clone().unwrap_or_else(|| last.id.clone());
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("mn:emailfail-final:{root}"),
                title: format!("{FAILURE_ALERT_TITLE} ani po {MAX_ATTEMPTS} pokusech"),
                description: Some(format!(
                    "Šablona „{}\" pro {}. Obchod to zkusil {MAX_ATTEMPTS}× a dál už sám nezkouší. Důvod je v logu serveru; poslat znovu můžete v Přehledu → Nezdařené e-maily.",
                    last.template.as_deref().unwrap_or("neznámá"),
                    last.to
                )),
                audience: Some(Audience::Dev),
                urgent: true,
                resource: Some((last.id.clone(), "notification".into())),
                ..Default::default()
            },
        )
        .await?;
    }

    let since90 = now - Duration::minutes(LOOKBACK_MINUTES);
    let failures: Vec<&Row_> = recent.iter().filter(|n| n.status == "failure" && n.created_at >= since90).collect();
    if failures.is_empty() {
        return Ok(());
    }
    tracing::warn!("[emails] {} e-mail(ů) se v posledních {LOOKBACK_MINUTES} minutách nepodařilo odeslat.", failures.len());
    let delays = RETRY_DELAYS_MIN.iter().map(|d| d.to_string()).collect::<Vec<_>>().join(", ");
    for f in failures {
        if is_failure_alert(f) {
            continue;
        }
        let root = f.original_notification_id.clone().unwrap_or_else(|| f.id.clone());
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("mn:emailfail:{root}"),
                title: FAILURE_ALERT_TITLE.into(),
                description: Some(format!(
                    "Šablona „{}\" pro {}. Obchod ho sám pošle znovu po {delays} minutách (nejvýš {}×). Důvod najdete v logu serveru; hned ho poslat můžete v Přehledu → Nezdařené e-maily.",
                    f.template.as_deref().unwrap_or("neznámá"),
                    f.to,
                    MAX_ATTEMPTS - 1
                )),
                audience: Some(Audience::Dev),
                urgent: true,
                resource: Some((f.id.clone(), "notification".into())),
                ..Default::default()
            },
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::testkit::{self, Kit};
    use serde_json::json;

    #[test]
    fn attempt_keys() {
        assert_eq!(next_attempt_key(Some("payfail:x")).as_deref(), Some("payfail:x:r2"));
        assert_eq!(next_attempt_key(Some("payfail:x:r3")).as_deref(), Some("payfail:x:r4"));
        assert_eq!(next_attempt_key(None), None);
        assert_eq!(attempt_of(Some("a:r4")), 4);
        assert_eq!(attempt_of(Some("a")), 1);
    }

    #[tokio::test]
    async fn retries_after_delay_and_alerts() {
        let kit = Kit::start(&[]).await;
        let ctx = kit.ctx_at("2026-12-05T12:00:00Z");
        testkit::store(&ctx, json!({"dev_notification_email": "dev@obchod.test"})).await;
        testkit::exec(
            &ctx,
            r#"insert into notification (id, "to", channel, template, data, trigger_type, idempotency_key, status, provider_id, created_at) values
              ('noti_old', 'a@x.cz', 'email', 'order-placed', '{"n":1}', 'order-placed', 'order-placed:1', 'failure', 'resend', '2026-12-05T11:30:00Z'),
              ('noti_young', 'b@x.cz', 'email', 'order-placed', '{"n":2}', 'order-placed', 'order-placed:2', 'failure', 'resend', '2026-12-05T11:55:00Z'),
              ('noti_ok', 'c@x.cz', 'email', 'order-placed', '{"n":3}', 'order-placed', 'order-placed:3', 'success', 'resend', '2026-12-05T11:00:00Z');
            insert into notification (id, "to", channel, template, data, idempotency_key, status, provider_id, original_notification_id, created_at) values
              ('noti_r4', 'd@x.cz', 'email', 'payment-failed', '{}', 'payfail:s:r4', 'failure', 'resend', 'noti_root_d', '2026-12-05T05:00:00Z');"#,
        )
        .await;
        run(&ctx).await.unwrap();
        // Jen ta starší než 10 min se posílá znovu (r2, s odkazem na kořen).
        let mails = kit.emails();
        assert_eq!(mails.len(), 1);
        assert_eq!(mails[0]["to"], "a@x.cz");
        let r2 = testkit::rows(&ctx, "select original_notification_id, trigger_type, status from notification where idempotency_key = 'order-placed:1:r2'").await;
        assert_eq!(r2[0], json!({"original_notification_id": "noti_old", "trigger_type": "order-placed", "status": "success"}));
        // Zvonky: vyčerpaný řetěz + dvě nedávné chyby; e-maily vývojáři jdou do fronty.
        let feed = testkit::rows(&ctx, "select idempotency_key from notification where channel = 'feed' order by idempotency_key").await;
        let keys: Vec<&str> = feed.iter().map(|r| r["idempotency_key"].as_str().unwrap()).collect();
        assert_eq!(keys, vec!["mn:emailfail-final:noti_root_d", "mn:emailfail:noti_old", "mn:emailfail:noti_young"]);
        let queued = testkit::rows(&ctx, "select count(*)::int as n from activity_event where action = 'alarm:ve-fronte'").await;
        assert_eq!(queued[0]["n"], 3);
    }
}
