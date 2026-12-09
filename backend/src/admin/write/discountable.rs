//! „Na zlevněný kus slevový kód neplatí“ — `lib/discountable.ts` (subscriber
//! `sync-discountable` a příznaky výrobku v adminu).
//!
//! Bez nároku na slevový kód: `metadata.no_promo`, výprodejový kus (`clearance`), dárkový
//! poukaz (`gift_voucher`, `voucher_custom_amount`), výrobek v běžící akci (sezónní výběr
//! s platným ceníkem, sleva u výrobku `shop:product-sale:…`, výprodej `shop:vyprodej:…`).
//! Zapisuje se jen rozdíl (`updateProducts` → `discountable`, `updated_at`).
//!
//! Pozn. pro sloučení: job `sync-discountable` ve větvi `rs/jobs2` má totéž pravidlo
//! (`jobs::discountable`) — po sloučení stačí jedna kopie.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgPool, Row};

const SALE_PREFIX: &str = "shop:product-sale:";
const VYPRODEJ_PREFIX: &str = "shop:vyprodej:";

fn truthy(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Bool(true))) || v.and_then(Value::as_str) == Some("true")
}

/// `smiDostatSlevu`.
pub fn smi_dostat_slevu(id: &str, meta: Option<&Value>, sale: &HashSet<String>) -> bool {
    if id.is_empty() {
        return false;
    }
    let m = |k: &str| meta.and_then(|m| m.get(k));
    if m("no_promo") == Some(&Value::Bool(true)) || m("clearance") == Some(&Value::Bool(true)) {
        return false;
    }
    if truthy(m("gift_voucher")) || truthy(m("voucher_custom_amount")) {
        return false;
    }
    !sale.contains(id)
}

/// `parseSaleDescription` → id výrobku.
fn sale_product(desc: &str) -> Option<String> {
    let rest = desc.strip_prefix(SALE_PREFIX)?;
    let split = rest.rfind(':')?;
    if split == 0 {
        return None;
    }
    let pct: f64 = rest[split + 1..].trim().parse().ok()?;
    (pct.is_finite() && pct > 0.0).then(|| rest[..split].to_string())
}

/// `parseVyprodej(...).members`.
fn vyprodej_members(desc: &str) -> Option<Vec<String>> {
    let raw: Value = serde_json::from_str(desc.strip_prefix(VYPRODEJ_PREFIX)?).ok()?;
    let pct = match raw.get("percent")? {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse().ok()?,
        _ => return None,
    };
    if !(pct.is_finite() && pct > 0.0) {
        return None;
    }
    Some(raw.get("members").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default())
}

fn running(status: &str, starts: Option<DateTime<Utc>>, ends: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    status == "active" && starts.is_none_or(|s| s <= now) && ends.is_none_or(|e| e >= now)
}

/// `loadSaleMembership` — výrobky v běžící akci.
pub async fn sale_membership(pool: &PgPool) -> anyhow::Result<HashSet<String>> {
    let now = Utc::now();
    let mut ids = HashSet::new();
    let lists = sqlx::query("select id, description, status::text as status, starts_at, ends_at from price_list where deleted_at is null")
        .fetch_all(pool)
        .await?;
    for l in &lists {
        let status: String = l.get("status");
        let (s, e): (Option<DateTime<Utc>>, Option<DateTime<Utc>>) = (l.get("starts_at"), l.get("ends_at"));
        if !running(&status, s, e, now) {
            continue;
        }
        let desc: Option<String> = l.get("description");
        let desc = desc.unwrap_or_default();
        if let Some(p) = sale_product(&desc) {
            ids.insert(p);
        }
        if let Some(m) = vyprodej_members(&desc) {
            ids.extend(m);
        }
    }
    // Sezónní výběry s platným (aktivním, v čase) ceníkem.
    let seasonal = sqlx::query(
        "select i.product_id, pl.status::text as status, pl.starts_at, pl.ends_at
           from seasonal_selection s join seasonal_selection_item i on i.selection_id = s.id and i.deleted_at is null
           join price_list pl on pl.id = s.linked_price_list_id and pl.deleted_at is null
          where s.deleted_at is null and i.product_id is not null",
    )
    .fetch_all(pool)
    .await;
    if let Ok(rows) = seasonal {
        for r in rows {
            let status: String = r.get("status");
            if running(&status, r.get("starts_at"), r.get("ends_at"), now) {
                ids.insert(r.get("product_id"));
            }
        }
    }
    Ok(ids)
}

/// `applyDiscountableRule` pro dané výrobky (načte je sám).
pub async fn apply(pool: &PgPool, product_ids: &[String]) -> anyhow::Result<()> {
    if product_ids.is_empty() {
        return Ok(());
    }
    let sale = sale_membership(pool).await?;
    let rows = sqlx::query("select id, discountable, metadata from product where id = any($1) and deleted_at is null").bind(product_ids).fetch_all(pool).await?;
    let (mut zapnout, mut vypnout) = (Vec::new(), Vec::new());
    for r in rows {
        let id: String = r.get("id");
        let meta: Option<Value> = r.get("metadata");
        let je: Option<bool> = r.get("discountable");
        let ma = smi_dostat_slevu(&id, meta.as_ref(), &sale);
        let je = je != Some(false);
        if ma && !je {
            zapnout.push(id);
        } else if !ma && je {
            vypnout.push(id);
        }
    }
    for (ids, v) in [(&vypnout, false), (&zapnout, true)] {
        if !ids.is_empty() {
            sqlx::query("update product set discountable = $2, updated_at = now() where id = any($1)").bind(ids).bind(v).execute(pool).await?;
        }
    }
    Ok(())
}
