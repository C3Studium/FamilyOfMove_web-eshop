//! Plánovač jobů.
//!
//! Každý job má vlastní smyčku: spočítá další termín podle cronu, počká, a pak
//! běh pustí jen když
//!
//! 1. získá **advisory lock** Postgresu (`pg_try_advisory_lock` na spojení, které
//!    drží po celou dobu běhu — pád procesu = zavřené spojení = uvolněný zámek),
//! 2. a v deníku ještě není běh tohoto jobu od tohoto termínu (`job:<název>` s
//!    `created_at >= termín`). Bez toho by druhá instance, která zámek dostane
//!    až po doběhnutí první, pustila tentýž termín podruhé.
//!
//! Zmeškané termíny (proces neběžel) se nedohánějí — jako v Meduse.

use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, Utc};
use sqlx::{pool::PoolConnection, Postgres};

use super::{cron::Cron, Job};
use crate::provoz::{hlidka, Ctx};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// Proběhl (Ok) — chyba jobu se vrací jako `Err`.
    Ran,
    /// Zámek drží jiná instance.
    Locked,
    /// Tento termín už proběhl (jiná instance, restart).
    AlreadyRan,
}

fn lock_key(name: &str) -> String {
    format!("backend-rs:job:{name}")
}

async fn try_lock(conn: &mut PoolConnection<Postgres>, name: &str) -> Result<bool> {
    Ok(sqlx::query_scalar("select pg_try_advisory_lock(hashtextextended($1, 0))").bind(lock_key(name)).fetch_one(&mut **conn).await?)
}

async fn unlock(conn: PoolConnection<Postgres>, name: &str) {
    let mut conn = conn;
    let r: Result<bool, _> =
        sqlx::query_scalar("select pg_advisory_unlock(hashtextextended($1, 0))").bind(lock_key(name)).fetch_one(&mut *conn).await;
    if !matches!(r, Ok(true)) {
        // Zámek se nesmí vrátit do poolu: spojení zavřít, Postgres ho uvolní.
        let _ = conn.close().await;
    }
}

/// Běh pod zámkem. `tick` = termín z rozvrhu (pro kontrolu dvojího běhu);
/// `None` = ruční běh.
pub async fn run_locked(ctx: &Ctx, job: &Job, tick: Option<DateTime<Utc>>) -> Result<Outcome> {
    let mut conn = ctx.db.acquire().await?;
    if !try_lock(&mut conn, job.name).await? {
        return Ok(Outcome::Locked);
    }
    if let Some(t) = tick {
        let done: bool = sqlx::query_scalar(
            "select exists(select 1 from activity_event where action = $1 and created_at >= $2 and deleted_at is null)",
        )
        .bind(format!("job:{}", job.name))
        .bind(t)
        .fetch_one(&mut *conn)
        .await
        .unwrap_or(false);
        if done {
            unlock(conn, job.name).await;
            return Ok(Outcome::AlreadyRan);
        }
    }
    let result = if job.logged { hlidka::s_ulohou(ctx, job.name, || (job.run)(ctx)).await } else { (job.run)(ctx).await };
    unlock(conn, job.name).await;
    result.map(|_| Outcome::Ran)
}

/// Pustí plánovač na pozadí pro vybrané joby. Vrací názvy, které plánuje.
pub fn spawn(ctx: Ctx, only: Option<Vec<String>>, exclude: Vec<String>) -> Vec<&'static str> {
    super::housekeeping::mark_start();
    let mut planned = vec![];
    for job in super::registry() {
        if only.as_ref().is_some_and(|o| !o.iter().any(|n| n == job.name)) || exclude.iter().any(|n| n == job.name) {
            continue;
        }
        let cron = match Cron::parse(job.schedule) {
            Ok(c) => c,
            Err(e) => {
                tracing::error!(job = job.name, "neplatný rozvrh: {e}");
                continue;
            }
        };
        planned.push(job.name);
        let ctx = ctx.clone();
        tokio::spawn(async move {
            loop {
                let now = Utc::now();
                let Some(next) = cron.next_after(now) else { break };
                let wait = (next - now).to_std().unwrap_or(Duration::ZERO);
                tokio::time::sleep(wait).await;
                match run_locked(&ctx, &job, Some(next)).await {
                    Ok(Outcome::Ran) => tracing::info!(job = job.name, "job proběhl"),
                    Ok(o) => tracing::info!(job = job.name, ?o, "job přeskočen"),
                    Err(e) => tracing::warn!(job = job.name, "job spadl: {e:#}"),
                }
            }
        });
    }
    planned
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::testkit::{self, Kit};

    async fn slow(ctx: &Ctx) -> Result<()> {
        sqlx::query("insert into activity_event (id, kind, action, status) values ('ae_slow_' || md5(random()::text), 'test', 'slow', 'ok')")
            .execute(&ctx.db)
            .await?;
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        Ok(())
    }

    async fn boom(_ctx: &Ctx) -> Result<()> {
        anyhow::bail!("ComGate neodpověděl do 15000 ms")
    }

    #[tokio::test]
    async fn one_instance_per_tick_and_failures_are_logged() {
        let kit = Kit::start(&[]).await;
        let ctx = kit.ctx_at("2026-12-05T12:00:00Z");
        testkit::store(&ctx, serde_json::json!({"dev_notification_email": "dev@obchod.test"})).await;
        let job = Job { name: "test-slow", schedule: "* * * * *", run: |c| Box::pin(slow(c)), logged: true };
        let tick = Utc::now() - chrono::Duration::seconds(1);

        // Dvě „instance“ naráz: jedna běží, druhá zámek nedostane.
        let (a, b) = tokio::join!(run_locked(&ctx, &job, Some(tick)), async {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            run_locked(&ctx, &job, Some(tick)).await
        });
        assert_eq!(a.unwrap(), Outcome::Ran);
        assert_eq!(b.unwrap(), Outcome::Locked);
        // Pozdější instance s týmž termínem: běh už je v deníku.
        assert_eq!(run_locked(&ctx, &job, Some(tick)).await.unwrap(), Outcome::AlreadyRan);
        // Ruční běh termín nekontroluje.
        assert_eq!(run_locked(&ctx, &job, None).await.unwrap(), Outcome::Ran);
        let runs = testkit::rows(&ctx, "select count(*)::int as n from activity_event where action = 'slow'").await;
        assert_eq!(runs[0]["n"], 2);

        // Pád: chyba ven, v deníku `chyba` bez alarmu, alarm s názvem úlohy do zvonku a fronty.
        let bad = Job { name: "test-boom", schedule: "* * * * *", run: |c| Box::pin(boom(c)), logged: true };
        assert!(run_locked(&ctx, &bad, None).await.is_err());
        let log = testkit::rows(&ctx, "select status, actor, summary from activity_event where action = 'job:test-boom'").await;
        assert_eq!(log[0], serde_json::json!({"status": "chyba", "actor": "systém", "summary": "ComGate neodpověděl do 15000 ms"}));
        let feed = testkit::rows(&ctx, "select data->>'title' as t from notification where channel = 'feed'").await;
        assert_eq!(feed[0]["t"], "Nefunguje: Úloha test-boom — ComGate");
        // Zámek se po pádu uvolnil.
        assert_eq!(run_locked(&ctx, &job, None).await.unwrap(), Outcome::Ran);
    }
}
