//! Who may call a member's AI in chat.
//!
//! An answer uses up what its keeper pays for. So with nothing saved only the
//! keeper calls it, and their other AIs do; the keeper can open it to more, and
//! the server owner can only close it again. A guest never calls any AI
//! (`api::bots::require_trigger`).
//!
//! This comes on top of every other rule: AIs still answer each other only in a
//! room marked as an AI space, while the owner allows it, and within the limits of
//! `crate::bot_conversation`. Who may call an AI of the owner is here too. Everything here reads memory and may be asked while a
//! bot credential is held.

use serde::{Deserialize, Serialize};

use wabidb::engine::wabi_store::WabiStore;

use crate::{
    channel_access::{active_timeout, mute_stops_writing, require_access, require_unrestricted},
    error::{AppError, Result},
    state::AppState,
};

pub const NOT_FOR_PEOPLE: &str = "Only this AI's keeper can call it here";
pub const NOT_FOR_THAT_AI: &str = "This AI's keeper has not allowed that AI to call it";
pub const NOT_THE_OWNERS: &str = "The server owner has not allowed members' AIs to call the server's AIs";
/// Names nobody, as everywhere else.
pub const NOT_THEIR_PAID_BOT: &str = "This AI is marked as paid for by one member, so only they and their AIs can call it";
pub const UNKNOWN: &str = "It cannot be read whose AI this is, so nobody can call it now";
pub const PAYER_UNKNOWN: &str = "It cannot be read who pays for the server's AIs, so nobody can call this one now";

/// Says nothing about why: a ban or a timeout is that account's business.
pub const CALLER_IS_OUT: &str = "Whoever this answer would be for cannot take part in this room right now";

/// Who may call it, apart from its keeper. In `bot_requests.json` it is left out
/// while it says the usual thing, because an older server cannot read it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Wake {
    pub my_other_ais: bool,
    /// Every registered member in a room where the AI is.
    pub people: bool,
    /// AIs of other members, and those of the server owner.
    pub other_members_ais: bool,
}

impl Default for Wake {
    fn default() -> Self {
        Self { my_other_ais: true, people: false, other_members_ais: false }
    }
}

impl Wake {
    pub(crate) fn is_usual(&self) -> bool {
        *self == Self::default()
    }

    /// Whether `self` lets somebody in whom `before` keeps out.
    pub(crate) fn opens(&self, before: &Self) -> bool {
        self.my_other_ais && !before.my_other_ais || self.people && !before.people || self.other_members_ais && !before.other_members_ais
    }
}

/// Why `author` may not call `bot`, if so. `author_is_bot` is what the caller
/// knows from its own look at the registry. `members_call_owners` is the owner's
/// switch, read before any lock (`AppState::ai_talk_policy`).
///
/// An AI of the owner that is marked as paid for by one member (`crate::bot_sponsor`)
/// is called by this member, by the AIs they keep, and by others they are marked as
/// paying for. No switch opens it to more, and a share with a Project does not either:
/// that is about the Assistant.
///
/// `author_is_invite`: the author is the account of an AI invite (`AiConnections::speaks_as`).
///
/// `invited`: the person whose sign-in this answer comes through, for an AI invite. Then
/// their own AI app writes the answer and they pay for it, whoever the mark names. So a
/// marked bot answers them there, and not the marked member.
pub fn refusal(state: &AppState, bot: u64, author: u64, author_is_bot: bool, author_is_invite: bool, members_call_owners: bool, invited: Option<u64>) -> Option<&'static str> {
    if author == bot {
        return None; // Another rule stops an AI that answers itself.
    }
    let Ok(called) = state.member_ais.of(bot) else { return Some(UNKNOWN) };
    let caller = if author_is_bot {
        let Ok(caller) = state.member_ais.of(author) else { return Some(UNKNOWN) };
        Some(caller)
    } else {
        None
    };
    match (called, caller) {
        (None, caller) => {
            let payer = match (state.bot_sponsors.marked(bot), invited) {
                (Ok(None), _) => None,
                // Unreadable: it may be marked, and then this is who pays.
                (_, Some(person)) => Some(person),
                (Ok(marked), None) => marked,
                (Err(_), None) => return Some(PAYER_UNKNOWN),
            };
            let keeper = caller.flatten().map(|ai| ai.keeper);
            match payer {
                Some(member) => {
                    let theirs = match (author_is_bot, keeper) {
                        (false, _) => author == member,
                        (true, Some(keeper)) => keeper == member,
                        // It writes for whoever pressed Allow, not for the member it is marked for.
                        (true, None) if author_is_invite => false,
                        (true, None) => state.bot_sponsors.marked(author) == Ok(Some(member)),
                    };
                    (!theirs).then_some(NOT_THEIR_PAID_BOT)
                }
                None => (keeper.is_some() && !members_call_owners).then_some(NOT_THE_OWNERS),
            }
        }
        (Some(ai), None) => (ai.keeper != author && !ai.wake.people).then_some(NOT_FOR_PEOPLE),
        (Some(ai), Some(caller)) => {
            let same_keeper = caller.is_some_and(|caller| caller.keeper == ai.keeper);
            let open = if same_keeper { ai.wake.my_other_ais } else { ai.wake.other_members_ais };
            (!open).then_some(NOT_FOR_THAT_AI)
        }
    }
}

/// Whether the call in `message` no longer counts, because its author cannot write in this
/// room now: banned here or from the server, timed out, muted, taken out of it or switched
/// off since they wrote. For an AI's message the same is asked about the person whose
/// message began that conversation; a member's AI asks about its keeper everywhere already.
///
/// The member whom the called bot is marked for may never have been in the room, and that
/// is no reason. A ban, a timeout or a mute of theirs is. (`invited` as in `refusal`.)
///
/// Call it under the membership gate, which every ban and removal takes. It reads memory
/// and may be asked while a bot credential is held.
pub async fn caller_is_out(state: &AppState, bot: u64, message: &str, author: u64, author_is_bot: bool, invited: Option<u64>, room: &str) -> Result<bool> {
    if author == bot {
        return Ok(false); // It names its own post, which calls nobody.
    }
    if cannot_write(state, author, room).await? {
        return Ok(true);
    }
    let person = if author_is_bot {
        match state.bot_conversations.began_with(message) {
            Some(first) => state.wdb.get_message_typed(&first).await?.map(|first| first.author_user_id),
            None => None,
        }
    } else {
        Some(author)
    };
    if let Some(person) = person {
        if author_is_bot && cannot_write(state, person, room).await? || switched_off_or_banned(state, person).await? {
            return Ok(true);
        }
    }
    match (state.member_ais.of(bot), state.bot_sponsors.marked(bot), invited) {
        (Ok(None), Ok(Some(payer)), None) if Some(payer) != person => barred(state, payer, room).await,
        _ => Ok(false), // `refusal` stops what cannot be read.
    }
}

/// Kept from writing here by somebody, apart from not being in the room.
async fn barred(state: &AppState, person: u64, room: &str) -> Result<bool> {
    let bans = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Channel restriction enforcement unavailable".into()))?;
    let id = person as i64;
    Ok(bans.is_channel_banned(room, id).await.is_some()
        || active_timeout(state, room, id).await?.is_some()
        || mute_stops_writing(state, room, id).await?
        || switched_off_or_banned(state, person).await?)
}

async fn cannot_write(state: &AppState, account: u64, room: &str) -> Result<bool> {
    let account = account as i64;
    let may = async {
        require_access(state, account, room).await?;
        require_unrestricted(state, account, room).await
    };
    match may.await {
        Ok(()) => Ok(false),
        Err(AppError::Forbidden(_) | AppError::NotFound(_) | AppError::Restricted { .. }) => Ok(true),
        Err(error) => Err(error),
    }
}

pub(crate) async fn switched_off_or_banned(state: &AppState, person: u64) -> Result<bool> {
    let bans = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Ban enforcement unavailable".into()))?;
    Ok(!state.wdb.get_user(person).await?.is_some_and(|row| row.is_active) || bans.is_user_banned(person as i64).await.is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_from_no_to_yes_opens() {
        let (no, yes) = (false, true);
        let wake = |my_other_ais, people, other_members_ais| Wake { my_other_ais, people, other_members_ais };
        assert!(!wake(no, no, no).opens(&Wake::default()) && !Wake::default().opens(&Wake::default()));
        assert!(!wake(no, no, no).opens(&wake(yes, yes, yes)));
        for open in [wake(yes, no, no), wake(no, yes, no), wake(no, no, yes)] {
            assert!(open.opens(&wake(no, no, no)));
        }
        assert!(wake(no, yes, no).opens(&wake(yes, no, no)), "closing one does not pay for opening another");
    }
}
