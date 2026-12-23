//! Blacklist management for user bans
//!
//! File format (blacklist.txt):
//! # Comments start with #
//! type|value|reason|expires_timestamp
//!
//! Types: user, ip, channel_ban, channel_timeout
//! expires_timestamp: Unix timestamp (0 = never expires)
//!
//! A line this server does not understand stops the start. A file with nothing
//! at all in it, not even a comment, says nothing about who is banned: the
//! server starts, and lets in only the owner until somebody says what holds.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::{error, info};

/// Blacklist entry
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct BlacklistEntry {
    pub entry_type: BlacklistType,
    pub value: String,
    pub reason: String,
    pub expires_at: Option<u64>, // None = never expires
}

/// Type of blacklist entry
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum BlacklistType {
    User,
    Ip,
    ChannelBan,
    ChannelTimeout,
}

impl BlacklistType {
    fn from_str(s: &str) -> Option<Self> {
        match s.trim().to_lowercase().as_str() {
            "user" => Some(BlacklistType::User),
            "ip" => Some(BlacklistType::Ip),
            "channel_ban" => Some(BlacklistType::ChannelBan),
            "channel_timeout" => Some(BlacklistType::ChannelTimeout),
            _ => None,
        }
    }
}

/// The entries, and who has a channel timeout and in which channels. Both sit
/// under one lock and are always replaced together.
#[derive(Default)]
struct Entries {
    by_key: HashMap<String, BlacklistEntry>, // key = "type:value"
    timeouts: HashMap<i64, Vec<String>>,     // user id -> channel ids
}

impl From<HashMap<String, BlacklistEntry>> for Entries {
    fn from(by_key: HashMap<String, BlacklistEntry>) -> Self {
        let mut timeouts: HashMap<i64, Vec<String>> = HashMap::new();
        for entry in by_key.values().filter(|entry| entry.entry_type == BlacklistType::ChannelTimeout) {
            if let Some((channel, user)) = entry.value.rsplit_once(':') {
                if let Ok(user) = user.parse() {
                    timeouts.entry(user).or_default().push(channel.to_string());
                }
            }
        }
        Self { by_key, timeouts }
    }
}

impl std::ops::Deref for Entries {
    type Target = HashMap<String, BlacklistEntry>;
    fn deref(&self) -> &Self::Target {
        &self.by_key
    }
}

/// Blacklist manager - loaded from file, checked in-memory
pub struct BlacklistManager {
    entries: RwLock<Entries>,
    file_path: String,
    /// Who the owner is, as the server knows it now. Unset only in unit tests.
    owner: std::sync::OnceLock<Arc<RwLock<Option<i64>>>>,
    unknown: AtomicBool,
    /// Another file that closes something is missing (`seen_files`).
    held: AtomicBool,
    /// When only the owner got in no longer; 0 when that never was (`excuses_absence`).
    opened_micros: AtomicI64,
}

/// Shown to somebody who is refused meanwhile.
pub const LIST_UNKNOWN: &str = "The server misses a file that says who may go where. Until its owner has seen to that, only the owner can come in.";

#[allow(dead_code)]
impl BlacklistManager {
    pub fn new(file_path: String) -> Self {
        Self {
            entries: RwLock::new(Entries::default()),
            file_path,
            owner: std::sync::OnceLock::new(),
            unknown: AtomicBool::new(false),
            held: AtomicBool::new(false),
            opened_micros: AtomicI64::new(0),
        }
    }

    /// Share the server's owner with the ban check.
    pub fn follow_owner(&self, owner: Arc<RwLock<Option<i64>>>) {
        let _ = self.owner.set(owner);
    }

    /// Load blacklist from file (async, safe for concurrent access)
    pub async fn load_from_file(&self) -> anyhow::Result<()> {
        let path = Path::new(&self.file_path);

        // An absent file is a fresh installation. An unreadable or damaged
        // existing file is never an empty allowlist.
        if !path.exists() {
            if let Some(parent) = path.parent() { std::fs::create_dir_all(parent)?; }
            let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
            file.write_all(b"# Wabi Blacklist\n# Format: type|value|reason|expires_timestamp\n# Types: user, ip, channel_ban, channel_timeout\n# expires_timestamp: Unix timestamp (0 = never expires)\n# Before you add an ip line: an address is not one person. Behind a proxy or tunnel that\n# WABI_TRUSTED_PROXIES does not name, everybody has the proxy's address, and the line\n# shuts out everybody but the owner.\n")?;
            file.sync_all()?;
            info!(
                "[blacklist] Created empty blacklist file at {}",
                self.file_path
            );
            return Ok(());
        }

        let entries = Self::parse(path)?;
        let count = entries.as_ref().map_or(0, HashMap::len);
        if entries.is_none() {
            error!(
                "[blacklist] {} is empty. Wabi never writes such a file, so who is banned is not known, and only the owner is let in. \
                 Put a backup back and restart the server. Or, if nobody is banned, write one line that begins with # into the file \
                 (for example: # nobody is banned) and restart; on a server that has an owner, the owner can also say so in Admin › Rules overview",
                self.file_path
            );
        }

        info!(
            "[blacklist] Loaded {} entries from {}",
            count, self.file_path
        );

        // Replace entries atomically
        let mut guard = self.entries.write().await;
        self.unknown.store(entries.is_none(), Ordering::Release);
        *guard = entries.unwrap_or_default().into();

        Ok(())
    }

    /// The entries in the file; None for a file with nothing at all in it, not
    /// even a comment.
    fn parse(path: &Path) -> anyhow::Result<Option<HashMap<String, BlacklistEntry>>> {
        // Every save ends with a line break. A hand edit may not; but then a last
        // line whose end time is too short for one was cut off in it.
        let mut end = [b'\n'];
        let mut file = File::open(path)?;
        if file.metadata()?.len() > 0 {
            file.seek(SeekFrom::End(-1))?;
            file.read_exact(&mut end)?;
            file.rewind()?;
        }
        let mut last_end_is_cut = false;
        let reader = BufReader::new(file);
        let mut entries = HashMap::new();
        let mut nothing = true;

        for (line_num, line_result) in reader.lines().enumerate() {
            let line = line_result?;
            let line = line.trim();
            nothing &= line.is_empty();

            // Skip empty lines and comments
            if line.is_empty() || line.starts_with('#') {
                continue;
            }

            let parts: Vec<&str> = line.split('|').collect();
            if !(3..=4).contains(&parts.len()) {
                anyhow::bail!("blacklist line {} has invalid format", line_num + 1);
            }

            let entry_type = match BlacklistType::from_str(parts[0]) {
                Some(t) => t,
                None => anyhow::bail!("blacklist line {} has unknown type", line_num + 1),
            };

            let mut value = parts[1].trim().to_string();
            let reason = parts[2].trim().to_string();
            if value.is_empty() {
                anyhow::bail!("blacklist line {} has an empty value", line_num + 1);
            }
            match &entry_type {
                BlacklistType::User => {
                    if value.parse::<i64>().ok().filter(|id| *id > 0).is_none() {
                        anyhow::bail!("blacklist line {} needs a positive numeric user ID", line_num + 1);
                    }
                }
                BlacklistType::Ip => {
                    let address = value.parse::<std::net::IpAddr>()
                        .map_err(|_| anyhow::anyhow!("blacklist line {} needs one IP address, not a range or hostname", line_num + 1))?;
                    if crate::address_block::may_be_a_proxy(address) {
                        tracing::warn!("blacklist line {} blocks {address}, an address of this machine or of a private network. If visitors come through a proxy or tunnel there, this shuts out everybody but the owner. Set WABI_TRUSTED_PROXIES to that proxy instead and block the visitor's own address (docs/NETWORKING.md)", line_num + 1);
                    }
                    value = address.to_canonical().to_string();
                }
                BlacklistType::ChannelBan | BlacklistType::ChannelTimeout => {
                    let valid = value.rsplit_once(':').is_some_and(|(channel, user)| {
                        !channel.is_empty() && user.parse::<i64>().ok().is_some_and(|id| id > 0)
                    });
                    if !valid { anyhow::bail!("blacklist line {} needs channel_id:user_id", line_num + 1); }
                }
            }
            let expires_at = match parts.get(3) {
                Some(value) => Some(value.trim().parse::<u64>().map_err(|_| anyhow::anyhow!("blacklist line {} has an invalid expiry", line_num + 1))?).filter(|&ts| ts > 0),
                None => None,
            };

            last_end_is_cut = expires_at.is_some_and(|ends| ends < 1_000_000_000);

            let key = format!(
                "{}:{}",
                match entry_type {
                    BlacklistType::User => "user",
                    BlacklistType::Ip => "ip",
                    BlacklistType::ChannelBan => "channel_ban",
                    BlacklistType::ChannelTimeout => "channel_timeout",
                },
                &value
            );

            entries.insert(
                key,
                BlacklistEntry {
                    entry_type,
                    value,
                    reason,
                    expires_at,
                },
            );
        }
        if end != [b'\n'] && last_end_is_cut {
            anyhow::bail!("the last line of the blacklist seems to be cut off: it has no line break and its end time is too short");
        }
        Ok((!nothing).then_some(entries))
    }

    /// For Admin › Rules overview: not readable, or with nothing in it. A file
    /// that is gone is not damaged; the next start makes a new one.
    pub fn is_damaged_at(path: &str) -> bool {
        Path::new(path).exists() && !matches!(Self::parse(Path::new(path)), Ok(Some(_)))
    }

    /// The file was empty at the start, so nobody knows who is banned.
    pub fn is_unknown(&self) -> bool {
        self.unknown.load(Ordering::Acquire)
    }

    /// The server misses a file, so everybody but the owner is kept out. That says nothing
    /// about them: their sign-in is not over, and their app should come again.
    pub fn only_the_owner_gets_in(&self) -> bool {
        self.is_unknown() || self.held.load(Ordering::Acquire)
    }

    /// Also after a start with the file put back, when the one before waited for it.
    pub(crate) fn note_opening(&self) {
        self.opened_micros.store(chrono::Utc::now().timestamp_micros(), Ordering::Release);
    }

    /// Guests cannot connect while only the owner gets in, and need a moment to come back
    /// afterwards. Until then nobody takes their absence for the end of their visit.
    pub fn excuses_absence(&self, now_micros: i64, for_micros: i64) -> bool {
        let opened = self.opened_micros.load(Ordering::Acquire);
        self.only_the_owner_gets_in() || (opened > 0 && now_micros.saturating_sub(opened) < for_micros)
    }

    /// The answer to somebody whom `is_user_banned` keeps out. `words`: for a ban.
    pub(crate) fn refusal(&self, words: impl Into<String>) -> crate::error::AppError {
        if self.only_the_owner_gets_in() {
            crate::error::AppError::ServiceUnavailable(LIST_UNKNOWN.into())
        } else {
            crate::error::AppError::Unauthorized(words.into())
        }
    }

    /// On a server without accounts an empty file means nothing. When it cannot be
    /// replaced (it may be mounted by itself) that holds in memory all the same.
    pub async fn nobody_was_banned_yet(&self) {
        if let Err(error) = self.nobody_is_banned().await {
            tracing::warn!(%error, file = %self.file_path, "the empty list of banned people could not be replaced; write one line that begins with # into it, or no change to it can be saved");
            self.unknown.store(false, Ordering::Release);
        }
    }

    /// Let in only the owner, or everybody again whom the list lets in.
    pub fn hold(&self, on: bool) {
        if self.held.load(Ordering::Acquire) && !on { self.note_opening(); }
        self.held.store(on, Ordering::Release);
        crate::room_news::changed();
    }

    /// The owner's word that nobody is banned, for a file that was empty (there is
    /// nothing in it to keep a copy of). False when the list is known.
    pub async fn nobody_is_banned(&self) -> anyhow::Result<bool> {
        let mut guard = self.entries.write().await;
        if !self.is_unknown() {
            return Ok(false);
        }
        let path = Path::new(&self.file_path);
        // Somebody may have put the list back since the start. Then that holds.
        if path.exists() {
            if let Some(put_back) = Self::parse(path)? {
                crate::room_news::changed();
                self.unknown.store(false, Ordering::Release);
                self.note_opening();
                *guard = put_back.into();
                return Ok(true);
            }
        }
        self.unknown.store(false, Ordering::Release);
        if let Err(error) = self.persist(&HashMap::new()) {
            self.unknown.store(true, Ordering::Release);
            return Err(error);
        }
        self.note_opening();
        *guard = Entries::default();
        Ok(true)
    }

    /// The owner is never kept out of their own server, also not by a ban from
    /// before they became the owner. Asked only about somebody who has a ban.
    /// Whoever holds the owner's lock and asks about somebody else uses
    /// `user_ban_line`; the time limit is there so that a mistake refuses
    /// instead of standing still.
    async fn is_owner(&self, user_id: i64) -> bool {
        let Some(owner) = self.owner.get() else { return false };
        matches!(tokio::time::timeout(std::time::Duration::from_secs(1), owner.read()).await, Ok(owner) if *owner == Some(user_id))
    }

    /// Check if a user ID is banned. While the list is not known, everybody but
    /// the owner counts as banned: a banned person must not come in through a
    /// damaged file. (A server without accounts settles this at its start.)
    pub async fn is_user_banned(&self, user_id: i64) -> Option<BlacklistEntry> {
        let ban = self.user_ban_line(user_id).await?;
        if self.is_owner(user_id).await { None } else { Some(ban) }
    }

    /// The ban that is written down for this account, whoever it is.
    pub(crate) async fn user_ban_line(&self, user_id: i64) -> Option<BlacklistEntry> {
        let key = format!("user:{}", user_id);
        let guard = self.entries.read().await;
        if self.only_the_owner_gets_in() {
            return Some(BlacklistEntry {
                entry_type: BlacklistType::User,
                value: user_id.to_string(),
                reason: LIST_UNKNOWN.into(),
                expires_at: None,
            });
        }

        guard.get(&key).and_then(|entry| {
            if let Some(expires) = entry.expires_at {
                let now = chrono::Utc::now().timestamp() as u64;
                if now >= expires {
                    return None; // Expired
                }
            }
            Some(entry.clone())
        })
    }

    pub async fn active_user_ban_ids(&self) -> Vec<i64> {
        let now = chrono::Utc::now().timestamp() as u64;
        let guard = self.entries.read().await;
        let mut ids: Vec<i64> = guard.values().filter(|entry| {
            entry.entry_type == BlacklistType::User && entry.expires_at.is_none_or(|expires| now < expires)
        }).filter_map(|entry| entry.value.parse::<i64>().ok()).collect();
        ids.sort_unstable();
        ids
    }

    /// Check if an IP is banned
    pub async fn is_ip_banned(&self, ip: &str) -> Option<BlacklistEntry> {
        let key = format!("ip:{}", ip);
        let guard = self.entries.read().await;

        guard.get(&key).and_then(|entry| {
            if let Some(expires) = entry.expires_at {
                let now = chrono::Utc::now().timestamp() as u64;
                if now >= expires {
                    return None; // Expired
                }
            }
            Some(entry.clone())
        })
    }

    async fn active_restriction(&self, kind: &str, channel_id: &str, user_id: i64) -> Option<BlacklistEntry> {
        let key = format!("{kind}:{channel_id}:{user_id}");
        let guard = self.entries.read().await;
        guard.get(&key).filter(|entry| entry.expires_at.is_none_or(|expires| (chrono::Utc::now().timestamp() as u64) < expires)).cloned()
    }

    pub async fn is_channel_banned(&self, channel_id: &str, user_id: i64) -> Option<BlacklistEntry> {
        let ban = self.active_restriction("channel_ban", channel_id, user_id).await?;
        if self.is_owner(user_id).await { None } else { Some(ban) }
    }

    pub async fn is_channel_timed_out(&self, channel_id: &str, user_id: i64) -> Option<BlacklistEntry> {
        self.active_restriction("channel_timeout", channel_id, user_id).await
    }

    /// Every channel timeout of this person that has not ended, with its
    /// channel. Costs one lookup for somebody who has none.
    pub async fn active_channel_timeouts_for_user(&self, user_id: i64) -> Vec<(String, BlacklistEntry)> {
        let guard = self.entries.read().await;
        let Some(channels) = guard.timeouts.get(&user_id) else { return Vec::new() };
        let now = chrono::Utc::now().timestamp() as u64;
        channels
            .iter()
            .filter_map(|channel| {
                let entry = guard.get(&format!("channel_timeout:{channel}:{user_id}"))?;
                entry.expires_at.is_none_or(|expires| now < expires).then(|| (channel.clone(), entry.clone()))
            })
            .collect()
    }

    /// Everybody with a channel timeout that has not ended.
    pub async fn timed_out_users(&self) -> Vec<i64> {
        let users: Vec<i64> = self.entries.read().await.timeouts.keys().copied().collect();
        let mut active = Vec::new();
        for user in users {
            if !self.active_channel_timeouts_for_user(user).await.is_empty() {
                active.push(user);
            }
        }
        active
    }

    /// End this person's timeouts in these channels, all in one saved step.
    /// Returns how many of them were still running.
    pub async fn remove_channel_timeouts(&self, user_id: i64, channels: &[String]) -> anyhow::Result<usize> {
        let now = chrono::Utc::now().timestamp() as u64;
        let mut guard = self.entries.write().await;
        let mut next = guard.by_key.clone();
        let mut running = 0;
        for channel in channels {
            if let Some(entry) = next.remove(&format!("channel_timeout:{channel}:{user_id}")) {
                running += usize::from(entry.expires_at.is_none_or(|expires| now < expires));
            }
        }
        if next.len() != guard.len() {
            self.persist(&next)?;
            *guard = next.into();
        }
        Ok(running)
    }

    /// Staff place or replace a timeout (with an end) or a channel ban (without).
    pub async fn restrict_channel(&self, channel_id: &str, user_id: i64, reason: &str, expires_at: Option<u64>) -> anyhow::Result<()> {
        self.restrict(channel_id, user_id, reason, expires_at, false).await
    }

    /// A safety rule places one. It never shortens or takes over what is there:
    /// that may be the owner's, and only they may replace it.
    pub async fn restrict_channel_by_rule(&self, channel_id: &str, user_id: i64, reason: &str, expires_at: Option<u64>) -> anyhow::Result<()> {
        self.restrict(channel_id, user_id, reason, expires_at, true).await
    }

    async fn restrict(&self, channel_id: &str, user_id: i64, reason: &str, expires_at: Option<u64>, keep_longer: bool) -> anyhow::Result<()> {
        let entry_type = if expires_at.is_some() { BlacklistType::ChannelTimeout } else { BlacklistType::ChannelBan };
        let kind = if expires_at.is_some() { "channel_timeout" } else { "channel_ban" };
        let value = format!("{channel_id}:{user_id}");
        let mut guard = self.entries.write().await;
        let ends = |until: Option<u64>| until.unwrap_or(u64::MAX);
        if keep_longer && guard.get(&format!("{kind}:{value}")).is_some_and(|there| ends(there.expires_at) >= ends(expires_at)) {
            return Ok(());
        }
        let mut next = guard.by_key.clone();
        next.insert(format!("{kind}:{value}"), BlacklistEntry { entry_type, value, reason: reason.to_string(), expires_at });
        self.persist(&next)?;
        *guard = next.into();
        Ok(())
    }

    pub async fn remove_channel_restriction(&self, channel_id: &str, user_id: i64, timeout: bool) -> anyhow::Result<()> {
        let kind = if timeout { "channel_timeout" } else { "channel_ban" };
        let mut guard = self.entries.write().await;
        let mut next = guard.by_key.clone();
        next.remove(&format!("{kind}:{channel_id}:{user_id}"));
        self.persist(&next)?;
        *guard = next.into();
        Ok(())
    }

    fn persist(&self, entries: &HashMap<String, BlacklistEntry>) -> anyhow::Result<()> {
        // It would make a list that is not known look like a known one.
        anyhow::ensure!(!self.is_unknown(), "blacklist.txt was empty when the server started, so who is banned is not known; put a backup back, or let the owner say in Admin › Rules overview that nobody is banned");
        // Readers wait for the list until the change is complete.
        crate::room_news::changed();
        let path = Path::new(&self.file_path);
        let parent = path.parent().ok_or_else(|| anyhow::anyhow!("blacklist path has no parent"))?;
        std::fs::create_dir_all(parent)?;
        let temporary = parent.join(format!(".blacklist-{}.tmp", uuid::Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&temporary)?;
        let result = (|| -> anyhow::Result<()> {
            file.write_all(b"# Wabi Blacklist\n# Format: type|value|reason|expires_timestamp\n# Before you add an ip line: read \"IP restrictions\" in docs/deployment/MODERATION_POLICY_RECOVERY.md\n")?;
            let mut ordered: Vec<_> = entries.values().collect();
            ordered.sort_by_key(|entry| match entry.entry_type {
                BlacklistType::User => format!("user:{}", entry.value),
                BlacklistType::Ip => format!("ip:{}", entry.value),
                BlacklistType::ChannelBan => format!("channel_ban:{}", entry.value),
                BlacklistType::ChannelTimeout => format!("channel_timeout:{}", entry.value),
            });
            for entry in ordered {
                let kind = match entry.entry_type { BlacklistType::User => "user", BlacklistType::Ip => "ip", BlacklistType::ChannelBan => "channel_ban", BlacklistType::ChannelTimeout => "channel_timeout" };
                writeln!(file, "{}|{}|{}|{}", kind, entry.value, entry.reason.replace(['|', '\n', '\r'], " "), entry.expires_at.unwrap_or(0))?;
            }
            file.sync_all()?;
            std::fs::rename(&temporary, path)?;
            #[cfg(unix)]
            File::open(parent)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() { let _ = std::fs::remove_file(&temporary); }
        result
    }

    /// Save the new file before changing the in-memory enforcement map.
    pub async fn add_user(&self, user_id: i64, reason: &str, expires_at: Option<u64>) -> anyhow::Result<()> {
        let key = format!("user:{}", user_id);
        let entry = BlacklistEntry {
            entry_type: BlacklistType::User,
            value: user_id.to_string(),
            reason: reason.to_string(),
            expires_at,
        };
        let mut guard = self.entries.write().await;
        let mut next = guard.by_key.clone();
        next.insert(key, entry);
        self.persist(&next)?;
        *guard = next.into();
        info!(
            "[blacklist] Added user {} to blacklist: {}",
            user_id, reason
        );
        Ok(())
    }

    pub async fn remove_user(&self, user_id: i64) -> anyhow::Result<()> {
        let key = format!("user:{}", user_id);
        let mut guard = self.entries.write().await;
        let mut next = guard.by_key.clone();
        next.remove(&key);
        self.persist(&next)?;
        *guard = next.into();
        info!("[blacklist] Removed user {} from blacklist", user_id);
        Ok(())
    }

    /// Clear all blacklist entries only after the change is durable.
    pub async fn clear_all(&self) -> anyhow::Result<()> {
        let mut guard = self.entries.write().await;
        let count = guard.len();
        self.persist(&HashMap::new())?;
        *guard = Entries::default();
        info!("[blacklist] Cleared all {} entries", count);
        Ok(())
    }

    /// Sweep expired entries. Required to prevent unbounded memory growth
    /// when entries are added with `expires_at` and never get re-checked
    /// after expiration (the `is_user_banned` check filters at read time
    /// but the entry stays in the map).
    ///
    /// WABI_AUDIT_REPORT.md finding #6 + WABI_BAN_SYSTEM_MEMORY_FIX.md.
    ///
    /// Returns the number of entries removed.
    pub async fn cleanup_expired(&self) -> usize {
        let now = chrono::Utc::now().timestamp() as u64;
        let mut guard = self.entries.write().await;
        let before = guard.len();
        let mut next = guard.by_key.clone();
        next.retain(|_, entry| match entry.expires_at {
            None => true,                                // never expires — keep
            Some(expires) => now < expires,              // not yet expired — keep
        });
        let removed = before - next.len();
        if removed > 0 {
            if let Err(error) = self.persist(&next) {
                error!(%error, "[blacklist] Could not persist expired-entry cleanup");
                return 0;
            }
            *guard = next.into();
            info!("[blacklist] Cleaned up {} expired entries", removed);
        }
        removed
    }

    /// Reload blacklist from file
    pub async fn reload(&self) -> anyhow::Result<()> {
        self.load_from_file().await
    }
}

/// Spawn a periodic cleanup task for the blacklist. 5-minute interval.
/// Returns the JoinHandle so shutdown can cancel the loop.
pub fn spawn_blacklist_cleanup_loop(
    manager: Arc<BlacklistManager>,
    operations: crate::instance_operations::InstanceOperations,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(300));
        interval.tick().await; // skip the immediate first tick
        loop {
            interval.tick().await;
            operations.run(manager.cleanup_expired()).await;
        }
    })
}

#[cfg(test)]
mod tests {
    //! WABI_AUDIT_REPORT.md finding #6 + WABI_BAN_SYSTEM_MEMORY_FIX.md.
    //!
    //! Tests assert the cleanup_expired and clear_all methods work as
    //! expected: expired entries are swept, non-expired entries survive,
    //! and clear_all removes everything.

    use super::*;

    fn test_manager() -> BlacklistManager {
        BlacklistManager::new("/tmp/test_blacklist.txt".to_string())
    }

    #[tokio::test]
    async fn cleanup_expired_removes_expired_keeps_active() {
        let m = test_manager();
        // Active entry (never expires)
        m.add_user(1, "perm ban", None).await;
        // Active entry (far future expiry)
        m.add_user(2, "temp ban", Some(u64::MAX)).await;
        // Already expired
        m.add_user(3, "already expired", Some(1)).await;

        assert_eq!(m.is_user_banned(1).await.is_some(), true);
        assert_eq!(m.is_user_banned(2).await.is_some(), true);
        // is_user_banned returns None for expired (filters at read)
        assert_eq!(m.is_user_banned(3).await.is_some(), false);
        // But the entry is still in the map
        assert_eq!(m.entries.read().await.len(), 3);

        let removed = m.cleanup_expired().await;
        assert_eq!(removed, 1); // only user 3 was expired

        // After cleanup, expired entry is gone
        assert_eq!(m.entries.read().await.len(), 2);
        // Active entries still banned
        assert!(m.is_user_banned(1).await.is_some());
        assert!(m.is_user_banned(2).await.is_some());
        // Expired entry is now also gone (not just filtered)
        assert!(m.is_user_banned(3).await.is_none());
    }

    #[tokio::test]
    async fn clear_all_removes_everything() {
        let m = test_manager();
        m.add_user(1, "ban 1", None).await;
        m.add_user(2, "ban 2", None).await;
        m.add_user(3, "ban 3", None).await;
        assert_eq!(m.entries.read().await.len(), 3);

        m.clear_all().await.unwrap();
        assert_eq!(m.entries.read().await.len(), 0);
        assert!(m.is_user_banned(1).await.is_none());
    }

    #[tokio::test]
    async fn remove_user_only_removes_target() {
        let m = test_manager();
        m.add_user(1, "ban 1", None).await;
        m.add_user(2, "ban 2", None).await;

        m.remove_user(1).await;
        assert!(m.is_user_banned(1).await.is_none());
        assert!(m.is_user_banned(2).await.is_some());
    }
}
