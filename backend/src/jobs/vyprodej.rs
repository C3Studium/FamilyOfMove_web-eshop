//! `sync-vyprodeje` (*/15 * * * *) — srovná výprodeje s katalogem
//! (`backend/src/jobs/sync-vyprodeje.ts`, `lib/vyprodej.ts`, `lib/vyprodej-config.ts`).
//!
//! Výprodej = akční ceník Medusy s nastavením v popisu `shop:vyprodej:{json}`.
//! Pro každý zapnutý a neskončený výprodej (od nejstaršího) spočítá, kdo do
//! něj patří (rozsah kolekce / kategorie / výrobky, u „do vyprodání zásob“ jen
//! provedení skladem; výrobek bere dřív založený výprodej), a když se ceny
//! změnily, přepíše ceny ceníku a popis (`batchPriceListPricesWorkflow`,
//! `updatePriceListsWorkflow`). Běžící výprodej vypne vlastní slevu výrobku,
//! pak se srovnají slevové kódy dotčených výrobků a obchod se obnoví.

use std::collections::{HashMap, HashSet};

use anyhow::{bail, Result};
use chrono::{DateTime, Utc};
use serde_json::{json, Map, Value};
use sqlx::Row;

use super::{
    discountable::{self, sale_state, SaleState},
    products,
};
use crate::{ids, provoz::Ctx};

pub const VYPRODEJ_PREFIX: &str = "shop:vyprodej:";

/// `VyprodejConfig` — `raw` drží klíče v pořadí, jak je zapíše `JSON.stringify`.
#[derive(Clone, Debug, Default)]
pub struct Config {
    pub stock: bool,
    pub percent: f64,
    pub collection_ids: Vec<String>,
    pub category_ids: Vec<String>,
    pub product_ids: Vec<String>,
    pub excluded_product_ids: Vec<String>,
    pub members: Vec<String>,
    pub sig: Option<String>,
    pub ever: Option<Vec<String>>,
}

fn strings(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}

/// `parseVyprodej(description)`.
pub fn parse_vyprodej(description: Option<&str>) -> Option<Config> {
    let raw: Value = serde_json::from_str(description?.strip_prefix(VYPRODEJ_PREFIX)?).ok()?;
    let o = raw.as_object()?;
    let percent = crate::provoz::customer_email::to_number(o.get("percent"));
    // `Number(x)`: chybějící/null/nečíselné → NaN nebo 0 → neplatné.
    let valid = matches!(o.get("percent"), Some(Value::Number(_)))
        || matches!(o.get("percent"), Some(Value::String(s)) if s.trim().parse::<f64>().is_ok());
    if !valid || !percent.is_finite() || percent <= 0.0 {
        return None;
    }
    Some(Config {
        stock: o.get("type").and_then(Value::as_str) == Some("stock"),
        percent,
        collection_ids: strings(o.get("collection_ids")),
        category_ids: strings(o.get("category_ids")),
        product_ids: strings(o.get("product_ids")),
        excluded_product_ids: strings(o.get("excluded_product_ids")),
        members: strings(o.get("members")),
        sig: o.get("sig").and_then(Value::as_str).map(String::from),
        ever: o.get("ever").filter(|v| v.is_array()).map(|v| strings(Some(v))),
    })
}

/// `vyprodejDescription({...config, members, sig, ever})` — pořadí klíčů jako JS spread.
fn description(c: &Config, members: &[String], sig: &str, ever: &[String]) -> String {
    let mut m = Map::new();
    m.insert("type".into(), json!(if c.stock { "stock" } else { "time" }));
    m.insert("percent".into(), crate::db::num_json(c.percent));
    m.insert("collection_ids".into(), json!(c.collection_ids));
    m.insert("category_ids".into(), json!(c.category_ids));
    m.insert("product_ids".into(), json!(c.product_ids));
    m.insert("excluded_product_ids".into(), json!(c.excluded_product_ids));
    m.insert("members".into(), json!(members));
    // Spread: existující klíče zůstávají na místě, nové se přidají na konec.
    if c.ever.is_some() && c.sig.is_none() {
        m.insert("ever".into(), json!(ever));
        m.insert("sig".into(), json!(sig));
    } else {
        m.insert("sig".into(), json!(sig));
        m.insert("ever".into(), json!(ever));
    }
    format!("{VYPRODEJ_PREFIX}{}", Value::Object(m))
}

/// `vyprodejBlockReason` — do výprodeje nikdy.
fn blocked(meta: Option<&Value>) -> bool {
    let yes = |k: &str| matches!(meta.and_then(|m| m.get(k)), Some(Value::Bool(true))) || matches!(meta.and_then(|m| m.get(k)), Some(Value::String(s)) if s == "true");
    ["gift_voucher", "voucher_custom_amount", "clearance", "price_on_request", "made_to_order", "is_bundle"].iter().any(|k| yes(k))
}

struct Category {
    parent: Option<String>,
    collection: Option<String>,
}

struct Variant {
    id: String,
    manage_inventory: bool,
    /// Základní ceny (bez ceníku, bez pravidel): (měna, částka).
    base: Vec<(String, f64)>,
}

struct Product {
    id: String,
    status: String,
    collection_id: Option<String>,
    category_ids: Vec<String>,
    metadata: Option<Value>,
    variants: Vec<Variant>,
}

fn with_ancestors(id: &str, cats: &HashMap<String, Category>) -> Vec<String> {
    let (mut out, mut seen) = (vec![], HashSet::new());
    let mut current = Some(id.to_string());
    while let Some(c) = current {
        if !seen.insert(c.clone()) {
            break;
        }
        out.push(c.clone());
        current = cats.get(&c).and_then(|x| x.parent.clone()).filter(|p| !p.is_empty());
    }
    out
}

/// `vyprodejVia(...) != null`.
fn in_scope(p: &Product, c: &Config, cats: &HashMap<String, Category>) -> bool {
    if c.product_ids.contains(&p.id) {
        return true;
    }
    let chain: Vec<String> = p.category_ids.iter().flat_map(|id| with_ancestors(id, cats)).collect();
    if chain.iter().any(|id| c.category_ids.contains(id)) {
        return true;
    }
    let mut collections: HashSet<String> = HashSet::new();
    if let Some(col) = p.collection_id.clone().filter(|c| !c.is_empty()) {
        collections.insert(col);
    }
    for id in &chain {
        if let Some(col) = cats.get(id).and_then(|x| x.collection.clone()).filter(|c| !c.is_empty()) {
            collections.insert(col);
        }
    }
    c.collection_ids.iter().any(|id| collections.contains(id))
}

/// JS `Math.round`.
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// `salePrices(variants, percent)` → (varianta, měna, částka).
fn sale_prices(variants: &[&Variant], percent: f64) -> Vec<(String, String, f64)> {
    variants
        .iter()
        .flat_map(|v| {
            v.base.iter().filter(|(_, a)| *a > 0.0).map(move |(cur, amount)| {
                let value = amount * (100.0 - percent) / 100.0;
                let rounded = if cur == "czk" { js_round(value) } else { js_round(value * 100.0) / 100.0 };
                (v.id.clone(), cur.clone(), rounded.max(1.0))
            })
        })
        .collect()
}

/// JS `String(number)` pro částky.
fn js_num(v: f64) -> String {
    match crate::db::num_json(v) {
        Value::Number(n) => n.to_string(),
        _ => "NaN".into(),
    }
}

struct Vyprodej {
    id: String,
    title: String,
    state: SaleState,
    config: Config,
}

async fn load_vyprodeje(ctx: &Ctx) -> Result<Vec<Vyprodej>> {
    let now = ctx.now();
    let rows = sqlx::query(
        "select id, title, description, status, starts_at, ends_at, created_at from price_list
          where deleted_at is null order by created_at, id limit 1000",
    )
    .fetch_all(&ctx.db)
    .await?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let config = parse_vyprodej(r.get::<Option<String>, _>("description").as_deref())?;
            Some(Vyprodej {
                id: r.get("id"),
                title: r.get("title"),
                state: sale_state(&r.get::<String, _>("status"), r.get("starts_at"), r.get("ends_at"), now),
                config,
            })
        })
        .collect())
}

/// Dostupné kusy podle provedení jako `getInventoryAlerts` (jen sledovaný sklad,
/// mimo zakázkovou výrobu, provedení se skladovou položkou).
async fn available_by_variant(ctx: &Ctx) -> Result<HashMap<String, f64>> {
    // `getMerchantSettings` bez obchodu vyhodí — stejně jako v TS.
    crate::provoz::settings::load(&ctx.db).await?;
    let rows = sqlx::query(
        r#"with excluded as (
             select pv.id from product_variant pv join product_production_profile pp on pp.product_id = pv.product_id
              where pp.enabled and pp.deleted_at is null and pv.deleted_at is null
             union select vp.variant_id from variant_production_profile vp where vp.deleted_at is null and vp.variant_id is not null)
           select pv.id,
                  (select coalesce(sum(l.stocked_quantity - l.reserved_quantity), 0)::float8 from inventory_level l
                    where l.inventory_item_id = (select ii.id from product_variant_inventory_item pvi
                                                   join inventory_item ii on ii.id = pvi.inventory_item_id and ii.deleted_at is null
                                                  where pvi.variant_id = pv.id and pvi.deleted_at is null order by pvi.created_at, pvi.id limit 1)
                      and l.deleted_at is null) as available,
                  exists (select 1 from product_variant_inventory_item pvi join inventory_item ii on ii.id = pvi.inventory_item_id and ii.deleted_at is null
                           where pvi.variant_id = pv.id and pvi.deleted_at is null) as has_item
             from product_variant pv
            where pv.deleted_at is null and pv.manage_inventory and pv.id not in (select id from excluded)"#,
    )
    .fetch_all(&ctx.db)
    .await?;
    Ok(rows.iter().filter(|r| r.get::<bool, _>("has_item")).map(|r| (r.get("id"), r.get("available"))).collect())
}

async fn load_catalog(ctx: &Ctx) -> Result<(Vec<Product>, HashMap<String, Category>)> {
    let prows = sqlx::query(
        "select id, status::text as status, collection_id, metadata from product where deleted_at is null order by id limit 5000",
    )
    .fetch_all(&ctx.db)
    .await?;
    let ids: Vec<String> = prows.iter().map(|r| r.get("id")).collect();
    let cat_links = sqlx::query(
        "select x.product_id, x.product_category_id from product_category_product x
           join product_category c on c.id = x.product_category_id and c.deleted_at is null
          where x.product_id = any($1)",
    )
    .bind(&ids)
    .fetch_all(&ctx.db)
    .await?;
    let mut cats_of: HashMap<String, Vec<String>> = HashMap::new();
    for r in &cat_links {
        cats_of.entry(r.get("product_id")).or_default().push(r.get("product_category_id"));
    }
    let vrows = sqlx::query(
        "select id, product_id, manage_inventory from product_variant where product_id = any($1) and deleted_at is null order by variant_rank, id",
    )
    .bind(&ids)
    .fetch_all(&ctx.db)
    .await?;
    let vids: Vec<String> = vrows.iter().map(|r| r.get("id")).collect();
    let price_rows = sqlx::query(
        "select l.variant_id, p.currency_code, p.amount::float8 as amount from product_variant_price_set l
           join price_set s on s.id = l.price_set_id and s.deleted_at is null
           join price p on p.price_set_id = s.id and p.deleted_at is null
          where l.variant_id = any($1) and l.deleted_at is null and p.price_list_id is null and coalesce(p.rules_count, 0) = 0",
    )
    .bind(&vids)
    .fetch_all(&ctx.db)
    .await?;
    let mut base: HashMap<String, Vec<(String, f64)>> = HashMap::new();
    for r in &price_rows {
        base.entry(r.get("variant_id")).or_default().push((r.get::<String, _>("currency_code").to_lowercase(), r.get("amount")));
    }
    let mut variants_of: HashMap<String, Vec<Variant>> = HashMap::new();
    for r in &vrows {
        let id: String = r.get("id");
        variants_of.entry(r.get("product_id")).or_default().push(Variant {
            base: base.remove(&id).unwrap_or_default(),
            id,
            manage_inventory: r.get("manage_inventory"),
        });
    }
    let products = prows
        .iter()
        .map(|r| {
            let id: String = r.get("id");
            Product {
                status: r.get("status"),
                collection_id: r.get("collection_id"),
                category_ids: cats_of.remove(&id).unwrap_or_default(),
                metadata: r.get("metadata"),
                variants: variants_of.remove(&id).unwrap_or_default(),
                id,
            }
        })
        .collect();
    let crows = sqlx::query("select id, parent_category_id, metadata from product_category where deleted_at is null limit 1000")
        .fetch_all(&ctx.db)
        .await?;
    let cats = crows
        .iter()
        .map(|r| {
            let meta: Option<Value> = r.get("metadata");
            let collection = meta.as_ref().and_then(|m| m.get("collection_id")).and_then(Value::as_str).map(String::from);
            (r.get::<String, _>("id"), Category { parent: r.get("parent_category_id"), collection })
        })
        .collect();
    Ok((products, cats))
}

/// `batchPriceListPricesWorkflow({create, delete})`.
async fn replace_list_prices(ctx: &Ctx, list_id: &str, prices: &[(String, String, f64)]) -> Result<()> {
    let variant_ids: Vec<String> = prices.iter().map(|p| p.0.clone()).collect();
    let links: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
        "select variant_id, price_set_id from product_variant_price_set where variant_id = any($1) and deleted_at is null",
    )
    .bind(&variant_ids)
    .fetch_all(&ctx.db)
    .await?
    .into_iter()
    .collect();
    let without: Vec<&String> = variant_ids.iter().filter(|v| !links.contains_key(*v)).collect();
    if !without.is_empty() {
        bail!("No price set exist for variants: {}", without.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", "));
    }
    let mut tx = ctx.db.begin().await?;
    sqlx::query("update price set deleted_at = now(), updated_at = now() where price_list_id = $1 and deleted_at is null")
        .bind(list_id)
        .execute(&mut *tx)
        .await?;
    for (variant, currency, amount) in prices {
        sqlx::query(
            "insert into price (id, price_set_id, price_list_id, currency_code, amount, raw_amount, rules_count)
             values ($1, $2, $3, $4, $5::numeric, $6, 0)",
        )
        .bind(ids::entity_id("price"))
        .bind(&links[variant])
        .bind(list_id)
        .bind(currency)
        .bind(js_num(*amount))
        .bind(json!({"value": js_num(*amount), "precision": 20}))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// `syncVyprodeje` — srovnání všech výprodejů.
pub async fn run(ctx: &Ctx) -> Result<()> {
    let vyprodeje = load_vyprodeje(ctx).await?;
    if vyprodeje.is_empty() {
        return Ok(());
    }
    let (catalog, cats) = load_catalog(ctx).await?;
    let available = available_by_variant(ctx).await?;
    let variants_by_id: HashMap<&str, &Variant> =
        catalog.iter().flat_map(|p| p.variants.iter().map(|v| (v.id.as_str(), v))).collect();
    let mut taken: HashSet<String> = HashSet::new();
    let mut touched: Vec<String> = vec![];
    let mut owned: HashSet<String> = HashSet::new();
    let mut changed = false;
    let now: DateTime<Utc> = ctx.now();

    for v in &vyprodeje {
        if matches!(v.state, SaleState::Off | SaleState::Ended) {
            continue;
        }
        // `resolveVyprodejMembers`
        let (mut product_ids, mut variant_ids): (Vec<String>, Vec<String>) = (vec![], vec![]);
        for p in &catalog {
            if p.status != "published" || v.config.excluded_product_ids.contains(&p.id) || !in_scope(p, &v.config, &cats) {
                continue;
            }
            if blocked(p.metadata.as_ref()) || taken.contains(&p.id) {
                continue;
            }
            let vs: Vec<&Variant> = if v.config.stock {
                p.variants.iter().filter(|x| x.manage_inventory && available.get(&x.id).copied().unwrap_or(0.0) > 0.0).collect()
            } else {
                p.variants.iter().collect()
            };
            if vs.is_empty() {
                continue;
            }
            product_ids.push(p.id.clone());
            variant_ids.extend(vs.iter().map(|x| x.id.clone()));
        }
        for id in &product_ids {
            taken.insert(id.clone());
            if v.state == SaleState::Running {
                owned.insert(id.clone());
            }
        }
        let resolved: Vec<&Variant> = variant_ids.iter().filter_map(|id| variants_by_id.get(id.as_str()).copied()).collect();
        let prices = sale_prices(&resolved, v.config.percent);
        let mut sig_parts: Vec<String> = prices.iter().map(|(vid, cur, a)| format!("{vid}:{cur}:{}", js_num(*a))).collect();
        sig_parts.sort();
        let sig = Value::from(sig_parts).to_string();
        let sold_out = v.config.stock && v.state == SaleState::Running && !v.config.members.is_empty() && product_ids.is_empty();
        if v.config.sig.as_deref() == Some(sig.as_str()) && !sold_out {
            continue;
        }
        changed = true;
        touched.extend(v.config.members.iter().cloned());
        touched.extend(product_ids.iter().cloned());

        replace_list_prices(ctx, &v.id, &prices).await?;
        let mut ever: Vec<String> = vec![];
        for id in v.config.ever.iter().flatten().chain(v.config.members.iter()).chain(product_ids.iter()) {
            if !ever.contains(id) {
                ever.push(id.clone());
            }
        }
        let desc = description(&v.config, &product_ids, &sig, &ever);
        sqlx::query(
            "update price_list set description = $2, ends_at = case when $3::boolean then $4 else ends_at end, updated_at = now()
              where id = $1 and deleted_at is null",
        )
        .bind(&v.id)
        .bind(&desc)
        .bind(sold_out)
        .bind(now)
        .execute(&ctx.db)
        .await?;
        if sold_out {
            tracing::info!("[výprodej] „{}\" — všechno prodané, výprodej skončil.", v.title);
        }
    }

    // Výprodej ruší vlastní slevu výrobku (`setProductSaleEnabled(…, false)`
    // vypne PRVNÍ ceník slevy toho výrobku — jako TS).
    let sales = sqlx::query("select id, description, status from price_list where deleted_at is null order by created_at, id limit 1000")
        .fetch_all(&ctx.db)
        .await?;
    let sale_lists: Vec<(String, String, String)> = sales
        .iter()
        .filter_map(|r| {
            let (p, _) = discountable::parse_sale_description(r.get::<Option<String>, _>("description").as_deref())?;
            Some((r.get::<String, _>("id"), p, r.get::<String, _>("status")))
        })
        .collect();
    for (_, product, status) in &sale_lists {
        if owned.contains(product) && status == "active" {
            if let Some((first, _, _)) = sale_lists.iter().find(|(_, p, _)| p == product) {
                let _ = sqlx::query("update price_list set status = 'draft', updated_at = now() where id = $1 and deleted_at is null")
                    .bind(first)
                    .execute(&ctx.db)
                    .await;
            }
            touched.push(product.clone());
            changed = true;
        }
    }

    if !touched.is_empty() {
        touched.sort();
        touched.dedup();
        let r: Result<()> = async {
            let list = discountable::products_for_rule(ctx, Some(&touched), 0, 0).await?;
            let membership = discountable::load_sale_membership(ctx).await;
            discountable::apply_rule(ctx, &list, &membership).await?;
            Ok(())
        }
        .await;
        if let Err(e) = r {
            tracing::warn!("[výprodej] Slevové kódy se nepodařilo srovnat: {e}");
        }
    }
    if changed {
        products::revalidate_storefront(ctx, "vyprodej.synced").await;
    }
    Ok(())
}

/// Vstup náhledu výprodeje (`previewVyprodej`).
pub struct PreviewInput {
    pub stock: bool,
    pub collection_ids: Vec<String>,
    pub category_ids: Vec<String>,
    pub product_ids: Vec<String>,
    pub ignore_id: Option<String>,
}

/// `previewVyprodej` — kolik výrobků by výprodej vzal (bez zápisu): `resolveVyprodejMembers`
/// nad celým katalogem, výrobky běžících a naplánovaných výprodejů (mimo `ignore_id`) jsou
/// zabrané; prvních 8 s názvem a náhledem, počty přeskočených.
pub async fn preview(ctx: &Ctx, input: &PreviewInput) -> Result<Value> {
    let vyprodeje = load_vyprodeje(ctx).await?;
    let (catalog, cats) = load_catalog(ctx).await?;
    let available = available_by_variant(ctx).await?;
    let taken: HashSet<String> = vyprodeje
        .iter()
        .filter(|v| matches!(v.state, SaleState::Running | SaleState::Scheduled) && Some(&v.id) != input.ignore_id.as_ref())
        .flat_map(|v| v.config.members.iter().cloned())
        .collect();
    let config = Config {
        stock: input.stock,
        percent: 1.0,
        collection_ids: input.collection_ids.clone(),
        category_ids: input.category_ids.clone(),
        product_ids: input.product_ids.clone(),
        ..Default::default()
    };
    let (mut ids, mut nelze, mut jiny, mut vyprodano) = (Vec::<String>::new(), 0, 0, 0);
    for p in &catalog {
        if p.status != "published" || !in_scope(p, &config, &cats) {
            continue;
        }
        if blocked(p.metadata.as_ref()) {
            nelze += 1;
            continue;
        }
        if taken.contains(&p.id) {
            jiny += 1;
            continue;
        }
        let any = if config.stock {
            p.variants.iter().any(|x| x.manage_inventory && available.get(&x.id).copied().unwrap_or(0.0) > 0.0)
        } else {
            !p.variants.is_empty()
        };
        if !any {
            vyprodano += 1;
            continue;
        }
        ids.push(p.id.clone());
    }
    let first: Vec<String> = ids.iter().take(8).cloned().collect();
    let rows = sqlx::query("select id, title, thumbnail from product where id = any($1) and deleted_at is null").bind(&first).fetch_all(&ctx.db).await?;
    let by_id: HashMap<String, (Option<String>, Option<String>)> = rows.iter().map(|r| (r.get("id"), (r.get("title"), r.get("thumbnail")))).collect();
    let products: Vec<Value> = first
        .iter()
        .map(|id| {
            let (title, thumb) = by_id.get(id).cloned().unwrap_or((None, None));
            json!({ "id": id, "title": title.unwrap_or_else(|| id.clone()), "thumbnail": thumb })
        })
        .collect();
    Ok(json!({ "count": ids.len(), "products": products, "skipped": { "nelze": nelze, "jinyVyprodej": jiny, "vyprodano": vyprodano } }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_roundtrip_keeps_js_key_order() {
        let c = parse_vyprodej(Some(r#"shop:vyprodej:{"type":"stock","percent":20,"collection_ids":[],"category_ids":["c"],"product_ids":[],"excluded_product_ids":[],"members":["a"]}"#)).unwrap();
        assert!(c.stock);
        let d = description(&c, &["b".into()], "[]", &["a".into(), "b".into()]);
        assert_eq!(
            d,
            r#"shop:vyprodej:{"type":"stock","percent":20,"collection_ids":[],"category_ids":["c"],"product_ids":[],"excluded_product_ids":[],"members":["b"],"sig":"[]","ever":["a","b"]}"#
        );
        assert!(parse_vyprodej(Some(r#"shop:vyprodej:{"percent":0}"#)).is_none());
        assert!(parse_vyprodej(Some("shop:vyprodej:{")).is_none());
    }

    #[test]
    fn prices_round_like_js() {
        let v = Variant { id: "v".into(), manage_inventory: true, base: vec![("czk".into(), 645.0), ("eur".into(), 25.9), ("czk".into(), 0.0)] };
        assert_eq!(sale_prices(&[&v], 15.0), vec![("v".into(), "czk".into(), 548.0), ("v".into(), "eur".into(), 22.02)]);
        assert_eq!(js_num(548.0), "548");
        assert_eq!(js_num(22.02), "22.02");
    }
}
