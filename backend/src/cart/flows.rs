//! Workflow košíku z `@medusajs/core-flows` 2.18 — stejné kroky, stejné chyby,
//! stejné zápisy do databáze:
//!
//! - `create_cart` (`createCartWorkflow`), `update_cart` (`updateCartWorkflow`),
//! - `add_items` (`addToCartWorkflow`), `update_item` (`updateLineItemInCartWorkflow`),
//!   `delete_items` (`deleteLineItemsWorkflow`),
//! - `add_shipping_method` (`addShippingMethodToCartWorkflow`),
//! - `transfer_customer` (`transferCartCustomerWorkflow`),
//! - `refresh` (`refreshCartItemsWorkflow`: ceny, doprava, daně, akce),
//! - `update_promotions` (`updateCartPromotionsWorkflow`), `set_taxes` (`updateTaxLinesWorkflow`).
//!
//! Kroky se zapisují postupně (jako kroky workflow Medusy, každý sám za sebe). Co jde
//! ověřit předem, ověří se před prvním zápisem.
//! Platební kolekci přepočítá `refresh` na konci (`checkout::payment::refresh_collection_for_cart`).

use std::collections::HashMap;

use axum::http::StatusCode;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::{
    bn::Bn,
    calc_shipping,
    model::{self, s, CartGraph, Obj},
    pricing::{self, VariantInfo},
    promo, shipping, tax, totals,
};
use crate::{
    error::{ApiError, ApiResult},
    ids,
};

pub fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::Invalid(msg.into())
}

/// `MedusaError(NOT_ALLOWED, …, code)` — `{ code, type, message }`.
pub fn not_allowed_code(msg: &str, code: &str) -> ApiError {
    ApiError::Json(StatusCode::BAD_REQUEST, json!({ "code": code, "type": "not_allowed", "message": msg }))
}

fn completed_err(id: &str) -> ApiError {
    invalid(format!("Cart {id} is already completed."))
}

async fn must_load(pool: &PgPool, id: &str) -> ApiResult<CartGraph> {
    model::load(pool, id).await?.ok_or_else(|| ApiError::NotFound(format!("Cart id not found: {id}")))
}

// ── zápisy do databáze ──────────────────────────────────────────────────────────

/// UPDATE jen se změněnými sloupci (MikroORM zapisuje jen „špinavé" entity).
pub async fn update_row(pool: &PgPool, table: &str, current: &Obj, changes: &Map<String, Value>) -> ApiResult<bool> {
    let id = s(current, "id").unwrap_or("").to_string();
    // JSON sloupce MikroORM při úpravě slučuje (`assign(…, { mergeObjects: true })`):
    // nové klíče přes staré na nejvyšší úrovni, `{}` nic nemění, `null` vynuluje.
    let mut changes = changes.clone();
    for k in ["metadata", "data"] {
        if let (Some(Value::Object(new)), Some(Value::Object(old))) = (changes.get(k), current.get(k)) {
            let mut merged = old.clone();
            for (kk, vv) in new {
                merged.insert(kk.clone(), vv.clone());
            }
            changes.insert(k.to_string(), Value::Object(merged));
        }
    }
    let diff: Vec<(&String, &Value)> = changes.iter().filter(|(k, v)| current.get(*k) != Some(*v)).collect();
    if diff.is_empty() {
        return Ok(false);
    }
    let mut sql = format!("update {table} set updated_at = now()");
    for (i, (k, _)) in diff.iter().enumerate() {
        sql.push_str(&format!(", \"{k}\" = {}", cast_param(table, k, i + 2)));
    }
    sql.push_str(" where id = $1");
    let mut q = sqlx::query(&sql).bind(&id);
    for (_, v) in &diff {
        q = bind_value(q, v);
    }
    q.execute(pool).await?;
    Ok(true)
}

/// Parametr s přetypováním podle sloupce (JSON přijde jako text/jsonb).
fn cast_param(table: &str, col: &str, n: usize) -> String {
    match col {
        // `description` je JSON jen u dopravy, u slev a daní text.
        "description" if table != "cart_shipping_method" => format!("${n}::text"),
        "metadata" | "data" | "description" | "raw_unit_price" | "raw_compare_at_unit_price" | "raw_amount" | "variant_option_values" => {
            format!("${n}::jsonb")
        }
        "unit_price" | "compare_at_unit_price" | "amount" => format!("${n}::numeric"),
        "quantity" => format!("${n}::integer"),
        "requires_shipping" | "is_discountable" | "is_giftcard" | "is_tax_inclusive" | "is_custom_price" => format!("${n}::boolean"),
        "completed_at" => format!("${n}::timestamptz"),
        "rate" => format!("${n}::real"),
        _ => format!("${n}::text"),
    }
}

fn bind_value<'q>(q: sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>, v: &Value) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments> {
    match v {
        Value::Null => q.bind(Option::<String>::None),
        Value::String(x) => q.bind(x.clone()),
        Value::Bool(b) => q.bind(b.to_string()),
        Value::Number(n) => q.bind(n.to_string()),
        other => q.bind(other.to_string()),
    }
}

/// INSERT řádku (sloupce z mapy) s `created_at`/`updated_at` = teď.
pub async fn insert_row(pool: &PgPool, table: &str, row: &Map<String, Value>) -> ApiResult<()> {
    let cols: Vec<&String> = row.keys().collect();
    let mut sql = format!("insert into {table} (");
    sql.push_str(&cols.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", "));
    sql.push_str(", created_at, updated_at) values (");
    sql.push_str(&cols.iter().enumerate().map(|(i, c)| cast_param(table, c, i + 1)).collect::<Vec<_>>().join(", "));
    sql.push_str(", now(), now())");
    let mut q = sqlx::query(&sql);
    for c in &cols {
        q = bind_value(q, &row[c.as_str()]);
    }
    q.execute(pool).await?;
    Ok(())
}

/// Měkké smazání položek i s jejich slevami a daněmi (kaskáda modelu).
pub async fn soft_delete_items(pool: &PgPool, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    sqlx::query("update cart_line_item set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null").bind(ids).execute(pool).await?;
    sqlx::query("update cart_line_item_adjustment set deleted_at = now(), updated_at = now() where item_id = any($1) and deleted_at is null")
        .bind(ids)
        .execute(pool)
        .await?;
    sqlx::query("update cart_line_item_tax_line set deleted_at = now(), updated_at = now() where item_id = any($1) and deleted_at is null")
        .bind(ids)
        .execute(pool)
        .await?;
    Ok(())
}

/// Natvrdo (`cartModule.deleteLineItems`).
pub async fn hard_delete_items(pool: &PgPool, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    sqlx::query("delete from cart_line_item_adjustment where item_id = any($1)").bind(ids).execute(pool).await?;
    sqlx::query("delete from cart_line_item_tax_line where item_id = any($1)").bind(ids).execute(pool).await?;
    sqlx::query("delete from cart_line_item where id = any($1)").bind(ids).execute(pool).await?;
    Ok(())
}

pub async fn soft_delete_methods(pool: &PgPool, ids: &[String]) -> ApiResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    sqlx::query("update cart_shipping_method set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null").bind(ids).execute(pool).await?;
    sqlx::query("update cart_shipping_method_adjustment set deleted_at = now(), updated_at = now() where shipping_method_id = any($1) and deleted_at is null")
        .bind(ids)
        .execute(pool)
        .await?;
    sqlx::query("update cart_shipping_method_tax_line set deleted_at = now(), updated_at = now() where shipping_method_id = any($1) and deleted_at is null")
        .bind(ids)
        .execute(pool)
        .await?;
    Ok(())
}

/// Částka uložená z workflow: projde JSONem (číslo JS) → `numeric` + `raw_*`.
fn money(prefix: &str, v: Option<&Value>) -> Map<String, Value> {
    pricing::money_cols(prefix, v.and_then(Value::as_f64))
}

// ── položky: data, ceny, sklad ──────────────────────────────────────────────────

/// Vstup položky (z požadavku nebo existující řádek).
#[derive(Clone, Debug, Default)]
pub struct ItemInput {
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub metadata: Option<Value>,
    pub unit_price: Option<f64>,
    pub requires_shipping: Option<bool>,
    pub is_discountable: Option<bool>,
}

/// `prepareLineItemData` pro novou položku.
fn prepare_new_item(input: &ItemInput, v: &VariantInfo, cart_id: &str, unit_price: f64, is_tax_inclusive: bool, is_custom: bool, calc: Option<&Value>) -> Obj {
    let p = &v.product;
    let mut compare_at: Option<f64> = None;
    if let Some(c) = calc {
        let is_sale = c.get("calculated_price").and_then(|x| x.get("price_list_type")).and_then(Value::as_str) == Some("sale");
        let orig = c.get("original_amount");
        let calc_amount = c.get("calculated_amount");
        if is_sale && orig.map(Bn::from_json) != calc_amount.map(Bn::from_json) {
            compare_at = orig.and_then(Value::as_f64);
        }
    }
    let has_profile = v.shipping_profile_id.is_some();
    let inv_ship = v.inventory.iter().any(|i| i.requires_shipping);
    let requires_shipping = input.requires_shipping.unwrap_or(has_profile || inv_ship);
    let mut row = Map::new();
    row.insert("quantity".into(), json!(input.quantity));
    row.insert("title".into(), p.get("title").cloned().unwrap_or(Value::Null));
    row.insert("subtitle".into(), v.row.get("title").cloned().unwrap_or(Value::Null));
    let thumb = v.row.get("thumbnail").filter(|t| !t.is_null()).or_else(|| p.get("thumbnail")).cloned().unwrap_or(Value::Null);
    row.insert("thumbnail".into(), thumb);
    row.insert("product_id".into(), p.get("id").cloned().unwrap_or(Value::Null));
    row.insert("product_title".into(), p.get("title").cloned().unwrap_or(Value::Null));
    row.insert("product_description".into(), p.get("description").cloned().unwrap_or(Value::Null));
    row.insert("product_subtitle".into(), p.get("subtitle").cloned().unwrap_or(Value::Null));
    row.insert("product_type".into(), v.type_value.clone().map(Value::String).unwrap_or(Value::Null));
    row.insert("product_type_id".into(), p.get("type_id").cloned().unwrap_or(Value::Null));
    row.insert("product_collection".into(), v.collection_title.clone().map(Value::String).unwrap_or(Value::Null));
    row.insert("product_handle".into(), p.get("handle").cloned().unwrap_or(Value::Null));
    row.insert("variant_id".into(), json!(v.id()));
    row.insert("variant_sku".into(), v.row.get("sku").cloned().unwrap_or(Value::Null));
    row.insert("variant_barcode".into(), v.row.get("barcode").cloned().unwrap_or(Value::Null));
    row.insert("variant_title".into(), v.row.get("title").cloned().unwrap_or(Value::Null));
    row.insert("variant_option_values".into(), Value::Null);
    let discountable = input.is_discountable.map(Value::Bool).or_else(|| p.get("discountable").cloned()).unwrap_or(Value::Bool(true));
    row.insert("is_discountable".into(), discountable);
    row.insert("is_giftcard".into(), p.get("is_giftcard").cloned().filter(|x| !x.is_null()).unwrap_or(Value::Bool(false)));
    row.insert("requires_shipping".into(), json!(requires_shipping));
    row.extend(pricing::money_cols("unit_price", Some(unit_price)));
    row.extend(pricing::money_cols("compare_at_unit_price", compare_at));
    row.insert("is_tax_inclusive".into(), json!(is_tax_inclusive));
    row.insert("metadata".into(), input.metadata.clone().filter(|m| !m.is_null()).unwrap_or_else(|| json!({})));
    row.insert("is_custom_price".into(), json!(is_custom));
    row.insert("cart_id".into(), json!(cart_id));
    row
}

/// Kontext ceny košíku (jen atributy z pravidel cen).
async fn price_ctx(pool: &PgPool, g: &CartGraph, customer: Option<&Obj>, quantity: Option<i64>) -> ApiResult<pricing::PriceCtx> {
    let available = pricing::rule_attributes(pool).await?;
    let attrs = if available.is_empty() {
        vec![]
    } else {
        let groups: Vec<Value> = match g.str("customer_id") {
            Some(cid) => sqlx::query_scalar::<_, String>(
                "select customer_group_id from customer_group_customer where customer_id = $1 and deleted_at is null",
            )
            .bind(cid)
            .fetch_all(pool)
            .await?
            .into_iter()
            .map(|id| json!({ "id": id }))
            .collect(),
            None => vec![],
        };
        let ctx = json!({
            "id": g.id(),
            "sales_channel_id": g.str("sales_channel_id"),
            "region_id": g.str("region_id"),
            "shipping_address": g.shipping_address.as_ref().map(|a| json!({
                "city": a.get("city"), "country_code": a.get("country_code"), "province": a.get("province"), "postal_code": a.get("postal_code"),
            })),
            "locale": g.cart.get("locale"),
            "email": g.cart.get("email"),
            "customer": customer.map(|c| { let mut c = c.clone(); c.insert("groups".into(), Value::Array(groups.clone())); Value::Object(c) }),
            "customer_id": g.str("customer_id"),
        });
        pricing::cart_context_attrs(&ctx, &available)
    };
    Ok(pricing::PriceCtx {
        currency: g.str("currency_code").unwrap_or("").to_string(),
        region_id: g.str("region_id").map(str::to_string),
        quantity,
        attrs,
        nums: vec![],
    })
}

/// `confirmVariantInventoryWorkflow` — položky = (varianta, množství).
pub async fn confirm_inventory(pool: &PgPool, sales_channel_id: Option<&str>, variants: &HashMap<String, VariantInfo>, items: &[(String, i64)]) -> ApiResult<()> {
    if !variants.values().any(|v| v.manage_inventory()) {
        return Ok(());
    }
    let channel_locations: Vec<String> = match sales_channel_id {
        Some(sc) => sqlx::query_scalar("select stock_location_id from sales_channel_stock_location where sales_channel_id = $1 and deleted_at is null")
            .bind(sc)
            .fetch_all(pool)
            .await?,
        None => vec![],
    };
    if sales_channel_id.is_some() {
        for v in variants.values() {
            let has_loc = v.inventory.iter().any(|i| i.levels.iter().any(|(l, _)| channel_locations.contains(l)));
            if v.manage_inventory() && !has_loc && !v.allow_backorder() {
                return Err(invalid(format!(
                    "Sales channel {} is not associated with any stock location for variant {}.",
                    sales_channel_id.unwrap_or(""),
                    v.id()
                )));
            }
        }
    }
    for (variant_id, qty) in items {
        let Some(v) = variants.get(variant_id) else { continue };
        if !v.manage_inventory() {
            continue;
        }
        if v.inventory.is_empty() {
            return Err(invalid(format!("Variant {variant_id} does not have any inventory items associated with it.")));
        }
        for inv in &v.inventory {
            if v.allow_backorder() {
                continue;
            }
            let need = (inv.required_quantity * qty) as f64;
            let avail_at = |loc: &String| inv.levels.iter().filter(|(l, _)| l == loc).map(|(_, a)| *a).sum::<f64>();
            let with_avail: Vec<&String> = channel_locations.iter().filter(|l| avail_at(l) >= need).collect();
            let with_level: Vec<&String> = channel_locations.iter().filter(|l| inv.levels.iter().any(|(x, _)| x == *l)).collect();
            let locs: Vec<&String> = if !with_avail.is_empty() {
                with_avail
            } else if !with_level.is_empty() {
                with_level
            } else {
                channel_locations.iter().collect()
            };
            let available: f64 = locs.iter().map(|l| avail_at(l)).sum();
            if available < need {
                return Err(not_allowed_code("Some variant does not have the required inventory", "insufficient_inventory"));
            }
        }
    }
    Ok(())
}

/// Ceny pro varianty položek (podle kontextu s množstvím) — `None` u varianty bez ceny.
async fn price_for(pool: &PgPool, g: &CartGraph, customer: Option<&Obj>, v: &VariantInfo, quantity: i64) -> ApiResult<Option<Value>> {
    let Some(ps) = &v.price_set_id else { return Ok(None) };
    let ctx = price_ctx(pool, g, customer, Some(quantity)).await?;
    Ok(pricing::calculate(pool, ps, &ctx).await?)
}

async fn load_customer(pool: &PgPool, id: Option<&str>) -> ApiResult<Option<Obj>> {
    let Some(id) = id else { return Ok(None) };
    Ok(sqlx::query("select * from customer where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .map(|r| crate::db::row_json(&r)))
}

/// Přecenění všech položek (`force_refresh` v `refreshCartItemsWorkflow`).
async fn reprice_items(pool: &PgPool, g: &CartGraph) -> ApiResult<()> {
    if g.completed() {
        return Err(completed_err(g.id()));
    }
    let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
    let variants = pricing::load_variants(pool, &vids).await?;
    let customer = load_customer(pool, g.str("customer_id")).await?;
    let mut not_found = Vec::new();
    let mut no_price = Vec::new();
    let mut updates: Vec<(usize, Map<String, Value>)> = Vec::new();
    for (i, l) in g.items.iter().enumerate() {
        let row = &l.row;
        let is_custom = row.get("is_custom_price").and_then(Value::as_bool).unwrap_or(false);
        let vid = l.str("variant_id").map(str::to_string);
        let v = vid.as_ref().and_then(|id| variants.get(id));
        if vid.is_some() && v.is_none_or(|v| !v.product_published()) {
            not_found.push(vid.clone().unwrap_or_default());
        }
        let qty = row.get("quantity").and_then(Value::as_i64).unwrap_or(1);
        let calc = match v {
            Some(v) => price_for(pool, g, customer.as_ref(), v, qty).await?,
            None => None,
        };
        if calc.is_none() && vid.is_some() && !is_custom {
            no_price.push(vid.clone().unwrap_or_default());
        }
        let mut ch = Map::new();
        if let Some(v) = v {
            ch.insert("product_id".into(), v.product.get("id").cloned().unwrap_or(Value::Null));
            ch.insert("is_giftcard".into(), v.product.get("is_giftcard").cloned().filter(|x| !x.is_null()).unwrap_or(json!(false)));
            if !is_custom {
                if let Some(c) = &calc {
                    ch.extend(money("unit_price", c.get("calculated_amount")));
                    ch.insert("is_tax_inclusive".into(), json!(c.get("is_calculated_price_tax_inclusive").and_then(Value::as_bool).unwrap_or(false)));
                    if row.get("compare_at_unit_price").is_none_or(Value::is_null) {
                        let is_sale = c.get("calculated_price").and_then(|x| x.get("price_list_type")).and_then(Value::as_str) == Some("sale");
                        if is_sale && c.get("original_amount").map(Bn::from_json) != c.get("calculated_amount").map(Bn::from_json) {
                            ch.extend(money("compare_at_unit_price", c.get("original_amount")));
                        }
                    }
                }
            }
        }
        if row.get("metadata").is_none_or(Value::is_null) {
            ch.insert("metadata".into(), json!({}));
        }
        updates.push((i, ch));
    }
    if !not_found.is_empty() {
        return Err(invalid(format!("Variants {} do not exist or belong to a product that is not published", not_found.join(", "))));
    }
    if !no_price.is_empty() {
        return Err(invalid(format!("Variants with IDs {} do not have a price", no_price.join(", "))));
    }
    for (i, ch) in updates {
        update_row(pool, "cart_line_item", &g.items[i].row, &ch).await?;
    }
    Ok(())
}

// ── daně ─────────────────────────────────────────────────────────────────────────

fn tax_ctx(g: &CartGraph, automatic: bool, force: bool) -> ApiResult<Option<(String, Option<String>)>> {
    let a = g.shipping_address.as_ref();
    tax::context(automatic, force, a.and_then(|a| s(a, "country_code")), a.and_then(|a| s(a, "province")))
}

async fn region_automatic_taxes(pool: &PgPool, region_id: Option<&str>) -> ApiResult<bool> {
    let Some(r) = region_id else { return Ok(false) };
    Ok(sqlx::query_scalar::<_, bool>("select automatic_taxes from region where id = $1").bind(r).fetch_optional(pool).await?.unwrap_or(false))
}

async fn compute_tax_lines(pool: &PgPool, g: &CartGraph, item_ids: Option<&[String]>, method_ids: Option<&[String]>, force: bool) -> ApiResult<Option<(Vec<tax::TaxLine>, Vec<tax::TaxLine>)>> {
    let automatic = region_automatic_taxes(pool, g.str("region_id")).await?;
    let Some((country, province)) = tax_ctx(g, automatic, force)? else { return Ok(None) };
    let items: Vec<tax::TaxTarget> = g
        .items
        .iter()
        .filter(|l| item_ids.is_none_or(|ids| ids.iter().any(|i| i == l.id())))
        .filter(|l| !l.row.get("is_giftcard").and_then(Value::as_bool).unwrap_or(false))
        .map(|l| tax::TaxTarget {
            id: l.id(),
            product_id: l.str("product_id"),
            product_type_id: l.str("product_type_id"),
            shipping_option_id: None,
            is_shipping: false,
        })
        .collect();
    let methods: Vec<tax::TaxTarget> = g
        .methods
        .iter()
        .filter(|l| method_ids.is_none_or(|ids| ids.iter().any(|i| i == l.id())))
        .map(|l| tax::TaxTarget { id: l.id(), product_id: None, product_type_id: None, shipping_option_id: l.str("shipping_option_id"), is_shipping: true })
        .collect();
    let item_lines = tax::tax_lines(pool, &country, province.as_deref(), &items).await?;
    let method_lines = tax::tax_lines(pool, &country, province.as_deref(), &methods).await?;
    Ok(Some((item_lines, method_lines)))
}

fn tax_row(t: &tax::TaxLine, fk: &str, id: Option<String>) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("id".into(), json!(id.unwrap_or_else(|| ids::entity_id(if fk == "item_id" { "calitxl" } else { "casmtxl" }))));
    m.insert("description".into(), json!(t.name));
    m.insert("tax_rate_id".into(), json!(t.rate_id));
    m.insert("code".into(), json!(t.code));
    m.insert("rate".into(), tax::rate_json(t.rate));
    m.insert("provider_id".into(), json!(t.provider_id));
    m.insert(fk.into(), json!(t.target_id));
    m.insert("data".into(), Value::Null);
    m
}

/// `updateTaxLinesWorkflow`: nové řádky daní a smazání ostatních u celého košíku.
pub async fn set_taxes(pool: &PgPool, cart_id: &str, force: bool) -> ApiResult<()> {
    let g = must_load(pool, cart_id).await?;
    if g.completed() {
        return Err(completed_err(cart_id));
    }
    let (items, methods) = compute_tax_lines(pool, &g, None, None, force).await?.unwrap_or_default();
    let item_ids: Vec<String> = g.items.iter().map(|l| l.id().to_string()).collect();
    let method_ids: Vec<String> = g.methods.iter().map(|l| l.id().to_string()).collect();
    let mut new_item_ids = Vec::new();
    for t in &items {
        let row = tax_row(t, "item_id", None);
        new_item_ids.push(s(&row, "id").unwrap_or("").to_string());
        insert_row(pool, "cart_line_item_tax_line", &row).await?;
    }
    sqlx::query("update cart_line_item_tax_line set deleted_at = now(), updated_at = now() where item_id = any($1) and deleted_at is null and not (id = any($2))")
        .bind(&item_ids)
        .bind(&new_item_ids)
        .execute(pool)
        .await?;
    let mut new_method_ids = Vec::new();
    for t in &methods {
        let row = tax_row(t, "shipping_method_id", None);
        new_method_ids.push(s(&row, "id").unwrap_or("").to_string());
        insert_row(pool, "cart_shipping_method_tax_line", &row).await?;
    }
    sqlx::query(
        "update cart_shipping_method_tax_line set deleted_at = now(), updated_at = now() where shipping_method_id = any($1) and deleted_at is null and not (id = any($2))",
    )
    .bind(&method_ids)
    .bind(&new_method_ids)
    .execute(pool)
    .await?;
    Ok(())
}

/// `upsertTaxLinesWorkflow` pro dané položky/dopravy (existující řádek daně se přepíše).
async fn upsert_taxes(pool: &PgPool, g: &CartGraph, item_ids: &[String], method_ids: &[String]) -> ApiResult<()> {
    if g.completed() {
        return Err(completed_err(g.id()));
    }
    let Some((items, methods)) = compute_tax_lines(pool, g, Some(item_ids), Some(method_ids), false).await? else { return Ok(()) };
    for t in &items {
        let existing = g.items.iter().find(|l| l.id() == t.target_id).and_then(|l| l.tax_lines.first()).cloned();
        match existing {
            Some(e) => {
                let mut ch = tax_row(t, "item_id", s(&e, "id").map(str::to_string));
                ch.remove("id");
                update_row(pool, "cart_line_item_tax_line", &e, &ch).await?;
            }
            None => insert_row(pool, "cart_line_item_tax_line", &tax_row(t, "item_id", None)).await?,
        }
    }
    for t in &methods {
        let existing = g.methods.iter().find(|l| l.id() == t.target_id).and_then(|l| l.tax_lines.first()).cloned();
        match existing {
            Some(e) => {
                let mut ch = tax_row(t, "shipping_method_id", s(&e, "id").map(str::to_string));
                ch.remove("id");
                update_row(pool, "cart_shipping_method_tax_line", &e, &ch).await?;
            }
            None => insert_row(pool, "cart_shipping_method_tax_line", &tax_row(t, "shipping_method_id", None)).await?,
        }
    }
    Ok(())
}

// ── doprava ──────────────────────────────────────────────────────────────────────

async fn cart_options(pool: &PgPool, g: &CartGraph, ids: Option<&[String]>) -> ApiResult<Vec<shipping::OptionInfo>> {
    let sc = g.str("sales_channel_id");
    let region = g.str("region_id");
    let currency = g.str("currency_code");
    let (Some(sc), Some(_), Some(currency)) = (sc, region, currency) else {
        let missing: Vec<&str> =
            ["sales_channel_id", "region_id", "currency_code"].into_iter().filter(|k| g.str(k).is_none()).collect();
        return Err(invalid(format!("{} is required on cart", missing.join(", "))));
    };
    let pctx = shipping::pricing_context(pool, g).await?;
    let mut options = shipping::options_for_cart(pool, sc, currency, region, &shipping::Addr::from_obj(g.shipping_address.as_ref()), ids, false, &pctx).await?;
    price_calculated_options(pool, g, &mut options).await?;
    Ok(options)
}

/// Počítaná cena voleb (`calculateShippingOptionsPricesStep`): poskytovatel České pošty
/// dostane položky se stejným profilem dopravy jako volba. Chyba poskytovatele (zahraničí
/// bez ceny) shodí celý požadavek jako v Meduse.
pub async fn price_calculated_options(pool: &PgPool, g: &CartGraph, options: &mut [shipping::OptionInfo]) -> ApiResult<()> {
    if !options.iter().any(|o| s(&o.obj, "price_type") == Some("calculated")) {
        return Ok(());
    }
    let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
    let variants = pricing::load_variants(pool, &vids).await?;
    let country = g.shipping_address.as_ref().and_then(|a| s(a, "country_code")).map(str::to_string);
    for o in options.iter_mut().filter(|o| s(&o.obj, "price_type") == Some("calculated")) {
        let provider = s(&o.obj, "provider_id").unwrap_or("");
        if !provider.starts_with("ceska-posta-fulfillment") {
            continue;
        }
        let profile = s(&o.obj, "shipping_profile_id").map(str::to_string);
        let items: Vec<Obj> = match &profile {
            None => vec![],
            Some(p) => g
                .items
                .iter()
                .filter(|l| l.str("variant_id").and_then(|v| variants.get(v)).and_then(|v| v.shipping_profile_id.as_deref()) == Some(p.as_str()))
                .map(|l| l.row.clone())
                .collect(),
        };
        let data = o.obj.get("data").cloned().unwrap_or(Value::Null);
        let (amount, incl) = calc_shipping::calculate(&data, &items, country.as_deref()).map_err(|e| ApiError::Other(anyhow::anyhow!(e)))?;
        o.obj.insert("calculated_price".into(), json!({ "calculated_amount": crate::db::num_json(amount), "is_calculated_price_tax_inclusive": incl }));
    }
    Ok(())
}

/// `refreshCartShippingMethodsWorkflow`.
async fn refresh_shipping(pool: &PgPool, g: &CartGraph) -> ApiResult<()> {
    if g.methods.is_empty() {
        return Ok(());
    }
    if g.completed() {
        return Err(completed_err(g.id()));
    }
    let ids: Vec<String> = g.methods.iter().filter_map(|m| m.str("shipping_option_id").map(str::to_string)).collect();
    let options = cart_options(pool, g, Some(&ids)).await?;
    let cleanup = g.methods.len() > 1;
    let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
    let variants = pricing::load_variants(pool, &vids).await?;
    let required: Vec<String> = g
        .items
        .iter()
        .filter(|l| l.row.get("requires_shipping").and_then(Value::as_bool).unwrap_or(false))
        .filter_map(|l| l.str("variant_id").and_then(|v| variants.get(v)).and_then(|v| v.shipping_profile_id.clone()))
        .collect();
    let mut remove = Vec::new();
    for m in &g.methods {
        let opt = m.str("shipping_option_id").and_then(|id| options.iter().find(|o| o.id() == id));
        let valid = match opt {
            Some(o) if o.calculated_amount().is_some() => {
                let profile = s(&o.obj, "shipping_profile_id");
                !(cleanup && profile.is_some_and(|p| !required.iter().any(|r| r == p)))
            }
            _ => false,
        };
        if !valid {
            remove.push(m.id().to_string());
            continue;
        }
        let o = opt.expect("ověřeno");
        let mut ch = Map::new();
        ch.insert("shipping_option_id".into(), json!(o.id()));
        ch.insert("name".into(), o.obj.get("name").cloned().unwrap_or(Value::Null));
        // Ruční objednávka (Studio): cena dopravy z formuláře (`metadata.manual_amount`, píše jen
        // server — web metadata dopravy nastavit neumí), jinak cena volby.
        let manual = m.row.get("metadata").and_then(|x| x.get("manual_amount")).filter(|v| v.is_number()).cloned();
        let calculated = o.calculated_amount();
        ch.extend(money("amount", manual.as_ref().or(calculated.as_ref())));
        ch.insert("is_tax_inclusive".into(), json!(o.tax_inclusive()));
        update_row(pool, "cart_shipping_method", &m.row, &ch).await?;
    }
    soft_delete_methods(pool, &remove).await?;
    Ok(())
}

// ── akce ─────────────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PromoAction {
    Add,
    Remove,
    Replace,
}

/// Kontext pro `computeActions` — košík s poli `cartFieldsForRefreshSteps` a součty.
async fn promo_context(pool: &PgPool, g: &CartGraph) -> ApiResult<(Value, Vec<promo::CtxItem>, Vec<promo::CtxMethod>)> {
    let mut d = g.clone();
    totals::decorate(&mut d, false);
    let pids: Vec<String> = d.items.iter().filter_map(|l| l.str("product_id").map(str::to_string)).collect();
    let mut products: HashMap<String, Value> = HashMap::new();
    for p in sqlx::query(
        "select p.id, p.is_giftcard, p.collection_id, p.type_id, p.weight, \
         coalesce((select json_agg(json_build_object('id', c.product_category_id)) from product_category_product c where c.product_id = p.id), '[]'::json) as categories, \
         coalesce((select json_agg(json_build_object('id', t.product_tag_id)) from product_tags t where t.product_id = p.id), '[]'::json) as tags \
         from product p where p.id = any($1)",
    )
    .bind(&pids)
    .fetch_all(pool)
    .await?
    {
        let m = crate::db::row_json(&p);
        products.insert(s(&m, "id").unwrap_or("").to_string(), Value::Object(m));
    }
    let customer = load_customer(pool, d.str("customer_id")).await?.map(|mut c| {
        c.insert("groups".into(), json!([]));
        c
    });
    let mut cart = d.cart.clone();
    let mut items_json = Vec::new();
    let mut ctx_items = Vec::new();
    for l in &d.items {
        let mut o = l.row.clone();
        o.insert("adjustments".into(), Value::Array(l.adjustments.iter().cloned().map(Value::Object).collect()));
        o.insert("tax_lines".into(), Value::Array(l.tax_lines.iter().cloned().map(Value::Object).collect()));
        if let Some(p) = l.str("product_id").and_then(|p| products.get(p)) {
            o.insert("product".into(), p.clone());
        }
        let j = Value::Object(o);
        ctx_items.push(promo::CtxItem {
            id: l.id().to_string(),
            quantity: l.row.get("quantity").map(Bn::from_json).unwrap_or(Bn::ZERO),
            subtotal: totals::bn_of(&l.row, "subtotal"),
            original_total: totals::bn_of(&l.row, "original_total"),
            is_discountable: l.row.get("is_discountable").and_then(Value::as_bool).unwrap_or(true),
            json: j.clone(),
        });
        items_json.push(j);
    }
    let mut methods_json = Vec::new();
    let mut ctx_methods = Vec::new();
    for l in &d.methods {
        let mut o = l.row.clone();
        o.insert("adjustments".into(), Value::Array(l.adjustments.iter().cloned().map(Value::Object).collect()));
        o.insert("tax_lines".into(), Value::Array(l.tax_lines.iter().cloned().map(Value::Object).collect()));
        let j = Value::Object(o);
        ctx_methods.push(promo::CtxMethod { id: l.id().to_string(), subtotal: totals::bn_of(&l.row, "subtotal"), json: j.clone() });
        methods_json.push(j);
    }
    cart.insert("items".into(), Value::Array(items_json));
    cart.insert("shipping_methods".into(), Value::Array(methods_json));
    cart.insert("shipping_address".into(), d.shipping_address.clone().map(Value::Object).unwrap_or(Value::Null));
    cart.insert("customer".into(), customer.map(Value::Object).unwrap_or(Value::Null));
    if let Some(rid) = d.str("region_id") {
        if let Some(r) = sqlx::query("select * from region where id = $1").bind(rid).fetch_optional(pool).await? {
            cart.insert("region".into(), Value::Object(crate::db::row_json(&r)));
        }
    }
    Ok((Value::Object(cart), ctx_items, ctx_methods))
}

/// `updateCartPromotionsWorkflow`. Vrátí přeskočené kódy.
pub async fn update_promotions(pool: &PgPool, cart_id: &str, codes: &[String], action: PromoAction) -> ApiResult<()> {
    let g = must_load(pool, cart_id).await?;
    if g.completed() {
        return Err(completed_err(cart_id));
    }
    // Kódy už uplatněné na slevách.
    let mut existing = promo::Existing::default();
    let mut to_apply: Vec<String> = Vec::new();
    for l in &g.items {
        for a in &l.adjustments {
            if let Some(code) = s(a, "code") {
                existing.items.push((code.to_string(), s(a, "id").unwrap_or("").to_string(), l.id().to_string()));
                if !to_apply.iter().any(|c| c == code) {
                    to_apply.push(code.to_string());
                }
            }
        }
    }
    for l in &g.methods {
        for a in &l.adjustments {
            if let Some(code) = s(a, "code") {
                existing.shipping.push((code.to_string(), s(a, "id").unwrap_or("").to_string(), l.id().to_string()));
                if !to_apply.iter().any(|c| c == code) {
                    to_apply.push(code.to_string());
                }
            }
        }
    }
    match action {
        PromoAction::Remove => to_apply.retain(|c| !codes.contains(c)),
        PromoAction::Replace => to_apply.clear(),
        PromoAction::Add => {}
    }
    if matches!(action, PromoAction::Add | PromoAction::Replace) {
        let unknown = promo::unknown_codes(pool, codes).await?;
        if let Some(c) = unknown.first() {
            return Err(invalid(format!("The promotion code {c} is invalid")));
        }
        for c in codes {
            if !to_apply.contains(c) {
                to_apply.push(c.clone());
            }
        }
    }
    let (ctx, items, methods) = promo_context(pool, &g).await?;
    let currency = g.str("currency_code").unwrap_or("").to_string();
    let actions = match promo::compute(pool, &to_apply, &ctx, &items, &methods, &existing, &currency).await? {
        Ok(a) => a,
        Err(msg) => return Err(invalid(msg)),
    };
    let mut add_codes: Vec<String> = actions
        .iter()
        .filter_map(|a| match a {
            promo::Action::AddItem { code, .. } | promo::Action::AddShipping { code, .. } => Some(code.clone()),
            _ => None,
        })
        .collect();
    let id_by_code = promo::ids_by_code(pool, &add_codes).await?;
    let mut remove_item_adj = Vec::new();
    let mut remove_ship_adj = Vec::new();
    for a in &actions {
        match a {
            promo::Action::RemoveItem { adjustment_id } => remove_item_adj.push(adjustment_id.clone()),
            promo::Action::RemoveShipping { adjustment_id } => remove_ship_adj.push(adjustment_id.clone()),
            _ => {}
        }
    }
    sqlx::query("update cart_line_item_adjustment set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null")
        .bind(&remove_item_adj)
        .execute(pool)
        .await?;
    sqlx::query("update cart_shipping_method_adjustment set deleted_at = now(), updated_at = now() where id = any($1) and deleted_at is null")
        .bind(&remove_ship_adj)
        .execute(pool)
        .await?;
    for a in &actions {
        match a {
            promo::Action::AddItem { item_id, amount, code, is_tax_inclusive } => {
                let mut row = Map::new();
                row.insert("id".into(), json!(ids::entity_id("caliadj")));
                row.insert("code".into(), json!(code));
                row.extend(money("amount", Some(&amount.json_exact())));
                row.insert("is_tax_inclusive".into(), json!(is_tax_inclusive));
                row.insert("item_id".into(), json!(item_id));
                row.insert("promotion_id".into(), id_by_code.get(code).cloned().map(Value::String).unwrap_or(Value::Null));
                insert_row(pool, "cart_line_item_adjustment", &row).await?;
            }
            promo::Action::AddShipping { method_id, amount, code } => {
                let mut row = Map::new();
                row.insert("id".into(), json!(ids::entity_id("casmadj")));
                row.insert("code".into(), json!(code));
                row.extend(money("amount", Some(&amount.json_exact())));
                row.insert("shipping_method_id".into(), json!(method_id));
                row.insert("promotion_id".into(), id_by_code.get(code).cloned().map(Value::String).unwrap_or(Value::Null));
                insert_row(pool, "cart_shipping_method_adjustment", &row).await?;
            }
            _ => {}
        }
    }
    // Odkazy košík ↔ akce: REPLACE = zrušit všechny, pak založit (obnovit) vypočtené.
    add_codes.dedup();
    sqlx::query("update cart_promotion set deleted_at = now(), updated_at = now() where cart_id = $1 and deleted_at is null")
        .bind(cart_id)
        .execute(pool)
        .await?;
    let mut linked: Vec<String> = Vec::new();
    for code in &add_codes {
        let Some(pid) = id_by_code.get(code) else { continue };
        if linked.contains(pid) {
            continue;
        }
        linked.push(pid.clone());
        sqlx::query(
            "insert into cart_promotion (cart_id, promotion_id, id, created_at, updated_at) values ($1, $2, $3, now(), now()) \
             on conflict (cart_id, promotion_id) do update set deleted_at = null, updated_at = now()",
        )
        .bind(cart_id)
        .bind(pid)
        .bind(ids::entity_id("cartpromo"))
        .execute(pool)
        .await?;
    }
    Ok(())
}

// ── přepočet košíku ──────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default)]
pub struct RefreshOpts {
    pub force: bool,
    pub promo_codes: Option<Vec<String>>,
    pub items: Vec<String>,
    pub methods: Vec<String>,
}

/// `refreshCartItemsWorkflow`.
pub async fn refresh(pool: &PgPool, cart_id: &str, opts: RefreshOpts) -> ApiResult<()> {
    if opts.force {
        let g = must_load(pool, cart_id).await?;
        reprice_items(pool, &g).await?;
    }
    let g = must_load(pool, cart_id).await?;
    let codes_before: Vec<String> = model::promotion_codes(pool, cart_id).await?.into_iter().filter_map(|(_, c)| c).collect();
    refresh_shipping(pool, &g).await?;
    if opts.force {
        set_taxes(pool, cart_id, false).await?;
    } else if !opts.items.is_empty() || !opts.methods.is_empty() {
        let g2 = must_load(pool, cart_id).await?;
        upsert_taxes(pool, &g2, &opts.items, &opts.methods).await?;
    }
    let codes = opts.promo_codes.clone().unwrap_or(codes_before);
    update_promotions(pool, cart_id, &codes, PromoAction::Replace).await?;
    // `refreshPaymentCollectionForCartWorkflow` na konci (jen košík s kolekcí).
    crate::checkout::payment::refresh_collection_for_cart(&crate::checkout::ctx(pool), cart_id).await?;
    Ok(())
}

// ── položky ─────────────────────────────────────────────────────────────────────

/// `addToCartWorkflow` (bez háčku `validate` — ten volá routa, viz `project`).
pub async fn add_items(pool: &PgPool, cart_id: &str, inputs: &[ItemInput]) -> ApiResult<()> {
    let g = model::load(pool, cart_id).await?.ok_or_else(|| ApiError::NotFound(format!("Cart id not found: {cart_id}")))?;
    if g.completed() {
        return Err(completed_err(cart_id));
    }
    let vids: Vec<String> = inputs.iter().filter_map(|i| i.variant_id.clone()).collect();
    let variants = pricing::load_variants(pool, &vids).await?;
    let customer = load_customer(pool, g.str("customer_id")).await?;
    // getVariantsAndItemsWithPrices
    let mut not_found = Vec::new();
    let mut no_price = Vec::new();
    let mut prepared: Vec<(ItemInput, Obj)> = Vec::new();
    for inp in inputs {
        let vid = inp.variant_id.clone().unwrap_or_default();
        let v = variants.get(&vid);
        let is_custom = inp.unit_price.is_some();
        if v.is_none_or(|v| !v.product_published()) {
            not_found.push(vid.clone());
            continue;
        }
        let v = v.expect("ověřeno");
        let calc = price_for(pool, &g, customer.as_ref(), v, inp.quantity).await?;
        if calc.is_none() && !is_custom {
            no_price.push(vid.clone());
            continue;
        }
        let (price, incl) = match (inp.unit_price, &calc) {
            (Some(p), c) => (p, c.as_ref().and_then(|c| c.get("is_calculated_price_tax_inclusive")).and_then(Value::as_bool).unwrap_or(false)),
            (None, Some(c)) => (
                c.get("calculated_amount").and_then(Value::as_f64).unwrap_or(0.0),
                c.get("is_calculated_price_tax_inclusive").and_then(Value::as_bool).unwrap_or(false),
            ),
            (None, None) => (0.0, false),
        };
        let row = prepare_new_item(inp, v, cart_id, price, incl, is_custom, calc.as_ref());
        prepared.push((inp.clone(), row));
    }
    if !not_found.is_empty() {
        return Err(invalid(format!("Variants {} do not exist or belong to a product that is not published", not_found.join(", "))));
    }
    if !no_price.is_empty() {
        return Err(invalid(format!("Variants with IDs {} do not have a price", no_price.join(", "))));
    }
    for (_, row) in &prepared {
        if row.get("unit_price").is_none_or(Value::is_null) {
            return Err(invalid(format!("Items {} do not have a price", row.get("title").and_then(Value::as_str).unwrap_or(""))));
        }
    }
    // getLineItemActionsStep — sloučit se stejnou variantou a metadaty.
    let existing = sqlx::query(
        "select id, metadata, variant_id, quantity, unit_price::float8 as unit_price, compare_at_unit_price::float8 as cap, is_custom_price \
         from cart_line_item where cart_id = $1 and variant_id = any($2) and deleted_at is null",
    )
    .bind(cart_id)
    .bind(&vids)
    .fetch_all(pool)
    .await?;
    struct Ex {
        id: String,
        metadata: Value,
        variant_id: String,
        quantity: i64,
        unit_price: f64,
        cap: Option<f64>,
    }
    let mut ex: Vec<Ex> = existing
        .iter()
        .map(|r| Ex {
            id: r.get("id"),
            metadata: r.get::<Option<Value>, _>("metadata").unwrap_or(Value::Null),
            variant_id: r.get::<Option<String>, _>("variant_id").unwrap_or_default(),
            quantity: r.get::<i32, _>("quantity") as i64,
            unit_price: r.get::<Option<f64>, _>("unit_price").unwrap_or(0.0),
            cap: r.get::<Option<f64>, _>("cap"),
        })
        .collect();
    let present = |m: &Value| match m {
        Value::Null => false,
        Value::Object(o) => !o.is_empty(),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        _ => true,
    };
    let meta_match = |a: &Value, b: &Value| (!present(a) && !present(b)) || a == b;
    let mut to_create: Vec<Obj> = Vec::new();
    let mut to_update: Vec<(String, i64, f64, Option<f64>)> = Vec::new();
    for (inp, row) in &prepared {
        let custom = row.get("is_custom_price").and_then(Value::as_bool).unwrap_or(false);
        let new_meta = row.get("metadata").cloned().unwrap_or(Value::Null);
        let new_price = row.get("unit_price").and_then(Value::as_f64).unwrap_or(0.0);
        let hit = ex.iter_mut().find(|e| {
            e.variant_id == inp.variant_id.clone().unwrap_or_default()
                && meta_match(&e.metadata, &new_meta)
                && (!custom || e.unit_price == new_price)
        });
        match hit {
            Some(e) => {
                e.quantity += inp.quantity;
                let price = if custom { new_price } else { e.unit_price };
                let cap = row.get("compare_at_unit_price").and_then(Value::as_f64).or(e.cap);
                match to_update.iter_mut().find(|u| u.0 == e.id) {
                    Some(u) => u.1 = e.quantity,
                    None => to_update.push((e.id.clone(), e.quantity, price, cap)),
                }
            }
            None => to_create.push(row.clone()),
        }
    }
    // Sklad: vstupní položky, u sloučených s celkovým množstvím.
    let mut inv_items: Vec<(String, i64)> = inputs.iter().filter_map(|i| i.variant_id.clone().map(|v| (v, i.quantity))).collect();
    for (id, qty, _, _) in &to_update {
        if let Some(e) = ex.iter().find(|e| &e.id == id) {
            if let Some(it) = inv_items.iter_mut().find(|(v, _)| *v == e.variant_id) {
                it.1 = *qty;
            }
        }
    }
    confirm_inventory(pool, g.str("sales_channel_id"), &variants, &inv_items).await?;

    let mut created = Vec::new();
    for mut row in to_create {
        let id = ids::entity_id("cali");
        row.insert("id".into(), json!(id));
        insert_row(pool, "cart_line_item", &row).await?;
        created.push(id);
    }
    let mut updated = Vec::new();
    for (id, qty, price, cap) in to_update {
        let current: Obj = sqlx::query("select * from cart_line_item where id = $1").bind(&id).fetch_one(pool).await.map(|r| crate::db::row_json(&r))?;
        let mut ch = Map::new();
        ch.insert("quantity".into(), json!(qty));
        ch.extend(pricing::money_cols("unit_price", Some(price)));
        ch.extend(pricing::money_cols("compare_at_unit_price", cap));
        // `raw_*` se mění jen s hodnotou — bez změny ceny ho nepřepisovat.
        if current.get("unit_price") == ch.get("unit_price") {
            ch.remove("raw_unit_price");
            ch.remove("unit_price");
        }
        if current.get("compare_at_unit_price") == ch.get("compare_at_unit_price") {
            ch.remove("raw_compare_at_unit_price");
            ch.remove("compare_at_unit_price");
        }
        update_row(pool, "cart_line_item", &current, &ch).await?;
        updated.push(id);
    }
    let mut all = created;
    all.extend(updated);
    refresh(pool, cart_id, RefreshOpts { items: all, ..Default::default() }).await
}

/// `deleteLineItemsWorkflow` (Medusa nekontroluje, že položka patří košíku — Rust ano).
/// Dokončený košík: v Meduse smazání proběhne, přepočet akcí pak spadne na „already
/// completed" a kompenzace položku vrátí — výsledek je chyba a beze změny, tak rovnou.
pub async fn delete_items(pool: &PgPool, cart_id: &str, ids: &[String]) -> ApiResult<()> {
    if let Some(g) = model::load(pool, cart_id).await? {
        if g.completed() {
            return Err(completed_err(cart_id));
        }
    }
    let own: Vec<String> = sqlx::query_scalar("select id from cart_line_item where cart_id = $1 and id = any($2) and deleted_at is null")
        .bind(cart_id)
        .bind(ids)
        .fetch_all(pool)
        .await?;
    soft_delete_items(pool, &own).await?;
    refresh(pool, cart_id, RefreshOpts::default()).await
}

/// Úprava položky (`updateLineItemInCartWorkflow`): `quantity` 0 = smazat.
pub async fn update_item(pool: &PgPool, cart_id: &str, item_id: &str, quantity: Option<i64>, metadata: Option<Option<Value>>, extra: Map<String, Value>, unit_price: Option<f64>) -> ApiResult<()> {
    let g = must_load(pool, cart_id).await?;
    let Some(line) = g.items.iter().find(|l| l.id() == item_id).cloned() else {
        return Err(ApiError::NotFound(format!("Line item with id: {item_id} was not found")));
    };
    if g.completed() {
        return Err(completed_err(cart_id));
    }
    if quantity == Some(0) {
        soft_delete_items(pool, &[item_id.to_string()]).await?;
        return refresh(pool, cart_id, RefreshOpts::default()).await;
    }
    let vid = line.str("variant_id").map(str::to_string);
    let mut variant: Option<VariantInfo> = None;
    let mut calc: Option<Value> = None;
    if let Some(vid) = &vid {
        let vs = pricing::load_variants(pool, std::slice::from_ref(vid)).await?;
        if let Some(v) = vs.get(vid) {
            let customer = load_customer(pool, g.str("customer_id")).await?;
            let qty = quantity.unwrap_or_else(|| line.row.get("quantity").and_then(Value::as_i64).unwrap_or(1));
            calc = price_for(pool, &g, customer.as_ref(), v, qty).await?;
            if calc.as_ref().and_then(|c| c.get("calculated_amount")).is_none_or(Value::is_null) {
                return Err(invalid(format!("Variants with IDs {vid} do not have a price")));
            }
            variant = Some(v.clone());
        }
        // Sklad s novým množstvím.
        let mut map = HashMap::new();
        if let Some(v) = &variant {
            map.insert(vid.clone(), v.clone());
        }
        let qty = quantity.unwrap_or_else(|| line.row.get("quantity").and_then(Value::as_i64).unwrap_or(1));
        confirm_inventory(pool, g.str("sales_channel_id"), &map, &[(vid.clone(), qty)]).await?;
    }
    let is_custom = unit_price.is_some() || line.row.get("is_custom_price").and_then(Value::as_bool).unwrap_or(false);
    let mut ch = extra;
    if let Some(q) = quantity {
        ch.insert("quantity".into(), json!(q));
    }
    if let Some(m) = metadata {
        ch.insert("metadata".into(), m.unwrap_or(Value::Null));
    }
    let price = match (unit_price, &variant, &calc) {
        (Some(p), _, _) => Some(p),
        (None, Some(_), Some(c)) if !is_custom => c.get("calculated_amount").and_then(Value::as_f64),
        _ => line.row.get("unit_price").and_then(Value::as_f64),
    };
    let Some(price) = price else {
        return Err(invalid(format!("Line item {} has no unit price", line.str("title").unwrap_or(""))));
    };
    let cur_price = line.row.get("unit_price").and_then(Value::as_f64);
    if cur_price != Some(price) {
        ch.extend(pricing::money_cols("unit_price", Some(price)));
    }
    ch.insert("is_custom_price".into(), json!(is_custom));
    let incl = line.row.get("is_tax_inclusive").and_then(Value::as_bool).unwrap_or(false)
        || calc.as_ref().and_then(|c| c.get("is_calculated_price_tax_inclusive")).and_then(Value::as_bool).unwrap_or(false);
    ch.insert("is_tax_inclusive".into(), json!(incl));
    update_row(pool, "cart_line_item", &line.row, &ch).await?;
    refresh(pool, cart_id, RefreshOpts::default()).await
}

// ── doprava do košíku ───────────────────────────────────────────────────────────

/// `addShippingMethodToCartWorkflow`.
pub async fn add_shipping_method(pool: &PgPool, cart_id: &str, options: &[(String, Value)]) -> ApiResult<()> {
    let g = model::load(pool, cart_id).await?.ok_or_else(|| ApiError::NotFound(format!("Cart id not found: {cart_id}")))?;
    if g.completed() {
        return Err(completed_err(cart_id));
    }
    let ids: Vec<String> = options.iter().map(|(id, _)| id.clone()).collect();
    let found = cart_options(pool, &g, Some(&ids)).await?;
    if ids.iter().any(|id| !found.iter().any(|o| o.id() == id)) {
        return Err(invalid("Shipping Options are invalid for cart."));
    }
    let missing: Vec<&str> = found.iter().filter(|o| o.calculated_amount().is_none()).map(|o| o.id()).collect();
    if !missing.is_empty() {
        return Err(invalid(format!("Shipping options with IDs {} do not have a price", missing.join(", "))));
    }
    let items: Vec<Obj> = g.items.iter().map(|l| l.row.clone()).collect();
    let mut rows = Vec::new();
    for (id, data) in options {
        let o = found.iter().find(|o| o.id() == id).expect("ověřeno");
        let provider = s(&o.obj, "provider_id").unwrap_or("");
        let option_data = o.obj.get("data").cloned().unwrap_or_else(|| json!({}));
        let option_data = if option_data.is_null() { json!({}) } else { option_data };
        let validated = shipping::validate_fulfillment_data(provider, &option_data, data, &items);
        let mut row = Map::new();
        row.insert("id".into(), json!(ids::entity_id("casm")));
        row.insert("shipping_option_id".into(), json!(id));
        row.extend(money("amount", o.calculated_amount().as_ref()));
        row.insert("is_tax_inclusive".into(), json!(o.tax_inclusive()));
        row.insert("data".into(), validated);
        row.insert("name".into(), o.obj.get("name").cloned().unwrap_or(Value::Null));
        row.insert("cart_id".into(), json!(cart_id));
        rows.push(row);
    }
    // Dopravy se stejným profilem (nebo bez profilu) se nahradí.
    let incoming: Vec<String> = found.iter().filter_map(|o| s(&o.obj, "shipping_profile_id").map(str::to_string)).collect();
    let profiles: HashMap<String, Option<String>> = sqlx::query("select id, shipping_profile_id from shipping_option where id = any($1)")
        .bind(g.methods.iter().filter_map(|m| m.str("shipping_option_id").map(str::to_string)).collect::<Vec<_>>())
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get::<String, _>(0), r.get::<Option<String>, _>(1)))
        .collect();
    let colliding: Vec<String> = g
        .methods
        .iter()
        .filter(|m| {
            let p = m.str("shipping_option_id").and_then(|o| profiles.get(o)).cloned().flatten();
            p.is_none_or(|p| incoming.contains(&p))
        })
        .map(|m| m.id().to_string())
        .collect();
    soft_delete_methods(pool, &colliding).await?;
    let mut created = Vec::new();
    for row in rows {
        created.push(s(&row, "id").unwrap_or("").to_string());
        insert_row(pool, "cart_shipping_method", &row).await?;
    }
    refresh(pool, cart_id, RefreshOpts { methods: created, ..Default::default() }).await
}

// ── zákazník ─────────────────────────────────────────────────────────────────────

/// `findOrCreateCustomerStep`: (zákazník, e-mail).
pub async fn find_or_create_customer(pool: &PgPool, customer_id: Option<&str>, email: Option<&str>) -> ApiResult<Option<Obj>> {
    if customer_id.is_none() && email.is_none() {
        return Ok(None);
    }
    let mut original: Option<Obj> = None;
    if let Some(cid) = customer_id {
        let c = load_customer(pool, Some(cid)).await?;
        let Some(c) = c else {
            return Err(ApiError::NotFound(format!("Customer with id: {cid} was not found")));
        };
        original = Some(c);
    }
    let Some(email) = email else { return Ok(original) };
    let validated = email.to_lowercase();
    let mut customer = match &original {
        Some(c) => Some(c.clone()),
        None => sqlx::query("select * from customer where email = $1 and deleted_at is null")
            .bind(&validated)
            .fetch_optional(pool)
            .await?
            .map(|r| crate::db::row_json(&r)),
    };
    if customer.as_ref().is_some_and(|c| c.get("has_account").and_then(Value::as_bool).unwrap_or(false)) {
        return Ok(customer);
    }
    if customer.as_ref().is_some_and(|c| s(c, "email") != Some(validated.as_str())) {
        customer = sqlx::query("select * from customer where email = $1 and has_account = false and deleted_at is null")
            .bind(&validated)
            .fetch_optional(pool)
            .await?
            .map(|r| crate::db::row_json(&r));
    }
    if customer.is_none() {
        let id = ids::entity_id("cus");
        sqlx::query("insert into customer (id, email, has_account, created_at, updated_at) values ($1, $2, false, now(), now())")
            .bind(&id)
            .bind(&validated)
            .execute(pool)
            .await?;
        // `findOrCreateCustomerStep` zakládá hosta přímo v modulu zákazníků — `customer.created`
        // vydává jen `createCustomersWorkflow` (registrace, admin), takže deník hosta nezapíše
        // (změřeno na celém testu 1:1).
        customer = load_customer(pool, Some(&id)).await?;
    }
    Ok(customer)
}

/// `transferCartCustomerWorkflow`.
pub async fn transfer_customer(pool: &PgPool, cart_id: &str, customer_id: &str) -> ApiResult<()> {
    let g = model::load(pool, cart_id).await?.ok_or_else(|| ApiError::NotFound(format!("Cart id not found: {cart_id}")))?;
    let customer = load_customer(pool, Some(customer_id)).await?.ok_or_else(|| ApiError::NotFound(format!("Customer id not found: {customer_id}")))?;
    if g.str("customer_id") == Some(customer_id) {
        return Ok(());
    }
    let mut ch = Map::new();
    ch.insert("customer_id".into(), json!(customer_id));
    ch.insert("email".into(), customer.get("email").cloned().unwrap_or(Value::Null));
    update_row(pool, "cart", &g.cart, &ch).await?;
    refresh(pool, cart_id, RefreshOpts { force: true, ..Default::default() }).await
}

impl Bn {
    /// Částka z `computeActions` projde do kroku workflow jako JSON (číslo JS).
    pub fn json_exact(&self) -> Value {
        crate::db::num_json(self.to_f64())
    }
}

// ── založení a úprava košíku ────────────────────────────────────────────────────

/// Pole adresy (`AddressPayload`).
pub const ADDRESS_FIELDS: &[&str] =
    &["first_name", "last_name", "phone", "company", "address_1", "address_2", "city", "country_code", "province", "postal_code", "metadata"];

/// Nová adresa košíku z objektu požadavku → id.
pub async fn insert_address(pool: &PgPool, a: &Map<String, Value>) -> ApiResult<String> {
    let id = ids::entity_id("caaddr");
    let mut row = Map::new();
    row.insert("id".into(), json!(id));
    for k in ADDRESS_FIELDS {
        if let Some(v) = a.get(*k) {
            row.insert((*k).into(), v.clone());
        }
    }
    insert_row(pool, "cart_address", &row).await?;
    Ok(id)
}

#[derive(Clone, Debug)]
pub struct SalesChannelRow {
    pub id: String,
}

/// `findSalesChannelStep` + `validateSalesChannelStep`.
pub async fn find_sales_channel(pool: &PgPool, id: Option<Option<&str>>) -> ApiResult<SalesChannelRow> {
    let id = match id {
        Some(Some(id)) => Some(id.to_string()),
        Some(None) => None,
        None => sqlx::query_scalar::<_, Option<String>>("select default_sales_channel_id from store where deleted_at is null limit 1")
            .fetch_optional(pool)
            .await?
            .flatten(),
    };
    let Some(id) = id else {
        return Err(invalid(
            "Sales channel is required when creating a cart. Either provide a sales channel ID or set the default sales channel for the store.",
        ));
    };
    let row = sqlx::query("select id, name, is_disabled from sales_channel where id = $1 and deleted_at is null").bind(&id).fetch_optional(pool).await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound(format!("SalesChannel with id: {id} was not found")));
    };
    if row.get::<bool, _>("is_disabled") {
        return Err(invalid(format!("Unable to assign cart to disabled Sales Channel: {}", row.get::<String, _>("name"))));
    }
    Ok(SalesChannelRow { id })
}

#[derive(Clone, Debug)]
pub struct RegionRow {
    pub id: String,
    pub name: String,
    pub currency_code: String,
    pub countries: Vec<String>,
}

pub async fn region(pool: &PgPool, id: &str) -> ApiResult<Option<RegionRow>> {
    let Some(r) = sqlx::query("select id, name, currency_code from region where id = $1 and deleted_at is null").bind(id).fetch_optional(pool).await? else {
        return Ok(None);
    };
    let countries: Vec<String> = sqlx::query_scalar("select iso_2 from region_country where region_id = $1 and deleted_at is null")
        .bind(id)
        .fetch_all(pool)
        .await?;
    Ok(Some(RegionRow { id: r.get("id"), name: r.get("name"), currency_code: r.get("currency_code"), countries }))
}

/// Vstup založení košíku (ověřené tělo).
#[derive(Clone, Debug, Default)]
pub struct CreateInput {
    pub region_id: Option<String>,
    pub shipping_address: Option<Value>,
    pub billing_address: Option<Value>,
    pub email: Option<String>,
    pub currency_code: Option<String>,
    pub items: Vec<ItemInput>,
    /// `None` = chybí, `Some(None)` = `null`.
    pub sales_channel_id: Option<Option<String>>,
    pub promo_codes: Vec<String>,
    pub metadata: Option<Value>,
    pub locale: Option<String>,
}

/// `createCartWorkflow` → id košíku.
pub async fn create_cart(pool: &PgPool, input: &CreateInput, customer_id: Option<&str>) -> ApiResult<String> {
    let sc = find_sales_channel(pool, input.sales_channel_id.as_ref().map(|o| o.as_deref())).await?;
    let region = match &input.region_id {
        Some(id) => region(pool, id).await?,
        None => {
            let def: Option<String> = sqlx::query_scalar::<_, Option<String>>("select default_region_id from store where deleted_at is null limit 1")
                .fetch_optional(pool)
                .await?
                .flatten();
            match def {
                Some(id) => region(pool, &id).await?,
                None => return Err(ApiError::NotFound("Store not found".into())),
            }
        }
    };
    let customer = find_or_create_customer(pool, customer_id, input.email.as_deref()).await?;
    let currency = input.currency_code.clone().map(|c| c.to_lowercase()).or_else(|| region.as_ref().map(|r| r.currency_code.clone()));
    // Ceny položek ve „virtuálním" košíku (ještě neexistuje).
    let mut probe = CartGraph::default();
    probe.cart.insert("currency_code".into(), json!(currency));
    probe.cart.insert("region_id".into(), json!(region.as_ref().map(|r| r.id.clone())));
    probe.cart.insert("customer_id".into(), json!(customer.as_ref().and_then(|c| s(c, "id"))));
    let vids: Vec<String> = input.items.iter().filter_map(|i| i.variant_id.clone()).collect();
    let variants = pricing::load_variants(pool, &vids).await?;
    let mut rows = Vec::new();
    let mut not_found = Vec::new();
    let mut no_price = Vec::new();
    for inp in &input.items {
        let vid = inp.variant_id.clone().unwrap_or_default();
        let Some(v) = variants.get(&vid).filter(|v| v.product_published()) else {
            not_found.push(vid);
            continue;
        };
        let calc = price_for(pool, &probe, customer.as_ref(), v, inp.quantity).await?;
        let Some(c) = calc else {
            no_price.push(vid);
            continue;
        };
        let price = c.get("calculated_amount").and_then(Value::as_f64).unwrap_or(0.0);
        let incl = c.get("is_calculated_price_tax_inclusive").and_then(Value::as_bool).unwrap_or(false);
        rows.push(prepare_new_item(inp, v, "", price, incl, false, Some(&c)));
    }
    if !not_found.is_empty() {
        return Err(invalid(format!("Variants {} do not exist or belong to a product that is not published", not_found.join(", "))));
    }
    if !no_price.is_empty() {
        return Err(invalid(format!("Variants with IDs {} do not have a price", no_price.join(", "))));
    }
    let inv: Vec<(String, i64)> = input.items.iter().filter_map(|i| i.variant_id.clone().map(|v| (v, i.quantity))).collect();
    confirm_inventory(pool, Some(&sc.id), &variants, &inv).await?;
    let Some(region) = region else {
        return Err(ApiError::NotFound("No regions found".into()));
    };

    let cart_id = ids::entity_id("cart");
    let mut row = Map::new();
    row.insert("id".into(), json!(cart_id));
    row.insert("region_id".into(), json!(region.id));
    row.insert("currency_code".into(), json!(currency.clone().unwrap_or_else(|| region.currency_code.clone())));
    row.insert("sales_channel_id".into(), json!(sc.id));
    let email = match &customer {
        Some(c) => input.email.clone().map(Value::String).or_else(|| c.get("email").cloned()),
        None => input.email.clone().map(Value::String),
    };
    if let Some(c) = &customer {
        row.insert("customer_id".into(), c.get("id").cloned().unwrap_or(Value::Null));
    }
    if let Some(e) = email {
        row.insert("email".into(), e);
    }
    if let Some(m) = &input.metadata {
        row.insert("metadata".into(), m.clone());
    }
    if let Some(l) = &input.locale {
        row.insert("locale".into(), json!(l));
    }
    let shipping = match &input.shipping_address {
        Some(Value::Object(a)) => Some(insert_address(pool, a).await?),
        Some(Value::String(id)) => Some(id.clone()),
        _ if region.countries.len() == 1 => {
            let mut a = Map::new();
            a.insert("country_code".into(), json!(region.countries[0]));
            Some(insert_address(pool, &a).await?)
        }
        _ => None,
    };
    if let Some(sid) = shipping {
        row.insert("shipping_address_id".into(), json!(sid));
    }
    if let Some(b) = match &input.billing_address {
        Some(Value::Object(a)) => Some(insert_address(pool, a).await?),
        Some(Value::String(id)) => Some(id.clone()),
        _ => None,
    } {
        row.insert("billing_address_id".into(), json!(b));
    }
    insert_row(pool, "cart", &row).await?;
    for mut item in rows {
        item.insert("id".into(), json!(ids::entity_id("cali")));
        item.insert("cart_id".into(), json!(cart_id));
        insert_row(pool, "cart_line_item", &item).await?;
    }
    set_taxes(pool, &cart_id, false).await?;
    update_promotions(pool, &cart_id, &input.promo_codes, PromoAction::Add).await?;
    Ok(cart_id)
}

/// Vstup úpravy košíku (ověřené tělo; `Option<Option<…>>` = chybí / `null`).
#[derive(Clone, Debug, Default)]
pub struct UpdateInput {
    pub region_id: Option<String>,
    pub email: Option<Option<String>>,
    pub billing_address: Option<Map<String, Value>>,
    pub shipping_address: Option<Map<String, Value>>,
    pub sales_channel_id: Option<Option<String>>,
    pub metadata: Option<Option<Value>>,
    pub promo_codes: Option<Vec<String>>,
    pub locale: Option<Option<String>>,
}

/// Uloží adresu: s `id` upraví tu existující, bez něj založí novou.
async fn upsert_address(pool: &PgPool, a: &Map<String, Value>) -> ApiResult<String> {
    match a.get("id").and_then(Value::as_str) {
        Some(id) => {
            let cur = sqlx::query("select * from cart_address where id = $1").bind(id).fetch_optional(pool).await?.map(|r| crate::db::row_json(&r));
            if let Some(cur) = cur {
                let mut ch = Map::new();
                for k in ADDRESS_FIELDS {
                    if let Some(v) = a.get(*k) {
                        ch.insert((*k).into(), v.clone());
                    }
                }
                update_row(pool, "cart_address", &cur, &ch).await?;
                Ok(id.to_string())
            } else {
                let mut a = a.clone();
                a.remove("id");
                insert_address(pool, &a).await
            }
        }
        None => insert_address(pool, a).await,
    }
}

/// `updateCartWorkflow`.
pub async fn update_cart(pool: &PgPool, cart_id: &str, input: &UpdateInput) -> ApiResult<()> {
    let g = must_load(pool, cart_id).await?;
    if g.completed() {
        return Err(completed_err(cart_id));
    }
    let sc_input: Option<Option<&str>> = match &input.sales_channel_id {
        Some(Some(id)) => Some(Some(id.as_str())),
        _ => g.str("sales_channel_id").map(Some),
    };
    let sc = find_sales_channel(pool, sc_input).await?;
    let email_for_customer: Option<String> = match &input.email {
        Some(Some(e)) => Some(e.clone()),
        _ => g.str("email").map(str::to_string),
    };
    let customer = find_or_create_customer(pool, g.str("customer_id"), email_for_customer.as_deref()).await?;
    let cur_region_id = g.str("region_id").map(str::to_string);
    let new_region = match &input.region_id {
        Some(id) => Some(region(pool, id).await?.ok_or_else(|| ApiError::NotFound(format!("Region id not found: {id}")))?),
        None => None,
    };
    let region_row = match &new_region {
        Some(r) => Some(r.clone()),
        None => match &cur_region_id {
            Some(id) => region(pool, id).await?,
            None => None,
        },
    };
    // Změna adresy, která mění daně (země, provincie, PSČ, město, id).
    let tax_changed = match &input.shipping_address {
        Some(next) => {
            let prev = g.shipping_address.as_ref();
            let changed = |k: &str, lower: bool| match next.get(k) {
                None => false,
                Some(v) => {
                    let nv = v.as_str().map(|x| if lower { x.to_lowercase() } else { x.to_string() });
                    let pv = prev.and_then(|p| s(p, k)).map(|x| if lower { x.to_lowercase() } else { x.to_string() });
                    nv != pv || (v.is_null() && pv.is_some())
                }
            };
            changed("id", false) || changed("country_code", true) || changed("province", false) || changed("postal_code", false) || changed("city", false)
        }
        None => false,
    };
    let region_is_new = region_row.as_ref().map(|r| r.id.clone()) != cur_region_id;
    let mut ship: Option<Option<Map<String, Value>>> = None;
    if let Some(addr) = &input.shipping_address {
        if let Some(cc) = addr.get("country_code").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            let Some(r) = &region_row else { return Err(invalid("Region is required")) };
            if !r.countries.iter().any(|c| c == cc) {
                return Err(invalid(format!("Country with code {cc} is not within region {}", r.name)));
            }
        }
        ship = Some(Some(addr.clone()));
    }
    if region_is_new {
        let r = region_row.as_ref().expect("nový region");
        if r.countries.len() == 1 {
            let mut a = Map::new();
            a.insert("country_code".into(), json!(r.countries[0]));
            ship = Some(Some(a));
        }
        let has_cc = matches!(&ship, Some(Some(a)) if a.get("country_code").and_then(Value::as_str).is_some_and(|c| !c.is_empty()));
        if !has_cc {
            ship = Some(None);
        }
    }
    // Zápis košíku.
    let mut ch = Map::new();
    if let Some(r) = &region_row {
        ch.insert("region_id".into(), json!(r.id));
        ch.insert("currency_code".into(), json!(r.currency_code));
    } else {
        ch.insert("region_id".into(), Value::Null);
        ch.insert("currency_code".into(), Value::Null);
    }
    if let Some(e) = &input.email {
        match &customer {
            Some(c) => {
                ch.insert("customer_id".into(), c.get("id").cloned().unwrap_or(Value::Null));
                let has_account = c.get("has_account").and_then(Value::as_bool).unwrap_or(false);
                let em = if has_account { e.clone().map(Value::String).unwrap_or(Value::Null) } else { c.get("email").cloned().unwrap_or(Value::Null) };
                ch.insert("email".into(), em);
            }
            None => {
                ch.insert("email".into(), e.clone().map(Value::String).unwrap_or(Value::Null));
            }
        }
    }
    if input.sales_channel_id.as_ref().is_some_and(|x| x.is_some()) {
        ch.insert("sales_channel_id".into(), json!(sc.id));
    }
    if let Some(m) = &input.metadata {
        ch.insert("metadata".into(), m.clone().unwrap_or(Value::Null));
    }
    if let Some(l) = &input.locale {
        ch.insert("locale".into(), l.clone().map(Value::String).unwrap_or(Value::Null));
    }
    match &ship {
        Some(Some(a)) => {
            let id = upsert_address(pool, a).await?;
            ch.insert("shipping_address_id".into(), json!(id));
        }
        Some(None) => {
            ch.insert("shipping_address_id".into(), Value::Null);
        }
        None => {}
    }
    if let Some(b) = &input.billing_address {
        let id = upsert_address(pool, b).await?;
        ch.insert("billing_address_id".into(), json!(id));
    }
    update_row(pool, "cart", &g.cart, &ch).await?;
    let region_updated = input.region_id.is_some() && input.region_id != cur_region_id;
    if region_updated {
        let custom: Vec<String> = sqlx::query_scalar("select id from cart_line_item where cart_id = $1 and is_custom_price and deleted_at is null")
            .bind(cart_id)
            .fetch_all(pool)
            .await?;
        soft_delete_items(pool, &custom).await?;
    }
    let locale_changed = matches!(&input.locale, Some(Some(l)) if Some(l.as_str()) != g.str("locale"));
    refresh(
        pool,
        cart_id,
        RefreshOpts { force: new_region.is_some() || locale_changed || tax_changed, promo_codes: input.promo_codes.clone(), ..Default::default() },
    )
    .await
}
