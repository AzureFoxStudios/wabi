//! Which AI was already shown reading which message. In memory only: after a restart a
//! message may be shown as read once more, which is harmless.

use std::{collections::{HashMap, VecDeque}, sync::Mutex};

const KEPT: usize = 2_000;
/// The owner may have let the AI in since, or somebody's time-out may be over.
const ASKED_AGAIN_MILLIS: i64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Seen {
    Reading,
    /// It read the message and will not answer.
    Nothing,
}

impl Seen {
    pub fn name(self) -> &'static str {
        match self {
            Self::Reading => "reading",
            Self::Nothing => "nothing",
        }
    }
}

#[derive(Default)]
pub struct AiSeen {
    told: Mutex<VecDeque<(i64, String, Seen)>>,
    /// (AI, a message it may not answer) -> when that was found out, so that it is not asked at every look.
    refused: Mutex<HashMap<(i64, String), i64>>,
}

impl AiSeen {
    /// Whether this AI was refused this message in the last minute.
    pub fn refused(&self, bot: i64, message: &str, now: i64) -> bool {
        self.refused.lock().unwrap_or_else(|e| e.into_inner()).get(&(bot, message.to_owned())).is_some_and(|at| now - at < ASKED_AGAIN_MILLIS)
    }
    pub fn refuse(&self, bot: i64, message: &str, now: i64) {
        let mut refused = self.refused.lock().unwrap_or_else(|e| e.into_inner());
        refused.retain(|_, at| now - *at < ASKED_AGAIN_MILLIS);
        refused.insert((bot, message.to_owned()), now);
    }
    /// The last thing people were told about this message and this AI.
    pub fn known(&self, bot: i64, message: &str) -> Option<Seen> {
        self.told.lock().unwrap_or_else(|e| e.into_inner()).iter().rev().find(|(who, what, _)| *who == bot && what == message).map(|told| told.2)
    }
    /// Whether this is news, and then it is no longer. An AI that looks every few seconds
    /// is so shown once for each message, and "reading" does not come after "nothing".
    pub fn first(&self, bot: i64, message: &str, seen: Seen) -> bool {
        let mut told = self.told.lock().unwrap_or_else(|e| e.into_inner());
        if told.iter().any(|(who, what, how)| *who == bot && what == message && (*how == seen || *how == Seen::Nothing)) {
            return false;
        }
        if told.len() >= KEPT {
            told.pop_front();
        }
        told.push_back((bot, message.to_owned(), seen));
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_holds_for_a_minute() {
        let seen = AiSeen::default();
        seen.refuse(1, "m", 1_000);
        assert!(seen.refused(1, "m", 1_000 + ASKED_AGAIN_MILLIS - 1));
        assert!(!seen.refused(1, "m", 1_000 + ASKED_AGAIN_MILLIS), "asked again");
        assert!(!seen.refused(2, "m", 1_000) && !seen.refused(1, "n", 1_000), "another AI, another message");
        assert!(seen.first(1, "m", Seen::Reading), "it was told to nobody");
        seen.refuse(1, "n", 1_000 + ASKED_AGAIN_MILLIS);
        assert_eq!(seen.refused.lock().unwrap().len(), 1, "the old one is gone");
    }

    #[test]
    fn each_message_is_told_once_for_each_ai() {
        let seen = AiSeen::default();
        assert_eq!(seen.known(1, "m"), None);
        assert!(seen.first(1, "m", Seen::Reading));
        assert_eq!((seen.known(1, "m"), seen.known(2, "m")), (Some(Seen::Reading), None));
        assert!(!seen.first(1, "m", Seen::Reading), "a second look at the same message");
        assert!(seen.first(2, "m", Seen::Reading), "another AI");
        assert!(seen.first(1, "m", Seen::Nothing));
        assert!(!seen.first(1, "m", Seen::Reading), "it has decided already");
        assert_eq!(seen.known(1, "m"), Some(Seen::Nothing));
        for n in 0..KEPT {
            seen.first(3, &n.to_string(), Seen::Reading);
        }
        assert_eq!(seen.told.lock().unwrap().len(), KEPT);
    }
}
