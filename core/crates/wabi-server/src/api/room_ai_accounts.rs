//! The AI accounts of a room, and what each room is for AI accounts. Read only.
//!
//! - GET /api/channels/{id}/ai-accounts   anyone who can open the room
//! - GET /api/channels/ai-states          every community room the caller can open
//!
//! Whose AI an account is comes from `crate::member_ai` alone. Who pays for one of
//! the owner's AIs is said nowhere here.

use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::{json, Value};
use wabidb::{domain::Channel, engine::wabi_store::WabiStore};

use crate::{
    ai_spaces::{self, SpaceMode},
    auth_extractor::AuthUser,
    channel_access::{is_conversation, require_access},
    error::{AppError, Result},
    member_ai::{self, Unknown},
    state::AppState,
};

/// What a room is for AI accounts, and what says so: its own mark, the voice room
/// it sits in, or the server-wide choice. A voice room that the viewer is not shown is
/// not given away: the room then looks as if it had the mark itself.
async fn space(state: &AppState, viewer: i64, channel: &Channel) -> (&'static str, Option<&'static str>) {
    if is_conversation(channel.channel_kind) {
        return ("private_chat", None);
    }
    if !ai_spaces::can_be_marked(channel.channel_kind) {
        return ("never_marked", None);
    }
    let Ok(spaces) = ai_spaces::load(&state.config.data_dir) else { return ("unreadable", None) };
    // A room whose voice rooms cannot be followed is closed to AI accounts.
    let Ok(parents) = ai_spaces::voice_parents(state, channel).await else {
        return ("human_space", Some(from_above(state, viewer, channel).await));
    };
    let source = if spaces.own_mode(&channel.channel_id).is_some() {
        "room"
    } else if spaces.followed(&parents).1 {
        from_above(state, viewer, channel).await
    } else {
        "server"
    };
    (match spaces.effective(&channel.channel_id, &parents).mode {
        SpaceMode::Ai => "ai_space",
        SpaceMode::Human => "human_space",
    }, Some(source))
}

async fn from_above(state: &AppState, viewer: i64, channel: &Channel) -> &'static str {
    if crate::channel_access::parent_is_hidden(state, viewer, channel).await { "room" } else { "voice_room" }
}

pub(super) async fn accounts(State(state): State<Arc<AppState>>, auth: AuthUser, Path(id): Path<String>) -> Result<Json<Value>> {
    // Look at the file before any lock.
    state.member_ais.refresh();
    let _membership = state.membership_gate.read().await;
    let _credential = auth.admit_current(&state).await?;
    let channel = require_access(&state, auth.user_id, &id).await?;
    let (space, source) = space(&state, auth.user_id, &channel).await;
    let blocked = matches!(space, "human_space" | "unreadable");
    // A guest knows only the people it shares a room with, and the keeper may be
    // elsewhere. An AI repeats what it reads. Both learn "a member's AI", no more.
    let names_keepers = !auth.is_bot && !crate::guest_visibility::is_guest_viewer(&state, auth.user_id, auth.is_guest).await;
    let staff = names_keepers && space != "private_chat" && super::server_center::is_staff(&state, auth.user_id).await;
    let failed = |error| AppError::Internal(format!("room members: {error}"));
    let mut accounts = Vec::new();
    for member in state.wdb.list_channel_members(&id).await.map_err(failed)? {
        if !state.bot_registry.is_bot(member.user_id).await {
            continue;
        }
        let Some(user) = state.wdb.get_user(member.user_id).await?.filter(|user| user.is_active) else { continue };
        let whose = state.member_ais.of(user.user_id);
        let kind = match whose {
            Ok(Some(_)) => "member_ai",
            // A small program of the owner's, or an address that posts. The page says "bot" and no more.
            Ok(None) if state.bot_commands.is_program(user.user_id) || state.bot_addresses.is_address(user.user_id) => "bot",
            Ok(None) => "server_ai",
            Err(Unknown) => "unknown",
        };
        let mut row = json!({ "id": user.user_id, "name": user.username, "kind": kind, "blocked": blocked });
        if let (Ok(Some(ai)), true) = (whose, names_keepers) {
            // A keeper who is gone has no name to show.
            if let Some(keeper) = state.wdb.get_user(ai.keeper).await?.filter(|keeper| keeper.is_active) {
                row["keeperId"] = json!(keeper.user_id);
                row["keeperName"] = json!(keeper.username);
            }
        }
        if staff {
            // What `remove-from-room` would answer this person now.
            row["canRemove"] = json!(member_ai::staff_refusal_or_peer(&state, auth.user_id, user.user_id as i64, Some(crate::state::PeerAction::RemoveAiFromRoom)).await.is_none());
        }
        accounts.push(row);
    }
    accounts.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(Json(json!({ "channelId": id, "state": space, "source": source, "accounts": accounts })))
}

pub(super) async fn states(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    state.member_ais.refresh();
    let _membership = state.membership_gate.read().await;
    let _credential = auth.admit_current(&state).await?;
    let mut rooms = Vec::new();
    for channel in state.wdb.list_channels(None).await? {
        if !ai_spaces::can_be_marked(channel.channel_kind) {
            continue;
        }
        match require_access(&state, auth.user_id, &channel.channel_id).await {
            Ok(_) => {}
            Err(AppError::Forbidden(_) | AppError::NotFound(_)) => continue,
            Err(error) => return Err(error),
        }
        let (space, source) = space(&state, auth.user_id, &channel).await;
        rooms.push(json!({ "channelId": channel.channel_id, "state": space, "source": source }));
    }
    Ok(Json(json!({ "rooms": rooms })))
}
