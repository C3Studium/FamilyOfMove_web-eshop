//! Chyby ve tvaru Medusy: `{"type": "...", "message": "..."}` a stejné stavové kódy.

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    NotAllowed(String),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Unauthorized(String),
    /// 422 jako Medusa `DUPLICATE_ERROR` (např. účet s tímto e-mailem už existuje).
    #[error("{0}")]
    Duplicate(String),
    /// Hotová odpověď s vlastním tělem — middleware Medusy (`{"message": "Unauthorized"}`)
    /// a vlastní routy projektu, které chyby tvarem Medusy nevrací.
    #[error("{0} {1}")]
    Json(StatusCode, serde_json::Value),
    #[error(transparent)]
    Db(#[from] sqlx::Error),
    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, ty, message) = match &self {
            ApiError::NotFound(m) => (StatusCode::NOT_FOUND, "not_found", m.clone()),
            ApiError::NotAllowed(m) => (StatusCode::BAD_REQUEST, "not_allowed", m.clone()),
            ApiError::Invalid(m) => (StatusCode::BAD_REQUEST, "invalid_data", m.clone()),
            ApiError::Unauthorized(m) => (StatusCode::UNAUTHORIZED, "unauthorized", m.clone()),
            ApiError::Duplicate(m) => {
                let body = json!({ "code": "invalid_request_error", "type": "duplicate_error", "message": m });
                return (StatusCode::UNPROCESSABLE_ENTITY, Json(body)).into_response();
            }
            ApiError::Json(status, body) => return (*status, Json(body.clone())).into_response(),
            ApiError::Db(e) => {
                tracing::error!(error = %e, "databáze");
                (StatusCode::INTERNAL_SERVER_ERROR, "unknown_error", UNKNOWN.into())
            }
            ApiError::Other(e) => {
                tracing::error!(error = %e, "chyba");
                (StatusCode::INTERNAL_SERVER_ERROR, "unknown_error", UNKNOWN.into())
            }
        };
        if status == StatusCode::INTERNAL_SERVER_ERROR {
            return (status, Json(json!({ "code": ty, "type": ty, "message": message }))).into_response();
        }
        (status, Json(json!({ "type": ty, "message": message }))).into_response()
    }
}

const UNKNOWN: &str = "An unknown error occurred.";

impl ApiError {
    /// `{"message": "…"}` s daným stavem — tvar vlastních rout projektu.
    pub fn message(status: StatusCode, message: impl Into<String>) -> Self {
        ApiError::Json(status, json!({ "message": message.into() }))
    }
}

pub type ApiResult<T> = Result<T, ApiError>;
