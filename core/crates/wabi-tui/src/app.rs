//! Application state — multi-screen admin/power TUI.

use anyhow::Result;
use crossterm::event::KeyCode;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use tokio::sync::mpsc;

use crate::api::{ApiClient, ChannelKind, NewerMessages};
use crate::config::Config;
use crate::room::{self, Change, Check, CheckClock};

const LOG_CAP: usize = 200;
const MSG_LIMIT: u32 = 80;
/// Minimum gap between outbound typing emits while composing.
const TYPING_THROTTLE_MS: u64 = 3_000;

#[derive(Debug)]
pub enum BgMsg {
    Channels(Vec<Channel>),
    Messages(String, room::Answer),
    /// The room, the number of the question, and why.
    MessagesFailed(String, u64, String),
    Users(Vec<RegisteredUser>),
    Stats(ServerStats),
    Health(String),
    /// A send finished; `sent` is the server-confirmed message (None when the
    /// response shape was unexpected — caller falls back to a reload).
    SendOk {
        channel_id: String,
        local_id: String,
        sent: Option<Message>,
    },
    /// A send failed — the optimistic row gets marked `[not sent]`.
    SendFailed {
        channel_id: String,
        local_id: String,
        error: String,
    },
    /// Member-visible privacy facts for a channel (None = unavailable).
    ChannelPrivacy {
        channel_id: String,
        privacy: Option<crate::api::ChannelPrivacy>,
    },
    /// Server-wide privacy contract (None = endpoint unavailable).
    PrivacySummary(Option<crate::api::PrivacySummary>),
    /// A lore channel was created (`:lore new`) — add it, select it on the
    /// Lore screen, and pull its repo state.
    LoreCreated(Channel),
    /// Repo + file-list state for one lore channel (None repo = no repo yet).
    LoreRepoLoaded(i64, Option<crate::api::LoreRepoInfo>, Vec<crate::api::LoreFile>),
    /// A lore repo changed (push/import finished) — refresh that channel.
    LoreChanged(i64),
    /// Text preview fetched from the Lore screen.
    LorePreview(LorePreview),
    LoginOk {
        request_id: u64,
        token: String,
        user_id: i64,
        username: String,
        highest_role: Option<String>,
        device_proof: Option<String>,
        staff_reset_at_ms: Option<i64>,
    },
    LoginErr {
        request_id: u64,
        message: String,
    },
    /// The account behind a sign-in remembered from an earlier run.
    /// `token`: the sign-in it was asked for. Another one may have taken its place since.
    WhoAmI { token: String, me: crate::api::WhoAmI },
    ActionOk(String),
    Error(String),
    Info(String),
    LiveConnected,
    LiveDisconnected(String),
    LiveAuthFailed(String),
    LiveMessage {
        channel_id: String,
        message: Message,
    },
    LiveTyping {
        channel_id: String,
        username: String,
    },
    LiveChange {
        channel_id: String,
        change: Change,
    },
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Screen {
    #[default]
    Chat,
    Users,
    Server,
    Logs,
    Lore,
}

impl Screen {
    pub fn next(self) -> Self {
        match self {
            Self::Chat => Self::Users,
            Self::Users => Self::Server,
            Self::Server => Self::Logs,
            Self::Logs => Self::Lore,
            Self::Lore => Self::Chat,
        }
    }
    pub fn prev(self) -> Self {
        match self {
            Self::Chat => Self::Lore,
            Self::Users => Self::Chat,
            Self::Server => Self::Users,
            Self::Logs => Self::Server,
            Self::Lore => Self::Logs,
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Chat => "Chat",
            Self::Users => "Users",
            Self::Server => "Server",
            Self::Logs => "Logs",
            Self::Lore => "Lore",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FocusPane {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AppMode {
    #[default]
    Normal,
    Input,
    Login,
    LoginLoading,
    ServerSetup,
    Command,
    Help,
    Prompt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptKind {
    ResetPassword,
    /// The acting admin's own password, spent on a step-up proof for the reset.
    ResetPasswordOwn,
    ConfirmAction,
}

/// Text preview of a lore file (fetched on `v` from the Lore screen).
#[derive(Debug, Clone)]
pub struct LorePreview {
    pub path: String,
    pub lines: Vec<String>,
    /// First line on screen.
    pub scroll: usize,
}

/// One display row of the channel sidebar.
#[derive(Debug)]
pub enum ChannelRow<'a> {
    /// Section or category header — never selectable.
    Header(&'a str),
    Channel(&'a Channel),
}

#[derive(Debug)]
pub struct App {
    pub config: Config,
    pub api: ApiClient,
    pub user: Option<User>,
    pub channels: Vec<Channel>,
    pub messages: HashMap<String, Vec<Message>>,
    pub users: Vec<RegisteredUser>,
    pub stats: Option<ServerStats>,
    pub health_blob: String,
    pub active_channel: Option<String>,
    pub selected_user: usize,
    pub input: String,
    pub command: String,
    pub prompt: String,
    pub prompt_kind: Option<PromptKind>,
    pub prompt_title: String,
    /// (target id, target name, new password) held between the two reset prompts.
    pending_reset: Option<(i64, String, String)>,
    pub channel_filter: String,
    pub user_filter: String,
    pub error: Option<String>,
    pub status: String,
    pub mode: AppMode,
    pub screen: Screen,
    pub focus: FocusPane,
    pub login_username: String,
    pub login_password: String,
    pub login_field: u8,
    pub pending_connect: bool,
    /// A copy of the API client (with the old token) whose sign-in the main
    /// loop still has to end on the server after a local logout.
    pub pending_server_logout: Option<ApiClient>,
    pub server_input: String,
    pub login_request_id: u64,
    /// Lines the conversation is moved back from its newest one.
    pub msg_scroll: usize,
    /// Width and height the conversation was last drawn in: what a page is.
    pub stream_size: std::cell::Cell<(usize, usize)>,
    pub show_help: bool,
    /// Rows scrolled in a help page taller than the terminal.
    pub help_scroll: usize,
    pub logs: VecDeque<String>,
    pub bg_tx: mpsc::Sender<BgMsg>,
    pub bg_rx: mpsc::Receiver<BgMsg>,
    last_poll_ms: u64,
    /// What was asked about each room and what is still on its way.
    loading: HashMap<String, room::Loading>,
    /// The live feed says it is up, but a question brought something it had not told us.
    live_is_deaf: bool,
    /// The live feed was up before in this sign-in, so the next connection is a new one.
    live_was_up: bool,
    questions: u64,
    /// UI needs a redraw (keys, bg results, timers).
    pub dirty: bool,
    /// Socket.IO live feed handle + health.
    pub live: crate::live::LiveClient,
    /// Unread counters per channel id, cleared on selection.
    pub unread: HashMap<String, u32>,
    /// Typing indicator state (fresh < TYPING_TTL_MS).
    pub typing_channel: Option<String>,
    pub typing_user: Option<String>,
    pub typing_at_ms: u64,
    /// Lore screen: repo state per lore channel (numeric channel id).
    pub lore_repos: HashMap<i64, Option<crate::api::LoreRepoInfo>>,
    pub lore_files: HashMap<i64, Vec<crate::api::LoreFile>>,
    pub lore_selected: usize,
    pub lore_file_cursor: usize,
    pub lore_preview: Option<LorePreview>,
    /// Privacy facts for the active channel (retention label, E2EE flag).
    pub channel_privacy: Option<crate::api::ChannelPrivacy>,
    /// Server-wide privacy contract for the Server screen.
    pub privacy_summary: Option<crate::api::PrivacySummary>,
    /// The privacy summary endpoint was missing/errored (older server).
    pub privacy_summary_unavailable: bool,
    /// Set by `:q`/`:quit`; the run loop exits when it sees this.
    pub should_quit: bool,
    /// Last outbound typing emit (throttle window).
    last_typing_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: i64,
    pub username: String,
    pub handle: Option<String>,
    pub highest_role: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Channel {
    pub id: String,
    pub name: String,
    pub channel_type: String,
    pub kind: ChannelKind,
    pub description: Option<String>,
    /// Sidebar order (server-managed).
    pub position: i32,
    /// Parent category channel id, when filed under one.
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Message {
    pub id: String,
    pub channel_id: String,
    pub sender_id: i64,
    pub sender_name: String,
    pub text: String,
    pub timestamp: i64,
    pub message_type: String,
    /// Server said this body is an E2EE ciphertext envelope (or it carries
    /// the `wabi-e2ee-v1:` prefix). Rendered as an opaque placeholder.
    pub encrypted: bool,
    /// Optimistic row whose send failed — never shown as published.
    pub failed: bool,
    /// File attachment names from the message's `files` array.
    pub file_names: Vec<String>,
}

impl Message {
    /// What the UI shows for this message's body. Pure and total: ciphertext
    /// is never echoed raw, uploads/attachments become `[file: …]` markers,
    /// failed sends keep a visible `[not sent]` tag.
    pub fn display_text(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        if self.failed {
            parts.push("[not sent]".into());
        }
        if self.encrypted || crate::api::is_ciphertext(&self.text) {
            parts.push(
                "[encrypted message — readable in clients holding the room key]".into(),
            );
            return parts.join(" ");
        }
        if self.text.starts_with("/uploads/") {
            let filename = std::path::Path::new(&self.text)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&self.text);
            parts.push(format!("[file: {filename}]"));
        } else if !self.text.is_empty() {
            parts.push(self.text.clone());
        }
        for name in &self.file_names {
            parts.push(format!("[file: {name}]"));
        }
        parts.join(" ")
    }
}

#[derive(Debug, Clone)]
pub struct RegisteredUser {
    pub user_id: i64,
    pub username: String,
    pub profile_picture: Option<String>,
    pub color: String,
}

#[derive(Debug, Clone, Default)]
pub struct ServerStats {
    pub total_users: u64,
    pub online_users: u64,
    pub banned_users: u64,
    pub muted_users: u64,
    pub total_channels: u64,
    pub total_roles: u64,
    pub total_emojis: u64,
    pub total_messages: u64,
    pub open_reports: u64,
    /// Extended counters from the server's `extra` object.
    /// (registered/bot/active users, 24h-seen, channels-by-kind)
    pub registered_users: Option<u64>,
    pub bot_users: Option<u64>,
    pub active_users: Option<u64>,
    pub users_seen_24h: Option<u64>,
    pub channels_by_kind: Vec<(String, u64)>,
}

impl App {
    pub async fn new() -> Result<Self> {
        let mut config = if Config::config_path().exists() {
            Config::load()?
        } else {
            Config::default()
        };
        // load() already applies env when from file; default path needs it too.
        config.apply_env_overrides();
        config.clamp();
        let mut api = ApiClient::new(&config.server_url);
        if let Some(token) = config.token.clone() {
            api.set_token(token);
        }
        api.set_device_proof(config.device_proof.clone());
        // Only show a "logged in" user when a token actually exists — a
        // remembered username without a token used to render a fake `● user`
        // header while every authenticated call failed.
        let remembered_user = config.token.as_ref().and_then(|_| {
            config.username.as_ref().map(|username| User {
                id: 0,
                username: username.clone(),
                handle: None,
                highest_role: None,
            })
        });
        let (bg_tx, bg_rx) = mpsc::channel(128);

        let first_run = !Config::config_path().exists() || config.server_url.is_empty();
        let mode = if first_run {
            AppMode::ServerSetup
        } else {
            AppMode::Normal
        };

        let mut app = Self {
            config,
            api,
            user: remembered_user,
            channels: Vec::new(),
            messages: HashMap::new(),
            users: Vec::new(),
            stats: None,
            health_blob: String::new(),
            active_channel: None,
            selected_user: 0,
            input: String::new(),
            command: String::new(),
            prompt: String::new(),
            prompt_kind: None,
            prompt_title: String::new(),
            pending_reset: None,
            channel_filter: String::new(),
            user_filter: String::new(),
            error: None,
            status: if mode == AppMode::ServerSetup {
                "Enter your Wabi server URL to get started.".into()
            } else {
                "Connecting…".into()
            },
            mode,
            screen: Screen::Chat,
            focus: FocusPane::Left,
            login_username: String::new(),
            login_password: String::new(),
            login_field: 0,
            pending_connect: false,
            pending_server_logout: None,
            server_input: String::new(),
            login_request_id: 0,
            msg_scroll: 0,
            stream_size: std::cell::Cell::new((0, 0)),
            show_help: false,
            help_scroll: 0,
            logs: VecDeque::with_capacity(LOG_CAP),
            bg_tx,
            bg_rx,
            last_poll_ms: 0,
            loading: HashMap::new(),
            live_is_deaf: false,
            live_was_up: false,
            questions: 0,
            dirty: true,
            live: crate::live::LiveClient::new(),
            unread: HashMap::new(),
            typing_channel: None,
            typing_user: None,
            typing_at_ms: 0,
            lore_repos: HashMap::new(),
            lore_files: HashMap::new(),
            lore_selected: 0,
            lore_file_cursor: 0,
            lore_preview: None,
            channel_privacy: None,
            privacy_summary: None,
            privacy_summary_unavailable: false,
            should_quit: false,
            last_typing_ms: 0,
        };

        if app.mode != AppMode::ServerSetup {
            match app.api.health().await {
                Ok(blob) => {
                    app.health_blob = blob;
                    app.status = "Connected".into();
                    app.log("health ok");
                    app.spawn_load_channels();
                    if app.config.token.is_some() {
                        app.spawn_who_am_i();
                        app.spawn_load_users();
                        app.spawn_admin_stats();
                    }
                }
                Err(e) => {
                    app.status = format!("Offline: {e}");
                    app.log(format!("health fail: {e}"));
                }
            }
        }

        Ok(app)
    }

    pub fn log(&mut self, line: impl Into<String>) {
        let ts = chrono::Local::now().format("%H:%M:%S");
        self.logs.push_back(format!("[{ts}] {}", line.into()));
        while self.logs.len() > LOG_CAP {
            self.logs.pop_front();
        }
        self.dirty = true;
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    pub fn filtered_channels(&self) -> Vec<&Channel> {
        channel_rows(&self.channels, &self.channel_filter)
            .into_iter()
            .filter_map(|row| match row {
                ChannelRow::Channel(c) => Some(c),
                ChannelRow::Header(_) => None,
            })
            .collect()
    }

    /// Display rows for the channel sidebar: `Direct` pinned on top, then
    /// category headers (position order) each followed by their children,
    /// then unfiled channels. Headers are not selectable.
    pub fn channel_rows(&self) -> Vec<ChannelRow<'_>> {
        channel_rows(&self.channels, &self.channel_filter)
    }

    pub fn filtered_users(&self) -> Vec<&RegisteredUser> {
        let q = self.user_filter.to_lowercase();
        self.users
            .iter()
            .filter(|u| q.is_empty() || u.username.to_lowercase().contains(&q))
            .collect()
    }

    pub fn is_adminish(&self) -> bool {
        matches!(
            self.user
                .as_ref()
                .and_then(|u| u.highest_role.as_deref())
                .map(|r| r.to_lowercase())
                .as_deref(),
            Some("owner" | "admin")
        )
    }

    /// Failure changes nothing: the name stays, the role stays unknown.
    fn spawn_who_am_i(&self) {
        let Some(token) = self.config.token.clone() else {
            return;
        };
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            if let Ok(me) = api.who_am_i().await {
                let _ = tx.send(BgMsg::WhoAmI { token, me }).await;
            }
        });
    }

    pub fn spawn_load_channels(&self) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.get_channels().await {
                Ok(ch) => {
                    let _ = tx.send(BgMsg::Channels(ch)).await;
                }
                Err(e) => {
                    let _ = tx.send(BgMsg::Error(format!("Channels: {e}"))).await;
                }
            }
        });
    }

    /// The whole room, for whoever opens it or wants to be sure.
    pub fn spawn_load_messages(&mut self, channel_id: &str) {
        self.ask_for_messages(channel_id, true, false, false);
    }

    /// The arguments are those of [`room::Loading::ask`].
    fn ask_for_messages(&mut self, channel_id: &str, whole: bool, fresh: bool, testing_live: bool) {
        if self.config.token.is_none() {
            return;
        }
        let loading = self.loading.entry(channel_id.to_string()).or_default();
        let number = self.questions + 1;
        let Some(after) = loading.ask(number, whole, fresh, testing_live) else { return };
        self.questions = number;
        self.last_poll_ms = unix_ms();
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        let ch_id = channel_id.to_string();
        tokio::spawn(async move {
            let new = match &after {
                Some(id) => api.get_messages_after(&ch_id, MSG_LIMIT, id).await,
                None => Ok(NewerMessages::LoadTheRoom),
            };
            let answer = match new {
                Ok(NewerMessages::These(msgs)) => Ok((false, msgs)),
                Ok(NewerMessages::WholeRoom(msgs)) => Ok((true, msgs)),
                Ok(NewerMessages::LoadTheRoom) => api.get_messages(&ch_id, MSG_LIMIT).await.map(|msgs| (true, msgs)),
                Err(e) => Err(e),
            };
            let answer = match answer {
                Ok((whole, came)) => BgMsg::Messages(ch_id, room::Answer { number, whole, came }),
                Err(e) => BgMsg::MessagesFailed(ch_id, number, e.to_string()),
            };
            let _ = tx.send(answer).await;
        });
    }

    fn messages_arrived(&mut self, channel_id: String, answer: room::Answer) {
        let Some(loading) = self.loading.get_mut(&channel_id) else { return };
        let rows = self.messages.entry(channel_id.clone()).or_default();
        let Some(outcome) = loading.answered(rows, answer, self.live.is_connected(), unix_ms()) else { return };
        self.live_is_deaf |= outcome.live_is_deaf;
        if let Some(whole) = outcome.ask_again {
            self.ask_for_messages(&channel_id, whole, false, false);
        }
    }

    /// Something happened in a room: on the screen now, and again on an answer that may be older.
    fn change_room(&mut self, channel_id: &str, change: Change) {
        if let Some(loading) = self.loading.get_mut(channel_id) {
            loading.note(&change);
        }
        if let Some(rows) = self.messages.get_mut(channel_id) {
            room::apply(rows, &change);
        }
    }

    /// Asks about the open room when it is time.
    fn check_open_room(&mut self) {
        let Some(ch_id) = self.active_channel.clone() else { return };
        let live = self.live.is_connected() && !self.live_is_deaf;
        let check = room::due_check(&CheckClock {
            now: unix_ms(),
            live,
            last_check: self.last_poll_ms,
            whole_at: self.loading.get(&ch_id).map_or(0, |l| l.whole_at),
            failures: self.loading.get(&ch_id).map_or(0, |l| l.failures),
            poll_every: self.config.poll_ms(),
        });
        if check != Check::Nothing {
            self.ask_for_messages(&ch_id, check == Check::WholeRoom, false, live);
        }
    }

    /// Single funnel for changing the active channel: resets scroll/unread,
    /// joins the live room, reloads messages, and pulls the channel's
    /// privacy facts (retention label + E2EE flag).
    fn set_active_channel(&mut self, id: Option<String>) {
        self.active_channel = id;
        self.channel_privacy = None;
        if let Some(ref ch_id) = self.active_channel.clone() {
            self.unread.remove(ch_id);
            self.msg_scroll = 0;
            self.live.join_channel(ch_id);
            self.spawn_load_messages(ch_id);
            if self.config.token.is_some() {
                self.spawn_channel_privacy(ch_id.clone());
            }
        }
    }

    fn spawn_channel_privacy(&self, channel_id: String) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.channel_privacy(&channel_id).await {
                Ok(privacy) => {
                    let _ = tx.send(BgMsg::ChannelPrivacy { channel_id, privacy }).await;
                }
                Err(e) => {
                    // Older server or transient error — no badge, not an error popup.
                    tracing::warn!("channel privacy unavailable: {e}");
                }
            }
        });
    }

    pub fn spawn_privacy_summary(&self) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.privacy_summary().await {
                Ok(s) => {
                    let _ = tx.send(BgMsg::PrivacySummary(Some(s))).await;
                }
                Err(e) => {
                    tracing::warn!("privacy summary unavailable: {e}");
                    let _ = tx.send(BgMsg::PrivacySummary(None)).await;
                }
            }
        });
    }

    pub fn spawn_load_users(&self) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.list_users().await {
                Ok(u) => {
                    let _ = tx.send(BgMsg::Users(u)).await;
                }
                Err(e) => {
                    let _ = tx.send(BgMsg::Error(format!("Users: {e}"))).await;
                }
            }
        });
    }

    pub fn spawn_admin_stats(&self) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.admin_stats().await {
                Ok(s) => {
                    let _ = tx.send(BgMsg::Stats(s)).await;
                }
                Err(e) => {
                    let _ = tx
                        .send(BgMsg::Info(format!("Admin stats unavailable: {e}")))
                        .await;
                }
            }
        });
    }

    pub fn spawn_health(&self) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.health().await {
                Ok(h) => {
                    let _ = tx.send(BgMsg::Health(h)).await;
                }
                Err(e) => {
                    let _ = tx.send(BgMsg::Error(format!("Health: {e}"))).await;
                }
            }
        });
    }

    // -- Lore screen + setup flow --

    /// Lore channels in list order (the channel IS the repo).
    pub fn lore_channels(&self) -> Vec<&Channel> {
        self.channels
            .iter()
            .filter(|c| matches!(c.kind, ChannelKind::Lore))
            .collect()
    }

    /// Numeric channel id of the Lore screen selection.
    pub fn selected_lore_channel_id(&self) -> Option<i64> {
        self.lore_channels()
            .get(self.lore_selected)
            .and_then(|c| ApiClient::parse_channel_id(&c.id))
    }

    /// Refresh repo + file state for every lore channel (or one, if given).
    pub fn spawn_lore_refresh(&self) {
        let ids: Vec<i64> = self
            .lore_channels()
            .iter()
            .filter_map(|c| ApiClient::parse_channel_id(&c.id))
            .collect();
        for id in ids {
            self.spawn_lore_refresh_channel(id);
        }
    }

    fn spawn_lore_refresh_channel(&self, channel_id: i64) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            match api.lore_get_repo(channel_id).await {
                Ok(repo) => {
                    let files = match &repo {
                        Some(_) => api.lore_list_files(channel_id).await.unwrap_or_default(),
                        None => Vec::new(),
                    };
                    let _ = tx
                        .send(BgMsg::LoreRepoLoaded(channel_id, repo, files))
                        .await;
                }
                Err(e) => {
                    let _ = tx
                        .send(BgMsg::Error(format!("Lore repo {channel_id}: {e}")))
                        .await;
                }
            }
        });
    }

    /// `:lore new <name>` — channel + repo in ONE step (GitHub-simple).
    /// The server auto-creates the repo with the channel; if auto-create is
    /// off we create it explicitly so the flow always ends "repo ready".
    fn spawn_lore_new(&self, name: String) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            let ch = match api.create_channel(&name, "lore").await {
                Ok(ch) => ch,
                Err(e) => {
                    let _ = tx.send(BgMsg::Error(format!("lore new: {e}"))).await;
                    return;
                }
            };
            let _ = tx
                .send(BgMsg::Info(format!(
                    "lore: channel '{}' created ({})",
                    ch.name, ch.id
                )))
                .await;
            let Some(cid) = ApiClient::parse_channel_id(&ch.id) else {
                let _ = tx
                    .send(BgMsg::Error(format!("lore: unparseable channel id {}", ch.id)))
                    .await;
                return;
            };
            match api.lore_get_repo(cid).await {
                Ok(Some(repo)) => {
                    let _ = tx
                        .send(BgMsg::ActionOk(format!(
                            "✓ repo ready: {}/{}",
                            repo.lore_server_url, repo.repo_name
                        )))
                        .await;
                }
                Ok(None) => {
                    let slug = crate::api::slugify(&name);
                    let repo_name =
                        if slug.is_empty() { format!("ch-{cid}") } else { slug };
                    match api.lore_create_repo(cid, &repo_name).await {
                        Ok(repo) => {
                            let _ = tx
                                .send(BgMsg::ActionOk(format!(
                                    "✓ repo ready: {}/{}",
                                    repo.lore_server_url, repo.repo_name
                                )))
                                .await;
                        }
                        Err(e) => {
                            let _ = tx
                                .send(BgMsg::Error(format!(
                                    "lore: channel created but repo create failed: {e}"
                                )))
                                .await;
                        }
                    }
                }
                Err(e) => {
                    let _ = tx
                        .send(BgMsg::Info(format!(
                            "lore: could not confirm repo (addon off?): {e}"
                        )))
                        .await;
                }
            }
            let _ = tx.send(BgMsg::LoreCreated(ch)).await;
        });
    }

    /// `:lore push <dir>` — the device-link flow: stage every file under
    /// `dir` (bounded concurrency, no per-file commits), then seal the whole
    /// batch with ONE snapshot commit.
    fn spawn_lore_push(&mut self, channel: &Channel, dir: String) {
        let channel_id = match ApiClient::parse_channel_id(&channel.id) {
            Some(id) => id,
            None => {
                self.set_error(format!("lore push: bad channel id {}", channel.id));
                return;
            }
        };
        let dir = std::path::PathBuf::from(dir);
        if !dir.is_dir() {
            self.set_error(format!("lore push: not a directory: {}", dir.display()));
            return;
        }
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        let channel_name = channel.name.clone();
        tokio::spawn(async move {
            // Auto-create may be off — make sure the channel has its repo.
            if matches!(api.lore_get_repo(channel_id).await, Ok(None)) {
                let slug = crate::api::slugify(&channel_name);
                let repo_name =
                    if slug.is_empty() { format!("ch-{channel_id}") } else { slug };
                if let Err(e) = api.lore_create_repo(channel_id, &repo_name).await {
                    let _ = tx.send(BgMsg::Error(format!("lore push: {e}"))).await;
                    return;
                }
            }
            let files = match collect_push_files(&dir) {
                Ok(f) if f.is_empty() => {
                    let _ = tx
                        .send(BgMsg::Info(format!(
                            "lore push: nothing to push from {} (all skipped?)",
                            dir.display()
                        )))
                        .await;
                    return;
                }
                Ok(f) => f,
                Err(e) => {
                    let _ = tx
                        .send(BgMsg::Error(format!("lore push: walk failed: {e}")))
                        .await;
                    return;
                }
            };
            let total = files.len();
            let _ = tx
                .send(BgMsg::Info(format!(
                    "lore push: staging {total} files from {}…",
                    dir.display()
                )))
                .await;

            let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(4));
            let mut set: tokio::task::JoinSet<anyhow::Result<String>> =
                tokio::task::JoinSet::new();
            for (abs, rel) in files {
                let api = api.clone();
                let permit = sem.clone().acquire_owned().await.unwrap();
                set.spawn(async move {
                    let _permit = permit;
                    let bytes = tokio::fs::read(&abs).await?;
                    api.lore_stage(channel_id, &rel, bytes).await?;
                    Ok(rel)
                });
            }
            let mut staged = 0usize;
            let mut failed = 0usize;
            while let Some(res) = set.join_next().await {
                match res {
                    Ok(Ok(_)) => {
                        staged += 1;
                        if staged % 100 == 0 {
                            let _ = tx
                                .send(BgMsg::Info(format!(
                                    "lore push: {staged}/{total} staged"
                                )))
                                .await;
                        }
                    }
                    Ok(Err(e)) => {
                        failed += 1;
                        let _ = tx.send(BgMsg::Info(format!("lore push: {e}"))).await;
                    }
                    Err(e) => {
                        failed += 1;
                        let _ = tx.send(BgMsg::Info(format!("lore push: join: {e}"))).await;
                    }
                }
            }
            if staged == 0 {
                let _ = tx
                    .send(BgMsg::Error(
                        "lore push: every file failed — nothing staged".into(),
                    ))
                    .await;
                return;
            }
            let message =
                format!("Initial import from {} ({staged} files)", dir.display());
            match api.lore_snapshot(channel_id, &message).await {
                Ok(rev) => {
                    let short = if rev.len() > 12 { rev[..12].to_string() } else { rev };
                    let _ = tx
                        .send(BgMsg::ActionOk(format!(
                            "✓ lore push: {staged} files, 1 commit ({short}){}",
                            if failed > 0 {
                                format!(" — {failed} failed (see logs)")
                            } else {
                                String::new()
                            }
                        )))
                        .await;
                    let _ = tx.send(BgMsg::LoreChanged(channel_id)).await;
                }
                Err(e) => {
                    let _ = tx
                        .send(BgMsg::Error(format!(
                            "lore push: staged {staged} files but snapshot failed: {e}"
                        )))
                        .await;
                }
            }
        });
    }

    /// `:lore import <path|url> [name]` — server-side git import into a
    /// fresh channel (single "Initial import from …" commit).
    fn spawn_lore_import(&self, upstream: String, name: Option<String>) {
        let api = self.api.clone();
        let tx = self.bg_tx.clone();
        tokio::spawn(async move {
            let name = name.unwrap_or_else(|| {
                std::path::Path::new(&upstream)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("imported")
                    .to_string()
            });
            let ch = match api.create_channel(&name, "lore").await {
                Ok(ch) => ch,
                Err(e) => {
                    let _ = tx.send(BgMsg::Error(format!("lore import: {e}"))).await;
                    return;
                }
            };
            let Some(cid) = ApiClient::parse_channel_id(&ch.id) else {
                let _ = tx
                    .send(BgMsg::Error(format!("lore: unparseable channel id {}", ch.id)))
                    .await;
                return;
            };
            match api.lore_import(cid, &name, &upstream).await {
                Ok(repo) => {
                    let _ = tx
                        .send(BgMsg::ActionOk(format!(
                            "✓ imported {upstream} → {}/{}",
                            repo.lore_server_url, repo.repo_name
                        )))
                        .await;
                }
                Err(e) => {
                    let _ = tx.send(BgMsg::Error(format!("lore import: {e}"))).await;
                }
            }
            let _ = tx.send(BgMsg::LoreCreated(ch)).await;
        });
    }

    /// `:lore` subcommand dispatch — `new`, `push`, `import`, `health`, bare.
    fn run_lore_command(&mut self, args: &[&str]) {
        if self.config.token.is_none() {
            self.set_error("Sign in first: press l.".into());
            return;
        }
        let sub = args.first().copied().unwrap_or("list");
        match sub {
            "list" => {
                self.screen = Screen::Lore;
                self.spawn_load_channels();
                self.spawn_lore_refresh();
            }
            "new" => {
                let name = args[1..].join(" ").trim().to_string();
                if name.is_empty() {
                    self.set_error("usage: :lore new <name>".into());
                    return;
                }
                if !self.is_adminish() {
                    self.set_error("lore new needs admin/owner (channel creation)".into());
                    return;
                }
                self.status = format!("creating lore channel '{name}'…");
                self.spawn_lore_new(name);
            }
            "push" => {
                let Some(dir) = args.get(1).map(|s| s.to_string()) else {
                    self.set_error("usage: :lore push <dir>".into());
                    return;
                };
                // Target: the active lore channel if we're on one, else the
                // Lore screen selection, else the first lore channel.
                let target = self
                    .channels
                    .iter()
                    .find(|c| {
                        Some(&c.id) == self.active_channel.as_ref()
                            && matches!(c.kind, ChannelKind::Lore)
                    })
                    .or_else(|| self.lore_channels().get(self.lore_selected).copied())
                    .or_else(|| self.lore_channels().first().copied())
                    .cloned();
                match target {
                    Some(ch) => {
                        self.status = format!("lore push {dir} → {}…", ch.name);
                        self.spawn_lore_push(&ch, dir);
                    }
                    None => self.set_error(
                        "no lore channel — create one first with :lore new <name>".into(),
                    ),
                }
            }
            "import" => {
                let Some(upstream) = args.get(1).map(|s| s.to_string()) else {
                    self.set_error("usage: :lore import <git-url-or-path> [name]".into());
                    return;
                };
                if !self.is_adminish() {
                    self.set_error("lore import needs admin/owner (channel creation)".into());
                    return;
                }
                let name = args.get(2).map(|s| s.to_string());
                self.status = format!("importing {upstream}…");
                self.spawn_lore_import(upstream, name);
            }
            "health" => {
                let api = self.api.clone();
                let tx = self.bg_tx.clone();
                tokio::spawn(async move {
                    match api.lore_health().await {
                        Ok(v) => {
                            let _ = tx.send(BgMsg::Info(format!("lore health: {v}"))).await;
                        }
                        Err(e) => {
                            let _ = tx.send(BgMsg::Error(format!("lore health: {e}"))).await;
                        }
                    }
                });
            }
            other => self.set_error(format!(
                "unknown :lore {other} — try :lore new <name> · :lore push <dir> · :lore import <git> · :lore health"
            )),
        }
    }

    pub fn poll_bg(&mut self) {
        if self.screen == Screen::Chat {
            self.check_open_room();
        }

        while let Ok(msg) = self.bg_rx.try_recv() {
            self.dirty = true;
            match msg {
                BgMsg::Channels(channels) => {
                    self.channels = channels;
                    self.status = if self.channels.is_empty() {
                        "Connected — no channels".into()
                    } else {
                        format!("{} channels", self.channels.len())
                    };
                    self.log(format!("loaded {} channels", self.channels.len()));
                    if self.active_channel.is_none() {
                        // The first row a person could pick: never a category heading.
                        let first = self.filtered_channels().first().map(|c| c.id.clone());
                        self.set_active_channel(first);
                    }
                    // First live connect once we have a room to join.
                    if self.config.token.is_some()
                        && !self.live.is_connected()
                        && self.active_channel.is_some()
                    {
                        self.spawn_live_connect();
                    }
                }
                BgMsg::Messages(ch_id, answer) => self.messages_arrived(ch_id, answer),
                BgMsg::MessagesFailed(ch_id, number, error) => {
                    if !self.loading.get_mut(&ch_id).is_some_and(|l| l.failed(number)) {
                        continue;
                    }
                    self.log(format!("err: messages: {error}"));
                    self.set_error(format!("Messages: {error}"));
                }
                BgMsg::Users(users) => {
                    self.log(format!("loaded {} users", users.len()));
                    self.users = users;
                    if self.selected_user >= self.users.len() {
                        self.selected_user = self.users.len().saturating_sub(1);
                    }
                }
                BgMsg::Stats(stats) => {
                    self.log("admin stats refreshed");
                    self.stats = Some(stats);
                }
                BgMsg::LoreCreated(ch) => {
                    let id = ch.id.clone();
                    if !self.channels.iter().any(|c| c.id == id) {
                        self.channels.push(ch);
                    }
                    if let Some(idx) = self.lore_channels().iter().position(|c| c.id == id) {
                        self.lore_selected = idx;
                    }
                    self.screen = Screen::Lore;
                    if let Some(cid) = ApiClient::parse_channel_id(&id) {
                        self.spawn_lore_refresh_channel(cid);
                    }
                }
                BgMsg::LoreRepoLoaded(cid, repo, files) => {
                    let count = files.len();
                    self.lore_repos.insert(cid, repo);
                    self.lore_files.insert(cid, files);
                    self.lore_file_cursor = 0;
                    self.lore_preview = None;
                    self.log(format!("lore[{cid}]: {count} files"));
                }
                BgMsg::LoreChanged(cid) => {
                    self.spawn_lore_refresh_channel(cid);
                }
                BgMsg::LorePreview(p) => {
                    self.status = format!("preview {} ({} lines)", p.path, p.lines.len());
                    self.lore_preview = Some(p);
                }
                BgMsg::Health(h) => {
                    self.health_blob = h;
                    self.status = "Server is healthy".into();
                    self.log("health refreshed");
                }
                BgMsg::SendOk {
                    channel_id,
                    local_id,
                    sent,
                } => {
                    if self.config.token.is_none() {
                        continue;
                    }
                    // The confirmed message takes the place of the local row. The live feed
                    // may have brought it already; it is never there twice.
                    if let Some(rows) = self.messages.get_mut(&channel_id) {
                        rows.retain(|m| m.id != local_id);
                    }
                    match sent {
                        Some(confirmed) if self.messages.contains_key(&channel_id) => {
                            self.change_room(&channel_id, Change::Sent(confirmed));
                        }
                        // The room was reloaded meanwhile, or the answer has an unexpected shape.
                        _ => self.ask_for_messages(&channel_id, true, true, false),
                    }
                }
                BgMsg::SendFailed {
                    channel_id,
                    local_id,
                    error,
                } => {
                    // Keep the draft visible but never let it look published.
                    if let Some(buffer) = self.messages.get_mut(&channel_id) {
                        if let Some(m) = buffer.iter_mut().find(|m| m.id == local_id) {
                            m.failed = true;
                        }
                    }
                    self.log(format!("err: {error}"));
                    self.set_error(error);
                }
                BgMsg::ChannelPrivacy { channel_id, privacy } => {
                    if self.active_channel.as_deref() == Some(channel_id.as_str()) {
                        self.channel_privacy = privacy;
                    }
                }
                BgMsg::PrivacySummary(summary) => {
                    match summary {
                        Some(s) => {
                            self.privacy_summary = Some(s);
                            self.privacy_summary_unavailable = false;
                        }
                        None => self.privacy_summary_unavailable = true,
                    }
                    self.log(if self.privacy_summary_unavailable {
                        "privacy contract unavailable".to_string()
                    } else {
                        "privacy contract refreshed".to_string()
                    });
                }
                BgMsg::LoginOk {
                    request_id,
                    token,
                    user_id,
                    username,
                    highest_role,
                    device_proof,
                    staff_reset_at_ms,
                } => {
                    if self.mode != AppMode::LoginLoading || request_id != self.login_request_id {
                        continue;
                    }
                    self.config.token = Some(token.clone());
                    self.config.username = Some(username.clone());
                    if device_proof.is_some() {
                        self.config.device_proof = device_proof.clone();
                        self.api.set_device_proof(device_proof);
                    }
                    let _ = self.config.save();
                    self.api.set_token(token);
                    self.user = Some(User {
                        id: user_id,
                        username: username.clone(),
                        handle: None,
                        highest_role: highest_role.clone(),
                    });
                    self.status = format!("Logged in as {username}");
                    self.log(format!(
                        "login ok as {username} role={}",
                        highest_role.as_deref().unwrap_or("?")
                    ));
                    self.mode = AppMode::Normal;
                    // On the notice line: the status line is replaced at once
                    // by the live connection's own message.
                    if let Some(notice) = staff_reset_at_ms.and_then(staff_reset_notice) {
                        self.log(notice.clone());
                        self.set_error(notice);
                    }
                    self.spawn_load_channels();
                    self.spawn_load_users();
                    self.spawn_admin_stats();
                    self.spawn_live_connect();
                }
                BgMsg::LoginErr {
                    request_id,
                    message,
                } => {
                    if self.mode == AppMode::LoginLoading && request_id == self.login_request_id {
                        self.mode = AppMode::Login;
                        self.status = "Not logged in".into();
                        self.log(format!("login fail: {message}"));
                        self.set_error(message);
                    }
                }
                BgMsg::WhoAmI { token, me } => {
                    let current = self.config.token.as_ref() == Some(&token);
                    if let (Some(user), true) = (&mut self.user, current) {
                        user.id = me.user_id;
                        user.username = me.username;
                        if me.is_owner {
                            user.highest_role = Some("owner".into());
                        }
                    }
                }
                BgMsg::ActionOk(m) => {
                    self.log(m.clone());
                    self.status = m;
                }
                BgMsg::Error(e) => {
                    self.log(format!("err: {e}"));
                    self.set_error(e);
                }
                BgMsg::Info(m) => {
                    self.log(m.clone());
                    self.status = m;
                }
                BgMsg::LiveConnected => {
                    self.status = "Connected".into();
                    self.log("live feed connected");
                    if let Some(ref ch) = self.active_channel {
                        self.live.join_channel(ch);
                    }
                    self.live_is_deaf = false;
                    let again = std::mem::replace(&mut self.live_was_up, true);
                    if again {
                        // Nobody told us which of these are gone by now.
                        for rows in self.messages.values_mut() {
                            rows.retain(|m| !room::is_never_stored(m));
                        }
                    }
                    // Whatever happened between the last look and this moment: after a gap also
                    // deletions and edits, so the whole room.
                    if let Some(ch) = self.active_channel.clone() {
                        self.ask_for_messages(&ch, again, true, false);
                    }
                }
                BgMsg::LiveDisconnected(reason) => {
                    // Poll loop re-engages automatically via live_ok guard.
                    self.status = "Live updates are down".into();
                    self.log(format!("live disconnected: {reason}"));
                }
                BgMsg::LiveAuthFailed(reason) => {
                    // Server rejected the JWT at handshake. Drop the dead
                    // token and require a fresh login instead of flapping.
                    self.log(format!("live auth failed: {reason} — re-login required"));
                    self.config.token = None;
                    let _ = self.config.save();
                    self.api.clear_token();
                    self.user = None;
                    // The next one to sign in here may be somebody else.
                    self.messages.clear();
                    self.loading.clear();
                    self.unread.clear();
                    self.live_was_up = false;
                    self.mode = AppMode::Login;
                    self.login_field = 0;
                    self.status = "Session expired — press Enter to log in".into();
                }
                BgMsg::LiveChange { channel_id, change } => {
                    self.live_is_deaf = false;
                    if matches!(change, Change::Cleared) {
                        self.unread.remove(&channel_id);
                    }
                    self.change_room(&channel_id, change);
                }
                BgMsg::LiveMessage {
                    channel_id,
                    message,
                } => {
                    // Events still in flight from a socket closed at logout.
                    if self.config.token.is_none() {
                        continue;
                    }
                    self.live_is_deaf = false;
                    // Kept for rooms that are not open too, so that switching shows it.
                    let rows = self.messages.entry(channel_id.clone()).or_default();
                    let known = rows.iter().any(|m| m.id == message.id);
                    if !known && self.active_channel.as_deref() != Some(channel_id.as_str()) {
                        *self.unread.entry(channel_id.clone()).or_insert(0) += 1;
                    }
                    self.change_room(&channel_id, Change::Came(message));
                }
                BgMsg::LiveTyping {
                    channel_id,
                    username,
                } => {
                    if self.config.token.is_none() {
                        continue;
                    }
                    self.live_is_deaf = false;
                    self.typing_channel = Some(channel_id);
                    self.typing_user = Some(username);
                    self.typing_at_ms = unix_ms();
                }
            }
        }
    }

    /// Spawn the socket.io connect task after a successful login (or with a
    /// remembered token at startup).
    pub fn spawn_live_connect(&self) {
        let Some(token) = self.config.token.clone() else {
            return;
        };
        let Some(username) = self.config.username.clone() else {
            return;
        };
        let channel = self.active_channel.clone().unwrap_or_default();
        if channel.is_empty() {
            return; // retried when channels load / LiveConnected fires join
        }
        // rust_engineio's secure transport builds its own tokio runtime and
        // block_on's inside — calling connect() on a tokio worker thread
        // panics with "Cannot start a runtime from within a runtime".
        // Run it on a plain OS thread instead; results arrive via bg_tx.
        let live = self.live.clone();
        let server = self.config.server_url.clone();
        let bg_tx = self.bg_tx.clone();
        std::thread::spawn(move || {
            if let Err(e) = live.connect(&server, &token, &username, &channel, bg_tx) {
                tracing::warn!("live connect failed: {e}");
            }
        });
    }

    pub fn set_error(&mut self, error: String) {
        let error = plain_error(&error);
        self.error = Some(error);
        self.dirty = true;
    }

    pub fn clear_error(&mut self) {
        self.error = None;
        self.dirty = true;
    }

    /// Tell the server to end a sign-in left locally (logout or server
    /// switch). logout() gives up after 5 seconds; the local part already
    /// happened either way.
    pub async fn finish_pending_server_logout(&mut self) {
        if let Some(api) = self.pending_server_logout.take() {
            match api.logout().await {
                Ok(()) => self.log("server sign-out done"),
                Err(e) => self.log(format!("server sign-out failed: {e}")),
            }
            self.mark_dirty();
        }
    }

    pub async fn do_connect(&mut self) -> Result<()> {
        self.pending_connect = false;
        match self.api.health().await {
            Ok(h) => {
                self.health_blob = h;
                self.status = format!(
                    "Connected to {} — press l to log in",
                    self.config.server_url
                );
                self.log("connected");
                self.mode = AppMode::Login;
                self.login_username.clear();
                self.login_password.clear();
                self.login_field = 0;
            }
            Err(e) => {
                self.set_error(format!("Could not reach {}: {e}", self.config.server_url));
                self.mode = AppMode::ServerSetup;
            }
        }
        Ok(())
    }

    pub fn handle_key(&mut self, key: KeyCode) -> Result<bool> {
        self.dirty = true;
        if self.error.is_some() && matches!(key, KeyCode::Esc) {
            self.clear_error();
            return Ok(true);
        }
        if self.show_help || self.mode == AppMode::Help {
            let end = crossterm::terminal::size().map_or(0, |(w, h)| crate::ui::help_end(w, h));
            match key {
                KeyCode::Char('j') | KeyCode::Down => self.help_scroll = (self.help_scroll + 1).min(end),
                KeyCode::Char('k') | KeyCode::Up => self.help_scroll = self.help_scroll.min(end).saturating_sub(1),
                KeyCode::PageDown | KeyCode::Char(' ') => self.help_scroll = (self.help_scroll + 10).min(end),
                KeyCode::PageUp => self.help_scroll = self.help_scroll.min(end).saturating_sub(10),
                _ => {}
            }
            if matches!(key, KeyCode::Esc | KeyCode::Char('?') | KeyCode::Char('q')) {
                self.show_help = false;
                self.help_scroll = 0;
                if self.mode == AppMode::Help {
                    self.mode = AppMode::Normal;
                }
            }
            return Ok(true);
        }

        match self.mode {
            AppMode::Normal => self.handle_normal_key(key),
            AppMode::Input => self.handle_input_key(key),
            AppMode::Login | AppMode::LoginLoading => self.handle_login_key(key),
            AppMode::ServerSetup => self.handle_server_setup_key(key),
            AppMode::Command => self.handle_command_key(key),
            AppMode::Prompt => self.handle_prompt_key(key),
            AppMode::Help => Ok(true),
        }
    }

    fn handle_normal_key(&mut self, key: KeyCode) -> Result<bool> {
        // Global screen / focus keys
        match key {
            KeyCode::Char('q') => return Ok(false),
            KeyCode::Char('?') => {
                self.show_help = true;
                return Ok(true);
            }
            KeyCode::Char(':') => {
                self.mode = AppMode::Command;
                self.command.clear();
                return Ok(true);
            }
            KeyCode::Tab => {
                self.screen = self.screen.next();
                self.on_screen_enter();
                return Ok(true);
            }
            KeyCode::BackTab => {
                self.screen = self.screen.prev();
                self.on_screen_enter();
                return Ok(true);
            }
            KeyCode::Char('1') => {
                self.screen = Screen::Chat;
                self.on_screen_enter();
                return Ok(true);
            }
            KeyCode::Char('2') => {
                self.screen = Screen::Users;
                self.on_screen_enter();
                return Ok(true);
            }
            KeyCode::Char('3') => {
                self.screen = Screen::Server;
                self.on_screen_enter();
                return Ok(true);
            }
            KeyCode::Char('4') => {
                self.screen = Screen::Logs;
                return Ok(true);
            }
            KeyCode::Char('5') => {
                self.screen = Screen::Lore;
                self.on_screen_enter();
                return Ok(true);
            }
            // Signed in on Lore, `l` is the pane key it says it is.
            KeyCode::Char('l') | KeyCode::Char('L')
                if self.screen != Screen::Lore || self.user.is_none() =>
            {
                self.mode = AppMode::Login;
                self.login_username = self.config.username.clone().unwrap_or_default();
                self.login_password.clear();
                self.login_field = if self.login_username.is_empty() { 0 } else { 1 };
                self.clear_error();
                return Ok(true);
            }
            KeyCode::Char('r') | KeyCode::F(5) => {
                self.refresh_current();
                return Ok(true);
            }
            KeyCode::Esc => {
                self.lore_preview = None;
                self.clear_error();
                return Ok(true);
            }
            _ => {}
        }

        match self.screen {
            Screen::Chat => self.handle_chat_keys(key),
            Screen::Users => self.handle_users_keys(key),
            Screen::Server => self.handle_server_keys(key),
            Screen::Logs => Ok(true),
            Screen::Lore => self.handle_lore_keys(key),
        }
    }

    fn on_screen_enter(&mut self) {
        match self.screen {
            Screen::Users => {
                if self.users.is_empty() {
                    self.spawn_load_users();
                }
            }
            Screen::Server => {
                self.spawn_health();
                self.spawn_admin_stats();
                self.spawn_privacy_summary();
            }
            Screen::Chat => {
                if self.channels.is_empty() {
                    self.spawn_load_channels();
                }
            }
            Screen::Lore => {
                if self.channels.is_empty() {
                    self.spawn_load_channels();
                }
                self.spawn_lore_refresh();
            }
            Screen::Logs => {}
        }
    }

    fn refresh_current(&mut self) {
        self.status = "Refreshing…".into();
        match self.screen {
            Screen::Chat => {
                self.spawn_load_channels();
                if let Some(id) = self.active_channel.clone() {
                    self.spawn_load_messages(&id);
                }
            }
            Screen::Users => self.spawn_load_users(),
            Screen::Server => {
                self.spawn_health();
                self.spawn_admin_stats();
                self.spawn_privacy_summary();
            }
            Screen::Lore => {
                self.spawn_load_channels();
                self.spawn_lore_refresh();
            }
            Screen::Logs => {}
        }
    }

    fn handle_chat_keys(&mut self, key: KeyCode) -> Result<bool> {
        match key {
            KeyCode::Char('i') | KeyCode::Char('I') => self.start_writing(),
            KeyCode::Char('/') => {
                self.mode = AppMode::Command;
                self.command = "filter ".into();
            }
            KeyCode::Char('h') | KeyCode::Left => {
                self.focus = match self.focus {
                    FocusPane::Right => FocusPane::Center,
                    _ => FocusPane::Left,
                };
            }
            KeyCode::Right => {
                self.focus = match self.focus {
                    FocusPane::Left => FocusPane::Center,
                    _ => FocusPane::Right,
                };
            }
            KeyCode::Char(' ') => {
                self.focus = match self.focus {
                    FocusPane::Left => FocusPane::Center,
                    FocusPane::Center => FocusPane::Right,
                    FocusPane::Right => FocusPane::Left,
                };
            }
            KeyCode::Char('j') | KeyCode::Down => self.nav_channels(1),
            KeyCode::Char('k') | KeyCode::Up => self.nav_channels(-1),
            KeyCode::PageUp => self.scroll_messages(self.page()),
            KeyCode::PageDown => self.scroll_messages(-self.page()),
            KeyCode::End => self.msg_scroll = 0,
            KeyCode::Enter => {
                self.focus = FocusPane::Center;
                if let Some(ref ch_id) = self.active_channel.clone() {
                    self.spawn_load_messages(ch_id);
                }
            }
            _ => {}
        }
        Ok(true)
    }

    fn start_writing(&mut self) {
        self.screen = Screen::Chat;
        self.focus = FocusPane::Center;
        self.mode = AppMode::Input;
    }

    /// A page is what was on screen, less two lines to keep your place by.
    fn page(&self) -> i32 {
        self.stream_size.get().1.saturating_sub(2).max(1) as i32
    }

    /// In lines, so that nothing is skipped and a message taller than the screen can be read from
    /// its start. Positive goes back in time.
    fn scroll_messages(&mut self, by: i32) {
        self.msg_scroll = self
            .msg_scroll
            .saturating_add_signed(by as isize)
            .min(crate::ui::last_scroll(self));
    }

    fn scroll_preview(&mut self, by: i32) {
        if let Some(preview) = &mut self.lore_preview {
            preview.scroll = preview
                .scroll
                .saturating_add_signed(by as isize)
                .min(preview.lines.len().saturating_sub(1));
        }
    }

    /// Clicks and the wheel do what the keys do. Dialogs are keyboard only.
    pub fn handle_mouse(
        &mut self,
        event: crossterm::event::MouseEvent,
        area: ratatui::layout::Rect,
    ) {
        use crate::ui::Hit;
        use crossterm::event::{MouseButton, MouseEventKind};
        let open = matches!(self.mode, AppMode::Normal | AppMode::Input);
        if !open || self.show_help || self.error.is_some() {
            return;
        }
        let wheel = match event.kind {
            MouseEventKind::ScrollUp => 1,
            MouseEventKind::ScrollDown => -1,
            MouseEventKind::Down(MouseButton::Left) => {
                match crate::ui::hit(self, area, event.column, event.row) {
                    Some(Hit::Tab(screen)) => {
                        self.mode = AppMode::Normal;
                        self.screen = screen;
                        self.on_screen_enter();
                    }
                    Some(Hit::Channel(id)) => {
                        self.focus = FocusPane::Center;
                        self.set_active_channel(Some(id));
                    }
                    Some(Hit::User(index)) => self.selected_user = index,
                    Some(Hit::Repo(index)) => self.select_repo(index),
                    Some(Hit::Compose) => self.start_writing(),
                    None => return,
                }
                self.dirty = true;
                return;
            }
            _ => return,
        };
        match self.screen {
            Screen::Chat => self.scroll_messages(wheel * 3),
            Screen::Users => {
                let last = self.filtered_users().len().saturating_sub(1);
                self.selected_user = self.selected_user.saturating_add_signed(-wheel as isize).min(last);
            }
            Screen::Lore => self.scroll_preview(-wheel * 3),
            Screen::Server | Screen::Logs => return,
        }
        self.dirty = true;
    }

    /// Pasted text goes where typed text would, all at once: a line break in it does not send.
    pub fn handle_paste(&mut self, text: &str) {
        let one_line = || text.replace(['\r', '\n'], " ").trim().to_string();
        match self.mode {
            AppMode::Input => self.input.push_str(&text.replace("\r\n", "\n").replace('\r', "\n")),
            AppMode::Command => self.command.push_str(&one_line()),
            AppMode::Prompt => self.prompt.push_str(&one_line()),
            AppMode::ServerSetup => self.server_input.push_str(&one_line()),
            AppMode::Login if self.login_field == 0 => self.login_username.push_str(&one_line()),
            AppMode::Login => self.login_password.push_str(&one_line()),
            AppMode::Normal | AppMode::LoginLoading | AppMode::Help => return,
        }
        self.dirty = true;
    }

    fn nav_channels(&mut self, delta: i32) {
        let list: Vec<String> = self
            .filtered_channels()
            .into_iter()
            .map(|c| c.id.clone())
            .collect();
        if list.is_empty() {
            return;
        }
        let idx = self
            .active_channel
            .as_ref()
            .and_then(|id| list.iter().position(|c| c == id))
            .unwrap_or(0) as i32;
        let next = (idx + delta).clamp(0, list.len() as i32 - 1) as usize;
        let id = list[next].clone();
        self.set_active_channel(Some(id));
    }

    fn handle_users_keys(&mut self, key: KeyCode) -> Result<bool> {
        let n = self.filtered_users().len();
        match key {
            KeyCode::Char('j') | KeyCode::Down => {
                if n > 0 {
                    self.selected_user = (self.selected_user + 1).min(n - 1);
                }
            }
            KeyCode::Char('k') | KeyCode::Up => {
                self.selected_user = self.selected_user.saturating_sub(1);
            }
            KeyCode::Char('/') => {
                self.mode = AppMode::Command;
                self.command = "ufilter ".into();
            }
            KeyCode::Char('p') => {
                if !self.is_adminish() {
                    self.set_error("Admin/owner only".into());
                    return Ok(true);
                }
                let Some((id, who)) = self
                    .filtered_users()
                    .get(self.selected_user)
                    .map(|u| (u.user_id, u.username.clone()))
                else {
                    return Ok(true);
                };
                self.prompt_kind = Some(PromptKind::ResetPassword);
                self.prompt_title = format!("New password for {who}");
                // Fixed now: a list that reloads meanwhile must not change whose it is.
                self.pending_reset = Some((id, who, String::new()));
                self.prompt.clear();
                self.mode = AppMode::Prompt;
            }
            KeyCode::Char('c') => {
                if !self.is_adminish() {
                    self.set_error("Admin/owner only".into());
                    return Ok(true);
                }
                if let Some(u) = self
                    .filtered_users()
                    .get(self.selected_user)
                    .map(|u| (*u).clone())
                {
                    let id = u.user_id;
                    let name = u.username.clone();
                    let api = self.api.clone();
                    let tx = self.bg_tx.clone();
                    tokio::spawn(async move {
                        match api.admin_clear_lockout(id).await {
                            Ok(()) => {
                                let _ = tx
                                    .send(BgMsg::ActionOk(format!("Cleared lockout for {name}")))
                                    .await;
                            }
                            Err(e) => {
                                let _ = tx.send(BgMsg::Error(e.to_string())).await;
                            }
                        }
                    });
                }
            }
            _ => {}
        }
        Ok(true)
    }

    /// Leave the current sign-in on this device: queue the old client (with
    /// its token and server) so the main loop tells that server to end the
    /// sign-in, drop the token, close our own live socket and clear what the
    /// account could see. Works the same when the server cannot be reached.
    /// The caller saves the config.
    fn end_sign_in_locally(&mut self) {
        if self.api.has_token() {
            self.pending_server_logout = Some(self.api.clone());
        }
        self.config.token = None;
        self.api.clear_token();
        self.live.disconnect();
        self.user = None;
        self.stats = None;
        self.messages.clear();
        self.loading.clear();
        self.live_was_up = false;
        self.unread.clear();
        self.users.clear();
        self.typing_channel = None;
        self.typing_user = None;
    }

    fn handle_server_keys(&mut self, key: KeyCode) -> Result<bool> {
        match key {
            KeyCode::Char('s') => {
                self.mode = AppMode::ServerSetup;
                self.server_input = self.config.server_url.clone();
            }
            KeyCode::Char('o') => {
                self.end_sign_in_locally();
                let _ = self.config.save();
                self.status = "Logged out".into();
                self.log("logout");
            }
            _ => {}
        }
        Ok(true)
    }

    fn select_repo(&mut self, index: usize) {
        self.lore_selected = index;
        self.lore_file_cursor = 0;
        self.lore_preview = None;
        if let Some(id) = self.selected_lore_channel_id() {
            if !self.lore_files.contains_key(&id) {
                self.spawn_lore_refresh_channel(id);
            }
        }
    }

    fn handle_lore_keys(&mut self, key: KeyCode) -> Result<bool> {
        let repos = self.lore_channels().len();
        let files = self
            .selected_lore_channel_id()
            .and_then(|id| self.lore_files.get(&id))
            .map(|f| f.len())
            .unwrap_or(0);
        match key {
            KeyCode::Char('h') | KeyCode::Left => self.focus = FocusPane::Left,
            KeyCode::Char('l') | KeyCode::Right => self.focus = FocusPane::Center,
            KeyCode::Char(' ') => {
                self.focus = match self.focus {
                    FocusPane::Left => FocusPane::Center,
                    _ => FocusPane::Left,
                };
            }
            KeyCode::Char('j') | KeyCode::Down => {
                if self.focus == FocusPane::Left {
                    if repos > 0 {
                        self.select_repo((self.lore_selected + 1).min(repos - 1));
                    }
                } else if self.lore_preview.is_some() {
                    self.scroll_preview(1);
                } else if files > 0 {
                    self.lore_file_cursor = (self.lore_file_cursor + 1).min(files - 1);
                }
            }
            KeyCode::Char('k') | KeyCode::Up => {
                if self.focus == FocusPane::Left {
                    self.select_repo(self.lore_selected.saturating_sub(1));
                } else if self.lore_preview.is_some() {
                    self.scroll_preview(-1);
                } else {
                    self.lore_file_cursor = self.lore_file_cursor.saturating_sub(1);
                }
            }
            KeyCode::Char('r') | KeyCode::Enter => {
                self.spawn_lore_refresh();
            }
            KeyCode::PageDown => self.scroll_preview(16),
            KeyCode::PageUp => self.scroll_preview(-16),
            KeyCode::Char('v') => {
                // Preview the selected text file (small files only).
                self.focus = FocusPane::Center;
                let sel = self.selected_lore_channel_id();
                let file = sel
                    .and_then(|id| self.lore_files.get(&id))
                    .and_then(|files| files.get(self.lore_file_cursor))
                    .cloned();
                if let (Some(id), Some(f)) = (sel, file) {
                    if f.size > 64 * 1024 {
                        self.status = "preview: file too large (>64 KiB)".into();
                    } else {
                        let path = f.path.clone();
                        let api = self.api.clone();
                        let tx = self.bg_tx.clone();
                        self.status = format!("loading {path}…");
                        tokio::spawn(async move {
                            match api.lore_download(id, &path).await {
                                Ok(bytes) => {
                                    let text = String::from_utf8_lossy(&bytes);
                                    let lines: Vec<String> =
                                        text.lines().take(400).map(str::to_string).collect();
                                    let _ = tx
                                        .send(BgMsg::LorePreview(LorePreview {
                                            path,
                                            lines,
                                            scroll: 0,
                                        }))
                                        .await;
                                }
                                Err(e) => {
                                    let _ = tx
                                        .send(BgMsg::Info(format!(
                                            "preview {path} failed: {e}"
                                        )))
                                        .await;
                                }
                            }
                        });
                    }
                }
            }
            _ => {}
        }
        Ok(true)
    }

    fn handle_input_key(&mut self, key: KeyCode) -> Result<bool> {
        match key {
            KeyCode::Enter => {
                let text = self.input.trim().to_string();
                if !text.is_empty() {
                    if self.config.token.is_none() {
                        self.set_error("Sign in first: press l.".into());
                        self.input.clear();
                        self.mode = AppMode::Normal;
                        return Ok(true);
                    }
                    if let Some(ch_id) = self.active_channel.clone() {
                        let display_name = self
                            .user
                            .as_ref()
                            .map(|u| u.username.clone())
                            .or_else(|| self.config.username.clone())
                            .unwrap_or_else(|| "me".into());
                        let user_id = self.user.as_ref().map(|u| u.id).unwrap_or(0);
                        let now_ms = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0);
                        let local_id = format!("local-{now_ms}");
                        self.messages
                            .entry(ch_id.clone())
                            .or_default()
                            .push(Message {
                                id: local_id.clone(),
                                channel_id: ch_id.clone(),
                                sender_id: user_id,
                                sender_name: display_name,
                                text: text.clone(),
                                timestamp: now_ms,
                                message_type: "text".into(),
                                encrypted: false,
                                failed: false,
                                file_names: Vec::new(),
                            });
                        self.msg_scroll = 0;
                        let api = self.api.clone();
                        let tx = self.bg_tx.clone();
                        tokio::spawn(async move {
                            match api.send_message(&ch_id, &text, false).await {
                                Ok(sent) => {
                                    let _ = tx
                                        .send(BgMsg::SendOk {
                                            channel_id: ch_id,
                                            local_id,
                                            sent,
                                        })
                                        .await;
                                }
                                Err(e) => {
                                    let _ = tx
                                        .send(BgMsg::SendFailed {
                                            channel_id: ch_id,
                                            local_id,
                                            error: format!("Send failed: {e}"),
                                        })
                                        .await;
                                }
                            }
                        });
                    }
                    self.input.clear();
                }
                self.mode = AppMode::Normal;
            }
            KeyCode::Esc => {
                self.mode = AppMode::Normal;
                self.clear_error();
            }
            KeyCode::Char(c) => {
                self.input.push(c);
                self.maybe_send_typing();
            }
            KeyCode::Backspace => {
                self.input.pop();
                self.maybe_send_typing();
            }
            _ => {}
        }
        Ok(true)
    }

    /// Announce typing while composing, at most once per throttle window —
    /// the server broadcasts it to the channel room.
    fn maybe_send_typing(&mut self) {
        if self.config.token.is_none() {
            return;
        }
        let Some(ref ch_id) = self.active_channel else {
            return;
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if now.saturating_sub(self.last_typing_ms) < TYPING_THROTTLE_MS {
            return;
        }
        self.last_typing_ms = now;
        self.live.send_typing(ch_id);
    }

    fn handle_command_key(&mut self, key: KeyCode) -> Result<bool> {
        match key {
            KeyCode::Esc => {
                self.mode = AppMode::Normal;
                self.command.clear();
            }
            KeyCode::Enter => {
                let cmd = crate::commands::resolve(self);
                self.mode = AppMode::Normal;
                self.command.clear();
                self.run_command(&cmd);
            }
            KeyCode::Tab => {
                if let Some(first) = crate::commands::suggestions(self).into_iter().next() {
                    self.command = first.insert;
                }
            }
            KeyCode::Char(c) => self.command.push(c),
            KeyCode::Backspace => {
                self.command.pop();
            }
            _ => {}
        }
        Ok(true)
    }

    pub(crate) fn run_command(&mut self, cmd: &str) {
        let mut parts = cmd.split_whitespace();
        let head = parts.next().unwrap_or("").to_lowercase();
        match head.as_str() {
            "q" | "quit" => {
                self.should_quit = true;
                self.status = "Bye".into();
            }
            "chat" => {
                self.screen = Screen::Chat;
                self.on_screen_enter();
            }
            "users" => {
                self.screen = Screen::Users;
                self.on_screen_enter();
            }
            "server" => {
                self.screen = Screen::Server;
                self.on_screen_enter();
            }
            "logs" => self.screen = Screen::Logs,
            "refresh" | "r" => self.refresh_current(),
            "logout" => {
                self.end_sign_in_locally();
                let _ = self.config.save();
                self.log("logout");
            }
            "login" => {
                self.mode = AppMode::Login;
            }
            "filter" => {
                self.channel_filter = parts.collect::<Vec<_>>().join(" ");
                self.status = filter_status("channels", &self.channel_filter);
            }
            "ufilter" => {
                self.user_filter = parts.collect::<Vec<_>>().join(" ");
                self.selected_user = 0;
                self.status = filter_status("people", &self.user_filter);
            }
            "goto" => {
                let name = parts.collect::<Vec<_>>().join(" ").to_lowercase();
                if let Some(ch) = self
                    .channels
                    .iter()
                    .find(|c| c.name.to_lowercase() == name || c.name.to_lowercase().contains(&name))
                {
                    let id = ch.id.clone();
                    self.screen = Screen::Chat;
                    self.set_active_channel(Some(id));
                } else {
                    self.set_error(format!("No channel matching '{name}'"));
                }
            }
            "help" => self.show_help = true,
            "lore" => self.run_lore_command(&parts.collect::<Vec<_>>()),
            "theme" => {
                let name = parts.next().unwrap_or("");
                if crate::theme::choose(name) {
                    self.config.theme = name.into();
                    let _ = self.config.save();
                    self.status = format!("Theme: {name}");
                } else {
                    self.set_error(format!("Themes: {}.", crate::theme::THEMES.join(", ")));
                }
            }
            "fps" => {
                if let Some(raw) = parts.next() {
                    if let Ok(n) = raw.parse::<f32>() {
                        self.config.fps = n;
                        self.config.clamp();
                        let _ = self.config.save();
                        self.status = format!(
                            "FPS {:.1} (~{}ms/frame)",
                            self.config.fps,
                            self.config.frame_ms()
                        );
                        self.log(self.status.clone());
                    } else {
                        self.set_error("usage: :fps <0.2-60>".into());
                    }
                } else {
                    self.status = format!(
                        "FPS {:.1} (~{}ms) — set with :fps N (e-ink try 1-5)",
                        self.config.fps,
                        self.config.frame_ms()
                    );
                }
            }
            "poll" => {
                if let Some(raw) = parts.next() {
                    if let Ok(n) = raw.parse::<f32>() {
                        self.config.poll_secs = n;
                        self.config.clamp();
                        let _ = self.config.save();
                        self.status = format!("Chat poll every {:.1}s", self.config.poll_secs);
                        self.log(self.status.clone());
                    } else {
                        self.set_error("usage: :poll <seconds>".into());
                    }
                } else {
                    self.status = format!(
                        "Chat poll {:.1}s — set with :poll N",
                        self.config.poll_secs
                    );
                }
            }
            "eink" => {
                // Preset: slow redraw + slower network poll for e-ink / low power.
                self.config.fps = 2.0;
                self.config.poll_secs = 8.0;
                self.config.clamp();
                let _ = self.config.save();
                self.status = format!(
                    "E-ink preset · {:.0} fps · poll {:.0}s",
                    self.config.fps, self.config.poll_secs
                );
                self.log(self.status.clone());
            }
            "" => {}
            other => self.set_error(format!(
                "Unknown :{other} — try :chat :users :server :logs :lore :filter :ufilter :goto :refresh :logout :theme :fps :poll :eink :help"
            )),
        }
    }

    fn handle_prompt_key(&mut self, key: KeyCode) -> Result<bool> {
        match key {
            KeyCode::Esc => {
                self.mode = AppMode::Normal;
                self.prompt.clear();
                self.prompt_kind = None;
                self.pending_reset = None;
            }
            KeyCode::Enter => {
                let value = self.prompt.clone();
                let kind = self.prompt_kind;
                self.mode = AppMode::Normal;
                self.prompt.clear();
                self.prompt_kind = None;
                if let Some(PromptKind::ResetPassword) = kind {
                    if value.len() < 6 {
                        self.pending_reset = None;
                        self.set_error("A password needs at least 6 characters.".into());
                        return Ok(true);
                    }
                    if let Some((_, _, new_password)) = &mut self.pending_reset {
                        // The server needs the acting admin's own step-up proof.
                        *new_password = value;
                        self.prompt_kind = Some(PromptKind::ResetPasswordOwn);
                        self.prompt_title = "Your own password (to confirm the reset)".into();
                        self.mode = AppMode::Prompt;
                    }
                } else if let Some(PromptKind::ResetPasswordOwn) = kind {
                    if let Some((id, name, new_password)) = self.pending_reset.take() {
                        let api = self.api.clone();
                        let tx = self.bg_tx.clone();
                        tokio::spawn(async move {
                            let result = match api.stepup(&value).await {
                                Ok(token) => api.admin_reset_password(id, &new_password, &token).await,
                                Err(e) => Err(e),
                            };
                            match result {
                                Ok(()) => {
                                    let _ = tx
                                        .send(BgMsg::ActionOk(format!(
                                            "Password reset for {name}; their sessions were signed out"
                                        )))
                                        .await;
                                }
                                Err(e) => {
                                    let _ = tx.send(BgMsg::Error(e.to_string())).await;
                                }
                            }
                        });
                    }
                }
            }
            KeyCode::Char(c) => self.prompt.push(c),
            KeyCode::Backspace => {
                self.prompt.pop();
            }
            _ => {}
        }
        Ok(true)
    }

    fn handle_server_setup_key(&mut self, key: KeyCode) -> Result<bool> {
        match key {
            KeyCode::Enter => {
                let url = self.server_input.trim().to_string();
                if url.is_empty() {
                    self.set_error("Enter a server URL, e.g. https://chat.example.com".into());
                    return Ok(true);
                }
                let url = if url.contains("://") {
                    url
                } else {
                    format!("https://{url}")
                };
                let same_server = url.trim_end_matches('/')
                    == self.config.server_url.trim_end_matches('/');
                let mut api = ApiClient::new(&url);
                if same_server {
                    api.set_device_proof(self.config.device_proof.clone());
                } else {
                    self.config.device_proof = None;
                }
                if same_server {
                    // Reconnecting to the same server keeps its sign-in.
                    if let Some(token) = self.config.token.clone() {
                        api.set_token(token);
                    }
                } else if self.config.token.is_some() || self.api.has_token() {
                    // A sign-in belongs to its own server: end it there and
                    // never carry its token or username to the new one.
                    self.end_sign_in_locally();
                    self.config.username = None;
                    self.channels.clear();
                    self.active_channel = None;
                    self.log("left the previous server's sign-in");
                }
                self.config.server_url = url.clone();
                let _ = self.config.save();
                self.api = api;
                self.server_input.clear();
                self.status = format!("Connecting to {url}…");
                self.pending_connect = true;
            }
            KeyCode::Esc => {
                if self.config.server_url.is_empty() {
                    return Ok(false);
                }
                self.mode = AppMode::Normal;
            }
            KeyCode::Char(c) => self.server_input.push(c),
            KeyCode::Backspace => {
                self.server_input.pop();
            }
            _ => {}
        }
        Ok(true)
    }

    fn handle_login_key(&mut self, key: KeyCode) -> Result<bool> {
        if self.mode == AppMode::LoginLoading && key != KeyCode::Esc {
            return Ok(true);
        }
        match key {
            KeyCode::Esc => {
                if self.mode == AppMode::LoginLoading {
                    self.login_request_id = self.login_request_id.wrapping_add(1);
                }
                self.mode = AppMode::Normal;
                self.login_password.clear();
            }
            KeyCode::Tab | KeyCode::Down | KeyCode::Up => {
                self.login_field ^= 1;
            }
            KeyCode::Enter => {
                if self.login_field == 0 {
                    self.login_field = 1;
                } else if !self.login_username.is_empty() && !self.login_password.is_empty() {
                    self.mode = AppMode::LoginLoading;
                    self.status = "Authenticating…".into();
                    self.login_request_id = self.login_request_id.wrapping_add(1);
                    let request_id = self.login_request_id;
                    let username = self.login_username.clone();
                    let password = std::mem::take(&mut self.login_password);
                    let api = self.api.clone();
                    let tx = self.bg_tx.clone();
                    tokio::spawn(async move {
                        match api.login(&username, &password).await {
                            Ok(r) => {
                                let _ = tx
                                    .send(BgMsg::LoginOk {
                                        request_id,
                                        token: r.token,
                                        user_id: r.user_id,
                                        username: r.username,
                                        highest_role: r.highest_role,
                                        device_proof: r.device_proof,
                                        staff_reset_at_ms: r.staff_reset_at_ms,
                                    })
                                    .await;
                            }
                            Err(e) => {
                                let _ = tx
                                    .send(BgMsg::LoginErr {
                                        request_id,
                                        message: format!("Login failed: {e}"),
                                    })
                                    .await;
                            }
                        }
                    });
                } else {
                    self.status = "Need username AND password".into();
                }
            }
            KeyCode::Char(c) => {
                if self.mode != AppMode::LoginLoading {
                    if self.login_field == 0 {
                        self.login_username.push(c);
                    } else {
                        self.login_password.push(c);
                    }
                }
            }
            KeyCode::Backspace => {
                if self.mode != AppMode::LoginLoading {
                    if self.login_field == 0 {
                        self.login_username.pop();
                    } else {
                        self.login_password.pop();
                    }
                }
            }
            _ => {}
        }
        Ok(true)
    }
}

/// Build the sidebar display order: `Direct` (DM/group) pinned on top, then
/// category headers — each followed by its visible children — in position
/// order, then unfiled channels. Categories only appear when they have
/// visible children (with a filter active, empty ones collapse). Headers are
/// containers, never selectable surfaces. Pure so it stays unit-testable.
/// Servers answer a refusal with JSON; a person gets the sentence inside it.
fn plain_error(error: &str) -> String {
    let (lead, body) = error.split_at(error.find('{').unwrap_or(error.len()));
    let said = serde_json::from_str::<serde_json::Value>(body).ok().and_then(|json| {
        ["error", "message"].iter().find_map(|key| json.get(key)?.as_str().map(str::to_string))
    });
    match said {
        // `Login failed: Login failed: {…}`: each layer added its own name for the same thing.
        Some(said) => {
            let what = lead.split(": ").next().unwrap_or("").trim();
            if what.is_empty() { said } else { format!("{what}: {said}.").replace("..", ".") }
        }
        None => error.to_string(),
    }
}

fn filter_status(what: &str, filter: &str) -> String {
    if filter.is_empty() {
        format!("Showing all {what}")
    } else {
        format!("Showing {what} matching “{filter}”")
    }
}

pub fn channel_rows<'a>(channels: &'a [Channel], filter: &str) -> Vec<ChannelRow<'a>> {
    let q = filter.to_lowercase();
    let visible =
        |c: &Channel| q.is_empty() || c.name.to_lowercase().contains(&q) || c.channel_type.to_lowercase().contains(&q);
    let by_position = |a: &&Channel, b: &&Channel| {
        a.position.cmp(&b.position).then_with(|| a.name.cmp(&b.name))
    };

    let mut rows: Vec<ChannelRow<'a>> = Vec::new();

    let mut direct: Vec<&Channel> = channels
        .iter()
        .filter(|c| matches!(c.kind, ChannelKind::Dm | ChannelKind::Group) && visible(c))
        .collect();
    direct.sort_by(|a, b| a.name.cmp(&b.name));
    if !direct.is_empty() {
        rows.push(ChannelRow::Header("Direct"));
        rows.extend(direct.into_iter().map(ChannelRow::Channel));
    }

    // Categories in position order; children inherit the category's slot.
    let mut categories: Vec<&Channel> = channels
        .iter()
        .filter(|c| matches!(c.kind, ChannelKind::Category))
        .collect();
    categories.sort_by(by_position);
    let category_ids: std::collections::HashSet<&str> =
        categories.iter().map(|c| c.id.as_str()).collect();
    for cat in &categories {
        let mut children: Vec<&Channel> = channels
            .iter()
            .filter(|c| {
                !matches!(c.kind, ChannelKind::Category)
                    && c.parent_id.as_deref() == Some(cat.id.as_str())
                    && visible(c)
            })
            .collect();
        children.sort_by(by_position);
        if children.is_empty() {
            continue;
        }
        rows.push(ChannelRow::Header(cat.name.as_str()));
        rows.extend(children.into_iter().map(ChannelRow::Channel));
    }

    // Everything unfiled (no parent, or parent isn't a known category).
    let mut rest: Vec<&Channel> = channels
        .iter()
        .filter(|c| {
            !matches!(c.kind, ChannelKind::Dm | ChannelKind::Group | ChannelKind::Category)
                && visible(c)
                && !c
                    .parent_id
                    .as_deref()
                    .is_some_and(|p| category_ids.contains(p))
        })
        .collect();
    rest.sort_by(by_position);
    if !rest.is_empty() {
        rows.push(ChannelRow::Header("Channels"));
        rows.extend(rest.into_iter().map(ChannelRow::Channel));
    }

    rows
}

/// Collect files under `root` for `:lore push`, as (absolute path, repo
/// path) pairs. Skips build artifacts, dependency trees, secrets, local
/// state, and symlinks — the client-side mirror of the server's seeded
/// .wabiignore, so a first push doesn't drown the repo in junk (or leak
/// `.env` files). The server re-checks with .wabiignore regardless.
fn collect_push_files(root: &std::path::Path) -> std::io::Result<Vec<(std::path::PathBuf, String)>> {
    /// Directory names skipped wherever they appear.
    const SKIP_DIRS: &[&str] = &[
        ".git",
        ".hg",
        ".svn",
        "target",       // rust build output
        "node_modules", // js deps
        "data",         // wabi server state
        "logs",         // wabi server logs
        "lore-data",    // lore working trees (avoid recursion)
        ".svelte-kit",
        "build",        // embedded frontend build (regenerated)
        "dist",
        ".next",
        ".nuxt",
        "__pycache__",
        ".venv",
        "venv",
        ".cache",
        ".gradle",
    ];

    fn is_skipped_file(name: &str) -> bool {
        name == ".DS_Store" || name == ".env" || name.starts_with(".env.")
    }

    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&dir)?
            .filter_map(|e| e.ok())
            .collect();
        // Deterministic order despite the DFS stack.
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            let path = entry.path();
            // Symlinks: skip outright — never follow out of the tree.
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                if SKIP_DIRS.contains(&name.as_ref()) {
                    continue;
                }
                stack.push(path);
            } else if meta.is_file() && !is_skipped_file(&name) {
                let rel = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((path, rel));
            }
        }
    }
    out.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(out)
}

/// What a member reads after signing in while the password staff gave them is
/// still in use.
fn staff_reset_notice(at_ms: i64) -> Option<String> {
    let at = chrono::DateTime::from_timestamp_millis(at_ms)?;
    Some(format!(
        "Staff reset your password on {} UTC. Did you not ask for it? Tell the server owner and set a new password in the web app.",
        at.format("%Y-%m-%d %H:%M")
    ))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn ch(id: &str, name: &str, kind: ChannelKind, position: i32, parent: Option<&str>) -> Channel {
        Channel {
            id: id.into(),
            name: name.into(),
            channel_type: format!("{kind:?}").to_lowercase(),
            kind,
            description: None,
            position,
            parent_id: parent.map(str::to_string),
        }
    }

    fn row_labels(rows: &[ChannelRow<'_>]) -> Vec<String> {
        rows.iter()
            .map(|r| match r {
                ChannelRow::Header(h) => format!("#header:{h}"),
                ChannelRow::Channel(c) => format!("ch:{}", c.id),
            })
            .collect()
    }

    #[test]
    fn channel_rows_group_categories_in_position_order() {
        let channels = vec![
            ch("c_a", "Cat A", ChannelKind::Category, 2, None),
            ch("c_b", "Cat B", ChannelKind::Category, 1, None),
            ch("g1", "general", ChannelKind::Text, 5, None),
            ch("n1", "news", ChannelKind::Announcement, 0, Some("c_a")),
            ch("d1", "dev", ChannelKind::Text, 3, Some("c_b")),
            ch("dm1", "alice", ChannelKind::Dm, 9, None),
        ];
        let labels = row_labels(&channel_rows(&channels, ""));
        assert_eq!(
            labels,
            vec![
                "#header:Direct".to_string(),
                "ch:dm1".to_string(),
                // Categories by position (Cat B=1 before Cat A=2), children inside.
                "#header:Cat B".to_string(),
                "ch:d1".to_string(),
                "#header:Cat A".to_string(),
                "ch:n1".to_string(),
                // Unfiled channels last, position order.
                "#header:Channels".to_string(),
                "ch:g1".to_string(),
            ]
        );
    }

    #[test]
    fn channel_rows_filter_collapses_empty_categories_and_sections() {
        let channels = vec![
            ch("c_a", "Cat A", ChannelKind::Category, 1, None),
            ch("n1", "news", ChannelKind::Announcement, 0, Some("c_a")),
            ch("g1", "general", ChannelKind::Text, 2, None),
            ch("dm1", "alice", ChannelKind::Dm, 3, None),
        ];
        // Only "dev" would match — nothing does.
        assert!(channel_rows(&channels, "dev").is_empty());
        // "general" matches: no Direct rows, Cat A has no visible children.
        let labels = row_labels(&channel_rows(&channels, "general"));
        assert_eq!(labels, vec!["#header:Channels".to_string(), "ch:g1".to_string()]);
        // Filter on a category name alone shows nothing: headers follow
        // children, they are not themselves searchable surfaces.
        assert!(channel_rows(&channels, "Cat A").is_empty());
    }

    #[test]
    fn channel_rows_orphan_parents_land_in_unfiled() {
        let channels = vec![
            ch("c_a", "Cat A", ChannelKind::Category, 1, None),
            ch("x1", "orphan", ChannelKind::Text, 0, Some("missing")),
        ];
        let labels = row_labels(&channel_rows(&channels, ""));
        assert_eq!(
            labels,
            vec!["#header:Channels".to_string(), "ch:x1".to_string()]
        );
    }

    #[test]
    fn channel_rows_skip_empty_category_rows() {
        let channels = vec![
            ch("c_a", "Cat A", ChannelKind::Category, 0, None),
            ch("c_empty", "Empty", ChannelKind::Category, 1, None),
            ch("g1", "general", ChannelKind::Text, 2, None),
        ];
        // Both categories have no children, so both collapse; only the
        // unfiled section renders.
        let labels = row_labels(&channel_rows(&channels, ""));
        assert_eq!(
            labels,
            vec!["#header:Channels".to_string(), "ch:g1".to_string()]
        );
    }

    fn msg(text: &str) -> Message {
        Message {
            id: "m1".into(),
            channel_id: "ch_1".into(),
            sender_id: 1,
            sender_name: "avery".into(),
            text: text.into(),
            timestamp: 0,
            message_type: "text".into(),
            encrypted: false,
            failed: false,
            file_names: Vec::new(),
        }
    }

    #[test]
    fn display_text_keeps_plain_text_verbatim() {
        assert_eq!(msg("hello world").display_text(), "hello world");
        assert_eq!(msg("").display_text(), "");
    }

    #[test]
    fn display_text_marks_uploads_and_attachments() {
        assert_eq!(msg("/uploads/7/notes.txt").display_text(), "[file: notes.txt]");
        let mut m = msg("");
        m.file_names = vec!["a.png".into(), "b.pdf".into()];
        assert_eq!(m.display_text(), "[file: a.png] [file: b.pdf]");
    }

    #[test]
    fn display_text_never_echoes_ciphertext() {
        let cipher = "wabi-e2ee-v1:eyJhbGciOi超级secretbytes";
        let mut m = msg(cipher);
        assert!(m.display_text().starts_with("[encrypted message"));
        assert!(!m.display_text().contains("secretbytes"));
        // Server `encrypted` flag alone (no prefix) hides the body too.
        m.encrypted = true;
        m.text = "would-be plaintext".into();
        assert!(m.display_text().starts_with("[encrypted message"));
        assert!(!m.display_text().contains("plaintext"));
    }

    #[test]
    fn display_text_tags_failed_sends() {
        let mut m = msg("hello");
        m.failed = true;
        assert_eq!(
            m.display_text(),
            "[not sent] hello"
        );
    }

    // App::new reads and writes the real config file under dirs::config_dir(),
    // which follows XDG_CONFIG_HOME on Linux. These tests point it at a fresh
    // temp directory and hold one lock so they never race each other.
    pub(crate) static CONFIG_DIR_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    pub(crate) async fn signed_in_app(tag: &str) -> (App, std::path::PathBuf) {
        // Beside the test program, wiped by the next test: nothing piles up in the temp folder.
        let dir = std::env::current_exe().expect("test program").with_file_name("tui-test-config").join(tag);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp config dir");
        std::env::set_var("XDG_CONFIG_HOME", &dir);
        let mut app = App::new().await.expect("app");
        app.config.server_url = "http://old.example:1".into();
        app.config.token = Some("OLD-TOKEN".into());
        app.config.username = Some("avery".into());
        app.config.save().expect("save");
        app.api = ApiClient::new("http://old.example:1");
        app.api.set_token("OLD-TOKEN".into());
        app.mode = AppMode::Normal;
        (app, dir.join("wabi").join("config.toml"))
    }

    #[tokio::test]
    async fn a_reset_goes_to_the_person_it_names_even_if_the_list_reloads() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let person = |user_id: i64, name: &str| RegisteredUser {
            user_id,
            username: name.into(),
            profile_picture: None,
            color: String::new(),
        };
        let (mut app, _) = signed_in_app("reset").await;
        app.user = Some(User { id: 1, username: "avery".into(), handle: None, highest_role: Some("owner".into()) });
        app.screen = Screen::Users;
        app.users = vec![person(4, "nora"), person(5, "theo")];
        app.handle_key(KeyCode::Char('p')).expect("key");
        assert_eq!(app.prompt_title, "New password for nora");
        app.users.insert(0, person(3, "hermes"));
        app.prompt = "long enough".into();
        app.handle_key(KeyCode::Enter).expect("key");
        let (id, name, password) = app.pending_reset.clone().expect("waits for the admin's own password");
        assert_eq!((id, name.as_str(), password.as_str()), (4, "nora", "long enough"));
        app.handle_key(KeyCode::Esc).expect("key");
        assert!(app.pending_reset.is_none());
    }

    #[test]
    fn errors_are_sentences() {
        let raw = r#"Login failed: Login failed: {"error":"Invalid username or password","type":"Unauthorized"}"#;
        assert_eq!(plain_error(raw), "Login failed: Invalid username or password.");
        assert_eq!(plain_error("Channels: timed out"), "Channels: timed out");
        assert_eq!(plain_error("odd {not json"), "odd {not json");
    }

    #[tokio::test]
    async fn a_remembered_owner_is_recognised_and_a_signed_out_app_is_not_signed_in_again() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let me = || {
            let body = r#"{"userId":7,"username":"avery","email":null,"isGuest":false,"isBot":false,"createdAt":0,"isOwner":true}"#;
            BgMsg::WhoAmI {
                token: "OLD-TOKEN".into(),
                me: serde_json::from_str(body).expect("the server's answer"),
            }
        };
        let (mut app, _) = signed_in_app("who").await;
        app.user = Some(User { id: 0, username: "avery".into(), handle: None, highest_role: None });
        app.bg_tx.try_send(me()).expect("queue");
        app.poll_bg();
        assert!(app.is_adminish());
        assert_eq!(app.user.as_ref().map(|u| u.id), Some(7));

        app.run_command("logout");
        app.bg_tx.try_send(me()).expect("queue");
        app.poll_bg();
        assert!(app.user.is_none());

        // The answer about the account before this one comes after somebody else signed in.
        app.config.token = Some("another-sign-in".into());
        app.user = Some(User { id: 9, username: "nora".into(), handle: None, highest_role: None });
        app.bg_tx.try_send(me()).expect("queue");
        app.poll_bg();
        assert!(!app.is_adminish());
        assert_eq!(app.user.as_ref().map(|u| (u.id, u.username.as_str())), Some((9, "nora")));
    }

    #[tokio::test]
    async fn the_first_channel_opened_is_never_a_category() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (mut app, _) = signed_in_app("first").await;
        app.config.token = None;
        let list = vec![
            ch("c_a", "Cat A", ChannelKind::Category, 0, None),
            ch("t1", "general", ChannelKind::Text, 1, Some("c_a")),
        ];
        app.bg_tx.try_send(BgMsg::Channels(list)).expect("queue");
        app.poll_bg();
        assert_eq!(app.active_channel.as_deref(), Some("t1"));
    }

    #[tokio::test]
    async fn answers_and_live_news_meet_in_one_room() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (mut app, _) = signed_in_app("new").await;
        let row = |id: &str| match live_message(id) {
            BgMsg::LiveMessage { message, .. } => message,
            _ => unreachable!(),
        };
        let ids = |app: &App| app.messages["ch_1"].iter().map(|m| m.id.clone()).collect::<Vec<_>>();
        let tell = |app: &mut App, news: Vec<BgMsg>| {
            for one in news {
                app.bg_tx.try_send(one).expect("queue");
            }
            app.poll_bg();
        };
        let changed = |change| BgMsg::LiveChange { channel_id: "ch_1".into(), change };
        // The answer to the latest question.
        let answer = |app: &App, whole, came| BgMsg::Messages("ch_1".into(), room::Answer { number: app.questions, whole, came });
        app.screen = Screen::Chat;
        app.active_channel = Some("ch_1".into());

        app.poll_bg();
        assert!(app.loading["ch_1"].whole_room_is_coming());
        app.last_poll_ms = 0;
        app.poll_bg();
        assert_eq!(app.last_poll_ms, 0, "no second question while the first is on its way");

        // The live feed is quicker than the answer.
        app.last_poll_ms = unix_ms();
        let first = answer(&app, true, vec![row("m0"), row("m1")]);
        tell(&mut app, vec![live_message("m2"), changed(Change::Gone("m0".into())), first]);
        assert_eq!(ids(&app), ["m1", "m2"]);

        app.messages.get_mut("ch_1").unwrap().push(row("local-1"));
        app.ask_for_messages("ch_1", false, false, false);
        let sent = BgMsg::SendOk { channel_id: "ch_1".into(), local_id: "local-1".into(), sent: Some(row("m4")) };
        let newer = answer(&app, false, vec![row("m2"), row("m3")]);
        tell(&mut app, vec![sent, newer]);
        assert_eq!(ids(&app), ["m1", "m2", "m4", "m3"], "all of them; these test rows share one time");

        // An emptied room, and an answer nobody waits for any more.
        let late = answer(&app, true, vec![row("m1")]);
        tell(&mut app, vec![changed(Change::Cleared), late]);
        assert!(ids(&app).is_empty());
    }

    #[tokio::test]
    async fn a_reconnect_looks_again_even_with_an_answer_on_its_way() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (mut app, _) = signed_in_app("again").await;
        let row = |id: &str| match live_message(id) {
            BgMsg::LiveMessage { message, .. } => message,
            _ => unreachable!(),
        };
        app.active_channel = Some("ch_1".into());
        app.messages.insert("ch_1".into(), vec![row("live_1")]);
        // The first connection: the room is just coming. The second one comes after a gap.
        for (again, whole_room_follows) in [(false, false), (true, true)] {
            app.live_is_deaf = true;
            app.ask_for_messages("ch_1", true, false, false);
            app.bg_tx.try_send(BgMsg::LiveConnected).expect("queue");
            let answer = room::Answer { number: app.questions, whole: true, came: vec![row("m1")] };
            app.live.fake_connected_for_test();
            app.bg_tx.try_send(BgMsg::Messages("ch_1".into(), answer)).expect("queue");
            app.poll_bg();
            assert!(!app.live_is_deaf);
            assert_eq!(app.messages["ch_1"].iter().any(|m| m.id == "live_1"), !again);
            let number = app.questions;
            let loading = app.loading.get_mut("ch_1").unwrap();
            assert_eq!(loading.whole_room_is_coming(), whole_room_follows);
            assert!(loading.failed(number), "the next question is on its way");
        }
    }

    fn live_message(id: &str) -> BgMsg {
        BgMsg::LiveMessage {
            channel_id: "ch_1".into(),
            message: Message {
                id: id.into(),
                channel_id: "ch_1".into(),
                sender_id: 9,
                sender_name: "avery".into(),
                text: "hello".into(),
                timestamp: 1,
                message_type: "text".into(),
                encrypted: false,
                failed: false,
                file_names: Vec::new(),
            },
        }
    }

    fn assert_signed_out_locally(app: &App, cfg: &std::path::Path) {
        assert!(app.config.token.is_none(), "token must be cleared");
        assert!(app.api.token_for_test().is_none(), "api must drop the token");
        let saved = std::fs::read_to_string(cfg).expect("saved config");
        assert!(!saved.contains("OLD-TOKEN"), "saved config still has the token:\n{saved}");
        let queued = app
            .pending_server_logout
            .as_ref()
            .expect("the old sign-in must be queued for the server to end");
        assert_eq!(queued.base_url(), "http://old.example:1");
        assert_eq!(queued.token_for_test(), Some("OLD-TOKEN"));
        assert!(!app.live.is_connected(), "own live socket must be closed");
        assert!(!app.live.holds_socket_for_test(), "own live socket must be dropped");
    }

    async fn check_logout_entry_point(tag: &str, act: impl FnOnce(&mut App)) {
        let (mut app, cfg) = signed_in_app(tag).await;
        let _rx = app.live.fake_connected_for_test();
        app.messages
            .entry("ch_1".into())
            .or_default()
            .push(match live_message("m0") {
                BgMsg::LiveMessage { message, .. } => message,
                _ => unreachable!(),
            });
        act(&mut app);
        assert_signed_out_locally(&app, &cfg);
        assert!(app.messages.is_empty(), "the account's messages must leave the screen");

        // A live event already in flight from the old socket must not land.
        app.bg_tx.try_send(live_message("m1")).expect("queue");
        app.poll_bg();
        assert!(
            app.messages.values().all(|v| v.is_empty()),
            "signed-out screen must not show live messages"
        );
    }

    #[tokio::test]
    async fn logout_key_queues_server_logout_and_closes_live() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        check_logout_entry_point("key-o", |app| {
            app.handle_server_keys(KeyCode::Char('o')).expect("key");
        })
        .await;
    }

    #[tokio::test]
    async fn logout_command_queues_server_logout_and_closes_live() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        check_logout_entry_point("cmd", |app| app.run_command("logout")).await;
    }

    #[tokio::test]
    async fn server_switch_drops_token_and_queues_old_server_logout() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (mut app, cfg) = signed_in_app("switch").await;
        let _rx = app.live.fake_connected_for_test();
        app.mode = AppMode::ServerSetup;
        app.server_input = "http://new.example:2".into();
        app.handle_server_setup_key(KeyCode::Enter).expect("key");

        assert_signed_out_locally(&app, &cfg);
        assert!(app.config.username.is_none(), "username belongs to the old server");
        assert_eq!(app.config.server_url, "http://new.example:2");
        assert_eq!(app.api.base_url(), "http://new.example:2");
        let saved = std::fs::read_to_string(&cfg).expect("saved config");
        assert!(saved.contains("http://new.example:2"));
        assert!(!saved.contains("avery"), "saved config still has the old username");
    }

    fn screen_text(app: &App) -> String {
        let mut terminal =
            ratatui::Terminal::new(ratatui::backend::TestBackend::new(80, 24)).expect("terminal");
        terminal.draw(|frame| crate::ui::render(frame, app)).expect("draw");
        let buffer = terminal.backend().buffer().clone();
        (0..24)
            .map(|y| (0..80).map(|x| buffer[(x, y)].symbol()).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// Signing in with a password staff set: the notice fits a small terminal
    /// and stays until it is dismissed, also when the live connection reports.
    #[tokio::test]
    async fn a_staff_password_reset_is_told_after_signing_in() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        for (at, told) in [(Some(1_766_000_000_000), true), (None, false)] {
            let (mut app, _cfg) = signed_in_app("reset-asks").await;
            app.api = ApiClient::new("http://127.0.0.1:1");
            app.mode = AppMode::LoginLoading;
            app.login_request_id = 7;
            app.bg_tx
                .send(BgMsg::LoginOk {
                    request_id: 7,
                    token: "NEW".into(),
                    user_id: 1,
                    username: "avery".into(),
                    highest_role: None,
                    device_proof: None,
                    staff_reset_at_ms: at,
                })
                .await
                .expect("send");
            app.poll_bg();
            assert_eq!(app.error.is_some(), told);
            app.status = "LIVE".into();
            let screen = screen_text(&app);
            for words in ["Staff reset your password", "2025-12-17", "server owner", "web app."] {
                assert_eq!(screen.contains(words), told, "{words}: {screen}");
            }
        }
    }

    #[tokio::test]
    async fn both_reset_prompts_say_that_the_member_is_told() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (mut app, _cfg) = signed_in_app("prompt").await;
        app.mode = AppMode::Prompt;
        app.prompt = "typed-secret".into();
        for kind in [PromptKind::ResetPassword, PromptKind::ResetPasswordOwn] {
            app.prompt_kind = Some(kind);
            let screen = screen_text(&app);
            assert!(screen.contains("They will be told at sign-in; the owner can see it."), "{screen}");
            assert!(screen.contains("enter confirm"), "{screen}");
            assert!(!screen.contains("typed-secret"), "a password is on the screen");
        }
    }

    #[tokio::test]
    async fn re_entering_the_same_server_keeps_the_sign_in() {
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (mut app, _cfg) = signed_in_app("same").await;
        app.mode = AppMode::ServerSetup;
        app.server_input = "http://old.example:1/".into();
        app.handle_server_setup_key(KeyCode::Enter).expect("key");
        assert!(app.pending_server_logout.is_none());
        assert_eq!(app.config.token.as_deref(), Some("OLD-TOKEN"));
        assert_eq!(app.api.token_for_test(), Some("OLD-TOKEN"));
    }

    #[tokio::test]
    async fn queued_server_logout_posts_the_old_token_to_the_old_server() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _g = CONFIG_DIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.expect("read");
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await;
            String::from_utf8_lossy(&buf[..n]).to_string()
        });

        let (mut app, _cfg) = signed_in_app("finish").await;
        app.api = ApiClient::new(&base);
        app.api.set_token("OLD-TOKEN".into());
        app.handle_server_keys(KeyCode::Char('o')).expect("key");
        app.finish_pending_server_logout().await;

        let request = server.await.expect("server task");
        assert!(request.starts_with("POST /api/auth/logout "), "got: {request}");
        assert!(
            request.to_ascii_lowercase().contains("authorization: bearer old-token"),
            "got: {request}"
        );
        assert!(app.pending_server_logout.is_none());
        assert!(app.logs.iter().any(|l| l.ends_with("server sign-out done")));
    }
}
