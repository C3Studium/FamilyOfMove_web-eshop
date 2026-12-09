//! `watch-parcel-tracking` (`backend/src/jobs/watch-parcel-tracking.ts`, každou půlhodinu):
//! neuzavřené zásilky (nejvýš 50 — nejdřív nikdy nekontrolované podle založení, pak
//! nejstarší kontrola) → dotaz ČP (nAPI s přístupy, jinak veřejné sledování) →
//! `order_engine::parcel::apply` (tatáž cesta jako „Obnovit“ a simulace z widgetu).
//! Chyba sítě u jedné zásilky = log + razítko kontroly, běh jede dál.

use std::sync::Arc;

use crate::{db::row_json, order_engine::parcel, provoz::Ctx, AppState};

const MAX_PER_RUN: i64 = 50;

pub async fn run(ctx: &Ctx) -> anyhow::Result<()> {
    let fresh = sqlx::query("select * from parcel_tracking where done = false and last_checked_at is null and deleted_at is null order by created_at asc limit $1")
        .bind(MAX_PER_RUN)
        .fetch_all(&ctx.db)
        .await?;
    let remaining = MAX_PER_RUN - fresh.len() as i64;
    let stale = if remaining > 0 {
        sqlx::query("select * from parcel_tracking where done = false and last_checked_at is not null and deleted_at is null order by last_checked_at asc limit $1")
            .bind(remaining)
            .fetch_all(&ctx.db)
            .await?
    } else {
        vec![]
    };
    let rows: Vec<_> = fresh.iter().chain(stale.iter()).map(row_json).collect();
    if rows.is_empty() {
        return Ok(());
    }
    // Účinky (shipment, fáze, odběratelé) potřebují stav aplikace — stejný jako server.
    let state = Arc::new(AppState { cfg: ctx.cfg.clone(), db: ctx.db.clone(), http: ctx.http.clone(), keys: Default::default(), auth: Default::default() });
    let (mut checked, mut failed, mut changed, mut finished) = (0, 0, 0, 0);
    for row in rows {
        let code = row.get("parcel_code").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        if code.is_empty() {
            continue;
        }
        let id = row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let events = match parcel::fetch_events(ctx, &code).await {
            Ok(e) => e,
            Err(e) => {
                failed += 1;
                tracing::warn!("[sledování] {code}: {} — zkusím příště.", e.0);
                let _ = sqlx::query("update parcel_tracking set last_checked_at = $2, updated_at = now() where id = $1").bind(&id).bind(ctx.now()).execute(&ctx.db).await;
                continue;
            }
        };
        match parcel::apply(&state, &row, &events, "cp", ctx.now()).await {
            Ok(a) => {
                checked += 1;
                if !a.plan.new_events.is_empty() {
                    changed += 1;
                }
                if a.tracking.get("done").and_then(|v| v.as_bool()) == Some(true) {
                    finished += 1;
                }
            }
            Err(e) => {
                failed += 1;
                tracing::error!("[sledování] {code}: zápis selhal — {e:?}");
            }
        }
    }
    tracing::info!("[sledování] Zkontrolováno {checked} zásilek (změna u {changed}, uzavřeno {finished}, chyb {failed}).");
    Ok(())
}
