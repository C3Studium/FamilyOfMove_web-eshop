//! Produkty+ / Sklad — seznamy a statistiky (`backend/src/api/admin/workbench/**`, admin díl 5):
//!
//! - `GET /admin/workbench/products` — řádek na výrobek (sklad, přání, recenze, prodeje
//!   za 30 dní, zakázkový profil, druh, kolekce z kategorií),
//! - `GET /admin/workbench/products/statistics` — souhrn katalogu, zakázek a prodejů,
//! - `GET /admin/workbench/inventory` (+ `/statistics`) — `getInventoryAlerts` s čekajícími
//!   a přáními, hodnota skladu,
//! - `GET /admin/workbench/product-sales` — slevy u výrobků s cenou před a po.
//!
//! Čísla jako v JS (`Number`, `Math.round`, součty v pořadí řádků). `?expert=1` (surová data
//! z `query.graph`) → Medusa.

use std::{
    collections::HashMap,
    sync::Arc,
};

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row as _};

use super::{
    merchant_orders::{jn, js_number, product_link, round2},
    workbench::{inventory_alerts, Alert},
};
use crate::{
    db::{iso, row_json},
    error::ApiResult,
    jobs::{discountable::sale_state, watches::cs_compare},
    provoz::customer_email::{line_quantity_of, to_number},
    store::catalog::query_pairs,
    AppState,
};

// ── parametry jako v JS ──────────────────────────────────────────────────────────

/// `req.query[key]` jako hodnota Express (`qs`): jeden výskyt = text, víc = pole.
pub fn qv(raw: &[(String, String)], key: &str) -> Option<Value> {
    let vals: Vec<&String> = raw.iter().filter(|(k, _)| k == key || k == &format!("{key}[]")).map(|(_, v)| v).collect();
    match vals.as_slice() {
        [] => None,
        [one] if !raw.iter().any(|(k, _)| k == &format!("{key}[]")) => Some(Value::String((*one).clone())),
        many => Some(Value::Array(many.iter().map(|v| Value::String((*v).clone())).collect())),
    }
}

/// `Number(req.query[key]) || fallback`.
pub fn num_or(raw: &[(String, String)], key: &str, fallback: f64) -> f64 {
    let n = js_number(qv(raw, key).as_ref());
    if n.is_nan() || n == 0.0 {
        fallback
    } else {
        n
    }
}

/// `typeof req.query[key] === "string" ? … : null`.
pub fn qs<'a>(raw: &'a [(String, String)], key: &str) -> Option<String> {
    match qv(raw, key) {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}

/// `Array.prototype.slice(start, end)` (čísla jako v JS, ořez na celé).
pub fn js_slice<T: Clone>(v: &[T], start: f64, end: f64) -> Vec<T> {
    let len = v.len() as f64;
    let norm = |x: f64| -> usize {
        let x = if x.is_nan() { 0.0 } else { x.trunc() };
        let x = if x < 0.0 { (len + x).max(0.0) } else { x.min(len) };
        x as usize
    };
    let (s, e) = (norm(start), norm(end));
    if s >= e {
        vec![]
    } else {
        v[s..e].to_vec()
    }
}

/// Číslo pro JSON odpověď (`limit`/`offset` jak je JS spočítal).
pub fn jnum(v: f64) -> Value {
    jn(v)
}

fn expert(raw: &[(String, String)]) -> bool {
    qs(raw, "expert").as_deref() == Some("1")
}

fn dec(r: &sqlx::postgres::PgRow, c: &str) -> Option<f64> {
    r.try_get::<Option<rust_decimal::Decimal>, _>(c).ok().flatten().map(|d| d.to_string().parse::<f64>().unwrap_or(0.0))
}

// ── společné načítání ───────────────────────────────────────────────────────────

/// Výrobek z `query.graph` (jen pole, která seznamy čtou).
pub struct GProduct {
    pub id: String,
    pub title: Option<String>,
    pub handle: Option<String>,
    pub status: Option<String>,
    pub thumbnail: Option<String>,
    pub metadata: Option<Value>,
    pub collection: Option<(String, Option<String>)>,
    /// (id, name, metadata)
    pub categories: Vec<(String, Option<String>, Option<Value>)>,
    pub variants: Vec<GVariant>,
}

pub struct GVariant {
    pub id: String,
    pub title: Option<String>,
    pub sku: Option<String>,
    /// Všechny ceny sady (i ceníků): (amount, currency_code, price_list_id, rules_count).
    pub prices: Vec<(f64, String, Option<String>, i64)>,
}

impl GVariant {
    /// `prices.find(czk)` — první cena v Kč (i z ceníku, jako `query.graph`).
    pub fn first_czk(&self) -> Option<f64> {
        self.prices.iter().find(|p| p.1.to_lowercase() == "czk").map(|p| p.0)
    }
}

/// `query.graph({entity: "product", …})` — výrobky (bez smazaných), provedení a ceny.
pub async fn load_products(pool: &PgPool, ids: Option<&[String]>, take: i64) -> ApiResult<Vec<GProduct>> {
    let rows = match ids {
        Some(ids) => sqlx::query("select id, title, handle, status::text as status, thumbnail, metadata, collection_id from product where deleted_at is null and id = any($1) order by id").bind(ids).fetch_all(pool).await?,
        None => sqlx::query(&format!("select id, title, handle, status::text as status, thumbnail, metadata, collection_id from product where deleted_at is null order by id limit {take}")).fetch_all(pool).await?,
    };
    let pids: Vec<String> = rows.iter().map(|r| r.get("id")).collect();
    let collections: HashMap<String, Option<String>> = sqlx::query("select id, title from product_collection where deleted_at is null")
        .fetch_all(pool)
        .await?
        .iter()
        .map(|r| (r.get("id"), r.get("title")))
        .collect();
    let mut cats: HashMap<String, Vec<(String, Option<String>, Option<Value>)>> = HashMap::new();
    // Pořadí kategorií a provedení výrobku Medusa neurčuje (dotaz bez `order by`) — rozhoduje
    // plán dotazu (index vrací řádky podle kořene HOT řetězce, ne podle `ctid`, takže úprava
    // provedení pořadí změní jinak než `order by ctid`). Proto přesně týž text dotazu se
    // seznamem literálů jako MikroORM (`catalog::lit_list`, výrobky podle id) — Postgres
    // zvolí tentýž plán. Text ověřen v logu Postgresu (`log_min_duration_statement = 0`).
    let lits = crate::store::catalog::lit_list(&pids);
    if !pids.is_empty() {
        let sql = format!(
            r#"select "p0"."product_category_id", "p0"."product_id", "p1"."id" as "p1__id", "p1"."name" as "p1__name", "p1"."metadata" as "p1__metadata" from "product_category_product" as "p0" inner join "product_category" as "p1" on "p0"."product_category_id" = "p1"."id" inner join "product" as "p2" on "p0"."product_id" = "p2"."id" left join "product_collection" as "p3" on "p2"."collection_id" = "p3"."id" and "p3"."deleted_at" is null where "p0"."product_id" in ({lits}) and "p1"."deleted_at" is null"#
        );
        for r in sqlx::query(&sql).persistent(false).fetch_all(pool).await? {
            cats.entry(r.get("product_id")).or_default().push((r.get("p1__id"), r.get("p1__name"), r.get("p1__metadata")));
        }
    }
    let vrows = if pids.is_empty() {
        vec![]
    } else {
        let sql = format!(r#"select "p0"."id", "p0"."title", "p0"."sku", "p0"."product_id" as "product_id" from "product_variant" as "p0" where "p0"."deleted_at" is null and "p0"."product_id" in ({lits})"#);
        sqlx::query(&sql).persistent(false).fetch_all(pool).await?
    };
    let vids: Vec<String> = vrows.iter().map(|r| r.get("id")).collect();
    let mut prices: HashMap<String, Vec<(f64, String, Option<String>, i64)>> = HashMap::new();
    for r in sqlx::query(
        "select vps.variant_id, p.amount, p.currency_code, p.price_list_id, p.rules_count from product_variant_price_set vps
           join price p on p.price_set_id = vps.price_set_id and p.deleted_at is null
          where vps.variant_id = any($1) and vps.deleted_at is null order by p.price_list_id is not null, p.id",
    )
    .bind(&vids)
    .fetch_all(pool)
    .await?
    {
        prices.entry(r.get("variant_id")).or_default().push((
            dec(&r, "amount").unwrap_or(0.0),
            r.get::<Option<String>, _>("currency_code").unwrap_or_default(),
            r.get("price_list_id"),
            r.try_get::<Option<i32>, _>("rules_count").ok().flatten().map(i64::from).unwrap_or(0),
        ));
    }
    let mut variants: HashMap<String, Vec<GVariant>> = HashMap::new();
    for r in &vrows {
        let id: String = r.get("id");
        let p = prices.remove(&id).unwrap_or_default();
        variants.entry(r.get("product_id")).or_default().push(GVariant { id, title: r.get("title"), sku: r.get("sku"), prices: p });
    }
    Ok(rows
        .iter()
        .map(|r| {
            let id: String = r.get("id");
            let cid: Option<String> = r.get("collection_id");
            GProduct {
                title: r.get("title"),
                handle: r.get("handle"),
                status: r.get("status"),
                thumbnail: r.get("thumbnail"),
                metadata: r.get("metadata"),
                collection: cid.and_then(|c| collections.get(&c).map(|t| (c.clone(), t.clone()))),
                categories: cats.remove(&id).unwrap_or_default(),
                variants: variants.remove(&id).unwrap_or_default(),
                id,
            }
        })
        .collect())
}

/// Moduly projektu: řádky tabulky bez smazaných, `order by id` (výchozí řazení modulů).
pub async fn module_rows(pool: &PgPool, table: &str, cond: &str) -> ApiResult<Vec<Value>> {
    let sql = format!("select * from \"{table}\" where deleted_at is null{} order by id", if cond.is_empty() { String::new() } else { format!(" and {cond}") });
    Ok(sqlx::query(&sql).fetch_all(pool).await?.iter().map(|r| Value::Object(row_json(r))).collect())
}

/// `listProductionPaymentRequests({production_order_id})` po zakázkách.
pub async fn requests_by_production(pool: &PgPool, ids: &[String]) -> ApiResult<HashMap<String, Vec<Value>>> {
    let mut out: HashMap<String, Vec<Value>> = HashMap::new();
    if ids.is_empty() {
        return Ok(out);
    }
    for r in sqlx::query("select * from production_payment_request where production_order_id = any($1) and deleted_at is null order by id").bind(ids).fetch_all(pool).await? {
        let v = Value::Object(row_json(&r));
        let k = v.get("production_order_id").and_then(Value::as_str).unwrap_or_default().to_string();
        out.entry(k).or_default().push(v);
    }
    Ok(out)
}

/// `outstandingFor(production, requests)` — `roundMoney(max(0, productionOutstanding))`.
pub fn outstanding_for(po: &Value, requests: &[Value]) -> f64 {
    let mut p = po.clone();
    if let Some(m) = p.as_object_mut() {
        m.insert("payment_requests".into(), Value::Array(requests.to_vec()));
    }
    round2(super::merchant_orders::production_outstanding(Some(&p)).max(0.0))
}

/// Bundle → výrobek (`bundle.product`): výrobek → (id balíčku, název), poslední vyhrává.
pub async fn bundle_by_product(pool: &PgPool) -> ApiResult<(HashMap<String, (String, Option<String>)>, Vec<(String, Option<String>)>)> {
    let bundles = sqlx::query("select id, title from bundle where deleted_at is null order by id").fetch_all(pool).await?;
    let links = sqlx::query("select bundle_id, product_id from bundledproduct_bundle_product_product where deleted_at is null order by id").fetch_all(pool).await?;
    let mut by_product = HashMap::new();
    let mut list = vec![];
    for b in &bundles {
        let id: String = b.get("id");
        let title: Option<String> = b.get("title");
        list.push((id.clone(), title.clone()));
        for l in links.iter().filter(|l| l.get::<String, _>("bundle_id") == id) {
            by_product.insert(l.get::<String, _>("product_id"), (id.clone(), title.clone()));
        }
    }
    Ok((by_product, list))
}

fn meta_get<'a>(m: Option<&'a Value>, k: &str) -> Option<&'a Value> {
    m.and_then(|m| m.get(k))
}

fn is_clearance(meta: Option<&Value>) -> bool {
    meta_get(meta, "clearance") == Some(&Value::Bool(true))
}

/// `shippingClassOf(metadata)`.
fn shipping_class(meta: Option<&Value>) -> &'static str {
    let stored = match meta_get(meta, "shipping_class") {
        None | Some(Value::Null) => String::new(),
        Some(v) => crate::body::js_string(v),
    };
    match stored.as_str() {
        "male" => "male",
        "velke" => "velke",
        "poukaz" => "poukaz",
        _ => {
            if is_voucher_meta(meta) {
                "poukaz"
            } else {
                "male"
            }
        }
    }
}

/// `isVoucherMeta` = `isGiftVoucherProduct`.
fn is_voucher_meta(meta: Option<&Value>) -> bool {
    crate::cart::project::is_gift_voucher_product(meta)
}

/// Položky objednávek od data (`items.product_id` + množství přes detail): (order created_at, product_id, quantity, total?, unit_price, metadata).
pub struct ScanLine {
    pub created_at: String,
    pub product_id: Option<String>,
    pub quantity: f64,
    pub unit_price: f64,
    pub metadata: Option<Value>,
}

/// `query.graph({entity: "order", fields: [items.product_id, …], filters: {created_at: {$gte}}, take})`.
pub async fn order_lines_since(pool: &PgPool, since: DateTime<Utc>, take: i64, newest_first: bool) -> ApiResult<(usize, Vec<ScanLine>)> {
    let ord = if newest_first { "created_at desc" } else { "id" };
    let orders = sqlx::query(&format!(r#"select id, created_at, version from "order" where deleted_at is null and created_at >= $1 order by {ord} limit {take}"#))
        .bind(since)
        .fetch_all(pool)
        .await?;
    let ids: Vec<String> = orders.iter().map(|r| r.get("id")).collect();
    let lines = sqlx::query(
        r#"select oi.order_id, li.product_id, oi.quantity, li.unit_price, li.metadata
             from "order" o join order_item oi on oi.order_id = o.id and oi.version = o.version and oi.deleted_at is null
             join order_line_item li on li.id = oi.item_id and li.deleted_at is null
            where o.id = any($1) order by oi.order_id, li.created_at, li.id"#,
    )
    .bind(&ids)
    .fetch_all(pool)
    .await?;
    let mut by_order: HashMap<String, Vec<ScanLine>> = HashMap::new();
    for l in &lines {
        let oid: String = l.get("order_id");
        by_order.entry(oid.clone()).or_default().push(ScanLine {
            created_at: String::new(),
            product_id: l.get("product_id"),
            quantity: dec(l, "quantity").unwrap_or(0.0),
            unit_price: dec(l, "unit_price").unwrap_or(0.0),
            metadata: l.get("metadata"),
        });
    }
    let mut out = vec![];
    for o in &orders {
        let id: String = o.get("id");
        let at: DateTime<Utc> = o.get("created_at");
        for mut l in by_order.remove(&id).unwrap_or_default() {
            l.created_at = iso(at);
            out.push(l);
        }
    }
    Ok((orders.len(), out))
}

fn quantity_of(l: &ScanLine) -> f64 {
    line_quantity_of(&json!({ "quantity": l.quantity }))
}

// ── GET /admin/workbench/products ───────────────────────────────────────────────

pub async fn products(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    match products_inner(&state, &raw).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn products_inner(state: &AppState, raw: &[(String, String)]) -> ApiResult<Value> {
    let pool = &state.db;
    let limit = num_or(raw, "limit", 200.0).min(5000.0);
    let offset = num_or(raw, "offset", 0.0).max(0.0);
    let search = qs(raw, "q").map(|q| q.trim().to_lowercase());
    let since = Utc::now() - Duration::days(30);

    let collection_titles: HashMap<String, Option<String>> =
        sqlx::query("select id, title from product_collection where deleted_at is null").fetch_all(pool).await?.iter().map(|r| (r.get("id"), r.get("title"))).collect();
    let coll_of = |v: Option<&Value>| -> Option<String> { v.and_then(Value::as_str).and_then(|id| collection_titles.get(id).cloned().flatten()) };

    let products = load_products(pool, None, 5000).await?;
    let (low, out, ok, _) = inventory_alerts(pool).await?;
    let mut avail: HashMap<String, f64> = HashMap::new();
    let mut st: HashMap<String, &'static str> = HashMap::new();
    for (bucket, rows) in [("low", &low), ("out", &out), ("ok", &ok)] {
        for r in rows.iter() {
            st.insert(r.variant_id.clone(), bucket);
            avail.insert(r.variant_id.clone(), r.available);
        }
    }
    let profiles = module_rows(pool, "product_production_profile", "").await?;
    let profile_by: HashMap<String, Value> = profiles.into_iter().map(|p| (p["product_id"].as_str().unwrap_or_default().to_string(), p)).collect();
    let wishlist: HashMap<String, i64> = count_by(pool, "select product_variant_id k from wishlist_item where deleted_at is null").await?;
    let mut review_stats: HashMap<String, (i64, f64)> = HashMap::new();
    for r in sqlx::query("select product_id, rating from review where deleted_at is null and status = 'schváleno' order by id").fetch_all(pool).await? {
        let e = review_stats.entry(r.get::<Option<String>, _>("product_id").unwrap_or_default()).or_insert((0, 0.0));
        e.0 += 1;
        e.1 += rating_of(&r);
    }
    let (_, lines) = order_lines_since(pool, since, 1000, false).await?;
    let mut sold30: HashMap<String, f64> = HashMap::new();
    for l in &lines {
        if let Some(p) = l.product_id.as_ref().filter(|p| !p.is_empty()) {
            *sold30.entry(p.clone()).or_insert(0.0) += quantity_of(l);
        }
    }
    let (bundle_by, _) = bundle_by_product(pool).await?;

    let mut rows: Vec<(bool, &'static str, Value)> = vec![];
    for p in &products {
        if let Some(q) = &search {
            let t = p.title.as_deref().map(str::to_lowercase).is_some_and(|t| t.contains(q.as_str()));
            let h = p.handle.as_deref().map(str::to_lowercase).is_some_and(|h| h.contains(q.as_str()));
            if !q.is_empty() && !t && !h {
                continue;
            }
        }
        let variants: Vec<Value> = p
            .variants
            .iter()
            .map(|v| {
                json!({
                    "id": v.id,
                    "title": v.title,
                    "sku": v.sku,
                    "price_czk": v.first_czk().map(jn),
                    "available": avail.get(&v.id).map(|a| jn(*a)),
                    "stock_state": st.get(&v.id),
                    "wishlist_count": wishlist.get(&v.id).copied().unwrap_or(0),
                })
            })
            .collect();
        let profile = profile_by.get(&p.id);
        let stats = review_stats.get(&p.id);
        let bundle = bundle_by.get(&p.id);
        let meta = p.metadata.as_ref();
        let clearance = is_clearance(meta);
        let kind = if profile.is_some_and(|x| x.get("enabled") == Some(&Value::Bool(true))) {
            "zakazka"
        } else if bundle.is_some() {
            "balicek"
        } else if clearance {
            "poskozene"
        } else {
            "bezne"
        };
        let total_wishlist: i64 = variants.iter().map(|v| v["wishlist_count"].as_i64().unwrap_or(0)).sum();
        let truthy = |k: &str| super::merchant_orders::truthy(meta_get(meta, k));
        let mut collections: Vec<String> = vec![];
        for t in std::iter::once(p.collection.as_ref().and_then(|c| c.1.clone())).chain(p.categories.iter().map(|c| coll_of(c.2.as_ref().and_then(|m| m.get("collection_id"))))) {
            if let Some(t) = t.filter(|t| !t.is_empty()) {
                if !collections.contains(&t) {
                    collections.push(t);
                }
            }
        }
        let mut cat_coll = Map::new();
        for c in &p.categories {
            let key = c.1.clone().unwrap_or_else(|| "null".into());
            cat_coll.insert(key, json!(coll_of(c.2.as_ref().and_then(|m| m.get("collection_id")))));
        }
        let production = profile.map(|pr| {
            json!({
                "enabled": pr.get("enabled"),
                "deposit_floor_percentage": pr.get("default_deposit_percentage"),
                "allow_full_prepayment": pr.get("allow_full_prepayment") != Some(&Value::Bool(false)),
                "production_time_min_days": pr.get("production_time_min_days"),
                "production_time_max_days": pr.get("production_time_max_days"),
                "specification_required": pr.get("specification_required"),
            })
        });
        let archived = truthy("archived");
        let row = json!({
            "id": p.id,
            "title": p.title,
            "handle": p.handle,
            "status": p.status,
            "kind": kind,
            "cod_allowed": meta_get(meta, "cod_allowed") != Some(&Value::Bool(false)),
            "archived": archived,
            "fragile": truthy("fragile"),
            "packaging_price": meta_get(meta, "packaging_price").filter(|v| v.is_number()),
            "bundle": bundle.map(|(id, t)| json!({ "id": id, "title": t })),
            "clearance": clearance,
            "no_promo": truthy("no_promo"),
            "frost_resistant": truthy("frost_resistant"),
            "shipping_class": shipping_class(meta),
            "store_url": if p.status.as_deref() == Some("published") { json!(product_link(&state.cfg, p.handle.as_deref())) } else { Value::Null },
            "thumbnail": p.thumbnail,
            "collection": p.collection.as_ref().and_then(|c| c.1.clone()),
            "collection_id": p.collection.as_ref().map(|c| c.0.clone()),
            "collections": collections,
            "category_collections": cat_coll,
            "category_refs": p.categories.iter().map(|c| json!({ "id": c.0, "name": c.1 })).collect::<Vec<_>>(),
            "categories": p.categories.iter().map(|c| json!(c.1)).collect::<Vec<_>>(),
            "variants": variants,
            "sold_30d": jn(sold30.get(&p.id).copied().unwrap_or(0.0)),
            "wishlist_count": total_wishlist,
            "review_count": stats.map(|s| s.0).unwrap_or(0),
            "review_average": stats.filter(|s| s.0 > 0).map(|s| jn(((s.1 / s.0 as f64) * 10.0 + 0.5).floor() / 10.0)),
            "production": production,
        });
        rows.push((archived, kind, row));
    }
    let wants_archived = qs(raw, "archived").as_deref() == Some("1");
    let live: Vec<&(bool, &str, Value)> = rows.iter().filter(|r| r.0 == wants_archived).collect();
    let kind_filter = qs(raw, "kind");
    let filtered: Vec<Value> = live.iter().filter(|r| kind_filter.as_deref().is_none_or(|k| r.1 == k)).map(|r| r.2.clone()).collect();
    let mut page = js_slice(&filtered, offset, offset + limit);
    // `expert=1`: u řádku i výrobek, jak ho vrátil `query.graph`, s profilem zakázky.
    if expert(raw) {
        let ids: Vec<String> = page.iter().filter_map(|p| p.get("id").and_then(Value::as_str).map(String::from)).collect();
        let graph_rows = expert_products(pool, &ids).await?;
        for p in page.iter_mut() {
            let id = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
            let mut rawp = graph_rows.get(&id).cloned().unwrap_or_default();
            rawp.insert("profile".into(), profile_by.get(&id).cloned().unwrap_or(Value::Null));
            if let Some(o) = p.as_object_mut() {
                o.insert("raw".into(), Value::Object(rawp));
            }
        }
    }
    let kinds = |k: &str| live.iter().filter(|r| r.1 == k).count();
    Ok(json!({
        "products": page,
        "count": filtered.len(),
        "truncated": page.len() < filtered.len(),
        "kinds": { "bezne": kinds("bezne"), "zakazka": kinds("zakazka"), "balicek": kinds("balicek"), "poskozene": kinds("poskozene") },
        "archived_count": rows.iter().filter(|r| r.0).count(),
        "limit": jnum(limit),
        "offset": jnum(offset),
    }))
}

/// Výrobky s poli `query.graph` seznamu Produkty+ (pro `expert=1`).
async fn expert_products(pool: &PgPool, ids: &[String]) -> ApiResult<HashMap<String, Map<String, Value>>> {
    const FIELDS: &str = "id,title,handle,status,thumbnail,created_at,metadata,collection.id,collection.title,categories.id,categories.name,categories.metadata,variants.id,variants.title,variants.sku,variants.prices.amount,variants.prices.currency_code";
    let ent = super::graph::entity("product");
    let mut sel = crate::fields::parse(Some(FIELDS), &[]);
    super::graph::normalize(ent, &mut sel);
    let mut rows: Vec<super::graph::Row> = sqlx::query("select * from product where id = any($1) and deleted_at is null")
        .bind(ids)
        .fetch_all(pool)
        .await?
        .iter()
        .map(crate::db::row_json)
        .collect();
    super::graph::attach(pool, ent, &mut rows, &sel, Vec::new(), super::graph::Opts::default()).await?;
    Ok(rows
        .into_iter()
        .filter_map(|r| match crate::fields::project(&Value::Object(r), &sel) {
            Value::Object(mut m) => {
                // `variants.prices.amount/currency_code` v `query.graph` = jen tato pole + `id`
                // (admin výrobku tvar cen rozšiřuje, tady ne).
                if let Some(Value::Array(vs)) = m.get_mut("variants") {
                    for v in vs.iter_mut() {
                        if let Some(Value::Array(ps)) = v.get_mut("prices") {
                            for p in ps.iter_mut() {
                                let keep = json!({ "amount": p.get("amount"), "currency_code": p.get("currency_code"), "id": p.get("id") });
                                *p = keep;
                            }
                        }
                    }
                }
                Some((m.get("id").and_then(Value::as_str).unwrap_or("").to_string(), m))
            }
            _ => None,
        })
        .collect())
}

async fn count_by(pool: &PgPool, sql: &str) -> ApiResult<HashMap<String, i64>> {
    let mut m = HashMap::new();
    for r in sqlx::query(sql).fetch_all(pool).await? {
        *m.entry(r.get::<Option<String>, _>("k").unwrap_or_else(|| "undefined".into())).or_insert(0) += 1;
    }
    Ok(m)
}

fn rating_of(r: &sqlx::postgres::PgRow) -> f64 {
    r.try_get::<Option<i32>, _>("rating").ok().flatten().map(f64::from).or_else(|| dec(r, "rating")).unwrap_or(0.0)
}

// ── GET /admin/workbench/products/statistics ────────────────────────────────────

pub async fn product_statistics(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let now = Utc::now();
    let year_ago = years_back(now, 1);
    let products = load_products(pool, None, 1000).await?;
    let (low, out, ok, _) = inventory_alerts(pool).await?;
    let profiles = module_rows(pool, "product_production_profile", "").await?;
    let profile_by: HashMap<String, Value> = profiles.iter().map(|p| (p["product_id"].as_str().unwrap_or_default().to_string(), p.clone())).collect();
    let production_orders = module_rows(pool, "production_order", "").await?;
    let reviews = sqlx::query("select status, rating from review where deleted_at is null order by id").fetch_all(pool).await?;
    let wishlist_items = sqlx::query("select product_variant_id from wishlist_item where deleted_at is null order by id").fetch_all(pool).await?;
    let (bundle_by, bundles) = bundle_by_product(pool).await?;
    let (scanned, lines) = order_lines_since(pool, year_ago, 1000, true).await?;

    let title_by: HashMap<&str, Option<&str>> = products.iter().map(|p| (p.id.as_str(), p.title.as_deref())).collect();
    let bundle_title: HashMap<&str, Option<&str>> = bundles.iter().map(|b| (b.0.as_str(), b.1.as_deref())).collect();

    let (mut bezne, mut zakazka, mut balicek, mut poskozene, sold_out) = (0, 0, 0, 0, 0);
    let mut variant_to_product: HashMap<String, String> = HashMap::new();
    for p in &products {
        for v in &p.variants {
            variant_to_product.insert(v.id.clone(), p.id.clone());
        }
        if profile_by.get(&p.id).is_some_and(|x| x.get("enabled") == Some(&Value::Bool(true))) {
            zakazka += 1;
        } else if bundle_by.contains_key(&p.id) {
            balicek += 1;
        } else if is_clearance(p.metadata.as_ref()) {
            // `isSoldOut` dostane jen `{available}` bez `manage_inventory` → nikdy
            // vyprodané (počet čekajících na stažení je v Meduse vždy 0).
            poskozene += 1;
        } else {
            bezne += 1;
        }
    }

    // Prodeje: `String(order.created_at) < since.toISOString()` srovnává text Date
    // („Sat Dec 05 …“) s ISO — nikdy neplatí, takže 30 i 365 dní = všechny načtené.
    let mut sellers: Vec<(String, f64, f64)> = vec![];
    for l in &lines {
        let Some(pid) = l.product_id.as_ref().filter(|p| !p.is_empty()) else { continue };
        let rev = revenue_of(l);
        match sellers.iter_mut().find(|s| &s.0 == pid) {
            Some(s) => {
                s.1 += quantity_of(l);
                s.2 = round2(s.2 + rev);
            }
            None => sellers.push((pid.clone(), quantity_of(l), round2(rev))),
        }
    }
    let mut top = sellers.clone();
    top.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let top: Vec<Value> = top
        .iter()
        .take(10)
        .map(|s| json!({ "product_id": s.0, "qty": jn(s.1), "revenue": jn(s.2), "title": title_by.get(s.0.as_str()).map(|t| json!(t)).unwrap_or(json!(s.0)) }))
        .collect();

    let po_ids: Vec<String> = production_orders.iter().filter_map(|p| p["id"].as_str().map(str::to_string)).collect();
    let reqs = requests_by_production(pool, &po_ids).await?;
    let mut by_stage = Map::new();
    let (mut outstanding, mut deposits) = (0.0, 0.0);
    for po in &production_orders {
        let stage = crate::body::js_string(po.get("stage").unwrap_or(&Value::Null));
        let n = by_stage.get(&stage).and_then(Value::as_i64).unwrap_or(0);
        by_stage.insert(stage, json!(n + 1));
        let r = reqs.get(po["id"].as_str().unwrap_or_default()).cloned().unwrap_or_default();
        outstanding = round2(outstanding + outstanding_for(po, &r));
        deposits = round2(deposits + r.iter().filter(|x| x["status"] == "paid").fold(0.0, |a, x| a + to_number(x.get("amount"))));
    }
    let floors: Vec<f64> = profiles
        .iter()
        .filter(|p| p.get("enabled") == Some(&Value::Bool(true)))
        .map(|p| {
            let n = js_number(p.get("default_deposit_percentage"));
            if n.is_nan() {
                0.0
            } else {
                n
            }
        })
        .collect();

    let mut bundle_sales: Vec<(String, f64, f64)> = vec![];
    for l in &lines {
        let Some(bid) = l.metadata.as_ref().and_then(|m| m.get("bundle_id")).filter(|b| super::merchant_orders::truthy(Some(b))) else { continue };
        let bid = crate::body::js_string(bid);
        let rev = revenue_of(l);
        match bundle_sales.iter_mut().find(|s| s.0 == bid) {
            Some(s) => {
                s.1 += quantity_of(l);
                s.2 = round2(s.2 + rev);
            }
            None => bundle_sales.push((bid, quantity_of(l), round2(rev))),
        }
    }
    bundle_sales.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let mut wish: Vec<(String, i64)> = vec![];
    for w in &wishlist_items {
        let Some(pid) = w.get::<Option<String>, _>("product_variant_id").and_then(|v| variant_to_product.get(&v).cloned()) else { continue };
        match wish.iter_mut().find(|x| x.0 == pid) {
            Some(x) => x.1 += 1,
            None => wish.push((pid, 1)),
        }
    }
    wish.sort_by(|a, b| b.1.cmp(&a.1));

    let approved: Vec<f64> = reviews.iter().filter(|r| r.get::<Option<String>, _>("status").as_deref() == Some("schváleno")).map(rating_of).collect();
    Ok(Json(json!({
        "kinds": { "bezne": bezne, "zakazka": zakazka, "balicek": balicek, "poskozene": poskozene },
        "stock": { "out": out.len(), "low": low.len(), "ok": ok.len() },
        "top_sellers_30d": top,
        "top_sellers_365d": top,
        "zakazky": {
            "total": production_orders.len(),
            "by_stage": by_stage,
            "outstanding_total": jn(outstanding),
            "deposits_paid": jn(deposits),
            "average_floor_percentage": if floors.is_empty() { Value::Null } else { jn((floors.iter().sum::<f64>() / floors.len() as f64 + 0.5).floor()) },
        },
        "bundles": bundle_sales.iter().map(|b| json!({ "id": b.0, "title": bundle_title.get(b.0.as_str()).map(|t| json!(t)).unwrap_or(json!(b.0)), "qty": jn(b.1), "revenue": jn(b.2) })).collect::<Vec<_>>(),
        "wishlist_top": wish.iter().take(10).map(|w| json!({ "product_id": w.0, "title": title_by.get(w.0.as_str()).map(|t| json!(t)).unwrap_or(json!(w.0)), "count": w.1 })).collect::<Vec<_>>(),
        "clearance": { "total": poskozene, "sold_out_awaiting_removal": sold_out },
        "reviews": {
            "total": reviews.len(),
            "approved": approved.len(),
            "average": if approved.is_empty() { Value::Null } else { jn(((approved.iter().sum::<f64>() / approved.len() as f64) * 10.0 + 0.5).floor() / 10.0) },
        },
        "orders_scanned": scanned,
    })))
}

/// `lineRevenueOf` — `items.total` z `query.graph` nechodí → cena × množství.
fn revenue_of(l: &ScanLine) -> f64 {
    l.unit_price * quantity_of(l)
}

// ── GET /admin/workbench/inventory (+ /statistics) ──────────────────────────────

pub(super) fn alert_json(a: &Alert) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("variant_id".into(), json!(a.variant_id));
    m.insert("variant_title".into(), json!(a.variant_title));
    m.insert("product_id".into(), json!(a.product_id));
    m.insert("product_title".into(), json!(a.product_title));
    m.insert("sku".into(), json!(a.sku));
    m.insert("inventory_item_id".into(), json!(a.inventory_item_id));
    m.insert("stocked".into(), jn(a.stocked));
    m.insert("reserved".into(), jn(a.reserved));
    m.insert("available".into(), jn(a.available));
    m.insert("threshold".into(), json!(a.threshold));
    m.insert("has_custom_threshold".into(), json!(a.custom));
    m.insert("location_id".into(), json!(a.location_id));
    m
}

pub async fn inventory(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let expert = expert(&raw);
    let r: ApiResult<Value> = async {
        let pool = &state.db;
        let (low, out, ok, default_threshold) = inventory_alerts(pool).await?;
        let waiting = count_by(pool, "select variant_id k from restock_subscription where deleted_at is null").await?;
        let total_waiting: i64 = waiting.values().sum();
        let wishlist = count_by(pool, "select product_variant_id k from wishlist_item where deleted_at is null").await?;
        let decorate = |rows: &[Alert]| -> Vec<Value> {
            let mut v: Vec<(i64, i64, Map<String, Value>)> = rows
                .iter()
                .map(|a| {
                    let w = waiting.get(&a.variant_id).copied().unwrap_or(0);
                    let l = wishlist.get(&a.variant_id).copied().unwrap_or(0);
                    let mut m = alert_json(a);
                    if expert {
                        m.insert("raw".into(), Value::Object(alert_json(a)));
                    }
                    m.insert("waiting_customers".into(), json!(w));
                    m.insert("wishlist_count".into(), json!(l));
                    (w, l, m)
                })
                .collect();
            v.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
            v.into_iter().map(|x| Value::Object(x.2)).collect()
        };
        Ok(json!({ "out": decorate(&out), "low": decorate(&low), "ok": decorate(&ok), "default_threshold": default_threshold, "waiting_total": total_waiting }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

pub async fn inventory_statistics(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let (low, out, ok, default_threshold) = inventory_alerts(pool).await?;
    let products = load_products(pool, None, 1000).await?;
    let mut price_by: HashMap<String, f64> = HashMap::new();
    for p in &products {
        for v in &p.variants {
            if let Some(c) = v.first_czk() {
                price_by.insert(v.id.clone(), c);
            }
        }
    }
    let waiting: i64 = sqlx::query_scalar("select count(*) from restock_subscription where deleted_at is null").fetch_one(pool).await?;
    let saves: i64 = sqlx::query_scalar("select count(*) from wishlist_item where deleted_at is null").fetch_one(pool).await?;
    let (mut pieces, mut value, mut unpriced) = (0.0, 0.0, 0);
    for row in low.iter().chain(ok.iter()) {
        let available = if row.available.is_nan() { 0.0 } else { row.available };
        pieces += available;
        match price_by.get(&row.variant_id) {
            None => unpriced += 1,
            Some(p) => value = round2(value + available * p),
        }
    }
    Ok(Json(json!({
        "pieces_in_stock": jn(pieces),
        "stock_value_czk": jn(value),
        "unpriced_variants": unpriced,
        "variants": { "out": out.len(), "low": low.len(), "ok": ok.len() },
        "demand": { "waiting_customers": waiting, "wishlist_saves": saves },
        "default_threshold": default_threshold,
    })))
}

// ── GET /admin/workbench/product-sales ──────────────────────────────────────────

/// `loadSaleLists` — všechny slevy u výrobků (`parseSaleDescription`), v pořadí ceníků.
pub async fn load_sales(pool: &PgPool) -> ApiResult<Vec<Map<String, Value>>> {
    let rows = sqlx::query("select id, description, status::text as status, starts_at, ends_at from price_list where deleted_at is null order by id limit 1000").fetch_all(pool).await?;
    let now = Utc::now();
    let mut out = vec![];
    for r in rows {
        let Some((product_id, percent)) = parse_sale_description(r.get::<Option<String>, _>("description").as_deref()) else { continue };
        let status: String = r.get("status");
        let starts: Option<DateTime<Utc>> = r.get("starts_at");
        let ends: Option<DateTime<Utc>> = r.get("ends_at");
        let state = match sale_state(&status, starts, ends, now) {
            crate::jobs::discountable::SaleState::Off => "off",
            crate::jobs::discountable::SaleState::Scheduled => "scheduled",
            crate::jobs::discountable::SaleState::Running => "running",
            crate::jobs::discountable::SaleState::Ended => "ended",
        };
        let mut m = Map::new();
        m.insert("price_list_id".into(), json!(r.get::<String, _>("id")));
        m.insert("product_id".into(), json!(product_id));
        m.insert("percent".into(), jn(percent));
        m.insert("status".into(), json!(if status == "active" { "active" } else { "draft" }));
        m.insert("starts_at".into(), json!(starts.map(iso)));
        m.insert("ends_at".into(), json!(ends.map(iso)));
        m.insert("state".into(), json!(state));
        out.push(m);
    }
    Ok(out)
}

/// `parseSaleDescription` → (id výrobku, procenta).
pub fn parse_sale_description(desc: Option<&str>) -> Option<(String, f64)> {
    let rest = desc?.strip_prefix("shop:product-sale:")?;
    let split = rest.rfind(':').filter(|i| *i > 0)?;
    let pct = rest[split + 1..].trim();
    let percent: f64 = if pct.is_empty() { 0.0 } else { pct.parse().unwrap_or(f64::NAN) };
    (percent.is_finite() && percent > 0.0).then(|| (rest[..split].to_string(), percent))
}

pub async fn product_sales(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let sales = load_sales(pool).await?;
    if sales.is_empty() {
        return Ok(Json(json!({ "sales": [] })));
    }
    let mut ids: Vec<String> = vec![];
    for s in &sales {
        let id = s["product_id"].as_str().unwrap_or_default().to_string();
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    let products = load_products(pool, Some(&ids), 0).await?;
    let by_id: HashMap<&str, &GProduct> = products.iter().map(|p| (p.id.as_str(), p)).collect();
    let rank = |s: &str| match s {
        "running" => 0,
        "scheduled" => 1,
        "off" => 2,
        _ => 3,
    };
    let mut rows: Vec<(i32, String, Value)> = vec![];
    for s in &sales {
        let Some(p) = by_id.get(s["product_id"].as_str().unwrap_or_default()) else { continue };
        let czk: Vec<f64> = p
            .variants
            .iter()
            .flat_map(|v| v.prices.iter().filter(|x| x.2.is_none() && x.3 == 0).map(|x| (x.1.to_lowercase(), x.0)))
            .filter(|(c, a)| c == "czk" && *a > 0.0)
            .map(|(_, a)| a)
            .collect();
        let before = czk.iter().cloned().reduce(f64::min);
        let percent = s["percent"].as_f64().unwrap_or(0.0);
        let mut m = s.clone();
        m.insert("title".into(), json!(p.title));
        m.insert("thumbnail".into(), json!(p.thumbnail));
        m.insert("product_status".into(), json!(p.status));
        m.insert("price_before".into(), before.map(jn).unwrap_or(Value::Null));
        m.insert("price_after".into(), before.map(|b| jn(((b * (100.0 - percent)) / 100.0 + 0.5).floor().max(1.0))).unwrap_or(Value::Null));
        m.insert("variants_count".into(), json!(p.variants.len()));
        let title = p.title.clone().unwrap_or_else(|| "null".into());
        rows.push((rank(s["state"].as_str().unwrap_or_default()), title, Value::Object(m)));
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| cs_compare(&a.1, &b.1)));
    Ok(Json(json!({ "sales": rows.into_iter().map(|r| r.2).collect::<Vec<_>>() })))
}

/// `date.setFullYear(date.getFullYear() - n)` v UTC (29. 2. → 1. 3.).
pub fn years_back(now: DateTime<Utc>, n: i32) -> DateTime<Utc> {
    use chrono::{Datelike, NaiveDate};
    let (y, m, d) = (now.year() - n, now.month(), now.day());
    let date = NaiveDate::from_ymd_opt(y, m, d).unwrap_or_else(|| NaiveDate::from_ymd_opt(y, 3, 1).expect("1. 3."));
    date.and_time(now.time()).and_utc()
}

// ── GET /admin/workbench/storefront-check ───────────────────────────────────────

/// „Je obchod v pořádku?“ — nekoupitelné výrobky, doprava, zkušební ComGate, dostupnost
/// obchodu (HEAD na adresu obchodu, 4 s), dovolená.
pub async fn storefront_check(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let pool = &state.db;
    let mut problems: Vec<Value> = vec![];
    let push = |p: &mut Vec<Value>, text: String, path: Option<&str>, sev: &str| p.push(json!({ "text": text, "path": path, "severity": sev }));
    let ids: Vec<String> = sqlx::query_scalar("select id from product where deleted_at is null and status = 'published' order by id limit 500").fetch_all(pool).await?;
    let products = load_products(pool, Some(&ids), 0).await?;
    let mut unbuyable: Vec<(&str, String)> = vec![];
    for p in &products {
        if meta_get(p.metadata.as_ref(), "price_on_request") == Some(&Value::Bool(true)) {
            continue;
        }
        let priced = p.variants.iter().any(|v| v.prices.iter().any(|x| x.1.to_lowercase() == "czk"));
        if p.variants.is_empty() || !priced {
            unbuyable.push((p.id.as_str(), p.title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| "Bez názvu".into())));
        }
    }
    for (id, title) in unbuyable.iter().take(5) {
        push(&mut problems, format!("Produkt „{title}\" nejde koupit (chybí cena v Kč nebo varianty)."), Some(&format!("/products/{id}")), "bad");
    }
    if unbuyable.len() > 5 {
        push(&mut problems, format!("…a dalších {} zveřejněných produktů nejde koupit.", unbuyable.len() - 5), Some("/products"), "bad");
    }
    let providers: Vec<Option<String>> = sqlx::query_scalar("select provider_id from shipping_option where deleted_at is null order by id limit 100").fetch_all(pool).await?;
    if providers.is_empty() {
        push(&mut problems, "Neexistuje žádná možnost dopravy — objednávku nejde dokončit.".into(), Some("/settings/locations"), "bad");
    } else if !providers.iter().any(|p| p.as_deref().unwrap_or("").contains("pickup")) {
        push(&mut problems, "Osobní odběr zatím nemá možnost dopravy (zákazník ho v pokladně neuvidí).".into(), Some("/settings/locations"), "warn");
    }
    let cg = std::env::var("COMGATE_TEST").unwrap_or_default().to_lowercase();
    if cg == "true" || cg == "1" {
        push(&mut problems, "Platby ComGate běží ve ZKUŠEBNÍM režimu — objednávky projdou, ale žádné skutečné peníze nepřijdou.".into(), None, "bad");
    }
    let base = match &state.cfg.storefront_public_url {
        Some(b) if !b.is_empty() => format!("{}/{}", b.trim_end_matches('/'), state.cfg.storefront_country),
        _ => String::new(),
    };
    if !base.is_empty() {
        let r = state.http.head(crate::checkout::confirmation::ext_url(&base)).timeout(std::time::Duration::from_secs(4)).send().await;
        match r {
            Ok(res) => {
                let st = res.status().as_u16();
                if st >= 400 && st != 405 {
                    push(&mut problems, format!("Obchod na {base} odpovídá chybou {st}."), None, "bad");
                }
            }
            Err(_) => push(&mut problems, "Obchod se nepodařilo načíst — zákazníci ho možná nevidí.".into(), None, "bad"),
        }
    }
    let raw = crate::provoz::settings::load(pool).await.ok().map(|s| Value::Object(s.raw));
    let s = crate::store::shop_status::parse(raw.as_ref());
    let today = crate::store::catalog::prague_day(Utc::now());
    let open = !problems.iter().any(|p| p["severity"] == "bad");
    Ok(Json(json!({
        "open": open,
        "vacation": crate::store::shop_status::vacation_active(&s, &today),
        "vacation_until": if s.vacation_until.is_empty() { Value::Null } else { json!(s.vacation_until) },
        "problems": problems,
        "checked_at": iso(Utc::now()),
    })))
}
