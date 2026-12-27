//! What bots lately said in chat, so that AIs answering each other come to an end.
//!
//! Each bot answers another AI's message once, within the owner's four limits (`Limits`). To
//! a person's message it may send a few posts (`POSTS_TO_A_PERSON`): "I am on it", then the
//! answer. The first of them meets no limit; the others are held to all but the wait for a
//! person. Posts that the owner allowed without a call are only counted.
//!
//! All of it is in memory. A restart forgets it, and that stops conversations between AIs
//! instead of freeing them: a bot message this process did not see being posted has no known
//! place in a conversation, and no AI may answer it. The wait for a person is counted from the
//! stored messages as well (`Floor`), so it goes on across a restart.
//!
//! The mutex is never held across an await and nothing under it reads a file.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Mutex, MutexGuard},
};

use crate::bot_policy::TRIGGER_MAX_AGE_MICROS;

/// The most the owner can set for the chain and for the wait for a person.
pub const MAX_IN_A_ROW: u32 = 100;
/// The most the owner can set for the two budgets.
pub const MAX_PER_MINUTE: u32 = 600;
/// How many posts one bot may send to one message of a person.
const POSTS_TO_A_PERSON: usize = 5;
/// How many times a minute one bot may ask whether it may answer.
pub const CHECKS_PER_MINUTE: usize = 60;
const MINUTE_MICROS: i64 = 60 * 1_000_000;
const MAX_KNOWN_POSTS: usize = 100_000;

pub const ANSWERED: &str = "This bot already answered that message";
pub const ANSWERED_ENOUGH: &str = "This bot already answered that message five times; a person has to call it again";
pub const TOO_LONG: &str = "This AI conversation has gone on long enough; a person has to call an AI again";
pub const WAIT_FOR_PERSON: &str = "Waiting for a person to write here; AIs have posted enough in a row";
pub const ROOM_BUDGET: &str = "This AI has posted too often in this room; wait a minute";
pub const SERVER_BUDGET: &str = "This AI has posted too often; wait a minute";

/// The owner's limits for an AI that answers an AI.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    /// Answers of all bots together that lead back to one person's message.
    pub chain_depth: u32,
    /// Bot posts in a room since a registered member last wrote there.
    pub floor_posts: u32,
    pub room_posts_per_minute: u32,
    pub server_posts_per_minute: u32,
}

impl Limits {
    pub const DEFAULT: Self = Self { chain_depth: 10, floor_posts: 10, room_posts_per_minute: 6, server_posts_per_minute: 30 };
    /// What holds while the settings cannot be read.
    pub const STRICT: Self = Self { chain_depth: 1, floor_posts: 1, room_posts_per_minute: 1, server_posts_per_minute: 1 };

    /// `None` unless all four are there and in range.
    pub fn read(stored: &serde_json::Value) -> Option<Self> {
        let limits: Self = stored.is_object().then(|| serde_json::from_value(stored.clone()).ok()).flatten()?;
        let in_range = (1..=MAX_IN_A_ROW).contains(&limits.chain_depth)
            && (1..=MAX_IN_A_ROW).contains(&limits.floor_posts)
            && (1..=MAX_PER_MINUTE).contains(&limits.room_posts_per_minute)
            && (1..=MAX_PER_MINUTE).contains(&limits.server_posts_per_minute);
        in_range.then_some(limits)
    }
}

/// What the stored messages of a room say about whose turn it is, read before the message lock.
#[derive(Clone, Debug, Default)]
pub struct Floor {
    /// `BotConversations::posts_so_far`, asked before the messages were read.
    pub posts_so_far: u64,
    /// When a registered member last wrote, as far as the messages read go.
    pub person_at: Option<i64>,
    /// When each bot post among those messages was written.
    pub bot_posts: Vec<i64>,
    /// The oldest message read, when there may be older ones.
    pub older_than: Option<i64>,
}

impl Floor {
    /// Says nothing about whose turn it is, so AIs wait.
    pub fn unknown() -> Self {
        Self { older_than: Some(i64::MAX), ..Self::default() }
    }
}

/// What a bot's post answers.
#[derive(Clone, Copy, Debug)]
pub enum Call<'a> {
    /// Nothing: allowed without a call.
    None,
    /// Allowed without a call, but it names an AI's message.
    UnlimitedAnswerToAi(&'a str),
    /// A person's message that calls the bot. The limits are for what follows the first answer.
    Person { message: &'a str, at: i64, limits: Limits },
    /// An AI's message that calls the bot.
    Ai { message: &'a str, at: i64, limits: Limits, floor: &'a Floor },
}

#[derive(Default)]
struct Room {
    /// Bot posts stored so far. Never goes down.
    stored: u64,
    /// Bot posts being stored now.
    pending: u64,
    /// The latest bot posts: (place, time).
    posts: VecDeque<(u64, i64)>,
    /// When a registered member last wrote, as seen so far. Kept when the message is removed.
    person_at: Option<i64>,
}

#[derive(Default)]
struct Data {
    next_place: u64,
    /// (bot, message) -> the places that answer it.
    answers: HashMap<(u64, String), Vec<u64>>,
    answers_end: VecDeque<(i64, (u64, String), u64)>,
    /// Bot message -> the conversation it belongs to, named after the person's message
    /// that began it. An answer can call several AIs, so a conversation can branch.
    talk_of: HashMap<String, String>,
    talk_of_end: VecDeque<(i64, String)>,
    /// Conversation -> bot posts in it, over all branches, and until when it is kept.
    talks: HashMap<String, (u32, i64)>,
    talks_end: VecDeque<(i64, String)>,
    rooms: HashMap<String, Room>,
    /// Bot -> its posts of the last minute: (place, time, room).
    minute: HashMap<u64, VecDeque<(u64, i64, String)>>,
    checks: HashMap<u64, VecDeque<i64>>,
}

impl Data {
    fn forget_old(&mut self, now: i64) {
        while self.answers_end.front().is_some_and(|(end, ..)| *end < now) {
            let (_, key, place) = self.answers_end.pop_front().expect("just seen");
            self.forget_answer(&key, place);
        }
        while self.talk_of_end.len() > MAX_KNOWN_POSTS || self.talk_of_end.front().is_some_and(|(end, _)| *end < now) {
            let (_, message) = self.talk_of_end.pop_front().expect("just seen");
            self.talk_of.remove(&message);
        }
        while self.talks_end.front().is_some_and(|(end, _)| *end < now) {
            let (_, talk) = self.talks_end.pop_front().expect("just seen");
            // Every post in it kept it longer.
            if self.talks.get(&talk).is_some_and(|(_, end)| *end < now) {
                self.talks.remove(&talk);
            }
        }
    }

    fn forget_answer(&mut self, key: &(u64, String), place: u64) {
        if let Some(places) = self.answers.get_mut(key) {
            places.retain(|id| *id != place);
            if places.is_empty() {
                self.answers.remove(key);
            }
        }
    }

    /// The conversation a post with this call belongs to; `None` when that is not known.
    fn talk(&self, call: Call<'_>) -> Option<String> {
        match call {
            // It begins one of its own. No message id has a space in it.
            Call::None => Some(format!("post {}", self.next_place)),
            Call::Person { message, .. } => Some(message.to_owned()),
            Call::UnlimitedAnswerToAi(message) | Call::Ai { message, .. } => self.talk_of.get(message).cloned(),
        }
    }

    /// Why the post is refused, if it is.
    fn look(&mut self, bot: u64, room: &str, call: Call<'_>, now: i64) -> Result<(), &'static str> {
        let answers = |message: &str| self.answers.get(&(bot, message.to_owned())).map_or(0, Vec::len);
        let (limits, floor) = match call {
            Call::None | Call::UnlimitedAnswerToAi(_) => return Ok(()),
            Call::Person { message, limits, .. } => match answers(message) {
                0 => return Ok(()),
                sent if sent < POSTS_TO_A_PERSON => (limits, None),
                _ => return Err(ANSWERED_ENOUGH),
            },
            Call::Ai { message, .. } if answers(message) > 0 => return Err(ANSWERED),
            Call::Ai { limits, floor, .. } => (limits, Some(floor)),
        };
        let posts = self.talk(call).and_then(|talk| self.talks.get(&talk)).map_or(u32::MAX, |(posts, _)| *posts);
        if posts >= limits.chain_depth {
            return Err(TOO_LONG);
        }
        let recent = self.minute.get(&bot);
        let recent = || recent.into_iter().flatten().filter(|(_, at, _)| *at > now - MINUTE_MICROS);
        if recent().filter(|(_, _, place)| place == room).count() >= limits.room_posts_per_minute as usize {
            return Err(ROOM_BUDGET);
        }
        if recent().count() >= limits.server_posts_per_minute as usize {
            return Err(SERVER_BUDGET);
        }
        // Last, because `ai_talk` does not read the messages for an answer refused above.
        if floor.is_some_and(|floor| self.in_a_row(room, floor, now) >= u64::from(limits.floor_posts)) {
            return Err(WAIT_FOR_PERSON);
        }
        Ok(())
    }

    /// Bot posts in the room since a registered member last wrote.
    fn in_a_row(&mut self, room: &str, floor: &Floor, now: i64) -> u64 {
        let room = self.rooms.entry(room.to_owned()).or_default();
        room.person_at = room.person_at.max(floor.person_at);
        let person_at = room.person_at.unwrap_or(i64::MIN);
        // Not seen among the messages read: guests may have pushed out any number of bot posts.
        // Nor can be told what came after a message from the future: the clock went back.
        if person_at > now || floor.older_than.is_some_and(|oldest| person_at < oldest) {
            return u64::MAX;
        }
        let stored = floor.bot_posts.iter().filter(|at| **at > person_at).count() as u64;
        // One stored just before the messages were read may be counted twice: too strict for a moment, never too loose.
        let since_read = room.stored.saturating_sub(floor.posts_so_far).saturating_add(room.pending);
        // Also what was removed or has expired since.
        let seen = room.posts.iter().filter(|(_, at)| *at > person_at).count() as u64;
        stored.saturating_add(since_read).max(seen)
    }
}

/// See the module text.
#[derive(Default)]
pub struct BotConversations(Mutex<Data>);

impl BotConversations {
    fn data(&self) -> MutexGuard<'_, Data> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The person's message that began the conversation this bot post belongs to. `None` when
    /// an AI began it without a call, or when that is not known.
    pub fn began_with(&self, message: &str) -> Option<String> {
        self.data().talk_of.get(message).filter(|talk| !talk.contains(' ')).cloned()
    }

    /// Bot posts stored in this room. Ask it before reading the messages for a `Floor`.
    pub fn posts_so_far(&self, room: &str) -> u64 {
        self.data().rooms.get(room).map_or(0, |room| room.stored)
    }

    /// What `take` would answer. Takes and counts nothing.
    pub fn look(&self, bot: u64, room: &str, call: Call<'_>, now: i64) -> Result<(), &'static str> {
        let mut data = self.data();
        data.forget_old(now);
        data.look(bot, room, call, now)
    }

    /// Check and take a place in one step, so that two posts cannot share the last one. The
    /// place is given back unless `Place::posted` is called.
    pub fn take(&self, bot: u64, room: &str, call: Call<'_>, now: i64) -> Result<Place<'_>, &'static str> {
        let mut data = self.data();
        data.forget_old(now);
        data.look(bot, room, call, now)?;
        data.next_place += 1;
        let id = data.next_place;
        let talk = data.talk(call);
        if let Some(talk) = &talk {
            let at = match call {
                Call::Person { at, .. } => at,
                _ => now,
            };
            let end = now.max(at).saturating_add(TRIGGER_MAX_AGE_MICROS);
            let entry = data.talks.entry(talk.clone()).or_insert((0, end));
            *entry = (entry.0.saturating_add(1), entry.1.max(end));
            data.talks_end.push_back((end, talk.clone()));
        }
        let answers = match call {
            Call::Person { message, at, .. } | Call::Ai { message, at, .. } => {
                let key = (bot, message.to_owned());
                data.answers.entry(key.clone()).or_default().push(id);
                // As long as the message can still call the bot, also after the clock went back.
                data.answers_end.push_back((now.max(at).saturating_add(TRIGGER_MAX_AGE_MICROS), key.clone(), id));
                Some(key)
            }
            Call::None | Call::UnlimitedAnswerToAi(_) => None,
        };
        let here = data.rooms.entry(room.to_owned()).or_default();
        here.pending += 1;
        here.posts.push_back((id, now));
        let minute = data.minute.entry(bot).or_default();
        minute.retain(|(_, at, _)| *at > now - MINUTE_MICROS);
        minute.push_back((id, now, room.to_owned()));
        Ok(Place { of: self, id, bot, room: room.to_owned(), answers, talk, now, posted: false })
    }

    /// Whether this bot may ask once more; counts the question.
    pub fn may_check(&self, bot: u64, now: i64) -> bool {
        let mut data = self.data();
        let checks = data.checks.entry(bot).or_default();
        checks.retain(|at| *at > now - MINUTE_MICROS);
        if checks.len() >= CHECKS_PER_MINUTE {
            return false;
        }
        checks.push_back(now);
        true
    }
}

/// The place of one post that is being stored. Dropping it gives it back.
#[must_use]
pub struct Place<'a> {
    of: &'a BotConversations,
    id: u64,
    bot: u64,
    room: String,
    answers: Option<(u64, String)>,
    talk: Option<String>,
    now: i64,
    posted: bool,
}

impl Place<'_> {
    /// The post is stored under this id. With an unknown conversation no AI may answer it.
    pub fn posted(mut self, message: &str) {
        self.posted = true;
        let mut data = self.of.data();
        if let Some(room) = data.rooms.get_mut(&self.room) {
            room.pending -= 1;
            room.stored += 1;
            while room.posts.len() > MAX_IN_A_ROW as usize {
                room.posts.pop_front();
            }
        }
        if let Some(talk) = self.talk.take() {
            data.talk_of.insert(message.to_owned(), talk);
            data.talk_of_end.push_back((self.now.saturating_add(TRIGGER_MAX_AGE_MICROS), message.to_owned()));
        }
    }
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        if self.posted {
            return;
        }
        let mut data = self.of.data();
        if let Some(key) = &self.answers {
            data.forget_answer(key, self.id);
        }
        if let Some((posts, _)) = self.talk.as_ref().and_then(|talk| data.talks.get_mut(talk)) {
            *posts -= 1;
        }
        if let Some(room) = data.rooms.get_mut(&self.room) {
            room.pending -= 1;
            room.posts.retain(|(id, _)| *id != self.id);
        }
        if let Some(minute) = data.minute.get_mut(&self.bot) {
            minute.retain(|(id, ..)| *id != self.id);
        }
    }
}

/// Sorts the latest messages of a room, oldest first, for a `Floor`. `read` is how many were
/// asked for. `people` are the registered members among the authors; whoever is neither one of
/// them nor a bot is skipped: a guest, or an account that is gone.
pub fn floor(
    posts_so_far: u64,
    messages: &[(u64, i64)],
    read: usize,
    people: &HashSet<u64>,
    bots: &HashSet<u64>,
) -> Floor {
    Floor {
        posts_so_far,
        person_at: messages.iter().filter(|(author, _)| people.contains(author)).map(|(_, at)| *at).max(),
        bot_posts: messages.iter().filter(|(author, _)| bots.contains(author)).map(|(_, at)| *at).collect(),
        older_than: (messages.len() >= read).then(|| messages.iter().map(|(_, at)| *at).min()).flatten(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECOND: i64 = 1_000_000;
    const WIDE: Limits = Limits { chain_depth: 100, floor_posts: 100, room_posts_per_minute: 600, server_posts_per_minute: 600 };

    fn person(message: &str) -> Call<'_> {
        Call::Person { message, at: 0, limits: WIDE }
    }
    fn ai<'a>(message: &'a str, limits: Limits, floor: &'a Floor) -> Call<'a> {
        Call::Ai { message, at: 0, limits, floor }
    }

    /// "m" is a bot's message in a conversation that has only just begun.
    fn known(talk: &BotConversations) {
        let mut data = talk.data();
        data.talk_of.insert("m".into(), "t".into());
        data.talks.insert("t".into(), (1, i64::MAX));
    }

    #[test]
    fn an_ais_message_is_answered_once_and_a_failed_post_gives_its_place_back() {
        let (talk, floor) = (BotConversations::default(), Floor::default());
        known(&talk);
        let m = ai("m", WIDE, &floor);
        drop(talk.take(1, "r", m, 0).unwrap());
        talk.take(1, "r", m, 0).unwrap().posted("a");
        assert_eq!(talk.look(1, "r", m, 1), Err(ANSWERED));
        assert_eq!(talk.look(2, "r", m, 1), Ok(()), "another bot");
        assert_eq!(talk.look(1, "r", m, TRIGGER_MAX_AGE_MICROS), Err(ANSWERED));
        assert_eq!(talk.look(1, "r", m, TRIGGER_MAX_AGE_MICROS + 1), Ok(()));
        assert!(talk.data().answers.is_empty());
        // A place that is taken counts before the post is stored.
        let taken = talk.take(1, "r", m, 0).unwrap();
        assert_eq!(talk.look(1, "r", m, 0), Err(ANSWERED));
        drop(taken);
        assert_eq!(talk.look(1, "r", m, 0), Ok(()));
    }

    #[test]
    fn a_person_gets_five_posts_and_only_the_first_is_free_of_the_limits() {
        let talk = BotConversations::default();
        let call = |limits| Call::Person { message: "m", at: 0, limits };
        talk.take(1, "r", call(Limits::STRICT), 0).unwrap().posted("a");
        for (limits, why) in [
            (Limits { chain_depth: 1, ..WIDE }, TOO_LONG),
            (Limits { room_posts_per_minute: 1, ..WIDE }, ROOM_BUDGET),
            (Limits { server_posts_per_minute: 1, ..WIDE }, SERVER_BUDGET),
        ] {
            assert_eq!(talk.look(1, "r", call(limits), SECOND), Err(why));
        }
        // Another bot's posts fill the conversation, and its own first answer is still free.
        talk.take(2, "r", call(Limits::STRICT), 0).unwrap().posted("b");
        assert_eq!(talk.look(1, "r", call(Limits { chain_depth: 2, ..WIDE }), SECOND), Err(TOO_LONG));
        let second = talk.take(1, "r", person("m"), SECOND).unwrap();
        for _ in 0..3 {
            talk.take(1, "r", person("m"), SECOND).unwrap().posted("c");
        }
        assert_eq!(talk.look(1, "r", person("m"), SECOND), Err(ANSWERED_ENOUGH));
        // One that is not stored gives back its own place, not the others'.
        drop(second);
        talk.take(1, "r", person("m"), SECOND).unwrap().posted("d");
        assert_eq!(talk.look(1, "r", person("m"), TRIGGER_MAX_AGE_MICROS), Err(ANSWERED_ENOUGH));
        assert_eq!(talk.data().talks["m"].0, 6);
        assert_eq!(talk.look(1, "r", person("m"), TRIGGER_MAX_AGE_MICROS + SECOND + 1), Ok(()));
        assert!(talk.data().answers.is_empty());
    }

    #[test]
    fn the_chain_ends_at_its_limit_and_an_unknown_message_is_never_answered() {
        let talk = BotConversations::default();
        let floor = Floor::default();
        let three = Limits { chain_depth: 3, ..WIDE };
        talk.take(1, "r", person("m"), 0).unwrap().posted("d1");
        talk.take(2, "r", ai("d1", three, &floor), 0).unwrap().posted("d2");
        talk.take(1, "r", ai("d2", three, &floor), 0).unwrap().posted("d3");
        assert_eq!(talk.look(2, "r", ai("d3", three, &floor), 0), Err(TOO_LONG));
        assert_eq!(talk.look(2, "r", ai("unknown", WIDE, &floor), 0), Err(TOO_LONG));
        // What an unlimited bot says on the way does not start the count again.
        talk.take(3, "r", Call::UnlimitedAnswerToAi("d3"), 0).unwrap().posted("d4");
        assert_eq!(talk.look(1, "r", ai("d4", three, &floor), 0), Err(TOO_LONG));
        talk.take(3, "r", Call::UnlimitedAnswerToAi("unknown"), 0).unwrap().posted("x");
        assert_eq!(talk.look(1, "r", ai("x", WIDE, &floor), 0), Err(TOO_LONG));
        *talk.data() = Data::default();
        assert_eq!(talk.look(2, "r", ai("d1", WIDE, &floor), 0), Err(TOO_LONG), "after a restart");
    }

    /// An answer can call several AIs, and each of those answers again.
    #[test]
    fn all_branches_of_a_conversation_count_together() {
        let talk = BotConversations::default();
        let (floor, ten) = (Floor::default(), Limits { chain_depth: 10, ..WIDE });
        talk.take(1, "r", person("m"), 0).unwrap().posted("0");
        let (mut posts, mut open) = (1, VecDeque::from(["0".to_owned()]));
        while let Some(message) = open.pop_front() {
            for bot in 1..=5 {
                if let Ok(place) = talk.take(bot, "r", ai(&message, ten, &floor), 0) {
                    place.posted(&posts.to_string());
                    open.push_back(posts.to_string());
                    posts += 1;
                }
            }
        }
        assert_eq!(posts, 10);
        // A person is still answered, and another message begins another conversation.
        talk.take(9, "r", person("m"), 0).unwrap().posted("late");
        assert_eq!(talk.look(1, "r", ai("late", ten, &floor), 0), Err(TOO_LONG));
        talk.take(9, "r", person("n"), 0).unwrap().posted("new");
        assert_eq!(talk.look(1, "r", ai("new", ten, &floor), 0), Ok(()));
        // It is remembered for as long as its last post can be answered, and no longer.
        let (later, end) = (TRIGGER_MAX_AGE_MICROS, 2 * TRIGGER_MAX_AGE_MICROS);
        talk.take(1, "r", ai("new", ten, &floor), later).unwrap().posted("newer");
        assert_eq!(talk.look(2, "r", ai("newer", Limits { chain_depth: 2, ..WIDE }, &floor), end), Err(TOO_LONG));
        assert_eq!(talk.look(2, "r", ai("newer", ten, &floor), end), Ok(()));
        assert_eq!(talk.look(2, "r", ai("newer", ten, &floor), end + 1), Err(TOO_LONG));
        assert!(talk.data().talks.is_empty() && talk.data().talk_of.is_empty());
    }

    #[test]
    fn a_failed_post_leaves_every_count_as_it_was() {
        let talk = BotConversations::default();
        for at in 1..=100 {
            talk.take(1, "r", Call::None, at).unwrap().posted("p");
        }
        for _ in 0..5 {
            drop(talk.take(1, "r", person("m"), 101).unwrap());
        }
        let data = talk.data();
        assert_eq!((data.rooms["r"].posts.len(), data.rooms["r"].pending, data.talks["m"].0), (100, 0, 0));
    }

    #[test]
    fn a_minute_holds_so_many_posts_in_a_room_and_on_the_server() {
        let talk = BotConversations::default();
        let floor = Floor::default();
        let limits = Limits { room_posts_per_minute: 6, server_posts_per_minute: 30, ..WIDE };
        known(&talk);
        for room in 0..5 {
            for _ in 0..6 {
                talk.take(1, &format!("r{room}"), Call::None, 0).unwrap().posted("p");
            }
        }
        assert_eq!(talk.look(1, "r0", ai("m", limits, &floor), SECOND), Err(ROOM_BUDGET));
        assert_eq!(talk.look(1, "new", ai("m", limits, &floor), SECOND), Err(SERVER_BUDGET));
        assert_eq!(talk.look(2, "r0", ai("m", limits, &floor), SECOND), Ok(()), "another bot");
        assert_eq!(talk.look(1, "r0", person("m"), SECOND), Ok(()), "a person is not limited");
        assert_eq!(talk.look(1, "r0", ai("m", limits, &floor), 61 * SECOND), Ok(()));
        let talk = BotConversations::default();
        drop(talk.take(1, "r", Call::None, 0).unwrap());
        assert!(talk.data().minute[&1].is_empty() && talk.data().rooms["r"].posts.is_empty());
    }

    #[test]
    fn ais_wait_for_a_person_whatever_is_removed_or_pushed_out_of_sight() {
        let talk = BotConversations::default();
        let four = Limits { floor_posts: 4, ..WIDE };
        known(&talk);
        let look = |floor: &Floor| talk.look(1, "r", ai("m", four, floor), 100);
        let stored = |bot_posts: Vec<i64>| Floor { person_at: Some(10), bot_posts, ..Default::default() };
        assert_eq!(look(&stored(vec![5, 11, 12, 13])), Ok(()));
        assert_eq!(look(&stored(vec![11, 12, 13, 14])), Err(WAIT_FOR_PERSON));
        assert_eq!(look(&Floor { person_at: Some(20), ..stored(vec![11, 12, 13, 14]) }), Ok(()));
        // The person's message is remembered after it was removed.
        assert_eq!(look(&Floor { person_at: None, ..stored(vec![11, 12, 13, 14]) }), Ok(()));
        // Posted since the messages were read, and posts that were removed again.
        for at in 21..25 {
            talk.take(2, "r", Call::None, at).unwrap().posted("p");
        }
        assert_eq!(look(&Floor { posts_so_far: 1, bot_posts: vec![21], person_at: Some(20), ..Default::default() }), Err(WAIT_FOR_PERSON));
        assert_eq!(look(&Floor { posts_so_far: 4, person_at: Some(20), ..Default::default() }), Err(WAIT_FOR_PERSON));
        // A full page without a registered member says nothing about what came before it.
        assert_eq!(look(&Floor { posts_so_far: 4, person_at: Some(30), older_than: Some(29), ..Default::default() }), Ok(()));
        assert_eq!(look(&Floor { posts_so_far: 4, person_at: None, older_than: Some(31), ..Default::default() }), Err(WAIT_FOR_PERSON));
        assert_eq!(talk.posts_so_far("r"), 4);
        // One that is being stored is in no list of messages yet, but takes a place.
        let three = Floor { posts_so_far: 4, person_at: Some(30), bot_posts: vec![31, 32, 33], ..Default::default() };
        assert_eq!(look(&three), Ok(()));
        let storing = talk.take(2, "r", Call::None, 1).unwrap();
        assert_eq!((talk.posts_so_far("r"), look(&three)), (4, Err(WAIT_FOR_PERSON)));
        drop(storing);
        assert_eq!(look(&three), Ok(()));
        assert_eq!(talk.posts_so_far("elsewhere"), 0);
        // The clock went back behind the person's message: nothing tells what came after it.
        assert_eq!(talk.look(1, "r", ai("m", four, &Floor { posts_so_far: 4, person_at: Some(200), ..Default::default() }), 100), Err(WAIT_FOR_PERSON));
        assert_eq!(talk.look(1, "new", ai("m", four, &Floor::unknown()), 100), Err(WAIT_FOR_PERSON));
    }

    #[test]
    fn a_guest_is_neither_a_person_nor_a_bot_here() {
        let (people, bots) = (HashSet::from([1]), HashSet::from([2]));
        let found = floor(7, &[(1, 10), (2, 11), (3, 12)], 100, &people, &bots);
        assert_eq!((found.posts_so_far, found.person_at, found.bot_posts, found.older_than), (7, Some(10), vec![11], None));
        assert_eq!(floor(0, &[(3, 12), (3, 13)], 2, &people, &bots).older_than, Some(12));
    }

    #[test]
    fn questions_are_counted_apart_from_posts() {
        let talk = BotConversations::default();
        for _ in 0..CHECKS_PER_MINUTE {
            assert!(talk.may_check(1, 0));
        }
        assert!(!talk.may_check(1, SECOND));
        assert!(talk.may_check(2, SECOND));
        assert!(talk.may_check(1, 61 * SECOND));
        assert_eq!(talk.posts_so_far("r"), 0);
    }

    #[test]
    fn what_is_remembered_stays_small() {
        let mut data = Data::default();
        for n in 0..MAX_KNOWN_POSTS + 5 {
            data.talk_of.insert(n.to_string(), "t".into());
            data.talk_of_end.push_back((i64::MAX, n.to_string()));
        }
        data.forget_old(0);
        assert_eq!(data.talk_of.len(), MAX_KNOWN_POSTS);
        assert!(!data.talk_of.contains_key("4") && data.talk_of.contains_key("5"));
    }
}
