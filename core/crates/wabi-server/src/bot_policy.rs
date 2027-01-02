//! Where bots may post, and a record of what they did.
//!
//! Every bot chat post must answer a trigger: a recent message from a person,
//! in the same channel, that @-mentions the bot. Text a bot reads in one
//! channel therefore cannot make it post anywhere a person did not call it.
//! After a call, that person's next messages count too (`follows_a_call`).
//! The owner can allow unprompted posts (for example scheduled summaries) in
//! specific channels; those exceptions live in `<data_dir>/bot_post_policy.json`.
//!
//! The audit log `<data_dir>/bot_audit.jsonl` is append-only, one JSON object
//! per line: posts, refused posts, and owner grant/revoke/rotate/disable
//! actions. Refused posts are the useful alarm: a bot that starts trying to
//! post where it was not called has probably been steered by injected text.
//! The log is best-effort operator diagnostics, not tamper evidence: whoever
//! runs the server controls the file. It rotates once to `bot_audit.jsonl.1`
//! when it passes `AUDIT_ROTATE_BYTES`. The file always holds the ids of the
//! chats; the owner's read of it masks private ones (`mask_private_chats`)
//! unless the owner's `bot_activity_log` setting keeps them.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;

/// A trigger older than this cannot authorize a bot reply.
pub const TRIGGER_MAX_AGE_MICROS: i64 = 15 * 60 * 1_000_000;
/// A person who called a bot goes on talking with it without a new call, as long
/// as no pause between their own messages is longer than this.
pub const FOLLOW_UP_MICROS: i64 = 5 * 60 * 1_000_000;
/// How far back in a room a follow-up looks for its call.
pub const FOLLOW_UP_LOOKBACK: usize = 100;
/// Rotate the audit log when it grows past this size.
pub const AUDIT_ROTATE_BYTES: u64 = 8 * 1024 * 1024;
/// Most audit entries returned by one read.
pub const AUDIT_READ_MAX: usize = 1000;
/// What a member can repeat at will gets this many lines in `REPEAT_MICROS`.
const REPEAT_LINES: u32 = 5;
const REPEAT_MICROS: i64 = 60 * 60 * 1_000_000;

const POLICY_FILE: &str = "bot_post_policy.json";
const AUDIT_FILE: &str = "bot_audit.jsonl";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PolicyData {
    /// Bot user ID (as a decimal string, for JSON keys) -> channels where the
    /// owner allowed the bot to post without a trigger.
    unprompted: BTreeMap<String, BTreeSet<String>>,
}

/// One line of the audit log.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEvent {
    pub at_micros: i64,
    pub bot_user_id: u64,
    /// `post`, `post_refused`, `channel_granted`, `channel_revoked`,
    /// `unprompted_allowed`, `unprompted_removed`, `token_rotated`, `disabled`,
    /// `announcements_allowed`, `announcements_removed` (staff's list of an
    /// Announcement channel),
    /// `ai_space_closed`, `ai_space_opened`,
    /// `workspace_write`, `workspace_write_refused` (a DM's or group's switch),
    /// `ai_allowed` (a member let an AI app use this bot's connection),
    /// `sponsor_set`, `sponsor_cleared` (the owner's mark for who pays),
    /// `sponsor_shared`, `sponsor_unshared` (with one Project), `sponsors_reset`,
    /// `created` (a new bot),
    /// `member_ai_approved`, `member_ai_retired` (a member's own AI),
    /// `wake_settings_changed` (who may call it, by its keeper or the owner),
    /// `ai_connected` (its keeper made an address for an app, or the owner moved the server's
    /// AI to the server's new address), `ai_disconnected` (its keeper ended one),
    /// `member_ai_paused`, `member_ai_resumed` (by its keeper or the owner; a
    /// `channel_revoked` can also be staff who took it out of a room),
    /// `forum_thread_created`, `forum_post_created`, `forum_post_edited`,
    /// `forum_post_deleted`, `forum_solution_marked`, `forum_post_voted`, `wiki_page_created`,
    /// `wiki_page_edited`, `wiki_page_deleted`, `card_created`, `card_edited`,
    /// `card_claimed`, `decision_suggested`, `review_asked`, `review_renewed`, `review_commented`, `review_withdrawn`, `handover_offered`, `handover_answered`, `automation_suggested`, `automation_changed`, `form_filled_in`, and `write_refused` for what a limit stopped.
    pub event: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    /// The owner, for owner actions; otherwise the person who did it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor_user_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// `forum_post`, `wiki_page` or `card`, and its id. No title, no text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    /// `project_run` for a step of a Project Assistant run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<&'static str>,
}

impl AuditEvent {
    pub fn new(bot_user_id: u64, event: &'static str) -> Self {
        Self {
            at_micros: now_micros(),
            bot_user_id,
            event,
            channel_id: None,
            message_id: None,
            reply_to: None,
            actor_user_id: None,
            reason: None,
            target_kind: None,
            target_id: None,
            via: None,
        }
    }
    pub fn target(mut self, kind: &'static str, id: &str) -> Self {
        self.target_kind = Some(kind);
        self.target_id = Some(id.to_owned());
        self
    }
    pub fn via(mut self, via: &'static str) -> Self {
        self.via = Some(via);
        self
    }
    pub fn channel(mut self, channel_id: &str) -> Self {
        self.channel_id = Some(channel_id.to_owned());
        self
    }
    pub fn message(mut self, message_id: &str) -> Self {
        self.message_id = Some(message_id.to_owned());
        self
    }
    pub fn reply_to(mut self, reply_to: Option<&str>) -> Self {
        self.reply_to = reply_to.map(str::to_owned);
        self
    }
    pub fn actor(mut self, actor_user_id: i64) -> Self {
        self.actor_user_id = Some(actor_user_id);
        self
    }
    pub fn reason(mut self, reason: &str) -> Self {
        self.reason = Some(reason.to_owned());
        self
    }
}

pub struct BotPolicy {
    data_dir: PathBuf,
    policy: tokio::sync::RwLock<PolicyData>,
    /// Why the file could not be read at the start.
    damaged: std::sync::Mutex<Option<String>>,
    audit_lock: tokio::sync::Mutex<()>,
    /// (bot, member, event) -> when its hour began, and how often it came since.
    repeats: std::sync::Mutex<HashMap<(u64, i64, &'static str), (i64, u32)>>,
}

impl BotPolicy {
    /// Load the unprompted-post exceptions. A missing file means none. A
    /// malformed file stops startup instead of being silently replaced, like
    /// the other registries in the data directory.
    /// The file only allows things, so a damaged one allows nothing.
    pub fn load(data_dir: PathBuf) -> Self {
        let (policy, damaged) = crate::sidecar_store::read_list(
            &data_dir.join(POLICY_FILE), "No bot may write without being asked meanwhile; allowing one in a room again keeps a copy of the file and starts a new one.");
        Self {
            data_dir,
            policy: tokio::sync::RwLock::new(policy),
            damaged: std::sync::Mutex::new(damaged),
            audit_lock: tokio::sync::Mutex::new(()),
            repeats: Default::default(),
        }
    }

    /// For Admin › Rules overview: as read at the start, or on the disk now.
    pub fn is_damaged(&self) -> bool {
        self.damaged.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).is_some()
            || crate::sidecar_store::read::<PolicyData>(&self.data_dir.join(POLICY_FILE)).is_err()
    }

    pub async fn allows_unprompted(&self, bot_user_id: u64, channel_id: &str) -> bool {
        self.policy
            .read()
            .await
            .unprompted
            .get(&bot_user_id.to_string())
            .is_some_and(|channels| channels.contains(channel_id))
    }

    pub async fn unprompted_channels(&self, bot_user_id: u64) -> Vec<String> {
        self.policy
            .read()
            .await
            .unprompted
            .get(&bot_user_id.to_string())
            .map(|channels| channels.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Allow or remove unprompted posts for one bot in one channel. The file
    /// is written before memory changes, so a failed write changes nothing.
    /// Call it from an owned operation (`owner_bot_operation`): if the caller
    /// is dropped during the write, memory would not follow the file.
    pub async fn set_unprompted(&self, bot_user_id: u64, channel_id: &str, allow: bool) -> Result<()> {
        let mut guard = self.policy.write().await;
        let mut candidate = guard.clone();
        let key = bot_user_id.to_string();
        if allow {
            candidate.unprompted.entry(key).or_default().insert(channel_id.to_owned());
        } else if let Some(channels) = candidate.unprompted.get_mut(&key) {
            channels.remove(channel_id);
            if channels.is_empty() {
                candidate.unprompted.remove(&key);
            }
        }
        let path = self.data_dir.join(POLICY_FILE);
        let data = candidate.clone();
        let damaged = self.damaged.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        tokio::task::spawn_blocking(move || match damaged {
            Some(reason) => crate::sidecar_store::replacing_damaged(&path, &reason, || persist(&path, &data), Into::into),
            None => persist(&path, &data),
        })
            .await
            .context("bot post policy write task failed")??;
        *self.damaged.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        *guard = candidate;
        Ok(())
    }

    /// Append one audit line. Failures are logged, not returned: by the time
    /// a post is recorded it is already stored, and refusing to report a
    /// refusal would hide it.
    ///
    /// It waits while the owner reads the log. Do not call it while a room's
    /// lock, the membership gate or a credential is held; see `bot_work_log`.
    pub async fn record(&self, event: AuditEvent) {
        let _guard = self.audit_lock.lock().await;
        let path = self.data_dir.join(AUDIT_FILE);
        let result = tokio::task::spawn_blocking(move || append_audit(&path, &event)).await;
        match result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(%error, "bot audit log write failed"),
            Err(error) => tracing::warn!(%error, "bot audit log task failed"),
        }
    }

    /// `record` for what a member can cause again and again at no cost, such as
    /// refused answers of their AI. Only the first few in an hour get a line, so
    /// that they cannot push the lines that name a member out of the owner's
    /// sight. The first line of a later hour says how many were left out. An
    /// event without a member is always written.
    pub async fn record_repeatable(&self, mut event: AuditEvent) {
        if let Some(member) = event.actor_user_id {
            if !self.is_worth_a_line(&mut event, member) {
                return;
            }
        }
        self.record(event).await;
    }

    /// The same for a refusal by one of the limits, which a program can cause as
    /// often as it likes: a few lines an hour for each bot.
    pub async fn record_refusal(&self, mut event: AuditEvent) {
        if self.is_worth_a_line(&mut event, 0) {
            self.record(event).await;
        }
    }

    fn is_worth_a_line(&self, event: &mut AuditEvent, member: i64) -> bool {
        let mut repeats = self.repeats.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = event.at_micros;
        // An hour that is over and left nothing out is not needed again.
        repeats.retain(|_, (began, count)| now - *began < REPEAT_MICROS || *count > REPEAT_LINES);
        let (began, count) = repeats.entry((event.bot_user_id, member, event.event)).or_insert((now, 0));
        if now - *began >= REPEAT_MICROS {
            let left_out = count.saturating_sub(REPEAT_LINES);
            (*began, *count) = (now, 0);
            if left_out > 0 {
                let why = event.reason.take().map(|why| format!("{why}. ")).unwrap_or_default();
                event.reason = Some(format!("{why}Before this, {left_out} more were not written down"));
            }
        }
        *count = count.saturating_add(1);
        *count <= REPEAT_LINES
    }

    /// Tests only: the log is busy for as long as the answer is kept.
    #[doc(hidden)]
    pub async fn hold_audit_lock_for_tests(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.audit_lock.lock().await
    }

    /// The newest `limit` entries for one bot, oldest first, across the
    /// rotated and current log.
    pub async fn read_audit(&self, bot_user_id: u64, limit: usize) -> Result<Vec<serde_json::Value>> {
        let _guard = self.audit_lock.lock().await;
        let current = self.data_dir.join(AUDIT_FILE);
        let rotated = self.data_dir.join(format!("{AUDIT_FILE}.1"));
        let limit = limit.clamp(1, AUDIT_READ_MAX);
        tokio::task::spawn_blocking(move || {
            let mut entries = Vec::new();
            for path in [rotated, current] {
                let text = match std::fs::read_to_string(&path) {
                    Ok(text) => text,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
                };
                for line in text.lines() {
                    // A torn final line after a crash is skipped, not fatal.
                    let Ok(entry) = serde_json::from_str::<serde_json::Value>(line) else { continue };
                    if entry["botUserId"].as_u64() == Some(bot_user_id) {
                        entries.push(entry);
                    }
                }
            }
            let skip = entries.len().saturating_sub(limit);
            Ok(entries.split_off(skip))
        })
        .await
        .context("bot audit read task failed")?
    }
}

/// The log as the owner reads it with private chats masked. An entry of a
/// private chat keeps only what is listed here, so a field a later writer adds
/// cannot leak. Nothing tells two masked chats apart: the owner can make the
/// log record any id, so a shared label would confirm a guess.
pub fn mask_private_chats(
    entries: Vec<serde_json::Value>,
    private_ids: &HashSet<String>,
    private_message_ids: &HashSet<String>,
) -> Vec<serde_json::Value> {
    use serde_json::{json, Map, Value};
    // Longest first: one DM id can be the start of another.
    let mut ids: Vec<&String> = private_ids.iter().filter(|id| !id.is_empty()).collect();
    ids.sort_by_key(|id| std::cmp::Reverse(id.len()));
    entries
        .into_iter()
        .map(|entry| {
            let Value::Object(mut entry) = entry else { return entry };
            let private = match entry.get("channelId") {
                None => false,
                Some(Value::String(id)) => private_ids.contains(id),
                Some(_) => true,
            };
            if private {
                // Whose AI wrote there would say who has a private chat with it.
                if matches!(entry.get("event").and_then(Value::as_str), Some("post" | "post_refused")) {
                    entry.remove("actorUserId");
                }
                let mut kept = Map::new();
                for key in ["atMicros", "botUserId", "event", "actorUserId", "reason"] {
                    if let Some(value) = entry.remove(key) {
                        kept.insert(key.into(), value);
                    }
                }
                kept.insert("privateChat".into(), json!(true));
                entry = kept;
            } else {
                for (key, mark) in [("replyTo", "replyToPrivateChat"), ("messageId", "messagePrivateChat")] {
                    if entry.get(key).and_then(Value::as_str).is_some_and(|id| private_message_ids.contains(id)) {
                        entry.remove(key);
                        entry.insert(mark.into(), json!(true));
                    }
                }
            }
            if let Some(Value::String(reason)) = entry.get_mut("reason") {
                for id in &ids {
                    *reason = reason.replace(id.as_str(), "a private chat");
                }
            }
            Value::Object(entry)
        })
        .collect()
}

/// True when `text` @-mentions `name` as a whole word: `@name` not followed by
/// another handle character, and not inside a web address. Matching ignores ASCII case.
pub fn mentions(text: &str, name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let is_handle_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.');
    let lower = without_links(text).to_ascii_lowercase();
    let needle = format!("@{}", name.to_ascii_lowercase());
    let mut from = 0;
    while let Some(found) = lower[from..].find(&needle) {
        let start = from + found;
        let end = start + needle.len();
        let before_ok = lower[..start].chars().next_back().is_none_or(|c| !is_handle_char(c) && c != '@');
        let after = lower[end..].chars().next();
        // A trailing '.' ends a sentence ("thanks @bot."), so it does not
        // extend the handle unless more handle characters follow it.
        let after_ok = match after {
            None => true,
            Some('.') => !lower[end + 1..].chars().next().is_some_and(is_handle_char),
            Some(c) => !is_handle_char(c),
        };
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

/// The text with every byte of its web addresses a space: an @ in one is part of it and
/// calls nobody. An address begins with `http://`, `https://` or `www.` and ends at the next
/// space. The page does the same (`notificationDisplay.ts`).
pub fn without_links(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    // JavaScript counts U+FEFF as a space too.
    for word in text.split_inclusive(|c: char| c.is_whitespace() || c == '\u{feff}') {
        let lower = word.to_ascii_lowercase();
        let link = if lower.starts_with("www.") { Some(0) } else { ["http://", "https://"].iter().filter_map(|begin| lower.find(begin)).min() };
        let (before, link) = word.split_at(link.unwrap_or(word.len()));
        out.push_str(before);
        out.extend(std::iter::repeat_n(' ', link.len()));
    }
    out
}

/// Whether the text calls anybody with an @, whoever that is.
pub fn calls_somebody(text: &str) -> bool {
    let text = without_links(text);
    let mut before = ' ';
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let starts = !before.is_ascii_alphanumeric() && !matches!(before, '_' | '-' | '.' | '@');
        if c == '@' && starts && chars.peek().is_some_and(|next| next.is_alphanumeric() || *next == '_') {
            return true;
        }
        before = c;
    }
    false
}

/// Whom a text calls.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Calls {
    ThisBot,
    SomebodyElse,
    Nobody,
}

/// Whether a message without a call still talks to the bot. `said` is what its
/// author wrote in the room up to and with that message, newest first, as (time,
/// whom it calls). Their newest call decides: it must be this bot, and no pause since
/// then may pass `FOLLOW_UP_MICROS`. Calling somebody else ends it.
pub fn follows_a_call(said: impl IntoIterator<Item = (i64, Calls)>) -> bool {
    let mut later = None;
    for (at, calls) in said {
        if later.is_some_and(|later: i64| later.saturating_sub(at) > FOLLOW_UP_MICROS) {
            return false;
        }
        match calls {
            Calls::ThisBot => return true,
            Calls::SomebodyElse => return false,
            Calls::Nobody => later = Some(at),
        }
    }
    false
}

fn persist(path: &std::path::Path, data: &PolicyData) -> Result<()> {
    let temporary = path.with_file_name(format!(".bot_post_policy-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let bytes = serde_json::to_vec_pretty(data)?;
        if bytes.len() > 16 * 1024 * 1024 {
            bail!("bot post policy exceeds size limit");
        }
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .context("create bot post policy update")?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        std::fs::rename(&temporary, path).context("publish bot post policy update")?;
        #[cfg(unix)]
        std::fs::File::open(path.parent().expect("policy has a directory"))?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn append_audit(path: &std::path::Path, event: &AuditEvent) -> Result<()> {
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() >= AUDIT_ROTATE_BYTES) {
        std::fs::rename(path, path.with_file_name(format!("{AUDIT_FILE}.1")))
            .context("rotate bot audit log")?;
    }
    let mut line = serde_json::to_vec(event)?;
    line.push(b'\n');
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .context("open bot audit log")?;
    // One write per line, so concurrent readers never see half an entry
    // except after a crash (handled when reading).
    file.write_all(&line)?;
    Ok(())
}

pub fn now_micros() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mention_matches_whole_handles_only() {
        assert!(mentions("@hermes-bot summarize this", "hermes-bot"));
        assert!(mentions("hey @Hermes-Bot, please", "hermes-bot"));
        assert!(mentions("thanks @hermes-bot.", "hermes-bot"));
        assert!(mentions("(@hermes-bot)", "hermes-bot"));
        assert!(!mentions("@hermes-bot2 do it", "hermes-bot"));
        assert!(!mentions("@hermes-bot.evil do it", "hermes-bot"));
        assert!(!mentions("mail me at x@hermes-bot", "hermes-bot"));
        assert!(!mentions("@@hermes-bot", "hermes-bot"));
        assert!(!mentions("hermes-bot without an at sign", "hermes-bot"));
        assert!(!mentions("@hermes-bot", ""));
        for link in ["see https://medium.com/@hermes-bot/post", "(HTTP://x.y/@hermes-bot)", "www.medium.com/@hermes-bot", "a\u{3000}https://x.y/@hermes-bot"] {
            assert!(!mentions(link, "hermes-bot"), "{link}");
        }
        // Only the address itself is left out, not what stands beside it or looks a bit like one.
        for call in ["https://x.y @hermes-bot", "x://@hermes-bot", "https:// @hermes-bot", "see www.x.y\n@hermes-bot"] {
            assert!(mentions(call, "hermes-bot"), "{call}");
        }
    }

    #[test]
    fn a_follow_up_needs_no_new_call_until_a_long_pause_or_a_call_to_another() {
        let minute = 60_000_000;
        let calls = |text: &str| if ["claude", "claude-wabi"].iter().any(|name| mentions(text, name)) {
            Calls::ThisBot
        } else if calls_somebody(text) {
            Calls::SomebodyElse
        } else {
            Calls::Nobody
        };
        let follows = |said: &[(i64, &str)]| follows_a_call(said.iter().map(|(at, text)| (at * minute, calls(text))));
        assert!(follows(&[(1, "and tomorrow?"), (0, "@claude what is for dinner?")]));
        assert!(follows(&[(1, "and tomorrow?"), (0, "@chatgpt @Claude-Wabi hello")]));
        // Each message starts the time again, up to the limit itself.
        assert!(follows(&[(14, "c"), (9, "b"), (5, "a"), (0, "@claude hi")]));
        assert!(!follows(&[(6, "late"), (0, "@claude hi")]));
        assert!(!follows(&[(12, "c"), (6, "b"), (5, "a"), (-1, "@claude hi")]));
        // The newest call decides.
        assert!(!follows(&[(2, "go on"), (1, "@chatgpt you too"), (0, "@claude hi")]));
        assert!(!follows(&[(1, "@chatgpt you too"), (0, "@claude hi")]));
        assert!(follows(&[(2, "go on"), (1, "@claude you"), (0, "@chatgpt hi")]));
        // An address or a lone sign is no call to somebody else.
        assert!(follows(&[(1, "mail x@example.com @ noon"), (0, "@claude hi")]));
        assert!(!follows(&[(0, "nobody was called")]));
        assert!(!follows(&[]));
    }

    #[tokio::test]
    async fn a_member_who_repeats_something_gets_few_lines_and_a_count() {
        let dir = tempfile::tempdir().unwrap();
        let policy = BotPolicy::load(dir.path().to_path_buf());
        let start = now_micros();
        let refused = |member: i64, minute: i64| {
            let mut event = AuditEvent::new(7, "post_refused").actor(member).reason("Not called");
            event.at_micros = start + minute * 60_000_000;
            event
        };
        for minute in 0..20 {
            policy.record_repeatable(refused(1, minute)).await;
        }
        // Another member, another event and an event without a member count apart.
        policy.record_repeatable(refused(2, 20)).await;
        policy.record_repeatable(AuditEvent::new(7, "ai_allowed").actor(1)).await;
        for _ in 0..8 {
            policy.record_repeatable(AuditEvent::new(7, "post_refused")).await;
        }
        policy.record_repeatable(refused(1, 61)).await;
        policy.record_repeatable(refused(1, 62)).await;
        let lines = policy.read_audit(7, 1000).await.unwrap();
        let of = |member: Option<i64>, event: &str| lines.iter()
            .filter(|line| line["actorUserId"].as_i64() == member && line["event"] == event)
            .map(|line| line["reason"].as_str().unwrap_or("").to_owned()).collect::<Vec<_>>();
        let mine = of(Some(1), "post_refused");
        assert_eq!(mine.len(), 7, "{mine:?}");
        assert_eq!((mine[4].as_str(), mine[5].as_str(), mine[6].as_str()), ("Not called", "Not called. Before this, 15 more were not written down", "Not called"));
        assert_eq!((of(Some(2), "post_refused").len(), of(Some(1), "ai_allowed").len(), of(None, "post_refused").len()), (1, 1, 8));
    }

    #[tokio::test]
    async fn unprompted_policy_survives_reload_and_malformed_file_stops_startup() {
        let dir = tempfile::tempdir().unwrap();
        let policy = BotPolicy::load(dir.path().to_path_buf());
        policy.set_unprompted(7, "ch_a", true).await.unwrap();
        policy.set_unprompted(7, "ch_b", true).await.unwrap();
        policy.set_unprompted(7, "ch_b", false).await.unwrap();
        let reloaded = BotPolicy::load(dir.path().to_path_buf());
        assert!(reloaded.allows_unprompted(7, "ch_a").await);
        assert!(!reloaded.allows_unprompted(7, "ch_b").await);
        assert!(!reloaded.allows_unprompted(8, "ch_a").await);

        std::fs::write(dir.path().join(POLICY_FILE), b"{not json").unwrap();
        let damaged = BotPolicy::load(dir.path().to_path_buf());
        assert!(damaged.is_damaged(), "it starts, allows nothing and says so");
        assert!(damaged.policy.read().await.unprompted.is_empty());
    }

    #[tokio::test]
    async fn audit_log_filters_by_bot_rotates_and_skips_torn_lines() {
        let dir = tempfile::tempdir().unwrap();
        let policy = BotPolicy::load(dir.path().to_path_buf());
        policy.record(AuditEvent::new(1, "post").channel("ch_a").message("m1")).await;
        policy.record(AuditEvent::new(2, "post").channel("ch_b")).await;
        policy.record(AuditEvent::new(1, "post_refused").channel("ch_c").reason("no trigger")).await;
        let path = dir.path().join(AUDIT_FILE);
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"botUserId\":1,\"event\":\"tor").unwrap();
        drop(file);

        let entries = policy.read_audit(1, 10).await.unwrap();
        let events: Vec<&str> = entries.iter().map(|e| e["event"].as_str().unwrap()).collect();
        assert_eq!(events, vec!["post", "post_refused"]);
        assert_eq!(policy.read_audit(1, 1).await.unwrap()[0]["event"], "post_refused");

        // Force a rotation; older entries stay readable from the rotated file.
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().set_len(AUDIT_ROTATE_BYTES).unwrap();
        policy.record(AuditEvent::new(1, "disabled")).await;
        assert!(dir.path().join(format!("{AUDIT_FILE}.1")).exists());
        let entries = policy.read_audit(1, 10).await.unwrap();
        assert_eq!(entries.last().unwrap()["event"], "disabled");
        assert_eq!(entries.len(), 3);
    }

    #[test]
    fn a_masked_entry_keeps_only_what_names_no_chat() {
        use serde_json::json;
        let set = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<HashSet<_>>();
        let private = set(&["dm-user-1-user-2", "dm-user-1-user-23"]);
        let masked = mask_private_chats(
            vec![
                json!({"atMicros":1,"botUserId":9,"event":"post","channelId":"dm-user-1-user-2","messageId":"m1","replyTo":"m0","boardId":"channel:dm-user-1-user-2"}),
                json!({"atMicros":2,"botUserId":9,"event":"odd","channelId":7,"messageId":"m2"}),
                json!({"atMicros":3,"botUserId":9,"event":"token_rotated","actorUserId":1}),
                json!({"atMicros":4,"botUserId":9,"event":"post_refused","channelId":"ch_1","replyTo":"m1","messageId":"m3","reason":"not in dm-user-1-user-23"}),
                json!({"atMicros":5,"botUserId":9,"event":"post","channelId":"ch_1","replyTo":"m4","messageId":"m1"}),
            ],
            &private,
            &set(&["m1"]),
        );
        assert_eq!(masked, vec![
            json!({"atMicros":1,"botUserId":9,"event":"post","privateChat":true}),
            json!({"atMicros":2,"botUserId":9,"event":"odd","privateChat":true}),
            json!({"atMicros":3,"botUserId":9,"event":"token_rotated","actorUserId":1}),
            json!({"atMicros":4,"botUserId":9,"event":"post_refused","channelId":"ch_1","replyToPrivateChat":true,"messageId":"m3","reason":"not in a private chat"}),
            json!({"atMicros":5,"botUserId":9,"event":"post","channelId":"ch_1","replyTo":"m4","messagePrivateChat":true}),
        ]);
    }
}
