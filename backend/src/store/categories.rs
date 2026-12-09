//! GET /store/product-categories, GET /store/product-categories/:id — jako Medusa 2.18.
//!
//! - jen aktivní a neinterní (filtr platí jen pro horní úroveň, ne pro děti / rodiče),
//! - výchozí řazení `id ASC, rank ASC`,
//! - vnořené kategorie mají všechny sloupce; `products` jen u těch, které jsou zároveň
//!   ve výsledku (Medusa je načítá jen pro ně a vnořená entita je táž instance),
//!   jejich `parent_category` / `category_children` se nevypisují (cyklus typu),
//! - výrobky v kategorii: všechny nesmazané (i koncepty), pořadí řádků vazební tabulky.
//!
//! `include_ancestors_tree` / `include_descendants_tree` a operátory nad daty → Medusa.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Postgres, QueryBuilder};

use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    fields::{self, Sel},
    proxy,
    store::{
        catalog::{self, group_by, str_of},
        list_params, ListParams,
    },
    AppState,
};

const DEFAULTS: &[&str] = &[
    "id",
    "name",
    "description",
    "handle",
    "rank",
    "external_id",
    "parent_category_id",
    "created_at",
    "updated_at",
    "metadata",
    "*parent_category",
    "*category_children",
];
const FILTERS: &[&str] = &["q", "id", "name", "description", "handle", "parent_category_id", "external_id"];
/// Stromy a `deleted_at` (MikroORM pak čte i smazané) obchod neposílá — zatím Medusa.
const PROXY_PARAMS: &[&str] = &["include_ancestors_tree", "include_descendants_tree", "deleted_at"];
const DATE_COLUMNS: &[&str] = &["created_at", "updated_at"];
const ORDER_COLUMNS: &[&str] = &[
    "id",
    "name",
    "description",
    "handle",
    "mpath",
    "is_active",
    "is_internal",
    "rank",
    "parent_category_id",
    "external_id",
    "created_at",
    "updated_at",
];

fn push_where(qb: &mut QueryBuilder<'_, Postgres>, p: &ListParams, id: Option<&str>, dates: &[catalog::DateFilter]) {
    qb.push(" where c.deleted_at is null and c.is_active = true and c.is_internal = false");
    catalog::push_date_filters(qb, "c", dates);
    if let Some(id) = id {
        qb.push(" and c.id = ");
        qb.push_bind(id.to_string());
    }
    for col in ["id", "name", "description", "handle", "parent_category_id", "external_id"] {
        if let Some(v) = p.filters.get(col) {
            qb.push(format!(" and c.{col} = any("));
            qb.push_bind(v.clone());
            qb.push(")");
        }
    }
    push_q(qb, p.filters.get("q").and_then(|v| v.first()).map(String::as_str));
}

/// Fulltext kategorie: každé slovo v názvu, popisu nebo handle (`ilike`).
fn push_q(qb: &mut QueryBuilder<'_, Postgres>, q: Option<&str>) {
    if let Some(q) = q {
        for token in q.split_whitespace() {
            let pat = catalog::ilike(token);
            qb.push(" and (c.name ilike ");
            qb.push_bind(pat.clone());
            qb.push(" or c.description ilike ");
            qb.push_bind(pat.clone());
            qb.push(" or c.handle ilike ");
            qb.push_bind(pat);
            qb.push(")");
        }
    }
}

fn should_proxy(raw: &[(String, String)]) -> bool {
    catalog::has_param(raw, PROXY_PARAMS) || raw.iter().any(|(k, v)| k.starts_with("parent_category_id") && v == "null")
}

/// Parametry seznamu: filtry dat počítá Rust; stromy, `$and` / `$or` a `parent_category_id=null`
/// zatím Medusa (obchod je neposílá); jiný vnořený parametr zod Medusy odmítne — Rust taky.
fn split_params(raw: Vec<(String, String)>) -> Result<Option<(Vec<catalog::DateFilter>, Vec<(String, String)>)>, ApiError> {
    let (dates, rest) = catalog::take_date_filters(raw, DATE_COLUMNS);
    if should_proxy(&rest) {
        return Ok(None);
    }
    if catalog::has_nested_param(&rest) {
        return Err(ApiError::Invalid("Invalid request: unsupported query parameter".into()));
    }
    Ok(Some((dates, rest)))
}

/// Rodiče podle id. Při `q` Medusa připojuje rodiče JOINem a filtr fulltextu
/// kategorie platí i pro něj — rodič, který hledanému slovu nevyhoví, je `null`.
async fn by_ids(pool: &PgPool, ids: &[String], q: Option<&str>) -> Result<HashMap<String, Map<String, Value>>, sqlx::Error> {
    let mut out = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    let mut qb = QueryBuilder::new("select c.* from product_category c where c.deleted_at is null and c.id = any(");
    qb.push_bind(ids.to_vec());
    qb.push(")");
    push_q(&mut qb, q);
    let rows = qb.build().fetch_all(pool).await?;
    for r in rows.iter().map(row_json) {
        out.insert(str_of(&r, "id").unwrap_or_default().to_string(), r);
    }
    Ok(out)
}

/// Vztahy ke stránce kategorií a oříznutí podle `fields`.
async fn build(pool: &PgPool, rows: Vec<Map<String, Value>>, sel: &Sel, q: Option<&str>) -> ApiResult<Vec<Value>> {
    let ids: Vec<String> = rows.iter().filter_map(|r| str_of(r, "id").map(String::from)).collect();
    let want_parent = sel.wants_relation("parent_category");
    let want_children = sel.wants_relation("category_children");
    let want_products = sel.wants_relation("products");

    // Výrobky jen pro kategorie ve výsledku.
    let mut products_of: HashMap<String, Vec<Value>> = HashMap::new();
    if want_products && !ids.is_empty() {
        let prows = catalog::fetch_lit(
            pool,
            &format!(
                "select p0.product_category_id as __cid, p1.* from product_category_product as p0 \
                 inner join product as p1 on p0.product_id = p1.id \
                 where p0.product_category_id in ({}) and p1.deleted_at is null",
                catalog::lit_list(&ids)
            ),
        )
        .await?;
        for (cid, list) in group_by(prows, "__cid") {
            products_of.insert(cid, list.into_iter().map(|p| catalog::nested_product(p, true)).collect());
        }
        for id in &ids {
            products_of.entry(id.clone()).or_default();
        }
    }
    // Vnořená kategorie: všechny sloupce + výrobky, pokud je má načtené.
    let nested = |c: &Map<String, Value>| -> Value {
        let mut c = c.clone();
        if let Some(p) = str_of(&c, "id").and_then(|id| products_of.get(id)) {
            c.insert("products".into(), Value::Array(p.clone()));
        }
        Value::Object(c)
    };

    let parents = if want_parent {
        let pids: Vec<String> = rows.iter().filter_map(|r| str_of(r, "parent_category_id").map(String::from)).collect();
        by_ids(pool, &pids, q).await?
    } else {
        HashMap::new()
    };
    let mut children: HashMap<String, Vec<Map<String, Value>>> = HashMap::new();
    if want_children && !ids.is_empty() {
        let crows = catalog::fetch_lit(
            pool,
            &format!(
                "select p0.* from product_category as p0 where p0.deleted_at is null and p0.parent_category_id in ({})",
                catalog::lit_list(&ids)
            ),
        )
        .await?;
        children = group_by(crows, "parent_category_id");
    }

    let mut out = Vec::with_capacity(rows.len());
    for mut c in rows {
        let id = str_of(&c, "id").unwrap_or_default().to_string();
        if want_parent {
            let v = str_of(&c, "parent_category_id").and_then(|p| parents.get(p)).map(nested).unwrap_or(Value::Null);
            c.insert("parent_category".into(), v);
        }
        if want_children {
            let list: Vec<Value> = children.get(&id).map(|l| l.iter().map(nested).collect()).unwrap_or_default();
            c.insert("category_children".into(), Value::Array(list));
        }
        if want_products {
            c.insert("products".into(), Value::Array(products_of.get(&id).cloned().unwrap_or_default()));
        }
        out.push(fields::project(&Value::Object(c), sel));
    }
    Ok(out)
}

pub async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let (dates, raw) = match split_params(catalog::query_pairs(&req)) {
        Ok(Some(x)) => x,
        Ok(None) => return proxy::fallback(State(state), req).await,
        Err(e) => return e.into_response(),
    };
    let res: ApiResult<Value> = async {
        let p = list_params(&raw, FILTERS, 50)?;
        let sel = fields::parse(p.fields.as_deref(), DEFAULTS);
        let order = match p.order.as_deref().filter(|o| !o.is_empty()) {
            None => "c.id asc, c.rank asc".to_string(),
            Some(o) => {
                let (col, dir) = o.strip_prefix('-').map(|c| (c, "desc")).unwrap_or((o, "asc"));
                if !ORDER_COLUMNS.contains(&col) {
                    return Err(ApiError::Invalid(format!("Order field {col} is not valid")));
                }
                format!("c.{col} {dir}")
            }
        };
        let mut cq = QueryBuilder::new("select count(*) from product_category c");
        push_where(&mut cq, &p, None, &dates);
        let count: i64 = cq.build_query_scalar().fetch_one(&state.db).await?;
        let mut q = QueryBuilder::new("select c.* from product_category c");
        push_where(&mut q, &p, None, &dates);
        q.push(format!(" order by {order} limit {} offset {}", p.limit, p.offset));
        let rows: Vec<Map<String, Value>> = q.build().fetch_all(&state.db).await?.iter().map(row_json).collect();
        let q = p.filters.get("q").and_then(|v| v.first()).map(String::as_str);
        let cats = build(&state.db, rows, &sel, q).await?;
        Ok(json!({ "product_categories": cats, "count": count, "offset": p.offset, "limit": p.limit }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = catalog::query_pairs(&req);
    // Detail bere jen `fields` a stromy; stromy zatím Medusa, ostatní odmítne `list_params`.
    if catalog::has_param(&raw, &["include_ancestors_tree", "include_descendants_tree"]) {
        return proxy::fallback(State(state), req).await;
    }
    let res: ApiResult<Value> = async {
        let p = list_params(&raw, &[], 1)?;
        let sel = fields::parse(p.fields.as_deref(), DEFAULTS);
        let mut q = QueryBuilder::new("select c.* from product_category c");
        push_where(&mut q, &p, Some(&id), &[]);
        let rows: Vec<Map<String, Value>> = q.build().fetch_all(&state.db).await?.iter().map(row_json).collect();
        let mut cats = build(&state.db, rows, &sel, None).await?;
        // Medusa 2.18 tady 404 nevrátí: `query.graph` dá prázdné pole, test `!category`
        // neprojde a `{ product_category: undefined }` se zapíše jako `{}`.
        match cats.pop() {
            Some(c) => Ok(json!({ "product_category": c })),
            None => Ok(json!({})),
        }
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}
