//! POST /api/bot/member-ai/channel-access {botUserId, channelId, allow}: a keeper
//! lets their AI into a community room they are in, and takes it out.
//!
//! No password: the AI reads only what its keeper reads already
//! (`member_ai::require_keeper_here`). The owner can stop new placements with
//! `member_ai_placement` in the settings; taking out works all the same. A room ban
//! of the AI keeps it out; without one its keeper can let it in again after staff
//! took it out.
//!
//! GET /api/bot/member-ai/rooms?botUserId=: the community rooms in the keeper's own room
//! list, whether the AI is there, and why it cannot be let in, asked with the same
//! function as letting it in.

use std::sync::Arc;

use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::{
    domain::{Channel, MemberRole},
    engine::wabi_store::WabiStore,
};

use super::{
    bots::{refuse_human_space, take_out},
    member_ai::{not_yours, require_member, unreadable},
};
use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Place {
    bot_user_id: u64,
    channel_id: String,
    allow: bool,
}

pub(super) async fn channel_access(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<Place>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let (actor, bot, allow) = (auth.user_id, input.bot_user_id, input.allow);
    let room = input.channel_id.clone();
    // As the owner's route: no write of the AI is between its check and its commit.
    let membership = state.membership_gate.clone().write_owned().await;
    let changed = state.keeper_bot_operation(auth, None, move |state| async move {
        let _membership = membership;
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.refresh();
        let ai = state.member_ais.of(bot).map_err(|_| unreadable())?.filter(|ai| ai.keeper as i64 == actor).ok_or_else(not_yours)?;
        if !allow {
            // An id shaped like a private chat gets one answer, whether there is one or not.
            refuse_private_chat(&state, &input.channel_id).await?;
            return take_out(&state, bot, &input.channel_id).await;
        }
        if ai.retired {
            return Err(AppError::Conflict("This AI was retired by the server owner".into()));
        }
        require_placeable(&state, actor, bot, &input.channel_id).await?;
        if channel_access::is_member(&state, bot as i64, &input.channel_id).await? {
            return Ok(false);
        }
        state.wdb.add_channel_member(&input.channel_id, bot, MemberRole::Member).await?;
        crate::socketio::announce_new_shared_members(&state, &input.channel_id, bot as i64);
        Ok(true)
    }).await?;
    if changed {
        let event = if allow { "channel_granted" } else { "channel_revoked" };
        state.bot_policy.record(AuditEvent::new(bot, event).channel(&room).actor(actor)).await;
    }
    Ok(Json(json!({ "botUserId": bot, "channelId": room, "allowed": allow })))
}

async fn refuse_private_chat(state: &AppState, room: &str) -> Result<()> {
    if channel_access::is_private_chat_id(state, room).await? {
        return Err(AppError::BadRequest("Bring your AI into a private chat from the chat itself".into()));
    }
    Ok(())
}

/// Every reason why this AI may not be let into the room.
async fn require_placeable(state: &AppState, keeper: i64, bot: u64, room: &str) -> Result<()> {
    if !state.member_ai_placement_allowed().await {
        return Err(AppError::Forbidden("The server owner has turned off that members let their AI into rooms".into()));
    }
    refuse_private_chat(state, room).await?;
    let Some(channel) = state.wdb.get_channel(room).await? else {
        return Err(AppError::NotFound("Channel not found".into()));
    };
    let rules = channel_access::require_community_rules(state, keeper).await;
    if let Some((_, why)) = room_refusal(state, keeper, bot, room, &rules).await? {
        return Err(why);
    }
    // The list does not offer these: a folder holds nothing, and the Welcome room is a board.
    if !crate::ai_spaces::can_be_marked(channel.channel_kind) {
        return Err(AppError::Forbidden("Members do not let their AI into a folder or the Welcome room".into()));
    }
    Ok(())
}

/// Why this AI may not be let into this community room, as a word for the page and
/// as the refusal. What concerns the keeper is asked first, so that the rest says
/// nothing about a room closed to them. `rules`: whether the keeper has accepted the rules,
/// the same for every community room and asked once, because it reads a file.
async fn room_refusal(state: &AppState, keeper: i64, bot: u64, room: &str, rules: &Result<()>) -> Result<Option<(&'static str, AppError)>> {
    let no = |code, why: &str| Ok(Some((code, AppError::Forbidden(why.into()))));
    // `None`: it has passed. A failure of the server is no reason to show.
    let told = |code, checked: Result<()>| match checked {
        Ok(()) => Ok(None),
        Err(why @ (AppError::Forbidden(_) | AppError::Restricted { .. } | AppError::NotFound(_) | AppError::BadRequest(_) | AppError::Conflict(_))) => Ok(Some((code, why))),
        Err(error) => Err(error),
    };
    let is_in = channel_access::is_member(state, keeper, room).await?;
    let participation = async {
        let channel = channel_access::require_participation_but_rules(state, keeper, room).await?;
        match rules {
            Ok(()) => Ok(channel),
            Err(AppError::Forbidden(why)) => Err(AppError::Forbidden(why.clone())),
            Err(error) => Err(AppError::Internal(error.to_string())),
        }
    };
    let channel: Channel = match participation.await {
        Ok(channel) => channel,
        Err(why) => return told(if is_in { "no_writing" } else { "not_joined" }, Err(why)),
    };
    // Staff see a room without being in it.
    if !is_in {
        return no("not_joined", "Join this room before you let your AI in");
    }
    let space = if crate::ai_spaces::load(&state.config.data_dir).is_err() { "marks_unreadable" } else { "human_space" };
    if let Some(refused) = told(space, refuse_human_space(state, &channel).await)? {
        return Ok(Some(refused));
    }
    let bans = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if bans.is_channel_banned(room, bot as i64).await.is_some() || !channel_access::channel_role_allows(state, bot as i64, room).await? {
        return no("ai_barred", "Your AI cannot open this room");
    }
    Ok(None)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Which {
    bot_user_id: u64,
}

pub(super) async fn rooms(State(state): State<Arc<AppState>>, auth: AuthUser, Query(which): Query<Which>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    // Look at the file before any lock.
    state.member_ais.refresh();
    let _membership = state.membership_gate.read().await;
    let _credential = auth.admit_current(&state).await?;
    let (keeper, bot) = (auth.user_id, which.bot_user_id);
    state.member_ais.of(bot).map_err(|_| unreadable())?.filter(|ai| ai.keeper as i64 == keeper && !ai.retired).ok_or_else(not_yours)?;
    let rules = channel_access::require_community_rules(&state, keeper).await;
    let mut rooms = Vec::new();
    // Their own room list: a room they may not know of is not named.
    for channel in channel_access::discoverable_channels(&state, keeper).await? {
        // Private chats are the business of the people in them.
        if channel_access::is_conversation(channel.channel_kind) {
            continue;
        }
        let id = &channel.channel_id;
        let here = channel_access::is_member(&state, bot as i64, id).await?;
        // The owner can have put it into a room that is not offered here.
        if !here && !crate::ai_spaces::can_be_marked(channel.channel_kind) {
            continue;
        }
        rooms.push(json!({
            "channelId": id,
            "name": channel.name,
            "kind": super::channels::channel_kind_to_type(channel.channel_kind, channel.asset_storage),
            "here": here,
            "why": room_refusal(&state, keeper, bot, id, &rules).await?.map(|(code, _)| code),
        }));
    }
    Ok(Json(json!({ "botUserId": bot, "membersMayPlace": state.member_ai_placement_allowed().await, "rooms": rooms })))
}
