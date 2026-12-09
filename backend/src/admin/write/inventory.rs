//! Sklad — `updateInventoryLevelsWorkflow` (`POST /admin/inventory-items/:id/location-levels/:location_id`).
//!
//! Úroveň musí existovat (jinak 404 „Item … is not stocked at location …“ jako Medusa),
//! zapíše se `stocked_quantity` / `incoming_quantity` i s `raw_*` (bignumber), jen když se
//! liší. Událost `inventory-level.updated` (obnova obchodu odloženě o 2 s).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use serde_json::{json, Value};

use super::{
    events::{self, Event},
    products::raw,
    wdb::{self, Obj},
};
use crate::{
    admin::{query::QueryError, retrieve_row, single, INVENTORY_ITEMS},
    error::{ApiError, ApiResult},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/inventory-items/{id}/location-levels/{location_id}", post(level_update))
}

fn qty_ok(v: &Value) -> bool {
    v.as_f64().is_some_and(|n| n >= 0.0)
}

async fn level_update(State(state): State<Arc<AppState>>, Path((item, location)): Path<(String, String)>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    // `AdminUpdateInventoryLocationLevel` (strict, čísla ≥ 0).
    if let Some(k) = body.keys().find(|k| !matches!(k.as_str(), "stocked_quantity" | "incoming_quantity")) {
        return ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{k}'")).into_response();
    }
    if let Some((k, _)) = body.iter().find(|(_, v)| !qty_ok(v)) {
        return ApiError::Invalid(format!("Invalid request: '{k}' must be a number at least 0")).into_response();
    }
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let levels = wdb::rows(
            &mut tx,
            "select * from inventory_level where inventory_item_id = $1[1] and location_id = $1[2] and deleted_at is null",
            &[item.clone(), location.clone()],
        )
        .await?;
        let Some(level) = levels.into_iter().next() else { return Ok(false) };
        let mut ch = Obj::new();
        for k in ["stocked_quantity", "incoming_quantity"] {
            if let Some(v) = body.get(k) {
                ch.insert(k.into(), v.clone());
                ch.insert(format!("raw_{k}"), json!({ "value": crate::body::js_string(v), "precision": 20 }));
            }
        }
        wdb::update(&mut tx, "inventory_level", &level, &ch).await?;
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match r {
        Ok(true) => {}
        Ok(false) => return ApiError::NotFound(format!("Item {item} is not stocked at location {location}")).into_response(),
        Err(e) => return e.into_response(),
    }
    events::emit(&state, vec![Event::new("inventory-level.updated", vec![item.clone()])]);
    match retrieve_row(&state, &INVENTORY_ITEMS, &item, &raw.query(), &[]).await {
        Ok(Some(v)) => single("inventory_item", v),
        Ok(None) => axum::Json(json!({})).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => ApiError::Invalid("Unsupported query parameters".into()).into_response(),
    }
}
