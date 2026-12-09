//! `POST /admin/gift-vouchers/limits` — meze poukazu s vlastní částkou (`{min, max, step}`)
//! do metadat výrobku poukazu (`productModule.updateProducts`, metadata se slučují),
//! odpověď jako GET (`voucherConfig`). Neplatné tělo (zod, `refine`) → 400 `invalid_data`.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};

use super::products::{raw, update_product};
use crate::AppState;

fn invalid(m: &str) -> Response {
    crate::error::ApiError::Invalid(m.into()).into_response()
}

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/gift-vouchers/limits", post(limits))
}

fn int_in(v: Option<&Value>, lo: i64, hi: i64) -> Option<i64> {
    let f = v?.as_f64()?;
    (f.fract() == 0.0 && f >= lo as f64 && f <= hi as f64).then_some(f as i64)
}

async fn limits(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return invalid("Tělo požadavku musí být JSON objekt.") };
    let (Some(min), Some(max), Some(step)) = (int_in(body.get("min"), 1, 1_000_000), int_in(body.get("max"), 1, 1_000_000), int_in(body.get("step"), 1, 100_000)) else {
        return invalid("Meze musí být celá čísla (min a max 1–1 000 000, krok 1–100 000).");
    };
    // Přísný validátor (neznámé pole) a obě `refine` podmínky.
    if body.keys().any(|k| !["min", "max", "step"].contains(&k.as_str())) || max < min || !(step <= max - min || min == max) {
        return invalid("Neplatné meze: horní mez nemůže být nižší než dolní a krok nesmí být větší než celý rozsah.");
    }
    let product = sqlx::query_as::<_, (String, Option<String>, Option<Value>)>("select id, title, metadata from product where deleted_at is null order by id limit 1000")
        .fetch_all(&state.db)
        .await
        .unwrap_or_default()
        .into_iter()
        .find(|(_, _, m)| matches!(m.as_ref().and_then(|m| m.get("voucher_custom_amount")), Some(Value::Bool(true))) || matches!(m.as_ref().and_then(|m| m.get("voucher_custom_amount")), Some(Value::String(s)) if s == "true"));
    let Some((id, title, _)) = product else {
        return crate::error::ApiError::NotFound("V katalogu není žádný poukaz s vlastní částkou — meze není kam uložit.".into()).into_response();
    };
    let mut upd = serde_json::Map::new();
    upd.insert("metadata".into(), json!({ "voucher_min": min, "voucher_max": max, "voucher_step": step }));
    match update_product(&state, &id, &upd).await {
        // Přímo modul výrobků (ne workflow): žádná událost `product.updated`, jen obecná
        // obnova obchodu po zápisu.
        Ok(Some(_)) => {}
        Ok(None) => return crate::error::ApiError::NotFound(format!("Product with id \"{id}\" not found")).into_response(),
        Err(e) => return e.into_response(),
    }
    let meta: Option<Value> = sqlx::query_scalar("select metadata from product where id = $1").bind(&id).fetch_one(&state.db).await.unwrap_or(None);
    Json(json!({ "product": { "id": id, "title": title }, "limits": crate::admin::workbench::voucher_config(meta.as_ref()) })).into_response()
}
