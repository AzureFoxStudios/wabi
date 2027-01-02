//! What an ordinary bot hears, and the commands it registers.
//!
//! A bot with a key does not get the room's chat. It asks
//! `GET /api/bot/inbox` and is given only messages meant for it: ones that
//! @-mention it, answers to its own messages, and its own commands, in
//! community rooms it can open. Private chats and groups never go in.
//!
//! The inbox is memory only: the last 200 events or 15 minutes, whichever
//! ends first. Each event is checked again when it is handed out. Commands
//! live in `<data_dir>/bot_commands.json`, which an older server ignores.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::sync::Notify;
use wabidb::engine::wabi_store::WabiStore;

use crate::{
    bot_policy::{self, mentions},
    channel_access,
    error::{AppError, Result},
    sidecar_store::{SidecarError, SidecarStore},
    state::AppState,
};

const KEEP: usize = 200;
const KEEP_MICROS: i64 = 15 * 60 * 1_000_000;
const MAX_COMMANDS: usize = 30;
const MAX_WAIT: u64 = 25;
/// Another program asked with the same key: this question ends.
pub const NEWER_LISTENER: &str = "Another program is listening with this key";

/// Names the page itself already uses. A bot may not take one of them.
pub const PAGE_COMMANDS: &[&str] = &[
    "help", "h", "?", "me", "spoiler", "search", "s", "dm", "message", "msg", "pay", "payment",
    "directions", "dir", "where", "pin", "p", "unpin", "up", "todo", "todos", "tasks", "calendar",
    "cal", "events", "journal", "j", "diary", "projects", "proj", "business", "planner", "b", "hub",
    "mainchat", "main", "chat", "home", "read", "reader", "book", "3d", "model", "viewport", "map",
    "maps", "scratch", "scratchpad", "pad", "logout", "signout", "exit", "settings", "appearance",
    "theme", "appearence", "apperance", "font", "ui", "density", "align", "avatars", "names",
    "motion", "language", "lang", "sidebar", "rail", "notifications", "notifs", "mentions",
    "previews", "preview", "sound", "ringtone", "mic", "noise", "spatial", "share", "compress",
    "mute", "unmute", "delete", "deletemode",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BotCommand {
    pub name: String,
    pub description: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandFile {
    /// Bot user id as a decimal string.
    #[serde(default)]
    pub bots: std::collections::BTreeMap<String, Vec<BotCommand>>,
}

#[derive(Clone, Debug)]
struct Event {
    seq: u64,
    at: i64,
    kind: &'static str,
    channel_id: String,
    message_id: String,
    text: String,
    author_id: u64,
    author_name: String,
    command: Option<String>,
    rest: Option<String>,
}

struct Listener {
    generation: u64,
    wake: Arc<Notify>,
}

struct BotHeard {
    next: u64,
    events: VecDeque<Event>,
    listener: Option<Listener>,
}

impl Default for BotHeard {
    fn default() -> Self {
        Self { next: 1, events: VecDeque::new(), listener: None }
    }
}

pub struct BotInbox {
    heard: Mutex<HashMap<u64, BotHeard>>,
}

impl Default for BotInbox {
    fn default() -> Self {
        Self { heard: Mutex::new(HashMap::new()) }
    }
}

impl BotInbox {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u64, BotHeard>> {
        self.heard.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn push(&self, bot: u64, event: Event) {
        let mut all = self.lock();
        let heard = all.entry(bot).or_default();
        heard.events.push_back(event);
        Self::trim(heard);
        if let Some(listener) = &heard.listener {
            listener.wake.notify_waiters();
        }
    }

    fn trim(heard: &mut BotHeard) {
        let cutoff = bot_policy::now_micros() - KEEP_MICROS;
        while heard.events.front().is_some_and(|event| event.at < cutoff) {
            heard.events.pop_front();
        }
        while heard.events.len() > KEEP {
            heard.events.pop_front();
        }
    }

    fn take_over(&self, bot: u64) -> (u64, Arc<Notify>) {
        let mut all = self.lock();
        let heard = all.entry(bot).or_default();
        let generation = heard.listener.as_ref().map(|listener| listener.generation + 1).unwrap_or(1);
        if let Some(old) = heard.listener.take() {
            old.wake.notify_waiters();
        }
        let wake = Arc::new(Notify::new());
        heard.listener = Some(Listener { generation, wake: wake.clone() });
        (generation, wake)
    }

    fn still_ours(&self, bot: u64, generation: u64) -> bool {
        self.lock().get(&bot).and_then(|heard| heard.listener.as_ref()).is_some_and(|listener| listener.generation == generation)
    }

    fn snapshot(&self, bot: u64, after: Option<u64>) -> (u64, bool, Vec<Event>) {
        let mut all = self.lock();
        let heard = all.entry(bot).or_default();
        Self::trim(heard);
        let latest = heard.next.saturating_sub(1);
        let Some(after) = after else {
            return (latest, true, Vec::new());
        };
        if after > latest {
            return (latest, true, Vec::new());
        }
        let events = heard.events.iter().filter(|event| event.seq > after).cloned().collect();
        (latest, false, events)
    }

    fn confirm(&self, bot: u64, after: u64) {
        let mut all = self.lock();
        if let Some(heard) = all.get_mut(&bot) {
            heard.events.retain(|event| event.seq > after);
        }
    }
}

pub struct BotCommands {
    store: SidecarStore<CommandFile>,
}

impl BotCommands {
    pub fn open(data_dir: &str) -> Self {
        Self { store: SidecarStore::open(data_dir, "bot_commands.json") }
    }

    pub fn of(&self, bot: u64) -> Vec<BotCommand> {
        self.store.get().ok().and_then(|file| file.bots.get(&bot.to_string()).cloned()).unwrap_or_default()
    }

    pub fn has(&self, bot: u64, name: &str) -> bool {
        self.of(bot).iter().any(|command| command.name == name)
    }

    pub fn set(&self, bot: u64, commands: Vec<BotCommand>) -> Result<()> {
        self.store.update(|file| {
            if commands.is_empty() {
                file.bots.remove(&bot.to_string());
            } else {
                file.bots.insert(bot.to_string(), commands);
            }
        }).map_err(sidecar)
    }

    pub fn forget(&self, bot: u64) {
        let _ = self.set(bot, Vec::new());
    }
}

fn sidecar(error: SidecarError) -> AppError {
    match error {
        SidecarError::Unreadable(_) => AppError::ServiceUnavailable("The bot commands cannot be read".into()),
        SidecarError::NotSaved(_) => AppError::Internal("The bot commands could not be saved".into()),
    }
}

pub fn parse_command(text: &str) -> Option<(String, Option<String>, String)> {
    let line = text.trim();
    let rest = line.strip_prefix('/')?;
    let (head, tail) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let (name, named) = match head.split_once('@') {
        Some((name, bot)) if !bot.is_empty() => (name, Some(bot.to_ascii_lowercase())),
        Some(_) => return None,
        None => (head, None),
    };
    let name = name.to_ascii_lowercase();
    if !valid_name(&name) {
        return None;
    }
    Some((name, named, tail.trim().to_owned()))
}

pub fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=32).contains(&bytes.len()) && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

pub fn reserved(name: &str) -> bool {
    PAGE_COMMANDS.iter().any(|known| *known == name)
}

pub fn checked_commands(raw: &[BotCommand]) -> Result<Vec<BotCommand>> {
    if raw.len() > MAX_COMMANDS {
        return Err(AppError::BadRequest("A bot can have at most 30 commands".into()));
    }
    let mut seen = std::collections::HashSet::new();
    let mut commands = Vec::with_capacity(raw.len());
    for command in raw {
        let name = command.name.trim().to_ascii_lowercase();
        let description = command.description.trim().to_owned();
        if !valid_name(&name) {
            return Err(AppError::BadRequest("A command name is 1 to 32 characters: a-z, 0-9, _ or -".into()));
        }
        if reserved(&name) {
            return Err(AppError::BadRequest(format!("/{name} is a command of the app itself")));
        }
        if description.is_empty() || description.chars().count() > 100 {
            return Err(AppError::BadRequest("A command description is 1 to 100 characters".into()));
        }
        if !seen.insert(name.clone()) {
            return Err(AppError::BadRequest("Each command name is given once".into()));
        }
        commands.push(BotCommand { name, description });
    }
    Ok(commands)
}

/// A command in this text that calls this bot, if any.
pub fn command_calls(state: &AppState, bot: u64, username: &str, handle: Option<&str>, text: &str) -> Option<(String, String)> {
    let (name, named, rest) = parse_command(text)?;
    if !state.bot_commands.has(bot, &name) {
        return None;
    }
    if let Some(named) = named {
        let names = std::iter::once(username).chain(handle);
        if !names.into_iter().any(|known| known.eq_ignore_ascii_case(&named)) {
            return None;
        }
    }
    Some((name, rest))
}

/// After a community message is stored, tell every bot it is meant for.
pub async fn heard(state: &AppState, channel_id: &str, message_id: &str) {
    let Ok(Some(channel)) = state.wdb.get_channel(channel_id).await else { return };
    if channel_access::is_conversation(channel.channel_kind) {
        return;
    }
    if crate::ai_spaces::is_human_space(state, &channel).await {
        return;
    }
    let Ok(Some(message)) = state.wdb.get_message_typed(message_id).await else { return };
    if message.is_deleted || message.is_spoiler || crate::api::e2ee::is_ciphertext(&message.content) {
        return;
    }
    let hidden_before = crate::ai_spaces::hidden_before(state, &channel).await;
    if crate::ai_spaces::is_hidden(hidden_before, message.created_at_micros) {
        return;
    }
    let author = match state.wdb.get_user(message.author_user_id).await {
        Ok(Some(user)) => user,
        _ => return,
    };
    let reply_author = match message.extras.reply_to.as_deref() {
        Some(id) => state.wdb.get_message_typed(id).await.ok().flatten().filter(|quoted| quoted.channel_id == channel_id && !quoted.is_deleted).map(|quoted| quoted.author_user_id),
        None => None,
    };
    let members = match state.wdb.list_channel_members(channel_id).await {
        Ok(members) => members,
        Err(_) => return,
    };
    let now = bot_policy::now_micros();
    for member in members {
        let bot = member.user_id;
        if bot == message.author_user_id || !state.bot_registry.is_bot(bot).await {
            continue;
        }
        if state.bot_addresses.is_address(bot) {
            continue;
        }
        let Ok(Some(account)) = state.wdb.get_user(bot).await else { continue };
        let command = command_calls(state, bot, &account.username, account.handle.as_deref(), &message.content);
        let kind = if command.is_some() {
            "command"
        } else if reply_author == Some(bot) {
            "reply"
        } else if mentions(&message.content, &account.username) || account.handle.as_deref().is_some_and(|handle| mentions(&message.content, handle)) {
            "mention"
        } else {
            continue;
        };
        let seq = {
            let mut all = state.bot_inbox.lock();
            let heard = all.entry(bot).or_default();
            let seq = heard.next;
            heard.next += 1;
            seq
        };
        let (command_name, rest) = command.map(|(name, rest)| (Some(name), Some(rest))).unwrap_or((None, None));
        state.bot_inbox.push(bot, Event {
            seq, at: now, kind, channel_id: channel_id.to_owned(), message_id: message_id.to_owned(),
            text: message.content.clone(), author_id: author.user_id, author_name: author.username.clone(),
            command: command_name, rest,
        });
    }
}

pub async fn inbox(state: &AppState, auth: &crate::auth_extractor::AuthUser, after: Option<&str>, wait: u64) -> Result<Value> {
    if !auth.is_bot {
        return Err(AppError::Forbidden("Only bot accounts can use /api/bot/inbox".into()));
    }
    if state.bot_addresses.is_address(auth.user_id as u64) {
        return Err(AppError::Forbidden("An address that posts does not listen".into()));
    }
    let wait = wait.min(MAX_WAIT);
    let given = after.filter(|cursor| !cursor.is_empty());
    let parsed = given.and_then(|cursor| cursor.parse::<u64>().ok());
    let unknown = given.is_some() && parsed.is_none();
    let first = given.is_none();
    let bot = auth.user_id as u64;
    let (generation, wake) = state.bot_inbox.take_over(bot);
    state.member_ai_use.note(bot);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
    let mut stop = state.stopping.subscribe();
    // A first question, or a cursor from before a restart, begins now.
    let mut cursor = if first || unknown {
        state.bot_inbox.snapshot(bot, Some(0)).0
    } else {
        parsed.unwrap()
    };
    let began_fresh = first || unknown;
    loop {
        if *stop.borrow() {
            return Ok(json!({ "events": [], "cursor": cursor.to_string(), "fresh": began_fresh }));
        }
        if !state.bot_inbox.still_ours(bot, generation) {
            return Err(AppError::Conflict(NEWER_LISTENER.into()));
        }
        if !began_fresh {
            state.bot_inbox.confirm(bot, cursor);
        }
        let (latest, _, pending) = state.bot_inbox.snapshot(bot, Some(cursor));
        let mut events = Vec::new();
        for event in pending {
            if let Some(ready) = still_meant(state, auth, &event).await? {
                events.push(ready);
            }
        }
        if !events.is_empty() {
            let next = events.last().and_then(|event| event["cursor"].as_str()).unwrap_or("0");
            return Ok(json!({ "events": events, "cursor": next, "fresh": began_fresh }));
        }
        if wait == 0 || tokio::time::Instant::now() >= deadline {
            return Ok(json!({ "events": [], "cursor": latest.max(cursor).to_string(), "fresh": began_fresh }));
        }
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        tokio::select! {
            _ = wake.notified() => {}
            _ = tokio::time::sleep(left) => {}
            _ = stop.changed() => {}
        }
        state.member_ai_use.note(bot);
        let _ = auth.admit_current(state).await?;
        cursor = if began_fresh { cursor } else { parsed.unwrap_or(cursor) };
    }
}

async fn still_meant(state: &AppState, auth: &crate::auth_extractor::AuthUser, event: &Event) -> Result<Option<Value>> {
    if state.bots_paused().await {
        return Ok(None);
    }
    let channel = match channel_access::require_access(state, auth.user_id, &event.channel_id).await {
        Ok(channel) => channel,
        Err(AppError::Forbidden(_) | AppError::NotFound(_)) => return Ok(None),
        Err(error) => return Err(error),
    };
    if channel_access::is_conversation(channel.channel_kind) || crate::ai_spaces::is_human_space(state, &channel).await {
        return Ok(None);
    }
    let Some(message) = state.wdb.get_message_typed(&event.message_id).await? else { return Ok(None) };
    if message.is_deleted || message.channel_id != event.channel_id || message.is_spoiler || crate::api::e2ee::is_ciphertext(&message.content) {
        return Ok(None);
    }
    let hidden_before = crate::ai_spaces::hidden_before(state, &channel).await;
    if crate::ai_spaces::is_hidden(hidden_before, message.created_at_micros) {
        return Ok(None);
    }
    if crate::member_ai_wake::caller_is_out(state, auth.user_id as u64, &event.message_id, event.author_id, state.bot_registry.is_bot(event.author_id).await, None, &event.channel_id).await? {
        return Ok(None);
    }
    let mut row = json!({
        "cursor": event.seq.to_string(),
        "kind": event.kind,
        "channelId": event.channel_id,
        "messageId": event.message_id,
        "text": message.content,
        "author": { "id": event.author_id, "name": event.author_name },
    });
    if event.kind == "command" {
        row["command"] = json!(event.command);
        row["rest"] = json!(event.rest.clone().unwrap_or_default());
    }
    Ok(Some(row))
}

/// Commands of bots in this room, for the `/` menu.
pub async fn room_commands(state: &AppState, auth: &crate::auth_extractor::AuthUser, channel_id: &str) -> Result<Value> {
    if auth.is_bot {
        return Err(AppError::Forbidden("Bot commands of a room are for people".into()));
    }
    let channel = channel_access::require_access(state, auth.user_id, channel_id).await?;
    if channel_access::is_conversation(channel.channel_kind) {
        return Ok(json!({ "commands": [] }));
    }
    let members = state.wdb.list_channel_members(channel_id).await?;
    let mut listed = Vec::new();
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut rows = Vec::new();
    for member in members {
        let bot = member.user_id;
        if !state.bot_registry.is_bot(bot).await || !state.bot_registry.is_enabled(bot).await {
            continue;
        }
        if channel_access::require_access(state, bot as i64, channel_id).await.is_err() {
            continue;
        }
        let Some(user) = state.wdb.get_user(bot).await? else { continue };
        for command in state.bot_commands.of(bot) {
            *counts.entry(command.name.clone()).or_default() += 1;
            rows.push((command, user.username.clone(), user.profile_picture.clone(), bot));
        }
    }
    for (command, username, picture, bot) in rows {
        let shared = counts.get(&command.name).copied().unwrap_or(0) > 1;
        listed.push(json!({
            "name": command.name,
            "description": command.description,
            "botUserId": bot,
            "botName": username,
            "picture": picture,
            "typed": if shared { format!("/{}@{}", command.name, username) } else { format!("/{}", command.name) },
        }));
    }
    Ok(json!({ "commands": listed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_line_is_read_and_page_names_are_reserved() {
        assert_eq!(parse_command("/roll 2d6"), Some(("roll".into(), None, "2d6".into())));
        assert_eq!(parse_command("/roll@dice 2d6"), Some(("roll".into(), Some("dice".into()), "2d6".into())));
        assert_eq!(parse_command("/Roll"), Some(("roll".into(), None, String::new())));
        assert!(parse_command("roll 2d6").is_none());
        assert!(parse_command("/").is_none());
        assert!(reserved("help") && reserved("mute") && !reserved("roll"));
        assert!(checked_commands(&[BotCommand { name: "help".into(), description: "x".into() }]).is_err());
        assert!(checked_commands(&[BotCommand { name: "roll".into(), description: "roll some dice".into() }]).is_ok());
    }
}
