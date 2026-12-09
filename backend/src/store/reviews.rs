//! GET /store/products/:id/reviews — přepis `backend/src/api/store/products/[id]/reviews/route.ts`.
//!
//! Jen schválené recenze výrobku, pevná pole (bez `customer_id`), stránkování
//! `createFindParams()` (limit 20, offset 0, výchozí řazení `id ASC`) a průměr
//! hodnocení zaokrouhlený na dvě místa jako JS `toFixed(2)`.
//!
//! Pozor (nález pro Medusu): `getAverageRating` v modulu recenzí skládá SQL
//! s `product_id` z URL přímo do řetězce. Tady jde přes parametr.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use rust_decimal::{prelude::ToPrimitive, Decimal, RoundingStrategy};
use serde_json::{json, Map, Value};
use sqlx::QueryBuilder;

use crate::{
    db::{num_json, row_json},
    error::{ApiError, ApiResult},
    store::catalog,
    AppState,
};

const FIELDS: &str = "id, title, content, rating, first_name, last_name, status, product_id, created_at, verified_purchase";
const ORDER_COLUMNS: &[&str] = &[
    "id",
    "title",
    "content",
    "rating",
    "first_name",
    "last_name",
    "status",
    "product_id",
    "created_at",
    "updated_at",
    "verified_purchase",
];

/// JS `parseFloat(x.toFixed(2))` — `toFixed` zaokrouhluje přesnou binární hodnotu,
/// remízu nahoru (ne na sudou jako `format!`).
pub fn js_round2(x: f64) -> f64 {
    Decimal::from_f64_retain(x)
        .map(|d| d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero))
        .and_then(|d| d.to_f64())
        .unwrap_or(x)
}

pub async fn list(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = catalog::query_pairs(&req);
    let mut limit: i64 = 20;
    let mut offset: i64 = 0;
    let mut order: Option<String> = None;
    for (k, v) in &raw {
        match k.as_str() {
            "limit" | "offset" => match v.parse::<i64>() {
                Ok(n) if k == "limit" => limit = n,
                Ok(n) => offset = n,
                Err(_) => return ApiError::Invalid(format!("Parametr `{k}` musí být číslo.")).into_response(),
            },
            "order" => order = Some(v.clone()),
            _ => {}
        }
    }
    let order_sql = match order.as_deref().filter(|o| !o.is_empty()) {
        None => "id asc".to_string(),
        Some(o) => {
            let (col, dir) = o.strip_prefix('-').map(|c| (c, "desc")).unwrap_or((o, "asc"));
            if !ORDER_COLUMNS.contains(&col) {
                return ApiError::Invalid(format!("Podle `{col}` recenze řadit nejde.")).into_response();
            }
            format!("{col} {dir}")
        }
    };
    let res: ApiResult<Value> = async {
        let pool = &state.db;
        let count: i64 = sqlx::query_scalar(
            "select count(*) from review where deleted_at is null and product_id = $1 and status = 'schváleno'",
        )
        .bind(&id)
        .fetch_one(pool)
        .await?;
        let mut q = QueryBuilder::new(format!("select {FIELDS} from review where deleted_at is null and product_id = "));
        q.push_bind(&id);
        q.push(format!(" and status = 'schváleno' order by {order_sql} limit {limit} offset {offset}"));
        let reviews: Vec<Map<String, Value>> = q.build().fetch_all(pool).await?.iter().map(row_json).collect();
        // Průměr počítá Medusa bez ohledu na smazání (holé SQL nad tabulkou).
        let avg: Option<f64> = sqlx::query_scalar("select avg(rating)::float8 from review where product_id = $1 and status = 'schváleno'")
            .bind(&id)
            .fetch_one(pool)
            .await?;
        Ok(json!({
            "reviews": reviews,
            "count": count,
            "limit": limit,
            "offset": offset,
            "average_rating": num_json(js_round2(avg.unwrap_or(0.0))),
        }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_like_js_to_fixed() {
        assert_eq!(js_round2(4.125), 4.13); // přesně reprezentovatelná remíza → nahoru
        assert_eq!(js_round2(3.3333333), 3.33);
        assert_eq!(js_round2(0.0), 0.0);
    }
}
