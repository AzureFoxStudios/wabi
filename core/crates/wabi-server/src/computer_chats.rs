//! The T3 Code chats on a member's own computer, as that member reads them in their DMs.
//!
//! Only the member gets them. The AIs have a list of their own (`crate::ai_dispatch`), and
//! nothing from here goes into it: an AI must neither see these chats nor give them orders.
//!
//! The computer sends names only while the member looks at the list, and the text of a chat
//! only while they have it open. All of it is in memory: a text is dropped soon after its
//! chat is closed, the names when the server restarts.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::{BTreeMap, HashMap}, sync::Mutex};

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
    /// Whole messages only. What is still being written stays on the computer.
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
}

impl Open {
    fn new(now: i64) -> Self {
        Self { id: uuid::Uuid::new_v4().to_string(), until: now + LOOKING_SECONDS, counter: 0, messages: BTreeMap::new(), earlier: false, wants_earlier: false, loaded: false, full: false, question: None, trouble: None }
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
        self.question = page.question;
        self.trouble = page.trouble;
        while self.too_long() && self.messages.len() > 1 {
            // The newest is what matters.
            self.messages.pop_first();
            (self.earlier, self.full) = (true, true);
        }
        if changed { self.counter = next; }
        changed
    }
}

struct Desk {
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
}

impl Default for Desk {
    fn default() -> Self {
        Self { list: uuid::Uuid::new_v4().to_string(), counter: 0, chats: HashMap::new(), loaded: false, away: vec![], more: 0, looked_until: 0, open: HashMap::new(), seen: 0, knows: false, shown: false, silent: false }
    }
}

impl Desk {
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
}

fn id(text: &str) -> bool {
    !text.is_empty() && text.len() <= 500 && !text.chars().any(|c| c.is_whitespace() || c.is_control())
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
        for desk in desks.values_mut() { desk.open.retain(|_, open| open.until > now); }
        work(desks.entry(member).or_default())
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
                question: open.question.clone(), trouble: open.trouble.clone(),
            }).collect();
            open.sort_by(|a, b| a.key.cmp(&b.key));
            (Wanted { list: desk.loaded.then(|| desk.list.clone()), looking: looked, open }, news && looked)
        }))
    }

    /// The member looks: gives what their page does not have yet, and keeps the computer sending.
    pub fn look(&self, member: i64, has: &Has, opened: Option<&Opened>, now: i64) -> Value {
        self.with(member, now, |desk| {
            desk.looked_until = now + LOOKING_SECONDS;
            let state = if desk.seen == 0 || now - desk.seen > AWAY_SECONDS { "away" } else if !desk.knows { "old" } else if !desk.shown { "hidden" } else if desk.silent { "silent" } else { "connected" };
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
            out["chat"] = json!({
                "key": opened.key, "gone": false, "reading": open.id, "seen": open.counter, "whole": !same, "loaded": open.loaded, "messages": messages,
                "earlier": open.earlier, "full": open.full, "loadingEarlier": open.wants_earlier, "question": open.question, "trouble": open.trouble,
            });
            out
        })
    }

    /// Drops what nobody reads any more.
    pub fn sweep(&self, now: i64) {
        for desk in self.desks.lock().unwrap_or_else(|e| e.into_inner()).values_mut() { desk.open.retain(|_, open| open.until > now); }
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
    fn open(key: &str) -> Opened { Opened { key: key.into(), reading: None, seen: 0, earlier: false } }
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
