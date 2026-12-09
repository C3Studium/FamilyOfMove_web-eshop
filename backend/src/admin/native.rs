//! Drobná čtení, která admin volá z detailů (admin díl 5):
//!
//! - `GET /admin/inventory-items/:id/location-levels` — úrovně skladu položky přes `graph`
//!   (`inventory_levels`, výchozí pole a `limit` 50 jako validátor Medusy),
//! - `GET /admin/products/:id/wishlist` — kolik seznamů přání drží některé provedení výrobku
//!   (`getWishlistsOfVariants`: odlišná `wishlist_id`, i smazané položky — dotaz bez filtru).

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use super::{
    query::{text, QueryError},
    Cfg, NotFound,
};
use crate::{error::ApiError, proxy, store::catalog::query_pairs, AppState};

pub static LOCATION_LEVELS: Cfg = Cfg {
    entity: "inventory_level",
    plural: "inventory_levels",
    single: "inventory_level",
    defaults: &[
        "id", "inventory_item_id", "location_id", "stocked_quantity", "reserved_quantity", "incoming_quantity", "available_quantity", "metadata",
        "created_at", "updated_at",
    ],
    retrieve_defaults: None,
    limit: 50,
    filters: &[text("location_id")],
    not_found: NotFound::Empty,
};

pub async fn location_levels(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = query_pairs(&req);
    let extra = format!("{{a}}.inventory_item_id = '{}'", id.replace('\'', "''"));
    match super::list_rows(&state, &LOCATION_LEVELS, &raw, Some(extra)).await {
        Ok((items, count, offset, limit)) => {
            let mut m = Map::new();
            m.insert("inventory_levels".into(), Value::Array(items));
            m.insert("count".into(), json!(count));
            m.insert("offset".into(), json!(offset));
            m.insert("limit".into(), json!(limit));
            Json(Value::Object(m)).into_response()
        }
        Err(QueryError::Api(e)) => e.into_response(),
        Err(QueryError::Unsupported) => super::unsupported(),
    }
}

pub async fn wishlist(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: Result<Option<i64>, ApiError> = async {
        let exists: bool = sqlx::query_scalar("select exists(select 1 from product where id = $1 and deleted_at is null)").bind(&id).fetch_one(&state.db).await?;
        if !exists {
            return Ok(None);
        }
        let n: i64 = sqlx::query_scalar(
            "select count(distinct wi.wishlist_id) from wishlist_item wi where wi.product_variant_id in (select v.id from product_variant v where v.product_id = $1 and v.deleted_at is null)",
        )
        .bind(&id)
        .fetch_one(&state.db)
        .await?;
        Ok(Some(n))
    }
    .await;
    match r {
        Ok(Some(n)) => Json(json!({ "count": n })).into_response(),
        Ok(None) => ApiError::NotFound(format!("Product with id: {id} was not found")).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `GET /admin/bundled-products` — sady přes `query.graph` (`*`, výrobek sady s fotkami,
/// položky s výrobkem a provedením); `limit`/`offset` (i `take`/`skip`), výchozí 15.
pub async fn bundles(State(state): State<Arc<AppState>>, req: Request) -> Response {
    use super::merchant_orders::js_number;
    let raw = query_pairs(&req);
    let pick = |a: &str, b: &str, d: f64| -> f64 {
        let v = super::wb::qv(&raw, a).or_else(|| super::wb::qv(&raw, b));
        match v {
            None => d,
            v => js_number(v.as_ref()),
        }
    };
    let (limit, offset) = (pick("limit", "take", 15.0), pick("offset", "skip", 0.0));
    // Neobvyklá čísla (NaN, záporná, desetinná) rozhodne Medusa.
    if !(limit.is_finite() && offset.is_finite() && limit.fract() == 0.0 && offset.fract() == 0.0 && limit >= 0.0 && offset >= 0.0) {
        return proxy::forward(&state, req).await;
    }
    let r: Result<Value, ApiError> = async {
        let ent = super::graph::entity("bundle");
        let mut sel = crate::fields::parse(Some("*,product.*,product.images.*,items.*,items.product.*,items.product_variant.*"), &[]);
        super::graph::normalize(ent, &mut sel);
        let count: i64 = sqlx::query_scalar("select count(*) from bundle where deleted_at is null").fetch_one(&state.db).await?;
        // `take` jak přišel (0 = žádný řádek, jako MikroORM).
        let lim = format!(" limit {}", limit as i64);
        let mut rows: Vec<super::graph::Row> = sqlx::query(&format!("select * from bundle where deleted_at is null order by id{lim} offset {}", offset as i64))
            .fetch_all(&state.db)
            .await?
            .iter()
            .map(crate::db::row_json)
            .collect();
        super::graph::attach(&state.db, ent, &mut rows, &sel, Vec::new(), super::graph::Opts::default()).await?;
        // Odkaz bez cíle (sada bez výrobku, položka bez pevného provedení) joiner nevloží.
        for r in rows.iter_mut() {
            if r.get("product").is_some_and(Value::is_null) {
                r.remove("product");
            }
            if let Some(Value::Array(items)) = r.get_mut("items") {
                for it in items.iter_mut().filter_map(Value::as_object_mut) {
                    for k in ["product", "product_variant"] {
                        if it.get(k).is_some_and(Value::is_null) {
                            it.remove(k);
                        }
                    }
                }
            }
        }
        let items: Vec<Value> = rows.into_iter().map(|r| super::finish(ent, crate::fields::project(&Value::Object(r), &sel))).collect();
        Ok(json!({
            "bundled_products": items,
            "count": count,
            "limit": if limit > 0.0 { json!(limit as i64) } else { json!(limit as i64) },
            "offset": offset as i64,
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/shipping-rates ───────────────────────────────────────────────────

/// Volby České pošty, které obchod spravuje (`listCpOptions`: poskytovatel ČP, známé `data.id`,
/// ne Slovensko / zahraničí).
pub(crate) async fn cp_options(pool: &sqlx::PgPool) -> Result<Vec<Map<String, Value>>, ApiError> {
    const MANAGED: [&str; 5] = ["cp-address", "balikovna", "balikovna-address", "cp-letter", "cp-fragile"];
    let rows: Vec<Map<String, Value>> = sqlx::query("select * from shipping_option where deleted_at is null order by id limit 500").fetch_all(pool).await?.iter().map(crate::db::row_json).collect();
    Ok(rows
        .into_iter()
        .filter(|o| {
            let provider = o.get("provider_id").and_then(Value::as_str).unwrap_or("");
            let did = o.get("data").and_then(|d| d.get("id")).map(crate::body::js_string).unwrap_or_default();
            let name = crate::jobs::reviews::bez_diakritiky(o.get("name").and_then(Value::as_str).unwrap_or("")).to_lowercase();
            provider.contains("ceska-posta") && MANAGED.contains(&did.as_str()) && !name.contains("slovensk") && !name.contains("zahrani")
        })
        .collect())
}

pub async fn shipping_rates(State(state): State<Arc<AppState>>) -> Response {
    let r: Result<Value, ApiError> = async {
        let options = cp_options(&state.db).await?;
        let did = |o: &Map<String, Value>| o.get("data").and_then(|d| d.get("id")).and_then(Value::as_str).map(str::to_string);
        // `{...výchozí, ...data.rates}` první volby daného druhu.
        let of = |id: &str, fallback: Value| -> Map<String, Value> {
            let mut m = fallback.as_object().cloned().unwrap_or_default();
            if let Some(Value::Object(rates)) = options.iter().find(|o| did(o).as_deref() == Some(id)).and_then(|o| o.get("data")).and_then(|d| d.get("rates")) {
                for (k, v) in rates {
                    m.insert(k.clone(), v.clone());
                }
            }
            m
        };
        let box_default = json!({ "small": 60, "large": 60, "fragile": null, "poukaz": 60 });
        let posta = of("cp-address", json!({ "small": 90, "large": 130, "fragile": 60, "poukaz": 90 }));
        let adresa = of("balikovna-address", json!({ "small": 90, "large": 130, "fragile": 60, "poukaz": 90 }));
        let bx = of("balikovna", box_default.clone());
        let dopis = of("cp-letter", box_default);
        let fragile = |m: &Map<String, Value>| {
            let v = m.get("fragile").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0));
            super::merchant_orders::jn(super::merchant_orders::js_number(Some(&v)))
        };
        let g = |m: &Map<String, Value>, k: &str| m.get(k).cloned().unwrap_or(Value::Null);
        let calculated = |id: &str| options.iter().any(|o| did(o).as_deref() == Some(id) && o.get("price_type").and_then(Value::as_str) == Some("calculated"));
        let setup_done = ["cp-address", "balikovna-address", "balikovna", "cp-letter"].iter().all(|id| calculated(id)) && !options.iter().any(|o| did(o).as_deref() == Some("cp-fragile"));
        Ok(json!({
            "rates": {
                "posta": { "small": g(&posta, "small"), "large": g(&posta, "large"), "fragile": fragile(&posta) },
                "balikovna_adresa": { "small": g(&adresa, "small"), "large": g(&adresa, "large"), "fragile": fragile(&adresa) },
                "balikovna_box": { "price": g(&bx, "small") },
                "dopis": { "price": g(&dopis, "small") },
            },
            "options": options.iter().map(|o| json!({ "id": o.get("id"), "name": o.get("name"), "kind": o.get("data").and_then(|d| d.get("id")).cloned().unwrap_or(Value::Null), "price_type": o.get("price_type") })).collect::<Vec<_>>(),
            "setup_done": setup_done,
        }))
    }
    .await;
    match r {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── GET /admin/osirele-ucty ─────────────────────────────────────────────────────

/// Přihlášení zákazníků, jejichž záznam zákazníka chybí nebo je měkce smazaný
/// (`najdiOsireleUcty`); chyba kontroly = prázdný seznam s hláškou (úvodní stránka nespadne).
pub async fn osirele_ucty(State(state): State<Arc<AppState>>) -> Response {
    let r: Result<Vec<Value>, ApiError> = async {
        let pool = &state.db;
        let ids = sqlx::query("select id, app_metadata from auth_identity where deleted_at is null order by id").fetch_all(pool).await?;
        let mut linked: Vec<(String, String)> = vec![];
        for r in &ids {
            let meta: Option<Value> = sqlx::Row::get(r, "app_metadata");
            if let Some(cid) = meta.as_ref().and_then(|m| m.get("customer_id")).filter(|c| super::merchant_orders::truthy(Some(c))).map(crate::body::js_string) {
                linked.push((sqlx::Row::get(r, "id"), cid));
            }
        }
        if linked.is_empty() {
            return Ok(vec![]);
        }
        let cids: Vec<String> = linked.iter().map(|l| l.1.clone()).collect();
        let records: std::collections::HashMap<String, bool> = sqlx::query("select id, deleted_at is not null d from customer where id = any($1)")
            .bind(&cids)
            .fetch_all(pool)
            .await?
            .iter()
            .map(|r| (sqlx::Row::get(r, "id"), sqlx::Row::get(r, "d")))
            .collect();
        let suspects: Vec<&(String, String)> = linked.iter().filter(|(_, c)| records.get(c).is_none_or(|deleted| *deleted)).collect();
        if suspects.is_empty() {
            return Ok(vec![]);
        }
        let aids: Vec<String> = suspects.iter().map(|s| s.0.clone()).collect();
        let mut email_of: std::collections::HashMap<String, String> = Default::default();
        for p in sqlx::query("select auth_identity_id, entity_id from provider_identity where auth_identity_id = any($1) and deleted_at is null order by id").bind(&aids).fetch_all(pool).await? {
            let aid: String = sqlx::Row::get(&p, "auth_identity_id");
            let ent: Option<String> = sqlx::Row::get(&p, "entity_id");
            if let Some(e) = ent.filter(|e| !e.is_empty()) {
                email_of.entry(aid).or_insert_with(|| e.to_lowercase());
            }
        }
        let emails: Vec<String> = suspects.iter().filter_map(|s| email_of.get(&s.0).cloned()).filter(|e| !e.is_empty()).collect();
        let live: Vec<(String, String)> = if emails.is_empty() {
            vec![]
        } else {
            sqlx::query("select id, email from customer where email = any($1) and deleted_at is null order by id")
                .bind(&emails)
                .fetch_all(pool)
                .await?
                .iter()
                .map(|r| (sqlx::Row::get::<String, _>(r, "id"), sqlx::Row::get::<Option<String>, _>(r, "email").unwrap_or_default().to_lowercase()))
                .collect()
        };
        Ok(suspects
            .iter()
            .map(|(aid, cid)| {
                let email = email_of.get(aid).cloned().unwrap_or_default();
                if records.get(cid) == Some(&true) {
                    return json!({ "identityId": aid, "email": email, "customerId": cid, "stav": "mekce-smazany" });
                }
                let others: Vec<&(String, String)> = live.iter().filter(|(id, e)| e == &email && id != cid).collect();
                if others.len() == 1 {
                    return json!({ "identityId": aid, "email": email, "customerId": cid, "stav": "jiny-zakaznik", "nahradniId": others[0].0 });
                }
                json!({ "identityId": aid, "email": email, "customerId": cid, "stav": "chybi" })
            })
            .collect())
    }
    .await;
    match r {
        Ok(v) => Json(json!({ "ucty": v })).into_response(),
        Err(e) => {
            tracing::error!("[osiřelé účty] kontrola selhala: {e:?}");
            Json(json!({ "ucty": [], "chyba": "Kontrolu se nepodařilo provést." })).into_response()
        }
    }
}

/// Jedna sada přes `query.graph` (`filters: { id }`) s danými `fields` — detail
/// `GET /admin/bundled-products/:id` a odpovědi zápisů sad (`useQueryGraphStep`).
/// `None` = sada neexistuje (`data[0] ?? null`).
pub(crate) async fn bundle_by_id(db: &sqlx::PgPool, id: &str, fields: &str) -> Result<Option<Value>, ApiError> {
    let ent = super::graph::entity("bundle");
    let mut sel = crate::fields::parse(Some(fields), &[]);
    super::graph::normalize(ent, &mut sel);
    let mut rows: Vec<super::graph::Row> = sqlx::query("select * from bundle where id = $1 and deleted_at is null").bind(id).fetch_all(db).await?.iter().map(crate::db::row_json).collect();
    if rows.is_empty() {
        return Ok(None);
    }
    super::graph::attach(db, ent, &mut rows, &sel, Vec::new(), super::graph::Opts::default()).await?;
    let mut r = rows.remove(0);
    // Odkaz bez cíle (sada bez výrobku, položka bez pevného provedení) joiner nevloží.
    if r.get("product").is_some_and(Value::is_null) {
        r.remove("product");
    }
    if let Some(Value::Array(items)) = r.get_mut("items") {
        for it in items.iter_mut().filter_map(Value::as_object_mut) {
            for k in ["product", "product_variant"] {
                if it.get(k).is_some_and(Value::is_null) {
                    it.remove(k);
                }
            }
        }
    }
    Ok(Some(super::finish(ent, crate::fields::project(&Value::Object(r), &sel))))
}

/// `GET /admin/bundled-products/:id` — `{ bundled_product: data[0] ?? null }`.
pub async fn bundle_detail(State(state): State<Arc<AppState>>, axum::extract::Path(id): axum::extract::Path<String>) -> Response {
    match bundle_by_id(&state.db, &id, "*,items.*,items.product.*,items.product_variant.*,product.*,product.images.*").await {
        Ok(v) => Json(json!({ "bundled_product": v.unwrap_or(Value::Null) })).into_response(),
        Err(e) => e.into_response(),
    }
}
