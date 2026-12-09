//! `expire-customer-edits` (15 * * * *) — nezaplacená zákaznická úprava
//! objednávky vyprší po 24 h, zbytek spadlého náhledu (`dry_run`) po 10 min.
//! Přepis `backend/src/jobs/expire-customer-edits.ts`.
//!
//! Ruší se jen změny se značkou zákaznické úpravy (`description`); adminské
//! edity zůstávají. Zrušení = `cancelBeginOrderEditWorkflow` Medusy:
//!
//! - objednávka nesmí mít `canceled_at` (`throwIfIsCancelled` se dívá jen na
//!   něj, ne na `status`) a změna musí být aktivní (jinak tiše dál),
//! - změna se měkce smaže i s akcemi (`softDeleteOrderChanges`, kaskáda na akce),
//! - `deleteOrderShippingMethods` dostává id AKCÍ, ne doprav — nic nesmaže
//!   (chyba Medusy; výsledek stejný, tak ani Rust nic nemaže),
//! - událost `order-edit.canceled` — v projektu ji nikdo neposlouchá.
//!
//! Pak (kromě náhledu) `cancelEditPaymentCollections`: nezaplacená kolekce
//! doplatku téhle změny (relace s `data.order_change_id`) se smaže
//! (`deleteOrderPaymentCollections` → `removeRemoteLinkStep`): měkce kolekce
//! i s kaskádou modelu (relace, platby → zachycení, refundace) a vazby na ni.

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use sqlx::Row;

use crate::provoz::Ctx;

pub const CUSTOMER_EDIT_DESCRIPTION: &str = "Úprava zákazníkem";
pub const DRY_RUN_NOTE: &str = "náhled — zahodí se";

/// `cancelBeginOrderEditWorkflow({order_id})` — `false`, když validace neprojde.
async fn cancel_begin_order_edit(ctx: &Ctx, order_id: &str) -> Result<bool> {
    let order: Option<Option<DateTime<Utc>>> = sqlx::query_scalar(r#"select canceled_at from "order" where id = $1 and deleted_at is null"#)
        .bind(order_id)
        .fetch_optional(&ctx.db)
        .await?;
    let Some(canceled_at) = order else { return Ok(false) };
    if canceled_at.is_some() {
        return Ok(false);
    }
    let change: Option<String> = sqlx::query_scalar(
        "select id from order_change where order_id = $1 and status in ('pending','requested') and deleted_at is null
          order by created_at, id limit 1",
    )
    .bind(order_id)
    .fetch_optional(&ctx.db)
    .await?;
    let Some(change_id) = change else { return Ok(false) };
    let mut tx = ctx.db.begin().await?;
    sqlx::query("update order_change set deleted_at = now(), updated_at = now() where id = $1").bind(&change_id).execute(&mut *tx).await?;
    sqlx::query("update order_change_action set deleted_at = now(), updated_at = now() where order_change_id = $1 and deleted_at is null")
        .bind(&change_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}

/// `cancelEditPaymentCollections(container, orderId, changeId)`.
async fn cancel_edit_payment_collections(ctx: &Ctx, order_id: &str, change_id: &str) -> Result<usize> {
    let targets: Vec<String> = sqlx::query_scalar(
        "select distinct pc.id from order_payment_collection opc
           join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
           join payment_session ps on ps.payment_collection_id = pc.id and ps.deleted_at is null
          where opc.order_id = $1 and opc.deleted_at is null and lower(pc.status) = 'not_paid'
            and ps.data->>'order_change_id' = $2",
    )
    .bind(order_id)
    .bind(change_id)
    .fetch_all(&ctx.db)
    .await?;
    for id in &targets {
        // removeRemoteLinkStep({payment: {payment_collection_id}}): kolekce s kaskádou + vazby.
        let mut tx = ctx.db.begin().await?;
        for sql in [
            "update payment_collection set deleted_at = now(), updated_at = now() where id = $1 and deleted_at is null",
            "update payment_session set deleted_at = now(), updated_at = now() where payment_collection_id = $1 and deleted_at is null",
            "update capture set deleted_at = now(), updated_at = now() where payment_id in (select id from payment where payment_collection_id = $1) and deleted_at is null",
            "update refund set deleted_at = now(), updated_at = now() where payment_id in (select id from payment where payment_collection_id = $1) and deleted_at is null",
            "update payment set deleted_at = now(), updated_at = now() where payment_collection_id = $1 and deleted_at is null",
            "update order_payment_collection set deleted_at = now(), updated_at = now() where payment_collection_id = $1 and deleted_at is null",
            "update cart_payment_collection set deleted_at = now(), updated_at = now() where payment_collection_id = $1 and deleted_at is null",
        ] {
            sqlx::query(sql).bind(id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
    }
    Ok(targets.len())
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let day_ago = now - Duration::hours(24);
    let ten_minutes_ago = now - Duration::minutes(10);
    let changes = sqlx::query(
        "select id, order_id, created_at, description, internal_note from order_change
          where status in ('pending','requested') and deleted_at is null order by created_at, id limit 200",
    )
    .fetch_all(&ctx.db)
    .await
    .unwrap_or_default();
    for c in &changes {
        if c.get::<Option<String>, _>("description").as_deref() != Some(CUSTOMER_EDIT_DESCRIPTION) {
            continue;
        }
        let created: DateTime<Utc> = c.get("created_at");
        let dry_run = c.get::<Option<String>, _>("internal_note").as_deref() == Some(DRY_RUN_NOTE);
        if created > if dry_run { ten_minutes_ago } else { day_ago } {
            continue;
        }
        let order_id: String = c.get("order_id");
        let id: String = c.get("id");
        // Mezitím potvrzená/zrušená změna = v pořádku, tiše dál.
        if let Ok(true) = cancel_begin_order_edit(ctx, &order_id).await {
            if !dry_run {
                let _ = cancel_edit_payment_collections(ctx, &order_id, &id).await;
            }
            tracing::info!("[order-edit] {} {id}.", if dry_run { "Uklizen zbytek náhledu" } else { "Vypršela nezaplacená úprava" });
        }
    }
    Ok(())
}
