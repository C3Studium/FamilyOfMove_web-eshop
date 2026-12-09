//! Žádost modulu „Reklamace a zrušení“ (`return_request`) — `retrieveReturnRequest`
//! a `updateReturnRequests` jako entita MikroORM (všechny sloupce, časy ISO).

use serde_json::{Map, Value};
use sqlx::PgPool;

use crate::{
    db::row_json,
    error::{ApiError, ApiResult},
};

pub const NOT_FOUND: &str = "Žádost o reklamaci / vrácení nebyla nalezena.";

/// Sloupce, které smí `update` zapsat (ochrana jmen v SQL).
const COLUMNS: &[&str] = &[
    "status",
    "decision_note",
    "decided_at",
    "resolution",
    "resolution_note",
    "resolved_at",
    "goods_received_at",
    "refunds",
    "refund_amount",
    "refund_method",
    "refunded_at",
    "refund_account",
    "protocol_url",
    "protocol_number",
];

/// `retrieveClaim` — 404 s hláškou modulu.
pub async fn retrieve(db: &PgPool, id: &str) -> ApiResult<Value> {
    sqlx::query("select *, refund_amount::text as refund_amount_text from return_request where id = $1 and deleted_at is null")
        .bind(id)
        .fetch_optional(db)
        .await?
        .map(|r| entity(&r, None))
        .ok_or_else(|| ApiError::NotFound(NOT_FOUND.into()))
}

/// Řádek jako entita MikroORM: `numeric` načtený z DB je řetězec (`"3637"`); hodnota
/// právě zapsaná v `update` zůstává, jak ji volající dal (číslo).
pub fn entity(r: &sqlx::postgres::PgRow, written: Option<&Value>) -> Value {
    let mut m = row_json(r);
    let text = m.remove("refund_amount_text").unwrap_or(Value::Null);
    m.insert("refund_amount".into(), written.cloned().unwrap_or(text));
    Value::Object(m)
}

/// `updateReturnRequests({ id, ...patch })` → celý řádek po změně. Hodnoty jako JSON
/// (časy ISO řetězcem, `refunds` pole); typy převede `jsonb_populate_record`.
pub async fn update(db: &PgPool, id: &str, patch: Map<String, Value>) -> ApiResult<Value> {
    let cols: Vec<&str> = patch.keys().map(String::as_str).filter(|k| COLUMNS.contains(k)).collect();
    if cols.len() != patch.len() {
        return Err(ApiError::Invalid("neznámý sloupec žádosti".into()));
    }
    let list = cols.join(", ");
    let sql = format!(
        "update return_request set ({list}, updated_at) = (select {list}, now() from jsonb_populate_record(null::return_request, $2)) where id = $1 and deleted_at is null returning *, refund_amount::text as refund_amount_text"
    );
    let written = patch.get("refund_amount").cloned();
    let row = sqlx::query(&sql).bind(id).bind(Value::Object(patch)).fetch_optional(db).await?.ok_or_else(|| ApiError::NotFound(NOT_FOUND.into()))?;
    Ok(entity(&row, written.as_ref()))
}

/// `isFinalStatus`.
pub fn is_final(status: Option<&str>) -> bool {
    matches!(status, Some("resolved" | "rejected" | "cancelled"))
}
