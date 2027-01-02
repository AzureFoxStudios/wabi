//! Commands that were saved and may come again.
//!
//! An app that got no answer sends its message once more. It cannot know that
//! the first one was saved, so it sends the same key, and the second one is
//! recognized here. Only in memory: a restart forgets them, and a message sent
//! again after one is recognized by its own id.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

const REMEMBERED: Duration = Duration::from_secs(24 * 60 * 60);

/// More than this many are not remembered: the oldest go first. With all of
/// them this takes about seven megabytes.
const MOST: usize = 100_000;

#[derive(Default)]
pub(super) struct Repeats {
    known: HashMap<Name, u64>,
    /// In the order they came, which is also the order they are forgotten in.
    order: VecDeque<(Instant, Name)>,
    /// How many at the end of `order` belong to the group that is not saved yet.
    unsaved: usize,
}

/// Who did it, and the key: 16 bytes of their hash.
type Name = [u8; 16];

impl Repeats {
    pub(super) fn name(caller_user_id: u64, key: &str) -> Name {
        let mut hash = blake3::Hasher::new();
        hash.update(&caller_user_id.to_le_bytes()).update(key.as_bytes());
        let mut name = Name::default();
        name.copy_from_slice(&hash.finalize().as_bytes()[..16]);
        name
    }

    /// The number the command got the first time.
    pub(super) fn find(&mut self, name: Name) -> Option<u64> {
        self.forget_old(Instant::now());
        self.known.get(&name).copied()
    }

    pub(super) fn add(&mut self, name: Name, commit_seq: u64) {
        while self.order.len() >= MOST && self.forget_oldest() {}
        self.known.insert(name, commit_seq);
        self.order.push_back((Instant::now(), name));
        self.unsaved += 1;
    }

    /// The group is saved.
    pub(super) fn keep(&mut self) {
        self.unsaved = 0;
    }

    /// The group was not saved: none of its commands happened.
    pub(super) fn give_up(&mut self) {
        for _ in 0..std::mem::take(&mut self.unsaved) {
            if let Some((_, name)) = self.order.pop_back() {
                self.known.remove(&name);
            }
        }
    }

    fn forget_old(&mut self, now: Instant) {
        while self.order.front().is_some_and(|(came, _)| now.duration_since(*came) >= REMEMBERED) {
            self.forget_oldest();
        }
    }

    fn forget_oldest(&mut self) -> bool {
        // The ones of the open group stay: `give_up` counts on them.
        if self.order.len() <= self.unsaved {
            return false;
        }
        if let Some((_, name)) = self.order.pop_front() {
            self.known.remove(&name);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_belongs_to_one_account() {
        let mut repeats = Repeats::default();
        repeats.add(Repeats::name(1, "k"), 7);
        repeats.keep();
        assert_eq!(repeats.find(Repeats::name(1, "k")), Some(7));
        assert_eq!(repeats.find(Repeats::name(2, "k")), None);
        assert_eq!(repeats.find(Repeats::name(1, "other")), None);
    }

    #[test]
    fn a_group_that_was_not_saved_is_forgotten() {
        let mut repeats = Repeats::default();
        repeats.add(Repeats::name(1, "saved"), 1);
        repeats.keep();
        repeats.add(Repeats::name(1, "lost"), 2);
        repeats.give_up();
        assert_eq!(repeats.find(Repeats::name(1, "lost")), None);
        assert_eq!(repeats.find(Repeats::name(1, "saved")), Some(1));
    }

    #[test]
    fn they_are_forgotten_after_a_day_and_never_become_too_many() {
        let mut repeats = Repeats::default();
        for n in 0..(MOST as u64 + 10) {
            repeats.add(Repeats::name(n, "k"), n);
            repeats.keep();
        }
        assert_eq!((repeats.order.len(), repeats.known.len()), (MOST, MOST));
        assert_eq!(repeats.find(Repeats::name(9, "k")), None);
        assert_eq!(repeats.find(Repeats::name(10, "k")), Some(10));
        repeats.forget_old(Instant::now() + REMEMBERED);
        assert_eq!((repeats.order.len(), repeats.known.len()), (0, 0));
    }
}
