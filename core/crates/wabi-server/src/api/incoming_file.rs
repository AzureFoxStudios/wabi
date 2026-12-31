//! Taking in a file without holding more of it in memory than its limit allows.
//!
//! The server's ceiling for a whole request is meant for large attachments (50
//! GiB unless the operator lowers it). A door that first collects a file and
//! measures it afterwards would take that much memory for anybody who may use
//! it. So a handler that keeps a file from a form in memory takes [`FileForm`]
//! and never a bare `Multipart`.

use axum::extract::{multipart::MultipartError, DefaultBodyLimit, FromRequest, Multipart, Request};
use axum::http::StatusCode;

use crate::error::{AppError, Result};

/// The names, types and boundaries around the file.
const REST_OF_THE_FORM: usize = 64 * 1024;

/// A form with one file of at most `LIMIT` bytes. The limit is on the request:
/// the form reader reads ahead as fast as the sender sends, so to stop asking
/// it for more would not stop it.
///
/// Give `LIMIT` as a plain name. scripts/security/generate_authz_matrix.py takes
/// the first `{` after a handler's name for the start of its body.
pub struct FileForm<const LIMIT: usize>(Multipart);

pub struct FormFile {
    pub file_name: Option<String>,
    pub content_type: Option<String>,
    pub bytes: Vec<u8>,
}

impl<S: Send + Sync, const LIMIT: usize> FromRequest<S> for FileForm<LIMIT> {
    type Rejection = <Multipart as FromRequest<S>>::Rejection;

    async fn from_request(mut request: Request, state: &S) -> std::result::Result<Self, Self::Rejection> {
        DefaultBodyLimit::max(LIMIT + REST_OF_THE_FORM).apply(&mut request);
        Multipart::from_request(request, state).await.map(Self)
    }
}

impl<const LIMIT: usize> FileForm<LIMIT> {
    /// The file with one of these names; `None` when there is none or it is
    /// empty. The last one counts when there are several.
    pub(crate) async fn file(mut self, names: &[&str]) -> Result<Option<FormFile>> {
        let mut found = None;
        while let Some(field) = self.0.next_field().await.map_err(Self::refusal)? {
            if !field.name().is_some_and(|name| names.contains(&name)) {
                continue;
            }
            crate::upload_limits::check_name(field.file_name().unwrap_or_default())?;
            let file_name = field.file_name().map(str::to_owned);
            let content_type = field.content_type().map(str::to_owned);
            let bytes = field.bytes().await.map_err(Self::refusal)?.to_vec();
            if bytes.len() > LIMIT {
                return Err(Self::too_large());
            }
            found = Some(FormFile { file_name, content_type, bytes });
        }
        Ok(found.filter(|file| !file.bytes.is_empty()))
    }

    fn too_large() -> AppError {
        AppError::TooLarge(format!("This file is too large. It may be {} MB at most.", LIMIT / 1024 / 1024))
    }

    fn refusal(error: MultipartError) -> AppError {
        match error.status() {
            StatusCode::PAYLOAD_TOO_LARGE => Self::too_large(),
            _ => AppError::BadRequest("The file did not arrive completely. Try again.".into()),
        }
    }
}

/// Whether reading a body stopped at the server's ceiling for a whole request.
pub(crate) fn stopped_at_the_ceiling(error: &axum::Error) -> bool {
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(current) = source {
        if current.is::<http_body_util::LengthLimitError>() {
            return true;
        }
        source = current.source();
    }
    false
}
