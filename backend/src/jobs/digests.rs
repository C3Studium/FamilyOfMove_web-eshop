//! Souhrny obchodu e-mailem majitelce:
//!
//! - `send-daily-summary` (5 7 * * *) — `backend/src/jobs/send-daily-summary.ts`,
//! - `send-weekly-summary` (15 7 * * 1) — `backend/src/jobs/send-weekly-summary.ts`.
//!
//! Objednávky jako `getOrdersListWorkflow`: `payment_status` podle
//! `getLastPaymentStatus` (core-flows `aggregate-status.js`) z platebních
//! kolekcí, `total` spočítaný z položek, dopravy, slev, daní a kreditních řádků
//! aktuální verze (`provoz::order_totals`, tak to dělá Medusa).
//!
//! Okno = „včera“ / „posledních 7 dní“ podle půlnoci procesu, na Railway UTC.

use std::collections::HashMap;

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use sqlx::Row;

use super::cas::{cs_date_utc, cs_money, decimal_digits, utc_midnight};
use crate::provoz::{
    notify::{self, NewNotification},
    order_totals, settings, Ctx,
};

#[derive(Debug, Clone)]
pub struct OrderRow {
    pub id: String,
    pub created_at: DateTime<Utc>,
    pub currency_code: String,
    pub total: f64,
    pub payment_status: &'static str,
}

/// Jedna platební kolekce pro `getLastPaymentStatus`.
#[derive(Debug, Clone, Default)]
pub struct Collection {
    pub status: String,
    pub amount: Option<f64>,
    pub captured: f64,
    pub refunded: f64,
}

/// `getLastPaymentStatus(order)`.
pub fn last_payment_status(currency: &str, cols: &[Collection]) -> &'static str {
    let eps = 10f64.powi(-(decimal_digits(currency) as i32)) / 2.0;
    let (mut captured, mut refunded) = (0.0f64, 0.0f64);
    let mut counts: HashMap<&str, f64> = HashMap::new();
    for c in cols {
        let amount = c.amount.unwrap_or(0.0);
        if c.captured > 0.0 || c.amount == Some(0.0) {
            captured += if amount - c.captured <= eps { 1.0 } else { 0.5 };
        }
        if c.refunded > 0.0 {
            refunded += if amount - c.refunded <= eps { 1.0 } else { 0.5 };
        }
        *counts.entry(c.status.as_str()).or_default() += 1.0;
    }
    let n = |s: &str| counts.get(s).copied().unwrap_or(0.0);
    let total = cols.len() as f64;
    let except_canceled = total - n("canceled");
    if n("requires_action") > 0.0 {
        return "requires_action";
    }
    if refunded > 0.0 {
        return if refunded == captured { "refunded" } else { "partially_refunded" };
    }
    if captured > 0.0 {
        return if captured == except_canceled { "captured" } else { "partially_captured" };
    }
    if n("authorized") > 0.0 {
        return if n("authorized") == except_canceled { "authorized" } else { "partially_authorized" };
    }
    if n("canceled") > 0.0 && n("canceled") == total {
        return "canceled";
    }
    if n("awaiting") > 0.0 {
        return "awaiting";
    }
    "not_paid"
}

fn dec(r: &sqlx::postgres::PgRow, col: &str) -> Option<f64> {
    r.get::<Option<rust_decimal::Decimal>, _>(col).map(|d| d.to_string().parse().unwrap_or(0.0))
}

/// Objednávky vytvořené v `[od, do)` s celkem a stavem platby.
pub async fn orders_between(ctx: &Ctx, od: DateTime<Utc>, do_: DateTime<Utc>) -> Result<Vec<OrderRow>> {
    let rows = sqlx::query(
        r#"select o.id, o.created_at, o.currency_code
             from "order" o where o.created_at >= $1 and o.created_at < $2 and o.deleted_at is null order by o.id"#,
    )
    .bind(od)
    .bind(do_)
    .fetch_all(&ctx.db)
    .await?;
    let ids: Vec<String> = rows.iter().map(|r| r.get("id")).collect();
    let totals = order_totals::order_totals(&ctx.db, &ids).await?;
    let cols = sqlx::query(
        "select opc.order_id, pc.status, pc.amount, pc.captured_amount, pc.refunded_amount
           from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          where opc.order_id = any($1) and opc.deleted_at is null",
    )
    .bind(&ids)
    .fetch_all(&ctx.db)
    .await?;
    let mut by_order: HashMap<String, Vec<Collection>> = HashMap::new();
    for c in &cols {
        by_order.entry(c.get("order_id")).or_default().push(Collection {
            status: c.get("status"),
            amount: dec(c, "amount"),
            captured: dec(c, "captured_amount").unwrap_or(0.0),
            refunded: dec(c, "refunded_amount").unwrap_or(0.0),
        });
    }
    Ok(rows
        .iter()
        .map(|r| {
            let id: String = r.get("id");
            let currency: String = r.get("currency_code");
            OrderRow {
                total: totals.get(&id).copied().unwrap_or(0.0),
                payment_status: last_payment_status(&currency, by_order.get(&id).map(Vec::as_slice).unwrap_or(&[])),
                id,
                created_at: r.get("created_at"),
                currency_code: currency,
            }
        })
        .collect())
}

fn is_paid(o: &OrderRow) -> bool {
    matches!(o.payment_status, "captured" | "partially_captured")
}

pub async fn daily(ctx: &Ctx) -> Result<()> {
    let s = settings::load(&ctx.db).await?;
    if !s.daily_digest_enabled {
        return Ok(());
    }
    let pick = |setting: &str, env: &Option<String>| {
        let t = setting.trim();
        if t.is_empty() { env.clone() } else { Some(t.to_string()) }
    };
    let recipients = notify::summary_recipients(&pick(&s.dev_notification_email, &ctx.env.dev_email), &pick(&s.owner_notification_email, &ctx.env.owner_email));
    if recipients.is_empty() {
        tracing::warn!("[digest] Denní souhrn se neodesílá: adresa pro oznámení není nastavená (Nastavení → E-maily, ani env OWNER/DEV_NOTIFICATION_EMAIL).");
        return Ok(());
    }
    let now = ctx.now();
    let end = utc_midnight(now);
    let start = end - Duration::days(1);
    let day = start.format("%Y-%m-%d").to_string();

    let orders = orders_between(ctx, start, end).await?;
    let paid: Vec<&OrderRow> = orders.iter().filter(|o| is_paid(o)).collect();
    let revenue: f64 = paid.iter().map(|o| o.total).sum();
    let currency = paid.first().map(|o| o.currency_code.clone()).filter(|c| !c.is_empty()).unwrap_or_else(|| "czk".into()).to_uppercase();

    let drafts: i64 = sqlx::query_scalar(r#"select count(*) from "order" where is_draft_order = true and status = 'draft' and deleted_at is null"#)
        .fetch_one(&ctx.db)
        .await?;
    let abandoned: i64 = sqlx::query_scalar(
        "select count(*) from cart c where c.updated_at < $1 and c.email is not null and c.completed_at is null and c.deleted_at is null
            and exists(select 1 from cart_line_item li where li.cart_id = c.id and li.deleted_at is null)",
    )
    .bind(now - Duration::days(1))
    .fetch_one(&ctx.db)
    .await?;

    let date = cs_date_utc(start);
    let list = recipients
        .iter()
        .map(|to| NewNotification {
            to: to.clone(),
            channel: "email".into(),
            template: "merchant-daily-summary".into(),
            idempotency_key: Some(format!("mn:digest:{day}:{to}")),
            trigger_type: Some("digest".into()),
            data: json!({
                "subject": format!("Souhrn za {date}"),
                "date": date,
                "revenue": cs_money(revenue, &currency),
                "paid_orders": paid.len(),
                "unfinished": {"drafts": drafts, "abandoned_carts": abandoned, "total": drafts + abandoned},
                "admin_url": ctx.env.backend_public_url,
            }),
            ..Default::default()
        })
        .collect();
    notify::create_notifications(ctx, list).await?;
    tracing::info!(
        "[digest] Denní souhrn za {day} odeslán {} příjemci(ům): {} zaplacených objednávek, {} nedokončených.",
        recipients.len(),
        paid.len(),
        drafts + abandoned
    );
    Ok(())
}

pub async fn weekly(ctx: &Ctx) -> Result<()> {
    let (dev, owner) = settings::notification_addresses(&ctx.db, &ctx.env).await;
    let recipients = notify::summary_recipients(&dev, &owner);
    if recipients.is_empty() {
        tracing::warn!("[digest] Týdenní souhrn se neodesílá: adresa pro oznámení není nastavená (Nastavení → E-maily, ani env OWNER/DEV_NOTIFICATION_EMAIL).");
        return Ok(());
    }
    let end = utc_midnight(ctx.now());
    let start = end - Duration::days(7);
    let prev_start = start - Duration::days(7);
    let week_key = start.format("%Y-%m-%d").to_string();

    let orders = orders_between(ctx, prev_start, end).await?;
    let paid: Vec<&OrderRow> = orders.iter().filter(|o| is_paid(o)).collect();
    let last: Vec<&OrderRow> = paid.iter().copied().filter(|o| o.created_at >= start).collect();
    let prev: Vec<&OrderRow> = paid.iter().copied().filter(|o| o.created_at < start).collect();
    let currency = last
        .first()
        .or(prev.first())
        .map(|o| o.currency_code.clone())
        .filter(|c| !c.is_empty())
        .unwrap_or_else(|| "czk".into())
        .to_uppercase();

    // Nejprodávanější: součet kusů podle názvu výrobku v posledním týdnu.
    let ids: Vec<String> = last.iter().map(|o| o.id.clone()).collect();
    let items = sqlx::query(
        r#"select oi.order_id, li.product_title, li.title, oi.quantity
             from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where oi.order_id = any($1) and oi.deleted_at is null order by oi.order_id, li.created_at, li.id"#,
    )
    .bind(&ids)
    .fetch_all(&ctx.db)
    .await?;
    let mut order_of: Vec<(String, f64)> = vec![];
    for o in &last {
        for it in items.iter().filter(|i| i.get::<String, _>("order_id") == o.id) {
            let title: Option<String> = it.get::<Option<String>, _>("product_title").filter(|s| !s.is_empty()).or(it.get("title"));
            let Some(title) = title.filter(|s| !s.is_empty()) else { continue };
            let q = dec(it, "quantity").unwrap_or(0.0);
            match order_of.iter_mut().find(|(t, _)| *t == title) {
                Some((_, n)) => *n += q,
                None => order_of.push((title, q)),
            }
        }
    }
    let mut top = order_of.clone();
    top.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let top: Vec<Value> = top.into_iter().take(3).map(|(t, q)| json!({"title": t, "quantity": crate::db::num_json(q)})).collect();

    let sum = |list: &[&OrderRow]| list.iter().map(|o| o.total).sum::<f64>();
    let date_range = format!("{} – {}", cs_date_utc(start), cs_date_utc(end - Duration::days(1)));
    let list = recipients
        .iter()
        .map(|to| NewNotification {
            to: to.clone(),
            channel: "email".into(),
            template: "merchant-weekly-summary".into(),
            idempotency_key: Some(format!("mn:weekly:{week_key}:{to}")),
            trigger_type: Some("digest".into()),
            data: json!({
                "subject": format!("Týdenní souhrn · {date_range}"),
                "date_range": date_range,
                "revenue": cs_money(sum(&last), &currency),
                "revenue_prev": cs_money(sum(&prev), &currency),
                "paid_orders": last.len(),
                "paid_orders_prev": prev.len(),
                "top_products": top,
                "admin_url": ctx.env.backend_public_url,
            }),
            ..Default::default()
        })
        .collect();
    notify::create_notifications(ctx, list).await?;
    tracing::info!("[digest] Týdenní souhrn za {week_key} odeslán {} příjemci(ům): {} zaplacených objednávek.", recipients.len(), last.len());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::testkit::{self, Kit};

    fn col(status: &str, amount: f64, captured: f64, refunded: f64) -> Collection {
        Collection { status: status.into(), amount: Some(amount), captured, refunded }
    }

    #[test]
    fn payment_status_like_core_flows() {
        assert_eq!(last_payment_status("czk", &[]), "not_paid");
        assert_eq!(last_payment_status("czk", &[col("completed", 100.0, 100.0, 0.0)]), "captured");
        assert_eq!(last_payment_status("czk", &[col("completed", 100.0, 60.0, 0.0)]), "partially_captured");
        assert_eq!(last_payment_status("czk", &[col("completed", 100.0, 100.0, 0.0), col("not_paid", 50.0, 0.0, 0.0)]), "partially_captured");
        assert_eq!(last_payment_status("czk", &[col("completed", 100.0, 100.0, 100.0)]), "refunded");
        assert_eq!(last_payment_status("czk", &[col("authorized", 100.0, 0.0, 0.0)]), "authorized");
        assert_eq!(last_payment_status("czk", &[col("canceled", 100.0, 0.0, 0.0)]), "canceled");
        assert_eq!(last_payment_status("czk", &[col("not_paid", 0.0, 0.0, 0.0)]), "captured");
        assert_eq!(last_payment_status("czk", &[col("awaiting", 10.0, 0.0, 0.0)]), "awaiting");
    }

    /// Objednávka s položkami a platbou (verze 1).
    fn order_sql(id: &str, created: &str, currency: &str, total: f64, captured: f64, items: &[(&str, i32, f64)]) -> String {
        let mut sql = format!(
            r#"insert into "order" (id, region_id, currency_code, created_at, version, status, is_draft_order)
                 values ('{id}', 'reg_1', '{currency}', '{created}', 1, 'pending', false);
               insert into order_summary (id, order_id, version, totals) values ('ordsum_{id}', '{id}', 1, '{{"current_order_total": {total}}}');
               insert into payment_collection (id, currency_code, amount, raw_amount, captured_amount, raw_captured_amount, status)
                 values ('pc_{id}', '{currency}', {total}, '{{}}', {captured}, '{{}}', '{st}');
               insert into order_payment_collection (order_id, payment_collection_id, id) values ('{id}', 'pc_{id}', 'ordpc_{id}');"#,
            st = if captured > 0.0 { "completed" } else { "not_paid" }
        );
        for (i, (title, q, price)) in items.iter().enumerate() {
            sql.push_str(&format!(
                r#"insert into order_line_item (id, title, product_title, unit_price, raw_unit_price, created_at)
                     values ('ordli_{id}_{i}', '{title}', '{title}', {price}, '{{}}', '{created}');
                   insert into order_item (id, order_id, version, item_id, quantity, raw_quantity, fulfilled_quantity, raw_fulfilled_quantity,
                       shipped_quantity, raw_shipped_quantity, return_requested_quantity, raw_return_requested_quantity, return_received_quantity,
                       raw_return_received_quantity, return_dismissed_quantity, raw_return_dismissed_quantity, written_off_quantity, raw_written_off_quantity,
                       delivered_quantity, raw_delivered_quantity)
                     values ('orditem_{id}_{i}', '{id}', 1, 'ordli_{id}_{i}', {q}, '{{}}', 0, '{{}}', 0, '{{}}', 0, '{{}}', 0, '{{}}', 0, '{{}}', 0, '{{}}', 0, '{{}}');"#
            ));
        }
        sql
    }

    #[tokio::test]
    async fn daily_and_weekly_summaries() {
        let kit = Kit::start(&[]).await;
        let ctx = kit.ctx_at("2026-12-07T07:15:00Z"); // pondělí
        testkit::store(&ctx, json!({"owner_notification_email": "majitelka@obchod.test"})).await;
        let mut sql = String::new();
        sql += &order_sql("order_a", "2026-12-06T10:00:00Z", "czk", 1290.0, 1290.0, &[("Hrnek", 2, 500.0), ("Mísa", 1, 290.0)]);
        sql += &order_sql("order_b", "2026-12-06T12:00:00Z", "czk", 500.0, 0.0, &[("Hrnek", 5, 100.0)]);
        sql += &order_sql("order_c", "2026-12-02T09:00:00Z", "czk", 10000.5, 10000.5, &[("Váza", 1, 9000.5), ("Hrnek", 1, 1000.0)]);
        sql += &order_sql("order_d", "2026-11-26T09:00:00Z", "czk", 300.0, 300.0, &[("Talíř", 1, 300.0)]);
        sql += r#"insert into "order" (id, region_id, currency_code, version, status, is_draft_order) values ('order_draft', 'reg_1', 'czk', 1, 'draft', true);
                  insert into cart (id, email, currency_code, updated_at) values ('cart_old', 'x@y.cz', 'czk', '2026-12-05T00:00:00Z'), ('cart_noitems', 'x@y.cz', 'czk', '2026-12-05T00:00:00Z');
                  insert into cart_line_item (id, cart_id, title, quantity, unit_price, raw_unit_price) values ('li_o', 'cart_old', 'X', 1, 1, '{}');"#;
        testkit::exec(&ctx, &sql).await;

        daily(&ctx).await.unwrap();
        let m = kit.emails();
        assert_eq!(m.len(), 1);
        assert_eq!(m[0]["template"], "merchant-daily-summary");
        assert_eq!(
            m[0]["data"],
            json!({"subject": "Souhrn za 6. 12. 2026", "date": "6. 12. 2026", "revenue": "1\u{a0}290,00\u{a0}Kč", "paid_orders": 1,
                   "unfinished": {"drafts": 1, "abandoned_carts": 1, "total": 2}, "admin_url": "https://admin.obchod.test"})
        );
        let n = testkit::notifications(&ctx).await;
        assert_eq!(n[0]["idempotency_key"], "mn:digest:2026-12-06:majitelka@obchod.test");

        weekly(&ctx).await.unwrap();
        let m = kit.emails();
        assert_eq!(m.len(), 2);
        assert_eq!(
            m[1]["data"],
            json!({"subject": "Týdenní souhrn · 30. 11. 2026 – 6. 12. 2026", "date_range": "30. 11. 2026 – 6. 12. 2026",
                   "revenue": "11\u{a0}290,50\u{a0}Kč", "revenue_prev": "300,00\u{a0}Kč", "paid_orders": 2, "paid_orders_prev": 1,
                   "top_products": [{"title": "Hrnek", "quantity": 3}, {"title": "Mísa", "quantity": 1}, {"title": "Váza", "quantity": 1}],
                   "admin_url": "https://admin.obchod.test"})
        );
        // Opakovaný běh téhož dne: klíče už odeslané.
        daily(&ctx).await.unwrap();
        weekly(&ctx).await.unwrap();
        assert_eq!(kit.emails().len(), 2);
    }
}
