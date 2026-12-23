//! Who pays for which bot, over HTTP. The rules are in `crate::bot_sponsor`.
//!
//! - POST /api/bot/sponsor       {botUserId, sponsorUserId|null}: the owner marks a bot
//! - POST /api/bot/sponsor/share {botUserId, channelId, shared}: the marked member
//!   shares it with a Project they are in; they or the owner take that back
//! - GET  /api/bot/sponsors      the owner gets every mark, a member their own
//! - POST /api/bot/sponsors/reset the owner starts again after a damaged file
//!
//! A member's own AI (`crate::member_ai`) is paid for by its keeper: the owner
//! cannot mark it, and the keeper shares it as a marked member shares a bot.
//!
//! Every change takes the writer of the membership gate. A request, a claim or a
//! step that was let in under the old answer has then finished, and none is let
//! in under it after the change was answered.

use axum::{extract::State, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::engine::wabi_store::WabiStore;

use super::bots::require_owner;
use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    bot_sponsor::{self, unreadable, Payer, ShareRefusal},
    error::{AppError, Result},
    state::AppState,
};

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/sponsor", axum::routing::post(mark))
        .route("/sponsor/share", axum::routing::post(share))
        .route("/sponsors", axum::routing::get(list))
        .route("/sponsors/reset", axum::routing::post(reset))
}

/// The sponsor must be sent, also when it is null: a request that forgets it
/// does not take a mark away.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mark {
    bot_user_id: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    sponsor_user_id: Option<u64>,
}

async fn mark(State(state): State<Arc<AppState>>, auth: AuthUser, Json(request): Json<Mark>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let (actor, bot, sponsor) = (auth.user_id, request.bot_user_id, request.sponsor_user_id);
    let membership = state.membership_gate.clone().write_owned().await;
    let changed = state.owner_bot_operation(auth, move |state| async move {
        let _membership = membership;
        if !state.bot_registry.is_bot(bot).await {
            return Err(AppError::NotFound("Bot not found".into()));
        }
        if matches!(bot_sponsor::payer_of(&state, bot)?, Payer::Keeper(_) | Payer::Retired) {
            return Err(AppError::Conflict("This AI belongs to a member, who pays for it; retire it instead".into()));
        }
        if let Some(sponsor) = sponsor {
            if !bot_sponsor::is_member_in_good_standing(&state, sponsor).await? {
                return Err(AppError::BadRequest("Choose a registered member: a guest, a bot or a banned account cannot pay for a bot".into()));
            }
        }
        state.bot_sponsors.mark(bot, sponsor, actor).map_err(unreadable)
    }).await?;
    if changed {
        let event = if sponsor.is_some() { "sponsor_set" } else { "sponsor_cleared" };
        state.bot_policy.record(AuditEvent::new(bot, event).actor(actor)).await;
    }
    Ok(Json(json!({ "botUserId": bot, "sponsorUserId": sponsor })))
}

fn require_person(auth: &AuthUser) -> Result<()> {
    if auth.is_bot || auth.is_guest || auth.user_id <= 0 {
        return Err(AppError::Forbidden("Only registered members can do this".into()));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareRequest {
    bot_user_id: u64,
    channel_id: String,
    shared: bool,
}

async fn share(State(state): State<Arc<AppState>>, auth: AuthUser, Json(request): Json<ShareRequest>) -> Result<Json<Value>> {
    require_person(&auth)?;
    let ShareRequest { bot_user_id: bot, channel_id: project, shared } = request;
    let actor = auth.user_id;
    let membership = state.membership_gate.clone().write_owned().await;
    let credential = auth.admit_current(&state).await?;
    let (sponsor, own_ai) = match bot_sponsor::payer_of(&state, bot)? {
        Payer::Marked(member) => (Some(member), false),
        Payer::Keeper(member) => (Some(member), true),
        Payer::Server | Payer::Retired => (None, false),
    };
    let not_marked = || AppError::NotFound("This bot is not marked as paid for by a member".into());
    let theirs = sponsor == Some(actor as u64);
    // Whether a bot is marked, and that somebody else pays for it, is told only
    // to the owner.
    let owner = state.is_owner(actor).await;
    if !theirs && !owner {
        return Err(AppError::Forbidden("Only the member who is marked as paying for a bot can share it".into()));
    }
    if sponsor.is_none() {
        return Err(not_marked());
    }
    let changed = if shared {
        if !theirs {
            return Err(AppError::Forbidden("Only the member who is marked as paying for this bot can share it; you can take a share back".into()));
        }
        // First whether they are in it, so that nothing is said about other rooms.
        let joined_at = bot_sponsor::joined_at(&state, actor as u64, &project).await?
            .ok_or_else(|| AppError::Forbidden("You can share this bot only with a Project you are in".into()))?;
        super::project_tasks::require_project(&state, &project).await?;
        if !bot_sponsor::is_member_in_good_standing(&state, actor as u64).await? {
            return Err(AppError::Forbidden("Your account cannot share a bot right now".into()));
        }
        let changed = state.bot_sponsors.share(bot, actor as u64, own_ai, &project, joined_at).map_err(unreadable)?.map_err(|refusal| match refusal {
            ShareRefusal::NotMarked => not_marked(),
            ShareRefusal::NotTheirs => AppError::Forbidden(bot_sponsor::NOT_SHARED.into()),
            ShareRefusal::TooMany => AppError::BadRequest("This bot is shared with too many Projects; take one back first".into()),
        })?;
        // A server ban saves the ban first and then ends the shares. One that came
        // in between must not leave this share behind for when it is lifted.
        if !bot_sponsor::is_member_in_good_standing(&state, actor as u64).await? {
            state.bot_sponsors.end_shares_of(actor);
            return Err(AppError::Forbidden("Your account cannot share a bot right now".into()));
        }
        changed
    } else {
        state.bot_sponsors.withdraw(bot, &project, actor).map_err(unreadable)?
    };
    drop(credential);
    drop(membership);
    // Only what changed: a made-up room, or the same again, is no line in the log.
    if changed {
        let event = if shared { "sponsor_shared" } else { "sponsor_unshared" };
        state.bot_policy.record(AuditEvent::new(bot, event).channel(&project).actor(actor)).await;
    }
    Ok(Json(json!({ "botUserId": bot, "channelId": project, "shared": shared })))
}

async fn list(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_person(&auth)?;
    let _membership = state.membership_gate.read().await;
    let _credential = auth.admit_current(&state).await?;
    let owner = state.is_owner(auth.user_id).await;
    let mut sponsors = Vec::new();
    for shown in bot_sponsor::shown(&state)? {
        if !owner && shown.sponsor != auth.user_id as u64 {
            continue;
        }
        let name = state.wdb.get_user(shown.sponsor).await?.map(|user| user.username);
        sponsors.push(json!({
            "botUserId": shown.bot,
            "sponsorUserId": shown.sponsor,
            "sponsorName": name,
            "sharedProjectIds": bot_sponsor::live_projects(&state, &shown).await?,
        }));
    }
    Ok(Json(json!({ "sponsors": sponsors })))
}

async fn reset(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let actor = auth.user_id;
    let membership = state.membership_gate.clone().write_owned().await;
    let bots = state.owner_bot_operation(auth, move |state| async move {
        let _membership = membership;
        // Whose a member's own AI is stands elsewhere and is not lost.
        let bots: Vec<u64> = state.bot_registry.ids().into_iter().filter(|bot| !matches!(state.member_ais.of(*bot), Ok(Some(_)))).collect();
        if !state.bot_sponsors.reset(bots.iter().copied(), actor).map_err(unreadable)? {
            return Err(AppError::Conflict("These settings can be read; there is nothing to repair".into()));
        }
        Ok(bots)
    }).await?;
    tracing::warn!(actor, "the unreadable bot sponsor file was set aside; every bot is marked as the owner's");
    for bot in bots {
        state.bot_policy.record(AuditEvent::new(bot, "sponsors_reset").actor(actor)).await;
    }
    Ok(Json(json!({ "reset": true })))
}
