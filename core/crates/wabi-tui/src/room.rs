//! What this terminal knows of a room and what it still has to ask the server.
//!
//! The live feed brings what happens. On top of it the terminal asks now and then, because a
//! feed can miss something: a small question for newer messages, and rarely the whole room.

use crate::app::Message;

/// With a live feed, one small question a minute makes sure that it still works.
const LIVE_CHECK_MS: u64 = 60_000;
/// The whole room, for deletions and edits that nobody told us about.
const WHOLE_ROOM_LIVE_MS: u64 = 5 * 60_000;
/// Without a live feed nothing else shows them.
pub const WHOLE_ROOM_MS: u64 = 60_000;

/// What to ask the server for, if anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Check {
    Nothing,
    New,
    WholeRoom,
}

/// All times in ms since the epoch.
pub struct CheckClock {
    pub now: u64,
    /// The live feed is up and tells us things.
    pub live: bool,
    pub last_check: u64,
    /// When the last whole room arrived; 0 when none did.
    pub whole_at: u64,
    /// How often to ask while live is down (`:poll`).
    pub poll_every: u64,
    /// How many questions in a row came to nothing.
    pub failures: u32,
}

pub fn due_check(c: &CheckClock) -> Check {
    let since = |then: u64| c.now.saturating_sub(then);
    // A room the server refuses is not asked for every three seconds while live is up.
    let pace = match c.live {
        true => c.poll_every.max(LIVE_CHECK_MS.min(c.poll_every << c.failures.min(6))),
        false => c.poll_every,
    };
    if since(c.last_check) < pace {
        Check::Nothing
    } else if since(c.whole_at) >= if c.live { WHOLE_ROOM_LIVE_MS } else { WHOLE_ROOM_MS } {
        Check::WholeRoom
    } else if c.live && since(c.last_check) < LIVE_CHECK_MS {
        Check::Nothing
    } else {
        Check::New
    }
}

/// Something that happened in a room, told by the live feed or by the answer to a send.
#[derive(Debug, Clone)]
pub enum Change {
    Came(Message),
    /// An own line got through; its row is already gone.
    Sent(Message),
    Gone(String),
    Edited { id: String, text: String },
    /// The owner emptied the room.
    Cleared,
}

/// A row this terminal wrote and the server has not confirmed. It is nowhere else, so it stays.
pub fn is_own_draft(m: &Message) -> bool {
    m.id.starts_with("local-")
}

/// A message of a room that keeps nothing: only the live connection brings it, and only that
/// says when it is gone. No answer of the server has it.
pub fn is_never_stored(m: &Message) -> bool {
    m.id.starts_with("live_")
}

pub fn apply(rows: &mut Vec<Message>, change: &Change) {
    match change {
        Change::Came(m) | Change::Sent(m) => {
            if !rows.iter().any(|known| known.id == m.id) {
                if matches!(change, Change::Came(_)) {
                    drop_unsent_copy(rows, m);
                }
                rows.push(m.clone());
                put_in_order(rows);
            }
        }
        Change::Gone(id) => rows.retain(|m| &m.id != id),
        Change::Edited { id, text } => {
            if let Some(m) = rows.iter_mut().find(|m| &m.id == id) {
                m.encrypted = crate::api::is_ciphertext(text);
                m.text = text.clone();
            }
        }
        Change::Cleared => rows.retain(is_own_draft),
    }
}

/// By time, and what is on its way to the server at the end.
fn put_in_order(rows: &mut [Message]) {
    rows.sort_by_key(|m| (is_own_draft(m) && !m.failed, m.timestamp));
}

/// A send whose answer got lost looks failed here, and then the same words arrive from the server.
fn drop_unsent_copy(rows: &mut Vec<Message>, arrived: &Message) {
    /// The two clocks need not agree.
    const CLOCKS_MS: i64 = 2 * 60_000;
    let same = |m: &Message| is_own_draft(m) && m.sender_id == arrived.sender_id && m.text == arrived.text;
    // Typed twice, and one of them is still on its way: then it is that one.
    if rows.iter().any(|m| same(m) && !m.failed) {
        return;
    }
    let copy = rows.iter().position(|m| same(m) && arrived.timestamp >= m.timestamp - CLOCKS_MS);
    if let Some(copy) = copy {
        rows.remove(copy);
    }
}

#[derive(Debug)]
struct Asked {
    /// Answers carry the number of their question. One from before somebody signed out counts for nothing.
    number: u64,
    whole: bool,
    /// What happened since we asked. The answer may be older than that.
    meanwhile: Vec<Change>,
    /// Ask once more when the answer is here, for the whole room or not.
    again: Option<bool>,
    /// A look whether the live feed still tells us things.
    testing_live: bool,
}

/// The questions about one room.
#[derive(Debug, Default)]
pub struct Loading {
    /// The newest message an answer brought. Live rows don't move it: one before them may be missing.
    newest: Option<String>,
    pub whole_at: u64,
    pub failures: u32,
    asked: Option<Asked>,
}

/// What the server said to question `number`: the whole room, or what is newer.
#[derive(Debug)]
pub struct Answer {
    pub number: u64,
    pub whole: bool,
    pub came: Vec<Message>,
}

/// What came of an answer.
pub struct Outcome {
    pub ask_again: Option<bool>,
    /// The live feed is up but did not tell us about something.
    pub live_is_deaf: bool,
}

impl Loading {
    /// Notes a question and says what to send: `Some(None)` for the whole room, `Some(after)` for what
    /// is newer. `None` while an answer is still on its way: on a slow line it comes first. With
    /// `fresh` that answer could be too old, so the question follows it.
    pub fn ask(&mut self, number: u64, whole: bool, fresh: bool, testing_live: bool) -> Option<Option<String>> {
        if let Some(asked) = &mut self.asked {
            if fresh || (whole && !asked.whole) {
                asked.again = Some(whole || asked.again == Some(true));
            }
            return None;
        }
        let after = if whole { None } else { self.newest.clone() };
        let whole = after.is_none();
        if whole {
            // Counts once it is here.
            self.whole_at = 0;
        }
        self.asked = Some(Asked { number, whole, meanwhile: Vec::new(), again: None, testing_live });
        Some(after)
    }

    #[cfg(test)]
    pub fn whole_room_is_coming(&self) -> bool {
        self.asked.as_ref().is_some_and(|asked| asked.whole)
    }

    fn take_question(&mut self, number: u64) -> Option<Asked> {
        if self.asked.as_ref()?.number == number { self.asked.take() } else { None }
    }

    pub fn note(&mut self, change: &Change) {
        if matches!(change, Change::Cleared) {
            self.newest = None;
        }
        if let Some(asked) = &mut self.asked {
            asked.meanwhile.push(change.clone());
        }
    }

    /// `None` when nobody here asked: the answer belongs to a sign-in that is over. `live`: the
    /// connection that brought the never-stored messages is still up and would say when they are gone.
    pub fn answered(&mut self, rows: &mut Vec<Message>, answer: Answer, live: bool, now: u64) -> Option<Outcome> {
        let Answer { number, whole, came } = answer;
        let asked = self.take_question(number)?;
        self.failures = 0;
        if whole {
            self.whole_at = now;
            self.newest = None;
        }
        if let Some(last) = came.last() {
            self.newest = Some(last.id.clone());
        }
        let unknown = |rows: &[Message], m: &Message| !rows.iter().any(|known| known.id == m.id);
        let mut live_is_deaf = false;
        if whole {
            for m in came.iter().filter(|m| unknown(rows, m)).cloned().collect::<Vec<_>>() {
                drop_unsent_copy(rows, &m);
            }
            rows.retain(|m| is_own_draft(m) || (live && is_never_stored(m)));
            rows.extend(came);
            put_in_order(rows);
        } else {
            live_is_deaf = asked.testing_live && came.iter().any(|m| unknown(rows, m));
            for m in came {
                apply(rows, &Change::Came(m));
            }
        }
        for change in &asked.meanwhile {
            apply(rows, change);
        }
        Some(Outcome { ask_again: asked.again, live_is_deaf })
    }

    /// The question came to nothing. The next one comes with the clock.
    pub fn failed(&mut self, number: u64) -> bool {
        let Some(asked) = self.take_question(number) else { return false };
        self.failures += 1;
        if asked.again == Some(true) {
            self.whole_at = 0;
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, timestamp: i64) -> Message {
        Message {
            id: id.into(),
            channel_id: "ch_1".into(),
            sender_id: 9,
            sender_name: "avery".into(),
            text: format!("text of {id}"),
            timestamp,
            message_type: "text".into(),
            encrypted: false,
            failed: false,
            file_names: Vec::new(),
        }
    }

    fn ids(rows: &[Message]) -> Vec<&str> {
        rows.iter().map(|m| m.id.as_str()).collect()
    }

    fn answer(whole: bool, came: Vec<Message>) -> Answer {
        Answer { number: 1, whole, came }
    }

    /// A room that was loaded with these rows.
    fn loaded(rows: &[Message]) -> (Loading, Vec<Message>) {
        let (mut loading, mut screen) = (Loading::default(), Vec::new());
        assert_eq!(loading.ask(1, false, false, false), Some(None), "the first question is for the whole room");
        loading.answered(&mut screen, answer(true, rows.to_vec()), true, 1).expect("asked");
        (loading, screen)
    }

    #[test]
    fn a_live_room_is_asked_about_once_a_minute_and_loaded_every_five() {
        const T: u64 = 10_000_000;
        let clock = |live, asked, whole| CheckClock { now: T, live, last_check: T - asked, whole_at: T - whole, poll_every: 3000, failures: 0 };
        assert_eq!(due_check(&clock(true, 59_000, 59_000)), Check::Nothing);
        assert_eq!(due_check(&clock(true, 60_000, 60_000)), Check::New);
        // However much is going on: only the time since the last whole room counts.
        assert_eq!(due_check(&clock(true, 4_000, 300_000)), Check::WholeRoom);
        assert_eq!(due_check(&clock(true, 2_000, 300_000)), Check::Nothing);
        // It never arrived: again at the usual pace, live or not.
        assert_eq!(due_check(&CheckClock { whole_at: 0, ..clock(true, 3_000, 0) }), Check::WholeRoom);
        // The server refuses it: less and less often, a minute apart at the most.
        let refused = |asked, failures| CheckClock { whole_at: 0, failures, ..clock(true, asked, 0) };
        assert_eq!(due_check(&refused(5_000, 1)), Check::Nothing);
        assert_eq!(due_check(&refused(6_000, 1)), Check::WholeRoom);
        assert_eq!(due_check(&refused(59_000, 90)), Check::Nothing);
        assert_eq!(due_check(&refused(60_000, 90)), Check::WholeRoom);
        // Live is down.
        assert_eq!(due_check(&CheckClock { failures: 9, ..clock(false, 3_000, 9_000) }), Check::New);
        assert_eq!(due_check(&clock(false, 2_000, 2_000)), Check::Nothing);
        assert_eq!(due_check(&clock(false, 3_000, 9_000)), Check::New);
        assert_eq!(due_check(&clock(false, 3_000, 60_000)), Check::WholeRoom);
        // An e-ink preset that asks even more rarely keeps its pace.
        assert_eq!(due_check(&CheckClock { poll_every: 120_000, ..clock(true, 90_000, 90_000) }), Check::Nothing);
    }

    #[test]
    fn a_live_row_or_an_own_line_does_not_hide_what_came_before_it() {
        let (mut loading, mut rows) = loaded(&[row("m1", 1)]);
        // m2 was missed; m3 came live or as the answer to a send.
        apply(&mut rows, &Change::Came(row("m3", 3)));
        assert_eq!(loading.ask(1, false, false, false), Some(Some("m1".into())));
        loading.answered(&mut rows, answer(false, vec![row("m2", 2), row("m3", 3)]), true, 2).expect("asked");
        assert_eq!(ids(&rows), ["m1", "m2", "m3"]);
        assert_eq!(loading.ask(1, false, false, false), Some(Some("m3".into())));
    }

    #[test]
    fn an_older_answer_does_not_undo_what_happened_meanwhile() {
        let (mut loading, mut rows) = loaded(&[row("m1", 1), row("m2", 2)]);
        assert_eq!(loading.ask(1, true, false, false), Some(None));
        for change in [
            Change::Came(row("m3", 3)),
            Change::Gone("m1".into()),
            Change::Edited { id: "m2".into(), text: "better".into() },
        ] {
            loading.note(&change);
            apply(&mut rows, &change);
        }
        loading.answered(&mut rows, answer(true, vec![row("m1", 1), row("m2", 2)]), true, 2).expect("asked");
        assert_eq!(ids(&rows), ["m2", "m3"]);
        assert_eq!(rows[0].text, "better");
        // m3 was not in an answer yet, so the next question starts before it.
        assert_eq!(loading.ask(1, false, false, false), Some(Some("m2".into())));
    }

    #[test]
    fn an_emptied_room_is_empty_and_keeps_the_unsent_line() {
        let (mut loading, mut rows) = loaded(&[row("m1", 1)]);
        rows.push(row("local-5", 5));
        assert!(loading.ask(1, false, false, false).is_some());
        loading.note(&Change::Cleared);
        apply(&mut rows, &Change::Cleared);
        assert_eq!(ids(&rows), ["local-5"]);
        loading.answered(&mut rows, answer(false, vec![row("m2", 2)]), true, 2).expect("asked");
        assert_eq!(ids(&rows), ["local-5"], "the answer was from before");
    }

    #[test]
    fn the_next_question_waits_for_the_answer() {
        let (mut loading, mut rows) = loaded(&[row("m1", 1)]);
        assert!(loading.ask(1, false, false, false).is_some());
        assert_eq!(loading.ask(1, false, false, false), None);
        assert_eq!(loading.answered(&mut rows, answer(false, vec![]), true, 2).expect("asked").ask_again, None);
        // Reconnected meanwhile, and somebody wanted the whole room.
        assert!(loading.ask(1, false, false, false).is_some());
        assert_eq!(loading.ask(1, true, false, false), None);
        assert_eq!(loading.ask(1, false, true, false), None);
        assert_eq!(loading.answered(&mut rows, answer(false, vec![]), true, 3).expect("asked").ask_again, Some(true));
        assert!(loading.answered(&mut rows, answer(true, vec![row("x", 1)]), true, 4).is_none(), "nobody asked");
        assert_eq!(ids(&rows), ["m1"]);
    }

    #[test]
    fn a_whole_room_counts_once_it_arrived() {
        let (mut loading, _) = loaded(&[row("m1", 1)]);
        assert_eq!(loading.whole_at, 1);
        assert_eq!(loading.ask(1, true, false, false), Some(None));
        assert!(loading.failed(1));
        assert_eq!(loading.whole_at, 0);
        assert!(!loading.failed(1));
        // Reconnected while a small question was on its way that then failed.
        let (mut loading, _) = loaded(&[row("m1", 1)]);
        assert!(loading.ask(1, false, false, false).is_some());
        assert_eq!(loading.ask(1, true, true, false), None);
        assert!(loading.failed(1));
        assert_eq!((loading.whole_at, loading.failures), (0, 1));
    }

    #[test]
    fn a_live_feed_that_misses_something_is_noticed() {
        let (mut loading, mut rows) = loaded(&[row("m1", 1)]);
        apply(&mut rows, &Change::Came(row("m2", 2)));
        loading.ask(1, false, false, true);
        assert!(!loading.answered(&mut rows, answer(false, vec![row("m2", 2)]), true, 2).expect("asked").live_is_deaf);
        loading.ask(1, false, false, true);
        assert!(loading.answered(&mut rows, answer(false, vec![row("m3", 3)]), true, 3).expect("asked").live_is_deaf);
    }

    #[test]
    fn a_line_that_got_through_after_all_is_not_there_twice() {
        let mut lost = row("local-5", 5);
        (lost.failed, lost.text) = (true, "hello".into());
        let mut arrived = row("m2", 6);
        arrived.text = "hello".into();
        for whole in [true, false] {
            let (mut loading, mut rows) = loaded(&[row("m1", 1)]);
            rows.push(lost.clone());
            assert!(loading.ask(1, whole, false, false).is_some());
            let came = if whole { vec![row("m1", 1), arrived.clone()] } else { vec![arrived.clone()] };
            loading.answered(&mut rows, answer(whole, came), true, 2).expect("asked");
            assert_eq!(ids(&rows), ["m1", "m2"]);
        }
        // Somebody else's same words leave it alone.
        let (_, mut rows) = loaded(&[lost.clone()]);
        apply(&mut rows, &Change::Came(Message { sender_id: 3, ..arrived }));
        assert_eq!(ids(&rows), ["local-5", "m2"]);
    }

    #[test]
    fn the_same_words_typed_twice_are_two_lines() {
        let same = |id: &str, failed| Message { text: "+1".into(), failed, ..row(id, 5) };
        // The first is on its way, the second was refused. The first arrives live, then its answer.
        let mut rows = vec![same("local-1", false), same("local-2", true)];
        apply(&mut rows, &Change::Came(same("m1", false)));
        assert!(rows.iter().any(|m| m.id == "local-2"));
        // Or the answer comes first; the caller has taken the row away.
        let mut rows = vec![same("local-2", true)];
        apply(&mut rows, &Change::Sent(same("m1", false)));
        assert_eq!(ids(&rows), ["local-2", "m1"]);
    }

    #[test]
    fn messages_that_are_never_stored_stay_while_the_connection_that_brought_them_is_up() {
        let (mut loading, mut rows) = loaded(&[]);
        for change in [Change::Came(row("live_a", 1)), Change::Came(row("live_b", 2)), Change::Gone("live_a".into())] {
            apply(&mut rows, &change);
        }
        assert_eq!(loading.ask(1, false, false, false), Some(None));
        loading.answered(&mut rows, answer(true, vec![]), true, 2).expect("asked");
        assert_eq!(ids(&rows), ["live_b"]);
        assert_eq!(loading.ask(1, false, false, false), Some(None));
        loading.answered(&mut rows, answer(true, vec![]), false, 3).expect("asked");
        assert!(rows.is_empty(), "nobody would say when it is gone");
    }

    #[test]
    fn an_answer_to_somebody_elses_question_counts_for_nothing() {
        let (mut loading, mut rows) = (Loading::default(), Vec::new());
        assert!(loading.ask(2, true, false, false).is_some());
        assert!(loading.answered(&mut rows, answer(true, vec![row("secret", 1)]), true, 1).is_none());
        assert!(!loading.failed(1));
        assert!(rows.is_empty());
        let own = Answer { number: 2, ..answer(true, vec![row("m1", 1)]) };
        assert!(loading.answered(&mut rows, own, true, 1).is_some());
        assert_eq!(ids(&rows), ["m1"]);
    }
}
