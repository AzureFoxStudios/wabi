//! A member's own computer: the program there reports what is left of their AI
//! subscriptions and takes their orders (`super::ai_dispatch`). It has an account of its
//! own, so that it is never mistaken for one of their AIs.
//!
//! POST /api/bot/member-ai/computer {origin}: makes the account the first time, and gives
//! the address for the program. The owner is not asked again: they approved an AI of this
//! member, and the account can go nowhere that AI could not. It has no key that anybody
//! knows; signing in asks for the member's password, like every AI of theirs.

use std::sync::Arc;

use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::Value;
use wabidb::engine::wabi_store::WabiStore;

use super::{
    ai_connect::checked_origin,
    member_ai::{not_changed, require_member, unreadable},
    member_ai_connect::{connect, Connect},
};
use crate::{
    ai_connections::AiApp,
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    error::{AppError, Result},
    member_ai::ComputerPlace,
    state::AppState,
};

const NEEDS_APPROVAL: &str = "The server owner has to approve an AI of yours first. Ask for one, and then connect your computer";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Computer {
    /// The address in the member's address bar.
    origin: String,
}

/// "Joey Smith" gets "Joey-Smith-computer", and a number when that is taken.
fn name_for(member: &str, attempt: usize) -> String {
    let base: String = member.split_whitespace().collect::<Vec<_>>().join("-").chars().take(19).collect();
    let base = base.trim_matches('-');
    if attempt == 0 { format!("{base}-computer") } else { format!("{base}-computer-{}", attempt + 1) }
}

async fn free_name(state: &AppState, member: &str) -> Result<String> {
    for attempt in 0..20 {
        // A picture character may be cut in half; the plain name always fits.
        let Ok(name) = super::user::account_username(&name_for(member, attempt)).or_else(|_| super::user::account_username(&name_for("my", attempt))) else { continue };
        match super::auth::refuse_taken_names(state, &[(&name, "Username")]).await {
            Ok(()) => return Ok(name),
            Err(AppError::BadRequest(_)) => {}
            Err(error) => return Err(error),
        }
    }
    Err(AppError::Conflict("No free name was found for your computer".into()))
}

pub(super) async fn computer(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<Computer>) -> Result<Json<Value>> {
    require_member(&state, &auth).await?;
    // Before anything is made.
    checked_origin(&input.origin)?;
    let actor = auth.user_id;
    // As for every bot: no password can match it.
    let dummy = bcrypt::hash(uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)?;
    // The order of bot creation: names, then the member's credentials.
    let grants = super::invites::GRANTS.lock().await;
    let made = state.keeper_bot_operation(auth.clone(), None, move |state| async move {
        // One at a time, and not while the owner retires what it rests on.
        let _deciding = state.member_ais.deciding.lock().await;
        state.member_ais.refresh();
        let (member, is_owner) = (actor as u64, state.is_owner(actor).await);
        let off = state.bot_registry.switched_off_now();
        match state.member_ais.computer_place(member, is_owner, &off).map_err(|_| unreadable())? {
            ComputerPlace::Has(bot) => return Ok((bot, false)),
            ComputerPlace::NeedsApproval => return Err(AppError::Forbidden(NEEDS_APPROVAL.into())),
            ComputerPlace::MayAdd => {}
        }
        let person = state.wdb.get_user(member).await?.ok_or_else(|| AppError::NotFound("No such member".into()))?;
        let name = free_name(&state, &person.username).await?;
        let bot = state.wdb.create_user(&name, Some(&name.to_lowercase()), &dummy).await?;
        state.member_ais.forget_reused(bot);
        // The key is dropped here, unseen.
        super::bots::first_key(&state, bot).await?;
        let saved = state.member_ais.add_computer(member, &name, bot, is_owner, &off);
        if !matches!(saved, Ok(Ok(()))) {
            if let Err(error) = state.bot_registry.disable(bot).await {
                tracing::error!(%error, bot, "the account of a computer that was not saved could not be switched off");
            }
            super::bots::take_back(&state, bot).await;
            return Err(saved.map_or_else(not_changed, |_| AppError::Forbidden(NEEDS_APPROVAL.into())));
        }
        Ok((bot, true))
    }).await;
    drop(grants);
    let (bot_user_id, new) = made?;
    if new {
        state.bot_policy.record(AuditEvent::new(bot_user_id, "created").actor(actor)).await;
        crate::socketio::announce_account(&state, bot_user_id as i64).await;
    }
    connect(State(state), auth, Json(Connect { bot_user_id, app: AiApp::Other, origin: input.origin })).await
}

#[cfg(test)]
mod tests {
    use super::name_for;

    #[test]
    fn a_computer_is_named_after_its_member_and_always_fits() {
        assert_eq!(name_for("joey", 0), "joey-computer");
        assert_eq!(name_for(" Joey  Smith ", 1), "Joey-Smith-computer-2");
        assert!(name_for(&"\u{0E01}".repeat(32), 19).chars().count() <= 32);
    }
}
