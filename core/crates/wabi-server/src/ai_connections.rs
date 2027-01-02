//! AI connections: what an AI app may use, and who allowed it.
//!
//! A member makes connections for their own AI (`api/member_ai_connect.rs`). All
//! others are the owner's: the owner makes one connection for one AI app (with a password step-up), for
//! one Project or for the whole server (`Reach`). It has its own bot, whose key
//! is thrown away when it is made: nobody ever holds it. A member then signs an
//! AI app in by pressing Allow in Wabi. Each Allow is one session, recorded
//! under the member who pressed it, and it stops working when that member loses
//! the Project, is banned, or signs out everywhere. A connection for the whole
//! server reaches the rooms its bot was let into, and of those only the ones the
//! member can open; `api/ai_tools.rs` asks that again at every call.
//!
//! `<data_dir>/ai_connections.json` holds SHA-256 hashes of session tokens, never
//! a token. With no connection in it, every `/mcp` address answers 404.
//!
//! A refresh token works once. Whoever sends a used one shows that two parties
//! hold the tokens of that sign-in, so the sign-in ends (`refuse_used`).

use anyhow::{bail, Context, Result};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

pub const FILE: &str = "ai_connections.json";
pub const ACCESS_SECONDS: i64 = 60 * 60;
pub const REFRESH_SECONDS: i64 = 60 * 24 * 60 * 60;
/// So long after it was used, the latest used refresh token is only refused: an
/// app whose answer got lost asks again. Later than that the sign-in ends.
pub const REPEAT_SECONDS: i64 = 60;
/// After such a repeat, a new sign-in of the same member to the same connection
/// within this time ends the old one: its app was the one that got no answer, so
/// whoever still renews the old one may be somebody else.
const DOUBT_SECONDS: i64 = 24 * 60 * 60;
/// An approval is redeemed by the waiting app at once, or never.
pub const CODE_SECONDS: i64 = 60;
const MAX_CONNECTIONS: usize = 512;
const MAX_SESSIONS_PER_MEMBER: usize = 16;
const MAX_CODES: usize = 1024;
/// One member cannot use up the room for everybody's sign-ins.
const MAX_CODES_PER_MEMBER: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiApp {
    Codex,
    Claude,
    Chatgpt,
    Other,
}

impl AiApp {
    pub fn slug(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Chatgpt => "chatgpt",
            Self::Other => "ai",
        }
    }
}

/// What a connection is for. Set when it is made and never changed after: a
/// connection for one Project does not become one for the whole server.
///
/// In the file this is `channelId`, with `*` for the whole server. No room has
/// that id, so a server from before this existed starts with the file and
/// refuses the connection, as it does for a room that is gone. A new field or
/// version would keep that server from starting at all. `@` is the same for
/// a member's own AI, whose keeper alone may sign it in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "String", into = "String")]
pub enum Reach {
    Project(String),
    WholeServer,
    /// The member's AI that `bot_user_id` is; see `api/member_ai_connect.rs`.
    OwnAi,
}

const WHOLE_SERVER: &str = "*";
const OWN_AI: &str = "@";

impl From<String> for Reach {
    fn from(stored: String) -> Self {
        match stored.as_str() {
            WHOLE_SERVER => Self::WholeServer,
            OWN_AI => Self::OwnAi,
            _ => Self::Project(stored),
        }
    }
}

impl From<Reach> for String {
    fn from(reach: Reach) -> Self {
        match reach {
            Reach::Project(channel) => channel,
            Reach::WholeServer => WHOLE_SERVER.into(),
            Reach::OwnAi => OWN_AI.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Connection {
    pub id: String,
    pub app: AiApp,
    #[serde(rename = "channelId")]
    pub reach: Reach,
    pub bot_user_id: u64,
    /// Fingerprint of the bot key this connection was made with. Rotating or
    /// disabling the bot therefore ends the connection too.
    pub bot_key: String,
    /// The address in the browser of the owner, or for `OwnAi` of the keeper, as
    /// their app sent it. Never taken from the headers of a request.
    pub origin: String,
    pub created_by: i64,
    pub created_at: i64,
}

impl Connection {
    pub fn issuer(&self) -> String {
        format!("{}/mcp/{}", self.origin, self.id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Session {
    pub connection_id: String,
    pub user_id: i64,
    pub client: String,
    pub approved_at: i64,
    pub access_hash: String,
    pub access_expires: i64,
    pub refresh_hash: String,
    pub refresh_expires: i64,
}

/// What is known of the used refresh tokens of one sign-in. Every token after
/// the first is `<the first>.<something new>`, so the hash of the first is
/// enough to know them all, however often an app renews.
#[derive(Debug, Clone)]
struct Used {
    connection_id: String,
    user_id: i64,
    /// Hash of the first refresh token of the sign-in.
    first_hash: String,
    /// Hash of the latest used one, and when it was used.
    last_hash: String,
    last_at: i64,
    /// When a repeat of the latest one was last taken for a lost answer, or 0.
    doubted_at: i64,
    /// The sign-in: the hash of its refresh token that is good now.
    refresh_hash: String,
    refresh_expires: i64,
}

/// In the file a `Used` is a session of a connection that cannot exist: a server
/// from before it starts with the file, never finds that session and drops it
/// when it expires. A new field would keep that server from starting at all.
const USED: &str = "used:";

impl From<Used> for Session {
    fn from(used: Used) -> Self {
        Self {
            connection_id: format!("{USED}{}", used.connection_id),
            user_id: used.user_id,
            client: used.last_hash,
            approved_at: used.last_at,
            access_hash: used.first_hash,
            access_expires: used.doubted_at,
            refresh_hash: used.refresh_hash,
            refresh_expires: used.refresh_expires,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    version: u32,
    connections: Vec<Connection>,
    sessions: Vec<Session>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "Stored", into = "Stored")]
pub(crate) struct Data {
    version: u32,
    connections: Vec<Connection>,
    sessions: Vec<Session>,
    used: Vec<Used>,
}

impl Default for Data {
    fn default() -> Self {
        Self { version: 1, connections: vec![], sessions: vec![], used: vec![] }
    }
}

impl From<Stored> for Data {
    fn from(stored: Stored) -> Self {
        let (mut sessions, mut used) = (vec![], vec![]);
        for session in stored.sessions {
            match session.connection_id.strip_prefix(USED) {
                Some(connection) => used.push(Used {
                    connection_id: connection.to_owned(),
                    user_id: session.user_id,
                    first_hash: session.access_hash,
                    last_hash: session.client,
                    last_at: session.approved_at,
                    doubted_at: session.access_expires,
                    refresh_hash: session.refresh_hash,
                    refresh_expires: session.refresh_expires,
                }),
                None => sessions.push(session),
            }
        }
        Self { version: stored.version, connections: stored.connections, sessions, used }
    }
}

impl From<Data> for Stored {
    fn from(data: Data) -> Self {
        let mut sessions = data.sessions;
        sessions.extend(data.used.into_iter().map(Session::from));
        Self { version: data.version, connections: data.connections, sessions }
    }
}

/// The id of a connection in a form that is copied about easily.
pub(crate) fn short_of(id: &str) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    id.hash(&mut hasher);
    hasher.finish()
}

impl Data {
    /// Renewing its tokens leaves a sign-in what it is.
    fn has(&self, connection: u64, member: i64, approved_at: i64) -> bool {
        let now = now();
        self.sessions.iter().any(|s| {
            s.user_id == member && s.approved_at == approved_at && s.refresh_expires > now && short_of(&s.connection_id) == connection
        })
    }

    /// What was used of the sign-in that this token once belonged to, when the
    /// token is not the one that is good now.
    fn used_of(&self, connection_id: &str, token: &str) -> Option<&Used> {
        let (first, whole) = (hash(first_of(token)), hash(token));
        self.used.iter().find(|used| used.connection_id == connection_id && used.first_hash == first && used.refresh_hash != whole)
    }
}

/// The first refresh token of the sign-in that `token` belongs to.
fn first_of(token: &str) -> &str {
    token.split_once('.').map_or(token, |(first, _)| first)
}

/// A repeat that a lost answer explains. A clock that was put back counts too.
fn is_lost_answer(used: &Used, token: &str, now: i64) -> bool {
    used.last_hash == hash(token) && now.abs_diff(used.last_at) <= REPEAT_SECONDS as u64
}

/// One Allow, waiting for the app that asked. Memory only.
#[derive(Debug, Clone)]
pub struct Approval {
    pub connection_id: String,
    pub user_id: i64,
    pub client: String,
    pub redirect_uri: String,
    pub challenge: String,
    pub approved_at: i64,
}

pub struct Tokens {
    pub access: String,
    pub refresh: String,
}

pub struct AiConnections {
    path: PathBuf,
    /// Reading it never waits: a change that is being written has not happened yet. So it can be
    /// read with any other lock in hand.
    data: Arc<std::sync::RwLock<Arc<Data>>>,
    /// One change after another.
    changing: Arc<tokio::sync::Mutex<()>>,
    healthy: Arc<AtomicBool>,
    codes: std::sync::Mutex<HashMap<String, (i64, Approval)>>,
    /// (bot, member) -> when the AI wrote to its member, in microseconds. Memory
    /// only: it counts what a short retention has already removed.
    written: std::sync::Mutex<HashMap<(i64, i64), Vec<i64>>>,
    operations: crate::instance_operations::InstanceOperations,
}

pub fn hash(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

fn secret() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// What the file holds; nothing when there is none.
pub(crate) fn read_file(data_dir: &Path) -> Result<Data> {
    let data: Data = match std::fs::read(data_dir.join(FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Data::default()),
        Err(error) => return Err(error.into()),
    };
    if data.version != 1 {
        bail!("unsupported {FILE} version {}", data.version);
    }
    Ok(data)
}

impl AiConnections {
    /// Missing means no connections. A damaged file stops startup, like the
    /// other registries: it is never silently replaced.
    pub fn load(data_dir: &Path, operations: crate::instance_operations::InstanceOperations) -> Result<Self> {
        let data = read_file(data_dir)?;
        Ok(Self {
            path: data_dir.join(FILE),
            data: Arc::new(std::sync::RwLock::new(Arc::new(data))),
            changing: Default::default(),
            healthy: Arc::new(AtomicBool::new(true)),
            codes: Default::default(),
            written: Default::default(),
            operations,
        })
    }

    fn data(&self) -> Arc<Data> {
        self.data.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// How often this AI wrote to its member after `since`, forgetting the rest.
    pub fn written_since(&self, bot: i64, member: i64, since: i64) -> usize {
        let mut written = self.written.lock().unwrap_or_else(|e| e.into_inner());
        let Some(times) = written.get_mut(&(bot, member)) else { return 0 };
        times.retain(|at| *at > since);
        let left = times.len();
        if left == 0 {
            written.remove(&(bot, member));
        }
        left
    }

    pub fn note_written(&self, bot: i64, member: i64, at: i64) {
        self.written.lock().unwrap_or_else(|e| e.into_inner()).entry((bot, member)).or_default().push(at);
    }

    pub async fn connection(&self, id: &str) -> Option<Connection> {
        self.data().connections.iter().find(|c| c.id == id).cloned()
    }

    /// True for the bot account of a connection. Its key never leaves the server.
    pub async fn speaks_as(&self, user_id: i64) -> bool {
        self.data().connections.iter().any(|c| c.bot_user_id as i64 == user_id)
    }

    /// Whether this bot still has the key it got with a connection. That one was
    /// never shown to anybody.
    pub(crate) async fn holds_key(&self, bot: u64, fingerprint: &str) -> bool {
        self.data().connections.iter().any(|c| c.bot_user_id == bot && c.bot_key == fingerprint)
    }

    pub async fn reaching(&self, reach: &Reach) -> Vec<(Connection, Vec<Session>)> {
        let data = self.data();
        let now = now();
        data.connections
            .iter()
            .filter(|c| c.reach == *reach)
            .map(|c| {
                let sessions = data.sessions.iter()
                    .filter(|s| s.connection_id == c.id && s.refresh_expires > now)
                    .cloned()
                    .collect();
                (c.clone(), sessions)
            })
            .collect()
    }

    /// Whether a sign-in is still there, for a call that has waited since it came in. It goes when
    /// its app signs out, and with its connection: when that is ended or gets another address.
    /// `connection` is `short_of` its id.
    pub(crate) fn is_signed_in(&self, connection: u64, member: i64, approved_at: i64) -> bool {
        self.healthy.load(Ordering::Acquire) && self.data().has(connection, member, approved_at)
    }

    /// Every connection there is, with the sign-ins that have not run out.
    pub async fn all(&self) -> Vec<(Connection, Vec<Session>)> {
        let data = self.data();
        let now = now();
        data.connections.iter().map(|c| {
            let sessions = data.sessions.iter().filter(|s| s.connection_id == c.id && s.refresh_expires > now).cloned().collect();
            (c.clone(), sessions)
        }).collect()
    }

    pub fn new_id() -> String {
        secret()[..32].to_owned()
    }

    pub async fn insert(&self, connection: Connection) -> Result<()> {
        self.change(move |data| {
            // Members cannot use up the room for the owner's.
            let own = connection.reach == Reach::OwnAi;
            if data.connections.iter().filter(|c| (c.reach == Reach::OwnAi) == own).count() >= MAX_CONNECTIONS {
                bail!("too many AI connections");
            }
            data.connections.push(connection);
            Ok(())
        })
        .await
    }

    /// Put one connection in the place of another and end every session made with the old one.
    /// False, and nothing changed, when the old one is gone meanwhile.
    pub async fn replace(&self, id: &str, connection: Connection) -> Result<bool> {
        let id = id.to_owned();
        self.change(move |data| {
            let Some(at) = data.connections.iter().position(|c| c.id == id) else { return Ok(false) };
            data.sessions.retain(|s| s.connection_id != id);
            data.connections[at] = connection;
            Ok(true)
        })
        .await
    }

    /// Remove a connection and every session made with it.
    pub async fn remove(&self, id: &str) -> Result<Option<Connection>> {
        let id = id.to_owned();
        self.change(move |data| {
            let Some(at) = data.connections.iter().position(|c| c.id == id) else { return Ok(None) };
            data.sessions.retain(|s| s.connection_id != id);
            Ok(Some(data.connections.remove(at)))
        })
        .await
    }

    pub fn approve(&self, approval: Approval) -> Result<String> {
        let code = secret();
        let now = now();
        let mut codes = self.codes.lock().unwrap_or_else(|e| e.into_inner());
        codes.retain(|_, (expires, _)| *expires > now);
        while codes.values().filter(|(_, a)| a.user_id == approval.user_id).count() >= MAX_CODES_PER_MEMBER {
            let oldest = codes.iter().filter(|(_, (_, a))| a.user_id == approval.user_id)
                .min_by_key(|(_, (expires, _))| *expires).map(|(code, _)| code.clone());
            let Some(oldest) = oldest else { break };
            codes.remove(&oldest);
        }
        if codes.len() >= MAX_CODES {
            bail!("too many sign-ins are waiting");
        }
        codes.insert(hash(&code), (now + CODE_SECONDS, approval));
        Ok(code)
    }

    /// Take an approval. It is gone after the first try, right or wrong.
    pub fn take(&self, code: &str) -> Option<Approval> {
        let (expires, approval) = self.codes.lock().unwrap_or_else(|e| e.into_inner()).remove(&hash(code))?;
        (expires > now()).then_some(approval)
    }

    pub async fn open(&self, approval: Approval) -> Result<Tokens> {
        self.change(move |data| {
            if !data.connections.iter().any(|c| c.id == approval.connection_id) {
                bail!("connection removed");
            }
            let mine = |s: &Session| s.connection_id == approval.connection_id && s.user_id == approval.user_id;
            let doubted: Vec<_> = data.used.iter()
                .filter(|used| now().abs_diff(used.doubted_at) <= DOUBT_SECONDS as u64)
                .map(|used| used.refresh_hash.clone())
                .collect();
            data.sessions.retain(|s| !mine(s) || !doubted.contains(&s.refresh_hash));
            // The oldest sign-in of the same member makes room.
            while data.sessions.iter().filter(|s| mine(s)).count() >= MAX_SESSIONS_PER_MEMBER {
                let oldest = data.sessions.iter().enumerate()
                    .filter(|(_, s)| mine(s))
                    .min_by_key(|(_, s)| s.refresh_expires)
                    .map(|(at, _)| at)
                    .expect("counted above");
                data.sessions.remove(oldest);
            }
            let tokens = Tokens { access: secret(), refresh: secret() };
            data.sessions.push(Session {
                connection_id: approval.connection_id,
                user_id: approval.user_id,
                client: approval.client,
                approved_at: approval.approved_at,
                access_hash: hash(&tokens.access),
                access_expires: now() + ACCESS_SECONDS,
                refresh_hash: hash(&tokens.refresh),
                refresh_expires: now() + REFRESH_SECONDS,
            });
            Ok(tokens)
        })
        .await
    }

    pub async fn by_access(&self, connection_id: &str, token: &str) -> Option<Session> {
        let wanted = hash(token);
        if !self.healthy.load(Ordering::Acquire) {
            return None;
        }
        self.data().sessions.iter()
            .find(|s| s.connection_id == connection_id && s.access_hash == wanted && s.access_expires > now())
            .cloned()
    }

    pub async fn by_refresh(&self, connection_id: &str, token: &str) -> Option<Session> {
        let wanted = hash(token);
        if !self.healthy.load(Ordering::Acquire) {
            return None;
        }
        self.data().sessions.iter()
            .find(|s| s.connection_id == connection_id && s.refresh_hash == wanted && s.refresh_expires > now())
            .cloned()
    }

    /// Exchange a refresh token for a new pair. The old pair ends at once.
    pub async fn renew(&self, connection_id: &str, token: &str) -> Result<Option<Tokens>> {
        let (id, wanted) = (connection_id.to_owned(), hash(token));
        let first = first_of(token).to_owned();
        self.change(move |data| {
            let Some(session) = data.sessions.iter_mut()
                .find(|s| s.connection_id == id && s.refresh_hash == wanted && s.refresh_expires > now())
            else {
                return Ok(None);
            };
            let tokens = Tokens { access: secret(), refresh: format!("{first}.{}", secret()) };
            session.access_hash = hash(&tokens.access);
            session.access_expires = now() + ACCESS_SECONDS;
            session.refresh_hash = hash(&tokens.refresh);
            session.refresh_expires = now() + REFRESH_SECONDS;
            // A doubt stays when the tokens are renewed, or a thief would clear it.
            let doubted_at = data.used.iter().find(|u| u.refresh_hash == wanted).map_or(0, |u| u.doubted_at);
            let used = Used {
                doubted_at,
                connection_id: id,
                user_id: session.user_id,
                first_hash: hash(&first),
                last_hash: wanted.clone(),
                last_at: now(),
                refresh_hash: session.refresh_hash.clone(),
                refresh_expires: session.refresh_expires,
            };
            data.used.retain(|u| u.refresh_hash != wanted);
            data.used.push(used);
            Ok(Some(tokens))
        })
        .await
    }

    /// A refresh token that is not good now was sent. If it is a used one of a
    /// sign-in that still goes on, the app or somebody who took its tokens sent
    /// it, and nobody can tell which: the sign-in ends for both (RFC 6819
    /// 5.2.2.3). A lost answer is no reason (`REPEAT_SECONDS`), but it is noted for the
    /// next sign-in (`DOUBT_SECONDS`). The member whose sign-in ended, if one did.
    pub async fn refuse_used(&self, connection_id: &str, token: &str) -> Result<Option<i64>> {
        // Looked at first, so that a made-up token never writes the file.
        match self.data().used_of(connection_id, token) {
            None => return Ok(None),
            Some(used) if used.doubted_at >= used.last_at && is_lost_answer(used, token, now()) => return Ok(None),
            Some(_) => {}
        }
        let (id, token) = (connection_id.to_owned(), token.to_owned());
        self.change(move |data| {
            let Some(used) = data.used_of(&id, &token).cloned() else { return Ok(None) };
            if is_lost_answer(&used, &token, now()) {
                for noted in data.used.iter_mut().filter(|u| u.refresh_hash == used.refresh_hash) {
                    noted.doubted_at = now();
                }
                return Ok(None);
            }
            data.sessions.retain(|s| s.connection_id != id || s.refresh_hash != used.refresh_hash);
            Ok(Some(used.user_id))
        })
        .await
    }

    /// Sign one app out, by either of its tokens. A used refresh token does it too,
    /// at once: whoever sends it wants out, and somebody else may hold the newer pair.
    pub async fn close(&self, connection_id: &str, token: &str) -> Result<()> {
        let (id, wanted) = (connection_id.to_owned(), hash(token));
        let token = token.to_owned();
        {
            let data = self.data();
            if data.used_of(&id, &token).is_none()
                && !data.sessions.iter().any(|s| s.connection_id == id && (s.access_hash == wanted || s.refresh_hash == wanted))
            {
                return Ok(());
            }
        }
        self.change(move |data| {
            let wanted = data.used_of(&id, &token).map_or(wanted, |used| used.refresh_hash.clone());
            data.sessions.retain(|s| s.connection_id != id || (s.access_hash != wanted && s.refresh_hash != wanted));
            Ok(())
        })
        .await
    }

    /// The file is written before memory changes, and by an owned task: a
    /// caller that goes away cannot leave the two disagreeing.
    async fn change<T, F>(&self, edit: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&mut Data) -> Result<T> + Send + 'static,
    {
        let (path, data, healthy) = (self.path.clone(), self.data.clone(), self.healthy.clone());
        let changing = self.changing.clone();
        self.operations
            .spawn(async move {
                let _changing = changing.lock().await;
                if !healthy.load(Ordering::Acquire) {
                    bail!("the AI connection file is uncertain; restart and check it");
                }
                let mut candidate = Data::clone(&data.read().unwrap_or_else(|e| e.into_inner()));
                let now = now();
                candidate.sessions.retain(|s| s.refresh_expires > now);
                let result = edit(&mut candidate)?;
                // What was used goes with its sign-in.
                let Data { sessions, used, .. } = &mut candidate;
                used.retain(|u| sessions.iter().any(|s| s.connection_id == u.connection_id && s.refresh_hash == u.refresh_hash));
                persist(&path, &candidate, &healthy)?;
                *data.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(candidate);
                crate::ai_news::changed();
                Ok(result)
            })
            .await
            .context("AI connection write failed")?
    }
}

fn persist(path: &Path, data: &Data, healthy: &AtomicBool) -> Result<()> {
    let temporary = path.with_file_name(format!(".ai-connections-{}.tmp", uuid::Uuid::new_v4()));
    let mut renamed = false;
    let result = (|| -> Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).context("create AI connection update")?;
        file.write_all(&serde_json::to_vec_pretty(data)?)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path).context("publish AI connection update")?;
        renamed = true;
        #[cfg(unix)]
        std::fs::File::open(path.parent().expect("data directory"))?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        if renamed {
            healthy.store(false, Ordering::Release);
        } else {
            let _ = std::fs::remove_file(temporary);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";

    fn entry(id: &str, channel: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id, "app": "codex", "channelId": channel, "botUserId": 7, "botKey": HASH,
            "origin": "https://wabi.example", "createdBy": 1, "createdAt": 1,
        })
    }

    fn load(connections: serde_json::Value) -> Result<AiConnections> {
        let dir = tempfile::tempdir().unwrap();
        let file = serde_json::json!({"version": 1, "connections": connections, "sessions": []});
        std::fs::write(dir.path().join(FILE), file.to_string()).unwrap();
        AiConnections::load(dir.path(), Default::default())
    }

    #[tokio::test]
    async fn a_file_from_before_whole_server_connections_loads_as_projects_only() {
        let old = load(serde_json::json!([entry("a", "ch_1"), entry("b", "ch_2")])).unwrap();
        assert_eq!(old.connection("a").await.unwrap().reach, Reach::Project("ch_1".into()));
        assert!(old.reaching(&Reach::WholeServer).await.is_empty());
    }

    #[tokio::test]
    async fn a_connection_takes_the_place_of_another_and_ends_its_sign_ins() {
        let (_dir, store) = kept();
        store.insert(serde_json::from_value(entry("b", "ch_1")).unwrap()).await.unwrap();
        let signed_in = store.open(approval()).await.unwrap();
        let other = store.open(Approval { connection_id: "b".into(), ..approval() }).await.unwrap();
        let moved = Connection { id: "c".into(), origin: "https://new.example".into(), ..store.connection("a").await.unwrap() };
        assert!(store.replace("a", moved.clone()).await.unwrap());
        assert!(!store.replace("a", moved).await.unwrap(), "it is gone already");
        for store in [&store, &restarted(&store, 0)] {
            let all = store.reaching(&Reach::Project("ch_1".into())).await;
            let all: Vec<_> = all.iter().map(|(c, sessions)| (c.id.as_str(), sessions.len())).collect();
            assert_eq!(all, [("c", 0), ("b", 1)], "the first one stays the first");
            assert!(store.by_access("a", &signed_in.access).await.is_none() && store.by_access("c", &signed_in.access).await.is_none());
            assert!(store.by_access("b", &other.access).await.is_some());
        }
    }

    /// What an older server knows of the file: these fields and no others.
    #[test]
    fn a_whole_server_connection_is_written_in_the_shape_an_older_server_reads() {
        let connection: Connection = serde_json::from_value(entry("a", "*")).unwrap();
        assert_eq!(connection.reach, Reach::WholeServer);
        assert_eq!(serde_json::to_value(&connection).unwrap(), entry("a", "*"));
        let own: Connection = serde_json::from_value(entry("a", "@")).unwrap();
        assert_eq!((&own.reach, serde_json::to_value(&own).unwrap()), (&Reach::OwnAi, entry("a", "@")));
        assert_eq!(serde_json::to_value(Data::default()).unwrap()["version"], 1);
    }

    fn approval() -> Approval {
        Approval {
            connection_id: "a".into(), user_id: 5, client: "app".into(), redirect_uri: String::new(),
            challenge: String::new(), approved_at: now(),
        }
    }

    /// The same file in a new process, with the last use so many seconds longer ago.
    fn restarted(old: &AiConnections, seconds: i64) -> AiConnections {
        let mut file: serde_json::Value = serde_json::from_slice(&std::fs::read(&old.path).unwrap()).unwrap();
        for session in file["sessions"].as_array_mut().unwrap() {
            if session["connectionId"].as_str().unwrap().starts_with(USED) {
                session["approvedAt"] = (session["approvedAt"].as_i64().unwrap() - seconds).into();
            }
        }
        std::fs::write(&old.path, file.to_string()).unwrap();
        AiConnections::load(old.path.parent().unwrap(), Default::default()).unwrap()
    }

    fn kept() -> (tempfile::TempDir, AiConnections) {
        let dir = tempfile::tempdir().unwrap();
        let file = serde_json::json!({"version": 1, "connections": [entry("a", "ch_1")], "sessions": []});
        std::fs::write(dir.path().join(FILE), file.to_string()).unwrap();
        let store = AiConnections::load(dir.path(), Default::default()).unwrap();
        (dir, store)
    }

    #[tokio::test]
    async fn the_latest_used_token_ends_the_sign_in_only_after_a_minute() {
        let (_dir, store) = kept();
        let first = store.open(approval()).await.unwrap();
        let second = store.renew("a", &first.refresh).await.unwrap().unwrap();
        // Asked again within the minute, any number of times, also after a restart.
        for store in [&store, &restarted(&store, 0), &restarted(&store, REPEAT_SECONDS - 5)] {
            for _ in 0..3 {
                assert_eq!(store.refuse_used("a", &first.refresh).await.unwrap(), None);
            }
            assert!(store.by_access("a", &second.access).await.is_some());
        }
        // A repeat does not make the minute longer.
        let later = restarted(&store, 10);
        assert_eq!(later.refuse_used("a", &first.refresh).await.unwrap(), Some(5));
        assert!(later.by_access("a", &second.access).await.is_none());
        assert!(later.by_refresh("a", &second.refresh).await.is_none());
        let after = restarted(&later, 0);
        assert!(after.data().sessions.is_empty() && after.data().used.is_empty());
    }

    /// A thief renews first; the app's own try comes within the minute, and its
    /// person signs in again. The thief's tokens end then, however often renewed.
    #[tokio::test]
    async fn signing_in_again_after_a_refused_repeat_ends_the_old_sign_in() {
        let (_dir, store) = kept();
        let other = store.open(approval()).await.unwrap();
        let first = store.open(approval()).await.unwrap();
        let stolen = store.renew("a", &first.refresh).await.unwrap().unwrap();
        assert_eq!(store.refuse_used("a", &first.refresh).await.unwrap(), None);
        let stolen = store.renew("a", &stolen.refresh).await.unwrap().unwrap();
        let store = restarted(&store, 0);
        store.open(Approval { user_id: 6, ..approval() }).await.unwrap();
        assert!(store.by_access("a", &stolen.access).await.is_some(), "another member's sign-in changes nothing");
        let again = store.open(approval()).await.unwrap();
        assert!(store.by_access("a", &stolen.access).await.is_none());
        assert!(store.renew("a", &stolen.refresh).await.unwrap().is_none());
        assert!(store.by_access("a", &again.access).await.is_some());
        assert!(store.by_access("a", &other.access).await.is_some(), "a sign-in nobody doubts goes on");

        // Without a repeat, and long after one, a new sign-in leaves the others alone.
        let next = store.renew("a", &again.refresh).await.unwrap().unwrap();
        Arc::make_mut(&mut store.data.write().unwrap()).used[0].doubted_at = now() - DOUBT_SECONDS - 5;
        store.open(approval()).await.unwrap();
        assert!(store.by_access("a", &next.access).await.is_some());

        // Signing out with a used token leaves nobody behind, also within the minute.
        store.close("a", &again.refresh).await.unwrap();
        assert!(store.by_access("a", &next.access).await.is_none());
        assert!(store.by_access("a", &other.access).await.is_some());
    }

    #[tokio::test]
    async fn every_used_token_is_known_without_keeping_them_all() {
        let (_dir, store) = kept();
        let mut tokens = vec![store.open(approval()).await.unwrap().refresh];
        for _ in 0..40 {
            tokens.push(store.renew("a", tokens.last().unwrap()).await.unwrap().unwrap().refresh);
        }
        let file = std::fs::read_to_string(&store.path).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&file).unwrap()["sessions"].as_array().unwrap().len(), 2);
        for part in tokens.iter().flat_map(|token| token.split('.')) {
            assert!(!file.contains(part), "a token is in the file");
        }
        for made_up in ["", ".", "x", &format!("{}.x", hash("x"))] {
            assert_eq!(store.refuse_used("a", made_up).await.unwrap(), None);
        }
        assert_eq!(store.refuse_used("b", &tokens[0]).await.unwrap(), None, "another connection");
        assert_eq!(store.refuse_used("a", &tokens[40]).await.unwrap(), None, "the one that is good now");
        assert_eq!(store.refuse_used("a", &tokens[7]).await.unwrap(), Some(5));
        assert!(store.renew("a", &tokens[40]).await.unwrap().is_none());
    }

    /// `Session` as the version before knew it: these fields and no others.
    #[tokio::test]
    async fn files_go_both_ways_between_this_version_and_the_one_before() {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        #[allow(dead_code)]
        struct Before {
            connection_id: String, user_id: i64, client: String, approved_at: i64,
            access_hash: String, access_expires: i64, refresh_hash: String, refresh_expires: i64,
        }
        let (dir, _) = kept();
        let old = "ab".repeat(32);
        let file = serde_json::json!({"version": 1, "connections": [entry("a", "ch_1")], "sessions": [{
            "connectionId": "a", "userId": 5, "client": "app", "approvedAt": 1, "accessHash": hash("x"), "accessExpires": now() + 60,
            "refreshHash": hash(&old), "refreshExpires": now() + 60,
        }]});
        std::fs::write(dir.path().join(FILE), file.to_string()).unwrap();
        let store = AiConnections::load(dir.path(), Default::default()).unwrap();
        let next = store.renew("a", &old).await.unwrap().expect("a sign-in from before goes on");
        let file: serde_json::Value = serde_json::from_slice(&std::fs::read(&store.path).unwrap()).unwrap();
        let sessions: Vec<Before> = serde_json::from_value(file["sessions"].clone()).unwrap();
        assert_eq!(file.as_object().unwrap().len(), 3);
        // It finds the sign-in by the whole token, as ever, and nothing else.
        let found: Vec<_> = sessions.iter().filter(|s| s.connection_id == "a").collect();
        assert!(found.len() == 1 && found[0].refresh_hash == hash(&next.refresh));
        assert_eq!(restarted(&store, 120).refuse_used("a", &old).await.unwrap(), Some(5));
    }

    #[test]
    fn a_damaged_file_or_an_unknown_field_stops_the_start() {
        let mut odd = entry("a", "ch_1");
        odd["wholeServer"] = true.into();
        assert!(load(serde_json::json!([odd])).is_err());
        assert!(load(serde_json::json!("x")).is_err());
    }
}
