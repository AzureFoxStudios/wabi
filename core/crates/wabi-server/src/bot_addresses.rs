//! An address that posts: a bot with one right.
//!
//! The owner makes one for a name, a picture and one channel. Whoever sends
//! something to the address posts in that channel. Only the hash of the secret
//! is stored, in `<data_dir>/bot_addresses.json`, which an older server ignores.
//! A wrong or dead address always gets the same 404.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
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
const PLAIN_LIMIT: usize = 64 * 1024;
const GITHUB_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddressRecord {
    pub id: String,
    pub bot_user_id: u64,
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
}

pub struct BotAddresses {
    store: SidecarStore<AddressFile>,
    posts: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl BotAddresses {
    pub fn open(data_dir: &str) -> Self {
        Self { store: SidecarStore::open(data_dir, "bot_addresses.json"), posts: Mutex::new(HashMap::new()) }
    }

    pub fn is_address(&self, bot: u64) -> bool {
        self.store.get().ok().is_some_and(|file| file.addresses.values().any(|row| row.bot_user_id == bot))
    }

    pub fn of_bot(&self, bot: u64) -> Option<AddressRecord> {
        self.store.get().ok()?.addresses.values().find(|row| row.bot_user_id == bot).cloned()
    }

    pub fn by_id(&self, id: &str) -> Option<AddressRecord> {
        self.store.get().ok()?.addresses.get(id).cloned()
    }

    pub fn mint() -> (String, String, String) {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let secret = BotRegistry::new_token().replacen("wbt_", "whs_", 1);
        let hash = BotRegistry::hash_token(&secret);
        (id, secret, hash)
    }

    pub fn save(&self, record: AddressRecord) -> Result<()> {
        self.store.update(|file| {
            file.addresses.retain(|_, row| row.bot_user_id != record.bot_user_id);
            file.addresses.insert(record.id.clone(), record);
        }).map_err(sidecar)
    }

    pub fn forget_bot(&self, bot: u64) -> Result<()> {
        self.store.update(|file| {
            file.addresses.retain(|_, row| row.bot_user_id != bot);
        }).map_err(sidecar)
    }

    /// The address, if the secret matches. Wrong, missing and dead all look the same.
    pub fn admit(&self, id: &str, secret: &str) -> Option<AddressRecord> {
        let found = self.by_id(id);
        let hash = found.as_ref().map(|row| row.secret_hash.as_str()).unwrap_or("");
        let given = BotRegistry::hash_token(secret);
        // Compare hashes of equal length, and still walk a dummy when the id is unknown.
        let dummy = "0".repeat(64);
        let expected = if hash.len() == 64 { hash } else { dummy.as_str() };
        let ok = same_secret(expected, &given) && found.is_some() && hash.len() == 64;
        ok.then_some(found).flatten()
    }

    pub fn take_post(&self, id: &str) -> std::result::Result<(), u64> {
        let mut all = self.posts.lock().unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        let times = all.entry(id.to_owned()).or_default();
        times.retain(|at| now.saturating_duration_since(*at) < Duration::from_secs(60));
        if times.len() >= POSTS_PER_MINUTE {
            let wait = times.front().map(|at| 60u64.saturating_sub(now.saturating_duration_since(*at).as_secs()).max(1)).unwrap_or(1);
            return Err(wait);
        }
        times.push_back(now);
        Ok(())
    }
}

fn sidecar(error: SidecarError) -> AppError {
    match error {
        SidecarError::Unreadable(_) => AppError::ServiceUnavailable("The addresses that post cannot be read".into()),
        SidecarError::NotSaved(_) => AppError::Internal("The address could not be saved".into()),
    }
}

pub fn body_limit(github: bool) -> usize {
    if github { GITHUB_LIMIT } else { PLAIN_LIMIT }
}

/// `@everyone`, roles and people in such a text alert nobody.
/// A link that holds an @ stays as it is: the page does not treat that @ as a call.
pub fn quiet_mentions(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut before = ' ';
    let mut token = String::new();
    while let Some(c) = chars.next() {
        if c.is_whitespace() {
            token.clear();
        } else {
            token.push(c);
        }
        let in_link = token.contains("://") || token.starts_with("www.");
        let starts = !before.is_ascii_alphanumeric() && !matches!(before, '_' | '-' | '.' | '@');
        if c == '@' && starts && !in_link && chars.peek().is_some_and(|next| next.is_alphanumeric() || *next == '_') {
            out.push('@');
            out.push('\u{200b}');
            before = '\u{200b}';
            continue;
        }
        out.push(c);
        before = c;
    }
    out
}

pub fn spoken(text: &str) -> bool {
    text.chars().any(|c| !c.is_whitespace() && c != '\u{200b}')
}

pub fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(value) = u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16) {
                out.push(value);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn form_payload(body: &[u8]) -> Result<Value> {
    let text = String::from_utf8_lossy(body);
    for pair in text.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(key) == "payload" {
            return serde_json::from_str(&percent_decode(value)).map_err(|_| AppError::BadRequest("Send JSON".into()));
        }
    }
    Err(AppError::BadRequest("Send JSON".into()))
}

pub fn multipart_payload(body: &[u8], content_type: &str) -> Result<(Value, bool)> {
    let boundary = content_type.split("boundary=").nth(1).map(|rest| rest.trim().trim_matches('"')).filter(|b| !b.is_empty())
        .ok_or_else(|| AppError::BadRequest("Send JSON".into()))?;
    let mark = format!("--{boundary}");
    let text = String::from_utf8_lossy(body);
    let mut payload = None;
    let mut file = false;
    for part in text.split(&mark) {
        if part.contains("filename=") {
            file = true;
        }
        if part.contains("name=\"payload_json\"") || part.contains("name=payload_json") {
            if let Some((_, json)) = part.split_once("\r\n\r\n").or_else(|| part.split_once("\n\n")) {
                let json = json.trim_end_matches(['\r', '\n', '-']);
                payload = Some(serde_json::from_str(json.trim()).map_err(|_| AppError::BadRequest("Send JSON".into()))?);
            }
        }
    }
    payload.map(|value| (value, file)).ok_or_else(|| AppError::BadRequest("Send JSON".into()))
}

pub fn discord_form(body: &Value) -> bool {
    body.get("text").is_none() && (body.get("content").is_some() || body.get("embeds").is_some())
}

pub fn plain_text(body: &Value) -> Result<String> {
    if let Some(text) = body.get("text").and_then(Value::as_str) {
        return Ok(text.to_owned());
    }
    discord_text(body)
}

pub fn discord_text(body: &Value) -> Result<String> {
    let mut parts = Vec::new();
    if let Some(content) = body.get("content").and_then(Value::as_str).filter(|text| !text.is_empty()) {
        parts.push(content.to_owned());
    }
    if let Some(embeds) = body.get("embeds").and_then(Value::as_array) {
        for embed in embeds {
            if let Some(title) = embed.get("title").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                parts.push(title.to_owned());
            }
            if let Some(description) = embed.get("description").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                parts.push(description.to_owned());
            }
            if let Some(url) = embed.get("url").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                parts.push(url.to_owned());
            }
            if let Some(fields) = embed.get("fields").and_then(Value::as_array) {
                for field in fields {
                    let name = field.get("name").and_then(Value::as_str).unwrap_or("");
                    let value = field.get("value").and_then(Value::as_str).unwrap_or("");
                    if !name.is_empty() || !value.is_empty() {
                        parts.push(format!("{name}: {value}"));
                    }
                }
            }
        }
    }
    if parts.is_empty() {
        return Err(AppError::BadRequest("Send text, or a Discord webhook with content or embeds".into()));
    }
    Ok(parts.join("\n"))
}

pub fn github_text(event: &str, body: &Value) -> Result<String> {
    let repo = body.pointer("/repository/full_name").and_then(Value::as_str).unwrap_or("a repository");
    let line = match event {
        "push" => {
            let branch = body.get("ref").and_then(Value::as_str).unwrap_or("").rsplit('/').next().unwrap_or("a branch");
            let n = body.get("commits").and_then(Value::as_array).map(|c| c.len()).unwrap_or(0);
            let who = body.pointer("/pusher/name").and_then(Value::as_str).unwrap_or("someone");
            format!("{who} pushed {n} commit{} to {repo} ({branch})", if n == 1 { "" } else { "s" })
        }
        "pull_request" => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("updated");
            let title = body.pointer("/pull_request/title").and_then(Value::as_str).unwrap_or("a pull request");
            let number = body.pointer("/pull_request/number").and_then(Value::as_u64).unwrap_or(0);
            format!("Pull request {action}: #{number} {title} ({repo})")
        }
        "issues" => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("updated");
            let title = body.pointer("/issue/title").and_then(Value::as_str).unwrap_or("an issue");
            let number = body.pointer("/issue/number").and_then(Value::as_u64).unwrap_or(0);
            format!("Issue {action}: #{number} {title} ({repo})")
        }
        "release" => {
            let action = body.get("action").and_then(Value::as_str).unwrap_or("published");
            let name = body.pointer("/release/name").and_then(Value::as_str)
                .or_else(|| body.pointer("/release/tag_name").and_then(Value::as_str))
                .unwrap_or("a release");
            format!("Release {action}: {name} ({repo})")
        }
        "ping" => format!("GitHub can post to this address ({repo})"),
        _ => return Err(AppError::BadRequest("This address takes GitHub push, pull request, issue and release events".into())),
    };
    Ok(line)
}

pub fn posted() -> Value {
    json!({ "ok": true })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_in_an_address_post_alert_nobody() {
        assert_eq!(quiet_mentions("hello @hana and @everyone"), "hello @\u{200b}hana and @\u{200b}everyone");
        assert!(!crate::bot_policy::mentions(&quiet_mentions("@hana hi"), "hana"));
        assert_eq!(quiet_mentions("see https://medium.com/@hana/post"), "see https://medium.com/@hana/post");
        assert!(!crate::bot_policy::mentions("see https://medium.com/@hana/post", "hana"));
        assert!(!spoken("   ") && !spoken("@\u{200b}") && spoken("hi"));
    }

    #[test]
    fn the_three_forms_become_text() {
        assert_eq!(plain_text(&json!({"text": "hi"})).unwrap(), "hi");
        assert_eq!(plain_text(&json!({"content": "yo", "embeds": [{"title": "T", "description": "D", "url": "https://x", "fields": [{"name": "a", "value": "b"}]}]})).unwrap(), "yo\nT\nD\nhttps://x\na: b");
        assert!(github_text("push", &json!({"ref": "refs/heads/main", "commits": [{}, {}], "pusher": {"name": "hana"}, "repository": {"full_name": "club/app"}})).unwrap().contains("2 commits"));
    }
}
