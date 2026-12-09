//! iDoklad u objednávky (widget na detailu, `api/admin/idoklad/orders/:id/{issue,mark-paid}`):
//!
//! - `issue` — „Vystavit fakturu“: běžná objednávka `ensureInvoiceForOrder` (nikdy dvakrát),
//!   zakázka `ensureMadeToOrderInvoices` (záloha a doplatek zvlášť); odpověď `{invoice: stav}`,
//!   jinak 400 s důvodem (`skipped`, existující faktura) nebo 500 `unexpected_state` (`failed`),
//! - `mark-paid` — „Označit jako uhrazenou“ (`markInvoicePaidForOrder`).
//!
//! Stav a důvod vrací `checkout::invoice::*_outcome` (stejné texty jako `lib/idoklad-invoice.ts`).

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};

use crate::{checkout::invoice, error::ApiError, provoz::Ctx, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/idoklad/orders/{id}/issue", post(issue)).route("/admin/idoklad/orders/{id}/mark-paid", post(mark_paid))
}

fn unexpected(message: String) -> Response {
    ApiError::Json(StatusCode::INTERNAL_SERVER_ERROR, json!({ "type": "unexpected_state", "message": message })).into_response()
}

async fn issue(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let is_mto: bool = sqlx::query_scalar("select exists(select 1 from production_order where order_id = $1 and deleted_at is null)").bind(&order_id).fetch_one(&state.db).await.unwrap_or(false);
    if is_mto {
        let r = match invoice::ensure_made_to_order_outcome(&ctx, &order_id).await {
            Ok(r) => r,
            Err(e) => return ApiError::Other(e).into_response(),
        };
        match r.status {
            "skipped" => return ApiError::NotAllowed(r.reason.unwrap_or_else(|| "Fakturu teď nelze vystavit.".into())).into_response(),
            "failed" => return unexpected(r.reason.unwrap_or_else(|| "Vystavení faktury v iDokladu selhalo.".into())),
            _ => {}
        }
        let st = invoice::invoice_state(&ctx, &order_id).await;
        if r.status == "exists" && st.as_ref().and_then(|s| s.get("invoice_id")).is_none_or(Value::is_null) {
            return ApiError::NotAllowed("Zatím není zaplacená žádná platba — fakturu nelze vystavit.".into()).into_response();
        }
        return Json(json!({ "invoice": st })).into_response();
    }
    let r = match invoice::ensure_invoice_outcome(&ctx, &order_id, "admin", false).await {
        Ok(r) => r,
        Err(e) => return ApiError::Other(e).into_response(),
    };
    match r.status {
        "exists" => {
            let number = r.state.as_ref().and_then(|s| s.get("invoice_number")).and_then(Value::as_str).unwrap_or("").to_string();
            ApiError::NotAllowed(format!("Faktura {number} už byla vystavena — dvakrát ji nevystavíme.").trim().to_string()).into_response()
        }
        "skipped" => ApiError::NotAllowed(r.reason.unwrap_or_else(|| "Fakturu teď nelze vystavit.".into())).into_response(),
        "failed" => unexpected(r.reason.unwrap_or_else(|| "Vystavení faktury v iDokladu selhalo.".into())),
        _ => Json(json!({ "invoice": r.state })).into_response(),
    }
}

async fn mark_paid(State(state): State<Arc<AppState>>, Path(order_id): Path<String>) -> Response {
    let ctx = Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let r = match invoice::mark_paid_outcome(&ctx, &order_id, None).await {
        Ok(r) => r,
        Err(e) => return ApiError::Other(e).into_response(),
    };
    match r.status {
        "skipped" => ApiError::NotAllowed(r.reason.unwrap_or_else(|| "Úhradu teď nelze zapsat.".into())).into_response(),
        "failed" => unexpected(r.reason.unwrap_or_else(|| "Zápis úhrady v iDokladu selhal.".into())),
        _ => Json(json!({ "invoice": r.state })).into_response(),
    }
}
