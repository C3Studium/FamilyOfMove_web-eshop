//! Naskladnění dávkou ve Skladu (`api/admin/workbench/inventory/add-stock-batch`, `…/undo`,
//! `lib/add-stock.ts`): `{request_id, items: [{inventory_item_id, quantity}]}`.
//!
//! - položky se stejnou skladovou položkou se sečtou, každá se přičte k úrovni na jediném
//!   skladovém místě (chybí-li, založí se), výsledek po položkách,
//! - stejné `request_id` znovu = uložený výsledek (`replayed`), s jinými čísly 409,
//! - vrácení do 11 minut: odečte přesně přidané kusy, pokud mezitím nikdo nesáhl na sklad
//!   tak, že by šlo pod nulu nebo pod nově objednané.
//!
//! Paměť dávek je v procesu (jako v Meduse) — dávku vrací ten backend, který ji uložil;
//! proto Rust vyřizuje obě routy. Zápisy za sebou (stejný zámek jako „Doplnit kusy“).

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Map, Value};
use tokio::sync::Mutex;

use super::{products::raw, stock::LOCK, wdb};
use crate::{
    db::num_json,
    error::{ApiError, ApiResult},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/inventory/add-stock-batch", post(batch)).route("/admin/workbench/inventory/add-stock-batch/undo", post(undo))
}

const UNDO_WINDOW: Duration = Duration::from_secs(11 * 60);
const MEMORY: Duration = Duration::from_secs(15 * 60);

struct Record {
    fingerprint: String,
    at: Instant,
    result: Value,
    undo: Option<Value>,
}

static REGISTRY: std::sync::LazyLock<Mutex<HashMap<String, Record>>> = std::sync::LazyLock::new(Default::default);

fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn request_id(body: &Map<String, Value>) -> Option<String> {
    body.get("request_id").and_then(Value::as_str).filter(|r| (8..=100).contains(&js_len(r))).map(str::to_string)
}

/// `BodySchema` dávky → sloučené položky v pořadí prvního výskytu.
fn parse_items(body: &Map<String, Value>) -> Option<Vec<(String, i64)>> {
    let items = body.get("items")?.as_array()?;
    if items.is_empty() || items.len() > 300 {
        return None;
    }
    let mut merged: Vec<(String, i64)> = Vec::new();
    for i in items {
        let o = i.as_object()?;
        let id = o.get("inventory_item_id")?.as_str().filter(|s| !s.is_empty())?;
        let q = o.get("quantity")?.as_f64().filter(|q| q.fract() == 0.0 && (1.0..=100_000.0).contains(q))? as i64;
        match merged.iter_mut().find(|(x, _)| x == id) {
            Some(e) => e.1 += q,
            None => merged.push((id.to_string(), q)),
        }
    }
    Some(merged)
}

fn fingerprint(items: &[(String, i64)]) -> String {
    let mut v: Vec<&(String, i64)> = items.iter().collect();
    v.sort_by(|a, b| crate::jobs::watches::cs_compare(&a.0, &b.0).then_with(|| a.0.cmp(&b.0)));
    serde_json::to_string(&v.iter().map(|(i, q)| json!([i, q])).collect::<Vec<_>>()).unwrap_or_default()
}

fn num(v: Option<&Value>) -> f64 {
    crate::provoz::customer_email::to_number(v)
}

async fn level_of(tx: &mut sqlx::PgConnection, item: &str, location: &str) -> ApiResult<Option<wdb::Obj>> {
    Ok(wdb::rows(tx, "select * from inventory_level where inventory_item_id = $1[1] and location_id = $1[2] and deleted_at is null", &[item.to_string(), location.to_string()])
        .await?
        .into_iter()
        .next())
}

async fn set_stocked(tx: &mut sqlx::PgConnection, level: &wdb::Obj, value: f64) -> ApiResult<()> {
    let n = num_json(value);
    let mut ch = wdb::Obj::new();
    ch.insert("stocked_quantity".into(), n.clone());
    ch.insert("raw_stocked_quantity".into(), json!({ "value": crate::body::js_string(&n), "precision": 20 }));
    wdb::update(tx, "inventory_level", level, &ch).await?;
    Ok(())
}

/// `runRestockBatch`.
async fn run_batch(state: &AppState, location: &str, request_id: &str, items: &[(String, i64)]) -> ApiResult<Value> {
    let mut results = Vec::new();
    let (mut added_total, mut ok_count) = (0i64, 0usize);
    for (item, qty) in items {
        let mut tx = state.db.begin().await?;
        let r = match level_of(&mut tx, item, location).await? {
            Some(l) => {
                let prev = num(l.get("stocked_quantity"));
                set_stocked(&mut tx, &l, prev + *qty as f64).await?;
                tx.commit().await?;
                json!({ "inventory_item_id": item, "ok": true, "added": qty, "stocked_quantity": num_json(prev + *qty as f64), "reserved_at_restock": num_json(num(l.get("reserved_quantity"))) })
            }
            None => {
                drop(tx);
                super::events::create_inventory_level(&state.db, item, location, *qty as f64).await?;
                json!({ "inventory_item_id": item, "ok": true, "added": qty, "stocked_quantity": qty, "reserved_at_restock": 0 })
            }
        };
        added_total += qty;
        ok_count += 1;
        results.push(r);
    }
    Ok(json!({
        "request_id": request_id,
        "location_id": location,
        "results": results,
        "added_total": added_total,
        "ok_count": ok_count,
        "failed_count": items.len() - ok_count,
    }))
}

fn replayed(v: &Value) -> Value {
    let mut v = v.clone();
    if let Some(o) = v.as_object_mut() {
        o.insert("replayed".into(), json!(true));
    }
    v
}

async fn batch(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = raw.json().unwrap_or_default();
    let (Some(rid), Some(items)) = (request_id(&body), parse_items(&body)) else {
        return ApiError::Invalid("Napište prosím u každé položky celý počet kusů, které přibyly.".into()).into_response();
    };
    let fp = fingerprint(&items);
    let mut reg = REGISTRY.lock().await;
    reg.retain(|_, r| r.at.elapsed() <= MEMORY);
    if let Some(r) = reg.get(&rid) {
        if r.fingerprint != fp {
            return ApiError::Json(StatusCode::CONFLICT, // Obsluha chyb Medusy text u CONFLICT nahradí obecným (majitelka českou větu nevidí).
                json!({ "code": "invalid_state_error", "type": "conflict", "message": "The request conflicted with another request. You may retry the request with the provided Idempotency-Key." }))
                .into_response();
        }
        return Json(replayed(&r.result)).into_response();
    }
    let _guard = LOCK.lock().await;
    // Žádné nebo víc skladových míst: chyba, dávka se nezapíše (smí se zopakovat).
    let location = match super::stock::restock_location(&state.db).await {
        Ok(l) => l,
        Err(e) => return e.into_response(),
    };
    match run_batch(&state, &location, &rid, &items).await {
        Ok(v) => {
            reg.insert(rid, Record { fingerprint: fp, at: Instant::now(), result: v.clone(), undo: None });
            Json(v).into_response()
        }
        Err(e) => e.into_response(),
    }
}

/// `revertRestockBatch`.
async fn revert(state: &AppState, batch: &Value) -> ApiResult<Value> {
    let location = batch["location_id"].as_str().unwrap_or_default();
    let mut results = Vec::new();
    let (mut removed_total, mut ok_count) = (0.0, 0usize);
    let fail = |item: &str, msg: &str| json!({ "inventory_item_id": item, "ok": false, "removed": 0, "error": msg });
    for r in batch["results"].as_array().into_iter().flatten().filter(|r| r["ok"] == json!(true)) {
        let item = r["inventory_item_id"].as_str().unwrap_or_default();
        let added = num(r.get("added"));
        let mut tx = state.db.begin().await?;
        let Some(l) = level_of(&mut tx, item, location).await? else {
            results.push(fail(item, "Položka už na skladě není — upravte ji prosím ručně."));
            continue;
        };
        let stocked = num(l.get("stocked_quantity"));
        let reserved = num(l.get("reserved_quantity"));
        let target = stocked - added;
        if target < 0.0 {
            results.push(fail(item, "Počet kusů se mezitím změnil jinde — upravte ho prosím ručně."));
            continue;
        }
        let sold_since = r.get("reserved_at_restock").is_none_or(|b| reserved > num(Some(b)));
        if target < reserved && sold_since {
            results.push(fail(item, "Z nových kusů se mezitím prodávalo — počet nechávám, upravte ho prosím ručně."));
            continue;
        }
        set_stocked(&mut tx, &l, target).await?;
        tx.commit().await?;
        removed_total += added;
        ok_count += 1;
        results.push(json!({ "inventory_item_id": item, "ok": true, "removed": num_json(added), "stocked_quantity": num_json(target) }));
    }
    let n = results.len();
    Ok(json!({
        "request_id": batch["request_id"],
        "results": results,
        "removed_total": num_json(removed_total),
        "ok_count": ok_count,
        "skipped_count": n - ok_count,
    }))
}

async fn undo(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = raw.json().unwrap_or_default();
    let Some(rid) = request_id(&body) else {
        return ApiError::Invalid("Nevím, které naskladnění vrátit — obnovte prosím stránku.".into()).into_response();
    };
    let mut reg = REGISTRY.lock().await;
    reg.retain(|_, r| r.at.elapsed() <= MEMORY);
    let Some(rec) = reg.get_mut(&rid).filter(|r| r.at.elapsed() <= UNDO_WINDOW) else {
        return ApiError::NotFound("Tohle naskladnění už vrátit nejde — vrátit jde jen do deseti minut. Počty upravte prosím ručně.".into()).into_response();
    };
    if let Some(u) = &rec.undo {
        return Json(replayed(u)).into_response();
    }
    let _guard = LOCK.lock().await;
    match revert(&state, &rec.result).await {
        Ok(v) => {
            rec.undo = Some(v.clone());
            Json(v).into_response()
        }
        Err(e) => e.into_response(),
    }
}
