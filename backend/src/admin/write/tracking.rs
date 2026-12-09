//! `GET/POST /admin/merchant-orders/:id/tracking` — sledování zásilky ČP pro widget na
//! detailu objednávky (`api/admin/merchant-orders/[orderId]/tracking/route.ts`).
//!
//! GET = stav (i bez záznamu: číslo zásilky z metadat / expedice). POST akce `start`
//! (založit z metadat), `refresh` (dotaz ČP; chyba sítě = 503), `reset` a `simulate`
//! (jen testovací prostředí: `CP_TRACKING_SIMULATE=1` nebo podání na `b2b-test`) —
//! simulace jde touž cestou jako job (`order_engine::parcel::apply`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::products::raw;
use crate::{
    error::{ApiError, ApiResult},
    integrations::ceska_posta::ParcelEvent,
    order_engine::parcel,
    AppState,
};

type Obj = Map<String, Value>;

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/merchant-orders/{id}/tracking", get(get_tracking).post(post_tracking))
}

const FIELDS: &[&str] = &["id", "display_id", "metadata", "shipping_methods.*", "fulfillments.*", "fulfillments.labels.*"];

async fn load_order(state: &AppState, id: &str) -> ApiResult<Value> {
    match crate::checkout::graph::order(&state.db, id, FIELDS).await.map_err(ApiError::Other)? {
        Some(o) => Ok(Value::Object(o)),
        None => Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())),
    }
}

fn env(k: &str) -> String {
    std::env::var(k).unwrap_or_default()
}

/// `isSimulateAllowed`.
fn simulate_allowed() -> bool {
    env("CP_TRACKING_SIMULATE") == "1" || env("BALIKOVNA_API_URL").contains("b2b-test")
}

/// `trackingSource`: `napi` s přístupy (URL, token, secret), jinak `public`.
fn source() -> &'static str {
    let ok = |k: &str| !env(k).trim().is_empty();
    if ok("BALIKOVNA_API_URL") && ok("BALIKOVNA_API_TOKEN") && ok("BALIKOVNA_API_SECRET") {
        "napi"
    } else {
        "public"
    }
}

/// `cpCarrierName(serviceCode, fallbackName)`.
fn carrier_name(code: Option<&str>, fallback: &str) -> String {
    match code.unwrap_or("").to_uppercase().as_str() {
        "NB" => "Česká pošta – Balíkovna".into(),
        "DR" => "Česká pošta".into(),
        _ => fallback.trim().to_string(),
    }
}

fn response(order: &Value, tracking: Option<&Obj>, actions: Option<Vec<String>>) -> Value {
    let code = tracking.and_then(|t| t.get("parcel_code")).and_then(Value::as_str).map(str::to_string).or_else(|| parcel::parcel_code_of(order));
    let service = tracking.and_then(|t| t.get("service_code")).and_then(Value::as_str).map(str::to_string).or_else(|| parcel::service_code_of(order));
    let method = order.get("shipping_methods").and_then(|m| m.get(0)).and_then(|m| m.get("name")).and_then(Value::as_str).unwrap_or("");
    let label = Some(carrier_name(service.as_deref(), method)).filter(|l| !l.is_empty()).unwrap_or_else(|| "Česká pošta".into());
    let mut out = json!({
        "tracking": tracking.cloned().map(Value::Object).unwrap_or(Value::Null),
        "parcel_code": code,
        "tracking_url": code.as_deref().map(parcel::tracking_url),
        "simulate_allowed": simulate_allowed(),
        "carrier_label": label,
        "source": source(),
    });
    if let Some(a) = actions {
        out["actions"] = json!(a);
    }
    out
}

async fn get_tracking(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<Value> = async {
        let order = load_order(&state, &id).await?;
        let tracking = parcel::find(&state.db, order["id"].as_str().unwrap_or(&id)).await?;
        Ok(response(&order, tracking.as_ref(), None))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

fn status(code: u16, kind: &str, message: &str) -> Response {
    (StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), Json(json!({ "type": kind, "message": message }))).into_response()
}

async fn post_tracking(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    let body = raw.json().unwrap_or_default();
    let r: ApiResult<Response> = async {
        let order = load_order(&state, &id).await?;
        let order_id = order["id"].as_str().unwrap_or(&id).to_string();
        let tracking = parcel::find(&state.db, &order_id).await?;
        let need = |t: &Option<Obj>, msg: &str| -> ApiResult<Obj> { t.clone().ok_or_else(|| ApiError::Invalid(msg.into())) };
        let not_tracked = "Zásilka se zatím nesleduje — nejdřív „Začít sledovat\".";
        Ok(match body.get("action").and_then(Value::as_str) {
            Some("start") => {
                let Some(code) = parcel::parcel_code_of(&order) else {
                    return Err(ApiError::Invalid("Objednávka nemá číslo zásilky — sledování začne po vygenerování štítku.".into()));
                };
                let t = parcel::ensure(&state.db, &order_id, &code, parcel::service_code_of(&order), None).await?;
                Json(response(&order, Some(&t), None)).into_response()
            }
            Some("refresh") => {
                let t = need(&tracking, not_tracked)?;
                let code = t.get("parcel_code").and_then(Value::as_str).unwrap_or("").to_string();
                let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
                let events = match parcel::fetch_events(&ctx, &code).await {
                    Ok(e) => e,
                    Err(e) => return Ok(status(503, "unavailable", &e.0)),
                };
                let a = parcel::apply(&state, &t, &events, "cp", chrono::Utc::now()).await?;
                Json(response(&order, Some(&a.tracking), Some(a.actions))).into_response()
            }
            Some("reset") => {
                if !simulate_allowed() {
                    return Ok(status(403, "not_allowed", "Reset sledování je dostupný jen v testovacím prostředí."));
                }
                let t = need(&tracking, "Zásilka se zatím nesleduje — není co resetovat.")?;
                let t = parcel::reset(&state.db, t["id"].as_str().unwrap_or("")).await?;
                Json(response(&order, Some(&t), Some(vec!["sledování vráceno na štítek".into()]))).into_response()
            }
            Some("simulate") => {
                if !simulate_allowed() {
                    return Ok(status(
                        403,
                        "not_allowed",
                        "Simulace stavů je dostupná jen v testovacím prostředí (CP_TRACKING_SIMULATE=1 nebo testovací URL ČP).",
                    ));
                }
                let t = need(&tracking, not_tracked)?;
                let st = body.get("state").and_then(Value::as_str).filter(|s| parcel::SIMULATABLE.contains(s));
                let Some(st) = st else {
                    return Err(ApiError::Invalid(format!("Neznámý stav k simulaci. Povolené: {}.", parcel::SIMULATABLE.join(", "))));
                };
                let napi = source() == "napi";
                let (eid, text) = if napi { parcel::simulated_napi(st) } else { (st, parcel::state_text(st).unwrap_or("")) };
                let ev = ParcelEvent {
                    id: eid.into(),
                    text: format!("{text} (simulace)"),
                    date: chrono::Utc::now().format("%Y-%m-%d").to_string(),
                    postoffice: napi.then(|| "simulace".to_string()),
                    postcode: None,
                };
                let a = parcel::apply(&state, &t, &[ev], "simulated", chrono::Utc::now()).await?;
                Json(response(&order, Some(&a.tracking), Some(a.actions))).into_response()
            }
            _ => return Err(ApiError::Invalid("Neznámá akce. Povolené: start, refresh, simulate, reset.".into())),
        })
    }
    .await;
    match r {
        Ok(v) => v,
        Err(e) => e.into_response(),
    }
}
