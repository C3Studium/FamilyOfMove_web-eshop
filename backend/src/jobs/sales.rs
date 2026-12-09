//! Akce a výprodejové kusy:
//!
//! - `close-finished-sales` (10 0 * * *) — doběhlé sezónní akce archivuje,
//!   u `hide_products` schová jejich výrobky; tři dny před koncem upozorní
//!   (`backend/src/jobs/close-finished-sales.ts`).
//! - `retire-sold-out-clearance` (20 * * * *) — vyprodaný kus z výprodeje
//!   (`metadata.clearance`) schová a archivuje a vyndá ho z akcí
//!   (`backend/src/jobs/retire-sold-out-clearance.ts`, `lib/clearance.ts`).
//! - `settle-sold-clearance` (25 * * * *) — prodaný poškozený kus po odeslání
//!   objednávky smaže, po zrušení vrátí do obchodu
//!   (`backend/src/jobs/settle-sold-clearance.ts`, `lib/clearance-lifecycle.ts`).

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::products;
use crate::provoz::{
    notify::{self, Audience, MerchantNotification},
    Ctx,
};

const DAY_MS: f64 = 86_400_000.0;

fn owner(key: String, title: String, description: String) -> MerchantNotification {
    MerchantNotification { key, title, description: Some(description), audience: Some(Audience::Owner), ..Default::default() }
}

struct Selection {
    id: String,
    title: String,
    status: String,
    ends_at: Option<DateTime<Utc>>,
    on_end: String,
    items: Vec<String>,
}

async fn selections(ctx: &Ctx) -> Result<Vec<Selection>> {
    let rows = sqlx::query(
        "select s.id, s.title, s.publication_status, s.ends_at, s.on_end,
                coalesce(array_agg(i.product_id order by i.display_order, i.id) filter (where i.id is not null), '{}') as items
           from seasonal_selection s
           left join seasonal_selection_item i on i.selection_id = s.id and i.deleted_at is null
          where s.deleted_at is null group by s.id order by s.created_at, s.id",
    )
    .fetch_all(&ctx.db)
    .await?;
    Ok(rows
        .iter()
        .map(|r| Selection {
            id: r.get("id"),
            title: r.get("title"),
            status: r.get("publication_status"),
            ends_at: r.get("ends_at"),
            on_end: r.get("on_end"),
            items: r.get("items"),
        })
        .collect())
}

/// `close-finished-sales`.
pub async fn close_finished_sales(ctx: &Ctx) -> Result<()> {
    let now = ctx.now();
    let today = now.format("%Y-%m-%d").to_string();
    for s in selections(ctx).await? {
        if s.status == "archived" {
            continue;
        }
        let Some(ends) = s.ends_at else { continue };
        let hide = s.on_end == "hide_products";
        if ends > now {
            let days_left = ((ends - now).num_milliseconds() as f64 / DAY_MS).ceil() as i64;
            if days_left <= 3 && s.status == "published" {
                notify::notify_merchant(
                    ctx,
                    &owner(
                        format!("mn:saleend:{}:{today}", s.id),
                        format!("Akce „{}\" končí za {days_left} dní", s.title),
                        if hide {
                            "Až skončí, produkty z ní schováme z e-shopu.".into()
                        } else {
                            "Až skončí, produkty se vrátí na běžnou cenu a zůstanou v prodeji.".into()
                        },
                    ),
                )
                .await?;
            }
            continue;
        }
        products::set_selection_status(ctx, &s.id, "archived").await?;
        let product_ids: Vec<String> = s.items.iter().filter(|p| !p.is_empty()).cloned().collect();
        if hide && !product_ids.is_empty() {
            for p in &product_ids {
                products::update_product(ctx, p, Some("draft"), None).await?;
            }
            products::revalidate_storefront(ctx, "product.updated").await;
        }
        tracing::info!(
            "[sales] Akce „{}\" skončila — archivována{}",
            s.title,
            if hide { format!(", {} produktů skryto.", product_ids.len()) } else { ", produkty zůstávají v prodeji.".into() }
        );
        notify::notify_merchant(
            ctx,
            &owner(
                format!("mn:saleclosed:{}", s.id),
                format!("Akce „{}\" skončila", s.title),
                if hide {
                    format!("Produkty z výprodeje jsme schovali z e-shopu ({}).", product_ids.len())
                } else {
                    "Produkty se vrátily na běžnou cenu a zůstávají v prodeji.".into()
                },
            ),
        )
        .await?;
    }
    Ok(())
}

fn is_clearance(meta: &Option<Value>) -> bool {
    meta.as_ref().and_then(|m| m.get("clearance")) == Some(&Value::Bool(true))
}

/// `isSoldOut(variants)`: všechny sledované varianty bez volného kusu; bez
/// sledovaných variant se neví (→ ne).
async fn sold_out_products(ctx: &Ctx, product_ids: &[String]) -> Result<HashSet<String>> {
    let rows = sqlx::query(
        r#"select v.product_id, v.id as variant_id,
                  coalesce(sum(l.stocked_quantity - l.reserved_quantity), 0)::float8 as available
             from product_variant v
             left join product_variant_inventory_item x on x.variant_id = v.id and x.deleted_at is null
             left join inventory_item i on i.id = x.inventory_item_id and i.deleted_at is null
             left join inventory_level l on l.inventory_item_id = i.id and l.deleted_at is null
            where v.product_id = any($1) and v.deleted_at is null and v.manage_inventory
            group by v.product_id, v.id"#,
    )
    .bind(product_ids)
    .fetch_all(&ctx.db)
    .await?;
    let mut tracked: HashMap<String, bool> = HashMap::new();
    for r in &rows {
        let p: String = r.get("product_id");
        let available: f64 = r.get("available");
        let all = tracked.entry(p).or_insert(true);
        *all = *all && available <= 0.0;
    }
    Ok(tracked.into_iter().filter(|(_, sold)| *sold).map(|(p, _)| p).collect())
}

/// `retire-sold-out-clearance`.
pub async fn retire_sold_out_clearance(ctx: &Ctx) -> Result<()> {
    let rows = sqlx::query("select id, title, metadata from product where status = 'published' and deleted_at is null order by id")
        .fetch_all(&ctx.db)
        .await?;
    let candidates: Vec<(String, String, Option<Value>)> = rows
        .iter()
        .map(|r| (r.get("id"), r.get("title"), r.get("metadata")))
        .filter(|(_, _, m)| is_clearance(m))
        .collect();
    if candidates.is_empty() {
        return Ok(());
    }
    let sold = sold_out_products(ctx, &candidates.iter().map(|c| c.0.clone()).collect::<Vec<_>>()).await?;
    let retired: Vec<&(String, String, Option<Value>)> = candidates.iter().filter(|c| sold.contains(&c.0)).collect();
    if retired.is_empty() {
        return Ok(());
    }
    for (id, _, meta) in &retired {
        let mut m: Map<String, Value> = meta.as_ref().and_then(|m| m.as_object().cloned()).unwrap_or_default();
        m.insert("archived".into(), json!(true));
        products::update_product(ctx, id, Some("draft"), Some(&Value::Object(m))).await?;
    }
    products::revalidate_storefront(ctx, "product.updated").await;

    let retired_ids: HashSet<&str> = retired.iter().map(|r| r.0.as_str()).collect();
    for s in selections(ctx).await? {
        if s.status == "archived" {
            continue;
        }
        let remaining: Vec<String> = s.items.iter().filter(|p| !retired_ids.contains(p.as_str())).cloned().collect();
        if remaining.len() == s.items.len() {
            continue;
        }
        products::replace_selection_items(ctx, &s.id, &remaining).await?;
    }
    tracing::info!("[clearance] {} vyprodaných kusů z výprodeje bylo skryto a odebráno z akcí.", retired.len());
    let titles: Vec<&str> = retired.iter().take(5).map(|r| r.1.as_str()).collect();
    notify::notify_merchant(
        ctx,
        &owner(
            format!("mn:clearance-retired:{}", ctx.now().format("%Y-%m-%dT%H")),
            if retired.len() == 1 { "Kus z výprodeje je pryč".into() } else { format!("{} kusů z výprodeje je pryč", retired.len()) },
            format!("{} — schovali jsme je z e-shopu, protože se už nevyrobí.", titles.join(", ")),
        ),
    )
    .await?;
    Ok(())
}

/// `removeFromSeasonalSelections` — vyndat výrobky ze všech neархivovaných sezónních akcí.
pub async fn remove_from_selections(ctx: &Ctx, product_ids: &[String]) -> Result<()> {
    if product_ids.is_empty() {
        return Ok(());
    }
    for s in selections(ctx).await? {
        if s.status == "archived" {
            continue;
        }
        let remaining: Vec<String> = s.items.iter().filter(|p| !product_ids.contains(p)).cloned().collect();
        if remaining.len() == s.items.len() {
            continue;
        }
        products::replace_selection_items(ctx, &s.id, &remaining).await?;
    }
    Ok(())
}

const SOLD_KEY: &str = "clearance_sold";

#[derive(Debug, PartialEq, Eq)]
enum Verdict {
    Wait,
    Delete,
    Restore,
}

/// `soldClearanceVerdict(order)`.
fn verdict(order: Option<&(String, Vec<(bool, bool, bool)>)>) -> Verdict {
    let Some((status, fulfillments)) = order else { return Verdict::Restore };
    if status == "canceled" {
        return Verdict::Restore;
    }
    if status == "completed" {
        return Verdict::Delete;
    }
    // (odesláno, doručeno, zrušeno)
    if fulfillments.iter().any(|(shipped, delivered, canceled)| !canceled && (*shipped || *delivered)) {
        Verdict::Delete
    } else {
        Verdict::Wait
    }
}

/// `settle-sold-clearance`.
pub async fn settle_sold_clearance(ctx: &Ctx) -> Result<()> {
    let rows = sqlx::query(
        "select id, title, metadata from product where status = 'draft' and deleted_at is null order by id limit 2000",
    )
    .fetch_all(&ctx.db)
    .await?;
    let pending: Vec<(String, String, Map<String, Value>, String)> = rows
        .iter()
        .filter_map(|r| {
            let meta: Option<Value> = r.get("metadata");
            if !is_clearance(&meta) {
                return None;
            }
            let m = meta.and_then(|m| m.as_object().cloned()).unwrap_or_default();
            let order_id = match m.get(SOLD_KEY).and_then(|s| s.get("order_id")) {
                Some(Value::String(s)) if !s.is_empty() => s.clone(),
                Some(v) if !v.is_null() && v != &json!(false) && v != &json!(0) && v != &json!("") => v.to_string(),
                _ => return None,
            };
            Some((r.get("id"), r.get("title"), m, order_id))
        })
        .collect();
    if pending.is_empty() {
        return Ok(());
    }
    let order_ids: Vec<String> = pending.iter().map(|p| p.3.clone()).collect::<HashSet<_>>().into_iter().collect();
    let orows = sqlx::query(
        r#"select o.id, o.status::text as status,
                  coalesce(json_agg(json_build_array(f.shipped_at is not null, f.delivered_at is not null, f.canceled_at is not null))
                           filter (where f.id is not null), '[]') as f
             from "order" o
             left join order_fulfillment x on x.order_id = o.id and x.deleted_at is null
             left join fulfillment f on f.id = x.fulfillment_id and f.deleted_at is null
            where o.id = any($1) and o.deleted_at is null group by o.id"#,
    )
    .bind(&order_ids)
    .fetch_all(&ctx.db)
    .await?;
    let orders: HashMap<String, (String, Vec<(bool, bool, bool)>)> = orows
        .iter()
        .map(|r| {
            let f: Value = r.get("f");
            let list = f
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|t| (t[0].as_bool().unwrap_or(false), t[1].as_bool().unwrap_or(false), t[2].as_bool().unwrap_or(false)))
                        .collect()
                })
                .unwrap_or_default();
            (r.get::<String, _>("id"), (r.get::<String, _>("status"), list))
        })
        .collect();

    let mut deleted = vec![];
    let mut restored = vec![];
    for p in &pending {
        match verdict(orders.get(&p.3)) {
            Verdict::Delete => deleted.push(p),
            Verdict::Restore => restored.push(p),
            Verdict::Wait => {}
        }
    }
    for (id, title, meta, _) in &deleted {
        match products::delete_product(ctx, id).await {
            Ok(()) => {
                let display = meta.get(SOLD_KEY).and_then(|s| s.get("display_id")).filter(|v| !v.is_null()).map(|v| match v {
                    Value::String(s) => s.clone(),
                    o => o.to_string(),
                });
                let cislo = display.unwrap_or_else(|| "?".into());
                tracing::info!("[clearance] Odesláno — smazáno i se slevou: {title} (#{cislo}).");
            }
            Err(e) => tracing::warn!("[clearance] {title} zatím smazat nejde (zkusí se znovu): {e}"),
        }
    }
    if !deleted.is_empty() {
        products::revalidate_storefront(ctx, "product.deleted").await;
    }
    if !restored.is_empty() {
        for (id, _, meta, _) in &restored {
            let mut m = meta.clone();
            m.insert("archived".into(), json!(false));
            m.insert(SOLD_KEY.into(), Value::Null);
            products::update_product(ctx, id, Some("published"), Some(&Value::Object(m))).await?;
        }
        products::revalidate_storefront(ctx, "product.updated").await;
        let titles: Vec<&str> = restored.iter().map(|r| r.1.as_str()).collect();
        tracing::info!("[clearance] Objednávka zrušena — zpátky v obchodě: {}.", titles.join(", "));
        let input = owner(
            format!("mn:clearance-restored:{}", restored.iter().map(|r| r.0.as_str()).collect::<Vec<_>>().join(",")),
            if restored.len() == 1 {
                "Poškozený kus je zpátky v obchodě".into()
            } else {
                format!("{} poškozené kusy jsou zpátky v obchodě", restored.len())
            },
            format!(
                "{} — objednávka byla zrušena dřív, než se kus odeslal, tak se zase prodává.",
                titles.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
            ),
        );
        let _ = notify::notify_merchant(ctx, &input).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sold_clearance_verdict() {
        let o = |s: &str, f: Vec<(bool, bool, bool)>| (s.to_string(), f);
        assert_eq!(verdict(None), Verdict::Restore);
        assert_eq!(verdict(Some(&o("canceled", vec![(true, false, false)]))), Verdict::Restore);
        assert_eq!(verdict(Some(&o("completed", vec![]))), Verdict::Delete);
        assert_eq!(verdict(Some(&o("pending", vec![(true, false, true)]))), Verdict::Wait);
        assert_eq!(verdict(Some(&o("pending", vec![(false, true, false)]))), Verdict::Delete);
        assert_eq!(verdict(Some(&o("pending", vec![]))), Verdict::Wait);
    }
}
