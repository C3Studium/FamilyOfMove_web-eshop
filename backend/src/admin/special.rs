//! Admin routy, které nejsou jen „seznam / detail entity“.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Map, Value};

use super::{
    graph::{self, Opts, Row},
    query::{self, QueryError},
    retrieve_sel, single, LAYOUT_CONFIGURATIONS, PROMOTIONS, USERS,
};
use crate::{
    auth::context::AuthContext,
    db::row_json,
    error::{ApiError, ApiResult},
    fields,
    store::catalog::query_pairs,
    AppState,
};

/// `GET /admin/users/me` — přihlášený správce (`actor_id`).
pub async fn users_me(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let res: Result<Response, QueryError> = async {
        let p = query::parse(&raw, &[], &[])?;
        let id = ctx.actor_id().to_string();
        if id.is_empty() {
            return Ok(ApiError::NotFound("User ID not found".into()).into_response());
        }
        let sel = fields::parse(p.fields.as_deref(), USERS.defaults);
        Ok(match retrieve_sel(&state, graph::entity("user"), &id, &sel, false).await.map_err(QueryError::Api)? {
            Some(u) => single("user", u),
            None => ApiError::NotFound(format!("User with id: {id} was not found")).into_response(),
        })
    }
    .await;
    match res {
        Ok(r) => r,
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => super::unsupported(),
    }
}

/// `GET /admin/promotions/:id` — id **nebo kód** akce.
pub async fn promotion_retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let res: Result<Option<Value>, QueryError> = async {
        let p = query::parse(&raw, &[], &[])?;
        let ent = graph::entity("promotion");
        let mut sel = fields::parse(p.fields.as_deref(), PROMOTIONS.defaults);
        graph::normalize(ent, &mut sel);
        let alive = " and t.deleted_at is null";
        let sql = format!("select t.* from promotion t where (t.id = $1 or t.code = $1){alive} order by t.id limit 1");
        let mut rows: Vec<Row> = sqlx::query(&sql).bind(&id).fetch_all(&state.db).await.map_err(|e| QueryError::Api(e.into()))?.iter().map(row_json).collect();
        graph::attach(&state.db, ent, &mut rows, &sel, Vec::new(), Opts::default()).await.map_err(QueryError::Api)?;
        Ok(rows.into_iter().next().map(|r| fields::project(&Value::Object(r), &sel)))
    }
    .await;
    match res {
        Ok(Some(v)) => single("promotion", v),
        Ok(None) => super::not_found(PROMOTIONS.not_found, &id),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => super::unsupported(),
    }
}

/// `GET /admin/layouts/configurations` — vlastní rozložení správce a výchozí systémová.
pub async fn layout_configurations(state: Arc<AppState>, ctx: AuthContext, req: Request) -> Response {
    let raw = query_pairs(&req);
    let actor = ctx.actor_id().replace('\'', "''");
    let extra = format!("({{a}}.user_id = '{actor}' or {{a}}.is_system_default = true)");
    match super::list_rows(&state, &LAYOUT_CONFIGURATIONS, &raw, Some(extra)).await {
        Ok((items, count, offset, limit)) => {
            Json(json!({ "layout_configurations": items, "count": count, "offset": offset, "limit": limit })).into_response()
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => super::unsupported(),
    }
}

async fn one_row(state: &AppState, sql: &str, binds: &[&str]) -> ApiResult<Option<Map<String, Value>>> {
    let mut q = sqlx::query(sql);
    for b in binds {
        q = q.bind(*b);
    }
    Ok(q.fetch_optional(&state.db).await?.as_ref().map(row_json))
}

/// `GET /admin/layouts/:zone/configuration` (Medusa `getConfigurations`).
pub async fn layout_zone(State(state): State<Arc<AppState>>, Extension(ctx): Extension<AuthContext>, Path(zone): Path<String>) -> ApiResult<Json<Value>> {
    let user = ctx.actor_id();
    let personal = one_row(
        &state,
        "select * from layout_configuration where zone = $1 and user_id = $2 and deleted_at is null order by id limit 1",
        &[&zone, user],
    )
    .await?;
    let default = one_row(
        &state,
        "select * from layout_configuration where zone = $1 and is_system_default = true and deleted_at is null order by id limit 1",
        &[&zone],
    )
    .await?;
    let key = format!("active_layout.{zone}");
    let pref = one_row(&state, "select value from user_preference where user_id = $1 and key = $2 and deleted_at is null limit 1", &[user, &key]).await?;
    let stored = pref
        .as_ref()
        .and_then(|p| p.get("value"))
        .and_then(|v| v.get("scope"))
        .and_then(Value::as_str)
        .filter(|s| *s == "personal" || *s == "default")
        .map(String::from);
    let active = match (stored.as_deref(), &personal) {
        (Some("personal"), Some(_)) => "personal",
        (Some("default"), _) => "default",
        (_, Some(_)) => "personal",
        _ => "default",
    };
    Ok(Json(json!({
        "personal_configuration": personal.map(Value::Object).unwrap_or(Value::Null),
        "default_configuration": default.map(Value::Object).unwrap_or(Value::Null),
        "active_scope": active,
    })))
}

/// `GET /admin/plugins` — pluginy z `medusa-config` (`plugins: ['@medusajs/draft-order']`).
/// Konfiguraci JS Rust nečte; seznam drží s ní v souladu tahle konstanta.
pub async fn plugins() -> Json<Value> {
    Json(json!({ "plugins": [{ "name": "@medusajs/draft-order" }] }))
}

/// `GET /admin/feature-flags` (veřejná) — příznaky Medusy 2.18 a jejich `MEDUSA_FF_*`.
pub async fn feature_flags() -> Json<Value> {
    const FLAGS: &[&str] = &["backend_hmr", "caching", "index_engine", "rbac_filter_fields", "rbac", "translation", "view_configurations"];
    let mut m = Map::new();
    for f in FLAGS {
        let env = std::env::var(format!("MEDUSA_FF_{}", f.to_uppercase())).unwrap_or_default();
        m.insert((*f).into(), Value::Bool(matches!(env.trim(), "true" | "1")));
    }
    Json(json!({ "feature_flags": Value::Object(m) }))
}
