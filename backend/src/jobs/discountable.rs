//! `sync-discountable` (30 * * * *) — „na zlevněný kus slevový kód neplatí":
//! `product.discountable` podle pravidla z `backend/src/lib/discountable.ts`.
//!
//! Bez nároku na slevový kód je výrobek, který má `metadata.no_promo`, je
//! z výprodeje (`clearance`), je dárkový poukaz (`gift_voucher`,
//! `voucher_custom_amount`), nebo je v běžící akci: sezónní výběr s platným
//! ceníkem, sleva u výrobku (`shop:product-sale:…`) nebo výprodej
//! (`shop:vyprodej:…`). Zapisuje se jen rozdíl (podmínka správnosti — zápis
//! v Meduse vyvolá událost, která sem vede znovu).

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::Row;

use super::{products, vyprodej};
use crate::provoz::Ctx;

pub const PRODUCT_SALE_PREFIX: &str = "shop:product-sale:";

/// `parseSaleDescription` → (výrobek, procenta).
pub fn parse_sale_description(description: Option<&str>) -> Option<(String, f64)> {
    let rest = description?.strip_prefix(PRODUCT_SALE_PREFIX)?;
    let split = rest.rfind(':')?;
    if split == 0 {
        return None;
    }
    let percent = crate::provoz::customer_email::to_number(Some(&Value::String(rest[split + 1..].to_string())));
    let raw = rest[split + 1..].trim();
    // `Number("")` = 0 → neplatné; jinak číslo > 0.
    if raw.is_empty() || !percent.is_finite() || percent <= 0.0 || raw.parse::<f64>().is_err() {
        return None;
    }
    Some((rest[..split].to_string(), percent))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SaleState {
    Off,
    Scheduled,
    Running,
    Ended,
}

/// `saleState(list, now)`.
pub fn sale_state(status: &str, starts: Option<DateTime<Utc>>, ends: Option<DateTime<Utc>>, now: DateTime<Utc>) -> SaleState {
    if status != "active" {
        return SaleState::Off;
    }
    if starts.is_some_and(|s| s > now) {
        return SaleState::Scheduled;
    }
    if ends.is_some_and(|e| e < now) {
        return SaleState::Ended;
    }
    SaleState::Running
}

fn truthy(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true))) || matches!(v, Some(Value::String(s)) if s == "true")
}

/// `smiDostatSlevu(product, membership)`.
pub fn smi_dostat_slevu(id: &str, meta: Option<&Value>, sale_products: &HashSet<String>) -> bool {
    if id.is_empty() {
        return false;
    }
    let get = |k: &str| meta.and_then(|m| m.get(k));
    if get("no_promo") == Some(&Value::Bool(true)) || get("clearance") == Some(&Value::Bool(true)) {
        return false;
    }
    if truthy(get("gift_voucher")) || truthy(get("voucher_custom_amount")) {
        return false;
    }
    !sale_products.contains(id)
}

/// `loadSaleMembership`: sezónní akce s platným ceníkem + běžící slevy u výrobků
/// a výprodeje. Chyba načtení = prázdná množina (jako v TS).
pub async fn load_sale_membership(ctx: &Ctx) -> HashSet<String> {
    let now = ctx.now();
    let mut ids = HashSet::new();
    // Sezónní výběry → jejich ceníky.
    let seasonal: Result<()> = async {
        let rows = sqlx::query(
            "select s.linked_price_list_id, i.product_id from seasonal_selection s
               left join seasonal_selection_item i on i.selection_id = s.id and i.deleted_at is null
              where s.deleted_at is null and s.linked_price_list_id is not null and s.linked_price_list_id <> ''",
        )
        .fetch_all(&ctx.db)
        .await?;
        let mut by_list: HashMap<String, Vec<String>> = HashMap::new();
        for r in &rows {
            let list: String = r.get("linked_price_list_id");
            let entry = by_list.entry(list).or_default();
            if let Some(p) = r.get::<Option<String>, _>("product_id").filter(|p| !p.is_empty()) {
                entry.push(p);
            }
        }
        if by_list.is_empty() {
            return Ok(());
        }
        let lists = sqlx::query("select id, status, starts_at, ends_at from price_list where id = any($1) and deleted_at is null")
            .bind(by_list.keys().cloned().collect::<Vec<_>>())
            .fetch_all(&ctx.db)
            .await?;
        for l in &lists {
            let status: String = l.get("status");
            if status != "active" {
                continue;
            }
            let starts: Option<DateTime<Utc>> = l.get("starts_at");
            let ends: Option<DateTime<Utc>> = l.get("ends_at");
            if starts.is_some_and(|s| now < s) || ends.is_some_and(|e| now > e) {
                continue;
            }
            for p in by_list.get(&l.get::<String, _>("id")).into_iter().flatten() {
                ids.insert(p.clone());
            }
        }
        Ok(())
    }
    .await;
    if seasonal.is_err() {
        ids.clear();
    }
    // Slevy u výrobků a výprodeje (běžící ceníky).
    let priced = sqlx::query(
        "select description, status, starts_at, ends_at from price_list where deleted_at is null order by created_at, id limit 1000",
    )
    .fetch_all(&ctx.db)
    .await;
    if let Ok(rows) = priced {
        for l in &rows {
            let state = sale_state(&l.get::<String, _>("status"), l.get("starts_at"), l.get("ends_at"), now);
            if state != SaleState::Running {
                continue;
            }
            let description: Option<String> = l.get("description");
            if let Some((p, _)) = parse_sale_description(description.as_deref()) {
                ids.insert(p);
            }
            if let Some(cfg) = vyprodej::parse_vyprodej(description.as_deref()) {
                ids.extend(cfg.members);
            }
        }
    }
    ids
}

/// `applyDiscountableRule` nad danými výrobky → (zapnuto, vypnuto).
pub async fn apply_rule(
    ctx: &Ctx,
    products: &[(String, Option<bool>, Option<Value>)],
    membership: &HashSet<String>,
) -> Result<(Vec<String>, Vec<String>)> {
    let (mut zapnout, mut vypnout) = (vec![], vec![]);
    for (id, discountable, meta) in products {
        if id.is_empty() {
            continue;
        }
        let ma = smi_dostat_slevu(id, meta.as_ref(), membership);
        let je = *discountable != Some(false);
        if ma && !je {
            zapnout.push(id.clone());
        } else if !ma && je {
            vypnout.push(id.clone());
        }
    }
    for (list, value) in [(&vypnout, false), (&zapnout, true)] {
        if !list.is_empty() {
            sqlx::query("update product set discountable = $2, updated_at = now() where id = any($1) and deleted_at is null")
                .bind(list)
                .bind(value)
                .execute(&ctx.db)
                .await?;
        }
    }
    Ok((zapnout, vypnout))
}

pub async fn products_for_rule(ctx: &Ctx, ids: Option<&[String]>, limit: i64, offset: i64) -> Result<Vec<(String, Option<bool>, Option<Value>)>> {
    let rows = match ids {
        Some(ids) => {
            sqlx::query("select id, discountable, metadata from product where id = any($1) and deleted_at is null order by id")
                .bind(ids)
                .fetch_all(&ctx.db)
                .await?
        }
        None => {
            sqlx::query("select id, discountable, metadata from product where deleted_at is null order by id limit $1 offset $2")
                .bind(limit)
                .bind(offset)
                .fetch_all(&ctx.db)
                .await?
        }
    };
    Ok(rows.iter().map(|r| (r.get("id"), r.get("discountable"), r.get("metadata"))).collect())
}

/// `sync-discountable` — přejezd celého katalogu po 200.
pub async fn run(ctx: &Ctx) -> Result<()> {
    let membership = load_sale_membership(ctx).await;
    let (mut zapnuto, mut vypnuto, mut proslo, mut skip) = (0, 0, 0, 0i64);
    loop {
        let page = products_for_rule(ctx, None, 200, skip).await?;
        if page.is_empty() {
            break;
        }
        let (z, v) = apply_rule(ctx, &page, &membership).await?;
        zapnuto += z.len();
        vypnuto += v.len();
        proslo += page.len();
        if page.len() < 200 {
            break;
        }
        skip += 200;
    }
    if zapnuto > 0 || vypnuto > 0 {
        // Za odběratele `revalidate-storefront` na `product.updated`.
        products::revalidate_storefront(ctx, "product.updated").await;
        tracing::info!(
            "[discountable] Přejezd katalogu: {proslo} produktů, {vypnuto} nově bez nároku na slevový kód, {zapnuto} zpět s nárokem."
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sale_description_and_rule() {
        assert_eq!(parse_sale_description(Some("shop:product-sale:prod_1:20")), Some(("prod_1".into(), 20.0)));
        assert_eq!(parse_sale_description(Some("shop:product-sale:prod_1:0")), None);
        assert_eq!(parse_sale_description(Some("shop:product-sale::20")), None);
        assert_eq!(parse_sale_description(Some("jiný")), None);
        let none = HashSet::new();
        assert!(smi_dostat_slevu("p", Some(&json!({"no_promo": false})), &none));
        assert!(!smi_dostat_slevu("p", Some(&json!({"gift_voucher": "true"})), &none));
        assert!(!smi_dostat_slevu("p", Some(&json!({"clearance": true})), &none));
        assert!(smi_dostat_slevu("p", Some(&json!({"clearance": "true"})), &none));
        assert!(!smi_dostat_slevu("p", None, &HashSet::from(["p".to_string()])));
    }
}
