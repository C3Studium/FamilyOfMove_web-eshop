//! Kolekce a sezónní výběry (`api/admin/merchant-catalog/*`, modul `merchant-catalog`):
//!
//! - `GET collections` (+ `/:id`) — `retrieveMerchantCollections`: kolekce (`*`) s výrobky,
//!   profil kolekce a přiřazené kategorie (jen `id` + výrobky — `*` u kategorie v
//!   `query.graph` s filtrem podle id načte jen `id`, naměřeno) s `assignment_id`/`display_order`,
//! - `GET seasonal-selections` (+ `/:id`) — výběr (`*`), položky s výrobkem, ceník, a u položky
//!   sada, do které výrobek patří; položky podle `display_order`,
//! - `POST seasonal-selections`, `PATCH`/`DELETE seasonal-selections/:id` — workflow
//!   `manage-seasonal-selection` (kontrola odkazů, položky se při úpravě nahradí).
//!
//! Pořadí výrobků v kolekci/kategorii určuje plán dotazu (bez `order by`) — dotazy mají
//! přesně tvar MikroORM (`catalog::lit_list`). `GET categories` (díl 7) záměrně bez zápisu: čtení
//! v Meduse zapisuje (`update product_category … updated_at`) a vrací kategorie zčásti bez polí.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, wdb, Raw};
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    store::catalog::{lit_list, query_pairs},
    AppState,
};

type Obj = Map<String, Value>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-catalog/categories", get(categories))
        .route("/admin/merchant-catalog/collections", get(collections).post(collection_create))
        .route("/admin/merchant-catalog/collections/{id}", get(collection).patch(collection_patch).delete(collection_delete))
        .route("/admin/merchant-catalog/seasonal-selections", get(selections).post(create))
        .route("/admin/merchant-catalog/seasonal-selections/{id}", get(selection).patch(update).delete(remove))
}

/// `z.coerce.number().int()` s mezemi; `None` = chyba validace (→ Medusa).
fn int_param(v: Option<&String>, default: i64, min: i64, max: i64) -> Option<i64> {
    match v {
        None => Some(default),
        Some(s) => {
            let t = s.trim();
            let n: f64 = if t.is_empty() { 0.0 } else { t.parse().ok()? };
            (n.fract() == 0.0 && n >= min as f64 && n <= max as f64).then_some(n as i64)
        }
    }
}

/// Neznámý nebo opakovaný parametr dotazu (`.strict()` validátoru) → chyba.
fn query_error(q: &[(String, String)], keys: &[&str]) -> Option<ApiError> {
    if let Some((k, _)) = q.iter().find(|(k, _)| !keys.contains(&k.as_str())) {
        return Some(ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{k}'")));
    }
    keys.iter().find(|k| q.iter().filter(|(a, _)| a == *k).count() > 1).map(|k| ApiError::Invalid(format!("Invalid request: '{k}' may be given only once")))
}

// ── kolekce ─────────────────────────────────────────────────────────────────────

async fn fetch_lit(state: &AppState, sql: &str) -> ApiResult<Vec<Obj>> {
    Ok(sqlx::query(sql).persistent(false).fetch_all(&state.db).await?.iter().map(row_json).collect())
}

/// `retrieveMerchantCollections(scope, {id?, limit, offset})`.
async fn merchant_collections(state: &AppState, id: Option<&str>, limit: i64, offset: i64) -> ApiResult<Value> {
    merchant_collections_q(state, id, None, limit, offset).await
}

/// `retrieveMerchantCollections(scope, { id, q, limit, offset })`: `q` = fulltext Medusy nad
/// hledatelnými sloupci kolekce (jen `title`) — každé slovo zvlášť `ilike %slovo%`, slova přes `and`.
async fn merchant_collections_q(state: &AppState, id: Option<&str>, q: Option<&str>, limit: i64, offset: i64) -> ApiResult<Value> {
    let (rows, count): (Vec<Obj>, i64) = match id {
        Some(id) => {
            let r: Vec<Obj> = sqlx::query("select * from product_collection where deleted_at is null and id = $1 order by id limit $2 offset $3").bind(id).bind(limit).bind(offset).fetch_all(&state.db).await?.iter().map(row_json).collect();
            let c: i64 = sqlx::query_scalar("select count(*) from product_collection where deleted_at is null and id = $1").bind(id).fetch_one(&state.db).await?;
            (r, c)
        }
        None => {
            let tokens: Vec<String> = q.map(|q| q.split_whitespace().map(crate::store::catalog::ilike).collect()).unwrap_or_default();
            let filter: String = (0..tokens.len()).map(|i| format!(" and title ilike ${}", i + 1)).collect();
            let n = tokens.len();
            let (rows_sql, count_sql) = (
                format!("select * from product_collection where deleted_at is null{filter} order by id limit ${} offset ${}", n + 1, n + 2),
                format!("select count(*) from product_collection where deleted_at is null{filter}"),
            );
            let mut rq = sqlx::query(&rows_sql);
            let mut cq = sqlx::query_scalar::<_, i64>(&count_sql);
            for t in &tokens {
                rq = rq.bind(t.clone());
                cq = cq.bind(t.clone());
            }
            let r: Vec<Obj> = rq.bind(limit).bind(offset).fetch_all(&state.db).await?.iter().map(row_json).collect();
            let c: i64 = cq.fetch_one(&state.db).await?;
            (r, c)
        }
    };
    let ids: Vec<String> = rows.iter().filter_map(|r| r.get("id").and_then(Value::as_str).map(String::from)).collect();
    let short = |p: &Obj, with_handle: bool| -> Value {
        let mut m = Obj::new();
        for k in ["id", "title"].into_iter().chain(with_handle.then_some("handle")).chain(["thumbnail", "status"]) {
            m.insert(k.into(), p.get(k).cloned().unwrap_or(Value::Null));
        }
        Value::Object(m)
    };
    let products: Vec<Obj> = if ids.is_empty() {
        vec![]
    } else {
        fetch_lit(state, &format!(r#"select "p0".*, "p0"."type_id" as "type_id", "p0"."collection_id" as "collection_id" from "product" as "p0" where "p0"."deleted_at" is null and "p0"."collection_id" in ({})"#, lit_list(&ids))).await?
    };
    let profiles: Vec<Obj> = sqlx::query("select * from collection_profile where deleted_at is null and collection_id = any($1) order by id").bind(&ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let assignments: Vec<Obj> = sqlx::query("select * from collection_category_assignment where deleted_at is null and collection_id = any($1) order by id").bind(&ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let mut cat_ids: Vec<String> = vec![];
    for a in &assignments {
        if let Some(c) = a.get("category_id").and_then(Value::as_str) {
            if !cat_ids.iter().any(|x| x == c) {
                cat_ids.push(c.to_string());
            }
        }
    }
    let live_cats: Vec<String> = sqlx::query_scalar("select id from product_category where deleted_at is null and id = any($1) order by id, rank").bind(&cat_ids).fetch_all(&state.db).await?;
    let cat_products: Vec<Obj> = if live_cats.is_empty() {
        vec![]
    } else {
        let cols = ["id", "title", "handle", "subtitle", "description", "is_giftcard", "status", "thumbnail", "weight", "length", "height", "width", "origin_country", "hs_code", "mid_code", "material", "discountable", "external_id", "metadata"];
        let mut sel: Vec<String> = cols.iter().map(|c| format!(r#""p1"."{c}" as "p1__{c}""#)).collect();
        sel.extend([r#""p1"."type_id" as "p1__type_id""#, r#""p1"."type_id" as "p1__type_id""#, r#""p1"."collection_id" as "p1__collection_id""#, r#""p1"."collection_id" as "p1__collection_id""#, r#""p1"."created_at" as "p1__created_at""#, r#""p1"."updated_at" as "p1__updated_at""#, r#""p1"."deleted_at" as "p1__deleted_at""#].map(String::from));
        let sql = format!(
            r#"select "p0"."product_id", "p0"."product_category_id", {} from "product_category_product" as "p0" inner join "product" as "p1" on "p0"."product_id" = "p1"."id" where "p0"."product_category_id" in ({}) and "p1"."deleted_at" is null"#,
            sel.join(", "),
            lit_list(&live_cats)
        );
        sqlx::query(&sql).persistent(false).fetch_all(&state.db).await?.iter().map(|r| {
            use sqlx::Row;
            let mut m = Obj::new();
            m.insert("category".into(), json!(r.get::<String, _>("product_category_id")));
            for c in ["id", "title", "thumbnail", "status"] {
                let v: Option<String> = r.try_get(format!("p1__{c}").as_str()).ok().flatten();
                m.insert(c.into(), json!(v));
            }
            m
        }).collect()
    };
    let collections: Vec<Value> = rows
        .into_iter()
        .map(|mut c| {
            let cid = c.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let prods: Vec<Value> = products.iter().filter(|p| p.get("collection_id").and_then(Value::as_str) == Some(cid.as_str())).map(|p| short(p, true)).collect();
            c.insert("products".into(), Value::Array(prods));
            c.insert("profile".into(), profiles.iter().find(|p| p.get("collection_id").and_then(Value::as_str) == Some(cid.as_str())).cloned().map(Value::Object).unwrap_or(Value::Null));
            let mut mine: Vec<&Obj> = assignments.iter().filter(|a| a.get("collection_id").and_then(Value::as_str) == Some(cid.as_str())).collect();
            mine.sort_by_key(|a| a.get("display_order").and_then(Value::as_i64).unwrap_or(0));
            let cats: Vec<Value> = mine
                .into_iter()
                .map(|a| {
                    let cat = a.get("category_id").and_then(Value::as_str).unwrap_or("");
                    let mut m = Obj::new();
                    if live_cats.iter().any(|x| x == cat) {
                        m.insert("id".into(), json!(cat));
                        let ps: Vec<Value> = cat_products
                            .iter()
                            .filter(|p| p.get("category").and_then(Value::as_str) == Some(cat))
                            .map(|p| {
                                let mut p = p.clone();
                                p.remove("category");
                                Value::Object(p)
                            })
                            .collect();
                        m.insert("products".into(), Value::Array(ps));
                    }
                    m.insert("assignment_id".into(), a.get("id").cloned().unwrap_or(Value::Null));
                    m.insert("display_order".into(), a.get("display_order").cloned().unwrap_or(Value::Null));
                    Value::Object(m)
                })
                .collect();
            c.insert("categories".into(), Value::Array(cats));
            Value::Object(c)
        })
        .collect();
    Ok(json!({ "collections": collections, "count": count, "limit": limit, "offset": offset }))
}

async fn collections(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let q = query_pairs(&req);
    // `GetMerchantCollectionsSchema`: limit, offset, q (text) — opakovaný klíč (pole) nebo jiný
    // parametr řeší validátor Medusy.
    if let Some(e) = query_error(&q, &["limit", "offset", "q"]) {
        return e.into_response();
    }
    let get = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    let (Some(limit), Some(offset)) = (int_param(get("limit").as_ref(), 50, 1, 100), int_param(get("offset").as_ref(), 0, 0, i64::MAX / 2)) else {
        return ApiError::Invalid("Invalid request: limit must be 1–100, offset at least 0".into()).into_response();
    };
    match merchant_collections_q(&state, None, get("q").as_deref(), limit, offset).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn collection(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match merchant_collections(&state, Some(&id), 50, 0).await {
        Ok(v) => match v.get("collections").and_then(Value::as_array).and_then(|a| a.first()).cloned() {
            Some(c) => Json(json!({ "collection": c })).into_response(),
            None => ApiError::NotFound("Collection was not found.".into()).into_response(),
        },
        Err(e) => e.into_response(),
    }
}

// ── kategorie (admin díl 7) ─────────────────────────────────────────────────────

/// `GET /admin/merchant-catalog/categories` — kategorie (`*`) s rodičem a dětmi (`{id}`),
/// výrobky (id, název, náhled, stav) a přiřazením ke kolekci; seřazené podle
/// `display_order` (bez přiřazení 9999, stabilně), stránka podle `id, rank`.
///
/// **Záměrná odchylka:** Medusa při tomto čtení zapisuje (MikroORM pošle
/// `update product_category set parent_category_id = case … , updated_at = …` pro všechny
/// načtené kategorie) a kategorie, které jsou zároveň přiřazené ke kolekci, vrací jen
/// s `id`, rodičem, dětmi, výrobky a `updated_at` (bez názvu) — chyba identitní mapy.
/// Rust nezapisuje a vrací všechny kategorie celé.
async fn categories(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let q = query_pairs(&req);
    let keys = ["limit", "offset", "collection_id"];
    if let Some(e) = query_error(&q, &keys) {
        return e.into_response();
    }
    let get = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    let (Some(limit), Some(offset)) = (int_param(get("limit").as_ref(), 100, 1, 200), int_param(get("offset").as_ref(), 0, 0, i64::MAX / 2)) else {
        return ApiError::Invalid("Invalid request: limit must be 1–200, offset at least 0".into()).into_response();
    };
    let collection = get("collection_id");
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let assignments: Vec<Obj> = sqlx::query("select * from collection_category_assignment where deleted_at is null and ($1::text is null or collection_id = $1) order by id")
            .bind(&collection)
            .fetch_all(pool)
            .await?
            .iter()
            .map(row_json)
            .collect();
        let only: Option<Vec<String>> = collection.as_ref().map(|_| assignments.iter().filter_map(|a| a.get("category_id").and_then(Value::as_str).map(String::from)).collect());
        let rows: Vec<Obj> = sqlx::query("select * from product_category where deleted_at is null and ($1::text[] is null or id = any($1)) order by id, rank limit $2 offset $3")
            .bind(&only)
            .bind(limit)
            .bind(offset)
            .fetch_all(pool)
            .await?
            .iter()
            .map(row_json)
            .collect();
        let count: i64 = sqlx::query_scalar("select count(*) from product_category where deleted_at is null and ($1::text[] is null or id = any($1))").bind(&only).fetch_one(pool).await?;
        let ids: Vec<String> = rows.iter().filter_map(|r| r.get("id").and_then(Value::as_str).map(String::from)).collect();
        // Děti bez řazení (dotaz MikroORM) = fyzické pořadí řádků; čtení Medusy je samo přepisuje.
        let children: Vec<(String, String)> = sqlx::query_as("select parent_category_id, id from product_category where deleted_at is null and parent_category_id = any($1) order by ctid")
            .bind(&ids)
            .fetch_all(pool)
            .await?;
        let products: Vec<Obj> = if ids.is_empty() {
            vec![]
        } else {
            fetch_lit(
                &state,
                &format!(
                    r#"select "p0"."product_category_id" as "category", "p1"."id", "p1"."title", "p1"."thumbnail", "p1"."status" from "product_category_product" as "p0" inner join "product" as "p1" on "p0"."product_id" = "p1"."id" where "p0"."product_category_id" in ({}) and "p1"."deleted_at" is null"#,
                    lit_list(&ids)
                ),
            )
            .await?
        };
        let mut cats: Vec<(i64, Value)> = rows
            .into_iter()
            .map(|mut c| {
                let id = c.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                let parent = c.get("parent_category_id").and_then(Value::as_str).map(|p| json!({ "id": p })).unwrap_or(Value::Null);
                c.insert("parent_category".into(), parent);
                let kids: Vec<Value> = children.iter().filter(|(p, _)| *p == id).map(|(_, k)| json!({ "id": k })).collect();
                c.insert("category_children".into(), Value::Array(kids.clone()));
                let ps: Vec<Value> = products
                    .iter()
                    .filter(|p| p.get("category").and_then(Value::as_str) == Some(id.as_str()))
                    .map(|p| json!({ "id": p.get("id"), "title": p.get("title"), "thumbnail": p.get("thumbnail"), "status": p.get("status") }))
                    .collect();
                c.insert("products".into(), Value::Array(ps));
                c.insert("children".into(), Value::Array(kids));
                // `new Map(assignments…)` — u dvou přiřazení vyhraje poslední.
                let a = assignments.iter().rev().find(|a| a.get("category_id").and_then(Value::as_str) == Some(id.as_str()));
                c.insert("collection_id".into(), a.and_then(|a| a.get("collection_id")).cloned().unwrap_or(Value::Null));
                let order = a.and_then(|a| a.get("display_order")).cloned().unwrap_or(Value::Null);
                c.insert("display_order".into(), order.clone());
                (order.as_i64().unwrap_or(9999), Value::Object(c))
            })
            .collect();
        cats.sort_by_key(|c| c.0);
        Ok(json!({ "categories": cats.into_iter().map(|c| c.1).collect::<Vec<_>>(), "count": count, "limit": limit, "offset": offset }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── sezónní výběry: čtení ───────────────────────────────────────────────────────

/// `query.graph(seasonal_selection, ["*", "items.*", "items.product.*", "price_list.*"])`
/// + sada u položky, položky podle `display_order`.
async fn load_selections(state: &AppState, id: Option<&str>, status: Option<&str>, limit: i64, offset: i64, annotate: bool) -> ApiResult<(Vec<Value>, i64)> {
    let rows: Vec<Obj> = sqlx::query(
        "select * from seasonal_selection where deleted_at is null and ($1::text is null or id = $1) and ($2::text is null or publication_status::text = $2)
          order by id limit $3 offset $4",
    )
    .bind(id)
    .bind(status)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(row_json)
    .collect();
    let count: i64 = sqlx::query_scalar("select count(*) from seasonal_selection where deleted_at is null and ($1::text is null or id = $1) and ($2::text is null or publication_status::text = $2)")
        .bind(id)
        .bind(status)
        .fetch_one(&state.db)
        .await?;
    let ids: Vec<String> = rows.iter().filter_map(|r| r.get("id").and_then(Value::as_str).map(String::from)).collect();
    let items: Vec<Obj> = sqlx::query("select * from seasonal_selection_item where deleted_at is null and selection_id = any($1) order by ctid").bind(&ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let pids: Vec<String> = items.iter().filter_map(|i| i.get("product_id").and_then(Value::as_str).map(String::from)).collect();
    let products: Vec<Obj> = sqlx::query("select * from product where deleted_at is null and id = any($1)").bind(&pids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let pl_ids: Vec<String> = rows.iter().filter_map(|r| r.get("linked_price_list_id").and_then(Value::as_str).map(String::from)).collect();
    let lists: Vec<Obj> = sqlx::query("select * from price_list where deleted_at is null and id = any($1)").bind(&pl_ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let bundle_by = if annotate && !pids.is_empty() { crate::admin::wb::bundle_by_product(&state.db).await?.0 } else { Default::default() };
    let out = rows
        .into_iter()
        .map(|mut s| {
            let sid = s.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let mut mine: Vec<Value> = items
                .iter()
                .filter(|i| i.get("selection_id").and_then(Value::as_str) == Some(sid.as_str()))
                .map(|i| {
                    let mut i = i.clone();
                    let pid = i.get("product_id").and_then(Value::as_str).unwrap_or("").to_string();
                    if let Some(p) = products.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(pid.as_str())) {
                        // `product.*` přes odkaz: vztahy k jednomu uvnitř modulu výrobků jako `{id}` / `null`.
                        let mut p = p.clone();
                        for (rel, fk) in [("collection", "collection_id"), ("type", "type_id")] {
                            let stub = p.get(fk).and_then(Value::as_str).map(|id| json!({ "id": id })).unwrap_or(Value::Null);
                            p.insert(rel.into(), stub);
                        }
                        i.insert("product".into(), Value::Object(p));
                    }
                    if annotate {
                        i.insert("bundle".into(), bundle_by.get(&pid).map(|(id, title)| json!({ "id": id, "title": title })).unwrap_or(Value::Null));
                    }
                    Value::Object(i)
                })
                .collect();
            // `query.graph` vrací položky už podle `display_order` (naměřeno), seznam řadí znovu.
            // Shoda pořadí → podle id (naměřeno u položek se stejným `display_order`).
            mine.sort_by(|a, b| {
                let k = |i: &Value| (i.get("display_order").and_then(Value::as_i64).unwrap_or(0), i.get("id").and_then(Value::as_str).unwrap_or("").to_string());
                k(a).cmp(&k(b))
            });
            s.insert("items".into(), Value::Array(mine));
            if let Some(pl) = s.get("linked_price_list_id").and_then(Value::as_str).and_then(|p| lists.iter().find(|l| l.get("id").and_then(Value::as_str) == Some(p))) {
                s.insert("price_list".into(), Value::Object(pl.clone()));
            }
            Value::Object(s)
        })
        .collect();
    Ok((out, count))
}

async fn selections(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let q = query_pairs(&req);
    if let Some(e) = query_error(&q, &["limit", "offset", "publication_status"]) {
        return e.into_response();
    }
    let get = |k: &str| q.iter().find(|(a, _)| a == k).map(|(_, v)| v.clone());
    let status = get("publication_status");
    if status.as_deref().is_some_and(|s| !["draft", "published", "archived"].contains(&s)) {
        return ApiError::Invalid("Invalid request: publication_status must be draft, published or archived".into()).into_response();
    }
    let (Some(limit), Some(offset)) = (int_param(get("limit").as_ref(), 50, 1, 100), int_param(get("offset").as_ref(), 0, 0, i64::MAX / 2)) else {
        return ApiError::Invalid("Invalid request: limit must be 1–100, offset at least 0".into()).into_response();
    };
    match load_selections(&state, None, status.as_deref(), limit, offset, true).await {
        Ok((list, count)) => Json(json!({ "seasonal_selections": list, "count": count, "limit": limit, "offset": offset })).into_response(),
        Err(e) => e.into_response(),
    }
}

/// Detail (`retrieve`) — bez sady u položek a bez řazení (jen `query.graph`).
async fn one(state: &AppState, id: &str) -> ApiResult<Option<Value>> {
    Ok(load_selections(state, Some(id), None, 1, 0, false).await?.0.into_iter().next())
}

async fn selection(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    match one(&state, &id).await {
        Ok(Some(s)) => Json(json!({ "seasonal_selection": s })).into_response(),
        Ok(None) => ApiError::NotFound("Seasonal selection was not found.".into()).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── sezónní výběry: zápis ───────────────────────────────────────────────────────

/// Ověřené tělo (`PostSeasonalSelectionSchema`, u úpravy `.partial()`); `None` = Medusa.
struct Body {
    fields: Obj,
    items: Option<Vec<(String, Option<i64>)>>,
}

fn parse_body(b: &Obj, partial: bool) -> Option<Body> {
    let known = ["title", "handle", "description", "cover_image_url", "mobile_image_url", "publication_status", "starts_at", "ends_at", "linked_price_list_id", "on_end", "items"];
    if b.keys().any(|k| !known.contains(&k.as_str())) {
        return None;
    }
    let mut f = Obj::new();
    for k in ["title", "handle"] {
        match b.get(k) {
            None if partial => {}
            Some(Value::String(s)) if !s.is_empty() => {
                f.insert(k.into(), json!(s));
            }
            _ => return None,
        }
    }
    for k in ["description", "cover_image_url", "mobile_image_url", "linked_price_list_id"] {
        match b.get(k) {
            None => {}
            Some(Value::Null) => {
                f.insert(k.into(), Value::Null);
            }
            Some(Value::String(s)) => {
                if k.ends_with("_url") && url::Url::parse(s).is_err() {
                    return None;
                }
                f.insert(k.into(), json!(s));
            }
            _ => return None,
        }
    }
    // `PostSeasonalSelectionSchema.partial()` výchozí hodnoty neruší (naměřeno): úprava bez
    // `publication_status` vrátí výběr do konceptu a bez `items` smaže všechny položky.
    match b.get("publication_status") {
        None => {
            f.insert("publication_status".into(), json!("draft"));
        }
        Some(Value::String(s)) if ["draft", "published", "archived"].contains(&s.as_str()) => {
            f.insert("publication_status".into(), json!(s));
        }
        _ => return None,
    }
    match b.get("on_end") {
        None => {}
        Some(Value::String(s)) if ["keep_selling", "hide_products"].contains(&s.as_str()) => {
            f.insert("on_end".into(), json!(s));
        }
        _ => return None,
    }
    for k in ["starts_at", "ends_at"] {
        match b.get(k) {
            None => {}
            Some(Value::Null) => {
                f.insert(k.into(), Value::Null);
            }
            // `z.coerce.date()` — text ve tvaru ISO (jiné tvary JS data → Medusa).
            Some(Value::String(s)) => {
                let d = chrono::DateTime::parse_from_rfc3339(s).ok()?;
                f.insert(k.into(), json!(crate::db::iso(d.with_timezone(&chrono::Utc))));
            }
            _ => return None,
        }
    }
    let items = match b.get("items") {
        None => Some(vec![]),
        Some(Value::Array(a)) => {
            let mut out = vec![];
            for i in a {
                let o = i.as_object()?;
                if o.keys().any(|k| k != "product_id" && k != "display_order") {
                    return None;
                }
                let pid = o.get("product_id").and_then(Value::as_str).filter(|s| !s.is_empty())?.to_string();
                let order = match o.get("display_order") {
                    None => None,
                    Some(Value::Number(n)) if n.as_i64().is_some_and(|v| v >= 0) => n.as_i64(),
                    _ => return None,
                };
                out.push((pid, order));
            }
            Some(out)
        }
        _ => return None,
    };
    Some(Body { fields: f, items })
}

/// `validateReferences` — konec po začátku, ceník a výrobky existují.
async fn validate(state: &AppState, b: &Body) -> ApiResult<Option<ApiError>> {
    let at = |k: &str| b.fields.get(k).and_then(Value::as_str).and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
    if let (Some(s), Some(e)) = (at("starts_at"), at("ends_at")) {
        if s >= e {
            return Ok(Some(ApiError::Invalid("Seasonal selection end must be later than its start.".into())));
        }
    }
    if let Some(pl) = b.fields.get("linked_price_list_id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        let n: i64 = sqlx::query_scalar("select count(*) from price_list where id = $1 and deleted_at is null").bind(pl).fetch_one(&state.db).await?;
        if n == 0 {
            return Ok(Some(ApiError::Invalid("Price list was not found.".into())));
        }
    }
    if let Some(items) = &b.items {
        let mut ids: Vec<String> = vec![];
        for (p, _) in items {
            if !ids.contains(p) {
                ids.push(p.clone());
            }
        }
        if !ids.is_empty() {
            let n: i64 = sqlx::query_scalar("select count(*) from product where id = any($1) and deleted_at is null").bind(&ids).fetch_one(&state.db).await?;
            if n as usize != ids.len() {
                return Ok(Some(ApiError::Invalid("One or more seasonal-selection products do not exist.".into())));
            }
        }
    }
    Ok(None)
}

async fn insert_items(tx: &mut sqlx::PgConnection, sid: &str, items: &[(String, Option<i64>)]) -> ApiResult<()> {
    for (i, (pid, order)) in items.iter().enumerate() {
        let mut r = Obj::new();
        r.insert("id".into(), json!(crate::ids::ulid()));
        r.insert("selection_id".into(), json!(sid));
        r.insert("product_id".into(), json!(pid));
        r.insert("display_order".into(), json!(order.unwrap_or(i as i64)));
        wdb::insert(tx, "seasonal_selection_item", &r).await?;
    }
    Ok(())
}

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json().and_then(|b| parse_body(&b, false)) else { return ApiError::Invalid("Invalid seasonal selection".into()).into_response(); };
    let r: ApiResult<Result<Value, ApiError>> = async {
        if let Some(e) = validate(&state, &b).await? {
            return Ok(Err(e));
        }
        let handle = b.fields.get("handle").and_then(Value::as_str).unwrap_or("");
        let taken: i64 = sqlx::query_scalar("select count(*) from seasonal_selection where handle = $1").bind(handle).fetch_one(&state.db).await?;
        if taken > 0 {
            return Ok(Err(ApiError::Invalid(format!("Seasonal selection with handle: {handle}, already exists."))));
        }
        let id = crate::ids::ulid();
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        for k in ["title", "handle"] {
            row.insert(k.into(), b.fields.get(k).cloned().unwrap_or(Value::Null));
        }
        for k in ["description", "cover_image_url", "mobile_image_url", "starts_at", "ends_at", "linked_price_list_id"] {
            row.insert(k.into(), b.fields.get(k).cloned().unwrap_or(Value::Null));
        }
        row.insert("publication_status".into(), b.fields.get("publication_status").cloned().unwrap_or(json!("draft")));
        // Krok workflow `on_end` nepředá (výchozí `keep_selling`) — jako Medusa.
        row.insert("on_end".into(), json!("keep_selling"));
        let mut tx = state.db.begin().await?;
        wdb::insert(&mut tx, "seasonal_selection", &row).await?;
        insert_items(&mut tx, &id, b.items.as_deref().unwrap_or(&[])).await?;
        tx.commit().await?;
        Ok(Ok(one(&state, &id).await?.unwrap_or(Value::Null)))
    }
    .await;
    match r {
        Ok(Ok(s)) => (axum::http::StatusCode::CREATED, Json(json!({ "seasonal_selection": s }))).into_response(),
        Ok(Err(e)) | Err(e) => e.into_response(),
    }
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json().and_then(|b| parse_body(&b, true)) else { return ApiError::Invalid("Invalid seasonal selection".into()).into_response(); };
    let r: ApiResult<Result<Value, ApiError>> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::rows(&mut tx, "select * from seasonal_selection where id = $1[1] and deleted_at is null", &[id.clone()]).await?.into_iter().next() else {
            return Ok(Err(ApiError::NotFound(format!("SeasonalSelection id not found: {id}"))));
        };
        drop(tx);
        if let Some(e) = validate(&state, &b).await? {
            return Ok(Err(e));
        }
        if let Some(h) = b.fields.get("handle").and_then(Value::as_str) {
            let taken: i64 = sqlx::query_scalar("select count(*) from seasonal_selection where handle = $1 and id <> $2").bind(h).bind(&id).fetch_one(&state.db).await?;
            if taken > 0 {
                return Ok(Err(ApiError::Invalid(format!("Seasonal selection with handle: {h}, already exists."))));
            }
        }
        let mut tx = state.db.begin().await?;
        wdb::update(&mut tx, "seasonal_selection", &cur, &b.fields).await?;
        if let Some(items) = &b.items {
            sqlx::query("delete from seasonal_selection_item where selection_id = $1 and deleted_at is null").bind(&id).execute(&mut *tx).await?;
            insert_items(&mut tx, &id, items).await?;
        }
        tx.commit().await?;
        Ok(Ok(one(&state, &id).await?.unwrap_or(Value::Null)))
    }
    .await;
    match r {
        Ok(Ok(s)) => Json(json!({ "seasonal_selection": s })).into_response(),
        Ok(Err(e)) | Err(e) => e.into_response(),
    }
}

async fn remove(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let exists: bool = match sqlx::query_scalar("select exists(select 1 from seasonal_selection where id = $1 and deleted_at is null)").bind(&id).fetch_one(&state.db).await {
        Ok(e) => e,
        Err(e) => return ApiError::Db(e).into_response(),
    };
    if !exists {
        return ApiError::NotFound(format!("SeasonalSelection with id: {id} was not found")).into_response();
    }
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        sqlx::query("delete from seasonal_selection_item where selection_id = $1 and deleted_at is null").bind(&id).execute(&mut *tx).await?;
        sqlx::query("delete from seasonal_selection where id = $1").bind(&id).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => Json(json!({ "id": id, "deleted": true, "object": "seasonal_selection" })).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── kolekce: zápis (`workflows/manage-merchant-collection.ts`) ─────────────────

/// Kontrola kategorií `upsertCollectionMerchandisingStep`: všechny existují, žádnou nemá
/// jiná kolekce.
async fn check_categories(pool: &sqlx::PgPool, collection_id: Option<&str>, cats: &[(String, Option<i64>)]) -> ApiResult<Option<ApiError>> {
    let mut ids: Vec<String> = Vec::new();
    for (c, _) in cats {
        if !ids.contains(c) {
            ids.push(c.clone());
        }
    }
    if !ids.is_empty() {
        let found: i64 = sqlx::query_scalar("select count(*) from product_category where deleted_at is null and id = any($1)").bind(&ids).fetch_one(pool).await?;
        if found != ids.len() as i64 {
            return Ok(Some(ApiError::Invalid("One or more selected product categories do not exist.".into())));
        }
    }
    let occupied: Vec<(String, String)> = sqlx::query_as("select category_id, collection_id from collection_category_assignment where deleted_at is null and category_id = any($1) order by id")
        .bind(&ids)
        .fetch_all(pool)
        .await?;
    if let Some((cat, _)) = cats.iter().find(|(c, _)| occupied.iter().any(|(oc, col)| oc == c && Some(col.as_str()) != collection_id)) {
        return Ok(Some(ApiError::Invalid(format!("Category {cat} is already assigned to another collection."))));
    }
    if ids.len() != cats.len() {
        // Dvakrát táž kategorie — jedinečný index přiřazení.
        return Ok(Some(ApiError::Invalid("A category can be assigned to the collection only once.".into())));
    }
    Ok(None)
}

/// `updateCollections_` / `createCollections_` s `product_ids`: vybrané výrobky dostanou
/// kolekci; při úpravě se ostatním výrobkům kolekce zruší (`collection_id = null`).
async fn set_collection_products(tx: &mut sqlx::PgConnection, collection_id: &str, product_ids: &[String], dissociate: bool) -> ApiResult<()> {
    if dissociate {
        sqlx::query("update product set collection_id = null, updated_at = now() where collection_id = $1 and deleted_at is null and not (id = any($2))")
            .bind(collection_id)
            .bind(product_ids)
            .execute(&mut *tx)
            .await?;
    }
    // Výrobky kolekce se čtou bez `ORDER BY` (fyzické pořadí řádků) — záleží na pořadí zápisu.
    // Založení (`createCollections_` → `upsertWithReplace` → `upsertMany_`): jediný
    // `nativeUpdateMany` = jeden UPDATE nad `id in (…)`, řádky v pořadí, v jakém je najde plán.
    if !dissociate {
        if !product_ids.is_empty() {
            sqlx::query("update product set collection_id = $1, updated_at = now() where id = any($2) and deleted_at is null")
                .bind(collection_id)
                .bind(product_ids)
                .execute(&mut *tx)
                .await?;
        }
        return Ok(());
    }
    // Úprava (`updateCollections_` → `productService_.update` se selektorem): po jednom
    // v opačném pořadí seznamu (naměřeno v `rs/feat-admin`) — poslední v seznamu je ve výpisu první.
    for pid in product_ids.iter().rev() {
        sqlx::query("update product set collection_id = $1, updated_at = now() where id = $2 and deleted_at is null and collection_id is distinct from $1")
            .bind(collection_id)
            .bind(pid)
            .execute(&mut *tx)
            .await?;
    }
    Ok(())
}

/// `PATCH /admin/merchant-catalog/collections/:id` — `updateMerchantCollectionWorkflow`:
/// nativní úprava kolekce (název, adresa, `metadata` sloučením, `product_ids`;
/// `product-collection.updated`), profil kolekce (upravit / založit), kategorie celé
/// nahradit (staré přiřazení smazat natvrdo, nová s pořadím).
pub(crate) async fn collection_patch(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let input = match raw.json().map(|b| parse_collection_patch(&b)) {
        Some(Ok(i)) => i,
        Some(Err(m)) => return ApiError::Invalid(m).into_response(),
        None => return ApiError::Invalid("Invalid request body".into()).into_response(),
    };
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let exists: bool = sqlx::query_scalar("select exists(select 1 from product_collection where id = $1 and deleted_at is null)").bind(&id).fetch_one(pool).await?;
        if !exists {
            return Err(ApiError::NotFound(format!("ProductCollection id not found: {id}")));
        }
        if let Some(h) = &input.handle {
            let n: i64 = sqlx::query_scalar("select count(*) from product_collection where handle = $1 and deleted_at is null and id <> $2").bind(h).bind(&id).fetch_one(pool).await?;
            if n > 0 {
                return Err(ApiError::Invalid(format!("Product collection with handle: {h}, already exists.")));
            }
        }
        if let Some(cats) = &input.categories {
            if let Some(e) = check_categories(pool, Some(&id), cats).await? {
                return Err(e);
            }
        }
        let mut tx = pool.begin().await?;
        let mut native = Obj::new();
        if let Some(t) = &input.title {
            native.insert("title".into(), json!(t));
        }
        if let Some(h) = &input.handle {
            native.insert("handle".into(), json!(h));
        }
        let cur = wdb::get(&mut tx, "product_collection", &id).await?.unwrap_or_default();
        match &input.metadata {
            // `mergeMetadata` jen u neprázdného objektu (`isPresent`), jinak přiřazení.
            Some(Value::Object(m)) if !m.is_empty() => {
                native.insert("metadata".into(), super::products::merge_metadata(cur.get("metadata"), m));
            }
            Some(v) => {
                native.insert("metadata".into(), v.clone());
            }
            None => {}
        }
        let native_update = input.title.is_some() || input.handle.is_some() || input.metadata.is_some() || input.product_ids.is_some();
        if native_update {
            wdb::update(&mut tx, "product_collection", &cur, &native).await?;
            if let Some(pids) = &input.product_ids {
                set_collection_products(&mut tx, &id, pids, true).await?;
            }
        }
        if let Some(p) = &input.profile {
            let existing = wdb::rows(&mut tx, "select * from collection_profile where collection_id = $1[1] and deleted_at is null order by id", &[id.clone()]).await?;
            match existing.first() {
                Some(cur) => {
                    wdb::update(&mut tx, "collection_profile", cur, p).await?;
                }
                None => {
                    let mut row = p.clone();
                    row.insert("id".into(), json!(crate::ids::ulid()));
                    row.insert("collection_id".into(), json!(id));
                    wdb::insert(&mut tx, "collection_profile", &row).await?;
                }
            }
        }
        if let Some(cats) = &input.categories {
            sqlx::query("delete from collection_category_assignment where collection_id = $1 and deleted_at is null").bind(&id).execute(&mut *tx).await?;
            for (i, (cat, order)) in cats.iter().enumerate() {
                let mut row = Obj::new();
                row.insert("id".into(), json!(crate::ids::ulid()));
                row.insert("collection_id".into(), json!(id));
                row.insert("category_id".into(), json!(cat));
                row.insert("display_order".into(), json!(order.unwrap_or(i as i64)));
                wdb::insert(&mut tx, "collection_category_assignment", &row).await?;
            }
        }
        tx.commit().await?;
        if native_update {
            super::events::emit(&state, vec![super::events::Event::new("product-collection.updated", vec![id.clone()])]);
        }
        let v = merchant_collections(&state, Some(&id), 50, 0).await?;
        Ok(v.get("collections").and_then(Value::as_array).and_then(|a| a.first()).cloned().unwrap_or(Value::Null))
    }
    .await;
    match r {
        Ok(c) => Json(json!({ "collection": c })).into_response(),
        Err(e) => e.into_response(),
    }
}

struct CollectionPatch {
    title: Option<String>,
    handle: Option<String>,
    product_ids: Option<Vec<String>>,
    metadata: Option<Value>,
    /// (kategorie, pořadí) — `categories` nebo `category_ids` (pořadí = index).
    categories: Option<Vec<(String, Option<i64>)>>,
    profile: Option<Obj>,
}

/// `PatchMerchantCollectionSchema` (bez `title`, ten řeší založení zvlášť).
fn parse_collection_patch(b: &Obj) -> Result<CollectionPatch, String> {
    if let Some(k) = b.keys().find(|k| !["title", "handle", "product_ids", "metadata", "category_ids", "categories", "profile"].contains(&k.as_str())) {
        return Err(format!("Invalid request: Unrecognized fields: '{k}'"));
    }
    let text = |k: &str| -> Result<Option<String>, String> {
        match b.get(k) {
            None => Ok(None),
            Some(Value::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
            _ => Err(format!("Invalid request: '{k}' must be a non-empty string")),
        }
    };
    let title = text("title")?;
    let handle = text("handle")?;
    let product_ids = match b.get("product_ids") {
        None => None,
        Some(Value::Array(a)) => Some(a.iter().map(|v| v.as_str().map(String::from)).collect::<Option<Vec<_>>>().ok_or("Invalid request: 'product_ids' must be strings")?),
        Some(_) => return Err("Invalid request: 'product_ids' must be an array".into()),
    };
    let metadata = match b.get("metadata") {
        None => None,
        Some(v @ (Value::Object(_) | Value::Null)) => Some(v.clone()),
        Some(_) => return Err("Invalid request: 'metadata' must be an object".into()),
    };
    let uint = |v: &Value| v.as_f64().filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n < 9.0e15).map(|n| n as i64);
    let bad_cat = || "Invalid request: 'categories' must be [{category_id, display_order?}]".to_string();
    let categories = match (b.get("categories"), b.get("category_ids")) {
        (Some(Value::Array(a)), _) => {
            let mut out = Vec::new();
            for c in a {
                let o = c.as_object().ok_or_else(bad_cat)?;
                let id = o.get("category_id").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(bad_cat)?.to_string();
                let order = match o.get("display_order") {
                    None => None,
                    Some(v) => Some(uint(v).ok_or_else(bad_cat)?),
                };
                out.push((id, order));
            }
            Some(out)
        }
        (Some(_), _) => return Err(bad_cat()),
        (None, Some(Value::Array(a))) => Some(a.iter().map(|v| v.as_str().map(|s| (s.to_string(), None))).collect::<Option<Vec<_>>>().ok_or("Invalid request: 'category_ids' must be strings")?),
        (None, Some(_)) => return Err("Invalid request: 'category_ids' must be an array".into()),
        (None, None) => None,
    };
    let profile = match b.get("profile") {
        None => None,
        Some(Value::Object(p)) => {
            let mut out = Obj::new();
            for (k, v) in p {
                let ok = match k.as_str() {
                    "description" | "seo_title" | "seo_description" => v.is_string() || v.is_null(),
                    "cover_image_url" | "mobile_image_url" => v.is_null() || v.as_str().is_some_and(|u| url::Url::parse(u).is_ok()),
                    "storefront_visible" => v.is_boolean(),
                    "display_order" => uint(v).is_some(),
                    // Vnořený `z.object` neznámé klíče tiše zahodí.
                    _ => continue,
                };
                if !ok {
                    return Err(format!("Invalid request: invalid value for 'profile, {k}'"));
                }
                out.insert(k.clone(), v.clone());
            }
            Some(out)
        }
        Some(_) => return Err("Invalid request: 'profile' must be an object".into()),
    };
    Ok(CollectionPatch { title, handle, product_ids, metadata, categories, profile })
}

/// `POST /admin/merchant-catalog/collections` — `createMerchantCollectionWorkflow`: kolekce
/// (`handle` z názvu jako `toHandle`, `metadata`, `product_ids`), profil vždy (i bez polí),
/// kategorie s pořadím. Chyba kategorií = kolekce se nezaloží (kompenzace workflow).
pub(crate) async fn collection_create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(b) = raw.json() else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    let Some(title) = b.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()).map(str::to_string) else {
        return ApiError::Invalid("Invalid request: Field 'title' is required".into()).into_response();
    };
    let mut rest = b.clone();
    rest.remove("title");
    let input = match parse_collection_patch(&rest) {
        Ok(i) => i,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let handle = input.handle.clone().unwrap_or_else(|| super::products::to_handle(&title));
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let taken: i64 = sqlx::query_scalar("select count(*) from product_collection where handle = $1 and deleted_at is null").bind(&handle).fetch_one(pool).await?;
        if taken > 0 {
            return Err(ApiError::Invalid(format!("Product collection with handle: {handle}, already exists.")));
        }
        let cats = input.categories.clone().unwrap_or_default();
        if let Some(e) = check_categories(pool, None, &cats).await? {
            return Err(e);
        }
        let id = crate::ids::entity_id("pcol");
        let mut tx = pool.begin().await?;
        let mut row = Obj::new();
        row.insert("id".into(), json!(id));
        row.insert("title".into(), json!(title));
        row.insert("handle".into(), json!(handle));
        row.insert("metadata".into(), input.metadata.clone().unwrap_or(Value::Null));
        wdb::insert(&mut tx, "product_collection", &row).await?;
        if let Some(pids) = &input.product_ids {
            set_collection_products(&mut tx, &id, pids, false).await?;
        }
        let mut prof = input.profile.clone().unwrap_or_default();
        prof.insert("id".into(), json!(crate::ids::ulid()));
        prof.insert("collection_id".into(), json!(id));
        wdb::insert(&mut tx, "collection_profile", &prof).await?;
        for (i, (cat, order)) in cats.iter().enumerate() {
            let mut a = Obj::new();
            a.insert("id".into(), json!(crate::ids::ulid()));
            a.insert("collection_id".into(), json!(id));
            a.insert("category_id".into(), json!(cat));
            a.insert("display_order".into(), json!(order.unwrap_or(i as i64)));
            wdb::insert(&mut tx, "collection_category_assignment", &a).await?;
        }
        tx.commit().await?;
        super::events::emit(&state, vec![super::events::Event::new("product-collection.created", vec![id.clone()])]);
        let v = merchant_collections(&state, Some(&id), 50, 0).await?;
        Ok(v.get("collections").and_then(Value::as_array).and_then(|a| a.first()).cloned().unwrap_or(Value::Null))
    }
    .await;
    match r {
        Ok(c) => (axum::http::StatusCode::CREATED, Json(json!({ "collection": c }))).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `DELETE /admin/merchant-catalog/collections/:id` — přiřazení kategorií a profil natvrdo,
/// kolekce měkce (`product-collection.deleted`). Výrobkům kolekce zůstane `collection_id`
/// (Medusa ho při měkkém smazání nemění — ověřeno).
pub(crate) async fn collection_delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<()> = async {
        let pool = &state.db;
        let ok: bool = sqlx::query_scalar("select exists(select 1 from product_collection c where c.id = $1 and c.deleted_at is null)").bind(&id).fetch_one(pool).await?;
        if !ok {
            return Err(ApiError::NotFound(format!("ProductCollection id not found: {id}")));
        }
        let mut tx = pool.begin().await?;
        sqlx::query("delete from collection_category_assignment where collection_id = $1 and deleted_at is null").bind(&id).execute(&mut *tx).await?;
        sqlx::query("delete from collection_profile where collection_id = $1 and deleted_at is null").bind(&id).execute(&mut *tx).await?;
        wdb::soft_delete_ids(&mut tx, "product_collection", std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        super::events::emit(&state, vec![super::events::Event::new("product-collection.deleted", vec![id.clone()])]);
        Ok(())
    }
    .await;
    match r {
        Ok(()) => Json(json!({ "id": id, "deleted": true, "object": "merchant_collection" })).into_response(),
        Err(e) => e.into_response(),
    }
}
