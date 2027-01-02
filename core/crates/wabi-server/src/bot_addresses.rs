//! An address that posts: a bot with one right.
//!
//! The owner makes one for a name, a picture and one channel. Whoever sends something to the
//! address posts in that channel. Only the hash of the secret is stored, in
//! `<data_dir>/bot_addresses.json`, which an older server ignores.
//!
//! An address belongs to the key its bot had when it was made, and nobody was ever shown that
//! key. Once the bot is switched off or has another key, the address is dead, also if this
//! file could not be saved then.
//!
//! What comes in is turned into plain text here. Nothing in it is fetched.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    sync::{Mutex, PoisonError},
    time::{Duration, Instant},
};

use crate::{
    bot_registry::BotRegistry,
    error::{AppError, Result},
    secret_compare::same_secret,
    sidecar_store::{SidecarError, SidecarStore},
};

const POSTS_PER_MINUTE: usize = 30;
const MINUTE: Duration = Duration::from_secs(60);
pub const PLAIN_LIMIT: usize = 64 * 1024;
pub const GITHUB_LIMIT: usize = 1024 * 1024;
/// A form with files. They are read past and never kept.
pub const FORM_LIMIT: usize = 10 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddressRecord {
    pub id: String,
    pub bot_user_id: u64,
    /// The fingerprint of the key the bot had when the address was made.
    pub bot_key: String,
    pub channel_id: String,
    /// SHA-256 hex of the secret. The secret itself is shown once.
    pub secret_hash: String,
    pub created_at_micros: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddressFile {
    #[serde(default)]
    pub addresses: BTreeMap<String, AddressRecord>,
    /// Every bot that ever had an address, also when it is gone: what it posted is still there.
    #[serde(default)]
    pub posted: BTreeSet<u64>,
}

pub struct BotAddresses {
    store: SidecarStore<AddressFile>,
    /// Bot -> when it posted in the last minute.
    posts: Mutex<HashMap<u64, VecDeque<Instant>>>,
}

impl BotAddresses {
    pub fn open(data_dir: &str) -> Self {
        Self { store: SidecarStore::open(data_dir, "bot_addresses.json"), posts: Mutex::default() }
    }

    /// The address of this bot. An error while the file cannot be read: whoever gives a bot
    /// more than it has must know.
    pub fn of_bot(&self, bot: u64) -> Result<Option<AddressRecord>> {
        Ok(self.store.get().map_err(sidecar)?.addresses.values().find(|row| row.bot_user_id == bot).cloned())
    }

    /// For lists, and for what an address may not do beside posting.
    pub fn is_address(&self, bot: u64) -> bool {
        matches!(self.of_bot(bot), Ok(Some(_)))
    }

    /// The page loads nothing because of a link in such a message: no preview, no picture. Nobody
    /// knows who sent it. While the file cannot be read, that goes for every message.
    pub fn links_stay_plain(&self, author: u64) -> bool {
        self.store.get().map_or(true, |file| file.posted.contains(&author))
    }

    /// Whether it has or had one. No while the file cannot be read: a bot is not silenced for that.
    pub fn was_address(&self, bot: u64) -> bool {
        self.store.get().is_ok_and(|file| file.posted.contains(&bot))
    }

    pub fn file_is_damaged(&self) -> bool {
        self.store.is_damaged()
    }

    /// A new id and secret, and what is stored of the secret.
    pub fn mint() -> (String, String, String) {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let secret = BotRegistry::new_token().replacen("wbt_", "whs_", 1);
        let hash = BotRegistry::hash_token(&secret);
        (id, secret, hash)
    }

    /// The only address of its bot from now on.
    pub fn save(&self, record: AddressRecord) -> Result<()> {
        self.store.update(|file| {
            file.addresses.retain(|_, row| row.bot_user_id != record.bot_user_id);
            file.posted.insert(record.bot_user_id);
            file.addresses.insert(record.id.clone(), record);
        }).map_err(sidecar)
    }

    pub fn forget_bot(&self, bot: u64) -> Result<()> {
        self.posts.lock().unwrap_or_else(PoisonError::into_inner).remove(&bot);
        self.store.update(|file| file.addresses.retain(|_, row| row.bot_user_id != bot)).map_err(sidecar)
    }

    /// The address, if the secret matches. Wrong, missing and dead all look the same and take
    /// the same work.
    pub fn admit(&self, id: &str, secret: &str) -> Option<AddressRecord> {
        let found = self.store.get().ok().and_then(|file| file.addresses.get(id).cloned());
        let given = BotRegistry::hash_token(secret);
        let nobody = "0".repeat(given.len());
        let right = same_secret(found.as_ref().map_or(&nobody, |row| &row.secret_hash), &given);
        found.filter(|_| right)
    }

    /// Counts one post, or says how many seconds to wait.
    pub fn take_post(&self, bot: u64) -> std::result::Result<(), u64> {
        let mut all = self.posts.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        let times = all.entry(bot).or_default();
        times.retain(|at| now.saturating_duration_since(*at) < MINUTE);
        if times.len() >= POSTS_PER_MINUTE {
            let left = MINUTE.saturating_sub(now.saturating_duration_since(times[0]));
            return Err(left.as_secs() + 1);
        }
        times.push_back(now);
        Ok(())
    }
}

fn sidecar(error: SidecarError) -> AppError {
    match error {
        SidecarError::Unreadable(_) => AppError::ServiceUnavailable("The list of addresses that post cannot be read (bot_addresses.json)".into()),
        SidecarError::NotSaved(_) => AppError::Internal("The address could not be saved".into()),
    }
}

/// `@everyone`, roles and people in such a text alert nobody and call no bot: a mark nobody
/// sees goes behind every @ that could. Web addresses stay as they are. The page and
/// `bot_policy::mentions` do not read an @ in those.
pub fn quiet_mentions(text: &str) -> String {
    let calls = crate::bot_policy::without_links(text);
    let mut out = String::with_capacity(text.len());
    let mut before = ' ';
    for (at, c) in text.char_indices() {
        out.push(c);
        // Behind a letter of an email address nothing reads it as a call.
        if c == '@' && calls.as_bytes()[at] == b'@' && !(before.is_ascii_alphanumeric() || before == '_') && at + 1 < text.len() {
            out.push('\u{200b}');
        }
        before = c;
    }
    out
}

/// Whether anybody would see something of this text.
pub fn spoken(text: &str) -> bool {
    text.chars().any(|c| !(c.is_whitespace() || c.is_control() || c == '@' || crate::api::user::invisible(c)))
}

/// One value of an `application/x-www-form-urlencoded` body.
pub fn form_value(body: &[u8], key: &str) -> Option<String> {
    let plain = |raw: &[u8]| {
        let spaced: Vec<u8> = raw.iter().map(|byte| if *byte == b'+' { b' ' } else { *byte }).collect();
        String::from_utf8_lossy(&urlencoding::decode_binary(&spaced)).into_owned()
    };
    body.split(|byte| *byte == b'&').find_map(|pair| {
        let equals = pair.iter().position(|byte| *byte == b'=')?;
        (plain(&pair[..equals]) == key).then(|| plain(&pair[equals + 1..]))
    })
}

fn words<'a>(body: &'a Value, path: &str) -> &'a str {
    body.pointer(path).and_then(Value::as_str).map(str::trim).unwrap_or_default()
}

/// Whether the sender expects what Discord answers.
pub fn is_discords(body: &Value) -> bool {
    body.get("text").is_none() && (body.get("content").is_some() || body.get("embeds").is_some())
}

/// Plain `text`, or what a Discord webhook takes: `content` and `embeds` with title, url,
/// description and fields. Pictures, colours, files and the sender's own `username` are left out.
pub fn plain_text(body: &Value) -> String {
    if let Some(text) = body.get("text").and_then(Value::as_str) {
        return text.to_owned();
    }
    let mut lines = vec![words(body, "/content").to_owned()];
    for embed in body.get("embeds").and_then(Value::as_array).into_iter().flatten() {
        lines.extend(["/title", "/url", "/description"].map(|path| words(embed, path).to_owned()));
        for field in embed.get("fields").and_then(Value::as_array).into_iter().flatten() {
            match (words(field, "/name"), words(field, "/value")) {
                (name, "") | ("", name) => lines.push(name.to_owned()),
                (name, value) => lines.push(format!("{name}: {value}")),
            }
        }
    }
    lines.retain(|line| !line.is_empty());
    lines.join("\n")
}

/// The first line, and not too much of it.
fn short(text: &str) -> String {
    const MOST: usize = 150;
    let line = text.lines().next().unwrap_or_default().trim();
    match line.char_indices().nth(MOST) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_owned(),
    }
}

/// What happened on GitHub, in a line, and a link to it. `None` for what nobody has to read in
/// a chat: a label, a comment, an edit, a draft of a release.
pub fn github_text(event: &str, body: &Value) -> Option<String> {
    let repo = match words(body, "/repository/full_name") { "" => "a repository", name => name };
    let who = match words(body, "/sender/login") { "" => words(body, "/pusher/name"), name => name };
    let who = if who.is_empty() { "Somebody" } else { who };
    let action = words(body, "/action");
    let titled = |what: &str| format!("#{} {}", body.pointer(&format!("{what}/number")).and_then(Value::as_u64).unwrap_or(0), short(words(body, &format!("{what}/title"))));
    let (line, link) = match event {
        "ping" => (format!("GitHub is connected: {repo}"), ""),
        "push" => {
            let name = words(body, "/ref");
            let (kind, name) = match name.strip_prefix("refs/tags/") {
                Some(tag) => ("tag", tag),
                None => ("branch", name.strip_prefix("refs/heads/").unwrap_or(name)),
            };
            let commits = body.get("commits").and_then(Value::as_array).map_or(0, Vec::len);
            let is = |what: &str| body.get(what).and_then(Value::as_bool) == Some(true);
            if is("deleted") {
                (format!("{who} deleted the {kind} {name} in {repo}"), "")
            } else if kind == "tag" || commits == 0 {
                let did = if is("created") { "made" } else { "moved" };
                (format!("{who} {did} the {kind} {name} in {repo}"), words(body, "/compare"))
            } else {
                let many = if commits == 1 { "1 commit".to_owned() } else { format!("{commits} commits") };
                let last = short(words(body, "/head_commit/message"));
                let last = if last.is_empty() { last } else { format!(": {last}") };
                (format!("{who} pushed {many} to {name} in {repo}{last}"), words(body, "/compare"))
            }
        }
        "pull_request" => {
            let did = match action {
                "closed" if body.pointer("/pull_request/merged").and_then(Value::as_bool) == Some(true) => "merged",
                "opened" | "closed" | "reopened" => action,
                "ready_for_review" => "finished",
                _ => return None,
            };
            (format!("{who} {did} pull request {} in {repo}", titled("/pull_request")), words(body, "/pull_request/html_url"))
        }
        "issues" => {
            if !matches!(action, "opened" | "closed" | "reopened") {
                return None;
            }
            (format!("{who} {action} issue {} in {repo}", titled("/issue")), words(body, "/issue/html_url"))
        }
        "release" => {
            if action != "published" {
                return None;
            }
            let name = match words(body, "/release/name") { "" => words(body, "/release/tag_name"), name => name };
            (format!("{who} released {} of {repo}", short(name)), words(body, "/release/html_url"))
        }
        _ => return None,
    };
    Some(if link.is_empty() { line } else { format!("{line}\n{link}") })
}

pub fn posted() -> Value {
    json!({ "ok": true })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nobody_is_alerted_or_called_and_links_stay() {
        assert_eq!(quiet_mentions("hello @hana and @everyone"), "hello @\u{200b}hana and @\u{200b}everyone");
        for (text, name) in [
            ("@hana", "hana"), ("(@hana)", "hana"), ("**@everyone**", "everyone"), ("<@&7> @here", "here"), ("-@everyone", "everyone"), ("x.@everyone", "everyone"),
            ("@@everyone", "everyone"), ("\u{e9}@everyone", "everyone"), ("x://@hana", "hana"), ("https:// @hana", "hana"), ("www.x.y\u{feff}@everyone", "everyone"),
            ("https://x.y\n@everyone", "everyone"), ("@\u{200b}@hana", "hana"),
        ] {
            let quiet = quiet_mentions(text);
            assert!(!quiet.contains(&format!("@{name}")), "{text} -> {quiet}");
            assert!(!crate::bot_policy::mentions(&quiet, name) && !crate::bot_policy::calls_somebody(&quiet), "{text}");
        }
        for same in ["https://medium.com/@hana/post", "see www.medium.com/@hana/post now", "write to hana@example.com", "3 @ 5 @", "(https://x.y/@hana)"] {
            let quiet = quiet_mentions(same);
            assert_eq!(quiet.replace('\u{200b}', ""), same);
            assert!(!same.contains("//") && !same.contains("www.") && !same.contains(".com") || quiet == same, "{same}");
            assert!(!crate::bot_policy::mentions(&quiet, "hana"), "{same}");
        }
    }

    #[test]
    fn what_nobody_would_see_is_no_text() {
        for nothing in ["", "   \n", "\u{200b}", "@\u{200b}", "@", "\u{feff} \u{2800}", "\u{0}"] {
            assert!(!spoken(nothing), "{nothing:?}");
        }
        assert!(spoken("hi") && spoken(".") && spoken("\u{1f389}"));
    }

    #[test]
    fn plain_and_discords_form_become_text() {
        assert_eq!(plain_text(&json!({"text": "hi", "content": "no"})), "hi");
        let discord = json!({"content": "yo", "username": "Somebody else", "avatar_url": "https://x/a.png", "embeds": [
            {"title": "T", "description": "D", "url": "https://x", "fields": [{"name": "a", "value": "b"}, {"name": "", "value": "only"}]},
            {"description": "second"},
        ]});
        assert_eq!(plain_text(&discord), "yo\nT\nhttps://x\nD\na: b\nonly\nsecond");
        for odd in [json!(null), json!([]), json!("text"), json!({"text": 5}), json!({"embeds": {}}), json!({"embeds": [null, 1]})] {
            assert!(!spoken(&plain_text(&odd)), "{odd}");
        }
        assert!(is_discords(&discord) && !is_discords(&json!({"text": "hi"})));
    }

    #[test]
    fn a_form_gives_its_value() {
        assert_eq!(form_value(b"a=1&payload=%7B%22ref%22%3A+%22x%2By%22%7D", "payload").unwrap(), r#"{"ref": "x+y"}"#);
        assert_eq!(form_value("content=h%C3%A9%2".as_bytes(), "content").unwrap(), "h\u{e9}%2");
        assert!(form_value(b"payload", "payload").is_none() && form_value(b"", "payload").is_none());
    }

    #[test]
    fn github_events_become_a_line_and_a_link() {
        let with = |event: &str, more: Value| {
            let mut body = json!({"repository": {"full_name": "club/app"}, "sender": {"login": "hana"}});
            body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            github_text(event, &body)
        };
        let says = |event: &str, more: Value, text: &str| assert_eq!(with(event, more).as_deref(), Some(text));
        says("ping", json!({}), "GitHub is connected: club/app");
        says("push", json!({"ref": "refs/heads/feature/x", "commits": [{}, {}], "compare": "https://g/c", "head_commit": {"message": "Dice roll\n\nlong"}}),
            "hana pushed 2 commits to feature/x in club/app: Dice roll\nhttps://g/c");
        says("push", json!({"ref": "refs/heads/old", "commits": [], "deleted": true, "compare": "https://g/c"}), "hana deleted the branch old in club/app");
        says("push", json!({"ref": "refs/tags/v1", "commits": [], "created": true}), "hana made the tag v1 in club/app");
        let pull = |action: &str, merged: bool| json!({"action": action, "pull_request": {"number": 7, "title": "Dice", "merged": merged, "html_url": "https://g/7"}});
        says("pull_request", pull("opened", false), "hana opened pull request #7 Dice in club/app\nhttps://g/7");
        says("pull_request", pull("closed", true), "hana merged pull request #7 Dice in club/app\nhttps://g/7");
        says("pull_request", pull("closed", false), "hana closed pull request #7 Dice in club/app\nhttps://g/7");
        says("issues", json!({"action": "opened", "issue": {"number": 3, "title": "Broken", "html_url": "https://g/3"}}), "hana opened issue #3 Broken in club/app\nhttps://g/3");
        says("release", json!({"action": "published", "release": {"name": "", "tag_name": "v1", "html_url": "https://g/r"}}), "hana released v1 of club/app\nhttps://g/r");
        for (event, body) in [("pull_request", pull("labeled", false)), ("issues", json!({"action": "edited"})), ("release", json!({"action": "created"})), ("star", json!({}))] {
            assert_eq!(with(event, body), None, "{event}");
        }
        assert!(github_text("push", &json!(null)).is_some_and(|text| text.contains("Somebody")), "nothing in it is needed");
        assert!(with("issues", json!({"action": "opened", "issue": {"number": 1, "title": "x".repeat(500)}})).unwrap().len() < 250);
    }

    #[test]
    fn an_address_says_how_long_to_wait() {
        let dir = tempfile::tempdir().unwrap();
        let addresses = BotAddresses::open(dir.path().to_str().unwrap());
        for _ in 0..POSTS_PER_MINUTE {
            addresses.take_post(7).unwrap();
        }
        assert!((1..=60).contains(&addresses.take_post(7).unwrap_err()));
        assert!(addresses.take_post(8).is_ok(), "each its own");
    }
}
