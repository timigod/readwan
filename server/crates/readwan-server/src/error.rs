use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use readwan_auth::AuthError;

pub type Result<T> = std::result::Result<T, ApiError>;

/// A refusal, answered as `{"error": "..."}`.
#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("This edition changed. Reload it and try again.")]
    StaleEdition(i64),
    #[error("{1}")]
    Refused(StatusCode, &'static str),
    #[error(transparent)]
    Auth(#[from] AuthError),
    #[error("Something went wrong. Try again.")]
    Internal(#[source] Box<dyn std::error::Error + Send + Sync>),
}

impl ApiError {
    pub const NOT_FOUND: Self = Self::Refused(StatusCode::NOT_FOUND, "Not found.");
    pub const FORBIDDEN: Self = Self::Refused(StatusCode::FORBIDDEN, "You do not have access to this.");
    /// The library knows the book, but its file was moved, replaced or is unreadable.
    pub const FILE_GONE: Self = Self::Refused(StatusCode::GONE, "The file for this book is missing or has changed.");

    pub fn bad(message: &'static str) -> Self {
        Self::Refused(StatusCode::BAD_REQUEST, message)
    }

    pub fn internal(error: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> Self {
        Self::Internal(error.into())
    }
}

macro_rules! internal {
    ($($source:ty),+) => {
        $(impl From<$source> for ApiError {
            fn from(error: $source) -> Self {
                Self::internal(error)
            }
        })+
    };
}
internal!(sqlx::Error, serde_json::Error, std::io::Error, tokio::task::JoinError, axum::http::Error);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match &self {
            Self::Refused(status, _) => *status,
            Self::StaleEdition(revision) => {
                return (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({"error":self.to_string(),"manifestRevision":revision})),
                )
                    .into_response();
            }
            Self::Auth(_) => {
                let Self::Auth(error) = self else { unreachable!() };
                return error.into_response();
            }
            Self::Internal(source) => {
                tracing::error!(%source, "request failed");
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        (status, Json(serde_json::json!({ "error": self.to_string() }))).into_response()
    }
}

/// Read a JSON body, whatever content type an e-reader gives it.
pub fn from_json<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|_| ApiError::bad("That request was not understood."))
}
