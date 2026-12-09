//! HTTP pokladny. Bez `ENGINE_WRITE=1` se všechno přepošle Meduse.

use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Request, State},
    http::{HeaderMap, Method, StatusCode, Uri},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};

use super::{complete, payment, project, providers, webhook};
use crate::{
    auth::context::{self, CUSTOMER},
    body,
    cart::{model, view},
    error::{ApiError, ApiResult},
    keys, proxy,
    store::customers::select_params,
    AppState,
};

pub fn router(state: Arc<AppState>) -> Router<Arc<AppState>> {
    super::init(&state.cfg, &state.http);
    // Zápisy jen s `ENGINE_WRITE=1` (`require_writes`).
    let writes = || middleware::from_fn_with_state(state.clone(), proxy::require_writes);
    let store = Router::new()
        .route("/store/payment-collections", post(create_collection).route_layer(writes()))
        .route("/store/payment-collections/{id}/payment-sessions", post(create_session).route_layer(writes()))
        .route("/store/payment-providers", get(list_providers))
        .route("/store/carts/{id}/complete", post(complete_cart).route_layer(writes()))
        .route("/store/carts/{id}/payment-choice", post(payment_choice).route_layer(writes()))
        .route("/store/carts/{id}/payment-status", get(payment_status).route_layer(writes()))
        .route("/store/carts/{id}/made-to-order-payment", post(made_to_order_payment).route_layer(writes()))
        .route(
            "/store/carts/{id}/production-payment-mode",
            get(production_payment_mode).merge(post(production_payment_mode).route_layer(writes())),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), keys::require_publishable_key))
        .route_layer(middleware::from_fn_with_state(state.clone(), crate::auth::shop_server_gate))
        .layer(crate::cors(&state.cfg.store_cors));
    let hooks = Router::new()
        .route("/hooks/payment/pp_comgate_comgate", post(comgate_hook).route_layer(writes()))
        .route("/hooks/idoklad", post(super::idoklad_hook::hook).route_layer(writes()));
    store.merge(hooks)
}

// ── společné ────────────────────────────────────────────────────────────────────

struct Raw {
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
}

impl Raw {
    fn fields(&self) -> ApiResult<Option<String>> {
        let pairs: Vec<(String, String)> =
            url::form_urlencoded::parse(self.uri.query().unwrap_or("").as_bytes()).map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
        select_params(&pairs)
    }
    fn query(&self, key: &str) -> Option<String> {
        url::form_urlencoded::parse(self.uri.query().unwrap_or("").as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
    }
}

async fn raw(req: Request) -> ApiResult<Raw> {
    let (parts, b) = req.into_parts();
    let body = axum::body::to_bytes(b, 16 * 1024 * 1024).await.map_err(|_| ApiError::Invalid("body too large".into()))?;
    Ok(Raw { method: parts.method, uri: parts.uri, headers: parts.headers, body })
}

fn respond(r: ApiResult<Response>) -> Response {
    r.unwrap_or_else(|e| e.into_response())
}

async fn customer_id(state: &AppState, headers: &HeaderMap) -> Option<String> {
    let r = context::resolve(state, headers, &CUSTOMER).await;
    r.ctx.map(|c| c.actor_id().to_string()).filter(|s| !s.is_empty())
}

/// zod `.strict()` objekt: povinný řetězec + volitelné klíče.
fn validate(b: &Value, required: &str, optional_record: Option<&str>) -> ApiResult<()> {
    let Value::Object(o) = b else {
        return Err(ApiError::Invalid(format!("Invalid request: Expected type: 'object' for field '', got: '{}'", body::js_string(b))));
    };
    let mut issues = Vec::new();
    match o.get(required) {
        None => issues.push(format!("Field '{required}' is required")),
        Some(Value::String(_)) => {}
        Some(x) => issues.push(format!("Expected type: 'string' for field '{required}', got: '{}'", body::js_string(x))),
    }
    if let Some(k) = optional_record {
        if let Some(x) = o.get(k) {
            if !x.is_object() {
                issues.push(format!("Expected type: 'record' for field '{k}', got: '{}'", body::js_string(x)));
            }
        }
    }
    let unknown: Vec<&str> = o.keys().filter(|k| k.as_str() != required && Some(k.as_str()) != optional_record).map(String::as_str).collect();
    if !unknown.is_empty() {
        issues.push(format!("Unrecognized fields: '{}'", unknown.join(", ")));
    }
    if issues.is_empty() {
        Ok(())
    } else {
        issues.truncate(3);
        Err(ApiError::Invalid(format!("Invalid request: {}", issues.join("; "))))
    }
}

/// Odpověď s kolekcí umí Rust jen pro výchozí `fields` (obchod jiné neposílá).
fn default_fields(f: &Option<String>) -> ApiResult<()> {
    if f.as_deref().is_none_or(|x| x.trim().is_empty()) {
        Ok(())
    } else {
        Err(ApiError::Invalid("Parametr `fields` u platební kolekce není podporovaný.".into()))
    }
}

// ── POST /store/payment-collections ─────────────────────────────────────────────

async fn create_collection(State(state): State<Arc<AppState>>, req: Request) -> Response {
    respond(async {
        let r = raw(req).await?;
        default_fields(&r.fields()?)?;
        let b = body::parse(&r.body)?;
        validate(&b, "cart_id", None)?;
        let cart_id = b["cart_id"].as_str().unwrap_or("");
        let pc = match model::payment_collection_id(&state.db, cart_id).await? {
            Some(pc) => pc,
            None => payment::create_collection_for_cart(&state.db, cart_id).await?,
        };
        Ok(Json(json!({ "payment_collection": payment::collection_json(&state.db, &pc).await? })).into_response())
    }
    .await)
}

// ── POST /store/payment-collections/:id/payment-sessions ────────────────────────

async fn create_session(State(state): State<Arc<AppState>>, Path(pc_id): Path<String>, req: Request) -> Response {
    respond(async {
        let r = raw(req).await?;
        default_fields(&r.fields()?)?;
        let b = body::parse(&r.body)?;
        let provider = b.get("provider_id").and_then(Value::as_str).unwrap_or("").to_string();
        let ctx = super::ctx(&state.db);
        let cart_id: Option<String> =
            sqlx::query_scalar("select cart_id from cart_payment_collection where payment_collection_id = $1 and deleted_at is null limit 1")
                .bind(&pc_id)
                .fetch_optional(&state.db)
                .await?;
        // Middlewary projektu v pořadí z `api/middlewares.ts`.
        if let Some(c) = &cart_id {
            if let Some(refusal) = project::delivery_refusal(&state.db, c).await? {
                return Err(ApiError::NotAllowed(refusal));
            }
            match crate::cart::project::sync_packaging(&state.db, &state.http, c).await {
                Ok(_) => {}
                Err(e) => tracing::warn!(cart = %c, error = %e, "[balné] srovnání před platbou selhalo"),
            }
            if !provider.is_empty() {
                project::sync_dobirka_fee(&ctx, c, &provider).await?;
            }
        }
        if let Some(e) = project::zero_guard(&state.db, &pc_id, &provider).await? {
            return Err(e);
        }
        validate(&b, "provider_id", Some("data"))?;
        // Neznámý poskytovatel: `retrieveProvider` v modulu plateb vyhodí obyčejnou chybu → 500.
        if !providers::known(&provider) {
            return Err(ApiError::Other(anyhow::anyhow!(
                "Unable to retrieve the payment provider with id: {provider}
Please make sure that the provider is registered in the container and it is configured correctly in your project configuration file."
            )));
        }
        let customer = customer_id(&state, &r.headers).await;
        payment::create_session(&ctx, &pc_id, &provider, b.get("data"), customer.as_deref()).await?;
        Ok(Json(json!({ "payment_collection": payment::collection_json(&state.db, &pc_id).await? })).into_response())
    }
    .await)
}

// ── GET /store/payment-providers ────────────────────────────────────────────────

async fn list_providers(State(state): State<Arc<AppState>>, req: Request) -> Response {
    respond(async {
        let r = raw(req).await?;
        // `fields` a `order`: poskytovatel má jen `id` a `is_enabled`.
        let (plain, star) = crate::fields::parse_list(r.query("fields").as_deref(), &["id", "is_enabled"]);
        if !star.is_empty() || plain.iter().any(|f| f != "id" && f != "is_enabled") {
            return Err(ApiError::Invalid("U poskytovatelů plateb jde vybrat jen `id` a `is_enabled`.".into()));
        }
        let order_sql = match r.query("order").as_deref() {
            None => "",
            Some("id") => " order by p.id asc",
            Some("-id") => " order by p.id desc",
            Some("is_enabled") => " order by p.is_enabled asc",
            Some("-is_enabled") => " order by p.is_enabled desc",
            Some(_) => return Err(ApiError::Invalid("Řadit poskytovatele plateb jde jen podle `id` nebo `is_enabled`.".into())),
        };
        let Some(region) = r.query("region_id").filter(|x| !x.is_empty()) else {
            return Err(ApiError::Invalid("Invalid request: Field 'region_id' is required".into()));
        };
        let limit: i64 = r.query("limit").and_then(|x| x.parse().ok()).unwrap_or(20);
        let offset: i64 = r.query("offset").and_then(|x| x.parse().ok()).unwrap_or(0);
        let rows: Vec<(String, bool)> = sqlx::query_as(&format!(
            "select p.id, p.is_enabled from region_payment_provider l join payment_provider p on p.id = l.payment_provider_id and p.deleted_at is null
              where l.region_id = $1 and l.deleted_at is null{order_sql} limit $2 offset $3"
        ))
        .bind(&region)
        .bind(limit)
        .bind(offset)
        .fetch_all(&state.db)
        .await?;
        let count: i64 = sqlx::query_scalar("select count(*) from region_payment_provider where region_id = $1 and deleted_at is null")
            .bind(&region)
            .fetch_one(&state.db)
            .await?;
        let list: Vec<Value> = rows
            .into_iter()
            .map(|(id, en)| {
                let mut m = serde_json::Map::new();
                for f in &plain {
                    if f == "id" {
                        m.insert("id".into(), json!(id));
                    } else {
                        m.insert("is_enabled".into(), json!(en));
                    }
                }
                if !m.contains_key("id") {
                    m.insert("id".into(), json!(id));
                }
                Value::Object(m)
            })
            .collect();
        Ok(Json(json!({ "payment_providers": list, "count": count, "offset": offset, "limit": limit })).into_response())
    }
    .await)
}

// ── POST /store/carts/:id/complete ──────────────────────────────────────────────

async fn complete_cart(State(state): State<Arc<AppState>>, Path(cart_id): Path<String>, req: Request) -> Response {
    respond(async {
        let r = raw(req).await?;
        let fields = r.fields()?;
        let plan = crate::store::orders::model::plan(fields.as_deref(), false);
        let Some(plan) = plan else {
            return Err(ApiError::Invalid(format!("Pole v `fields` nejde vybrat: {}", fields.as_deref().unwrap_or(""))));
        };
        // Middlewary projektu: země doručení, balné, úrovně skladu.
        if let Some(refusal) = project::delivery_refusal(&state.db, &cart_id).await? {
            return Err(ApiError::NotAllowed(refusal));
        }
        if let Some(g) = model::load(&state.db, &cart_id).await? {
            if !g.completed() {
                if let Err(e) = crate::cart::project::sync_packaging(&state.db, &state.http, &cart_id).await {
                    tracing::warn!(cart = %cart_id, error = %e, "[balné] srovnání před dokončením selhalo");
                }
            }
        }
        if let Err(e) = project::fill_inventory_levels(&state.db, &cart_id).await {
            tracing::warn!("[sklad] Doplnění úrovní před dokončením košíku selhalo, pouštím dál: {e}");
        }
        let ctx = super::ctx(&state.db);
        match complete::complete(&ctx, &cart_id).await? {
            complete::Done::Order(id) => {
                let row = sqlx::query(r#"select *, status::text as status from "order" where id = $1"#).bind(&id).fetch_one(&state.db).await?;
                let mut out = crate::store::orders::model::build(&state.db, vec![crate::db::row_json(&row)], &plan).await?;
                let mut order = out.pop().unwrap_or(Value::Null);
                // Routa dokončení čte objednávku prostým `query.graph` — bez stavů plateb a
                // expedice, které dopočítává až `getOrderDetailWorkflow` (GET /store/orders/:id).
                if let Some(o) = order.as_object_mut() {
                    let asked = fields.as_deref().unwrap_or("");
                    for k in ["payment_status", "fulfillment_status", "fulfillments", "version"] {
                        if !asked.contains(k) {
                            o.remove(k);
                        }
                    }
                }
                Ok(Json(json!({ "type": "order", "order": order })).into_response())
            }
            complete::Done::Payment { kind, message } => {
                let g = model::load(&state.db, &cart_id).await?.ok_or_else(|| ApiError::NotFound(format!("Cart id not found: {cart_id}")))?;
                let cart = view::render_cart(&state.db, &g, &view::selection(None)).await?;
                Ok(Json(json!({ "type": "cart", "cart": cart, "error": { "message": message, "name": "Error", "type": kind } })).into_response())
            }
        }
    }
    .await)
}

// ── vlastní routy pokladny ──────────────────────────────────────────────────────

/// `POST /store/carts/:id/payment-choice` — doběrečné podle zvolené platby.
async fn payment_choice(State(state): State<Arc<AppState>>, Path(cart_id): Path<String>, req: Request) -> Response {
    respond(async {
        let r = raw(req).await?;
        let b = body::parse(&r.body)?;
        let p = match b.get("provider_id") {
            Some(Value::String(s)) if !s.is_empty() => s.clone(),
            Some(Value::String(_)) => return Err(ApiError::Invalid("Invalid request: String must contain at least 1 character(s)".into())),
            Some(x) => return Err(ApiError::Invalid(format!("Invalid request: Expected type: 'string' for field 'provider_id', got: '{}'", body::js_string(x)))),
            None => return Err(ApiError::Invalid("Invalid request: Field 'provider_id' is required".into())),
        };
        let changed = project::sync_dobirka_fee(&super::ctx(&state.db), &cart_id, &p).await?;
        Ok(Json(json!({ "synced": changed })).into_response())
    }
    .await)
}

/// `POST /store/carts/:id/made-to-order-payment` — záloha zakázky do platební kolekce
/// (`prepareMadeToOrderPaymentWorkflow`, `commission::prepare_payment`).
async fn made_to_order_payment(State(state): State<Arc<AppState>>, Path(cart_id): Path<String>, req: Request) -> Response {
    respond(async {
        let _r = raw(req).await?;
        let out = super::commission::prepare_payment(&super::ctx(&state.db), &cart_id).await?;
        Ok(Json(out).into_response())
    }
    .await)
}

/// `GET/POST /store/carts/:id/production-payment-mode` — záloha / celá / vlastní částka.
async fn production_payment_mode(State(state): State<Arc<AppState>>, Path(cart_id): Path<String>, req: Request) -> Response {
    respond(async {
        let r = raw(req).await?;
        let ctx = super::ctx(&state.db);
        if r.method == Method::GET {
            return Ok(Json(super::commission::payment_mode_summary(&ctx, &cart_id).await?).into_response());
        }
        // PostProductionPaymentModeSchema: { mode: deposit|full|custom, amount?: kladné číslo },
        // u `custom` je částka povinná.
        let b = body::parse(&r.body)?;
        let mut issues = Vec::new();
        let mode = match b.get("mode") {
            Some(Value::String(s)) if ["deposit", "full", "custom"].contains(&s.as_str()) => Some(s.clone()),
            Some(Value::String(s)) => {
                issues.push(format!("Expected: 'deposit, full, custom' for field 'mode', but got: '{s}'"));
                None
            }
            Some(x) => {
                issues.push(format!("Expected type: 'string' for field 'mode', got: '{}'", body::js_string(x)));
                None
            }
            None => {
                issues.push("Field 'mode' is required".into());
                None
            }
        };
        let amount = match b.get("amount") {
            None => None,
            Some(Value::Number(n)) if n.as_f64().is_some_and(|x| x > 0.0) => n.as_f64(),
            Some(Value::Number(_)) => {
                issues.push("Number must be greater than 0".into());
                None
            }
            Some(x) => {
                issues.push(format!("Expected type: 'number' for field 'amount', got: '{}'", body::js_string(x)));
                None
            }
        };
        if !issues.is_empty() {
            return Err(ApiError::Invalid(format!("Invalid request: {}", issues.join("; "))));
        }
        let mode = mode.unwrap_or_default();
        if mode == "custom" && amount.is_none() {
            return Err(ApiError::Invalid("Invalid request: U vlastní částky uveďte, kolik chcete nyní zaplatit.".into()));
        }
        Ok(Json(super::commission::set_payment_mode(&ctx, &cart_id, &mode, amount).await?).into_response())
    }
    .await)
}

/// `GET /store/carts/:id/payment-status` — stav platby po návratu z brány; zaplacenou
/// relaci zaúčtuje (`processPaymentWorkflow`) a košík dokončí.
async fn payment_status(State(state): State<Arc<AppState>>, Path(cart_id): Path<String>, req: Request) -> Response {
    static LAST: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>> =
        std::sync::LazyLock::new(Default::default);
    let _r = match raw(req).await {
        Ok(r) => r,
        Err(e) => return e.into_response(),
    };
    let no_store = |v: Value| ([("cache-control", "no-store")], Json(v)).into_response();
    let order_of = |db: sqlx::PgPool, c: String| async move {
        sqlx::query_scalar::<_, String>("select order_id from order_cart where cart_id = $1 and deleted_at is null limit 1").bind(c).fetch_optional(&db).await
    };
    let exists: bool = sqlx::query_scalar("select exists(select 1 from cart where id = $1 and deleted_at is null)").bind(&cart_id).fetch_one(&state.db).await.unwrap_or(false);
    if !exists {
        return ([("cache-control", "no-store")], (StatusCode::NOT_FOUND, Json(json!({ "state": "unknown" })))).into_response();
    }
    if let Ok(Some(o)) = order_of(state.db.clone(), cart_id.clone()).await {
        return no_store(json!({ "state": "paid", "order_id": o }));
    }
    let pc = model::payment_collection_id(&state.db, &cart_id).await.ok().flatten();
    let sessions = match &pc {
        Some(pc) => payment::sessions(&state.db, pc).await.unwrap_or_default(),
        None => vec![],
    };
    let Some(sess) = sessions.into_iter().find(|x| {
        x.get("provider_id").and_then(Value::as_str).unwrap_or("").contains("comgate") && x.get("status").and_then(Value::as_str) == Some("pending")
    }) else {
        return no_store(json!({ "state": "pending" }));
    };
    {
        let mut last = LAST.lock().unwrap_or_else(|p| p.into_inner());
        if last.get(&cart_id).is_some_and(|t| t.elapsed() < std::time::Duration::from_millis(2000)) {
            return no_store(json!({ "state": "pending" }));
        }
        last.insert(cart_id.clone(), std::time::Instant::now());
        if last.len() > 500 {
            last.clear();
        }
    }
    let ctx = super::ctx(&state.db);
    let data = sess.get("data").cloned().unwrap_or(json!({}));
    let sid = sess.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    match providers::status(&ctx, providers::COMGATE, &data).await {
        Ok((st, details_data)) => {
            if st == "canceled" {
                return no_store(json!({ "state": "canceled" }));
            }
            if st == "captured" {
                // Částka z ověřeného dotazu, ne z relace — a musí s relací sedět.
                let price = details_data.get("price").and_then(Value::as_i64);
                let expected = providers::minor_units(&payment::bn(&sess, "amount"), sess.get("currency_code").and_then(Value::as_str).unwrap_or("")).ok();
                if price.is_some() && price == expected {
                    match webhook::process_captured(&ctx, &sid, Some(payment::bn(&sess, "amount"))).await {
                        Ok(Some(pid)) => {
                            let ctx2 = ctx.clone();
                            tokio::spawn(async move { super::effects::after_payment_captured(&ctx2, &pid).await });
                        }
                        Ok(None) => {}
                        Err(e) => tracing::warn!("[platby] Stav platby košíku {cart_id} se nepodařilo zjistit: {e}"),
                    }
                } else {
                    tracing::error!("[platby] košík {cart_id}: částka u brány nesedí s relací {sid} — nezachycuji");
                }
                return match order_of(state.db.clone(), cart_id.clone()).await {
                    Ok(Some(o)) => no_store(json!({ "state": "paid", "order_id": o })),
                    _ => no_store(json!({ "state": "pending" })),
                };
            }
        }
        Err(e) => tracing::warn!("[platby] Stav platby košíku {cart_id} se nepodařilo zjistit: {e}"),
    }
    no_store(json!({ "state": "pending" }))
}

async fn comgate_hook(state: State<Arc<AppState>>, req: Request) -> Response {
    let b = match axum::body::to_bytes(req.into_body(), 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::PAYLOAD_TOO_LARGE, Json(json!({ "received": false }))).into_response(),
    };
    webhook::comgate(state, b).await
}
