//! Objednávky v adminu (`GET /admin/orders`, `/admin/orders/:id`) — admin díl 2.
//!
//! Jak Medusa skládá odpověď (`getOrdersListWorkflow` / `getOrderDetailWorkflow`):
//! - modul objednávek: položky (verze objednávky), doprava, dobropisy, souhrn, adresy
//!   a součty — stejný kód jako Store API (`store::orders::model::load_module`, `totals`),
//! - odkazy mezi moduly (zákazník, prodejní kanál, region, akce, platby, expedice,
//!   varianta a výrobek položky) — obecný `graph` (část 1),
//! - identitní mapa MikroORM v modulu plateb: když jsou načtené platby i relace,
//!   ukazuje platba celou relaci a relace celou platbu (bez zpětného odkazu),
//! - stavy `payment_status` / `fulfillment_status` nad oříznutým výsledkem,
//! - projekt (`packagingUnderProductsInAdminOrder`, jen detail): balné hned pod svým
//!   výrobkem a s názvem „↳ Balné“.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{
    graph::{self, Opts, Row},
    query::{self, date, proxied, sub, text, FilterDef, QueryError, Q_IGNORED},
};
use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    fields::{self, Sel},

    store::{
        catalog::query_pairs,
        orders::{
            model::{self, Loads, COMPUTED, FOREIGN_RELATIONS, ORDER_COLUMNS, TOTAL_TRIGGERS},
            totals,
        },
    },
    AppState,
};

/// `defaultAdminOrderFields`.
pub const LIST_DEFAULTS: &[&str] =
    &["id", "display_id", "custom_display_id", "status", "version", "summary", "total", "metadata", "locale", "created_at", "updated_at"];

/// `defaultAdminRetrieveOrderFields`.
pub const RETRIEVE_DEFAULTS: &[&str] = &[
    "id", "display_id", "custom_display_id", "status", "version", "summary", "total", "metadata", "locale", "created_at", "updated_at",
    "region_id", "total", "subtotal", "tax_total", "discount_total", "discount_tax_total", "original_total", "original_subtotal",
    "original_tax_total", "item_total", "item_subtotal", "item_tax_total", "original_item_total", "original_item_subtotal",
    "original_item_tax_total", "shipping_total", "shipping_subtotal", "shipping_tax_total", "original_shipping_tax_total",
    "original_shipping_subtotal", "original_shipping_total", "credit_line_total", "credit_line_subtotal", "credit_line_tax_total",
    "*items", "*credit_lines", "*items.tax_lines", "*items.adjustments", "*items.variant", "*items.variant.product", "*items.detail",
    "*shipping_address", "*billing_address", "*shipping_methods", "*shipping_methods.tax_lines", "*shipping_methods.adjustments",
    "*payment_collections", "*payment_collections.payments", "*payment_collections.payments.refunds",
    "*payment_collections.payments.captures",
];

/// Vztahy, které skládá modul objednávek (a jejich vnořené vztahy).
const MODULE_RELS: &[(&str, &[&str])] = &[
    ("items", &["detail", "tax_lines", "adjustments", "variant", "product"]),
    ("shipping_methods", &["detail", "tax_lines", "adjustments"]),
    ("credit_lines", &[]),
    ("shipping_address", &[]),
    ("billing_address", &[]),
];

/// Odkazy mezi moduly na objednávce (`graph`, entita `order`).
const LINK_RELS: &[&str] = &["customer", "sales_channel", "region", "promotions", "payment_collections", "fulfillments"];

/// Pole, která admin posílá a Medusa tiše vynechá (stavy počítá workflow, `order_change`
/// ani `refundable_total` objednávka nemá).
const IGNORED: &[&str] = &["payment_status", "fulfillment_status", "order_change", "refundable_total"];

/// Výběr po zpracování `fields` + doplňků workflow.
pub struct Plan {
    pub sel: Sel,
    pub totals: bool,
    /// Seznam: `payment_collections` / `fulfillments` jen když je volající chtěl.
    pub keep_payment_collections: bool,
    pub keep_fulfillments: bool,
    /// Odpověď adminu (stavy plateb/expedice, balné pod výrobkem). `false` = `query.graph`
    /// pro práci na pozadí (`checkout::graph`).
    pub admin: bool,
    /// Balné pod výrobkem (middleware routy detailu, ne workflow `getOrderDetailWorkflow`).
    pub packaging_under_products: bool,
}

pub fn add(sel: &mut Sel, path: &str, star: bool) {
    let mut node = sel;
    for part in path.split('.').filter(|p| !p.is_empty()) {
        node = node.children.entry(part.to_string()).or_default();
    }
    if star {
        node.all = true;
    }
}

/// Plán z `fields`. `None` = vztah, který Rust na objednávce nezná (routa odpoví 400).
pub fn plan(fields_param: Option<&str>, list: bool, defaults: &[&str]) -> Option<Plan> {
    let (mut plain, mut star) = fields::parse_list(fields_param, defaults);
    plain.retain(|p| !IGNORED.contains(&p.as_str()));
    let user_all: Vec<&String> = plain.iter().chain(star.iter()).collect();
    let keep_pc = user_all.iter().any(|f| f.contains("payment_collections"));
    let keep_ful = user_all.iter().any(|f| f.contains("fulfillments"));
    let totals = plain.iter().any(|f| TOTAL_TRIGGERS.contains(&f.as_str()));
    // Součtové pole bez spouštěče (`shouldIncludeTotals` modulu objednávek) se nepočítá
    // a sloupec to není → ve výstupu chybí.
    if !totals {
        plain.retain(|f| !COMPUTED.contains(&f.as_str()));
    }
    // Spouštěče, které Rust na objednávce nepočítá (`summary` je má) — součty ano, pole ne.
    plain.retain(|p| p != "pending_difference" && p != "refundable_amount");
    // Detail (JOINED): `items.quantity` bez `*items` / `items.detail` Medusa nevrátí —
    // pole je na řádku objednávky a ten se nenačte (lib/order-quantity); položky zůstanou.
    if !list
        && plain.iter().any(|p| p == "items.quantity" || p == "items.raw_quantity")
        && !star.iter().any(|s| s == "items" || s == "items.detail")
        && !plain.iter().any(|p| p.starts_with("items.detail."))
    {
        plain.retain(|p| p != "items.quantity" && p != "items.raw_quantity");
        if !plain.iter().any(|p| p.starts_with("items.")) && !star.iter().any(|s| s.starts_with("items")) {
            plain.push("items.id".into());
        }
    }
    for f in ["id", "status", "version"] {
        if !plain.iter().any(|p| p == f) {
            plain.push(f.into());
        }
    }
    if list {
        star.push("items".into());
        for f in [
            "payment_collections.status",
            "payment_collections.amount",
            "payment_collections.captured_amount",
            "payment_collections.refunded_amount",
            "fulfillments.packed_at",
            "fulfillments.shipped_at",
            "fulfillments.delivered_at",
            "fulfillments.canceled_at",
        ] {
            plain.push(f.into());
        }
    } else {
        star.push("payment_collections".into());
        star.push("fulfillments".into());
    }
    let mut sel = Sel::default();
    for p in &plain {
        add(&mut sel, p, false);
    }
    for s in &star {
        add(&mut sel, s, true);
    }
    if !supported(&sel) {
        return None;
    }
    Some(Plan { sel, totals, keep_payment_collections: !list || keep_pc, keep_fulfillments: !list || keep_ful, admin: true, packaging_under_products: true })
}

/// Umí Rust všechno ve výběru? Holá pole objednávky ano (neznámá Medusa vynechá),
/// vztahy jen modulu objednávek (`MODULE_RELS`) a odkazy (`LINK_RELS`).
pub fn supported(sel: &Sel) -> bool {
    for (name, child) in &sel.children {
        let n = name.as_str();
        if LINK_RELS.contains(&n) {
            continue;
        }
        if let Some((_, nested)) = MODULE_RELS.iter().find(|(r, _)| *r == n) {
            for (cn, cc) in &child.children {
                let is_rel = nested.contains(&cn.as_str());
                if !is_rel && (!cc.children.is_empty() || cc.all) && !matches!(cn.as_str(), "metadata" | "line_item_metadata" | "data") {
                    return false;
                }
                if !is_rel && FOREIGN_RELATIONS.contains(&cn.as_str()) {
                    return false;
                }
                // Uvnitř `detail` / daní / slev jen pole.
                if is_rel && !matches!(cn.as_str(), "variant" | "product") && cc.children.values().any(|g| !g.children.is_empty() || g.all) {
                    return false;
                }
            }
            continue;
        }
        if n == "summary" {
            continue;
        }
        if !child.children.is_empty() || child.all {
            return false;
        }
        let known = ORDER_COLUMNS.contains(&n) || COMPUTED.contains(&n);
        if !known && FOREIGN_RELATIONS.contains(&n) {
            return false;
        }
    }
    true
}

/// MikroORM: u vztahu k jednomu s vyjmenovanými poli načte i klíč cíle a cizí klíč
/// (`fulfillments.shipping_option.service_zone.fulfillment_set.type` → i `id`,
/// `service_zone_id`, `fulfillment_set_id`).
fn keys_for_partial(ent: &'static graph::Entity, sel: &mut Sel) {
    let names: Vec<String> = sel.children.keys().cloned().collect();
    for name in names {
        let Some(rel) = ent.rels.iter().find(|r| r.name == name) else { continue };
        let target = graph::entity(rel.target);
        let Some(child) = sel.children.get_mut(&name) else { continue };
        if child.children.is_empty() && !child.all {
            continue;
        }
        child.children.entry(target.pk.to_string()).or_default();
        keys_for_partial(target, child);
        if let graph::Kind::BelongsTo { fk } = rel.kind {
            sel.children.entry(fk.to_string()).or_default();
        }
    }
}

/// Objednávky (řádky `order`, už vybrané a seřazené) → JSON jako admin Medusy.
pub async fn build(state: &AppState, rows: Vec<Row>, plan: &Plan, version: Option<i32>, list: bool) -> ApiResult<Vec<Value>> {
    build_pool(&state.db, rows, plan, version, list).await
}

/// `build` nad poolem — i pro `checkout::graph` (`plan.admin = false`).
pub async fn build_pool(pool: &sqlx::PgPool, mut rows: Vec<Row>, plan: &Plan, version: Option<i32>, list: bool) -> ApiResult<Vec<Value>> {
    if rows.is_empty() {
        return Ok(vec![]);
    }
    let ent = graph::entity("order");
    let line = graph::entity("order_line_item");
    let mut sel = plan.sel.clone();
    graph::normalize(ent, &mut sel);
    for name in ["payment_collections", "fulfillments"] {
        if let Some(c) = sel.children.get_mut(name) {
            keys_for_partial(graph::entity(if name == "fulfillments" { "fulfillment" } else { "payment_collection" }), c);
        }
    }
    if let Some(items) = sel.children.get_mut("items") {
        graph::normalize(line, items);
    }

    // Modul objednávek.
    let mut l = Loads::from_sel(&sel, plan.totals);
    l.variant = false;
    l.variant_product = false;
    l.product = false;
    l.payment_collections = false;
    l.payments = false;
    l.fulfillments = false;
    l.list = list;
    model::load_module(pool, &mut rows, &l, version).await?;
    if plan.totals {
        for o in rows.iter_mut() {
            totals::decorate(o);
        }
    }

    // Odkazy na objednávce (zákazník, kanál, region, akce, platby, expedice).
    let mut link_sel = Sel { all: false, children: Default::default() };
    for name in LINK_RELS {
        if let Some(c) = sel.children.get(*name) {
            link_sel.children.insert((*name).to_string(), c.clone());
        }
    }
    graph::attach(pool, ent, &mut rows, &link_sel, Vec::new(), Opts::default()).await?;
    // Odkaz bez cíle (host bez zákazníka…) joiner do objednávky nevloží.
    for o in rows.iter_mut() {
        for k in ["customer", "sales_channel", "region"] {
            if o.get(k).is_some_and(Value::is_null) {
                o.remove(k);
            }
        }
    }
    if sel.children.contains_key("promotions") {
        promotion_stubs(pool, &mut rows).await?;
    }

    // Odkazy položek (varianta, výrobek).
    if let Some(items_sel) = sel.children.get("items").filter(|s| s.children.contains_key("variant") || s.children.contains_key("product")) {
        let mut flat: Vec<Row> = Vec::new();
        let mut counts = Vec::with_capacity(rows.len());
        for o in rows.iter_mut() {
            let items = match o.get_mut("items") {
                Some(Value::Array(a)) => std::mem::take(a),
                _ => Vec::new(),
            };
            counts.push(items.len());
            flat.extend(items.into_iter().filter_map(|v| match v {
                Value::Object(m) => Some(m),
                _ => None,
            }));
        }
        let mut s = Sel::default();
        for k in ["variant", "product"] {
            if let Some(c) = items_sel.children.get(k) {
                s.children.insert(k.into(), c.clone());
            }
        }
        graph::attach(pool, line, &mut flat, &s, Vec::new(), Opts::default()).await?;
        for i in flat.iter_mut() {
            for k in ["variant", "product"] {
                if i.get(k).is_some_and(Value::is_null) {
                    i.remove(k);
                }
            }
        }
        let mut it = flat.into_iter();
        for (o, n) in rows.iter_mut().zip(counts) {
            if o.contains_key("items") {
                o.insert("items".into(), Value::Array(it.by_ref().take(n).map(Value::Object).collect()));
            }
        }
    }

    let mut out = Vec::with_capacity(rows.len());
    for o in rows.iter_mut() {
        share_payment_sessions(o);
        let mut v = match model::project(&Value::Object(o.clone()), &sel) {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        if !plan.admin {
            out.push(Value::Object(v));
            continue;
        }
        let ps = model::payment_status(&v);
        let fs = model::fulfillment_status(&v);
        v.insert("payment_status".into(), Value::String(ps.into()));
        v.insert("fulfillment_status".into(), Value::String(fs.into()));
        if !plan.keep_payment_collections {
            v.remove("payment_collections");
        }
        if !plan.keep_fulfillments {
            v.remove("fulfillments");
        }
        if !list && plan.packaging_under_products {
            packaging_under_products(&mut v);
        }
        out.push(Value::Object(v));
    }
    Ok(out)
}

/// Identitní mapa modulu plateb: načtená relace i platba se ukazují navzájem celé
/// (platba → `payment_session` bez `payment`, relace → `payment` bez `payment_session`).
fn share_payment_sessions(order: &mut Row) {
    let Some(Value::Array(pcs)) = order.get_mut("payment_collections") else { return };
    for pc in pcs.iter_mut().filter_map(Value::as_object_mut) {
        let (Some(Value::Array(payments)), Some(Value::Array(sessions))) = (pc.get("payments").cloned(), pc.get("payment_sessions").cloned()) else {
            continue;
        };
        let id = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(String::from);
        let new_payments: Vec<Value> = payments
            .iter()
            .map(|p| {
                let mut p = p.clone();
                let sid = id(&p, "payment_session_id");
                if let Some(s) = sessions.iter().find(|s| id(s, "id") == sid && sid.is_some()) {
                    let mut s = s.clone();
                    if let Some(m) = s.as_object_mut() {
                        m.remove("payment");
                    }
                    p["payment_session"] = s;
                }
                p
            })
            .collect();
        let new_sessions: Vec<Value> = sessions
            .iter()
            .map(|s| {
                let mut s = s.clone();
                let sid = id(&s, "id");
                s["payment"] = match payments.iter().find(|p| id(p, "payment_session_id") == sid) {
                    Some(p) => {
                        let mut p = p.clone();
                        if let Some(m) = p.as_object_mut() {
                            m.remove("payment_session");
                        }
                        p
                    }
                    None => Value::Null,
                };
                s
            })
            .collect();
        pc.insert("payments".into(), Value::Array(new_payments));
        pc.insert("payment_sessions".into(), Value::Array(new_sessions));
    }
}

/// Akce objednávky (`*promotions`): kampaň a způsob uplatnění jako nenačtené vztahy
/// modulu akcí — `{id}` (kampaň bez id = `null`).
async fn promotion_stubs(pool: &sqlx::PgPool, rows: &mut [Row]) -> ApiResult<()> {
    let mut ids: Vec<String> = Vec::new();
    for o in rows.iter() {
        if let Some(Value::Array(ps)) = o.get("promotions") {
            ids.extend(ps.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(String::from)));
        }
    }
    if ids.is_empty() {
        return Ok(());
    }
    let methods: std::collections::HashMap<String, String> =
        sqlx::query_as::<_, (String, String)>("select promotion_id, id from promotion_application_method where promotion_id = any($1) and deleted_at is null")
            .bind(&ids)
            .fetch_all(pool)
            .await?
            .into_iter()
            .collect();
    let stub = |id: Option<&str>| id.map(|i| json!({ "id": i })).unwrap_or(Value::Null);
    for o in rows.iter_mut() {
        let Some(Value::Array(ps)) = o.get_mut("promotions") else { continue };
        for p in ps.iter_mut().filter_map(Value::as_object_mut) {
            if !p.contains_key("campaign") {
                let c = stub(p.get("campaign_id").and_then(Value::as_str));
                p.insert("campaign".into(), c);
            }
            if !p.contains_key("application_method") {
                let pid = p.get("id").and_then(Value::as_str).unwrap_or_default();
                p.insert("application_method".into(), stub(methods.get(pid).map(String::as_str)));
            }
        }
    }
    Ok(())
}

/// Řádek balného (`lib/packaging-lines.ts` `isPackagingLine`): značka a žádný výrobek.
fn is_packaging(item: &Value) -> bool {
    let marked = item.get("metadata").and_then(|m| m.get("packaging_fee")).is_some_and(truthy);
    let none = |k: &str| item.get(k).is_none_or(|v| !truthy(v));
    marked && none("variant_id") && none("product_id")
}

/// JS pravdivost hodnoty.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `packagingUnderProductsInAdminOrder` (`lib/packaging.ts`).
fn packaging_under_products(order: &mut Map<String, Value>) {
    let Some(Value::Array(items)) = order.get("items") else { return };
    if !items.iter().any(is_packaging) {
        return;
    }
    let packaging_variant = |line: &Value| -> Option<String> {
        if !is_packaging(line) {
            return None;
        }
        let v = line.get("metadata").and_then(|m| m.get("packaging_variant_id"));
        let s = match v {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Null) | None => String::new(),
            Some(other) => other.to_string(),
        };
        (!s.is_empty()).then_some(s)
    };
    // withPackagingUnderProducts
    let packaging: Vec<usize> = (0..items.len()).filter(|&i| is_packaging(&items[i])).collect();
    let mut used = vec![false; items.len()];
    let mut ordered: Vec<Value> = Vec::with_capacity(items.len());
    for item in items.iter() {
        if is_packaging(item) {
            continue;
        }
        ordered.push(item.clone());
        let vid = item.get("variant_id").filter(|v| truthy(v)).and_then(Value::as_str).map(String::from);
        for &i in &packaging {
            if !used[i] && vid.is_some() && packaging_variant(&items[i]) == vid {
                ordered.push(items[i].clone());
                used[i] = true;
            }
        }
    }
    for &i in &packaging {
        if !used[i] {
            ordered.push(items[i].clone());
        }
    }
    let mut result = Vec::with_capacity(ordered.len());
    for (i, item) in ordered.iter().enumerate() {
        let under = i > 0 && {
            let prev = &ordered[i - 1];
            is_packaging(item)
                && !is_packaging(prev)
                && prev.get("variant_id").is_some_and(truthy)
                && item.get("metadata").and_then(|m| m.get("packaging_variant_id")) == prev.get("variant_id")
        };
        let mut item = item.clone();
        if under {
            item["title"] = Value::String("↳ Balné".into());
        }
        result.push(item);
    }
    order.insert("items".into(), Value::Array(result));
}

// ── routy ────────────────────────────────────────────────────────────────────────────

/// Dotaz, který Rust nečte (`$and`/`$or`, neznámý operátor, řazení přes vztah, cizí vztah
/// v `fields`, filtr `total`…) — admin ani obchod ho neposílají; 400 místo Medusy.
pub(crate) fn unsupported() -> Response {
    ApiError::Invalid("Tenhle tvar dotazu (filtr, řazení nebo pole) objednávky nepodporují.".into()).into_response()
}

const LIST_FILTERS: &[FilterDef] = &[
    text("id"),
    text("status"),
    sub("sales_channel_id", "{a}.sales_channel_id = any($X)"),
    text("region_id"),
    text("customer_id"),
    Q_IGNORED,
    date("created_at"),
    date("updated_at"),
    proxied("total"),
];

/// `q` objednávek: každé slovo zvlášť přes `.searchable()` (`display_id`, `custom_display_id`,
/// `email`) a adresy (doručovací i fakturační).
pub(super) fn q_condition(w: &mut query::Where, q: &str) {
    const ADDRESS: &[&str] = &["company", "first_name", "last_name", "address_1", "address_2", "city", "province", "postal_code", "phone"];
    for token in q.split_whitespace() {
        let pat = w.bind_str(format!("%{token}%"));
        let addr = |col: &str| {
            let ors: Vec<String> = ADDRESS.iter().map(|c| format!("a.{c} ilike {pat}")).collect();
            format!("exists (select 1 from order_address a where a.id = t.{col} and a.deleted_at is null and ({}))", ors.join(" or "))
        };
        w.and(format!(
            "(cast(t.display_id as text) ilike {pat} or t.custom_display_id ilike {pat} or t.email ilike {pat} or {} or {})",
            addr("shipping_address_id"),
            addr("billing_address_id")
        ));
    }
}

/// Seznam objednávek, nebo konceptů (`/admin/draft-orders`, plugin `@medusajs/draft-order`).
struct Kind {
    draft: bool,
    key: &'static str,
    list_defaults: &'static [&'static str],
    retrieve_defaults: &'static [&'static str],
    limit: i64,
    filters: &'static [FilterDef],
}

const ORDERS: Kind = Kind { draft: false, key: "order", list_defaults: LIST_DEFAULTS, retrieve_defaults: RETRIEVE_DEFAULTS, limit: 15, filters: LIST_FILTERS };

/// `defaultAdminListOrderFields` (koncepty).
const DRAFT_LIST_DEFAULTS: &[&str] =
    &["id", "display_id", "custom_display_id", "status", "version", "email", "region_id", "*items", "summary", "total", "metadata", "created_at", "updated_at"];

/// `defaultAdminOrderFields` (detail konceptu).
const DRAFT_RETRIEVE_DEFAULTS: &[&str] = &[
    "id", "display_id", "custom_display_id", "status", "version", "email", "region_id", "*items", "*items.tax_lines", "*items.adjustments",
    "*items.detail", "*items.variant", "*items.variant.product", "*shipping_address", "*billing_address", "*shipping_methods",
    "*shipping_methods.tax_lines", "*shipping_methods.adjustments", "summary", "total", "metadata", "created_at", "updated_at",
];

const DRAFT_FILTERS: &[FilterDef] = &[
    text("id"),
    date("created_at"),
    date("updated_at"),
    Q_IGNORED,
    text("region_id"),
    sub("sales_channel_id", "{a}.sales_channel_id = any($X)"),
    text("customer_id"),
];

const DRAFTS: Kind = Kind {
    draft: true,
    key: "draft_order",
    list_defaults: DRAFT_LIST_DEFAULTS,
    retrieve_defaults: DRAFT_RETRIEVE_DEFAULTS,
    limit: 50,
    filters: DRAFT_FILTERS,
};

/// `GET /admin/orders`.
pub async fn list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    list_kind(&state, &ORDERS, req).await
}

/// `GET /admin/draft-orders`.
pub async fn draft_list(State(state): State<Arc<AppState>>, req: Request) -> Response {
    list_kind(&state, &DRAFTS, req).await
}

async fn list_kind(state: &AppState, kind: &Kind, req: Request) -> Response {
    let raw = query_pairs(&req);
    match list_inner(state, kind, &raw).await {
        Ok(v) => Json(v).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported(),
    }
}

async fn list_inner(state: &AppState, kind: &Kind, raw: &[(String, String)]) -> Result<Value, QueryError> {
    // Validátor seznamu objednávek je `ZodEffects` (transformace `total`) — neznámé parametry
    // propustí; u konceptů je to obyčejný objekt (neznámé = 400).
    let lenient: &[&str] = if kind.draft { &[] } else { &["*"] };
    let p = query::parse(raw, kind.filters, lenient)?;
    // `sales_channel_id` validátor chce pole; jednu hodnotu odmítne (chybu ať napíše Medusa).
    if p.params.get("sales_channel_id").is_some_and(|x| !x.array) {
        return Err(QueryError::Api(ApiError::Invalid("sales_channel_id musí být pole (sales_channel_id[]=…).".into())));
    }
    let Some(plan) = plan(p.fields.as_deref(), true, kind.list_defaults) else { return Err(QueryError::Unsupported) };
    let ent = graph::entity("order");
    let mut w = query::Where::new(ent, "t", false);
    w.and(format!("t.is_draft_order = {}", kind.draft));
    query::apply(&mut w, ent, "t", &p, kind.filters)?;
    if let Some(q) = p.params.get("q") {
        if !q.ops.is_empty() {
            return Err(QueryError::Unsupported);
        }
        if let Some(q) = q.plain.first() {
            q_condition(&mut w, q);
        }
    }
    let cols = query::columns(&state.db, "order").await.map_err(|e| QueryError::Api(e.into()))?;
    let order = query::order_sql(p.order.as_deref(), "t", &cols, "t.id asc")?;
    let limit = p.limit.unwrap_or(kind.limit);
    let count: i64 = {
        let row = w.query(&format!("select count(*) from \"order\" t where {}", w.sql)).fetch_one(&state.db).await.map_err(|e| QueryError::Api(e.into()))?;
        sqlx::Row::get(&row, 0)
    };
    let sql = format!("select t.* from \"order\" t where {} order by {order} limit {limit} offset {}", w.sql, p.offset);
    let rows: Vec<Row> = w.query(&sql).fetch_all(&state.db).await.map_err(|e| QueryError::Api(e.into()))?.iter().map(row_json).collect();
    let orders = build(state, rows, &plan, None, true).await.map_err(QueryError::Api)?;
    let mut m = Map::new();
    m.insert(format!("{}s", kind.key), Value::Array(orders));
    m.insert("count".into(), json!(count));
    m.insert("offset".into(), json!(p.offset));
    m.insert("limit".into(), json!(limit));
    Ok(Value::Object(m))
}

/// Parametr `version` detailu (`parseInt` jako validátor).
fn version_param(p: &query::Parsed) -> Result<Option<i32>, QueryError> {
    let Some(v) = p.params.get("version") else { return Ok(None) };
    let bad = || QueryError::Api(ApiError::Invalid("version musí být celé číslo.".into()));
    if !v.ops.is_empty() || v.plain.len() != 1 {
        return Err(bad());
    }
    let s = v.plain[0].trim();
    if s.is_empty() {
        return Err(bad());
    }
    s.parse::<i32>().map(Some).map_err(|_| bad())
}

const RETRIEVE_FILTERS: &[FilterDef] = &[FilterDef { param: "version", kind: query::FKind::Ignore }];

/// `GET /admin/orders/:id` (+ `?version=`).
pub async fn retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    retrieve_kind(&state, &ORDERS, id, req).await
}

/// `GET /admin/draft-orders/:id`.
pub async fn draft_retrieve(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    retrieve_kind(&state, &DRAFTS, id, req).await
}

async fn retrieve_kind(state: &AppState, kind: &Kind, id: String, req: Request) -> Response {
    let raw = query_pairs(&req);
    let res: Result<Value, QueryError> = async {
        // Detail konceptu přijme jen `fields` (verzi validátor nezná).
        let p = query::parse(&raw, if kind.draft { &[] } else { RETRIEVE_FILTERS }, &[])?;
        let version = version_param(&p)?;
        let Some(plan) = plan(p.fields.as_deref(), false, kind.retrieve_defaults) else { return Err(QueryError::Unsupported) };
        // Detail objednávky filtruje jen id (vrátí i koncept), detail konceptu jen koncepty.
        let draft = if kind.draft { " and is_draft_order = true" } else { "" };
        let row = sqlx::query(&format!(r#"select * from "order" where id = $1 and deleted_at is null{draft}"#))
            .bind(&id)
            .fetch_optional(&state.db)
            .await
            .map_err(|e| QueryError::Api(e.into()))?;
        let Some(row) = row else {
            return Err(QueryError::Api(ApiError::NotFound(format!("Order id not found: {id}"))));
        };
        let mut out = build(state, vec![row_json(&row)], &plan, version, false).await.map_err(QueryError::Api)?;
        let mut m = Map::new();
        m.insert(kind.key.into(), out.pop().unwrap_or(Value::Null));
        Ok(Value::Object(m))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported(),
    }
}

/// `GET /admin/orders/:id/preview` — `previewOrderChange`: bez rozpracované změny
/// (`order_change` ve stavu `pending` / `requested`) je to objednávka z modulu
/// (`retrieveOrder`: položky, doprava, transakce, dobropisy, souhrn, součty i `raw_*`).
/// S rozpracovanou změnou náhled akcí počítá `order_engine::preview`.
pub async fn preview(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let res: Result<Value, QueryError> = async {
        // Validátor jako detail (`fields`, `version`), route je ale nepoužije.
        let p = query::parse(&raw, RETRIEVE_FILTERS, &[])?;
        version_param(&p)?;
        let pool = &state.db;
        let row = sqlx::query(r#"select * from "order" where id = $1 and deleted_at is null"#)
            .bind(&id)
            .fetch_optional(pool)
            .await
            .map_err(|e| QueryError::Api(e.into()))?;
        // `retrieveOrder` modulu objednávek.
        let Some(row) = row else { return Err(QueryError::Api(ApiError::NotFound(format!("Order with id: {id} was not found")))) };
        let active: bool = sqlx::query_scalar(
            "select exists(select 1 from order_change where order_id = $1 and status::text in ('pending', 'requested') and deleted_at is null)",
        )
        .bind(&id)
        .fetch_one(pool)
        .await
        .map_err(|e| QueryError::Api(e.into()))?;
        if active {
            // Náhled akcí rozpracované změny (`order_engine::preview`).
            let unknown = || {
                QueryError::Api(ApiError::message(
                    axum::http::StatusCode::NOT_IMPLEMENTED,
                    "Náhled téhle rozpracované změny objednávky Rust neumí (neznámá akce).",
                ))
            };
            return match crate::order_engine::preview::preview(pool, &id).await {
                Ok(Some(o)) => Ok(json!({ "order": Value::Object(o) })),
                Ok(None) => Err(unknown()),
                Err(crate::error::ApiError::Other(e)) => {
                    tracing::warn!(order_id = %id, error = %e, "náhled změny objednávky selhal");
                    Err(unknown())
                }
                Err(e) => Err(QueryError::Api(e)),
            };
        }
        let mut sel = Sel::default();
        for s in ["items", "items.tax_lines", "items.adjustments", "items.detail", "shipping_methods", "credit_lines", "summary"] {
            add(&mut sel, s, true);
        }
        let l = Loads::from_sel(&sel, true);
        let mut rows = vec![row_json(&row)];
        model::load_module(pool, &mut rows, &l, None).await.map_err(QueryError::Api)?;
        let mut o = rows.pop().unwrap_or_default();
        // Transakce všech verzí (vztah bez verze), cizí klíče na vratku / výměnu / reklamaci jako `{id}`.
        let mut trx: Vec<Value> = Vec::new();
        for r in sqlx::query("select * from order_transaction where order_id = $1 and deleted_at is null order by id")
            .bind(&id)
            .fetch_all(pool)
            .await
            .map_err(|e| QueryError::Api(e.into()))?
        {
            let mut t = row_json(&r);
            totals::normalize_raw(&mut t);
            for (rel, fk) in [("return", "return_id"), ("exchange", "exchange_id"), ("claim", "claim_id")] {
                let v = t.get(fk).and_then(Value::as_str).map(|i| json!({ "id": i })).unwrap_or(Value::Null);
                t.insert(rel.into(), v);
            }
            trx.push(Value::Object(t));
        }
        o.insert("transactions".into(), Value::Array(trx));
        totals::decorate(&mut o);
        // Z řádku objednávky jen pole, která `previewOrderChange` vybírá.
        for c in ORDER_COLUMNS {
            if !matches!(*c, "id" | "version" | "email" | "summary") {
                o.remove(*c);
            }
        }
        Ok(json!({ "order": Value::Object(o) }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported(),
    }
}

/// `defaultAdminRetrieveOrderChangesFields`.
const CHANGE_DEFAULTS: &[&str] = &[
    "id", "order_id", "return_id", "claim_id", "exchange_id", "version", "change_type", "*actions", "description", "status", "internal_note",
    "created_by", "requested_by", "requested_at", "confirmed_by", "confirmed_at", "declined_by", "declined_reason", "metadata", "declined_at",
    "canceled_by", "canceled_at", "created_at", "updated_at", "carry_over_promotions",
];

const CHANGE_FILTERS: &[FilterDef] =
    &[text("id"), text("status"), text("change_type"), date("created_at"), date("updated_at"), date("deleted_at")];

/// `GET /admin/orders/:id/changes` — všechny změny objednávky (bez stránkování).
pub async fn changes(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let res: Result<Value, QueryError> = async {
        let p = query::parse(&raw, CHANGE_FILTERS, &[])?;
        let ent = graph::entity("order_change");
        let mut w = query::Where::new(ent, "t", false);
        let b = w.bind_str(id.clone());
        w.and(format!("t.order_id = {b}"));
        query::apply(&mut w, ent, "t", &p, CHANGE_FILTERS)?;
        let sql = format!("select t.* from order_change t where {} order by t.id asc", w.sql);
        let mut rows: Vec<Row> = w.query(&sql).fetch_all(&state.db).await.map_err(|e| QueryError::Api(e.into()))?.iter().map(row_json).collect();
        let mut sel = fields::parse(p.fields.as_deref(), CHANGE_DEFAULTS);
        graph::normalize(ent, &mut sel);
        graph::attach(&state.db, ent, &mut rows, &sel, Vec::new(), Opts::default()).await.map_err(QueryError::Api)?;
        let out: Vec<Value> = rows.into_iter().map(|r| model::project(&Value::Object(r), &sel)).collect();
        Ok(json!({ "order_changes": out }))
    }
    .await;
    match res {
        Ok(v) => Json(v).into_response(),
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => unsupported(),
    }
}

/// `GET /admin/orders/:id/delay` (projekt, `lib/order-delay.ts`): oznámená zpoždění
/// z `order.metadata.order_delays`; objednávka, která není, = prázdný seznam.
pub async fn delay(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let meta: Option<Option<Value>> =
        sqlx::query_scalar(r#"select metadata from "order" where id = $1 and deleted_at is null"#).bind(&id).fetch_optional(&state.db).await?;
    let delays = meta.flatten().and_then(|m| m.get("order_delays").cloned()).filter(Value::is_array).unwrap_or_else(|| json!([]));
    Ok(Json(json!({ "delays": delays })))
}
