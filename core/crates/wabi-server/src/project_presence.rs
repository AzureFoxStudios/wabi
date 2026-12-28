//! Who says they are at work in a Project right now.
//!
//! Only what somebody said themselves, and only while they keep saying it. Nothing
//! here is guessed from messages, clicks or a card. In memory only: after a restart
//! nobody has said anything yet, which is true.
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};

/// An AI that has not said it again for this long may have stopped.
pub const FRESH_MICROS: i64 = 10 * 60 * 1_000_000;
/// A person says it once and then has their hands full.
pub const FRESH_MICROS_OF_PEOPLE: i64 = 2 * 60 * 60 * 1_000_000;
/// After this the note says nothing useful any more.
const KEEP_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
const MOST_PER_PROJECT: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Doing {
    Working,
    /// Cannot go on without a person.
    NeedsPerson,
    /// Waits for other work, a build or a delivery.
    Waiting,
    /// Has time for something.
    Free,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckIn {
    pub user_id: i64,
    pub by_ai: bool,
    pub state: Doing,
    pub task_id: Option<String>,
    pub note: String,
    /// How many more cards they could take.
    pub free_for: Option<u32>,
    /// Since when they say this.
    pub since_micros: i64,
    pub heard_at_micros: i64,
}

impl CheckIn {
    /// Until when this counts as said just now.
    pub fn fresh_until(&self) -> i64 {
        self.heard_at_micros + if self.by_ai { FRESH_MICROS } else { FRESH_MICROS_OF_PEOPLE }
    }
}

#[derive(Default)]
pub struct ProjectPresence {
    rooms: Mutex<HashMap<String, HashMap<i64, CheckIn>>>,
}

impl ProjectPresence {
    fn with<T>(&self, room: &str, now: i64, work: impl FnOnce(&mut HashMap<i64, CheckIn>) -> T) -> T {
        let mut rooms = self.rooms.lock().unwrap_or_else(|e| e.into_inner());
        let here = rooms.entry(room.to_owned()).or_default();
        here.retain(|_, row| now - row.heard_at_micros <= KEEP_MICROS);
        let out = work(here);
        if here.is_empty() {
            rooms.remove(room);
        }
        out
    }

    /// `false` when the Project has no place for one more.
    pub fn say(&self, room: &str, mut row: CheckIn) -> bool {
        self.with(room, row.heard_at_micros, |here| {
            if let Some(old) = here.get(&row.user_id).filter(|old| (old.state, &old.task_id, &old.note) == (row.state, &row.task_id, &row.note) && row.heard_at_micros <= old.fresh_until()) {
                row.since_micros = old.since_micros;
            } else if !here.contains_key(&row.user_id) && here.len() >= MOST_PER_PROJECT {
                return false;
            }
            here.insert(row.user_id, row);
            true
        })
    }

    pub fn stop(&self, room: &str, user: i64, now: i64) {
        self.with(room, now, |here| here.remove(&user));
    }

    /// Whoever was heard last comes first.
    pub fn list(&self, room: &str, now: i64) -> Vec<CheckIn> {
        let mut rows: Vec<_> = self.with(room, now, |here| here.values().cloned().collect());
        rows.sort_by_key(|row| (std::cmp::Reverse(row.heard_at_micros), row.user_id));
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(user: i64, note: &str, at: i64) -> CheckIn {
        CheckIn { user_id: user, by_ai: true, state: Doing::Working, task_id: None, note: note.into(), free_for: None, since_micros: at, heard_at_micros: at }
    }

    #[test]
    fn saying_it_again_keeps_the_start_and_silence_ends_it() {
        let all = ProjectPresence::default();
        all.say("a", row(1, "Digging", 10));
        all.say("a", row(1, "Digging", 20));
        assert_eq!((all.list("a", 20)[0].since_micros, all.list("a", 20)[0].heard_at_micros), (10, 20));
        all.say("a", row(1, "Digging", 21 + FRESH_MICROS));
        assert_eq!(all.list("a", 21 + FRESH_MICROS)[0].since_micros, 21 + FRESH_MICROS, "after a silence it is a new start");
        all.say("a", row(2, "Sowing", 22 + FRESH_MICROS));
        assert_eq!(all.list("a", 22 + FRESH_MICROS).iter().map(|row| row.user_id).collect::<Vec<_>>(), [2, 1]);
        assert!(CheckIn { by_ai: false, ..row(1, "x", 0) }.fresh_until() > row(1, "x", 0).fresh_until());
        assert!(all.list("b", 20).is_empty(), "another Project hears nothing");
        all.stop("a", 2, 23 + FRESH_MICROS);
        assert_eq!(all.list("a", 23 + FRESH_MICROS).len(), 1);
        assert!(all.list("a", 22 + FRESH_MICROS + KEEP_MICROS).is_empty());
    }

    #[test]
    fn one_project_keeps_a_bounded_number() {
        let all = ProjectPresence::default();
        for user in 0..MOST_PER_PROJECT as i64 {
            assert!(all.say("a", row(user, "x", 1)));
        }
        assert!(!all.say("a", row(9_999, "x", 1)));
        assert!(all.say("a", row(3, "y", 2)), "who is there can go on");
    }
}
