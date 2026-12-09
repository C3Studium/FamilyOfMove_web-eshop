//! `GET /store/products/:id/production-profile` — přepis
//! `backend/src/api/store/products/[id]/production-profile/route.ts`.
//!
//! Profil zakázkové výroby výrobku (modul `made-to-order`): první nesmazaný profil podle
//! `id` (výchozí řazení `list…` v Meduse). Bez profilu nebo s vypnutým profilem
//! `{"production_profile": null}` — i pro neznámé id (storefront se ptá na každé
//! stránce kategorie). Výjimky variant jen pro nesmazané varianty nesmazaného výrobku
//! (`query.graph` product → variants.id).

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::{json, Value};
use sqlx::Row;

use crate::{error::ApiResult, AppState};

pub async fn get(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let profile = sqlx::query(
        "select enabled, specification_required, specification_prompt, production_time_min_days,
                production_time_max_days, default_deposit_percentage, contact_customer_after_order
           from product_production_profile
          where product_id = $1 and deleted_at is null
          order by id asc
          limit 1",
    )
    .bind(&id)
    .fetch_optional(&state.db)
    .await?;
    let Some(p) = profile.filter(|p| p.get::<bool, _>("enabled")) else {
        return Ok(Json(json!({ "production_profile": null })));
    };

    let variants = sqlx::query(
        "select vp.variant_id, vp.deposit_percentage_override, vp.production_time_min_days_override,
                vp.production_time_max_days_override
           from variant_production_profile vp
          where vp.deleted_at is null
            and vp.variant_id in (
                select v.id from product_variant v join product pr on pr.id = v.product_id
                 where pr.id = $1 and pr.deleted_at is null and v.deleted_at is null)
          order by vp.id asc",
    )
    .bind(&id)
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(|v| {
        json!({
            "variant_id": v.get::<String, _>("variant_id"),
            "deposit_percentage_override": v.get::<Option<i32>, _>("deposit_percentage_override"),
            "production_time_min_days_override": v.get::<Option<i32>, _>("production_time_min_days_override"),
            "production_time_max_days_override": v.get::<Option<i32>, _>("production_time_max_days_override"),
        })
    })
    .collect::<Vec<_>>();

    Ok(Json(json!({
        "production_profile": {
            "enabled": true,
            "specification_required": p.get::<bool, _>("specification_required"),
            "specification_prompt": p.get::<Option<String>, _>("specification_prompt"),
            "production_time_min_days": p.get::<i32, _>("production_time_min_days"),
            "production_time_max_days": p.get::<i32, _>("production_time_max_days"),
            "default_deposit_percentage": p.get::<i32, _>("default_deposit_percentage"),
            "contact_customer_after_order": p.get::<bool, _>("contact_customer_after_order"),
            "variants": variants,
        }
    })))
}
