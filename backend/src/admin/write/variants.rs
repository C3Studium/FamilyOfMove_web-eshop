//! Varianty a možnosti výrobku (editor variant v adminu projektu i nativní admin):
//!
//! - `POST /admin/products/:id/options/batch` `{add?, remove?, update?}` —
//!   `createAndLinkProductOptionsToProductWorkflow`: `add` = id možnosti (všechny hodnoty),
//!   `{id, value_ids}` (vybrané hodnoty) nebo nová možnost `{title, values, ranks?,
//!   is_exclusive?, metadata?}` (`createOptions_`, výchozí globální); pak
//!   `setProductProductOptionsWorkflow`: přiřadit → odebrat (varianta nesmí možnost
//!   používat) → upravit povolené hodnoty (`update: [{product_option_id, add, remove}]`,
//!   `add` = id hodnoty nebo `{value}` — chybějící hodnota se v možnosti založí),
//!   událost `product.updated`,
//! - `POST /admin/products/:id/variants` — `createProductVariantsWorkflow` (varianta,
//!   skladová položka / `inventory_items`, sada cen, odkazy, `product-variant.created`),
//! - `DELETE /admin/products/:id/variants/:variant_id` — `deleteProductVariantsWorkflow`
//!   (odkazy, sada cen, skladová položka, kterou nikdo jiný nemá — s rezervací chyba —,
//!   varianta; vše měkce). Odkaz položky sady na variantu zůstává (Medusa ho nekaskáduje).
//!
//! Jádro (`prodmod.rs`) nese chyby a texty Medusy.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::{delete, post},
    Json, Router,
};
use serde_json::{json, Value};

use super::{
    events::{self, Event},
    prodmod,
    products::{self, bad_field, not_object, product_response, unsupported_query, T},
    wdb::{self, Obj},
};
use crate::{
    admin::{catalog::PRODUCTS, query::QueryError, retrieve_row},
    error::ApiResult,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/products/{id}/options/batch", post(options_batch))
        .route("/admin/products/{id}/variants", post(variant_create))
        .route("/admin/products/{id}/variants/{variant_id}", delete(variant_delete))
}

// ── možnosti výrobku ─────────────────────────────────────────────────────────────

/// `AdminLinkProductOptions`: první špatné pole.
fn options_batch_bad(body: &Obj) -> Option<String> {
    for (k, v) in body {
        let ok = match k.as_str() {
            "remove" => products::fits(v, T::StrArr),
            "add" => v.as_array().is_some_and(|a| {
                a.iter().all(|o| match o {
                    Value::String(_) => true,
                    Value::Object(m) => {
                        let link = m.get("id").is_some_and(Value::is_string) && m.get("value_ids").is_some_and(|x| products::fits(x, T::StrArr));
                        let create = m.get("title").is_some_and(Value::is_string)
                            && m.get("values").is_some_and(|x| products::fits(x, T::StrArr))
                            && m.iter().all(|(k, v)| match k.as_str() {
                                "title" | "values" => true,
                                "ranks" => v.as_object().is_some_and(|r| r.values().all(Value::is_number)),
                                "is_exclusive" => v.is_boolean(),
                                "metadata" => v.is_object() || v.is_null(),
                                _ => false,
                            });
                        link || create
                    }
                    _ => false,
                })
            }),
            "update" => v.as_array().is_some_and(|a| {
                a.iter().all(|u| {
                    u.get("product_option_id").is_some_and(Value::is_string)
                        && u.get("add").is_none_or(|x| {
                            x.as_array().is_some_and(|a| {
                                a.iter().all(|e| e.is_string() || e.as_object().is_some_and(|m| m.len() == 1 && m.get("value").is_some_and(Value::is_string)))
                            })
                        })
                        && u.get("remove").is_none_or(|x| products::fits(x, T::StrArr))
                })
            }),
            _ => false,
        };
        if !ok {
            return Some(k.clone());
        }
    }
    None
}

async fn options_batch(State(state): State<Arc<AppState>>, Path(pid): Path<String>, req: Request) -> Response {
    let raw = products::raw(req).await;
    let Some(body) = raw.json() else { return not_object() };
    if let Some(k) = options_batch_bad(&body) {
        return bad_field(&k);
    }
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        // Nejdřív nové možnosti (`createProductOptionsStep`), pak přiřazení v pořadí
        // id → {id, value_ids} → nové.
        let mut plain: Vec<(String, Option<Vec<String>>)> = Vec::new();
        let mut with_values: Vec<(String, Option<Vec<String>>)> = Vec::new();
        let mut created: Vec<(String, Option<Vec<String>>)> = Vec::new();
        for a in body.get("add").and_then(Value::as_array).into_iter().flatten() {
            match a {
                Value::String(id) => plain.push((id.clone(), None)),
                Value::Object(m) if m.contains_key("id") && m.contains_key("value_ids") => {
                    with_values.push((m["id"].as_str().unwrap_or("").to_string(), Some(prodmod::strings_of(m.get("value_ids")))))
                }
                Value::Object(m) => created.push((prodmod::create_option(&mut tx, m, false).await?, None)),
                _ => {}
            }
        }
        let add: Vec<(String, Option<Vec<String>>)> = plain.into_iter().chain(with_values).chain(created).collect();
        prodmod::add_options(&mut tx, &pid, &add).await?;
        let remove = prodmod::strings_of(body.get("remove"));
        if !remove.is_empty() {
            prodmod::remove_options(&mut tx, &pid, &remove, true).await?;
        }
        let updates: Vec<prodmod::ValueUpdate> = prodmod::objects(body.get("update"))
            .into_iter()
            .map(|u| prodmod::ValueUpdate {
                option_id: u.get("product_option_id").and_then(Value::as_str).unwrap_or("").to_string(),
                add: u.get("add").and_then(Value::as_array).cloned().unwrap_or_default(),
                remove: prodmod::strings_of(u.get("remove")),
            })
            .collect();
        prodmod::update_option_values(&mut tx, &pid, &updates).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(e) = r.map_err(wdb::medusa_db_error) {
        return e.into_response();
    }
    events::emit(&state, vec![Event::new("product.updated", vec![pid.clone()])]);
    product_response(&state, &pid, &raw).await
}

// ── založení varianty ────────────────────────────────────────────────────────────

async fn variant_create(State(state): State<Arc<AppState>>, Path(pid): Path<String>, req: Request) -> Response {
    let raw = products::raw(req).await;
    let Some(mut body) = raw.json() else { return not_object() };
    body.remove("additional_data");
    if let Some(k) = products::variant_create_bad(&body) {
        return bad_field(&k);
    }
    let r: ApiResult<Vec<String>> = async {
        let mut tx = state.db.begin().await?;
        let ids = prodmod::create_variants(&mut tx, &pid, std::slice::from_ref(&body)).await?;
        tx.commit().await?;
        Ok(ids)
    }
    .await;
    match r.map_err(wdb::medusa_db_error) {
        Ok(ids) => {
            events::emit(&state, vec![Event::new("product-variant.created", ids)]);
            product_response(&state, &pid, &raw).await
        }
        Err(e) => e.into_response(),
    }
}

// ── smazání varianty ─────────────────────────────────────────────────────────────

async fn variant_delete(State(state): State<Arc<AppState>>, Path((pid, vid)): Path<(String, String)>, req: Request) -> Response {
    let raw = products::raw(req).await;
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        // Neexistující (nebo smazaná) varianta: Medusa nic nesmaže a odpoví stejně.
        let alive = wdb::strings(&mut tx, "select id from product_variant where id = $1[1] and deleted_at is null", std::slice::from_ref(&vid)).await?;
        prodmod::delete_variants(&mut tx, &alive).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    if let Err(e) = r.map_err(wdb::medusa_db_error) {
        return e.into_response();
    }
    events::emit(&state, vec![Event::new("product-variant.deleted", vec![vid.clone()])]);
    let parent = match retrieve_row(&state, &PRODUCTS, &pid, &raw.query(), &[]).await {
        Ok(Some(v)) => v,
        Ok(None) => Value::Null,
        Err(QueryError::Api(e)) => return e.into_response(),
        Err(QueryError::Unsupported) => return unsupported_query().into_response(),
    };
    let mut out = serde_json::Map::new();
    out.insert("id".into(), json!(vid));
    out.insert("object".into(), json!("variant"));
    out.insert("deleted".into(), json!(true));
    if !parent.is_null() {
        out.insert("parent".into(), parent);
    }
    Json(Value::Object(out)).into_response()
}
