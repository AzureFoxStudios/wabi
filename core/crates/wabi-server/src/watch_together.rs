//! Watching one YouTube video together: in memory only, like the voice roster.
//! Nothing is written to the database. A channel's room is dropped ten minutes
//! after the last person left. The server keeps "position X at moment T,
//! playing or not"; clients compute the rest from the server's time.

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
pub const IDLE: Duration = Duration::from_secs(10 * 60);
pub const HOLD: Duration = Duration::from_secs(60);
pub const VOTE_LIFE: Duration = Duration::from_secs(30);
pub const BROADCAST_GAP: Duration = Duration::from_millis(250);
pub const MAX_POSITION_MS: u64 = 12 * 60 * 60 * 1000;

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

#[derive(Clone, Debug)]
pub struct QueueItem {
    pub id: String,
    pub video_id: String,
    pub title: String,
    pub added_by: i64,
    pub added_by_name: String,
}

#[derive(Clone, Debug)]
pub struct Viewer {
    pub user_id: i64,
    pub username: String,
    pub sockets: HashSet<String>,
}

#[derive(Clone, Debug)]
pub struct Vote {
    pub action: String,
    pub position_sec: Option<f64>,
    pub mode: Option<String>,
    pub yes: HashSet<i64>,
    pub no: HashSet<i64>,
    pub started: Instant,
}

#[derive(Clone, Debug)]
pub struct Clock {
    pub position_ms: u64,
    pub at_ms: u64,
    pub playing: bool,
}

impl Clock {
    pub fn stopped() -> Self {
        Self { position_ms: 0, at_ms: now_ms(), playing: false }
    }
    pub fn position_at(&self, now: u64) -> u64 {
        if self.playing { self.position_ms.saturating_add(now.saturating_sub(self.at_ms)) } else { self.position_ms }
    }
    pub fn play(&mut self, now: u64, position_ms: Option<u64>) {
        if let Some(position) = position_ms { self.position_ms = position.min(MAX_POSITION_MS); }
        else { self.position_ms = self.position_at(now).min(MAX_POSITION_MS); }
        self.at_ms = now;
        self.playing = true;
    }
    pub fn pause(&mut self, now: u64, position_ms: Option<u64>) {
        self.position_ms = position_ms.unwrap_or_else(|| self.position_at(now)).min(MAX_POSITION_MS);
        self.at_ms = now;
        self.playing = false;
    }
    pub fn seek(&mut self, now: u64, position_ms: u64) {
        self.position_ms = position_ms.min(MAX_POSITION_MS);
        self.at_ms = now;
    }
}

#[derive(Clone, Debug)]
pub struct WatchRoom {
    pub channel_id: String,
    pub current: Option<QueueItem>,
    pub queue: Vec<QueueItem>,
    pub clock: Clock,
    pub control: Control,
    pub starter_id: Option<i64>,
    pub starter_name: String,
    pub viewers: HashMap<i64, Viewer>,
    pub vote: Option<Vote>,
    pub empty_since: Option<Instant>,
    pub last_broadcast: Instant,
    pub pending: bool,
    pub next_item: u64,
    pub last_notice: Option<String>,
    pub ended_yes: HashSet<i64>,
}

impl WatchRoom {
    pub fn new(channel_id: String) -> Self {
        Self {
            channel_id,
            current: None,
            queue: Vec::new(),
            clock: Clock::stopped(),
            control: Control::Everybody,
            starter_id: None,
            starter_name: String::new(),
            viewers: HashMap::new(),
            vote: None,
            empty_since: Some(Instant::now()),
            last_broadcast: Instant::now() - BROADCAST_GAP,
            pending: false,
            next_item: 1,
            last_notice: None,
            ended_yes: HashSet::new(),
        }
    }

    pub fn viewer_count(&self) -> usize {
        self.viewers.len()
    }

    pub fn owns(&self, user_id: i64) -> bool {
        self.viewers.contains_key(&user_id)
    }

    pub fn join(&mut self, user_id: i64, username: String, socket_id: String) {
        let returning = self.viewers.is_empty();
        self.viewers.entry(user_id).and_modify(|viewer| {
            viewer.username = username.clone();
            viewer.sockets.insert(socket_id.clone());
        }).or_insert(Viewer { user_id, username, sockets: HashSet::from([socket_id]) });
        if returning {
            if let Some(since) = self.empty_since {
                if since.elapsed() > HOLD {
                    let now = now_ms();
                    self.clock.pause(now, None);
                }
            }
        }
        self.empty_since = None;
        self.expire_vote();
    }

    /// Drop one socket. True when that account is no longer watching.
    pub fn leave_socket(&mut self, user_id: i64, socket_id: &str) -> bool {
        let Some(viewer) = self.viewers.get_mut(&user_id) else { return false };
        viewer.sockets.remove(socket_id);
        if viewer.sockets.is_empty() {
            self.viewers.remove(&user_id);
            self.after_leave(user_id);
            true
        } else {
            false
        }
    }

    pub fn leave_account(&mut self, user_id: i64) -> bool {
        if self.viewers.remove(&user_id).is_some() {
            self.after_leave(user_id);
            true
        } else {
            false
        }
    }

    fn after_leave(&mut self, user_id: i64) {
        if let Some(vote) = self.vote.as_mut() {
            vote.yes.remove(&user_id);
            vote.no.remove(&user_id);
        }
        if self.control != Control::Everybody && self.starter_id == Some(user_id) {
            self.control = Control::Everybody;
            self.vote = None;
        }
        self.ended_yes.remove(&user_id);
        if self.viewers.is_empty() {
            self.empty_since = Some(Instant::now());
        }
        self.expire_vote();
    }

    pub fn can_control(&self, user_id: i64) -> bool {
        match self.control {
            Control::Everybody | Control::Vote => self.owns(user_id),
            Control::Starter => self.starter_id == Some(user_id) && self.owns(user_id),
        }
    }

    pub fn added_by(&self, user_id: i64) -> usize {
        let current = self.current.as_ref().filter(|item| item.added_by == user_id).map(|_| 1).unwrap_or(0);
        current + self.queue.iter().filter(|item| item.added_by == user_id).count()
    }

    pub fn already_has(&self, video_id: &str) -> bool {
        self.current.as_ref().is_some_and(|item| item.video_id == video_id) || self.queue.iter().any(|item| item.video_id == video_id)
    }

    fn take_id(&mut self) -> String {
        let id = format!("w{}", self.next_item);
        self.next_item += 1;
        id
    }

    /// Start this video if nothing is playing; otherwise put it in the queue.
    /// Returns whether it started now.
    pub fn add(&mut self, video_id: String, title: String, user_id: i64, username: String) -> Result<bool, &'static str> {
        if self.already_has(&video_id) { return Err("already"); }
        if self.queue.len() + usize::from(self.current.is_some()) >= MAX_QUEUE { return Err("queue_full"); }
        if self.added_by(user_id) >= MAX_PER_PERSON { return Err("per_person"); }
        let item = QueueItem { id: self.take_id(), video_id, title, added_by: user_id, added_by_name: username.clone() };
        if self.current.is_none() {
            self.starter_id = Some(user_id);
            self.starter_name = username;
            self.current = Some(item);
            self.clock = Clock { position_ms: 0, at_ms: now_ms(), playing: true };
            self.vote = None;
            Ok(true)
        } else {
            self.queue.push(item);
            Ok(false)
        }
    }

    pub fn remove_item(&mut self, item_id: &str, user_id: i64, staff: bool) -> Result<(), &'static str> {
        let Some(at) = self.queue.iter().position(|item| item.id == item_id) else { return Err("not_in_queue") };
        if !staff && self.queue[at].added_by != user_id { return Err("not_yours"); }
        self.queue.remove(at);
        Ok(())
    }

    pub fn move_item(&mut self, item_id: &str, to: usize) -> Result<(), &'static str> {
        let Some(from) = self.queue.iter().position(|item| item.id == item_id) else { return Err("not_in_queue") };
        let item = self.queue.remove(from);
        let to = to.min(self.queue.len());
        self.queue.insert(to, item);
        Ok(())
    }

    pub fn skip(&mut self) {
        self.advance();
    }

    pub fn ended(&mut self, item_id: &str, user_id: i64, may_control: bool) -> Result<bool, &'static str> {
        let Some(current) = self.current.as_ref() else { return Ok(false) };
        if current.id != item_id { return Ok(false) }
        if may_control {
            self.advance();
            return Ok(true);
        }
        self.ended_yes.insert(user_id);
        if self.ended_yes.len() >= self.needed_votes() {
            self.advance();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn advance(&mut self) {
        self.vote = None;
        self.ended_yes.clear();
        if let Some(next) = (!self.queue.is_empty()).then(|| self.queue.remove(0)) {
            self.starter_id = Some(next.added_by);
            self.starter_name = next.added_by_name.clone();
            self.current = Some(next);
            self.clock = Clock { position_ms: 0, at_ms: now_ms(), playing: true };
        } else {
            self.current = None;
            self.clock = Clock::stopped();
            if self.control != Control::Everybody {
                self.control = Control::Everybody;
            }
        }
    }

    pub fn needed_votes(&self) -> usize {
        self.viewer_count() / 2 + 1
    }

    pub fn expire_vote(&mut self) {
        if self.vote.as_ref().is_some_and(|vote| vote.started.elapsed() >= VOTE_LIFE) {
            self.vote = None;
        }
    }

    pub fn start_vote(&mut self, user_id: i64, action: String, position_sec: Option<f64>, mode: Option<String>) -> Result<(), &'static str> {
        self.expire_vote();
        if let Some(vote) = self.vote.as_ref() {
            if vote.action == action && vote.mode == mode {
                self.cast_vote(user_id, true);
                return Ok(());
            }
            return Err("vote_busy");
        }
        let mut vote = Vote { action, position_sec, mode, yes: HashSet::new(), no: HashSet::new(), started: Instant::now() };
        vote.yes.insert(user_id);
        self.vote = Some(vote);
        self.settle_vote();
        Ok(())
    }

    pub fn cast_vote(&mut self, user_id: i64, approve: bool) {
        self.expire_vote();
        let Some(vote) = self.vote.as_mut() else { return };
        vote.yes.remove(&user_id);
        vote.no.remove(&user_id);
        if approve { vote.yes.insert(user_id); } else { vote.no.insert(user_id); }
        self.settle_vote();
    }

    fn settle_vote(&mut self) {
        let Some(vote) = self.vote.clone() else { return };
        let needed = self.needed_votes();
        if vote.yes.len() >= needed {
            self.apply_vote(&vote);
            self.vote = None;
        } else if vote.no.len() >= needed || vote.yes.len() + (self.viewer_count().saturating_sub(vote.yes.len() + vote.no.len())) < needed {
            self.vote = None;
        }
    }

    fn apply_vote(&mut self, vote: &Vote) {
        let now = now_ms();
        match vote.action.as_str() {
            "play" => self.clock.play(now, vote.position_sec.map(sec_to_ms)),
            "pause" => self.clock.pause(now, vote.position_sec.map(sec_to_ms)),
            "seek" => {
                if let Some(position) = vote.position_sec { self.clock.seek(now, sec_to_ms(position)); }
            }
            "skip" => self.skip(),
            "mode" => {
                if let Some(mode) = vote.mode.as_deref().and_then(Control::parse) {
                    self.control = mode;
                }
            }
            _ => {}
        }
    }

    pub fn may_change_mode(&self, user_id: i64, staff: bool) -> bool {
        staff || self.starter_id == Some(user_id)
    }

    pub fn idle_too_long(&self, idle: Duration) -> bool {
        self.viewers.is_empty() && self.empty_since.is_some_and(|since| since.elapsed() >= idle)
    }

    pub fn notice(&self) -> Value {
        json!({
            "channelId": self.channel_id,
            "title": self.current.as_ref().map(|item| item.title.as_str()).unwrap_or(""),
            "videoId": self.current.as_ref().map(|item| item.video_id.as_str()),
            "startedBy": self.starter_name,
            "startedById": self.starter_id.map(|id| format!("user-{id}")),
            "viewerCount": self.viewer_count(),
            "playing": self.clock.playing && self.current.is_some() && !self.viewers.is_empty(),
            "running": self.current.is_some() && !self.viewers.is_empty(),
        })
    }

    pub fn state(&self) -> Value {
        let now = now_ms();
        json!({
            "channelId": self.channel_id,
            "videoId": self.current.as_ref().map(|item| item.video_id.as_str()),
            "title": self.current.as_ref().map(|item| item.title.as_str()).unwrap_or(""),
            "itemId": self.current.as_ref().map(|item| item.id.as_str()),
            "addedBy": self.current.as_ref().map(|item| format!("user-{}", item.added_by)),
            "addedByName": self.current.as_ref().map(|item| item.added_by_name.as_str()).unwrap_or(""),
            "positionSec": self.clock.position_ms as f64 / 1000.0,
            "atMs": self.clock.at_ms,
            "playing": self.clock.playing,
            "serverTimeMs": now,
            "control": self.control.as_str(),
            "starterUserId": self.starter_id.map(|id| format!("user-{id}")),
            "starterName": self.starter_name,
            "queue": self.queue.iter().map(|item| json!({
                "id": item.id,
                "videoId": item.video_id,
                "title": item.title,
                "addedBy": format!("user-{}", item.added_by),
                "addedByName": item.added_by_name,
            })).collect::<Vec<_>>(),
            "viewers": self.viewers.values().map(|viewer| json!({
                "userId": format!("user-{}", viewer.user_id),
                "username": viewer.username,
            })).collect::<Vec<_>>(),
            "vote": self.vote.as_ref().map(|vote| json!({
                "action": vote.action,
                "positionSec": vote.position_sec,
                "yes": vote.yes.len(),
                "no": vote.no.len(),
                "needed": self.needed_votes(),
            })),
        })
    }
}

pub fn sec_to_ms(seconds: f64) -> u64 {
    if !seconds.is_finite() || seconds < 0.0 { 0 } else { (seconds * 1000.0).round() as u64 }
}

pub fn drop_idle(rooms: &mut HashMap<String, WatchRoom>, idle: Duration) {
    for room in rooms.values_mut() {
        room.expire_vote();
        if room.viewers.is_empty() {
            if let Some(since) = room.empty_since {
                if since.elapsed() >= HOLD && room.clock.playing {
                    room.clock.pause(now_ms(), None);
                }
            }
        }
    }
    rooms.retain(|_, room| !room.idle_too_long(idle));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_eleven_character_youtube_ids() {
        assert_eq!(youtube_id("dQw4w9wgGcQ").as_deref(), Some("dQw4w9wgGcQ"));
        assert_eq!(youtube_id("short"), None);
        assert_eq!(youtube_id("https://youtu.be/dQw4w9wgGcQ"), None);
        assert_eq!(youtube_id("dQw4w9wgGc!"), None);
    }

    #[test]
    fn titles_are_cut_and_kept_as_text() {
        assert_eq!(clip_title("  Hello\nworld  "), "Helloworld");
        assert_eq!(clip_title(&"a".repeat(250)).len(), 200);
    }

    #[test]
    fn state_json_keeps_position_and_moment_together() {
        let mut room = WatchRoom::new("c".into());
        room.clock = Clock { position_ms: 60_000, at_ms: 1_000, playing: true };
        let state = room.state();
        assert_eq!(state["positionSec"], 60.0);
        assert_eq!(state["atMs"], 1_000);
        assert!(state["serverTimeMs"].as_u64().unwrap() >= 1_000);
    }

    #[test]
    fn clock_runs_only_while_playing() {
        let mut clock = Clock { position_ms: 1_000, at_ms: 10_000, playing: true };
        assert_eq!(clock.position_at(12_500), 3_500);
        clock.pause(12_500, None);
        assert_eq!(clock.position_at(20_000), 3_500);
        clock.seek(20_000, 8_000);
        assert_eq!(clock.position_at(21_000), 8_000);
        clock.play(21_000, None);
        assert_eq!(clock.position_at(22_000), 9_000);
    }

    #[test]
    fn queue_limits_and_auto_start() {
        let mut room = WatchRoom::new("c".into());
        assert!(room.add("dQw4w9wgGcQ".into(), "One".into(), 1, "Mira".into()).unwrap());
        assert!(!room.add("oHg5SJYRHA0".into(), "Two".into(), 1, "Mira".into()).unwrap());
        assert_eq!(room.queue.len(), 1);
        room.skip();
        assert_eq!(room.current.as_ref().unwrap().video_id, "oHg5SJYRHA0");
        room.skip();
        assert!(room.current.is_none());
    }

    #[test]
    fn starter_leaving_returns_control_to_everybody() {
        let mut room = WatchRoom::new("c".into());
        room.join(1, "Mira".into(), "s1".into());
        room.add("dQw4w9wgGcQ".into(), "One".into(), 1, "Mira".into()).unwrap();
        room.control = Control::Starter;
        room.leave_account(1);
        assert_eq!(room.control, Control::Everybody);
    }

    #[test]
    fn notice_goes_when_nobody_is_watching() {
        let mut room = WatchRoom::new("c".into());
        room.join(1, "Mira".into(), "s1".into());
        room.add("dQw4w9wgGcQ".into(), "One".into(), 1, "Mira".into()).unwrap();
        assert_eq!(room.notice()["running"], true);
        room.leave_account(1);
        assert_eq!(room.notice()["running"], false);
        assert_eq!(room.notice()["viewerCount"], 0);
    }

    #[test]
    fn idle_rooms_are_dropped() {
        let mut rooms = HashMap::new();
        let mut room = WatchRoom::new("c".into());
        room.empty_since = Some(Instant::now() - Duration::from_secs(11 * 60));
        rooms.insert("c".into(), room);
        drop_idle(&mut rooms, IDLE);
        assert!(rooms.is_empty());
    }
}
