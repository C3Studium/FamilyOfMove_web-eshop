//! GET /store/regions, GET /store/regions/:id — jako Medusa 2.18.

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde_json::{json, Map, Value};

use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    fields::{self, Sel},
    store::{list_params, ListParams},
    AppState,
};

const DEFAULTS: &[&str] = &["id", "name", "currency_code", "created_at", "updated_at", "deleted_at", "metadata", "*countries"];
const ALLOWED_FILTERS: &[&str] = &["id", "q", "name", "currency_code"];

async fn load(state: &AppState, ids: Option<&[String]>, sel: &Sel, p: &ListParams) -> ApiResult<(Vec<Value>, i64)> {
    let pool = &state.db;
    let mut where_ = String::from("deleted_at is null");
    let mut args: Vec<String> = Vec::new();
    if let Some(ids) = ids {
        args.push(serde_json::to_string(ids).unwrap_or_default());
        where_ += &format!(" and id in (select jsonb_array_elements_text(${}::jsonb))", args.len());
    }
    for (col, val) in [("name", &p.filters.get("name")), ("currency_code", &p.filters.get("currency_code"))] {
        if let Some(v) = val {
            args.push(serde_json::to_string(v).unwrap_or_default());
            where_ += &format!(" and {col} in (select jsonb_array_elements_text(${}::jsonb))", args.len());
        }
    }
    if let Some(q) = p.filters.get("q").and_then(|v| v.first()) {
        args.push(format!("%{}%", q.replace('%', "\\%").replace('_', "\\_")));
        where_ += &format!(" and (name ilike ${n} or currency_code ilike ${n})", n = args.len());
    }
    let order = p.order_sql(&["id", "name", "currency_code", "created_at", "updated_at"], "id asc");

    let count_sql = format!("select count(*) from region where {where_}");
    let mut cq = sqlx::query_scalar::<_, i64>(&count_sql);
    for a in &args {
        cq = cq.bind(a);
    }
    let count = cq.fetch_one(pool).await?;

    let sql = format!("select * from region where {where_} order by {order} limit {} offset {}", p.limit, p.offset);
    let mut q = sqlx::query(&sql);
    for a in &args {
        q = q.bind(a);
    }
    let rows = q.fetch_all(pool).await?;
    let mut regions: Vec<Map<String, Value>> = rows.iter().map(row_json).collect();

    let region_ids: Vec<String> = regions.iter().filter_map(|r| r["id"].as_str().map(String::from)).collect();
    if sel.wants_relation("countries") && !region_ids.is_empty() {
        let rows = sqlx::query("select * from region_country where region_id = any($1) and deleted_at is null order by iso_2")
            .bind(&region_ids)
            .fetch_all(pool)
            .await?;
        let mut by_region: HashMap<String, Vec<Value>> = HashMap::new();
        for r in rows.iter().map(row_json) {
            let rid = r["region_id"].as_str().unwrap_or_default().to_string();
            by_region.entry(rid).or_default().push(Value::Object(r));
        }
        for r in &mut regions {
            let id = r["id"].as_str().unwrap_or_default().to_string();
            r.insert("countries".into(), Value::Array(by_region.remove(&id).unwrap_or_default()));
        }
    }
    if sel.wants_relation("payment_providers") && !region_ids.is_empty() {
        let rows = sqlx::query(
            "select rpp.region_id, pp.* from region_payment_provider rpp \
             join payment_provider pp on pp.id = rpp.payment_provider_id \
             where rpp.region_id = any($1) and rpp.deleted_at is null and pp.deleted_at is null order by pp.id",
        )
        .bind(&region_ids)
        .fetch_all(pool)
        .await?;
        let mut by_region: HashMap<String, Vec<Value>> = HashMap::new();
        for mut r in rows.iter().map(row_json) {
            let rid = r.remove("region_id").and_then(|v| v.as_str().map(String::from)).unwrap_or_default();
            by_region.entry(rid).or_default().push(Value::Object(r));
        }
        for r in &mut regions {
            let id = r["id"].as_str().unwrap_or_default().to_string();
            r.insert("payment_providers".into(), Value::Array(by_region.remove(&id).unwrap_or_default()));
        }
    }
    let out = regions.into_iter().map(|r| fields::project(&Value::Object(r), sel)).collect();
    Ok((out, count))
}

pub async fn list(State(state): State<Arc<AppState>>, Query(raw): Query<Vec<(String, String)>>) -> ApiResult<Json<Value>> {
    let p = list_params(&raw, ALLOWED_FILTERS, 50)?;
    let sel = fields::parse(p.fields.as_deref(), DEFAULTS);
    let (regions, count) = load(&state, None, &sel, &p).await?;
    Ok(Json(json!({ "regions": regions, "count": count, "offset": p.offset, "limit": p.limit })))
}

pub async fn retrieve(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(raw): Query<Vec<(String, String)>>,
) -> ApiResult<Json<Value>> {
    let p = list_params(&raw, &[], 1)?;
    let sel = fields::parse(p.fields.as_deref(), DEFAULTS);
    let (mut regions, _) = load(&state, Some(&[id.clone()]), &sel, &p).await?;
    match regions.pop() {
        Some(r) => Ok(Json(json!({ "region": r }))),
        None => Err(ApiError::NotFound(format!("Region with id: {id} was not found"))),
    }
}
