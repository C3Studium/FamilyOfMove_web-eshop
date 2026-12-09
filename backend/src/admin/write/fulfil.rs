//! Nativní akce s objednávkou v adminu (díl „vyřízení objednávek“):
//!
//! | Routa | Workflow |
//! |---|---|
//! | `POST /admin/orders/:id/fulfillments` | `createOrderFulfillmentWorkflow` |
//! | `POST /admin/orders/:id/fulfillments/:fid/shipments` | `createOrderShipmentWorkflow` |
//! | `POST /admin/orders/:id/fulfillments/:fid/mark-as-delivered` | `markOrderFulfillmentAsDeliveredWorkflow` |
//! | `POST /admin/orders/:id/fulfillments/:fid/cancel` | `cancelOrderFulfillmentWorkflow` |
//! | `POST /admin/orders/:id/cancel` | `cancelOrderWorkflow` |
//! | `POST /admin/orders/:id` | `updateOrderWorkflow` (e-mail, adresy, jazyk, metadata — poznámka pro dílnu) |
//!
//! Zápisy a odběratelé: `order_engine`. Odpověď = objednávka přes `remoteQuery` s poli
//! `req.queryConfig.fields` (výchozí `defaultAdminRetrieveOrderFields`) — bez stavů plateb
//! a expedice, které počítá jen `getOrderDetailWorkflow`.
//!
//! Nativní expedici a odeslání hlídá brána A2 (`requireShipGate`, middleware projektu).
//! Neplatné tělo / dotaz → 400 `invalid_data` (vlastní krátká hláška). Do Medusy nejde nic
//! (kromě režimu bez `ENGINE_WRITE`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};

use super::{products::raw, Raw};
use crate::{
    admin::orders as ao,
    auth::context::AuthContext,
    db::row_json,
    error::{ApiError, ApiResult},
    fields::{self, Sel},
    order_engine::{events, fulfillment as ful},
    store::orders::model::{COMPUTED, TOTAL_TRIGGERS},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/orders/{id}/fulfillments", post(create_fulfillment))
        .route("/admin/orders/{id}/fulfillments/{fid}/shipments", post(create_shipment))
        .route("/admin/orders/{id}/fulfillments/{fid}/mark-as-delivered", post(mark_delivered))
        .route("/admin/orders/{id}/fulfillments/{fid}/cancel", post(cancel_fulfillment))
        .route("/admin/orders/{id}/cancel", post(cancel_order))
        .route("/admin/orders/{id}", post(update_order))
}

/// Plán odpovědi `remoteQuery` (pole z `fields`, jinak výchozí detail objednávky).
pub fn remote_plan(fields_param: Option<&str>) -> Option<ao::Plan> {
    let (mut plain, star) = fields::parse_list(fields_param, ao::RETRIEVE_DEFAULTS);
    let totals = plain.iter().any(|f| TOTAL_TRIGGERS.contains(&f.as_str()));
    if !totals && plain.iter().any(|f| COMPUTED.contains(&f.as_str())) {
        return None;
    }
    if plain.iter().any(|p| ["pending_difference", "refundable_amount", "payment_status", "fulfillment_status", "order_change"].contains(&p.as_str())) {
        return None;
    }
    if !plain.iter().any(|p| p == "id") {
        plain.push("id".into());
    }
    let mut sel = Sel::default();
    for p in &plain {
        ao::add(&mut sel, p, false);
    }
    for s in &star {
        ao::add(&mut sel, s, true);
    }
    if !ao::supported(&sel) {
        return None;
    }
    Some(ao::Plan { sel, totals, keep_payment_collections: true, keep_fulfillments: true, admin: false, packaging_under_products: false })
}

/// Dotaz smí mít jen `fields` (`validateAndTransformQuery`, strict).
fn fields_param(raw: &Raw) -> ApiResult<Option<String>> {
    let mut out = None;
    let mut unknown: Vec<String> = Vec::new();
    for (k, v) in raw.query() {
        match k.as_str() {
            "fields" => out = Some(v),
            _ => unknown.push(k),
        }
    }
    if !unknown.is_empty() {
        return Err(ApiError::Invalid(format!("Unrecognized fields: '{}'", unknown.join(", "))));
    }
    Ok(out)
}

async fn order_response(state: &AppState, order_id: &str, plan: &ao::Plan) -> ApiResult<Value> {
    let rows: Vec<Map<String, Value>> =
        sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let mut out = ao::build(state, rows, plan, None, false).await?;
    Ok(json!({ "order": out.pop().unwrap_or(Value::Null) }))
}

fn actor(ctx: &Option<Extension<AuthContext>>) -> Option<String> {
    ctx.as_ref().map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

/// Společný začátek: tělo objekt, dotaz jen `fields`. Pole, která čtecí strana objednávky
/// neumí složit (stavy plateb a expedice počítá jen `getOrderDetailWorkflow`), odpověď
/// vynechá — vrátí výchozí detail (záměrně, admin je s akcemi neposílá).
async fn prepare(state: &AppState, req: Request) -> Result<(Raw, Map<String, Value>, ao::Plan), Response> {
    let raw = raw(req).await;
    if !state.cfg.writes {
        // Rust bez `ENGINE_WRITE` nezapisuje (souběh s Medusou nad sdílenou DB).
        return Err(raw.forward(state).await);
    }
    let body = match crate::body::parse(&raw.body) {
        Ok(Value::Object(m)) => m,
        Ok(_) => return Err(ApiError::Invalid("Tělo požadavku musí být objekt.".into()).into_response()),
        Err(e) => return Err(e.into_response()),
    };
    let fp = match fields_param(&raw) {
        Ok(f) => f,
        Err(e) => return Err(e.into_response()),
    };
    let plan = match remote_plan(fp.as_deref()).or_else(|| remote_plan(None)) {
        Some(p) => p,
        None => return Err(ApiError::Invalid("Nepodporovaná pole odpovědi (fields).".into()).into_response()),
    };
    Ok((raw, body, plan))
}

fn only_keys(body: &Map<String, Value>, allowed: &[&str]) -> ApiResult<()> {
    let unknown: Vec<&str> = body.keys().map(String::as_str).filter(|k| !allowed.contains(k)).collect();
    if unknown.is_empty() {
        Ok(())
    } else {
        Err(ApiError::Invalid(format!("Unrecognized fields: '{}'", unknown.join(", "))))
    }
}

fn opt_str(body: &Map<String, Value>, k: &str) -> ApiResult<Option<String>> {
    match body.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ApiError::Invalid(format!("Pole '{k}' musí být text."))),
    }
}

fn opt_bool(body: &Map<String, Value>, k: &str) -> ApiResult<()> {
    match body.get(k) {
        None | Some(Value::Bool(_)) => Ok(()),
        _ => Err(ApiError::Invalid(format!("Pole '{k}' musí být true/false."))),
    }
}

/// `items: [{id: string, quantity: number}]` (`OrderCreateFulfillment` / `OrderCreateShipment`).
fn items_of(body: &Map<String, Value>, min_one: bool) -> ApiResult<Vec<(String, Value)>> {
    let bad = || ApiError::Invalid("Pole 'items' musí být seznam {id, quantity}.".into());
    let arr = match body.get("items") {
        Some(Value::Array(a)) => a,
        _ => return Err(bad()),
    };
    if min_one && arr.is_empty() {
        return Err(ApiError::Invalid("Pole 'items' musí mít aspoň jednu položku.".into()));
    }
    let mut out = Vec::new();
    for it in arr {
        let o = it.as_object().ok_or_else(bad)?;
        if !o.keys().all(|k| k == "id" || k == "quantity") {
            return Err(bad());
        }
        let id = o.get("id").and_then(Value::as_str).ok_or_else(bad)?.to_string();
        let q = o.get("quantity").filter(|q| q.is_number()).ok_or_else(bad)?;
        out.push((id, q.clone()));
    }
    Ok(out)
}

/// `requireShipGate` (middleware projektu na nativní expedici a odeslání): neexistující
/// objednávka 404, nezaplacená (brána A2) 400 s důvodem.
async fn ship_gate(state: &AppState, order_id: &str) -> ApiResult<()> {
    let exists: bool = sqlx::query_scalar(r#"select exists(select 1 from "order" where id = $1 and deleted_at is null)"#).bind(order_id).fetch_one(&state.db).await?;
    if !exists {
        return Err(ApiError::NotFound("Objednávka nebyla nalezena.".into()));
    }
    let (code, reason) = super::merchant_orders::ship_gate_verdict(&state.db, order_id).await.map_err(ApiError::Other)?;
    if code.is_some() {
        return Err(ApiError::NotAllowed(reason.unwrap_or_else(|| "Objednávku zatím nelze odeslat.".into())));
    }
    Ok(())
}

fn reply(r: ApiResult<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn create_fulfillment(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, body, plan) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(res) => return res,
    };
    let r: ApiResult<Value> = async {
        only_keys(&body, &["items", "location_id", "no_notification", "shipping_option_id", "metadata"])?;
        let items = items_of(&body, true)?;
        let location_id = opt_str(&body, "location_id")?;
        let shipping_option_id = opt_str(&body, "shipping_option_id")?;
        opt_bool(&body, "no_notification")?;
        if body.get("metadata").is_some_and(|v| !v.is_object() && !v.is_null()) {
            return Err(ApiError::Invalid("Pole 'metadata' musí být objekt.".into()));
        }
        ship_gate(&state, &order_id).await?;
        let input = ful::FulfillInput {
            items,
            location_id,
            shipping_option_id,
            created_by: None,
            metadata: body.get("metadata").cloned().filter(|v| !v.is_null()),
            cp_book: true,
        };
        let _ = actor(&ctx);
        let done = ful::create_fulfillment(&state.db, &order_id, &input).await?;
        let mut res = done.reservations_deleted.clone();
        res.extend(done.reservations_updated.clone());
        events::emit_stock(&state, &done.level_ids, &res);
        order_response(&state, &order_id, &plan).await
    }
    .await;
    reply(r)
}

async fn create_shipment(
    State(state): State<Arc<AppState>>,
    Path((order_id, fid)): Path<(String, String)>,
    ctx: Option<Extension<AuthContext>>,
    req: Request,
) -> Response {
    let (_raw, body, plan) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(res) => return res,
    };
    let r: ApiResult<Value> = async {
        only_keys(&body, &["items", "labels", "no_notification", "metadata"])?;
        let items = items_of(&body, false)?;
        let mut labels = Vec::new();
        if let Some(l) = body.get("labels") {
            let bad = || ApiError::Invalid("Pole 'labels' musí být seznam {tracking_number, tracking_url, label_url}.".into());
            let arr = l.as_array().ok_or_else(bad)?;
            for x in arr {
                let o = x.as_object().ok_or_else(bad)?;
                if !["tracking_number", "tracking_url", "label_url"].iter().all(|k| o.get(*k).is_some_and(Value::is_string)) || o.len() != 3 {
                    return Err(bad());
                }
                labels.push(o.clone());
            }
        }
        opt_bool(&body, "no_notification")?;
        ship_gate(&state, &order_id).await?;
        let ids: Vec<String> = items.iter().map(|(id, _)| id.clone()).collect();
        ful::create_shipment(&state.db, &order_id, &fid, &ids, &labels, actor(&ctx)).await?;
        // Odpověď se čte dřív, než odběratelé `shipment.created` vyskladní balné a doběrečné
        // (`settle-service-lines` = další verze objednávky s novými `order_shipping`). Medusa
        // odpoví stavem hned po odeslání; spuštěný odběratel by Rustu někdy stihl verzi
        // posunout a `shipping_methods[].detail` by ukázal řádek pozdější verze.
        let res = order_response(&state, &order_id, &plan).await;
        events::emit(&state, vec![events::OrderEvent::ShipmentCreated { fulfillment_id: fid.clone(), order_id: order_id.clone() }]);
        res
    }
    .await;
    reply(r)
}

async fn mark_delivered(State(state): State<Arc<AppState>>, Path((order_id, fid)): Path<(String, String)>, req: Request) -> Response {
    let (_raw, body, plan) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(res) => return res,
    };
    let r: ApiResult<Value> = async {
        only_keys(&body, &["no_notification"])?;
        opt_bool(&body, "no_notification")?;
        ful::mark_delivered(&state.db, &order_id, &fid).await?;
        events::emit(&state, vec![events::OrderEvent::DeliveryCreated { fulfillment_id: fid.clone(), order_id: order_id.clone() }]);
        order_response(&state, &order_id, &plan).await
    }
    .await;
    reply(r)
}

async fn cancel_fulfillment(State(state): State<Arc<AppState>>, Path((order_id, fid)): Path<(String, String)>, req: Request) -> Response {
    let (_raw, body, plan) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(res) => return res,
    };
    let r: ApiResult<Value> = async {
        only_keys(&body, &["no_notification"])?;
        opt_bool(&body, "no_notification")?;
        let done = ful::cancel_fulfillment(&state.db, &order_id, &fid).await?;
        let mut res = done.reservations_created.clone();
        res.extend(done.reservations_updated.clone());
        events::emit_stock(&state, &done.level_ids, &res);
        events::emit(&state, vec![events::OrderEvent::FulfillmentCanceled { order_id: order_id.clone() }]);
        order_response(&state, &order_id, &plan).await
    }
    .await;
    reply(r)
}

async fn cancel_order(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    // Tělo route nečte (bez validátoru) — jakékoli klíče projdou.
    let (_raw, _body, plan) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(res) => return res,
    };
    let r: ApiResult<Value> = async {
        // `requireRefundedBeforeCancel` (middleware projektu): dokud na objednávce zbývá
        // zachycená částka, zrušení se odmítne — peníze se vrací jen přes žádost s protokolem
        // a dobropisem. Neexistující objednávku propustí (404 řekne workflow).
        if let Some(message) = crate::claims::money::money_left_message(&state.db, &order_id).await? {
            return Err(ApiError::NotAllowed(message));
        }
        let pctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
        if let Some(done) = ful::cancel_order(&pctx, &order_id, actor(&ctx)).await? {
            events::emit_stock(&state, &[], &done.reservations_deleted);
        }
        events::emit(&state, vec![events::OrderEvent::OrderCanceled { order_id: order_id.clone() }]);
        order_response(&state, &order_id, &plan).await
    }
    .await;
    reply(r)
}

// ── POST /admin/orders/:id (`updateOrderWorkflow`) ──────────────────────────────

/// Klíče `AddressPayload` (strict, všechny `nullish`).
const ADDRESS_KEYS: &[&str] = &["first_name", "last_name", "phone", "company", "address_1", "address_2", "city", "country_code", "province", "postal_code", "metadata"];

fn address_of(body: &Map<String, Value>, k: &str) -> ApiResult<Option<Map<String, Value>>> {
    let Some(v) = body.get(k) else { return Ok(None) };
    let bad = || ApiError::Invalid(format!("Pole '{k}' musí být adresa (texty, metadata objekt)."));
    let o = v.as_object().ok_or_else(bad)?;
    for (key, val) in o {
        let ok = match key.as_str() {
            "metadata" => val.is_object() || val.is_null(),
            x if ADDRESS_KEYS.contains(&x) => val.is_string() || val.is_null(),
            _ => false,
        };
        if !ok {
            return Err(bad());
        }
    }
    Ok(Some(o.clone()))
}

/// Akce změny `update_order` (`registerOrderChange`): potvrzená, verze objednávky beze změny.
async fn register_update(conn: &mut sqlx::PgConnection, order_id: &str, version: i64, user: Option<&str>, details: Value) -> ApiResult<()> {
    let change_id = crate::ids::entity_id("ordch");
    let now = crate::db::iso(chrono::Utc::now());
    let mut row = Map::new();
    row.insert("id".into(), json!(change_id));
    row.insert("order_id".into(), json!(order_id));
    row.insert("version".into(), json!(version));
    row.insert("change_type".into(), json!("update_order"));
    row.insert("status".into(), json!("confirmed"));
    row.insert("confirmed_at".into(), json!(now));
    row.insert("created_by".into(), json!(user));
    row.insert("confirmed_by".into(), json!(user));
    super::wdb::insert(&mut *conn, "order_change", &row).await?;
    let mut a = Map::new();
    a.insert("id".into(), json!(crate::ids::entity_id("ordchact")));
    a.insert("order_change_id".into(), json!(change_id));
    a.insert("order_id".into(), json!(order_id));
    a.insert("version".into(), json!(version));
    a.insert("action".into(), json!("UPDATE_ORDER_PROPERTIES"));
    a.insert("details".into(), details);
    a.insert("applied".into(), json!(true));
    super::wdb::insert(&mut *conn, "order_change_action", &a).await
}

/// Nová adresa `{...stará, ...změna}` bez `id` (ORM založí nový řádek, starý zůstane).
async fn new_address(conn: &mut sqlx::PgConnection, old: Option<&Map<String, Value>>, patch: &Map<String, Value>) -> ApiResult<Map<String, Value>> {
    let mut row = old.cloned().unwrap_or_default();
    for (k, v) in patch {
        row.insert(k.clone(), v.clone());
    }
    row.insert("id".into(), json!(crate::ids::entity_id("ordaddr")));
    for k in ["created_at", "updated_at", "deleted_at"] {
        row.remove(k);
    }
    super::wdb::insert(&mut *conn, "order_address", &row).await?;
    let r = sqlx::query("select * from order_address where id = $1").bind(row["id"].as_str()).fetch_one(&mut *conn).await?;
    Ok(row_json(&r))
}

async fn update_order(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, body, plan) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(res) => return res,
    };
    let user = actor(&ctx);
    let r: ApiResult<Value> = async {
        only_keys(&body, &["email", "shipping_address", "billing_address", "locale", "metadata"])?;
        let email = match body.get("email") {
            None => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => return Err(ApiError::Invalid("Pole 'email' musí být text.".into())),
        };
        let shipping = address_of(&body, "shipping_address")?;
        let billing = address_of(&body, "billing_address")?;
        let locale = opt_str(&body, "locale")?;
        let metadata = body.get("metadata").cloned();
        if metadata.as_ref().is_some_and(|m| !m.is_object() && !m.is_null()) {
            return Err(ApiError::Invalid("Pole 'metadata' musí být objekt.".into()));
        }
        let mut tx = state.db.begin().await?;
        let Some(order) = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(&order_id).fetch_optional(&mut *tx).await? else {
            return Err(crate::order_engine::fulfillment::order_not_found(&order_id));
        };
        let order = row_json(&order);
        let s = |k: &str| order.get(k).and_then(Value::as_str).map(str::to_string);
        if s("status").as_deref() == Some("canceled") {
            return Err(ApiError::Invalid(format!("Order with id {order_id} has been canceled.")));
        }
        let pool = &state.db;
        let address = |id: Option<String>| async move {
            sqlx::query("select * from order_address where id = $1").bind(id.unwrap_or_default()).fetch_optional(pool).await.map(|r| r.map(|r| row_json(&r)))
        };
        let old_shipping = address(s("shipping_address_id")).await?;
        let old_billing = address(s("billing_address_id")).await?;
        // `updateOrderValidationStep`
        for (input, old) in [(&shipping, &old_shipping), (&billing, &old_billing)] {
            let cc = input.as_ref().and_then(|a| a.get("country_code")).and_then(Value::as_str).filter(|c| !c.is_empty());
            if let Some(cc) = cc {
                if old.as_ref().and_then(|a| a.get("country_code")).and_then(Value::as_str) != Some(cc) {
                    return Err(ApiError::Invalid("Country code cannot be changed".into()));
                }
            }
        }
        if let Some(e) = email.as_deref().filter(|e| !e.is_empty()) {
            if !crate::body::is_email(&e.to_lowercase()) {
                return Err(ApiError::Invalid("The email is not valid".into()));
            }
        }
        // `findOrCreateCustomerStep`, když objednávka e-mail nemá.
        let mut customer_id: Option<String> = None;
        if s("email").is_none_or(|e| e.is_empty()) {
            if let Some(e) = email.as_deref().filter(|e| !e.is_empty()) {
                customer_id = crate::cart::flows::find_or_create_customer(&state.db, None, Some(e))
                    .await?
                    .and_then(|c| c.get("id").and_then(Value::as_str).map(str::to_string));
            }
        }
        // `updateOrdersStep`
        let new_shipping = match &shipping {
            Some(p) => Some(new_address(&mut tx, old_shipping.as_ref(), p).await?),
            None => None,
        };
        let new_billing = match &billing {
            Some(p) => Some(new_address(&mut tx, old_billing.as_ref(), p).await?),
            None => None,
        };
        let mut ch = Map::new();
        if let Some(e) = &email {
            ch.insert("email".into(), json!(e));
        }
        if body.contains_key("locale") {
            ch.insert("locale".into(), json!(locale));
        }
        if let Some(m) = &metadata {
            ch.insert("metadata".into(), crate::customers::merge_metadata(order.get("metadata"), m));
        }
        if let Some(a) = &new_shipping {
            ch.insert("shipping_address_id".into(), a["id"].clone());
        }
        if let Some(a) = &new_billing {
            ch.insert("billing_address_id".into(), a["id"].clone());
        }
        if let Some(c) = &customer_id {
            ch.insert("customer_id".into(), json!(c));
        }
        super::wdb::force_update(&mut tx, "order", &order_id, &ch).await?;
        // `registerOrderChangesStep`
        let version = order.get("version").and_then(Value::as_i64).unwrap_or(1);
        let u = user.as_deref();
        if let Some(a) = &new_shipping {
            register_update(&mut tx, &order_id, version, u, json!({ "type": "shipping_address", "old": old_shipping, "new": a })).await?;
        }
        if let Some(a) = &new_billing {
            register_update(&mut tx, &order_id, version, u, json!({ "type": "billing_address", "old": old_billing, "new": a })).await?;
        }
        if let Some(e) = email.as_deref().filter(|e| !e.is_empty()) {
            register_update(&mut tx, &order_id, version, u, json!({ "type": "email", "old": order.get("email"), "new": e })).await?;
        }
        if let Some(m) = &metadata {
            register_update(&mut tx, &order_id, version, u, json!({ "type": "metadata", "old": order.get("metadata"), "new": m })).await?;
        }
        // Změna jazyka: překlady položek a dopravy (`update*TranslationsStep`) — modul překladů
        // v 2.18 není, zapíše se jen jazyk a záznam změny.
        if let Some(l) = locale.as_deref().filter(|l| !l.is_empty() && Some(*l) != s("locale").as_deref()) {
            register_update(&mut tx, &order_id, version, u, json!({ "type": "locale", "old": order.get("locale"), "new": l })).await?;
        }
        tx.commit().await?;
        order_response(&state, &order_id, &plan).await
    }
    .await;
    reply(r)
}
