//! Application error types

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use thiserror::Error;

#[derive(Error, Debug)]
pub enum AppError {
    #[error("Bad request: {0}")]
    BadRequest(String),

    #[error("Unauthorized: {0}")]
    Unauthorized(String),

    #[error("Too many requests: {0}")]
    #[allow(dead_code)]
    TooManyRequests(String),

    /// Too many wrong passwords; seconds until the next try.
    #[error("Too many wrong passwords; {seconds}s to wait")]
    TooManyAttempts { seconds: u64 },

    /// The server has more passwords to check than it can. Nobody's mistake.
    #[error("Too many password checks at once")]
    PasswordChecksBusy,

    #[error("Forbidden: {0}")]
    Forbidden(String),

    /// The caller is muted or timed out here. `until` is the end (RFC 3339);
    /// `None` when it has no end time.
    #[error("{message}")]
    Restricted { code: &'static str, message: String, until: Option<String> },

    /// Longer than one message, page or post may be, or more than one account writes in an
    /// hour. An app finds its own words by `code`; `message` says it in English.
    #[error("{message}")]
    TooMuch { status: StatusCode, code: &'static str, message: &'static str },

    #[error("Not found: {0}")]
    #[allow(dead_code)]
    NotFound(String),

    /// It was there once: somebody deleted it.
    #[error("Gone: {0}")]
    Gone(&'static str),

    #[error("Conflict: {0}")]
    Conflict(String),

    /// A change that builds on something the server never got. All of it together goes through.
    #[error("Incomplete: {0}")]
    Incomplete(&'static str),

    /// More than this door takes. The text names the limit and is sent.
    #[error("Too large: {0}")]
    TooLarge(String),

    /// A check the answer depends on cannot be read right now. The text is sent.
    #[error("Unavailable: {0}")]
    ServiceUnavailable(String),

    #[error("Internal error: {0}")]
    Internal(String),

    #[error("Database error: {0}")]
    #[allow(dead_code)]
    Database(String),

    #[error("Bcrypt error: {0}")]
    Bcrypt(#[from] bcrypt::BcryptError),

    #[error("JWT error: {0}")]
    Jwt(#[from] jsonwebtoken::errors::Error),

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Anyhow error: {0}")]
    Anyhow(#[from] anyhow::Error),

    #[error("HTTP client error: {0}")]
    Reqwest(#[from] reqwest::Error),

    #[error("WDB error: {0}")]
    Wdb(#[from] wabidb::error::WabiError),
}

/// "1 second", "45 seconds", "2 minutes": rounded up, never down.
fn plain_wait(seconds: u64) -> String {
    let (count, unit) = if seconds > 90 {
        (seconds.div_ceil(60), "minute")
    } else {
        (seconds.max(1), "second")
    };
    format!("{count} {unit}{}", if count == 1 { "" } else { "s" })
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        // Internal errors may carry host paths, database records or upstream
        // URLs with credentials. Preserve diagnostics in server logs only.
        #[cfg(feature = "wabi-lore")]
        if let Self::Anyhow(error) = &self {
            if let Some(typed) = wabi_lore::LoreError::find(error) {
                let (status, error_type, message) = match typed {
                    wabi_lore::LoreError::DependencyMissing { program, .. } => {
                        // The detail names a host path; keep it in the log.
                        tracing::error!(error = ?self, "lore dependency missing");
                        (
                            StatusCode::SERVICE_UNAVAILABLE,
                            "ServiceUnavailable",
                            format!("Lore addon dependency missing: {program}"),
                        )
                    }
                    wabi_lore::LoreError::InvalidImportUrl(reason) => {
                        (StatusCode::BAD_REQUEST, "BadRequest", reason.clone())
                    }
                    wabi_lore::LoreError::PathIgnored => (
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "Unprocessable",
                        typed.to_string(),
                    ),
                    wabi_lore::LoreError::WaitsToBePublished => (StatusCode::LOCKED, "WaitsToBePublished", typed.to_string()),
                    wabi_lore::LoreError::CannotRecord(_) => (StatusCode::UNPROCESSABLE_ENTITY, "CannotRecord", typed.to_string()),
                    wabi_lore::LoreError::Stale(_) => (StatusCode::CONFLICT, "StaleEtag", typed.to_string()),
                };
                return (status, Json(json!({ "error": message, "type": error_type })))
                    .into_response();
            }
        }
        if let Self::TooManyAttempts { seconds } = self {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                [(axum::http::header::RETRY_AFTER, seconds.to_string())],
                Json(json!({
                    "error": format!(
                        "Too many wrong passwords were tried here. Wait {}, then try again.",
                        plain_wait(seconds)
                    ),
                    "type": "TooManyAttempts",
                    "retryAfter": seconds,
                })),
            )
                .into_response();
        }
        if let Self::PasswordChecksBusy = self {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                [(axum::http::header::RETRY_AFTER, "5")],
                Json(json!({
                    "error": "The server is checking a lot of passwords right now. Wait a moment, then try again.",
                    "type": "PasswordChecksBusy",
                    "retryAfter": 5,
                })),
            )
                .into_response();
        }
        if let Self::Restricted { code, message, until } = self {
            return (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": message, "type": "Forbidden", "code": code, "until": until })),
            )
                .into_response();
        }
        let full = match &self {
            Self::Io(error) => Some(error),
            Self::Anyhow(error) => error.chain().find_map(|cause| cause.downcast_ref()),
            _ => None,
        }.filter(|error: &&std::io::Error| error.kind() == std::io::ErrorKind::StorageFull);
        if let Some(error) = full {
            tracing::error!(%error, "the disk is full");
            return crate::upload_limits::NO_ROOM.into_response();
        }
        if let Self::TooMuch { status, code, message } = self {
            let error_type = match status {
                StatusCode::TOO_MANY_REQUESTS => "TooManyRequests",
                StatusCode::INSUFFICIENT_STORAGE => "ServerFull",
                _ => "BadRequest",
            };
            // These are in the log already, with the account: an hour that is used up (`WritingBudget`)
            // and a full share of the disk (`upload_share`).
            if status != StatusCode::TOO_MANY_REQUESTS && !code.starts_with("own_files_full") {
                crate::limit_log::reached(code, None);
            }
            return (status, Json(json!({ "error": message, "type": error_type, "code": code }))).into_response();
        }
        let error_type = match &self {
            Self::BadRequest(_) | Self::TooMuch { .. } => "BadRequest",
            Self::Unauthorized(_) => "Unauthorized",
            Self::TooManyRequests(_) => "TooManyRequests",
            Self::TooManyAttempts { .. } => "TooManyAttempts",
            Self::PasswordChecksBusy => "PasswordChecksBusy",
            Self::Forbidden(_) | Self::Restricted { .. } => "Forbidden",
            Self::NotFound(_) => "NotFound",
            Self::Gone(_) => "Gone",
            Self::Conflict(_) => "Conflict",
            Self::Incomplete(_) => "Incomplete",
            Self::TooLarge(_) => "TooLarge",
            Self::ServiceUnavailable(_) => "ServiceUnavailable",
            Self::Jwt(_) => "Jwt",
            Self::Wdb(wabidb::error::WabiError::Database { fault: wabidb::error::DatabaseFault::Full, .. }) => "DiskFull",
            Self::Wdb(wabidb::error::WabiError::Validation { command, .. })
                if matches!(
                    command.as_str(),
                    "room_owner_precondition" | "user_identity"
                ) =>
            {
                "Conflict"
            }
            _ => "Internal",
        };
        if error_type == "Internal" {
            tracing::error!(error = ?self, "request failed internally");
        }
        let (status, error_message) = match &self {
            AppError::BadRequest(msg) => (StatusCode::BAD_REQUEST, msg.clone()),
            AppError::Unauthorized(msg) => (StatusCode::UNAUTHORIZED, msg.clone()),
            AppError::Forbidden(msg) => (StatusCode::FORBIDDEN, msg.clone()),
            AppError::TooManyRequests(msg) => (StatusCode::TOO_MANY_REQUESTS, msg.clone()),
            AppError::NotFound(msg) => (StatusCode::NOT_FOUND, msg.clone()),
            AppError::Gone(msg) => (StatusCode::GONE, (*msg).into()),
            AppError::Conflict(msg) => (StatusCode::CONFLICT, msg.clone()),
            AppError::Incomplete(msg) => (StatusCode::FAILED_DEPENDENCY, msg.to_string()),
            AppError::TooLarge(msg) => (StatusCode::PAYLOAD_TOO_LARGE, msg.clone()),
            AppError::ServiceUnavailable(msg) => (StatusCode::SERVICE_UNAVAILABLE, msg.clone()),
            AppError::Jwt(msg) => (StatusCode::UNAUTHORIZED, msg.to_string()),
            AppError::Wdb(wabidb::error::WabiError::Database { fault: wabidb::error::DatabaseFault::Full, .. }) => (
                StatusCode::INSUFFICIENT_STORAGE,
                "Not saved: the server's disk is full. Whoever runs the server has to make room first.".into(),
            ),
            AppError::Wdb(wabidb::error::WabiError::Validation { command, .. })
                if command == "user_identity" =>
            {
                (
                    StatusCode::CONFLICT,
                    "Account changed or username is already in use".into(),
                )
            }
            AppError::Wdb(wabidb::error::WabiError::Validation { command, .. })
                if command == "room_owner_precondition" =>
            {
                (
                    StatusCode::CONFLICT,
                    "This room changed owners before the write could be committed".into(),
                )
            }
            _ => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "Internal server error".into(),
            ),
        };

        let body = Json(json!({
            "error": error_message,
            "type": error_type,
        }));

        (status, body).into_response()
    }
}

pub type Result<T> = std::result::Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_room_owner_is_an_http_conflict() {
        let error = AppError::Wdb(wabidb::error::WabiError::Validation {
            command: "room_owner_precondition".into(),
            reason: "changed before commit".into(),
        });
        assert_eq!(error.into_response().status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn a_full_disk_is_named_without_its_details() {
        let error = AppError::Wdb(wabidb::error::WabiError::Database {
            fault: wabidb::error::DatabaseFault::Full,
            detail: "nothing was saved: /host/private".into(),
        });
        let response = error.into_response();
        assert_eq!(response.status(), StatusCode::INSUFFICIENT_STORAGE);
        let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        let body = String::from_utf8(body.to_vec()).unwrap();
        assert!(body.contains("the server's disk is full") && !body.contains("/host"), "{body}");
    }

    #[tokio::test]
    async fn internal_errors_do_not_publish_host_paths_records_or_credentials() {
        const PRIVATE: &str =
            "fixture-private-detail /host/private/key https://upstream.invalid/?token=fixture";
        for error in [
            AppError::Internal(PRIVATE.into()),
            AppError::Database(PRIVATE.into()),
            AppError::Io(std::io::Error::other(PRIVATE)),
            AppError::Anyhow(anyhow::anyhow!(PRIVATE)),
            AppError::Wdb(wabidb::error::WabiError::InternalInvariantViolated {
                invariant: PRIVATE.into(),
            }),
        ] {
            let response = error.into_response();
            assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
            let bytes = axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                body,
                json!({"error": "Internal server error", "type": "Internal"})
            );
        }
        let response = AppError::BadRequest("Choose a valid channel".into()).into_response();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "Choose a valid channel");
        assert_eq!(body["type"], "BadRequest");
    }
}
