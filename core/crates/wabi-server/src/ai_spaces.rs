//! Human spaces and AI spaces: which community rooms AI accounts may open.
//!
//! `<data_dir>/ai_spaces.json` holds the server-wide choice, each room's own
//! mark, when a room last opened to AI accounts again, and the last changes
//! with who made them. An "AI account" is an account in the bot registry. A
//! mark never changes what a person may do.
//!
//! A missing file means nothing was ever marked: every room is an AI space.
//! A file that cannot be read means every room is a human space for AI
//! accounts, until it is repaired or the owner resets it. What people wrote
//! meanwhile stays hidden from AI accounts either way.
//!
//! This module never reads the bot registry, so an access check may call it
//! while it holds a bot credential.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex, OnceLock, RwLock,
    },
    time::SystemTime,
};
use wabidb::{
    domain::{Channel, ChannelKind},
    engine::wabi_store::WabiStore,
    projections::{forum::ForumProjection, messages::MessagesProjection},
};

use crate::{channel_access::is_conversation, state::AppState};

const FILE: &str = "ai_spaces.json";
/// An empty file that stands beside the marks from the first read that failed
/// until they read correctly again, also across a restart.
const DAMAGED: &str = "ai_spaces.json.damaged";
const MAX_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ROOMS: usize = 20_000;
const MAX_ROOM_ID_CHARS: usize = 160;
const MAX_CHANGES: usize = 500;
const MAX_PARENTS: usize = 32;
/// `target` of a change to the server-wide choice.
pub const DEFAULT_TARGET: &str = "*default*";
/// `target` of the owner's reset of an unreadable file.
pub const RESET_TARGET: &str = "*reset*";

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpaceMode {
    #[default]
    Ai,
    Human,
}

impl SpaceMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ai => "ai",
            Self::Human => "human",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomMark {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<SpaceMode>,
    /// AI accounts do not see chat written before this moment (microseconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarkChange {
    pub target: String,
    /// `None`: the room follows the server-wide choice again.
    pub mode: Option<SpaceMode>,
    pub actor: i64,
    pub at: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiSpaces {
    #[serde(default)]
    pub default: SpaceMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_since: Option<i64>,
    #[serde(default)]
    pub rooms: BTreeMap<String, RoomMark>,
    /// Oldest first; the newest `MAX_CHANGES` are kept.
    #[serde(default)]
    pub changes: Vec<MarkChange>,
}

/// What holds for one room right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Effective {
    pub mode: SpaceMode,
    /// AI accounts do not see chat written before this moment.
    pub hidden_before: Option<i64>,
}

impl AiSpaces {
    fn validate(&self) -> Result<(), String> {
        if self.rooms.len() > MAX_ROOMS {
            return Err("too many rooms in the AI space file".into());
        }
        if self.changes.len() > MAX_CHANGES {
            return Err("too many changes in the AI space file".into());
        }
        let ids = self.rooms.keys().chain(self.changes.iter().map(|change| &change.target));
        for id in ids {
            if id.is_empty() || id.chars().count() > MAX_ROOM_ID_CHARS {
                return Err("invalid room id in the AI space file".into());
            }
        }
        Ok(())
    }

    pub fn own_mode(&self, room: &str) -> Option<SpaceMode> {
        self.rooms.get(room).and_then(|mark| mark.mode)
    }

    /// `voice_parents` are the voice rooms `room` sits in, nearest first. The
    /// first mark found on the way up decides, then the server-wide choice.
    pub fn effective(&self, room: &str, voice_parents: &[String]) -> Effective {
        let mut hidden_before = None;
        for id in std::iter::once(room).chain(voice_parents.iter().map(String::as_str)) {
            if let Some(mark) = self.rooms.get(id) {
                hidden_before = hidden_before.max(mark.since);
                if let Some(mode) = mark.mode {
                    return Effective { mode, hidden_before };
                }
            }
        }
        Effective { mode: self.default, hidden_before: hidden_before.max(self.default_since) }
    }

    /// What would hold for a room without its own mark, and whether that comes
    /// from a voice room it sits in rather than the server-wide choice.
    pub fn followed(&self, voice_parents: &[String]) -> (SpaceMode, bool) {
        match voice_parents.iter().find_map(|parent| self.own_mode(parent)) {
            Some(mode) => (mode, true),
            None => (self.default, false),
        }
    }

    fn log(&mut self, target: &str, mode: Option<SpaceMode>, actor: i64, now: i64) {
        self.changes.push(MarkChange { target: target.to_owned(), mode, actor, at: now });
        let extra = self.changes.len().saturating_sub(MAX_CHANGES);
        self.changes.drain(..extra);
    }

    /// Mark one room, or clear its mark with `None`. Setting the mark it
    /// already has changes nothing.
    pub fn with_room_mark(
        &self,
        room: &str,
        voice_parents: &[String],
        mode: Option<SpaceMode>,
        actor: i64,
        now: i64,
    ) -> Self {
        if self.own_mode(room) == mode {
            return self.clone();
        }
        let before = self.effective(room, voice_parents);
        let mut next = self.clone();
        next.rooms.entry(room.to_owned()).or_default().mode = mode;
        let after = next.effective(room, voice_parents);
        let mark = next.rooms.entry(room.to_owned()).or_default();
        if before.mode == SpaceMode::Human && after.mode == SpaceMode::Ai {
            // The later of the two, also after the server's clock went back.
            mark.since = mark.since.max(before.hidden_before).max(Some(now));
        } else {
            // A cut-off the room had through what it followed stays with it:
            // its own mark must not bring closed chat back.
            mark.since = mark.since.max(before.hidden_before);
        }
        next.log(room, mode, actor, now);
        next
    }

    /// `with_room_mark` for a room whose parents cannot be followed: until now
    /// it was closed to AI accounts, so opening it hides what came before.
    pub fn with_mark_on_closed_room(&self, room: &str, mode: Option<SpaceMode>, actor: i64, now: i64) -> Self {
        let mut next = self.with_room_mark(room, &[], mode, actor, now);
        if self.own_mode(room).is_none() && mode == Some(SpaceMode::Ai) {
            let mark = next.rooms.entry(room.to_owned()).or_default();
            mark.since = mark.since.max(Some(now));
        }
        next
    }

    /// The marks after a time in which they could not be read. Every room was
    /// closed then, so what came before now stays hidden in all that open.
    fn after_damage(&self, now: i64) -> Self {
        let mut next = self.clone();
        next.default_since = next.default_since.max(Some(now));
        for mark in next.rooms.values_mut().filter(|mark| mark.mode == Some(SpaceMode::Ai)) {
            mark.since = mark.since.max(Some(now));
        }
        next
    }

    pub fn with_default(&self, mode: SpaceMode, actor: i64, now: i64) -> Self {
        if self.default == mode {
            return self.clone();
        }
        let mut next = self.clone();
        next.default = mode;
        if mode == SpaceMode::Ai {
            next.default_since = next.default_since.max(Some(now));
        }
        next.log(DEFAULT_TARGET, Some(mode), actor, now);
        next
    }

    /// Moving a room must not open it to AI accounts, nor bring back chat they
    /// may not see. A room that was a human space through the voice room it
    /// sat in keeps that as its own mark. `voice_parents` is where it was
    /// (`None`: could not be followed, so it was closed), `new_voice_parents`
    /// where it goes.
    fn keep_across_move(
        &mut self,
        room: &str,
        voice_parents: Option<&[String]>,
        new_voice_parents: &[String],
        actor: i64,
        now: i64,
    ) {
        let before = match voice_parents {
            Some(parents) => self.effective(room, parents),
            None if self.own_mode(room).is_some() => return,
            None => Effective { mode: SpaceMode::Human, hidden_before: Some(now) },
        };
        let after = self.effective(room, new_voice_parents);
        if before.mode == SpaceMode::Human && after.mode == SpaceMode::Ai {
            self.rooms.entry(room.to_owned()).or_default().mode = Some(SpaceMode::Human);
            self.log(room, Some(SpaceMode::Human), actor, now);
        }
        if before.hidden_before > after.hidden_before {
            self.rooms.entry(room.to_owned()).or_default().since = before.hidden_before;
        }
    }
}

// ─── File ───────────────────────────────────────────────────────────────────

/// Tells a replaced or edited file from the one that was read. `None`: no file.
type Stamp = Option<(SystemTime, u64, u64)>;

/// What a version of the file says: the marks, or why it holds none.
type Known = Result<Arc<AiSpaces>, String>;

fn cache() -> &'static RwLock<HashMap<PathBuf, (Stamp, Known)>> {
    static CACHE: OnceLock<RwLock<HashMap<PathBuf, (Stamp, Known)>>> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn remembered(path: &Path, current: Stamp) -> Option<Known> {
    let guard = cache().read().ok()?;
    guard.get(path).filter(|(seen, _)| *seen == current).map(|(_, known)| known.clone())
}

fn remember(path: &Path, current: Stamp, known: &Known) {
    if let Ok(mut guard) = cache().write() {
        guard.insert(path.to_owned(), (current, known.clone()));
    }
}

fn forget(path: &Path) {
    if let Ok(mut guard) = cache().write() {
        guard.remove(path);
    }
}

/// Files whose last read failed, should `DAMAGED` not be writable.
fn damaged() -> &'static Mutex<HashSet<PathBuf>> {
    static DAMAGED_FILES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    DAMAGED_FILES.get_or_init(Default::default)
}

fn note_damage(path: &Path) {
    if let Ok(mut files) = damaged().lock() {
        files.insert(path.to_owned());
    }
    let marker = path.with_file_name(DAMAGED);
    if !marker.exists() {
        if let Err(error) = std::fs::File::create(&marker) {
            tracing::warn!(%error, "could not note on disk that the AI space marks cannot be read");
        }
    }
}

fn was_damaged(path: &Path) -> bool {
    damaged().lock().map_or(true, |files| files.contains(path)) || path.with_file_name(DAMAGED).exists()
}

fn clear_damage(path: &Path) {
    match std::fs::remove_file(path.with_file_name(DAMAGED)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            tracing::warn!(%error, "the note that the AI space marks were damaged could not be removed");
        }
        _ => {}
    }
    if let Ok(mut files) = damaged().lock() {
        files.remove(path);
    }
}

/// Too many open files, no memory, an interrupted call: the machine is short
/// of something, the file is not damaged.
fn passes_by_itself(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(4 | 12 | 23 | 24))
}

/// Held from reading the file to replacing it, so no change is lost.
fn writer() -> &'static Mutex<()> {
    static WRITER: Mutex<()> = Mutex::new(());
    &WRITER
}

fn file_path(data_dir: &str) -> PathBuf {
    Path::new(data_dir).join(FILE)
}

fn stamp(path: &Path) -> std::io::Result<Stamp> {
    match std::fs::metadata(path) {
        Ok(metadata) => {
            #[cfg(unix)]
            let inode = std::os::unix::fs::MetadataExt::ino(&metadata);
            #[cfg(not(unix))]
            let inode = 0;
            Ok(Some((metadata.modified()?, metadata.len(), inode)))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn read(path: &Path, stamp: Stamp) -> std::io::Result<Known> {
    let Some((_, length, _)) = stamp else { return Ok(Ok(Arc::default())) };
    if length > MAX_BYTES {
        return Ok(Err("AI space file too large".into()));
    }
    let raw = std::fs::read(path)?;
    Ok(decode(&raw).map(Arc::new))
}

fn decode(raw: &[u8]) -> Result<AiSpaces, String> {
    let value: serde_json::Value =
        serde_json::from_slice(raw).map_err(|error| format!("decode AI space file: {error}"))?;
    // Serde also reads a list as a struct whose fields all have defaults,
    // which would turn "[]" into "nothing is marked".
    let rooms_are_objects = value.get("rooms").is_none_or(|rooms| {
        rooms.as_object().is_some_and(|rooms| rooms.values().all(serde_json::Value::is_object))
    });
    if !value.is_object() || !rooms_are_objects {
        return Err("AI space file has the wrong shape".into());
    }
    let data: AiSpaces =
        serde_json::from_value(value).map_err(|error| format!("decode AI space file: {error}"))?;
    data.validate()?;
    Ok(data)
}

/// The current marks. Read again whenever the file on disk changed. That a
/// file holds no marks is remembered too; that it could not be opened is not.
pub fn load(data_dir: &str) -> Result<Arc<AiSpaces>, String> {
    let path = file_path(data_dir);
    if let Some(known) = stamp(&path).ok().and_then(|current| remembered(&path, current)) {
        return known;
    }
    let _writer = writer().lock().map_err(|_| "AI space writer poisoned".to_string())?;
    load_as_writer(&path)
}

/// `load` for a caller that holds the writer. The first good read after a
/// failed one saves a new cut-off before anyone sees the marks.
fn load_as_writer(path: &Path) -> Known {
    let found = stamp(path).and_then(|current| match remembered(path, current) {
        Some(known) => Ok((current, known, false)),
        None => read(path, current).map(|known| (current, known, true)),
    });
    let (current, known, fresh) = match found {
        Ok(found) => found,
        Err(error) => {
            forget(path);
            if !passes_by_itself(&error) {
                note_damage(path);
            }
            return Err(format!("read AI space file: {error}"));
        }
    };
    if !fresh {
        return known;
    }
    if known.is_err() {
        note_damage(path);
    } else if was_damaged(path) {
        let marks = Arc::new(known?.after_damage(now_micros()));
        persist(path, &marks)?;
        clear_damage(path);
        tracing::warn!("AI space marks read correctly again; what was written before now stays hidden from AI accounts");
        // Read again at the next request, under the stamp it has then.
        return Ok(marks);
    }
    remember(path, current, &known);
    known
}

fn persist(path: &Path, data: &AiSpaces) -> Result<(), String> {
    data.validate()?;
    let bytes = serde_json::to_vec_pretty(data).map_err(|error| format!("serialize AI space file: {error}"))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("AI space file too large".into());
    }
    let temporary = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4().simple()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|error| format!("create AI space file: {error}"))?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        #[cfg(unix)]
        std::fs::File::open(path.parent().unwrap_or(Path::new(".")))?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    crate::room_news::changed();
    result.map_err(|error| format!("save AI space file: {error}"))
}

/// Why a change was not saved.
#[derive(Debug, PartialEq, Eq)]
pub enum SaveError {
    /// The file cannot be read; nothing was written over it.
    Unreadable(String),
    Failed(String),
}

/// Change the marks and save them. Returns the marks before and after. A file
/// that cannot be read is never written over.
pub fn update(
    data_dir: &str,
    change: impl FnOnce(&AiSpaces) -> AiSpaces,
) -> Result<(Arc<AiSpaces>, Arc<AiSpaces>), SaveError> {
    let _writer = writer().lock().map_err(|_| SaveError::Failed("AI space writer poisoned".into()))?;
    let before = load_as_writer(&file_path(data_dir)).map_err(SaveError::Unreadable)?;
    let after = change(&before);
    if after == *before {
        return Ok((before.clone(), before));
    }
    persist(&file_path(data_dir), &after).map_err(SaveError::Failed)?;
    Ok((before, Arc::new(after)))
}

/// `update` for a change that may open rooms. Their cut-off is also after
/// everything already written in them: the server's clock may have gone back,
/// and then "now" is earlier than what people wrote while a room was closed.
/// Call it with every write to the rooms held up.
pub fn update_rooms(
    state: &AppState,
    channels: &[Channel],
    change: impl FnOnce(&AiSpaces) -> AiSpaces,
) -> Result<(Arc<AiSpaces>, Arc<AiSpaces>), SaveError> {
    let mut failed = None;
    let saved = update(&state.config.data_dir, |spaces| {
        hide_written(state, channels, &effective_rooms(spaces, channels), change(spaces)).unwrap_or_else(|error| {
            failed = Some(error);
            spaces.clone()
        })
    });
    match failed {
        Some(error) => Err(SaveError::Failed(error)),
        None => saved,
    }
}

/// Raise the cut-off of each room that opens in `next` past what is stored in
/// it. A room missing from `was` was closed.
fn hide_written(
    state: &AppState,
    channels: &[Channel],
    was: &BTreeMap<String, Effective>,
    mut next: AiSpaces,
) -> Result<AiSpaces, String> {
    let stored = state.wdb.engine().projection_state();
    for (room, now) in effective_rooms(&next, channels) {
        if now.mode == SpaceMode::Human || was.get(&room).is_some_and(|was| was.mode == SpaceMode::Ai) {
            continue;
        }
        let cutoff = now.hidden_before.unwrap_or(0);
        // Newest first. Reactions go with their message.
        let message = MessagesProjection::list_messages_in_time_range(&stored, &room, cutoff, i64::MAX, 1)
            .map_err(|error| format!("read the newest message of a room that opens: {error}"))?
            .first()
            .map(|message| message.created_at_micros);
        let post = ForumProjection::newest_created_at(&stored, &room)
            .map_err(|error| format!("read the newest forum post of a room that opens: {error}"))?;
        let newest = message.max(post);
        if let Some(newest) = newest.filter(|newest| *newest >= cutoff) {
            next.rooms.entry(room).or_default().since = Some(newest.saturating_add(1));
        }
    }
    Ok(next)
}

/// The owner's way out of a file that cannot be read: it is kept under another
/// name and the marks start again. Until now every room was a human space for
/// AI accounts, so what was written before this moment stays hidden from them.
/// `Ok(None)` when the file reads correctly and nothing was done.
pub fn reset_rooms(state: &AppState, channels: &[Channel], actor: i64, now: i64) -> Result<Option<Arc<AiSpaces>>, String> {
    reset_unreadable(&state.config.data_dir, actor, now, |fresh| hide_written(state, channels, &BTreeMap::new(), fresh))
}

fn reset_unreadable(
    data_dir: &str,
    actor: i64,
    now: i64,
    hide: impl FnOnce(AiSpaces) -> Result<AiSpaces, String>,
) -> Result<Option<Arc<AiSpaces>>, String> {
    let _writer = writer().lock().map_err(|_| "AI space writer poisoned".to_string())?;
    let path = file_path(data_dir);
    if load_as_writer(&path).is_ok() {
        return Ok(None);
    }
    let seconds = now / 1_000_000;
    let mut kept = path.with_file_name(format!("{FILE}.bad-{seconds}"));
    if kept.exists() {
        kept = path.with_file_name(format!("{FILE}.bad-{seconds}-{}", uuid::Uuid::new_v4().simple()));
    }
    let mut fresh = AiSpaces { default_since: Some(now), ..AiSpaces::default() };
    fresh.log(RESET_TARGET, None, actor, now);
    let fresh = hide(fresh)?;
    // A second name for the same file is best: the new marks then replace the
    // old in one step. A file this server may not read, or a directory, can
    // only be renamed; until the new marks are there, every read fails.
    if std::fs::hard_link(&path, &kept).is_ok() {
        persist(&path, &fresh)?;
        clear_damage(&path);
        return Ok(Some(Arc::new(fresh)));
    }
    // For a moment there is no file then. That must not read as "nothing was
    // ever marked", also not afterwards should putting it back fail.
    remember(&path, None, &Err("AI space file is being reset".into()));
    let result = std::fs::rename(&path, &kept)
        .map_err(|error| format!("set the unreadable AI space file aside: {error}"))
        .and_then(|()| {
            persist(&path, &fresh).inspect_err(|_| {
                if let Err(error) = std::fs::rename(&kept, &path) {
                    tracing::error!(%error, "the unreadable AI space file could not be put back");
                }
            })
        });
    if result.is_ok() {
        clear_damage(&path);
        forget(&path);
    }
    result.map(|()| Some(Arc::new(fresh)))
}

// ─── Rooms ──────────────────────────────────────────────────────────────────

/// Only community rooms carry a mark: private chats, folders and the Welcome
/// room never do.
pub fn can_be_marked(kind: ChannelKind) -> bool {
    !is_conversation(kind) && !matches!(kind, ChannelKind::Category | ChannelKind::Reception)
}

/// The voice rooms `channel` sits in, nearest first. A folder ends the walk,
/// as it does for access (`channel_access::channel_role_allows`).
pub async fn voice_parents(state: &AppState, channel: &Channel) -> Result<Vec<String>, String> {
    let mut parents = Vec::new();
    let mut seen = HashSet::from([channel.channel_id.clone()]);
    let mut next = channel.parent_id.clone();
    let mut child_kind = channel.channel_kind;
    while let Some(id) = next {
        let parent = match state.wdb.get_channel(&id).await.map_err(|error| error.to_string())? {
            Some(parent) => parent,
            // Like access: a voice room depends on its parent, others do not.
            None if child_kind != ChannelKind::Voice => break,
            None => return Err("voice parent is unavailable".into()),
        };
        if parent.channel_kind != ChannelKind::Voice {
            break;
        }
        if !seen.insert(id.clone()) {
            return Err("cyclic voice parents".into());
        }
        if parents.len() == MAX_PARENTS {
            return Err("voice parents exceed the depth limit".into());
        }
        parents.push(id);
        child_kind = parent.channel_kind;
        next = parent.parent_id;
    }
    Ok(parents)
}

/// `voice_parents` over a channel list already read.
fn listed_voice_parents(rooms: &HashMap<&str, (ChannelKind, Option<&str>)>, room: &str) -> Result<Vec<String>, String> {
    let mut parents = Vec::new();
    let mut seen = HashSet::from([room]);
    let mut next = rooms.get(room).and_then(|(_, parent)| *parent);
    let mut child_kind = rooms.get(room).map(|(kind, _)| *kind);
    while let Some(id) = next {
        let (kind, parent) = match rooms.get(id) {
            Some(found) => found,
            None if child_kind != Some(ChannelKind::Voice) => break,
            None => return Err("voice parent is unavailable".into()),
        };
        if *kind != ChannelKind::Voice {
            break;
        }
        if !seen.insert(id) {
            return Err("cyclic voice parents".into());
        }
        if parents.len() == MAX_PARENTS {
            return Err("voice parents exceed the depth limit".into());
        }
        parents.push(id.to_owned());
        child_kind = Some(*kind);
        next = *parent;
    }
    Ok(parents)
}

/// Every listed room that can be marked, with what holds for it in `spaces`.
/// A room whose parents cannot be followed counts as a human space.
pub fn effective_rooms(spaces: &AiSpaces, channels: &[Channel]) -> BTreeMap<String, Effective> {
    let listed: HashMap<&str, (ChannelKind, Option<&str>)> = channels
        .iter()
        .map(|channel| (channel.channel_id.as_str(), (channel.channel_kind, channel.parent_id.as_deref())))
        .collect();
    channels
        .iter()
        .filter(|channel| can_be_marked(channel.channel_kind))
        .map(|channel| {
            let id = channel.channel_id.as_str();
            // Its own mark decides without looking at what it sits in.
            let parents = if spaces.own_mode(id).is_some() { Ok(Vec::new()) } else { listed_voice_parents(&listed, id) };
            let effective = parents.map(|parents| spaces.effective(id, &parents)).unwrap_or(CLOSED);
            (channel.channel_id.clone(), effective)
        })
        .collect()
}

/// The strict answer: closed to AI accounts, and nothing of it shown to them.
const CLOSED: Effective = Effective { mode: SpaceMode::Human, hidden_before: Some(i64::MAX) };

/// What holds for a room, or why it cannot be told. `None` for a room that
/// never carries a mark.
pub async fn room_state(state: &AppState, channel: &Channel) -> Result<Option<Effective>, String> {
    if !can_be_marked(channel.channel_kind) {
        return Ok(None);
    }
    let spaces = load(&state.config.data_dir)?;
    // Its own mark decides without looking at what it sits in.
    let parents = if channel.parent_id.is_none() || spaces.own_mode(&channel.channel_id).is_some() {
        Vec::new()
    } else {
        voice_parents(state, channel).await?
    };
    Ok(Some(spaces.effective(&channel.channel_id, &parents)))
}

async fn strict_state(state: &AppState, channel: &Channel) -> Option<Effective> {
    match room_state(state, channel).await {
        Ok(effective) => effective,
        Err(error) => {
            static LAST_WARNING: AtomicI64 = AtomicI64::new(0);
            let now = now_micros();
            let last = LAST_WARNING.load(Ordering::Relaxed);
            if now - last >= 60_000_000
                && LAST_WARNING.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_ok()
            {
                tracing::warn!(%error, "AI space marks cannot be read; AI accounts are kept out of community rooms");
            }
            Some(CLOSED)
        }
    }
}

/// True when AI accounts may not open this room, also when that cannot be
/// told. People are never asked this.
pub async fn is_human_space(state: &AppState, channel: &Channel) -> bool {
    strict_state(state, channel).await.is_some_and(|effective| effective.mode == SpaceMode::Human)
}

/// True only for a community room with its own mark "AI space". A room that is
/// one because it follows the server or a voice room is not marked. False when
/// the marks cannot be read.
pub fn is_marked_ai_space(state: &AppState, channel: &Channel) -> bool {
    can_be_marked(channel.channel_kind)
        && load(&state.config.data_dir).is_ok_and(|spaces| spaces.own_mode(&channel.channel_id) == Some(SpaceMode::Ai))
}

/// AI accounts do not see chat written in this room before this moment.
pub async fn hidden_before(state: &AppState, channel: &Channel) -> Option<i64> {
    strict_state(state, channel).await.and_then(|effective| effective.hidden_before)
}

/// The moment before which chat in this room is hidden from this caller. Only
/// AI accounts have one. With an unreadable file it hides everything.
pub async fn history_cutoff(state: &AppState, auth: &crate::auth_extractor::AuthUser, channel: &Channel) -> Option<i64> {
    if auth.is_bot { hidden_before(state, channel).await } else { None }
}

/// Whether something written at `created_at_micros` falls before `cutoff`.
pub fn is_hidden(cutoff: Option<i64>, created_at_micros: i64) -> bool {
    cutoff.is_some_and(|cutoff| created_at_micros < cutoff)
}

/// `is_human_space` for a room known only by id, such as a file's room tag.
/// What a deleted room was can no longer be told (it may have followed a voice
/// room), so it counts as a human space once anything was ever marked here.
pub async fn is_human_space_id(state: &AppState, channel_id: &str) -> bool {
    match state.wdb.get_channel(channel_id).await {
        Ok(Some(channel)) => is_human_space(state, &channel).await,
        Ok(None) if channel_id.starts_with("dm-") || channel_id.starts_with("group-") => false,
        Ok(None) => load(&state.config.data_dir).map_or(true, |spaces| *spaces != AiSpaces::default()),
        Err(_) => true,
    }
}

/// Why rooms may not be moved as asked. Nothing was written.
#[derive(Debug, PartialEq, Eq)]
pub enum MoveRefusal {
    /// The marks cannot be read, so what the room was could not be kept.
    Unreadable,
    /// The move would close a room to AI accounts, and the actor may not mark.
    WouldClose,
    /// A room is listed twice, or is given a parent that does not exist.
    Malformed,
    Failed(String),
}

impl MoveRefusal {
    /// What the person who tried is told.
    pub fn message(&self) -> &'static str {
        match self {
            Self::Unreadable => "The human space settings cannot be read, so rooms cannot move into or out of a voice room; the owner can reset them",
            Self::WouldClose => "That move would make a room a human space, which you may not do on this server",
            Self::Malformed => "A room can only be moved once, into a room that exists",
            Self::Failed(_) => "The rooms' human space settings could not be saved, so nothing was moved",
        }
    }
}

type Tree<'a> = HashMap<&'a str, (ChannelKind, Option<&'a str>)>;

/// Call before giving rooms other parents, with the moves in the order they
/// will be written. Moving a room never opens it to AI accounts, not even
/// between two of the writes, and never brings back chat hidden from them: the
/// moved rooms and everything inside them keep what they had as their own
/// mark. Someone who may not mark rooms cannot close one by moving it either.
/// Moves that change nothing for AI accounts, such as between folders, pass.
pub fn keep_across_moves(
    data_dir: &str,
    channels: &[Channel],
    moves: &[(&str, Option<&str>)],
    actor: i64,
    may_mark: bool,
) -> Result<(), MoveRefusal> {
    let mut tree: Tree = channels
        .iter()
        .map(|channel| (channel.channel_id.as_str(), (channel.channel_kind, channel.parent_id.as_deref())))
        .collect();
    let mut listed = HashSet::new();
    if moves.iter().any(|(id, _)| !listed.insert(*id)) {
        return Err(MoveRefusal::Malformed);
    }
    let rooms: Vec<&str> = channels
        .iter()
        .filter(|channel| can_be_marked(channel.channel_kind))
        .map(|channel| channel.channel_id.as_str())
        .collect();
    let first: HashMap<&str, Option<Vec<String>>> =
        rooms.iter().map(|id| (*id, listed_voice_parents(&tree, id).ok())).collect();
    // The voice parents every room has after each write that changes any.
    let mut current = first.clone();
    let mut steps = Vec::new();
    for (id, parent) in moves {
        if tree.get(id).is_none_or(|entry| entry.1 == *parent) {
            continue;
        }
        // A private chat answers like a room that does not exist.
        if parent.is_some_and(|parent| tree.get(parent).is_none_or(|(kind, _)| is_conversation(*kind))) {
            return Err(MoveRefusal::Malformed);
        }
        if let Some(entry) = tree.get_mut(id) {
            entry.1 = *parent;
        }
        let mut changed = Vec::new();
        for room in &rooms {
            // A loop halfway through a batch closes the room by itself; the
            // caller has checked that none is left at the end.
            let Ok(goes) = listed_voice_parents(&tree, room) else { continue };
            if current[room].as_ref() != Some(&goes) {
                changed.push((*room, current.insert(*room, Some(goes.clone())).flatten(), goes));
            }
        }
        // Outermost rooms first: a voice room that keeps its mark then covers
        // everything inside it.
        changed.sort_by_key(|(_, _, goes)| goes.len());
        if !changed.is_empty() {
            steps.push(changed);
        }
    }
    if steps.is_empty() {
        return Ok(());
    }
    let now = now_micros();
    let mut would_close = false;
    let result = update(data_dir, |spaces| {
        let mut next = spaces.clone();
        for (id, was, goes) in steps.iter().flatten() {
            next.keep_across_move(id, was.as_deref(), goes, actor, now);
        }
        would_close = !may_mark
            && rooms.iter().any(|id| {
                let (Some(was), Some(goes)) = (&first[id], &current[id]) else { return false };
                was != goes
                    && spaces.effective(id, was).mode == SpaceMode::Ai
                    && next.effective(id, goes).mode == SpaceMode::Human
            });
        if would_close { spaces.clone() } else { next }
    });
    match result {
        Ok(_) if would_close => Err(MoveRefusal::WouldClose),
        Ok(_) => Ok(()),
        Err(SaveError::Unreadable(_)) => Err(MoveRefusal::Unreadable),
        Err(SaveError::Failed(error)) => Err(MoveRefusal::Failed(error)),
    }
}

/// `keep_across_moves` over the server's current rooms. Call it before the
/// first parent is written, so the room is never open in between.
///
/// Give the answer to `after_moves` once the parents are written: it is what
/// every room was before, or `None` when no parent changes.
pub async fn before_moves(
    state: &AppState,
    moves: &[(&str, Option<&str>)],
    actor: i64,
) -> Result<Option<BTreeMap<String, Effective>>, MoveRefusal> {
    let channels = state.wdb.list_channels(None).await.map_err(|error| MoveRefusal::Failed(error.to_string()))?;
    let may_mark = may_mark_rooms(state, actor).await;
    keep_across_moves(&state.config.data_dir, &channels, moves, actor, may_mark).inspect_err(|refusal| {
        tracing::warn!(actor, ?refusal, "rooms not moved because of their human space marks");
    })?;
    let parent_changes = channels.iter().any(|channel| {
        moves.iter().any(|(id, parent)| *id == channel.channel_id && *parent != channel.parent_id.as_deref())
    });
    Ok(parent_changes
        .then(|| load(&state.config.data_dir).ok())
        .flatten()
        .map(|spaces| effective_rooms(&spaces, &channels)))
}

/// Tell the bots' log and the people who see a room when a move closed it.
/// `seen` is who saw the moved rooms before.
pub async fn after_moves(
    state: &AppState,
    was: Option<BTreeMap<String, Effective>>,
    actor: i64,
    seen: Option<&crate::room_news::RoomsSeen>,
) {
    let Some(was) = was else { return };
    let (Ok(spaces), Ok(channels)) = (load(&state.config.data_dir), state.wdb.list_channels(None).await) else { return };
    crate::api::server_center::announce_ai_spaces(state, actor, &was, &effective_rooms(&spaces, &channels), seen).await;
}

/// The owner always; an admin while the owner's setting is on.
pub async fn may_mark_rooms(state: &AppState, actor: i64) -> bool {
    state.is_owner(actor).await || (state.is_admin(actor).await && state.admins_may_mark_ai_spaces().await)
}

pub fn now_micros() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_micros() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use SpaceMode::{Ai, Human};

    fn mark(spaces: AiSpaces, room: &str, mode: Option<SpaceMode>, now: i64) -> AiSpaces {
        spaces.with_room_mark(room, &[], mode, 7, now)
    }

    fn channel(id: &str, kind: ChannelKind, parent: Option<&str>) -> Channel {
        let mut channel = Channel::new(id, id, 1);
        channel.channel_kind = kind;
        channel.parent_id = parent.map(str::to_owned);
        channel
    }

    fn dir() -> (tempfile::TempDir, String) {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().to_string_lossy().into_owned();
        (tmp, path)
    }

    #[test]
    fn a_missing_file_leaves_every_room_an_ai_space_with_nothing_hidden() {
        let (_tmp, dir) = dir();
        let effective = load(&dir).unwrap().effective("room", &[]);
        assert_eq!(effective, Effective { mode: Ai, hidden_before: None });
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_error_even_after_a_good_read_and_is_never_written_over() {
        let (tmp, dir) = dir();
        update(&dir, |spaces| mark(spaces.clone(), "room", Some(Human), 1)).unwrap();
        assert_eq!(load(&dir).unwrap().own_mode("room"), Some(Human));
        let path = tmp.path().join(FILE);
        let mut huge = br#"{"rooms":{}}"#.to_vec();
        huge.resize(3 * 1024 * 1024, b' ');
        for bytes in [
            b"{broken".to_vec(),
            b"[]".to_vec(),
            br#"{"default":"robots"}"#.to_vec(),
            br#"{"unknown":1}"#.to_vec(),
            br#"{"rooms":{"":{"mode":"ai"}}}"#.to_vec(),
            br#"{"rooms":{"room":[]}}"#.to_vec(),
            huge,
        ] {
            std::fs::write(&path, &bytes).unwrap();
            assert!(load(&dir).is_err());
            let refused = update(&dir, |spaces| mark(spaces.clone(), "room", None, 2));
            assert!(matches!(refused, Err(SaveError::Unreadable(_))));
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(load(&dir).is_err(), "something that is not a file cannot be read either");
    }

    #[test]
    fn a_repaired_file_is_read_again_without_a_restart() {
        let (tmp, dir) = dir();
        std::fs::write(tmp.path().join(FILE), b"{broken").unwrap();
        assert!(load(&dir).is_err());
        std::fs::write(tmp.path().join(FILE), br#"{"rooms":{"room":{"mode":"human"}}}"#).unwrap();
        assert_eq!(load(&dir).unwrap().own_mode("room"), Some(Human));
    }

    #[test]
    fn the_first_good_read_after_a_failed_one_saves_a_cut_off_also_after_a_restart() {
        let (tmp, dir) = dir();
        let path = tmp.path().join(FILE);
        let marks = br#"{"rooms":{"open":{"mode":"ai"},"closed":{"mode":"human"}}}"#;
        std::fs::write(&path, marks).unwrap();
        assert_eq!(load(&dir).unwrap().effective("open", &[]).hidden_before, None);
        std::fs::write(&path, b"{broken").unwrap();
        assert!(load(&dir).is_err());
        // A restart forgets everything but what is on disk.
        damaged().lock().unwrap().remove(&path);
        cache().write().unwrap().remove(&path);
        std::fs::write(&path, marks).unwrap();
        let before = now_micros();
        let spaces = load(&dir).unwrap();
        for room in ["open", "plain"] {
            assert!(spaces.effective(room, &[]).hidden_before >= Some(before), "{room}");
        }
        assert_eq!(spaces.own_mode("closed"), Some(Human));
        assert_eq!(load(&dir).unwrap(), spaces, "saved once, not at every read");
        assert!(!tmp.path().join(DAMAGED).exists());

        // The same when the bad file is a directory, or is just taken away.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(load(&dir).is_err());
        std::fs::remove_dir(&path).unwrap();
        assert!(load(&dir).unwrap().effective("plain", &[]).hidden_before > spaces.default_since);
    }

    #[test]
    fn a_file_that_holds_no_marks_is_read_once() {
        let (tmp, dir) = dir();
        let path = tmp.path().join(FILE);
        std::fs::write(&path, b"{broken....").unwrap();
        assert!(load(&dir).is_err());
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        // The same length and time, so nothing but reading it again could tell.
        std::fs::write(&path, b"{         }").unwrap();
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(modified).unwrap();
        assert!(load(&dir).is_err(), "it was not read again");
        std::fs::write(&path, b"{ }").unwrap();
        assert!(load(&dir).is_ok());
    }

    #[test]
    fn a_reset_keeps_the_bad_file_names_the_owner_and_hides_what_came_before() {
        let (tmp, dir) = dir();
        assert!(reset_unreadable(&dir, 1, 5_000_000, Ok).unwrap().is_none(), "nothing to reset");
        let path = tmp.path().join(FILE);
        std::fs::write(&path, b"{broken").unwrap();
        reset_unreadable(&dir, 1, 5_000_000, Ok).unwrap().unwrap();
        assert_eq!(std::fs::read(tmp.path().join("ai_spaces.json.bad-5")).unwrap(), b"{broken");
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        reset_unreadable(&dir, 1, 5_000_000, Ok).unwrap().unwrap();
        let spaces = load(&dir).unwrap();
        assert_eq!(spaces.effective("room", &[]), Effective { mode: Ai, hidden_before: Some(5_000_000) });
        assert_eq!(
            spaces.changes,
            vec![MarkChange { target: RESET_TARGET.into(), mode: None, actor: 1, at: 5_000_000 }]
        );
    }

    #[test]
    fn since_moves_only_when_a_room_opens_again() {
        let human = mark(AiSpaces::default(), "room", Some(Human), 10);
        assert_eq!(human.effective("room", &[]), Effective { mode: Human, hidden_before: None });
        let ai = mark(human.clone(), "room", Some(Ai), 20);
        assert_eq!(ai.effective("room", &[]), Effective { mode: Ai, hidden_before: Some(20) });
        assert_eq!(mark(ai.clone(), "room", Some(Ai), 30), ai, "the same mark again changes nothing");
        assert_eq!(ai.changes.len(), 2);

        let cleared = mark(human, "room", None, 40);
        assert_eq!(cleared.effective("room", &[]).hidden_before, Some(40), "clearing also opened it");
        let marked = mark(ai, "room", None, 50);
        assert_eq!(marked.effective("room", &[]).hidden_before, Some(20), "clearing keeps an older cut-off");
    }

    #[test]
    fn opening_the_server_wide_choice_hides_only_rooms_that_followed_it() {
        let spaces = mark(AiSpaces::default(), "always-ai", Some(Ai), 1).with_default(Human, 1, 10);
        assert_eq!(spaces.effective("plain", &[]).mode, Human);
        assert_eq!(spaces.effective("always-ai", &[]).mode, Ai);
        let spaces = spaces.with_default(Ai, 1, 20);
        assert_eq!(spaces.effective("plain", &[]), Effective { mode: Ai, hidden_before: Some(20) });
        assert_eq!(spaces.effective("always-ai", &[]), Effective { mode: Ai, hidden_before: None });
        assert_eq!(spaces.with_default(Ai, 1, 30), spaces);
        // A room's own "AI space" mark must not bring that closed chat back.
        let own = mark(spaces, "plain", Some(Ai), 40);
        assert_eq!(own.effective("plain", &[]).hidden_before, Some(20));
    }

    #[test]
    fn rooms_in_a_voice_room_follow_it_and_rooms_in_a_folder_do_not() {
        let spaces = mark(mark(AiSpaces::default(), "voice", Some(Human), 1), "folder", Some(Human), 1);
        let channels = [
            channel("voice", ChannelKind::Voice, None),
            channel("breakout", ChannelKind::Voice, Some("voice")),
            channel("inner", ChannelKind::Text, Some("breakout")),
            channel("folder", ChannelKind::Category, None),
            channel("filed", ChannelKind::Text, Some("folder")),
            channel("orphan", ChannelKind::Voice, Some("gone")),
            channel("loose", ChannelKind::Text, Some("gone")),
            channel("loop-a", ChannelKind::Voice, Some("loop-b")),
            channel("loop-b", ChannelKind::Voice, Some("loop-a")),
            channel("dm-1-2", ChannelKind::Dm, None),
            channel("welcome", ChannelKind::Reception, None),
        ];
        let rooms = effective_rooms(&spaces, &channels);
        for closed in ["voice", "breakout", "inner", "orphan", "loop-a", "loop-b"] {
            assert_eq!(rooms[closed].mode, Human, "{closed}");
        }
        assert_eq!(rooms["filed"].mode, Ai);
        assert_eq!(rooms["loose"].mode, Ai, "a missing folder is no voice room");
        for never in ["folder", "dm-1-2", "welcome"] {
            assert!(!rooms.contains_key(never), "{never}");
        }
    }

    #[test]
    fn a_move_never_opens_a_room_or_brings_closed_chat_back() {
        let (_tmp, dir) = dir();
        update(&dir, |spaces| {
            let spaces = mark(spaces.clone(), "human-voice", Some(Human), 1);
            mark(mark(spaces, "reopened", Some(Human), 1), "reopened", Some(Ai), 9)
        })
        .unwrap();
        let channels = [
            channel("human-voice", ChannelKind::Voice, None),
            channel("breakout", ChannelKind::Voice, Some("human-voice")),
            channel("inner", ChannelKind::Text, Some("breakout")),
            channel("reopened", ChannelKind::Voice, None),
            channel("talk", ChannelKind::Text, Some("reopened")),
            channel("folder", ChannelKind::Category, None),
            channel("plain", ChannelKind::Text, None),
        ];
        let before = load(&dir).unwrap();
        keep_across_moves(&dir, &channels, &[("plain", Some("folder")), ("inner", Some("breakout"))], 3, false).unwrap();
        assert_eq!(load(&dir).unwrap(), before, "a move between folders changes nothing");
        keep_across_moves(&dir, &channels, &[("breakout", None), ("talk", Some("folder"))], 3, false).unwrap();
        let after = load(&dir).unwrap();
        assert_eq!(after.own_mode("breakout"), Some(Human));
        assert_eq!(after.own_mode("inner"), None, "it still follows its voice room");
        assert_eq!(after.effective("inner", &["breakout".into()]).mode, Human);
        assert_eq!(after.effective("talk", &[]), Effective { mode: Ai, hidden_before: Some(9) });
        let last = after.changes.last().unwrap();
        assert_eq!((last.target.as_str(), last.mode, last.actor), ("breakout", Some(Human), 3));
    }

    #[test]
    fn a_batch_cannot_open_a_room_halfway_or_close_one_for_someone_who_may_not_mark() {
        let (tmp, dir) = dir();
        update(&dir, |spaces| mark(spaces.clone(), "human-voice", Some(Human), 1)).unwrap();
        let channels = [
            channel("human-voice", ChannelKind::Voice, None),
            channel("other-voice", ChannelKind::Voice, None),
            channel("inner", ChannelKind::Text, Some("human-voice")),
            channel("plain", ChannelKind::Text, None),
            channel("orphan", ChannelKind::Voice, Some("gone")),
            channel("dm-1-2", ChannelKind::Dm, None),
        ];
        let before = load(&dir).unwrap();
        assert_eq!(keep_across_moves(&dir, &channels, &[("plain", Some("dm-1-2"))], 3, true), Err(MoveRefusal::Malformed));
        // Out and back in one batch would be open between the two writes.
        let twice = [("inner", None), ("inner", Some("human-voice"))];
        assert_eq!(keep_across_moves(&dir, &channels, &twice, 3, true), Err(MoveRefusal::Malformed));
        assert_eq!(keep_across_moves(&dir, &channels, &[("inner", Some("gone"))], 3, true), Err(MoveRefusal::Malformed));
        assert_eq!(keep_across_moves(&dir, &channels, &[("plain", Some("human-voice"))], 3, false), Err(MoveRefusal::WouldClose));
        assert_eq!(load(&dir).unwrap(), before, "a refused move writes nothing");
        // Closed at the start and at the end, but open between the writes.
        let through = [("inner", Some("other-voice")), ("other-voice", Some("human-voice"))];
        keep_across_moves(&dir, &channels, &through, 3, true).unwrap();
        assert_eq!(load(&dir).unwrap().own_mode("inner"), Some(Human));
        // A room whose parent is gone was closed; it does not open by moving.
        keep_across_moves(&dir, &channels, &[("orphan", None)], 3, false).unwrap();
        assert_eq!(load(&dir).unwrap().own_mode("orphan"), Some(Human));

        std::fs::write(tmp.path().join(FILE), b"{broken").unwrap();
        assert_eq!(keep_across_moves(&dir, &channels, &[("inner", None)], 3, true), Err(MoveRefusal::Unreadable));
        assert_eq!(keep_across_moves(&dir, &channels, &[("plain", None)], 3, false), Ok(()), "nothing moves");
    }

    #[test]
    fn a_clock_that_went_back_never_shows_older_chat() {
        let spaces = mark(mark(AiSpaces::default(), "room", Some(Human), 1), "room", Some(Ai), 100);
        let spaces = mark(mark(spaces, "room", Some(Human), 50), "room", Some(Ai), 60);
        assert_eq!(spaces.effective("room", &[]).hidden_before, Some(100));
        let spaces = AiSpaces::default().with_default(Human, 1, 1).with_default(Ai, 1, 100);
        assert_eq!(spaces.with_default(Human, 1, 50).with_default(Ai, 1, 60).default_since, Some(100));
    }

    #[test]
    fn the_newest_five_hundred_changes_are_kept_with_who_made_them() {
        let mut spaces = AiSpaces::default();
        for index in 0..501 {
            let mode = if index % 2 == 0 { Human } else { Ai };
            spaces = spaces.with_room_mark("room", &[], Some(mode), 1000 + index, index);
        }
        assert_eq!(spaces.changes.len(), 500);
        assert_eq!(spaces.changes[0].actor, 1001);
        assert_eq!(spaces.changes[499].actor, 1500);
    }
}
