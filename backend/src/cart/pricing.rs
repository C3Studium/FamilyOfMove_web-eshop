//! Ceny a data variant pro položky košíku (`getVariantsAndItemsWithPrices`,
//! `prepareLineItemData`, `confirmVariantInventoryWorkflow`).
//!
//! Kontext ceny košíku je velký (košík, region, zákazník, množství…). Medusa ho
//! zploští a protože má víc než 10 klíčů, nechá jen atributy, které se v pravidlech
//! cen nebo ceníků opravdu vyskytují (`price_rule`, `price_list_rule`). Bez nich jde
//! výpočet „jednoduchou" větví: ceny a ceníky bez pravidel, filtr podle množství.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::model::{s, Obj};
use crate::{db::row_json, store::pricing as base};

/// Data varianty, která workflow košíku potřebuje.
#[derive(Clone, Debug, Default)]
pub struct VariantInfo {
    pub row: Obj,
    pub product: Obj,
    pub type_value: Option<String>,
    pub collection_title: Option<String>,
    pub shipping_profile_id: Option<String>,
    pub price_set_id: Option<String>,
    pub inventory: Vec<InvItem>,
}

#[derive(Clone, Debug, Default)]
pub struct InvItem {
    pub required_quantity: i64,
    pub requires_shipping: bool,
    /// (location_id, stocked − reserved)
    pub levels: Vec<(String, f64)>,
}

impl VariantInfo {
    pub fn id(&self) -> &str {
        s(&self.row, "id").unwrap_or("")
    }
    pub fn product_published(&self) -> bool {
        s(&self.product, "status") == Some("published")
    }
    pub fn manage_inventory(&self) -> bool {
        self.row.get("manage_inventory").and_then(Value::as_bool).unwrap_or(false)
    }
    pub fn allow_backorder(&self) -> bool {
        self.row.get("allow_backorder").and_then(Value::as_bool).unwrap_or(false)
    }
}

/// Varianty (nesmazané) i s výrobkem, profilem dopravy, sadou cen a skladem.
pub async fn load_variants(pool: &PgPool, ids: &[String]) -> Result<HashMap<String, VariantInfo>, sqlx::Error> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let rows = sqlx::query("select * from product_variant where id = any($1) and deleted_at is null").bind(ids).fetch_all(pool).await?;
    let variants: Vec<Obj> = rows.iter().map(row_json).collect();
    let pids: Vec<String> = variants.iter().filter_map(|v| s(v, "product_id").map(str::to_string)).collect();
    let products: HashMap<String, Obj> = sqlx::query("select * from product where id = any($1) and deleted_at is null")
        .bind(&pids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(row_json)
        .filter_map(|p| s(&p, "id").map(|id| (id.to_string(), p.clone())))
        .collect();
    let types: HashMap<String, String> = sqlx::query(
        "select t.id, t.value from product_type t where t.id in (select type_id from product where id = any($1)) and t.deleted_at is null",
    )
    .bind(&pids)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
    .collect();
    let cols: HashMap<String, String> = sqlx::query(
        "select c.id, c.title from product_collection c where c.id in (select collection_id from product where id = any($1)) and c.deleted_at is null",
    )
    .bind(&pids)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
    .collect();
    let profiles: HashMap<String, String> = sqlx::query(
        "select product_id, shipping_profile_id from product_shipping_profile l \
         join shipping_profile sp on sp.id = l.shipping_profile_id and sp.deleted_at is null \
         where l.product_id = any($1) and l.deleted_at is null",
    )
    .bind(&pids)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
    .collect();
    let price_sets: HashMap<String, String> = sqlx::query(
        "select variant_id, price_set_id from product_variant_price_set where variant_id = any($1) and deleted_at is null",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get::<String, _>(0), r.get::<String, _>(1)))
    .collect();
    let links = sqlx::query(
        "select l.variant_id, l.inventory_item_id, l.required_quantity, ii.requires_shipping, (ii.id is not null) as alive \
         from product_variant_inventory_item l left join inventory_item ii on ii.id = l.inventory_item_id and ii.deleted_at is null \
         where l.variant_id = any($1) and l.deleted_at is null",
    )
    .bind(ids)
    .fetch_all(pool)
    .await?;
    let item_ids: Vec<String> = links.iter().map(|r| r.get::<String, _>("inventory_item_id")).collect();
    let mut levels: HashMap<String, Vec<(String, f64)>> = HashMap::new();
    for r in sqlx::query(
        "select inventory_item_id, location_id, (stocked_quantity - reserved_quantity)::float8 as available \
         from inventory_level where inventory_item_id = any($1) and deleted_at is null",
    )
    .bind(&item_ids)
    .fetch_all(pool)
    .await?
    {
        levels
            .entry(r.get("inventory_item_id"))
            .or_default()
            .push((r.get("location_id"), r.get::<Option<f64>, _>("available").unwrap_or(0.0)));
    }
    for v in variants {
        let id = s(&v, "id").unwrap_or("").to_string();
        let pid = s(&v, "product_id").unwrap_or("").to_string();
        let product = products.get(&pid).cloned().unwrap_or_default();
        let inventory = links
            .iter()
            .filter(|r| r.get::<String, _>("variant_id") == id && r.get::<bool, _>("alive"))
            .map(|r| {
                let iid: String = r.get("inventory_item_id");
                InvItem {
                    levels: levels.get(&iid).cloned().unwrap_or_default(),
                    required_quantity: r.get::<i32, _>("required_quantity") as i64,
                    requires_shipping: r.get::<Option<bool>, _>("requires_shipping").unwrap_or(true),
                }
            })
            .collect();
        let info = VariantInfo {
            type_value: s(&product, "type_id").and_then(|t| types.get(t)).cloned(),
            collection_title: s(&product, "collection_id").and_then(|c| cols.get(c)).cloned(),
            shipping_profile_id: profiles.get(&pid).cloned(),
            price_set_id: price_sets.get(&id).cloned(),
            product,
            row: v,
            inventory,
        };
        out.insert(id, info);
    }
    Ok(out)
}

/// Kontext ceny položky košíku (už zploštěný a zúžený na atributy v pravidlech).
#[derive(Clone, Debug, Default)]
pub struct PriceCtx {
    pub currency: String,
    pub region_id: Option<String>,
    pub quantity: Option<i64>,
    pub attrs: Vec<(String, Vec<String>)>,
    /// Číselné hodnoty kontextu (`item_total`, `total`…): pravidla s operátorem `eq` / `gt` /
    /// `gte` / `lt` / `lte` (`typeof value === "number"` v Meduse), řetězce jen rovnost.
    pub nums: Vec<(String, f64)>,
}

/// Atributy, které se vyskytují v pravidlech cen a ceníků (minuta v paměti).
pub async fn rule_attributes(pool: &PgPool) -> Result<HashSet<String>, sqlx::Error> {
    use std::{
        sync::OnceLock,
        time::{Duration, Instant},
    };
    use tokio::sync::RwLock;
    static CACHE: OnceLock<RwLock<Option<(Instant, HashSet<String>)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(None));
    if let Some((at, set)) = &*cache.read().await {
        if at.elapsed() < Duration::from_secs(60) {
            return Ok(set.clone());
        }
    }
    let set: HashSet<String> = sqlx::query_scalar(
        "select distinct attribute from price_rule where deleted_at is null \
         union select distinct attribute from price_list_rule where deleted_at is null",
    )
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    *cache.write().await = Some((Instant::now(), set.clone()));
    Ok(set)
}

/// Zploštěný kontext košíku (`flattenObjectToKeyValuePairs`) zúžený na `available`.
pub fn cart_context_attrs(ctx: &Value, available: &HashSet<String>) -> Vec<(String, Vec<String>)> {
    fn walk(prefix: &str, v: &Value, out: &mut HashMap<String, Vec<String>>) {
        match v {
            Value::Object(m) => {
                for (k, x) in m {
                    let key = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                    walk(&key, x, out);
                }
            }
            Value::Array(a) => {
                for x in a {
                    walk(prefix, x, out);
                }
            }
            Value::Null => {}
            Value::String(st) if st.is_empty() => {}
            // Čísla zvlášť (`cart_context_nums`) — porovnávají se operátorem pravidla.
            Value::Number(_) => {}
            other => out.entry(prefix.to_string()).or_default().push(crate::body::js_string(other)),
        }
    }
    let mut flat = HashMap::new();
    walk("", ctx, &mut flat);
    let mut out: Vec<(String, Vec<String>)> = flat.into_iter().filter(|(k, _)| available.contains(k)).collect();
    out.sort();
    out
}

/// Číselné hodnoty zploštěného kontextu zúžené na `available`.
pub fn cart_context_nums(ctx: &Value, available: &HashSet<String>) -> Vec<(String, f64)> {
    fn walk(prefix: &str, v: &Value, out: &mut Vec<(String, f64)>) {
        match v {
            Value::Object(m) => {
                for (k, x) in m {
                    let key = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                    walk(&key, x, out);
                }
            }
            Value::Number(n) => out.extend(n.as_f64().map(|f| (prefix.to_string(), f))),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk("", ctx, &mut out);
    out.retain(|(k, _)| available.contains(k));
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// `calculatePrices` pro jednu sadu cen v kontextu košíku. `None` = bez ceny.
pub async fn calculate(pool: &PgPool, price_set_id: &str, ctx: &PriceCtx) -> Result<Option<Value>, sqlx::Error> {
    let qty_sql = match ctx.quantity {
        Some(_) => "((price.min_quantity <= $3 and price.max_quantity >= $3) or (price.min_quantity <= $3 and price.max_quantity is null) \
                    or (price.min_quantity is null and price.max_quantity is null) or (price.min_quantity is null and price.max_quantity >= $3))",
        None => "(price.min_quantity <= 1 or price.min_quantity is null)",
    };
    let qty = ctx.quantity.unwrap_or(1);
    let rows = if ctx.attrs.is_empty() && ctx.nums.is_empty() {
        let sql = format!(
            "select price.id, price.price_set_id, price.amount::text as amount, price.raw_amount, \
                    price.min_quantity::text as min_quantity, price.max_quantity::text as max_quantity, \
                    price.currency_code, price.price_list_id, pl.type as price_list_type \
             from price \
             left join price_list as pl on pl.id = price.price_list_id and pl.status = 'active' and pl.deleted_at is null \
                  and (pl.starts_at is null or pl.starts_at <= now()) and (pl.ends_at is null or pl.ends_at >= now()) \
             where price.price_set_id = $1 and price.currency_code = $2 and price.deleted_at is null and {qty_sql} \
               and ((price.price_list_id is null and price.rules_count = 0) \
                    or (price.price_list_id is not null and price.rules_count = 0 and pl.rules_count = 0)) \
             order by price.price_list_id is not null desc, price.rules_count + coalesce(pl.rules_count, 0) desc, price.amount asc"
        );
        sqlx::query(&sql).bind(price_set_id).bind(ctx.currency.to_lowercase()).bind(qty).fetch_all(pool).await?
    } else {
        // Pravidla: shoda atributu a hodnoty (řetězce), ceníky přes `@>`.
        let attrs: Vec<String> = ctx.attrs.iter().map(|(k, _)| k.clone()).collect();
        let vals: Vec<Vec<String>> = ctx.attrs.iter().map(|(_, v)| v.clone()).collect();
        let pairs: Vec<String> = attrs
            .iter()
            .zip(vals.iter())
            .flat_map(|(a, vs)| vs.iter().map(move |v| format!("{a}\u{1}{v}")))
            .collect();
        let sql = format!(
            "select price.id, price.price_set_id, price.amount::text as amount, price.raw_amount, \
                    price.min_quantity::text as min_quantity, price.max_quantity::text as max_quantity, \
                    price.currency_code, price.price_list_id, pl.type as price_list_type \
             from price \
             left join ( \
               select pl.id, pl.type, pl.rules_count from price_list pl \
               where pl.status = 'active' and pl.deleted_at is null \
                 and (pl.starts_at is null or pl.starts_at <= now()) and (pl.ends_at is null or pl.ends_at >= now()) \
                 and (pl.rules_count = 0 or pl.rules_count = ( \
                   select count(*) filter (where exists (select 1 from unnest($4::text[]) p \
                        where split_part(p, chr(1), 1) = plr.attribute and plr.value @> to_jsonb(split_part(p, chr(1), 2))) \
                     or exists (select 1 from unnest($5::text[], $6::float8[]) n(a, v) where n.a = plr.attribute and plr.value @> to_jsonb(n.v))) \
                   from price_list_rule plr where plr.price_list_id = pl.id and plr.deleted_at is null)) \
             ) as pl on pl.id = price.price_list_id \
             left join lateral ( \
               select count(*) filter (where (pr.attribute || chr(1) || pr.value) = any($4) \
                 or exists (select 1 from unnest($5::text[], $6::float8[], $7::text[]) n(a, v, t) where pr.attribute = n.a and \
                   case pr.operator when 'eq' then pr.value = n.t when 'gt' then n.v > pr.value::numeric \
                     when 'gte' then n.v >= pr.value::numeric when 'lt' then n.v < pr.value::numeric \
                     when 'lte' then n.v <= pr.value::numeric else false end)) as matched_count \
               from price_rule pr where pr.price_id = price.id and pr.deleted_at is null \
             ) pr_stats on true \
             where price.price_set_id = $1 and price.currency_code = $2 and price.deleted_at is null and {qty_sql} \
               and ((price.price_list_id is null and (price.rules_count = 0 or pr_stats.matched_count = price.rules_count)) \
                    or (price.price_list_id is not null and pl.id is not null \
                        and (price.rules_count = 0 or pr_stats.matched_count = price.rules_count))) \
             order by price.price_list_id is not null desc, price.rules_count + coalesce(pl.rules_count, 0) desc, price.amount asc"
        );
        let names: Vec<String> = ctx.nums.iter().map(|(k, _)| k.clone()).collect();
        let values: Vec<f64> = ctx.nums.iter().map(|(_, v)| *v).collect();
        let texts: Vec<String> = ctx.nums.iter().map(|(_, v)| crate::body::js_string(&crate::db::num_json(*v))).collect();
        sqlx::query(&sql).bind(price_set_id).bind(ctx.currency.to_lowercase()).bind(qty).bind(&pairs).bind(&names).bind(&values).bind(&texts).fetch_all(pool).await?
    };
    let prices: Vec<base::PriceRow> = rows
        .iter()
        .map(|r| base::PriceRow {
            id: r.get("id"),
            price_set_id: r.get("price_set_id"),
            amount: r.get("amount"),
            raw_amount: r.get::<Option<Value>, _>("raw_amount").unwrap_or(Value::Null),
            min_quantity: r.get("min_quantity"),
            max_quantity: r.get("max_quantity"),
            currency_code: r.get("currency_code"),
            price_list_id: r.get("price_list_id"),
            price_list_type: r.get("price_list_type"),
        })
        .collect();
    let Some(picked) = base::pick(&prices) else { return Ok(None) };
    let mut ids = vec![picked.calculated.id.clone()];
    if let Some(o) = &picked.original {
        ids.push(o.id.clone());
    }
    let mut rules: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for r in sqlx::query("select price_id, attribute, value from price_rule where price_id = any($1) and deleted_at is null")
        .bind(&ids)
        .fetch_all(pool)
        .await?
    {
        rules.entry(r.get("price_id")).or_default().push((r.get("attribute"), r.get("value")));
    }
    let prefs: Vec<base::Pref> = sqlx::query(
        "select attribute, value, is_tax_inclusive from price_preference where deleted_at is null \
         and (($1::text is not null and attribute = 'region_id' and value = $1) or (attribute = 'currency_code' and value = $2))",
    )
    .bind(ctx.region_id.as_deref())
    .bind(ctx.currency.to_lowercase())
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| base::Pref { attribute: r.get("attribute"), value: r.get("value"), is_tax_inclusive: r.get("is_tax_inclusive") })
    .collect();
    Ok(Some(base::to_json(price_set_id, &picked, &rules, &prefs, ctx.region_id.as_deref())))
}

/// Hodnota položky pro uložení: JS číslo → `numeric` + `raw_*` (jako MikroORM `bigNumber()`).
pub fn money_cols(prefix: &str, v: Option<f64>) -> Map<String, Value> {
    let mut m = Map::new();
    match v {
        Some(x) => {
            let bn = super::bn::Bn::from_f64(x);
            m.insert(prefix.to_string(), crate::db::num_json(x));
            m.insert(format!("raw_{prefix}"), json!({ "value": super::bn::trim_zeros(&bn.to_precision()), "precision": 20 }));
        }
        None => {
            m.insert(prefix.to_string(), Value::Null);
            m.insert(format!("raw_{prefix}"), Value::Null);
        }
    }
    m
}
