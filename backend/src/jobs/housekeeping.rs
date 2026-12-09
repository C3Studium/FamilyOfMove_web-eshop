//! Drobné údržbové joby:
//!
//! - `finish-course-terms` (0 2 * * *) — zveřejněný termín kurzu, který už
//!   skončil (začátek + délka, bez délky začátek), se označí `finished`
//!   (`backend/src/jobs/finish-course-terms.ts`, `modules/course/lifecycle.ts`).
//! - `log-memory` (*/10 * * * *) — paměť procesu do logu
//!   (`backend/src/jobs/log-memory.ts`). Node hlásí haldu V8; Rust žádnou nemá,
//!   loguje se RSS a doba běhu. Jako v TS bez zápisu do deníku.

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use sqlx::Row;

use crate::provoz::Ctx;

pub async fn finish_course_terms(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let candidates = sqlx::query(
        "select id, starts_at, duration_minutes from course_term
          where status = 'published' and starts_at < $1 and deleted_at is null order by starts_at, id",
    )
    .bind(now)
    .fetch_all(&ctx.db)
    .await?;
    let mut finished = 0;
    for t in &candidates {
        let starts: DateTime<Utc> = t.get("starts_at");
        let minutes = t.get::<Option<i32>, _>("duration_minutes").unwrap_or(0);
        let end = if minutes > 0 { starts + Duration::minutes(minutes as i64) } else { starts };
        if end > now {
            continue;
        }
        let id: String = t.get("id");
        match sqlx::query("update course_term set status = 'finished', updated_at = now() where id = $1").bind(&id).execute(&ctx.db).await {
            Ok(_) => finished += 1,
            Err(e) => tracing::error!("[kurzy] Termín {id} se nepodařilo označit jako proběhlý: {e}"),
        }
    }
    if finished > 0 {
        let slovo = match finished {
            1 => "proběhlý termín",
            2..=4 => "proběhlé termíny",
            _ => "proběhlých termínů",
        };
        tracing::info!("[kurzy] Označeno {finished} {slovo}.");
    }
    Ok(())
}

static STARTED: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// Zavolá se při startu procesu, ať `uptimeMin` odpovídá.
pub fn mark_start() {
    STARTED.get_or_init(std::time::Instant::now);
}

/// RSS procesu v MB (Linux `/proc/self/statm`; jinde neznámé).
fn rss_mb() -> Option<u64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    let pages: u64 = statm.split_whitespace().nth(1)?.parse().ok()?;
    Some(pages * 4096 / 1024 / 1024)
}

pub async fn log_memory(_ctx: &Ctx) -> Result<()> {
    let uptime = STARTED.get_or_init(std::time::Instant::now).elapsed().as_secs_f64() / 60.0;
    tracing::info!(
        "[pamet] rss={} uptimeMin={}",
        rss_mb().map(|m| m.to_string()).unwrap_or_else(|| "?".into()),
        uptime.round()
    );
    Ok(())
}
