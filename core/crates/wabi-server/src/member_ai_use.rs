//! What the server remembers about the use of members' AIs. Memory only.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

const MINUTE: Duration = Duration::from_secs(60);
/// New addresses and Allows of one keeper in a minute, together.
pub const SIGN_INS_PER_MINUTE: usize = 6;
pub const TOO_MANY: &str = "Too many sign-ins for your AIs at once. Wait a minute and try again";

#[derive(Default)]
pub struct MemberAiUse {
    sign_ins: Mutex<HashMap<i64, VecDeque<Instant>>>,
    /// Bot -> when a program last worked as it, in microseconds, and the fingerprint of the
    /// key it did that with.
    last_used: Mutex<HashMap<u64, (i64, String)>>,
}

impl MemberAiUse {
    /// Take one of the keeper's places for this minute.
    pub fn may_sign_in(&self, keeper: i64) -> bool {
        self.take(keeper, Instant::now())
    }

    fn take(&self, keeper: i64, now: Instant) -> bool {
        let mut all = self.sign_ins.lock().unwrap_or_else(PoisonError::into_inner);
        all.retain(|_, times| {
            times.retain(|at| now.saturating_duration_since(*at) < MINUTE);
            !times.is_empty()
        });
        let times = all.entry(keeper).or_default();
        if times.len() >= SIGN_INS_PER_MINUTE {
            return false;
        }
        times.push_back(now);
        true
    }

    pub fn note(&self, bot: u64, key: &str) {
        let now = chrono::Utc::now().timestamp_micros();
        let before = self.last_used.lock().unwrap_or_else(PoisonError::into_inner).insert(bot, (now, key.to_owned()));
        // The first use of a new key is news too: a page may wait for it.
        if before.as_ref().is_none_or(|(_, with)| with != key) || is_news(before.map(|(at, _)| at), now) {
            crate::ai_news::changed();
        }
    }

    /// `None`: not since this server started.
    pub fn last(&self, bot: u64) -> Option<i64> {
        self.last_used.lock().unwrap_or_else(PoisonError::into_inner).get(&bot).map(|(at, _)| *at)
    }

    /// Whether the last use was with this key.
    pub fn was_with(&self, bot: u64, key: &str) -> bool {
        self.last_used.lock().unwrap_or_else(PoisonError::into_inner).get(&bot).is_some_and(|(_, with)| with == key)
    }
}

/// The table of AIs says when each was used to the minute, so it hears of one use a minute.
fn is_news(before: Option<i64>, now: i64) -> bool {
    const MICROS: i64 = 60_000_000;
    before.is_none_or(|before| before / MICROS != now / MICROS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_use_a_minute_is_news() {
        let minute = 60_000_000;
        assert!(is_news(None, minute) && is_news(Some(minute - 1), minute));
        assert!(!is_news(Some(minute), minute) && !is_news(Some(minute), 2 * minute - 1));
    }

    #[test]
    fn the_last_use_knows_its_key() {
        let used = MemberAiUse::default();
        assert!(!used.was_with(7, "one"));
        used.note(7, "one");
        assert!(used.was_with(7, "one") && !used.was_with(7, "two") && !used.was_with(8, "one"));
        used.note(7, "two");
        assert!(used.was_with(7, "two") && !used.was_with(7, "one"));
    }

    #[test]
    fn a_keeper_has_so_many_sign_ins_a_minute() {
        let (used, start) = (MemberAiUse::default(), Instant::now());
        assert!((0..SIGN_INS_PER_MINUTE).all(|_| used.take(1, start)));
        assert!(!used.take(1, start) && used.take(2, start));
        assert!(used.take(1, start + MINUTE));
    }
}
