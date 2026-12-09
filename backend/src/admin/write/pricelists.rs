//! Ceníky — `createPriceListsWorkflow`, `updatePriceListsWorkflow`, `deletePriceListsWorkflow`
//! a sleva u výrobku (`/admin/workbench/products/:id/sale`, `lib/product-sale.ts`).
//!
//! - ceník: řádek `price_list` (výchozí stav `draft`, typ `sale`), ceny ceníku jdou do sady
//!   cen každé varianty s `price_list_id`; smazání = ceník + jeho ceny měkce,
//! - sleva u výrobku = ceník `shop:product-sale:<výrobek>:<procenta>` s cenami
//!   z <základní ceny × (100 − %)> (Kč na celé, ostatní na haléře, aspoň 1); nová sleva
//!   založí nový ceník a starý smaže; po změně se srovná `discountable`,
//! - `product-sale-refresh`: změna ceny varianty přepočítá slevu výrobku (`refresh_sale`).
//!
//! Pravidla ceníku (`rules`, např. skupiny zákazníků — díl 7): řádky `price_list_rule`
//! (atribut + hodnota JSON, bez `null`), `rules_count`; úprava pravidla celá nahradí.
//! Ceny ceníku i s pravidly (`price_rule`) a množstvím přes `prodmod::normalize_prices`;
//! varianta bez sady cen → `No price set exist for variants: …`. Sleva u výrobku v běžícím
//! nebo naplánovaném výprodeji (`vyprodejForProduct`) → 400 `not_allowed`; samotné
//! `enabled` slevu zapne / vypne (`setProductSaleEnabled`).

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::{DateTime, NaiveDate, Utc};
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool, Row};

use super::{discountable, products::raw, wdb, Raw};
use crate::{error::ApiResult, ids, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/price-lists", post(create))
        .route("/admin/price-lists/{id}", post(update).delete(delete))
        .route("/admin/workbench/products/{id}/sale", post(sale_post).delete(sale_delete))
}

pub const SALE_PREFIX: &str = "shop:product-sale:";

/// Cena ceníku pro variantu (`{variant_id, currency_code, amount}`).
pub struct ListPrice {
    pub variant_id: String,
    pub currency_code: String,
    pub amount: Value,
}

/// Nový ceník s cenami. `None` = varianta bez sady cen (Medusa vrátí chybu).
pub async fn create_list(tx: &mut PgConnection, row: wdb::Obj, prices: &[ListPrice]) -> ApiResult<Option<String>> {
    let id = ids::entity_id("plist");
    let mut row = row;
    row.insert("id".into(), json!(id));
    row.entry("status").or_insert(json!("draft"));
    row.entry("type").or_insert(json!("sale"));
    row.entry("starts_at").or_insert(Value::Null);
    row.entry("ends_at").or_insert(Value::Null);
    row.entry("metadata").or_insert(Value::Null);
    row.insert("rules_count".into(), json!(0));
    let mut sets = Vec::new();
    for p in prices {
        let ps = wdb::strings(tx, "select price_set_id from product_variant_price_set where variant_id = $1[1] and deleted_at is null", &[p.variant_id.clone()]).await?;
        let Some(ps) = ps.into_iter().next() else { return Ok(None) };
        sets.push(ps);
    }
    wdb::insert(tx, "price_list", &row).await?;
    for (p, ps) in prices.iter().zip(sets) {
        super::products::insert_price(tx, &ps, &json!({ "currency_code": p.currency_code, "amount": p.amount }), Some(&id)).await?;
    }
    Ok(Some(id))
}

/// `deletePriceListsWorkflow` — ceníky a jejich ceny měkce.
pub async fn delete_lists(tx: &mut PgConnection, list_ids: &[String]) -> ApiResult<()> {
    if list_ids.is_empty() {
        return Ok(());
    }
    let prices = wdb::strings(tx, "select id from price where price_list_id = any($1) and deleted_at is null", list_ids).await?;
    let rules = wdb::strings(tx, "select id from price_rule where price_id = any($1) and deleted_at is null", &prices).await?;
    wdb::soft_delete_ids(tx, "price_rule", &rules).await?;
    wdb::soft_delete_ids(tx, "price", &prices).await?;
    let lrules = wdb::strings(tx, "select id from price_list_rule where price_list_id = any($1) and deleted_at is null", list_ids).await?;
    wdb::soft_delete_ids(tx, "price_list_rule", &lrules).await?;
    wdb::soft_delete_ids(tx, "price_list", list_ids).await?;
    Ok(())
}

/// Datum z těla (`new Date(text)` pro ISO a „RRRR-MM-DD“); jiné tvary → `None` (Medusa).
fn parse_date(v: &Value) -> Option<Option<DateTime<Utc>>> {
    match v {
        Value::Null => Some(None),
        Value::String(s) => {
            let t = s.trim();
            if let Ok(d) = DateTime::parse_from_rfc3339(t) {
                return Some(Some(d.with_timezone(&Utc)));
            }
            NaiveDate::parse_from_str(t, "%Y-%m-%d").ok().and_then(|d| d.and_hms_opt(0, 0, 0)).map(|d| Some(d.and_utc()))
        }
        _ => None,
    }
}

async fn respond(state: Arc<AppState>, id: String, raw: &Raw) -> Response {
    let mut req = Request::new(Body::empty());
    *req.uri_mut() = raw.uri.clone();
    *req.headers_mut() = raw.headers.clone();
    crate::admin::pricing::retrieve(State(state), Path(id), req).await
}

// ── nativní ceníky ──────────────────────────────────────────────────────────────

fn bad(msg: impl Into<String>) -> Response {
    crate::error::ApiError::Invalid(msg.into()).into_response()
}

/// Cena ceníku (`AdminCreatePriceListPrice`).
fn list_price_ok(p: &Value) -> bool {
    p.as_object().is_some_and(|o| {
        o.get("variant_id").is_some_and(Value::is_string)
            && o.get("currency_code").is_some_and(Value::is_string)
            && o.get("amount").is_some_and(Value::is_number)
            && o.iter().all(|(k, v)| match k.as_str() {
                "variant_id" | "currency_code" | "amount" => true,
                "min_quantity" | "max_quantity" => v.is_number() || v.is_null(),
                "rules" => v.as_object().is_some_and(|r| r.values().all(Value::is_string)),
                _ => true,
            })
    })
}

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return bad("Tělo požadavku musí být objekt JSON.") };
    for (k, v) in &body {
        let ok = match k.as_str() {
            "title" | "description" => v.is_string(),
            "starts_at" | "ends_at" => parse_date(v).is_some(),
            "status" => matches!(v.as_str(), Some("active" | "draft")),
            "type" => matches!(v.as_str(), Some("sale" | "override")),
            "rules" => rules_ok(v),
            "metadata" => v.is_object() || v.is_null(),
            "prices" => v.as_array().is_some_and(|a| a.iter().all(list_price_ok)),
            _ => false,
        };
        if !ok {
            return bad(format!("Neplatné nebo neznámé pole '{k}'."));
        }
    }
    for k in ["title", "description"] {
        if !body.contains_key(k) {
            return bad(format!("Chybí pole '{k}'."));
        }
    }
    let mut row = wdb::Obj::new();
    for k in ["title", "description", "status", "type", "metadata"] {
        if let Some(v) = body.get(k) {
            row.insert(k.into(), v.clone());
        }
    }
    for k in ["starts_at", "ends_at"] {
        if let Some(v) = body.get(k) {
            row.insert(k.into(), parse_date(v).flatten().map(|d| json!(crate::db::iso(d))).unwrap_or(Value::Null));
        }
    }
    let prices: Vec<Value> = body.get("prices").and_then(Value::as_array).cloned().unwrap_or_default();
    let r: ApiResult<String> = async {
        let mut tx = state.db.begin().await?;
        // `validateVariantPriceLinksStep`
        let mut with_sets = Vec::new();
        let mut missing = Vec::new();
        for p in &prices {
            let vid = p.get("variant_id").and_then(Value::as_str).unwrap_or("").to_string();
            match wdb::strings(&mut tx, "select price_set_id from product_variant_price_set where variant_id = $1[1] and deleted_at is null", std::slice::from_ref(&vid)).await?.into_iter().next() {
                Some(ps) => {
                    let mut o = p.as_object().cloned().unwrap_or_default();
                    o.remove("variant_id");
                    o.insert("price_set_id".into(), json!(ps));
                    with_sets.push(Value::Object(o));
                }
                None => missing.push(vid),
            }
        }
        if !missing.is_empty() {
            return Err(crate::error::ApiError::Invalid(format!("No price set exist for variants: {}", missing.join(", "))));
        }
        let Some(id) = create_list(&mut tx, row, &[]).await? else { return Err(crate::error::ApiError::Invalid("Ceník se nepodařilo založit.".into())) };
        super::prodmod::insert_list_prices(&mut tx, &id, &with_sets).await?;
        if let Some(Value::Object(rules)) = body.get("rules") {
            set_rules(&mut tx, &id, rules).await?;
        }
        tx.commit().await?;
        Ok(id)
    }
    .await;
    match r.map_err(wdb::medusa_db_error) {
        Ok(id) => respond(state, id, &raw).await,
        Err(e) => e.into_response(),
    }
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let Some(body) = raw.json() else { return bad("Tělo požadavku musí být objekt JSON.") };
    for (k, v) in &body {
        let ok = match k.as_str() {
            "title" => v.is_string(),
            "description" => v.is_string() || v.is_null(),
            "status" => matches!(v.as_str(), Some("active" | "draft")),
            "type" => matches!(v.as_str(), Some("sale" | "override")),
            "starts_at" | "ends_at" => parse_date(v).is_some(),
            "metadata" => v.is_object() || v.is_null(),
            "rules" => v.is_null() || rules_ok(v),
            _ => false,
        };
        if !ok {
            return bad(format!("Neplatné nebo neznámé pole '{k}'."));
        }
    }
    let mut ch = wdb::Obj::new();
    for (k, v) in &body {
        if k == "rules" {
            continue;
        }
        let v = if k == "starts_at" || k == "ends_at" { parse_date(v).flatten().map(|d| json!(crate::db::iso(d))).unwrap_or(Value::Null) } else { v.clone() };
        ch.insert(k.clone(), v);
    }
    let r: ApiResult<bool> = async {
        let mut tx = state.db.begin().await?;
        let Some(cur) = wdb::get(&mut tx, "price_list", &id).await?.filter(|p| p.get("deleted_at").is_none_or(Value::is_null)) else {
            return Ok(false);
        };
        // Časy porovnat jako okamžiky (uložené jsou v ms).
        let mut ch = ch.clone();
        for k in ["starts_at", "ends_at"] {
            if let (Some(Value::String(new)), Some(Value::String(old))) = (ch.get(k), cur.get(k)) {
                if DateTime::parse_from_rfc3339(new).ok() == DateTime::parse_from_rfc3339(old).ok() {
                    ch.remove(k);
                }
            }
        }
        wdb::update(&mut tx, "price_list", &cur, &ch).await?;
        if let Some(r) = body.get("rules") {
            let empty = serde_json::Map::new();
            set_rules(&mut tx, &id, r.as_object().unwrap_or(&empty)).await?;
        }
        tx.commit().await?;
        Ok(true)
    }
    .await;
    match r {
        Ok(true) => respond(state, id, &raw).await,
        Ok(false) => crate::error::ApiError::NotFound(format!("Price lists with id: {id} was not found")).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn delete(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<()> = async {
        let mut tx = state.db.begin().await?;
        delete_lists(&mut tx, std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        Ok(())
    }
    .await;
    match r {
        Ok(()) => Json(json!({ "id": id, "object": "price_list", "deleted": true })).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── sleva u výrobku ─────────────────────────────────────────────────────────────

/// Slevy výrobků: (id ceníku, výrobek, procenta, stav, od, do).
struct Sale {
    list_id: String,
    percent: f64,
    status: String,
    starts: Option<DateTime<Utc>>,
    ends: Option<DateTime<Utc>>,
}

fn parse_sale(desc: &str) -> Option<(String, f64)> {
    let rest = desc.strip_prefix(SALE_PREFIX)?;
    let i = rest.rfind(':')?;
    if i == 0 {
        return None;
    }
    let pct: f64 = rest[i + 1..].trim().parse().ok()?;
    (pct.is_finite() && pct > 0.0).then(|| (rest[..i].to_string(), pct))
}

async fn sales_of(pool: &mut PgConnection, product_id: &str) -> ApiResult<Vec<Sale>> {
    let rows = sqlx::query("select id, description, status::text as status, starts_at, ends_at from price_list where deleted_at is null and description like 'shop:product-sale:%' order by created_at")
        .fetch_all(&mut *pool)
        .await?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let (pid, pct) = parse_sale(r.get::<Option<String>, _>("description").as_deref().unwrap_or(""))?;
            (pid == product_id).then(|| Sale { list_id: r.get("id"), percent: pct, status: r.get("status"), starts: r.get("starts_at"), ends: r.get("ends_at") })
        })
        .collect())
}

fn sale_state(status: &str, starts: Option<DateTime<Utc>>, ends: Option<DateTime<Utc>>) -> &'static str {
    let now = Utc::now();
    if status != "active" {
        "off"
    } else if starts.is_some_and(|s| s > now) {
        "scheduled"
    } else if ends.is_some_and(|e| e < now) {
        "ended"
    } else {
        "running"
    }
}

fn sale_json(list_id: &str, product_id: &str, pct: f64, status: &str, starts: Option<DateTime<Utc>>, ends: Option<DateTime<Utc>>) -> Value {
    json!({
        "price_list_id": list_id,
        "product_id": product_id,
        "percent": crate::db::num_json(pct),
        "status": if status == "active" { "active" } else { "draft" },
        "starts_at": starts.map(crate::db::iso),
        "ends_at": ends.map(crate::db::iso),
        "state": sale_state(status, starts, ends),
    })
}

/// `writeSale`: nový ceník slevy, staré slevy výrobku pryč. `Err(None)` = bez ceny / výrobku.
async fn write_sale(tx: &mut PgConnection, product_id: &str, pct: f64, starts: Option<DateTime<Utc>>, ends: Option<DateTime<Utc>>, enabled: bool) -> ApiResult<Option<Value>> {
    let title: Option<String> = sqlx::query_scalar("select title from product where id = $1 and deleted_at is null").bind(product_id).fetch_optional(&mut *tx).await?;
    let Some(title) = title else { return Ok(None) };
    let rows = sqlx::query(
        "select v.id as variant_id, p.currency_code, p.amount::float8 as amount
           from product_variant v join product_variant_price_set l on l.variant_id = v.id and l.deleted_at is null
           join price p on p.price_set_id = l.price_set_id and p.deleted_at is null and p.price_list_id is null and coalesce(p.rules_count, 0) = 0
          where v.product_id = $1 and v.deleted_at is null order by v.variant_rank, v.id, p.id",
    )
    .bind(product_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut prices = Vec::new();
    for r in rows {
        let amount: f64 = r.get("amount");
        if !(amount.is_finite() && amount > 0.0) {
            continue;
        }
        let cur: String = r.get::<String, _>("currency_code").to_lowercase();
        let v = amount * (100.0 - pct) / 100.0;
        let rounded = if cur == "czk" { v.round() } else { (v * 100.0).round() / 100.0 };
        prices.push(ListPrice { variant_id: r.get("variant_id"), currency_code: cur, amount: crate::db::num_json(rounded.max(1.0)) });
    }
    if prices.is_empty() {
        return Ok(None);
    }
    let existing = sales_of(tx, product_id).await?;
    let status = if enabled { "active" } else { "draft" };
    let mut row = wdb::Obj::new();
    row.insert("title".into(), json!(format!("Sleva {} % — {title}", crate::db::num_json(pct))));
    row.insert("description".into(), json!(format!("{SALE_PREFIX}{product_id}:{}", crate::db::num_json(pct))));
    row.insert("status".into(), json!(status));
    row.insert("starts_at".into(), starts.map(|d| json!(crate::db::iso(d))).unwrap_or(Value::Null));
    row.insert("ends_at".into(), ends.map(|d| json!(crate::db::iso(d))).unwrap_or(Value::Null));
    let Some(id) = create_list(tx, row, &prices).await? else { return Ok(None) };
    delete_lists(tx, &existing.into_iter().map(|s| s.list_id).collect::<Vec<_>>()).await?;
    Ok(Some(sale_json(&id, product_id, pct, status, starts, ends)))
}

/// `product-sale-refresh`: po změně ceny varianty spočítat slevu výrobku znovu.
pub async fn refresh_sale(pool: &PgPool, product_id: &str) -> anyhow::Result<bool> {
    let mut tx = pool.begin().await?;
    let sales = sales_of(&mut tx, product_id).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    let Some(sale) = sales.into_iter().find(|_| true) else { return Ok(false) };
    let done = write_sale(&mut tx, product_id, sale.percent, sale.starts, sale.ends, sale.status == "active").await.map_err(|e| anyhow::anyhow!("{e}"))?;
    tx.commit().await?;
    Ok(done.is_some())
}

/// `removeProductSale` (smazaný výrobek).
pub async fn remove_sale(pool: &PgPool, product_id: &str) -> anyhow::Result<usize> {
    let mut tx = pool.begin().await?;
    let lists: Vec<String> = sales_of(&mut tx, product_id).await.map_err(|e| anyhow::anyhow!("{e}"))?.into_iter().map(|s| s.list_id).collect();
    delete_lists(&mut tx, &lists).await.map_err(|e| anyhow::anyhow!("{e}"))?;
    tx.commit().await?;
    Ok(lists.len())
}

/// `hlidatVyprodej`: výrobek v běžícím / naplánovaném výprodeji vlastní slevu mít nesmí.
async fn hlidat_vyprodej(state: &Arc<AppState>, pid: &str) -> ApiResult<()> {
    let v = crate::admin::workbench::product_vyprodej(State(state.clone()), Path(pid.to_string())).await?.0;
    let vy = &v["vyprodej"];
    if matches!(vy["state"].as_str(), Some("running" | "scheduled")) {
        return Err(crate::error::ApiError::NotAllowed(format!(
            "Výrobek je ve výprodeji „{}\" — vlastní sleva teď platit nemůže.",
            vy["title"].as_str().unwrap_or("")
        )));
    }
    Ok(())
}

/// `POST /admin/workbench/products/:productId/sale` (`PostProductSaleSchema`): procenta
/// založí / přepíšou slevu, samotné `enabled` ji jen zapne / vypne.
async fn sale_post(State(state): State<Arc<AppState>>, Path(pid): Path<String>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = raw.json().unwrap_or_default();
    let pct = match body.get("percent") {
        None => None,
        Some(v) => match v.as_f64() {
            Some(n) if n.fract() == 0.0 && (1.0..=90.0).contains(&n) => Some(n),
            _ => return bad("Sleva musí být celé číslo 1–90 %."),
        },
    };
    let date = |k: &str| match body.get(k) {
        None | Some(Value::Null) => Some(None),
        Some(v) if v.as_str().is_some_and(|s| s.trim().is_empty()) => None,
        Some(v) => parse_date(v),
    };
    let (Some(starts), Some(ends)) = (date("starts_at"), date("ends_at")) else { return bad("Neplatné datum.") };
    let enabled = match body.get("enabled") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        _ => return bad("Neplatná hodnota 'enabled'."),
    };
    if starts.zip(ends).is_some_and(|(s, e)| s >= e) {
        return bad("Konec slevy musí být po jejím začátku.");
    }
    let r: ApiResult<Value> = async {
        let Some(pct) = pct else {
            // Jen zapnout / vypnout (`setProductSaleEnabled`).
            let Some(enabled) = enabled else { return Err(crate::error::ApiError::Invalid("Chybí výše slevy.".into())) };
            if enabled {
                hlidat_vyprodej(&state, &pid).await?;
            }
            let mut tx = state.db.begin().await?;
            let Some(sale) = sales_of(&mut tx, &pid).await?.into_iter().next() else {
                return Err(crate::error::ApiError::NotFound("Výrobek slevu nemá.".into()));
            };
            let status = if enabled { "active" } else { "draft" };
            let cur = wdb::get(&mut tx, "price_list", &sale.list_id).await?.unwrap_or_default();
            let mut ch = wdb::Obj::new();
            ch.insert("status".into(), json!(status));
            wdb::update(&mut tx, "price_list", &cur, &ch).await?;
            tx.commit().await?;
            return Ok(sale_json(&sale.list_id, &pid, sale.percent, status, sale.starts, sale.ends));
        };
        if enabled != Some(false) {
            hlidat_vyprodej(&state, &pid).await?;
        }
        let mut tx = state.db.begin().await?;
        let exists: bool = sqlx::query_scalar("select exists (select 1 from product where id = $1 and deleted_at is null)").bind(&pid).fetch_one(&mut *tx).await?;
        if !exists {
            return Err(crate::error::ApiError::NotFound("Výrobek nebyl nalezen.".into()));
        }
        let Some(sale) = write_sale(&mut tx, &pid, pct, starts, ends, enabled.unwrap_or(true)).await? else {
            return Err(crate::error::ApiError::Invalid("Výrobek nemá cenu, ze které by šlo slevu spočítat.".into()));
        };
        tx.commit().await?;
        Ok(sale)
    }
    .await;
    match r {
        Ok(sale) => {
            let _ = discountable::apply(&state.db, std::slice::from_ref(&pid)).await;
            Json(json!({ "sale": sale })).into_response()
        }
        Err(e) => e.into_response(),
    }
}

async fn sale_delete(State(state): State<Arc<AppState>>, Path(pid): Path<String>) -> Response {
    match remove_sale(&state.db, &pid).await {
        Ok(n) => {
            let _ = discountable::apply(&state.db, std::slice::from_ref(&pid)).await;
            Json(json!({ "removed": n })).into_response()
        }
        Err(e) => crate::error::ApiError::Other(e).into_response(),
    }
}

/// Pravidla v těle (`Record<string, string[]>` validátoru): pole textů nebo `null`.
fn rules_ok(v: &Value) -> bool {
    v.as_object().is_some_and(|m| m.values().all(|x| x.is_null() || x.as_array().is_some_and(|a| a.iter().all(Value::is_string))))
}

/// `price_list_rules` ceníku = pravidla z těla (`removeNullish`), staré smazané natvrdo
/// (`upsertWithReplace`), `rules_count` = jejich počet.
async fn set_rules(tx: &mut PgConnection, list_id: &str, rules: &serde_json::Map<String, Value>) -> ApiResult<()> {
    sqlx::query("delete from price_list_rule where price_list_id = $1").bind(list_id).execute(&mut *tx).await?;
    let mut n = 0;
    for (attribute, value) in rules.iter().filter(|(_, v)| !v.is_null()) {
        let mut row = wdb::Obj::new();
        row.insert("id".into(), json!(ids::entity_id("prule")));
        row.insert("price_list_id".into(), json!(list_id));
        row.insert("attribute".into(), json!(attribute));
        row.insert("value".into(), value.clone());
        wdb::insert(tx, "price_list_rule", &row).await?;
        n += 1;
    }
    let cur = wdb::get(tx, "price_list", list_id).await?.unwrap_or_default();
    let mut ch = wdb::Obj::new();
    ch.insert("rules_count".into(), json!(n));
    wdb::update(tx, "price_list", &cur, &ch).await?;
    Ok(())
}
