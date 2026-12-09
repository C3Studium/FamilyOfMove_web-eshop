//! `watch-price-drops` (30 7 * * *) — pokles ceny u variant v oblíbených
//! (`backend/src/jobs/watch-price-drops.ts`, reference `lib/price-reference.ts`).
//!
//! - Sleduje se jen varianta, kterou má někdo v oblíbených; první pozorování
//!   jen zapíše snímek (nikdy e-mail).
//! - Pokles = nižší cena než poslední snímek o víc než epsilon měny. Jako
//!   „předchozí cena“ se v e-mailu ukazuje nejnižší cena za 30 dní před dnem
//!   snížení z historie cen (§ 12a ZOS); bez úplné historie, nebo když nová cena
//!   není pod 30denním minimem, se pokles neoznamuje.
//! - Klíč `price-drop:{varianta}:{částka}:{e-mail}`; snímek se posune až po
//!   odeslání (chyba = zítra znovu). Snímky nesledovaných variant se mažou.
//! - Cena = `calculated_price` jen s měnou (`store::pricing::calculate` bez regionu).
//!
//! Překlad názvu výrobku Googlem (`translateTitles`) Rust nedělá — e-mail v cizím
//! jazyce nese český název (stejně jako `localizedLineTitle` v dílu 1).

use std::collections::HashMap;

use anyhow::Result;
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{
    abandoned_cart::{email_opt_out_url, opted_out_emails},
    cas::prague_day,
};
use crate::{
    email::customer_locale_of,
    ids,
    provoz::{
        customer_email::{self, CustomerEmail},
        notify::{self, Audience, MerchantNotification},
        Ctx,
    },
    store::pricing,
};

const CURRENCY_CODE: &str = "czk";
const REFERENCE_WINDOW_DAYS: i64 = 30;

/// `epsilonFor(currency)` — 1 / 10^desetinná místa měny.
fn epsilon(currency: &str) -> f64 {
    1.0 / 10f64.powi(super::cas::decimal_digits(currency) as i32)
}

fn add_days(day: &str, days: i64) -> String {
    NaiveDate::parse_from_str(day, "%Y-%m-%d").map(|d| (d + Duration::days(days)).format("%Y-%m-%d").to_string()).unwrap_or_default()
}

/// `reductionStartDay(points, current, eps, fromDay, today)`.
fn reduction_start_day(points: &[(String, f64)], current: f64, eps: f64, from: &str, today: &str) -> String {
    points
        .iter()
        .filter(|(d, a)| d.as_str() >= from && d.as_str() <= today && *a <= current + eps)
        .map(|(d, _)| d.clone())
        .min()
        .unwrap_or_else(|| today.to_string())
}

/// `lowestPriceBefore(points, day)` → (nejnižší, úplné okno).
fn lowest_price_before(points: &[(String, f64)], day: &str) -> (Option<f64>, bool) {
    let start = add_days(day, -REFERENCE_WINDOW_DAYS);
    let in_window: Vec<f64> = points.iter().filter(|(d, _)| d.as_str() >= start.as_str() && d.as_str() < day).map(|(_, a)| *a).collect();
    if in_window.is_empty() {
        return (None, false);
    }
    let earliest = points.iter().map(|(d, _)| d.as_str()).min().unwrap_or("");
    (Some(in_window.iter().cloned().fold(f64::INFINITY, f64::min)), earliest <= start.as_str())
}

fn js_num(v: f64) -> String {
    match crate::db::num_json(v) {
        Value::Number(n) => n.to_string(),
        _ => "NaN".into(),
    }
}

pub async fn run(ctx: &Ctx) -> Result<()> {
    // variant → zákazníci (pořadí prvního výskytu, každý jednou).
    let items = sqlx::query(
        "select wi.product_variant_id, w.customer_id from wishlist_item wi left join wishlist w on w.id = wi.wishlist_id and w.deleted_at is null
          where wi.deleted_at is null order by wi.created_at, wi.id",
    )
    .fetch_all(&ctx.db)
    .await?;
    if items.is_empty() {
        return Ok(());
    }
    let mut watchers: Vec<(String, Vec<String>)> = vec![];
    for r in &items {
        let (Some(v), Some(c)) = (r.get::<Option<String>, _>("product_variant_id"), r.get::<Option<String>, _>("customer_id")) else { continue };
        if v.is_empty() || c.is_empty() {
            continue;
        }
        match watchers.iter_mut().find(|(x, _)| *x == v) {
            Some((_, list)) => {
                if !list.contains(&c) {
                    list.push(c)
                }
            }
            None => watchers.push((v, vec![c])),
        }
    }
    if watchers.is_empty() {
        return Ok(());
    }
    let variant_ids: Vec<String> = watchers.iter().map(|w| w.0.clone()).collect();
    let variants = sqlx::query(
        "select v.id, v.title, l.price_set_id, p.title as product_title, p.handle, p.thumbnail
           from product_variant v
           left join product_variant_price_set l on l.variant_id = v.id and l.deleted_at is null
           left join product p on p.id = v.product_id and p.deleted_at is null
          where v.id = any($1) and v.deleted_at is null order by v.id",
    )
    .bind(&variant_ids)
    .fetch_all(&ctx.db)
    .await?;
    let sets: Vec<String> = variants.iter().filter_map(|r| r.get::<Option<String>, _>("price_set_id")).collect();
    let calc = pricing::calculate(&ctx.db, &sets, None, CURRENCY_CODE).await?;
    let snapshots: Vec<(String, String, f64, Option<DateTime<Utc>>)> =
        sqlx::query("select id, variant_id, amount::float8 as amount, captured_at from variant_price_snapshot where deleted_at is null")
            .fetch_all(&ctx.db)
            .await?
            .iter()
            .map(|r| (r.get("id"), r.get("variant_id"), r.get::<Option<f64>, _>("amount").unwrap_or(f64::NAN), r.get("captured_at")))
            .collect();
    let by_variant: HashMap<&str, &(String, String, f64, Option<DateTime<Utc>>)> = snapshots.iter().map(|s| (s.1.as_str(), s)).collect();
    let now = ctx.now();
    let today = prague_day(now);
    let (mut dropped_mailed, mut sent_emails) = (0, 0);

    for v in &variants {
        let vid: String = v.get("id");
        let r: Result<()> = async {
            let c = v.get::<Option<String>, _>("price_set_id").and_then(|s| calc.get(&s).cloned());
            let current = c.as_ref().and_then(|c| c.get("calculated_amount")).and_then(Value::as_f64);
            let Some(current) = current.filter(|x| x.is_finite()) else { return Ok(()) };
            let currency = c
                .as_ref()
                .and_then(|c| c.get("currency_code"))
                .and_then(Value::as_str)
                .unwrap_or(CURRENCY_CODE)
                .to_string();
            let eps = epsilon(CURRENCY_CODE);
            let product_title: Option<String> = v.get("product_title");
            let snapshot = by_variant.get(vid.as_str());
            let previous = snapshot.map(|s| s.2);
            let dropped = previous.is_some_and(|p| p.is_finite() && p - current > eps);
            let mut lowest = None;
            if dropped {
                let snap_day = prague_day(snapshot.and_then(|s| s.3).unwrap_or(now));
                let from = if snap_day < today { snap_day } else { today.clone() };
                let points: Vec<(String, f64)> = sqlx::query(
                    "select recorded_on, amount::float8 as amount from price_history_entry
                      where variant_id = $1 and currency_code = $2 and recorded_on >= $3 and deleted_at is null",
                )
                .bind(&vid)
                .bind(&currency)
                .bind(add_days(&from, -REFERENCE_WINDOW_DAYS))
                .fetch_all(&ctx.db)
                .await?
                .iter()
                .filter_map(|r| Some((r.get::<String, _>("recorded_on"), r.get::<Option<f64>, _>("amount")?)))
                .collect();
                let reduced_on = reduction_start_day(&points, current, eps, &from, &today);
                let (low, complete) = lowest_price_before(&points, &reduced_on);
                if complete && low.is_some_and(|l| l - current > eps) {
                    lowest = low;
                }
            }
            if let (true, Some(lowest)) = (dropped, lowest) {
                let customers = watchers.iter().find(|w| w.0 == vid).map(|w| w.1.clone()).unwrap_or_default();
                let rows = sqlx::query("select id, email, first_name, last_name, metadata from customer where id = any($1) and deleted_at is null order by id")
                    .bind(&customers)
                    .fetch_all(&ctx.db)
                    .await?;
                let emails: Vec<String> = rows.iter().filter_map(|r| r.get::<Option<String>, _>("email")).collect();
                let refused = opted_out_emails(ctx, &emails, "price_drop").await?;
                let mut mailed = false;
                for cu in &rows {
                    let email: Option<String> = cu.get("email");
                    let norm = email.as_deref().unwrap_or("").trim().to_lowercase();
                    if !norm.is_empty() && refused.contains(&norm) {
                        continue;
                    }
                    let name = [cu.get::<Option<String>, _>("first_name"), cu.get::<Option<String>, _>("last_name")]
                        .into_iter()
                        .flatten()
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                        .trim()
                        .to_string();
                    let meta: Option<Value> = cu.get("metadata");
                    let locale = customer_locale_of(meta.as_ref());
                    let l = locale.unwrap_or("cs");
                    let mut data = Map::new();
                    if !name.is_empty() {
                        data.insert("customerName".into(), json!(name));
                    }
                    let pname = product_title.clone().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
                    data.insert(
                        "productName".into(),
                        json!(pname.or_else(|| v.get::<Option<String>, _>("title").filter(|t| !t.is_empty())).unwrap_or_else(|| "Objekt z provozovny".into())),
                    );
                    if let Some(t) = v.get::<Option<String>, _>("thumbnail").filter(|t| !t.is_empty()) {
                        data.insert("productImage".into(), json!(t));
                    }
                    data.insert("originalPrice".into(), json!(customer_email::format_money(lowest, Some(&currency), l)));
                    data.insert("newPrice".into(), json!(customer_email::format_money(current, Some(&currency), l)));
                    let base = customer_email::storefront_base(ctx);
                    let handle: Option<String> = v.get("handle");
                    data.insert(
                        "productLink".into(),
                        json!(match handle.filter(|h| !h.is_empty()) {
                            Some(h) if !base.is_empty() => format!("{base}/products/{h}"),
                            _ => String::new(),
                        }),
                    );
                    data.insert("timeLimited".into(), json!(false));
                    data.insert("unsubscribe_url".into(), json!(email_opt_out_url(ctx, email.as_deref(), "price_drop")));
                    let ok = customer_email::send_customer_email(
                        ctx,
                        CustomerEmail {
                            template: "price-drop".into(),
                            to: email.clone(),
                            key: format!("price-drop:{vid}:{}:{}", js_num(current), email.clone().unwrap_or_else(|| "undefined".into())),
                            data,
                            order_id: None,
                            locale,
                        },
                    )
                    .await?;
                    if ok {
                        sent_emails += 1;
                        mailed = true;
                    }
                }
                if mailed {
                    dropped_mailed += 1;
                }
            }
            let raw = json!({"value": js_num(current), "precision": 20});
            match snapshot {
                Some(s) => {
                    sqlx::query(
                        "update variant_price_snapshot set currency_code = $2, amount = $3::numeric, raw_amount = $4, product_title = $5, captured_at = $6, updated_at = now() where id = $1",
                    )
                    .bind(&s.0)
                    .bind(&currency)
                    .bind(js_num(current))
                    .bind(&raw)
                    .bind(&product_title)
                    .bind(now)
                    .execute(&ctx.db)
                    .await?;
                }
                None => {
                    sqlx::query(
                        "insert into variant_price_snapshot (id, variant_id, currency_code, amount, raw_amount, product_title, captured_at)
                         values ($1, $2, $3, $4::numeric, $5, $6, $7)",
                    )
                    .bind(ids::ulid())
                    .bind(&vid)
                    .bind(&currency)
                    .bind(js_num(current))
                    .bind(&raw)
                    .bind(&product_title)
                    .bind(now)
                    .execute(&ctx.db)
                    .await?;
                }
            }
            Ok(())
        }
        .await;
        if let Err(e) = r {
            tracing::warn!("[price-drop] Variantu {vid} se nepodařilo zkontrolovat: {e}");
        }
    }

    let stale: Vec<String> = snapshots.iter().filter(|s| !variant_ids.contains(&s.1)).map(|s| s.0.clone()).collect();
    if !stale.is_empty() {
        if let Err(e) = sqlx::query("delete from variant_price_snapshot where id = any($1)").bind(&stale).execute(&ctx.db).await {
            tracing::warn!("[price-drop] Úklid starých cenových snímků se nepodařil: {e}");
        }
    }
    if dropped_mailed > 0 {
        let input = MerchantNotification {
            key: format!("price-drop-digest:{}", now.format("%Y-%m-%d")),
            title: "Pokles cen v oblíbených".into(),
            description: Some(if dropped_mailed == 1 {
                "Cena klesla u jednoho objektu — zákazníci s ním v oblíbených dostali e-mail.".into()
            } else {
                format!("Ceny klesly u {dropped_mailed} objektů — zákazníci s nimi v oblíbených dostali e-mail.")
            }),
            audience: Some(Audience::Owner),
            ..Default::default()
        };
        notify::notify_merchant(ctx, &input).await?;
        tracing::info!("[price-drop] Ceny klesly u {dropped_mailed} objektů, odesláno {sent_emails} e-mailů.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_window() {
        let p = |d: &str, a: f64| (d.to_string(), a);
        let points = vec![p("2026-11-01", 1000.0), p("2026-11-20", 900.0), p("2026-12-04", 700.0), p("2026-12-05", 700.0)];
        assert_eq!(reduction_start_day(&points, 700.0, 0.01, "2026-12-01", "2026-12-05"), "2026-12-04");
        assert_eq!(lowest_price_before(&points, "2026-12-04"), (Some(900.0), true));
        assert_eq!(lowest_price_before(&points[1..], "2026-12-04"), (Some(900.0), false));
        assert_eq!(epsilon("czk"), 0.01);
    }
}
