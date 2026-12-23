//! Who may call a member's AI in chat.
//!
//! An answer uses up what its keeper pays for. So with nothing saved only the
//! keeper calls it, and their other AIs do; the keeper can open it to more, and
//! the server owner can only close it again. A guest never calls any AI
//! (`api::bots::require_trigger`).
//!
//! This comes on top of every other rule: AIs still answer each other only in a
//! room marked as an AI space, while the owner allows it, and within the limits of
//! `crate::bot_conversation`. Everything here reads memory and may be asked while a
//! bot credential is held.

use serde::{Deserialize, Serialize};

use crate::state::AppState;

pub const NOT_FOR_PEOPLE: &str = "Only this AI's keeper can call it here";
pub const NOT_FOR_THAT_AI: &str = "This AI's keeper has not allowed that AI to call it";
/// The switch that would let them is not built; until then the answer is no.
pub const NOT_THE_OWNERS: &str = "A member's AI cannot call an AI of the server";
pub const UNKNOWN: &str = "It cannot be read whose AI this is, so nobody can call it now";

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
/// knows from its own look at the registry.
pub fn refusal(state: &AppState, bot: u64, author: u64, author_is_bot: bool) -> Option<&'static str> {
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
        (None, Some(Some(_))) => Some(NOT_THE_OWNERS),
        (None, _) => None,
        (Some(ai), None) => (ai.keeper != author && !ai.wake.people).then_some(NOT_FOR_PEOPLE),
        (Some(ai), Some(caller)) => {
            let same_keeper = caller.is_some_and(|caller| caller.keeper == ai.keeper);
            let open = if same_keeper { ai.wake.my_other_ais } else { ai.wake.other_members_ais };
            (!open).then_some(NOT_FOR_THAT_AI)
        }
    }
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
