//! File upload routes - resumable uploads with real file storage
//!
//! Implements:
//! - POST /api/upload/resumable/init - Initialize or resume an upload
//! - PUT  /api/upload/resumable/chunk - Upload a chunk
//! - POST /api/upload/resumable/complete - Finalize upload
//! - POST /api/upload/small/{filename} - Add the small copy of an uploaded photo
//!
//! Files are stored in the configured `uploads_dir`:
//! - Temp chunks: `{uploads_dir}/.tmp/{upload_id}`
//! - Completed files: `{uploads_dir}/{uuid}.{ext}`
//!
//! The server must also serve static files from uploads_dir via a separate route.
//!
//! Credentials: init and complete need the signed-in account that started the
//! upload (resuming through init too). The chunk route needs only the
//! `x-upload-token` header, a capability token for that one upload; see
//! [`upload_chunk`] for why the account is not checked there.

use axum::{
    extract::{FromRequest, Query, Request, State},
    response::{IntoResponse, Response},
    routing::{post, put},
    Json, Router,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf, sync::Arc};
use tokio::fs::{File, OpenOptions};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Mutex, OwnedSemaphorePermit, RwLock, Semaphore};
use tower_http::limit::RequestBodyLimitLayer;
use uuid::Uuid;

use super::incoming_file::FileForm;
use crate::auth_extractor::AuthUser;
use crate::error::Result;
use crate::state::AppState;
use crate::upload_limits;
use crate::upload_registry::UploadKind;

pub(super) const MAX_RESUMABLE_CHUNK_BYTES: usize = 8 * 1024 * 1024;
/// The server icon, banner and posters. The app itself offers 10 MB.
const BRANDING_MAX_BYTES: usize = 25 * 1024 * 1024;

/// What an AI prepared an upload for over its connection, and the member it did that
/// for. Only that same tool finishes it, for that same member; the routes of this file
/// never do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum PreparedFor {
    Gallery(i64),
    /// A picture for a chat post (`ai_chat_post`). It may go where the post may go,
    /// which can be an Announcement channel the AI was picked for.
    ChatPost(i64),
}

/// Upload session state — stored in-memory for the lifetime of the server process.
#[derive(Debug, Clone)]
pub struct UploadSession {
    pub upload_id: String,
    pub file_name: String,
    pub file_size: u64,
    #[allow(dead_code)]
    pub mime_type: String,
    #[allow(dead_code)]
    pub channel_id: String,
    /// The file is for an album of the room, so the room's album rule decides.
    pub for_album: bool,
    /// Set for an upload that an AI prepared over its connection.
    prepared_for: Option<PreparedFor>,
    pub uploaded_bytes: u64,
    pub upload_token: String,
    /// Absolute path to the temp file while upload is in progress
    pub temp_path: PathBuf,
    /// File extension including dot (e.g. ".jpg", ".webm")
    pub extension: String,
    /// ID of the user who initiated the upload
    pub uploader_id: Option<i64>,
    /// When bytes came last, or its uploader asked to go on.
    pub last_used: std::time::Instant,
    /// Serialize chunks and completion for this upload without blocking others.
    pub write_gate: Arc<Mutex<()>>,
}

impl UploadSession {
    /// Whether this is `other` from before: the same file for the same place, and nothing of it has come.
    pub(crate) fn is_first_try_of(&self, other: &Self) -> bool {
        self.uploaded_bytes == 0
            && (&self.file_name, self.file_size, &self.channel_id, self.for_album) == (&other.file_name, other.file_size, &other.channel_id, other.for_album)
            && (self.prepared_for, self.uploader_id) == (other.prepared_for, other.uploader_id)
    }
}

#[derive(Debug, Default)]
pub struct UploadState {
    pub sessions: RwLock<HashMap<String, UploadSession>>,
    places: std::sync::Mutex<HashMap<i64, Arc<Semaphore>>>,
    /// Files that come in one piece and are not stored yet (`crate::upload_share`).
    pub(crate) coming: crate::upload_share::Coming,
}

/// Chunks of one account that are in memory at a time. The app sends a few, and the next one waits.
const CHUNKS_AT_ONCE: usize = 16;

impl UploadState {
    /// A place for one chunk of this account, from before its bytes are read until they are written.
    async fn place(&self, account: i64) -> Option<OwnedSemaphorePermit> {
        let places = {
            let mut all = self.places.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            all.retain(|_, places| Arc::strong_count(places) > 1);
            all.entry(account).or_insert_with(|| Arc::new(Semaphore::new(CHUNKS_AT_ONCE))).clone()
        };
        places.acquire_owned().await.ok()
    }

    /// Forget the unfinished uploads of an erased DM, with their bytes.
    pub async fn drop_channel(&self, channel_id: &str) -> std::io::Result<()> {
        let mut sessions = self.sessions.write().await;
        let ids: Vec<String> = sessions.values().filter(|session| session.channel_id == channel_id)
            .map(|session| session.upload_id.clone()).collect();
        for id in ids {
            if let Some(session) = sessions.get(&id) {
                match tokio::fs::remove_file(&session.temp_path).await {
                    Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
                    _ => {}
                }
            }
            sessions.remove(&id);
        }
        Ok(())
    }

    pub fn new() -> Self {
        Self::default()
    }
}

/// Create upload router
pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/resumable/init", post(init_upload))
        .route(
            "/resumable/chunk",
            put(upload_chunk).layer(RequestBodyLimitLayer::new(MAX_RESUMABLE_CHUNK_BYTES)),
        )
        .route("/resumable/complete", post(complete_upload))
        .route(
            "/small/{filename}",
            post(add_small_copy).layer(axum::extract::DefaultBodyLimit::max(crate::small_copies::MAX_BYTES)),
        )
        .route("/group-avatar", post(upload_group_avatar))
        .route("/links", post(super::upload_links::sign))
        .route("/", post(upload_simple))
        .with_state(state)
}

/// Init upload request
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InitUploadRequest {
    pub(super) upload_id: Option<String>,
    pub(super) file_name: String,
    pub(super) file_size: u64,
    pub(super) mime_type: String,
    pub(super) channel_id: String,
    /// The file will become an album item of `channel_id`.
    #[serde(default)]
    pub(super) for_album: bool,
}

/// Init upload response
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InitUploadResponse {
    upload_id: String,
    upload_token: String,
    uploaded_bytes: u64,
    completed: bool,
    file_url: Option<String>,
    attachment_storage: Option<AttachmentStorageMeta>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentStorageMeta {
    scheme: String,
    compressed: bool,
    codec: String,
    original_size: u64,
    stored_size: u64,
    at_rest_encrypted: bool,
}

/// Security headers applied to every uploaded-file response (GET /uploads/*).
///
/// Uploaded blobs are user-controlled content. We never let the browser
/// sniff the content type, and we serve them inside a locked-down CSP /
/// sandbox so a malicious upload (e.g. an SVG with embedded script, or an
/// HTML file) cannot execute or reach other origins.
const UPLOAD_SECURITY_HEADERS: &[(&str, &str)] = &[
    ("X-Content-Type-Options", "nosniff"),
    (
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; sandbox",
    ),
];

/// Build the header map applied to uploaded-file responses.
///
/// Pure function so it can be unit-tested without spinning up the server.
pub fn upload_response_headers() -> Vec<(axum::http::HeaderName, axum::http::HeaderValue)> {
    UPLOAD_SECURITY_HEADERS
        .iter()
        .map(|(k, v)| {
            (
                axum::http::HeaderName::from_bytes(k.as_bytes()).expect("valid header name"),
                axum::http::HeaderValue::from_static(v),
            )
        })
        .collect()
}

/// Extension to MIME type mapping for safe file naming
fn extension_for_mime(mime: &str, fallback: &str) -> String {
    match mime {
        "image/jpeg" => ".jpg",
        "image/png" => ".png",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/svg+xml" => ".svg",
        "image/apng" => ".apng",
        "audio/webm" => ".webm",
        "audio/ogg" => ".ogg",
        "audio/mp4" | "audio/m4a" => ".m4a",
        "audio/mpeg" | "audio/mp3" => ".mp3",
        "audio/wav" => ".wav",
        "video/webm" => ".webm",
        "video/mp4" => ".mp4",
        "application/octet-stream" => fallback,
        _ => fallback,
    }
    .to_string()
}

/// Initialize or resume an upload
async fn init_upload(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(req): Json<InitUploadRequest>,
) -> Result<Json<InitUploadResponse>> {
    Ok(Json(start_upload(&state, &auth, req, None).await?))
}

/// The room a file is meant for, once this account may put one there. Asked when the
/// upload starts and again when it is done.
async fn require_upload_room(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    prepared_for: Option<PreparedFor>,
) -> Result<wabidb::domain::Channel> {
    // Also asks whether bots may still work in this DM or group.
    if !matches!(prepared_for, Some(PreparedFor::ChatPost(_))) {
        return super::conversation_bots::require_contribution_write(state, auth.user_id, auth.is_bot, channel_id, "file_upload").await;
    }
    let channel = super::conversation_bots::require_write(state, auth.user_id, channel_id, "file_upload").await?;
    crate::channel_access::require_bot_poster(state, auth, &channel).await?;
    Ok(channel)
}

pub(super) async fn start_upload(
    state: &AppState,
    auth: &AuthUser,
    req: InitUploadRequest,
    prepared_for: Option<PreparedFor>,
) -> Result<InitUploadResponse> {
    if auth.is_guest {
        return Err(crate::error::AppError::Forbidden("Guests cannot upload files".into()));
    }
    upload_limits::check_labels(&req.file_name, &req.mime_type)?;
    if !req.channel_id.is_empty() {
        let channel = require_upload_room(state, auth, &req.channel_id, prepared_for).await?;
        // Before any session, temp file or log line exists: a conversation that
        // is encrypted or pending accepts only client-encrypted opaque files.
        // An album file is readable by design and follows the album rule instead.
        if req.for_album {
            drop(crate::api::e2ee::admit_album_write(state, &channel, auth.user_id).await?);
        } else {
            drop(crate::api::e2ee::admit_channel_upload(state, &channel, auth.user_id, &req.file_name, &req.mime_type).await?);
        }
    }
    let uploads_dir = PathBuf::from(&state.config.uploads_dir);

    // Check if resuming existing upload
    if let Some(upload_id) = &req.upload_id {
        if let Some(session) = state
            .upload_state
            .sessions
            .write()
            .await
            .get_mut(upload_id)
            .map(|session| {
                if session.uploader_id == Some(auth.user_id) {
                    session.last_used = std::time::Instant::now();
                }
                session.clone()
            })
        {
            // WS-3a: when resuming, require the caller owns the session.
            // Mismatch ⇒ 404 (do not confirm the session's existence).
            if session.uploader_id != Some(auth.user_id) || session.prepared_for != prepared_for {
                return Err(anyhow::anyhow!("Upload session not found").into());
            }
            upload_limits::require_room(&uploads_dir, session.file_size.saturating_sub(session.uploaded_bytes)).await?;
            tracing::info!(
                "Resume upload: {} ({} bytes so far)",
                upload_id,
                session.uploaded_bytes
            );
            return Ok(InitUploadResponse {
                upload_id: session.upload_id.clone(),
                upload_token: session.upload_token.clone(),
                uploaded_bytes: session.uploaded_bytes,
                completed: false,
                file_url: None,
                attachment_storage: None,
            });
        }
        tracing::info!("The upload to go on with is not known any more, starting fresh");
    }

    upload_limits::require_room(&uploads_dir, req.file_size).await?;
    // Counted once for each new file, not for its parts or when it goes on.
    crate::bot_surface_limits::admit_write(state, auth, &req.channel_id).await?;

    // Create new upload session
    let upload_id = Uuid::new_v4().to_string();
    let upload_token = Uuid::new_v4().to_string();

    // Determine file extension from mime type
    let extension = extension_for_mime(&req.mime_type, &upload_limits::extension_of(&req.file_name));

    // Create temp directory and temp file
    let tmp_dir = state.upload_registry.prepare_staging(&uploads_dir).await?;
    let temp_path = tmp_dir.join(&upload_id);

    let session = UploadSession {
        upload_id: upload_id.clone(),
        file_name: req.file_name.clone(),
        file_size: req.file_size,
        mime_type: req.mime_type.clone(),
        channel_id: req.channel_id.clone(),
        for_album: req.for_album,
        prepared_for,
        uploaded_bytes: 0,
        upload_token: upload_token.clone(),
        temp_path: temp_path.clone(),
        extension,
        uploader_id: Some(auth.user_id),
        last_used: std::time::Instant::now(),
        write_gate: Arc::new(Mutex::new(())),
    };

    let share = crate::upload_share::turn(state, auth.user_id).await;
    {
        // Counted and added in one step, so many at once cannot share the last place.
        let mut sessions = state.upload_state.sessions.write().await;
        upload_limits::check_open(sessions.values().filter(|open| open.uploader_id == Some(auth.user_id)).count())?;
        sessions.insert(upload_id.clone(), session);
    }
    // It counts with its whole size from here, so many at once cannot share the last room.
    if let Some(share) = share {
        if let Err(refused) = share.admit_upload(state, &upload_id).await {
            state.upload_state.sessions.write().await.remove(&upload_id);
            return Err(refused);
        }
    }
    if let Err(error) = File::create(&temp_path).await {
        state.upload_state.sessions.write().await.remove(&upload_id);
        return Err(error.into());
    }

    tracing::info!(
        "Init upload: {} ({} bytes, {}), temp at {:?}",
        req.file_name,
        req.file_size,
        req.mime_type,
        temp_path
    );

    Ok(InitUploadResponse {
        upload_id,
        upload_token,
        uploaded_bytes: 0,
        completed: false,
        file_url: None,
        attachment_storage: None,
    })
}

/// Chunk upload query params
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChunkQuery {
    upload_id: String,
    offset: u64,
}

fn validated_chunk_end(
    uploaded_so_far: u64,
    declared_size: u64,
    offset: u64,
    chunk_len: usize,
) -> std::result::Result<u64, &'static str> {
    let end = offset
        .checked_add(chunk_len as u64)
        .ok_or("Upload chunk exceeds declared file size")?;
    if chunk_len > MAX_RESUMABLE_CHUNK_BYTES || offset != uploaded_so_far || end > declared_size {
        return Err("Upload chunk offset or size is invalid");
    }
    Ok(end)
}

fn complete_size_matches(uploaded_bytes: u64, declared_size: u64, actual_size: u64) -> bool {
    uploaded_bytes == declared_size && actual_size == declared_size
}

/// Upload a chunk.
///
/// `x-upload-token` is a capability token for one upload: whoever holds it can
/// append the next bytes at the session's current position, and nothing else.
/// It is handed out only in the init response to the account that started (or
/// resumes) the upload. The signed-in account is deliberately not checked here
/// (owner's answer to question 46: upload reliability first): a 15-minute
/// access token that lapses during a long upload must not stop it in the
/// middle. Resuming and completing the upload do check the account. A wrong
/// token is refused before any byte is staged.
async fn upload_chunk(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(query): Query<ChunkQuery>,
    request: Request,
) -> Response {
    let session = match session_of_chunk(&state, &headers, &query).await {
        Ok(session) => session,
        Err(error) => {
            // Read and dropped, so that whoever sends it hears why.
            let mut rest = request.into_body().into_data_stream();
            while let Some(Ok(_)) = rest.next().await {}
            return error.into_response();
        }
    };
    let _place = state.upload_state.place(session.uploader_id.unwrap_or(0)).await;
    match axum::body::Bytes::from_request(request, &()).await {
        Ok(body) => append_chunk(&state, &query, session, body).await.into_response(),
        Err(refused) => refused.into_response(),
    }
}

/// The upload this chunk belongs to. Asked before any of its bytes are read.
async fn session_of_chunk(state: &AppState, headers: &axum::http::HeaderMap, query: &ChunkQuery) -> Result<UploadSession> {
    // The upload token is carried in a header (not the query string) so it is
    // not leaked into access logs / browser history.
    let upload_token = headers
        .get(crate::app_router::UPLOAD_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| anyhow::anyhow!("Missing x-upload-token header"))?;

    // Look up session (clone to release the read lock before the async file ops)
    let session = state
        .upload_state
        .sessions
        .read()
        .await
        .get(&query.upload_id)
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("Upload session not found"))?;

    if session.upload_token != upload_token {
        return Err(anyhow::anyhow!("Invalid upload token").into());
    }
    Ok(session)
}

async fn append_chunk(
    state: &AppState,
    query: &ChunkQuery,
    session: UploadSession,
    body: axum::body::Bytes,
) -> Result<Json<InitUploadResponse>> {
    // The upload token alone gets this far, so the pause is asked here: a
    // paused bot cannot go on with an upload it opened earlier. Asked again
    // under the gate, which another chunk may hold for a while.
    // A ban of whoever began it ends it too; a sign-in that merely ran out does not.
    let stopped_uploader = || async {
        let uploader = session.uploader_id.unwrap_or(0);
        let bans = state.get_blacklist().await.ok_or_else(|| crate::error::AppError::Internal("Ban enforcement unavailable".into()))?;
        if bans.is_user_banned(uploader).await.is_some() {
            return Err(crate::error::AppError::Unauthorized("Credential is no longer valid".into()));
        }
        state.refuse_paused_bot_account(uploader).await
    };
    stopped_uploader().await?;

    let _gate = session.write_gate.lock().await;
    stopped_uploader().await?;
    let uploaded_so_far = state
        .upload_state
        .sessions
        .read()
        .await
        .get(&query.upload_id)
        .map(|current| current.uploaded_bytes)
        .ok_or_else(|| anyhow::anyhow!("Upload session not found"))?;
    let end = validated_chunk_end(uploaded_so_far, session.file_size, query.offset, body.len())
        .map_err(anyhow::Error::msg)?;

    upload_limits::require_room(std::path::Path::new(&state.config.uploads_dir), body.len() as u64).await?;
    let mut file = OpenOptions::new()
        .write(true)
        .open(&session.temp_path)
        .await?;
    if file.metadata().await?.len() != uploaded_so_far {
        return Err(anyhow::anyhow!("Upload staging bytes do not match session position").into());
    }
    file.seek(tokio::io::SeekFrom::Start(query.offset)).await?;
    file.write_all(&body).await?;
    file.flush().await?;
    drop(file);

    let uploaded_bytes = end;
    if let Some(s) = state
        .upload_state
        .sessions
        .write()
        .await
        .get_mut(&query.upload_id)
    {
        s.uploaded_bytes = uploaded_bytes;
        s.last_used = std::time::Instant::now();
    }

    tracing::debug!(
        "Chunk {}: wrote {} bytes at offset {}, total {}",
        query.upload_id,
        body.len(),
        query.offset,
        uploaded_bytes
    );

    Ok(Json(InitUploadResponse {
        upload_id: query.upload_id.clone(),
        upload_token: session.upload_token.clone(),
        uploaded_bytes,
        completed: uploaded_bytes >= session.file_size,
        file_url: None,
        attachment_storage: None,
    }))
}

/// Complete upload request
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompleteUploadRequest {
    upload_id: String,
    upload_token: String,
}

/// Complete upload response
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompleteUploadResponse {
    file_url: String,
    file_name: String,
    file_size: u64,
    attachment_storage: Option<AttachmentStorageMeta>,
}

/// Finalize an upload — move temp file to final location
async fn complete_upload(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<CompleteUploadRequest>,
) -> Result<Json<CompleteUploadResponse>> {
    let session = completable_session(&state, &auth, &req, None).await?;
    let _gate = session.write_gate.lock().await;
    auth.refuse_paused_bot(&state).await?;
    let session = completable_session(&state, &auth, &req, None).await?;
    let result = finalize_upload(&state, &auth, &session).await?;
    forget_completed_upload(&state, &session).await;
    Ok(Json(result))
}

async fn completable_session(
    state: &AppState,
    auth: &AuthUser,
    req: &CompleteUploadRequest,
    prepared_for: Option<PreparedFor>,
) -> Result<UploadSession> {
    let sessions = state.upload_state.sessions.read().await;
    let session = sessions.get(&req.upload_id).filter(|session| {
        session.uploader_id == Some(auth.user_id)
            && session.prepared_for == prepared_for
    }).ok_or_else(|| crate::error::AppError::NotFound("Upload session not found".into()))?;
    if session.upload_token != req.upload_token {
        return Err(crate::error::AppError::Forbidden("Invalid upload token".into()));
    }
    Ok(session.clone())
}

pub(super) async fn publish_gallery_upload(
    state: &AppState,
    auth: &AuthUser,
    member: i64,
    channel_id: &str,
    upload_id: String,
    upload_token: String,
    caption: Option<&str>,
    spoiler: bool,
) -> Result<serde_json::Value> {
    let req = CompleteUploadRequest { upload_id, upload_token };
    let session = completable_session(state, auth, &req, Some(PreparedFor::Gallery(member))).await?;
    if session.channel_id != channel_id {
        return Err(crate::error::AppError::NotFound("Upload session not found".into()));
    }

    let _gate = session.write_gate.lock().await;
    let session = completable_session(state, auth, &req, Some(PreparedFor::Gallery(member))).await?;
    let file = finalize_upload(state, auth, &session).await?;
    let item = super::albums::publish_gallery_image(
        state, auth, channel_id,
        super::albums::AddItemPayload {
            attachment_url: file.file_url,
            attachment_name: file.file_name,
            attachment_size: Some(file.file_size as i64),
            attachment_mime: Some(session.mime_type.clone()),
            message_id: None,
            caption: caption.map(str::to_owned),
            spoiler,
        },
    ).await?;
    forget_completed_upload(state, &session).await;
    Ok(item)
}

/// More than an announcement needs, and few enough to look at.
pub(super) const MAX_POST_PICTURES: usize = 10;

/// The pictures of one chat post, in the order it shows them. While this is held,
/// nobody else finishes them or adds bytes to them.
#[derive(Default)]
pub(super) struct HeldPictures(Vec<UploadSession>, Vec<tokio::sync::OwnedMutexGuard<()>>);

/// Find the pictures an AI prepared for this room with `ai_chat_post`, for this member.
/// One of somebody else, for another room or already in a post is not found.
pub(super) async fn hold_pictures(
    state: &AppState,
    auth: &AuthUser,
    member: i64,
    channel_id: &str,
    wanted: &[CompleteUploadRequest],
) -> Result<HeldPictures> {
    use crate::error::AppError;
    let find = async |req: &CompleteUploadRequest| -> Result<UploadSession> {
        let session = completable_session(state, auth, req, Some(PreparedFor::ChatPost(member))).await?;
        if session.channel_id != channel_id {
            return Err(AppError::NotFound("Upload session not found".into()));
        }
        Ok(session)
    };
    // One order for everybody, so that two posts never wait for each other.
    let mut in_order: Vec<_> = wanted.iter().collect();
    in_order.sort_by(|a, b| a.upload_id.cmp(&b.upload_id));
    if wanted.len() > MAX_POST_PICTURES || in_order.windows(2).any(|two| two[0].upload_id == two[1].upload_id) {
        return Err(AppError::BadRequest(format!("A post takes up to {MAX_POST_PICTURES} pictures, each of them once")));
    }
    let mut held = HeldPictures::default();
    for req in in_order {
        held.1.push(find(req).await?.write_gate.lock_owned().await);
    }
    // Read again: another post may have used them during the wait.
    for req in wanted {
        let session = find(req).await?;
        if session.uploaded_bytes != session.file_size {
            return Err(AppError::BadRequest(format!("The bytes of {} are not all here yet; send the rest first", session.file_name)));
        }
        held.0.push(session);
    }
    Ok(held)
}

impl HeldPictures {
    /// Move them to where the room's files are. After an error, and until `forget`, the
    /// same pictures can be tried again.
    pub(super) async fn finish(&self, state: &AppState, auth: &AuthUser) -> Result<Vec<wabidb::projections::messages::FileAttachmentRecord>> {
        let mut files = Vec::new();
        for session in &self.0 {
            let file = finalize_upload(state, auth, session).await?;
            files.push(wabidb::projections::messages::FileAttachmentRecord {
                file_url: file.file_url, file_name: file.file_name, file_size: file.file_size,
            });
        }
        Ok(files)
    }

    /// They belong to a stored message now.
    pub(super) async fn forget(self, state: &AppState) {
        for session in &self.0 {
            forget_completed_upload(state, session).await;
        }
    }
}

async fn finalize_upload(
    state: &AppState,
    auth: &AuthUser,
    session: &UploadSession,
) -> Result<CompleteUploadResponse> {
    if !session.channel_id.is_empty() {
        let channel = require_upload_room(state, auth, &session.channel_id, session.prepared_for).await?;
        // The room may have become encrypted since init: re-check before the
        // name is recorded or the bytes are published.
        if session.for_album {
            drop(crate::api::e2ee::admit_album_write(state, &channel, auth.user_id).await?);
        } else {
            drop(
                crate::api::e2ee::admit_channel_upload(state, &channel, auth.user_id, &session.file_name, &session.mime_type)
                    .await?,
            );
        }
    }
    if session.uploaded_bytes != session.file_size {
        return Err(anyhow::anyhow!("Upload is incomplete").into());
    }
    let room_owner_precondition = if session.channel_id.is_empty() {
        None
    } else {
        Some(
            state
                .wdb
                .room_owner_precondition(&session.channel_id, "complete_upload")?,
        )
    };

    // Final filename: UUID with original extension
    let final_name = format!("{}{}", session.upload_id, session.extension);
    let final_path = PathBuf::from(&state.config.uploads_dir).join(&final_name);

    let staged = tokio::fs::try_exists(&session.temp_path).await?;
    if session.prepared_for.is_some() {
        use tokio::io::AsyncReadExt;
        let path = if staged { &session.temp_path } else { &final_path };
        let mut signature = [0; 12];
        File::open(path).await?.read_exact(&mut signature).await
            .map_err(|_| crate::error::AppError::BadRequest("The upload is not a supported image".into()))?;
        if sniff_background_mime(&signature) != Some(&session.mime_type) {
            return Err(crate::error::AppError::BadRequest("The uploaded image does not match its declared media type".into()));
        }
    }

    if staged {
        let file = OpenOptions::new()
            .write(true)
            .open(&session.temp_path)
            .await?;
        if !complete_size_matches(
            session.uploaded_bytes,
            session.file_size,
            file.metadata().await?.len(),
        ) {
            return Err(anyhow::anyhow!("Upload bytes do not match declared size").into());
        }
        file.sync_all().await?;
        drop(file);
        crate::upload_registry::sync_upload_directory(
            session
                .temp_path
                .parent()
                .ok_or_else(|| anyhow::anyhow!("Upload staging path has no parent"))?,
        )
        .await?;

        // Persist ownership while the bytes remain in the private staging path.
        state
            .upload_registry
            .record(
                &final_name,
                &session.file_name,
                if session.channel_id.is_empty() {
                    None
                } else {
                    Some(session.channel_id.clone())
                },
                session.uploader_id,
                UploadKind::Attachment,
                session.file_size,
            )
            .await?;
        let sha256 = crate::upload_registry::sha256_file(&session.temp_path).await?;
        state
            .upload_registry
            .prepare_published(
                &final_name,
                &sha256,
                state.wdb.engine(),
                room_owner_precondition.clone(),
            )
            .await?;
        tokio::fs::rename(&session.temp_path, &final_path).await?;
    } else {
        // A previous completion may have renamed the file but failed its
        // directory sync. Keep the session so a retry can finish publication.
        let meta = state.upload_registry.get(&final_name).await;
        if !meta.is_some_and(|meta| meta.size == session.file_size) {
            return Err(anyhow::anyhow!("Upload staging file is missing").into());
        }
        if tokio::fs::metadata(&final_path).await?.len() != session.file_size {
            return Err(anyhow::anyhow!("Published upload size changed").into());
        }
        let sha256 = crate::upload_registry::sha256_file(&final_path).await?;
        state
            .upload_registry
            .prepare_published(
                &final_name,
                &sha256,
                state.wdb.engine(),
                room_owner_precondition,
            )
            .await?;
    }
    crate::upload_registry::sync_upload_directory(&PathBuf::from(&state.config.uploads_dir))
        .await?;
    tracing::info!(
        "Completed upload: {} -> {:?} ({} bytes)",
        session.file_name,
        final_path,
        session.uploaded_bytes
    );

    Ok(CompleteUploadResponse {
        file_url: format!("/uploads/{}", final_name),
        file_name: session.file_name.clone(),
        file_size: session.uploaded_bytes,
        attachment_storage: Some(AttachmentStorageMeta {
            scheme: "wabi-storage-v1".to_string(),
            compressed: false,
            codec: "identity".to_string(),
            original_size: session.uploaded_bytes,
            stored_size: session.uploaded_bytes,
            at_rest_encrypted: false,
        }),
    })
}

#[derive(Debug, Deserialize)]
struct SmallCopySize {
    #[serde(default)]
    width: u32,
    #[serde(default)]
    height: u32,
}

/// Add the small copy of a photo (`crate::small_copies`). Only whoever uploaded the photo may, while
/// they may still upload into its room, and only once: a second copy changes nothing.
async fn add_small_copy(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    axum::extract::Path(filename): axum::extract::Path<String>,
    Query(size): Query<SmallCopySize>,
    bytes: axum::body::Bytes,
) -> Result<Json<serde_json::Value>> {
    use crate::error::AppError;
    use crate::small_copies::{Kind, SmallCopy};
    // The same answer for a photo of somebody else and for none at all.
    let not_yours = || AppError::NotFound("You have no such photo here".into());
    // No upload has such a name.
    if filename.contains("..") || filename.contains('/') || filename.contains('\\') {
        return Err(not_yours());
    }
    let photo = state
        .upload_registry
        .get(&filename)
        .await
        .filter(|photo| !auth.is_bot && photo.uploader_id == Some(auth.user_id) && photo.kind == UploadKind::Attachment)
        .ok_or_else(not_yours)?;
    let room = photo.channel_id.as_deref().ok_or_else(not_yours)?;
    let channel = super::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, room, "file_upload").await?;
    // An encrypted photo has an encrypted copy, and a readable one a readable copy. So nothing
    // readable about a photo gets here from a chat that encrypts.
    let sealed = crate::api::e2ee::is_opaque_encrypted_upload(&photo.original_name, "application/octet-stream");
    let kind = match Kind::of_picture(&bytes) {
        None if sealed && !bytes.is_empty() => Kind::Sealed,
        Some(kind) if !sealed => kind,
        _ => return Err(AppError::BadRequest("This is no small copy of that photo".into())),
    };
    drop(crate::api::e2ee::admit_channel_upload(&state, &channel, auth.user_id, &photo.original_name, kind.mime()).await?);
    let copy = SmallCopy::new(kind, size.width, size.height)
        .ok_or_else(|| AppError::BadRequest("A small copy needs its width and height".into()))?;

    upload_limits::require_room(std::path::Path::new(&state.config.uploads_dir), bytes.len() as u64).await?;
    let _share = crate::upload_share::admit_bytes(&state, auth.user_id, bytes.len() as u64).await?;
    let changing = state.small_copies.changing().await;
    if state.upload_registry.is_revoked(&photo.filename).await {
        return Err(not_yours());
    }
    // The name on record, which the server gave, and not the one in the address.
    state.small_copies.save(&changing, &photo.filename, copy, &bytes).await?;
    Ok(Json(serde_json::json!({ "success": true })))
}

async fn forget_completed_upload(state: &AppState, session: &UploadSession) {
    state.upload_state.sessions.write().await.remove(&session.upload_id);
}

/// Upload group avatar — POST /api/upload/group-avatar
/// Group avatars have no durable model yet. Never rewrite a group's owner,
/// kind or name via the former compatibility upsert, or create an orphan upload.
async fn upload_group_avatar(_auth: AuthUser) -> (axum::http::StatusCode, Json<serde_json::Value>) {
    (
        axum::http::StatusCode::NOT_IMPLEMENTED,
        Json(serde_json::json!({
            "error": "Group avatars are not yet supported; nothing was changed",
            "code": "NOT_IMPLEMENTED"
        })),
    )
}

/// POST /api/upload (mounted at "/" inside the `/upload` router)
///
/// Authenticated simple multipart image upload for frontend branding assets
/// (server icon / banner). Accepts a single multipart `file` field, validates
/// that it is an allowed image type and within the size limit, writes it under
/// the configured uploads directory, and returns `{ fileUrl }` — matching the
/// shape the admin frontend expects.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimpleUploadResponse {
    pub file_url: String,
}

async fn upload_simple(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    form: FileForm<BRANDING_MAX_BYTES>,
) -> Result<Json<SimpleUploadResponse>> {
    if auth.is_guest {
        return Err(crate::error::AppError::Forbidden("Guests cannot use this upload".into()));
    }

    // WS-3e: require admin for branding uploads.
    if !state.is_admin(auth.user_id).await {
        return Err(crate::error::AppError::Forbidden(
            "Only admins can use this upload; use the attachment upload for other files".into(),
        ));
    }

    let file = form
        .file(&["file"])
        .await?
        .ok_or_else(|| crate::error::AppError::BadRequest("No file data provided".into()))?;
    let (file_data, filename) = (file.bytes, file.file_name.unwrap_or_else(|| "branding".to_string()));

    // The body wait can outlast a revocation, a ban or a demotion. Recheck
    // the credential and the admin role after it, and hold both proofs
    // (role changes take the membership gate) until the asset is published.
    let _membership = state.membership_gate.clone().read_owned().await;
    let _credential = auth.admit_current(&state).await?;
    if !state.is_admin(auth.user_id).await {
        return Err(crate::error::AppError::Forbidden(
            "Only admins can use this upload; use the attachment upload for other files".into(),
        ));
    }

    let ext = std::path::Path::new(&filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e))
        .unwrap_or_else(|| ".png".to_string());

    let uploads_dir = PathBuf::from(&state.config.uploads_dir);
    tokio::fs::create_dir_all(&uploads_dir).await?;

    let final_name = format!("{}{}", Uuid::new_v4(), ext);
    let final_path = uploads_dir.join(&final_name);

    let _share = crate::upload_share::admit_bytes(&state, auth.user_id, file_data.len() as u64).await?;
    state
        .upload_registry
        .publish_bytes(
            &uploads_dir,
            state.wdb.engine(),
            &final_name,
            &filename,
            None,
            None,
            Some(auth.user_id),
            UploadKind::Branding,
            &file_data,
        )
        .await?;

    let file_url = format!("/uploads/{}", final_name);
    tracing::info!(
        "Branding asset uploaded by user {}: {} ({} bytes) -> {:?}",
        auth.user_id,
        filename,
        file_data.len(),
        final_path
    );

    Ok(Json(SimpleUploadResponse { file_url }))
}

/// POST /api/upload-background-image
///
/// Authenticated multipart upload for the user's animated chat background
/// (PNG/JPG/GIF/animated-WEBP images, plus MP4/WebM video loops). The frontend
/// BackgroundImageEditor has called this endpoint since the background-image
/// feature shipped, but no handler existed server-side — uploads 404'd.
///
/// Returns `{ backgroundImageUrl }` on success.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundImageResponse {
    pub background_image_url: String,
}

/// Size cap for background media (25MB — video loops).
const BACKGROUND_MAX_BYTES: usize = 25 * 1024 * 1024;

pub async fn upload_background_image(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    form: FileForm<BACKGROUND_MAX_BYTES>,
) -> Result<Json<BackgroundImageResponse>> {
    if auth.is_guest {
        return Err(crate::error::AppError::Forbidden("Guests cannot upload backgrounds".into()));
    }

    let file = form
        .file(&["backgroundImage"])
        .await?
        .ok_or_else(|| crate::error::AppError::BadRequest("No file data provided".into()))?;
    let (file_data, filename) = (file.bytes, file.file_name.unwrap_or_else(|| "background".to_string()));

    // Sniff the actual content instead of trusting the client MIME string:
    // magic-byte check keeps a mislabeled script from landing as a "video".
    let mime = sniff_background_mime(&file_data).ok_or_else(|| {
        anyhow::anyhow!(
            "Unsupported file type. Only PNG, JPG, GIF, WEBP, MP4, or WEBM are allowed."
        )
    })?;

    // Extension derived from the SNIFFED type — never from the client filename.
    let ext = extension_for_mime(mime, ".png");

    let uploads_dir = PathBuf::from(&state.config.uploads_dir);
    tokio::fs::create_dir_all(&uploads_dir).await?;

    let final_name = format!("{}{}", Uuid::new_v4(), ext);
    let final_path = uploads_dir.join(&final_name);

    // The body may have taken longer than the pause.
    auth.refuse_paused_bot(&state).await?;
    crate::bot_surface_limits::admit_write(&state, &auth, crate::bot_surface_limits::NO_ROOM).await?;
    let _share = crate::upload_share::admit_bytes(&state, auth.user_id, file_data.len() as u64).await?;
    state
        .upload_registry
        .publish_bytes(
            &uploads_dir,
            state.wdb.engine(),
            &final_name,
            &filename,
            None,
            None,
            Some(auth.user_id),
            UploadKind::Other,
            &file_data,
        )
        .await?;

    let file_url = format!("/uploads/{}", final_name);
    tracing::info!(
        "Background image uploaded by user {}: {} ({} bytes, sniffed {}) -> {:?}",
        auth.user_id,
        filename,
        file_data.len(),
        mime,
        final_path
    );

    Ok(Json(BackgroundImageResponse {
        background_image_url: file_url,
    }))
}

/// Magic-byte sniffing for allowed background media types.
fn sniff_background_mime(data: &[u8]) -> Option<&'static str> {
    if data.len() < 12 {
        return None;
    }
    if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("image/png");
    }
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if data.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    // WEBP: RIFF....WEBP
    if data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    // MP4: bytes 4-7 == "ftyp"
    if &data[4..8] == b"ftyp" {
        return Some("video/mp4");
    }
    // WEBM/MKV: EBML header 0x1A45DFA3
    if data.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some("video/webm");
    }
    None
}

const PROFILE_MEDIA_MAX_BYTES: usize = 10 * 1024 * 1024;

fn profile_media_extension(data: &[u8]) -> std::result::Result<String, String> {
    if data.len() > PROFILE_MEDIA_MAX_BYTES {
        return Err("Profile image is too large. Maximum size is 10 MiB.".into());
    }
    let mime = sniff_background_mime(data)
        .filter(|mime| mime.starts_with("image/"))
        .ok_or_else(|| "Profile images must be PNG, JPEG, GIF, or WebP.".to_owned())?;
    Ok(extension_for_mime(mime, ".png"))
}

/// POST /api/upload
/// Accepts multipart form with a `file` field. Any authenticated user can upload
/// PNG/JPEG/GIF/WebP profile images up to 10 MiB, preserving animation bytes.
/// Returns { fileUrl }; dimensions are recommendations, not a file constraint.
pub async fn upload_profile_media(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    form: FileForm<PROFILE_MEDIA_MAX_BYTES>,
) -> Result<Json<SimpleUploadResponse>> {
    if auth.is_guest {
        return Err(crate::error::AppError::Forbidden("Guests cannot upload media".into()));
    }

    let file = form
        .file(&["file"])
        .await?
        .ok_or_else(|| crate::error::AppError::BadRequest("No file data provided".into()))?;
    let (file_data, filename) = (file.bytes, file.file_name.unwrap_or_else(|| "media".to_string()));

    let ext = profile_media_extension(&file_data).map_err(crate::error::AppError::BadRequest)?;

    let uploads_dir = PathBuf::from(&state.config.uploads_dir);
    tokio::fs::create_dir_all(&uploads_dir).await?;

    let final_name = format!("{}{}", Uuid::new_v4(), ext);
    let final_path = uploads_dir.join(&final_name);

    // The body may have taken longer than the pause.
    auth.refuse_paused_bot(&state).await?;
    crate::bot_surface_limits::admit_write(&state, &auth, crate::bot_surface_limits::NO_ROOM).await?;
    let _share = crate::upload_share::admit_bytes(&state, auth.user_id, file_data.len() as u64).await?;
    state
        .upload_registry
        .publish_bytes(
            &uploads_dir,
            state.wdb.engine(),
            &final_name,
            &filename,
            None,
            None,
            Some(auth.user_id),
            UploadKind::Profile,
            &file_data,
        )
        .await?;

    let file_url = format!("/uploads/{}", final_name);
    tracing::info!(
        "Profile media uploaded by user {}: {} ({} bytes) -> {:?}",
        auth.user_id,
        filename,
        file_data.len(),
        final_path
    );

    Ok(Json(SimpleUploadResponse { file_url }))
}
/// Saves the file to the uploads directory and returns { profilePictureUrl }.
/// The caller is responsible for broadcasting the new URL via the socket update-profile event.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilePictureResponse {
    pub profile_picture_url: String,
}

pub async fn upload_profile_picture(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    form: FileForm<PROFILE_MEDIA_MAX_BYTES>,
) -> Result<Json<ProfilePictureResponse>> {
    // WS-3e: guests cannot upload profile pictures.
    if auth.is_guest {
        return Err(crate::error::AppError::Forbidden(
            "Guests cannot upload profile pictures".into(),
        ));
    }

    let file = form
        .file(&["profilePicture"])
        .await?
        .ok_or_else(|| crate::error::AppError::BadRequest("No profile picture data provided".into()))?;
    let (file_data, filename) = (file.bytes, file.file_name.unwrap_or_else(|| "profile-picture.png".to_string()));

    let ext = std::path::Path::new(&filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e))
        .unwrap_or_else(|| ".png".to_string());

    let uploads_dir = PathBuf::from(&state.config.uploads_dir);
    let final_name = format!("{}{}", Uuid::new_v4(), ext);
    let final_path = uploads_dir.join(&final_name);

    // The body may have taken longer than the pause.
    auth.refuse_paused_bot(&state).await?;
    crate::bot_surface_limits::admit_write(&state, &auth, crate::bot_surface_limits::NO_ROOM).await?;
    let _share = crate::upload_share::admit_bytes(&state, auth.user_id, file_data.len() as u64).await?;
    state
        .upload_registry
        .publish_bytes(
            &uploads_dir,
            state.wdb.engine(),
            &final_name,
            &filename,
            None,
            None,
            Some(auth.user_id),
            UploadKind::Profile,
            &file_data,
        )
        .await?;

    let profile_picture_url = format!("/uploads/{}", final_name);
    tracing::info!(
        "Profile picture uploaded: {} ({} bytes) -> {:?}",
        filename,
        file_data.len(),
        final_path
    );

    Ok(Json(ProfilePictureResponse {
        profile_picture_url,
    }))
}

#[cfg(test)]
mod tests {
    use super::{complete_size_matches, upload_response_headers, validated_chunk_end};

    #[test]
    fn profile_media_uses_bounded_image_signatures_and_canonical_extensions() {
        use super::{profile_media_extension, PROFILE_MEDIA_MAX_BYTES};
        for (bytes, extension) in [
            (&b"\x89PNG\r\n\x1a\n1234"[..], ".png"),
            (&b"\xff\xd8\xff123456789"[..], ".jpg"),
            (&b"GIF89a1234567"[..], ".gif"),
            (&b"RIFF1234WEBP"[..], ".webp"),
        ] {
            assert_eq!(profile_media_extension(bytes).unwrap(), extension);
        }
        for bytes in [
            &b"RIFFWEBP1234"[..],
            &b"GIF89a"[..],
            &b"<svg>bad</svg>"[..],
            &b"1234ftyp1234"[..],
        ] {
            assert!(profile_media_extension(bytes).is_err());
        }
        let mut oversized = vec![0; PROFILE_MEDIA_MAX_BYTES + 1];
        oversized[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        assert!(profile_media_extension(&oversized)
            .unwrap_err()
            .contains("10 MiB"));
        oversized.pop();
        assert_eq!(profile_media_extension(&oversized).unwrap(), ".png");
    }

    #[test]
    fn resumable_chunks_must_append_within_the_declared_size() {
        assert_eq!(validated_chunk_end(4, 10, 4, 6), Ok(10));
        assert!(validated_chunk_end(4, 10, 3, 1).is_err());
        assert!(validated_chunk_end(4, 10, 4, 7).is_err());
        assert!(validated_chunk_end(4, u64::MAX, u64::MAX, 1).is_err());
        assert!(validated_chunk_end(0, u64::MAX, 0, 8 * 1024 * 1024 + 1).is_err());
    }

    #[test]
    fn completion_requires_all_declared_bytes_on_disk() {
        assert!(complete_size_matches(10, 10, 10));
        assert!(!complete_size_matches(9, 10, 10));
        assert!(!complete_size_matches(10, 10, 9));
    }

    #[test]
    fn upload_headers_carry_nosniff_and_csp() {
        let headers = upload_response_headers();
        let map: std::collections::HashMap<_, _> = headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.to_str().unwrap()))
            .collect();

        // nosniff must be present to prevent MIME sniffing of user uploads.
        assert_eq!(map.get("x-content-type-options").copied(), Some("nosniff"));

        // A strict CSP/sandbox must be present so uploaded content (e.g. SVG)
        // cannot execute script or reach other origins.
        let csp = map
            .get("content-security-policy")
            .copied()
            .expect("CSP header");
        assert!(csp.contains("default-src 'none'"));
        assert!(csp.contains("sandbox"));
    }
}
