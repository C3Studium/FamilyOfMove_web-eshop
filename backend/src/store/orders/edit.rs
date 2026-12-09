//! Úprava objednávky zákazníkem (`lib/order-edit/core.ts`) — co z ní je v Rustu:
//!
//! | Routa | Rust |
//! |---|---|
//! | `GET /store/orders/:id/guest-edit?token=` / `GET /store/orders/:id/edit` | kontext stránky úpravy (`buildEditContext`): režim podle fáze a expedice, zámky řádků, varianty s cenou a skladem, počty úprav, doručení |
//! | `GET /store/orders/:id/guest-edit/catalog` | mini obchod (`buildEditCatalog`): co jde přidat / čím nahradit řádek |
//! | `POST …/guest-edit`, `POST …/edit` | celá brána (`runCustomerEdit`), náhled i uložení: počty, odebrání, **přidání a výměna** (nové řádky `order_line_item` + balné k nim, `edit_add.rs`), **přepočet poštovného** (`SHIPPING_REMOVE` + nová doprava `SHIPPING_ADD`), **sleva z kódu na finální objednávku** (`carry_over_promotions`, po každém kroku `ITEM_ADJUSTMENTS_REPLACE`), zabalená objednávka jen výměna ve stejné ceně. Uložení: karta s doplatkem → kolekce + relace ComGate, potvrdí ji zaplacení (`on_edit_paid` z `payment.captured`); jinak potvrzení (`order_engine::edit`), u dobírky a odběru znovu platba „při převzetí“. Pojistka „sleva by zmizela z nedotčeného řádku“ → Medusa |
//! | `DELETE …/guest-edit`, `DELETE …/edit` | zrušení rozpracované úpravy (změna, nezaplacená kolekce doplatku; doprava úpravy zůstává jako v Meduse) |

use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Request, State},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use super::{access::verify_order_token, custom::optional_customer};
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    provoz::customer_email::to_number as tn,
    store::catalog::query_pairs,
    AppState,
};

type Obj = Map<String, Value>;

const EDIT_LIMIT: i64 = 3;
const CUSTOMER_EDIT: &str = "Úprava zákazníkem";
const DRY_RUN_NOTE: &str = "náhled — zahodí se";
const BAD_LINK: &str = "Odkaz je neplatný nebo vypršel. Otevřete prosím ten z posledního e-mailu, nebo se nám ozvěte.";

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn num(v: f64) -> Value {
    crate::db::num_json(v)
}

fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).and_then(Value::as_str)
}

fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(x)) => !x.is_empty(),
        _ => true,
    }
}

fn not_allowed(m: &str) -> ApiError {
    ApiError::NotAllowed(m.into())
}

/// `lineQuantityOf`.
fn line_qty(item: &Value) -> f64 {
    for c in [item.get("quantity"), item.get("raw_quantity"), item.get("detail").and_then(|d| d.get("quantity")), item.get("detail").and_then(|d| d.get("raw_quantity"))] {
        let x = tn(c);
        if x > 0.0 {
            return x;
        }
    }
    0.0
}

fn is_service(item: &Value, marker: &str) -> bool {
    truthy(item.get("metadata").and_then(|m| m.get(marker))) && item.get("variant_id").is_none_or(Value::is_null) && item.get("product_id").is_none_or(Value::is_null)
}

// ── objednávka ──────────────────────────────────────────────────────────────────

/// `loadEditOrder` (`EDIT_ORDER_FIELDS`).
async fn load_order(pool: &PgPool, id: &str) -> ApiResult<Option<Value>> {
    let fields = [
        "id", "display_id", "status", "customer_id", "email", "currency_code", "region_id", "sales_channel_id", "metadata", "total", "item_total",
        "shipping_total", "items.*", "items.tax_lines.*", "items.adjustments.*", "items.product.id", "items.product.handle", "items.product.metadata",
        "shipping_address.*", "shipping_methods.*", "payment_collections.id", "payment_collections.status", "payment_collections.amount",
        "payment_collections.captured_amount", "payment_collections.metadata", "payment_collections.payments.provider_id",
        "payment_collections.payments.captured_at", "payment_collections.payments.canceled_at", "payment_collections.payments.amount",
        "fulfillments.id", "fulfillments.canceled_at",
    ];
    let o = crate::checkout::graph::order(pool, id, &fields).await.map_err(ApiError::Other)?;
    Ok(o.map(Value::Object))
}

fn payment_kind(order: &Value) -> &'static str {
    let providers: Vec<String> = order
        .get("payment_collections")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .flat_map(|c| c.get("payments").and_then(Value::as_array).cloned().unwrap_or_default())
        .filter(|p| p.get("canceled_at").is_none_or(Value::is_null))
        .map(|p| s(&p, "provider_id").unwrap_or("").to_string())
        .collect();
    if providers.iter().any(|p| p.contains("dobirka")) {
        "dobirka"
    } else if providers.iter().any(|p| p.contains("pickup")) {
        "pickup"
    } else {
        "card"
    }
}

/// `editabilityMode`.
pub(super) async fn mode_of(pool: &PgPool, order: &Value) -> ApiResult<(&'static str, Option<&'static str>)> {
    let shipped = order.get("fulfillments").and_then(Value::as_array).is_some_and(|f| f.iter().any(|f| f.get("canceled_at").is_none_or(Value::is_null)));
    if shipped {
        return Ok(("none", Some("Část objednávky je už vypravená — úpravy vyřešíme po telefonu.")));
    }
    let stage: Option<String> = sqlx::query_scalar("select stage from merchant_order_state where order_id = $1 and deleted_at is null order by created_at limit 1")
        .bind(s(order, "id"))
        .fetch_optional(pool)
        .await?;
    Ok(match stage.as_deref().unwrap_or("received") {
        "received" | "working" => ("full", None),
        "shipping" => ("swap_only", None),
        _ => ("none", Some("Objednávka už se chystá na cestu — úpravy vyřešíme po telefonu.")),
    })
}

struct Counts {
    confirmed: i64,
    pending: Option<String>,
    stale_dry_run: bool,
    foreign: bool,
}

/// `editCounts`.
async fn counts(pool: &PgPool, order_id: &str) -> ApiResult<Counts> {
    let rows = sqlx::query("select id, status::text as status, description, internal_note from order_change where order_id = $1 and deleted_at is null order by ctid")
        .bind(order_id)
        .fetch_all(pool)
        .await?;
    let mut c = Counts { confirmed: 0, pending: None, stale_dry_run: false, foreign: false };
    for r in rows {
        let status: String = r.get("status");
        let customer = r.get::<Option<String>, _>("description").as_deref() == Some(CUSTOMER_EDIT);
        let dry = customer && r.get::<Option<String>, _>("internal_note").as_deref() == Some(DRY_RUN_NOTE);
        let active = status == "pending" || status == "requested";
        if status == "confirmed" && customer && !dry {
            c.confirmed += 1;
        }
        if active && customer && !dry && c.pending.is_none() {
            c.pending = Some(r.get("id"));
        }
        if active && dry {
            c.stale_dry_run = true;
        }
        if active && !customer {
            c.foreign = true;
        }
    }
    Ok(c)
}

/// Výrobky se zapnutým výrobním profilem (= zakázka).
async fn production_products(pool: &PgPool, ids: &[String]) -> ApiResult<Vec<String>> {
    Ok(sqlx::query_scalar("select product_id from product_production_profile where product_id = any($1) and enabled and deleted_at is null")
        .bind(ids)
        .fetch_all(pool)
        .await
        .unwrap_or_default())
}

#[derive(Clone, Debug)]
struct VariantInfo {
    id: String,
    product_id: String,
    title: Option<String>,
    managed: bool,
    backorder: bool,
    price: Option<f64>,
    product_metadata: Value,
}

/// `loadVariants` — varianty s cenou pro region a měnu objednávky.
async fn load_variants(pool: &PgPool, order: &Value, product_ids: Option<&[String]>, ids: Option<&[String]>) -> ApiResult<Vec<VariantInfo>> {
    let (filter, bind): (&str, Vec<String>) = match (product_ids, ids) {
        (Some(p), _) if !p.is_empty() => ("v.product_id = any($1)", p.to_vec()),
        (_, Some(i)) if !i.is_empty() => ("v.id = any($1)", i.to_vec()),
        _ => return Ok(vec![]),
    };
    let rows = sqlx::query(&format!(
        "select v.id, v.title, v.product_id, v.manage_inventory, v.allow_backorder, p.metadata as product_metadata,
                (select l.price_set_id from product_variant_price_set l where l.variant_id = v.id and l.deleted_at is null limit 1) as price_set_id
           from product_variant v left join product p on p.id = v.product_id and p.deleted_at is null
          where {filter} and v.deleted_at is null order by v.ctid"
    ))
    .bind(&bind)
    .fetch_all(pool)
    .await?;
    let currency = s(order, "currency_code").unwrap_or("czk").to_lowercase();
    let sets: Vec<String> = rows.iter().filter_map(|r| r.get::<Option<String>, _>("price_set_id")).collect();
    let calc = crate::store::pricing::calculate(pool, &sets, s(order, "region_id"), &currency).await?;
    let mut out = Vec::new();
    for r in rows {
        let set: Option<String> = r.get("price_set_id");
        let calculated = set.as_ref().and_then(|k| calc.get(k)).map(|c| tn(c.get("calculated_amount"))).unwrap_or(0.0);
        let raw = match &set {
            Some(k) => sqlx::query_scalar::<_, Option<f64>>(
                "select amount::float8 from price where price_set_id = $1 and lower(currency_code) = $2 and deleted_at is null order by ctid limit 1",
            )
            .bind(k)
            .bind(&currency)
            .fetch_optional(pool)
            .await?
            .flatten()
            .unwrap_or(0.0),
            None => 0.0,
        };
        out.push(VariantInfo {
            id: r.get("id"),
            product_id: r.get("product_id"),
            title: r.get("title"),
            managed: r.get::<Option<bool>, _>("manage_inventory") != Some(false),
            backorder: r.get::<Option<bool>, _>("allow_backorder").unwrap_or(false),
            price: if calculated > 0.0 { Some(calculated) } else if raw > 0.0 { Some(raw) } else { None },
            product_metadata: r.get::<Option<Value>, _>("product_metadata").unwrap_or(Value::Null),
        });
    }
    Ok(out)
}

/// `availabilityOf` — kolik kusů jde prodat (`None` = neomezeně).
async fn availability(pool: &PgPool, order: &Value, variants: &[(String, bool, bool)]) -> HashMap<String, Option<i64>> {
    let mut out = HashMap::new();
    let tracked: Vec<String> = variants.iter().filter(|(_, m, b)| *m && !*b).map(|(id, _, _)| id.clone()).collect();
    for (id, m, b) in variants {
        if !*m || *b {
            out.insert(id.clone(), None);
        }
    }
    if tracked.is_empty() {
        return out;
    }
    let channel = s(order, "sales_channel_id").unwrap_or("").to_string();
    match crate::store::inventory::for_channel(pool, &tracked, &channel).await {
        Ok(map) => {
            for id in tracked {
                let a = map.get(&id).cloned().flatten().unwrap_or(0).max(0);
                out.insert(id, Some(a));
            }
        }
        Err(_) => {
            for id in tracked {
                out.insert(id, Some(0));
            }
        }
    }
    out
}

const LOCK_MTO: &str = "Zakázka — změny domluvíme v konverzaci k zakázce nebo po telefonu.";
const LOCK_BUNDLE: &str = "Balíček se upravuje jen celý — napište nám, domluvíme se.";
const LOCK_CLEARANCE: &str = "Poškozený kus je jen jeden — vyměnit ani přidat ho nejde.";

fn lock_reason(lock: &str) -> &'static str {
    match lock {
        "made_to_order" => LOCK_MTO,
        "bundle" => LOCK_BUNDLE,
        _ => LOCK_CLEARANCE,
    }
}

/// `lineLockFor`.
fn line_lock(item: &Value, production: bool) -> Option<&'static str> {
    if truthy(item.get("metadata").and_then(|m| m.get("made_to_order"))) || production {
        return Some("made_to_order");
    }
    let meta = item.get("product").and_then(|p| p.get("metadata")).cloned().unwrap_or(Value::Null);
    if truthy(meta.get("is_bundle")) {
        return Some("bundle");
    }
    if meta.get("clearance") == Some(&Value::Bool(true)) {
        return Some("clearance");
    }
    None
}

/// `addTargetProblem`.
fn add_target_problem(meta: &Value, production: bool, payment: &str) -> Option<&'static str> {
    if production {
        return Some("Zakázková výroba se do objednávky nepřidává — vytvořte prosím novou objednávku, ať se domluvíme na zadání.");
    }
    if truthy(meta.get("is_bundle")) {
        return Some("Balíček se do úpravy nepřidává — objednejte ho prosím zvlášť.");
    }
    if meta.get("clearance") == Some(&Value::Bool(true)) {
        return Some("Poškozený kus se do úpravy nepřidává — objednejte ho prosím zvlášť.");
    }
    if payment == "dobirka" && meta.get("cod_allowed") == Some(&Value::Bool(false)) {
        return Some("Tenhle výrobek nejde poslat na dobírku — objednejte ho prosím zvlášť.");
    }
    None
}

struct Line {
    item: Value,
    lock: Option<&'static str>,
    quantity: f64,
    siblings: Vec<VariantInfo>,
    max_quantity: f64,
}

/// `describeLines`.
async fn describe_lines(pool: &PgPool, order: &Value) -> ApiResult<(Vec<Line>, HashMap<String, Option<i64>>)> {
    let items: Vec<Value> = order
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !is_service(i, "dobirka_fee") && !is_service(i, "packaging_fee"))
        .collect();
    let mut pids: Vec<String> = Vec::new();
    for i in &items {
        if let Some(p) = s(i, "product_id") {
            if !pids.iter().any(|x| x == p) {
                pids.push(p.to_string());
            }
        }
    }
    let profiles = production_products(pool, &pids).await?;
    let variants = load_variants(pool, order, Some(&pids), None).await?;
    let avail = availability(pool, order, &variants.iter().map(|v| (v.id.clone(), v.managed, v.backorder)).collect::<Vec<_>>()).await;
    let mut out = Vec::new();
    for item in items {
        let pid = s(&item, "product_id").unwrap_or("").to_string();
        let lock = line_lock(&item, profiles.contains(&pid));
        let siblings: Vec<VariantInfo> = variants.iter().filter(|v| v.product_id == pid).cloned().collect();
        let quantity = line_qty(&item);
        let own = s(&item, "variant_id").and_then(|v| avail.get(v)).cloned().flatten();
        let max_quantity = match own {
            None => 99.0,
            Some(a) => (quantity + a as f64).min(99.0),
        };
        out.push(Line { item, lock, quantity, siblings, max_quantity });
    }
    Ok((out, avail))
}

fn delivery_context(order: &Value, pickup: bool) -> Value {
    let methods = order.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    let fold = |x: &str| crate::admin::write::events::ascii_handle(x);
    let balikovna = methods.iter().any(|m| {
        let id = m.get("data").and_then(|d| d.get("id")).map(crate::body::js_string).unwrap_or_default();
        if id == "balikovna" {
            return true;
        }
        if id == "balikovna-address" {
            return false;
        }
        let name = fold(s(m, "name").unwrap_or(""));
        name.contains("balikovna") && !name.contains("adres")
    });
    let method = if balikovna {
        "balikovna"
    } else if pickup {
        "pickup"
    } else if !methods.is_empty() {
        "home"
    } else {
        "other"
    };
    let st = |v: Option<&Value>| match v {
        Some(Value::String(x)) => x.clone(),
        None | Some(Value::Null) => String::new(),
        Some(other) => crate::body::js_string(other),
    };
    let sa = order.get("shipping_address").filter(|a| a.is_object());
    let shipping_address = sa.map(|a| {
        let cc = st(a.get("country_code"));
        json!({
            "first_name": st(a.get("first_name")), "last_name": st(a.get("last_name")), "address_1": st(a.get("address_1")),
            "address_2": st(a.get("address_2")), "city": st(a.get("city")), "postal_code": st(a.get("postal_code")),
            "country_code": if cc.is_empty() { "cz".to_string() } else { cc }, "phone": st(a.get("phone")),
        })
    });
    let meta = order.get("metadata").cloned().unwrap_or(Value::Null);
    let point_name = st(meta.get("balikovna_point_name"));
    let pickup_point = if balikovna && !point_name.is_empty() {
        json!({ "id": st(meta.get("balikovna_point_id")), "zip": st(meta.get("balikovna_point_zip")), "name": point_name, "address": st(meta.get("balikovna_point_address")) })
    } else {
        Value::Null
    };
    json!({ "method": method, "shipping_address": shipping_address, "pickup_point": pickup_point })
}

/// `buildEditContext`.
async fn context(pool: &PgPool, order: &Value) -> ApiResult<Obj> {
    let (mode, gate_reason) = mode_of(pool, order).await?;
    let c = counts(pool, s(order, "id").unwrap_or("")).await?;
    let (lines, avail) = describe_lines(pool, order).await?;
    let all_commission = !lines.is_empty() && lines.iter().all(|l| l.lock == Some("made_to_order"));
    let limit_reached = c.confirmed >= EDIT_LIMIT;
    let editable = mode != "none" && !limit_reached;
    let items_editable = editable && !all_commission;
    let reason: Value = if mode == "none" {
        json!(gate_reason)
    } else if limit_reached {
        json!(format!("Objednávku jste už upravili {EDIT_LIMIT}× — další změny prosím domluvíme spolu."))
    } else if all_commission {
        json!("Zakázku upravujeme spolu v konverzaci k zakázce — tady jde změnit jen doručení.")
    } else {
        Value::Null
    };
    let pickup = crate::admin::write::merchant_orders::is_pickup(pool, s(order, "id").unwrap_or("")).await.unwrap_or(false);
    let items: Vec<Value> = lines
        .iter()
        .map(|l| {
            let it = &l.item;
            let unit = round2(tn(it.get("unit_price")));
            let total = tn(it.get("total"));
            let variants: Vec<Value> = l
                .siblings
                .iter()
                .map(|v| {
                    let free = avail.get(&v.id).cloned().flatten();
                    let available = Some(v.id.as_str()) == s(it, "variant_id") || free.is_none() || free.is_some_and(|f| f as f64 >= l.quantity);
                    json!({ "id": v.id, "title": v.title, "price_czk": v.price.map(num), "available": available })
                })
                .collect();
            json!({
                "id": it.get("id"), "title": it.get("title"), "product_title": it.get("product_title").cloned().unwrap_or(Value::Null),
                "variant_title": it.get("variant_title").cloned().unwrap_or(Value::Null), "thumbnail": it.get("thumbnail").cloned().unwrap_or(Value::Null),
                "product_id": it.get("product_id").cloned().unwrap_or(Value::Null),
                "product_handle": it.get("product").and_then(|p| p.get("handle")).filter(|v| !v.is_null()).cloned().or_else(|| it.get("product_handle").filter(|v| !v.is_null()).cloned()).unwrap_or(Value::Null),
                "variant_id": it.get("variant_id").cloned().unwrap_or(Value::Null),
                "quantity": num(l.quantity), "unit_price": num(unit),
                "total": num(round2(if total != 0.0 { total } else { tn(it.get("unit_price")) * l.quantity })),
                "lock": l.lock, "lock_reason": l.lock.map(lock_reason), "is_made_to_order": l.lock == Some("made_to_order"),
                "max_quantity": num(l.max_quantity), "variants": variants,
            })
        })
        .collect();
    let mut m = Obj::new();
    m.insert("editable".into(), json!(editable));
    m.insert("mode".into(), json!(mode));
    m.insert("swap_only".into(), json!(mode == "swap_only"));
    m.insert("reason".into(), reason);
    m.insert("items_editable".into(), json!(items_editable));
    m.insert("can_add".into(), json!(items_editable && mode == "full"));
    m.insert("payment".into(), json!(payment_kind(order)));
    m.insert("currency_code".into(), order.get("currency_code").cloned().unwrap_or(Value::Null));
    m.insert(
        "order".into(),
        json!({
            "id": order.get("id"), "display_id": num(tn(order.get("display_id"))),
            "item_total": num(round2(tn(order.get("item_total")))), "shipping_total": num(round2(tn(order.get("shipping_total")))), "total": num(round2(tn(order.get("total")))),
        }),
    );
    m.insert("delivery".into(), delivery_context(order, pickup));
    m.insert("items".into(), Value::Array(items));
    m.insert("pending_change".into(), c.pending.map(|id| json!({ "id": id, "awaiting_payment": true })).unwrap_or(Value::Null));
    m.insert("edits".into(), json!({ "confirmed": c.confirmed, "limit": EDIT_LIMIT, "remaining": (EDIT_LIMIT - c.confirmed).max(0) }));
    Ok(m)
}

// ── přístup ─────────────────────────────────────────────────────────────────────

enum Who {
    Guest,
    Customer,
}

fn token_from(raw: &[(String, String)], body: Option<&Obj>) -> Option<String> {
    if let Some(b) = body {
        return b.get("token").and_then(Value::as_str).map(str::to_string);
    }
    let all: Vec<&String> = raw.iter().filter(|(k, _)| k == "token").map(|(_, v)| v).collect();
    match all.as_slice() {
        [one] => Some((*one).clone()),
        _ => None,
    }
}

/// `loadOrderByToken` / `loadOwnOrder`. `Ok(None)` = Rust neumí (cizí session → Medusa).
async fn load_access(state: &AppState, who: &Who, id: &str, raw: &[(String, String)], body: Option<&Obj>, headers: &axum::http::HeaderMap) -> ApiResult<Value> {
    match who {
        Who::Guest => {
            if !verify_order_token(&state.cfg, id, token_from(raw, body).as_deref()) {
                return Err(ApiError::Unauthorized(BAD_LINK.into()));
            }
            match load_order(&state.db, id).await? {
                Some(o) => Ok(o),
                None => Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())),
            }
        }
        Who::Customer => {
            let customer = optional_customer(state, headers).await.ok().flatten();
            let Some(customer) = customer else { return Err(ApiError::Unauthorized("Přihlaste se prosím.".into())) };
            match load_order(&state.db, id).await? {
                Some(o) if s(&o, "customer_id") == Some(customer.as_str()) => Ok(o),
                _ => Err(ApiError::NotFound("Objednávka nebyla nalezena.".into())),
            }
        }
    }
}

pub async fn guest_edit(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    handle(state, Who::Guest, id, req).await
}

pub async fn customer_edit(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    handle(state, Who::Customer, id, req).await
}

async fn handle(state: Arc<AppState>, who: Who, id: String, req: Request) -> Response {
    let method = req.method().clone();
    let raw = query_pairs(&req);
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 16 * 1024 * 1024).await.unwrap_or_default();
    let headers = parts.headers.clone();
    let body_json: Option<Obj> = if method == Method::POST { serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v.as_object().cloned()).or(Some(Obj::new())) } else { None };
    // Zápisy (POST, DELETE) bez `ENGINE_WRITE` zastaví už `proxy::require_writes` v routeru.
    let r: ApiResult<Value> = async {
        // Tělo se ověří dřív než přístup (`EditBodySchema` je první řádek handleru).
        if let Some(b) = &body_json {
            if parse_actions(b).is_none() {
                return Err(ApiError::Invalid("Neplatný požadavek na úpravu.".into()));
            }
        }
        let order = load_access(&state, &who, &id, &raw, body_json.as_ref(), &headers).await?;
        match method {
            Method::GET => {
                let mut ctx = context(&state.db, &order).await?;
                if matches!(who, Who::Customer) {
                    ctx.insert("access_token".into(), json!(crate::store::orders::access::sign_order_token(&state.cfg, &id)));
                }
                Ok(Value::Object(ctx))
            }
            Method::DELETE => {
                // Bez rozpracované úpravy není co rušit (Medusa jen spolkne chybu workflow).
                let active: bool = sqlx::query_scalar("select exists(select 1 from order_change where order_id = $1 and status::text in ('pending','requested') and deleted_at is null)")
                    .bind(&id)
                    .fetch_one(&state.db)
                    .await?;
                if active {
                    cancel_customer_edit(&state, &id).await?;
                }
                Ok(json!({ "cancelled": true }))
            }
            Method::POST => {
                let body = body_json.clone().unwrap_or_default();
                gate(&state, &order, &body).await?;
                // Zbytek po spadlém náhledu by blokoval každou další úpravu — uklidit
                // (`cancelBeginOrderEditWorkflow`, chyba se spolkne). Čekající doplatek a cizí
                // změnu odmítla už `gate`.
                let active: bool = sqlx::query_scalar("select exists(select 1 from order_change where order_id = $1 and status::text in ('pending','requested') and deleted_at is null)")
                    .bind(&id)
                    .fetch_one(&state.db)
                    .await?;
                if active {
                    if let Err(e) = cancel_customer_edit(&state, &id).await {
                        tracing::warn!(order_id = %id, error = %e, "úklid spadlého náhledu úpravy selhal");
                    }
                }
                let by = match who {
                    Who::Customer => optional_customer(&state, &headers).await.ok().flatten(),
                    Who::Guest => None,
                }
                .or_else(|| s(&order, "customer_id").map(str::to_string));
                let out = if body.get("dry_run") == Some(&Value::Bool(true)) {
                    preview(&state, &order, &body, by).await?
                } else {
                    save(&state, &order, &body, by).await?
                };
                out.ok_or_else(|| ApiError::Other(anyhow::anyhow!("úprava objednávky: nečekaný stav změny")))
            }
            _ => Err(ApiError::NotAllowed(format!("Route {method} not allowed"))),
        }
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── POST: brána `runCustomerEdit` před prvním zápisem ───────────────────────────

#[derive(Debug)]
enum Act {
    Swap { item: String, variant: String },
    Remove { item: String },
    Set { item: String, quantity: i64 },
    Add { variant: String, quantity: i64 },
}

/// `EditBodySchema` — `None` = neplatné tělo.
fn parse_actions(body: &Obj) -> Option<Vec<Act>> {
    if body.get("dry_run").is_some_and(|v| !v.is_boolean()) {
        return None;
    }
    let arr = body.get("actions")?.as_array()?;
    if arr.is_empty() || arr.len() > 30 {
        return None;
    }
    let int = |v: Option<&Value>, max: i64| -> Option<i64> {
        let n = v?.as_f64()?;
        (n.fract() == 0.0 && n >= 1.0 && n <= max as f64).then_some(n as i64)
    };
    let str_ = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_string);
    arr.iter()
        .map(|a| {
            let a = a.as_object()?;
            Some(match a.get("type")?.as_str()? {
                "swap" => Act::Swap { item: str_(a.get("item_id"))?, variant: str_(a.get("variant_id"))? },
                "remove" => Act::Remove { item: str_(a.get("item_id"))? },
                "set_quantity" => Act::Set { item: str_(a.get("item_id"))?, quantity: int(a.get("quantity"), 99)? },
                "add" => Act::Add { variant: str_(a.get("variant_id"))?, quantity: int(a.get("quantity"), 20)? },
                _ => return None,
            })
        })
        .collect()
}

/// Kontroly `runCustomerEdit` do prvního zápisu. `Ok(())` = vše prošlo → úpravu provede Medusa.
async fn gate(state: &AppState, order: &Value, body: &Obj) -> ApiResult<()> {
    let Some(actions) = parse_actions(body) else { return Err(ApiError::Invalid("Neplatný požadavek na úpravu.".into())) };
    let pool = &state.db;
    let (mode, gate_reason) = mode_of(pool, order).await?;
    let c = counts(pool, s(order, "id").unwrap_or("")).await?;
    if mode == "none" {
        return Err(not_allowed(gate_reason.unwrap_or("Objednávku teď upravit nejde.")));
    }
    if c.pending.is_some() {
        return Err(not_allowed("Máte rozpracovanou úpravu, která čeká na zaplacení rozdílu. Dokončete ji, nebo ji zrušte."));
    }
    if c.foreign {
        return Err(not_allowed("Objednávku právě upravujeme u nás — zkuste to prosím za chvíli."));
    }
    if c.stale_dry_run {
        // Úklid zbytku po spadlém náhledu je zápis — celé to udělá Medusa.
        return Ok(());
    }
    let payment = payment_kind(order);
    let (lines, _) = describe_lines(pool, order).await?;
    if !lines.is_empty() && lines.iter().all(|l| l.lock == Some("made_to_order")) {
        return Err(not_allowed("Zakázku upravujeme spolu v konverzaci k zakázce — tady jde změnit jen doručení."));
    }
    // validateEditActions
    if c.confirmed >= EDIT_LIMIT {
        return Err(not_allowed(&format!("Objednávku jste už upravili {EDIT_LIMIT}× — další změny prosím domluvíme spolu.")));
    }
    if mode == "swap_only" && actions.iter().any(|a| !matches!(a, Act::Swap { .. })) {
        return Err(not_allowed("Objednávka je připravená k odeslání — vyměnit jde už jen za výrobek nebo provedení ve stejné ceně."));
    }
    let line_of = |id: &str| lines.iter().find(|l| s(&l.item, "id") == Some(id));
    let mut touched: Vec<String> = Vec::new();
    for a in &actions {
        let (item, swap_variant) = match a {
            Act::Add { .. } => continue,
            Act::Swap { item, variant } => (item, Some(variant)),
            Act::Remove { item } | Act::Set { item, .. } => (item, None),
        };
        let Some(line) = line_of(item) else { return Err(not_allowed("Položka v objednávce není.")) };
        if touched.contains(item) {
            return Err(not_allowed("U jedné položky jde najednou jen jedna změna."));
        }
        touched.push(item.clone());
        if let Some(lock) = line.lock {
            return Err(not_allowed(lock_reason(lock)));
        }
        if let Some(v) = swap_variant {
            if Some(v.as_str()) == s(&line.item, "variant_id") {
                return Err(not_allowed("Tohle je stejné provedení — není co měnit."));
            }
        }
    }
    let removed: Vec<&String> = actions.iter().filter_map(|a| if let Act::Remove { item } = a { Some(item) } else { None }).collect();
    let kept = lines.iter().filter(|l| !removed.iter().any(|r| Some(r.as_str()) == s(&l.item, "id")) && l.quantity > 0.0).count();
    let added = actions.iter().filter(|a| matches!(a, Act::Add { .. })).count();
    if kept + added < 1 {
        return Err(not_allowed("Objednávka nemůže zůstat prázdná — tohle je úprava, ne zrušení. Zrušit ji můžete přes Reklamace a zrušení."));
    }
    // Cíle přidání a výměny za jiný výrobek.
    let mut targets: Vec<String> = Vec::new();
    for a in &actions {
        let t = match a {
            Act::Add { variant, .. } => Some(variant),
            Act::Swap { item, variant } => line_of(item).filter(|l| !l.siblings.iter().any(|v| &v.id == variant)).map(|_| variant),
            _ => None,
        };
        if let Some(t) = t {
            if !targets.contains(t) {
                targets.push(t.clone());
            }
        }
    }
    let add_variants = load_variants(pool, order, None, Some(&targets)).await?;
    if add_variants.len() != targets.len() {
        return Err(not_allowed("Vybraný výrobek už v obchodě není."));
    }
    let pids: Vec<String> = add_variants.iter().map(|v| v.product_id.clone()).collect();
    let profiles = production_products(pool, &pids).await?;
    for v in &add_variants {
        if let Some(p) = add_target_problem(&v.product_metadata, profiles.contains(&v.product_id), payment) {
            return Err(not_allowed(p));
        }
    }
    // Sklad.
    let mut wanted: Vec<(String, f64)> = Vec::new();
    let mut want = |v: &str, q: f64| match wanted.iter_mut().find(|(x, _)| x == v) {
        Some((_, n)) => *n += q,
        None => wanted.push((v.to_string(), q)),
    };
    for a in &actions {
        match a {
            Act::Add { variant, quantity } => want(variant, *quantity as f64),
            Act::Set { item, quantity } => {
                if let Some(l) = line_of(item) {
                    let extra = *quantity as f64 - l.quantity;
                    if let (Some(v), true) = (s(&l.item, "variant_id"), extra > 0.0) {
                        want(v, extra);
                    }
                }
            }
            Act::Swap { item, variant } => {
                if let Some(l) = line_of(item) {
                    if Some(variant.as_str()) != s(&l.item, "variant_id") {
                        want(variant, l.quantity);
                    }
                }
            }
            Act::Remove { .. } => {}
        }
    }
    let mut stock_variants: Vec<(String, bool, bool)> = add_variants.iter().map(|v| (v.id.clone(), v.managed, v.backorder)).collect();
    for l in &lines {
        for v in &l.siblings {
            if wanted.iter().any(|(x, _)| x == &v.id) {
                stock_variants.push((v.id.clone(), v.managed, v.backorder));
            }
        }
    }
    let stock = availability(pool, order, &stock_variants).await;
    for (v, q) in &wanted {
        if let Some(Some(free)) = stock.get(v) {
            if *q > *free as f64 {
                return Err(not_allowed(&if *free <= 0 {
                    "Tahle varianta je vyprodaná — vyberte prosím jinou.".to_string()
                } else {
                    format!("Skladem zbývá jen {free} ks — snižte prosím počet.")
                }));
            }
        }
    }
    let _ = StatusCode::OK;
    Ok(())
}

// ── GET mini obchod ─────────────────────────────────────────────────────────────

pub async fn catalog(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let headers = req.headers().clone();
    let r: ApiResult<Value> = async {
        let order = load_access(&state, &Who::Guest, &id, &raw, None, &headers).await?;
        let swap = crate::store::orders::access::single_param(&raw, "swap").filter(|x| !x.is_empty()).map(str::to_string);
        build_catalog(&state.db, &order, swap.as_deref()).await
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `buildEditCatalog`.
async fn build_catalog(pool: &PgPool, order: &Value, swap: Option<&str>) -> ApiResult<Value> {
    let ctx = context(pool, order).await?;
    let purpose = if swap.is_some() { "swap" } else { "add" };
    let items = ctx.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let swap_item = swap.and_then(|sid| items.iter().find(|i| s(i, "id") == Some(sid))).cloned();
    let mode = ctx.get("mode").and_then(Value::as_str).unwrap_or("none").to_string();
    let same_only = purpose == "swap" && mode == "swap_only";
    let payment = ctx.get("payment").and_then(Value::as_str).unwrap_or("card").to_string();
    let mut base = Obj::new();
    base.insert("payment".into(), json!(payment));
    base.insert("purpose".into(), json!(purpose));
    base.insert("same_price_only".into(), json!(same_only));
    base.insert(
        "item".into(),
        swap_item.as_ref().map(|i| json!({ "id": i["id"], "title": i["title"], "quantity": i["quantity"], "unit_price": i["unit_price"] })).unwrap_or(Value::Null),
    );
    let closed = |reason: Value| {
        let mut m = base.clone();
        m.insert("can_add".into(), json!(false));
        m.insert("reason".into(), reason);
        m.insert("allowed".into(), json!({}));
        Value::Object(m)
    };
    let ctx_reason = ctx.get("reason").cloned().filter(|v| !v.is_null());
    if purpose == "add" && ctx.get("can_add") != Some(&Value::Bool(true)) {
        return Ok(closed(ctx_reason.unwrap_or(json!("Přidávat jde jen do doby, než objednávku začneme balit."))));
    }
    if purpose == "swap" {
        let Some(si) = &swap_item else { return Ok(closed(json!("Položka v objednávce není."))) };
        if ctx.get("editable") != Some(&Value::Bool(true)) || ctx.get("items_editable") != Some(&Value::Bool(true)) || mode == "none" {
            return Ok(closed(ctx_reason.unwrap_or(json!("Objednávku už upravit nejde."))));
        }
        if !si.get("lock").is_none_or(Value::is_null) {
            return Ok(closed(si.get("lock_reason").cloned().filter(|v| !v.is_null()).unwrap_or(json!("Tuhle položku vyměnit nejde."))));
        }
    }
    let channel = s(order, "sales_channel_id").map(str::to_string);
    let products = sqlx::query(
        "select p.id, p.metadata from product p where p.status = 'published' and p.deleted_at is null
            and ($1::text is null or exists(select 1 from product_sales_channel psc where psc.product_id = p.id and psc.sales_channel_id = $1 and psc.deleted_at is null))
          order by p.ctid",
    )
    .bind(&channel)
    .fetch_all(pool)
    .await?;
    let pids: Vec<String> = products.iter().map(|r| r.get::<String, _>("id")).collect();
    let profiles = production_products(pool, &pids).await?;
    let eligible: Vec<(String, Value)> = products
        .iter()
        .map(|r| (r.get::<String, _>("id"), r.get::<Option<Value>, _>("metadata").unwrap_or(Value::Null)))
        .filter(|(id, meta)| add_target_problem(meta, profiles.contains(id), &payment).is_none())
        .collect();
    let eligible_ids: Vec<String> = eligible.iter().map(|(id, _)| id.clone()).collect();
    let variants: Vec<VariantInfo> = if same_only {
        load_variants(pool, order, Some(&eligible_ids), None).await?
    } else {
        let rows = sqlx::query("select id, product_id, manage_inventory, allow_backorder from product_variant where product_id = any($1) and deleted_at is null order by ctid")
            .bind(&eligible_ids)
            .fetch_all(pool)
            .await?;
        let mut by_product: HashMap<String, Vec<VariantInfo>> = HashMap::new();
        for r in rows {
            let pid: String = r.get("product_id");
            by_product.entry(pid.clone()).or_default().push(VariantInfo {
                id: r.get("id"),
                product_id: pid,
                title: None,
                managed: r.get::<Option<bool>, _>("manage_inventory") != Some(false),
                backorder: r.get::<Option<bool>, _>("allow_backorder").unwrap_or(false),
                price: None,
                product_metadata: Value::Null,
            });
        }
        eligible_ids.iter().flat_map(|p| by_product.remove(p).unwrap_or_default()).collect()
    };
    let stock = availability(pool, order, &variants.iter().map(|v| (v.id.clone(), v.managed, v.backorder)).collect::<Vec<_>>()).await;
    let need = swap_item.as_ref().map(|i| tn(i.get("quantity")).max(1.0)).unwrap_or(1.0);
    let swap_variant = swap_item.as_ref().and_then(|i| s(i, "variant_id")).map(str::to_string);
    let swap_price = swap_item.as_ref().map(|i| tn(i.get("unit_price"))).unwrap_or(0.0);
    let mut allowed = Obj::new();
    for v in &variants {
        if swap_variant.as_deref() == Some(v.id.as_str()) {
            continue;
        }
        if same_only && v.price.is_none_or(|p| (p - swap_price).abs() > 0.005) {
            continue;
        }
        let free = stock.get(&v.id).cloned().flatten();
        if free.is_none_or(|f| f as f64 >= need) {
            if let Value::Array(a) = allowed.entry(v.product_id.clone()).or_insert_with(|| json!([])) {
                a.push(json!(v.id));
            }
        }
    }
    let mut m = base;
    m.insert("can_add".into(), json!(true));
    m.insert("reason".into(), Value::Null);
    m.insert("allowed".into(), Value::Object(allowed));
    let _ = row_json;
    Ok(Value::Object(m))
}

// ── POST dry_run: náhled úpravy jen s počty kusů ────────────────────────────────

fn czk(v: f64) -> String {
    let r = v.round() as i64;
    let digits = r.abs().to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push('\u{a0}');
        }
        out.push(c);
    }
    format!("{}{out}\u{a0}Kč", if r < 0 { "-" } else { "" })
}

/// `decideSettlement` → (druh, částka).
fn settlement(diff: f64, payment: &str) -> (&'static str, f64) {
    let r = round2(diff);
    if payment != "card" || r.abs() <= 0.005 {
        ("none", 0.0)
    } else if r > 0.0 {
        ("collect", r)
    } else {
        ("refund_due", -r)
    }
}

/// `moneySentence` (česky — náhled je jen v češtině).
fn money_sentence(diff: f64, payment: &str, total_after: f64) -> String {
    let same = diff.abs() <= 0.005;
    match payment {
        "dobirka" if same => "Cena se nemění — při převzetí zaplatíte stejně jako dosud.".into(),
        "dobirka" => format!("Při převzetí zaplatíte {}.", czk(total_after)),
        "pickup" if same => "Cena se nemění — v provozovně zaplatíte stejně jako dosud.".into(),
        "pickup" => format!("Při vyzvednutí v provozovně zaplatíte {}.", czk(total_after)),
        _ => match settlement(diff, payment) {
            ("collect", a) => format!("Doplatíte {} kartou — úprava platí, až bude rozdíl zaplacený.", czk(a)),
            ("refund_due", a) => format!("Rozdíl {} vám vrátíme na kartu a pošleme k němu opravný doklad.", czk(a)),
            _ => "Cena se nemění.".into(),
        },
    }
}

/// `moneySentenceIn` pro e-mail v angličtině (e-maily jsou jen `cs` / `en`).
fn money_sentence_in(diff: f64, payment: &str, total_after: f64, currency: &str, locale: &str) -> String {
    if locale == "cs" {
        return money_sentence(diff, payment, total_after);
    }
    let money = |v: f64| crate::provoz::customer_email::format_money(v, Some(currency), locale);
    let same = diff.abs() <= 0.005;
    match payment {
        "dobirka" if same => "The price stays the same — you'll pay the same amount on delivery as before.".into(),
        "dobirka" => format!("You'll pay {} on delivery.", money(total_after)),
        "pickup" if same => "The price stays the same — you'll pay the same amount at the studio as before.".into(),
        "pickup" => format!("You'll pay {} when you collect your order at the studio.", money(total_after)),
        _ => match settlement(diff, payment) {
            ("collect", a) => format!("You'll pay the extra {} by card — the change applies once the difference has been paid.", money(a)),
            ("refund_due", a) => format!("We'll refund the difference of {} to your card and send you a corrective invoice.", money(a)),
            _ => "The price stays the same.".into(),
        },
    }
}

/// `resolveShippingAmount` nad cenami volby dopravy (pravidla `item_total`, `region_id`).
async fn shipping_amount_for(pool: &PgPool, option_id: &str, currency: &str, region: Option<&str>, item_total: f64) -> ApiResult<Option<f64>> {
    let rows = sqlx::query(
        "select p.id, p.amount::float8 as amount, p.currency_code from shipping_option_price_set l join price p on p.price_set_id = l.price_set_id and p.deleted_at is null
          where l.shipping_option_id = $1 and l.deleted_at is null and p.price_list_id is null",
    )
    .bind(option_id)
    .fetch_all(pool)
    .await?;
    let mut matching: Vec<(f64, usize)> = Vec::new();
    for r in rows {
        if r.get::<Option<String>, _>("currency_code").unwrap_or_default().to_lowercase() != currency {
            continue;
        }
        let pid: String = r.get("id");
        let rules = sqlx::query("select attribute, operator, value from price_rule where price_id = $1 and deleted_at is null").bind(&pid).fetch_all(pool).await?;
        let holds = rules.iter().all(|rule| {
            let attr: String = rule.get("attribute");
            let op = rule.get::<Option<String>, _>("operator").unwrap_or_else(|| "eq".into()).to_lowercase();
            let val: String = rule.get::<Option<String>, _>("value").unwrap_or_default();
            let actual: Option<String> = match attr.as_str() {
                "region_id" => region.map(str::to_string),
                "item_total" => Some(crate::body::js_string(&num(item_total))),
                _ => None,
            };
            let Some(actual) = actual else { return false };
            if op == "eq" {
                return actual == val;
            }
            let (Ok(l), Ok(r)) = (actual.parse::<f64>(), val.parse::<f64>()) else { return false };
            match op.as_str() {
                "gt" => l > r,
                "gte" => l >= r,
                "lt" => l < r,
                "lte" => l <= r,
                _ => false,
            }
        });
        if let (true, Some(a)) = (holds, r.get::<Option<f64>, _>("amount")) {
            matching.push((a, rules.len()));
        }
    }
    matching.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal)));
    Ok(matching.first().map(|(a, _)| round2(*a)))
}

/// Náhled úpravy (`runCustomerEdit` s `dry_run`) pro změny počtů a odebrání bez slevových
/// kódů: Medusa založí změnu, akce `ITEM_UPDATE` (i balné, které jde s výrobkem), spočítá
/// náhled a změnu zahodí (měkce smaže) — Rust zapíše totéž a spočítá totéž. Přidání,
/// výměna, slevový kód nebo jiné poštovné → `None` (Medusa).
async fn preview(state: &AppState, order: &Value, body: &Obj, created_by: Option<String>) -> ApiResult<Option<Value>> {
    let Some(p) = plan_edit(state, order, body).await? else { return Ok(None) };
    // Zahozená změna (jako `beginOrderEdit` + akce + `cancelBeginOrderEdit`).
    let mut tx = state.db.begin().await?;
    write_change(&mut tx, &p, created_by, true, true).await?;
    tx.commit().await?;
    if p.swap_error {
        return Err(swap_only_error());
    }
    Ok(Some(json!({ "status": "preview", "preview": p.summary })))
}

/// Spočítaná úprava: akce v pořadí, v jakém je zapíše Medusa (`ITEM_UPDATE` řádek / nový
/// počet / rozdíl, `ITEM_ADD` nový řádek, poštovné `SHIPPING_REMOVE` + `SHIPPING_ADD`),
/// souhrn pro zákazníka a vyrovnání.
struct Plan {
    /// Sleva z kódu se přepočítává na finální objednávku (`carry_over_promotions`).
    carried: bool,
    /// Zabalená objednávka a výměna za jinou cenu → zahodit a odmítnout.
    swap_error: bool,
    order_id: String,
    actions: Vec<PlanAction>,
    /// Nové řádky objednávky (přidání, výměna, balné k nim).
    lines: Vec<super::edit_add::NewLine>,
    /// Nová doprava (přepočtené poštovné): řádek `order_shipping_method`.
    shipping: Option<Obj>,
    payment: &'static str,
    total_after: f64,
    diff: f64,
    kind: &'static str,
    amount: f64,
    summary: Value,
}

#[derive(Clone, Debug)]
enum PlanAction {
    Update { id: String, quantity: f64, diff: f64 },
    Add { details: Value },
    ShippingRemove { id: String, amount: f64 },
    ShippingAdd { id: String, amount: f64 },
    /// Přepočtená sleva z kódu (`computeAdjustmentsForPreviewWorkflow`).
    ItemAdjustments { id: String, adjustments: Value },
    ShippingAdjustments { id: String, adjustments: Value },
}

/// `beginOrderEdit` + akce (`orderEditUpdateItemQuantity`, `orderEditAddNewItem`,
/// `createOrderChangeActions` + `createOrderEditShippingMethod`): změna `edit` ve verzi
/// `order.version + 1`, nové řádky a nová doprava. Náhled = změna a akce hned měkce smazané
/// (zahozené) — řádky a doprava zůstávají (jako Medusa).
async fn write_change(tx: &mut sqlx::PgConnection, p: &Plan, created_by: Option<String>, dry_run: bool, discard: bool) -> ApiResult<String> {
    let version: i32 = sqlx::query_scalar(r#"select version from "order" where id = $1"#).bind(&p.order_id).fetch_one(&mut *tx).await?;
    let change_id = crate::ids::entity_id("ordch");
    let gone = || if discard { json!(crate::db::iso(chrono::Utc::now())) } else { Value::Null };
    let mut row = Obj::new();
    row.insert("id".into(), json!(change_id));
    row.insert("order_id".into(), json!(p.order_id));
    row.insert("version".into(), json!(version + 1));
    row.insert("change_type".into(), json!("edit"));
    row.insert("description".into(), json!(CUSTOMER_EDIT));
    row.insert("internal_note".into(), if dry_run { json!(DRY_RUN_NOTE) } else { Value::Null });
    row.insert("created_by".into(), json!(created_by));
    row.insert("status".into(), json!("pending"));
    if p.carried {
        row.insert("carry_over_promotions".into(), json!(true));
    }
    row.insert("deleted_at".into(), gone());
    crate::admin::write::wdb::insert(&mut *tx, "order_change", &row).await?;
    super::edit_add::insert_lines(&mut *tx, &p.lines).await?;
    if let Some(sm) = &p.shipping {
        crate::checkout::dbx::insert(&mut *tx, "order_shipping_method", sm).await?;
        let mut os = Obj::new();
        os.insert("id".into(), json!(crate::ids::entity_id("ordspmv")));
        os.insert("order_id".into(), json!(p.order_id));
        os.insert("version".into(), json!(version + 1));
        os.insert("shipping_method_id".into(), sm.get("id").cloned().unwrap_or(Value::Null));
        crate::admin::write::wdb::insert(&mut *tx, "order_shipping", &os).await?;
    }
    for pa in &p.actions {
        let mut a = Obj::new();
        a.insert("id".into(), json!(crate::ids::entity_id("ordchact")));
        a.insert("order_change_id".into(), json!(change_id));
        a.insert("order_id".into(), json!(p.order_id));
        a.insert("version".into(), json!(version + 1));
        match pa {
            PlanAction::Update { id, quantity, diff } => {
                a.insert("action".into(), json!("ITEM_UPDATE"));
                a.insert("details".into(), json!({ "reference_id": id, "quantity": num(*quantity), "quantity_diff": num(*diff) }));
            }
            PlanAction::Add { details } => {
                a.insert("action".into(), json!("ITEM_ADD"));
                a.insert("details".into(), details.clone());
            }
            PlanAction::ShippingRemove { id, amount } | PlanAction::ShippingAdd { id, amount } => {
                let add = matches!(pa, PlanAction::ShippingAdd { .. });
                a.insert("action".into(), json!(if add { "SHIPPING_ADD" } else { "SHIPPING_REMOVE" }));
                a.insert("reference".into(), json!("order_shipping_method"));
                a.insert("reference_id".into(), json!(id));
                a.insert("details".into(), json!({}));
                crate::order_engine::change::money(&mut a, "amount", rust_decimal::Decimal::try_from(*amount).unwrap_or_default());
            }
            PlanAction::ItemAdjustments { id, adjustments } | PlanAction::ShippingAdjustments { id, adjustments } => {
                let item = matches!(pa, PlanAction::ItemAdjustments { .. });
                a.insert("action".into(), json!(if item { "ITEM_ADJUSTMENTS_REPLACE" } else { "SHIPPING_ADJUSTMENTS_REPLACE" }));
                a.insert("details".into(), json!({ "reference_id": id, "adjustments": adjustments }));
            }
        }
        a.insert("applied".into(), json!(false));
        a.insert("deleted_at".into(), gone());
        crate::admin::write::wdb::insert(&mut *tx, "order_change_action", &a).await?;
    }
    Ok(change_id)
}

/// Výpočet úpravy (společný pro náhled i uložení). `None` = Medusa (slevový kód na objednávce).
/// `carry` = `options.carryPromotions !== false`. `None` i ve chvíli, kdy by přepočet slevy
/// sebral slevu nezměněnému řádku — volající pak plán zopakuje bez přepočtu (`plan_edit`).
/// Plán úpravy; když přepočet slevy nevyjde, znovu bez něj.
async fn plan_edit(state: &AppState, order: &Value, body: &Obj) -> ApiResult<Option<Plan>> {
    match plan(state, order, body, true).await? {
        Some(p) => Ok(Some(p)),
        None => plan(state, order, body, false).await,
    }
}

async fn plan(state: &AppState, order: &Value, body: &Obj, carry: bool) -> ApiResult<Option<Plan>> {
    let Some(actions) = parse_actions(body) else { return Ok(None) };
    // Sleva z kódu na FINÁLNÍ objednávku (`carry_over_promotions`): po každém kroku úpravy
    // Medusa přepočítá slevy všech řádků (akce `ITEM_ADJUSTMENTS_REPLACE`).
    let carried = carry && !promo_codes_of(order).is_empty();
    let order_id = s(order, "id").unwrap_or("").to_string();
    let mut conn = state.db.acquire().await?;
    let Some(module) = crate::order_engine::change::load(&mut conn, &order_id).await? else { return Ok(None) };
    drop(conn);
    let mut calc = module.clone();
    let mut out: Vec<PlanAction> = Vec::new();
    let order_codes: Vec<String> = if carried {
        sqlx::query_scalar("select p.code from order_promotion op join promotion p on p.id = op.promotion_id where op.order_id = $1 and op.deleted_at is null and p.code is not null order by op.id")
            .bind(&order_id)
            .fetch_all(&state.db)
            .await?
    } else {
        vec![]
    };
    // `updateOrderChangeWorkflow({ carry_over_promotions: true })` = první přepočet.
    if carried {
        recompute_adjustments(&state.db, order, &order_codes, &mut calc, &mut out).await?;
    }
    let mut lines: Vec<super::edit_add::NewLine> = Vec::new();
    let item_qty = |o: &Obj, id: &str| -> f64 {
        o.get("items").and_then(Value::as_array).into_iter().flatten().find(|i| s(i, "id") == Some(id)).map(|i| tn(i.get("quantity"))).unwrap_or(0.0)
    };
    let set_qty = |o: &mut Obj, id: &str, q: f64, out: &mut Vec<PlanAction>| {
        let old = item_qty(o, id);
        if let Some(Value::Array(items)) = o.get_mut("items") {
            for i in items.iter_mut().filter_map(Value::as_object_mut) {
                if i.get("id").and_then(Value::as_str) == Some(id) {
                    i.insert("quantity".into(), num(q));
                    i.insert("raw_quantity".into(), json!({ "value": q.to_string(), "precision": 20 }));
                }
            }
        }
        out.push(PlanAction::Update { id: id.to_string(), quantity: q, diff: q - old });
    };
    let add_line = |o: &mut Obj, l: super::edit_add::NewLine, out: &mut Vec<PlanAction>, lines: &mut Vec<super::edit_add::NewLine>| {
        if let Some(Value::Array(items)) = o.get_mut("items") {
            items.push(l.calc_item());
        }
        out.push(PlanAction::Add { details: l.details.clone() });
        lines.push(l);
    };
    for a in &actions {
        match a {
            Act::Remove { item } => set_qty(&mut calc, item, 0.0, &mut out),
            Act::Set { item, quantity } => set_qty(&mut calc, item, *quantity as f64, &mut out),
            Act::Swap { item, variant } => {
                // Výměna zachovává množství řádku.
                let q = item_qty(&module, item).max(1.0);
                set_qty(&mut calc, item, 0.0, &mut out);
                if carried {
                    recompute_adjustments(&state.db, order, &order_codes, &mut calc, &mut out).await?;
                }
                let l = super::edit_add::variant_line(&state.db, order, variant, q as i64).await?;
                add_line(&mut calc, l, &mut out, &mut lines);
            }
            Act::Add { variant, quantity } => {
                let l = super::edit_add::variant_line(&state.db, order, variant, *quantity).await?;
                add_line(&mut calc, l, &mut out, &mut lines);
            }
        }
        if carried {
            recompute_adjustments(&state.db, order, &order_codes, &mut calc, &mut out).await?;
        }
    }
    // Balné jde s výrobkem (`applyPackagingRecalculation` → `planPackaging`).
    let items: Vec<Value> = calc.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    struct Prod {
        variant: String,
        product: Option<String>,
        title: Option<String>,
        qty: f64,
    }
    let mut products: Vec<Prod> = Vec::new();
    for i in &items {
        if is_service(i, "packaging_fee") {
            continue;
        }
        let Some(v) = s(i, "variant_id") else { continue };
        let q = tn(i.get("quantity")).round().max(0.0);
        match products.iter_mut().find(|p| p.variant == v) {
            Some(p) => p.qty += q,
            None => products.push(Prod {
                variant: v.to_string(),
                product: s(i, "product_id").map(str::to_string),
                title: s(i, "product_title").or(s(i, "title")).map(str::to_string),
                qty: q,
            }),
        }
    }
    let mut removes = Vec::new();
    let mut changes = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for l in items.iter().filter(|i| is_service(i, "packaging_fee")) {
        let key = l.get("metadata").and_then(|m| m.get("packaging_variant_id")).map(crate::body::js_string).unwrap_or_default();
        let id = s(l, "id").unwrap_or("").to_string();
        let product = products.iter().find(|p| p.variant == key).map(|p| p.qty);
        match product {
            Some(q) if q > 0.0 && !seen.contains(&key) => {
                seen.push(key);
                if tn(l.get("quantity")).round() != q {
                    changes.push((id, q));
                }
            }
            _ => removes.push(id),
        }
    }
    let packaging_updates = !removes.is_empty() || !changes.is_empty();
    for id in removes {
        set_qty(&mut calc, &id, 0.0, &mut out);
    }
    for (id, q) in changes {
        set_qty(&mut calc, &id, q, &mut out);
    }
    if carried && packaging_updates {
        recompute_adjustments(&state.db, order, &order_codes, &mut calc, &mut out).await?;
    }
    let mut packaging_added = false;
    // Nový výrobek dostane své balné (cena balení výrobku dnes, v měně objednávky).
    let currency = s(order, "currency_code").unwrap_or("czk").to_lowercase();
    let need: Vec<&Prod> = products.iter().filter(|p| p.qty > 0.0 && !seen.contains(&p.variant)).collect();
    for p in need {
        let meta: Option<Value> = match &p.product {
            Some(pid) => sqlx::query_scalar("select metadata from product where id = $1").bind(pid).fetch_optional(&state.db).await?.flatten(),
            None => None,
        };
        let czk = crate::cart::project::packaging_price_czk(meta.as_ref());
        let Some(unit) = crate::cart::project::packaging_unit(&state.http, czk, &currency).await else { continue };
        if unit < 0.0 {
            continue;
        }
        let l = super::edit_add::packaging_line(crate::cart::project::packaging_title(p.title.as_deref()), p.qty, unit, &p.variant, p.product.as_deref());
        add_line(&mut calc, l, &mut out, &mut lines);
        packaging_added = true;
    }
    if carried && packaging_added {
        recompute_adjustments(&state.db, order, &order_codes, &mut calc, &mut out).await?;
    }
    // Pojistka: přepočet slevy nesmí zákazníkovi slevu SEBRAT na řádku, na který nesáhl
    // (kód mezitím přestal platit) — Medusa pak úpravu zahodí a pustí znovu bez přepočtu
    // (`runCustomerEdit(…, {carryPromotions: false})`, `plan_edit`). Zahozená první změna
    // v Meduse zůstane v DB jako smazaná; Rust ji nezakládá (plán je v paměti).
    if carried && lost_discount_on_untouched(&module, &calc, &actions) {
        return Ok(None);
    }

    let totals_of = |o: &Obj| {
        let mut x = o.clone();
        crate::store::orders::totals::decorate(&mut x);
        let g = |k: &str| crate::store::orders::totals::get(&x, k).to_string().parse::<f64>().unwrap_or(0.0);
        (round2(g("item_total")), round2(g("shipping_total")), round2(g("total")))
    };
    let before = totals_of(&module);
    let mut after = totals_of(&calc);
    // Přepočet poštovného (`applyShippingRecalculation`): jiná cena dopravy pro nový součet
    // zboží → stará doprava pryč, stejná doprava s novou cenou.
    let mut shipping = None;
    let pickup = crate::admin::write::merchant_orders::is_pickup(&state.db, &order_id).await.unwrap_or(true);
    let methods = module.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    if methods.len() == 1 && !pickup {
        if let Some(opt) = s(&methods[0], "shipping_option_id") {
            let current = round2(tn(methods[0].get("amount")));
            let desired = shipping_amount_for(&state.db, opt, &currency, s(order, "region_id"), after.0).await?;
            if let Some(d) = desired.filter(|d| (d - current).abs() > 0.005) {
                let old_id = s(&methods[0], "id").unwrap_or("").to_string();
                out.push(PlanAction::ShippingRemove { id: old_id.clone(), amount: current });
                let sm = edit_shipping_method(&state.db, &order_id, opt, d, &currency).await?;
                let new_id = sm.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                out.push(PlanAction::ShippingAdd { id: new_id, amount: d });
                if let Some(Value::Array(list)) = calc.get_mut("shipping_methods") {
                    list.retain(|m| s(m, "id") != Some(old_id.as_str()));
                    let mut m = sm.clone();
                    m.insert("tax_lines".into(), json!([]));
                    m.insert("adjustments".into(), json!([]));
                    list.push(Value::Object(m));
                }
                shipping = Some(sm);
                after = totals_of(&calc);
            }
        }
    }
    let payment = payment_kind(order);
    let diff = round2(after.2 - before.2);
    let (mode, _) = mode_of(&state.db, order).await?;
    // Zabalená objednávka: výměna MUSÍ být za stejnou cenu — náhled je soudce (chyba až po
    // zapsání a zahození změny, jako Medusa).
    let swap_error = mode == "swap_only" && diff.abs() > 0.005;
    let (kind, amount) = settlement(diff, payment);
    let shipping_note = if (before.1 - after.1).abs() <= 0.005 { Value::Null } else { json!(format!("Poštovné {} → {}.", czk(before.1), czk(after.1))) };
    let summary = json!({
        "item_total_before": num(before.0), "item_total_after": num(after.0),
        "shipping_before": num(before.1), "shipping_after": num(after.1),
        "total_before": num(before.2), "total_after": num(after.2),
        "difference": num(diff),
        "settlement": { "kind": kind, "amount": num(amount) },
        "money_sentence": money_sentence(diff, payment, after.2),
        "shipping_note": shipping_note,
        "promo_note": promo_note(order, &module, &calc, &actions),
    });
    Ok(Some(Plan { carried, swap_error, order_id, actions: out, lines, shipping, payment, total_after: after.2, diff, kind, amount, summary }))
}

/// Kódy slev objednávky (z úprav řádků) — `promoCodesOf`.
fn promo_codes_of(order: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for i in order.get("items").and_then(Value::as_array).into_iter().flatten() {
        for a in i.get("adjustments").and_then(Value::as_array).into_iter().flatten() {
            let c = s(a, "code").unwrap_or("").trim().to_string();
            if !c.is_empty() && !out.contains(&c) {
                out.push(c);
            }
        }
    }
    out
}

fn adjustment_sum(item: Option<&Value>) -> f64 {
    item.and_then(|i| i.get("adjustments")).and_then(Value::as_array).into_iter().flatten().map(|a| tn(a.get("amount"))).sum()
}

fn calc_item<'a>(o: &'a Obj, id: &str) -> Option<&'a Value> {
    o.get("items").and_then(Value::as_array).and_then(|a| a.iter().find(|i| s(i, "id") == Some(id)))
}

/// `lostDiscountOnUntouched`.
fn lost_discount_on_untouched(module: &Obj, calc: &Obj, actions: &[Act]) -> bool {
    let touched: Vec<&String> = actions
        .iter()
        .filter_map(|a| match a {
            Act::Remove { item } | Act::Set { item, .. } | Act::Swap { item, .. } => Some(item),
            Act::Add { .. } => None,
        })
        .collect();
    module.get("items").and_then(Value::as_array).into_iter().flatten().any(|i| {
        let id = s(i, "id").unwrap_or("");
        if touched.iter().any(|t| t.as_str() == id) {
            return false;
        }
        let before = adjustment_sum(Some(i));
        before > 0.005 && adjustment_sum(calc_item(calc, id)) < before - 0.01
    })
}

/// `promoNoteFor`: doplněné kusy (nové řádky bez slevy, navýšený počet bez přepočtu slevy).
fn promo_note(order: &Value, module: &Obj, calc: &Obj, actions: &[Act]) -> Value {
    let codes = promo_codes_of(order);
    if codes.is_empty() {
        return Value::Null;
    }
    let originals: Vec<&str> = module.get("items").and_then(Value::as_array).into_iter().flatten().filter_map(|i| s(i, "id")).collect();
    let added: Vec<&Value> = calc.get("items").and_then(Value::as_array).into_iter().flatten().filter(|i| !originals.contains(&s(i, "id").unwrap_or(""))).collect();
    let added_undiscounted = !added.is_empty() && !added.iter().any(|i| adjustment_sum(Some(i)) > 0.0);
    let raised_undiscounted = actions.iter().any(|a| {
        let Act::Set { item, quantity } = a else { return false };
        let Some(orig) = calc_item(module, item) else { return false };
        if (*quantity as f64) <= tn(orig.get("quantity")) || !(adjustment_sum(Some(orig)) > 0.0) {
            return false;
        }
        adjustment_sum(calc_item(calc, item)) <= adjustment_sum(Some(orig)) + 0.005
    });
    if added_undiscounted || raised_undiscounted {
        json!(format!("Slevový kód {} se na doplněné kusy nevztahuje — jsou za běžnou cenu.", codes.join(", ")))
    } else {
        Value::Null
    }
}

/// `computeAdjustmentsForPreviewWorkflow` po jednom kroku úpravy: `computeActions` (bez
/// kontroly limitů použití) nad náhledem → `ITEM_ADJUSTMENTS_REPLACE` pro každý řádek
/// náhledu a `SHIPPING_ADJUSTMENTS_REPLACE` pro každou dopravu; náhled pak nese nové slevy.
async fn recompute_adjustments(pool: &PgPool, order: &Value, codes: &[String], calc: &mut Obj, out: &mut Vec<PlanAction>) -> ApiResult<()> {
    use crate::cart::{bn::Bn, promo};
    if codes.is_empty() {
        return Ok(());
    }
    let mut d = calc.clone();
    crate::store::orders::totals::decorate(&mut d);
    let items: Vec<Value> = d.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
    let methods: Vec<Value> = d.get("shipping_methods").and_then(Value::as_array).cloned().unwrap_or_default();
    let pids: Vec<String> = items.iter().filter_map(|i| s(i, "product_id").map(str::to_string)).collect();
    let mut products: HashMap<String, Value> = HashMap::new();
    for p in sqlx::query(
        "select p.id, p.collection_id, p.type_id, \
         coalesce((select json_agg(json_build_object('id', c.product_category_id)) from product_category_product c where c.product_id = p.id), '[]'::json) as categories, \
         coalesce((select json_agg(json_build_object('id', t.product_tag_id)) from product_tags t where t.product_id = p.id), '[]'::json) as tags \
         from product p where p.id = any($1)",
    )
    .bind(&pids)
    .fetch_all(pool)
    .await?
    {
        let m = row_json(&p);
        products.insert(m.get("id").and_then(Value::as_str).unwrap_or("").to_string(), Value::Object(m));
    }
    let bn = |v: Option<&Value>| v.map(Bn::from_json).unwrap_or(Bn::ZERO);
    let mut existing = promo::Existing::default();
    let mut ctx_items = Vec::new();
    let mut items_json = Vec::new();
    for i in &items {
        let id = s(i, "id").unwrap_or("").to_string();
        for a in i.get("adjustments").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(aid), Some(code)) = (s(a, "id"), s(a, "code")) {
                existing.items.push((code.to_string(), aid.to_string(), id.clone()));
            }
        }
        let mut o = i.as_object().cloned().unwrap_or_default();
        o.remove("detail");
        let product = s(i, "product_id").and_then(|p| products.get(p).cloned()).or_else(|| s(i, "product_id").map(|p| json!({ "id": p })));
        if let Some(p) = product {
            o.insert("product".into(), p);
        }
        let j = Value::Object(o);
        ctx_items.push(promo::CtxItem {
            id,
            quantity: bn(i.get("quantity")),
            subtotal: bn(i.get("subtotal")),
            original_total: bn(i.get("original_total")),
            is_discountable: i.get("is_discountable").and_then(Value::as_bool).unwrap_or(true),
            json: j.clone(),
        });
        items_json.push(j);
    }
    let mut ctx_methods = Vec::new();
    for m in &methods {
        let id = s(m, "id").unwrap_or("").to_string();
        for a in m.get("adjustments").and_then(Value::as_array).into_iter().flatten() {
            if let (Some(aid), Some(code)) = (s(a, "id"), s(a, "code")) {
                existing.shipping.push((code.to_string(), aid.to_string(), id.clone()));
            }
        }
        ctx_methods.push(promo::CtxMethod { id, subtotal: bn(m.get("subtotal")), json: m.clone() });
    }
    let mut ctx = order.as_object().cloned().unwrap_or_default();
    ctx.insert("items".into(), Value::Array(items_json));
    ctx.insert("shipping_methods".into(), Value::Array(methods));
    let currency = s(order, "currency_code").unwrap_or("").to_string();
    let ctx = Value::Object(ctx);
    let actions = promo::SKIP_USAGE_LIMIT_CHECKS
        .scope(true, promo::compute(pool, codes, &ctx, &ctx_items, &ctx_methods, &existing, &currency))
        .await?
        .map_err(ApiError::Invalid)?;
    let add_codes: Vec<String> = actions
        .iter()
        .filter_map(|a| match a {
            promo::Action::AddItem { code, .. } | promo::Action::AddShipping { code, .. } => Some(code.clone()),
            _ => None,
        })
        .collect();
    let ids = promo::ids_by_code(pool, &add_codes).await?;
    let item_ids: Vec<String> = items.iter().filter_map(|i| s(i, "id").map(str::to_string)).collect();
    for id in &item_ids {
        let list: Vec<Value> = actions
            .iter()
            .filter_map(|a| match a {
                promo::Action::AddItem { item_id, amount, code, is_tax_inclusive } if item_id == id => Some(json!({
                    "item_id": item_id, "amount": amount.json_exact(), "code": code, "is_tax_inclusive": is_tax_inclusive,
                    "promotion_id": ids.get(code),
                })),
                _ => None,
            })
            .collect();
        if let Some(Value::Array(arr)) = calc.get_mut("items") {
            if let Some(it) = arr.iter_mut().filter_map(Value::as_object_mut).find(|i| i.get("id").and_then(Value::as_str) == Some(id.as_str())) {
                it.insert("adjustments".into(), Value::Array(list.clone()));
            }
        }
        out.push(PlanAction::ItemAdjustments { id: id.clone(), adjustments: Value::Array(list) });
    }
    let method_ids: Vec<String> = calc.get("shipping_methods").and_then(Value::as_array).into_iter().flatten().filter_map(|m| s(m, "id").map(str::to_string)).collect();
    for id in &method_ids {
        let list: Vec<Value> = actions
            .iter()
            .filter_map(|a| match a {
                promo::Action::AddShipping { method_id, amount, code } if method_id == id => Some(json!({
                    "shipping_method_id": method_id, "amount": amount.json_exact(), "code": code, "promotion_id": ids.get(code),
                })),
                _ => None,
            })
            .collect();
        if let Some(Value::Array(arr)) = calc.get_mut("shipping_methods") {
            if let Some(m) = arr.iter_mut().filter_map(Value::as_object_mut).find(|m| m.get("id").and_then(Value::as_str) == Some(id.as_str())) {
                m.insert("adjustments".into(), Value::Array(list.clone()));
            }
        }
        out.push(PlanAction::ShippingAdjustments { id: id.clone(), adjustments: Value::Array(list) });
    }
    Ok(())
}

/// `createOrderEditShippingMethodWorkflow` (`prepareShippingMethod` s vlastní cenou): řádek
/// `order_shipping_method` — jméno volby, `is_custom_amount`, `data: {}` (pole volby se
/// v dotazu workflow nečtou), daň v ceně podle preference měny.
async fn edit_shipping_method(pool: &PgPool, order_id: &str, option_id: &str, amount: f64, currency: &str) -> ApiResult<Obj> {
    let name: Option<String> = sqlx::query_scalar("select name from shipping_option where id = $1").bind(option_id).fetch_optional(pool).await?;
    let incl: Option<bool> = sqlx::query_scalar("select is_tax_inclusive from price_preference where attribute = 'currency_code' and value = $1 and deleted_at is null limit 1")
        .bind(currency)
        .fetch_optional(pool)
        .await?;
    let mut sm = Obj::new();
    sm.insert("id".into(), json!(crate::ids::entity_id("ordsm")));
    sm.insert("name".into(), json!(name));
    sm.insert("shipping_option_id".into(), json!(option_id));
    crate::order_engine::change::money(&mut sm, "amount", rust_decimal::Decimal::try_from(amount).unwrap_or_default());
    sm.insert("is_custom_amount".into(), json!(true));
    sm.insert("is_tax_inclusive".into(), json!(incl.unwrap_or(false)));
    sm.insert("data".into(), json!({}));
    let _ = order_id;
    Ok(sm)
}

// ── POST: uložení úpravy ────────────────────────────────────────────────────────

/// Uložení úpravy (`runCustomerEdit` bez `dry_run`):
///
/// - **karta, doplatek** (`collect`): změna `pending` čeká na zaplacení —
///   `createOrderPaymentCollectionWorkflow` (kolekce na rozdíl) + relace ComGate s
///   `order_change_id`; potvrdí ji až zaplacení (`order_engine::edit::on_edit_paid`),
/// - **jinak** (karta beze změny / rozdíl k vrácení, dobírka, odběr): změna `pending` +
///   akce → `confirmOrderEditRequestWorkflow` (nová verze, rezervace, platební kolekce —
///   u dobírky a odběru Medusa autorizovanou platbu zruší) → `repairPaymentsAfterEdit`
///   (platba „při převzetí“ znovu, doplatek zakázky zpátky) → záznam `metadata.customer_edits`
///   → žádost o vrácení rozdílu → zvonek + e-mail majitelce → e-mail „Objednávka upravena“.
async fn save(state: &Arc<AppState>, order: &Value, body: &Obj, created_by: Option<String>) -> ApiResult<Option<Value>> {
    let Some(p) = plan_edit(state, order, body).await? else { return Ok(None) };
    let ctx = crate::provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    if p.swap_error {
        let mut tx = state.db.begin().await?;
        write_change(&mut tx, &p, created_by.clone(), false, true).await?;
        tx.commit().await?;
        return Err(swap_only_error());
    }
    if p.kind == "collect" {
        return collect(&ctx, order, &p, created_by).await.map(Some);
    }
    let order_id = p.order_id.clone();
    let cislo = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    // Stav plateb PŘED potvrzením (Medusa po něm autorizovanou platbu zruší).
    let before = crate::order_engine::edit::PaymentsBefore::of(order);

    let mut tx = state.db.begin().await?;
    let change_id = write_change(&mut tx, &p, created_by.clone(), false, false).await?;
    tx.commit().await?;
    if let Err(e) = crate::order_engine::edit::confirm_edit(&ctx, &change_id, created_by.as_deref()).await {
        discard_change(&state.db, &change_id).await;
        return Err(e);
    }

    // Po potvrzení už nic nesmí shodit odpověď (best-effort jako Medusa).
    let repair = match crate::order_engine::edit::repair_payments(&ctx, &order_id, &before).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!("[úprava] Platby po úpravě #{cislo} se nepodařilo srovnat: {e:?}");
            Some("missing")
        }
    };
    if before.pay_later.is_some() && repair == Some("missing") {
        // Bez platby „při převzetí“ by štítek odešel bez dobírky — musí to vědět.
        let n = crate::provoz::notify::MerchantNotification {
            key: format!("customer-edit-payment:{change_id}"),
            title: format!("Objednávka #{cislo}: po úpravě chybí platba při převzetí"),
            description: Some("Zákazník upravil objednávku na dobírku / osobní odběr a platbu se nepodařilo obnovit. Před odesláním zkontrolujte platbu (dobírka by jinak nevznikla).".into()),
            audience: Some(crate::provoz::notify::Audience::Owner),
            email: true,
            resource: Some((order_id.clone(), "order".into())),
            ..Default::default()
        };
        let _ = crate::provoz::notify::notify_merchant(&ctx, &n).await;
    }
    if let Err(e) = record_customer_edit(&state.db, &order_id, &change_id, p.diff, p.payment, p.kind).await {
        tracing::warn!("[úprava] Záznam úpravy #{cislo} selhal: {e:?}");
    }
    let mut claim_request_id = Value::Null;
    if p.kind == "refund_due" {
        match create_edit_refund_request(&state.db, order, p.amount, &change_id).await {
            Ok(id) => claim_request_id = json!(id),
            Err(e) => tracing::error!("[úprava] Žádost o vrácení rozdílu #{cislo} nevznikla: {e:?}"),
        }
    }
    let description = if p.kind == "refund_due" {
        format!("Rozdíl {} Kč k vrácení — žádost čeká v Reklamace a zrušení.", crate::body::js_string(&num(p.amount)))
    } else if p.payment == "card" {
        "Cena se nezměnila.".to_string()
    } else {
        format!("Nová částka {} Kč se vyrovná při předání.", crate::body::js_string(&num(p.total_after)))
    };
    let n = crate::provoz::notify::MerchantNotification {
        key: format!("customer-edit:{change_id}"),
        title: format!("Zákazník upravil objednávku #{cislo}"),
        description: Some(description),
        audience: Some(crate::provoz::notify::Audience::Owner),
        email: true,
        resource: Some((order_id.clone(), "order".into())),
        ..Default::default()
    };
    let _ = crate::provoz::notify::notify_merchant(&ctx, &n).await;
    let sentence = p.summary["money_sentence"].as_str().unwrap_or("").to_string();
    let edited = EditedEmail { diff: p.diff, sentence: Sentence::Plan { payment: p.payment, total_after: p.total_after, cs: sentence } };
    if let Err(e) = send_order_edited_email(&ctx, &order_id, &change_id, &edited).await {
        tracing::warn!("[úprava] E-mail o úpravě #{cislo} neodešel: {e:#}");
    }
    let message = if p.kind == "refund_due" { format!("Uloženo. Rozdíl {} Kč vám vrátíme na kartu.", crate::body::js_string(&num(p.amount))) } else { "Uloženo.".into() };
    Ok(Some(json!({ "status": "confirmed", "preview": p.summary, "claim_request_id": claim_request_id, "message": message })))
}

fn swap_only_error() -> ApiError {
    not_allowed("Objednávka je už zabalená — vyměnit jde jen za výrobek nebo provedení ve STEJNÉ ceně. S doplatkem nebo vrácením rozdílu nám prosím zavolejte.")
}

/// `cancelBeginOrderEditWorkflow` po chybě uložení: změna a akce měkce pryč.
async fn discard_change(pool: &PgPool, change_id: &str) {
    let _ = sqlx::query("update order_change_action set deleted_at = now() where order_change_id = $1 and deleted_at is null").bind(change_id).execute(pool).await;
    let _ = sqlx::query("update order_change set deleted_at = now() where id = $1 and deleted_at is null").bind(change_id).execute(pool).await;
}

/// Doplatek kartou: změna `pending`, kolekce na rozdíl (`createOrderPaymentCollectionWorkflow`)
/// a relace ComGate (`createPaymentSessionsWorkflow`) s `order_change_id` — úprava platí,
/// až přijde zaplacení. Odpověď nese odkaz na bránu.
async fn collect(ctx: &crate::provoz::Ctx, order: &Value, p: &Plan, created_by: Option<String>) -> ApiResult<Value> {
    let order_id = p.order_id.clone();
    let cislo = order.get("display_id").map(crate::body::js_string).unwrap_or_default();
    let mut tx = ctx.db.begin().await?;
    let change_id = write_change(&mut tx, p, created_by, false, false).await?;
    tx.commit().await?;
    let r: ApiResult<String> = async {
        let amount = crate::cart::bn::Bn::from_f64(p.amount);
        let pc = crate::order_engine::edit::create_order_collection(ctx, &order_id, &amount).await?;
        let src = crate::provoz::customer_email::order_locale_source(ctx, &order_id).await;
        let lang = src.as_ref().map(crate::provoz::customer_email::email_locale_of).unwrap_or("cs");
        let country = order.get("shipping_address").and_then(|a| a.get("country_code")).and_then(Value::as_str).unwrap_or("cz").to_uppercase();
        let label: String = format!("Obj. {cislo}").chars().take(16).collect();
        let data = json!({
            "method": "ALL",
            "email": order.get("email").cloned().unwrap_or(Value::Null),
            "country_code": country,
            "label": label,
            "name": format!("Doplatek úpravy objednávky {cislo}"),
            "lang": lang,
            "order_change_id": change_id,
            "order_id": order_id,
            "edit_difference": num(p.amount),
        });
        let session = crate::checkout::payment::create_session(ctx, &pc, "pp_comgate_comgate", Some(&data), None).await?;
        let d = session.get("data").cloned().unwrap_or(Value::Null);
        ["redirectUrl", "redirect", "payment_url"]
            .iter()
            .find_map(|k| d.get(*k).and_then(Value::as_str).filter(|u| u.starts_with("https://")).map(str::to_string))
            .ok_or_else(|| ApiError::Other(anyhow::anyhow!("ComGate nevrátil platební odkaz.")))
    }
    .await;
    match r {
        Ok(url) => Ok(json!({
            "status": "awaiting_payment",
            "preview": p.summary,
            "payment_url": url,
            "message": format!("Změna je připravená — platí, až zaplatíte rozdíl {} Kč.", crate::body::js_string(&num(p.amount))),
        })),
        Err(e) => {
            discard_change(&ctx.db, &change_id).await;
            Err(e)
        }
    }
}

/// Odběratel `order-edit-payment` (`payment.captured`): zaplacený doplatek úpravy potvrdí
/// čekající změnu (`confirmOrderEditRequestWorkflow` bez `confirmed_by`), zapíše stopu
/// úpravy, zazvoní majitelce a pošle zákazníkovi „Objednávka upravena“. Relace nese
/// `order_change_id`, `order_id` a `edit_difference` z doby vzniku brány.
pub async fn on_edit_paid(ctx: &crate::provoz::Ctx, payment_id: &str) -> anyhow::Result<()> {
    let row: Option<(Option<chrono::DateTime<chrono::Utc>>, Option<Value>)> = sqlx::query_as(
        "select p.captured_at, ps.data from payment p left join payment_session ps on ps.id = p.payment_session_id where p.id = $1",
    )
    .bind(payment_id)
    .fetch_optional(&ctx.db)
    .await?;
    let Some((Some(_), Some(data))) = row else { return Ok(()) };
    let (Some(change_id), Some(order_id)) = (data.get("order_change_id").and_then(Value::as_str), data.get("order_id").and_then(Value::as_str)) else {
        return Ok(());
    };
    let pending: Option<String> = sqlx::query_scalar("select id from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null limit 1")
        .bind(order_id)
        .fetch_optional(&ctx.db)
        .await?;
    // Medusa potvrdí aktivní změnu objednávky (ne nutně tu z relace) — bez ní workflow spadne.
    let Some(active) = pending else {
        tracing::warn!("[order-edit] Potvrzení změny {change_id} po platbě selhalo (nejspíš už proběhlo): žádná aktivní změna");
        return Ok(());
    };
    if let Err(e) = crate::order_engine::edit::confirm_edit(ctx, &active, None).await {
        tracing::warn!("[order-edit] Potvrzení změny {change_id} po platbě selhalo (nejspíš už proběhlo): {e:?}");
        return Ok(());
    }
    // `Number(edit_difference) || 0`
    let difference = Some(tn(data.get("edit_difference"))).filter(|d| d.is_finite()).unwrap_or(0.0);
    let _ = record_customer_edit(&ctx.db, order_id, change_id, difference, "card", "collect").await;
    let display: Option<i64> = sqlx::query_scalar(r#"select display_id::bigint from "order" where id = $1"#).bind(order_id).fetch_optional(&ctx.db).await.ok().flatten();
    let n = crate::provoz::notify::MerchantNotification {
        key: format!("customer-edit-paid:{change_id}"),
        title: format!("Zákazník upravil a doplatil objednávku #{}", display.map(|d| d.to_string()).unwrap_or_else(|| order_id.to_string())),
        description: Some("Rozdíl je zaplacený, úprava je potvrzená.".into()),
        audience: Some(crate::provoz::notify::Audience::Owner),
        email: true,
        resource: Some((order_id.to_string(), "order".into())),
        ..Default::default()
    };
    let _ = crate::provoz::notify::notify_merchant(ctx, &n).await;
    let edited = EditedEmail { diff: difference, sentence: Sentence::Paid };
    if let Err(e) = send_order_edited_email(ctx, order_id, change_id, &edited).await {
        tracing::warn!("[order-edit] E-mail o úpravě {order_id} neodešel: {e:#}");
    }
    Ok(())
}

/// `cancelCustomerEdit`: zákazník si rozpracovanou (nezaplacenou) úpravu rozmyslel.
/// Změnu založenou u nás (admin) nechá být. Jinak `cancelBeginOrderEdit` (změna a akce
/// měkce smazané) a `cancelEditPaymentCollections`: nezaplacená kolekce doplatku úpravy
/// (`not_paid`, relace s `order_change_id`) → `deleteOrderPaymentCollections` = odkaz na
/// objednávku, kolekce i její relace měkce smazané (u brány se nic neruší — jako Medusa).
/// Doprava úpravy (`SHIPPING_ADD`) zůstává — viz chyba Medusy níž.
async fn cancel_customer_edit(state: &AppState, order_id: &str) -> ApiResult<bool> {
    let c = counts(&state.db, order_id).await?;
    if c.foreign {
        return Ok(true);
    }
    let mut tx = state.db.begin().await?;
    let change: Option<String> = sqlx::query_scalar("select id from order_change where order_id = $1 and status::text in ('pending','requested') and deleted_at is null limit 1")
        .bind(order_id)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some(ch) = &change {
        // Dopravu úpravy (`SHIPPING_ADD`) Medusa nesmaže: `deleteOrderShippingMethods` dostane
        // id akcí, ne dopravy (chyba Medusy, změřeno) — řádek dopravy i `order_shipping` ve
        // verzi úpravy zůstávají. Rust totéž.
        sqlx::query("update order_change_action set deleted_at = now() where order_change_id = $1 and deleted_at is null").bind(ch).execute(&mut *tx).await?;
        sqlx::query("update order_change set deleted_at = now() where id = $1").bind(ch).execute(&mut *tx).await?;
    }
    if let Some(pending) = &c.pending {
        let cols: Vec<String> = sqlx::query_scalar(
            "select pc.id from order_payment_collection opc join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
              where opc.order_id = $1 and opc.deleted_at is null and pc.status::text = 'not_paid'
                and exists(select 1 from payment_session ps where ps.payment_collection_id = pc.id and ps.deleted_at is null and ps.data->>'order_change_id' = $2)",
        )
        .bind(order_id)
        .bind(pending)
        .fetch_all(&mut *tx)
        .await?;
        for pc in &cols {
            sqlx::query("update order_payment_collection set deleted_at = now() where payment_collection_id = $1 and deleted_at is null").bind(pc).execute(&mut *tx).await?;
            sqlx::query("update payment_session set deleted_at = now() where payment_collection_id = $1 and deleted_at is null").bind(pc).execute(&mut *tx).await?;
            sqlx::query("update payment_collection set deleted_at = now() where id = $1").bind(pc).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(true)
}

/// `recordCustomerEdit`: `metadata.customer_edits` (+ záznam, nejvýš 20, idempotentně).
async fn record_customer_edit(pool: &PgPool, order_id: &str, change_id: &str, diff: f64, payment: &str, settlement: &str) -> ApiResult<()> {
    let meta: Option<Value> = sqlx::query_scalar(r#"select metadata from "order" where id = $1"#).bind(order_id).fetch_optional(pool).await?.flatten();
    let mut list: Vec<Value> = meta.as_ref().and_then(|m| m.get("customer_edits")).and_then(Value::as_array).map(|a| a.iter().filter(|e| e.is_object()).cloned().collect()).unwrap_or_default();
    if list.iter().any(|e| s(e, "change_id") == Some(change_id)) {
        return Ok(());
    }
    list.push(json!({ "change_id": change_id, "difference": num(diff), "payment": payment, "settlement": settlement, "at": crate::db::iso(chrono::Utc::now()) }));
    let skip = list.len().saturating_sub(20);
    let list: Vec<Value> = list.into_iter().skip(skip).collect();
    let mut upd = Obj::new();
    upd.insert("customer_edits".into(), Value::Array(list));
    let merged = crate::customers::merge_metadata(meta.as_ref(), &Value::Object(upd));
    sqlx::query(r#"update "order" set metadata = $2, updated_at = now() where id = $1"#).bind(order_id).bind(merged).execute(pool).await?;
    Ok(())
}

/// `createEditRefundRequest`: schválená žádost druhu `uprava` s rozdílem k vrácení.
async fn create_edit_refund_request(pool: &PgPool, order: &Value, amount: f64, change_id: &str) -> ApiResult<String> {
    let now = chrono::Utc::now();
    let amount = round2(amount);
    let currency = s(order, "currency_code").unwrap_or("czk").to_lowercase();
    // `realCustomerName(order)` nad poli úpravy (bez zákazníka): doručovací, fakturační adresa.
    let ship = order.get("shipping_address");
    let name = [ship.and_then(|a| a.get("first_name")).and_then(Value::as_str), ship.and_then(|a| a.get("last_name")).and_then(Value::as_str)]
        .into_iter()
        .flatten()
        .filter(|x| !x.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string();
    let a = crate::body::js_string(&num(amount));
    let line = json!([{
        "line_item_id": format!("uprava:{change_id}"), "title": "Rozdíl z úpravy objednávky", "variant_title": null, "thumbnail": null,
        "quantity": 1, "unit_price": num(amount), "total": num(amount), "currency_code": currency,
    }]);
    let id = crate::ids::ulid();
    sqlx::query(
        r#"insert into return_request (id, order_id, order_display_id, email, customer_name, kind, reason, requested_resolution, resolution, status,
                decided_at, decision_note, resolve_by, line_items)
           values ($1, $2, $3, $4, $5, 'uprava', $6, 'refund', 'refund', 'approved', $7, 'Založeno automaticky úpravou objednávky zákazníkem.', $8, $9)"#,
    )
    .bind(&id)
    .bind(s(order, "id"))
    .bind(order.get("display_id").map(crate::body::js_string).unwrap_or_default())
    .bind(s(order, "email").unwrap_or(""))
    .bind((!name.is_empty()).then_some(name))
    .bind(format!("Zákazník upravil objednávku a vyšla levněji — rozdíl {a} Kč patří zpátky na kartu."))
    .bind(now)
    .bind(now + chrono::Duration::days(14))
    .bind(line)
    .execute(pool)
    .await?;
    Ok(id)
}

/// Věta o penězích v e-mailu „Objednávka upravena“.
enum Sentence {
    /// Uložená úprava: česká věta ze souhrnu, v jiném jazyce složená znovu.
    Plan { payment: &'static str, total_after: f64, cs: String },
    /// Zaplacený doplatek (`order-edit-payment`).
    Paid,
}

struct EditedEmail {
    diff: f64,
    sentence: Sentence,
}

/// `sendOrderEditedEmail` (`order-edited`, klíč `order-edited:<změna>`), z čerstvé objednávky.
async fn send_order_edited_email(ctx: &crate::provoz::Ctx, order_id: &str, change_id: &str, input: &EditedEmail) -> anyhow::Result<()> {
    let diff = input.diff;
    use crate::provoz::customer_email as ce;
    let Some(order) = load_order(&ctx.db, order_id).await.map_err(|e| anyhow::anyhow!("{e:?}"))? else { return Ok(()) };
    let src = ce::order_locale_source(ctx, order_id).await;
    let locale = src.as_ref().map(ce::email_locale_of).unwrap_or("cs");
    let currency = s(&order, "currency_code").map(str::to_string);
    let items: Vec<String> = order
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|i| !ce::is_service_line(i) && line_qty(i) > 0.0)
        .map(|i| {
            let vt = s(i, "variant_title").unwrap_or("");
            let low = vt.to_lowercase();
            let variant = if !vt.is_empty() && !(low.starts_with("standardní") || low.starts_with("default")) { format!(" · {vt}") } else { String::new() };
            let title = Some(ce::localized_line_title(i, locale)).filter(|t| !t.is_empty()).unwrap_or_else(|| s(i, "title").unwrap_or("").to_string());
            format!("{}× {title}{variant}", crate::body::js_string(&num(line_qty(i))))
        })
        .collect();
    let ship = order.get("shipping_address");
    let pair = |k: &str| ship.and_then(|a| a.get(k)).and_then(Value::as_str).map(str::to_string);
    let total = tn(order.get("total"));
    let mut data = Obj::new();
    data.insert("customerName".into(), json!(ce::customer_name(&[(pair("first_name"), pair("last_name"))])));
    data.insert("orderNumber".into(), json!(format!("#{}", order.get("display_id").map(crate::body::js_string).unwrap_or_default())));
    data.insert("orderLink".into(), json!(ce::order_link(ctx, order_id)));
    data.insert("items".into(), json!(items.join("\n")));
    data.insert("totalBefore".into(), json!(ce::format_money(total - diff, currency.as_deref(), locale)));
    data.insert("totalAfter".into(), json!(ce::format_money(total, currency.as_deref(), locale)));
    let sentence = match &input.sentence {
        Sentence::Plan { payment, total_after, cs } => {
            if locale != "cs" {
                money_sentence_in(diff, payment, *total_after, currency.as_deref().unwrap_or("czk"), locale)
            } else {
                cs.clone()
            }
        }
        // Česky `formatMoney(rozdíl, "czk")`, jinak v měně a jazyce objednávky.
        Sentence::Paid if locale == "cs" => format!("Rozdíl {} jste zaplatili kartou — úprava platí.", ce::format_money(diff, Some("czk"), "cs")),
        Sentence::Paid => format!("You've paid the difference of {} by card — your change now applies.", ce::format_money(diff, Some(currency.as_deref().unwrap_or("czk")), locale)),
    };
    data.insert("moneySentence".into(), json!(sentence));
    ce::send_customer_email(ctx, ce::CustomerEmail { template: "order-edited".into(), to: s(&order, "email").map(str::to_string), key: format!("order-edited:{change_id}"), data, order_id: Some(order_id.into()), locale: Some(locale) }).await?;
    Ok(())
}
