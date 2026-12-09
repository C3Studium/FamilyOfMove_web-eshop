//! Zákazníci — `updateCustomersWorkflow` (`POST /admin/customers/:id`) a
//! `removeCustomerAccountWorkflow` (`DELETE /admin/customers/:id`).
//!
//! - úprava: jméno, firma, telefon, e-mail, `metadata` (MikroORM slučuje na nejvyšší úrovni);
//!   událost `customer.updated` (v projektu ji nikdo neposlouchá),
//! - smazání: zákazník a jeho adresy měkce, u zákazníka s účtem se v identitě přihlášení
//!   nastaví `app_metadata.customer_id = null`; událost `customer.deleted` (subscriber jen
//!   zapisuje do logu, že by zůstal osiřelý účet).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};

use super::{
    products::{check, raw, T},
    wdb,
};
use crate::{
    admin::{query::QueryError, retrieve_row, single, CUSTOMERS},
    error::{ApiError, ApiResult},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/customers", post(create)).route("/admin/customers/{id}", post(update).delete(delete))
}

fn email_like(s: &str) -> bool {
    let Some((a, d)) = s.split_once('@') else { return false };
    !a.is_empty() && d.contains('.') && !d.starts_with('.') && !d.ends_with('.') && !s.chars().any(char::is_whitespace) && !d.contains('@')
}

/// `POST /admin/customers` (`createCustomersWorkflow`): zákazník bez účtu (`has_account: false`),
/// stejná pole a kontroly jako úprava; kolize (e-mail, has_account) = chyba jako v Meduse.
async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    let schema = [("email", T::NullStr), ("company_name", T::NullStr), ("first_name", T::NullStr), ("last_name", T::NullStr), ("phone", T::NullStr), ("metadata", T::NullRecord)];
    if let Some(k) = body.keys().find(|k| !schema.iter().any(|(n, _)| n == k)) {
        return ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{k}'")).into_response();
    }
    if !check(&body, &schema) {
        return ApiError::Invalid("Invalid request: customer fields must be text (metadata an object)".into()).into_response();
    }
    let email = body.get("email").and_then(Value::as_str).map(|e| e.trim().to_lowercase());
    if email.as_deref().is_some_and(|e| !email_like(e)) {
        return ApiError::Invalid("Invalid request: Invalid email address".into()).into_response();
    }
    let id = crate::ids::entity_id("cus");
    let r: ApiResult<()> = async {
        if let Some(e) = &email {
            let clash: i64 = sqlx::query_scalar("select count(*) from customer where email = $1 and has_account = false and deleted_at is null").bind(e).fetch_one(&state.db).await?;
            if clash > 0 {
                return Err(ApiError::Invalid(format!("Customer with email: {e}, has_account: false, already exists.")));
            }
        }
        let txt = |k: &str| body.get(k).and_then(Value::as_str).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
        sqlx::query(
            "insert into customer (id, email, first_name, last_name, phone, company_name, metadata, has_account, created_at, updated_at)
             values ($1, $2, $3, $4, $5, $6, $7, false, now(), now())",
        )
        .bind(&id).bind(&email).bind(txt("first_name")).bind(txt("last_name")).bind(txt("phone")).bind(txt("company_name"))
        .bind(body.get("metadata").filter(|m| m.is_object()).cloned())
        .execute(&state.db)
        .await?;
        Ok(())
    }
    .await;
    if let Err(e) = r {
        return e.into_response();
    }
    match retrieve_row(&state, &CUSTOMERS, &id, &raw.query(), &[]).await {
        Ok(Some(v)) => single("customer", v),
        Ok(None) => Json(json!({})).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => ApiError::Invalid("Unsupported query parameters".into()).into_response(),
    }
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return ApiError::Invalid("Invalid request body".into()).into_response() };
    let schema = [("email", T::NullStr), ("company_name", T::NullStr), ("first_name", T::NullStr), ("last_name", T::NullStr), ("phone", T::NullStr), ("metadata", T::NullRecord)];
    if let Some(k) = body.keys().find(|k| !schema.iter().any(|(n, _)| n == k)) {
        return ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{k}'")).into_response();
    }
    if !check(&body, &schema) {
        return ApiError::Invalid("Invalid request: customer fields must be text (metadata an object)".into()).into_response();
    }
    if body.get("email").and_then(Value::as_str).is_some_and(|e| !email_like(e)) {
        return ApiError::Invalid("Invalid request: Invalid email address".into()).into_response();
    }
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::get(&mut tx, "customer", &id).await?.filter(|c| c.get("deleted_at").is_none_or(Value::is_null)) else {
            return Ok(false);
        };
        if let Some(e) = body.get("email").and_then(Value::as_str) {
            // Unikátní (email, has_account) — kolize = chyba v Meduse.
            let clash: i64 = sqlx::query_scalar("select count(*) from customer where email = $1 and has_account = $2 and id <> $3 and deleted_at is null")
                .bind(e)
                .bind(cur.get("has_account").and_then(Value::as_bool).unwrap_or(false))
                .bind(&id)
                .fetch_one(&mut *tx)
                .await?;
            if clash > 0 {
                let acc = cur.get("has_account").and_then(Value::as_bool).unwrap_or(false);
                return Err(ApiError::Invalid(format!("Customer with email: {e}, has_account: {acc}, already exists.")));
            }
        }
        let mut ch = body.clone();
        // Sloučení jako Medusa (naměřeno 7. 12.): nové klíče přidá, prázdný řetězec klíč smaže.
        if let Some(Value::Object(new)) = body.get("metadata") {
            ch.insert("metadata".into(), super::products::merge_metadata(cur.get("metadata"), new));
        }
        wdb::update(&mut tx, "customer", &cur, &ch).await?;
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match r {
        Ok(true) => {}
        Ok(false) => return ApiError::NotFound(format!("Customer with id \"{id}\" not found")).into_response(),
        Err(e) => return e.into_response(),
    }
    match retrieve_row(&state, &CUSTOMERS, &id, &raw.query(), &[]).await {
        Ok(Some(v)) => single("customer", v),
        Ok(None) => Json(json!({})).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => ApiError::Invalid("Unsupported query parameters".into()).into_response(),
    }
}

/// `removeCustomerAccountWorkflow`: neexistující zákazník = nic se nesmaže a odpověď je stejná;
/// účet bez identity přihlášení → 404 „Auth identity not found“ (smazání se vrátí kompenzací).
async fn delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::get(&mut tx, "customer", &id).await?.filter(|c| c.get("deleted_at").is_none_or(Value::is_null)) else {
            return Ok(true);
        };
        let has_account = cur.get("has_account").and_then(Value::as_bool).unwrap_or(false);
        let identity: Option<(String, Option<Value>)> = if has_account {
            sqlx::query_as("select id, app_metadata from auth_identity where app_metadata->>'customer_id' = $1 and deleted_at is null limit 1")
                .bind(&id)
                .fetch_optional(&mut *tx)
                .await?
        } else {
            None
        };
        if has_account && identity.is_none() {
            return Ok(false);
        }
        let addresses = wdb::strings(&mut tx, "select id from customer_address where customer_id = $1[1] and deleted_at is null", &[id.clone()]).await?;
        wdb::soft_delete_ids(&mut tx, "customer_address", &addresses).await?;
        let groups = wdb::strings(&mut tx, "select id from customer_group_customer where customer_id = $1[1] and deleted_at is null", &[id.clone()]).await?;
        wdb::soft_delete_ids(&mut tx, "customer_group_customer", &groups).await?;
        wdb::soft_delete_ids(&mut tx, "customer", std::slice::from_ref(&id)).await?;
        if let Some((aid, meta)) = identity {
            let mut m = meta.and_then(|m| m.as_object().cloned()).unwrap_or_default();
            m.insert("customer_id".into(), Value::Null);
            sqlx::query("update auth_identity set app_metadata = $2, updated_at = now() where id = $1").bind(&aid).bind(Value::Object(m)).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match r {
        Ok(true) => Json(json!({ "id": id, "object": "customer", "deleted": true })).into_response(),
        Ok(false) => ApiError::NotFound("Auth identity not found".into()).into_response(),
        Err(e) => e.into_response(),
    }
}
