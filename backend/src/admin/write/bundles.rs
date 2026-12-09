//! Sady (`/admin/bundled-products`) — `createBundledProductWorkflow`,
//! `updateBundledProductWorkflow`, `deleteBundledProductWorkflow` (`backend/src/workflows`,
//! modul `bundled-product`, odkazy `bundle ↔ product`, `bundle_item ↔ product`,
//! `bundle_item ↔ product_variant`).
//!
//! - **Založení**: kontrola definice (`validateBundleDefinitionStep`: výrobky existují, pevná
//!   varianta patří výrobku, sleva 0–100), sada a její položky (id bez předpony, pořadí =
//!   `display_order ?? index`), výrobek sady přes `createProductsWorkflow` (výchozí prodejní
//!   kanál obchodu + `metadata.is_bundle`), odkazy (`link_…`). Odpověď = `query.graph` sady.
//! - **Úprava**: záznam sady (jen zadaná pole), výrobek přes `updateProductsWorkflow` (háček
//!   `productsUpdated` srovná název sady), položky nahradit (`replaceBundleItemsStep`: staré
//!   odkazy a položky pryč, nové položky + odkazy). Odpověď = sada s fotkami výrobku.
//! - **Smazání**: odkazy sady natvrdo (`dismissRemoteLinkStep`), výrobek sady
//!   (`deleteProductsWorkflow`), položky a sada natvrdo (`deleteBundleItems`/`deleteBundles`).
//!
//! Tělo mimo zod (hlášky zodu), neexistující sada a výrobek, který Rust neumí založit
//! (`create_supported`), → Medusa.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{patch, post},
    Json, Router,
};
use serde_json::{json, Value};

use super::{
    events,
    products::{self, raw},
    wdb::{self, Obj},
};
use crate::{
    error::{ApiError, ApiResult},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/bundled-products", post(create)).route("/admin/bundled-products/{id}", patch(update).delete(delete))
}

const CREATE_FIELDS: &str = "*,product.*,items.*,items.product.*,items.product_variant.*";
const UPDATE_FIELDS: &str = "*,product.*,product.images.*,items.*,items.product.*,items.product_variant.*";

/// Položka definice (po zodu: `fixed_variant_id = fixed_variant_id || variant_id || null`).
#[derive(Clone)]
struct Item {
    product_id: String,
    quantity: i64,
    display_order: Option<i64>,
    variant_mode: String,
    fixed_variant_id: Option<String>,
}

fn int(v: &Value) -> Option<i64> {
    v.as_f64().filter(|n| n.fract() == 0.0 && n.abs() < 9.0e15).map(|n| n as i64)
}

/// `items` ze zodu (create i patch); `None` = zod by odmítl (→ Medusa).
fn parse_items(v: &Value) -> Option<Vec<Item>> {
    let a = v.as_array()?;
    let mut out = Vec::new();
    for (i, it) in a.iter().enumerate() {
        let o = it.as_object()?;
        let product_id = o.get("product_id")?.as_str()?.to_string();
        let quantity = int(o.get("quantity")?).filter(|q| *q > 0)?;
        let display_order = match o.get("display_order") {
            None => None,
            Some(v) => Some(int(v).filter(|n| *n >= 0)?),
        };
        let variant_mode = match o.get("variant_mode") {
            None => "customer_selects".to_string(),
            Some(Value::String(m)) if m == "customer_selects" || m == "fixed_variant" => m.clone(),
            _ => return None,
        };
        let opt_str = |k: &str| -> Option<Option<String>> {
            match o.get(k) {
                None | Some(Value::Null) => Some(None),
                Some(Value::String(s)) => Some(Some(s.clone())),
                _ => None,
            }
        };
        let fixed = opt_str("fixed_variant_id")?;
        let alias = opt_str("variant_id")?;
        let _ = i;
        // `item.fixed_variant_id || item.variant_id || null` (prázdný text = nic).
        let fixed_variant_id = fixed.filter(|s| !s.is_empty()).or(alias.filter(|s| !s.is_empty()));
        out.push(Item { product_id, quantity, display_order, variant_mode, fixed_variant_id });
    }
    Some(out)
}

/// `pricing_mode` / `discount_percentage` ze zodu: `Some(Err)` = neplatné (→ Medusa).
fn pricing_mode(b: &Obj) -> Result<Option<String>, ()> {
    match b.get("pricing_mode") {
        None => Ok(None),
        Some(Value::String(m)) if matches!(m.as_str(), "component_sum" | "component_sum_discount" | "fixed_price") => Ok(Some(m.clone())),
        _ => Err(()),
    }
}

fn discount(b: &Obj) -> Result<Option<Value>, ()> {
    match b.get("discount_percentage") {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(Value::Null)),
        Some(v) => match v.as_f64() {
            Some(n) if n > 0.0 && n < 100.0 => Ok(Some(v.clone())),
            _ => Err(()),
        },
    }
}

/// `validateBundleDefinitionStep` — chyby 400 jako Medusa.
async fn validate_definition(state: &AppState, mode: Option<&str>, discount: Option<&Value>, items: &[Item]) -> ApiResult<()> {
    if items.is_empty() {
        return Err(ApiError::Invalid("A bundle must contain at least one product.".into()));
    }
    if mode == Some("component_sum_discount") {
        let ok = discount.and_then(Value::as_f64).is_some_and(|n| n.is_finite() && n > 0.0 && n < 100.0);
        if !ok {
            return Err(ApiError::Invalid("A component-sum discount must be greater than 0 and lower than 100.".into()));
        }
    }
    let mut ids: Vec<String> = Vec::new();
    for i in items {
        if !ids.contains(&i.product_id) {
            ids.push(i.product_id.clone());
        }
    }
    let rows = sqlx::query("select p.id, coalesce(array_agg(v.id) filter (where v.id is not null), '{}') as variants from product p left join product_variant v on v.product_id = p.id and v.deleted_at is null where p.id = any($1) and p.deleted_at is null group by p.id")
        .bind(&ids)
        .fetch_all(&state.db)
        .await?;
    use sqlx::Row;
    let found: Vec<(String, Vec<String>)> = rows.iter().map(|r| (r.get::<String, _>("id"), r.get::<Vec<String>, _>("variants"))).collect();
    for i in items {
        let Some((_, variants)) = found.iter().find(|(id, _)| *id == i.product_id) else {
            return Err(ApiError::Invalid(format!("Product {} does not exist.", i.product_id)));
        };
        if i.variant_mode == "fixed_variant" {
            let Some(v) = &i.fixed_variant_id else {
                return Err(ApiError::Invalid(format!("Bundle item for product {} requires a fixed variant.", i.product_id)));
            };
            if !variants.contains(v) {
                return Err(ApiError::Invalid(format!("Variant {v} does not belong to product {}.", i.product_id)));
            }
        } else if i.fixed_variant_id.is_some() {
            return Err(ApiError::Invalid("A customer-selectable bundle item cannot define fixed_variant_id.".into()));
        }
    }
    Ok(())
}

/// Položky sady + odkazy (`createBundleItemsStep` + `create-bundle-product-items-links`).
async fn insert_items(tx: &mut sqlx::PgConnection, bundle_id: &str, items: &[Item]) -> ApiResult<()> {
    for (i, it) in items.iter().enumerate() {
        let id = crate::ids::ulid();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("bundle_id".into(), json!(bundle_id));
        row.insert("quantity".into(), json!(it.quantity));
        row.insert("display_order".into(), json!(it.display_order.unwrap_or(i as i64)));
        row.insert("variant_mode".into(), json!(it.variant_mode));
        wdb::insert(tx, "bundle_item", &row).await?;
        wdb::link_create(tx, "bundledproduct_bundle_item_product_product", "link", ("bundle_item_id", &id), ("product_id", &it.product_id), &Obj::new()).await?;
        if it.variant_mode == "fixed_variant" {
            if let Some(v) = &it.fixed_variant_id {
                wdb::link_create(tx, "bundledproduct_bundle_item_product_product_variant", "link", ("bundle_item_id", &id), ("product_variant_id", v), &Obj::new()).await?;
            }
        }
    }
    Ok(())
}

// ── založení ────────────────────────────────────────────────────────────────────

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(b) = raw.json() else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let title = b.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string);
    let (Some(title), Ok(mode), Ok(disc), Some(items), Some(product)) =
        (title, pricing_mode(&b), discount(&b), b.get("items").and_then(parse_items), b.get("product").and_then(Value::as_object).cloned())
    else {
        return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response();
    };
    let mode = mode.unwrap_or_else(|| "component_sum".into());
    let disc = disc.unwrap_or(Value::Null);
    // `superRefine`: sleva u component_sum_discount, pevná položka s variantou; `items.min(1)`.
    if items.is_empty() || (mode == "component_sum_discount" && !disc.as_f64().is_some_and(|n| n != 0.0)) || items.iter().any(|i| i.variant_mode == "fixed_variant" && i.fixed_variant_id.is_none()) {
        return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response();
    }
    // Výrobek sady: metadata.is_bundle + výchozí prodejní kanál obchodu.
    let mut product = product;
    let mut meta = product.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
    meta.insert("is_bundle".into(), json!(true));
    product.insert("metadata".into(), Value::Object(meta));
    let channel: Option<String> = match sqlx::query_scalar("select default_sales_channel_id from store where deleted_at is null order by id limit 1").fetch_optional(&state.db).await {
        Ok(c) => c.flatten(),
        Err(e) => return ApiError::Db(e).into_response(),
    };
    if let Some(c) = &channel {
        product.insert("sales_channels".into(), json!([{ "id": c }]));
    }
    if !products::create_supported(&product) || !products::create_targets_exist(&state, &product).await {
        return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response();
    }
    if let Err(e) = validate_definition(&state, Some(&mode), Some(&disc), &items).await {
        return e.into_response();
    }
    let r: ApiResult<Option<String>> = async {
        let Some((pid, ev)) = products::create_product(&state, &product).await? else { return Ok(None) };
        let mut tx = state.db.begin().await?;
        let bid = crate::ids::ulid();
        let mut row = Obj::new();
        row.insert("id".into(), json!(bid));
        row.insert("title".into(), json!(title));
        row.insert("pricing_mode".into(), json!(mode));
        row.insert("discount_percentage".into(), disc.clone());
        wdb::insert(&mut tx, "bundle", &row).await?;
        insert_items(&mut tx, &bid, &items).await?;
        wdb::link_create(&mut tx, "bundledproduct_bundle_product_product", "link", ("bundle_id", &bid), ("product_id", &pid), &Obj::new()).await?;
        tx.commit().await?;
        events::emit(&state, ev);
        Ok(Some(bid))
    }
    .await;
    match r {
        Ok(Some(bid)) => match crate::admin::native::bundle_by_id(&state.db, &bid, CREATE_FIELDS).await {
            Ok(v) => (StatusCode::CREATED, Json(json!({ "bundled_product": v }))).into_response(),
            Err(e) => e.into_response(),
        },
        Ok(None) => crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── úprava ──────────────────────────────────────────────────────────────────────

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(b) = raw.json() else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let title = match b.get("title") {
        None => None,
        Some(Value::String(t)) if !t.is_empty() => Some(t.clone()),
        _ => return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response(),
    };
    let (Ok(mode), Ok(disc)) = (pricing_mode(&b), discount(&b)) else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
    let items = match b.get("items") {
        None => None,
        Some(v) => match parse_items(v) {
            Some(i) => Some(i),
            None => return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response(),
        },
    };
    let product = match b.get("product") {
        None => None,
        Some(Value::Object(p)) => Some(p.clone()),
        _ => return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response(),
    };
    // `title ?? product.title` (route).
    let title = title.or_else(|| product.as_ref().and_then(|p| p.get("title")).and_then(Value::as_str).map(str::to_string));
    let existing: Option<Option<String>> = match sqlx::query_scalar::<_, Option<String>>(
        "select (select l.product_id from bundledproduct_bundle_product_product l join product p on p.id = l.product_id and p.deleted_at is null
                  where l.bundle_id = b.id and l.deleted_at is null order by l.id limit 1)
           from bundle b where b.id = $1 and b.deleted_at is null",
    )
    .bind(&id)
    .fetch_optional(&state.db)
    .await
    {
        Ok(v) => v,
        Err(e) => return ApiError::Db(e).into_response(),
    };
    // Neexistující sada (`throwIfKeyNotFound` kroku `get-existing-bundle`).
    let Some(product_id) = existing else { return ApiError::NotFound(format!("Bundle id not found: {id}")).into_response() };
    if let Some(p) = &product {
        let Some(pid) = &product_id else { return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response() };
        if !products::check(p, &products::update_schema()) || !products::supported_update(&state, pid, p).await {
            return crate::error::ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response();
        }
    }
    if let Some(items) = &items {
        if let Err(e) = validate_definition(&state, mode.as_deref(), disc.as_ref(), items).await {
            return e.into_response();
        }
    }
    let r: ApiResult<()> = async {
        // `updateBundleRecordStep`: jen zadaná pole.
        let mut tx = state.db.begin().await?;
        let cur = wdb::get(&mut tx, "bundle", &id).await?.unwrap_or_default();
        let mut ch = Obj::new();
        if let Some(t) = &title {
            ch.insert("title".into(), json!(t));
        }
        if let Some(m) = &mode {
            ch.insert("pricing_mode".into(), json!(m));
        }
        if let Some(d) = &disc {
            ch.insert("discount_percentage".into(), d.clone());
        }
        wdb::update(&mut tx, "bundle", &cur, &ch).await?;
        tx.commit().await?;
        // `updateProductsWorkflow` (+ háček: název sady = název výrobku).
        if let (Some(p), Some(pid)) = (&product, &product_id) {
            if let Some(ev) = products::update_product(&state, pid, p).await? {
                events::emit(&state, ev);
            }
        }
        if let Some(items) = &items {
            let mut tx = state.db.begin().await?;
            let old = wdb::strings(&mut tx, "select id from bundle_item where bundle_id = $1[1] and deleted_at is null", &[id.clone()]).await?;
            // `remoteLink.delete(previousLinks)` odkazy starých položek nezmění (naměřeno: řádky
            // zůstanou živé, jen ukazují na smazanou položku) — Rust je nechává také.
            wdb::hard_delete_ids(&mut tx, "bundle_item", &old).await?;
            insert_items(&mut tx, &id, items).await?;
            tx.commit().await?;
        }
        Ok(())
    }
    .await;
    match r {
        Ok(()) => match crate::admin::native::bundle_by_id(&state.db, &id, UPDATE_FIELDS).await {
            Ok(v) => Json(json!({ "bundled_product": v })).into_response(),
            Err(e) => e.into_response(),
        },
        Err(e) => e.into_response(),
    }
}

// ── smazání ─────────────────────────────────────────────────────────────────────

async fn delete(State(state): State<Arc<AppState>>, Path(id): Path<String>, _req: Request) -> Response {
    let exists: bool = match sqlx::query_scalar("select exists(select 1 from bundle where id = $1 and deleted_at is null)").bind(&id).fetch_one(&state.db).await {
        Ok(e) => e,
        Err(e) => return ApiError::Db(e).into_response(),
    };
    if !exists {
        return ApiError::NotFound(format!("Bundle id not found: {id}")).into_response();
    }
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        let items = wdb::strings(&mut tx, "select id from bundle_item where bundle_id = $1[1] and deleted_at is null", &[id.clone()]).await?;
        let product: Option<String> = sqlx::query_scalar(
            "select l.product_id from bundledproduct_bundle_product_product l join product p on p.id = l.product_id and p.deleted_at is null
              where l.bundle_id = $1 and l.deleted_at is null order by l.id limit 1",
        )
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
        // `dismissRemoteLinkStep`: odkazy položek (na výrobek i variantu) a sady — měkce.
        for t in ["bundledproduct_bundle_item_product_product", "bundledproduct_bundle_item_product_product_variant"] {
            sqlx::query(&format!("update {t} set deleted_at = now(), updated_at = now() where bundle_item_id = any($1) and deleted_at is null")).bind(&items).execute(&mut *tx).await?;
        }
        sqlx::query("update bundledproduct_bundle_product_product set deleted_at = now(), updated_at = now() where bundle_id = $1 and deleted_at is null").bind(&id).execute(&mut *tx).await?;
        tx.commit().await?;
        if let Some(pid) = &product {
            let ev = products::delete_product(&state, pid).await?;
            events::emit(&state, ev);
        }
        let mut tx = state.db.begin().await?;
        wdb::hard_delete_ids(&mut tx, "bundle_item", &items).await?;
        wdb::hard_delete_ids(&mut tx, "bundle", std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => Json(json!({ "id": id, "deleted": true, "object": "bundled_product" })).into_response(),
        Err(e) => e.into_response(),
    }
}
