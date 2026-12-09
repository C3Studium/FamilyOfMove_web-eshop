//! GET /store/collections, GET /store/collections/:id — jako Medusa 2.18.
//!
//! - výchozí řazení `-created_at` (výchozí hodnota parametru `order`), limit 10,
//! - `q` hledá v názvu,
//! - `*products`: všechny nesmazané výrobky kolekce (i koncepty), pořadí řádků tabulky,
//!   bez vztahu zpět na kolekci.

use std::sync::Arc;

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

const DEFAULTS: &[&str] = &["id", "title", "handle", "external_id", "created_at", "updated_at"];
const FILTERS: &[&str] = &["q", "id", "title", "handle", "external_id"];
const DATE_COLUMNS: &[&str] = &["created_at", "updated_at"];
const ORDER_COLUMNS: &[&str] = &["id", "title", "handle", "external_id", "created_at", "updated_at"];

fn push_where(qb: &mut QueryBuilder<'_, Postgres>, p: &ListParams, id: Option<&str>, dates: &[catalog::DateFilter]) {
    qb.push(" where c.deleted_at is null");
    catalog::push_date_filters(qb, "c", dates);
    if let Some(id) = id {
        qb.push(" and c.id = ");
        qb.push_bind(id.to_string());
    }
    for col in ["id", "title", "handle", "external_id"] {
        if let Some(v) = p.filters.get(col) {
            qb.push(format!(" and c.{col} = any("));
            qb.push_bind(v.clone());
            qb.push(")");
        }
    }
    if let Some(q) = p.filters.get("q").and_then(|v| v.first()) {
        for token in q.split_whitespace() {
            qb.push(" and c.title ilike ");
            qb.push_bind(catalog::ilike(token));
        }
    }
}

async fn build(pool: &PgPool, rows: Vec<Map<String, Value>>, sel: &Sel) -> ApiResult<Vec<Value>> {
    let ids: Vec<String> = rows.iter().filter_map(|r| str_of(r, "id").map(String::from)).collect();
    let mut products = std::collections::HashMap::new();
    if sel.wants_relation("products") && !ids.is_empty() {
        let prows = catalog::fetch_lit(
            pool,
            &format!("select p0.* from product as p0 where p0.deleted_at is null and p0.collection_id in ({})", catalog::lit_list(&ids)),
        )
        .await?;
        products = group_by(prows, "collection_id");
    }
    Ok(rows
        .into_iter()
        .map(|mut c| {
            if sel.wants_relation("products") {
                let id = str_of(&c, "id").unwrap_or_default().to_string();
                let list: Vec<Value> =
                    products.remove(&id).unwrap_or_default().into_iter().map(|p| catalog::nested_product(p, false)).collect();
                c.insert("products".into(), Value::Array(list));
            }
            fields::project(&Value::Object(c), sel)
        })
        .collect())
}

/// Parametry seznamu: filtry dat (`created_at[$gte]`) počítá Rust sám, `$and` / `$or`
/// zatím Medusa (obchod je neposílá); jiný vnořený parametr zod Medusy odmítne — Rust taky.
fn split_params(raw: Vec<(String, String)>) -> Result<Option<(Vec<catalog::DateFilter>, Vec<(String, String)>)>, ApiError> {
    let (dates, rest) = catalog::take_date_filters(raw, DATE_COLUMNS);
    if catalog::has_param(&rest, &[]) {
        return Ok(None);
    }
    if catalog::has_nested_param(&rest) {
        return Err(ApiError::Invalid("Invalid request: unsupported query parameter".into()));
    }
    Ok(Some((dates, rest)))
}

pub async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let (dates, raw) = match split_params(catalog::query_pairs(&req)) {
        Ok(Some(x)) => x,
        Ok(None) => return proxy::fallback(State(state), req).await,
        Err(e) => return e.into_response(),
    };
    let res: ApiResult<Value> = async {
        let p = list_params(&raw, FILTERS, 10)?;
        let sel = fields::parse(p.fields.as_deref(), DEFAULTS);
        let o = p.order.clone().filter(|o| !o.is_empty()).unwrap_or_else(|| "-created_at".into());
        let (col, dir) = o.strip_prefix('-').map(|c| (c.to_string(), "desc")).unwrap_or((o.clone(), "asc"));
        if !ORDER_COLUMNS.contains(&col.as_str()) {
            return Err(ApiError::Invalid(format!("Order field {col} is not valid")));
        }
        let mut cq = QueryBuilder::new("select count(*) from product_collection c");
        push_where(&mut cq, &p, None, &dates);
        let count: i64 = cq.build_query_scalar().fetch_one(&state.db).await?;
        let mut q = QueryBuilder::new("select c.* from product_collection c");
        push_where(&mut q, &p, None, &dates);
        q.push(format!(" order by c.{col} {dir} limit {} offset {}", p.limit, p.offset));
        let rows: Vec<Map<String, Value>> = q.build().fetch_all(&state.db).await?.iter().map(row_json).collect();
        let cols = build(&state.db, rows, &sel).await?;
        Ok(json!({ "collections": cols, "count": count, "offset": p.offset, "limit": p.limit }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    // Detail bere jen `fields` (`createSelectParams`) — cokoli jiného odmítne `list_params`.
    let raw = catalog::query_pairs(&req);
    let res: ApiResult<Value> = async {
        let p = list_params(&raw, &[], 1)?;
        let sel = fields::parse(p.fields.as_deref(), DEFAULTS);
        let mut q = QueryBuilder::new("select c.* from product_collection c");
        push_where(&mut q, &ListParams::default(), Some(&id), &[]);
        let rows: Vec<Map<String, Value>> = q.build().fetch_all(&state.db).await?.iter().map(row_json).collect();
        let mut cols = build(&state.db, rows, &sel).await?;
        match cols.pop() {
            Some(c) => Ok(json!({ "collection": c })),
            None => Err(ApiError::NotFound(format!("Collection with id: {id} was not found"))),
        }
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}
