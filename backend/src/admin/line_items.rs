//! `GET /admin/orders/:id/line-items` — položky objednávky ve všech verzích
//! (`api/admin/orders/[id]/line-items/route.js`): `query.graph` nad `order_item`
//! (výchozí pole `id, order_id, item_id, version, *item`), pak sloučení podle `item_id`
//! — zůstane nejvyšší verze a `history.version {from, to}`. Admin to volá u změn
//! objednávky (odebrané položky: `fields=+quantity&item_id=…`, `item_id=…&version=N`).
//!
//! Umí `fields` jen jako `+pole` řádku `order_item`; ostatní (`*item.variant`…) admin
//! neposílá → 400.

use std::sync::Arc;

use axum::{
    extract::{Path, Request, State},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};

use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
    store::catalog::query_pairs,
    AppState,
};

fn bad(msg: String) -> Response {
    ApiError::Invalid(msg).into_response()
}

const ITEM_COLS: &[&str] = &["quantity", "fulfilled_quantity", "delivered_quantity", "shipped_quantity", "return_requested_quantity", "return_received_quantity", "return_dismissed_quantity", "written_off_quantity", "unit_price", "compare_at_unit_price", "metadata", "created_at", "updated_at", "deleted_at"];

pub async fn line_items(State(state): State<Arc<AppState>>, Path(order_id): Path<String>, req: Request) -> Response {
    let q = query_pairs(&req);
    let mut extra: Vec<String> = vec![];
    let mut ids: Vec<String> = vec![];
    let mut item_ids: Vec<String> = vec![];
    let mut version: Option<i64> = None;
    for (k, v) in &q {
        match k.as_str() {
            "fields" => {
                for f in v.split(',').map(str::trim).filter(|f| !f.is_empty()) {
                    match f.strip_prefix('+').filter(|c| ITEM_COLS.contains(c) || c.strip_prefix("raw_").is_some_and(|r| ITEM_COLS.contains(&r))) {
                        Some(c) => extra.push(c.to_string()),
                        None => return bad(format!("Pole {f} u položek objednávky nejde vybrat (jen +sloupec řádku order_item).")),
                    }
                }
            }
            k if k == "id" || (k.starts_with("id[") && k.ends_with(']')) => ids.push(v.clone()),
            k if k == "item_id" || (k.starts_with("item_id[") && k.ends_with(']')) => item_ids.push(v.clone()),
            "version" => {
                // `parseInt` — jen celé číslo.
                match v.trim().parse::<i64>() {
                    Ok(n) => version = Some(n),
                    Err(_) => return bad("version musí být celé číslo.".into()),
                }
            }
            other => return bad(format!("Invalid request: Unrecognized fields: '{other}'")),
        }
    }
    if q.iter().filter(|(k, _)| k == "fields" || k == "version").count() > 1 {
        return bad("fields a version smí být v dotazu jen jednou.".into());
    }
    match load(&state, &order_id, &extra, &ids, &item_ids, version).await {
        Ok(v) => Json(json!({ "order_items": v })).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn load(state: &AppState, order_id: &str, extra: &[String], ids: &[String], item_ids: &[String], version: Option<i64>) -> ApiResult<Vec<Value>> {
    let rows = sqlx::query(
        "select * from order_item where order_id = $1 and deleted_at is null
           and (cardinality($2::text[]) = 0 or id = any($2)) and (cardinality($3::text[]) = 0 or item_id = any($3))
           and ($4::int is null or version = $4) order by id",
    )
    .bind(order_id)
    .bind(ids)
    .bind(item_ids)
    .bind(version.map(|v| v as i32))
    .fetch_all(&state.db)
    .await?;
    let rows: Vec<Map<String, Value>> = rows.iter().map(row_json).collect();
    let line_ids: Vec<String> = rows.iter().filter_map(|r| r.get("item_id").and_then(Value::as_str).map(String::from)).collect();
    let lines: Vec<Map<String, Value>> = sqlx::query("select * from order_line_item where id = any($1) and deleted_at is null").bind(&line_ids).fetch_all(&state.db).await?.iter().map(row_json).collect();
    let mut out: Vec<(String, Map<String, Value>)> = vec![];
    for r in rows {
        let item_id = r.get("item_id").and_then(Value::as_str).unwrap_or("").to_string();
        let v = r.get("version").and_then(Value::as_i64).unwrap_or(0);
        let mut m = Map::new();
        for k in ["id", "order_id", "item_id", "version"] {
            m.insert(k.into(), r.get(k).cloned().unwrap_or(Value::Null));
        }
        for k in extra {
            m.insert(k.clone(), r.get(k).cloned().unwrap_or(Value::Null));
        }
        // Odkaz bez cíle (smazaná položka) joiner nevloží.
        if let Some(l) = lines.iter().find(|l| l.get("id").and_then(Value::as_str) == Some(item_id.as_str())) {
            // `totals_id` model položky nezná (MikroORM ho nevrací).
            let mut l = l.clone();
            l.remove("totals_id");
            m.insert("item".into(), Value::Object(l));
        }
        match out.iter_mut().find(|(k, _)| *k == item_id) {
            None => {
                m.insert("history".into(), json!({ "version": { "from": v, "to": v } }));
                out.push((item_id, m));
            }
            Some((_, cur)) => {
                let h = cur.get("history").cloned().unwrap_or(Value::Null);
                let from = h.pointer("/version/from").and_then(Value::as_i64).unwrap_or(v).min(v);
                let to = h.pointer("/version/to").and_then(Value::as_i64).unwrap_or(v).max(v);
                let history = json!({ "version": { "from": from, "to": to } });
                if v > cur.get("version").and_then(Value::as_i64).unwrap_or(i64::MIN) {
                    m.insert("history".into(), history);
                    *cur = m;
                } else {
                    cur.insert("history".into(), history);
                }
            }
        }
    }
    Ok(out.into_iter().map(|(_, m)| Value::Object(m)).collect())
}
