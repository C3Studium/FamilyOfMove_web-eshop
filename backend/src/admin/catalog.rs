//! Katalog v adminu: výrobky, varianty, kategorie.
//!
//! - ceny variant: `prices` = `price_set.prices` v pevném tvaru (`remapVariantResponse`),
//!   viz `graph::Kind::VariantPrices`,
//! - `inventory_quantity` = celková dostupnost přes všechny sklady
//!   (`getTotalVariantAvailability`), jen u variant s `manage_inventory`,
//! - stromy kategorií (`include_descendants_tree` / `include_ancestors_tree`): celé entity
//!   z identitní mapy jako `buildProductCategoriesWithTree` (admin díl 7).

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{Map, Value};
use sqlx::{PgPool, Row};

use super::{
    list_rows, not_found, retrieve_row, single, Cfg, NotFound,
    query::{boolean, date, proxied, proxied_if_true, sub, text, FilterDef, QueryError, Q},
};
use crate::{store::catalog::query_pairs, store::inventory, AppState};

const DATES: [FilterDef; 3] = [date("created_at"), date("updated_at"), date("deleted_at")];

pub static PRODUCTS: Cfg = Cfg {
    entity: "product",
    plural: "products",
    single: "product",
    defaults: &[
        "id", "title", "subtitle", "status", "external_id", "description", "handle", "is_giftcard", "discountable", "thumbnail", "collection_id",
        "type_id", "weight", "length", "height", "width", "hs_code", "origin_country", "mid_code", "material", "created_at", "updated_at",
        "deleted_at", "metadata", "*type", "*collection", "*options", "*options.values", "*tags", "*images", "*variants", "*variants.prices",
        "variants.prices.price_rules.value", "variants.prices.price_rules.attribute", "*variants.options", "*variants.images", "*sales_channels",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[
        proxied("variants"), text("status"),
        sub(
            "price_list_id",
            "{a}.id in (select v.product_id from product_variant v join product_variant_price_set l on l.variant_id = v.id and l.deleted_at is null \
             join price p on p.price_set_id = l.price_set_id and p.deleted_at is null where v.deleted_at is null and p.price_list_id = any($X))",
        ),
        sub("sales_channel_id", "{a}.id in (select l.product_id from product_sales_channel l where l.deleted_at is null and l.sales_channel_id = any($X))"),
        Q, text("id"), text("title"), text("handle"), boolean("is_giftcard"),
        sub("category_id", "{a}.id in (select l.product_id from product_category_product l join product_category c on c.id = l.product_category_id and c.deleted_at is null where c.id = any($X))"),
        proxied("option_id"), proxied("option_value_id"), text("external_id"), text("collection_id"),
        sub("tag_id", "{a}.id in (select l.product_id from product_tags l join product_tag g on g.id = l.product_tag_id and g.deleted_at is null where g.id = any($X))"),
        text("type_id"), DATES[0], DATES[1], DATES[2],
    ],
    not_found: NotFound::Msg("Product not found"),
};

pub static PRODUCT_VARIANTS: Cfg = Cfg {
    entity: "product_variant",
    plural: "variants",
    single: "variant",
    defaults: &[
        "id", "title", "sku", "thumbnail", "barcode", "ean", "upc", "allow_backorder", "manage_inventory", "hs_code", "origin_country", "mid_code",
        "material", "weight", "length", "height", "width", "metadata", "variant_rank", "product_id", "created_at", "updated_at", "deleted_at",
        "*product", "*prices", "*options", "prices.price_rules.value", "prices.price_rules.attribute",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[
        Q, text("id"), boolean("manage_inventory"), boolean("allow_backorder"), text("sku"), text("ean"), text("upc"), text("barcode"),
        DATES[0], DATES[1], DATES[2],
    ],
    not_found: NotFound::Empty,
};

/// Varianty jednoho výrobku (`/admin/products/:id/variants`) — výchozí pole bez `*product`.
pub static PRODUCT_VARIANTS_OF_PRODUCT: Cfg = Cfg {
    entity: "product_variant",
    plural: "variants",
    single: "variant",
    defaults: &[
        "id", "title", "sku", "thumbnail", "barcode", "ean", "upc", "allow_backorder", "manage_inventory", "hs_code", "origin_country", "mid_code",
        "material", "weight", "length", "height", "width", "metadata", "variant_rank", "product_id", "created_at", "updated_at", "deleted_at",
        "*prices", "*options", "prices.price_rules.value", "prices.price_rules.attribute",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[
        Q, text("id"), boolean("manage_inventory"), boolean("allow_backorder"), text("sku"), text("ean"), text("upc"), text("barcode"),
        DATES[0], DATES[1], DATES[2],
    ],
    not_found: NotFound::Msg("Variant with id: {id} not found"),
};

pub static PRODUCT_CATEGORIES: Cfg = Cfg {
    entity: "product_category",
    plural: "product_categories",
    single: "product_category",
    defaults: &[
        "id", "name", "description", "handle", "is_active", "is_internal", "rank", "external_id", "parent_category_id", "created_at", "updated_at",
        "metadata", "*parent_category", "*category_children",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[
        Q, text("id"), text("description"), text("handle"), text("parent_category_id"), text("external_id"),
        proxied_if_true("include_ancestors_tree"), proxied_if_true("include_descendants_tree"), boolean("is_internal"), boolean("is_active"),
        DATES[0], DATES[1], DATES[2],
    ],
    not_found: NotFound::Msg("Product category with id: {id} was not found"),
};

/// Detail kategorie: jen `fields` a stromy.
const CATEGORY_RETRIEVE_PARAMS: &[FilterDef] = &[proxied_if_true("include_ancestors_tree"), proxied_if_true("include_descendants_tree")];

fn wants_inventory_quantity(raw: &[(String, String)]) -> bool {
    raw.iter().any(|(k, v)| k == "fields" && v.contains("inventory_quantity"))
}

/// Celková dostupnost variant přes všechny sklady (bez ohledu na kanál).
async fn total_availability(pool: &PgPool, variant_ids: &[String]) -> Result<HashMap<String, Option<i64>>, sqlx::Error> {
    let mut out = HashMap::new();
    if variant_ids.is_empty() {
        return Ok(out);
    }
    let links = sqlx::query(
        "select l.variant_id, l.required_quantity, l.inventory_item_id, (ii.id is not null) as alive \
         from product_variant_inventory_item l \
         left join inventory_item ii on ii.id = l.inventory_item_id and ii.deleted_at is null \
         where l.variant_id = any($1) and l.deleted_at is null",
    )
    .bind(variant_ids)
    .fetch_all(pool)
    .await?;
    let item_ids: Vec<String> = links.iter().map(|r| r.get::<String, _>("inventory_item_id")).collect();
    let level_rows = sqlx::query(
        "select inventory_item_id, location_id, (stocked_quantity - reserved_quantity)::float8 as available \
         from inventory_level where inventory_item_id = any($1) and deleted_at is null",
    )
    .bind(&item_ids)
    .fetch_all(pool)
    .await?;
    let mut levels: HashMap<String, Vec<(String, f64)>> = HashMap::new();
    let mut locations: HashSet<String> = HashSet::new();
    for r in &level_rows {
        let loc: String = r.get("location_id");
        locations.insert(loc.clone());
        levels.entry(r.get("inventory_item_id")).or_default().push((loc, r.get::<Option<f64>, _>("available").unwrap_or(0.0)));
    }
    let mut by_variant: HashMap<String, Vec<inventory::Link>> = HashMap::new();
    for r in &links {
        let item: String = r.get("inventory_item_id");
        let alive: bool = r.get("alive");
        by_variant.entry(r.get("variant_id")).or_default().push(inventory::Link {
            required_quantity: r.get::<i32, _>("required_quantity") as f64,
            levels: alive.then(|| levels.get(&item).cloned().unwrap_or_default()),
        });
    }
    for id in variant_ids {
        out.insert(id.clone(), by_variant.get(id).and_then(|l| inventory::availability(l, &locations)));
    }
    Ok(out)
}

/// `inventory_quantity` k variantám s `manage_inventory: true` (jinak beze změny).
async fn add_inventory_quantity(pool: &PgPool, variants: &mut [Value]) -> Result<(), sqlx::Error> {
    let ids: Vec<String> = variants.iter().filter_map(|v| v.get("id").and_then(Value::as_str).map(String::from)).collect();
    let avail = total_availability(pool, &ids).await?;
    for v in variants.iter_mut() {
        if v.get("manage_inventory") != Some(&Value::Bool(true)) {
            continue;
        }
        let q = v.get("id").and_then(Value::as_str).and_then(|id| avail.get(id).cloned()).flatten();
        if let Value::Object(m) = v {
            m.insert("inventory_quantity".into(), q.map(Value::from).unwrap_or(Value::Null));
        }
    }
    Ok(())
}

fn list_json(key: &str, items: Vec<Value>, count: i64, offset: i64, limit: i64) -> Response {
    let mut m = Map::new();
    m.insert(key.into(), Value::Array(items));
    m.insert("count".into(), Value::from(count));
    m.insert("offset".into(), Value::from(offset));
    m.insert("limit".into(), Value::from(limit));
    Json(Value::Object(m)).into_response()
}

/// Seznam variant (všech, nebo jednoho výrobku) s `inventory_quantity`.
async fn variants_list(state: Arc<AppState>, cfg: &'static Cfg, product_id: Option<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let extra = product_id.map(|id| format!("{{a}}.product_id = '{}'", id.replace('\'', "''")));
    match list_rows(&state, cfg, &raw, extra).await {
        Ok((mut items, count, offset, limit)) => {
            if wants_inventory_quantity(&raw) {
                if let Err(e) = add_inventory_quantity(&state.db, &mut items).await {
                    return crate::error::ApiError::Db(e).into_response();
                }
            }
            list_json(cfg.plural, items, count, offset, limit)
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

async fn product_variants(State(s): State<Arc<AppState>>, req: Request) -> Response {
    variants_list(s, &PRODUCT_VARIANTS, None, req).await
}

async fn variants_of_product(State(s): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    variants_list(s, &PRODUCT_VARIANTS_OF_PRODUCT, Some(id), req).await
}

/// `GET /admin/products/:id/variants/:variant_id`.
async fn variant_of_product(State(state): State<Arc<AppState>>, Path((pid, vid)): Path<(String, String)>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let extra = format!("{{a}}.product_id = '{}' and {{a}}.id = '{}'", pid.replace('\'', "''"), vid.replace('\'', "''"));
    match list_rows(&state, &PRODUCT_VARIANTS_OF_PRODUCT, &raw, Some(extra)).await {
        Ok((mut items, ..)) => {
            if wants_inventory_quantity(&raw) {
                if let Err(e) = add_inventory_quantity(&state.db, &mut items).await {
                    return crate::error::ApiError::Db(e).into_response();
                }
            }
            match items.into_iter().next() {
                Some(v) => single("variant", v),
                None => not_found(PRODUCT_VARIANTS_OF_PRODUCT.not_found, &vid),
            }
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

async fn products_list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    super::list(state, &PRODUCTS, req).await
}

async fn product_retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    super::retrieve(state, &PRODUCTS, id, req).await
}

/// Kategorie vyhovuje `q`? (Každé slovo v názvu, popisu nebo handle, bez ohledu na velikost.)
fn category_matches(c: &Value, tokens: &[String]) -> bool {
    tokens.iter().all(|t| {
        ["name", "description", "handle"].iter().any(|k| c.get(*k).and_then(Value::as_str).is_some_and(|v| v.to_lowercase().contains(t)))
    })
}

/// Fulltextový filtr Medusy (MikroORM filtr entity) platí i pro načteného rodiče:
/// rodič, který `q` nevyhoví, je `null`. Děti (`category_children`) zůstávají všechny.
fn filter_category_family(items: &mut [Value], q: &str) {
    let tokens: Vec<String> = q.split_whitespace().map(str::to_lowercase).collect();
    if tokens.is_empty() {
        return;
    }
    for c in items.iter_mut() {
        let Some(m) = c.as_object_mut() else { continue };
        if let Some(parent) = m.get("parent_category") {
            if parent.is_object() && !category_matches(parent, &tokens) {
                m.insert("parent_category".into(), Value::Null);
            }
        }
    }
}

// ── stromy kategorií (`include_descendants_tree` / `include_ancestors_tree`) ───────
//
// `ProductCategoryRepository.buildProductCategoriesWithTree`: stránka kategorií se načte
// běžně (pořadí `id, rank`), pak se dočte celý strom (`mpath like …`, se stejnými filtry
// kromě id/handle/rodiče) a do výsledku se vloží **celé entity z identitní mapy**:
// - potomci: všechny sloupce + `category_children` (rekurzivně, bez `parent_category`),
//   seřazené podle `rank` (stabilně), nepromítnuté podle `fields`,
// - předci: všechny sloupce + `parent_category` (rekurzivně; kořen `null`), bez dětí.
// Stránka jde podle `created_at` a podle `rank` se řadí jen s `rank` v polích (`tree_page`). Jen tvary, které admin posílá (výběr
// s `category_children` / `parent_category`, filtry `id`, `handle`, `parent_category_id`,
// `is_internal`, `is_active`); ostatní → Medusa.

#[derive(Clone, Copy, PartialEq)]
enum Tree {
    Descendants,
    Ancestors,
}

/// Který strom chce dotaz (`booleanString` = „true“); `Err` = tvar, který Rust nedělá.
fn tree_mode(raw: &[(String, String)]) -> Result<Option<Tree>, ()> {
    let flag = |k: &str| -> Result<bool, ()> {
        let v: Vec<&String> = raw.iter().filter(|(x, _)| x == k).map(|(_, v)| v).collect();
        match v.as_slice() {
            [] => Ok(false),
            [s] if s.as_str() == "true" => Ok(true),
            [s] if s.as_str() == "false" => Ok(false),
            _ => Err(()),
        }
    };
    let (d, a) = (flag("include_descendants_tree")?, flag("include_ancestors_tree")?);
    if !d && !a {
        return Ok(None);
    }
    if d && a {
        return Err(());
    }
    let allowed = ["fields", "limit", "offset", "id", "handle", "parent_category_id", "is_internal", "is_active", "include_descendants_tree", "include_ancestors_tree"];
    if raw.iter().any(|(k, _)| !allowed.contains(&k.as_str())) {
        return Err(());
    }
    let mode = if d { Tree::Descendants } else { Tree::Ancestors };
    // Strom se vkládá jen do vyžádaného vztahu.
    let fields = raw.iter().filter(|(k, _)| k == "fields").map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(",");
    let rel = if mode == Tree::Descendants { "category_children" } else { "parent_category" };
    // Bez `fields` = výchozí pole Medusy, která obsahují `*parent_category` i `*category_children`.
    let wants = fields.is_empty() || fields.split(',').map(str::trim).any(|f| f == rel || f == format!("*{rel}") || f == format!("+{rel}") || f == format!("{rel}.*"));
    if !wants || fields.split(',').any(|f| f.trim().starts_with(&format!("{rel}.")) && f.trim() != format!("{rel}.*")) {
        return Err(());
    }
    Ok(Some(mode))
}

/// Filtry stromu z dotazu (bez id, handle, rodiče): `is_internal`, `is_active`.
fn tree_filter(raw: &[(String, String)]) -> String {
    let mut w = String::from("deleted_at is null");
    for k in ["is_internal", "is_active"] {
        if let Some((_, v)) = raw.iter().find(|(x, _)| x == k) {
            if v == "true" || v == "false" {
                w.push_str(&format!(" and {k} = {v}"));
            }
        }
    }
    w
}

async fn add_trees(pool: &PgPool, items: &mut [Value], mode: Tree, raw: &[(String, String)]) -> Result<(), crate::error::ApiError> {
    let ids: Vec<String> = items.iter().filter_map(|c| c.get("id").and_then(Value::as_str).map(str::to_string)).collect();
    if ids.is_empty() {
        return Ok(());
    }
    let tops: Vec<Map<String, Value>> =
        sqlx::query("select * from product_category where id = any($1)").bind(&ids).fetch_all(pool).await?.iter().map(crate::db::row_json).collect();
    let top_by_id: HashMap<String, &Map<String, Value>> = tops.iter().map(|t| (t.get("id").and_then(Value::as_str).unwrap_or("").to_string(), t)).collect();
    let filter = tree_filter(raw);
    let all: Vec<Map<String, Value>> = match mode {
        Tree::Descendants => {
            let prefixes: Vec<String> = tops.iter().filter_map(|t| t.get("mpath").and_then(Value::as_str)).map(|m| format!("{m}%")).collect();
            sqlx::query(&format!("select * from product_category where {filter} and mpath like any($1) order by id, rank"))
                .bind(&prefixes)
                .fetch_all(pool)
                .await?
                .iter()
                .map(crate::db::row_json)
                .collect()
        }
        Tree::Ancestors => {
            let mut paths: Vec<String> = Vec::new();
            for t in &tops {
                let mut parent = String::new();
                for part in t.get("mpath").and_then(Value::as_str).unwrap_or("").split('.') {
                    let p = format!("{parent}{part}");
                    if !paths.contains(&p) {
                        paths.push(p);
                    }
                    parent.push_str(part);
                    parent.push('.');
                }
            }
            sqlx::query(&format!("select * from product_category where {filter} and mpath = any($1) order by id, rank"))
                .bind(&paths)
                .fetch_all(pool)
                .await?
                .iter()
                .map(crate::db::row_json)
                .collect()
        }
    };
    fn rank(v: &Value) -> f64 {
        v.get("rank").and_then(Value::as_f64).unwrap_or(0.0)
    }
    fn children(all: &[Map<String, Value>], id: &str, depth: usize) -> Vec<Value> {
        if depth > 64 {
            return vec![];
        }
        let mut out: Vec<Value> = all
            .iter()
            .filter(|c| c.get("parent_category_id").and_then(Value::as_str) == Some(id))
            .map(|c| {
                let mut m = c.clone();
                let cid = m.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                m.insert("category_children".into(), Value::Array(children(all, &cid, depth + 1)));
                Value::Object(m)
            })
            .collect();
        out.sort_by(|a, b| rank(a).partial_cmp(&rank(b)).unwrap_or(std::cmp::Ordering::Equal));
        out
    }
    fn parent(all: &[Map<String, Value>], pid: Option<&str>, depth: usize) -> Value {
        let Some(p) = pid.and_then(|pid| all.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(pid))) else { return Value::Null };
        let mut m = p.clone();
        let up = if depth > 64 { Value::Null } else { parent(all, p.get("parent_category_id").and_then(Value::as_str), depth + 1) };
        m.insert("parent_category".into(), up);
        Value::Object(m)
    }
    for it in items.iter_mut() {
        let id = it.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let Some(m) = it.as_object_mut() else { continue };
        match mode {
            Tree::Descendants => {
                m.insert("category_children".into(), Value::Array(children(&all, &id, 0)));
            }
            Tree::Ancestors => {
                let pid = top_by_id.get(&id).and_then(|t| t.get("parent_category_id")).and_then(Value::as_str);
                m.insert("parent_category".into(), parent(&all, pid, 0));
            }
        }
    }
    // `sortCategoriesByRank` nad stránkou: `a.rank - b.rank` nad entitou s poli z `fields` —
    // bez `rank` v poli je srovnání NaN (= beze změny), jinak stabilně podle `rank`.
    if rank_selected(raw) {
        let rank_of: HashMap<String, f64> = tops.iter().map(|t| (t.get("id").and_then(Value::as_str).unwrap_or("").to_string(), rank(&Value::Object(t.clone())))).collect();
        items.sort_by(|a, b| {
            let ra = rank_of.get(a.get("id").and_then(Value::as_str).unwrap_or("")).copied().unwrap_or(0.0);
            let rb = rank_of.get(b.get("id").and_then(Value::as_str).unwrap_or("")).copied().unwrap_or(0.0);
            ra.partial_cmp(&rb).unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    Ok(())
}

/// Dotaz bez parametrů stromu (generické čtení stránky).
fn without_tree(raw: &[(String, String)]) -> Vec<(String, String)> {
    raw.iter().filter(|(k, _)| k != "include_descendants_tree" && k != "include_ancestors_tree").cloned().collect()
}

async fn categories_list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    match tree_mode(&raw) {
        Err(()) => return crate::admin::write::unsupported_query().into_response(),
        Ok(Some(mode)) => {
            return match tree_page(&state, &raw).await {
                Ok((mut items, count, offset, limit)) => match add_trees(&state.db, &mut items, mode, &raw).await {
                    Ok(()) => {
                        // Naměřeno: strom potomků s výchozími poli vrací bez `parent_category`
                        // (prostý seznam ho má).
                        if mode == Tree::Descendants && !raw.iter().any(|(k, _)| k == "fields") {
                            for it in items.iter_mut() {
                                if let Some(o) = it.as_object_mut() {
                                    o.remove("parent_category");
                                }
                            }
                        }
                        list_json("product_categories", items, count, offset, limit)
                    }
                    Err(e) => e.into_response(),
                },
                Err(QueryError::Api(e)) => e.into_response(),
                Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
            };
        }
        Ok(None) => {}
    }
    match list_rows(&state, &PRODUCT_CATEGORIES, &raw, None).await {
        Ok((mut items, count, offset, limit)) => {
            if let Some((_, q)) = raw.iter().find(|(k, _)| k == "q") {
                filter_category_family(&mut items, q);
            }
            list_json("product_categories", items, count, offset, limit)
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

async fn category_retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    match tree_mode(&raw) {
        Err(()) => return crate::admin::write::unsupported_query().into_response(),
        Ok(Some(mode)) => {
            return match retrieve_row(&state, &PRODUCT_CATEGORIES, &id, &without_tree(&raw), CATEGORY_RETRIEVE_PARAMS).await {
                Ok(Some(v)) => {
                    let mut items = vec![v];
                    match add_trees(&state.db, &mut items, mode, &raw).await {
                        Ok(()) => single("product_category", items.pop().unwrap_or_default()),
                        Err(e) => e.into_response(),
                    }
                }
                Ok(None) => not_found(PRODUCT_CATEGORIES.not_found, &id),
                Err(QueryError::Api(e)) => e.into_response(),
                Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
            };
        }
        Ok(None) => {}
    }
    match retrieve_row(&state, &PRODUCT_CATEGORIES, &id, &raw, CATEGORY_RETRIEVE_PARAMS).await {
        Ok(Some(v)) => single("product_category", v),
        Ok(None) => not_found(PRODUCT_CATEGORIES.not_found, &id),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => crate::admin::write::unsupported_query().into_response(),
    }
}

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/products", get(products_list))
        .route("/admin/products/{id}", get(product_retrieve))
        .route("/admin/products/{id}/variants", get(variants_of_product))
        .route("/admin/products/{id}/variants/{variant_id}", get(variant_of_product))
        .route("/admin/product-variants", get(product_variants))
        .route("/admin/product-categories", get(categories_list))
        .route("/admin/product-categories/{id}", get(category_retrieve))
}

/// `rank` mezi poli entity, nad kterou Medusa řadí stránku stromu (výchozí pole ho mají).
fn rank_selected(raw: &[(String, String)]) -> bool {
    let fields: Vec<String> = raw.iter().filter(|(k, _)| k == "fields").flat_map(|(_, v)| v.split(',').map(|f| f.trim().to_string()).collect::<Vec<_>>()).filter(|f| !f.is_empty()).collect();
    let only_modifiers = fields.iter().all(|f| f.starts_with('+') || f.starts_with('-'));
    if only_modifiers {
        return !fields.iter().any(|f| f == "-rank");
    }
    fields.iter().any(|f| f == "rank" || f == "+rank" || f == "*")
}

/// Stránka seznamu se stromem (`include_*_tree`) jako `ProductCategoryRepository.findAndCount`:
/// řádky podle **`created_at`** (naměřeno: stránka se stromem jde v pořadí založení, ne podle
/// `id` jako seznam bez stromu; `limit`/`offset` nad ním), teprve pak řazení podle `rank` v
/// `add_trees`. Pole stránky promítá obecné čtení (`list_rows` nad vybranými id).
///
/// Bez `parent_category_id=null` je táž kategorie na stránce i ve stromu nadřízené (jeden
/// objekt identitní mapy Medusy): na stránce je promítnutá podle `fields`, ve stromu celá
/// entita — Rust skládá obojí zvlášť a výstup je shodný (srovnání v admin-check).
async fn tree_page(state: &AppState, raw: &[(String, String)]) -> Result<(Vec<Value>, i64, i64, i64), QueryError> {
    let plain = without_tree(raw);
    let p = super::query::parse(&plain, PRODUCT_CATEGORIES.filters, &[])?;
    let ent = super::graph::entity("product_category");
    let mut w = super::query::Where::new(ent, "t", false);
    super::query::apply(&mut w, ent, "t", &p, PRODUCT_CATEGORIES.filters)?;
    let limit = p.limit.unwrap_or(PRODUCT_CATEGORIES.limit);
    let offset = p.offset;
    let count_sql = format!("select count(*) from product_category t where {}", w.sql);
    let count: i64 = w.query(&count_sql).fetch_one(&state.db).await.map(|r| r.get(0)).map_err(|e| QueryError::Api(e.into()))?;
    let page_sql = format!("select t.id from product_category t where {} order by t.created_at, t.id limit {limit} offset {offset}", w.sql);
    let ids: Vec<String> = w.query(&page_sql).fetch_all(&state.db).await.map_err(|e| QueryError::Api(e.into()))?.iter().map(|r| r.get::<String, _>(0)).collect();
    if ids.is_empty() {
        return Ok((Vec::new(), count, offset, limit));
    }
    // Pole stránky: obecné čtení jen nad vybranými id (bez stránkování), pak pořadí stránky.
    let mut q: Vec<(String, String)> = plain.iter().filter(|(k, _)| k != "limit" && k != "offset").cloned().collect();
    q.push(("limit".into(), ids.len().to_string()));
    let list: Vec<String> = ids.iter().map(|i| format!("'{}'", i.replace('\'', "''"))).collect();
    let (items, _, _, _) = list_rows(state, &PRODUCT_CATEGORIES, &q, Some(format!("{{a}}.id in ({})", list.join(",")))).await?;
    let pos: HashMap<&str, usize> = ids.iter().enumerate().map(|(i, id)| (id.as_str(), i)).collect();
    let mut items = items;
    items.sort_by_key(|v| v.get("id").and_then(Value::as_str).and_then(|i| pos.get(i).copied()).unwrap_or(usize::MAX));
    Ok((items, count, offset, limit))
}
