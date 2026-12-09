//! HTTP routy košíku. Zápisy jen s `ENGINE_WRITE=1`; košík s platební kolekcí,
//! akce `buyget` a doprava do zahraničí už v Rustu; balíčky a platby vyřídí Medusa.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode, Uri},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use serde_json::{json, Map, Value};

use super::{
    flows::{self, ItemInput, PromoAction},
    model, pricing, project, shipping,
    view::{self, Ent},
};
use crate::{
    auth::context::{self, CUSTOMER},
    body,
    error::{ApiError, ApiResult},
    fields, keys, proxy,
    store::customers::select_params,
    AppState,
};

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let auth = |opts| middleware::from_fn_with_state((state.clone(), opts), context::authenticate);
    // Zápisy jen s `ENGINE_WRITE=1` (`require_writes`); čtení košíku bez zápisu jen nesrovná balné.
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    Router::new()
        .route("/store/carts", post(create).route_layer(writes()))
        .route("/store/carts/{id}", get(retrieve).merge(post(update).route_layer(writes())))
        .route("/store/carts/{id}/line-items", post(add_line_item).route_layer(writes()))
        .route("/store/carts/{id}/line-items/{line_id}", post(update_line_item).delete(delete_line_item).route_layer(writes()))
        .route("/store/carts/{id}/promotions", post(add_promotions).delete(remove_promotions).route_layer(writes()))
        .route("/store/carts/{id}/shipping-methods", post(add_shipping_method).route_layer(writes()))
        .route("/store/carts/{id}/taxes", post(calculate_taxes).route_layer(writes()))
        .route("/store/carts/{id}/customer", post(transfer_customer).route_layer(auth(CUSTOMER)).route_layer(writes()))
        // Vlastní routy projektu.
        .route("/store/carts/{id}/line-items-custom", post(add_custom_line_item).route_layer(writes()))
        .route("/store/carts/{id}/line-items/{line_id}/gift-voucher", post(gift_voucher).route_layer(writes()))
        .route("/store/carts/{id}/line-items/{line_id}/brief", post(brief).route_layer(writes()))
        .route("/store/carts/{id}/drop-shipping", post(drop_shipping).route_layer(writes()))
        .route("/store/carts/{id}/metadata", get(packeta_metadata).route_layer(writes()))
        .route("/store/shipping-options", get(shipping_options))
        .route("/store/shipping-options/{id}/calculate", post(super::calc_route::calculate))
        .route("/store/carts/{id}/line-item-bundles", post(super::bundles::add).route_layer(writes()))
        .route("/store/carts/{id}/line-item-bundles/{bundle_id}", delete(super::bundles::remove).route_layer(writes()))
        .route_layer(middleware::from_fn_with_state(state.clone(), keys::require_publishable_key))
        .route_layer(middleware::from_fn_with_state(state.clone(), crate::auth::shop_server_gate))
        .layer(crate::cors(&state.cfg.store_cors))
}

// ── společné ─────────────────────────────────────────────────────────────────────

/// Přečtený požadavek (adresa, hlavičky, tělo).
pub(super) struct Raw {
    uri: Uri,
    headers: HeaderMap,
    pub(super) body: Bytes,
}

/// Handler vrátil „nic" — vstup, který backend nevyřizuje (dřív = přeposlat Meduse).
pub(super) fn unsupported() -> Response {
    ApiError::Invalid("Tento požadavek backend nevyřizuje.".into()).into_response()
}

pub(super) async fn raw(req: Request) -> ApiResult<Raw> {
    let (parts, b) = req.into_parts();
    let body = axum::body::to_bytes(b, 64 * 1024 * 1024).await.map_err(|_| ApiError::Invalid("body too large".into()))?;
    Ok(Raw { uri: parts.uri, headers: parts.headers, body })
}

fn query_pairs(uri: &Uri) -> Vec<(String, String)> {
    url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect()
}

/// Odpověď s košíkem (`refetchCart`) — 404 jako Medusa, když zmizel.
pub(super) async fn cart_response(state: &AppState, id: &str, fields: Option<&str>) -> ApiResult<Value> {
    let sel = view::selection(fields);
    let Some(g) = model::load(&state.db, id).await? else {
        return Err(ApiError::NotFound(format!("Cart with id '{id}' not found")));
    };
    Ok(view::render_cart(&state.db, &g, &sel).await?)
}

/// `fields` musí jít vyrobit. Pole mimo model košíku → 400 (Medusa by spadla v `query.graph`);
/// cesty do cizích objednávek/košíků (`disallowedStorePivotFields`) zahodí už `view::selection`.
fn fields_supported(fields: Option<&str>) -> ApiResult<()> {
    if view::supported(Ent::Cart, &view::selection(fields)) {
        Ok(())
    } else {
        Err(ApiError::Invalid(format!("Pole v `fields` nejde vybrat: {}", fields.unwrap_or(""))))
    }
}

/// Kanál z těla musí existovat (404 jako `findSalesChannelStep`) a patřit klíči —
/// to druhé Medusa nehlídá (bezpečnostní odchylka, viz hlášení).
async fn key_channel(state: &AppState, key: &keys::PublishableKey, sc: &str) -> ApiResult<()> {
    let exists: bool = sqlx::query_scalar("select exists(select 1 from sales_channel where id = $1 and deleted_at is null)").bind(sc).fetch_one(&state.db).await?;
    if !exists {
        return Err(ApiError::NotFound(format!("SalesChannel with id: {sc} was not found")));
    }
    if !key.sales_channel_ids.is_empty() && !key.sales_channel_ids.iter().any(|k| k == sc) {
        return Err(ApiError::Invalid(format!("Sales channel ID in payload {sc} is not associated with the Publishable API Key in the header.")));
    }
    Ok(())
}

/// Přihlášený zákazník (nepovinně, jako `authenticate(..., { allowUnauthenticated: true })`).
async fn customer_id(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let r = context::resolve(state, headers, &CUSTOMER).await;
    r.ctx.map(|c| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

// ── ověření těla (zod jako Medusa) ───────────────────────────────────────────────

pub(super) struct V<'a> {
    issues: Vec<String>,
    _body: std::marker::PhantomData<&'a Value>,
}

impl<'a> V<'a> {
    pub(super) fn new(_body: &'a Value) -> Self {
        V { issues: vec![], _body: std::marker::PhantomData }
    }
    pub(super) fn expected(&mut self, path: &str, ty: &str, v: &Value) {
        self.issues.push(format!("Expected type: '{ty}' for field '{path}', got: '{}'", body::js_string(v)));
    }
    pub(super) fn required(&mut self, path: &str) {
        self.issues.push(format!("Field '{path}' is required"));
    }
    pub(super) fn string(&mut self, v: Option<&Value>, path: &str, required: bool, nullable: bool) {
        match v {
            None if required => self.required(path),
            None => {}
            Some(Value::Null) if nullable => {}
            Some(Value::String(_)) => {}
            Some(x) => self.expected(path, "string", x),
        }
    }
    fn record(&mut self, v: Option<&Value>, path: &str, nullable: bool) {
        match v {
            None => {}
            Some(Value::Null) if nullable => {}
            Some(Value::Object(_)) => {}
            Some(x) => self.expected(path, "record", x),
        }
    }
    pub(super) fn number(&mut self, v: Option<&Value>, path: &str, required: bool, min: Option<(f64, bool)>) {
        match v {
            None if required => self.required(path),
            None => {}
            Some(Value::Number(n)) => {
                if let Some((m, strict)) = min {
                    let x = n.as_f64().unwrap_or(0.0);
                    if (strict && x <= m) || (!strict && x < m) {
                        self.issues.push(format!("Value for field '{path}' too small, expected at least: '{}'", body::js_string(&json!(m))));
                    }
                }
            }
            Some(x) => self.expected(path, "number", x),
        }
    }
    fn strict(&mut self, obj: Option<&Value>, allowed: &[&str]) {
        if let Some(Value::Object(o)) = obj {
            let unknown: Vec<&str> = o.keys().filter(|k| !allowed.contains(&k.as_str())).map(String::as_str).collect();
            if !unknown.is_empty() {
                self.issues.push(format!("Unrecognized fields: '{}'", unknown.join(", ")));
            }
        }
    }
    pub(super) fn finish(mut self) -> ApiResult<()> {
        if self.issues.is_empty() {
            return Ok(());
        }
        self.issues.truncate(3);
        Err(ApiError::Invalid(format!("Invalid request: {}", self.issues.join("; "))))
    }
}

pub(super) fn object_body(bytes: &Bytes) -> ApiResult<Value> {
    let b = body::parse(bytes)?;
    if !b.is_object() {
        return Err(ApiError::Invalid(format!("Invalid request: Expected type: 'object' for field '', got: '{}'", body::js_string(&b))));
    }
    Ok(b)
}

fn address(v: &mut V, path: &str, val: Option<&Value>, allow_id: bool) {
    let Some(val) = val else { return };
    let Value::Object(o) = val else {
        v.expected(path, "object", val);
        return;
    };
    for k in ["first_name", "last_name", "phone", "company", "address_1", "address_2", "city", "country_code", "province", "postal_code"] {
        v.string(o.get(k), &format!("{path}, {k}"), false, true);
    }
    v.record(o.get("metadata"), &format!("{path}, metadata"), true);
    if allow_id {
        v.string(o.get("id"), &format!("{path}, id"), false, false);
    }
}

fn email(v: &mut V, val: Option<&Value>) {
    match val {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) if body::is_email(s) => {}
        Some(Value::String(_)) => v.issues.push("Invalid email address".into()),
        Some(x) => v.expected("email", "string", x),
    }
}

fn string_array(v: &mut V, val: Option<&Value>, path: &str, required: bool) {
    match val {
        None if required => v.required(path),
        None => {}
        Some(Value::Array(a)) => {
            for (i, x) in a.iter().enumerate() {
                if !x.is_string() {
                    v.expected(&format!("{path}, {i}"), "string", x);
                }
            }
        }
        Some(x) => v.expected(path, "array", x),
    }
}

fn strings(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default()
}

fn opt_str(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str).map(str::to_string)
}

/// `Option<Option<String>>`: chybí / `null` / hodnota.
fn nullish_str(o: &Map<String, Value>, k: &str) -> Option<Option<String>> {
    match o.get(k) {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(v.as_str().map(str::to_string)),
    }
}

// ── GET /store/carts/:id ─────────────────────────────────────────────────────────

async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    match retrieve_inner(&state, &id, req).await {
        Ok(r) => r,
        Err(e) => e.into_response(),
    }
}

async fn retrieve_inner(state: &AppState, id: &str, req: Request) -> ApiResult<Response> {
    let r = raw(req).await?;
    let fields = select_params(&query_pairs(&r.uri))?;
    fields_supported(fields.as_deref())?;
    // Balné a razítka se srovnají při čtení (`syncPackagingOnCartRead`) — jen se zápisem.
    if let Some(g) = model::load(&state.db, id).await?.filter(|_| state.cfg.writes) {
        let plan = project::plan_packaging(&state.db, &state.http, &g).await?;
        if let Some(plan) = plan {
            if !plan.is_empty() || plan.rename.is_some() {
                if let Err(e) = project::sync_packaging(&state.db, &state.http, id).await {
                    tracing::warn!(cart = id, error = %e, "[balné] srovnání košíku selhalo");
                }
            }
        }
    }
    Ok(Json(json!({ "cart": cart_response(state, id, fields.as_deref()).await? })).into_response())
}

// ── POST /store/carts ────────────────────────────────────────────────────────────

const CREATE_KEYS: &[&str] = &[
    "region_id",
    "shipping_address",
    "billing_address",
    "email",
    "currency_code",
    "items",
    "sales_channel_id",
    "promo_codes",
    "metadata",
    "locale",
    "additional_data",
];

fn item_inputs(v: &mut V, val: Option<&Value>, path: &str) -> Vec<ItemInput> {
    let mut out = Vec::new();
    match val {
        None => {}
        Some(Value::Array(a)) => {
            for (i, it) in a.iter().enumerate() {
                let p = format!("{path}, {i}");
                let Value::Object(o) = it else {
                    v.expected(&p, "object", it);
                    continue;
                };
                v.string(o.get("variant_id"), &format!("{p}, variant_id"), true, false);
                v.number(o.get("quantity"), &format!("{p}, quantity"), true, Some((0.0, true)));
                v.record(o.get("metadata"), &format!("{p}, metadata"), true);
                out.push(ItemInput {
                    variant_id: opt_str(o.get("variant_id")),
                    quantity: o.get("quantity").and_then(Value::as_f64).unwrap_or(1.0) as i64,
                    metadata: o.get("metadata").cloned(),
                    ..Default::default()
                });
            }
        }
        Some(x) => v.expected(path, "array", x),
    }
    out
}

async fn create(State(state): State<Arc<AppState>>, Extension(key): Extension<keys::PublishableKey>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    match create_inner(&state, &key, &r).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

async fn create_inner(state: &AppState, key: &keys::PublishableKey, r: &Raw) -> ApiResult<Option<Value>> {
    let b = object_body(&r.body)?;
    let mut v = V::new(&b);
    let o = b.as_object().cloned().unwrap_or_default();
    v.string(o.get("region_id"), "region_id", false, true);
    match o.get("shipping_address") {
        Some(Value::String(_)) | None => {}
        x => address(&mut v, "shipping_address", x, false),
    }
    match o.get("billing_address") {
        Some(Value::String(_)) | None => {}
        x => address(&mut v, "billing_address", x, false),
    }
    email(&mut v, o.get("email"));
    v.string(o.get("currency_code"), "currency_code", false, true);
    let items = item_inputs(&mut v, o.get("items"), "items");
    v.string(o.get("sales_channel_id"), "sales_channel_id", false, true);
    string_array(&mut v, o.get("promo_codes"), "promo_codes", false);
    v.record(o.get("metadata"), "metadata", true);
    v.string(o.get("locale"), "locale", false, true);
    v.record(o.get("additional_data"), "additional_data", false);
    v.strict(Some(&b), CREATE_KEYS);
    v.finish()?;
    let fields = select_params(&query_pairs(&r.uri))?;
    let codes = strings(o.get("promo_codes"));
    fields_supported(fields.as_deref())?;
    // `refuseSwitchedOffRegionCart`
    if let Some(rid) = o.get("region_id").and_then(Value::as_str) {
        if project::region_switched_off(&state.db, rid).await? {
            return Err(ApiError::NotAllowed(project::REGION_OFF_MESSAGE.into()));
        }
    }
    // Prodejní kanál z klíče (`ensurePublishableKeyAndSalesChannelMatch`): bez kanálu
    // v těle a s jediným kanálem klíče se doplní ten. Cizí kanál Medusa jen zapíše do
    // `req.errors` (nikdo je nečte) a pustí dál — Rust ho odmítne (`key_channel`).
    let mut sales_channel_id = nullish_str(&o, "sales_channel_id");
    if let Some(Some(sc)) = &sales_channel_id {
        key_channel(state, key, sc).await?;
    } else if sales_channel_id.is_none() && key.sales_channel_ids.len() == 1 {
        sales_channel_id = Some(Some(key.sales_channel_ids[0].clone()));
    }
    let input = flows::CreateInput {
        region_id: opt_str(o.get("region_id")),
        shipping_address: o.get("shipping_address").cloned(),
        billing_address: o.get("billing_address").cloned(),
        email: opt_str(o.get("email")),
        currency_code: opt_str(o.get("currency_code")),
        items,
        sales_channel_id,
        promo_codes: codes,
        metadata: o.get("metadata").cloned().filter(|m| !m.is_null()),
        locale: opt_str(o.get("locale")),
    };
    let actor = customer_id(state, &r.headers).await;
    let id = flows::create_cart(&state.db, &input, actor.as_deref()).await?;
    Ok(Some(json!({ "cart": cart_response(state, &id, fields.as_deref()).await? })))
}

// ── POST /store/carts/:id ────────────────────────────────────────────────────────

const UPDATE_KEYS: &[&str] = &["region_id", "email", "billing_address", "shipping_address", "sales_channel_id", "metadata", "promo_codes", "locale", "additional_data"];

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, Extension(key): Extension<keys::PublishableKey>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    match update_inner(&state, &key, &id, &r).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

async fn update_inner(state: &AppState, key: &keys::PublishableKey, id: &str, r: &Raw) -> ApiResult<Option<Value>> {
    let b = object_body(&r.body)?;
    let o = b.as_object().cloned().unwrap_or_default();
    let mut v = V::new(&b);
    v.string(o.get("region_id"), "region_id", false, false);
    email(&mut v, o.get("email"));
    address(&mut v, "billing_address", o.get("billing_address"), true);
    address(&mut v, "shipping_address", o.get("shipping_address"), true);
    v.string(o.get("sales_channel_id"), "sales_channel_id", false, true);
    v.record(o.get("metadata"), "metadata", true);
    string_array(&mut v, o.get("promo_codes"), "promo_codes", false);
    v.string(o.get("locale"), "locale", false, true);
    v.record(o.get("additional_data"), "additional_data", false);
    v.strict(Some(&b), UPDATE_KEYS);
    v.finish()?;
    let fields = select_params(&query_pairs(&r.uri))?;
    let codes = strings(o.get("promo_codes"));
    fields_supported(fields.as_deref())?;
    if let Some(rid) = o.get("region_id").and_then(Value::as_str) {
        if project::region_switched_off(&state.db, rid).await? {
            return Err(ApiError::NotAllowed(project::REGION_OFF_MESSAGE.into()));
        }
    }
    if let Some(sc) = o.get("sales_channel_id").and_then(Value::as_str) {
        key_channel(state, key, sc).await?;
    }
    let input = flows::UpdateInput {
        region_id: opt_str(o.get("region_id")),
        email: nullish_str(&o, "email"),
        billing_address: o.get("billing_address").and_then(Value::as_object).cloned(),
        shipping_address: o.get("shipping_address").and_then(Value::as_object).cloned(),
        sales_channel_id: nullish_str(&o, "sales_channel_id"),
        metadata: o.get("metadata").map(|m| (!m.is_null()).then(|| m.clone())),
        promo_codes: o.get("promo_codes").map(|_| codes.clone()),
        locale: nullish_str(&o, "locale"),
    };
    flows::update_cart(&state.db, id, &input).await?;
    Ok(Some(json!({ "cart": cart_response(state, id, fields.as_deref()).await? })))
}

// ── položky ─────────────────────────────────────────────────────────────────────

/// Háček `validate` přidání do košíku (poukaz, výrobek na míru, rezervace výprodeje).
async fn add_hook(state: &AppState, cart_id: &str, items: &[ItemInput]) -> ApiResult<()> {
    let currency: Option<String> = sqlx::query_scalar("select currency_code from cart where id = $1").bind(cart_id).fetch_optional(&state.db).await?;
    let vids: Vec<String> = items.iter().filter_map(|i| i.variant_id.clone()).collect();
    let metas: Vec<(String, Option<Value>)> = sqlx::query_as(
        "select v.id, p.metadata from product_variant v join product p on p.id = v.product_id where v.id = any($1)",
    )
    .bind(&vids)
    .fetch_all(&state.db)
    .await?;
    for it in items {
        let pm = metas.iter().find(|(id, _)| Some(id) == it.variant_id.as_ref()).and_then(|(_, m)| m.clone());
        project::validate_add(pm.as_ref(), it.metadata.as_ref(), it.unit_price, currency.as_deref())?;
    }
    project::claim_clearance_holds(&state.db, cart_id, &vids).await
}

async fn add_line_item(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    match add_line_item_inner(&state, &id, &r).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

async fn add_line_item_inner(state: &AppState, id: &str, r: &Raw) -> ApiResult<Option<Value>> {
    let b = object_body(&r.body)?;
    let o = b.as_object().cloned().unwrap_or_default();
    // `rejectPriceOnRequestLine` běží před ověřením těla.
    if let Some(vid) = o.get("variant_id").and_then(Value::as_str) {
        let meta: Option<Option<Value>> = sqlx::query_scalar("select p.metadata from product_variant v join product p on p.id = v.product_id where v.id = $1")
            .bind(vid)
            .fetch_optional(&state.db)
            .await?;
        if project::is_price_on_request(meta.flatten().as_ref()) {
            return Err(ApiError::NotAllowed(
                "Výrobek s cenou po domluvě se do košíku přidává ze stránky výrobku (cena v košíku je 0 Kč, domluvenou cenu pošleme po objednávce).".into(),
            ));
        }
    }
    let mut v = V::new(&b);
    v.string(o.get("variant_id"), "variant_id", true, false);
    v.number(o.get("quantity"), "quantity", true, Some((0.0, true)));
    v.record(o.get("metadata"), "metadata", true);
    v.finish()?;
    let fields = select_params(&query_pairs(&r.uri))?;
    fields_supported(fields.as_deref())?;
    let item = ItemInput {
        variant_id: opt_str(o.get("variant_id")),
        quantity: o.get("quantity").and_then(Value::as_f64).unwrap_or(1.0) as i64,
        metadata: o.get("metadata").cloned(),
        ..Default::default()
    };
    if model::load(&state.db, id).await?.is_none() {
        return Err(ApiError::NotFound(format!("Cart id not found: {id}")));
    }
    add_hook(state, id, std::slice::from_ref(&item)).await?;
    flows::add_items(&state.db, id, &[item]).await?;
    Ok(Some(json!({ "cart": cart_response(state, id, fields.as_deref()).await? })))
}

async fn update_line_item(State(state): State<Arc<AppState>>, Path((id, line_id)): Path<(String, String)>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    match update_line_item_inner(&state, &id, &line_id, &r).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

async fn update_line_item_inner(state: &AppState, id: &str, line_id: &str, r: &Raw) -> ApiResult<Option<Value>> {
    let b = object_body(&r.body)?;
    let o = b.as_object().cloned().unwrap_or_default();
    let qty = o.get("quantity").and_then(Value::as_f64);
    project::protect_service_line(&state.db, id, line_id, qty == Some(0.0)).await?;
    let mut v = V::new(&b);
    v.number(o.get("quantity"), "quantity", true, Some((0.0, false)));
    v.record(o.get("metadata"), "metadata", true);
    v.finish()?;
    let fields = select_params(&query_pairs(&r.uri))?;
    fields_supported(fields.as_deref())?;
    let metadata = o.get("metadata").map(|m| (!m.is_null()).then(|| m.clone()));
    flows::update_item(&state.db, id, line_id, qty.map(|q| q as i64), metadata, Map::new(), None).await?;
    Ok(Some(json!({ "cart": cart_response(state, id, fields.as_deref()).await? })))
}

async fn delete_line_item(State(state): State<Arc<AppState>>, Path((id, line_id)): Path<(String, String)>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        project::protect_service_line(&state.db, &id, &line_id, true).await?;
        let fields = select_params(&query_pairs(&r.uri))?;
        fields_supported(fields.as_deref())?;
        flows::delete_items(&state.db, &id, std::slice::from_ref(&line_id)).await?;
        let cart = cart_response(&state, &id, fields.as_deref()).await?;
        ApiResult::Ok(Some(json!({ "id": line_id, "object": "line-item", "deleted": true, "parent": cart })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

// ── akce ─────────────────────────────────────────────────────────────────────────

async fn promotions_route(state: &AppState, id: &str, r: &Raw, remove: bool) -> ApiResult<Option<Value>> {
    let b = object_body(&r.body)?;
    let o = b.as_object().cloned().unwrap_or_default();
    let mut v = V::new(&b);
    string_array(&mut v, o.get("promo_codes"), "promo_codes", true);
    v.strict(Some(&b), &["promo_codes"]);
    v.finish()?;
    let fields = select_params(&query_pairs(&r.uri))?;
    let codes = strings(o.get("promo_codes"));
    fields_supported(fields.as_deref())?;
    let action = if remove {
        PromoAction::Remove
    } else if codes.is_empty() {
        PromoAction::Replace
    } else {
        PromoAction::Add
    };
    flows::update_promotions(&state.db, id, &codes, action).await?;
    // `force_refresh_payment_collection: true` (routa akcí v Meduse).
    crate::checkout::payment::refresh_collection_for_cart(&crate::checkout::ctx(&state.db), id).await?;
    Ok(Some(json!({ "cart": cart_response(state, id, fields.as_deref()).await? })))
}

async fn add_promotions(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    match promotions_route(&state, &id, &r, false).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

async fn remove_promotions(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    match promotions_route(&state, &id, &r, true).await {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

// ── doprava, daně, zákazník ─────────────────────────────────────────────────────

async fn add_shipping_method(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let b = body::parse(&r.body)?;
        let list: Vec<Value> = match &b {
            Value::Array(a) => a.clone(),
            other => vec![other.clone()],
        };
        let mut opts = Vec::new();
        let mut v = V::new(&b);
        for (i, o) in list.iter().enumerate() {
            let prefix = if b.is_array() { format!("{i}, ") } else { String::new() };
            match o {
                // Sjednocení objekt | pole: zod hlásí chybějící pole jako „čekal jsem pole".
                Value::Object(m) if !b.is_array() && m.get("option_id").is_none() => {
                    v.issues.push("Expected type: 'array' for field 'option_id', got: 'undefined'".into());
                }
                Value::Object(m) => {
                    v.string(m.get("option_id"), &format!("{prefix}option_id"), true, false);
                    v.record(m.get("data"), &format!("{prefix}data"), false);
                    opts.push((opt_str(m.get("option_id")).unwrap_or_default(), m.get("data").cloned().unwrap_or_else(|| json!({}))));
                }
                x => v.expected("", "object", x),
            }
        }
        v.finish()?;
        let fields = select_params(&query_pairs(&r.uri))?;
        fields_supported(fields.as_deref())?;
        require_shippable_cart(&state, &id).await?;
        flows::add_shipping_method(&state.db, &id, &opts).await?;
        ApiResult::Ok(Some(json!({ "cart": cart_response(&state, &id, fields.as_deref()).await? })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

/// Položky košíku, jejichž výrobek nemá profil dopravy: `(product_id, title)`.
async fn items_without_profile(state: &AppState, cart_id: &str) -> ApiResult<Vec<(Option<String>, Option<String>)>> {
    Ok(sqlx::query_as(
        "select v.product_id, i.title from cart_line_item i left join product_variant v on v.id = i.variant_id and v.deleted_at is null \
         where i.cart_id = $1 and i.deleted_at is null and i.requires_shipping is distinct from false \
           and not exists (select 1 from product_shipping_profile psp join shipping_profile sp on sp.id = psp.shipping_profile_id and sp.deleted_at is null \
                            where psp.product_id = v.product_id and psp.deleted_at is null) \
         order by i.created_at",
    )
    .bind(cart_id)
    .fetch_all(&state.db)
    .await?)
}

/// `requireShippableCart` (`lib/require-shippable-cart.ts`): kusu bez profilu dopravy přidělí
/// výchozí profil; když to nejde, výběr dopravy odmítne. Chyba čtení = pustit dál.
async fn require_shippable_cart(state: &AppState, cart_id: &str) -> ApiResult<()> {
    let missing = match items_without_profile(state, cart_id).await {
        Ok(m) => m,
        Err(e) => {
            tracing::warn!("[shipping-profile] Košík se nepodařilo zkontrolovat, pouštím dál: {e}");
            return Ok(());
        }
    };
    if missing.is_empty() {
        return Ok(());
    }
    let nazvy = missing.iter().map(|(_, t)| t.clone().unwrap_or_else(|| "neznámý kus".into())).collect::<Vec<_>>().join(", ");
    let products: Vec<String> = missing.iter().filter_map(|(p, _)| p.clone()).filter(|p| !p.is_empty()).collect();
    if !products.is_empty() {
        match crate::admin::write::events::shipping_profile_default(&state.db, &products).await {
            Ok(()) if items_without_profile(state, cart_id).await.map(|m| m.is_empty()).unwrap_or(false) => {
                tracing::warn!("[shipping-profile] Kusům bez profilu jsem cestou přidělil výchozí profil: {nazvy}. Objednávka pokračuje, ale katalog je potřeba srovnat — scripts/assign-shipping-profile.ts.");
                return Ok(());
            }
            Ok(()) => {}
            Err(e) => tracing::error!("[shipping-profile] Profil se nepodařilo přidělit za běhu: {e}"),
        }
    }
    tracing::error!("[shipping-profile] Košík {cart_id} obsahuje kusy bez profilu dopravy: {nazvy}. Přidělit profil se nepovedlo, doprava odmítnuta.");
    Err(ApiError::NotAllowed(if missing.len() == 1 {
        format!("Kus „{nazvy}\" zatím neumíme odeslat — u něj chybí nastavení dopravy. Odeberte ho prosím z košíku, nebo nám napište a hned to spravíme.")
    } else {
        format!("Tyhle kusy zatím neumíme odeslat, chybí u nich nastavení dopravy: {nazvy}. Odeberte je prosím z košíku, nebo nám napište a hned to spravíme.")
    }))
}

async fn calculate_taxes(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let fields = select_params(&query_pairs(&r.uri))?;
        fields_supported(fields.as_deref())?;
        flows::set_taxes(&state.db, &id, true).await?;
        ApiResult::Ok(Some(json!({ "cart": cart_response(&state, &id, fields.as_deref()).await? })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

async fn transfer_customer(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Extension(ctx): Extension<context::AuthContext>,
    req: Request,
) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let b = object_body(&r.body)?;
        let mut v = V::new(&b);
        v.strict(Some(&b), &["additional_data"]);
        v.record(b.get("additional_data"), "additional_data", false);
        v.finish()?;
        let fields = select_params(&query_pairs(&r.uri))?;
        fields_supported(fields.as_deref())?;
        flows::transfer_customer(&state.db, &id, ctx.actor_id()).await?;
        ApiResult::Ok(Some(json!({ "cart": cart_response(&state, &id, fields.as_deref()).await? })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

// ── vlastní routy projektu ──────────────────────────────────────────────────────

/// `POST /store/carts/:id/line-items-custom` (`customAddToCartWorkflow`).
async fn add_custom_line_item(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let b = object_body(&r.body)?;
        let o = b.as_object().cloned().unwrap_or_default();
        let mut v = V::new(&b);
        v.string(o.get("variant_id"), "variant_id", true, false);
        v.number(o.get("quantity"), "quantity", false, None);
        v.record(o.get("metadata"), "metadata", false);
        v.finish()?;
        let vid = opt_str(o.get("variant_id")).unwrap_or_default();
        custom_add_to_cart(&state, &id, &vid, o.get("quantity").and_then(Value::as_f64), o.get("metadata").cloned()).await?;
        // Odpověď: `query.graph({ entity: "cart", fields: ["*", "items.*"] })` bez součtů.
        let Some(g) = model::load(&state.db, &id).await? else {
            return Ok(Some(json!({ "cart": {} })));
        };
        let sel = fields::parse(Some("*,items.*"), &[]);
        let cart = view::render_cart(&state.db, &g, &sel).await?;
        ApiResult::Ok(Some(json!({ "cart": { "cart": cart } })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

/// `customAddToCartWorkflow` (bez načtení košíku na konci) — i pro ukázkový košík Studia.
pub(crate) async fn custom_add_to_cart(state: &AppState, id: &str, vid: &str, quantity: Option<f64>, item_meta: Option<Value>) -> ApiResult<()> {
    let id = id.to_string();
    let vid = vid.to_string();
    {
        let region: Option<Option<String>> = sqlx::query_scalar("select region_id from cart where id = $1 and deleted_at is null").bind(&id).fetch_optional(&state.db).await?;
        let Some(region) = region else {
            return Err(ApiError::NotFound(format!("cart id not found: {id}")));
        };
        let currency: Option<String> = match &region {
            Some(rid) => sqlx::query_scalar("select currency_code from region where id = $1 and deleted_at is null").bind(rid).fetch_optional(&state.db).await?,
            None => None,
        };
        let Some(currency) = currency else {
            return Err(ApiError::NotFound(format!("region id not found: {}", region.unwrap_or_default())));
        };
        let variants = pricing::load_variants(&state.db, std::slice::from_ref(&vid)).await?;
        let Some(variant) = variants.get(&vid) else {
            return Err(ApiError::NotFound(format!("variant id not found: {vid}")));
        };
        // Cena v kontextu jen s měnou (`QueryContext({ currency_code })`).
        let calc = match &variant.price_set_id {
            Some(ps) => crate::store::pricing::calculate(&state.db, std::slice::from_ref(ps), None, &currency).await?.remove(ps),
            None => None,
        };
        let calculated = calc.as_ref().and_then(|c| c.get("calculated_amount")).and_then(Value::as_f64);
        let calc_currency = calc.as_ref().and_then(|c| c.get("currency_code")).and_then(Value::as_str);
        let product_meta = variant.product.get("metadata").cloned();
        let price = project::custom_price(product_meta.as_ref(), item_meta.as_ref(), calculated, calc_currency)?;
        let electronic = item_meta.as_ref().and_then(|m| m.get("gift_voucher_kind")).and_then(Value::as_str) == Some("electronic");
        let quantity = quantity.filter(|q| q.is_finite()).map(|q| q.floor() as i64).filter(|q| *q >= 1).unwrap_or(1);
        let made_to_order = product_meta.as_ref().and_then(|m| m.get("made_to_order")).is_some_and(project::truthy_js);
        let base = ItemInput {
            variant_id: Some(vid.clone()),
            quantity,
            metadata: item_meta.clone(),
            unit_price: Some(price),
            requires_shipping: electronic.then_some(false),
            is_discountable: None,
        };
        let items: Vec<ItemInput> = if !made_to_order || quantity == 1 {
            vec![base]
        } else {
            let stamp = radix36(chrono::Utc::now().timestamp_millis());
            (0..quantity)
                .map(|i| {
                    let mut meta = item_meta.clone().and_then(|m| m.as_object().cloned()).unwrap_or_default();
                    let mut mto = meta.get("made_to_order").and_then(Value::as_object).cloned().unwrap_or_default();
                    mto.insert("piece_key".into(), json!(format!("{stamp}-{i}")));
                    meta.insert("made_to_order".into(), Value::Object(mto));
                    ItemInput { quantity: 1, metadata: Some(Value::Object(meta)), ..base.clone() }
                })
                .collect()
        };
        add_hook(state, &id, &items).await?;
        flows::add_items(&state.db, &id, &items).await?;
    }
    Ok(())
}

fn radix36(mut n: i64) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// `POST /store/carts/:id/line-items/:line_id/gift-voucher`.
async fn gift_voucher(State(state): State<Arc<AppState>>, Path((id, line_id)): Path<(String, String)>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let b = object_body(&r.body)?;
        let o = b.as_object().cloned().unwrap_or_default();
        let mut v = V::new(&b);
        match o.get("kind") {
            None => v.required("kind"),
            Some(Value::String(k)) if k == "electronic" || k == "physical" => {}
            Some(_) => v.issues.push("Invalid option: expected one of \"electronic\"|\"physical\"".into()),
        }
        for (k, max) in [("recipient_name", 120usize), ("recipient_email", 320), ("dedication", 500)] {
            match o.get(k) {
                Some(Value::String(s)) if s.chars().count() > max => v.issues.push(format!("Too big: expected string to have <={max} characters")),
                x => v.string(x, k, false, true),
            }
        }
        if let Some(a) = o.get("amount") {
            if !(a.is_null() || a.is_number() || a.is_string()) {
                v.issues.push("Invalid input".into());
            }
        }
        v.finish()?;
        let g = model::load(&state.db, &id).await?.filter(|g| !g.completed());
        let Some(g) = g else { return Err(ApiError::NotFound("Košík už není k dispozici.".into())) };
        let Some(line) = g.items.iter().find(|l| l.id() == line_id) else {
            return Err(ApiError::NotFound("Položka v košíku není.".into()));
        };
        let pmeta: Option<Value> = match line.str("product_id") {
            Some(pid) => sqlx::query_scalar::<_, Option<Value>>("select metadata from product where id = $1").bind(pid).fetch_optional(&state.db).await?.flatten(),
            None => None,
        };
        if !project::is_gift_voucher_product(pmeta.as_ref()) {
            return Err(ApiError::Invalid("Tahle položka není dárkový poukaz.".into()));
        }
        let kind = o.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
        let trim = |k: &str, max: usize| -> String {
            let s = match o.get(k) {
                None | Some(Value::Null) => String::new(),
                Some(v) => body::js_string(v),
            };
            s.trim().chars().take(max).collect()
        };
        let name = trim("recipient_name", 120);
        let dedication = trim("dedication", 500);
        let rec_email = if kind == "electronic" { trim("recipient_email", 320) } else { String::new() };
        if !rec_email.is_empty() && !simple_email(&rec_email) {
            return Err(ApiError::Invalid("E-mail obdarovaného nevypadá správně — zkontrolujte ho prosím, nebo ho nechte prázdný.".into()));
        }
        let mut meta = Map::new();
        meta.insert("gift_voucher_kind".into(), json!(kind));
        meta.insert("gift_voucher_recipient_name".into(), json!(name));
        meta.insert("gift_voucher_recipient_email".into(), json!(rec_email));
        meta.insert("gift_voucher_dedication".into(), json!(dedication));
        let mut unit_price = None;
        if project::is_custom_amount_voucher(pmeta.as_ref()) {
            let amount = project::validate_voucher_amount(o.get("amount"), &project::voucher_config(pmeta.as_ref()), g.str("currency_code"))
                .map_err(ApiError::Invalid)?;
            meta.insert("voucher_amount".into(), json!(amount));
            unit_price = Some(amount as f64);
        }
        let mut extra = Map::new();
        extra.insert("requires_shipping".into(), json!(kind == "physical"));
        // `updateLineItemInCartWorkflow` metadata slučuje přes `mergeMetadata`: klíč s `""`
        // zmizí (vytištěný poukaz nenese prázdný e-mail ani věnování).
        let cleared: Vec<String> = meta.iter().filter(|(_, v)| v.as_str() == Some("")).map(|(k, _)| k.clone()).collect();
        meta.retain(|_, v| v.as_str() != Some(""));
        flows::update_item(&state.db, &id, &line_id, None, Some(Some(Value::Object(meta))), extra, unit_price).await?;
        if !cleared.is_empty() {
            sqlx::query("update cart_line_item set metadata = metadata - $2::text[] where id = $1").bind(&line_id).bind(&cleared).execute(&state.db).await?;
        }
        crate::checkout::payment::refresh_collection_for_cart(&crate::checkout::ctx(&state.db), &id).await?;
        ApiResult::Ok(Some(json!({ "ok": true, "kind": kind })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

fn simple_email(s: &str) -> bool {
    let Some((a, b)) = s.split_once('@') else { return false };
    !a.is_empty() && !a.chars().any(char::is_whitespace) && !b.contains('@') && {
        let Some((c, d)) = b.rsplit_once('.') else { return false };
        !c.is_empty() && !d.is_empty() && !b.chars().any(char::is_whitespace)
    }
}

/// `POST /store/carts/:id/line-items/:line_id/brief`.
async fn brief(State(state): State<Arc<AppState>>, Path((id, line_id)): Path<(String, String)>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let b = object_body(&r.body)?;
        let o = b.as_object().cloned().unwrap_or_default();
        let mut v = V::new(&b);
        match o.get("note") {
            Some(Value::String(s)) if s.chars().count() > 4000 => v.issues.push("Too big: expected string to have <=4000 characters".into()),
            x => v.string(x, "note", false, false),
        }
        match o.get("photos") {
            None => {}
            Some(Value::Array(a)) => {
                if a.len() > 12 {
                    v.issues.push("Too big: expected array to have <=12 items".into());
                }
                for (i, p) in a.iter().enumerate() {
                    match p {
                        Value::String(s) if url::Url::parse(s).is_ok() => {}
                        Value::String(_) => v.issues.push("Invalid URL".into()),
                        x => v.expected(&format!("photos, {i}"), "string", x),
                    }
                }
            }
            Some(x) => v.expected("photos", "array", x),
        }
        match o.get("piece") {
            None => {}
            Some(Value::Number(n)) => {
                let f = n.as_f64().unwrap_or(-1.0);
                if f.fract() != 0.0 {
                    v.issues.push("Invalid input: expected int, received number".into());
                } else if f < 0.0 {
                    v.issues.push("Value for field 'piece' too small, expected at least: '0'".into());
                } else if f > 99.0 {
                    v.issues.push("Value for field 'piece' too big, expected at most: '99'".into());
                }
            }
            Some(x) => v.expected("piece", "number", x),
        }
        match o.get("ack_at") {
            None => {}
            Some(Value::String(s)) if chrono::DateTime::parse_from_rfc3339(s).is_ok() && s.ends_with('Z') => {}
            Some(Value::String(_)) => v.issues.push("Invalid ISO datetime".into()),
            Some(x) => v.expected("ack_at", "string", x),
        }
        v.finish()?;
        let g = model::load(&state.db, &id).await?;
        let Some(g) = g else { return Err(ApiError::NotFound("Košík nebyl nalezen.".into())) };
        let Some(line) = g.items.iter().find(|l| l.id() == line_id) else {
            return Err(ApiError::NotFound("Položka v košíku nebyla nalezena.".into()));
        };
        let photos = o.get("photos").map(|p| strings(Some(p)));
        let meta = project::merge_brief(
            line.row.get("metadata"),
            line.row.get("quantity").and_then(Value::as_i64).unwrap_or(1),
            o.get("piece").and_then(Value::as_i64),
            o.get("note").and_then(Value::as_str),
            photos.as_deref(),
            o.get("ack_at").and_then(Value::as_str),
        );
        let mut ch = Map::new();
        ch.insert("metadata".into(), meta.clone());
        flows::update_row(&state.db, "cart_line_item", &line.row, &ch).await?;
        ApiResult::Ok(Some(json!({ "ok": true, "made_to_order": meta.get("made_to_order").cloned().unwrap_or(Value::Null) })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

/// `POST /store/carts/:id/drop-shipping`.
async fn drop_shipping(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let _r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let Some(g) = model::load(&state.db, &id).await? else {
            return Ok(Some((StatusCode::NOT_FOUND, json!({ "dropped": 0 }))));
        };
        let needs = g.items.iter().any(|l| l.row.get("requires_shipping") != Some(&Value::Bool(false)));
        let ids: Vec<String> = g.methods.iter().map(|m| m.id().to_string()).collect();
        if g.items.is_empty() || needs || ids.is_empty() {
            return Ok(Some((StatusCode::OK, json!({ "dropped": 0 }))));
        }
        flows::soft_delete_methods(&state.db, &ids).await?;
        crate::checkout::payment::refresh_collection_for_cart(&crate::checkout::ctx(&state.db), &id).await?;
        ApiResult::Ok(Some((StatusCode::OK, json!({ "dropped": ids.len() }))))
    }
    .await;
    match res {
        Ok(Some((code, v))) => (code, Json(v)).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

/// `GET /store/carts/:id/metadata` (`packeta-workflow`): výdejna Zásilkovny do metadat adresy.
async fn packeta_metadata(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let _r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let Some(g) = model::load(&state.db, &id).await? else {
            return Err(ApiError::NotFound(format!("Cart with id: {id} was not found")));
        };
        let Some(addr) = g.shipping_address.clone() else {
            return Err(ApiError::Other(anyhow::anyhow!("Shipping address not found on cart.")));
        };
        let mut meta = addr.get("metadata").and_then(Value::as_object).cloned().unwrap_or_default();
        let point = g.cart.get("metadata").and_then(|m| m.get("packeta_pickup_point")).cloned();
        match point {
            Some(p) => {
                meta.insert("packeta_pickup_point".into(), p);
            }
            None => {
                meta.remove("packeta_pickup_point");
            }
        }
        match g.cart.get("email").cloned() {
            Some(e) if !e.is_null() => {
                meta.insert("email".into(), e);
            }
            _ => {
                meta.insert("email".into(), Value::Null);
            }
        }
        let mut ch = Map::new();
        ch.insert("metadata".into(), Value::Object(meta.clone()));
        flows::update_row(&state.db, "cart_address", &addr, &ch).await?;
        ApiResult::Ok(Some(json!({ "metadata": meta })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}

// ── GET /store/shipping-options ─────────────────────────────────────────────────

async fn shipping_options(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let res = async {
        let pairs = query_pairs(&r.uri);
        let mut cart_id = None;
        let mut fields_param = None;
        let mut is_return = false;
        let mut unknown: Vec<String> = Vec::new();
        for (k, v) in &pairs {
            match k.as_str() {
                "cart_id" => cart_id = Some(v.clone()),
                "fields" => fields_param = Some(v.clone()),
                "is_return" => is_return = v == "true",
                "limit" | "offset" | "order" | "with_deleted" => {}
                k if k.starts_with("$and") || k.starts_with("$or") => {
                    return Err(ApiError::Invalid("Filtry `$and`/`$or` u voleb dopravy nejsou podporované.".into()))
                }
                k => {
                    let base = k.split('[').next().unwrap_or(k).to_string();
                    if !unknown.contains(&base) {
                        unknown.push(base);
                    }
                }
            }
        }
        if !unknown.is_empty() {
            return Err(ApiError::Invalid(format!("Invalid request: Unrecognized fields: '{}'", unknown.join(", "))));
        }
        let Some(cart_id) = cart_id else {
            return Err(ApiError::Invalid("Invalid request: Field 'cart_id' is required".into()));
        };
        if is_return {
            // Volby dopravy pro vratku obchod nevolá (vratky zakládá admin / formulář reklamace).
            return Err(ApiError::Invalid("Volby dopravy pro vratku (`is_return`) tady nejsou.".into()));
        }
        let Some(g) = model::load(&state.db, &cart_id).await? else {
            return Err(ApiError::NotFound(format!("Cart id not found: {cart_id}")));
        };
        let missing: Vec<&str> = ["sales_channel_id", "region_id", "currency_code"].into_iter().filter(|k| g.str(k).is_none()).collect();
        if !missing.is_empty() {
            return Err(ApiError::Invalid(format!("{} is required on cart", missing.join(", "))));
        }
        let opts = shipping::options_for_cart(
            &state.db,
            g.str("sales_channel_id").unwrap_or(""),
            g.str("currency_code").unwrap_or(""),
            g.str("region_id"),
            &shipping::Addr::from_obj(g.shipping_address.as_ref()),
            None,
            false,
            &shipping::pricing_context(&state.db, &g).await?,
        )
        .await?;
        // Výběr: `fields` (bez výchozích) + pole, která workflow přidává vždy.
        let (mut plain, star) = fields::parse_list(fields_param.as_deref(), &[]);
        for f in shipping::STORE_OPTION_FIELDS {
            if let Some(s) = f.strip_suffix(".*") {
                plain.push(format!("*{s}"));
            } else {
                plain.push((*f).to_string());
            }
        }
        let mut list: Vec<String> = plain;
        list.extend(star.iter().map(|s| format!("*{s}")));
        let sel = fields::parse(Some(&list.join(",")), &[]);
        if !view::supported(Ent::ShippingOption, &sel) {
            return Err(ApiError::Invalid(format!("Pole v `fields` nejde vybrat: {}", fields_param.as_deref().unwrap_or(""))));
        }
        // Nedostatek skladu na místě volby.
        let vids: Vec<String> = g.items.iter().filter_map(|l| l.str("variant_id").map(str::to_string)).collect();
        let variants = pricing::load_variants(&state.db, &vids).await?;
        let mut out = Vec::new();
        for o in opts {
            let loc = o.stock_location.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let insufficient = g.items.iter().any(|l| {
                let Some(v) = l.str("variant_id").and_then(|vid| variants.get(vid)) else { return false };
                if !v.manage_inventory() || v.allow_backorder() {
                    return false;
                }
                let qty = l.row.get("quantity").and_then(Value::as_f64).unwrap_or(0.0);
                v.inventory.iter().any(|inv| {
                    if !inv.requires_shipping {
                        return false;
                    }
                    match inv.levels.iter().find(|(lid, _)| *lid == loc) {
                        None => true,
                        Some((_, avail)) => *avail < qty,
                    }
                })
            });
            let amount = o.calculated_amount().unwrap_or(Value::Null);
            let mut v = view::render_entity(Ent::ShippingOption, &o.obj, &sel);
            if let Value::Object(m) = &mut v {
                if amount.is_null() {
                    m.remove("amount");
                } else {
                    m.insert("amount".into(), amount);
                }
                m.insert("is_tax_inclusive".into(), json!(o.tax_inclusive()));
                m.insert("insufficient_inventory".into(), json!(insufficient));
            }
            out.push(v);
        }
        ApiResult::Ok(Some(json!({ "shipping_options": out })))
    }
    .await;
    match res {
        Ok(Some(v)) => Json(v).into_response(),
        Ok(None) => unsupported(),
        Err(e) => e.into_response(),
    }
}
