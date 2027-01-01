//! A renewal whose answer got lost on the way.
//!
//! A refresh token works once, and coming back with a spent one ends its sign-in, because that is
//! what a stolen one looks like. It is also what a tunnel looks like: the server spent the token and
//! answered, and the signal was gone. The person was then signed out for having bad signal.
//!
//! So the last renewal of each sign-in is remembered for a day. When its spent token comes back and
//! nobody has used either half of the pair that was sent, both halves are revoked and a new pair goes
//! out: there is never more than one that works. As soon as either half was used, somebody has it,
//! and a spent token means theft, as before.
//!
//! The order comes from the lock of the revocations: a token is accepted and marked as used under one
//! reader, a pair goes out under a reader, and a renewal holds the writer. In memory only: after a restart of the server the old rule holds until the next renewal.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

const REMEMBERED_SECONDS: i64 = 24 * 60 * 60;
/// Unused renewals of one account. Above that the oldest sign-in falls back to the old rule.
const PER_ACCOUNT: usize = 16;

/// The pair that went out for a spent refresh token: ids and when they end.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Pair {
    pub access: (String, i64),
    pub refresh: (String, i64),
}

#[derive(Debug)]
struct Renewal {
    spent: String,
    /// Which of several tries with this token. An earlier one gives nothing out any more.
    attempt: u64,
    /// When the token was spent. Asking again does not make the day longer.
    since: i64,
    /// Nothing while the answer is still being made, or when making it failed.
    pair: Option<Pair>,
}

#[derive(Default)]
struct Known {
    accounts: HashMap<i64, Vec<Renewal>>,
    attempts: u64,
    swept: i64,
}

#[derive(Default)]
pub(crate) struct LostRenewals(Mutex<Known>);

fn same_sign_in(one: &str, other: &str) -> bool {
    let of = crate::state::RevocationStore::sign_in_of;
    of(one).is_some() && of(one) == of(other)
}

fn fresh(renewal: &Renewal, now: i64) -> bool {
    renewal.since + REMEMBERED_SECONDS > now
}

/// A spent token that may renew once more.
#[derive(Debug, PartialEq)]
pub(crate) struct Lost {
    pub since: i64,
    /// What has to be revoked first.
    pub pair: Option<Pair>,
}

impl LostRenewals {
    fn known(&self) -> std::sync::MutexGuard<'_, Known> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether the answer for this spent refresh token got lost. Changes nothing.
    pub fn lost(&self, user_id: i64, spent: &str, now: i64) -> Option<Lost> {
        let known = self.known();
        let one = known.accounts.get(&user_id)?.iter().find(|one| one.spent == spent && fresh(one, now))?;
        Some(Lost { since: one.since, pair: one.pair.clone() })
    }

    /// This refresh token is spent now, and an answer is on its way. The number belongs to `sent`.
    pub fn begin(&self, user_id: i64, spent: &str, since: i64, now: i64) -> u64 {
        let mut known = self.known();
        known.attempts += 1;
        let attempt = known.attempts;
        if now >= known.swept + 3600 {
            known.swept = now;
            known.accounts.retain(|_, all| {
                all.retain(|one| fresh(one, now));
                !all.is_empty()
            });
        }
        if crate::state::RevocationStore::sign_in_of(spent).is_some() {
            let all = known.accounts.entry(user_id).or_default();
            all.retain(|one| fresh(one, now) && !same_sign_in(&one.spent, spent));
            if all.len() >= PER_ACCOUNT {
                // Not one whose answer is still being made: it would be refused, and its next try a theft.
                let oldest = all.iter().position(|one| one.pair.is_some());
                if let Some(oldest) = oldest.or((all.len() >= 8 * PER_ACCOUNT).then_some(0)) {
                    all.remove(oldest);
                }
            }
            all.push(Renewal { spent: spent.to_owned(), attempt, since, pair: None });
        }
        attempt
    }

    /// The answer is ready. False when the same token was used again meanwhile: then this
    /// pair must not go out, because nobody would know of it.
    pub fn sent(&self, user_id: i64, spent: &str, attempt: u64, pair: Pair) -> bool {
        let mut known = self.known();
        let one = known.accounts.get_mut(&user_id).and_then(|all| all.iter_mut().find(|one| same_sign_in(&one.spent, spent)));
        match one {
            Some(one) if one.attempt == attempt => {
                one.pair = Some(pair);
                true
            }
            Some(_) => false,
            // Only a token without a sign-in id was never remembered. Any other one had a later
            // try since then, and somebody uses what that one brought.
            None => crate::state::RevocationStore::sign_in_of(spent).is_none(),
        }
    }

    /// An access token was accepted, so the answer it came with has arrived.
    pub fn used(&self, user_id: i64, access: &str) {
        self.drop_where(user_id, |one| one.pair.as_ref().is_some_and(|pair| pair.access.0 == access));
    }

    /// This token gets no answer, also not later.
    pub fn refused(&self, user_id: i64, spent: &str) {
        self.drop_where(user_id, |one| one.spent == spent);
    }

    fn drop_where(&self, user_id: i64, gone: impl Fn(&Renewal) -> bool) {
        let mut known = self.known();
        if let Some(all) = known.accounts.get_mut(&user_id) {
            all.retain(|one| !gone(one));
            if all.is_empty() {
                known.accounts.remove(&user_id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(sign_in: &str, n: u8) -> Pair {
        Pair { access: (format!("{sign_in}.a{n}"), 900), refresh: (format!("{sign_in}.r{n}"), 9000) }
    }
    /// A renewal whose answer was made.
    fn renewed(known: &LostRenewals, sign_in: &str, n: u8, now: i64) {
        let spent = format!("{sign_in}.r{n}");
        let attempt = known.begin(1, &spent, now, now);
        assert!(known.sent(1, &spent, attempt, pair(sign_in, n + 1)));
    }

    #[test]
    fn only_the_last_unused_renewal_of_a_sign_in() {
        let known = LostRenewals::default();
        renewed(&known, "aa", 1, 0);
        renewed(&known, "bb", 1, 0);
        assert_eq!(known.lost(1, "aa.r2", 1), None, "that one was not spent");
        assert_eq!(known.lost(2, "aa.r1", 1), None, "somebody else's");
        assert_eq!(known.lost(1, "aa.r1", 1), Some(Lost { since: 0, pair: Some(pair("aa", 2)) }));
        known.used(1, "bb.a1");
        known.used(1, "aa.a2");
        assert_eq!(known.lost(1, "aa.r1", 1), None, "the answer arrived");
        assert!(known.lost(1, "bb.r1", 1).is_some(), "an older access token says nothing");
        renewed(&known, "bb", 2, 5);
        assert_eq!(known.lost(1, "bb.r1", 6), None, "two renewals ago");
        assert!(known.lost(1, "bb.r2", 6).is_some());
    }

    #[test]
    fn a_day_and_asking_again_does_not_make_it_longer() {
        let known = LostRenewals::default();
        renewed(&known, "aa", 1, 0);
        let again = known.lost(1, "aa.r1", 80_000).unwrap();
        let attempt = known.begin(1, "aa.r1", again.since, 80_000);
        assert!(known.sent(1, "aa.r1", attempt, pair("aa", 3)));
        assert!(known.lost(1, "aa.r1", REMEMBERED_SECONDS - 1).is_some());
        assert_eq!(known.lost(1, "aa.r1", REMEMBERED_SECONDS), None);
    }

    #[test]
    fn of_two_tries_at_once_only_the_later_one_answers() {
        let known = LostRenewals::default();
        let first = known.begin(1, "aa.r1", 0, 0);
        assert_eq!(known.lost(1, "aa.r1", 0), Some(Lost { since: 0, pair: None }), "its answer is still being made");
        let second = known.begin(1, "aa.r1", 0, 0);
        assert!(!known.sent(1, "aa.r1", first, pair("aa", 2)));
        assert!(known.sent(1, "aa.r1", second, pair("aa", 3)));
        known.used(1, "aa.a3");
        assert!(!known.sent(1, "aa.r1", first, pair("aa", 2)), "nor after the later one was used");
        known.begin(1, "aa.r1", 0, 0);
        known.refused(1, "aa.r1");
        assert_eq!(known.lost(1, "aa.r1", 0), None);
    }

    #[test]
    fn it_stays_small_and_an_old_style_token_keeps_the_old_rule() {
        let known = LostRenewals::default();
        for n in 0..40 {
            renewed(&known, &format!("c{n}"), 1, 0);
        }
        assert_eq!(known.known().accounts[&1].len(), PER_ACCOUNT);
        assert_eq!(known.lost(1, "c0.r1", 1), None);
        assert!(known.lost(1, "c39.r1", 1).is_some());
        let tries: Vec<_> = (0..40).map(|n| known.begin(3, &format!("d{n}.r1"), 0, 0)).collect();
        for (n, attempt) in tries.into_iter().enumerate() {
            assert!(known.sent(3, &format!("d{n}.r1"), attempt, pair("dd", 2)), "many at the same moment all get their answer");
        }
        let attempt = known.begin(1, "no-sign-in", 0, 0);
        assert!(known.sent(1, "no-sign-in", attempt, pair("dd", 2)));
        assert_eq!(known.lost(1, "no-sign-in", 1), None);
        known.begin(2, "ee.r1", 2 * REMEMBERED_SECONDS, 2 * REMEMBERED_SECONDS);
        assert_eq!(known.known().accounts.len(), 1, "a day later nothing is left of the others");
    }
}
