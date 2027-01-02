//! What an ordinary bot hears, and the commands it registers.
//!
//! A bot with a key does not get the room's chat. It asks `GET /api/bot/inbox` and is
//! given only what is meant for it: messages that @-mention it, answers to its own
//! messages, and its own commands, in community rooms it can open. Private chats and
//! groups never go in.
//!
//! In memory only, and only for a bot that asked in the last 15 minutes: its last 200
//! events of that time. An event is a message id. What the bot gets is made from the
//! message as it is when it is handed out, and all rights are asked again then.
//!
//! A cursor is this start of the server and a number. One count runs for all bots, so a
//! number is never given twice, also when what was kept for a bot has gone away.
//!
//! Commands live in `<data_dir>/bot_commands.json`, which an older server ignores.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::sync::Notify;
use wabidb::{
    domain::{Message, User},
    engine::wabi_store::WabiStore,
};

use crate::{
    api::ai_list,
    auth_extractor::AuthUser,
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
/// The test `page_commands_match_the_page` reads the page's own files.
pub const PAGE_COMMANDS: &[&str] = &[
    "help", "h", "?", "me", "spoiler", "search", "s", "dm", "message", "msg", "pay", "payment",
    "directions", "dir", "where", "pin", "p", "unpin", "up", "todo", "todos", "tasks", "calendar",
    "cal", "events", "journal", "j", "diary", "projects", "proj", "business", "planner", "b", "hub",
    "mainchat", "main", "chat", "home", "read", "reader", "book", "3d", "model", "viewport", "map",
    "maps", "scratch", "scratchpad", "pad", "logout", "signout", "exit", "settings", "appearance",
    "theme", "appearence", "apperance", "font", "ui", "density", "align", "avatars", "names",
    "motion", "language", "lang", "sidebar", "rail", "notifications", "notifs", "mentions",
    "previews", "preview", "sound", "ringtone", "mic", "noise", "spatial", "share", "compress",
    "mute", "unmute", "delete", "deletemode", "poll",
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
    /// The bots that ever asked for what they heard: small programs, and no "server AI" in a room.
    #[serde(default)]
    pub programs: std::collections::BTreeSet<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Event {
    number: u64,
    at: i64,
    channel_id: String,
    message_id: String,
}

/// The newest question of a bot.
struct Listener {
    generation: u64,
    wake: Arc<Notify>,
}

struct BotHeard {
    /// Nothing was kept before this number, so an older cursor is unknown.
    since: u64,
    events: VecDeque<Event>,
    listener: Listener,
    asked: i64,
}

#[derive(Default)]
struct Heard {
    /// The newest number given to an event.
    last: u64,
    generations: u64,
    bots: HashMap<u64, BotHeard>,
}

impl Heard {
    /// What is kept for a bot that stopped asking goes away, and so does what is too old.
    fn sweep(&mut self, now: i64) {
        let cutoff = now - KEEP_MICROS;
        self.bots.retain(|_, heard| heard.asked >= cutoff);
        for heard in self.bots.values_mut() {
            while heard.events.front().is_some_and(|event| event.at < cutoff) {
                heard.events.pop_front();
            }
        }
    }
}

/// One question: whose turn it is, where it begins, and what wakes it.
struct Question {
    generation: u64,
    wake: Arc<Notify>,
    from: u64,
    fresh: bool,
}

pub struct BotInbox {
    /// Random mark of this start. A cursor from another start is unknown.
    mark: String,
    heard: Mutex<Heard>,
}

impl Default for BotInbox {
    fn default() -> Self {
        Self { mark: uuid::Uuid::new_v4().simple().to_string(), heard: Mutex::default() }
    }
}

impl BotInbox {
    fn lock(&self) -> std::sync::MutexGuard<'_, Heard> {
        self.heard.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn cursor(&self, number: u64) -> String {
        format!("{}:{number}", self.mark)
    }

    fn read_cursor(&self, given: Option<&str>) -> Option<u64> {
        let (mark, number) = given?.split_once(':')?;
        (mark == self.mark).then(|| number.parse().ok()).flatten()
    }

    /// The bots a message could be for: usually none, and then nobody looks any further.
    fn asked_lately(&self, now: i64) -> Vec<u64> {
        let mut heard = self.lock();
        heard.sweep(now);
        heard.bots.keys().copied().collect()
    }

    /// Called once a minute, so that what is kept also goes when nothing new is said.
    pub fn sweep(&self, now: i64) {
        self.lock().sweep(now);
    }

    /// The number and its place in the line are given under one lock: put in later, a smaller
    /// number would be thrown away unread when the bot confirms the bigger one.
    fn put(&self, bot: u64, channel_id: &str, message_id: &str, now: i64) {
        let mut heard = self.lock();
        heard.sweep(now);
        if !heard.bots.contains_key(&bot) {
            return;
        }
        heard.last += 1;
        let event = Event { number: heard.last, at: now, channel_id: channel_id.to_owned(), message_id: message_id.to_owned() };
        if let Some(kept) = heard.bots.get_mut(&bot) {
            kept.events.push_back(event);
            if kept.events.len() > KEEP {
                kept.events.pop_front();
            }
            kept.listener.wake.notify_one();
        }
    }

    /// A question begins, and every earlier one with the same key ends. Its cursor confirms
    /// what came before. Without a cursor we know, it begins now.
    fn begin(&self, bot: u64, after: Option<&str>, now: i64) -> Question {
        let after = self.read_cursor(after);
        let mut heard = self.lock();
        heard.sweep(now);
        heard.generations += 1;
        let (generation, last, wake) = (heard.generations, heard.last, Arc::new(Notify::new()));
        let listener = Listener { generation, wake: wake.clone() };
        let old = heard.bots.remove(&bot);
        if let Some(old) = &old {
            old.listener.wake.notify_one();
        }
        let known = after.and_then(|after| old.filter(|old| (old.since..=last).contains(&after)).map(|old| (after, old)));
        let (from, fresh, kept) = match known {
            Some((after, mut old)) => {
                old.events.retain(|event| event.number > after);
                (after, false, BotHeard { listener, asked: now, ..old })
            }
            None => (last, true, BotHeard { since: last, events: VecDeque::new(), listener, asked: now }),
        };
        heard.bots.insert(bot, kept);
        Question { generation, wake, from, fresh }
    }

    /// Every question that waits looks again, and ends if its bot may not ask any more.
    pub fn wake_all(&self) {
        for heard in self.lock().bots.values() {
            heard.listener.wake.notify_one();
        }
    }

    /// Its key has ended: the question that waits answers so at once, and nothing is kept for it.
    pub fn stop_listening(&self, bot: u64) {
        if let Some(old) = self.lock().bots.remove(&bot) {
            old.listener.wake.notify_one();
        }
    }

    /// What came after `from`, and the newest number there is. `None` when a newer question took over.
    fn look(&self, bot: u64, generation: u64, from: u64) -> Option<(u64, Vec<Event>)> {
        let heard = self.lock();
        let kept = heard.bots.get(&bot).filter(|kept| kept.listener.generation == generation)?;
        Some((heard.last, kept.events.iter().filter(|event| event.number > from).cloned().collect()))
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

    /// A name the page took for itself later is no command of a bot any more, here and below.
    pub fn has(&self, bot: u64, name: &str) -> bool {
        !reserved(name) && self.store.get().is_ok_and(|file| file.bots.get(&bot.to_string()).is_some_and(|all| all.iter().any(|command| command.name == name)))
    }

    /// Whether this text is a command of any bot, in whatever room.
    pub fn is_one(&self, text: &str) -> bool {
        parse_command(text).is_some_and(|(name, ..)| !reserved(&name) && self.store.get().is_ok_and(|file| file.bots.values().flatten().any(|command| command.name == name)))
    }

    /// The bots that registered any.
    fn all(&self) -> Vec<(u64, Vec<BotCommand>)> {
        let file = self.store.get().unwrap_or_default();
        file.bots.iter().filter_map(|(bot, commands)| {
            let good: Vec<_> = commands.iter().filter(|command| !reserved(&command.name)).cloned().collect();
            Some((bot.parse().ok()?, good)).filter(|(_, good)| !good.is_empty())
        }).collect()
    }

    pub fn file_is_damaged(&self) -> bool {
        self.store.is_damaged()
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

    pub fn is_program(&self, bot: u64) -> bool {
        self.store.get().is_ok_and(|file| file.programs.contains(&bot))
    }

    /// It is written once for each bot. Without it the bot is only called by the wrong word.
    fn note_program(&self, bot: u64) {
        if self.is_program(bot) {
            return;
        }
        if let Err(error) = self.store.update(|file| { file.programs.insert(bot); }) {
            tracing::warn!(%error, bot, "bot_commands.json does not say yet that this bot is a program");
        }
    }

    /// A bot that is gone is in no menu, whether or not this could be saved.
    pub fn forget(&self, bot: u64) {
        let forgotten = self.store.update(|file| {
            file.bots.remove(&bot.to_string());
            file.programs.remove(&bot);
        });
        if let Err(error) = forgotten {
            tracing::warn!(%error, bot, "the commands of a bot that is gone are still in bot_commands.json");
        }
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
        Some((name, bot)) if !bot.is_empty() => (name, Some(in_one_word(bot))),
        Some(_) => return None,
        None => (head, None),
    };
    let name = name.to_ascii_lowercase();
    if !valid_name(&name) {
        return None;
    }
    Some((name, named, tail.trim().to_owned()))
}

/// How a bot is named behind a command: nothing after a space belongs to it any more.
fn in_one_word(name: &str) -> String {
    name.chars().filter(|c| !c.is_whitespace()).flat_map(char::to_lowercase).collect()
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

/// The command in this text and what follows it, if it calls this bot.
pub fn command_for(state: &AppState, bot: &User, text: &str) -> Option<(String, String)> {
    let (name, named, rest) = parse_command(text)?;
    let meant = named.is_none_or(|named| names(bot).any(|name| in_one_word(name) == named));
    (meant && state.bot_commands.has(bot.user_id, &name)).then_some((name, rest))
}

fn names(bot: &User) -> impl Iterator<Item = &str> {
    std::iter::once(bot.username.as_str()).chain(bot.handle.as_deref())
}

/// Whether the text calls this bot, with an @ or with one of its commands. Both ways go
/// through the same rules (`api::bots::require_trigger`).
pub fn calls(state: &AppState, bot: &User, text: &str) -> bool {
    names(bot).any(|name| mentions(text, name)) || command_for(state, bot, text).is_some()
}

/// Why this message is for the bot.
enum Meant {
    Command(String, String),
    Reply,
    Mention,
}

async fn meant_for(state: &AppState, bot: &User, message: &Message) -> Result<Option<Meant>> {
    if let Some((name, rest)) = command_for(state, bot, &message.content) {
        return Ok(Some(Meant::Command(name, rest)));
    }
    if let Some(id) = message.extras.reply_to.as_deref() {
        let answered = state.wdb.get_message_typed(id).await?;
        if answered.is_some_and(|answered| answered.author_user_id == bot.user_id && answered.channel_id == message.channel_id && !answered.is_deleted) {
            return Ok(Some(Meant::Reply));
        }
    }
    Ok(calls(state, bot, &message.content).then_some(Meant::Mention))
}

/// Whether an address posted this, also when it is gone by now. Its account can have come back as a
/// bot with a key: what that one writes is its own. Waits for no lock.
pub fn came_through_an_address(state: &AppState, message: &Message) -> bool {
    let author = message.author_user_id;
    state.bot_addresses.is_address(author)
        || state.bot_addresses.was_address(author) && !state.bot_registry.had_its_key_at(author, message.created_at_micros)
}

/// A guest's message calls no bot, and neither does what came through an address that posts.
async fn can_call(state: &AppState, message: &Message) -> Result<Option<User>> {
    if came_through_an_address(state, message) {
        return Ok(None);
    }
    Ok(state.wdb.get_user(message.author_user_id).await?.filter(|author| !crate::guest_departure::is_guest_row(author)))
}

/// Put a stored message in the line of every bot it is meant for. Whether the bot gets it is
/// decided when it asks.
pub async fn heard(state: &AppState, channel_id: &str, message_id: &str) -> Result<()> {
    let now = bot_policy::now_micros();
    let off = state.bot_registry.switched_off_now();
    let mut here = Vec::new();
    for bot in state.bot_inbox.asked_lately(now) {
        if !off.contains(&bot) && channel_access::is_member(state, bot as i64, channel_id).await? {
            here.push(bot);
        }
    }
    if here.is_empty() {
        return Ok(());
    }
    let Some(channel) = state.wdb.get_channel(channel_id).await? else { return Ok(()) };
    if channel_access::is_conversation(channel.channel_kind) {
        return Ok(());
    }
    let Some(message) = state.wdb.get_message_typed(message_id).await? else { return Ok(()) };
    if can_call(state, &message).await?.is_none() {
        return Ok(());
    }
    for bot in here {
        if bot == message.author_user_id {
            continue;
        }
        let Some(account) = state.wdb.get_user(bot).await? else { continue };
        if meant_for(state, &account, &message).await?.is_some() {
            state.bot_inbox.put(bot, channel_id, message_id, now);
        }
    }
    Ok(())
}

/// `heard` for a message that has gone out to the people already, so nobody waits for it. On a
/// server where no bot listens this is one look into memory.
pub fn heard_later(state: &Arc<AppState>, channel_id: &str, message_id: &str) {
    if state.bot_inbox.asked_lately(bot_policy::now_micros()).is_empty() {
        return;
    }
    let (state, channel_id, message_id) = (state.clone(), channel_id.to_owned(), message_id.to_owned());
    tokio::spawn(async move {
        if let Err(error) = heard(&state, &channel_id, &message_id).await {
            tracing::warn!(%error, "a message could not be put in the line of a bot");
        }
    });
}

/// How long a question may stay open: below the time limit of every request.
fn longest_wait() -> u64 {
    MAX_WAIT.min(crate::app_router::api_time_limit().as_secs().saturating_sub(5))
}

/// Why a question ended before its time: its key is no longer good, or another program took over.
async fn ended(state: &AppState, auth: &AuthUser) -> AppError {
    match auth.admit_current(state).await {
        Ok(_) => AppError::Conflict(NEWER_LISTENER.into()),
        Err(error) => error,
    }
}

/// The bot's question. It answers as soon as there is something, and else after `wait` seconds.
pub async fn inbox(state: &AppState, auth: &AuthUser, after: Option<&str>, wait: u64) -> Result<Value> {
    if !auth.is_bot {
        return Err(AppError::Forbidden("Only bot accounts can use /api/bot/inbox".into()));
    }
    let bot = auth.user_id as u64;
    if state.bot_addresses.is_address(bot) {
        return Err(AppError::Forbidden("An address that posts does not listen".into()));
    }
    state.bot_commands.note_program(bot);
    let aside = state.instance_operations.body_wait();
    let mut stop = state.stopping.clone();
    let question = state.bot_inbox.begin(bot, after, bot_policy::now_micros());
    let end = tokio::time::Instant::now() + Duration::from_secs(wait.min(longest_wait()));
    let mut from = question.from;
    loop {
        // Before the look: an event that comes right after it still wakes this question.
        let woken = question.wake.notified();
        tokio::pin!(woken);
        woken.as_mut().enable();
        let Some((newest, waiting)) = state.bot_inbox.look(bot, question.generation, from) else { return Err(ended(state, auth).await) };
        // Only now: a question that has ended is no use.
        state.member_ai_use.note(bot, &auth.jti);
        let mut events = Vec::new();
        for event in &waiting {
            match still_meant(state, auth, event).await {
                Ok(Some(ready)) => events.push(ready),
                Ok(None) => {}
                // The others are still good.
                Err(error) => tracing::warn!(%error, bot, "one event of a bot could not be handed out"),
            }
        }
        from = newest;
        let over = *stop.borrow_and_update() || tokio::time::Instant::now() >= end;
        // A key that was renewed meanwhile, or a pause, ends it here. Also before it waits: a pause
        // wakes only the questions that are there when it is saved.
        drop(auth.admit_current(state).await?);
        if over || !events.is_empty() {
            if state.bot_inbox.look(bot, question.generation, from).is_none() {
                return Err(ended(state, auth).await);
            }
            // Two messages of one moment can have been put in the other way round.
            events.sort_by_key(|(place, _)| *place);
            let events: Vec<Value> = events.into_iter().map(|(_, event)| event).collect();
            return Ok(json!({ "events": events, "cursor": state.bot_inbox.cursor(newest), "fresh": question.fresh }));
        }
        // Nothing is begun while it waits, so a live backup does not wait for it.
        aside.until(async {
            tokio::select! {
                _ = woken => {}
                _ = tokio::time::sleep_until(end) => {}
                _ = stop.changed() => {}
            }
        }, || {}).await;
    }
}

/// The event as the message is now, and its place in the chat. `None` when the bot may not
/// have it any more, or when the message no longer calls it.
async fn still_meant(state: &AppState, auth: &AuthUser, event: &Event) -> Result<Option<(u64, Value)>> {
    let bot = auth.user_id as u64;
    if state.bots_paused().await {
        return Ok(None);
    }
    // Every ban and removal takes the writer.
    let membership = state.membership_gate.clone().read_owned().await;
    let channel = match channel_access::require_access(state, auth.user_id, &event.channel_id).await {
        Ok(channel) => channel,
        Err(AppError::Forbidden(_) | AppError::NotFound(_)) => return Ok(None),
        Err(error) => return Err(error),
    };
    if channel_access::is_conversation(channel.channel_kind) || crate::ai_spaces::is_human_space(state, &channel).await {
        return Ok(None);
    }
    let Some(message) = state.wdb.get_message_typed(&event.message_id).await? else { return Ok(None) };
    if message.is_deleted
        || message.channel_id != event.channel_id
        || crate::api::e2ee::is_ciphertext(&message.content)
        || crate::ai_spaces::is_hidden(crate::ai_spaces::hidden_before(state, &channel).await, message.created_at_micros)
    {
        return Ok(None);
    }
    let Some(author) = can_call(state, &message).await? else { return Ok(None) };
    let by_bot = state.bot_registry.is_bot(author.user_id).await;
    if crate::member_ai_wake::caller_is_out(state, bot, &event.message_id, author.user_id, by_bot, None, &event.channel_id).await? {
        return Ok(None);
    }
    let Some(account) = state.wdb.get_user(bot).await? else { return Ok(None) };
    let Some(meant) = meant_for(state, &account, &message).await? else { return Ok(None) };
    drop(membership);
    // One program that hears another could go on for ever: it hears only what the owner's
    // limits for AIs that answer each other leave it.
    if by_bot && !crate::api::bots::may_be_called_by_a_bot(state, auth, &channel, &event.message_id).await? {
        return Ok(None);
    }
    let mut row = json!({
        "kind": match meant { Meant::Command(..) => "command", Meant::Reply => "reply", Meant::Mention => "mention" },
        "channelId": event.channel_id,
        "messageId": event.message_id,
        "text": message.content,
        "author": { "id": author.user_id, "name": author.username },
    });
    if let Meant::Command(name, rest) = meant {
        row["command"] = json!(name);
        row["rest"] = json!(rest);
    }
    if let Some(poll) = crate::api::ai_polls::with_votes(state, &event.message_id, &message.content).await {
        row["poll"] = poll;
    }
    Ok(Some((message.commit_seq, row)))
}

/// Commands of the bots in this room, for the `/` menu: only what works here now.
pub async fn room_commands(state: &AppState, auth: &AuthUser, channel_id: &str) -> Result<Value> {
    if auth.is_bot {
        return Err(AppError::Forbidden("Bot commands of a room are for people".into()));
    }
    let nothing = || Ok(json!({ "commands": [] }));
    let channel = channel_access::require_access(state, auth.user_id, channel_id).await?;
    let off = state.bot_registry.switched_off_now();
    let mut bots = state.bot_commands.all();
    bots.retain(|(bot, _)| !off.contains(bot));
    // A guest's message calls no bot, and neither does one in a Live channel: it is not kept.
    if bots.is_empty()
        || auth.is_guest
        || channel_access::is_conversation(channel.channel_kind)
        || crate::api::channels::is_live(state, channel_id).await
        || state.bots_paused().await
    {
        return nothing();
    }
    let mut rows = Vec::new();
    for (bot, commands) in bots {
        // One that only reads here, as in an Announcement channel it was not picked for, answers nobody.
        if matches!(ai_list::rights_in(state, bot, &channel).await?, ai_list::Rights::None | ai_list::Rights::Read) {
            continue;
        }
        match channel_access::require_participation(state, bot as i64, channel_id).await {
            Ok(_) => {}
            Err(AppError::Forbidden(_) | AppError::NotFound(_) | AppError::Restricted { .. }) => continue,
            Err(error) => return Err(error),
        }
        let Some(user) = state.wdb.get_user(bot).await? else { continue };
        rows.extend(commands.into_iter().map(|command| (command, user.clone())));
    }
    let mut counts: HashMap<String, usize> = HashMap::new();
    for (command, _) in &rows {
        *counts.entry(command.name.clone()).or_default() += 1;
    }
    rows.sort_by(|(a, one), (b, two)| (&a.name, one.user_id).cmp(&(&b.name, two.user_id)));
    let listed: Vec<Value> = rows.into_iter().map(|(command, user)| {
        let shared = counts[&command.name] > 1;
        json!({
            "name": command.name,
            "description": command.description,
            "botUserId": user.user_id,
            "botName": user.username,
            "picture": user.profile_picture,
            "typed": if shared { format!("/{}@{}", command.name, in_one_word(&user.username)) } else { format!("/{}", command.name) },
        })
    }).collect();
    Ok(json!({ "commands": listed }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashSet, fs, path::PathBuf};

    #[test]
    fn a_command_line_is_read_and_page_names_are_reserved() {
        assert_eq!(parse_command("/roll 2d6"), Some(("roll".into(), None, "2d6".into())));
        assert_eq!(parse_command("/roll@dice 2d6"), Some(("roll".into(), Some("dice".into()), "2d6".into())));
        assert_eq!(parse_command("/Roll"), Some(("roll".into(), None, String::new())));
        assert!(parse_command("roll 2d6").is_none());
        assert!(parse_command("/").is_none());
        assert!(reserved("help") && reserved("mute") && reserved("poll") && !reserved("roll"));
        assert!(checked_commands(&[BotCommand { name: "help".into(), description: "x".into() }]).is_err());
        assert!(checked_commands(&[BotCommand { name: "poll".into(), description: "x".into() }]).is_err());
        assert!(checked_commands(&[BotCommand { name: "roll".into(), description: "roll some dice".into() }]).is_ok());
    }

    #[test]
    fn page_commands_match_the_page() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let mut names = HashSet::new();
        let commands = fs::read_to_string(root.join("frontend/src/lib/commands.ts")).expect("commands.ts");
        for cap in regex::Regex::new(r"(?m)^\t\tname: '([^']+)'").unwrap().captures_iter(&commands) {
            names.insert(cap[1].to_ascii_lowercase());
        }
        for cap in regex::Regex::new(r"aliases: \[([^\]]+)\]").unwrap().captures_iter(&commands) {
            for piece in cap[1].split(',') {
                let name = piece.trim().trim_matches('\'');
                if !name.is_empty() {
                    names.insert(name.to_ascii_lowercase());
                }
            }
        }
        let rooms = fs::read_to_string(root.join("frontend/src/lib/commands/roomCommands.ts")).expect("roomCommands.ts");
        if let Some(block) = rooms.split("ROOM_COMMANDS = {").nth(1).and_then(|rest| rest.split('}').next()) {
            for piece in block.split(',') {
                if let Some(name) = piece.split(':').next() {
                    let name = name.trim().trim_matches(|c| c == '\'' || c == '"');
                    if !name.is_empty() {
                        names.insert(name.to_string());
                    }
                }
            }
        }
        names.extend(["me", "spoiler", "delete", "deletemode"].into_iter().map(str::to_string));
        let settings = fs::read_to_string(root.join("frontend/src/lib/commands/quickSettings.ts")).expect("quickSettings.ts");
        for block in ["QUICK_SETTINGS = {", "QUICK_WORDS:"] {
            if let Some(rest) = settings.split(block).nth(1) {
                let body = rest.split("};").next().unwrap_or(rest);
                for cap in regex::Regex::new(r"(?m)^\t([a-z0-9_-]+):").unwrap().captures_iter(body) {
                    names.insert(cap[1].to_string());
                }
                for line in body.lines().filter(|line| line.contains("page:") && line.contains("also:")) {
                    if let Some(cap) = regex::Regex::new(r"also: \[([^\]]+)\]").unwrap().captures(line) {
                        for piece in cap[1].split(',') {
                            let name = piece.trim().trim_matches('\'');
                            if valid_name(name) {
                                names.insert(name.to_string());
                            }
                        }
                    }
                }
            }
        }
        let reserved: HashSet<_> = PAGE_COMMANDS.iter().map(|name| name.to_string()).collect();
        for name in &names {
            assert!(reserved.contains(name), "the page uses /{name}, which a bot may still take");
        }
        for name in &reserved {
            assert!(names.contains(name), "/{name} is reserved but the page does not use it");
        }
    }

    fn numbers(inbox: &BotInbox, bot: u64, question: &Question, from: u64) -> Option<(u64, Vec<u64>)> {
        inbox.look(bot, question.generation, from).map(|(newest, events)| (newest, events.iter().map(|event| event.number).collect()))
    }

    #[test]
    fn a_cursor_we_do_not_know_begins_now() {
        let inbox = BotInbox::default();
        assert!(inbox.begin(7, None, 0).fresh);
        inbox.put(7, "c", "a", 0);
        inbox.put(7, "c", "b", 0);
        for unknown in ["57", "other:1", "other:57", "", "::"] {
            inbox.put(7, "c", "x", 0);
            let question = inbox.begin(7, Some(unknown), 0);
            assert!(question.fresh, "{unknown}");
            assert!(numbers(&inbox, 7, &question, question.from).unwrap().1.is_empty(), "{unknown}");
        }
        // One of this start that says more than was ever given out.
        assert!(inbox.begin(7, Some(&inbox.cursor(999)), 0).fresh);
        // And one that is older than what is kept for this bot.
        assert!(inbox.begin(7, Some(&inbox.cursor(1)), 0).fresh);
        let end = question_end(&inbox);
        assert!(!inbox.begin(7, Some(&inbox.cursor(end)), 0).fresh);
        // The number alone says nothing: from another start it stood for other messages.
        assert!(inbox.begin(7, Some(&format!("other:{end}")), 0).fresh);
    }

    fn question_end(inbox: &BotInbox) -> u64 {
        inbox.lock().last
    }

    /// Many messages at once, and a program that confirms all the time. With the number taken
    /// under one lock and put in under another, some never arrive.
    #[test]
    fn nothing_gets_lost_while_many_write_and_one_confirms() {
        const WRITERS: u64 = 8;
        const EACH: u64 = 400;
        let inbox = BotInbox::default();
        let mut question = inbox.begin(7, None, 0);
        let mut got = Vec::new();
        std::thread::scope(|scope| {
            for writer in 0..WRITERS {
                let inbox = &inbox;
                scope.spawn(move || for n in 0..EACH {
                    // Never more waiting than are kept.
                    while inbox.lock().bots[&7].events.len() > KEEP / 2 {
                        std::thread::yield_now();
                    }
                    inbox.put(7, "c", &format!("{writer}-{n}"), 0);
                });
            }
            let started = std::time::Instant::now();
            while got.len() < (WRITERS * EACH) as usize && started.elapsed() < Duration::from_secs(20) {
                let (newest, events) = inbox.look(7, question.generation, question.from).unwrap();
                got.extend(events.into_iter().map(|event| event.message_id));
                question = inbox.begin(7, Some(&inbox.cursor(newest)), 0);
                assert!(!question.fresh);
            }
        });
        assert_eq!(got.len(), (WRITERS * EACH) as usize);
        assert_eq!(got.iter().collect::<HashSet<_>>().len(), got.len(), "one came twice");
    }

    /// The program has looked, found nothing, and goes to sleep. What comes in between wakes it.
    #[tokio::test]
    async fn an_event_between_the_look_and_the_wait_is_no_lost_wake_up() {
        let inbox = BotInbox::default();
        let question = inbox.begin(7, None, 0);
        assert!(numbers(&inbox, 7, &question, question.from).unwrap().1.is_empty());
        inbox.put(7, "c", "a", 0);
        tokio::time::timeout(Duration::from_secs(1), question.wake.notified()).await.expect("nobody woke it");
    }

    #[test]
    fn a_newer_question_ends_the_older_one_and_takes_over_what_waits() {
        let inbox = BotInbox::default();
        let first = inbox.begin(7, None, 0);
        inbox.put(7, "c", "a", 0);
        let second = inbox.begin(7, Some(&inbox.cursor(first.from)), 0);
        assert!(numbers(&inbox, 7, &first, 0).is_none());
        assert_eq!(numbers(&inbox, 7, &second, second.from), Some((1, vec![1])));
    }

    #[test]
    fn only_the_last_two_hundred_are_kept() {
        let inbox = BotInbox::default();
        let question = inbox.begin(7, None, 0);
        for n in 0..250 {
            inbox.put(7, "c", &n.to_string(), 0);
        }
        let (newest, events) = numbers(&inbox, 7, &question, 0).unwrap();
        assert_eq!((newest, events.len(), events[0]), (250, 200, 51));
    }

    /// Nothing new is said here: the sweep of every minute does it alone.
    #[test]
    fn what_nobody_asks_for_goes_away_by_itself() {
        let inbox = BotInbox::default();
        let minute = 60 * 1_000_000;
        let question = inbox.begin(7, None, 0);
        inbox.put(7, "c", "old", 0);
        inbox.put(7, "c", "new", 10 * minute);
        inbox.sweep(15 * minute);
        assert_eq!(numbers(&inbox, 7, &question, 0).unwrap().1, [1, 2], "the last moment");
        // It asked again meanwhile, so only the event that is too old goes.
        let again = inbox.begin(7, Some(&inbox.cursor(0)), 15 * minute);
        assert!(!again.fresh);
        inbox.sweep(15 * minute + 1);
        assert_eq!(numbers(&inbox, 7, &again, 0).unwrap().1, [2]);
        inbox.sweep(30 * minute + 1);
        assert!(inbox.lock().bots.is_empty(), "and then the bot itself");
        inbox.put(7, "c", "nobody listens", 31 * minute);
        assert!(inbox.lock().bots.is_empty());
        // It comes back with its old cursor, and learns that it missed something.
        assert!(inbox.begin(7, Some(&inbox.cursor(2)), 31 * minute).fresh);
    }

    #[test]
    fn a_bot_is_named_in_one_word_behind_a_command() {
        assert_eq!(in_one_word("My Dice"), "mydice");
        assert_eq!(parse_command("/roll@MyDice 2d6"), Some(("roll".into(), Some("mydice".into()), "2d6".into())));
    }
}
