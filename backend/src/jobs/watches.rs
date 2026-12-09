//! Hlídací joby, které jen upozorňují majitelku:
//!
//! - `watch-stock-levels` (0 7 * * *) — vyprodané a docházející varianty
//!   (`backend/src/jobs/watch-stock-levels.ts`, `lib/inventory-alerts.ts`),
//! - `watch-return-deadlines` (15 7 * * *) — reklamace a vrácení u zákonné lhůty
//!   (`backend/src/jobs/watch-return-deadlines.ts`).

use std::cmp::Ordering;

use anyhow::Result;
use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::Row;

use crate::provoz::{
    notify::{self, Audience, MerchantNotification},
    settings, Ctx,
};

// ---------------------------------------------------------------------------
// Česká abeceda pro `localeCompare(…, "cs")`

/// Primární pořadí znaku v české abecedě (č, ř, š, ž jsou samostatná písmena,
/// ostatní diakritika jen druhotně). `ch` řeší `cs_key`.
fn primary(c: char) -> (u32, u32) {
    let lower: char = c.to_lowercase().next().unwrap_or(c);
    let (base, sec) = match lower {
        'á' => ('a', 1),
        'é' => ('e', 1),
        'ě' => ('e', 2),
        'í' => ('i', 1),
        'ó' => ('o', 1),
        'ú' => ('u', 1),
        'ů' => ('u', 2),
        'ý' => ('y', 1),
        'ď' => ('d', 1),
        'ť' => ('t', 1),
        'ň' => ('n', 1),
        other => (other, 0),
    };
    let p = match base {
        'a'..='c' => (base as u32 - 'a' as u32) * 2,
        'č' => 5,
        'd'..='r' => (base as u32 - 'a' as u32) * 2 + 1,
        'ř' => ('r' as u32 - 'a' as u32) * 2 + 2,
        's' => ('s' as u32 - 'a' as u32) * 2 + 1,
        'š' => ('s' as u32 - 'a' as u32) * 2 + 2,
        't'..='z' => (base as u32 - 'a' as u32) * 2 + 1,
        'ž' => ('z' as u32 - 'a' as u32) * 2 + 2,
        '0'..='9' => base as u32 - '0' as u32 + 1000,
        ' ' => 0,
        other => other as u32 + 2000,
    };
    // Jako ICU: mezera < interpunkce a symboly < číslice < písmena.
    const PUNCT: &str = "_-\u{2010}\u{2013}\u{2014},;:!?.\u{2026}'\u{2018}\u{2019}\"\u{201c}\u{201d}\u{201e}\u{ab}\u{bb}()[]{}@*/\\&#%`^+<=>|~$";
    let p = if base.is_ascii_digit() {
        p - 1000 + 50
    } else if base == ' ' {
        0
    } else if let Some(i) = PUNCT.chars().position(|x| x == base) {
        1 + i as u32
    } else if !base.is_alphanumeric() {
        48
    } else {
        p + 100
    };
    (p, sec)
}

fn cs_key(s: &str) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let chars: Vec<char> = s.chars().collect();
    let (mut p, mut sec, mut ter) = (vec![], vec![], vec![]);
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // „ch“ je samostatné písmeno za „h“.
        if (c == 'c' || c == 'C') && i + 1 < chars.len() && (chars[i + 1] == 'h' || chars[i + 1] == 'H') {
            p.push(('h' as u32 - 'a' as u32) * 2 + 1 + 100 + 1);
            sec.push(0);
            ter.push(u32::from(c.is_uppercase()));
            i += 2;
            continue;
        }
        let (pp, ss) = primary(c);
        p.push(pp);
        sec.push(ss);
        ter.push(u32::from(c.is_uppercase()));
        i += 1;
    }
    (p, sec, ter)
}

/// `a.localeCompare(b, "cs")` — primárně písmena, pak diakritika, pak velikost.
pub fn cs_compare(a: &str, b: &str) -> Ordering {
    let (ka, kb) = (cs_key(a), cs_key(b));
    ka.0.cmp(&kb.0).then(ka.1.cmp(&kb.1)).then(ka.2.cmp(&kb.2))
}

// ---------------------------------------------------------------------------
// watch-stock-levels

#[derive(Debug, Clone)]
pub struct AlertRow {
    pub variant_id: String,
    pub variant_title: Option<String>,
    pub product_id: Option<String>,
    pub product_title: Option<String>,
    pub available: f64,
    pub threshold: i64,
}

/// `getInventoryAlerts(container)` → (dochází, vyprodáno, výchozí hranice).
pub async fn inventory_alerts(ctx: &Ctx) -> Result<(Vec<AlertRow>, Vec<AlertRow>, i64)> {
    let default_threshold = settings::load(&ctx.db).await?.low_stock_default_threshold;
    // Zakázková výroba se neupozorňuje: profil výrobku (zapnutý) nebo varianty.
    let excluded: Vec<String> = sqlx::query_scalar(
        "select pv.id from product_variant pv join product_production_profile pp on pp.product_id = pv.product_id
          where pp.enabled and pp.deleted_at is null and pv.deleted_at is null
         union select vp.variant_id from variant_production_profile vp where vp.deleted_at is null and vp.variant_id is not null",
    )
    .fetch_all(&ctx.db)
    .await?;
    let variants = sqlx::query(
        r#"select pv.id, pv.title, pv.manage_inventory, p.id as product_id, p.title as product_title,
                  (select ii.id from product_variant_inventory_item pvi join inventory_item ii on ii.id = pvi.inventory_item_id and ii.deleted_at is null
                    where pvi.variant_id = pv.id and pvi.deleted_at is null order by pvi.created_at, pvi.id limit 1) as inventory_item_id
             from product_variant pv left join product p on p.id = pv.product_id and p.deleted_at is null
            where pv.deleted_at is null order by pv.id"#,
    )
    .fetch_all(&ctx.db)
    .await?;
    let (mut low, mut out) = (vec![], vec![]);
    for v in &variants {
        let id: String = v.get("id");
        if !v.get::<bool, _>("manage_inventory") || excluded.contains(&id) {
            continue;
        }
        let Some(item_id) = v.get::<Option<String>, _>("inventory_item_id") else { continue };
        let meta: Option<Value> = sqlx::query_scalar("select metadata from inventory_item where id = $1").bind(&item_id).fetch_one(&ctx.db).await?;
        let levels = sqlx::query(
            "select stocked_quantity, reserved_quantity from inventory_level where inventory_item_id = $1 and deleted_at is null",
        )
        .bind(&item_id)
        .fetch_all(&ctx.db)
        .await?;
        let dec = |r: &sqlx::postgres::PgRow, c: &str| r.get::<Option<rust_decimal::Decimal>, _>(c).map(|d| d.to_string().parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0);
        let stocked: f64 = levels.iter().map(|l| dec(l, "stocked_quantity")).sum();
        let reserved: f64 = levels.iter().map(|l| dec(l, "reserved_quantity")).sum();
        let available = stocked - reserved;
        // `thresholdFor`: metadata.low_stock_threshold (číslo ≥ 0), jinak výchozí.
        let parsed = meta.as_ref().and_then(|m| m.get("low_stock_threshold")).filter(|v| !v.is_null()).map(js_number);
        let threshold = match parsed {
            Some(p) if p.is_finite() && p >= 0.0 => p.floor() as i64,
            _ => default_threshold,
        };
        let row = AlertRow {
            variant_id: id,
            variant_title: v.get("title"),
            product_id: v.get("product_id"),
            product_title: v.get("product_title"),
            available,
            threshold,
        };
        if available <= 0.0 {
            out.push(row);
        } else if available <= threshold as f64 {
            low.push(row);
        }
    }
    low.sort_by(|a, b| a.available.partial_cmp(&b.available).unwrap_or(Ordering::Equal));
    out.sort_by(|a, b| cs_compare(a.product_title.as_deref().unwrap_or(""), b.product_title.as_deref().unwrap_or("")));
    Ok((low, out, default_threshold))
}

/// `Number(raw)` z JS pro hodnotu z metadat (NaN = neplatné).
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

const DIGEST_LIMIT: usize = 8;

fn opt(s: &Option<String>, fallback: &str) -> String {
    s.clone().unwrap_or_else(|| fallback.to_string())
}

/// `${x}` z JS: `null` se vypíše jako „null“.
fn js(s: &Option<String>) -> String {
    s.clone().unwrap_or_else(|| "null".into())
}

pub async fn stock_levels(ctx: &Ctx) -> Result<()> {
    let (low, out, default_threshold) = inventory_alerts(ctx).await?;
    if low.is_empty() && out.is_empty() {
        return Ok(());
    }
    let today = ctx.now().format("%Y-%m-%d").to_string();
    let resource = |r: &AlertRow| Some((r.product_id.clone().unwrap_or_else(|| r.variant_id.clone()), "product".to_string()));
    for r in out.iter().take(DIGEST_LIMIT) {
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("stock0:{}:{today}", r.variant_id),
                title: format!("Vyprodáno: {}", opt(&r.product_title, "produkt")),
                description: Some(format!("{} — zákazníci si to teď nemohou objednat.", opt(&r.variant_title, "varianta"))),
                audience: Some(Audience::Owner),
                resource: resource(r),
                ..Default::default()
            },
        )
        .await?;
    }
    for r in low.iter().take(DIGEST_LIMIT) {
        notify::notify_merchant(
            ctx,
            &MerchantNotification {
                key: format!("stock:{}:{today}", r.variant_id),
                title: format!("Dochází: {}", opt(&r.product_title, "produkt")),
                description: Some(format!(
                    "{} — zbývá {} ks (hranice {}).",
                    opt(&r.variant_title, "varianta"),
                    crate::db::num_json(r.available),
                    r.threshold
                )),
                audience: Some(Audience::Owner),
                resource: resource(r),
                ..Default::default()
            },
        )
        .await?;
    }
    let mut lines: Vec<String> = vec![];
    if !out.is_empty() {
        lines.push(format!("Vyprodáno ({}):", out.len()));
    }
    lines.extend(out.iter().take(DIGEST_LIMIT).map(|r| format!("• {} — {}", js(&r.product_title), js(&r.variant_title))));
    if !low.is_empty() {
        lines.push(format!("\nDochází ({}), hranice {default_threshold} ks:", low.len()));
    }
    lines.extend(
        low.iter().take(DIGEST_LIMIT).map(|r| format!("• {} — {}: {} ks", js(&r.product_title), js(&r.variant_title), crate::db::num_json(r.available))),
    );
    if out.len() + low.len() > DIGEST_LIMIT * 2 {
        lines.push("\nZbytek najdete v Přehledu → Sklad.".into());
    }
    notify::notify_merchant(
        ctx,
        &MerchantNotification {
            key: format!("stock-digest:{today}"),
            title: "Skladové upozornění".into(),
            description: Some(lines.join("\n")),
            audience: Some(Audience::Owner),
            email: true,
            ..Default::default()
        },
    )
    .await?;
    tracing::info!("[stock] {} vyprodaných, {} dochází — upozornění odesláno.", out.len(), low.len());
    Ok(())
}

// ---------------------------------------------------------------------------
// watch-return-deadlines

fn kind_label(kind: Option<&str>) -> &'static str {
    match kind {
        Some("reklamace") => "Reklamace",
        Some("vraceni") => "Vrácení zboží",
        Some("odstoupeni") => "Odstoupení od smlouvy",
        Some("uprava") => "Vrácení rozdílu po úpravě objednávky",
        Some("zruseni_zakazky") => "Zrušení zakázky",
        _ => "Žádost o vrácení",
    }
}

pub async fn return_deadlines(ctx: &Ctx) -> Result<()> {
    let open = sqlx::query(
        "select id, order_id, order_display_id, status, kind, resolve_by from return_request
          where status = any(array['pending','approved','received']) and deleted_at is null order by created_at, id",
    )
    .fetch_all(&ctx.db)
    .await?;
    let now = ctx.now();
    let today = now.format("%Y-%m-%d").to_string();
    let mut warned = 0;
    for r in &open {
        let Some(resolve_by) = r.get::<Option<DateTime<Utc>>, _>("resolve_by") else { continue };
        let ms = (resolve_by - now).num_milliseconds() as f64;
        let days_left = (ms / 86_400_000.0).ceil() as i64;
        let id: String = r.get("id");
        let order_id: String = r.get("order_id");
        let label = kind_label(r.get::<Option<String>, _>("kind").as_deref());
        let order = format!("#{}", r.get::<String, _>("order_display_id"));
        let status: String = r.get("status");
        let hint = match status.as_str() {
            "pending" => "schválit, nebo zamítnout",
            "approved" => "přijmout zboží, nebo vrátit peníze / označit vyřízené",
            "received" => "vrátit peníze, nebo označit vyřízené",
            _ => "vyřídit",
        };
        if days_left < 0 {
            warned += 1;
            let n = days_left.abs();
            notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("mn:ret-over:{id}:{today}"),
                    title: format!("{label} {order} je po zákonné lhůtě"),
                    description: Some(format!(
                        "Lhůta uplynula před {n} {}. Vyřiďte prosím co nejdřív — {hint}.",
                        if n == 1 { "dnem" } else { "dny" }
                    )),
                    audience: Some(Audience::Owner),
                    urgent: true,
                    resource: Some((order_id, "order".into())),
                    ..Default::default()
                },
            )
            .await?;
        } else if days_left <= 3 {
            warned += 1;
            notify::notify_merchant(
                ctx,
                &MerchantNotification {
                    key: format!("mn:ret-due:{id}:{today}"),
                    title: if days_left == 0 {
                        format!("{label} {order} má být vyřízená dnes")
                    } else {
                        format!("{label} {order}: zbývá {days_left} {}", if days_left == 1 { "den" } else { "dny" })
                    },
                    description: Some(format!("Blíží se zákonná lhůta na vyřízení — {hint}.")),
                    audience: Some(Audience::Owner),
                    resource: Some((order_id, "order".into())),
                    ..Default::default()
                },
            )
            .await?;
        }
    }
    tracing::info!("[reklamace] Zkontrolováno {} otevřených žádostí, upozornění: {warned}.", open.len());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn czech_order() {
        let mut v = vec!["Šálek", "Hrnek", "Chlebník", "Čajník", "Cukřenka", "Ibišek", "Řepa", "Rozinka", "Ávo", "Avo", "ávo", "Hrnek 2", "Hrnek10", "hrnek"];
        v.sort_by(|a, b| cs_compare(a, b));
        // Node 24 (ICU 77): [...].sort((a,b)=>a.localeCompare(b,"cs"))
        assert_eq!(
            v,
            vec!["Avo", "ávo", "Ávo", "Cukřenka", "Čajník", "hrnek", "Hrnek", "Hrnek 2", "Hrnek10", "Chlebník", "Ibišek", "Rozinka", "Řepa", "Šálek"]
        );
    }
}
