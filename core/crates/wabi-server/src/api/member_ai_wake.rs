//! POST /api/bot/member-ai/wake {botUserId, myOtherAis?, people?, otherMembersAis?}:
//! who may call a member's AI in chat (`crate::member_ai_wake`). One or more of the
//! three; the others stay as they are. Its keeper sets them; the owner can only turn
//! things off. Everybody else is told that there is no such AI.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::{json, Value};

use super::member_ai::{not_changed, not_yours, require_member, unreadable};
use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    error::{AppError, Result},
    member_ai::Refused,
    member_ai_wake::Wake,
    state::AppState,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Change {
    bot_user_id: u64,
    my_other_ais: Option<bool>,
    people: Option<bool>,
    other_members_ais: Option<bool>,
}

pub(super) async fn wake(State(state): State<Arc<AppState>>, auth: AuthUser, Json(change): Json<Change>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    let (actor, bot) = (auth.user_id, change.bot_user_id);
    if change.my_other_ais.is_none() && change.people.is_none() && change.other_members_ais.is_none() {
        return Err(AppError::BadRequest("Send myOtherAis, people or otherMembersAis".into()));
    }
    // An answer that was let in before this has been stored when it returns.
    let membership = state.membership_gate.clone().write_owned().await;
    let wake = state.keeper_bot_operation(auth, None, move |state| async move {
        let _membership = membership;
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.refresh();
        let ai = state.member_ais.of(bot).map_err(|_| unreadable())?.ok_or_else(not_yours)?;
        let is_keeper = ai.keeper as i64 == actor;
        if ai.retired || !is_keeper && !state.is_owner(actor).await {
            return Err(not_yours());
        }
        // What was not sent stays as it is now, also when somebody changed it meanwhile.
        let wake = Wake {
            my_other_ais: change.my_other_ais.unwrap_or(ai.wake.my_other_ais),
            people: change.people.unwrap_or(ai.wake.people),
            other_members_ais: change.other_members_ais.unwrap_or(ai.wake.other_members_ais),
        };
        if !is_keeper && wake.opens(&ai.wake) {
            return Err(AppError::Forbidden("Only the keeper can open this AI to more people".into()));
        }
        state.member_ais.set_wake(bot, wake).map_err(not_changed)?.map_err(|_: Refused| not_yours())?;
        Ok(wake)
    }).await?;
    state.bot_policy.record(AuditEvent::new(bot, "wake_settings_changed").actor(actor)).await;
    Ok(Json(json!({ "botUserId": bot, "wake": wake })))
}
