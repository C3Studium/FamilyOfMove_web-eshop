//! Výprodeje v Produkty+ (`api/admin/workbench/vyprodeje/**`, `lib/vyprodej.ts`):
//!
//! - `POST /admin/workbench/vyprodeje` — nový výprodej = akční ceník `shop:vyprodej:{…}`
//!   bez cen, pak srovnání všech výprodejů (`syncVyprodeje` = job `sync-vyprodeje`);
//!   výprodej, do kterého nepadl žádný výrobek, se hned smaže a vrátí se 400,
//! - `POST /admin/workbench/vyprodeje/:id` — úprava (název, sleva, rozsah, termín, zapnutí,
//!   přidat / vyřadit výrobek), znovu srovnání,
//! - `DELETE /admin/workbench/vyprodeje/:id` — smazání ceníku, srovnání, slevové kódy
//!   bývalých členů a obnova obchodu.
//!
//! Tělo, které neprojde validátorem (zod), jde Meduse — i s její hláškou.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde_json::{json, Map, Value};

use super::{pricelists::{create_list, delete_lists}, products::raw, wdb, Raw};
use crate::{
    admin::workbench::{load_vyprodeje, Vyprodej},
    error::{ApiError, ApiResult},
    jobs::vyprodej::{Config, VYPRODEJ_PREFIX},
    provoz::Ctx,
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/vyprodeje", post(create)).route("/admin/workbench/vyprodeje/{id}", post(update).delete(remove))
}

/// `new Date(text)` pro tvary, které admin posílá (ISO s časem/zónou, `RRRR-MM-DD`,
/// `RRRR-MM-DDTHH:MM` v čase serveru = UTC). Jiné → `None` (rozhodne Medusa).
pub fn js_date(s: &str) -> Option<DateTime<Utc>> {
    let t = s.trim();
    if let Ok(d) = DateTime::parse_from_rfc3339(t) {
        return Some(d.with_timezone(&Utc));
    }
    if let Ok(d) = NaiveDate::parse_from_str(t, "%Y-%m-%d") {
        return d.and_hms_opt(0, 0, 0).map(|x| x.and_utc());
    }
    for f in ["%Y-%m-%dT%H:%M", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%S%.f"] {
        if let Ok(d) = NaiveDateTime::parse_from_str(t, f) {
            return Some(d.and_utc());
        }
    }
    None
}

/// Validátor `VyprodejBody` (`partial` = úprava). `Err(())` = něco, co rozhodne Medusa.
#[derive(Default, Debug)]
struct Body {
    title: Option<String>,
    stock: Option<bool>,
    percent: Option<i64>,
    starts_at: Option<Option<DateTime<Utc>>>,
    ends_at: Option<Option<DateTime<Utc>>>,
    collection_ids: Option<Vec<String>>,
    category_ids: Option<Vec<String>>,
    product_ids: Option<Vec<String>>,
    enabled: Option<bool>,
    add: Option<Vec<String>>,
    remove: Option<Vec<String>>,
}

fn strings(v: &Value, max: usize, k: &str) -> Result<Vec<String>, String> {
    let bad = || format!("Invalid request: '{k}' must be an array of at most {max} strings");
    let a = v.as_array().ok_or_else(bad)?;
    if a.len() > max {
        return Err(bad());
    }
    a.iter().map(|x| x.as_str().map(str::to_string).ok_or_else(bad)).collect()
}

fn date(v: &Value) -> Result<Option<DateTime<Utc>>, String> {
    match v {
        Value::Null => Ok(None),
        Value::String(s) if !s.trim().is_empty() => js_date(s).map(Some).ok_or_else(|| "Neplatné datum.".to_string()),
        _ => Err("Neplatné datum.".into()),
    }
}

/// `VyprodejBody` (u úpravy `PatchBody` = `.partial()` + `enabled`, přidat/odebrat výrobky).
/// Chyba = hláška prvního problému jako `issues[0].message` (vlastní texty schématu).
fn parse_body(b: &Map<String, Value>, partial: bool) -> Result<Body, String> {
    let mut out = Body::default();
    let generic = if partial { "Neplatná úprava." } else { "Neplatný výprodej." };
    if let Some(v) = b.get("title") {
        let t = v.as_str().ok_or(generic)?.trim().to_string();
        if t.is_empty() {
            return Err("Výprodej potřebuje název.".into());
        }
        if t.encode_utf16().count() > 120 {
            return Err(generic.into());
        }
        out.title = Some(t);
    }
    if let Some(v) = b.get("type") {
        out.stock = Some(match v.as_str() {
            Some("stock") => true,
            Some("time") => false,
            _ => return Err(generic.into()),
        });
    }
    if let Some(v) = b.get("percent") {
        let f = v.as_f64().ok_or(generic)?;
        if f.fract() != 0.0 {
            return Err(generic.into());
        }
        if f < 1.0 {
            return Err("Sleva musí být aspoň 1 %.".into());
        }
        if f > 90.0 {
            return Err("Sleva může být nejvýš 90 %.".into());
        }
        out.percent = Some(f as i64);
    }
    for (k, slot) in [("starts_at", &mut out.starts_at), ("ends_at", &mut out.ends_at)] {
        if let Some(v) = b.get(k) {
            *slot = Some(date(v)?);
        }
    }
    for (k, max, slot) in [("collection_ids", 200, &mut out.collection_ids), ("category_ids", 500, &mut out.category_ids), ("product_ids", 2000, &mut out.product_ids)] {
        if let Some(v) = b.get(k) {
            *slot = Some(strings(v, max, k)?);
        }
    }
    if partial {
        if let Some(v) = b.get("enabled") {
            out.enabled = Some(v.as_bool().ok_or(generic)?);
        }
        for (k, slot) in [("add_product_ids", &mut out.add), ("remove_product_ids", &mut out.remove)] {
            if let Some(v) = b.get(k) {
                *slot = Some(strings(v, 200, k)?);
            }
        }
    } else if out.title.is_none() || out.stock.is_none() || out.percent.is_none() {
        return Err(generic.into());
    }
    // `datesOk`
    if let (Some(Some(s)), Some(Some(e))) = (out.starts_at, out.ends_at) {
        if s >= e {
            return Err("Konec výprodeje musí být po jeho začátku.".into());
        }
    }
    Ok(out)
}

/// `vyprodejDescription(config)` — klíče v pořadí `VyprodejConfig`.
fn description(c: &Config) -> String {
    let mut m = Map::new();
    m.insert("type".into(), json!(if c.stock { "stock" } else { "time" }));
    m.insert("percent".into(), crate::db::num_json(c.percent));
    m.insert("collection_ids".into(), json!(c.collection_ids));
    m.insert("category_ids".into(), json!(c.category_ids));
    m.insert("product_ids".into(), json!(c.product_ids));
    m.insert("excluded_product_ids".into(), json!(c.excluded_product_ids));
    m.insert("members".into(), json!(c.members));
    if let Some(s) = &c.sig {
        m.insert("sig".into(), json!(s));
    }
    if let Some(e) = &c.ever {
        m.insert("ever".into(), json!(e));
    }
    format!("{VYPRODEJ_PREFIX}{}", Value::Object(m))
}

/// Výprodej v odpovědi (`Vyprodej` z `lib/vyprodej.ts`).
pub fn vyprodej_json(v: &Vyprodej) -> Value {
    let c = &v.config;
    let mut cfg = Map::new();
    cfg.insert("type".into(), json!(if c.stock { "stock" } else { "time" }));
    cfg.insert("percent".into(), crate::db::num_json(c.percent));
    cfg.insert("collection_ids".into(), json!(c.collection_ids));
    cfg.insert("category_ids".into(), json!(c.category_ids));
    cfg.insert("product_ids".into(), json!(c.product_ids));
    cfg.insert("excluded_product_ids".into(), json!(c.excluded_product_ids));
    cfg.insert("members".into(), json!(c.members));
    if let Some(s) = &c.sig {
        cfg.insert("sig".into(), json!(s));
    }
    if let Some(e) = &c.ever {
        cfg.insert("ever".into(), json!(e));
    }
    json!({
        "id": v.id,
        "title": v.title,
        "status": v.status,
        "starts_at": v.starts_at,
        "ends_at": v.ends_at,
        "created_at": v.created_at,
        "state": v.state,
        "config": cfg,
    })
}

fn ctx(state: &AppState) -> Ctx {
    Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone())
}

/// `syncVyprodeje` — srovnání (job), chyba se jen zapíše (jako u Medusy v `zaSebou`).
async fn sync(state: &AppState) -> ApiResult<()> {
    crate::jobs::vyprodej::run(&ctx(state)).await.map_err(ApiError::Other)
}

async fn create(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return ApiError::Invalid("Neplatný výprodej.".into()).into_response() };
    let body = match parse_body(&b, false) {
        Ok(x) => x,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let (cols, cats, prods) = (body.collection_ids.clone().unwrap_or_default(), body.category_ids.clone().unwrap_or_default(), body.product_ids.clone().unwrap_or_default());
    if cols.is_empty() && cats.is_empty() && prods.is_empty() {
        return ApiError::Invalid("Vyberte kolekci, kategorii nebo výrobky.".into()).into_response();
    }
    let stock = body.stock.unwrap_or(false);
    let config = Config {
        stock,
        percent: body.percent.unwrap_or(0) as f64,
        collection_ids: cols,
        category_ids: cats,
        product_ids: prods,
        excluded_product_ids: vec![],
        members: vec![],
        sig: None,
        ever: None,
    };
    let r: ApiResult<Result<Value, String>> = async {
        let mut tx = state.db.begin().await?;
        let mut row = wdb::Obj::new();
        row.insert("title".into(), json!(body.title));
        row.insert("description".into(), json!(description(&config)));
        row.insert("status".into(), json!("active"));
        row.insert("starts_at".into(), json!(body.starts_at.flatten().map(crate::db::iso)));
        row.insert("ends_at".into(), json!(if stock { None } else { body.ends_at.flatten().map(crate::db::iso) }));
        let Some(id) = create_list(&mut tx, row, &[]).await? else { return Err(ApiError::Other(anyhow::anyhow!("ceník nevznikl"))) };
        tx.commit().await?;
        sync(&state).await?;
        let created = load_vyprodeje(&state.db).await?.into_iter().find(|v| v.id == id);
        match created.filter(|c| !c.config.members.is_empty()) {
            Some(c) => Ok(Ok(vyprodej_json(&c))),
            None => {
                let mut tx = state.db.begin().await?;
                delete_lists(&mut tx, std::slice::from_ref(&id)).await?;
                tx.commit().await?;
                Ok(Err(if stock { "Ve výběru není žádný výrobek se skladem, který by šel zlevnit." } else { "Ve výběru není žádný výrobek, který by šel zlevnit." }.to_string()))
            }
        }
    }
    .await;
    match r {
        Ok(Ok(v)) => (StatusCode::CREATED, Json(json!({ "vyprodej": v }))).into_response(),
        Ok(Err(m)) => ApiError::Invalid(m).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn update(State(state): State<Arc<AppState>>, Path(id): Path<String>, req: Request) -> Response {
    let raw: Raw = raw(req).await;
    let Some(b) = raw.json() else { return ApiError::Invalid("Neplatná úprava.".into()).into_response() };
    let patch = match parse_body(&b, true) {
        Ok(x) => x,
        Err(m) => return ApiError::Invalid(m).into_response(),
    };
    let r: ApiResult<Option<Value>> = async {
        let Some(current) = load_vyprodeje(&state.db).await?.into_iter().find(|v| v.id == id) else { return Ok(None) };
        let mut c = current.config.clone();
        if let Some(s) = patch.stock {
            c.stock = s;
        }
        if let Some(p) = patch.percent.filter(|p| *p != 0) {
            c.percent = p as f64;
        }
        if let Some(x) = patch.collection_ids.clone() {
            c.collection_ids = x;
        }
        if let Some(x) = patch.category_ids.clone() {
            c.category_ids = x;
        }
        if let Some(x) = patch.product_ids.clone() {
            c.product_ids = x;
        }
        for pid in patch.add.iter().flatten() {
            c.excluded_product_ids.retain(|o| o != pid);
            if !c.product_ids.contains(pid) {
                c.product_ids.push(pid.clone());
            }
        }
        for pid in patch.remove.iter().flatten() {
            c.product_ids.retain(|o| o != pid);
            if !c.excluded_product_ids.contains(pid) {
                c.excluded_product_ids.push(pid.clone());
            }
        }
        c.sig = None;
        let mut tx = state.db.begin().await?;
        let cur = wdb::rows(&mut tx, "select * from price_list where id = $1[1] and deleted_at is null", &[id.clone()]).await?;
        let Some(cur) = cur.into_iter().next() else { return Ok(None) };
        let mut ch = wdb::Obj::new();
        if let Some(t) = patch.title.as_ref().filter(|t| !t.is_empty()) {
            ch.insert("title".into(), json!(t));
        }
        if let Some(e) = patch.enabled {
            ch.insert("status".into(), json!(if e { "active" } else { "draft" }));
        }
        if let Some(s) = patch.starts_at {
            ch.insert("starts_at".into(), json!(s.map(crate::db::iso)));
        }
        if patch.ends_at.is_some() || c.stock {
            ch.insert("ends_at".into(), json!(if c.stock { None } else { patch.ends_at.flatten().map(crate::db::iso) }));
        }
        ch.insert("description".into(), json!(description(&c)));
        wdb::update(&mut tx, "price_list", &cur, &ch).await?;
        tx.commit().await?;
        sync(&state).await?;
        Ok(load_vyprodeje(&state.db).await?.into_iter().find(|v| v.id == id).map(|v| vyprodej_json(&v)))
    }
    .await;
    match r {
        Ok(Some(v)) => Json(json!({ "vyprodej": v })).into_response(),
        Ok(None) => ApiError::NotFound("Výprodej nebyl nalezen.".into()).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn remove(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let r: ApiResult<i64> = async {
        let Some(current) = load_vyprodeje(&state.db).await?.into_iter().find(|v| v.id == id) else { return Ok(0) };
        let mut tx = state.db.begin().await?;
        delete_lists(&mut tx, std::slice::from_ref(&id)).await?;
        tx.commit().await?;
        sync(&state).await?;
        if !current.config.members.is_empty() {
            let _ = super::discountable::apply(&state.db, &current.config.members).await;
        }
        crate::jobs::products::revalidate_storefront(&ctx(&state), "vyprodej.deleted").await;
        Ok(1)
    }
    .await;
    match r {
        Ok(n) => Json(json!({ "removed": n })).into_response(),
        Err(e) => e.into_response(),
    }
}
