//! `POST /store/shipping-options/:id/calculate` — `calculateShippingOptionsPricesWorkflow`
//! a výpis volby (`query.graph` s `fields`, výchozí pole Store API).
//!
//! Workflow nekontroluje, jestli volba ke košíku patří (zóna, profil): poskytovatel dostane
//! položky košíku se stejným profilem dopravy jako volba. Cenu počítá jen Česká pošta
//! (i u pevné volby — tak to dělá Medusa); ostatní poskytovatelé `calculatePrice` nemají
//! → 500, stejně jako neexistující volba nebo košík (Medusa spadne na `undefined`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

use super::{calc_shipping, model, pricing};
use crate::{
    body,
    error::{ApiError, ApiResult},
    fields, AppState,
};

const DEFAULT_FIELDS: &[&str] =
    &["id", "name", "price_type", "service_zone_id", "shipping_profile_id", "fulfillment_provider_id", "shipping_option_type_id", "metadata"];

fn unknown() -> ApiError {
    ApiError::Other(anyhow::anyhow!("calculate: volba, košík nebo poskytovatel bez ceny"))
}

pub async fn calculate(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    match run(&state, &id, req).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn run(state: &AppState, id: &str, req: Request) -> ApiResult<Value> {
    let query: Vec<(String, String)> =
        url::form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    let unknown_params: Vec<&str> = query.iter().map(|(k, _)| k.as_str()).filter(|k| *k != "fields").collect();
    if !unknown_params.is_empty() {
        let mut seen: Vec<&str> = vec![];
        for k in unknown_params {
            if !seen.contains(&k) {
                seen.push(k);
            }
        }
        return Err(ApiError::Invalid(format!(
            "Invalid request: Unrecognized fields: {}",
            seen.iter().map(|k| format!("'{k}'")).collect::<Vec<_>>().join(", ")
        )));
    }
    let fields_param = query.iter().rev().find(|(k, _)| k == "fields").map(|(_, v)| v.clone());
    let bytes = axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await.map_err(|_| ApiError::Invalid("body too large".into()))?;
    let b = body::parse(&bytes)?;
    let Value::Object(obj) = &b else {
        return Err(ApiError::Invalid(format!("Invalid request: Expected type: 'object' for field '', got: '{}'", body::js_string(&b))));
    };
    let mut issues = vec![];
    match obj.get("cart_id") {
        None => issues.push("Field 'cart_id' is required".to_string()),
        Some(Value::String(_)) => {}
        Some(v) => issues.push(format!("Expected type: 'string' for field 'cart_id', got: '{}'", body::js_string(v))),
    }
    match obj.get("data") {
        None | Some(Value::Object(_)) => {}
        Some(v) => issues.push(format!("Expected type: 'record' for field 'data', got: '{}'", body::js_string(v))),
    }
    if !issues.is_empty() {
        return Err(ApiError::Invalid(format!("Invalid request: {}", issues.join("; "))));
    }
    let cart_id = obj.get("cart_id").and_then(Value::as_str).unwrap_or("");

    let option = sqlx::query("select provider_id, data, shipping_profile_id from shipping_option where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .map(|r| crate::db::row_json(&r))
        .ok_or_else(unknown)?;
    let g = model::load(&state.db, cart_id).await?.ok_or_else(unknown)?;
    if !option.get("provider_id").and_then(Value::as_str).unwrap_or("").starts_with("ceska-posta-fulfillment") {
        return Err(unknown());
    }
    let profile = option.get("shipping_profile_id").and_then(Value::as_str).map(str::to_string);
    let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
    let variants = pricing::load_variants(&state.db, &vids).await?;
    let items: Vec<model::Obj> = match &profile {
        None => vec![],
        Some(p) => g
            .items
            .iter()
            .filter(|l| l.str("variant_id").and_then(|v| variants.get(v)).and_then(|v| v.shipping_profile_id.as_deref()) == Some(p.as_str()))
            .map(|l| l.row.clone())
            .collect(),
    };
    let country = g.shipping_address.as_ref().and_then(|a| model::s(a, "country_code")).map(str::to_string);
    let data = option.get("data").cloned().unwrap_or(Value::Null);
    let (amount, incl) = calc_shipping::calculate(&data, &items, country.as_deref()).map_err(|e| ApiError::Other(anyhow::anyhow!(e)))?;

    let sel = fields::parse(fields_param.as_deref(), DEFAULT_FIELDS);
    let ent = crate::admin::graph::entity("shipping_option");
    let mut out = crate::admin::retrieve_sel(state, ent, id, &sel, false).await?.unwrap_or_else(|| json!({}));
    if let Value::Object(m) = &mut out {
        let amount = crate::db::num_json(amount);
        m.insert("calculated_price".into(), json!({ "calculated_amount": amount, "is_calculated_price_tax_inclusive": incl }));
        m.insert("amount".into(), amount);
        m.insert("is_tax_inclusive".into(), json!(incl));
    }
    Ok(json!({ "shipping_option": out }))
}
