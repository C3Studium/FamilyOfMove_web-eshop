//! `POST /admin/workbench/orders/batch-stage` `{order_ids, stage, note?}` — hromadný posun
//! fáze v Objednávkách+ (`api/admin/workbench/orders/batch-stage`): pro každou objednávku
//! zvlášť `transitionMerchantOrderWorkflow` (tabulka přechodů, událost
//! `merchant-order.stage-changed`), výsledek po objednávkách; 422, když neprošla žádná.
//!
//! Všechny fáze (`PostWorkbenchBatchStageSchema`); dávka bez brány A2 a bez nativního
//! odeslání (jako route Medusy). Neplatné tělo → 400 `invalid_data`.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use serde_json::{json, Value};

use super::{merchant_orders, products::raw};
use crate::{auth::context::AuthContext, error::ApiError, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/orders/batch-stage", post(batch))
}

async fn batch(State(state): State<Arc<AppState>>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let raw = raw(req).await;
    let b = match crate::body::parse(&raw.body) {
        Ok(Value::Object(m)) => m,
        Ok(_) => return ApiError::Invalid("Tělo požadavku musí být objekt.".into()).into_response(),
        Err(e) => return e.into_response(),
    };
    let ids: Option<Vec<String>> = b.get("order_ids").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_string)).collect());
    let n = b.get("order_ids").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    let stage = b.get("stage").and_then(Value::as_str).unwrap_or("").to_string();
    let note = match b.get("note") {
        None => Some(None),
        Some(Value::String(s)) if s.encode_utf16().count() <= 500 => Some(Some(s.clone())),
        _ => None,
    };
    let Some(ids) = ids.filter(|ids| ids.len() == n && !ids.is_empty() && ids.len() <= 50) else {
        return ApiError::Invalid("order_ids: 1–50 neprázdných id objednávek.".into()).into_response();
    };
    let Some(note) = note else {
        return ApiError::Invalid("note: text nejvýš 500 znaků.".into()).into_response();
    };
    if let Some(k) = b.keys().find(|k| !["order_ids", "stage", "note"].contains(&k.as_str())) {
        return ApiError::Invalid(format!("Neznámé pole '{k}'.")).into_response();
    }
    if !matches!(stage.as_str(), "received" | "working" | "shipping" | "shipped" | "payment_problem" | "cancelled") {
        return ApiError::Invalid("Neznámý stav objednávky.".into()).into_response();
    }
    let by = ctx.map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty());
    let mut results = vec![];
    for id in &ids {
        match merchant_orders::transition_state(&state.db, id, &stage, by.clone(), note.clone(), note.is_some(), None, false).await {
            Ok(Some((saved, _))) => {
                let (st2, oid, sid, st) = (state.clone(), id.clone(), saved.get("id").and_then(Value::as_str).unwrap_or("").to_string(), saved.get("stage").and_then(Value::as_str).unwrap_or("").to_string());
                tokio::spawn(async move { merchant_orders::stage_changed(&st2, &oid, &sid, &st).await });
                results.push(json!({ "order_id": id, "ok": true, "error": null }));
            }
            // Chyba z workflow není `Error` (serializovaná) → route napíše „Neznámá chyba.“ (naměřeno).
            Ok(None) => results.push(json!({ "order_id": id, "ok": false, "error": "Neznámá chyba." })),
            Err(e) => {
                tracing::warn!("[dávka fází] {id}: {e:?}");
                results.push(json!({ "order_id": id, "ok": false, "error": "Neznámá chyba." }));
            }
        }
    }
    let failed = results.iter().filter(|r| r["ok"] == Value::Bool(false)).count();
    let status = if failed == results.len() { axum::http::StatusCode::UNPROCESSABLE_ENTITY } else { axum::http::StatusCode::OK };
    (status, Json(json!({ "moved": results.len() - failed, "failed": failed, "results": results }))).into_response()
}
