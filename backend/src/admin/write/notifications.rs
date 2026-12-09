//! `POST /admin/notifications/:id/retry` — „Poslat znovu“ u nezdařeného e-mailu
//! (`api/admin/notifications/[id]/retry`): nový řádek notifikace se stejným obsahem,
//! `original_notification_id` = první řádek řetězu, klíč `…:rN` (`nextAttemptKey`,
//! společný s jobem `watch-failed-emails`). Odpověď `{sent, notification}`.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};

use crate::{
    db::row_json,
    error::ApiError,
    jobs::watch_failed_emails::next_attempt_key,
    provoz::{self, notify},
    AppState,
};

pub fn routes(r: Router<Arc<AppState>>) -> Router<Arc<AppState>> {
    r.route("/admin/notifications/{id}/retry", post(retry))
}

async fn retry(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> Response {
    let row = match sqlx::query("select * from notification where id = $1 and deleted_at is null").bind(&id).fetch_optional(&state.db).await {
        Ok(Some(r)) => row_json(&r),
        Ok(None) => return ApiError::NotFound(format!("Notifikace {id} neexistuje.")).into_response(),
        Err(e) => return ApiError::Db(e).into_response(),
    };
    let s = |k: &str| row.get(k).and_then(Value::as_str).map(String::from);
    let ctx = provoz::Ctx::new(state.db.clone(), state.http.clone(), state.cfg.clone());
    let input = notify::NewNotification {
        to: s("to").unwrap_or_default(),
        channel: s("channel").unwrap_or_default(),
        template: s("template").unwrap_or_default(),
        data: row.get("data").cloned().unwrap_or(Value::Null),
        trigger_type: s("trigger_type"),
        resource_id: s("resource_id"),
        resource_type: s("resource_type"),
        receiver_id: s("receiver_id"),
        original_notification_id: s("original_notification_id").or_else(|| Some(id.clone())),
        idempotency_key: next_attempt_key(s("idempotency_key").as_deref()),
        ..Default::default()
    };
    match notify::create_notifications(&ctx, vec![input]).await {
        Ok(created) => {
            let n = match created.ids.first() {
                // Serializace modulu: i `provider: {id}` (vztah k poskytovateli).
                Some(nid) => sqlx::query("select * from notification where id = $1").bind(nid).fetch_optional(&state.db).await.ok().flatten().map(|r| {
                    let mut m = row_json(&r);
                    if let Some(p) = m.get("provider_id").cloned().filter(|p| !p.is_null()) {
                        m.insert("provider".into(), json!({ "id": p }));
                    }
                    Value::Object(m)
                }),
                None => None,
            };
            Json(json!({ "sent": true, "notification": n.unwrap_or(Value::Null) })).into_response()
        }
        Err(e) => {
            tracing::error!("[notifications] Opakované odeslání {id} selhalo: {e:#}");
            Json(json!({ "sent": false, "message": e.to_string() })).into_response()
        }
    }
}
