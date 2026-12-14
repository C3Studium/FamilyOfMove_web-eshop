//! Kolekce a kategorie — `updateCollectionsWorkflow`, `createProductCategoriesWorkflow`,
//! `updateProductCategoriesWorkflow`, `deleteProductCategoriesWorkflow`
//! (`ProductCategoryRepository` z `@medusajs/product` 2.18).
//!
//! Admin (Rozdělení, Kolekce) posílá název, adresu a `metadata` (pořadí v menu `nav_order`,
//! obrázek) — celé `metadata` se přepíše. Kategorie:
//! - **založení**: `handle` = `kebabCase(name)`, `rank` = počet sourozenců (zadaný se ořízne,
//!   menší posune sourozence `>= rank` o 1), `mpath` = `<mpath rodiče>.<id>` nebo `<id>`,
//! - **změna rodiče**: nové `mpath` sobě i všem potomkům, v novém rodiči pořadí jako při
//!   založení, ve starém se sourozenci za ní posunou o 1 dolů. Medusa při přesunu do
//!   kořene zapíše `mpath = ""` (strom se rozbije) — **Rust to opravuje**: `mpath` = vlastní
//!   id a potomci se přepočítají,
//! - **změna pořadí**: `rerankAllSiblings` (oříznutí na počet sourozenců − 1),
//! - **smazání**: s dětmi nejde (`NOT_ALLOWED`), sourozenci za ní −1, kategorie měkce;
//!   subscriber `zarazeni-po-smazani-kategorie` uklidí vazby výrobků.
//!
//! Události `product-collection.*` / `product-category.*` (obnova obchodu + menu).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use sqlx::PgConnection;

use super::{
    events::{self, Event},
    products::{bad_field, check, not_object, raw, unsupported_query, T},
    wdb::{self, s, Obj},
};
use crate::{
    admin::{catalog::PRODUCT_CATEGORIES, not_found, query::QueryError, retrieve_row, single, COLLECTIONS, NotFound},
    error::{ApiError, ApiResult},
    ids, AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/collections", post(collection_create))
        .route("/admin/collections/{id}", post(collection_update).delete(collection_delete))
        .route("/admin/product-categories", post(category_create))
        .route("/admin/product-categories/{id}", post(category_update).delete(category_delete))
}

async fn collection_update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    let schema = [("title", T::Str), ("handle", T::Str), ("external_id", T::NullStr), ("metadata", T::NullRecord)];
    if let Some((k, _)) = body.iter().find(|(k, v)| !schema.iter().any(|(n, t)| n == k && super::products::fits(v, *t))) {
        return bad_field(k);
    }
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::get(&mut tx, "product_collection", &id).await?.filter(|c| c.get("deleted_at").is_none_or(Value::is_null)) else {
            return Ok(false);
        };
        wdb::update(&mut tx, "product_collection", &cur, &body).await?;
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match r.map_err(wdb::medusa_db_error) {
        Ok(true) => {}
        Ok(false) => return ApiError::NotFound(format!("Collection with id \"{id}\" not found")).into_response(),
        Err(e) => return e.into_response(),
    }
    events::emit(&state, vec![Event::new("product-collection.updated", vec![id.clone()])]);
    match retrieve_row(&state, &COLLECTIONS, &id, &raw.query(), &[]).await {
        Ok(Some(v)) => single("collection", v),
        Ok(None) => not_found(NotFound::Empty, &id),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported_query().into_response(),
    }
}

/// `createCollectionsWorkflow` (`AdminCreateCollection`: `title` povinný, `handle`
/// jinak `kebabCase(title)` jako `ProductModuleService.createCollections_`).
/// Studio „Kolekce a kategorie“ → „Nová kolekce“ (test 12. 12.: Rust ji neměl).
async fn collection_create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if !body.get("title").is_some_and(Value::is_string) {
        return bad_field("title");
    }
    let schema = [("title", T::Str), ("handle", T::Str), ("external_id", T::NullStr), ("metadata", T::NullRecord)];
    if let Some((k, _)) = body.iter().find(|(k, v)| !schema.iter().any(|(n, t)| n == k && super::products::fits(v, *t))) {
        return bad_field(k);
    }
    let r: ApiResult<String> = async {
        let mut tx = state.db.begin().await?;
        let id = ids::entity_id("pcol");
        let title = s(&body, "title").unwrap_or("").to_string();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("title".into(), json!(title));
        row.insert("handle".into(), body.get("handle").cloned().unwrap_or_else(|| json!(kebab_case(&title))));
        row.insert("external_id".into(), body.get("external_id").cloned().unwrap_or(Value::Null));
        row.insert("metadata".into(), body.get("metadata").cloned().unwrap_or(Value::Null));
        wdb::insert(&mut tx, "product_collection", &row).await?;
        tx.commit().await?;
        Ok(id)
    }
    .await;
    let id = match r.map_err(wdb::medusa_db_error) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    events::emit(&state, vec![Event::new("product-collection.created", vec![id.clone()])]);
    match retrieve_row(&state, &COLLECTIONS, &id, &raw.query(), &[]).await {
        Ok(Some(v)) => single("collection", v),
        Ok(None) => not_found(NotFound::Empty, &id),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported_query().into_response(),
    }
}

/// `deleteCollectionsWorkflow`: kolekce jen měkce, výrobků se nedotkne
/// (`ProductCollection.products` nemá kaskádu — stejně jako Medusa).
async fn collection_delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let alive = wdb::get(&mut tx, "product_collection", &id).await?.is_some_and(|c| c.get("deleted_at").is_none_or(Value::is_null));
        if !alive {
            return Ok(false);
        }
        wdb::soft_delete_ids(&mut tx, "product_collection", std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        Ok(true)
    }
    .await;
    // Medusa smazání neexistující kolekce nehlásí — odpověď je stejná.
    if let Err(e) = r {
        return e.into_response();
    }
    events::emit(&state, vec![Event::new("product-collection.deleted", vec![id.clone()])]);
    Json(json!({ "id": id, "object": "collection", "deleted": true })).into_response()
}

// ── kategorie ────────────────────────────────────────────────────────────────────

/// `CreateProductCategory` / `UpdateProductCategory` (strict; booleany jen skutečné).
fn category_bad(body: &Obj, create: bool) -> Option<String> {
    if create && !body.get("name").is_some_and(Value::is_string) {
        return Some("name".into());
    }
    let schema = [
        ("name", T::Str),
        ("description", T::Str),
        ("handle", T::Str),
        ("external_id", T::NullStr),
        ("metadata", T::NullRecord),
        ("parent_category_id", T::NullStr),
    ];
    for (k, v) in body {
        let ok = match k.as_str() {
            "is_internal" | "is_active" => v.is_boolean(),
            "rank" => v.as_f64().is_some_and(|n| n >= 0.0),
            _ => check(&Obj::from_iter([(k.clone(), v.clone())]), &schema),
        };
        if !ok {
            return Some(k.clone());
        }
    }
    None
}

/// `kebabCase` Medusy: `aB` → `a-B`, mezery a `_` → `-`, malá písmena.
fn kebab_case(s: &str) -> String {
    let mut out = String::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() || c == '_' {
            while i < chars.len() && (chars[i].is_whitespace() || chars[i] == '_') {
                i += 1;
            }
            out.push('-');
            continue;
        }
        out.push(c);
        if c.is_ascii_lowercase() && chars.get(i + 1).is_some_and(|n| n.is_ascii_uppercase()) {
            out.push('-');
        }
        i += 1;
    }
    out.to_lowercase()
}

fn rank_of(c: &Obj) -> i64 {
    c.get("rank").and_then(Value::as_f64).unwrap_or(0.0) as i64
}

/// Sourozenci (nesmazaní) pod rodičem (`None` = kořen).
async fn siblings(tx: &mut PgConnection, parent: Option<&str>, extra: &str) -> ApiResult<Vec<Obj>> {
    let sql = format!("select * from product_category where deleted_at is null and parent_category_id is not distinct from $1 {extra} order by rank, id");
    let rows = sqlx::query(&sql).bind(parent).fetch_all(&mut *tx).await?;
    Ok(rows.iter().map(crate::db::row_json).collect())
}

async fn shift(tx: &mut PgConnection, rows: &[Obj], by: i64) -> ApiResult<()> {
    for c in rows {
        let mut ch = Obj::new();
        ch.insert("rank".into(), json!(rank_of(c) + by));
        wdb::update(tx, "product_category", c, &ch).await?;
    }
    Ok(())
}

fn invalid_argument(msg: String) -> ApiError {
    // `MedusaError.Types.INVALID_ARGUMENT`: obsluha chyb Medusy nechá stav 500 a text zprávy.
    ApiError::Json(axum::http::StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "invalid_argument", "message": msg }))
}

async fn alive_category(tx: &mut PgConnection, id: &str) -> ApiResult<Option<Obj>> {
    Ok(wdb::get(tx, "product_category", id).await?.filter(|c| c.get("deleted_at").is_none_or(Value::is_null)))
}

async fn category_create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if let Some(k) = category_bad(&body, true) {
        return bad_field(&k);
    }
    let r: ApiResult<String> = async {
        let mut tx = state.db.begin().await?;
        let parent_id = s(&body, "parent_category_id").map(String::from);
        let count = siblings(&mut tx, parent_id.as_deref(), "").await?.len() as i64;
        let mut rank = body.get("rank").and_then(Value::as_f64).map(|r| r as i64).unwrap_or(count);
        if rank > count {
            rank = count;
        }
        if rank < count {
            let after = siblings(&mut tx, parent_id.as_deref(), &format!("and rank >= {rank}")).await?;
            shift(&mut tx, &after, 1).await?;
        }
        let parent = match &parent_id {
            Some(p) => Some(alive_category(&mut tx, p).await?.ok_or_else(|| invalid_argument(format!("Parent category with id: '{p}' does not exist")))?),
            None => None,
        };
        let id = ids::entity_id("pcat");
        let name = s(&body, "name").unwrap_or("").to_string();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("name".into(), json!(name));
        row.insert("description".into(), body.get("description").cloned().unwrap_or(json!("")));
        row.insert("handle".into(), body.get("handle").cloned().unwrap_or_else(|| json!(kebab_case(&name))));
        let mpath = match &parent {
            Some(p) => format!("{}.{id}", s(p, "mpath").unwrap_or("")),
            None => id.clone(),
        };
        row.insert("mpath".into(), json!(mpath));
        row.insert("is_active".into(), json!(body.get("is_active").and_then(Value::as_bool).unwrap_or(false)));
        row.insert("is_internal".into(), json!(body.get("is_internal").and_then(Value::as_bool).unwrap_or(false)));
        row.insert("rank".into(), json!(rank));
        row.insert("external_id".into(), body.get("external_id").cloned().unwrap_or(Value::Null));
        row.insert("metadata".into(), body.get("metadata").cloned().unwrap_or(Value::Null));
        row.insert("parent_category_id".into(), parent_id.map(Value::String).unwrap_or(Value::Null));
        wdb::insert(&mut tx, "product_category", &row).await?;
        tx.commit().await?;
        Ok(id)
    }
    .await;
    let id = match r.map_err(wdb::medusa_db_error) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    events::emit(&state, vec![Event::new("product-category.created", vec![id.clone()])]);
    category_response(&state, &id, &raw).await
}

async fn category_response(state: &AppState, id: &str, raw: &super::Raw) -> Response {
    let q: Vec<(String, String)> = raw.query().into_iter().filter(|(k, _)| k != "include_ancestors_tree" && k != "include_descendants_tree").collect();
    match retrieve_row(state, &PRODUCT_CATEGORIES, id, &q, &[]).await {
        Ok(Some(v)) => single("product_category", v),
        Ok(None) => Json(json!({})).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported_query().into_response(),
    }
}

/// Nové `mpath` kategorii a všem (nesmazaným) potomkům.
async fn remap_mpath(tx: &mut PgConnection, cat: &Obj, base: Option<&str>) -> ApiResult<()> {
    let id = s(cat, "id").unwrap_or("").to_string();
    let new = match base {
        Some(b) => format!("{b}.{id}"),
        None => id.clone(),
    };
    let mut ch = Obj::new();
    ch.insert("mpath".into(), json!(new));
    wdb::update(tx, "product_category", cat, &ch).await?;
    let children = siblings(tx, Some(&id), "").await?;
    for c in children {
        Box::pin(remap_mpath(tx, &c, Some(&new))).await?;
    }
    Ok(())
}

async fn category_update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if let Some(k) = category_bad(&body, false) {
        return bad_field(&k);
    }
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = alive_category(&mut tx, &id).await? else {
            return Err(ApiError::NotFound(format!("ProductCategory with id: {id} was not found")));
        };
        let mut data = body.clone();
        let cur_parent = s(&cur, "parent_category_id").map(String::from);
        let parent_given = body.contains_key("parent_category_id");
        let new_parent = s(&body, "parent_category_id").map(String::from);
        if parent_given && new_parent != cur_parent {
            // Přesun pod jiného rodiče.
            match &new_parent {
                None => remap_mpath(&mut tx, &cur, None).await?,
                Some(p) => {
                    let parent = alive_category(&mut tx, p).await?.ok_or_else(|| invalid_argument(format!("Parent category with id: '{p}' does not exist")))?;
                    remap_mpath(&mut tx, &cur, s(&parent, "mpath")).await?;
                }
            }
            let count = siblings(&mut tx, new_parent.as_deref(), "").await?.len() as i64;
            let mut rank = body.get("rank").and_then(Value::as_f64).map(|r| r as i64).unwrap_or(count);
            if rank > count {
                rank = count;
            }
            if rank < count {
                let after = siblings(&mut tx, new_parent.as_deref(), &format!("and rank >= {rank}")).await?;
                shift(&mut tx, &after, 1).await?;
            }
            let old_after = siblings(&mut tx, cur_parent.as_deref(), &format!("and rank > {} and id <> '{}'", rank_of(&cur), id.replace('\'', "''"))).await?;
            shift(&mut tx, &old_after, -1).await?;
            data.insert("rank".into(), json!(rank));
        } else if let Some(r) = body.get("rank").and_then(Value::as_f64) {
            // Jen pořadí mezi sourozenci (`rerankAllSiblings`).
            let count = siblings(&mut tx, cur_parent.as_deref(), "").await?.len() as i64;
            let mut rank = r as i64;
            if rank > count - 1 {
                rank = count - 1;
            }
            let old = rank_of(&cur);
            if old < rank {
                let rows = siblings(&mut tx, cur_parent.as_deref(), &format!("and rank > {old} and rank <= {rank}")).await?;
                shift(&mut tx, &rows, -1).await?;
            } else if old > rank {
                let rows = siblings(&mut tx, cur_parent.as_deref(), &format!("and rank >= {rank} and rank < {old}")).await?;
                shift(&mut tx, &rows, 1).await?;
            }
            data.insert("rank".into(), json!(rank));
        }
        // `mpath` mohl změnit přesun — porovnávat s aktuálním řádkem.
        let now = wdb::get(&mut tx, "product_category", &id).await?.unwrap_or(cur);
        wdb::update(&mut tx, "product_category", &now, &data).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(e) = r.map_err(wdb::medusa_db_error) {
        return e.into_response();
    }
    events::emit(&state, vec![Event::new("product-category.updated", vec![id.clone()])]);
    category_response(&state, &id, &raw).await
}

async fn category_delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = alive_category(&mut tx, &id).await? else {
            return Err(ApiError::NotFound(format!("ProductCategory with id: {id} was not found")));
        };
        if !siblings(&mut tx, Some(&id), "").await?.is_empty() {
            return Err(ApiError::NotAllowed(format!("Deleting ProductCategory ({id}) with category children is not allowed")));
        }
        let after = siblings(&mut tx, s(&cur, "parent_category_id"), &format!("and rank > {}", rank_of(&cur))).await?;
        shift(&mut tx, &after, -1).await?;
        wdb::soft_delete_ids(&mut tx, "product_category", std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(e) = r {
        return e.into_response();
    }
    events::emit(&state, vec![Event::new("product-category.deleted", vec![id.clone()])]);
    Json(json!({ "id": id, "object": "product_category", "deleted": true })).into_response()
}
