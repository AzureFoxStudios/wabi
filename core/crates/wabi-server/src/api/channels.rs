//! Channel routes
//!
//! GET    /api/channels      — authenticated discovery (private conversations filtered)
//! POST   /api/channels      — create channel (admin only)
//! GET    /api/channels/{id} — authenticated discovery; conversations require membership
//! DELETE /api/channels/{id} — delete channel (admin only)

use axum::{
    extract::{Path, Query, State},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::auth_extractor::AuthUser;
use crate::error::{AppError, Result};
use crate::state::AppState;
use crate::ai_spaces::SpaceMode;
use wabidb::engine::wabi_store::WabiStore;

/// The kind of a channel in the words the API uses (`channel_type`).
pub(crate) fn channel_kind_to_type(kind: wabidb::domain::ChannelKind, asset_storage: bool) -> String {
    use wabidb::domain::ChannelKind::*;
    let s = match kind {
        Text => if asset_storage { "lore" } else { "text" },
        Voice => "voice",
        Dm => "dm",
        GroupDm => "group",
        Announcement => "announcement",
        Whiteboard => "whiteboard",
        Wiki => "wiki",
        Forum => "forum",
        Incident => "incident",
        Gallery => "gallery",
        Category => "category",
        Lore => "lore",
        Planning => "planning",
        Reception => "reception",
    };
    s.to_string()
}

fn channel_to_response(c: wabidb::domain::Channel) -> ChannelResponse {
    ChannelResponse {
        id: c.channel_id,
        name: c.name,
        channel_type: channel_kind_to_type(c.channel_kind, c.asset_storage),
        position: c.position,
        parent_id: c.parent_id,
        description: c.description,
        force_spoiler: c.force_spoiler,
        asset_storage: c.asset_storage || matches!(c.channel_kind, wabidb::domain::ChannelKind::Lore),
        ai_refused: None,
        min_role: None,
        role_ids: Vec::new(),
        ai_space: None,
        joined: None,
        auto_delete_after: None,
    }
}

/// `channel_to_response` for one account: a parent it may not know is left out.
async fn response_for(state: &AppState, user_id: i64, mut channel: wabidb::domain::Channel) -> ChannelResponse {
    if crate::channel_access::parent_is_hidden(state, user_id, &channel).await {
        channel.parent_id = None;
    }
    let mut response = channel_to_response(channel);
    response.auto_delete_after = told_retention(state, &response.id, &response.channel_type).await;
    response
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/", axum::routing::get(list_channels))
        .route("/", axum::routing::post(create_channel))
        .route("/{id}", axum::routing::get(get_channel))
        .route("/{id}", axum::routing::patch(update_channel))
        .route("/{id}", axum::routing::delete(delete_channel))
        .route("/ai-states", axum::routing::get(super::room_ai_accounts::states))
        .route("/{id}/ai-accounts", axum::routing::get(super::room_ai_accounts::accounts))
        .route("/{id}/join", axum::routing::post(join_channel))
        .route("/{id}/retention", axum::routing::get(get_channel_retention_epochs).put(set_channel_retention))
        .route("/{channel_id}/reactions", axum::routing::get(list_channel_reactions))
        .with_state(state)
}

#[derive(Debug, Serialize)]
struct ChannelListResponse { channels: Vec<ChannelResponse> }

#[derive(Debug, Serialize)]
struct ChannelResponse {
    id: String,
    name: String,
    channel_type: String,
    position: i32,
    parent_id: Option<String>,
    description: Option<String>,
    #[serde(default)]
    force_spoiler: bool,
    #[serde(default)]
    asset_storage: bool,
    /// Why the AIs asked for with `ai_access` were not let in. The room was made.
    #[serde(skip_serializing_if = "Option::is_none")]
    ai_refused: Option<String>,
    /// The lowest role and the AI mark a new room was made with, so that an app can
    /// tell a server that took them from an older one that passed over them.
    #[serde(skip_serializing_if = "Option::is_none")]
    min_role: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    role_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ai_space: Option<SpaceMode>,
    /// Voice rooms in the room list only: whether the account asking has joined it, so
    /// that an app does not ask for the rules of a room that are refused until then.
    #[serde(skip_serializing_if = "Option::is_none")]
    joined: Option<bool>,
    /// `told_retention`, under the name it has over the live connection too.
    #[serde(rename = "autoDeleteAfter", skip_serializing_if = "Option::is_none")]
    auto_delete_after: Option<serde_json::Value>,
}

async fn list_channels(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<ChannelListResponse>> {
    let mut channels = crate::channel_access::discoverable_channels(&state, auth.user_id).await?
        .into_iter().map(channel_to_response).collect::<Vec<_>>();
    for channel in channels.iter_mut().filter(|c| c.channel_type == "voice") {
        channel.joined = Some(crate::channel_access::is_member(&state, auth.user_id, &channel.id).await?);
    }
    for channel in &mut channels {
        channel.auto_delete_after = told_retention(&state, &channel.id, &channel.channel_type).await;
    }
    channels.sort_by_key(|c| c.position);
    Ok(Json(ChannelListResponse { channels }))
}

async fn get_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ChannelResponse>> {
    if crate::channel_access::is_dm_of_others(auth.user_id, &id) {
        return Err(AppError::Forbidden("Channel access denied".into()));
    }
    let channel = match state.wdb.get_channel(&id).await
        .map_err(|e| AppError::Internal(format!("wdb get_channel: {e}")))? {
        Some(channel) => channel,
        // A missing DM answers like someone else's DM: DM ids are guessable.
        None if id.starts_with("dm-") => return Err(AppError::Forbidden("Channel access denied".into())),
        None => return Err(AppError::NotFound(format!("Channel {id} not found"))),
    };
    if crate::channel_access::is_conversation(channel.channel_kind) {
        crate::channel_access::require_access(&state, auth.user_id, &id).await?;
    } else {
        // A room's name and description already say what it is about, and any
        // other refusal would say that it exists: this comes first.
        if crate::channel_access::closed_to_ai_account(&state, auth.user_id, &channel).await {
            // To a bot that was never placed there, the room is not there.
            return Err(if crate::channel_access::is_member(&state, auth.user_id, &id).await? {
                crate::channel_access::human_space_refusal()
            } else {
                AppError::NotFound(format!("Channel {id} not found"))
            });
        }
        if crate::member_ai::room_is_closed(&state, auth.user_id, &channel).await {
            return Err(AppError::NotFound(format!("Channel {id} not found")));
        }
        if crate::channel_access::room_is_secret(&state, auth.user_id, &channel).await? {
            return Err(AppError::NotFound(format!("Channel {id} not found")));
        }
        if !crate::channel_access::channel_role_allows(&state, auth.user_id, &id).await? {
            return Err(AppError::Forbidden("Channel requires a role you have not chosen or been assigned".into()));
        }
        let blacklist = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
        if blacklist.is_channel_banned(&id, auth.user_id).await.is_some() {
            return Err(AppError::Forbidden("Banned from this channel".into()));
        }
    }
    Ok(Json(response_for(&state, auth.user_id, channel).await))
}

#[derive(Debug, Deserialize)]
struct CreateChannelRequest {
    name: String,
    #[serde(default = "default_channel_type")]
    channel_type: String,
    description: Option<String>,
    #[serde(default)]
    asset_storage: bool,
    #[serde(default)]
    force_spoiler: bool,
    /// Let the AIs connected to the whole server into this new room. Owner only.
    #[serde(default)]
    ai_access: bool,
    /// The lowest role that may open the room, from its first moment on. None: everybody.
    #[serde(default)]
    min_role: Option<String>,
    /// The listed roles that open the room, from its first moment on; one of them is enough.
    #[serde(default)]
    role_ids: Vec<String>,
    /// A room without a role of its own is for the same people as the folder it
    /// is made in. False: somebody chose on purpose that everybody may open it.
    #[serde(default = "yes")]
    folder_access: bool,
    /// Its own mark as a human or an AI space, from its first moment on.
    #[serde(default)]
    ai_space: Option<SpaceMode>,
    #[serde(flatten)]
    parent: CreateChannelParentCompat,
}

fn yes() -> bool { true }

#[derive(Debug, Default, Deserialize)]
struct CreateChannelParentCompat {
    parent_id: Option<String>,
    #[serde(rename = "parentId")]
    parent_id_camel: Option<String>,
}

impl CreateChannelRequest {
    fn parent_id(&self) -> Option<&str> {
        self.parent.parent_id.as_deref().or(self.parent.parent_id_camel.as_deref())
    }
}

fn default_channel_type() -> String { "text".to_string() }

/// A time somebody gave a room is that room's, whatever happens to the room around it.
/// Only the breakout rooms opened from a voice room take on its time, both longer and
/// shorter, until somebody gives one a time of its own. The server remembers which those
/// are (`retention_policy::follow`), also after a restart.
pub(crate) async fn apply_channel_retention(
    state: &AppState,
    channel_id: &str,
    raw_label: &str,
) -> Result<String> {
    use crate::api::retention_policy::{followers, stop_following};
    let dir = &state.config.data_dir;
    // Asked first: when it cannot be told which rooms follow, nothing changes.
    let breakouts = followers(dir, channel_id)?;
    let inside = if breakouts.is_empty() { vec![] } else { state.wdb.voice_descendants(channel_id).await? };
    let label = {
        let guard = state.retention_policy_lock.write().await;
        let label = apply_to_one_channel(state, &guard, channel_id, raw_label).await?;
        stop_following(dir, &[channel_id])?;
        label
    };
    let mut followed = vec![];
    // One that was moved out of the voice room does not follow it any more.
    for room in breakouts.iter().filter(|room| inside.contains(room)) {
        let guard = state.retention_policy_lock.write().await;
        // Somebody may have given it its own time just now.
        if retention_label(state, room).await != label && followers(dir, channel_id)?.contains(room) {
            apply_to_one_channel(state, &guard, room, &label).await?;
            followed.push(room.as_str());
        }
    }
    if let Some(io) = state.socket_io() {
        for room in followed {
            let payload = serde_json::json!({ "channelId": room, "autoDeleteAfter": label });
            crate::socketio::emit_to_channel_viewers(&io, state, &[room], None, "channel-updated", &payload).await;
        }
    }
    Ok(label)
}

/// The time of a new breakout room, which goes on following its voice room.
pub(crate) async fn keep_breakout_as(state: &AppState, room: &str, label: &str) -> Result<String> {
    let guard = state.retention_policy_lock.write().await;
    apply_to_one_channel(state, &guard, room, label).await
}

/// How long this channel keeps its chat now.
pub(crate) async fn retention_label(state: &AppState, channel_id: &str) -> String {
    let chosen = state.channel_auto_delete_label.read().await.get(channel_id).cloned();
    chosen.unwrap_or_else(|| crate::api::retention_policy::WITHOUT_A_CHOICE.into())
}

/// How long a room keeps its chat from now on, chosen by `by`, with a line for admins.
pub(crate) async fn change_room_retention(state: &AppState, channel_id: &str, raw_label: &str, by: i64) -> Result<String> {
    let before = retention_label(state, channel_id).await;
    let label = apply_channel_retention(state, channel_id, raw_label).await?;
    if label != before {
        note_settings_change(state, channel_id, &["auto_delete"], by).await;
    }
    Ok(label)
}

/// Leaves a line for admins: who changed which settings of a room, but not what they wrote.
pub(crate) async fn note_settings_change(state: &AppState, channel_id: &str, changed: &[&str], by: i64) {
    if changed.is_empty() {
        return;
    }
    let line = serde_json::json!({ "channelId": channel_id, "changed": changed, "changedBy": by });
    if let Err(error) = state.wdb.ingest_event("channel", "update_settings", &line).await {
        tracing::warn!(channel_id, %error, "a change of a room's settings is not in the list of what staff did");
    }
}

/// What `patch` says differently from the room as it is. The settings form sends every
/// field, also those nobody touched.
pub(crate) fn changed_fields<'a>(
    room: &wabidb::domain::Channel,
    patch: &'a serde_json::Map<String, serde_json::Value>,
) -> Vec<&'a str> {
    let now = serde_json::json!(room);
    let differs = |field: &str, value: &serde_json::Value| match now.get(field) {
        Some(kept) => kept != value,
        // Without a folder, or without a description.
        None => !value.is_null() && *value != "",
    };
    patch.iter().filter(|(field, value)| differs(field, value)).map(|(field, _)| field.as_str()).collect()
}

/// Kinds of rooms without a chat. A new one gets the server's usual time too, but nothing in it
/// goes by that: a thread, a page or a picture stays. And an app opens a room that is "live" as
/// a live chat, whatever else it is.
const WITHOUT_CHAT: [&str; 7] = ["forum", "wiki", "gallery", "whiteboard", "incident", "category", "reception"];

/// Whether a room of this kind (`channel_kind_to_type`) has a chat.
pub(crate) fn has_chat(kind: &str) -> bool {
    !WITHOUT_CHAT.contains(&kind)
}

/// Whether a room keeps nothing that is said in its chat.
pub(crate) async fn is_live(state: &AppState, channel_id: &str) -> bool {
    state.channel_auto_delete_label.read().await.get(channel_id).is_some_and(|label| label == "live")
}

/// `retention_label` as an app is told it with the room: the label, and null where nothing is
/// deleted by itself, as in the event about changed room settings. `None` when the server cannot
/// tell, and for a room without a chat. It then goes without it, because no app may guess a time.
pub(crate) async fn told_retention(state: &AppState, channel_id: &str, kind: &str) -> Option<serde_json::Value> {
    if !has_chat(kind) {
        return None;
    }
    let exact = state.channel_auto_delete_label.read().await.contains_key(channel_id);
    // Without the list a room that keeps everything looks like one that keeps a day.
    if !exact && state.seen_files.waits_for("channel_retention.json") {
        return None;
    }
    Some(retention_to_tell(&retention_label(state, channel_id).await))
}

pub(crate) fn retention_to_tell(label: &str) -> serde_json::Value {
    if label == "forever" { serde_json::Value::Null } else { label.into() }
}

/// Adds `told_retention` to a room as it goes out over the live connection.
pub(crate) async fn tell_retention(state: &AppState, room: &mut serde_json::Value) {
    let kept = match (room["id"].as_str(), room["type"].as_str()) {
        (Some(id), Some(kind)) => told_retention(state, id, kind).await,
        _ => None,
    };
    if let Some(kept) = kept { room["autoDeleteAfter"] = kept; }
}

/// A deleted room has no rule about its chat any more.
pub(crate) async fn forget_channel_retention(state: &AppState, channel_id: &str) {
    let _ = crate::api::retention_policy::remove(&state.config.data_dir, channel_id);
    state.channel_auto_delete_ms.write().await.remove(channel_id);
    state.channel_auto_delete_label.write().await.remove(channel_id);
    state.fast_retention_channels.write().await.remove(channel_id);
}

/// The caller holds `retention_policy_lock`.
async fn apply_to_one_channel(state: &AppState, _guard: &tokio::sync::RwLockWriteGuard<'_, ()>, channel_id: &str, raw_label: &str) -> Result<String> {
    let raw = raw_label.trim().to_ascii_lowercase();
    let label = if matches!(raw.as_str(), "never" | "off") { "forever".to_string() } else { raw };
    let timer = if matches!(label.as_str(), "live" | "forever") { None } else {
        Some(crate::api::retention_policy::timed_ms(&label)
            .filter(|ms| *ms > 0 && *ms <= 365 * 86_400_000)
            .ok_or_else(|| AppError::BadRequest("Unsupported retention duration".into()))?)
    };
    let previous_label = retention_label(state, channel_id).await;
    crate::api::retention_policy::compact_empty_epochs(&state.config.data_dir, channel_id, |from, through| {
        Ok(!wabidb::projections::messages::MessagesProjection::list_messages_in_time_range(
            &state.wdb.engine().projection_state(), channel_id, from, through, 1,
        )?.is_empty())
    }).map_err(|e| AppError::Internal(format!("compact retention history: {e}")))?;
    // The file is what counts. When it cannot be written, nothing changes.
    crate::api::retention_policy::set_with_previous(&state.config.data_dir, channel_id, &label, &previous_label)
        .map_err(|e| AppError::Internal(format!("persist exact retention: {e}")))?;
    {
        let mut labels = state.channel_auto_delete_label.write().await;
        let mut timers = state.channel_auto_delete_ms.write().await;
        labels.insert(channel_id.to_string(), label.clone());
        if let Some(ms) = timer { timers.insert(channel_id.to_string(), ms); }
        else { timers.remove(channel_id); }
    }
    // What was said live ends with it, and a room that becomes live begins with nothing. No message
    // is being written now: each holds the lock the caller has here. What the room keeps is stored.
    if (previous_label == "live") != (label == "live") {
        state.session_messages.write().await.remove(channel_id);
    }
    let fast = crate::api::retention_policy::epochs(&state.config.data_dir, channel_id)?
        .is_some_and(|epochs| epochs.iter().any(|epoch| crate::api::retention_policy::timed_ms(&epoch.label)
            .is_some_and(|ms| ms > 0 && ms <= 60_000)));
    let mut fast_channels = state.fast_retention_channels.write().await;
    if fast { fast_channels.insert(channel_id.to_string()); }
    else { fast_channels.remove(channel_id); }
    Ok(label)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRetentionRequest { retention: String }

async fn get_channel_retention_epochs(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    let channel = crate::channel_access::require_access(&state, auth.user_id, &id).await?;
    let mut epochs = match crate::api::retention_policy::epochs(&state.config.data_dir, &id)? {
        Some(epochs) => epochs,
        None => vec![crate::api::retention_policy::RetentionEpoch {
            from_micros: 0,
            label: crate::api::retention_policy::WITHOUT_A_CHOICE.into(),
        }],
    };
    if let Some(cutoff) = crate::channel_access::dm_history_cutoff(&state, auth.user_id, &channel)? {
        // For somebody who deleted this DM once, the choice that held then is
        // the first one: when it was changed before is not told.
        let held = epochs.iter().rposition(|epoch| epoch.from_micros <= cutoff).unwrap_or(0);
        epochs.drain(..held);
        epochs[0].from_micros = 0;
    }
    let epochs = epochs.into_iter().map(|epoch| serde_json::json!({
        "fromMicros": epoch.from_micros,
        "label": epoch.label,
        "durationMs": crate::api::retention_policy::timed_ms(&epoch.label),
    })).collect::<Vec<_>>();
    Ok(Json(serde_json::json!({ "channelId": id, "epochs": epochs })))
}

async fn set_channel_retention(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<SetRetentionRequest>,
) -> Result<Json<serde_json::Value>> {
    // A room's retention is its people's choice; a bot in it follows that
    // choice rather than making it.
    if auth.is_bot {
        return Err(AppError::Forbidden(
            "Bots cannot change a room's retention".into(),
        ));
    }
    if crate::channel_access::is_dm_of_others(auth.user_id, &id) {
        return Err(AppError::Forbidden("Channel access denied".into()));
    }
    let channel = match state.wdb.get_channel(&id).await? {
        Some(channel) => channel,
        None if id.starts_with("dm-") => return Err(AppError::Forbidden("Channel access denied".into())),
        None => return Err(AppError::NotFound(format!("Channel {id} not found"))),
    };
    if crate::channel_access::is_conversation(channel.channel_kind) {
        // Private retention is a participant choice, not an admin-surveillance
        // privilege. It changes every participant's storage, so a timed-out
        // member cannot make it.
        crate::channel_access::require_participation(&state, auth.user_id, &id).await?;
    } else if crate::channel_access::room_is_secret(&state, auth.user_id, &channel).await? {
        return Err(AppError::NotFound(format!("Channel {id} not found")));
    } else if auth.is_guest || !state.is_admin(auth.user_id).await {
        return Err(AppError::Unauthorized("only admins can change community-channel retention".into()));
    }

    // What people choose for their private chat is not for admins to read.
    let retention = match crate::channel_access::is_conversation(channel.channel_kind) {
        true => apply_channel_retention(&state, &id, &req.retention).await?,
        false => change_room_retention(&state, &id, &req.retention, auth.user_id).await?,
    };
    if let Some(io) = state.socket_io() {
        let payload = serde_json::json!({
            "channelId": &id,
            "autoDeleteAfter": &retention,
        });
        if crate::channel_access::is_conversation(channel.channel_kind) {
            // A conversation's existence and retention are participant
            // metadata: tell only its members, never every socket.
            match state.wdb.list_channel_members(&id).await {
                Ok(members) => {
                    // A person who deleted the DM hears nothing about it.
                    let rooms: Vec<_> = members.into_iter()
                        .filter(|member| matches!(crate::channel_access::dm_deleted_by(&state, member.user_id as i64, &channel), Ok(false)))
                        .map(|member| format!("user-{}", member.user_id)).collect();
                    if !rooms.is_empty() {
                        let _ = io.to(rooms).emit("channel-updated", &payload).await;
                    }
                }
                Err(e) => tracing::warn!(channel_id = %id, error = %e, "failed to load conversation members for retention update"),
            }
        } else {
            // A role-gated room's metadata reaches only accounts that can access it.
            crate::socketio::emit_to_channel_viewers(&io, &state, &[id.as_str()], None, "channel-updated", &payload).await;
        }
    }
    Ok(Json(serde_json::json!({ "channelId": id, "retention": retention })))
}

/// The folders a new room stands in, the nearest first. A voice room is no folder:
/// what is inside it follows it already.
async fn folders_around(state: &AppState, parent: Option<&str>) -> Result<Vec<String>> {
    let (mut around, mut next) = (Vec::new(), parent.map(str::to_owned));
    while let Some(id) = next {
        // A loop in the parents ends the walk.
        if around.contains(&id) { break; }
        let Some(folder) = state.wdb.get_channel(&id).await? else { break };
        if folder.channel_kind != wabidb::domain::ChannelKind::Category { break; }
        around.push(id);
        next = folder.parent_id;
    }
    Ok(around)
}

async fn create_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(req): Json<CreateChannelRequest>,
) -> Result<Json<ChannelResponse>> {
    if auth.is_guest || !state.is_admin(auth.user_id).await {
        return Err(AppError::Unauthorized("only admins can create channels".into()));
    }
    // Which rooms an AI reaches is the owner's choice, as in `set_bot_channel_access`.
    if req.ai_access && (auth.is_bot || !state.is_owner(auth.user_id).await) {
        return Err(AppError::Forbidden("Only the server owner can let AI into a channel".into()));
    }
    let name = req.name.trim().to_string();
    if name.is_empty() { return Err(AppError::BadRequest("channel name cannot be empty".into())); }

    let wants_asset_storage = req.asset_storage || req.channel_type == "lore";
    let channel_kind = match req.channel_type.as_str() {
        "text" | "" => if wants_asset_storage { wabidb::domain::ChannelKind::Lore } else { wabidb::domain::ChannelKind::Text },
        "voice" => wabidb::domain::ChannelKind::Voice,
        "dm" => wabidb::domain::ChannelKind::Dm,
        "group_dm" | "group" => wabidb::domain::ChannelKind::GroupDm,
        "announcement" => wabidb::domain::ChannelKind::Announcement,
        "whiteboard" => wabidb::domain::ChannelKind::Whiteboard,
        "wiki" => wabidb::domain::ChannelKind::Wiki,
        "forum" => wabidb::domain::ChannelKind::Forum,
        "incident" => wabidb::domain::ChannelKind::Incident,
        "gallery" => wabidb::domain::ChannelKind::Gallery,
        "category" => wabidb::domain::ChannelKind::Category,
        "lore" | "asset_storage" => wabidb::domain::ChannelKind::Lore,
        "planning" => wabidb::domain::ChannelKind::Planning,
        "reception" => wabidb::domain::ChannelKind::Reception,
        _ => wabidb::domain::ChannelKind::Text,
    };
    let is_lore = matches!(channel_kind, wabidb::domain::ChannelKind::Lore);
    if channel_kind == wabidb::domain::ChannelKind::Reception
        && state.wdb.list_channels(None).await?.iter().any(|existing| existing.channel_kind == wabidb::domain::ChannelKind::Reception) {
        return Err(AppError::Conflict("This server already has a Welcome channel".into()));
    }
    if crate::channel_access::is_conversation(channel_kind) {
        return Err(AppError::BadRequest("Use the conversation creation flow to select participants".into()));
    }
    let asset_storage = wants_asset_storage || is_lore;
    // Checked as `set_channel_gate` and `put_ai_space` check the later change.
    let min_role = req.min_role.as_deref().filter(|role| !role.is_empty());
    if min_role.is_some_and(|role| !super::server_center::GATE_ROLES.contains(&role)) {
        return Err(AppError::BadRequest("Choose no gate, member, moderator, or admin".into()));
    }
    if (min_role.is_some() || !req.role_ids.is_empty()) && !super::server_center::can_be_gated(channel_kind) {
        return Err(AppError::BadRequest("Choose an ordinary room; conversations and Welcome use separate access rules".into()));
    }
    if req.ai_space.is_some() {
        if !crate::ai_spaces::can_be_marked(channel_kind) {
            return Err(AppError::BadRequest("Choose an ordinary room; conversations, Welcome, and category folders are never human or AI spaces".into()));
        }
        if !state.is_owner(auth.user_id).await && !crate::ai_spaces::may_mark_rooms(&state, auth.user_id).await {
            return Err(AppError::Forbidden("The owner has not allowed admins to mark rooms".into()));
        }
    }

    // Reject damaged/invalid defaults before creating discoverable state.
    crate::api::retention_policy::all(&state.config.data_dir)?;
    let default_retention = crate::api::server_center::privacy_default_retention(&state.config.data_dir)?;
    // The parent is part of the first stored event: a room made inside a human
    // voice room is never outside it, not even for a moment.
    let new_parent = req.parent_id().map(str::trim).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let (name_stored, parent_stored) = (name.clone(), new_parent.clone());
    let (channel_id, min_role, role_ids) = {
        // Deleting a room waits for this, so the parent is still there when the
        // new room is stored.
        let membership = state.membership_gate.clone().read_owned().await;
        if let Some(parent) = new_parent.as_deref() {
            // A private chat answers like a room that does not exist.
            // One that a community set-up has not finished is not there for anybody yet.
            if !state.wdb.get_channel(parent).await?.is_some_and(|parent| !crate::channel_access::is_conversation(parent.channel_kind) && !crate::community_setup::is_unfinished(&parent)) {
                return Err(AppError::BadRequest("The room or folder to put this in does not exist".into()));
            }
        }
        let folders = if req.folder_access && min_role.is_none() && req.role_ids.is_empty() && super::server_center::can_be_gated(channel_kind) {
            folders_around(&state, new_parent.as_deref()).await?
        } else { Vec::new() };
        let (making, actor, min_role, role_ids) = (state.clone(), auth.user_id, min_role.map(str::to_owned), req.role_ids);
        // In a task of its own: when the caller hangs up in the middle, the room
        // must not stay without its role.
        state.instance_operations.spawn(async move {
            let _membership = membership;
            super::server_center::make_room(&making, actor, min_role.as_deref(), &role_ids, &folders, req.ai_space, |wdb| async move {
                wdb.create_channel_with_parent(&name_stored, channel_kind, actor as u64, req.force_spoiler, parent_stored.as_deref()).await
            }).await
        }).await.map_err(|_| AppError::Internal("The room could not be made".into()))??
    };
    if let Err(error) = apply_channel_retention(&state, &channel_id, &default_retention).await {
        if let Err(cleanup) = state.wdb.delete_channel(&channel_id, auth.user_id as u64).await {
            tracing::error!(%channel_id, %cleanup, "failed to remove channel after initial retention save failed");
        }
        return Err(error);
    }
    if asset_storage {
        let _ = state.wdb.update_channel(&channel_id, &serde_json::json!({ "asset_storage": true }), auth.user_id as u64).await;
    }
    state.wdb.add_channel_member(&channel_id, auth.user_id as u64, wabidb::domain::MemberRole::Owner).await?;
    // Saved before anybody hears of the room. What is answered is what was saved.
    let mut description = req.description.map(|text| text.trim().to_string()).filter(|text| !text.is_empty());
    if let Some(text) = &description {
        if let Err(error) = state.wdb.update_channel(&channel_id, &serde_json::json!({ "description": text }), auth.user_id as u64).await {
            tracing::warn!(%channel_id, %error, "new channel: the description could not be saved");
            description = None;
        }
    }
    // The room exists by now, so a refusal is told and does not undo it.
    let ai_refused = if req.ai_access {
        super::bots::let_connected_ais_in(&state, &auth, &channel_id).await.err().map(|error| match error {
            AppError::BadRequest(why) | AppError::Forbidden(why) | AppError::Restricted { message: why, .. } => why,
            other => {
                tracing::warn!(%channel_id, error = %other, "new channel: AI was not let in");
                "The channel was made, but AI could not be let in. Add it under Server Center > AI and bots.".to_string()
            }
        })
    } else {
        None
    };

    let lore_channel_id = channel_id.strip_prefix("ch_")
        .and_then(|hex| i64::from_str_radix(hex, 16).ok()).unwrap_or(0);
    if asset_storage && state.config.lore.auto_create_repos {
        #[cfg(feature = "wabi-lore")]
        {
            if lore_channel_id != 0 {
                let lore_guard = state.lore_service.read().await;
                if let Some(lore) = lore_guard.as_ref() {
                    let slug = wabi_lore::slugify_repo_name(&name);
                    let repo_name = if slug.is_empty() { format!("ch-{channel_id}") } else { slug };
                    match lore.create_repo(lore_channel_id, auth.user_id, &repo_name).await {
                        Ok(repo) => {
                            let _ = state.wdb.lore_create_repo(lore_channel_id, &repo_name, &repo.lore_server_url, auth.user_id).await;
                            tracing::info!(channel_id, repo_name, "Auto-created Lore repo for asset_storage channel");
                        }
                        Err(e) => tracing::warn!(channel_id, error = %e, "Failed to auto-create Lore repo"),
                    }
                }
            }
        }
        #[cfg(not(feature = "wabi-lore"))]
        tracing::warn!(channel_id, "asset_storage/lore requested but Lore addon not enabled");
    }

    let response_type = if is_lore { "lore".to_string() }
        else if channel_kind == wabidb::domain::ChannelKind::Planning { "planning".to_string() }
        else { req.channel_type };

    let all_channels = state.wdb.list_channels(None).await.unwrap_or_default();
    let max_pos = all_channels.iter()
        .filter(|c| c.is_active && c.parent_id.as_deref() == new_parent.as_deref())
        .map(|c| c.position).max().unwrap_or(-1);
    let new_position = max_pos + 1;
    let _ = state.wdb.update_channel(&channel_id, &serde_json::json!({ "position": new_position }), auth.user_id as u64).await;

    // Tell people already signed in that there is a room to fetch. It carries
    // no name: each app asks for its own list, where the access rules apply.
    if let Some(io) = state.socket_io() {
        let created = serde_json::json!({ "channelId": channel_id });
        crate::socketio::emit_to_channel_viewers(&io, &state, &[channel_id.as_str()], None, "channel-created", &created).await;
    }

    let auto_delete_after = told_retention(&state, &channel_id, &response_type).await;
    Ok(Json(ChannelResponse {
        id: channel_id,
        name,
        channel_type: response_type,
        position: new_position,
        parent_id: new_parent,
        description,
        force_spoiler: req.force_spoiler,
        asset_storage,
        ai_refused,
        min_role,
        role_ids,
        ai_space: req.ai_space,
        joined: None,
        auto_delete_after,
    }))
}

#[derive(Debug, Deserialize)]
struct UpdateChannelRequest {
    name: Option<String>,
    description: Option<String>,
    position: Option<i32>,
    force_spoiler: Option<bool>,
}

async fn update_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateChannelRequest>,
) -> Result<Json<ChannelResponse>> {
    if auth.is_guest || !state.is_admin(auth.user_id).await {
        return Err(AppError::Unauthorized("only admins can update channels".into()));
    }
    let channel = crate::channel_access::require_access(&state, auth.user_id, &id).await?;
    if crate::channel_access::is_conversation(channel.channel_kind) {
        return Err(AppError::BadRequest("Use the conversation settings flow".into()));
    }
    let mut patch = serde_json::Map::new();
    if let Some(name) = req.name { patch.insert("name".to_string(), serde_json::Value::String(name)); }
    if let Some(desc) = req.description { patch.insert("description".to_string(), serde_json::Value::String(desc)); }
    if let Some(pos) = req.position { patch.insert("position".to_string(), serde_json::Value::Number(pos.into())); }
    if let Some(force) = req.force_spoiler { patch.insert("force_spoiler".to_string(), serde_json::Value::Bool(force)); }
    let changed = changed_fields(&channel, &patch);
    if !changed.is_empty() {
        state.wdb.update_channel(&id, &serde_json::Value::Object(patch.clone()), auth.user_id as u64).await?;
        note_settings_change(&state, &id, &changed, auth.user_id).await;
    }
    let channel = state.wdb.get_channel(&id).await?.ok_or_else(|| AppError::NotFound(format!("Channel {id} not found")))?;
    Ok(Json(response_for(&state, auth.user_id, channel).await))
}

async fn delete_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(query): Query<DeleteChannelQuery>,
) -> Result<Json<serde_json::Value>> {
    // Who sees the rooms that may go, worked out before anybody has to wait,
    // and only for somebody who gets past the first check below.
    let io = state.socket_io();
    let seen = match &io {
        Some(io) if !auth.is_guest && state.is_admin(auth.user_id).await => {
            let channels = state.wdb.list_channels(None).await?;
            Some(crate::socketio::rooms_seen(&state, io, None, room_and_all_inside(&channels, &id)).await)
        }
        _ => None,
    };
    // Wait for admitted content operations before retiring their parent.
    let membership = state.membership_gate.clone().write_owned().await;
    let admission = auth.admit_current(&state).await?;
    let operation_state = state.clone();
    // The rooms that are gone, for closing their files after the gate is free.
    let closing = Arc::new(std::sync::OnceLock::new());
    let noted = closing.clone();
    let result = admission
        .run(&operation_state, async move {
            let _membership = membership;
            if auth.is_guest || !state.is_admin(auth.user_id).await {
                return Err(AppError::Unauthorized(
                    "only admins can delete channels".into(),
                ));
            }
            // Owner's answer 47. The owner is asked first, so no settings file
            // can stop them. Read under the membership writer: the save that
            // switches this off waits for it. Before the DM lookup, so staff
            // still cannot tell an existing DM from a missing one.
            if !state.is_owner(auth.user_id).await && !state.admins_may_delete_channels().await {
                return Err(AppError::Forbidden(
                    "Only the server owner can delete channels on this server".into(),
                ));
            }
            let all_channels = state.wdb.list_channels(None).await?;
            // A missing DM id answers like someone else's DM, so staff cannot
            // learn who has a DM with whom.
            if id.starts_with("dm-") && !all_channels.iter().any(|c| c.channel_id == id) {
                crate::channel_access::require_access(&state, auth.user_id, &id).await?;
                return Err(AppError::BadRequest(
                    "Delete conversations through their dedicated flow".into(),
                ));
            }
            let mut deleted_ids = room_and_all_inside(&all_channels, &id);
            for channel in all_channels
                .iter()
                .filter(|c| deleted_ids.contains(&c.channel_id))
            {
                if crate::channel_access::is_conversation(channel.channel_kind) {
                    crate::channel_access::require_access(
                        &state,
                        auth.user_id,
                        &channel.channel_id,
                    )
                    .await?;
                    return Err(AppError::BadRequest(
                        "Delete conversations through their dedicated flow".into(),
                    ));
                }
            }
            // A breakout depends on its voice room's ban, membership and gate,
            // so it cannot outlive that room at the top level.
            if query.preserve_children
                && all_channels.iter().any(|c| {
                    c.channel_id == id && c.channel_kind == wabidb::domain::ChannelKind::Voice
                })
                && all_channels.iter().any(|c| {
                    c.is_active
                        && c.parent_id.as_deref() == Some(id.as_str())
                        && c.channel_kind == wabidb::domain::ChannelKind::Voice
                })
            {
                return Err(AppError::BadRequest(
                    "A voice room's breakout rooms cannot be kept when it is deleted. Delete them with it, or move them out first.".into(),
                ));
            }
            // Owner's answer G3: whatever is inside a voice room is deleted with it.
            if query.preserve_children
                && all_channels.iter().any(|c| {
                    c.channel_id == id && c.channel_kind == wabidb::domain::ChannelKind::Voice
                })
                && deleted_ids.len() > 1
            {
                return Err(AppError::BadRequest(
                    "A voice room's rooms are deleted with it and cannot be kept. Delete it without keeping them.".into(),
                ));
            }
            // Before the rooms inside move out: that changes nothing about who
            // sees them, and the note then holds without being made again.
            let seen = match (seen, &io) {
                (Some(seen), Some(io)) => Some(crate::socketio::confirm_seen(seen, &state, io, &deleted_ids).await),
                (None, Some(io)) => Some(crate::socketio::rooms_seen(&state, io, None, deleted_ids.clone()).await),
                _ => None,
            };
            if query.preserve_children {
                // A room kept stays a human space if it was in one.
                let moves: Vec<(&str, Option<&str>)> = all_channels.iter()
                    .filter(|c| c.is_active && c.parent_id.as_deref() == Some(id.as_str()))
                    .map(|c| (c.channel_id.as_str(), None))
                    .collect();
                crate::ai_spaces::keep_across_moves(&state.config.data_dir, &all_channels, &moves, auth.user_id, true)
                    .map_err(|refusal| AppError::Conflict(refusal.message().into()))?;
                let mut root_position = all_channels
                    .iter()
                    .filter(|channel| channel.is_active && channel.parent_id.is_none())
                    .map(|channel| channel.position)
                    .max()
                    .unwrap_or(0)
                    + 1;
                // Only the deleted room's direct children lose their parent.
                // Deeper rooms keep theirs: a breakout stays under its voice
                // room, whose membership and bans still guard it.
                let mut moved_out = Vec::new();
                let mut failed = None;
                for channel_id in deleted_ids.iter().skip(1) {
                    let direct_child = all_channels.iter().any(|channel| {
                        channel.channel_id == *channel_id
                            && channel.is_active
                            && channel.parent_id.as_deref() == Some(id.as_str())
                    });
                    if !direct_child {
                        continue;
                    }
                    if let Err(error) = state
                        .wdb
                        .update_channel(
                            channel_id,
                            &serde_json::json!({ "parent_id": null, "position": root_position }),
                            auth.user_id as u64,
                        )
                        .await
                    {
                        failed = Some(error);
                        break;
                    }
                    moved_out.push((channel_id.clone(), root_position));
                    root_position += 1;
                }
                // An app drops everything it still finds inside a room that goes.
                if let (Some(io), Some(seen)) = (&io, &seen) {
                    crate::socketio::emit_rooms_moved_out(io, &state, seen, &moved_out).await;
                }
                if let Some(error) = failed {
                    return Err(error.into());
                }
                deleted_ids.truncate(1);
            }
            let guests_saw = crate::socketio::guests_sharing(&state, &deleted_ids, None, &Default::default()).await;
            // Noted first, so that a stop from here on leaves no file open.
            let closing = crate::upload_uses::RoomsClosing { rooms: deleted_ids.clone(), deleter: auth.user_id };
            state.pending_closings.note_rooms(&closing);
            let _ = noted.set(closing);
            // Innermost first: should one fail, no room is left without its parent.
            let mut failed = None;
            let mut gone = std::collections::HashSet::new();
            for channel_id in deleted_ids.iter().rev() {
                if let Err(error) = state.wdb.delete_channel(channel_id, auth.user_id as u64).await {
                    failed = Some(error);
                    break;
                }
                gone.insert(channel_id.clone());
                forget_channel_retention(&state, channel_id).await;
            }
            deleted_ids.retain(|channel_id| gone.contains(channel_id));
            crate::api::server_center::forget_announcement_channels(&state, &deleted_ids).await;
            {
                let mut session = state.session_messages.write().await;
                for channel_id in &deleted_ids {
                    session.remove(channel_id);
                }
            }
            for channel_id in &deleted_ids {
                crate::socketio::remove_board_version(&format!("channel:{}", channel_id));
            }
            // Each account hears only of the rooms it saw. When one could not
            // be deleted, people are still told about those that are gone.
            if let (Some(io), Some(seen)) = (&io, &seen) {
                crate::socketio::emit_channels_deleted(io, seen, &id, &deleted_ids);
            }
            crate::socketio::announce_hidden_since(&state, guests_saw);
            if let Some(error) = failed {
                return Err(error.into());
            }
            Ok(serde_json::json!({ "deleted": id, "deletedIds": deleted_ids }))
        })
        .await;
    // It reads everything stored, so nobody may have to wait for it.
    let files = match closing.get() {
        Some(noted) => crate::upload_uses::close_files_of_noted_rooms(&operation_state, noted).await,
        None => Default::default(),
    };
    let mut answer = result?;
    answer["filesStopped"] = files.stopped.into();
    answer["filesStillUsed"] = files.still_used.into();
    // Tried again when the server starts next.
    answer["filesNotStopped"] = files.not_saved.into();
    Ok(Json(answer))
}

/// `id` and every live room inside it, at any depth, outermost first.
fn room_and_all_inside(channels: &[wabidb::domain::Channel], id: &str) -> Vec<String> {
    let mut rooms = vec![id.to_string()];
    let mut next = 0;
    while next < rooms.len() {
        let inside: Vec<String> = channels
            .iter()
            .filter(|channel| channel.is_active && channel.parent_id.as_deref() == Some(rooms[next].as_str()))
            .map(|channel| channel.channel_id.clone())
            .filter(|room| !rooms.contains(room))
            .collect();
        rooms.extend(inside);
        next += 1;
    }
    rooms
}

#[derive(Debug, Default, Deserialize)]
struct DeleteChannelQuery { #[serde(default)] preserve_children: bool }

async fn join_channel(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    join_room(&state, auth.user_id, auth.is_bot, &id).await?;
    Ok(Json(serde_json::json!({ "joined": true, "channelId": id })))
}

/// Make an account a member of a room it may open, or say why not.
pub(super) async fn join_room(state: &Arc<AppState>, user_id: i64, is_bot: bool, id: &str) -> Result<()> {
    if crate::channel_access::is_dm_of_others(user_id, id) {
        return Err(AppError::Forbidden("Conversation membership required".into()));
    }
    let channel = match state.wdb.get_channel(id).await
        .map_err(|e| AppError::Internal(format!("wdb get_channel: {e}")))? {
        Some(channel) => channel,
        None if id.starts_with("dm-") => return Err(AppError::Forbidden("Conversation membership required".into())),
        None => return Err(AppError::NotFound(format!("Channel {id} not found"))),
    };
    let already_member = crate::channel_access::is_member(state, user_id, id).await?;
    // Before the answers below, which tell a Project from another room.
    if crate::channel_access::closed_to_ai_account(state, user_id, &channel).await {
        return Err(if already_member { crate::channel_access::human_space_refusal() } else { AppError::NotFound(format!("Channel {id} not found")) });
    }
    if crate::channel_access::room_is_secret(state, user_id, &channel).await? {
        return Err(AppError::NotFound(format!("Channel {id} not found")));
    }
    let blacklist = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if blacklist.is_channel_banned(id, user_id).await.is_some() {
        return Err(AppError::Forbidden("Banned from this channel".into()));
    }
    if crate::channel_access::is_conversation(channel.channel_kind) {
        return if already_member && !crate::channel_access::dm_deleted_by(state, user_id, &channel)? { Ok(()) }
            else { Err(AppError::Forbidden("Conversation membership required".into())) };
    }
    // Bots never join by themselves: the owner grants each channel through
    // /api/bot/channel-access (or /api/bot/project-access for Projects). A bot
    // token reaches only channels someone chose for it, so text a bot reads in
    // one channel cannot steer it into joining and posting in another.
    if is_bot && !already_member {
        return Err(AppError::Forbidden(if matches!(channel.channel_kind, wabidb::domain::ChannelKind::Planning | wabidb::domain::ChannelKind::Lore) {
            "The server owner must grant this bot project access".into()
        } else {
            "The server owner must grant this bot access to this channel".into()
        }));
    }
    if !crate::channel_access::channel_role_allows(state, user_id, id).await? {
        return Err(AppError::Forbidden("Channel requires a role you have not chosen or been assigned".into()));
    }
    if already_member { return Ok(()); }
    let user_role = state.get_user_highest_role(user_id).await;
    let role_priority = |r: &str| match r.to_lowercase().as_str() {
        "owner" => 3, "admin" => 2, "moderator" => 1, "member" => 1, _ => 0,
    };
    let channel_raw = state.wdb.get_channel_raw(id).await?;
    let min_role = channel_raw.as_ref().and_then(|ch| ch.get("min_role").and_then(|v| v.as_str()));
    if let Some(min_role_str) = min_role {
        if role_priority(&user_role) < role_priority(min_role_str) {
            return Err(AppError::Unauthorized(format!("channel requires {min_role_str} role")));
        }
    }
    state.wdb.add_channel_member(id, user_id as u64, wabidb::domain::MemberRole::Member).await
        .map_err(|e| AppError::Internal(format!("wdb add_channel_member: {e}")))?;
    crate::socketio::announce_new_shared_members(state, id, user_id);
    Ok(())
}

async fn list_channel_reactions(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<Vec<serde_json::Value>>> {
    let channel = crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    let cutoff = crate::channel_access::history_cutoff(&state, &auth, &channel).await?;
    let messages = state.wdb.latest_messages(&channel_id, 100, |message| {
        (!crate::ai_spaces::is_hidden(cutoff, message.created_at_micros)).then_some(message.message_id)
    }).await?;
    let mut all_reactions = Vec::new();
    for message_id in messages.iter().flatten() {
        for r in state.wdb.list_reactions(message_id).await? { all_reactions.push(serde_json::json!(r)); }
    }
    Ok(Json(all_reactions))
}

#[cfg(test)]
mod tests {
    #[test]
    fn create_channel_request_accepts_parent_id_in_any_wire_spelling() {
        let both = r#"{"name":"general","channel_type":"text","force_spoiler":false,"asset_storage":false,"parent_id":"ch_cat1","parentId":"ch_cat1"}"#;
        let snake = r#"{"name":"general","channel_type":"text","parent_id":"ch_cat1"}"#;
        let camel = r#"{"name":"general","channel_type":"text","parentId":"ch_cat1"}"#;
        let absent = r#"{"name":"general"}"#;
        let both: super::CreateChannelRequest = serde_json::from_str(both).expect("both spellings must parse");
        assert_eq!(both.parent_id(), Some("ch_cat1"));
        let snake: super::CreateChannelRequest = serde_json::from_str(snake).expect("snake_case must parse");
        assert_eq!(snake.parent_id(), Some("ch_cat1"));
        let camel: super::CreateChannelRequest = serde_json::from_str(camel).expect("camelCase must parse");
        assert_eq!(camel.parent_id(), Some("ch_cat1"));
        let absent: super::CreateChannelRequest = serde_json::from_str(absent).expect("absent parent must parse");
        assert_eq!(absent.parent_id(), None);
    }
}
