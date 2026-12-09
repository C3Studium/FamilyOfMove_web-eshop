//! `POST /admin/workbench/inventory/add-stock` — „Doplnit kusy“ ve Skladu (`lib/add-stock.ts`).
//!
//! Přímý zápis do modulu skladu (bez workflow, tedy bez událostí `inventory-level.*` —
//! obchod obnoví jen obecná obnova po zápisu): kladné číslo přičte k úrovni na jediném
//! skladovém místě (chybí-li úroveň, založí ji), záporné odečte přesně o tolik (i pod nulu).
//! Zápisy jdou za sebou (`withStockLock`), dva souběžné přídavky se nepřepíšou.

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{products::raw, wdb};
use crate::{
    error::{ApiError, ApiResult},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/workbench/inventory/add-stock", post(add_stock))
}

pub(super) static LOCK: Mutex<()> = Mutex::const_new(());

/// `resolveRestockLocation` — jediné skladové místo obchodu, jinak chyba.
pub(super) async fn restock_location(pool: &sqlx::PgPool) -> ApiResult<String> {
    let locations: Vec<String> = sqlx::query_scalar("select id from stock_location where deleted_at is null order by id limit 5").fetch_all(pool).await?;
    match locations.len() {
        0 => Err(ApiError::Invalid("Obchod nemá žádné skladové místo — založte ho v Nastavení → Místa a doprava.".into())),
        1 => Ok(locations[0].clone()),
        _ => Err(ApiError::NotAllowed("Máte víc skladových míst — doplňte kusy ve skladu, ať skončí na tom správném.".into())),
    }
}

fn num(v: Option<&Value>) -> f64 {
    v.and_then(|x| x.as_f64().or_else(|| x.as_str().and_then(|s| s.parse().ok()))).unwrap_or(0.0)
}

/// Zápis množství úrovně jako `updateInventoryLevels` (hodnota + `raw_*`).
async fn set_stocked(tx: &mut sqlx::PgConnection, level: &wdb::Obj, value: f64) -> ApiResult<()> {
    let n = crate::db::num_json(value);
    let mut ch = wdb::Obj::new();
    ch.insert("stocked_quantity".into(), n.clone());
    ch.insert("raw_stocked_quantity".into(), json!({ "value": crate::body::js_string(&n), "precision": 20 }));
    wdb::update(tx, "inventory_level", level, &ch).await?;
    Ok(())
}

async fn add_stock(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let raw = raw(req).await;
    let body = raw.json().unwrap_or_default();
    let item = body.get("inventory_item_id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
    let qty = body.get("quantity").and_then(Value::as_f64).filter(|q| q.fract() == 0.0 && (-100_000.0..=100_000.0).contains(q) && *q != 0.0);
    let (Some(item), Some(qty)) = (item, qty) else {
        return ApiError::Invalid("Napište prosím, kolik kusů přidat (např. 3), nebo odebrat (např. -2).".into()).into_response();
    };
    let _guard = LOCK.lock().await;
    let location = match restock_location(&state.db).await {
        Ok(l) => l,
        Err(e) => return e.into_response(),
    };
    let r: ApiResult<Value> = async {
        let mut tx = state.db.begin().await?;
        let level = wdb::rows(
            &mut tx,
            "select * from inventory_level where inventory_item_id = $1[1] and location_id = $1[2] and deleted_at is null",
            &[item.clone(), location.clone()],
        )
        .await?
        .into_iter()
        .next();
        let out = if qty > 0.0 {
            match &level {
                Some(l) => {
                    let prev = num(l.get("stocked_quantity"));
                    set_stocked(&mut tx, l, prev + qty).await?;
                    json!({ "added": crate::db::num_json(qty), "removed": 0, "reserved": crate::db::num_json(num(l.get("reserved_quantity"))), "stocked_quantity": crate::db::num_json(prev + qty) })
                }
                None => {
                    tx.commit().await?;
                    super::events::create_inventory_level(&state.db, &item, &location, qty).await?;
                    return Ok(json!({ "added": crate::db::num_json(qty), "removed": 0, "reserved": 0, "stocked_quantity": crate::db::num_json(qty) }));
                }
            }
        } else {
            match &level {
                None => json!({ "added": 0, "removed": 0, "reserved": 0, "stocked_quantity": 0 }),
                Some(l) => {
                    let prev = num(l.get("stocked_quantity"));
                    let next = prev - qty.abs();
                    if next != prev {
                        set_stocked(&mut tx, l, next).await?;
                    }
                    json!({ "added": 0, "removed": crate::db::num_json(prev - next), "reserved": crate::db::num_json(num(l.get("reserved_quantity"))), "stocked_quantity": crate::db::num_json(next) })
                }
            }
        };
        tx.commit().await?;
        Ok(out)
    }
    .await;
    match r {
        Ok(v) => Json(json!({
            "inventory_item_id": item,
            "location_id": location,
            "added": v["added"],
            "removed": v["removed"],
            "reserved": v["reserved"],
            "stocked_quantity": v["stocked_quantity"],
        }))
        .into_response(),
        Err(e) => e.into_response(),
    }
}
