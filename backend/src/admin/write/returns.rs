//! Nativní vratky Medusy v adminu (`/admin/returns/**`, `api/admin/returns`):
//!
//! | Routa | Workflow |
//! |---|---|
//! | `POST /admin/returns` | `beginReturnOrderWorkflow` → `{order, return}` |
//! | `POST /admin/returns/:id` | `updateReturnWorkflow` |
//! | `POST /admin/returns/:id/request-items` (+ `/:action_id` POST/DELETE) | `requestItemReturnWorkflow`, `updateRequestItemReturnWorkflow`, `removeItemReturnActionWorkflow` |
//! | `POST /admin/returns/:id/shipping-method` (+ `/:action_id` POST/DELETE) | `createReturnShippingMethodWorkflow`, `update…`, `remove…` |
//! | `POST /admin/returns/:id/request`, `DELETE …/request` | `confirmReturnRequestWorkflow`, `cancelReturnRequestWorkflow` |
//! | `POST /admin/returns/:id/receive`, `DELETE …/receive` | `beginReceiveReturnWorkflow` → `{order, return}`, `cancelReturnReceiveWorkflow` |
//! | `POST /admin/returns/:id/receive-items`, `/dismiss-items` (+ `/:action_id`) | `receiveItemReturnRequestWorkflow`, `dismissItemReturnRequestWorkflow`, `updateReceiveItemReturnRequestWorkflow`, `removeItemReceiveReturnActionWorkflow` |
//! | `POST /admin/returns/:id/receive/confirm` | `confirmReturnReceiveWorkflow` (sklad, kolekce) |
//! | `POST /admin/returns/:id/cancel` | `cancelReturnWorkflow` |
//!
//! Odpověď kroků = `{order_preview, return}` (`order_engine::preview`, vratka přes `graph`
//! s výchozími poli detailu). Zápisy: `order_engine::returns`.
//!
//! Meduse jde jen zápis při vypnutém `ENGINE_WRITE`. Volba s počítanou cenou (`calculatePrice`
//! ČP), potvrzení s dopravou vratky (500 jako Medusa — poskytovatelé projektu vratnou expedici
//! neumí), `custom_amount: null` a zrušení vratky s expedicí umí Rust (`rs/leftovers`).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Extension, Json, Router,
};
use rust_decimal::Decimal as D;
use serde_json::{json, Map, Value};

use super::{products::raw, Raw};
use crate::{
    admin::{self as adm},
    auth::context::AuthContext,
    db::row_json,
    error::{ApiError, ApiResult},
    order_engine::{events, preview, returns as rt},
    provoz,
    store::orders::totals::dec,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/returns", post(begin))
        .route("/admin/returns/{id}", post(update))
        .route("/admin/returns/{id}/request-items", post(request_items))
        .route("/admin/returns/{id}/request-items/{action_id}", post(update_request_item).delete(remove_request_item))
        .route("/admin/returns/{id}/shipping-method", post(add_shipping))
        .route("/admin/returns/{id}/shipping-method/{action_id}", post(update_shipping).delete(remove_shipping))
        .route("/admin/returns/{id}/request", post(confirm_request).delete(cancel_request))
        .route("/admin/returns/{id}/receive", post(begin_receive).delete(cancel_receive))
        .route("/admin/returns/{id}/receive-items", post(receive_items))
        .route("/admin/returns/{id}/receive-items/{action_id}", post(update_receive_item).delete(remove_receive_item))
        .route("/admin/returns/{id}/dismiss-items", post(dismiss_items))
        .route("/admin/returns/{id}/dismiss-items/{action_id}", post(update_receive_item).delete(remove_request_item))
        .route("/admin/returns/{id}/receive/confirm", post(confirm_receive))
        .route("/admin/returns/{id}/cancel", post(cancel))
}

type B = Map<String, Value>;

fn actor(a: &Option<Extension<AuthContext>>) -> Option<String> {
    a.as_ref().map(|Extension(c)| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

/// Zápis povolený, bez dotazu, tělo objekt. `Err` = Meduse.
/// Neplatné tělo (zod by odmítl) — 400 bez Medusy (`rs/feat-admin`, rozhodnutí: krátká hláška).
fn invalid() -> Response {
    ApiError::Invalid("Neplatné tělo požadavku — neznámé pole nebo špatný typ hodnoty.".into()).into_response()
}

/// Zápis povolený a tělo objekt. Dotaz (`fields`…) se nečte — odpověď má výchozí tvar.
/// `Err` = hotová odpověď (bez zápisu → Medusa, jinak 400).
async fn prepare(state: &AppState, req: Request) -> Result<(Raw, B), Response> {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return Err(raw.forward(state).await);
    }
    let Some(body) = raw.json() else { return Err(invalid()) };
    Ok((raw, body))
}

// ── tvar těla (zod validátory `api/admin/returns/validators`) ────────────────────

fn only(b: &B, keys: &[&str]) -> bool {
    b.keys().all(|k| keys.contains(&k.as_str()))
}
/// Volitelný řetězec; `nullish` = i `null` (→ `Some(None)`).
fn ostr(b: &B, k: &str, nullish: bool) -> Result<Option<Option<String>>, ()> {
    match b.get(k) {
        None => Ok(None),
        Some(Value::Null) if nullish => Ok(Some(None)),
        Some(Value::String(s)) => Ok(Some(Some(s.clone()))),
        _ => Err(()),
    }
}
fn obool(b: &B, k: &str) -> Result<Option<bool>, ()> {
    match b.get(k) {
        None => Ok(None),
        Some(Value::Bool(v)) => Ok(Some(*v)),
        _ => Err(()),
    }
}
/// `z.record(...)` (`nullish` = i `null`).
fn ometa(b: &B, k: &str, nullish: bool) -> Result<Option<Value>, ()> {
    match b.get(k) {
        None => Ok(None),
        Some(Value::Null) if nullish => Ok(Some(Value::Null)),
        Some(v @ Value::Object(_)) => Ok(Some(v.clone())),
        _ => Err(()),
    }
}
fn onum(b: &B, k: &str) -> Result<Option<Value>, ()> {
    match b.get(k) {
        None => Ok(None),
        Some(v @ Value::Number(_)) => Ok(Some(v.clone())),
        _ => Err(()),
    }
}

/// `items: [{id, quantity, …}]` — `reason` = s `reason_id` a `metadata` (žádost o vrácení).
fn items_of(b: &B, reason: bool) -> Option<Vec<rt::InItem>> {
    let arr = b.get("items")?.as_array()?;
    let mut out = Vec::new();
    for it in arr {
        let o = it.as_object()?;
        let allowed: &[&str] = if reason { &["id", "quantity", "description", "internal_note", "reason_id", "metadata"] } else { &["id", "quantity", "description", "internal_note"] };
        if !only(o, allowed) {
            return None;
        }
        let id = o.get("id")?.as_str()?.to_string();
        let q = o.get("quantity")?;
        if !q.is_number() {
            return None;
        }
        let internal_note = ostr(o, "internal_note", false).ok()?.flatten();
        ostr(o, "description", false).ok()?;
        let reason_id = if reason { ostr(o, "reason_id", false).ok()?.flatten() } else { None };
        let metadata = if reason { ometa(o, "metadata", false).ok()? } else { None };
        out.push(rt::InItem { id, quantity: q.clone(), reason_id, internal_note, metadata });
    }
    Some(out)
}

// ── odpovědi ────────────────────────────────────────────────────────────────────

/// Vratka jako `remoteQuery` (výchozí pole detailu).
pub async fn return_of(state: &AppState, id: &str) -> ApiResult<Value> {
    let mut v = match adm::retrieve_row(state, &adm::RETURNS, id, &[], &[]).await {
        Ok(v) => v.unwrap_or(Value::Null),
        Err(adm::query::QueryError::Api(e)) => return Err(e),
        Err(_) => return Err(ApiError::Other(anyhow::anyhow!("vratka {id}: nepodporovaný výběr"))),
    };
    item_details(state, &mut v, &["items"]).await?;
    Ok(v)
}

/// `formatReturn` / `formatClaim` / `formatExchange`: řádek položky dostane `detail` (řádek
/// `order_item` aktuální verze objednávky) a nenačtený odkaz `item: {id}`.
pub async fn item_details(state: &AppState, v: &mut Value, keys: &[&str]) -> ApiResult<()> {
    let Some(order_id) = v.get("order_id").and_then(Value::as_str).map(str::to_string) else { return Ok(()) };
    let rows: Vec<Map<String, Value>> = sqlx::query(
        r#"select oi.* from order_item oi join "order" o on o.id = oi.order_id and oi.version = o.version where oi.order_id = $1 and oi.deleted_at is null"#,
    )
    .bind(&order_id)
    .fetch_all(&state.db)
    .await?
    .iter()
    .map(|r| {
        let mut m = row_json(r);
        crate::store::orders::totals::normalize_raw(&mut m);
        m
    })
    .collect();
    for key in keys {
        if let Some(Value::Array(list)) = v.get_mut(*key) {
            for it in list.iter_mut().filter_map(Value::as_object_mut) {
                let Some(item_id) = it.get("item_id").and_then(Value::as_str).map(str::to_string) else { continue };
                let detail = rows.iter().find(|r| r.get("item_id").and_then(Value::as_str) == Some(item_id.as_str())).cloned().map(Value::Object);
                match detail {
                    Some(d) => {
                        it.insert("detail".into(), d);
                    }
                    None => {
                        it.remove("detail");
                    }
                }
                it.entry("item").or_insert_with(|| json!({ "id": item_id }));
            }
        }
    }
    Ok(())
}

/// `{order_preview, return}`.
async fn preview_response(state: &AppState, order_id: &str, return_id: &str) -> Response {
    let r: ApiResult<Value> = async {
        let p = preview::preview(&state.db, order_id).await?.map(Value::Object).unwrap_or(Value::Null);
        Ok(json!({ "order_preview": p, "return": return_of(state, return_id).await? }))
    }
    .await;
    respond(r)
}

/// `orderModuleService.retrieveOrder(id)` bez výběru: sloupce objednávky, adresy jako `{id}`
/// a rozpracovaná změna (pole `getActiveOrderChange_`, `order: {id}`).
pub async fn module_order(state: &AppState, order_id: &str) -> ApiResult<Value> {
    let row = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#).bind(order_id).fetch_one(&state.db).await?;
    let mut o = row_json(&row);
    for (rel, fk) in [("billing_address", "billing_address_id"), ("shipping_address", "shipping_address_id")] {
        let v = o.get(fk).and_then(Value::as_str).map(|i| json!({ "id": i })).unwrap_or(Value::Null);
        o.insert(rel.into(), v);
    }
    if let Some(c) = preview::active_change(&state.db, order_id).await? {
        let mut oc = preview::change_fields(&c);
        oc.insert("order".into(), json!({ "id": order_id }));
        o.insert("order_change".into(), Value::Object(oc));
    }
    Ok(Value::Object(o))
}

async fn order_response(state: &AppState, order_id: &str, return_id: &str) -> Response {
    let r: ApiResult<Value> = async { Ok(json!({ "order": module_order(state, order_id).await?, "return": return_of(state, return_id).await? })) }.await;
    respond(r)
}

fn respond(r: ApiResult<Value>) -> Response {
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

fn deleted(id: &str) -> Response {
    Json(json!({ "id": id, "object": "return", "deleted": true })).into_response()
}

/// Zápis v transakci; `Ok(None)` = Rust neumí (→ Medusa).
macro_rules! tx {
    ($state:expr, |$c:ident| $body:expr) => {{
        async {
            let mut tx = $state.db.begin().await?;
            let $c: &mut sqlx::PgConnection = &mut tx;
            let out = $body;
            match out {
                Ok(v) => {
                    tx.commit().await?;
                    Ok(v)
                }
                Err(e) => Err(e),
            }
        }
        .await
    }};
}

// ── routy ───────────────────────────────────────────────────────────────────────

async fn begin(State(state): State<Arc<AppState>>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["order_id", "location_id", "description", "internal_note", "no_notification", "metadata"]) {
        return invalid();
    }
    let (Some(Value::String(order_id)), Ok(location), Ok(desc), Ok(note), Ok(_), Ok(meta)) =
        (b.get("order_id"), ostr(&b, "location_id", false), ostr(&b, "description", false), ostr(&b, "internal_note", false), obool(&b, "no_notification"), ometa(&b, "metadata", true))
    else {
        return invalid();
    };
    let input = rt::BeginReturn { order_id: order_id.clone(), location_id: location.flatten(), description: desc.flatten(), internal_note: note.flatten(), metadata: meta, created_by: actor(&ctx) };
    let r: ApiResult<String> = tx!(state, |c| rt::begin(c, &input).await);
    match r {
        Ok(id) => order_response(&state, order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["location_id", "no_notification", "metadata"]) {
        return invalid();
    }
    let (Ok(location), Ok(nn), Ok(meta)) = (ostr(&b, "location_id", false), obool(&b, "no_notification"), ometa(&b, "metadata", true)) else {
        return invalid();
    };
    let mut ch = Map::new();
    if let Some(l) = location {
        ch.insert("location_id".into(), json!(l));
    }
    if let Some(n) = nn {
        ch.insert("no_notification".into(), json!(n));
    }
    if let Some(m) = meta {
        ch.insert("metadata".into(), m);
    }
    let r: ApiResult<String> = tx!(state, |c| rt::update_return(c, &id, ch).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn request_items(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let Some(items) = (only(&b, &["items"])).then(|| items_of(&b, true)).flatten() else { return invalid() };
    let pool = state.db.clone();
    let r: ApiResult<String> = tx!(state, |c| rt::request_items(c, &pool, &id, &items).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn update_request_item(State(state): State<Arc<AppState>>, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["quantity", "internal_note", "reason_id", "metadata"]) {
        return invalid();
    }
    let (Ok(q), Ok(note), Ok(reason), Ok(_)) = (onum(&b, "quantity"), ostr(&b, "internal_note", true), ostr(&b, "reason_id", true), ometa(&b, "metadata", true)) else {
        return invalid();
    };
    let pool = state.db.clone();
    let r: ApiResult<String> = async {
        let mut tx = state.db.begin().await?;
        let out = rt::update_request_item(&mut tx, &pool, &id, &action_id, q, reason, note).await;
        // Nepovedená úprava i tak zapíše akci znovu (kompenzace v Meduse) — commit vždy.
        tx.commit().await?;
        out
    }
    .await;
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_request_item(State(state): State<Arc<AppState>>, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    let r: ApiResult<String> = tx!(state, |c| rt::remove_request_item(c, &id, &action_id).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn add_shipping(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["shipping_option_id", "custom_amount", "description", "internal_note", "metadata"]) {
        return invalid();
    }
    let (Some(Value::String(option)), Ok(custom), Ok(_), Ok(_), Ok(_)) =
        (b.get("shipping_option_id"), onum(&b, "custom_amount"), ostr(&b, "description", false), ostr(&b, "internal_note", false), ometa(&b, "metadata", false))
    else {
        return invalid();
    };
    let custom = custom.map(|v| dec(Some(&v)));
    let r: ApiResult<String> = tx!(state, |c| rt::add_shipping(c, &id, option, custom).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn update_shipping(State(state): State<Arc<AppState>>, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["custom_amount", "internal_note", "metadata"]) {
        return invalid();
    }
    // `custom_amount: null` = cena volby znovu z ceníku sady.
    if matches!(b.get("custom_amount"), Some(Value::Null)) {
        let (Ok(note), Ok(meta)) = (ostr(&b, "internal_note", true), ometa(&b, "metadata", true)) else {
            return invalid();
        };
        let r: ApiResult<String> = tx!(state, |c| rt::update_shipping_to_option(c, &id, &action_id, note, meta).await);
        return match r {
            Ok(order_id) => preview_response(&state, &order_id, &id).await,
            Err(e) => e.into_response(),
        };
    }
    let (Ok(custom), Ok(note), Ok(meta)) = (onum(&b, "custom_amount"), ostr(&b, "internal_note", true), ometa(&b, "metadata", true)) else {
        return invalid();
    };
    let custom: Option<D> = custom.map(|v| dec(Some(&v)));
    let r: ApiResult<String> = tx!(state, |c| rt::update_shipping(c, &id, &action_id, custom, note, meta).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_shipping(State(state): State<Arc<AppState>>, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    let r: ApiResult<String> = tx!(state, |c| rt::remove_shipping(c, &id, &action_id).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn confirm_request(State(state): State<Arc<AppState>>, Path(id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["no_notification"]) || obool(&b, "no_notification").is_err() {
        return invalid();
    }
    // Doprava vratky = vratná expedice u poskytovatele: poskytovatelé projektu ji neumí
    // (500 a osiřelá adresa jako v Meduse); metoda bez volby → potvrzení bez expedice.
    let shipped = {
        let Ok(mut c) = state.db.acquire().await else { return ApiError::Other(anyhow::anyhow!("databáze nedostupná")).into_response() };
        rt::has_return_shipping(&mut c, &id).await.unwrap_or(true)
    };
    if shipped {
        let r: ApiResult<bool> = tx!(state, |c| rt::confirm_with_return_shipping(c, &id).await);
        match r {
            Ok(true) => return ApiError::Other(anyhow::anyhow!("createReturn must be overridden by the child class")).into_response(),
            Ok(false) => {}
            Err(e) => return e.into_response(),
        }
    }
    // Náhled se počítá před potvrzením (`previewOrderChangeStep` je první krok).
    let order_id: Option<String> = sqlx::query_scalar(r#"select order_id from "return" where id = $1 and deleted_at is null"#).bind(&id).fetch_optional(&state.db).await.ok().flatten();
    let before = match &order_id {
        Some(o) => preview::preview(&state.db, o).await.ok().flatten(),
        None => None,
    };
    let by = actor(&ctx);
    let r: ApiResult<String> = tx!(state, |c| rt::confirm_request(c, &id, by.as_deref()).await);
    match r {
        Ok(order_id) => {
            let pctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
            if let Err(e) = crate::order_engine::edit::create_or_update_collection(&pctx, &order_id).await {
                return e.into_response();
            }
            events::emit(&state, vec![events::OrderEvent::ReturnRequested { order_id: order_id.clone(), return_id: id.clone() }]);
            respond(async { Ok(json!({ "order_preview": before.map(Value::Object).unwrap_or(Value::Null), "return": return_of(&state, &id).await? })) }.await)
        }
        Err(e) => e.into_response(),
    }
}

async fn cancel_request(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    let r: ApiResult<()> = tx!(state, |c| rt::cancel_request(c, &id).await);
    match r {
        Ok(()) => deleted(&id),
        Err(e) => e.into_response(),
    }
}

async fn begin_receive(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["internal_note", "description", "metadata"]) {
        return invalid();
    }
    let (Ok(note), Ok(desc), Ok(_)) = (ostr(&b, "internal_note", false), ostr(&b, "description", false), ometa(&b, "metadata", true)) else {
        return invalid();
    };
    let (note, desc) = (note.flatten(), desc.flatten());
    let r: ApiResult<String> = tx!(state, |c| rt::begin_receive(c, &id, desc.as_deref(), note.as_deref()).await);
    match r {
        Ok(order_id) => order_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn cancel_receive(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    let r: ApiResult<()> = tx!(state, |c| rt::cancel_receive(c, &id).await);
    match r {
        Ok(()) => deleted(&id),
        Err(e) => e.into_response(),
    }
}

async fn receive_like(state: Arc<AppState>, id: String, req: Request, damaged: bool) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    let Some(items) = (only(&b, &["items"])).then(|| items_of(&b, false)).flatten() else { return invalid() };
    let pool = state.db.clone();
    let r: ApiResult<String> = tx!(state, |c| rt::receive_items(c, &pool, &id, &items, damaged).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn receive_items(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    receive_like(state, id, req, false).await
}

async fn dismiss_items(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    receive_like(state, id, req, true).await
}

async fn update_receive_item(State(state): State<Arc<AppState>>, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let (raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    update_receive(state, id, action_id, raw, b).await
}

async fn update_receive(state: Arc<AppState>, id: String, action_id: String, _raw: Raw, b: B) -> Response {
    if !only(&b, &["quantity", "internal_note"]) {
        return invalid();
    }
    let (Ok(q), Ok(note)) = (onum(&b, "quantity"), ostr(&b, "internal_note", true)) else {
        return invalid();
    };
    let pool = state.db.clone();
    let r: ApiResult<String> = async {
        let mut tx = state.db.begin().await?;
        let out = rt::update_receive_item(&mut tx, &pool, &id, &action_id, q, note).await;
        tx.commit().await?;
        out
    }
    .await;
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn remove_receive_item(State(state): State<Arc<AppState>>, Path((id, action_id)): Path<(String, String)>, req: Request) -> Response {
    let raw = raw(req).await;
    if !state.cfg.writes {
        return raw.forward(&state).await;
    }
    let r: ApiResult<String> = tx!(state, |c| rt::remove_receive_item(c, &id, &action_id).await);
    match r {
        Ok(order_id) => preview_response(&state, &order_id, &id).await,
        Err(e) => e.into_response(),
    }
}

async fn confirm_receive(State(state): State<Arc<AppState>>, Path(id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["no_notification"]) || obool(&b, "no_notification").is_err() {
        return invalid();
    }
    let by = actor(&ctx);
    let r: ApiResult<rt::Received> = tx!(state, |c| rt::confirm_receive(c, &id, by.as_deref()).await);
    match r {
        Ok(done) => {
            let pctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
            if let Err(e) = crate::order_engine::edit::create_or_update_collection(&pctx, &done.order_id).await {
                return e.into_response();
            }
            events::emit_stock(&state, &done.levels, &[]);
            preview_response(&state, &done.order_id, &id).await
        }
        Err(e) => e.into_response(),
    }
}

async fn cancel(State(state): State<Arc<AppState>>, Path(id): Path<String>, ctx: Option<Extension<AuthContext>>, req: Request) -> Response {
    let (_raw, b) = match prepare(&state, req).await {
        Ok(x) => x,
        Err(resp) => return resp,
    };
    if !only(&b, &["no_notification"]) || obool(&b, "no_notification").is_err() {
        return invalid();
    }
    // Route workflow `canceled_by` nepředá.
    let _ = actor(&ctx);
    let r: ApiResult<()> = tx!(state, |c| rt::cancel(c, &id, None).await);
    match r {
        // Workflow nic nevrací → `{ return: undefined }` = `{}`.
        Ok(()) => Json(json!({})).into_response(),
        Err(e) => e.into_response(),
    }
}
