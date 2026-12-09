//! Publishable API klíč (`x-publishable-api-key`) pro /store routy — stejné chyby
//! jako Medusa. Platné klíče se drží minutu v paměti.

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    extract::{Request, State},
    middleware::Next,
    response::{IntoResponse, Response},
};
use sqlx::Row;
use tokio::sync::RwLock;

use crate::{error::ApiError, AppState};

const TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
pub struct PublishableKey {
    pub id: String,
    pub sales_channel_ids: Vec<String>,
}

#[derive(Default)]
pub struct KeyCache {
    inner: RwLock<HashMap<String, (Instant, Option<PublishableKey>)>>,
}

impl KeyCache {
    pub async fn resolve(&self, pool: &sqlx::PgPool, token: &str) -> Result<Option<PublishableKey>, sqlx::Error> {
        if let Some((at, hit)) = self.inner.read().await.get(token) {
            if at.elapsed() < TTL {
                return Ok(hit.clone());
            }
        }
        let row = sqlx::query(
            "select id from api_key where token = $1 and type = 'publishable' and deleted_at is null \
             and (revoked_at is null or revoked_at > now())",
        )
        .bind(token)
        .fetch_optional(pool)
        .await?;
        let key = match row {
            None => None,
            Some(r) => {
                let id: String = r.get(0);
                let sales_channel_ids = sqlx::query(
                    "select sales_channel_id from publishable_api_key_sales_channel \
                     where publishable_key_id = $1 and deleted_at is null",
                )
                .bind(&id)
                .fetch_all(pool)
                .await?
                .iter()
                .map(|r| r.get::<String, _>(0))
                .collect();
                Some(PublishableKey { id, sales_channel_ids })
            }
        };
        self.inner.write().await.insert(token.to_string(), (Instant::now(), key.clone()));
        Ok(key)
    }
}

/// Middleware pro /store: bez platného klíče 400 se stejnou zprávou jako Medusa.
pub async fn require_publishable_key(State(state): State<Arc<AppState>>, mut req: Request, next: Next) -> Response {
    let token = req
        .headers()
        .get("x-publishable-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let Some(token) = token.filter(|t| !t.is_empty()) else {
        return ApiError::NotAllowed(
            "Publishable API key required in the request header: x-publishable-api-key. \
             You can manage your keys in settings in the dashboard."
                .into(),
        )
        .into_response();
    };
    match state.keys.resolve(&state.db, &token).await {
        Ok(Some(key)) => {
            req.extensions_mut().insert(key);
            next.run(req).await
        }
        Ok(None) => ApiError::NotAllowed("A valid publishable key is required to proceed with the request".into()).into_response(),
        Err(e) => ApiError::Db(e).into_response(),
    }
}
