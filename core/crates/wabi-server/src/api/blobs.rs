//! Blob upload / download / route API.
//!
//! - POST /api/blobs/upload — raw body = blob bytes, query params for metadata.
//! - GET  /api/blobs/{hash} — download blob.
//! - GET  /api/blobs/{hash}/meta — get blob metadata.
//! - GET  /api/blobs — list non-deleted blobs (admin only).
//!
//! Upload needs a signed-in, non-guest account. When `channelId` is given, the
//! caller must also pass the ordinary room access check for it (the check that
//! decides who may read that room); a refused tag gets 403 "channel tag
//! refused" whatever the reason (no such room, a DM or group the caller is not
//! in, a ban, a role gate, an ordinary room not joined by a non-admin), and
//! nothing is stored. A caller who is muted there or timed out is refused too,
//! and told so. `messageId` is not checked. A duplicate upload of bytes
//! already stored returns the first upload's details and keeps its labels
//! (uploader, channelId, messageId); the later caller's tag is not recorded.
//!
//! Download and metadata need
//! either a signed-in account (any account the auth extractor accepts, guests
//! and bot tokens included) or a paired helper node with the blob-cache
//! capability (`x-wabi-node-id` + `x-wabi-node-secret`). Anyone else gets 401
//! before the hash is looked up, so a stranger cannot fetch a blob or learn
//! whether a hash exists. There is no per-room check: a signed-in account can
//! fetch any blob whose hash it knows. The owner can turn these two routes off
//! for bots (`bot_blob_downloads`, on while nothing is saved); people, guests
//! and helper nodes are not affected. To a bot a file first
//! uploaded with the tag of a human-space room (`crate::ai_spaces`) is not found,
//! unless that bot sent the same bytes itself: then it gets those, with its own labels. An
//! untagged file, or one first tagged with another room, stays open to it.
//!
//! Phase 3: primary stores all blobs. Helper cache nodes mirror via jobs.

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth_extractor::{AuthUser, OptionalAuthUser};
use crate::blobs::BlobRegistryError;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadBlobQuery {
    #[serde(default = "default_name")]
    pub original_name: String,
    #[serde(default = "default_mime")]
    pub mime_type: String,
    pub channel_id: Option<String>,
    pub message_id: Option<String>,
}

/// Many times what an id has.
const MAX_MESSAGE_ID_BYTES: usize = 256;

fn default_name() -> String {
    "unnamed.bin".to_string()
}
fn default_mime() -> String {
    "application/octet-stream".to_string()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadBlobResponse {
    pub hash: String,
    pub meta: crate::blobs::BlobMeta,
    /// The bytes are stored and the file can be fetched, but the list that names
    /// it could not be saved yet: a restart before that forgets it.
    #[serde(rename = "notSaved", skip_serializing_if = "std::ops::Not::not")]
    not_saved: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobListResponse {
    pub blobs: Vec<crate::blobs::BlobMeta>,
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/upload", post(upload_blob))
        .route("/", get(list_blobs))
        .route("/{hash}", get(download_blob))
        .route("/{hash}/meta", get(blob_meta))
        .with_state(state)
}

/// POST /api/blobs/upload
/// Body is the raw blob bytes. Metadata in query params. The bytes go to disk
/// as they arrive: a file may be as large as the operator's ceiling for a
/// request allows, which is more than fits in memory.
async fn upload_blob(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Query(q): Query<UploadBlobQuery>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Result<Json<UploadBlobResponse>, BlobApiError> {
    if auth.is_guest {
        return Err(BlobApiError::Unauthorized);
    }
    crate::upload_limits::check_labels(&q.original_name, &q.mime_type).map_err(BlobApiError::Refused)?;
    if q.message_id.as_ref().is_some_and(|id| id.len() > MAX_MESSAGE_ID_BYTES) {
        return Err(BlobApiError::Refused(crate::error::AppError::BadRequest("This is no message".into())));
    }
    // Asked before it comes, with the size it says it has, and again when more comes than that.
    let said = headers.get(axum::http::header::CONTENT_LENGTH).and_then(|said| said.to_str().ok()?.parse().ok()).unwrap_or(0);
    let mut share = crate::upload_share::admit_blob(&state, auth.user_id, said).await.map_err(BlobApiError::Refused)?;
    let mut incoming = state.blob_registry.receive().await?;
    let mut parts = body.into_data_stream();
    while let Some(part) = parts.next().await {
        let part = part.map_err(|error| match super::incoming_file::stopped_at_the_ceiling(&error) {
            true => BlobApiError::TooLarge,
            false => BlobApiError::BrokeOff,
        })?;
        incoming.write(&part).await?;
        if let Some(share) = &mut share {
            share.arrived(&state, incoming.size()).await.map_err(BlobApiError::Refused)?;
        }
    }
    // Everything below is asked after the last byte came: a large file takes
    // long enough for a ban, a mute or a pause to happen meanwhile.
    // The room tag is a label, so this is the ordinary room access check; an
    // Announcement channel takes labels from staff only, as it takes everything
    // else, and a file put in a channel is a contribution, so the caller's own
    // mute or timeout refuses it and says so. Every other refusal gets the same
    // answer, so the route does not tell a caller whether a room exists.
    if let Some(channel_id) = q.channel_id.as_deref() {
        let tagged = async {
            let channel = crate::channel_access::require_access(&state, auth.user_id, channel_id).await?;
            crate::channel_access::require_announcement_poster(&state, auth.user_id, channel.channel_kind).await?;
            crate::channel_access::require_unrestricted(&state, auth.user_id, channel_id).await?;
            Ok(channel)
        };
        match tagged.await {
            // In a private chat a bot also needs the switch of that chat. It is in the chat,
            // so it may hear why.
            Ok(channel) => super::conversation_bots::admit_write(&state, auth.user_id, &channel, "file_label").await.map_err(BlobApiError::Restricted)?,
            Err(refusal @ crate::error::AppError::Restricted { .. }) => return Err(BlobApiError::Restricted(refusal)),
            Err(crate::error::AppError::NotFound(_)) | Err(crate::error::AppError::Forbidden(_)) => {
                return Err(BlobApiError::TagRefused);
            }
            Err(error) => {
                tracing::warn!("blob upload tag check failed: {error}");
                return Err(BlobApiError::TagUnavailable);
            }
        }
    }
    let room = q.channel_id.as_deref().unwrap_or(crate::bot_surface_limits::NO_ROOM);
    crate::bot_surface_limits::admit_write(&state, &auth, room).await.map_err(BlobApiError::Restricted)?;
    let uploaded_by = Some(auth.user_id.to_string());
    let own_labels = crate::blobs::BlobMeta {
        original_name: q.original_name.clone(),
        mime_type: q.mime_type.clone(),
        uploaded_by: uploaded_by.clone(),
        channel_id: q.channel_id.clone(),
        message_id: q.message_id.clone(),
        uploaded_at: chrono::Utc::now(),
        ..Default::default()
    };
    let meta = state
        .blob_registry
        .store_received(incoming, q.original_name, q.mime_type, uploaded_by, q.channel_id, q.message_id)
        .await
        .map_err(BlobApiError::from)?;
    drop(share);
    // The same bytes may already be stored with the tag of a private chat of others, a
    // hidden room or, for an AI account, a human space. The caller then gets their own
    // labels, now and when they ask for the file: otherwise they could find out what
    // people shared there by sending guesses.
    let meta = if labels_hidden_from(&state, auth.user_id, &meta).await || auth.is_bot && belongs_to_human_space(&state, &meta).await {
        let own = crate::blobs::BlobMeta { hash: meta.hash, size: meta.size, storage_locations: vec!["primary".into()], ..own_labels };
        state.blob_registry.keep_own_copy(&auth.user_id.to_string(), own.clone()).await;
        own
    } else {
        meta
    };

    Ok(Json(UploadBlobResponse {
        hash: meta.hash.clone(),
        not_saved: state.blob_registry.is_unsaved(),
        meta,
    }))
}

const NODE_ID_HEADER: &str = "x-wabi-node-id";
const NODE_SECRET_HEADER: &str = "x-wabi-node-secret";

/// Who may read a blob's bytes or details: a signed-in account, or a paired,
/// non-revoked helper node that has the blob-cache capability. A bot's key is
/// refused while the owner's `bot_blob_downloads` setting is off, whatever
/// node headers it also sends. Checked before the hash is looked up.
async fn admit_blob_reader(
    state: &AppState,
    auth: &OptionalAuthUser,
    headers: &HeaderMap,
) -> Result<(), BlobApiError> {
    if let Some(user) = &auth.0 {
        if user.is_bot && !state.bot_blob_downloads_allowed().await {
            return Err(BlobApiError::BotRefused);
        }
        return Ok(());
    }
    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let (Some(node_id), Some(node_secret)) =
        (header(NODE_ID_HEADER), header(NODE_SECRET_HEADER))
    else {
        return Err(BlobApiError::Unauthorized);
    };
    match state
        .node_registry
        .authenticate_node(node_id, node_secret)
        .await
    {
        Ok(node) if node.capabilities.contains(&crate::nodes::NodeCapability::BlobCache) => Ok(()),
        _ => Err(BlobApiError::Unauthorized),
    }
}

/// Whether the file was first uploaded with the tag of a room AI accounts may
/// not open. Untagged files belong to no room.
async fn belongs_to_human_space(state: &AppState, meta: &crate::blobs::BlobMeta) -> bool {
    match meta.channel_id.as_deref() {
        Some(channel_id) => crate::ai_spaces::is_human_space_id(state, channel_id).await,
        None => false,
    }
}

/// Whether the labels name a private chat or a room this account may not know of.
async fn labels_hidden_from(state: &AppState, user_id: i64, meta: &crate::blobs::BlobMeta) -> bool {
    match meta.channel_id.as_deref() {
        Some(room) => crate::channel_access::kept_room_hidden_from(state, user_id, room).await,
        None => false,
    }
}

/// The details of a file this caller may read. Who has the hash gets the file, but not
/// from which hidden place it is, who put it there or how they named it.
async fn readable_meta(state: &AppState, auth: &OptionalAuthUser, hash: &str) -> Result<crate::blobs::BlobMeta, BlobApiError> {
    let meta = state.blob_registry.get_meta(hash).await.ok_or(BlobApiError::NotFound)?;
    if let Some(bot) = auth.0.as_ref().filter(|user| user.is_bot) {
        if belongs_to_human_space(state, &meta).await {
            // Its own upload of the same bytes, or the same answer as for a
            // file that is not here: a bot must not learn that people shared
            // them there.
            return match state.blob_registry.own_copy(hash, &bot.user_id.to_string()).await {
                Some(own) if !belongs_to_human_space(state, &own).await => Ok(own),
                _ => Err(BlobApiError::NotFound),
            };
        }
    }
    let Some(reader) = auth.0.as_ref() else { return Ok(meta) };
    if !labels_hidden_from(state, reader.user_id, &meta).await {
        return Ok(meta);
    }
    // How they named it themselves is no secret to them, only the room is.
    let me = reader.user_id.to_string();
    let own = if meta.uploaded_by.as_ref() == Some(&me) { Some(meta.clone()) } else { state.blob_registry.own_copy(hash, &me).await };
    match own {
        Some(own) if labels_hidden_from(state, reader.user_id, &own).await => Ok(crate::blobs::BlobMeta { channel_id: None, message_id: None, ..own }),
        Some(own) => Ok(own),
        None => Ok(crate::blobs::BlobMeta { original_name: String::new(), uploaded_by: None, channel_id: None, message_id: None, ..meta }),
    }
}

/// GET /api/blobs/{hash}
async fn download_blob(
    auth: OptionalAuthUser,
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, BlobApiError> {
    admit_blob_reader(&state, &auth, &headers).await?;
    let meta = readable_meta(&state, &auth, &hash).await?;

    let path = state.blob_registry.blob_path(&hash);
    let file = tokio::fs::File::open(&path)
        .await
        .map_err(|e| BlobApiError::Io(e.to_string()))?;
    let length = file.metadata().await.map_err(|e| BlobApiError::Io(e.to_string()))?.len();
    let mut headers = blob_download_headers(&meta);
    headers.insert(header::CONTENT_LENGTH, length.into());
    // Piece by piece: a file may be larger than the memory.
    let pieces = tokio_util::io::ReaderStream::with_capacity(file, 64 * 1024);
    Ok((headers, axum::body::Body::from_stream(pieces)))
}

/// Blob metadata, including the declared MIME and original name, comes from
/// uploaders. Apply the same sandbox as `/uploads/` and force download rather
/// than allowing an HTML/SVG navigation to execute under the Authority origin.
fn blob_download_headers(meta: &crate::blobs::BlobMeta) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in super::upload::upload_response_headers() {
        headers.insert(name, value);
    }
    headers.insert(
        header::CONTENT_TYPE,
        meta.mime_type
            .parse::<mime_guess::Mime>()
            .ok()
            // Wildcards describe acceptable media ranges, not a downloaded
            // representation's type.
            .filter(|mime| {
                !mime.type_().as_str().is_empty()
                    && !mime.subtype().as_str().is_empty()
                    && mime.type_() != "*"
                    && mime.subtype() != "*"
            })
            .and_then(|_| HeaderValue::from_str(&meta.mime_type).ok())
            .unwrap_or_else(|| HeaderValue::from_static("application/octet-stream")),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        download_disposition(&meta.original_name),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers
}

fn download_disposition(original_name: &str) -> HeaderValue {
    // Do not propagate directory components or controls into browser download
    // names. Bound Unicode characters before encoding to keep the header small.
    let basename = original_name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = basename
        .chars()
        .filter(|character| !character.is_control())
        .take(128)
        .collect();
    let cleaned = cleaned.trim_matches(['.', ' ']);
    let name = if cleaned.is_empty() {
        "download.bin"
    } else {
        cleaned
    };
    let fallback: String = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, ' ' | '.' | '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::new();
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write;
            write!(&mut encoded, "%{byte:02X}").expect("writing to a string succeeds");
        }
    }
    HeaderValue::from_str(&format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
    ))
    .expect("download disposition contains only safe ASCII")
}

/// GET /api/blobs/{hash}/meta
async fn blob_meta(
    auth: OptionalAuthUser,
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
    headers: HeaderMap,
) -> Result<Json<crate::blobs::BlobMeta>, BlobApiError> {
    admit_blob_reader(&state, &auth, &headers).await?;
    let meta = readable_meta(&state, &auth, &hash).await?;
    Ok(Json(meta))
}

/// GET /api/blobs
///
/// Admin-only. A blob tagged with a DM or group the caller is not in is left
/// out unless the caller is the owner or uploaded it (fifth reply, answer 4);
/// see `private_file_removal::storage_row_hidden_from`. The tag is whatever
/// chat id the uploader declared. A membership read error answers 503.
async fn list_blobs(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Result<Json<BlobListResponse>, BlobApiError> {
    if auth.is_guest || !state.is_admin(auth.user_id).await {
        return Err(BlobApiError::Unauthorized);
    }
    let is_owner = state.is_owner(auth.user_id).await;
    let caller = auth.user_id.to_string();
    let mut hidden_cache = std::collections::HashMap::new();
    let mut blobs = Vec::new();
    for meta in state.blob_registry.list_blobs().await {
        let hidden = crate::private_file_removal::storage_row_hidden_from(
            &state,
            auth.user_id,
            is_owner,
            meta.channel_id.as_deref(),
            meta.uploaded_by.as_deref() == Some(caller.as_str()),
            meta.uploaded_at.timestamp_micros(),
            &mut hidden_cache,
        )
        .await
        .map_err(|error| {
            tracing::error!(%error, "failed to check blobs against private chats");
            BlobApiError::Unavailable
        })?;
        if !hidden {
            blobs.push(meta);
        }
    }
    Ok(Json(BlobListResponse { blobs }))
}

#[derive(Debug)]
pub enum BlobApiError {
    Registry(BlobRegistryError),
    NotFound,
    Unauthorized,
    Io(String),
    /// A check the answer depends on could not be read.
    Unavailable,
    /// The upload's channelId names a room the caller cannot open (or none).
    TagRefused,
    /// The upload's channelId could not be checked.
    TagUnavailable,
    /// The owner turned downloads by fingerprint off for bots.
    BotRefused,
    /// The file is larger than the operator's ceiling for a request.
    TooLarge,
    /// The file stopped arriving before its end.
    BrokeOff,
    /// The caller is muted or timed out in the room the upload names, or is an AI account
    /// that reached its write limit.
    Restricted(crate::error::AppError),
    /// The names are too long.
    Refused(crate::error::AppError),
}

impl From<BlobRegistryError> for BlobApiError {
    fn from(e: BlobRegistryError) -> Self {
        BlobApiError::Registry(e)
    }
}

impl IntoResponse for BlobApiError {
    fn into_response(self) -> axum::response::Response {
        let answer = match self {
            BlobApiError::Restricted(refusal) | BlobApiError::Refused(refusal) => return refusal.into_response(),
            BlobApiError::Registry(BlobRegistryError::Full) => return crate::upload_limits::NO_ROOM.into_response(),
            other => other,
        };
        let (status, body) = match &answer {
            BlobApiError::Restricted(_) | BlobApiError::Refused(_) => (StatusCode::BAD_REQUEST, "refused"),
            BlobApiError::Registry(BlobRegistryError::Full) => (StatusCode::INSUFFICIENT_STORAGE, "no room"),
            BlobApiError::Registry(BlobRegistryError::NotFound) | BlobApiError::NotFound => {
                (StatusCode::NOT_FOUND, "blob not found")
            }
            BlobApiError::Registry(BlobRegistryError::HashMismatch) => {
                (StatusCode::BAD_REQUEST, "hash mismatch")
            }
            BlobApiError::Registry(BlobRegistryError::AlreadyExists) => {
                (StatusCode::CONFLICT, "already exists")
            }
            BlobApiError::Registry(BlobRegistryError::Io(msg)) | BlobApiError::Io(msg) => {
                tracing::error!("blob io error: {}", msg);
                (StatusCode::INTERNAL_SERVER_ERROR, "storage error")
            }
            BlobApiError::Unauthorized => {
                return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
            }
            BlobApiError::Unavailable | BlobApiError::Registry(BlobRegistryError::ListDamaged) => {
                (StatusCode::SERVICE_UNAVAILABLE, "storage could not be checked")
            }
            BlobApiError::TagRefused => (StatusCode::FORBIDDEN, "channel tag refused"),
            BlobApiError::BotRefused => (StatusCode::FORBIDDEN, "bot downloads are off on this server"),
            BlobApiError::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "the file is larger than this server takes"),
            BlobApiError::BrokeOff => (StatusCode::BAD_REQUEST, "the file did not arrive completely"),
            BlobApiError::TagUnavailable => {
                (StatusCode::SERVICE_UNAVAILABLE, "the room could not be checked")
            }
        };
        (status, body).into_response()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use tower::ServiceExt;

    #[test]
    fn download_names_cannot_inject_headers_or_directory_components() {
        assert_eq!(
            download_disposition("../../diagram.svg").to_str().unwrap(),
            "attachment; filename=\"diagram.svg\"; filename*=UTF-8''diagram.svg"
        );
        let hostile = download_disposition("C:\\folder\\evil\";\r\nX-Injected: yes.svg");
        let value = hostile.to_str().unwrap();
        assert!(value.starts_with("attachment; filename=\""));
        assert!(!value.contains(['\r', '\n', '\\']));
        assert_eq!(value.matches('"').count(), 2);
        assert!(value.contains("%22%3B"));
        assert!(value.contains("%3A%20"));
        assert_eq!(
            download_disposition("../.. /").to_str().unwrap(),
            "attachment; filename=\"download.bin\"; filename*=UTF-8''download.bin"
        );
        let unicode = download_disposition("図面.glb");
        assert!(unicode
            .to_str()
            .unwrap()
            .contains("filename*=UTF-8''%E5%9B%B3%E9%9D%A2.glb"));
        assert!(download_disposition(&"図".repeat(100_000)).as_bytes().len() < 2048);
    }

    #[test]
    fn malformed_declared_mime_uses_a_safe_fallback() {
        for mime_type in [
            "text/html\r\nX-Injected: yes",
            "",
            "not-a-mime",
            "text/",
            "text/; charset=utf-8",
            "text/html; charset=\"unfinished",
            "image/*",
            "*/*",
        ] {
            let meta = crate::blobs::BlobMeta {
                original_name: "payload.html".into(),
                mime_type: mime_type.into(),
                ..Default::default()
            };
            let headers = blob_download_headers(&meta);
            assert_eq!(
                headers[header::CONTENT_TYPE],
                "application/octet-stream",
                "invalid MIME {mime_type:?}"
            );
            assert!(!headers.contains_key("x-injected"));
            assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert!(headers[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("sandbox"));
        }
    }

    pub(crate) async fn blob_test_state(dir: &tempfile::TempDir) -> Arc<AppState> {
        Arc::new(
            AppState::new(crate::config::ServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                data_dir: dir.path().to_string_lossy().into_owned(),
                uploads_dir: dir.path().join("uploads").to_string_lossy().into_owned(),
                jwt_secret: "blob-download-contract-secret-32-characters".into(),
                turn_enabled: false,
                turn_uri: None,
                turn_secret: None,
                node_id: "blob-test".into(),
                is_primary: true,
                server_role: crate::config::ServerRole::Authority,
                authority_url: None,
                admin_user_ids: vec![],
                blacklist_file: dir
                    .path()
                    .join("blacklist.txt")
                    .to_string_lossy()
                    .into_owned(),
                max_body_size: None,
                mesh_enabled: false,
                mesh_peers: vec![],
                lore: crate::config::LoreAddonConfig::default(),
            })
            .await
            .unwrap(),
        )
    }

    /// A signed access token for a freshly created account.
    async fn account_bearer(state: &AppState, username: &str) -> String {
        use wabidb::engine::wabi_store::WabiStore;
        let uid = state.wdb.create_user(username, None, "hash").await.unwrap();
        let now = chrono::Utc::now().timestamp();
        let token = jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &crate::auth_extractor::JwtClaims {
                sub: uid.to_string(),
                username: username.into(),
                is_guest: false,
                iat: now,
                exp: now + 3600,
                jti: format!("{username}-session"),
                stepup: false,
                token_type: "access".into(),
            },
            &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        )
        .unwrap();
        format!("Bearer {token}")
    }

    /// Pair a helper node with the given capabilities; returns (id, secret).
    pub(crate) async fn paired_node(
        state: &AppState,
        name: &str,
        capabilities: Vec<crate::nodes::NodeCapability>,
    ) -> (String, String) {
        let token = state
            .node_registry
            .create_pairing_token(
                name.into(),
                capabilities,
                std::time::Duration::from_secs(60),
            )
            .await
            .unwrap();
        let joined = state
            .node_registry
            .join_with_token(crate::nodes::JoinNodeRequest {
                token: token.token,
                display_name: name.into(),
                public_key: format!("{name}-public-key"),
                reachability: crate::nodes::NodeReachability::OutboundOnly,
                endpoint: None,
            })
            .await
            .unwrap();
        (joined.node.node_id, joined.node_secret)
    }

    fn node_get(uri: String, id: &str, secret: &str) -> Request<Body> {
        Request::get(uri)
            .header("x-wabi-node-id", id)
            .header("x-wabi-node-secret", secret)
            .body(Body::empty())
            .unwrap()
    }

    #[tokio::test]
    async fn blob_bytes_and_meta_refuse_a_caller_with_no_credential() {
        let dir = tempfile::tempdir().unwrap();
        let state = blob_test_state(&dir).await;
        let app = routes(Arc::clone(&state)).with_state(Arc::clone(&state));
        let meta = state
            .blob_registry
            .store_blob(
                b"private bytes",
                "secret-plan.pdf".into(),
                "application/pdf".into(),
                Some("7".into()),
                Some("channel-1".into()),
                Some("message-1".into()),
                None,
            )
            .await
            .unwrap();
        for uri in [
            format!("/{}", meta.hash),
            format!("/{}/meta", meta.hash),
            "/absent-hash".to_string(),
            "/absent-hash/meta".to_string(),
        ] {
            let response = app
                .clone()
                .oneshot(Request::get(&uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
            let body = to_bytes(response.into_body(), 1024).await.unwrap();
            assert_eq!(body.as_ref(), b"unauthorized", "{uri}");
        }
        // A forged bearer is no credential either.
        let forged = app
            .clone()
            .oneshot(
                Request::get(format!("/{}", meta.hash))
                    .header(header::AUTHORIZATION, "Bearer not-a-token")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(forged.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn a_file_is_sent_in_pieces_and_says_how_long_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let state = blob_test_state(&dir).await;
        let app = routes(Arc::clone(&state)).with_state(Arc::clone(&state));
        let bytes: Vec<u8> = (0..3_000_000u32).map(|n| n as u8).collect();
        let meta = state.blob_registry
            .store_blob(&bytes, "film.mp4".into(), "video/mp4".into(), None, None, None, None)
            .await.unwrap();
        let bearer = account_bearer(&state, "film-reader").await;
        let request = Request::get(format!("/{}", meta.hash)).header(header::AUTHORIZATION, bearer).body(Body::empty()).unwrap();
        let answer = app.oneshot(request).await.unwrap();
        assert_eq!(answer.headers()[header::CONTENT_LENGTH], "3000000");
        let mut pieces = answer.into_body().into_data_stream();
        let mut arrived = Vec::new();
        while let Some(piece) = pieces.next().await {
            let piece = piece.unwrap();
            assert!(piece.len() <= 64 * 1024, "{} bytes at once", piece.len());
            arrived.extend_from_slice(&piece);
        }
        assert!(arrived == bytes);
    }

    #[tokio::test]
    async fn blob_bytes_and_meta_serve_an_account_and_a_blob_cache_helper() {
        use crate::nodes::NodeCapability;
        let dir = tempfile::tempdir().unwrap();
        let state = blob_test_state(&dir).await;
        let app = routes(Arc::clone(&state)).with_state(Arc::clone(&state));
        let meta = state
            .blob_registry
            .store_blob(
                b"mirror me",
                "drawing.dxf".into(),
                "application/dxf".into(),
                Some("7".into()),
                None,
                None,
                None,
            )
            .await
            .unwrap();
        let bytes_uri = format!("/{}", meta.hash);
        let meta_uri = format!("/{}/meta", meta.hash);

        let bearer = account_bearer(&state, "blob-reader").await;
        let bytes = app
            .clone()
            .oneshot(
                Request::get(&bytes_uri)
                    .header(header::AUTHORIZATION, &bearer)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bytes.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(bytes.into_body(), 1024).await.unwrap().as_ref(),
            b"mirror me"
        );
        let details = app
            .clone()
            .oneshot(
                Request::get(&meta_uri)
                    .header(header::AUTHORIZATION, &bearer)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(details.status(), StatusCode::OK);
        let json: serde_json::Value =
            serde_json::from_slice(&to_bytes(details.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(json["originalName"], "drawing.dxf");

        let (cache_id, cache_secret) =
            paired_node(&state, "blob-cache", vec![NodeCapability::BlobCache]).await;
        for uri in [&bytes_uri, &meta_uri] {
            let response = app
                .clone()
                .oneshot(node_get(uri.clone(), &cache_id, &cache_secret))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK, "blob-cache helper {uri}");
        }

        let (relay_id, relay_secret) =
            paired_node(&state, "relay", vec![NodeCapability::MediaRelay]).await;
        for uri in [&bytes_uri, &meta_uri] {
            let relay = app
                .clone()
                .oneshot(node_get(uri.clone(), &relay_id, &relay_secret))
                .await
                .unwrap();
            assert_eq!(relay.status(), StatusCode::UNAUTHORIZED, "relay-only {uri}");
            let wrong = app
                .clone()
                .oneshot(node_get(uri.clone(), &cache_id, "wrong-secret"))
                .await
                .unwrap();
            assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED, "wrong secret {uri}");
        }

        state.node_registry.revoke_node(&cache_id).await.unwrap();
        for uri in [&bytes_uri, &meta_uri] {
            let revoked = app
                .clone()
                .oneshot(node_get(uri.clone(), &cache_id, &cache_secret))
                .await
                .unwrap();
            assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED, "revoked {uri}");
        }
    }

    #[tokio::test]
    async fn real_blob_route_sandboxes_active_mime_preserves_bytes_and_supports_head() {
        let dir = tempfile::tempdir().unwrap();
        let state = blob_test_state(&dir).await;
        let bearer = account_bearer(&state, "sandbox-reader").await;
        let app = routes(Arc::clone(&state)).with_state(Arc::clone(&state));
        for (name, mime, bytes) in [
            (
                "../../payload.html",
                "text/html; charset=utf-8",
                b"<script>localStorage.clear()</script>".as_slice(),
            ),
            (
                "図面.svg",
                "image/svg+xml; charset=\"UTF-8\"",
                b"<svg onload=alert(1)></svg>".as_slice(),
            ),
        ] {
            let meta = state
                .blob_registry
                .store_blob(
                    bytes,
                    name.into(),
                    mime.into(),
                    Some("fixture-uploader".into()),
                    None,
                    None,
                    None,
                )
                .await
                .unwrap();
            let response = app
                .clone()
                .oneshot(
                    Request::get(format!("/{}", meta.hash))
                        .header(header::AUTHORIZATION, &bearer)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let headers = response.headers();
            assert_eq!(headers[header::CONTENT_TYPE], mime);
            assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert!(headers[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .contains("sandbox"));
            assert!(headers[header::CONTENT_DISPOSITION]
                .to_str()
                .unwrap()
                .starts_with("attachment;"));
            assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
            assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
            assert_eq!(
                to_bytes(response.into_body(), 1024).await.unwrap().as_ref(),
                bytes
            );
            let head = app
                .clone()
                .oneshot(
                    Request::head(format!("/{}", meta.hash))
                        .header(header::AUTHORIZATION, &bearer)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(head.status(), StatusCode::OK);
            assert_eq!(head.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert!(to_bytes(head.into_body(), 1024).await.unwrap().is_empty());
        }
        let missing = app
            .oneshot(
                Request::get("/absent")
                    .header(header::AUTHORIZATION, &bearer)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }
}
