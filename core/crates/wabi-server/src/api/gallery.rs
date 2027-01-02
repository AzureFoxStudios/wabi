use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth_extractor::AuthUser;
use crate::error::AppError;
use crate::state::AppState;
use crate::writing_limits::{self, Words};
use wabidb::engine::wabi_store::WabiStore;

/// An edit writes the whole work again, so it and a delete take turns: otherwise
/// the edit could bring back what was deleted at the same moment.
fn work_locks() -> &'static crate::call_access::SessionLocks {
    static LOCKS: std::sync::OnceLock<crate::call_access::SessionLocks> = std::sync::OnceLock::new();
    LOCKS.get_or_init(Default::default)
}

pub(crate) async fn require_author_or_moderator(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    author_user_id: u64,
    peer: Option<crate::state::PeerAction>,
) -> Result<(), AppError> {
    if author_user_id == auth.user_id as u64 {
        return Ok(());
    }
    let refused = || {
        AppError::Forbidden("Only the author or a moderator of higher rank can change this content".into())
    };
    // A bot holds no staff rank (answer 14), so only authorship admits it.
    if auth.is_bot {
        return Err(refused());
    }
    let channel = crate::channel_access::require_access(state, auth.user_id, channel_id).await?;
    if !auth.is_guest
        && auth.user_id > 0
        && !crate::channel_access::is_conversation(channel.channel_kind)
        && (state.is_admin(auth.user_id).await || state.has_role(auth.user_id, "Moderator").await)
        && match peer {
            Some(action) => state.outranks_or_peer(action, auth.user_id, author_user_id as i64).await,
            None => state.outranks(auth.user_id, author_user_id as i64).await,
        }
    {
        return Ok(());
    }
    Err(refused())
}

pub fn routes(state: Arc<AppState>) -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route(
            "/{channel_id}/works",
            axum::routing::get(list_works).post(upload_work),
        )
        .route(
            "/{channel_id}/works/{work_id}",
            axum::routing::get(get_work)
                .put(edit_work)
                .delete(delete_work),
        )
        .route(
            "/{channel_id}/works/{work_id}/feedback",
            axum::routing::get(list_feedback).post(add_feedback),
        )
        .route(
            "/{channel_id}/works/{work_id}/feedback/{feedback_id}",
            axum::routing::delete(delete_feedback),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::channel_access::require_channel_with_read_gate,
        ))
        .with_state(state)
}

async fn list_works(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let cutoff = crate::channel_access::dm_cutoff_of(&state, auth.user_id, &channel_id).await?;
    let mut works = state.wdb.list_gallery_works(&channel_id).await?;
    works.retain(|work| !crate::ai_spaces::is_hidden(cutoff, work.created_at_micros));
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, works.iter().map(|work| work.author_user_id as i64)).await;
    }
    Ok(Json(json!({ "works": works })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadWorkPayload {
    title: String,
    caption: String,
    attachment_url: String,
    mime_type: String,
    category: String,
    is_wip: bool,
}

async fn upload_work(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<UploadWorkPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "gallery_add").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Gallery works and feedback").await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            let url = crate::upload_uses::plain_upload_path(&payload.attachment_url);
            let words = Words { names: vec![&payload.title, &payload.category, &payload.mime_type], body: &payload.caption };
            writing_limits::admit_entry(&state, auth.user_id, words, &url, None).await?;
            let work_id = state
                .wdb
                .upload_gallery_work(
                    &channel_id,
                    &payload.title,
                    &payload.caption,
                    &url,
                    &payload.mime_type,
                    &payload.category,
                    payload.is_wip,
                    auth.user_id as u64,
                )
                .await?;
            let work = state
                .wdb
                .get_gallery_work(&channel_id, &work_id)
                .await?
                .ok_or_else(|| {
                    AppError::Internal("work created but not found in projection".into())
                })?;
            Ok(Json(json!(work)))
        })
        .await
}

/// The work, unless it was removed or is from before this person deleted the DM.
async fn work_for(state: &AppState, user_id: i64, channel_id: &str, work_id: &str) -> Result<Option<wabidb::domain::GalleryWork>, AppError> {
    let work = state.wdb.get_gallery_work(channel_id, work_id).await?.filter(|work| !work.is_deleted);
    let Some(work) = work else { return Ok(None) };
    let hidden = crate::channel_access::made_before_delete(state, user_id, channel_id, work.created_at_micros).await?;
    Ok((!hidden).then_some(work))
}

async fn get_work(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, work_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let work = work_for(&state, auth.user_id, &channel_id, &work_id)
        .await?
        .ok_or_else(|| AppError::NotFound("gallery work not found".into()))?;
    Ok(Json(json!(work)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditWorkPayload {
    title: String,
    caption: String,
    category: String,
    is_wip: bool,
}

async fn edit_work(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, work_id)): Path<(String, String)>,
    Json(payload): Json<EditWorkPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "gallery_edit").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Gallery works and feedback").await?;
            let _work = work_locks().lock(&format!("{channel_id}:{work_id}")).await;
            let existing = work_for(&state, auth.user_id, &channel_id, &work_id)
                .await?
                .ok_or_else(|| AppError::NotFound("gallery work not found".into()))?;
            require_author_or_moderator(&state, &auth, &channel_id, existing.author_user_id, None)
                .await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            let words = Words { names: vec![&payload.title, &payload.category], body: &payload.caption };
            let before = Words { names: vec![&existing.title, &existing.category], body: &existing.caption };
            writing_limits::admit_entry(&state, auth.user_id, words, &existing.attachment_url, Some(before)).await?;
            state
                .wdb
                .edit_gallery_work(
                    &channel_id,
                    &work_id,
                    &payload.title,
                    &payload.caption,
                    &payload.category,
                    payload.is_wip,
                    auth.user_id as u64,
                )
                .await?;
            let work = state
                .wdb
                .get_gallery_work(&channel_id, &work_id)
                .await?
                .ok_or_else(|| AppError::NotFound("gallery work not found".into()))?;
            Ok(Json(json!(work)))
        })
        .await
}

async fn delete_work(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, work_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            crate::api::conversation_bots::require_write(&state, auth.user_id, &channel_id, "gallery_delete").await?;
            let _work = work_locks().lock(&format!("{channel_id}:{work_id}")).await;
            let existing = work_for(&state, auth.user_id, &channel_id, &work_id)
                .await?
                .ok_or_else(|| AppError::NotFound("gallery work not found".into()))?;
            require_author_or_moderator(
                &state,
                &auth,
                &channel_id,
                existing.author_user_id,
                Some(crate::state::PeerAction::CommunityContent),
            )
            .await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            state
                .wdb
                .delete_gallery_work(&channel_id, &work_id, auth.user_id as u64)
                .await?;
            Ok(Json(json!({ "deleted": true })))
        })
        .await
}

async fn list_feedback(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, work_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    resolve_feedback_work(&state, &auth, &channel_id, &work_id).await?;
    let feedback = state
        .wdb
        .list_gallery_feedback(&channel_id, &work_id)
        .await?;
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, feedback.iter().map(|entry| entry.author_user_id as i64)).await;
    }
    Ok(Json(json!({ "feedback": feedback })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddFeedbackPayload {
    comment: String,
    x_percent: f32,
    y_percent: f32,
}

async fn add_feedback(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, work_id)): Path<(String, String)>,
    Json(payload): Json<AddFeedbackPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "gallery_feedback").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Gallery works and feedback").await?;
            resolve_feedback_work(&state, &auth, &channel_id, &work_id).await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            writing_limits::admit_entry(&state, auth.user_id, Words { names: vec![], body: &payload.comment }, "", None).await?;
            let feedback_id = state
                .wdb
                .add_gallery_feedback(
                    &channel_id,
                    &work_id,
                    &payload.comment,
                    payload.x_percent,
                    payload.y_percent,
                    auth.user_id as u64,
                )
                .await?;
            // Return the feedback list after adding.
            let feedback = state
                .wdb
                .list_gallery_feedback(&channel_id, &work_id)
                .await?;
            Ok(Json(
                json!({ "feedbackId": feedback_id, "feedback": feedback }),
            ))
        })
        .await
}

async fn delete_feedback(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, work_id, feedback_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            crate::api::conversation_bots::require_write(&state, auth.user_id, &channel_id, "gallery_feedback_delete").await?;
            resolve_feedback_work(&state, &auth, &channel_id, &work_id).await?;
            let feedback = state
                .wdb
                .list_gallery_feedback(&channel_id, &work_id)
                .await?
                .into_iter()
                .find(|item| item.feedback_id == feedback_id && !item.is_deleted)
                .ok_or_else(|| AppError::NotFound("gallery feedback not found".into()))?;
            require_author_or_moderator(
                &state,
                &auth,
                &channel_id,
                feedback.author_user_id,
                Some(crate::state::PeerAction::CommunityContent),
            )
            .await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
            state
                .wdb
                .delete_gallery_feedback(&channel_id, &work_id, &feedback_id, auth.user_id as u64)
                .await?;
            Ok(Json(json!({ "deleted": true })))
        })
        .await
}

/// Split a gallery-list derived id (`album-{albumId}-item-{itemId}`) into its
/// parts. The round-trip check rejects smuggled extra segments; ids that do
/// not follow the derived shape are not album references at all.
fn parse_album_item_work_id(work_id: &str) -> Option<(String, String)> {
    let rest = work_id.strip_prefix("album-")?;
    let (album_id, item_id) = rest.split_once("-item-")?;
    if album_id.is_empty() || item_id.is_empty() {
        return None;
    }
    if format!("album-{album_id}-item-{item_id}") != work_id {
        return None;
    }
    Some((album_id.to_string(), item_id.to_string()))
}

/// Confirm a feedback work id names a readable resource in this channel.
///
/// Real gallery works keep their existing check. Album-derived ids resolve
/// against the actual album record: the album must live in the channel from
/// the URL path (scope-keyed lookup, so another channel's album id cannot
/// alias in) and the item must currently exist in it. Nothing is created on
/// view, and channel authorization stays with the `require_channel`
/// middleware plus the album's own scope check. Unknown ids are 404.
async fn resolve_feedback_work(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    work_id: &str,
) -> Result<(), AppError> {
    if let Some(work) = state.wdb.get_gallery_work(channel_id, work_id).await? {
        if !work.is_deleted
            && !crate::channel_access::made_before_delete(state, auth.user_id, channel_id, work.created_at_micros).await?
        {
            return Ok(());
        }
        return Err(AppError::NotFound("gallery work not found".into()));
    }
    if let Some((album_id, item_id)) = parse_album_item_work_id(work_id) {
        // What is said about a picture in an album opens only where the album does.
        super::albums::refuse_ai_where_encrypted(state, auth, channel_id)?;
        // Scope-keyed: only an album owned by this channel resolves here.
        let album = state
            .wdb
            .get_album("channel", channel_id, &album_id)
            .await?
            .filter(|album| !album.is_deleted);
        let album = match album {
            Some(album) if crate::channel_access::made_before_delete(state, auth.user_id, channel_id, album.created_at_micros).await? => None,
            album => album,
        };
        if let Some(album) = album {
            debug_assert_eq!(album.scope_id, channel_id);
            let items = state.wdb.list_items(&album_id).await?;
            if items.iter().any(|item| item.item_id == item_id) {
                return Ok(());
            }
        }
    }
    Err(AppError::NotFound("gallery work not found".into()))
}
