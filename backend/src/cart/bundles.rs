//! Balíčky (modul `bundled-product`) v košíku:
//!
//! - `POST /store/carts/:id/line-item-bundles` — `addBundleToCartWorkflow` +
//!   `prepareBundleCartDataStep`: balíček jde do košíku jako jednotlivé komponenty,
//!   u slevy / pevné ceny s vlastní cenou rozpočítanou podle podílu komponenty,
//!   metadata `bundle_*`, příznak „bez slev. kódů“ balíčku se promítne na komponenty.
//! - `DELETE /store/carts/:id/line-item-bundles/:bundle_id` — `removeBundleFromCartWorkflow`.
//!
//! Ceny variant jako `query.graph` s `QueryContext({ region_id, currency_code })` košíku.
//! Sklad tu Medusa nekontroluje (`inventory_quantity` se v grafu nenačítá) — kontroluje ho
//! až přidání do košíku (`confirmVariantInventoryWorkflow`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::{
    flows::{self, ItemInput},
    pricing,
    routes::{cart_response, object_body, raw, unsupported, V},
};
use crate::{
    error::{ApiError, ApiResult},
    AppState,
};

/// Komponenta balíčku (`bundle_item` + odkazy na výrobek a pevnou variantu).
#[derive(Clone, Debug)]
pub struct Item {
    pub row: Map<String, Value>,
    pub id: String,
    pub quantity: i64,
    pub display_order: i64,
    pub variant_mode: String,
    pub product_id: Option<String>,
    pub fixed_variant_id: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Bundle {
    pub row: Map<String, Value>,
    pub id: String,
    pub title: String,
    pub pricing_mode: String,
    pub discount_percentage: Value,
    pub product_id: Option<String>,
    pub items: Vec<Item>,
}

/// Balíčky podle id (nebo všechny), s komponentami a odkazy.
pub async fn load(pool: &PgPool, id: Option<&str>) -> Result<Vec<Bundle>, sqlx::Error> {
    let rows = sqlx::query("select * from bundle where deleted_at is null and ($1::text is null or id = $1)").bind(id).fetch_all(pool).await?;
    let mut out = Vec::new();
    for r in &rows {
        let row = crate::db::row_json(r);
        let bid: String = r.get("id");
        let product_id: Option<String> =
            sqlx::query_scalar("select product_id from bundledproduct_bundle_product_product where bundle_id = $1 and deleted_at is null limit 1")
                .bind(&bid)
                .fetch_optional(pool)
                .await?;
        let items = sqlx::query(
            "select i.*,
                    (select l.product_id from bundledproduct_bundle_item_product_product l where l.bundle_item_id = i.id and l.deleted_at is null limit 1) as __product_id,
                    (select l.product_variant_id from bundledproduct_bundle_item_product_product_variant l where l.bundle_item_id = i.id and l.deleted_at is null limit 1) as __variant_id
               from bundle_item i where i.bundle_id = $1 and i.deleted_at is null",
        )
        .bind(&bid)
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| {
            let mut row = crate::db::row_json(r);
            let product_id = row.remove("__product_id").and_then(|v| v.as_str().map(String::from));
            let fixed_variant_id = row.remove("__variant_id").and_then(|v| v.as_str().map(String::from));
            Item {
                id: row.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                quantity: row.get("quantity").and_then(Value::as_i64).unwrap_or(1),
                display_order: row.get("display_order").and_then(Value::as_i64).unwrap_or(0),
                variant_mode: row.get("variant_mode").and_then(Value::as_str).unwrap_or("customer_selects").to_string(),
                product_id,
                fixed_variant_id,
                row,
            }
        })
        .collect();
        out.push(Bundle {
            id: bid,
            title: r.get::<Option<String>, _>("title").unwrap_or_default(),
            pricing_mode: r.get::<Option<String>, _>("pricing_mode").unwrap_or_default(),
            discount_percentage: row.get("discount_percentage").cloned().unwrap_or(Value::Null),
            product_id,
            items,
            row,
        });
    }
    Ok(out)
}

/// Varianty výrobku (`product.variants`) — (id, název, sada cen).
async fn product_variants(pool: &PgPool, product_id: &str) -> Result<Vec<(String, Value, Option<String>)>, sqlx::Error> {
    Ok(sqlx::query(
        "select v.id, v.title, (select ps.price_set_id from product_variant_price_set ps where ps.variant_id = v.id and ps.deleted_at is null limit 1) as ps
           from product_variant v where v.product_id = $1 and v.deleted_at is null order by v.variant_rank, v.created_at, v.id",
    )
    .bind(product_id)
    .fetch_all(pool)
    .await?
    .iter()
    .map(|r| (r.get("id"), r.get::<Option<String>, _>("title").map(Value::String).unwrap_or(Value::Null), r.get("ps")))
    .collect())
}

/// `calculated_price.calculated_amount` sady cen v kontextu `{ region_id, currency_code }`.
pub async fn amount(pool: &PgPool, ps: Option<&str>, currency: &str, region: Option<&str>) -> Result<Option<f64>, sqlx::Error> {
    let Some(ps) = ps else { return Ok(None) };
    let available = pricing::rule_attributes(pool).await?;
    let ctx = pricing::PriceCtx {
        currency: currency.to_string(),
        region_id: region.map(str::to_string),
        quantity: None,
        attrs: pricing::cart_context_attrs(&json!({ "region_id": region }), &available),
        nums: vec![],
    };
    Ok(pricing::calculate(pool, ps, &ctx).await?.and_then(|c| c.get("calculated_amount").and_then(Value::as_f64)))
}

fn invalid(msg: impl Into<String>) -> ApiError {
    ApiError::Invalid(msg.into())
}

/// `Math.round` z JS.
fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

/// `prepareBundleCartDataStep` → položky pro `addToCartWorkflow`.
async fn prepare(pool: &PgPool, b: &Bundle, quantity: f64, selections: &[(String, String)], currency: &str, region: Option<&str>) -> ApiResult<Vec<ItemInput>> {
    if quantity.fract() != 0.0 || quantity < 1.0 {
        return Err(invalid("Bundle quantity must be a positive integer."));
    }
    let quantity = quantity as i64;
    if let Some((dup, _)) = selections.iter().enumerate().find(|(i, (id, _))| selections.iter().position(|(x, _)| x == id) != Some(*i)).map(|(_, s)| s) {
        return Err(invalid(format!("Bundle item {dup} was selected more than once.")));
    }
    if let Some((unknown, _)) = selections.iter().find(|(id, _)| !b.items.iter().any(|i| &i.id == id)) {
        return Err(invalid(format!("Bundle item {unknown} is not part of this bundle.")));
    }
    let mut sorted = b.items.clone();
    sorted.sort_by_key(|i| i.display_order);
    struct Resolved {
        item: Item,
        product_id: Value,
        variant_id: String,
        variant_title: Value,
        requested: i64,
        amount: f64,
    }
    let mut resolved = Vec::new();
    for item in sorted {
        let selected = selections.iter().find(|(id, _)| *id == item.id).map(|(_, v)| v.clone());
        let variant_id = if item.variant_mode == "fixed_variant" { item.fixed_variant_id.clone() } else { selected.clone() };
        let Some(variant_id) = variant_id.filter(|v| !v.is_empty()) else {
            return Err(invalid(if item.variant_mode == "fixed_variant" {
                format!("Bundle item {} has no configured fixed variant.", item.id)
            } else {
                format!("No variant selected for bundle item {}.", item.id)
            }));
        };
        if item.variant_mode == "fixed_variant" && selected.as_ref().is_some_and(|s| *s != variant_id) {
            return Err(invalid(format!("Bundle item {} uses a fixed variant and cannot be overridden.", item.id)));
        }
        let variants = match &item.product_id {
            Some(p) => product_variants(pool, p).await?,
            None => vec![],
        };
        let Some((_, title, ps)) = variants.into_iter().find(|(id, _, _)| *id == variant_id) else {
            return Err(invalid(format!("Variant {variant_id} is invalid for bundle item {}.", item.id)));
        };
        let Some(amount) = amount(pool, ps.as_deref(), currency, region).await? else {
            return Err(invalid(format!("Variant {variant_id} has no price for this cart.")));
        };
        resolved.push(Resolved {
            requested: item.quantity * quantity,
            product_id: item.product_id.clone().map(Value::String).unwrap_or(Value::Null),
            variant_id,
            variant_title: title,
            amount,
            item,
        });
    }
    let component_total: f64 = resolved.iter().map(|r| r.amount * r.item.quantity as f64).sum();
    let mut target = component_total;
    if b.pricing_mode == "component_sum_discount" {
        let pct = b.discount_percentage.as_f64().unwrap_or(0.0);
        target = js_round(component_total * (1.0 - pct / 100.0));
    } else if b.pricing_mode == "fixed_price" {
        let first = match &b.product_id {
            Some(p) => product_variants(pool, p).await?.into_iter().next(),
            None => None,
        };
        let fixed = match first {
            Some((_, _, ps)) => amount(pool, ps.as_deref(), currency, region).await?,
            None => None,
        };
        let Some(fixed) = fixed else {
            return Err(invalid("The bundle has no fixed price for this cart."));
        };
        target = fixed;
    }
    let not_discountable = match &b.product_id {
        Some(p) => sqlx::query_scalar::<_, Option<bool>>("select discountable from product where id = $1 and deleted_at is null")
            .bind(p)
            .fetch_optional(pool)
            .await?
            .flatten()
            == Some(false),
        None => false,
    };
    let group = crate::ids::uuid_v4();
    Ok(resolved
        .into_iter()
        .map(|r| {
            let unit_price = if b.pricing_mode == "component_sum" {
                None
            } else if component_total > 0.0 {
                Some(js_round(r.amount * (target / component_total)).max(0.0))
            } else {
                Some(0.0)
            };
            let num = crate::db::num_json;
            ItemInput {
                variant_id: Some(r.variant_id.clone()),
                quantity: r.requested,
                unit_price,
                is_discountable: if not_discountable { Some(false) } else { None },
                requires_shipping: None,
                metadata: Some(json!({
                    "bundle_id": b.id,
                    "bundle_title": b.title,
                    "bundle_group_id": group,
                    "bundle_quantity": quantity,
                    "bundle_item_id": r.item.id,
                    "bundle_item_order": r.item.display_order,
                    "bundle_item_quantity": r.item.quantity,
                    "bundle_variant_mode": r.item.variant_mode,
                    "bundle_selected_variant_id": r.variant_id,
                    "bundle_selected_variant_title": r.variant_title,
                    "bundle_component_product_id": r.product_id,
                    "bundle_pricing_mode": b.pricing_mode,
                    "bundle_discount_percentage": b.discount_percentage,
                    "bundle_component_unit_price": num(r.amount),
                    "bundle_target_price": num(target),
                })),
            }
        })
        .collect())
}


/// `POST /store/carts/:id/line-item-bundles`.
pub async fn add(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let b = object_body(&r.body)?;
        let o = b.as_object().cloned().unwrap_or_default();
        let mut v = V::new(&b);
        v.string(o.get("bundle_id"), "bundle_id", true, false);
        v.number(o.get("quantity"), "quantity", false, None);
        let mut selections = Vec::new();
        match o.get("items") {
            None => {}
            Some(Value::Array(list)) => {
                for (i, it) in list.iter().enumerate() {
                    match it {
                        Value::Object(m) => {
                            v.string(m.get("item_id"), &format!("items, {i}, item_id"), true, false);
                            v.string(m.get("variant_id"), &format!("items, {i}, variant_id"), true, false);
                            selections.push((
                                m.get("item_id").and_then(Value::as_str).unwrap_or("").to_string(),
                                m.get("variant_id").and_then(Value::as_str).unwrap_or("").to_string(),
                            ));
                        }
                        other => v.expected(&format!("items, {i}"), "object", other),
                    }
                }
            }
            Some(other) => v.expected("items", "array", other),
        }
        v.finish()?;
        let cart = sqlx::query("select c.region_id, c.currency_code from cart c where c.id = $1 and c.deleted_at is null")
            .bind(&id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| ApiError::NotFound(format!("Cart id not found: {id}")))?;
        let region: Option<String> = cart.get("region_id");
        let currency: String = cart.get::<Option<String>, _>("currency_code").unwrap_or_default();
        let bundle_id = o.get("bundle_id").and_then(Value::as_str).unwrap_or("").to_string();
        let bundle = load(&state.db, Some(&bundle_id))
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::NotFound(format!("Bundle id not found: {bundle_id}")))?;
        // `quantity || 1` (0 → 1).
        let quantity = o.get("quantity").and_then(Value::as_f64).filter(|q| *q != 0.0 && !q.is_nan()).unwrap_or(1.0);
        let inputs = prepare(&state.db, &bundle, quantity, &selections, &currency, region.as_deref()).await?;
        flows::add_items(&state.db, &id, &inputs).await?;
        ApiResult::Ok(Some(json!({ "cart": cart_response(&state, &id, Some("id,items.*")).await? })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

/// Košík jako `query.graph` s `["*", "items.*"]`: sloupce košíku, adresy jen jako `{id}`
/// (prázdný cizí klíč = vztah `null` a klíč `*_id` chybí), položky bez slev a součtů.
async fn star_cart(state: &AppState, id: &str) -> ApiResult<Value> {
    let Some(row) = sqlx::query("select * from cart where id = $1 and deleted_at is null").bind(id).fetch_optional(&state.db).await? else {
        return Ok(Value::Null);
    };
    let mut cart = crate::db::row_json(&row);
    for rel in ["shipping_address", "billing_address"] {
        let fk = format!("{rel}_id");
        match cart.get(&fk).and_then(Value::as_str).map(str::to_string) {
            Some(a) => {
                cart.insert(rel.into(), json!({ "id": a }));
            }
            None => {
                cart.remove(&fk);
                cart.insert(rel.into(), Value::Null);
            }
        }
    }
    let with_items = cart_response(state, id, Some("id,items.*")).await?;
    cart.insert("items".into(), with_items.get("items").cloned().unwrap_or_else(|| json!([])));
    Ok(Value::Object(cart))
}

/// `DELETE /store/carts/:id/line-item-bundles/:bundle_id`.
pub async fn remove(State(state): State<Arc<AppState>>, Path((id, bundle_id)): Path<(String, String)>, req: Request) -> Response {
    let _r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let exists: bool = sqlx::query_scalar("select exists(select 1 from cart where id = $1 and deleted_at is null)").bind(&id).fetch_one(&state.db).await?;
        if !exists {
            return Err(ApiError::NotFound(format!("Cart id not found: {id}")));
        }
        let ids: Vec<String> = sqlx::query_scalar(
            "select id from cart_line_item where cart_id = $1 and deleted_at is null and metadata->>'bundle_id' = $2 and jsonb_typeof(metadata->'bundle_id') = 'string'",
        )
        .bind(&id)
        .bind(&bundle_id)
        .fetch_all(&state.db)
        .await?;
        flows::delete_items(&state.db, &id, &ids).await?;
        ApiResult::Ok(Some(json!({ "cart": star_cart(&state, &id).await? })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}
