//! The T3 Code chats on a member's own computer, as that member reads them in their DMs.
//!
//! Only the member gets them. The AIs have a list of their own (`crate::ai_dispatch`), and
//! nothing from here goes into it: an AI must neither see these chats nor give them orders.
//!
//! The computer sends names only while the member looks at the list, and the text of a chat
//! only while they have it open. All of it is in memory: a text is dropped soon after its
//! chat is closed, the names when the server restarts. An answer that is still being written
//! comes in pieces (`Growing`) and goes when the whole message is here.
//!
//! The member can write into a chat they have open, when the computer says that this chat may
//! be written to. The computer fetches those words and sends them on, marked as coming from
//! Wabi and with a number. The chat can look the number up (`find`), so the words stay here
//! for a day at most, in memory too.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet, HashMap}, sync::Mutex};

/// The page asks again before this is over. Then nobody is looking any more.
pub const LOOKING_SECONDS: i64 = 75;
/// A computer that has not called for this long counts as away, as in `ai_dispatch`.
const AWAY_SECONDS: i64 = 60;
const MAX_CHATS: usize = 500;
/// Two devices of one member can have two chats open.
const MAX_OPEN: usize = 3;
const MAX_MESSAGES: usize = 600;
/// A page that opens it anew gets all of it in one answer, also on a weak line.
const MAX_CHARS: usize = 400_000;
const MAX_TEXT: usize = 20_000;
/// Beside the report, so that a long text never costs the computer its limits and orders.
pub const MAX_BROUGHT: usize = 150_000;
/// Words the computer did not fetch are dropped, not sent hours later.
const WAIT_SECONDS: i64 = 15 * 60;
/// So long a chat can look up what it was told.
const KEEP_SECONDS: i64 = 24 * 60 * 60;
/// How long the page shows words that did not get through.
const SHOW_SECONDS: i64 = 60 * 60;
const MAX_WAITING: usize = 10;
const MAX_WORDS: usize = 200;
const MAX_WORDS_BYTES: usize = 1_000_000;
/// One message of the member, in characters.
pub const MAX_SAID: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Doing {
    /// It asks something or wants a permission.
    Asks,
    Working,
    /// Its own words are over, something it started still runs.
    Background,
    Failed,
    Finished,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Chat {
    /// Machine and thread, put together by the computer. Wabi only gives it back.
    pub key: String,
    pub title: String,
    pub project: String,
    /// The linked machine it runs on; none is the computer itself.
    pub machine: Option<String>,
    pub doing: Doing,
    pub model: String,
    /// Which AI runs it, such as `claudeAgent`.
    pub by: String,
    pub link: String,
    pub updated_at_millis: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Who {
    /// The member, in T3 Code itself.
    Person,
    /// Another chat or a program.
    Other,
    Ai,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Message {
    pub position: i64,
    pub who: Who,
    pub text: String,
    /// The rest is in T3 Code only.
    #[serde(default)]
    pub cut: bool,
    pub at_millis: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Names {
    /// The list these changes go on top of; none is a whole new one.
    pub base: Option<String>,
    pub chats: Vec<Chat>,
    pub gone: Vec<String>,
    /// Linked machines that did not answer, by name.
    pub away: Vec<String>,
    /// Chats that found no room on the list.
    #[serde(default)]
    pub more: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Page {
    pub key: String,
    /// Whole messages only. What is still being written comes as `Growing`.
    pub messages: Vec<Message>,
    /// Set when it is what came before this position.
    #[serde(default)]
    pub before: Option<i64>,
    /// `Some` when this page says whether there is anything before its first message.
    pub earlier: Option<bool>,
    /// What it asks, as words.
    pub question: Option<String>,
    /// Why it could not be read, in plain words.
    pub trouble: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Brought {
    /// Whether the person chose on the computer that its chats may be shown.
    pub shown: bool,
    /// T3 Code does not answer there.
    #[serde(default)]
    pub silent: bool,
    pub names: Option<Names>,
    #[serde(default)]
    pub pages: Vec<Page>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    /// Nobody fetched them yet.
    Waiting,
    /// The computer has them and has not said what became of them.
    Handed,
    /// T3 Code took them.
    Sent,
    /// Nobody knows whether they arrived.
    Unsure,
    /// Not sent; `why` says the reason in one word.
    Refused,
}
impl Stage {
    fn is_open(self) -> bool { matches!(self, Self::Waiting | Self::Handed) }
}

/// What the member wrote into a chat from here.
#[derive(Debug, Clone)]
struct Words {
    /// Made from `own`, which nobody can guess: after a restart of the server the same message has
    /// the same number, and T3 Code takes it only once. The chat looks the words up by it.
    number: String,
    /// Made up by the page: the same one again is the same message.
    own: String,
    key: String,
    title: String,
    link: String,
    text: String,
    by: String,
    at: i64,
    stage: Stage,
    why: Option<String>,
    answer: Option<Answer>,
    /// What the chat asked, as it was shown, and what the member said to each. Put together here and not
    /// taken from the page: an AI that looks it up must not take the chat's words for the member's.
    answered: Vec<(String, String)>,
    /// The page has them among the chat's messages.
    arrived: bool,
}

impl Words {
    fn size(&self) -> usize {
        // A little for each piece as well, so that many empty ones count too.
        self.text.len() + self.answer.as_ref().map_or(0, |answer| answer.answers.iter().map(|(key, all)| 64 + key.len() + all.iter().map(|text| 32 + text.len()).sum::<usize>()).sum())
            + self.answered.iter().map(|(question, answer)| 64 + question.len() + answer.len()).sum::<usize>()
    }
}

/// A question of a chat, as the member can answer it here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Form {
    /// T3 Code's number of it.
    pub id: String,
    #[serde(default, skip_serializing)]
    pub key: String,
    pub questions: Vec<Question>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub text: String,
    pub options: Vec<Choice>,
    /// More than one may be picked, and how many at least.
    pub several: bool,
    pub least: u32,
    pub must: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub label: String,
    pub about: String,
}
impl Form {
    fn fits(&self) -> bool {
        // An answer names them by these words, so each may be there only once.
        fn once<'a>(mut all: impl Iterator<Item = &'a String>) -> bool { let mut seen = std::collections::HashSet::new(); all.all(|one| seen.insert(one)) }
        once(self.questions.iter().map(|question| &question.id)) && self.questions.iter().all(|question| once(question.options.iter().map(|option| &option.label))) &&
        id(&self.id) && (1..=10).contains(&self.questions.len()) && self.questions.iter().all(|question| !question.id.is_empty()) && serde_json::to_string(self).is_ok_and(|form| form.len() <= 16_000)
    }
}
/// What the member answers: for each question what they picked or wrote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Answer {
    pub form: String,
    pub answers: BTreeMap<String, Vec<String>>,
}
impl Answer {
    pub fn fits(&self) -> bool { serde_json::to_string(self).is_ok_and(|answer| answer.len() <= 5 * MAX_SAID) }
    fn is_for(&self, form: &Form) -> bool {
        self.form == form.id && !self.answers.is_empty() && self.answers.keys().all(|key| form.questions.iter().any(|question| question.id == *key))
            && form.questions.iter().all(|question| self.answers.get(&question.id).map_or(!question.must, |answer| {
                // Each option once, and own words.
                let most = if question.several { question.options.len() + 1 } else { 1 };
                (1..=most).contains(&answer.len()) && answer.iter().all(|text| !text.trim().is_empty())
            }))
    }
    fn to(&self, form: &Form) -> Vec<(String, String)> {
        form.questions.iter().filter_map(|question| self.answers.get(&question.id).map(|answer| (question.text.clone(), answer.join(", ")))).collect()
    }
}

/// What the computer says about writing. Apart from `Brought`, so that neither an older server
/// nor an older program on the computer stumbles over it.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Said {
    /// The open chats that the person allowed to be written to, on the computer.
    pub may: Vec<String>,
    /// Its program can answer questions. An older one would send the answer as a message.
    #[serde(default)]
    pub answers: bool,
    #[serde(default)]
    pub outcomes: Vec<Outcome>,
    /// Questions that can be answered here, each once.
    #[serde(default)]
    pub forms: Vec<Form>,
    /// Messages of these pages that were written here.
    #[serde(default)]
    pub mine: Vec<Mine>,
    /// What open chats are writing or doing right now. One that is not named does nothing.
    #[serde(default)]
    pub growing: Vec<Growing>,
    /// This call says nothing about that: what is shown stays.
    #[serde(default)]
    pub quiet: bool,
}
/// An answer that is not finished. It is shown, in memory only, and the whole message takes its place.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Growing {
    pub key: String,
    /// Where the message will stand. None: no words yet.
    pub position: Option<i64>,
    /// So many characters of it are here already; `text` goes on from there.
    pub from: usize,
    /// The mark of those characters, so that a piece is never hung onto other words.
    #[serde(default)]
    pub after: String,
    pub text: String,
    pub doing: Option<Now>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Now {
    Writing,
    Command,
    Files,
    Search,
    Tool,
    /// Also what a newer program calls by a word that is not known here.
    #[serde(other)]
    Thinking,
}
struct Grows {
    /// Another one when the text does not go on from what was there.
    id: u64,
    position: Option<i64>,
    text: String,
    doing: Option<Now>,
}
/// How much of a growing answer a page has.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Grown {
    pub id: u64,
    pub length: usize,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub number: String,
    pub stage: Stage,
    #[serde(default)]
    pub why: Option<String>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mine {
    pub key: String,
    pub position: i64,
    pub number: String,
}

/// Words for the computer to send on.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub number: String,
    pub key: String,
    pub by: String,
    pub text: String,
    /// Then the text only says it once more, for whoever looks it up.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<Answer>,
    /// Seconds since it was written: a computer that slept in between does not send it late.
    pub age: i64,
}

/// What the page has already, so that it gets only what is new.
#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Has {
    #[serde(default)]
    pub list: Option<String>,
    #[serde(default)]
    pub seen: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Opened {
    pub key: String,
    #[serde(default)]
    pub reading: Option<String>,
    #[serde(default)]
    pub seen: u64,
    /// The person wants what came before.
    #[serde(default)]
    pub earlier: bool,
    #[serde(default)]
    pub grown: Option<Grown>,
    /// The question form the page has.
    #[serde(default)]
    pub form: Option<String>,
}

struct Open {
    /// Made up when it is opened: a page that still has an earlier reading starts over.
    id: String,
    until: i64,
    counter: u64,
    messages: BTreeMap<i64, (u64, Message)>,
    earlier: bool,
    /// The person asked for what came before, and it is not here yet.
    wants_earlier: bool,
    loaded: bool,
    /// Older words fell out: no more is taken in at that end.
    full: bool,
    question: Option<String>,
    trouble: Option<String>,
    /// The computer lets the member write into it.
    may: bool,
    /// Positions of messages that were written here.
    mine: BTreeSet<i64>,
    growing: Option<Grows>,
    grown: u64,
    form: Option<Form>,
}

impl Open {
    fn new(now: i64) -> Self {
        Self { id: uuid::Uuid::new_v4().to_string(), until: now + LOOKING_SECONDS, counter: 0, messages: BTreeMap::new(), earlier: false, wants_earlier: false, loaded: false, full: false, question: None, trouble: None, may: false, mine: BTreeSet::new(), growing: None, grown: 0, form: None }
    }
    /// The whole message is here: nothing that was still growing is kept or shown beside it.
    fn is_past(&self, position: Option<i64>) -> bool {
        position.is_some_and(|position| self.messages.keys().next_back().is_some_and(|newest| *newest >= position))
    }
    /// Whether anything is different now, or that the beginning of it is missing here.
    fn grow(&mut self, growing: Option<Growing>) -> Result<bool, ()> {
        let Some(now) = growing.filter(|now| !self.is_past(now.position)) else { return Ok(self.growing.take().is_some()) };
        if !self.loaded { return Err(()); }
        let old = self.growing.as_ref().filter(|old| old.position == now.position);
        let mut text = match old {
            _ if now.from == 0 => String::new(),
            // There can be more than the computer knows of: its last call arrived, and the answer got lost.
            Some(old) => {
                let start: String = old.text.chars().take(now.from).collect();
                if hex::encode(Sha256::digest(&start)).get(..16) != Some(now.after.as_str()) { return Err(()); }
                start
            }
            _ => return Err(()),
        };
        text.push_str(&now.text);
        cut(&mut text, MAX_TEXT);
        if old.is_some_and(|old| old.text == text && old.doing == now.doing) { return Ok(false); }
        let id = old.filter(|old| text.starts_with(&old.text)).map(|old| old.id);
        if id.is_none() { self.grown += 1; }
        self.growing = Some(Grows { id: id.unwrap_or(self.grown), position: now.position, text, doing: now.doing });
        Ok(true)
    }
    fn too_long(&self) -> bool {
        self.messages.len() >= MAX_MESSAGES || self.messages.values().map(|(_, message)| message.text.len()).sum::<usize>() >= MAX_CHARS
    }
    /// Whether anything is different now.
    fn take(&mut self, page: Page) -> bool {
        if !self.loaded && (page.before.is_some() || (page.earlier.is_none() && page.trouble.is_none())) {
            return false; // For an earlier reading of this chat. The first words are still to come.
        }
        let next = self.counter + 1;
        let first_before = self.messages.keys().next().copied();
        let mut changed = !self.loaded && page.trouble.is_none();
        for message in page.messages {
            if self.messages.get(&message.position).is_none_or(|(_, old)| *old != message) {
                self.messages.insert(message.position, (next, message));
                changed = true;
            }
        }
        if let Some(earlier) = page.earlier {
            // About the oldest page only: news says nothing about the beginning.
            if first_before.is_none() || self.wants_earlier {
                changed |= self.earlier != earlier || self.wants_earlier;
                self.earlier = earlier;
                self.wants_earlier = false;
            }
        }
        changed |= self.question != page.question || self.trouble != page.trouble;
        if page.trouble.is_some() && self.wants_earlier {
            (self.wants_earlier, changed) = (false, true); // Not now. The person can ask again.
        }
        self.loaded |= page.trouble.is_none();
        if self.question != page.question { self.form = None; }
        self.question = page.question;
        self.trouble = page.trouble;
        while self.too_long() && self.messages.len() > 1 {
            // The newest is what matters.
            if let Some((position, _)) = self.messages.pop_first() { self.mine.remove(&position); }
            (self.earlier, self.full) = (true, true);
        }
        if self.growing.as_ref().is_some_and(|growing| self.is_past(growing.position)) { (self.growing, changed) = (None, true); }
        if changed { self.counter = next; }
        changed
    }
}

struct Desk {
    /// The computer that all of this is from and for.
    computer: String,
    list: String,
    counter: u64,
    /// A chat that is gone stays as `None`, so that a page hears of it.
    chats: HashMap<String, (u64, Option<Chat>)>,
    loaded: bool,
    away: Vec<String>,
    more: u32,
    looked_until: i64,
    open: HashMap<String, Open>,
    /// When the computer last called, and whether it knows how to bring chats.
    seen: i64,
    knows: bool,
    shown: bool,
    silent: bool,
    /// Whether its program knows how to send words on.
    writes: bool,
    words: Vec<Words>,
}

impl Default for Desk {
    fn default() -> Self {
        Self { computer: String::new(), list: uuid::Uuid::new_v4().to_string(), counter: 0, chats: HashMap::new(), loaded: false, away: vec![], more: 0, looked_until: 0, open: HashMap::new(), seen: 0, knows: false, shown: false, silent: false, writes: false, words: vec![] }
    }
}

impl Desk {
    fn said(&self, key: &str, own: &str, text: &str, answer: Option<&Answer>) -> Option<Result<String, &'static str>> {
        let same = self.words.iter().find(|words| words.own == own)?;
        Some(if same.key == key && same.answer.as_ref() == answer && (answer.is_some() || same.text == text) { Ok(same.number.clone()) } else { Err("other") })
    }
    fn tidy(&mut self, now: i64) {
        self.open.retain(|_, open| open.until > now);
        // Nobody knows how that answer went on. The computer gives all of it when it is back.
        if now - self.seen > AWAY_SECONDS { for open in self.open.values_mut() { open.growing = None; } }
        self.words.retain(|words| now - words.at <= KEEP_SECONDS);
        for words in &mut self.words {
            if !words.stage.is_open() || now - words.at <= WAIT_SECONDS { continue; }
            (words.stage, words.why) = if words.stage == Stage::Waiting { (Stage::Refused, Some("late".into())) } else { (Stage::Unsure, None) };
        }
    }
    /// What nobody fetched yet is not sent any more.
    fn drop_waiting(&mut self, why: &str) {
        for words in self.words.iter_mut().filter(|words| words.stage == Stage::Waiting) { (words.stage, words.why) = (Stage::Refused, Some(why.into())); }
    }
    fn state(&self, now: i64) -> &'static str {
        if self.seen == 0 || now - self.seen > AWAY_SECONDS { "away" } else if !self.knows { "old" } else if !self.shown { "hidden" } else if self.silent { "silent" } else { "connected" }
    }
    fn forget_names(&mut self) {
        self.list = uuid::Uuid::new_v4().to_string();
        self.counter = 0;
        self.chats.clear();
        self.away.clear();
        self.more = 0;
        self.loaded = false;
    }
    fn take(&mut self, names: Names) -> bool {
        if names.base.as_ref().is_some_and(|base| *base != self.list) {
            return false; // Meant for a list that is not here. The answer says which one is.
        }
        let whole = names.base.is_none();
        let next = self.counter + 1;
        let mut changed = !self.loaded || self.away != names.away || self.more != names.more;
        let kept: std::collections::HashSet<&str> = names.chats.iter().map(|chat| chat.key.as_str()).collect();
        for (key, row) in &mut self.chats {
            if row.1.is_some() && !kept.contains(key.as_str()) && (whole || names.gone.contains(key)) {
                *row = (next, None);
                changed = true;
            }
        }
        for chat in names.chats {
            if self.chats.get(&chat.key).is_none_or(|(_, old)| old.as_ref() != Some(&chat)) {
                self.chats.insert(chat.key.clone(), (next, Some(chat)));
                changed = true;
            }
        }
        self.away = names.away;
        self.more = names.more;
        self.loaded = true;
        if changed { self.counter = next; }
        if self.chats.len() > 2 * MAX_CHATS {
            // Too many that are gone. Every page and the computer start over with a new list.
            self.forget_names();
        }
        changed
    }
}

/// What the server wants from the computer next.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Wanted {
    /// The list that changes go on top of; none when a whole one is needed.
    pub list: Option<String>,
    /// Whether anybody looks at the names now. If not, none are sent.
    pub looking: bool,
    pub open: Vec<WantedText>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WantedText {
    pub key: String,
    /// The newest position that is here.
    pub after: Option<i64>,
    /// The oldest one, when what came before it is wanted.
    pub before: Option<i64>,
    pub question: Option<String>,
    pub trouble: Option<String>,
    /// The question form that is here.
    pub form: Option<String>,
}

fn id(text: &str) -> bool {
    !text.is_empty() && text.len() <= 500 && !text.chars().any(|c| c.is_whitespace() || c.is_control())
}
fn number_of(member: i64, own: &str) -> String {
    let hash = Sha256::digest(format!("words from Wabi|{member}|{own}"));
    let mut half = [0; 16];
    half.copy_from_slice(&hash[..16]);
    uuid::Uuid::from_bytes(half).to_string()
}
fn cut(text: &mut String, most: usize) -> bool {
    let long = text.chars().count() > most;
    if long { *text = text.chars().take(most).collect(); }
    long
}

fn check(brought: &mut Brought) -> Result<(), &'static str> {
    if let Some(names) = &mut brought.names {
        if names.chats.len() > MAX_CHATS || names.gone.len() > 2 * MAX_CHATS || names.away.len() > 20 { return Err("Too many chats."); }
        for chat in &mut names.chats {
            if !id(&chat.key) || !crate::ai_dispatch::web(&chat.link) { return Err("Invalid chat."); }
            cut(&mut chat.title, 200);
            cut(&mut chat.project, 200);
            cut(&mut chat.model, 100);
            cut(&mut chat.by, 40);
            if let Some(machine) = &mut chat.machine { cut(machine, 100); }
        }
        for machine in &mut names.away { cut(machine, 100); }
    }
    if brought.pages.len() > MAX_OPEN { return Err("Too many pages."); }
    for page in &mut brought.pages {
        if !id(&page.key) || page.messages.len() > 200 || page.messages.iter().any(|message| message.position < 0) { return Err("Invalid page."); }
        for message in &mut page.messages { message.cut |= cut(&mut message.text, MAX_TEXT); }
        if let Some(question) = &mut page.question { cut(question, 8_000); }
        if let Some(trouble) = &mut page.trouble { cut(trouble, 500); }
    }
    Ok(())
}

#[derive(Default)]
pub struct ComputerChats {
    desks: Mutex<HashMap<i64, Desk>>,
}

impl ComputerChats {
    fn with<T>(&self, member: i64, now: i64, work: impl FnOnce(&mut Desk) -> T) -> T {
        let mut desks = self.desks.lock().unwrap_or_else(|e| e.into_inner());
        // Whoever closed the app without a word is not looking any more, whoever's desk it is.
        for desk in desks.values_mut() { desk.tidy(now); }
        work(desks.entry(member).or_default())
    }

    /// Which computer calls. Another one gets nothing that was read from the one before or written for it.
    pub fn from(&self, member: i64, computer: &str, now: i64) {
        self.with(member, now, |desk| {
            if desk.computer == computer { return; }
            if !std::mem::replace(&mut desk.computer, computer.into()).is_empty() {
                desk.forget_names();
                desk.open.clear();
                desk.drop_waiting("away");
                for words in desk.words.iter_mut().filter(|words| words.stage.is_open()) { (words.stage, words.why) = (Stage::Unsure, None); }
            }
        });
    }

    /// The computer called and knows nothing of chats: it runs an older program.
    pub fn called_without(&self, member: i64, now: i64) {
        self.with(member, now, |desk| (desk.seen, desk.knows) = (now, false));
    }

    /// What it brought could not be used. It called all the same.
    pub fn refused(&self, member: i64, now: i64) {
        self.with(member, now, |desk| (desk.seen, desk.knows) = (now, true));
    }
    /// The server owner paused it, so nothing can be heard from it, not even that its chats are hidden now.
    pub fn pause(&self, member: i64, now: i64) {
        self.with(member, now, |desk| {
            if desk.loaded { desk.forget_names(); }
            desk.open.clear();
            desk.drop_waiting("paused");
            (desk.knows, desk.looked_until) = (false, now + LOOKING_SECONDS);
        });
    }

    /// Takes what the computer brought. Says what it should bring next, and whether somebody who looks has news.
    pub fn bring(&self, member: i64, mut brought: Brought, now: i64) -> Result<(Wanted, bool), &'static str> {
        check(&mut brought)?;
        Ok(self.with(member, now, |desk| {
            let looked = desk.looked_until > now;
            let mut news = desk.shown != brought.shown || desk.silent != brought.silent || !desk.knows || now - desk.seen > AWAY_SECONDS;
            (desk.seen, desk.knows, desk.shown, desk.silent) = (now, true, brought.shown, brought.silent);
            if !desk.shown {
                // Taken back on the computer: nothing of it stays here.
                if desk.loaded { desk.forget_names(); }
                desk.open.clear();
                desk.drop_waiting("not_allowed");
                return (Wanted { list: None, looking: false, open: vec![] }, news && looked);
            }
            if let Some(names) = brought.names {
                news |= desk.take(names);
                let Desk { chats, open, .. } = desk;
                open.retain(|key, _| chats.get(key).is_some_and(|row| row.1.is_some()));
            }
            for page in brought.pages {
                // Closed meanwhile: then it is not kept.
                if let Some(open) = desk.open.get_mut(&page.key) { news |= open.take(page); }
            }
            let mut open: Vec<_> = desk.open.iter().map(|(key, open)| WantedText {
                key: key.clone(), after: open.messages.keys().next_back().copied(),
                before: if open.wants_earlier { open.messages.keys().next().copied() } else { None },
                question: open.question.clone(), trouble: open.trouble.clone(), form: open.form.as_ref().map(|form| form.id.clone()),
            }).collect();
            open.sort_by(|a, b| a.key.cmp(&b.key));
            (Wanted { list: desk.loaded.then(|| desk.list.clone()), looking: looked, open }, news && looked)
        }))
    }

    /// The member looks: gives what their page does not have yet, and keeps the computer sending.
    pub fn look(&self, member: i64, has: &Has, opened: Option<&Opened>, now: i64) -> Value {
        self.with(member, now, |desk| {
            desk.looked_until = now + LOOKING_SECONDS;
            let state = desk.state(now);
            let same = has.list.as_deref() == Some(desk.list.as_str()) && has.seen <= desk.counter;
            let since = if same { has.seen } else { 0 };
            let mut chats: Vec<&Chat> = desk.chats.values().filter(|row| row.0 > since).filter_map(|row| row.1.as_ref()).collect();
            chats.sort_by(|a, b| a.key.cmp(&b.key));
            let gone: Vec<&String> = desk.chats.iter().filter(|(_, row)| same && row.0 > since && row.1.is_none()).map(|(key, _)| key).collect();
            let mut out = json!({
                "state": state, "lastSeenMillis": (desk.seen > 0).then_some(desk.seen * 1000),
                "list": {"id": desk.list, "seen": desk.counter, "whole": !same, "loaded": desk.loaded, "chats": chats, "gone": gone, "away": desk.away, "more": desk.more},
            });
            // Only what is on the list can be opened, so a page cannot make the computer read anything else.
            let Some(opened) = opened else { return out };
            if !desk.chats.get(&opened.key).is_some_and(|row| row.1.is_some()) {
                desk.open.remove(&opened.key);
                out["chat"] = json!({"key": opened.key, "gone": desk.loaded, "loaded": false});
                return out;
            }
            if !desk.open.contains_key(&opened.key) && desk.open.len() >= MAX_OPEN {
                if let Some(oldest) = desk.open.iter().min_by_key(|(_, open)| open.until).map(|(key, _)| key.clone()) { desk.open.remove(&oldest); }
            }
            let open = desk.open.entry(opened.key.clone()).or_insert_with(|| Open::new(now));
            open.until = now + LOOKING_SECONDS;
            open.wants_earlier |= opened.earlier && open.earlier && !open.full;
            let same = opened.reading.as_deref() == Some(open.id.as_str()) && opened.seen <= open.counter;
            let since = if same { opened.seen } else { 0 };
            let messages: Vec<&Message> = open.messages.values().filter(|row| row.0 > since).map(|row| &row.1).collect();
            // Those that arrived are named, so that the page does not show its own copy of them.
            let words: Vec<Value> = desk.words.iter().filter(|words| words.key == opened.key && (words.stage.is_open() || now - words.at <= SHOW_SECONDS))
                .map(|words| json!({"number": words.number, "own": words.own, "arrived": words.arrived, "form": words.answer.as_ref().map(|answer| &answer.form), "text": if words.arrived { "" } else { words.text.as_str() }, "stage": words.stage, "why": words.why, "atMillis": words.at * 1000})).collect();
            let growing = open.growing.as_ref().map(|growing| {
                let from = opened.grown.as_ref().filter(|has| same && has.id == growing.id && has.length <= growing.text.chars().count()).map_or(0, |has| has.length);
                json!({"id": growing.id, "from": from, "text": growing.text.chars().skip(from).collect::<String>(), "doing": growing.doing})
            });
            out["chat"] = json!({
                "form": open.form.as_ref().map(|form| &form.id), "questions": open.form.as_ref().filter(|form| opened.form.as_ref() != Some(&form.id)).map(|form| &form.questions),
                "growing": growing, "writes": desk.writes, "may": open.may, "mine": open.mine, "words": words,
                "key": opened.key, "gone": false, "reading": open.id, "seen": open.counter, "whole": !same, "loaded": open.loaded, "messages": messages,
                "earlier": open.earlier, "full": open.full, "loadingEarlier": open.wants_earlier, "question": open.question, "trouble": open.trouble,
            });
            out
        })
    }

    /// What the computer says about writing, after `bring`: gives it the words to send on, and
    /// whether somebody who looks has news. Last the chats whose growing answer it has to send from
    /// the start. `None`: its program cannot write.
    pub fn write(&self, member: i64, said: Option<Said>, now: i64) -> (Vec<Order>, bool, Vec<String>) {
        self.with(member, now, |desk| {
            let could = std::mem::replace(&mut desk.writes, said.is_some());
            let mut news = could != desk.writes;
            let Some(said) = said else {
                for open in desk.open.values_mut() { (open.may, open.growing, open.form) = (false, None, None); }
                return (vec![], news && desk.looked_until > now, vec![]);
            };
            let (mut growing, mut missing) = (said.growing, vec![]);
            for (key, open) in &mut desk.open {
                let may = said.may.contains(key);
                news |= std::mem::replace(&mut open.may, may) != may;
                if !may || !said.answers { news |= open.form.take().is_some(); }
                if said.quiet { continue; }
                let at = growing.iter().position(|growing| growing.key == *key);
                match open.grow(at.map(|at| growing.swap_remove(at))) { Ok(new) => news |= new, Err(()) => missing.push(key.clone()) }
            }
            for form in said.forms.into_iter().filter(|form| said.answers && form.fits()) {
                // The question may be over already.
                let Some(open) = desk.open.get_mut(&form.key).filter(|open| open.may && open.question.is_some()) else { continue };
                news |= open.form.as_ref() != Some(&form);
                open.form = Some(form);
            }
            for outcome in said.outcomes {
                // A late answer still says more than none.
                let Some(words) = desk.words.iter_mut().find(|words| words.number == outcome.number && (words.stage.is_open() || words.stage == Stage::Unsure)) else { continue };
                if outcome.stage.is_open() || words.stage == outcome.stage { continue; }
                words.stage = outcome.stage;
                words.why = outcome.why.map(|mut why| { cut(&mut why, 300); why });
                news = true;
            }
            for mine in said.mine {
                // Its page may have got lost; then it comes again.
                let Some(open) = desk.open.get_mut(&mine.key).filter(|open| open.messages.contains_key(&mine.position)) else { continue };
                news |= open.mine.insert(mine.position);
                if let Some(words) = desk.words.iter_mut().find(|words| words.number == mine.number && words.key == mine.key) {
                    news |= !words.arrived;
                    (words.arrived, words.stage, words.why) = (true, Stage::Sent, None);
                }
            }
            let orders = if desk.shown { desk.words.iter_mut().filter(|words| words.stage.is_open() && (said.answers || words.answer.is_none())).map(|words| {
                words.stage = Stage::Handed;
                Order { age: now - words.at, number: words.number.clone(), key: words.key.clone(), by: words.by.clone(), text: words.text.clone(), answer: words.answer.clone() }
            }).collect() } else { vec![] };
            (orders, news && desk.looked_until > now, missing)
        })
    }

    /// What became of words that `say` took before, also when nothing new can be written now.
    pub fn said(&self, member: i64, key: &str, own: &str, text: &str, answer: Option<&Answer>, now: i64) -> Option<Value> {
        self.with(member, now, |desk| {
            desk.said(key, own, text, answer)?.ok()?;
            desk.words.iter().find(|words| words.own == own).map(|words| json!({"number": words.number, "stage": words.stage, "why": words.why}))
        })
    }

    /// The member writes into a chat they have open. Gives the number of the words, or why not in one word.
    pub fn say(&self, member: i64, by: &str, key: &str, own: &str, text: &str, answer: Option<Answer>, now: i64) -> Result<String, &'static str> {
        self.with(member, now, |desk| {
            if let Some(same) = desk.said(key, own, text, answer.as_ref()) { return same; }
            if desk.state(now) != "connected" || !desk.writes { return Err("away"); }
            let Some(chat) = desk.chats.get(key).and_then(|row| row.1.as_ref()).filter(|_| desk.open.get(key).is_some_and(|open| open.may)) else { return Err("not_allowed") };
            let answered = match &answer {
                None => vec![],
                Some(answer) => desk.open.get(key).and_then(|open| open.form.as_ref()).filter(|form| answer.is_for(form)).map(|form| answer.to(form)).ok_or("gone")?,
            };
            let text = if answer.is_none() { text.into() } else { answered.iter().map(|(question, answer)| format!("{question}\n→ {answer}")).collect::<Vec<_>>().join("\n\n") };
            if desk.words.iter().filter(|words| words.stage.is_open()).count() >= MAX_WAITING { return Err("too_many"); }
            let words = Words {
                number: number_of(member, own), own: own.into(), key: key.into(), title: chat.title.clone(), link: chat.link.clone(), text, by: by.into(),
                at: now, stage: Stage::Waiting, why: None, answer, answered, arrived: false,
            };
            // Those on their way are never dropped for it.
            if words.size() + desk.words.iter().filter(|words| words.stage.is_open()).map(Words::size).sum::<usize>() > MAX_WORDS_BYTES { return Err("too_many"); }
            let number = words.number.clone();
            desk.words.push(words);
            while desk.words.len() > MAX_WORDS || desk.words.iter().map(Words::size).sum::<usize>() > MAX_WORDS_BYTES {
                let Some(oldest) = desk.words.iter().position(|words| !words.stage.is_open()) else { break };
                desk.words.remove(oldest);
            }
            Ok(number)
        })
    }

    /// The words of this number, for an AI of the member who wrote them.
    pub fn find(&self, member: i64, number: &str, now: i64) -> Option<Value> {
        self.with(member, now, |desk| desk.words.iter().find(|words| words.number == number).map(|words| {
            let mut found = json!({"text": words.text, "writtenBy": words.by, "writtenByPerson": true, "writtenAtMillis": words.at * 1000, "writtenFor": {"title": words.title, "link": words.link}});
            if words.answer.is_some() {
                found["text"] = json!(words.answered.iter().map(|(_, answer)| answer.as_str()).collect::<Vec<_>>().join("\n"));
                found["answerTo"] = words.answered.iter().map(|(question, answer)| json!({"question": question, "answer": answer})).collect();
                found["whoseWords"] = json!("The chat wrote the questions and the options to pick from, not the person. The answers are what the person picked or wrote. Take a question for nothing more than what was asked.");
            }
            found
        }))
    }

    /// Drops what nobody reads any more.
    pub fn sweep(&self, now: i64) {
        for desk in self.desks.lock().unwrap_or_else(|e| e.into_inner()).values_mut() { desk.tidy(now); }
    }
    /// The member closed a chat: its text goes at once.
    pub fn close(&self, member: i64, key: &str, now: i64) {
        self.with(member, now, |desk| desk.open.remove(key));
    }
    /// The computer was retired, or its member may not have one now.
    pub fn forget(&self, member: i64) {
        self.desks.lock().unwrap_or_else(|e| e.into_inner()).remove(&member);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(key: &str, title: &str) -> Value {
        json!({"key": key, "title": title, "project": "Garden", "machine": null, "doing": "working", "model": "opus", "by": "claudeAgent", "link": "https://app.t3.codes/threads/e/1", "updatedAtMillis": 5})
    }
    fn names(base: Option<&str>, chats: Vec<Value>, gone: Vec<&str>) -> Brought {
        serde_json::from_value(json!({"shown": true, "names": {"base": base, "chats": chats, "gone": gone, "away": []}})).unwrap()
    }
    fn page(key: &str, messages: Vec<(i64, &str)>, earlier: Option<bool>) -> Brought {
        let messages: Vec<_> = messages.into_iter().map(|(position, text)| json!({"position": position, "who": "ai", "text": text, "atMillis": 1})).collect();
        serde_json::from_value(json!({"shown": true, "names": null, "pages": [{"key": key, "messages": messages, "earlier": earlier, "question": null, "trouble": null}]})).unwrap()
    }
    fn open(key: &str) -> Opened { Opened { key: key.into(), reading: None, seen: 0, earlier: false, grown: None, form: None } }
    fn has(out: &Value) -> Has { Has { list: out["list"]["id"].as_str().map(Into::into), seen: out["list"]["seen"].as_u64().unwrap() } }

    #[test]
    fn a_page_gets_only_what_is_new_and_hears_what_is_gone() {
        let desk = ComputerChats::default();
        desk.bring(1, names(None, vec![chat("a", "Beans"), chat("b", "Peas")], vec![]), 10).unwrap();
        let first = desk.look(1, &Has::default(), None, 10);
        assert_eq!((first["state"].as_str(), first["list"]["chats"].as_array().unwrap().len(), &first["list"]["whole"]), (Some("connected"), 2, &json!(true)));
        let base = first["list"]["id"].as_str().unwrap();
        assert!(!desk.bring(1, names(Some(base), vec![chat("a", "Beans")], vec![]), 11).unwrap().1, "nothing is different");
        assert!(desk.bring(1, names(Some(base), vec![chat("a", "Red beans")], vec!["b"]), 11).unwrap().1);
        let next = desk.look(1, &has(&first), None, 11);
        assert_eq!((next["list"]["chats"][0]["title"].as_str(), &next["list"]["gone"], &next["list"]["whole"]), (Some("Red beans"), &json!(["b"]), &json!(false)));
        assert_eq!(desk.look(1, &has(&next), None, 11)["list"]["chats"], json!([]));
        // Another member has a desk of their own.
        let other = desk.look(2, &has(&next), None, 11);
        assert_eq!((&other["state"], &other["list"]["chats"]), (&json!("away"), &json!([])));
        // Changes on top of a list that is not here are not taken, and a whole one drops what it lacks.
        desk.bring(1, names(Some("other"), vec![chat("c", "Corn")], vec![]), 12).unwrap();
        assert_eq!(desk.look(1, &has(&next), None, 12)["list"]["chats"], json!([]));
        desk.bring(1, names(None, vec![chat("c", "Corn")], vec![]), 12).unwrap();
        let last = desk.look(1, &has(&next), None, 12);
        assert_eq!((last["list"]["chats"][0]["key"].as_str(), &last["list"]["gone"]), (Some("c"), &json!(["a"])), "b was told already");
    }

    #[test]
    fn a_text_comes_only_while_its_chat_is_open_and_is_dropped_afterwards() {
        let desk = ComputerChats::default();
        let quiet = desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap().0;
        assert!(!quiet.looking && quiet.open.is_empty(), "nobody looks");
        desk.bring(1, page("a", vec![(1, "Too early")], Some(false)), 10).unwrap();
        let out = desk.look(1, &Has::default(), Some(&open("a")), 10);
        assert_eq!((&out["chat"]["loaded"], &out["chat"]["messages"]), (&json!(false), &json!([])));
        let (wanted, _) = desk.bring(1, page("a", vec![(4, "Red"), (6, "Green")], Some(true)), 11).unwrap();
        assert_eq!((wanted.looking, wanted.open[0].after, wanted.open[0].before), (true, Some(6), None));
        let out = desk.look(1, &Has::default(), Some(&open("a")), 12);
        assert_eq!((out["chat"]["messages"].as_array().unwrap().len(), &out["chat"]["earlier"]), (2, &json!(true)));
        // What came before, on demand.
        let again = Opened { reading: out["chat"]["reading"].as_str().map(Into::into), seen: out["chat"]["seen"].as_u64().unwrap(), earlier: true, ..open("a") };
        assert_eq!(desk.look(1, &Has::default(), Some(&again), 12)["chat"]["messages"], json!([]));
        let none = || serde_json::from_value(json!({"shown": true, "names": null})).unwrap();
        assert_eq!(desk.bring(1, none(), 13).unwrap().0.open[0].before, Some(4));
        desk.bring(1, page("a", vec![(2, "Seeds")], Some(false)), 13).unwrap();
        let more = desk.look(1, &Has::default(), Some(&Opened { earlier: false, ..again }), 13);
        assert_eq!((more["chat"]["messages"][0]["text"].as_str(), &more["chat"]["earlier"], &more["chat"]["loadingEarlier"]), (Some("Seeds"), &json!(false), &json!(false)));
        // Closed with a word, and without one.
        desk.close(1, "a", 14);
        assert!(desk.bring(1, none(), 14).unwrap().0.open.is_empty());
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 14)["chat"]["messages"], json!([]));
        assert_eq!(desk.bring(1, none(), 14).unwrap().0.open.len(), 1);
        let later = desk.bring(1, none(), 14 + LOOKING_SECONDS).unwrap().0;
        assert!(later.open.is_empty() && !later.looking);
    }

    #[test]
    fn news_for_a_chat_that_was_opened_anew_waits_for_its_first_words() {
        let desk = ComputerChats::default();
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        desk.look(1, &Has::default(), Some(&open("a")), 10);
        desk.bring(1, page("a", vec![(41, "News")], None), 11).unwrap();
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 11)["chat"]["loaded"], false);
        let mut old = page("a", vec![(2, "Old")], Some(true));
        old.pages[0].before = Some(9);
        desk.bring(1, old, 11).unwrap();
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 11)["chat"]["loaded"], false, "asked for before it was opened anew");
        // A chat that cannot be read has no words, and is not an empty one.
        let trouble = json!({"shown": true, "names": null, "pages": [{"key": "a", "messages": [], "earlier": null, "question": null, "trouble": "no_answer"}]});
        desk.bring(1, serde_json::from_value(trouble).unwrap(), 11).unwrap();
        let out = desk.look(1, &Has::default(), Some(&open("a")), 11);
        assert_eq!((&out["chat"]["loaded"], &out["chat"]["trouble"]), (&json!(false), &json!("no_answer")));
        let (wanted, _) = desk.bring(1, page("a", vec![(1, "Seeds"), (41, "News")], Some(false)), 12).unwrap();
        assert_eq!(wanted.open[0].after, Some(41));
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 12)["chat"]["messages"].as_array().unwrap().len(), 2);
        // Earlier words that cannot be had: the button is there again.
        let mut short = page("a", vec![(50, "More")], None);
        desk.with(1, 12, |desk| { let open = desk.open.get_mut("a").unwrap(); (open.earlier, open.wants_earlier) = (true, true); });
        (short.pages[0].trouble, short.pages[0].before, short.pages[0].messages) = (Some("no_answer".into()), Some(1), vec![]);
        desk.bring(1, short, 12).unwrap();
        let out = desk.look(1, &Has::default(), Some(&open("a")), 12);
        assert_eq!((&out["chat"]["earlier"], &out["chat"]["loadingEarlier"]), (&json!(true), &json!(false)));
        // Nobody asks any more and nobody calls: gone all the same.
        desk.sweep(12 + LOOKING_SECONDS);
        assert!(desk.desks.lock().unwrap()[&1].open.is_empty());
        // Put away meanwhile: its text goes with its name.
        assert!(desk.bring(1, names(None, vec![], vec![]), 13).unwrap().0.open.is_empty());
    }

    #[test]
    fn who_looks_hears_that_chats_were_hidden_and_a_pause_leaves_none() {
        let desk = ComputerChats::default();
        let hidden = || serde_json::from_value::<Brought>(json!({"shown": false, "names": null})).unwrap();
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        desk.look(1, &Has::default(), None, 10);
        assert!(desk.bring(1, hidden(), 11).unwrap().1);
        assert!(!desk.bring(1, hidden(), 12).unwrap().1);
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 13).unwrap();
        desk.pause(1, 14);
        assert_eq!(desk.look(1, &Has::default(), None, 14)["list"]["chats"], json!([]));
        assert!(desk.bring(1, serde_json::from_value(json!({"shown": true, "silent": true, "names": null})).unwrap(), 15).unwrap().1);
        assert_eq!(desk.look(1, &Has::default(), None, 15)["state"], "silent");
    }

    #[test]
    fn only_a_chat_of_the_list_can_be_opened_and_hiding_them_takes_all_away() {
        let desk = ComputerChats::default();
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        assert_eq!(desk.look(1, &Has::default(), Some(&open("secret")), 10)["chat"]["gone"], true);
        desk.look(1, &Has::default(), Some(&open("a")), 10);
        let (wanted, _) = desk.bring(1, page("a", vec![(1, "Red")], Some(false)), 10).unwrap();
        assert_eq!(wanted.open.iter().map(|open| open.key.as_str()).collect::<Vec<_>>(), ["a"]);
        desk.bring(1, serde_json::from_value(json!({"shown": false, "names": null})).unwrap(), 11).unwrap();
        let out = desk.look(1, &Has::default(), Some(&open("a")), 11);
        assert_eq!((&out["state"], &out["list"]["chats"], &out["chat"]["messages"]), (&json!("hidden"), &json!([]), &Value::Null));
        desk.called_without(1, 12);
        assert_eq!(desk.look(1, &Has::default(), None, 12)["state"], "old");
        assert_eq!(desk.look(1, &Has::default(), None, 12 + AWAY_SECONDS + 1)["state"], "away");
    }

    fn may(keys: &[&str]) -> Option<Said> { Some(Said { may: keys.iter().map(|key| (*key).into()).collect(), ..Said::default() }) }

    #[test]
    fn words_go_to_an_open_chat_once_and_can_be_looked_up_by_their_member_only() {
        let desk = ComputerChats::default();
        let say = |own: &str, text: &str, now| desk.say(1, "ann", "a", own, text, None, now);
        assert_eq!(say("one", "Go on", 10), Err("away"));
        desk.bring(1, names(None, vec![chat("a", "Beans"), chat("b", "Peas")], vec![]), 10).unwrap();
        desk.write(1, may(&["a"]), 10);
        assert_eq!(say("one", "Go on", 10), Err("not_allowed"), "not open");
        desk.look(1, &Has::default(), Some(&open("a")), 10);
        assert_eq!(say("one", "Go on", 10), Err("not_allowed"), "the computer has not said so yet");
        assert!(desk.write(1, may(&["a"]), 10).1, "the page hears that it may");
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 10)["chat"]["may"], true);
        let number = say("one", "Go on", 10).unwrap();
        assert_eq!((say("one", "Go on", 11), say("one", "Stop", 11)), (Ok(number.clone()), Err("other")));
        let (orders, ..) = desk.write(1, may(&["a"]), 11);
        assert_eq!(orders, [Order { number: number.clone(), key: "a".into(), by: "ann".into(), text: "Go on".into(), answer: None, age: 1 }]);
        assert_eq!(desk.write(1, may(&["a"]), 12).0.len(), 1, "again, until the computer says what became of it");
        let said = |said: Value| desk.write(1, Some(serde_json::from_value(said).unwrap()), 13);
        assert!(said(json!({"may": ["a"], "outcomes": [{"number": number, "stage": "sent"}]})).1);
        assert!(said(json!({"may": ["a"]})).0.is_empty());
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 13)["chat"]["words"][0]["stage"], "sent");
        // Among the messages now: shown there and not twice.
        desk.bring(1, page("a", vec![(7, "Go on")], Some(false)), 13).unwrap();
        said(json!({"may": ["a"], "mine": [{"key": "a", "position": 7, "number": number}]}));
        let out = desk.look(1, &Has::default(), Some(&open("a")), 13);
        assert_eq!((&out["chat"]["words"][0]["arrived"], &out["chat"]["words"][0]["text"], &out["chat"]["mine"]), (&json!(true), &json!(""), &json!([7])));

        let found = desk.find(1, &number, 14).unwrap();
        assert_eq!((&found["text"], &found["writtenBy"], &found["writtenFor"]["title"]), (&json!("Go on"), &json!("ann"), &json!("Beans")));
        assert_eq!(desk.find(2, &number, 14), None);
        // Asked again after the server owner paused it: what became of it counts.
        desk.pause(1, 14);
        assert_eq!((desk.said(1, "a", "one", "Go on", None, 14), desk.said(1, "a", "new", "Go on", None, 14)), (Some(json!({"number": number, "stage": "sent", "why": null})), None));
        // The server was restarted: the same message has the same number, and nobody else's has it.
        let anew = ComputerChats::default();
        for member in [1, 2] {
            anew.bring(member, names(None, vec![chat("a", "Beans")], vec![]), 15).unwrap();
            anew.look(member, &Has::default(), Some(&open("a")), 15);
            anew.write(member, may(&["a"]), 15);
            assert_eq!(anew.say(member, "ann", "a", "one", "Go on", None, 15).unwrap() == number, member == 1);
        }
        assert_eq!(desk.find(1, &number, 11 + KEEP_SECONDS), None);
    }

    #[test]
    fn an_answer_grows_piece_by_piece_and_the_whole_one_takes_its_place() {
        let desk = ComputerChats::default();
        let grow = |growing: Value| desk.write(1, Some(serde_json::from_value(json!({"may": [], "growing": growing})).unwrap()), 10);
        let part = |from: usize, text: &str| json!([{"key": "a", "position": 7, "from": from, "after": &hex::encode(Sha256::digest("ถั่ว"))[..16], "text": text, "doing": "writing"}]);
        let page_of = |reading: Value, grown: Value, now: i64| desk.look(1, &Has::default(), Some(&serde_json::from_value(json!({"key": "a", "reading": reading, "grown": grown})).unwrap()), now)["chat"].clone();
        let look = |grown: Value| { let reading = page_of(Value::Null, Value::Null, 10)["reading"].clone(); page_of(reading, grown, 10)["growing"].clone() };
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        assert_eq!(look(Value::Null), Value::Null);
        assert_eq!(grow(part(0, "Too early")).2, ["a"], "before the chat's first page");
        desk.bring(1, page("a", vec![(4, "Red")], Some(false)), 10).unwrap();
        assert!(grow(json!([{"key": "a", "position": null, "from": 0, "text": "", "doing": "juggling"}])).1);
        assert_eq!(look(Value::Null)["doing"], "thinking", "a word from a newer program");
        // Thai has more than one byte to a character: both sides count characters.
        assert_eq!((grow(part(0, "ถั่ว")).1, grow(part(0, "ถั่ว")).1), (true, false));
        let first = look(Value::Null);
        assert_eq!((&first["from"], &first["text"]), (&json!(0), &json!("ถั่ว")));
        assert!(grow(part(4, " and peas")).1);
        let has = json!({"id": first["id"], "length": 4});
        assert_eq!(look(has.clone()), json!({"id": first["id"], "from": 4, "text": " and peas", "doing": "writing"}), "only what is new");
        assert!(!grow(part(4, " and peas")).1, "the same piece once more, its answer got lost");
        assert_eq!(look(has.clone())["text"], " and peas");
        assert_eq!(grow(part(99, "!")).2, ["a"], "a piece got lost");
        assert!(grow(part(0, "Rather")).1);
        assert_eq!(grow(part(4, " and corn")).2, ["a"], "as long, and other words");
        assert_eq!((&look(has.clone())["from"], &look(has)["text"]), (&json!(0), &json!("Rather")), "T3 Code wrote it anew");
        // The whole message: nothing half beside it, and a late piece does not come back.
        desk.bring(1, page("a", vec![(7, "Rather corn.")], None), 10).unwrap();
        assert_eq!(look(Value::Null), Value::Null);
        grow(part(6, " la"));
        assert_eq!(look(Value::Null), Value::Null);
        let next = json!([{"key": "a", "position": 9, "from": 0, "text": "Next", "doing": "writing"}]);
        grow(next);
        desk.write(1, Some(serde_json::from_value(json!({"may": [], "quiet": true})).unwrap()), 10);
        assert_eq!(look(Value::Null)["text"], "Next", "a call that says nothing about it");
        // Closed, and nothing of it is kept. Another reading has nothing to do with what a page had from this one.
        let old = page_of(Value::Null, Value::Null, 10);
        desk.close(1, "a", 10);
        assert_eq!(look(Value::Null), Value::Null);
        desk.bring(1, page("a", vec![(4, "Red")], Some(false)), 10).unwrap();
        for _ in 0..old["growing"]["id"].as_u64().unwrap() - 1 { grow(json!([])); grow(json!([{"key": "a", "position": 8, "from": 0, "text": "x", "doing": "writing"}])); }
        grow(json!([{"key": "a", "position": 9, "from": 0, "text": "Another", "doing": "writing"}]));
        let has = json!({"id": old["growing"]["id"], "length": 4});
        assert_eq!(look(Value::Null)["id"], has["id"]);
        assert_eq!(page_of(old["reading"].clone(), has, 10)["growing"]["text"], "Another");
        // The computer went away in the middle of it.
        assert_eq!(page_of(Value::Null, Value::Null, 11 + AWAY_SECONDS)["growing"], Value::Null);
        // An older program took over.
        grow(json!([{"key": "a", "position": null, "from": 0, "text": "", "doing": "command"}]));
        assert_eq!(look(Value::Null)["doing"], "command");
        desk.write(1, Some(serde_json::from_value(json!({"may": []})).unwrap()), 10);
        assert_eq!(look(Value::Null), Value::Null);
    }

    #[test]
    fn a_question_is_answered_once_by_what_was_shown() {
        let desk = ComputerChats::default();
        // T3 Code can number a question by its own words.
        let form = |id: &str| json!({"key": "a", "id": id, "questions": [{"id": "Which ones?", "text": "Which ones?", "options": [{"label": "Beans", "about": ""}], "several": true, "least": 1, "must": true}]});
        let tell = |may: &[&str], forms: Vec<Value>| desk.write(1, Some(serde_json::from_value(json!({"may": may, "answers": true, "forms": forms})).unwrap()), 10);
        let asks = |question: Value| { desk.bring(1, serde_json::from_value(json!({"shown": true, "names": null, "pages": [{"key": "a", "messages": [], "earlier": false, "question": question, "trouble": null}]})).unwrap(), 10).unwrap().0.open[0].form.clone() };
        let answer = |own: &str, form: &str, key: &str, text: &str| desk.say(1, "ann", "a", own, "Which ones? Beans", Some(serde_json::from_value(json!({"form": form, "answers": {key: [text]}})).unwrap()), 10);
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        desk.look(1, &Has::default(), Some(&open("a")), 10);
        asks(json!("Which ones?"));
        tell(&[], vec![form("q")]);
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 10)["chat"]["form"], Value::Null, "only to read");
        let doubled = |at: &str| { let mut form = form("q"); let all = form.pointer_mut(at).unwrap().as_array_mut().unwrap(); all.push(all[0].clone()); form };
        tell(&["a"], vec![doubled("/questions"), doubled("/questions/0/options")]);
        assert_eq!(desk.look(1, &Has::default(), Some(&open("a")), 10)["chat"]["form"], Value::Null, "nobody could say which one is meant");
        assert!(tell(&["a"], vec![form("q")]).1);
        assert_eq!(asks(json!("Which ones?")).as_deref(), Some("q"), "the computer need not say it again");
        let seen = desk.look(1, &Has::default(), Some(&open("a")), 10)["chat"].clone();
        assert_eq!((&seen["form"], &seen["questions"][0]["options"][0]["label"]), (&json!("q"), &json!("Beans")));
        let again = desk.look(1, &Has::default(), Some(&Opened { form: Some("q".into()), ..open("a") }), 10)["chat"].clone();
        assert_eq!((&again["form"], &again["questions"]), (&json!("q"), &Value::Null), "the page has it");
        assert_eq!([answer("1", "old", "Which ones?", "Beans"), answer("2", "q", "Which ones?", " "), answer("3", "q", "Another", "Beans")], [Err("gone"), Err("gone"), Err("gone")]);
        let number = answer("4", "q", "Which ones?", "Beans").unwrap();
        let (orders, ..) = tell(&["a"], vec![]);
        assert_eq!((orders.len(), &orders[0].number, orders[0].answer.as_ref().unwrap().answers["Which ones?"].as_slice()), (1, &number, ["Beans".to_string()].as_slice()));
        let found = desk.find(1, &number, 10).unwrap();
        assert_eq!((&found["text"], &found["answerTo"]), (&json!("Beans"), &json!([{"question": "Which ones?", "answer": "Beans"}])), "the page's own account of it counts for nothing");
        let given = |text: &str| -> Answer { serde_json::from_value(json!({"form": "q", "answers": {"Which ones?": [text]}})).unwrap() };
        assert!(desk.said(1, "a", "4", "x", Some(&given("Beans")), 10).is_some() && desk.said(1, "a", "4", "Which ones? Beans", Some(&given("Peas")), 10).is_none() && desk.said(1, "a", "4", "Which ones? Beans", None, 10).is_none());
        for odd in [json!([]), json!(["Beans", ""]), json!(["Beans", "Peas", "Corn"])] { assert_eq!(desk.say(1, "ann", "a", "odd", "x", Some(serde_json::from_value(json!({"form": "q", "answers": {"Which ones?": odd}})).unwrap()), 10), Err("gone")); }
        // An older program would send the answer as a message. It gets none, and no more questions are answered through it.
        let (older, news, _) = desk.write(1, may(&["a"]), 10);
        assert!(older.is_empty() && news && desk.look(1, &Has::default(), Some(&open("a")), 10)["chat"]["form"].is_null());
        assert_eq!(tell(&["a"], vec![form("q")]).0.len(), 1, "the one that can gets it");
        // Another question, or none: the old one cannot be answered any more.
        assert_eq!(asks(Value::Null), None);
        assert_eq!(answer("5", "q", "Which ones?", "Beans"), Err("gone"));
    }

    #[test]
    fn another_computer_gets_nothing_of_the_one_before() {
        let desk = ComputerChats::default();
        let ready = || { desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap(); desk.look(1, &Has::default(), Some(&open("a")), 10); desk.write(1, may(&["a"]), 10).0 };
        desk.from(1, "old", 10);
        ready();
        desk.say(1, "ann", "a", "one", "Go on", None, 10).unwrap();
        desk.from(1, "old", 10);
        assert_eq!(ready().len(), 1);
        desk.say(1, "ann", "a", "two", "Dig", None, 10).unwrap();
        desk.from(1, "new", 10);
        assert_eq!(desk.look(1, &Has::default(), None, 10)["list"]["chats"], json!([]));
        assert!(ready().is_empty());
        let words = desk.look(1, &Has::default(), Some(&open("a")), 10)["chat"]["words"].clone();
        assert_eq!([&words[0]["stage"], &words[1]["stage"], &words[1]["why"]], [&json!("unsure"), &json!("refused"), &json!("away")]);
    }

    #[test]
    fn answers_keep_within_their_room_and_so_do_the_marks_of_own_messages() {
        let desk = ComputerChats::default();
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        desk.look(1, &Has::default(), Some(&open("a")), 10);
        desk.bring(1, serde_json::from_value(json!({"shown": true, "names": null, "pages": [{"key": "a", "messages": [], "earlier": false, "question": "What?", "trouble": null}]})).unwrap(), 10).unwrap();
        desk.write(1, Some(serde_json::from_value(json!({"may": ["a"], "answers": true, "forms": [{"key": "a", "id": "q", "questions": [{"id": "w", "text": "What?", "options": [], "several": false, "least": 1, "must": true}]}]})).unwrap()), 10);
        let said: Vec<_> = (0..10).map(|n| desk.say(1, "ann", "a", &n.to_string(), "x", Some(serde_json::from_value(json!({"form": "q", "answers": {"w": ["\u{e01}".repeat(18_000)]}})).unwrap()), 10)).collect();
        assert!(said[0].is_ok());
        assert_eq!(said[9], Err("too_many"));
        assert!(desk.desks.lock().unwrap()[&1].words.iter().map(Words::size).sum::<usize>() <= MAX_WORDS_BYTES);
        for part in 0..8 {
            let all: Vec<i64> = (0..200).map(|n| part * 200 + n).collect();
            desk.bring(1, page("a", all.iter().map(|at| (*at, "word")).collect(), Some(false)), 10).unwrap();
            desk.write(1, Some(serde_json::from_value(json!({"may": ["a"], "mine": all.iter().map(|at| json!({"key": "a", "position": at, "number": "?"})).collect::<Vec<_>>()})).unwrap()), 10);
        }
        assert!(desk.desks.lock().unwrap()[&1].open["a"].mine.len() <= MAX_MESSAGES);
    }

    #[test]
    fn words_that_nobody_fetches_are_not_sent_late() {
        let desk = ComputerChats::default();
        let ready = |now| { desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), now).unwrap(); desk.look(1, &Has::default(), Some(&open("a")), now); desk.write(1, may(&["a"]), now) };
        let shown = |now| desk.look(1, &Has::default(), Some(&open("a")), now)["chat"]["words"].clone();
        ready(10);
        desk.say(1, "ann", "a", "one", "Go on", None, 10).unwrap();
        let late = 11 + WAIT_SECONDS;
        assert!(ready(late).0.is_empty());
        assert_eq!((&shown(late)[0]["stage"], &shown(late)[0]["why"]), (&json!("refused"), &json!("late")));
        // Fetched, and then the computer went silent.
        desk.say(1, "ann", "a", "two", "Stop", None, late).unwrap();
        ready(late);
        assert_eq!(shown(late + WAIT_SECONDS + 1)[1]["stage"], "unsure");
        // Hidden on the computer, or an older program there: nothing goes out.
        ready(late);
        desk.say(1, "ann", "a", "three", "Dig", None, late).unwrap();
        desk.bring(1, serde_json::from_value(json!({"shown": false, "names": null})).unwrap(), late).unwrap();
        assert!(desk.write(1, may(&["a"]), late).0.iter().all(|order| order.text != "Dig"));
        ready(late);
        assert!(desk.write(1, None, late).0.is_empty());
        assert_eq!(desk.say(1, "ann", "a", "four", "Dig", None, late), Err("away"));
        ready(late);
        for n in 0..MAX_WAITING { desk.say(1, "ann", "a", &format!("n{n}"), "Dig", None, late).unwrap(); }
        assert_eq!(desk.say(1, "ann", "a", "last", "Dig", None, late), Err("too_many"));
    }

    #[test]
    fn a_long_chat_keeps_its_newest_words() {
        let desk = ComputerChats::default();
        desk.bring(1, names(None, vec![chat("a", "Beans")], vec![]), 10).unwrap();
        desk.look(1, &Has::default(), Some(&open("a")), 10);
        for part in 0..5 { desk.bring(1, page("a", (0..200).map(|n| (part * 200 + n, "word")).collect(), Some(false)), 10).unwrap(); }
        let out = desk.look(1, &Has::default(), Some(&open("a")), 10);
        let rows = out["chat"]["messages"].as_array().unwrap();
        assert!(rows.len() <= MAX_MESSAGES && rows.last().unwrap()["position"] == 999);
        assert_eq!((&out["chat"]["earlier"], &out["chat"]["full"]), (&json!(true), &json!(true)), "the rest is in T3 Code only");
        let mut long = page("a", vec![(1_000, "x")], None);
        long.pages[0].messages[0].text = "ä".repeat(MAX_TEXT + 1);
        desk.bring(1, long, 10).unwrap();
        let out = desk.look(1, &Has::default(), Some(&open("a")), 10);
        let last = out["chat"]["messages"].as_array().unwrap().last().unwrap().clone();
        assert_eq!((last["text"].as_str().unwrap().chars().count(), &last["cut"]), (MAX_TEXT, &json!(true)));
        let mut odd = names(None, vec![chat("a", "Beans")], vec![]);
        odd.names.as_mut().unwrap().chats[0].link = "javascript:alert(1)".into();
        assert!(desk.bring(1, odd, 10).is_err());
    }
}
