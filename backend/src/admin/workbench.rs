//! Produkty+ — čtení detailu výrobku a výprodejů (`backend/src/api/admin/workbench/**`).
//!
//! - `GET /admin/workbench/products/:id` — „Rozbalit“: provedení se skladem
//!   (`getInventoryAlerts`), kdo čeká / má v oblíbených, prodeje za 6 měsíců, recenze,
//!   zakázkový profil, členství v balíčcích a sezónních výběrech,
//! - `GET /admin/workbench/products/:id/sale` — sleva u výrobku (`lib/product-sale.ts`),
//! - `GET /admin/workbench/products/:id/vyprodej` — výprodej výrobku a jestli do něj smí,
//! - `GET /admin/workbench/vyprodeje` — seznam výprodejů se statistikou prodejů.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Path, State},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Datelike, Utc};
use serde_json::{json, Value};
use sqlx::{PgPool, Row as _};

use super::merchant_orders::{jn, product_link, round2};
use crate::{
    db::iso,
    error::{ApiError, ApiResult},
    jobs::{
        discountable::{sale_state, SaleState},
        vyprodej::{parse_vyprodej, Config as VyprodejConfig},
        watches::cs_compare,
    },
    AppState,
};

// ── sklad (`lib/inventory-alerts.ts`) ────────────────────────────────────────────

#[derive(Clone, Debug)]
#[allow(dead_code)] // celé řádky jako `InventoryAlertRow` (Sklad je použije celé)
pub struct Alert {
    pub variant_id: String,
    pub variant_title: Option<String>,
    pub product_id: Option<String>,
    pub product_title: Option<String>,
    pub sku: Option<String>,
    pub inventory_item_id: Option<String>,
    pub stocked: f64,
    pub reserved: f64,
    pub available: f64,
    pub threshold: i64,
    pub custom: bool,
    pub location_id: Option<String>,
    /// `low` | `out` | `ok`.
    pub state: &'static str,
}

/// `Number(raw)` z metadat (NaN = neplatné).
fn meta_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// `getInventoryAlerts` → (dochází, vyprodáno, v pořádku, výchozí hranice).
pub async fn inventory_alerts(pool: &PgPool) -> ApiResult<(Vec<Alert>, Vec<Alert>, Vec<Alert>, i64)> {
    let default_threshold = crate::provoz::settings::load(pool).await.map_err(ApiError::Other)?.low_stock_default_threshold;
    let excluded: HashSet<String> = sqlx::query_scalar(
        "select pv.id from product_variant pv join product_production_profile pp on pp.product_id = pv.product_id
          where pp.enabled and pp.deleted_at is null and pv.deleted_at is null
         union select vp.variant_id from variant_production_profile vp where vp.deleted_at is null and vp.variant_id is not null",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    let variants = sqlx::query(
        r#"select pv.id, pv.title, pv.sku, pv.manage_inventory, p.id as product_id, p.title as product_title,
                  ii.id as item_id, ii.metadata as item_metadata
             from product_variant pv
             left join product p on p.id = pv.product_id and p.deleted_at is null
             left join lateral (select ii.id, ii.metadata from product_variant_inventory_item pvi
                                  join inventory_item ii on ii.id = pvi.inventory_item_id and ii.deleted_at is null
                                 where pvi.variant_id = pv.id and pvi.deleted_at is null order by pvi.created_at, pvi.id limit 1) ii on true
            where pv.deleted_at is null order by pv.id"#,
    )
    .fetch_all(pool)
    .await?;
    let levels = sqlx::query(
        "select inventory_item_id, location_id, stocked_quantity, reserved_quantity from inventory_level where deleted_at is null order by id",
    )
    .fetch_all(pool)
    .await?;
    let mut by_item: HashMap<String, Vec<(String, f64, f64)>> = HashMap::new();
    let dec = |r: &sqlx::postgres::PgRow, c: &str| r.get::<Option<rust_decimal::Decimal>, _>(c).map(|d| d.to_string().parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0);
    for l in &levels {
        by_item.entry(l.get("inventory_item_id")).or_default().push((l.get("location_id"), dec(l, "stocked_quantity"), dec(l, "reserved_quantity")));
    }
    let (mut low, mut out, mut ok) = (vec![], vec![], vec![]);
    for v in &variants {
        let id: String = v.get("id");
        if !v.get::<bool, _>("manage_inventory") || excluded.contains(&id) {
            continue;
        }
        let Some(item_id) = v.get::<Option<String>, _>("item_id") else { continue };
        let lv = by_item.get(&item_id).cloned().unwrap_or_default();
        let stocked: f64 = lv.iter().fold(0.0, |a, l| a + l.1);
        let reserved: f64 = lv.iter().fold(0.0, |a, l| a + l.2);
        let available = stocked - reserved;
        let meta: Option<Value> = v.get("item_metadata");
        let raw = meta.as_ref().and_then(|m| m.get("low_stock_threshold")).filter(|x| !x.is_null());
        let (threshold, custom) = match raw.map(meta_number) {
            Some(p) if p.is_finite() && p >= 0.0 => (p.floor() as i64, true),
            _ => (default_threshold, false),
        };
        let state = if available <= 0.0 {
            "out"
        } else if available <= threshold as f64 {
            "low"
        } else {
            "ok"
        };
        let row = Alert {
            variant_id: id,
            variant_title: v.get("title"),
            product_id: v.get("product_id"),
            product_title: v.get("product_title"),
            sku: v.get("sku"),
            inventory_item_id: Some(item_id),
            stocked,
            reserved,
            available,
            threshold,
            custom,
            location_id: lv.first().map(|l| l.0.clone()),
            state,
        };
        match state {
            "out" => out.push(row),
            "low" => low.push(row),
            _ => ok.push(row),
        }
    }
    low.sort_by(|a, b| a.available.partial_cmp(&b.available).unwrap_or(std::cmp::Ordering::Equal));
    let by_title = |a: &Alert, b: &Alert| cs_compare(a.product_title.as_deref().unwrap_or(""), b.product_title.as_deref().unwrap_or(""));
    out.sort_by(by_title);
    ok.sort_by(by_title);
    Ok((low, out, ok, default_threshold))
}

// ── výprodeje a slevy (`lib/vyprodej.ts`, `lib/product-sale.ts`) ──────────────────

pub struct Vyprodej {
    pub id: String,
    pub title: String,
    pub status: &'static str,
    pub starts_at: Option<String>,
    pub ends_at: Option<String>,
    pub created_at: Option<String>,
    pub state: &'static str,
    pub config: VyprodejConfig,
}

fn state_name(s: SaleState) -> &'static str {
    match s {
        SaleState::Off => "off",
        SaleState::Scheduled => "scheduled",
        SaleState::Running => "running",
        SaleState::Ended => "ended",
    }
}

/// `loadVyprodeje` — ceníky `shop:vyprodej:{…}` seřazené podle založení.
pub async fn load_vyprodeje(pool: &PgPool) -> ApiResult<Vec<Vyprodej>> {
    let rows = sqlx::query(
        "select id, title, description, status::text as status, starts_at, ends_at, created_at from price_list where deleted_at is null order by id limit 1000",
    )
    .fetch_all(pool)
    .await?;
    let now = Utc::now();
    let mut out: Vec<Vyprodej> = rows
        .iter()
        .filter_map(|r| {
            let config = parse_vyprodej(r.get::<Option<String>, _>("description").as_deref())?;
            let status: String = r.get("status");
            let starts: Option<DateTime<Utc>> = r.get("starts_at");
            let ends: Option<DateTime<Utc>> = r.get("ends_at");
            let created: Option<DateTime<Utc>> = r.get("created_at");
            Some(Vyprodej {
                id: r.get("id"),
                title: r.get::<Option<String>, _>("title").unwrap_or_default(),
                status: if status == "active" { "active" } else { "draft" },
                starts_at: starts.map(iso),
                ends_at: ends.map(iso),
                created_at: created.map(iso),
                state: state_name(sale_state(&status, starts, ends, now)),
                config,
            })
        })
        .collect();
    out.sort_by(|a, b| a.created_at.clone().unwrap_or_else(|| "null".into()).cmp(&b.created_at.clone().unwrap_or_else(|| "null".into())));
    Ok(out)
}

struct CategoryInfo {
    parent: Option<String>,
    collection: Option<String>,
}

async fn category_map(pool: &PgPool) -> ApiResult<HashMap<String, CategoryInfo>> {
    let rows = sqlx::query("select id, parent_category_id, metadata from product_category where deleted_at is null order by id limit 1000").fetch_all(pool).await?;
    Ok(rows
        .iter()
        .map(|r| {
            let meta: Option<Value> = r.get("metadata");
            let collection = meta.as_ref().and_then(|m| m.get("collection_id")).and_then(Value::as_str).map(str::to_string);
            (r.get("id"), CategoryInfo { parent: r.get("parent_category_id"), collection })
        })
        .collect())
}

fn with_ancestors(id: &str, cats: &HashMap<String, CategoryInfo>) -> Vec<String> {
    let (mut out, mut seen) = (vec![], HashSet::new());
    let mut current = Some(id.to_string());
    while let Some(c) = current {
        if !seen.insert(c.clone()) {
            break;
        }
        out.push(c.clone());
        current = cats.get(&c).and_then(|x| x.parent.clone());
    }
    out
}

/// `vyprodejVia`.
fn vyprodej_via(product_id: &str, collection_id: Option<&str>, category_ids: &[String], c: &VyprodejConfig, cats: &HashMap<String, CategoryInfo>) -> Option<&'static str> {
    if c.product_ids.iter().any(|p| p == product_id) {
        return Some("product");
    }
    let chain: Vec<String> = category_ids.iter().flat_map(|id| with_ancestors(id, cats)).collect();
    if chain.iter().any(|id| c.category_ids.contains(id)) {
        return Some("category");
    }
    let mut cols: HashSet<String> = HashSet::new();
    if let Some(x) = collection_id.filter(|x| !x.is_empty()) {
        cols.insert(x.to_string());
    }
    for id in &chain {
        if let Some(x) = cats.get(id).and_then(|i| i.collection.clone()).filter(|x| !x.is_empty()) {
            cols.insert(x);
        }
    }
    if c.collection_ids.iter().any(|id| cols.contains(id)) {
        return Some("collection");
    }
    None
}

/// `vyprodejBlockReason(metadata)`.
pub fn vyprodej_block_reason(meta: Option<&Value>) -> Option<&'static str> {
    let yes = |k: &str| matches!(meta.and_then(|m| m.get(k)), Some(Value::Bool(true))) || matches!(meta.and_then(|m| m.get(k)), Some(Value::String(s)) if s == "true");
    if yes("gift_voucher") || yes("voucher_custom_amount") {
        return Some("Dárkový poukaz se nezlevňuje.");
    }
    if yes("clearance") {
        return Some("Poškozený kus má vlastní slevu.");
    }
    if yes("price_on_request") {
        return Some("U ceny po domluvě se výprodej nedělá.");
    }
    if yes("made_to_order") {
        return Some("Zakázka do výprodeje nepatří.");
    }
    if yes("is_bundle") {
        return Some("Balíček má cenu ze svých kusů — zlevněte kusy.");
    }
    None
}

async fn product_row(pool: &PgPool, id: &str) -> ApiResult<Option<(Option<String>, Option<Value>, Vec<String>)>> {
    let Some(r) = sqlx::query("select collection_id, metadata from product where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else {
        return Ok(None);
    };
    let cats: Vec<String> = sqlx::query_scalar(
        "select pc.product_category_id from product_category_product pc join product_category c on c.id = pc.product_category_id and c.deleted_at is null where pc.product_id = $1 order by pc.product_category_id",
    )
    .bind(id)
    .fetch_all(pool)
    .await?;
    Ok(Some((r.get("collection_id"), r.get("metadata"), cats)))
}

/// `GET /admin/workbench/products/:id/vyprodej`.
pub async fn product_vyprodej(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let all = load_vyprodeje(pool).await?;
    let member = |v: &&Vyprodej| v.config.members.iter().any(|m| m == &id);
    let found = all
        .iter()
        .filter(member)
        .find(|v| v.state == "running" || v.state == "scheduled")
        .or_else(|| all.iter().filter(member).find(|v| v.state == "off"));
    let product = product_row(pool, &id).await?;
    let vyprodej = match found {
        None => Value::Null,
        Some(v) => {
            let via = match &product {
                Some((col, _, cats)) => {
                    let cmap = category_map(pool).await?;
                    vyprodej_via(&id, col.as_deref(), cats, &v.config, &cmap)
                }
                None => None,
            };
            let c = &v.config;
            json!({
                "id": v.id,
                "title": v.title,
                "state": v.state,
                "status": v.status,
                "type": if c.stock { "stock" } else { "time" },
                "percent": jn(c.percent),
                "starts_at": v.starts_at,
                "ends_at": v.ends_at,
                "via": via,
                "single": c.collection_ids.is_empty() && c.category_ids.is_empty() && c.product_ids.len() == 1 && c.product_ids[0] == id,
            })
        }
    };
    let blocked = vyprodej_block_reason(product.as_ref().and_then(|p| p.1.as_ref()));
    Ok(Json(json!({ "vyprodej": vyprodej, "blocked": blocked })))
}

/// Prefix popisu slevy u výrobku (`PRODUCT_SALE_PREFIX`).
const SALE_PREFIX: &str = "shop:product-sale:";

/// `GET /admin/workbench/products/:id/sale` → `{ sale }` (první sleva výrobku, nebo `null`).
pub async fn product_sale(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query(
        "select id, description, status::text as status, starts_at, ends_at from price_list where deleted_at is null order by id limit 1000",
    )
    .fetch_all(&state.db)
    .await?;
    let now = Utc::now();
    for r in rows {
        let Some(desc) = r.get::<Option<String>, _>("description") else { continue };
        let Some(rest) = desc.strip_prefix(SALE_PREFIX) else { continue };
        let Some(split) = rest.rfind(':').filter(|i| *i > 0) else { continue };
        let pct = rest[split + 1..].trim();
        let percent: f64 = if pct.is_empty() { 0.0 } else { pct.parse().unwrap_or(f64::NAN) };
        if !percent.is_finite() || percent <= 0.0 || &rest[..split] != id {
            continue;
        }
        let status: String = r.get("status");
        let starts: Option<DateTime<Utc>> = r.get("starts_at");
        let ends: Option<DateTime<Utc>> = r.get("ends_at");
        return Ok(Json(json!({ "sale": {
            "price_list_id": r.get::<String, _>("id"),
            "product_id": id,
            "percent": jn(percent),
            "status": if status == "active" { "active" } else { "draft" },
            "starts_at": starts.map(iso),
            "ends_at": ends.map(iso),
            "state": state_name(sale_state(&status, starts, ends, now)),
        }})));
    }
    Ok(Json(json!({ "sale": null })))
}

// ── detail výrobku ─────────────────────────────────────────────────────────────

/// `date.setMonth(date.getMonth() - n)` v UTC (přetečení dne jako JS).
fn months_back(now: DateTime<Utc>, n: i32) -> DateTime<Utc> {
    let total = now.year() * 12 + now.month0() as i32 - n;
    let (y, m0) = (total.div_euclid(12), total.rem_euclid(12) as u32);
    let first = chrono::NaiveDate::from_ymd_opt(y, m0 + 1, 1).expect("platné datum");
    let date = first + chrono::Duration::days(i64::from(now.day()) - 1);
    date.and_time(now.time()).and_utc()
}

fn month_key(t: DateTime<Utc>) -> String {
    format!("{}-{:02}", t.year(), t.month())
}

/// `GET /admin/workbench/products/:id`.
pub async fn product_detail(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match product_detail_inner(&state, &id).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => (axum::http::StatusCode::NOT_FOUND, Json(json!({ "message": "Produkt nebyl nalezen." }))).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn product_detail_inner(state: &AppState, id: &str) -> ApiResult<Option<Value>> {
    let pool = &state.db;
    let Some(p) = sqlx::query("select id, title, handle, status::text as status, metadata from product where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(pool)
        .await?
    else {
        return Ok(None);
    };
    // Provedení a jejich ceny (`variants.prices` = ceny sady bez ceníků).
    let variants = sqlx::query(
        r#"select v.id, v.title, v.sku,
                  (select pr.amount from product_variant_price_set vps join price pr on pr.price_set_id = vps.price_set_id
                     and pr.deleted_at is null and pr.price_list_id is null and lower(pr.currency_code) = 'czk'
                    where vps.variant_id = v.id and vps.deleted_at is null order by pr.id limit 1) as czk
             from product_variant v where v.product_id = $1 and v.deleted_at is null"#,
    )
    .bind(id)
    .fetch_all(pool)
    .await?;
    let (low, out, ok, _) = inventory_alerts(pool).await?;
    let alerts: HashMap<String, Alert> = low.into_iter().chain(out).chain(ok).map(|a| (a.variant_id.clone(), a)).collect();
    let waiting: HashMap<String, i64> = sqlx::query("select variant_id, count(*) as n from restock_subscription where deleted_at is null group by variant_id")
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get::<Option<String>, _>("variant_id").unwrap_or_default(), r.get::<i64, _>("n")))
        .collect();
    let wishlist: HashMap<String, i64> = sqlx::query("select product_variant_id, count(*) as n from wishlist_item where deleted_at is null group by product_variant_id")
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get::<Option<String>, _>("product_variant_id").unwrap_or_default(), r.get::<i64, _>("n")))
        .collect();

    let vjson: Vec<Value> = variants
        .iter()
        .map(|v| {
            let vid: String = v.get("id");
            let czk: Option<rust_decimal::Decimal> = v.get("czk");
            let a = alerts.get(&vid);
            json!({
                "id": vid,
                "title": v.get::<Option<String>, _>("title"),
                "sku": v.get::<Option<String>, _>("sku"),
                "price_czk": czk.map(|d| jn(d.to_string().parse::<f64>().unwrap_or(0.0))),
                "available": a.map(|a| jn(a.available)),
                "reserved": a.map(|a| jn(a.reserved)),
                "stock_state": a.map(|a| a.state),
                "threshold": a.map(|a| a.threshold),
                "inventory_item_id": a.and_then(|a| a.inventory_item_id.clone()),
                "waiting_customers": waiting.get(&vid).copied().unwrap_or(0),
                "wishlist_count": wishlist.get(&vid).copied().unwrap_or(0),
            })
        })
        .collect();

    // Prodeje po měsících (posledních 6 včetně aktuálního).
    let now = Utc::now();
    let since = months_back(now, 6);
    let months: Vec<String> = (0..6).rev().map(|i| month_key(months_back(now, i))).collect();
    let mut sold: HashMap<String, f64> = months.iter().map(|m| (m.clone(), 0.0)).collect();
    let lines = sqlx::query(
        r#"select o.created_at, li.product_id, oi.quantity
             from (select id, created_at, version from "order" where deleted_at is null and created_at >= $1 order by id limit 1000) o
             join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where li.product_id = $2"#,
    )
    .bind(since)
    .bind(id)
    .fetch_all(pool)
    .await?;
    for l in &lines {
        let at: DateTime<Utc> = l.get("created_at");
        let key = month_key(at);
        if let Some(s) = sold.get_mut(&key) {
            let q: Option<rust_decimal::Decimal> = l.get("quantity");
            let q = q.map(|d| d.to_string().parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0);
            *s += if q > 0.0 { q } else { 0.0 };
        }
    }

    // Recenze (schválené, posledních 100 podle modulu).
    let reviews = sqlx::query("select title, content, rating, status, created_at from review where product_id = $1 and deleted_at is null order by id limit 100")
        .bind(id)
        .fetch_all(pool)
        .await?;
    let mut approved: Vec<&sqlx::postgres::PgRow> = reviews.iter().filter(|r| r.get::<Option<String>, _>("status").as_deref() == Some("schváleno")).collect();
    let rating = |r: &sqlx::postgres::PgRow| -> f64 {
        r.try_get::<Option<i32>, _>("rating").ok().flatten().map(f64::from).or_else(|| r.try_get::<Option<rust_decimal::Decimal>, _>("rating").ok().flatten().map(|d| d.to_string().parse().unwrap_or(0.0))).unwrap_or(0.0)
    };
    let average = if approved.is_empty() {
        Value::Null
    } else {
        let sum = approved.iter().fold(0.0, |a, r| a + rating(r));
        jn(((sum / approved.len() as f64) * 10.0 + 0.5).floor() / 10.0)
    };
    // `sort((a, b) => a.created_at < b.created_at ? 1 : -1)` — nejnovější první.
    approved.sort_by(|a, b| {
        let (x, y): (DateTime<Utc>, DateTime<Utc>) = (a.get("created_at"), b.get("created_at"));
        y.cmp(&x)
    });
    let latest: Vec<Value> = approved
        .iter()
        .take(3)
        .map(|r| {
            json!({
                "rating": r.try_get::<Option<i32>, _>("rating").ok().flatten().map(Value::from).unwrap_or_else(|| jn(rating(r))),
                "title": r.get::<Option<String>, _>("title"),
                "content": r.get::<Option<String>, _>("content"),
                "created_at": iso(r.get("created_at")),
            })
        })
        .collect();

    let profile = sqlx::query("select enabled, default_deposit_percentage, allow_full_prepayment from product_production_profile where product_id = $1 and deleted_at is null order by id limit 1")
        .bind(id)
        .fetch_optional(pool)
        .await?;
    let production = profile.map(|r| {
        let full: Option<bool> = r.get("allow_full_prepayment");
        json!({
            "enabled": r.get::<Option<bool>, _>("enabled"),
            "deposit_floor_percentage": r.try_get::<Option<i32>, _>("default_deposit_percentage").ok().flatten(),
            "allow_full_prepayment": full != Some(false),
        })
    });

    let bundles: Vec<Value> = sqlx::query(
        "select b.id, b.title from bundle b where b.deleted_at is null and exists (select 1 from bundledproduct_bundle_product_product l where l.bundle_id = b.id and l.product_id = $1 and l.deleted_at is null) order by b.id",
    )
    .bind(id)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| json!({ "id": r.get::<String, _>("id"), "title": r.get::<Option<String>, _>("title") }))
    .collect();
    let selections: Vec<Value> = sqlx::query(
        "select s.id, s.title, s.publication_status from seasonal_selection s where s.deleted_at is null and exists (select 1 from seasonal_selection_item i where i.selection_id = s.id and i.product_id = $1 and i.deleted_at is null) order by s.id",
    )
    .bind(id)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| json!({ "id": r.get::<String, _>("id"), "title": r.get::<Option<String>, _>("title"), "status": r.get::<Option<String>, _>("publication_status") }))
    .collect();

    let status: Option<String> = p.get("status");
    let handle: Option<String> = p.get("handle");
    let meta: Option<Value> = p.get("metadata");
    let store_url = if status.as_deref() == Some("published") { json!(product_link(&state.cfg, handle.as_deref())) } else { Value::Null };
    let review_count = approved.len();
    Ok(Some(json!({
        "id": p.get::<String, _>("id"),
        "title": p.get::<Option<String>, _>("title"),
        "status": status,
        "store_url": store_url,
        "price_on_request": meta.as_ref().and_then(|m| m.get("price_on_request")) == Some(&Value::Bool(true)),
        "variants": vjson,
        "sales_by_month": months.iter().map(|m| json!({ "month": m, "sold": jn(sold.get(m).copied().unwrap_or(0.0)) })).collect::<Vec<_>>(),
        "reviews": { "count": review_count, "average": average, "latest": latest },
        "production": production,
        "memberships": { "bundles": bundles, "seasonal_selections": selections },
    })))
}

// ── seznam výprodejů ───────────────────────────────────────────────────────────

async fn members_preview(pool: &PgPool, ids: &[String]) -> ApiResult<Vec<Value>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    Ok(sqlx::query("select id, title, thumbnail from product where id = any($1) and deleted_at is null order by id")
        .bind(ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| json!({ "id": r.get::<String, _>("id"), "title": r.get::<Option<String>, _>("title"), "thumbnail": r.get::<Option<String>, _>("thumbnail") }))
        .collect())
}

/// `GET /admin/workbench/vyprodeje`.
pub async fn vyprodeje(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let list = load_vyprodeje(pool).await?;
    if list.is_empty() {
        return Ok(Json(json!({ "vyprodeje": [], "orders_scanned": 0 })));
    }
    let collections: HashMap<String, Option<String>> = sqlx::query("select id, title from product_collection where deleted_at is null order by id limit 500")
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get("id"), r.get("title")))
        .collect();
    let categories: HashMap<String, Option<String>> = sqlx::query("select id, name from product_category where deleted_at is null order by id limit 1000")
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get("id"), r.get("name")))
        .collect();

    // Statistiky: objednávky od začátku nejstaršího výprodeje (nejvýš 2000, nejnovější).
    let start_of = |v: &Vyprodej| v.starts_at.clone().or_else(|| v.created_at.clone()).unwrap_or_else(|| "1970-01-01T00:00:00.000Z".into());
    let since = list.iter().map(start_of).min().unwrap_or_default();
    let since_t = DateTime::parse_from_rfc3339(&since).map(|t| t.with_timezone(&Utc)).unwrap_or_default();
    let orders = sqlx::query(r#"select id, created_at, status::text as status, version from "order" where deleted_at is null and created_at >= $1 order by created_at desc limit 2000"#)
        .bind(since_t)
        .fetch_all(pool)
        .await?;
    let order_ids: Vec<String> = orders.iter().map(|r| r.get("id")).collect();
    let lines = sqlx::query(
        r#"select oi.order_id, li.product_id, li.title, li.product_title, li.unit_price, li.compare_at_unit_price, oi.quantity
             from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where oi.order_id = any($1) and oi.deleted_at is null order by oi.order_id, li.created_at, li.id"#,
    )
    .bind(&order_ids)
    .fetch_all(pool)
    .await?;
    let num = |r: &sqlx::postgres::PgRow, c: &str| r.get::<Option<rust_decimal::Decimal>, _>(c).map(|d| d.to_string().parse::<f64>().unwrap_or(0.0)).unwrap_or(0.0);
    let mut lines_by_order: HashMap<String, Vec<&sqlx::postgres::PgRow>> = HashMap::new();
    for l in &lines {
        lines_by_order.entry(l.get("order_id")).or_default().push(l);
    }
    let now = Utc::now();
    let mut rows: Vec<(u8, String, Value)> = Vec::new();
    for v in &list {
        let c = &v.config;
        let mut window: Vec<String> = c.ever.clone().unwrap_or_default();
        for x in c.members.iter().chain(c.product_ids.iter()) {
            if !window.contains(x) {
                window.push(x.clone());
            }
        }
        let start = DateTime::parse_from_rfc3339(&start_of(v)).map(|t| t.with_timezone(&Utc)).unwrap_or_default();
        let end = v.ends_at.as_deref().and_then(|e| DateTime::parse_from_rfc3339(e).ok()).map(|t| t.with_timezone(&Utc)).unwrap_or(now);
        let (mut ids, mut units, mut revenue, mut saved) = (HashSet::new(), 0.0, 0.0, 0.0);
        let mut by_product: Vec<(String, String, f64)> = Vec::new();
        for o in &orders {
            if o.get::<Option<String>, _>("status").as_deref() == Some("canceled") {
                continue;
            }
            let at: DateTime<Utc> = o.get("created_at");
            if at < start || at > end {
                continue;
            }
            let oid: String = o.get("id");
            for l in lines_by_order.get(&oid).map(Vec::as_slice).unwrap_or(&[]) {
                let Some(pid) = l.get::<Option<String>, _>("product_id").filter(|p| window.contains(p)) else { continue };
                let unit = num(l, "unit_price");
                let compare = num(l, "compare_at_unit_price");
                if !(compare > unit) {
                    continue;
                }
                let q = num(l, "quantity");
                let q = if q == 0.0 { 1.0 } else { q };
                ids.insert(oid.clone());
                units += q;
                revenue += unit * q;
                saved += (compare - unit) * q;
                match by_product.iter_mut().find(|e| e.0 == pid) {
                    Some(e) => e.2 += q,
                    None => {
                        let title = [l.get::<Option<String>, _>("product_title"), l.get::<Option<String>, _>("title")]
                            .into_iter()
                            .flatten()
                            .find(|t| !t.is_empty())
                            .unwrap_or_else(|| pid.clone());
                        by_product.push((pid.clone(), title, q));
                    }
                }
            }
        }
        by_product.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal).then_with(|| cs_compare(&a.1, &b.1)));
        let stats = json!({
            "orders": ids.len(),
            "units": jn(units),
            "revenue": jn(round2(revenue)),
            "saved": jn(round2(saved)),
            "top": by_product.iter().take(5).map(|(p, t, u)| json!({ "product_id": p, "title": t, "units": jn(*u) })).collect::<Vec<_>>(),
        });
        let first6: Vec<String> = c.members.iter().take(6).cloned().collect();
        let row = json!({
            "id": v.id,
            "title": v.title,
            "status": v.status,
            "state": v.state,
            "type": if c.stock { "stock" } else { "time" },
            "percent": jn(c.percent),
            "starts_at": v.starts_at,
            "ends_at": v.ends_at,
            "created_at": v.created_at,
            "collections": c.collection_ids.iter().map(|id| json!({ "id": id, "title": collections.get(id).cloned().flatten().map(Value::String).unwrap_or(json!("?")) })).collect::<Vec<_>>(),
            "categories": c.category_ids.iter().map(|id| json!({ "id": id, "name": categories.get(id).cloned().flatten().map(Value::String).unwrap_or(json!("?")) })).collect::<Vec<_>>(),
            "products": members_preview(pool, &c.product_ids).await?,
            "excluded_count": c.excluded_product_ids.len(),
            "members_count": c.members.len(),
            "members": members_preview(pool, &first6).await?,
            "stats": stats,
        });
        let rank = match v.state {
            "running" => 0,
            "scheduled" => 1,
            "off" => 2,
            _ => 3,
        };
        rows.push((rank, v.created_at.clone().unwrap_or_else(|| "null".into()), row));
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
    Ok(Json(json!({ "vyprodeje": rows.into_iter().map(|r| r.2).collect::<Vec<_>>(), "orders_scanned": orders.len() })))
}

/// `GET /admin/workbench/materials` — materiály výrobků (bez prázdných, bez opakování),
/// seřazené česky — našeptávač pole Materiál.
pub async fn materials(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let rows: Vec<Option<String>> = sqlx::query_scalar("select material from product where deleted_at is null limit 2000").fetch_all(&state.db).await?;
    let mut out: Vec<String> = Vec::new();
    for m in rows.into_iter().flatten() {
        let t = m.trim().to_string();
        if !t.is_empty() && !out.contains(&t) {
            out.push(t);
        }
    }
    // `localeCompare(…, "cs")`: interpunkce před písmeny, jinak česká abeceda.
    let punct = |v: &str| v.chars().next().is_some_and(|c| !c.is_alphanumeric());
    out.sort_by(|a, b| punct(b).cmp(&punct(a)).then_with(|| cs_compare(a, b)));
    Ok(Json(json!({ "materials": out })))
}

/// `positiveInt` z `lib/voucher.ts` (celé kladné číslo, i z textu).
fn positive_int(v: Option<&Value>) -> Option<i64> {
    let f = match v {
        Some(Value::Number(n)) => n.as_f64()?,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() { 0.0 } else { t.parse::<f64>().ok()? }
        }
        None | Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        _ => return None,
    };
    (f.fract() == 0.0 && f > 0.0 && f < 9.0e15).then_some(f as i64)
}

/// `voucherConfig(metadata)`.
pub fn voucher_config(meta: Option<&Value>) -> Value {
    let g = |k: &str| meta.and_then(|m| m.get(k));
    let min = positive_int(g("voucher_min")).unwrap_or(100);
    let max_raw = positive_int(g("voucher_max")).unwrap_or(10_000);
    let max = if max_raw >= min { max_raw } else { min.max(10_000) };
    let step = positive_int(g("voucher_step")).unwrap_or(100);
    let currency = g("voucher_currency")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|c| c.len() == 3 && c.chars().all(|x| x.is_ascii_alphabetic()))
        .map(str::to_lowercase)
        .unwrap_or_else(|| "czk".into());
    json!({ "min": min, "max": max, "step": step, "currency": currency })
}

/// `GET /admin/gift-vouchers/limits` — meze poukazu s vlastní částkou (první takový výrobek).
pub async fn voucher_limits(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("select id, title, metadata from product where deleted_at is null order by id limit 1000").fetch_all(&state.db).await?;
    let found = rows.iter().find(|r| {
        let m: Option<Value> = r.get("metadata");
        matches!(m.as_ref().and_then(|m| m.get("voucher_custom_amount")), Some(Value::Bool(true))) || matches!(m.as_ref().and_then(|m| m.get("voucher_custom_amount")), Some(Value::String(s)) if s == "true")
    });
    Ok(Json(match found {
        None => json!({ "product": null, "limits": { "min": 100, "max": 10000, "step": 100, "currency": "czk" } }),
        Some(r) => {
            let m: Option<Value> = r.get("metadata");
            json!({ "product": { "id": r.get::<String, _>("id"), "title": r.get::<Option<String>, _>("title") }, "limits": voucher_config(m.as_ref()) })
        }
    }))
}

/// `GET /admin/made-to-order/products` — zakázkové profily výrobků (nejnovější první)
/// a k nim výrobek (`id, title, handle, thumbnail, status, variants.*`).
pub async fn mto_products(State(state): State<Arc<AppState>>, req: axum::extract::Request) -> axum::response::Response {
    let raw = crate::store::catalog::query_pairs(&req);
    let (limit, offset) = (super::operations::pos_int(&raw, "limit", 50), super::operations::pos_int(&raw, "offset", 0));
    match mto_products_inner(&state, limit.min(100), offset).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn mto_products_inner(state: &AppState, limit: i64, offset: i64) -> ApiResult<Value> {
    let pool = &state.db;
    let profiles: Vec<serde_json::Map<String, Value>> = sqlx::query(&format!(
        "select * from product_production_profile where deleted_at is null order by created_at desc limit {limit} offset {offset}"
    ))
    .fetch_all(pool)
    .await?
    .iter()
    .map(crate::db::row_json)
    .collect();
    let count: i64 = sqlx::query_scalar("select count(*) from product_production_profile where deleted_at is null").fetch_one(pool).await?;
    let sel = crate::fields::parse(Some("id,title,handle,thumbnail,status,variants.*"), &[]);
    let ent = super::graph::entity("product");
    let mut out = Vec::with_capacity(profiles.len());
    for mut p in profiles {
        let pid = p.get("product_id").and_then(Value::as_str).unwrap_or_default().to_string();
        let product = if pid.is_empty() { None } else { super::retrieve_sel(state, ent, &pid, &sel, false).await? };
        p.insert("product".into(), product.unwrap_or(Value::Null));
        out.push(Value::Object(p));
    }
    Ok(json!({ "products": out, "count": count, "limit": limit, "offset": offset }))
}
