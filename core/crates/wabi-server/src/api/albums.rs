use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::Json,
    routing::{delete, get, put},
    Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::adapter::album_items::NewItem;
use crate::adapter::album_order::{Arranged, MAX_ARRANGED_ITEMS};
use crate::auth_extractor::AuthUser;
use crate::error::{AppError, Result};
use crate::state::AppState;
use crate::upload_uses::upload_name;
use crate::writing_limits::{self, Words};
use wabidb::engine::wabi_store::WabiStore;

fn album_json(album: &wabidb::domain::Album, item_count: usize, preview_items: Vec<Value>) -> Value {
    json!({
        "id": album.album_id,
        "scope_type": album.scope_type,
        "scope_id": album.scope_id,
        "name": album.name,
        "description": album.description,
        "cover_url": album.cover_url,
        "created_at": album.created_at_micros,
        "updated_at": album.updated_at_micros,
        "owner_user_id": album.owner_user_id,
        "item_count": item_count,
        "preview_items": preview_items,
    })
}

fn item_json(item: &wabidb::domain::AlbumItem) -> Value {
    json!({
        "id": item.item_id,
        "album_id": item.album_id,
        "attachment_url": item.url,
        "attachment_name": item.name,
        "attachment_size": item.size,
        "attachment_mime": item.mime,
        "caption": item.caption,
        "sort_order": item.sort_order,
        "created_at": item.created_at_micros,
        "spoiler": item.is_spoiler,
    })
}

/// An item with its people, for those who may open the album. `added_by` put it in the album;
/// items stored before that was recorded carry none. `uploaded_by` uploaded its file, from the
/// upload record; items whose file has no record (older data, or an address from elsewhere)
/// carry none. The short previews of an album name nobody.
pub(super) async fn item_json_with_people(state: &AppState, item: &wabidb::domain::AlbumItem) -> Value {
    let mut value = item_json(item);
    if let Some(adder) = item.added_by_user_id {
        value["added_by"] = json!(adder);
    }
    let Some(name) = upload_name(&item.url) else { return value };
    if let Some(uploader) = state.upload_registry.get(name).await.and_then(|meta| meta.uploader_id) {
        value["uploaded_by"] = json!(uploader);
    }
    value
}

fn preview_items(items: &[wabidb::domain::AlbumItem]) -> Vec<Value> {
    items.iter().take(4).map(item_json).collect()
}

async fn require_scope(state: &AppState, auth: &AuthUser, scope_type: &str, scope_id: &str) -> Result<()> {
    if !matches!(scope_type, "channel" | "dm") {
        return Err(AppError::BadRequest("Unknown album scope".into()));
    }
    // The channel's persisted kind decides privacy, not the caller's scopeType.
    crate::channel_access::require_access(state, auth.user_id, scope_id).await?;
    refuse_ai_where_encrypted(state, auth, scope_id)
}

/// Albums are server-readable. Where messages are encrypted or wait for it, an AI
/// account reads nothing, also not what was put there before it came.
pub(super) fn refuse_ai_where_encrypted(state: &AppState, auth: &AuthUser, scope_id: &str) -> Result<()> {
    if auth.is_bot && crate::api::e2ee::room_blocks_server_content(&state.config.data_dir, scope_id)? {
        return Err(AppError::Forbidden("AI accounts cannot open albums in a conversation that uses experimental encryption or is waiting for it".into()));
    }
    Ok(())
}

async fn authorized_album(state: &AppState, auth: &AuthUser, album_id: &str) -> Result<wabidb::domain::Album> {
    // IDs are globally sequence-assigned; resolve the persisted parent before
    // checking access, using the derived ID lookup rebuilt from old snapshots.
    let album = wabidb::projections::albums::AlbumProjection::get_album_by_id(
        &state.wdb.engine().projection_state(), album_id,
    )?
    .filter(|record| !record.is_deleted)
    .map(wabidb::domain::Album::from)
    .ok_or_else(|| AppError::NotFound("Album not found".into()))?;
    if let Err(error) = require_scope(state, auth, &album.scope_type, &album.scope_id).await {
        // The caller asked for an album: a room it may not know of must not
        // give a different answer than an album that is not there. Nor may a
        // private chat of others, or its albums could be counted.
        let private = matches!(error, AppError::Forbidden(_))
            && crate::channel_access::private_chat_hidden_from(state, auth.user_id, &album.scope_id).await?;
        return Err(match error {
            AppError::NotFound(_) => AppError::NotFound("Album not found".into()),
            _ if private => AppError::NotFound("Album not found".into()),
            error => error,
        });
    }
    if crate::channel_access::made_before_delete(state, auth.user_id, &album.scope_id, album.created_at_micros).await? {
        return Err(AppError::NotFound("Album not found".into()));
    }
    Ok(album)
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(list_albums).post(create_album))
        .route("/{id}", get(get_album).delete(delete_album))
        .route("/{id}/items", get(list_items).post(add_item))
        .route("/{id}/items/reorder", put(reorder_items))
        .route("/{id}/items/{item_id}", delete(delete_item))
        .route("/{id}/items/{item_id}/spoiler", put(set_item_spoiler))
        .route("/{id}/items/{item_id}/words", put(set_item_words))
        .route("/{id}/featured", put(set_featured))
        .with_state(state)
}

#[derive(Debug, Deserialize)]
struct ListAlbumsQuery {
    #[serde(alias = "scopeType")]
    scope_type: String,
    #[serde(alias = "scopeId")]
    scope_id: String,
    #[serde(default = "default_limit")]
    limit: u32,
}

/// Each listed album costs one item lookup, so a caller cannot ask for more.
const MAX_ALBUM_LIST_LIMIT: u32 = 500;

fn default_limit() -> u32 {
    100
}

#[derive(Debug, Deserialize)]
struct CreateAlbumPayload {
    #[serde(alias = "scopeType")]
    scope_type: String,
    #[serde(alias = "scopeId")]
    scope_id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
pub(super) struct AddItemPayload {
    #[serde(alias = "attachmentUrl")]
    pub(super) attachment_url: String,
    #[serde(alias = "attachmentName")]
    pub(super) attachment_name: String,
    #[serde(alias = "attachmentSize")]
    pub(super) attachment_size: Option<i64>,
    #[serde(alias = "attachmentMime")]
    pub(super) attachment_mime: Option<String>,
    #[serde(alias = "messageId")]
    pub(super) message_id: Option<String>,
    pub(super) caption: Option<String>,
    /// Shown covered until somebody clicks it.
    #[serde(default)]
    pub(super) spoiler: bool,
}

#[derive(Debug, Deserialize)]
struct ItemSpoilerPayload {
    spoiler: bool,
}

/// Both at once: a caption that is left out or empty is taken away.
#[derive(Debug, Deserialize)]
struct ItemWordsPayload {
    #[serde(alias = "attachmentName")]
    attachment_name: String,
    #[serde(default)]
    caption: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReorderItemsPayload {
    #[serde(alias = "itemIds")]
    item_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct SetFeaturedPayload {
    #[serde(default)]
    featured: bool,
}

async fn list_albums(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Query(query): Query<ListAlbumsQuery>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    require_scope(&state, &auth, &query.scope_type, &query.scope_id).await?;
    let albums = state
        .wdb
        .list_albums(&query.scope_type, &query.scope_id)
        .await?;
    let cutoff = crate::channel_access::dm_cutoff_of(&state, auth.user_id, &query.scope_id).await?;
    let mut albums: Vec<wabidb::domain::Album> = albums;
    albums.retain(|album| !crate::ai_spaces::is_hidden(cutoff, album.created_at_micros));
    albums.sort_by(|a, b| b.updated_at_micros.cmp(&a.updated_at_micros));
    albums.truncate(query.limit.min(MAX_ALBUM_LIST_LIMIT) as usize);
    let mut result: Vec<Value> = Vec::new();
    for album in &albums {
        let items = state.wdb.list_items(&album.album_id).await?;
        result.push(album_json(album, items.len(), preview_items(&items)));
    }
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, albums.iter().map(|album| album.owner_user_id as i64)).await;
    }
    Ok(Json(json!({ "albums": result })))
}

async fn create_album(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Json(payload): Json<CreateAlbumPayload>,
) -> Result<Json<Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            require_scope(&state, &auth, &payload.scope_type, &payload.scope_id).await?;
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &payload.scope_id, "album_create").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_album_write(&state, &channel, auth.user_id).await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &payload.scope_id).await?;
            writing_limits::admit_entry(&state, auth.user_id, Words { names: vec![&payload.name], body: "" }, "", None).await?;
            let album_id = state
                .wdb
                .create_album(
                    &payload.scope_type,
                    &payload.scope_id,
                    &payload.name,
                    auth.user_id as u64,
                )
                .await?;
            let album = state
                .wdb
                .get_album(&payload.scope_type, &payload.scope_id, &album_id)
                .await?
                .ok_or_else(|| wabidb::error::WabiError::InternalInvariantViolated {
                    invariant: "created album missing after projection acknowledgment".into(),
                })?;
            Ok(Json(json!({ "album": album_json(&album, 0, Vec::new()) })))
        })
        .await
}

async fn get_album(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(album_id): Path<String>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let album = authorized_album(&state, &auth, &album_id).await?;
    let items = state.wdb.list_items(&album.album_id).await?;
    Ok(Json(
        json!({ "album": album_json(&album, items.len(), preview_items(&items)) }),
    ))
}

async fn delete_album(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(album_id): Path<String>,
) -> Result<StatusCode> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let album = authorized_album(&state, &auth, &album_id).await?;
            crate::api::conversation_bots::require_write(&state, auth.user_id, &album.scope_id, "album_delete").await?;
            crate::api::gallery::require_author_or_moderator(
                &state,
                &auth,
                &album.scope_id,
                album.owner_user_id,
                Some(crate::state::PeerAction::CommunityContent),
            )
            .await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &album.scope_id).await?;
            state
                .wdb
                .delete_album(
                    &album.scope_type,
                    &album.scope_id,
                    &album_id,
                    auth.user_id as u64,
                )
                .await?;
            Ok(StatusCode::NO_CONTENT)
        })
        .await
}

async fn list_items(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(album_id): Path<String>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let album = authorized_album(&state, &auth, &album_id).await?;
    let items = state.wdb.list_items(&album_id).await?;
    let sorted = {
        let mut s = items;
        s.sort_by_key(|i| i.sort_order);
        s
    };
    let mut listed = Vec::with_capacity(sorted.len());
    for item in &sorted {
        listed.push(item_json_with_people(&state, item).await);
    }
    Ok(Json(json!({
        "album": album_json(&album, sorted.len(), preview_items(&sorted)),
        "items": listed
    })))
}

async fn add_item(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(album_id): Path<String>,
    Json(payload): Json<AddItemPayload>,
) -> Result<Json<Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let album = authorized_album(&state, &auth, &album_id).await?;
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &album.scope_id, "album_item_add").await?;
            let _encryption_policy =
                crate::api::e2ee::admit_album_write(&state, &channel, auth.user_id).await?;
            admit_item(&state, &auth, &album, &payload).await?;
            let item = store_item(&state, &auth, &album, payload).await?;
            Ok(Json(json!({ "item": item })))
        })
        .await
}

/// After every other check: the room's rules for contributions and for albums.
async fn admit_item(state: &AppState, auth: &AuthUser, album: &wabidb::domain::Album, payload: &AddItemPayload) -> Result<()> {
    crate::bot_surface_limits::admit_write(state, auth, &album.scope_id).await?;
    let words = Words {
        names: vec![&payload.attachment_name, payload.attachment_mime.as_deref().unwrap_or("")],
        body: payload.caption.as_deref().unwrap_or(""),
    };
    writing_limits::admit_entry(state, auth.user_id, words, &crate::upload_uses::plain_upload_path(&payload.attachment_url), None).await
}

async fn store_item(state: &AppState, auth: &AuthUser, album: &wabidb::domain::Album, payload: AddItemPayload) -> Result<Value> {
    let url = crate::upload_uses::plain_upload_path(&payload.attachment_url);
    let new = NewItem {
        url: &url,
        name: &payload.attachment_name,
        caption: payload.caption.as_deref(),
        size: payload.attachment_size,
        mime: payload.attachment_mime.as_deref(),
        spoiler: payload.spoiler,
    };
    let item_id = state.wdb.add_album_item(&album.album_id, new, auth.user_id as u64).await?;
    let item = find_item(state, &album.album_id, &item_id).await?
        .ok_or_else(|| AppError::Internal("Item missing after projection acknowledgment".into()))?;
    Ok(item_json_with_people(state, &item).await)
}

/// Called with the Gallery member and bot admission held. Select the same
/// album as the Gallery UI or create one when this room has never had an album.
/// The file that `payload` names is moved to its place once nothing says no any more.
pub(super) async fn publish_gallery_file(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    file: &super::upload::HeldFiles,
    payload: AddItemPayload,
) -> Result<Value> {
    let channel = super::conversation_bots::require_contribution_write(state, auth.user_id, auth.is_bot, channel_id, "album_item_add").await?;
    let _encryption_policy = super::e2ee::admit_album_write(state, &channel, auth.user_id).await?;
    let albums = state.wdb.list_albums("channel", channel_id).await?;
    let newest = albums.into_iter().max_by_key(|album| album.updated_at_micros);
    let album = match newest {
        Some(album) => album,
        None => {
            crate::bot_surface_limits::admit_write(state, auth, channel_id).await?;
            let id = state.wdb.create_album("channel", channel_id, &channel.name, auth.user_id as u64).await?;
            state.wdb.get_album("channel", channel_id, &id).await?
                .ok_or_else(|| AppError::Internal("Album missing after projection acknowledgment".into()))?
        }
    };
    admit_item(state, auth, &album, &payload).await?;
    file.finish(state).await?;
    let item = store_item(state, auth, &album, payload).await?;
    let mut row = gallery_item(&item);
    row["spoiler"] = json!(row["spoiler"] == true || channel.force_spoiler);
    Ok(json!({ "albumId": album.album_id, "item": row }))
}

fn gallery_item(item: &Value) -> Value {
    json!({
        "itemId": item["id"],
        "fileName": item["attachment_name"],
        "fileSize": item["attachment_size"],
        "mimeType": item["attachment_mime"],
        "caption": item["caption"],
        "spoiler": item["spoiler"],
        "addedBy": item["added_by"],
    })
}

pub(super) async fn list_for_gallery(
    state: &AppState,
    room: &wabidb::domain::Channel,
    album_id: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    let channel_id = room.channel_id.as_str();
    let rows = match album_id {
        None => {
            let mut albums = state.wdb.list_albums("channel", channel_id).await?;
            albums.sort_by_key(|album| (std::cmp::Reverse(album.updated_at_micros), album.album_id.clone()));
            albums.iter().map(|album| json!({ "albumId": album.album_id, "name": album.name })).collect()
        }
        Some(album_id) => {
            state.wdb.get_album("channel", channel_id, album_id).await?
                .filter(|album| !album.is_deleted)
                .ok_or_else(|| AppError::NotFound("Album not found in this Gallery".into()))?;
            let mut items = state.wdb.list_items(album_id).await?;
            items.sort_by_key(|item| (item.sort_order, item.item_id.clone()));
            let mut listed = Vec::with_capacity(items.len());
            for item in &items {
                let mut row = gallery_item(&item_json_with_people(state, item).await);
                // A room can cover everything in it, whatever the picture itself says.
                row["spoiler"] = json!(item.is_spoiler || room.force_spoiler);
                listed.push(row);
            }
            listed
        }
    };
    Ok(super::ai_tools::slice(rows, &json!({"offset": offset, "limit": limit})))
}

async fn find_item(state: &AppState, album_id: &str, item_id: &str) -> Result<Option<wabidb::domain::AlbumItem>> {
    Ok(state.wdb.list_items(album_id).await?.into_iter().find(|item| item.item_id == item_id))
}

/// Whoever put the item in, whoever uploaded its file and the album's owner may each take it out
/// or cover it. An item from before the adder was recorded names none.
async fn require_item_right(
    state: &AppState,
    auth: &AuthUser,
    album: &wabidb::domain::Album,
    item: &wabidb::domain::AlbumItem,
) -> Result<()> {
    let uploader = match upload_name(&item.url) {
        Some(name) => state.upload_registry.get(name).await.and_then(|meta| meta.uploader_id),
        None => None,
    };
    if item.added_by_user_id == Some(auth.user_id as u64)
        || uploader == Some(auth.user_id)
        || auth.user_id as u64 == album.owner_user_id
    {
        return Ok(());
    }
    // Staff act on whoever uploaded the file. When that is unknown it may be anyone,
    // the server owner included, so only the album's owner or the server owner may.
    // Known limit (albums-incidents#1): add_item does not check who uploaded the file it
    // points at, so the adder chooses whose rank staff are measured against.
    let target = uploader.map(|u| u as u64).unwrap_or(album.owner_user_id);
    crate::api::gallery::require_author_or_moderator(state, auth, &album.scope_id, target, None).await?;
    if uploader.is_none() && !state.is_owner(auth.user_id).await {
        return Err(AppError::Forbidden(
            "Only who added it, the album's owner or the server owner can change an item whose uploader is unknown".into(),
        ));
    }
    Ok(())
}

async fn delete_item(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path((album_id, item_id)): Path<(String, String)>,
) -> Result<StatusCode> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let album = authorized_album(&state, &auth, &album_id).await?;
            crate::api::conversation_bots::require_write(&state, auth.user_id, &album.scope_id, "album_item_delete").await?;
            let item = find_item(&state, &album_id, &item_id).await?
                .ok_or_else(|| AppError::NotFound("Album item not found".into()))?;
            require_item_right(&state, &auth, &album, &item).await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &album.scope_id).await?;
            state
                .wdb
                .delete_item(&album_id, &item_id, auth.user_id as u64)
                .await?;
            Ok(StatusCode::NO_CONTENT)
        })
        .await
}

/// What an item holds: a change stores it whole once more.
fn item_bytes(item: &wabidb::domain::AlbumItem) -> usize {
    item.url.len() + item.name.len() + item.caption.as_ref().map_or(0, String::len)
}

/// Cover one picture as a spoiler, or uncover it. Who may take it out may do this.
async fn set_item_spoiler(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path((album_id, item_id)): Path<(String, String)>,
    Json(payload): Json<ItemSpoilerPayload>,
) -> Result<Json<Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let album = authorized_album(&state, &auth, &album_id).await?;
            crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &album.scope_id, "album_item_spoiler").await?;
            let gone = || AppError::NotFound("Album item not found".into());
            let item = find_item(&state, &album_id, &item_id).await?.ok_or_else(gone)?;
            require_item_right(&state, &auth, &album, &item).await?;
            crate::bot_surface_limits::admit_write(&state, &auth, &album.scope_id).await?;
            writing_limits::admit_bytes(&state, auth.user_id, item_bytes(&item)).await?;
            if !state.wdb.set_album_item_spoiler(&album_id, &item_id, payload.spoiler, auth.user_id as u64).await? {
                return Err(gone());
            }
            let item = find_item(&state, &album_id, &item_id).await?.ok_or_else(gone)?;
            Ok(Json(json!({ "item": item_json_with_people(&state, &item).await })))
        })
        .await
}

/// Change the name and the caption of one item. They are the words of whoever put it in: staff and
/// the album's owner may take it out or cover it, and rewrite nothing. An item from before the adder
/// was recorded belongs to whoever uploaded its file, and to nobody when that is unknown.
async fn set_item_words(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path((album_id, item_id)): Path<(String, String)>,
    Json(payload): Json<ItemWordsPayload>,
) -> Result<Json<Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let album = authorized_album(&state, &auth, &album_id).await?;
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &album.scope_id, "album_item_words").await?;
            // New words, so an encrypted chat refuses them like a new item.
            let _encryption_policy = crate::api::e2ee::admit_album_write(&state, &channel, auth.user_id).await?;
            let gone = || AppError::NotFound("Album item not found".into());
            let item = find_item(&state, &album_id, &item_id).await?.ok_or_else(gone)?;
            let author = match (item.added_by_user_id, upload_name(&item.url)) {
                (Some(adder), _) => Some(adder),
                (None, Some(name)) => state.upload_registry.get(name).await.and_then(|meta| meta.uploader_id).map(|id| id as u64),
                (None, None) => None,
            };
            if author != Some(auth.user_id as u64) {
                return Err(AppError::Forbidden("Only who added it can change its name and caption".into()));
            }
            let name = payload.attachment_name.trim();
            if name.is_empty() {
                return Err(AppError::BadRequest("It needs a name".into()));
            }
            let caption = payload.caption.as_deref().map(str::trim).filter(|caption| !caption.is_empty());
            crate::bot_surface_limits::admit_write(&state, &auth, &album.scope_id).await?;
            let words = Words { names: vec![name], body: caption.unwrap_or("") };
            let before = Words { names: vec![&item.name], body: item.caption.as_deref().unwrap_or("") };
            writing_limits::admit_entry(&state, auth.user_id, words, &item.url, Some(before)).await?;
            if !state.wdb.set_album_item_words(&album_id, &item_id, name, caption, auth.user_id as u64).await? {
                return Err(gone());
            }
            let item = find_item(&state, &album_id, &item_id).await?.ok_or_else(gone)?;
            Ok(Json(json!({ "item": item_json_with_people(&state, &item).await })))
        })
        .await
}

/// Everybody sees the new order, so it is asked for like an addition; and it is
/// the album owner's to choose, or staff's who outrank them.
async fn reorder_items(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(album_id): Path<String>,
    Json(payload): Json<ReorderItemsPayload>,
) -> Result<Json<Value>> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission
        .run(&operation_state, async move {
            let album = authorized_album(&state, &auth, &album_id).await?;
            let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &album.scope_id, "album_reorder").await?;
            crate::api::gallery::require_author_or_moderator(&state, &auth, &album.scope_id, album.owner_user_id, None).await?;
            let _encryption_policy =
                crate::api::e2ee::admit_album_write(&state, &channel, auth.user_id).await?;
            if payload.item_ids.len() > MAX_ARRANGED_ITEMS {
                return Err(AppError::BadRequest(format!("Only an album of up to {MAX_ARRANGED_ITEMS} items can be put in order")));
            }
            crate::bot_surface_limits::admit_write(&state, &auth, &album.scope_id).await?;
            writing_limits::admit_bytes(&state, auth.user_id, 0).await?;
            match state.wdb.arrange_album(&album_id, &payload.item_ids, auth.user_id as u64).await? {
                Arranged::Saved(bytes) => writing_limits::was_written(&state, auth.user_id, bytes).await,
                Arranged::NotTheAlbum => return Err(AppError::Conflict(
                    "The order was not saved: it has to name every item of the album once, and somebody may have added or removed one meanwhile".into(),
                )),
                Arranged::TooMuchText => return Err(AppError::BadRequest(
                    "The order was not saved: the names and captions in this album are too long to put it in order".into(),
                )),
            }
            let mut items = Vec::new();
            for item in &state.wdb.list_items(&album_id).await? {
                items.push(item_json_with_people(&state, item).await);
            }
            Ok(Json(json!({ "items": items })))
        })
        .await
}

async fn set_featured(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
    Path(album_id): Path<String>,
    Json(_payload): Json<SetFeaturedPayload>,
) -> Result<(StatusCode, Json<Value>)> {
    // When this is built it is a write: ask `conversation_bots::require_write`.
    authorized_album(&state, &auth, &album_id).await?;
    // v1: set_featured is not yet persisted in the albums projection.
    // A future card can add is_featured to AlbumRecord.
    Ok((StatusCode::NOT_IMPLEMENTED, Json(json!({ "error": "Featured albums are not yet supported" }))))
}
