//! Skladová položka — `POST /admin/inventory-items/:id` (`updateInventoryItemsWorkflow`,
//! `AdminUpdateInventoryItem`). Admin projektu tudy ukládá hranici upozornění
//! (`metadata.low_stock_threshold`, Sklad v Produkty+), nativní admin údaje položky.
//! `metadata` se přepíše celé (služba modulu, ne `mergeMetadata`). Událost
//! `inventory-item.updated` v projektu nikdo neposlouchá.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use serde_json::Value;

use super::{
    products::{bad_field, fits, not_object, raw, unsupported_query, T},
    wdb,
};
use crate::{
    admin::{query::QueryError, retrieve_row, single, INVENTORY_ITEMS},
    error::{ApiError, ApiResult},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/inventory-items/{id}", post(update))
}

const SCHEMA: &[(&str, T)] = &[
    ("sku", T::NullStr),
    ("hs_code", T::NullStr),
    ("weight", T::NullNum),
    ("length", T::NullNum),
    ("height", T::NullNum),
    ("width", T::NullNum),
    ("origin_country", T::NullStr),
    ("mid_code", T::NullStr),
    ("material", T::NullStr),
    ("title", T::NullStr),
    ("description", T::NullStr),
    ("thumbnail", T::NullStr),
    ("metadata", T::NullRecord),
];

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return not_object() };
    if let Some((k, _)) = body.iter().find(|(k, v)| !(k.as_str() == "requires_shipping" && v.is_boolean()) && !SCHEMA.iter().any(|(n, t)| n == k && fits(v, *t))) {
        return bad_field(k);
    }
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::get(&mut tx, "inventory_item", &id).await?.filter(|c| c.get("deleted_at").is_none_or(Value::is_null)) else {
            return Err(ApiError::NotFound(format!("InventoryItem with id \"{id}\" not found")));
        };
        wdb::update(&mut tx, "inventory_item", &cur, &body).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(e) = r.map_err(wdb::medusa_db_error) {
        return e.into_response();
    }
    match retrieve_row(&state, &INVENTORY_ITEMS, &id, &raw.query(), &[]).await {
        Ok(Some(v)) => single("inventory_item", v),
        Ok(None) => axum::Json(serde_json::json!({})).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported_query().into_response(),
    }
}
