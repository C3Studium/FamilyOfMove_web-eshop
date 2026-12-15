//! Joby aktivit (spec §7). Běží ve vlastní smyčce procesu (jen se zápisem a `ACTIVITIES_ENABLED`,
//! vypnout jde `ACTIVITIES_JOBS=0`): každých 10 minut dorovnání plateb kartou, jednou denně
//! (po 6:00 místního času) tréninky, upomínky, kurzovné na další pololetí a souhrn pro správce.
//! Všechno je idempotentní (stav je v databázi), takže restart ani dvojí běh nic nezdvojí.
//! Ručně: `POST /admin/activities/jobs/{name}`.

use std::{sync::Arc, time::Duration};

use chrono::{Datelike, Timelike};
use serde_json::{json, Value};
use sqlx::Row;

use super::{json_query, num, today};
use crate::{error::ApiError, AppState};

pub fn spawn(state: Arc<AppState>) {
    if !super::enabled() || !state.cfg.writes || std::env::var("ACTIVITIES_JOBS").is_ok_and(|v| v == "0") {
        return;
    }
    tokio::spawn(async move {
        let mut last_daily: Option<chrono::NaiveDate> = None;
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let n = super::payments::reconcile(&state).await;
            if n > 0 {
                tracing::info!("aktivity: dorovnáno {n} plateb");
            }
            let now = chrono::Local::now();
            if now.hour() >= 6 && last_daily != Some(now.date_naive()) {
                last_daily = Some(now.date_naive());
                match daily(&state).await {
                    Ok(v) => tracing::info!("aktivity: denní joby {v}"),
                    Err(e) => tracing::warn!("aktivity: denní joby: {e:?}"),
                }
            }
            tokio::time::sleep(Duration::from_secs(540)).await;
        }
    });
}

/// Denní běh: vrátí, co udělal.
pub async fn daily(st: &AppState) -> Result<Value, ApiError> {
    let sessions = super::sessions::generate_all(super::act_db(st)).await?;
    let reminders = reminders(st).await?;
    let next_term = next_term(st).await?;
    let camp_info = super::extras::send_camp_info(st).await?;
    let digest = digest(st).await?;
    // Workbot: kontrola příspěvků pojišťoven jednou za měsíc (chyba nezastaví ostatní joby).
    let insurers = super::library::monthly(st).await.unwrap_or_else(|e| json!(format!("{e:?}")));
    Ok(json!({ "sessions": sessions, "reminders": reminders, "next_term": next_term, "camp_info": camp_info, "digest": digest, "insurers": insurers }))
}

/// Upomínky: `reminder_days_before` dní před splatností a po splatnosti v dnech `overdue_days`.
pub async fn reminders(st: &AppState) -> Result<usize, ApiError> {
    let db = super::act_db(st);
    let set = sqlx::query("select reminder_days_before, overdue_days from act_settings where id = 'fom'").fetch_optional(db).await.map_err(super::db_err)?;
    let (before, overdue): (i16, Vec<i16>) = set.map(|r| (r.get("reminder_days_before"), r.get("overdue_days"))).unwrap_or((3, vec![3, 14]));
    let rows = sqlx::query("select no, due_on, reminders from act_charge where state = 'open'").fetch_all(db).await.map_err(super::db_err)?;
    let t = today();
    let mut sent = 0;
    for r in rows {
        let no: String = r.get("no");
        let due: chrono::NaiveDate = r.get("due_on");
        let log: Value = r.get("reminders");
        let has = |lvl: &str| log.as_array().is_some_and(|a| a.iter().any(|x| x["level"] == lvl));
        let days = (t - due).num_days();
        // Nejvyšší dosažená úroveň, která ještě neodešla (jedna upomínka denně na předpis).
        let level = overdue.iter().rev().find(|d| days >= **d as i64).map(|d| format!("overdue{d}")).filter(|l| !has(l))
            .or_else(|| (days < 0 && -days <= before as i64 && !has("before")).then(|| "before".to_string()));
        let Some(level) = level else { continue };
        sqlx::query("update act_charge set reminders = reminders || jsonb_build_array(jsonb_build_object('level', $2::text, 'at', now(), 'by', 'job')), updated_at = now() where no = $1")
            .bind(&no).bind(&level).execute(db).await.map_err(super::db_err)?;
        if super::notify::payment_reminder(st, &no, log.as_array().map(|a| a.len()).unwrap_or(0) + 1).await {
            sent += 1;
        }
    }
    Ok(sent)
}

/// 21 dní před 2. pololetím: kurzovné na H2 přihláškám `term` + `renew`, které ho ještě nemají.
pub async fn next_term(st: &AppState) -> Result<usize, ApiError> {
    let db = super::act_db(st);
    let regs: Vec<String> = sqlx::query_scalar(
        "select r.id from act_registration r join act_group g on g.id = r.group_id join act_season s on s.id = g.season_id
          where s.current and r.kind = 'club' and r.state = 'confirmed' and r.plan = 'term' and r.renew and r.deleted_at is null
            and s.h2_starts_on is not null and current_date >= s.h2_starts_on - 21 and current_date <= s.h2_ends_on
            and not exists (select 1 from act_charge x where x.registration_id = r.id and x.state <> 'void' and x.covers_from = s.h2_starts_on)",
    )
    .fetch_all(db)
    .await
    .map_err(super::db_err)?;
    let mut n = 0;
    for id in regs {
        let nos = super::money::issue_club_period(db, &id, "h2").await?;
        if !nos.is_empty() {
            n += 1;
            if let Some(no) = nos.first() {
                let _ = super::notify::payment_reminder(st, no, 0).await;
            }
        }
    }
    Ok(n)
}

/// Denní souhrn pro správce (jen když je co řešit).
pub async fn digest(st: &AppState) -> Result<bool, ApiError> {
    let db = super::act_db(st);
    let v = json_query(
        db,
        "select (select count(*) from act_registration where state = 'submitted' and deleted_at is null) as to_confirm,
                (select count(*) from act_registration where state = 'cancel_requested' and deleted_at is null) as cancel_requests,
                (select count(*) from act_charge where state = 'open' and due_on < current_date) as overdue,
                (select count(*) from act_insurance_request where status = 'wait') as insurance,
                (select count(*) from act_session where state = 'scheduled' and on_date < current_date and on_date >= current_date - 7) as unclosed",
        &[],
    )
    .await?
    .into_iter()
    .next()
    .unwrap_or(json!({}));
    let parts: Vec<String> = [
        ("přihlášek k potvrzení", "to_confirm"),
        ("žádostí o zrušení", "cancel_requests"),
        ("plateb po splatnosti", "overdue"),
        ("žádostí pro pojišťovny", "insurance"),
        ("neuzavřených tréninků za poslední týden", "unclosed"),
    ]
    .iter()
    .filter(|(_, k)| num(&v[*k]) > 0)
    .map(|(l, k)| format!("{} {l}", num(&v[*k])))
    .collect();
    if parts.is_empty() {
        return Ok(false);
    }
    let d = today();
    super::notify::admin_mail(st, "act-admin-digest", &[("datum", format!("{}. {}.", d.day(), d.month())), ("souhrn", parts.join(", "))]).await;
    Ok(true)
}
