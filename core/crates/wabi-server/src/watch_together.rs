//! Watching one YouTube video together: in memory only, like the voice roster.
//! Nothing is written to the database. The server keeps "position X at moment T,
//! playing or not"; apps work out the rest from the server's time.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::state::AppState;

use serde_json::{json, Value};
use tokio::sync::RwLock;

pub const MAX_QUEUE: usize = 50;
pub const MAX_PER_PERSON: usize = 10;
pub const TITLE_CHARS: usize = 200;
/// Nobody is watching any more: the room is forgotten after this.
pub const IDLE: Duration = Duration::from_secs(10 * 60);
/// Nobody is watching, but it runs on: a dropped line comes back.
pub const HOLD: Duration = Duration::from_secs(60);
pub const VOTE_LIFE: Duration = Duration::from_secs(30);
/// Everybody in a room hears of changes at most this often.
pub const BROADCAST_GAP: Duration = Duration::from_millis(250);
pub const MAX_POSITION_MS: u64 = 12 * 60 * 60 * 1000;
/// Two people who ask for a jump to nearly the same place want the same.
const SAME_PLACE_SEC: f64 = 5.0;

pub type WatchRooms = Arc<RwLock<HashMap<String, WatchRoom>>>;

pub fn new_rooms() -> WatchRooms {
    Arc::new(RwLock::new(HashMap::new()))
}

pub fn rooms_of(app: &AppState) -> WatchRooms {
    app.watch_rooms
        .read()
        .expect("watch rooms handle lock poisoned")
        .clone()
        .and_then(|rooms| rooms.downcast_ref::<WatchRooms>().cloned())
        .unwrap_or_else(new_rooms)
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn youtube_id(raw: &str) -> Option<String> {
    let id = raw.trim();
    (id.len() == 11 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')).then(|| id.to_string())
}

pub fn clip_title(raw: &str) -> String {
    raw.chars().filter(|c| !c.is_control()).take(TITLE_CHARS).collect::<String>().trim().to_string()
}

pub fn sec_to_ms(seconds: f64) -> u64 {
    if !seconds.is_finite() || seconds < 0.0 { 0 } else { ((seconds * 1000.0).round() as u64).min(MAX_POSITION_MS) }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Control {
    Everybody,
    Starter,
    Vote,
}

impl Control {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "everybody" => Some(Self::Everybody),
            "starter" => Some(Self::Starter),
            "vote" => Some(Self::Vote),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Everybody => "everybody",
            Self::Starter => "starter",
            Self::Vote => "vote",
        }
    }
}

/// What a button asks for. In "By vote" it is what the others say yes or no to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Wish {
    Play,
    Pause,
    Seek(f64),
    Skip,
    Mode(Control),
}

impl Wish {
    fn name(self) -> &'static str {
        match self {
            Self::Play => "play",
            Self::Pause => "pause",
            Self::Seek(_) => "seek",
            Self::Skip => "skip",
            Self::Mode(_) => "mode",
        }
    }
    fn same_as(self, other: Self) -> bool {
        match (self, other) {
            (Self::Seek(a), Self::Seek(b)) => (a - b).abs() <= SAME_PLACE_SEC,
            (a, b) => a == b,
        }
    }
}

#[derive(Clone, Debug)]
pub struct QueueItem {
    pub id: String,
    pub video_id: String,
    /// Empty until the browser of whoever added it knows it.
    pub title: String,
    pub added_by: i64,
    pub added_by_name: String,
}

#[derive(Clone, Debug)]
pub struct Viewer {
    pub user_id: i64,
    pub username: String,
    /// Several windows are one person: one place, one vote.
    pub sockets: HashSet<String>,
    /// Who came first, for a list that keeps its order.
    came: u64,
}

#[derive(Clone, Debug)]
pub struct Vote {
    pub id: u64,
    pub wish: Wish,
    pub by: i64,
    yes: HashSet<i64>,
    no: HashSet<i64>,
    started: Instant,
}

#[derive(Clone, Debug)]
pub struct Clock {
    pub position_ms: u64,
    pub at_ms: u64,
    pub playing: bool,
}

impl Clock {
    fn from_the_start(now: u64, playing: bool) -> Self {
        Self { position_ms: 0, at_ms: now, playing }
    }
    pub fn position_at(&self, now: u64) -> u64 {
        if self.playing { self.position_ms.saturating_add(now.saturating_sub(self.at_ms)) } else { self.position_ms }
    }
    /// Play or pause, where the person who pressed was, or where the room is now.
    pub fn set(&mut self, now: u64, playing: bool, position_ms: Option<u64>) {
        self.position_ms = position_ms.unwrap_or_else(|| self.position_at(now)).min(MAX_POSITION_MS);
        self.at_ms = now;
        self.playing = playing;
    }
    pub fn seek(&mut self, now: u64, position_ms: u64) {
        self.set(now, self.playing, Some(position_ms));
    }
}

#[derive(Clone, Debug)]
pub struct WatchRoom {
    pub channel_id: String,
    pub current: Option<QueueItem>,
    pub queue: Vec<QueueItem>,
    pub clock: Clock,
    pub control: Control,
    /// Who started it, while something runs, also when they have left since.
    pub starter: Option<(i64, String)>,
    pub viewers: HashMap<i64, Viewer>,
    pub vote: Option<Vote>,
    /// Since when nobody is watching: for the waiting, and for the clock.
    empty_since: Option<(Instant, u64)>,
    /// Goes up with every state that goes out, also over a restart of the server, so that
    /// an app can tell which of two is the newer one.
    rev: u64,
    last_broadcast: Option<Instant>,
    pub pending: bool,
    last_notice: Option<String>,
    counter: u64,
    ended_yes: HashSet<i64>,
}

impl WatchRoom {
    pub fn new(channel_id: String) -> Self {
        let now = now_ms();
        Self {
            channel_id,
            current: None,
            queue: Vec::new(),
            clock: Clock::from_the_start(now, false),
            control: Control::Everybody,
            starter: None,
            viewers: HashMap::new(),
            vote: None,
            empty_since: Some((Instant::now(), now)),
            rev: now,
            last_broadcast: None,
            pending: false,
            last_notice: None,
            counter: 0,
            ended_yes: HashSet::new(),
        }
    }

    fn count(&mut self) -> u64 {
        self.counter += 1;
        self.counter
    }

    pub fn watches(&self, user_id: i64) -> bool {
        self.viewers.contains_key(&user_id)
    }

    pub fn sockets(&self) -> Vec<String> {
        self.viewers.values().flat_map(|viewer| viewer.sockets.iter().cloned()).collect()
    }

    fn in_order(&self) -> Vec<&Viewer> {
        let mut viewers: Vec<&Viewer> = self.viewers.values().collect();
        viewers.sort_by_key(|viewer| viewer.came);
        viewers
    }

    pub fn join(&mut self, user_id: i64, username: String, socket_id: String) {
        self.rest_when_left();
        self.empty_since = None;
        let came = self.count();
        let viewer = self.viewers.entry(user_id)
            .or_insert_with(|| Viewer { user_id, username: String::new(), sockets: HashSet::new(), came });
        viewer.username = username;
        viewer.sockets.insert(socket_id);
    }

    /// Drop one connection. True when that person is no longer watching.
    pub fn leave_socket(&mut self, user_id: i64, socket_id: &str) -> bool {
        let Some(viewer) = self.viewers.get_mut(&user_id) else { return false };
        viewer.sockets.remove(socket_id);
        viewer.sockets.is_empty() && self.leave_account(user_id)
    }

    pub fn leave_account(&mut self, user_id: i64) -> bool {
        if self.viewers.remove(&user_id).is_none() { return false; }
        if self.control == Control::Starter && self.starter_id() == Some(user_id) {
            self.control = Control::Everybody;
            self.vote = None;
        }
        if let Some(vote) = self.vote.as_mut() {
            vote.yes.remove(&user_id);
            vote.no.remove(&user_id);
        }
        self.ended_yes.remove(&user_id);
        if self.viewers.is_empty() {
            self.empty_since = Some((Instant::now(), now_ms()));
            self.control = Control::Everybody;
            self.vote = None;
        }
        // Half of fewer people can be enough now.
        self.settle_vote();
        true
    }

    /// Nobody has been here for a minute: it waits, paused, where the last one left.
    pub fn rest_when_left(&mut self) {
        let Some((since, at_ms)) = self.empty_since else { return };
        if self.clock.playing && since.elapsed() >= HOLD {
            self.clock.set(at_ms, false, None);
        }
    }

    pub fn forgotten(&self) -> bool {
        self.empty_since.is_some_and(|(since, _)| since.elapsed() >= IDLE || (self.current.is_none() && self.queue.is_empty()))
    }

    pub fn starter_id(&self) -> Option<i64> {
        self.starter.as_ref().map(|(id, _)| *id)
    }

    /// Who may change who controls it: whoever started it, and when they are gone
    /// whoever has been here the longest. Staff always may.
    pub fn host(&self) -> Option<i64> {
        self.starter_id().filter(|id| self.watches(*id)).or_else(|| self.in_order().first().map(|viewer| viewer.user_id))
    }

    /// May press the buttons and have it done at once.
    pub fn may_control(&self, user_id: i64) -> bool {
        self.watches(user_id) && match self.control {
            Control::Everybody => true,
            Control::Starter => self.starter_id() == Some(user_id),
            Control::Vote => false,
        }
    }

    /// Start this video if nothing is playing; otherwise put it in the queue.
    pub fn add(&mut self, video_id: String, title: String, user_id: i64, username: String) -> Result<(), &'static str> {
        let mut here = self.current.iter().chain(&self.queue);
        if here.clone().any(|item| item.video_id == video_id) { return Err("already"); }
        if here.clone().count() >= MAX_QUEUE { return Err("queue_full"); }
        if here.by_ref().filter(|item| item.added_by == user_id).count() >= MAX_PER_PERSON { return Err("per_person"); }
        let item = QueueItem { id: format!("w{}", self.count()), video_id, title, added_by: user_id, added_by_name: username.clone() };
        if self.current.is_none() {
            self.starter = Some((user_id, username));
            self.start(item);
        } else {
            self.queue.push(item);
        }
        Ok(())
    }

    /// The title of one entry, once, from whoever added it: their browser asked YouTube.
    pub fn name_item(&mut self, item_id: &str, title: String, user_id: i64) -> bool {
        let item = self.current.iter_mut().chain(&mut self.queue).find(|item| item.id == item_id);
        match item {
            Some(item) if item.added_by == user_id && item.title.is_empty() && !title.is_empty() => {
                item.title = title;
                true
            }
            _ => false,
        }
    }

    pub fn remove_item(&mut self, item_id: &str, user_id: i64, staff: bool) -> Result<(), &'static str> {
        let Some(at) = self.queue.iter().position(|item| item.id == item_id) else { return Err("not_in_queue") };
        if !staff && self.queue[at].added_by != user_id { return Err("not_yours"); }
        self.queue.remove(at);
        Ok(())
    }

    /// The order of the queue belongs to everybody, unless one person controls it.
    pub fn move_item(&mut self, item_id: &str, to: usize, user_id: i64, staff: bool) -> Result<(), &'static str> {
        if !staff && self.control == Control::Starter && !self.may_control(user_id) { return Err("not_allowed"); }
        let Some(from) = self.queue.iter().position(|item| item.id == item_id) else { return Err("not_in_queue") };
        let item = self.queue.remove(from);
        self.queue.insert(to.min(self.queue.len()), item);
        Ok(())
    }

    /// A video came to its end. It counts from somebody who may control (`controls`),
    /// or when more than half of those watching say so.
    pub fn ended(&mut self, item_id: &str, user_id: i64, controls: bool) -> bool {
        if !self.watches(user_id) || self.current.as_ref().is_none_or(|item| item.id != item_id) { return false; }
        self.ended_yes.insert(user_id);
        if !controls && self.ended_yes.len() < self.more_than_half() { return false; }
        self.advance();
        true
    }

    fn start(&mut self, item: QueueItem) {
        self.vote = None;
        self.ended_yes.clear();
        self.current = Some(item);
        self.clock = Clock::from_the_start(now_ms(), true);
    }

    fn advance(&mut self) {
        if !self.queue.is_empty() {
            let next = self.queue.remove(0);
            return self.start(next);
        }
        self.vote = None;
        self.ended_yes.clear();
        self.current = None;
        self.starter = None;
        self.clock = Clock::from_the_start(now_ms(), false);
        self.control = Control::Everybody;
    }

    pub fn more_than_half(&self) -> usize {
        self.viewers.len() / 2 + 1
    }

    /// A button was pressed. `position_sec` is where that person was. In "By vote" it
    /// asks the others; the same wish of a second person is a yes.
    pub fn press(&mut self, user_id: i64, wish: Wish, position_sec: Option<f64>, staff: bool) -> Result<(), &'static str> {
        self.expire_vote();
        if !self.watches(user_id) { return Err("join_first"); }
        if let Wish::Mode(mode) = wish {
            if mode == self.control { return Ok(()); }
            if staff || self.host() == Some(user_id) {
                return self.set_mode(mode);
            }
            if self.control != Control::Vote { return Err("not_allowed"); }
            if mode == Control::Starter && !self.starter_watches() { return Err("starter_gone"); }
        } else {
            if self.current.is_none() { return Err("nothing_plays"); }
            if self.may_control(user_id) {
                self.carry_out(wish, position_sec.map(sec_to_ms));
                return Ok(());
            }
            if self.control != Control::Vote { return Err("not_allowed"); }
        }
        match self.vote.as_mut() {
            Some(vote) if vote.wish.same_as(wish) => {
                vote.no.remove(&user_id);
                vote.yes.insert(user_id);
            }
            Some(_) => return Err("vote_busy"),
            None => {
                let id = self.count();
                self.vote = Some(Vote { id, wish, by: user_id, yes: HashSet::from([user_id]), no: HashSet::new(), started: Instant::now() });
            }
        }
        self.settle_vote();
        Ok(())
    }

    fn starter_watches(&self) -> bool {
        self.starter_id().is_some_and(|id| self.watches(id))
    }

    fn set_mode(&mut self, mode: Control) -> Result<(), &'static str> {
        if mode == Control::Starter && !self.starter_watches() { return Err("starter_gone"); }
        self.control = mode;
        self.vote = None;
        Ok(())
    }

    fn carry_out(&mut self, wish: Wish, position_ms: Option<u64>) {
        let now = now_ms();
        match wish {
            Wish::Play => self.clock.set(now, true, position_ms),
            Wish::Pause => self.clock.set(now, false, position_ms),
            Wish::Seek(to) => self.clock.seek(now, sec_to_ms(to)),
            Wish::Skip => self.advance(),
            Wish::Mode(mode) => { let _ = self.set_mode(mode); }
        }
        if !matches!(wish, Wish::Skip) { self.ended_yes.clear(); }
    }

    pub fn answer_vote(&mut self, user_id: i64, yes: bool) {
        self.expire_vote();
        if !self.watches(user_id) { return; }
        let Some(vote) = self.vote.as_mut() else { return };
        vote.yes.remove(&user_id);
        vote.no.remove(&user_id);
        if yes { vote.yes.insert(user_id); } else { vote.no.insert(user_id); }
        self.settle_vote();
    }

    fn settle_vote(&mut self) {
        let needed = self.more_than_half();
        let Some(vote) = &self.vote else { return };
        if vote.yes.len() >= needed {
            let wish = vote.wish;
            self.vote = None;
            // Where the room is by now: the vote took its time.
            self.carry_out(wish, None);
        } else if self.viewers.len() - vote.no.len() < needed {
            self.vote = None;
        }
    }

    /// True when a vote ended by itself just now.
    pub fn expire_vote(&mut self) -> bool {
        let over = self.vote.as_ref().is_some_and(|vote| vote.started.elapsed() >= VOTE_LIFE);
        if over { self.vote = None; }
        over
    }

    /// How long until everybody may hear the next state; zero when it can go out now.
    pub fn wait_to_tell(&self) -> Duration {
        self.last_broadcast.map_or(Duration::ZERO, |last| BROADCAST_GAP.saturating_sub(last.elapsed()))
    }

    /// What goes out now, and the line for people who are not watching, if that changed.
    pub fn tell(&mut self) -> (Value, Option<Value>) {
        self.pending = false;
        self.last_broadcast = Some(Instant::now());
        self.rev += 1;
        let notice = self.notice();
        let said = notice.to_string();
        let news = self.last_notice.as_deref() != Some(said.as_str());
        self.last_notice = Some(said);
        (self.state(now_ms()), news.then_some(notice))
    }

    /// For people who are not watching: the line above the messages, the sign at the channel.
    pub fn notice(&self) -> Value {
        let running = self.current.is_some() && !self.viewers.is_empty();
        if !running { return json!({ "channelId": self.channel_id, "running": false }); }
        // Whoever started it can have left: then it is somebody who is there.
        let named = self.host().and_then(|id| self.viewers.get(&id));
        json!({
            "channelId": self.channel_id,
            "running": true,
            "title": self.current.as_ref().map(|item| item.title.as_str()).unwrap_or(""),
            "name": named.map(|viewer| viewer.username.as_str()).unwrap_or(""),
            "userId": named.map(|viewer| format!("user-{}", viewer.user_id)),
            "viewerCount": self.viewers.len(),
        })
    }

    pub fn state(&self, now: u64) -> Value {
        let entry = |item: &QueueItem| json!({
            "id": item.id,
            "videoId": item.video_id,
            "title": item.title,
            "addedBy": format!("user-{}", item.added_by),
            "addedByName": item.added_by_name,
        });
        json!({
            "channelId": self.channel_id,
            "rev": self.rev,
            "current": self.current.as_ref().map(entry),
            "queue": self.queue.iter().map(entry).collect::<Vec<_>>(),
            // These two belong together: the position, and the moment it was true.
            "positionSec": self.clock.position_ms as f64 / 1000.0,
            "atMs": self.clock.at_ms,
            "playing": self.clock.playing,
            "serverTimeMs": now,
            "control": self.control.as_str(),
            "starterId": self.starter_id().map(|id| format!("user-{id}")),
            "starterName": self.starter.as_ref().map(|(_, name)| name.as_str()).unwrap_or(""),
            "hostId": self.host().map(|id| format!("user-{id}")),
            "viewers": self.in_order().into_iter().map(|viewer| json!({
                "userId": format!("user-{}", viewer.user_id),
                "username": viewer.username,
            })).collect::<Vec<_>>(),
            "vote": self.vote.as_ref().map(|vote| json!({
                "id": vote.id,
                "action": vote.wish.name(),
                "positionSec": match vote.wish { Wish::Seek(to) => Some(to), _ => None },
                "mode": match vote.wish { Wish::Mode(mode) => Some(mode.as_str()), _ => None },
                "by": format!("user-{}", vote.by),
                "byName": self.viewers.get(&vote.by).map(|viewer| viewer.username.as_str()).unwrap_or(""),
                "yes": vote.yes.len(),
                "needed": self.more_than_half(),
            })),
        })
    }
}

/// Once a minute: pause what nobody watches any more, forget what nobody came back to.
pub fn sweep(rooms: &mut HashMap<String, WatchRoom>) {
    for room in rooms.values_mut() { room.rest_when_left(); }
    rooms.retain(|_, room| !room.forgotten());
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE: &str = "dQw4w9wgGcQ";
    const TWO: &str = "oHg5SJYRHA0";

    /// Mira (1), Owen (2) and Lina (3) watch; Mira started it and something is next.
    fn room(people: i64) -> WatchRoom {
        let mut room = WatchRoom::new("c".into());
        for (id, name) in [(1, "Mira"), (2, "Owen"), (3, "Lina")].into_iter().take(people as usize) {
            room.join(id, name.into(), format!("s{id}"));
        }
        room.add(ONE.into(), "One".into(), 1, "Mira".into()).unwrap();
        room.add(TWO.into(), "Two".into(), 2, "Owen".into()).unwrap();
        room
    }
    fn now_playing(room: &WatchRoom) -> &str {
        room.current.as_ref().map_or("", |item| &item.video_id)
    }
    fn long_ago(room: &mut WatchRoom, by: Duration) {
        room.empty_since = Some((Instant::now() - by, now_ms() - by.as_millis() as u64));
    }

    #[test]
    fn only_youtube_ids_and_short_plain_titles() {
        assert_eq!(youtube_id(ONE).as_deref(), Some(ONE));
        for wrong in ["short", "https://youtu.be/dQw4w9wgGcQ", "dQw4w9wgGc!", "dQw4w9wgGcQ1"] {
            assert_eq!(youtube_id(wrong), None, "{wrong}");
        }
        assert_eq!(clip_title("  Hello\nworld  "), "Helloworld");
        assert_eq!(clip_title(&"é".repeat(250)).chars().count(), 200);
        assert_eq!(sec_to_ms(1e9), MAX_POSITION_MS);
        assert_eq!(sec_to_ms(f64::NAN), 0);
        assert_eq!(sec_to_ms(-3.0), 0);
    }

    /// The page's own test (`watchClock.test.ts`) reads the same file, so neither side can
    /// change what the two numbers mean without the other.
    #[test]
    fn the_state_is_what_the_page_reads() {
        let mut room = WatchRoom::new("room-1".into());
        room.rev = 7;
        room.join(1, "Mira".into(), "s1".into());
        room.join(2, "Owen".into(), "s2".into());
        room.add(ONE.into(), "Night walk".into(), 1, "Mira".into()).unwrap();
        room.add(TWO.into(), String::new(), 2, "Owen".into()).unwrap();
        room.clock = Clock { position_ms: 12_500, at_ms: 1_000_000, playing: true };
        let written: Value = serde_json::from_str(include_str!("../tests/fixtures/watch_state.json")).unwrap();
        assert_eq!(room.state(1_060_000), written);
    }

    #[test]
    fn the_clock_runs_only_while_playing() {
        let mut clock = Clock { position_ms: 1_000, at_ms: 10_000, playing: true };
        assert_eq!(clock.position_at(12_500), 3_500);
        clock.set(12_500, false, None);
        assert_eq!(clock.position_at(20_000), 3_500);
        clock.seek(20_000, 8_000);
        assert_eq!(clock.position_at(21_000), 8_000);
        clock.set(21_000, true, None);
        assert_eq!(clock.position_at(22_000), 9_000);
    }

    #[test]
    fn the_next_one_starts_and_whoever_started_it_stays() {
        let mut room = room(2);
        assert_eq!((now_playing(&room), room.queue.len()), (ONE, 1));
        room.press(2, Wish::Skip, None, false).unwrap();
        assert_eq!(now_playing(&room), TWO);
        assert_eq!(room.starter_id(), Some(1), "the next one in the queue doesn't hand over the room");
        room.press(1, Wish::Skip, None, false).unwrap();
        assert!(room.current.is_none() && room.starter.is_none());
        assert_eq!(room.press(1, Wish::Play, None, false), Err("nothing_plays"));
    }

    #[test]
    fn an_end_counts_from_who_controls_or_from_more_than_half() {
        let mut room = room(3);
        room.control = Control::Starter;
        let item = room.current.as_ref().unwrap().id.clone();
        assert!(!room.ended(&item, 2, false), "one of three cannot end it");
        assert!(!room.ended("w999", 3, false), "another entry");
        assert!(!room.ended(&item, 9, true), "somebody who isn't watching");
        assert!(room.ended(&item, 3, false));
        assert_eq!(now_playing(&room), TWO);
        assert!(!room.ended(&item, 1, true), "the same end again doesn't skip the next one");
    }

    #[test]
    fn one_person_controls_until_they_leave() {
        let mut room = room(2);
        room.press(1, Wish::Mode(Control::Starter), None, false).unwrap();
        let next = room.queue[0].id.clone();
        assert_eq!(room.press(2, Wish::Pause, None, false), Err("not_allowed"));
        assert_eq!(room.press(2, Wish::Mode(Control::Everybody), None, false), Err("not_allowed"));
        assert_eq!(room.move_item(&next, 0, 2, false), Err("not_allowed"));
        room.press(1, Wish::Pause, Some(4.0), false).unwrap();
        assert_eq!((room.clock.playing, room.clock.position_ms), (false, 4_000));
        room.leave_account(1);
        assert_eq!(room.control, Control::Everybody);
        room.press(2, Wish::Play, None, false).unwrap();
        assert!(room.clock.playing);
        assert_eq!(room.host(), Some(2), "whoever has been here the longest");
        assert_eq!(room.press(2, Wish::Mode(Control::Starter), None, false), Err("starter_gone"));
        assert_eq!(room.notice()["name"], "Owen", "the line names somebody who is there");
    }

    #[test]
    fn everybody_controls_it_but_not_everybody_changes_that() {
        let mut room = room(2);
        assert_eq!(room.press(2, Wish::Mode(Control::Vote), None, false), Err("not_allowed"));
        room.press(2, Wish::Mode(Control::Vote), None, true).unwrap();
        assert_eq!(room.control, Control::Vote, "staff may");
    }

    #[test]
    fn a_vote_keeps_its_wish_and_ends() {
        let mut room = room(3);
        room.control = Control::Vote;
        room.press(1, Wish::Pause, Some(1.0), false).unwrap();
        assert!(room.clock.playing);
        assert_eq!(room.press(2, Wish::Skip, None, false), Err("vote_busy"));
        room.press(1, Wish::Pause, None, false).unwrap();
        assert!(room.clock.playing, "pressing twice is one vote");
        room.clock.at_ms -= 20_000;
        room.press(2, Wish::Pause, Some(1.0), false).unwrap();
        assert!(!room.clock.playing && room.vote.is_none());
        assert!(room.clock.position_ms >= 20_000, "paused where the room is when the vote is over: {:?}", room.clock);

        // It goes on with a vote too, and a no of enough people ends one.
        room.press(3, Wish::Play, None, false).unwrap();
        room.answer_vote(1, false);
        assert!(room.vote.is_some());
        room.answer_vote(2, false);
        assert!(room.vote.is_none() && !room.clock.playing);

        room.press(3, Wish::Seek(100.0), None, false).unwrap();
        assert_eq!(room.press(2, Wish::Seek(300.0), None, false), Err("vote_busy"));
        room.press(2, Wish::Seek(103.0), None, false).unwrap();
        assert_eq!(room.clock.position_ms, 100_000);

        room.press(2, Wish::Mode(Control::Everybody), None, false).unwrap();
        assert_eq!(room.control, Control::Vote, "one alone can't undo it");
        room.answer_vote(3, true);
        assert_eq!(room.control, Control::Everybody);
    }

    #[test]
    fn a_vote_is_over_after_half_a_minute_and_when_enough_are_left() {
        let mut room = room(3);
        room.control = Control::Vote;
        room.press(1, Wish::Skip, None, false).unwrap();
        assert!(!room.expire_vote());
        room.vote.as_mut().unwrap().started -= VOTE_LIFE;
        assert!(room.expire_vote() && room.vote.is_none());
        assert_eq!(now_playing(&room), ONE);

        room.press(1, Wish::Skip, None, false).unwrap();
        room.leave_account(2);
        room.leave_account(3);
        assert_eq!(now_playing(&room), TWO, "the one who is left wanted it");
    }

    #[test]
    fn a_dropped_line_runs_on_and_a_left_room_waits_where_the_last_one_left() {
        let mut room = room(2);
        room.clock.at_ms -= 100_000;
        assert!(!room.leave_account(7));
        room.leave_account(1);
        room.leave_account(2);
        assert_eq!(room.notice(), json!({ "channelId": "c", "running": false }), "the line goes at once");

        let mut soon = room.clone();
        long_ago(&mut soon, Duration::from_secs(30));
        soon.join(2, "Owen".into(), "s9".into());
        assert!(soon.clock.playing);
        assert!(soon.clock.position_at(now_ms()) >= 100_000);

        long_ago(&mut room, Duration::from_secs(90));
        let left_at = room.clock.position_at(now_ms() - 90_000);
        room.join(2, "Owen".into(), "s9".into());
        assert!(!room.clock.playing);
        assert!(room.clock.position_ms.abs_diff(left_at) < 1_000, "{} and {left_at}", room.clock.position_ms);
    }

    #[test]
    fn rooms_are_forgotten() {
        let mut rooms = HashMap::new();
        for (name, minutes) in [("soon", 9), ("gone", 11)] {
            let mut left = room(1);
            left.leave_account(1);
            long_ago(&mut left, Duration::from_secs(60 * minutes));
            rooms.insert(name.to_string(), left);
        }
        rooms.insert("watched".into(), room(1));
        rooms.insert("empty".into(), WatchRoom::new("empty".into()));
        sweep(&mut rooms);
        let mut kept: Vec<_> = rooms.keys().cloned().collect();
        kept.sort();
        assert_eq!(kept, ["soon", "watched"]);
        assert!(!rooms["soon"].clock.playing, "it doesn't run for nobody");
    }

    #[test]
    fn a_title_comes_from_who_added_it_and_only_once() {
        let mut room = room(2);
        room.queue[0].title.clear();
        let (first, second) = (room.current.as_ref().unwrap().id.clone(), room.queue[0].id.clone());
        assert!(!room.name_item(&second, "Mine now".into(), 1));
        assert!(!room.name_item(&first, "Something else".into(), 1), "it has one");
        assert!(room.name_item(&second, "Two".into(), 2));
        assert!(!room.name_item(&second, "Three".into(), 2));
        assert_eq!(room.queue[0].title, "Two");
    }

    #[test]
    fn several_windows_are_one_person() {
        let mut room = room(2);
        room.join(1, "Mira".into(), "s1b".into());
        assert_eq!(room.viewers.len(), 2);
        assert!(!room.leave_socket(1, "s1"));
        assert!(room.leave_socket(1, "s1b"));
        assert_eq!(room.viewers.len(), 1);
    }

    #[test]
    fn people_keep_their_places_and_states_count_up() {
        let mut room = room(3);
        let names = |state: &Value| state["viewers"].as_array().unwrap().iter().map(|one| one["username"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let (first, notice) = room.tell();
        assert_eq!(names(&first), ["Mira", "Owen", "Lina"]);
        assert!(notice.is_some());
        room.press(1, Wish::Pause, None, false).unwrap();
        let (second, notice) = room.tell();
        assert!(notice.is_none(), "a pause is no news to somebody who reads the chat");
        assert!(second["rev"].as_u64() > first["rev"].as_u64());
        assert!(room.wait_to_tell() > Duration::ZERO);
    }
}
