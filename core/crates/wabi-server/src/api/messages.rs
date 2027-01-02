//! Message routes
//!
//! GET /api/messages/{channel_id}  — WDB history (session cache merge skipped for v1):
//!                                  the latest hundred, or with `?after=` the ones after a message
//! POST /api/messages              — synchronous WDB write (WDB is in-process, no async fire needed),
//!                                  then delivered like a message from the live connection

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use crate::auth_extractor::AuthUser;
use crate::error::{AppError, Result};
use crate::{adapter::PAGE_BYTES, state::AppState};
use wabidb::{engine::wabi_store::WabiStore, projections::messages::MessagePageCursor};

/// Detect every `steam://run/<appid>` deep link in a message's text.
pub fn find_steam_join_appids(content: &str) -> Vec<u32> {
    let Ok(re) = regex::Regex::new(r"steam://run/(\d+)") else { return Vec::new(); };
    let mut appids = Vec::new();
    for caps in re.captures_iter(content) {
        if let Some(m) = caps.get(1) {
            if let Ok(appid) = m.as_str().parse::<u32>() {
                if !appids.contains(&appid) { appids.push(appid); }
            }
        }
    }
    appids
}

async fn emit_steam_join_events(
    state: &AppState, channel_id: &str, message_id: &str, username: &str, user_id: u64, content: &str,
) {
    let appids = find_steam_join_appids(content);
    if appids.is_empty() { return; }
    if let Some(io) = state.socket_io() {
        for appid in appids {
            let payload = json!({
                "appid": appid, "messageId": message_id, "channelId": channel_id,
                "username": username, "userId": format!("user-{}", user_id),
            });
            let ch = channel_id.to_string();
            let io = io.clone();
            tokio::spawn(async move { let _ = io.to(ch).emit("steam_join", &payload).await; });
        }
    }
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .route("/{channel_id}", axum::routing::get(get_messages))
        .route("/", axum::routing::post(send_message))
        .with_state(state)
}

#[derive(Debug, Serialize)]
pub(super) struct MessageListResponse {
    messages: Vec<MessageResponse>, has_more: bool,
    /// See `message_repeats::announce`.
    knows_repeats: &'static str,
}

#[derive(Debug, Serialize)]
struct MessageResponse {
    id: String,
    channel_id: String,
    user_id: String,
    /// An AI account wrote it.
    author_is_bot: bool,
    username: String,
    content: String,
    message_type: String,
    created_at: i64,
    edited_at: Option<i64>,
    #[serde(default)]
    is_spoiler: bool,
    #[serde(default)]
    encrypted: bool,
    #[serde(default)]
    files: Vec<serde_json::Value>,
    #[serde(default)]
    is_pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gif_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    emoji_url: Option<String>,
    /// Only for a bot: the poll in this message with its votes counted. The page reads both itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    poll: Option<serde_json::Value>,
}

fn message_to_response(m: wabidb::domain::Message, username: String, author_is_bot: bool) -> MessageResponse {
    let encrypted = crate::api::e2ee::is_ciphertext(&m.content);
    let files = crate::message_content::file_views(&m);
    let message_type = crate::message_content::message_type(&m).to_string();
    MessageResponse {
        id: m.message_id,
        channel_id: m.channel_id,
        user_id: m.author_user_id.to_string(),
        author_is_bot,
        username: if username.is_empty() { m.author_device_id } else { username },
        content: m.content,
        message_type,
        created_at: m.created_at_micros / 1000,
        edited_at: m.edited_at_micros.map(|e| e / 1000),
        is_spoiler: m.is_spoiler,
        encrypted,
        files,
        is_pinned: m.extras.is_pinned,
        reply_to: m.extras.reply_to,
        gif_url: m.extras.gif_url,
        emoji_url: m.extras.emoji_url,
        poll: None,
    }
}

#[derive(Debug, Default, Deserialize)]
pub(super) struct HistoryQuery {
    /// Only what was written after this message, oldest first.
    pub(super) after: Option<String>,
    /// 1 to 100; without it 100.
    pub(super) limit: Option<u64>,
}

/// The answer for every message that cannot be read on from: unknown, of another
/// room, or hidden from this caller. One removed from this room still marks a
/// place in it, so that a reader does not lose its own.
const NO_SUCH_MESSAGE: &str = "There is no such message in this room to read on from";

pub(super) async fn get_messages(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<MessageListResponse>> {
    let limit = query.limit.unwrap_or(100);
    if !(1..=100).contains(&limit) {
        return Err(AppError::BadRequest("limit must be from 1 to 100".into()));
    }
    let _membership = state.membership_gate.read().await;
    let authorization = auth.admit_current(&state).await?;
    let channel = crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    // An AI account does not see chat from before the room last opened to it,
    // nor a person what was in a DM before they deleted it.
    let cutoff = crate::channel_access::history_cutoff(&state, &auth, &channel).await?;
    let (mut wdb_messages, mut has_more) = match query.after.as_deref() {
        None => state.wdb.list_messages_within(&channel_id, MessagePageCursor::Latest, limit as usize, PAGE_BYTES).await?,
        Some(after) => {
            let no_such = || AppError::NotFound(NO_SUCH_MESSAGE.into());
            let known = state.wdb.get_message_typed(after).await?;
            if !known.is_some_and(|known| known.channel_id == channel_id && !crate::ai_spaces::is_hidden(cutoff, known.created_at_micros)) {
                return Err(no_such());
            }
            state.wdb.list_messages_within(&channel_id, MessagePageCursor::After(after), limit as usize, PAGE_BYTES).await.map_err(|error| match error {
                wabidb::error::WabiError::Validation { .. } => no_such(),
                error => AppError::Wdb(error),
            })?
        }
    };
    let found = wdb_messages.len();
    wdb_messages.retain(|message| !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros));
    // What is hidden is older than everything else, so nothing more comes before it.
    has_more &= query.after.is_some() || wdb_messages.len() == found;
    let mut name_by_id: std::collections::HashMap<u64, String> = std::collections::HashMap::new();
    let distinct_ids: Vec<u64> = {
        let seen: std::collections::HashSet<u64> =
            wdb_messages.iter().map(|m| m.author_user_id).collect();
        seen.into_iter().collect()
    };
    for id in distinct_ids {
        if let Ok(Some(u)) = state.wdb.get_user(id).await {
            name_by_id.insert(id, u.username);
        }
    }
    let hidden_quotes = crate::message_content::hidden_quotes(
        &state, crate::channel_access::dm_history_cutoff(&state, auth.user_id, &channel)?, &channel_id, wdb_messages.iter().filter_map(|m| m.extras.reply_to.as_deref()),
    ).await?;
    let mut messages = Vec::with_capacity(wdb_messages.len());
    for m in wdb_messages {
        let username = name_by_id.get(&m.author_user_id).cloned().unwrap_or_default();
        let author_is_bot = authorization.is_bot_user(&state, m.author_user_id).await;
        let mut view = message_to_response(m, username, author_is_bot);
        if view.reply_to.as_deref().is_some_and(|id| hidden_quotes.contains(id)) {
            view.reply_to = None;
        }
        if auth.is_bot {
            view.poll = super::ai_polls::with_votes(&state, &view.id, &view.content).await;
        }
        messages.push(view);
    }
    Ok(Json(MessageListResponse { messages, has_more, knows_repeats: crate::message_repeats::this_run() }))
}

#[derive(Debug, Deserialize)]
struct SendMessageRequest {
    channel_id: String,
    content: String,
    message_type: Option<String>,
    #[serde(default)]
    is_spoiler: bool,
    /// The app's own name for this message. Sent again with the same one, it is not posted twice.
    client_message_id: Option<String>,
}

async fn send_message(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Json(mut req): Json<SendMessageRequest>,
) -> Result<Json<MessageResponse>> {
    req.content = crate::upload_uses::plain_upload_text(&req.content);
    // Bots post only through /api/bot/send-message, where the trigger rule
    // and the bot audit log apply. Accepting a bot token here would bypass both.
    if auth.is_bot {
        return Err(AppError::Forbidden(
            "Bots post through /api/bot/send-message".into(),
        ));
    }
    let refusal = crate::message_content::text_refusal;
    if let Some((code, message)) = refusal(&req.content).or_else(|| refusal(req.message_type.as_deref()?)) {
        return Err(AppError::TooMuch { status: StatusCode::BAD_REQUEST, code, message });
    }
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    admission.run(&operation_state, async move {
        // Channel policy changes use this same boundary when evicting live rooms.
        let retention_guard = state.retention_policy_lock.read().await;
        let carries: Vec<String> = crate::message_content::covered(req.is_spoiler).into_iter().collect();
        let sent = crate::message_repeats::Sent {
            user_id: auth.user_id, channel_id: &req.channel_id, client_message_id: req.client_message_id.as_deref(), text: &req.content, carries: &carries,
        };
        let turn = sent.turn(&state).await;
        // Here already: the first answer once more, and nothing else happens. As in `on_message`.
        if let Some(known) = sent.known(&state).await? {
            let encrypted = crate::api::e2ee::is_ciphertext(&req.content);
            return Ok(Json(MessageResponse {
                id: known.message_id, channel_id: req.channel_id, user_id: auth.user_id.to_string(), author_is_bot: false,
                username: auth.username, content: req.content, message_type: req.message_type.unwrap_or_else(|| "text".into()),
                created_at: known.timestamp, edited_at: None, is_spoiler: req.is_spoiler, encrypted, files: vec![],
                is_pinned: false, reply_to: None, gif_url: None, emoji_url: None, poll: None,
            }));
        }
        let channel = crate::channel_access::require_access(&state, auth.user_id, &req.channel_id).await?;
        match state.wdb.require_local_room_owner(&req.channel_id, "send_message") {
            Ok(()) => {}
            Err(wabidb::error::WabiError::Validation { .. }) => {
                return Err(AppError::Conflict(
                    "This room is assigned to another node and cannot accept a write here".into(),
                ));
            }
            Err(error) => return Err(AppError::Wdb(error)),
        }
        let blacklist = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
        // Timeout and mute hold here as on the Socket.IO path, and fail closed when unreadable.
        crate::channel_access::require_unrestricted(&state, auth.user_id, &req.channel_id).await?;
        // Answer 14: only moderators and above post in Announcement channels.
        crate::channel_access::require_announcement_poster(&state, auth.user_id, channel.channel_kind).await?;

        // Serialize policy changes with the message commit so a pending room
        // cannot write plaintext after a participant enables encryption.
        // This check happens BEFORE every server content feature. In an E2EE room,
        // plaintext is rejected and the server sees only a versioned ciphertext
        // envelope. Membership/device changes fail closed until clients rekey.
        let e2ee = crate::api::e2ee::validate_outbound_message(
            &state, &req.channel_id, auth.user_id, &req.content,
        ).await.map_err(AppError::Forbidden)?;

        let channel_kind = state.wdb.get_channel_kind(&req.channel_id).await;
        let is_private_conversation = matches!(channel_kind.as_deref(), Some("dm" | "group"));
        let mut safety_flag = None;
        if !is_private_conversation && !state.is_owner(auth.user_id).await {
            let needs_ack = crate::api::server_center::rules_required_for_post(&state, auth.user_id).await
                .map_err(|error| AppError::Internal(format!("Server rules could not be checked; message refused: {error}")))?;
            if needs_ack { return Err(AppError::Forbidden("Read and acknowledge this server's current rules before posting".into())); }
        }
        use crate::api::server_center::SafetyTreatment;
        let treatment = crate::api::server_center::safety_treatment(&state, auth.user_id, true).await;
        if !e2ee && treatment != SafetyTreatment::Skip {
            if let Some(rule) = crate::api::server_center::evaluate_safety_rules(
                &state, &req.content, is_private_conversation,
            ).await.map_err(|error| AppError::Internal(format!("Safety policy is unreadable; message refused: {error}")))? {
                let reason = rule.reason.clone().unwrap_or_else(|| format!("Safety rule: {}", rule.name));
                match &rule.action {
                    crate::api::server_center::SafetyAction::Flag => {
                        safety_flag = Some(rule.clone());
                    }
                    crate::api::server_center::SafetyAction::Delete => return Err(AppError::Forbidden(format!("Message blocked by server safety rule: {}", rule.name))),
                    crate::api::server_center::SafetyAction::Warn => return Err(AppError::Forbidden(reason)),
                    crate::api::server_center::SafetyAction::Timeout | crate::api::server_center::SafetyAction::Ban
                        if treatment == SafetyTreatment::BlockOnly =>
                    {
                        return Err(AppError::Forbidden(format!("Message blocked by server safety rule: {}", rule.name)));
                    }
                    crate::api::server_center::SafetyAction::Timeout => {
                        let minutes = crate::api::server_center::safety_timeout_minutes(&rule);
                        let expires_at = chrono::Utc::now().timestamp() as u64 + minutes * 60;
                        blacklist.restrict_channel_by_rule(&req.channel_id, auth.user_id, &reason, Some(expires_at)).await
                            .map_err(|error| AppError::Internal(format!("safety timeout could not be saved: {error}")))?;
                        // On their own: this runs under the retention lock.
                        if !is_private_conversation { crate::socketio::spawn_timed_out_removal(&state, auth.user_id); }
                        return Err(AppError::Forbidden(format!("Timed out for {minutes} minute(s): {reason}")));
                    }
                    crate::api::server_center::SafetyAction::Ban => {
                        blacklist.restrict_channel_by_rule(&req.channel_id, auth.user_id, &reason, None).await
                            .map_err(|error| AppError::Internal(format!("safety ban could not be saved: {error}")))?;
                        crate::api::livekit_removal::channel_banned(&state, auth.user_id, &req.channel_id);
                        crate::socketio::spawn_channel_eviction(&state, &req.channel_id, auth.user_id);
                        return Err(AppError::Forbidden(format!("Banned from this channel: {reason}")));
                    }
                }
            }
        }

        // Recheck admission after waiting, and keep it through write and publication.
        let _turn = crate::channel_access::message_turn(&state, &req.channel_id).await;
        crate::channel_access::require_access(&state, auth.user_id, &req.channel_id).await?;
        crate::channel_access::require_unrestricted(&state, auth.user_id, &req.channel_id).await?;
        crate::writing_limits::admit_message(&state, auth.user_id, req.content.len()).await?;
        let sender_id = auth.user_id as u64;
        let sender_username = auth.username;
        let message_type = if e2ee { "text".to_string() } else { req.message_type.unwrap_or_else(|| "text".into()) };
        // A retention epoch must not be inserted between selecting Live/durable
        // mode and assigning the durable message its database timestamp.
        let mut created_at_micros = state.wdb.now_in(&req.channel_id);
        let is_live = state.channel_auto_delete_label.read().await.get(&req.channel_id).map(|s| s == "live").unwrap_or(false);
        let channel_force_spoiler = state.wdb.get_channel(&req.channel_id).await.ok().flatten().map(|c| c.force_spoiler).unwrap_or(false);
        let is_spoiler = if e2ee { false } else { req.is_spoiler || channel_force_spoiler };

        let message_id = if is_live {
            sent.message_id(true)
        } else {
            let (message_id, stored_at) = state.wdb.send_message_with_extras(&req.channel_id, sender_id, &req.content, is_spoiler, &[], Default::default(), sent.message_id(false)).await?;
            created_at_micros = stored_at;
            message_id
        };

        // As the apps get it over the live connection (`on_message`).
        let stable_id = format!("user-{sender_id}");
        let view = json!({
            "id": &message_id, "user": &sender_username, "userId": &stable_id, "senderStableId": &stable_id,
            "color": "#98D8C8", "text": &req.content, "timestamp": created_at_micros / 1000, "bornAt": created_at_micros / 1000,
            "type": &message_type, "isSpoiler": is_spoiler, "encrypted": e2ee, "files": [],
        });
        if is_live {
            let cap = state.live_channel_cap.read().await.get(&req.channel_id).copied().unwrap_or(1000);
            let _names_upload = state.wdb.upload_writes.begin("live_message", req.content.as_bytes()).await;
            let mut session = state.session_messages.write().await;
            let msgs = session.entry(req.channel_id.clone()).or_default();
            state.live_sent.make_room(msgs, cap as usize);
            msgs.push(view.clone());
            state.live_sent.remember(&message_id, created_at_micros / 1000);
            state.latest_bytes.added(&mut session, &req.channel_id, crate::event_budget::Weight::bytes(&view));
        }
        drop(turn);
        drop(retention_guard);

        if let Some(rule) = safety_flag {
            crate::api::server_center::record_safety_flag(&state, &req.channel_id, &message_id, auth.user_id, &sender_username, &rule)
                .await.map_err(|error| AppError::Internal(format!("Message {message_id} was saved, but its safety flag could not be recorded: {error}")))?;
        }

        // E2EE means no server-side content fan-out. Webhooks, Steam detection,
        // previews and classifiers cannot receive plaintext that the server never had.
        if !e2ee {
            crate::bot_delivery::deliver_unless_human_space(
                &state, req.channel_id.clone(), crate::bot_delivery::MessageCreatedPayload {
                    channel_id: req.channel_id.clone(), message_id: message_id.clone(), content: req.content.clone(),
                    author: sender_username.clone(), timestamp: created_at_micros / 1000,
                },
            ).await;
            emit_steam_join_events(&state, &req.channel_id, &message_id, &sender_username, sender_id, &req.content).await;
        }
        if let Some(io) = state.socket_io() {
            let is_dm = channel_kind.as_deref() == Some("dm");
            crate::socketio::deliver_message(&state, &io, &blacklist, &req.channel_id, is_dm, auth.user_id, &sender_username, view).await;
        }
        if !e2ee {
            crate::bot_inbox::heard_later(&state, &req.channel_id, &message_id);
        }

        Ok(Json(MessageResponse {
            id: message_id,
            channel_id: req.channel_id,
            user_id: sender_id.to_string(),
            author_is_bot: false,
            username: sender_username,
            content: req.content,
            message_type,
            created_at: created_at_micros / 1000,
            edited_at: None,
            is_spoiler,
            encrypted: e2ee,
            files: vec![],
            is_pinned: false,
            reply_to: None,
            gif_url: None,
            emoji_url: None,
            poll: None,
        }))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_multiple_unique_steam_run_links() {
        assert_eq!(find_steam_join_appids("a: steam://run/1086940 b: steam://run/553850 a: steam://run/1086940"), vec![1086940, 553850]);
    }

    #[test]
    fn ignores_non_steam_urls() {
        assert!(find_steam_join_appids("https://store.steampowered.com/app/1086940").is_empty());
        assert!(find_steam_join_appids("steam://joinlobby/1086940/abc/123").is_empty());
        assert!(find_steam_join_appids("no links here").is_empty());
    }
}
