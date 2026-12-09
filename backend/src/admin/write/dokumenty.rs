//! Dokumenty ke stažení — `GET/POST /admin/dokumenty` (`api/admin/dokumenty/route.ts`,
//! modul `dokumenty`, tabulka `site_document`).
//!
//! GET: `expected` (místa z katalogu `DOCUMENT_SLOTS` — v projektu prázdný) a `extra`
//! (všechno nahrané). POST: k jednomu jménu (`key`) uloží adresu souboru — existující
//! řádek přepíše, jinak založí nový. Tělo mimo schéma zod → Medusa (přesná chyba).

use std::sync::Arc;

use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Map, Value};

use super::{wdb, Raw};
use crate::{db::row_json, error::ApiResult, ids, AppState};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/dokumenty", get(list).post(save))
}

fn na_vystup(d: &Map<String, Value>) -> Value {
    let g = |k: &str| d.get(k).cloned().unwrap_or(Value::Null);
    json!({
        "id": g("id"), "key": g("key"), "title": g("title"), "file_url": g("file_url"), "file_name": g("file_name"),
        "mime_type": g("mime_type"), "size": g("size"), "updated_at": g("updated_at"),
    })
}

async fn list(State(state): State<Arc<AppState>>) -> ApiResult<Json<Value>> {
    let rows = sqlx::query("select * from site_document where deleted_at is null order by id").fetch_all(&state.db).await?;
    // `DOCUMENT_SLOTS` je prázdný: nic se neočekává, všechno je „navíc“.
    let extra: Vec<Value> = rows.iter().map(|r| na_vystup(&row_json(r))).collect();
    Ok(Json(json!({ "expected": [], "extra": extra })))
}

/// `PostAdminDocumentSchema` — `None` = jiný tvar (chybu napíše Medusa).
fn parse(body: &Map<String, Value>) -> Option<(String, Map<String, Value>, Option<String>)> {
    let key = body.get("key")?.as_str()?;
    let ok_key = !key.is_empty()
        && key.as_bytes()[0].is_ascii_lowercase() | key.as_bytes()[0].is_ascii_digit()
        && key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !ok_key {
        return None;
    }
    let file_url = body.get("file_url")?.as_str()?;
    if file_url.is_empty() {
        return None;
    }
    let mut soubor = Map::new();
    soubor.insert("file_url".into(), json!(file_url));
    for k in ["file_name", "mime_type"] {
        match body.get(k) {
            None => {}
            Some(Value::String(s)) => {
                soubor.insert(k.into(), json!(s));
            }
            _ => return None,
        }
    }
    match body.get("size") {
        None => {}
        // Sloupec je `integer` — desetinné číslo by Medusa neuložila (chybu ať vrátí ona).
        Some(Value::Number(n)) if n.is_i64() => {
            soubor.insert("size".into(), Value::Number(n.clone()));
        }
        _ => return None,
    }
    let title = match body.get("title") {
        None => None,
        Some(Value::String(s)) => Some(s.clone()),
        _ => return None,
    };
    // Neznámý klíč: `validateAndTransformBody` je přísný (400 „Unrecognized fields“) → Medusa.
    if body.keys().any(|k| !["key", "file_url", "file_name", "mime_type", "size", "title"].contains(&k.as_str())) {
        return None;
    }
    Some((key.to_string(), soubor, title))
}

async fn save(State(state): State<Arc<AppState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap_or_default();
    let raw = Raw { method: parts.method, uri: parts.uri, headers: parts.headers, body: bytes };
    let Some((key, soubor, title)) = raw.json().as_ref().and_then(parse) else {
        return crate::error::ApiError::Invalid("Invalid request: document needs key, file_url, file_name, mime_type, size (integer) and title".into()).into_response();
    };
    let nazev = title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    let Some(nazev) = nazev else {
        // Katalog míst je prázdný — bez názvu to nejde.
        return (StatusCode::BAD_REQUEST, Json(json!({ "message": "Dokument potřebuje název, pod kterým se ukáže." }))).into_response();
    };
    let res: ApiResult<Value> = async {
        let mut tx = state.db.begin().await?;
        let current = wdb::rows(&mut tx, "select * from site_document where key = $1[1] and deleted_at is null order by id limit 1", &[key.clone()]).await?;
        let mut data = soubor;
        data.insert("title".into(), json!(nazev));
        let id = match current.first() {
            Some(cur) => {
                wdb::update(&mut tx, "site_document", cur, &data).await?;
                wdb::s(cur, "id").unwrap_or_default().to_string()
            }
            None => {
                let id = ids::ulid();
                let mut row = Map::new();
                row.insert("id".into(), json!(id));
                row.insert("key".into(), json!(key));
                for k in ["title", "file_url", "file_name", "mime_type", "size"] {
                    row.insert(k.into(), data.get(k).cloned().unwrap_or(Value::Null));
                }
                wdb::insert(&mut tx, "site_document", &row).await?;
                id
            }
        };
        let doc = wdb::get(&mut tx, "site_document", &id).await?.unwrap_or_default();
        tx.commit().await?;
        Ok(Value::Object(doc))
    }
    .await;
    match res {
        Ok(d) => Json(json!({ "document": d })).into_response(),
        Err(e) => e.into_response(),
    }
}
