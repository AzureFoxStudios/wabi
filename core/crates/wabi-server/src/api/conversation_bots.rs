//! May bots work in this DM or group? (owner's answer to question 26:
//! "Toggle".)
//!
//! Off unless a person in the chat switched it on. While it is off a bot there
//! still reads and answers when it is called, but does not create, change or
//! remove shared notes, whiteboards, albums, forum posts, wiki pages, gallery
//! works or incidents, uploads no file and takes no part in a call. Community
//! rooms are not asked: there the owner decides which bots are in.
//!
//! `<data_dir>/conversation_bot_workspace.json`. Missing: off everywhere.
//! Unreadable: no bot writes, and people are not affected.

use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{collections::BTreeMap, sync::Arc};
use wabidb::{domain::Channel, engine::wabi_store::WabiStore};

use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    channel_access,
    error::{AppError, Result},
    sidecar_store::{SidecarError, SidecarStore},
    state::AppState,
};

pub const FILE: &str = "conversation_bot_workspace.json";
const OFF: &str = "Bots can change notes, whiteboards and albums in this chat only when its members turn it on";
const UNKNOWN: &str = "Bot permissions could not be checked";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Switch {
    allowed: bool,
    changed_by: i64,
    changed_at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Switches {
    #[serde(default)]
    channels: BTreeMap<String, Switch>,
}

pub struct ConversationBots(SidecarStore<Switches>);

impl ConversationBots {
    pub fn open(data_dir: &str) -> Self {
        Self(SidecarStore::open(data_dir, FILE))
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool {
        self.0.is_damaged()
    }

    pub fn allowed(&self, channel_id: &str) -> std::result::Result<bool, SidecarError> {
        Ok(self.0.get()?.channels.get(channel_id).is_some_and(|switch| switch.allowed))
    }

    fn set(&self, channel_id: &str, allowed: bool, actor: i64) -> std::result::Result<(), SidecarError> {
        self.0.update(|switches| {
            switches.channels.insert(channel_id.to_owned(), Switch {
                allowed, changed_by: actor, changed_at: chrono::Utc::now().timestamp_micros(),
            });
        })
    }

    /// The chat is gone: a new one with the same id starts at off.
    pub fn forget(&self, channel_id: &str) -> std::result::Result<(), SidecarError> {
        self.0.update(|switches| {
            switches.channels.remove(channel_id);
        })
    }
}

/// Ask before a write of anything but chat into `channel`. Everyone but a bot
/// in a DM or group passes without a look at the switch. A bot's write and its
/// refusal are a line in the bot log. Call it while the caller's admission is
/// held: switching off waits for that, so no bot write lands after it. Memory
/// only; takes no lock of the bot registry.
pub async fn admit_write(state: &AppState, user_id: i64, channel: &Channel, what: &'static str) -> Result<()> {
    let Some(bot) = u64::try_from(user_id).ok().filter(|id| *id > 0) else { return Ok(()) };
    if !channel_access::is_conversation(channel.channel_kind) || !state.bot_registry.is_bot(bot).await {
        return Ok(());
    }
    admit_bot(state, bot, &channel.channel_id, what).await
}

/// The same before a call: `channel_id` is the group, or the DM of the two people
/// of a direct call, which need not exist. A bot has no sound or picture, so
/// what it does to a call is a record the others see.
pub async fn admit_call(state: &AppState, user_id: i64, channel_id: &str, what: &'static str) -> Result<()> {
    let Some(bot) = u64::try_from(user_id).ok().filter(|id| *id > 0) else { return Ok(()) };
    if !state.bot_registry.is_bot(bot).await || !channel_access::is_private_chat_id(state, channel_id).await? {
        return Ok(());
    }
    admit_bot(state, bot, channel_id, what).await
}

async fn admit_bot(state: &AppState, bot: u64, channel_id: &str, what: &'static str) -> Result<()> {
    let answer = match state.conversation_bots.allowed(channel_id) {
        Ok(true) => Ok(()),
        Ok(false) => Err(AppError::Forbidden(OFF.into())),
        Err(error) => {
            tracing::error!(%error, "bot switch of a private chat");
            Err(AppError::ServiceUnavailable(UNKNOWN.into()))
        }
    };
    // A forum post or wiki page gets its line once it is written (`bot_work_log`):
    // one of the limits can still say no.
    if answer.is_ok() && (what.starts_with("forum_") || what.starts_with("wiki_")) {
        return answer;
    }
    let event = if answer.is_ok() { "workspace_write" } else { "workspace_write_refused" };
    state.bot_policy.record(AuditEvent::new(bot, event).channel(channel_id).reason(what)).await;
    answer
}

/// `require_participation`, and for a bot also the switch.
pub async fn require_write(state: &AppState, user_id: i64, channel_id: &str, what: &'static str) -> Result<Channel> {
    let channel = channel_access::require_participation(state, user_id, channel_id).await?;
    admit_write(state, user_id, &channel, what).await?;
    Ok(channel)
}

/// The same for what adds or changes something others see: in an Announcement
/// channel only staff may (`channel_access::require_contribution`).
pub async fn require_contribution_write(
    state: &AppState,
    user_id: i64,
    caller_is_bot: bool,
    channel_id: &str,
    what: &'static str,
) -> Result<Channel> {
    let channel = channel_access::require_contribution(state, user_id, caller_is_bot, channel_id).await?;
    admit_write(state, user_id, &channel, what).await?;
    Ok(channel)
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new().route("/{channel_id}", get(read).put(change)).with_state(state)
}

fn unavailable() -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "The bot switch of this chat could not be read or saved" }))).into_response()
}

fn require_private_chat(channel: &Channel) -> Result<()> {
    if channel_access::is_conversation(channel.channel_kind) {
        Ok(())
    } else {
        Err(AppError::BadRequest("Only a DM or group has this switch".into()))
    }
}

async fn read(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Response> {
    let _membership = state.membership_gate.read().await;
    let channel = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_private_chat(&channel)?;
    Ok(match state.conversation_bots.allowed(&channel_id) {
        Ok(allowed) => Json(json!({ "allowed": allowed })).into_response(),
        Err(_) => unavailable(),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    allowed: bool,
}

async fn change(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    body: std::result::Result<Json<Change>, JsonRejection>,
) -> Result<Response> {
    if auth.is_guest || auth.is_bot || state.is_bot_user(auth.user_id.max(0) as u64).await {
        return Err(AppError::Forbidden("Only registered people in this chat can change this".into()));
    }
    let Json(body) = body.map_err(|_| AppError::BadRequest("Send only {\"allowed\": true} or {\"allowed\": false}".into()))?;
    // The writer waits for every write that was let in under the old answer.
    let _membership = state.membership_gate.write().await;
    let _credential = auth.admit_current(&state).await?;
    let channel = channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
    require_private_chat(&channel)?;
    if let Err(error) = state.conversation_bots.set(&channel_id, body.allowed, auth.user_id) {
        tracing::error!(%error, "bot switch of a private chat");
        return Ok(unavailable());
    }
    if let Some(io) = state.socket_io() {
        let mut rooms = Vec::new();
        for member in state.wdb.list_channel_members(&channel_id).await? {
            if channel_access::require_access(&state, member.user_id as i64, &channel_id).await.is_ok() {
                rooms.push(format!("user-{}", member.user_id));
            }
        }
        let _ = crate::socketio::emit_to_rooms_nonempty(
            &io, rooms, "conversation-bot-workspace-updated", &json!({ "channelId": channel_id, "allowed": body.allowed }),
        ).await;
    }
    Ok(Json(json!({ "allowed": body.allowed })).into_response())
}
