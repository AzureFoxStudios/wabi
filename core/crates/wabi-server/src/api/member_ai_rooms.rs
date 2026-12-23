//! POST /api/bot/member-ai/channel-access {botUserId, channelId, allow}: a keeper
//! lets their AI into a community room they are in, and takes it out.
//!
//! No password: the AI reads only what its keeper reads already
//! (`member_ai::require_keeper_here`). The owner can stop new placements with
//! `member_ai_placement` in the settings; taking out works all the same. A room ban
//! of the AI keeps it out; without one its keeper can let it in again after staff
//! took it out.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::{domain::MemberRole, engine::wabi_store::WabiStore};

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

/// Every reason why this AI may not be let into the room. What concerns the keeper
/// is asked first, so that the rest says nothing about a room closed to them.
async fn require_placeable(state: &AppState, keeper: i64, bot: u64, room: &str) -> Result<()> {
    let no = |why: &str| Err(AppError::Forbidden(why.into()));
    if !state.member_ai_placement_allowed().await {
        return no("The server owner has turned off that members let their AI into rooms");
    }
    refuse_private_chat(state, room).await?;
    let channel = channel_access::require_participation(state, keeper, room).await?;
    if channel_access::reached_only_by_staff_bypass(state, keeper, &channel).await? {
        return no("Join this room before you let your AI in");
    }
    refuse_human_space(state, &channel).await?;
    let bans = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    if bans.is_channel_banned(room, bot as i64).await.is_some() || !channel_access::channel_role_allows(state, bot as i64, room).await? {
        return no("Your AI cannot open this room");
    }
    Ok(())
}
