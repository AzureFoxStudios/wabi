//! Shared notes in private conversations. Personal notebook data never enters
//! this store. A note body is either readable JSON chosen by its sender or a
//! signed E2EE room envelope; the latter is opaque to the Authority.

use axum::{extract::{Path, State}, routing::get, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{path::PathBuf, sync::{Arc, Mutex, OnceLock}};

use crate::{auth_extractor::AuthUser, error::{AppError, Result}, state::AppState};

const MAX_NOTES_PER_ROOM: usize = 100;
const MAX_CONTENT_BYTES: usize = 64 * 1024;
/// All notes of an account in all its conversations: the store is one file, read whole.
const MAX_BYTES_OF_AN_AUTHOR: usize = 10 * 1024 * 1024;
const NOTES_FULL: AppError = AppError::TooMuch { status: axum::http::StatusCode::BAD_REQUEST, code: "notes_full",
    message: "Your shared notes take up 10 MB. Delete some of them first" };
const UNAVAILABLE: &str = "Shared notes could not be read. Changes are paused until the note store is restored.";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationNote {
    pub id: String,
    pub channel_id: String,
    pub author_user_id: i64,
    pub content: String,
    pub encrypted: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub revision: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteStore {
    #[serde(default)]
    notes: Vec<ConversationNote>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NoteList { notes: Vec<ConversationNote> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteInput { content: String, revision: Option<u64> }

#[derive(Deserialize)]
struct ClearNote { revision: u64 }

#[derive(Deserialize)]
struct ReadableNote { title: String, text: String }

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/{channel_id}", get(list_notes).post(create_note))
        .route("/{channel_id}/{note_id}", axum::routing::put(update_note).delete(delete_note))
        .with_state(state)
}

/// `before` is what the note takes until now: making one shorter is always fine.
fn require_room_for(data: &NoteStore, author: i64, bytes: usize, before: usize) -> Result<()> {
    let theirs: usize = data.notes.iter().filter(|note| note.author_user_id == author).map(|note| note.content.len()).sum();
    if bytes > before && theirs - before + bytes > MAX_BYTES_OF_AN_AUTHOR { Err(NOTES_FULL) } else { Ok(()) }
}

fn disk_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn store_path(data_dir: &str) -> PathBuf { PathBuf::from(data_dir).join("conversation_notes.json") }

fn read_unlocked(data_dir: &str) -> Result<NoteStore> {
    match std::fs::read(store_path(data_dir)) {
        Ok(bytes) => crate::sidecar_store::from_object(&bytes).map_err(|_| AppError::Internal(UNAVAILABLE.into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(NoteStore::default()),
        Err(_) => Err(AppError::Internal(UNAVAILABLE.into())),
    }
}

/// For Admin › Rules overview.
pub(crate) fn file_reads(data_dir: &str) -> bool {
    read_store(data_dir).is_ok()
}

fn write_unlocked(data_dir: &str, data: &NoteStore) -> Result<()> {
    use std::io::Write;
    let path = store_path(data_dir);
    let parent = path.parent().ok_or_else(|| AppError::Internal(UNAVAILABLE.into()))?;
    std::fs::create_dir_all(parent).map_err(|_| AppError::Internal(UNAVAILABLE.into()))?;
    let bytes = serde_json::to_vec(data).map_err(|_| AppError::Internal(UNAVAILABLE.into()))?;
    let temporary = parent.join(format!(".conversation-notes-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(&temporary).map_err(|_| AppError::Internal(UNAVAILABLE.into()))?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, &path)?;
        #[cfg(unix)] std::fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() { let _ = std::fs::remove_file(&temporary); }
    result.map_err(|_| AppError::Internal(UNAVAILABLE.into()))
}

fn read_store(data_dir: &str) -> Result<NoteStore> {
    let _guard = disk_lock().lock().unwrap_or_else(|poison| poison.into_inner());
    read_unlocked(data_dir)
}

fn mutate_store<T>(data_dir: &str, action: impl FnOnce(&mut NoteStore) -> Result<T>) -> Result<T> {
    let _guard = disk_lock().lock().unwrap_or_else(|poison| poison.into_inner());
    let mut data = read_unlocked(data_dir)?;
    let result = action(&mut data)?;
    write_unlocked(data_dir, &data)?;
    Ok(result)
}

async fn require_conversation(state: &AppState, user_id: i64, channel_id: &str) -> Result<()> {
    let channel = crate::channel_access::require_access(state, user_id, channel_id).await?;
    if !crate::channel_access::is_conversation(channel.channel_kind) {
        return Err(AppError::BadRequest("Shared notes belong to a DM or group conversation".into()));
    }
    Ok(())
}

/// Writes also honour channel timeouts; reads keep require_conversation so a
/// timed-out member can still see the notes.
async fn require_conversation_write(state: &AppState, user_id: i64, channel_id: &str, what: &'static str) -> Result<()> {
    let channel = crate::channel_access::require_participation(state, user_id, channel_id).await?;
    if !crate::channel_access::is_conversation(channel.channel_kind) {
        return Err(AppError::BadRequest("Shared notes belong to a DM or group conversation".into()));
    }
    crate::api::conversation_bots::admit_write(state, user_id, &channel, what).await
}

/// Since when this person sees notes here, in the milliseconds notes are dated
/// in: a DM they deleted once starts empty for them. A note of the very
/// millisecond of the delete is hidden too.
async fn notes_since(state: &AppState, user_id: i64, channel_id: &str) -> Result<i64> {
    Ok(crate::channel_access::dm_cutoff_of(state, user_id, channel_id).await?
        .map_or(i64::MIN, |micros| micros.div_euclid(1000).saturating_add(1)))
}

async fn validate_content(state: &AppState, user_id: i64, channel_id: &str, content: &str) -> Result<bool> {
    if content.is_empty() || content.len() > MAX_CONTENT_BYTES {
        return Err(AppError::BadRequest("Shared note is empty or too large".into()));
    }
    let encrypted = crate::api::e2ee::validate_outbound_message(state, channel_id, user_id, content)
        .await.map_err(AppError::Forbidden)?;
    if !encrypted {
        let payload: ReadableNote = serde_json::from_str(content)
            .map_err(|_| AppError::BadRequest("Invalid shared note".into()))?;
        if payload.title.trim().is_empty() || payload.title.chars().count() > 120 || payload.text.chars().count() > 20_000 {
            return Err(AppError::BadRequest("Shared note title or body is too long".into()));
        }
    }
    Ok(encrypted)
}

/// `created_at` is the note's date in milliseconds; see `notes_since`.
async fn announce(state: &AppState, channel_id: &str, note_id: &str, created_at: i64, change: &str) {
    if let Some(io) = state.socket_io() {
        let written = created_at.saturating_mul(1000).saturating_sub(1);
        crate::socketio::emit_to_who_sees(&io, state, channel_id, written, "conversation-note-updated", &json!({
            "channelId": channel_id, "noteId": note_id, "change": change,
        })).await;
    }
}

async fn list_notes(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<NoteList>> {
    let _membership = state.membership_gate.read().await;
    require_conversation(&state, auth.user_id, &channel_id).await?;
    let since = notes_since(&state, auth.user_id, &channel_id).await?;
    let mut notes: Vec<_> = read_store(&state.config.data_dir)?.notes.into_iter()
        .filter(|note| note.channel_id == channel_id && note.created_at >= since).collect();
    notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.id.cmp(&a.id)));
    Ok(Json(NoteList { notes }))
}

async fn create_note(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(mut input): Json<NoteInput>) -> Result<Json<ConversationNote>> {
    input.content = crate::upload_uses::plain_upload_text(&input.content);
    let _membership = state.membership_gate.read().await;
    require_conversation_write(&state, auth.user_id, &channel_id, "note_create").await?;
    let _policy = state.retention_policy_lock.read().await;
    let encrypted = validate_content(&state, auth.user_id, &channel_id, &input.content).await?;
    crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
    crate::writing_limits::admit_card(&state, auth.user_id, input.content.len()).await?;
    let now = state.wdb.now_in(&channel_id) / 1000;
    let note = ConversationNote {
        id: format!("note-{}", uuid::Uuid::new_v4()), channel_id: channel_id.clone(),
        author_user_id: auth.user_id, content: input.content, encrypted,
        created_at: now, updated_at: now, revision: 1,
    };
    mutate_store(&state.config.data_dir, |data| {
        if data.notes.iter().filter(|item| item.channel_id == channel_id).count() >= MAX_NOTES_PER_ROOM {
            return Err(AppError::BadRequest("This conversation has reached its shared note limit".into()));
        }
        require_room_for(data, auth.user_id, note.content.len(), 0)?;
        data.notes.push(note.clone());
        Ok(())
    })?;
    drop(_policy);
    announce(&state, &channel_id, &note.id, note.created_at, "created").await;
    Ok(Json(note))
}

async fn update_note(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, note_id)): Path<(String, String)>, Json(mut input): Json<NoteInput>) -> Result<Json<ConversationNote>> {
    input.content = crate::upload_uses::plain_upload_text(&input.content);
    let _membership = state.membership_gate.read().await;
    require_conversation_write(&state, auth.user_id, &channel_id, "note_update").await?;
    let since = notes_since(&state, auth.user_id, &channel_id).await?;
    let expected_revision = input.revision.ok_or_else(|| AppError::BadRequest("A note revision is required".into()))?;
    let _policy = state.retention_policy_lock.read().await;
    let encrypted = validate_content(&state, auth.user_id, &channel_id, &input.content).await?;
    crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
    crate::writing_limits::admit_card(&state, auth.user_id, input.content.len()).await?;
    let note = mutate_store(&state.config.data_dir, |data| {
        let before = data.notes.iter().find(|item| item.id == note_id && item.author_user_id == auth.user_id).map_or(0, |note| note.content.len());
        let room = require_room_for(data, auth.user_id, input.content.len(), before);
        let note = data.notes.iter_mut().find(|item| item.channel_id == channel_id && item.id == note_id && item.created_at >= since)
            .ok_or_else(|| AppError::NotFound("Shared note not found".into()))?;
        if note.author_user_id != auth.user_id { return Err(AppError::Forbidden("Only the author can edit this shared note".into())); }
        if note.revision != expected_revision { return Err(AppError::Conflict("This note changed on another device. Reload it before editing.".into())); }
        room?;
        note.content = input.content;
        note.encrypted = encrypted;
        note.updated_at = chrono::Utc::now().timestamp_millis();
        note.revision += 1;
        Ok(note.clone())
    })?;
    drop(_policy);
    announce(&state, &channel_id, &note.id, note.created_at, "updated").await;
    Ok(Json(note))
}

async fn delete_note(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, note_id)): Path<(String, String)>, Json(input): Json<ClearNote>) -> Result<Json<serde_json::Value>> {
    let _membership = state.membership_gate.read().await;
    require_conversation_write(&state, auth.user_id, &channel_id, "note_delete").await?;
    let since = notes_since(&state, auth.user_id, &channel_id).await?;
    crate::bot_surface_limits::admit_write(&state, &auth, &channel_id).await?;
    let created_at = mutate_store(&state.config.data_dir, |data| {
        let index = data.notes.iter().position(|item| item.channel_id == channel_id && item.id == note_id && item.created_at >= since)
            .ok_or_else(|| AppError::NotFound("Shared note not found".into()))?;
        let note = &data.notes[index];
        if note.author_user_id != auth.user_id { return Err(AppError::Forbidden("Only the author can remove this shared note".into())); }
        if note.revision != input.revision { return Err(AppError::Conflict("This note changed on another device. Reload it before removing.".into())); }
        Ok(data.notes.remove(index).created_at)
    })?;
    announce(&state, &channel_id, &note_id, created_at, "deleted").await;
    Ok(Json(json!({ "ok": true })))
}

/// Called only after the WDB channel deletion commits. A failed cleanup leaves
/// inaccessible orphan data for operator repair instead of restoring access.
pub(crate) fn remove_channel_notes(data_dir: &str, channel_id: &str) -> Result<()> {
    mutate_store(data_dir, |data| {
        data.notes.retain(|note| note.channel_id != channel_id);
        Ok(())
    })
}

/// Is there a note for `remove_notes_before`? Ask before taking a lock.
pub(crate) fn has_notes_before(data_dir: &str, channel_id: &str, before_micros: i64) -> Result<bool> {
    Ok(read_store(data_dir)?.notes.iter()
        .any(|note| note.channel_id == channel_id && note.created_at <= before_micros.div_euclid(1000)))
}

/// Remove what nobody in a DM can see any more: notes from before a moment
/// (microseconds) that lies after every participant's own start.
pub(crate) fn remove_notes_before(data_dir: &str, channel_id: &str, before_micros: i64) -> Result<()> {
    let gone = |note: &ConversationNote| note.channel_id == channel_id && note.created_at <= before_micros.div_euclid(1000);
    mutate_store(data_dir, |data| {
        data.notes.retain(|note| !gone(note));
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_store_replays_and_fails_closed_on_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap();
        let note = ConversationNote { id: "n1".into(), channel_id: "dm-1".into(), author_user_id: 1,
            content: r#"{"title":"Hello","text":"Shared"}"#.into(), encrypted: false,
            created_at: 1, updated_at: 1, revision: 1 };
        mutate_store(path, |data| { data.notes.push(note.clone()); Ok(()) }).unwrap();
        assert_eq!(read_store(path).unwrap().notes[0].content, note.content);
        std::fs::write(store_path(path), b"damaged").unwrap();
        assert!(read_store(path).is_err());
        assert!(mutate_store(path, |_| Ok(())).is_err());
        assert_eq!(std::fs::read(store_path(path)).unwrap(), b"damaged");
    }
}
