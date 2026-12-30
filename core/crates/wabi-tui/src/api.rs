//! Wabi API client — chat + admin power-user endpoints.

use anyhow::{Context, Result};
use reqwest::Client;
use serde::{Deserialize, Serialize};

use crate::app::{Channel, Message, RegisteredUser, ServerStats};

/// Parsed channel type from the server. `Other` is reserved for any
/// future/unknown kind; the parser always yields a known variant so this
/// is only reachable via direct construction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelKind {
    Text,
    Dm,
    Group,
    Voice,
    Stage,
    Lore,
    Whiteboard,
    Announcement,
    Planning,
    Wiki,
    Forum,
    Gallery,
    Incident,
    Reception,
    /// Category containers are hidden from the list, not selectable.
    Category,
    Other,
}

impl ChannelKind {
    /// Parse from the server's `channel_type` string. Empty or unknown
    /// values fall back to `Other`.
    pub fn from_type(s: &str) -> Self {
        match s {
            "text" => ChannelKind::Text,
            "dm" => ChannelKind::Dm,
            "group" => ChannelKind::Group,
            "voice" => ChannelKind::Voice,
            "stage" => ChannelKind::Stage,
            "lore" => ChannelKind::Lore,
            "whiteboard" => ChannelKind::Whiteboard,
            "announcement" => ChannelKind::Announcement,
            "planning" => ChannelKind::Planning,
            "wiki" => ChannelKind::Wiki,
            "forum" => ChannelKind::Forum,
            "gallery" => ChannelKind::Gallery,
            "incident" => ChannelKind::Incident,
            "reception" => ChannelKind::Reception,
            "category" => ChannelKind::Category,
            _ => ChannelKind::Other,
        }
    }

    /// One cell that says what kind of channel this is.
    pub fn glyph(&self) -> &'static str {
        match self {
            ChannelKind::Text | ChannelKind::Other => "#",
            ChannelKind::Dm => "@",
            ChannelKind::Group => "&",
            ChannelKind::Voice => "♪",
            ChannelKind::Stage => "◉",
            ChannelKind::Lore => "◇",
            ChannelKind::Whiteboard => "~",
            ChannelKind::Announcement => "!",
            ChannelKind::Planning => "≡",
            ChannelKind::Wiki => "¶",
            ChannelKind::Forum => "»",
            ChannelKind::Gallery => "▣",
            ChannelKind::Incident => "▲",
            ChannelKind::Reception => "⌂",
            // Categories are containers, not surfaces; hidden from the list.
            ChannelKind::Category => " ",
        }
    }

    /// Surfaces the TUI can actually render as a message stream today.
    pub fn is_text_like(&self) -> bool {
        matches!(
            self,
            ChannelKind::Text
                | ChannelKind::Dm
                | ChannelKind::Group
                | ChannelKind::Announcement
                | ChannelKind::Other
        )
    }
}

/// Ciphertext envelope prefix for E2EE rooms (mirror of the server's
/// `api::e2ee::MESSAGE_PREFIX`). The TUI never holds room keys, so content
/// with this prefix is rendered as an opaque placeholder, never raw bytes.
pub const E2EE_MESSAGE_PREFIX: &str = "wabi-e2ee-v1:";

pub fn is_ciphertext(text: &str) -> bool {
    text.starts_with(E2EE_MESSAGE_PREFIX)
}

#[derive(Debug, Clone)]
pub struct ApiClient {
    base_url: String,
    client: Client,
    token: Option<String>,
    device_proof: Option<String>,
}

/// Lore repo state for one channel (from GET /api/addons/lore/repos/{id}).
#[derive(Debug, Clone)]
pub struct LoreRepoInfo {
    pub channel_id: i64,
    pub repo_name: String,
    pub lore_server_url: String,
    /// "native" or "mirror" — normalized from the wire's string-or-object
    /// shape at this boundary (same contract as the web client).
    pub class: String,
    pub imported_from: Option<String>,
}

impl LoreRepoInfo {
    fn from_json(body: &serde_json::Value) -> Self {
        let as_str = |v: &serde_json::Value| v.as_str().map(str::to_ascii_lowercase);
        let class = match &body["class"] {
            // Wire shapes seen in the wild: "Native", "Mirror", and the
            // tagged-object form {"type":"native"}.
            serde_json::Value::String(s) => {
                if s.eq_ignore_ascii_case("mirror") {
                    "mirror"
                } else {
                    "native"
                }
            }
            serde_json::Value::Object(o) => match as_str(
                o.get("type")
                    .or_else(|| o.values().next())
                    .unwrap_or(&serde_json::Value::Null),
            )
            .as_deref()
            {
                Some("mirror") => "mirror",
                _ => "native",
            },
            _ => "native",
        }
        .to_string();
        LoreRepoInfo {
            channel_id: body["channel_id"].as_i64().unwrap_or(0),
            repo_name: body["repo_name"].as_str().unwrap_or("default").to_string(),
            lore_server_url: body["lore_server_url"]
                .as_str()
                .unwrap_or("lore://localhost:10000")
                .to_string(),
            class,
            imported_from: body["imported_from"].as_str().map(str::to_string),
        }
    }
}

/// A file inside a lore repo.
#[derive(Debug, Clone)]
pub struct LoreFile {
    pub path: String,
    pub size: u64,
    pub status: String,
}

/// Client-side mirror of the server's repo-name slug (wabi_lore::slugify_repo_name):
/// lowercase `[a-z0-9-]`, separator runs collapsed. Empty output tells the
/// caller to fall back to `ch-{id}`.
pub fn slugify(input: &str) -> String {
    let mut slug = String::with_capacity(input.len());
    let mut pending_dash = false;
    for c in input.chars() {
        if c.is_ascii_alphanumeric() {
            if pending_dash && !slug.is_empty() {
                slug.push('-');
            }
            pending_dash = false;
            slug.push(c.to_ascii_lowercase());
        } else {
            pending_dash = true;
        }
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    slug
}

#[derive(Serialize)]
struct LoginRequest {
    username: String,
    password: String,
}

#[derive(Deserialize)]
struct LoginResponse {
    token: Option<String>,
    user: Option<UserResponse>,
    #[serde(default, rename = "deviceProof")]
    device_proof: Option<String>,
    /// Older servers send none.
    #[serde(default, rename = "staffPasswordReset")]
    staff_password_reset: Option<StaffPasswordReset>,
}

#[derive(Deserialize)]
struct StaffPasswordReset {
    at: i64,
}

#[derive(Deserialize)]
struct UserResponse {
    id: i64,
    username: String,
    #[serde(default)]
    highest_role: Option<String>,
    #[serde(default, rename = "highestRole")]
    highest_role_camel: Option<String>,
}

/// `/api/user/me`: who a remembered token belongs to.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhoAmI {
    pub user_id: i64,
    pub username: String,
    #[serde(default)]
    pub is_owner: bool,
}

#[derive(Debug)]
pub struct LoginResult {
    pub token: String,
    pub user_id: i64,
    pub username: String,
    pub highest_role: Option<String>,
    /// Older servers send none.
    pub device_proof: Option<String>,
    /// When staff reset this account's password (milliseconds), until the
    /// member chooses one of their own.
    pub staff_reset_at_ms: Option<i64>,
}

/// What a refusal says to a person: the server's own sentence (after too many
/// wrong passwords it names the wait), or the raw answer when it has none.
fn refusal_text(body: String) -> String {
    serde_json::from_str::<serde_json::Value>(&body)
        .ok()
        .and_then(|answer| answer.get("error")?.as_str().map(str::to_string))
        .unwrap_or(body)
}

#[derive(Deserialize)]
struct ChannelsResponse {
    channels: Vec<ChannelResponse>,
}

#[derive(Deserialize)]
struct ChannelResponse {
    id: String,
    name: String,
    #[serde(default)]
    channel_type: String,
    #[serde(default, rename = "type")]
    type_alt: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    position: Option<i32>,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default, rename = "parentId")]
    parent_id_camel: Option<String>,
}

/// The answer to "what came after this message?"
#[derive(Debug)]
pub enum NewerMessages {
    These(Vec<Message>),
    /// A server from before that question sends the room as it is.
    WholeRoom(Vec<Message>),
    /// The server does not know that message here any more, or more came than fits one page.
    LoadTheRoom,
}

#[derive(Deserialize)]
struct MessagesResponse {
    messages: Vec<MessageResponse>,
    #[serde(default, alias = "hasMore")]
    has_more: bool,
}

#[derive(Deserialize)]
struct MessageResponse {
    id: String,
    channel_id: String,
    #[serde(default)]
    user_id: serde_json::Value,
    #[serde(default)]
    username: String,
    #[serde(default)]
    content: String,
    #[serde(default)]
    message_type: String,
    #[serde(default)]
    created_at: i64,
    #[serde(default, rename = "createdAt")]
    created_at_camel: Option<i64>,
    #[serde(default)]
    encrypted: bool,
    #[serde(default)]
    files: Vec<serde_json::Value>,
}

impl MessageResponse {
    fn into_message(self) -> Message {
        let uid = match &self.user_id {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            _ => String::new(),
        };
        let file_names = self
            .files
            .iter()
            .filter_map(|f| {
                f.get("fileName")
                    .or_else(|| f.get("fileUrl"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            })
            .collect();
        let encrypted = self.encrypted || is_ciphertext(&self.content);
        Message {
            id: self.id,
            channel_id: self.channel_id,
            sender_id: uid.parse::<i64>().unwrap_or(0),
            sender_name: if !self.username.is_empty() {
                self.username
            } else {
                uid
            },
            text: self.content,
            timestamp: self.created_at_camel.unwrap_or(self.created_at),
            message_type: self.message_type,
            encrypted,
            failed: false,
            file_names,
        }
    }
}

/// Member-visible privacy contract for the whole server (GET /api/privacy).
#[derive(Debug, Clone, Deserialize)]
pub struct PrivacySummary {
    #[serde(default)]
    pub confidentiality: String,
    #[serde(default, rename = "e2eeAvailable")]
    pub e2ee_available: bool,
    #[serde(default, rename = "privateContentAutomation")]
    pub private_content_automation: bool,
    #[serde(default, rename = "reportsPreserveEvidence")]
    pub reports_preserve_evidence: bool,
    #[serde(default, rename = "analyticsScope")]
    pub analytics_scope: String,
    #[serde(default, rename = "externalProcessing")]
    pub external_processing: String,
}

/// Member-visible privacy facts for one channel (GET /api/privacy/channels/{id}).
#[derive(Debug, Clone, Deserialize)]
pub struct ChannelPrivacy {
    /// Server retention label: `live`, `forever`, `24h`, `30d`, …
    #[serde(default)]
    pub retention: String,
    /// `server_readable` or `operator_blind_e2ee` — the server's own words.
    #[serde(default)]
    pub confidentiality: String,
    #[serde(default)]
    pub e2ee: bool,
    #[serde(default, rename = "privateConversation")]
    pub private_conversation: bool,
}

#[derive(Deserialize)]
struct RegisteredUserRow {
    #[serde(default, rename = "userId")]
    user_id: i64,
    #[serde(default)]
    username: String,
    #[serde(default, rename = "profilePicture")]
    profile_picture: Option<String>,
    #[serde(default)]
    color: Option<String>,
}

#[derive(Deserialize)]
struct DashboardStatsResponse {
    overview: StatsOverview,
    #[serde(default)]
    extra: serde_json::Value,
}

#[derive(Deserialize)]
struct StatsOverview {
    #[serde(default, rename = "totalUsers")]
    total_users: u64,
    #[serde(default, rename = "onlineUsers")]
    online_users: u64,
    #[serde(default, rename = "bannedUsers")]
    banned_users: u64,
    #[serde(default, rename = "mutedUsers")]
    muted_users: u64,
    #[serde(default, rename = "totalChannels")]
    total_channels: u64,
    #[serde(default, rename = "totalRoles")]
    total_roles: u64,
    #[serde(default, rename = "totalEmojis")]
    total_emojis: u64,
    #[serde(default, rename = "totalMessages")]
    total_messages: u64,
    #[serde(default, rename = "openReports")]
    open_reports: u64,
}

impl ApiClient {
    pub fn new(base_url: &str) -> Self {
        let client = Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_default();
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            client,
            token: None,
            device_proof: None,
        }
    }

    pub fn set_device_proof(&mut self, proof: Option<String>) {
        self.device_proof = proof;
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn set_token(&mut self, token: String) {
        self.token = Some(token);
    }

    pub fn has_token(&self) -> bool {
        self.token.is_some()
    }

    pub fn clear_token(&mut self) {
        self.token = None;
    }

    #[cfg(test)]
    pub(crate) fn token_for_test(&self) -> Option<&str> {
        self.token.as_deref()
    }

    fn auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        if let Some(ref t) = self.token {
            req.bearer_auth(t)
        } else {
            req
        }
    }

    /// The request that ends this client's sign-in on the server. None when
    /// there is no token, so there is no sign-in to end.
    fn logout_request(&self) -> Option<reqwest::RequestBuilder> {
        self.token.as_ref()?;
        let url = format!("{}/api/auth/logout", self.base_url);
        Some(self.auth(self.client.post(&url)))
    }

    /// Tell the server to end this sign-in. Gives up after 5 seconds so a
    /// slow or unreachable server cannot hold the terminal for long.
    pub async fn logout(&self) -> Result<()> {
        let req = self
            .logout_request()
            .ok_or_else(|| anyhow::anyhow!("not signed in"))?;
        let resp = req
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await?;
        let status = resp.status();
        if status.is_success() {
            Ok(())
        } else if status == reqwest::StatusCode::UNAUTHORIZED {
            anyhow::bail!("server did not end the sign-in ({status})");
        } else {
            anyhow::bail!("server returned {status}");
        }
    }

    pub async fn health(&self) -> Result<String> {
        let url = format!("{}/health", self.base_url);
        let resp = self.client.get(&url).send().await?;
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        if status.is_success() {
            Ok(if body.trim().is_empty() {
                "ok".into()
            } else {
                body.chars().take(200).collect()
            })
        } else {
            anyhow::bail!("Server returned {status}: {body}");
        }
    }

    pub async fn login(&self, username: &str, password: &str) -> Result<LoginResult> {
        let url = format!("{}/api/auth/login", self.base_url);
        let mut request = self.client.post(&url).json(&LoginRequest {
            username: username.to_string(),
            password: password.to_string(),
        });
        if let Some(proof) = &self.device_proof {
            request = request.header("X-Wabi-Device-Proof", proof);
        }
        let resp = request.send().await?;

        if !resp.status().is_success() {
            // The caller says "Login failed" in front of it.
            anyhow::bail!(refusal_text(resp.text().await.unwrap_or_default()));
        }

        let data: LoginResponse = resp
            .json()
            .await
            .context("Failed to parse login response")?;
        let token = data
            .token
            .ok_or_else(|| anyhow::anyhow!("No token in response"))?;
        let (user_id, uname, role) = data
            .user
            .map(|u| (u.id, u.username, u.highest_role.or(u.highest_role_camel)))
            .unwrap_or((0, username.to_string(), None));
        Ok(LoginResult {
            token,
            user_id,
            username: uname,
            highest_role: role,
            device_proof: data.device_proof,
            staff_reset_at_ms: data.staff_password_reset.map(|reset| reset.at),
        })
    }

    pub async fn who_am_i(&self) -> Result<WhoAmI> {
        let url = format!("{}/api/user/me", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Server returned {}", resp.status());
        }
        resp.json().await.context("Failed to parse the current user")
    }

    pub async fn get_channels(&self) -> Result<Vec<Channel>> {
        let url = format!("{}/api/channels", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Channels request failed: {}", resp.status());
        }
        let data: ChannelsResponse = resp.json().await.context("Failed to parse channels")?;
        Ok(data
            .channels
            .into_iter()
            .map(|c| {
                let channel_type = if c.channel_type.is_empty() {
                    c.type_alt.unwrap_or_else(|| "text".into())
                } else {
                    c.channel_type
                };
                let kind = ChannelKind::from_type(&channel_type);
                Channel {
                    id: c.id,
                    name: c.name,
                    channel_type,
                    kind,
                    description: c.description,
                    position: c.position.unwrap_or(0),
                    parent_id: c.parent_id.or(c.parent_id_camel),
                }
            })
            .collect())
    }

    pub async fn get_messages(&self, channel_id: &str, limit: u32) -> Result<Vec<Message>> {
        let url = format!(
            "{}/api/messages/{}?limit={}",
            self.base_url, channel_id, limit
        );
        let resp = self.auth(self.client.get(&url)).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Messages request failed: {}", resp.status());
        }
        let data: MessagesResponse = resp.json().await.context("Failed to parse messages")?;

        Ok(data
            .messages
            .into_iter()
            .map(MessageResponse::into_message)
            .collect())
    }

    /// What was written after a message.
    pub async fn get_messages_after(&self, channel_id: &str, limit: u32, after: &str) -> Result<NewerMessages> {
        // The server gives message ids out itself; they need no escaping.
        let url = format!("{}/api/messages/{channel_id}?limit={limit}&after={after}", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(NewerMessages::LoadTheRoom);
        }
        if !resp.status().is_success() {
            anyhow::bail!("Messages request failed: {}", resp.status());
        }
        let data: MessagesResponse = resp.json().await.context("Failed to parse messages")?;
        let ignored = data.messages.iter().any(|m| m.id == after);
        let messages = data.messages.into_iter().map(MessageResponse::into_message).collect();
        Ok(match (ignored, data.has_more) {
            (true, _) => NewerMessages::WholeRoom(messages),
            (false, true) => NewerMessages::LoadTheRoom,
            (false, false) => NewerMessages::These(messages),
        })
    }

    /// Send a message. Returns the created message when the server echoed a
    /// parseable body (used to reconcile the optimistic local row); `None`
    /// means the send succeeded but the response shape was unexpected.
    pub async fn send_message(
        &self,
        channel_id: &str,
        text: &str,
        is_spoiler: bool,
    ) -> Result<Option<Message>> {
        let url = format!("{}/api/messages", self.base_url);
        let req = self.auth(self.client.post(&url)).json(&serde_json::json!({
            "channel_id": channel_id,
            "content": text,
            "message_type": "text",
            "is_spoiler": is_spoiler
        }));

        let resp = req.send().await?;
        if !resp.status().is_success() {
            let error = resp.text().await.unwrap_or_default();
            anyhow::bail!("Failed to send message: {error}");
        }
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        match serde_json::from_value::<MessageResponse>(body) {
            Ok(m) => Ok(Some(m.into_message())),
            Err(e) => {
                tracing::warn!("send response unparsed, falling back to reload: {e}");
                Ok(None)
            }
        }
    }

    pub async fn list_users(&self) -> Result<Vec<RegisteredUser>> {
        let url = format!("{}/api/users", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Users request failed: {}", resp.status());
        }
        // Accept either bare array or wrapped object
        let body: serde_json::Value = resp.json().await.context("parse users")?;
        let rows: Vec<RegisteredUserRow> = if let Some(arr) = body.as_array() {
            serde_json::from_value(serde_json::Value::Array(arr.clone()))?
        } else if let Some(users) = body.get("users") {
            serde_json::from_value(users.clone())?
        } else {
            serde_json::from_value(body)?
        };
        Ok(rows
            .into_iter()
            .map(|u| RegisteredUser {
                user_id: u.user_id,
                username: u.username,
                profile_picture: u.profile_picture,
                color: u.color.unwrap_or_else(|| "#6366f1".into()),
            })
            .collect())
    }

    pub async fn admin_stats(&self) -> Result<ServerStats> {
        let url = format!("{}/api/admin/stats", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if !resp.status().is_success() {
            let t = resp.text().await.unwrap_or_default();
            anyhow::bail!("Admin stats failed: {t}");
        }
        let data: DashboardStatsResponse = resp.json().await.context("parse admin stats")?;
        // Extended counters live in the server's `extra` object; tolerate
        // older servers that omit it.
        let extra: &serde_json::Value = &data.extra;
        let channels_by_kind = extra
            .get("channelsByKind")
            .and_then(|v| v.as_object())
            .map(|m| {
                let mut pairs: Vec<(String, u64)> = m
                    .iter()
                    .filter_map(|(k, v)| v.as_u64().map(|n| (k.clone(), n)))
                    .collect();
                pairs.sort_by(|a, b| b.1.cmp(&a.1));
                pairs
            })
            .unwrap_or_default();
        let u64_at = |key: &str| extra.get(key).and_then(|v| v.as_u64());
        Ok(ServerStats {
            total_users: data.overview.total_users,
            online_users: data.overview.online_users,
            banned_users: data.overview.banned_users,
            muted_users: data.overview.muted_users,
            total_channels: data.overview.total_channels,
            total_roles: data.overview.total_roles,
            total_emojis: data.overview.total_emojis,
            total_messages: data.overview.total_messages,
            open_reports: data.overview.open_reports,
            registered_users: u64_at("registeredUsers"),
            bot_users: u64_at("botUsers"),
            active_users: u64_at("activeUsers"),
            users_seen_24h: u64_at("usersSeenLast24h"),
            channels_by_kind,
        })
    }

    fn stepup_request(&self, password: &str) -> reqwest::Result<reqwest::Request> {
        let url = format!("{}/api/auth/stepup", self.base_url);
        self.auth(self.client.post(&url))
            .json(&serde_json::json!({ "password": password }))
            .build()
    }

    /// Re-prove the signed-in account's own password and receive a short-lived
    /// step-up token for the `X-Stepup-Token` header.
    pub async fn stepup(&self, password: &str) -> Result<String> {
        let resp = self.client.execute(self.stepup_request(password)?).await?;
        if !resp.status().is_success() {
            let t = resp.text().await.unwrap_or_default();
            anyhow::bail!("Step-up failed: {}", refusal_text(t));
        }
        let body: serde_json::Value = resp.json().await?;
        body.get("stepupToken")
            .and_then(|v| v.as_str())
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .ok_or_else(|| anyhow::anyhow!("The server did not return a step-up token"))
    }

    /// The server requires the acting admin's own step-up token and refuses
    /// temporary passwords, so neither is optional here.
    fn reset_password_request(
        &self,
        target_user_id: i64,
        new_password: &str,
        stepup_token: &str,
    ) -> reqwest::Result<reqwest::Request> {
        let url = format!("{}/api/admin/users/reset-password", self.base_url);
        self.auth(self.client.post(&url))
            .header("X-Stepup-Token", stepup_token)
            .json(&serde_json::json!({
                "targetUserId": target_user_id,
                "newPassword": new_password,
                "temporary": false
            }))
            .build()
    }

    pub async fn admin_reset_password(
        &self,
        target_user_id: i64,
        new_password: &str,
        stepup_token: &str,
    ) -> Result<()> {
        let resp = self
            .client
            .execute(self.reset_password_request(target_user_id, new_password, stepup_token)?)
            .await?;
        if !resp.status().is_success() {
            let t = resp.text().await.unwrap_or_default();
            anyhow::bail!("Reset password failed: {t}");
        }
        Ok(())
    }

    pub async fn admin_clear_lockout(&self, target_user_id: i64) -> Result<()> {
        let url = format!("{}/api/admin/users/clear-login-lockout", self.base_url);
        let resp = self
            .auth(self.client.post(&url))
            .json(&serde_json::json!({ "targetUserId": target_user_id }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let t = resp.text().await.unwrap_or_default();
            anyhow::bail!("Clear lockout failed: {}", refusal_text(t));
        }
        Ok(())
    }

    // -- Member-visible privacy contract --

    /// GET /api/privacy — server-wide summary. May 404 on older servers.
    pub async fn privacy_summary(&self) -> Result<PrivacySummary> {
        let url = format!("{}/api/privacy", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if !resp.status().is_success() {
            anyhow::bail!("Privacy summary failed: {}", resp.status());
        }
        resp.json().await.context("parse privacy summary")
    }

    /// GET /api/privacy/channels/{id} — retention label + confidentiality for
    /// one channel. 404 maps to Ok(None) (unknown channel or older server).
    pub async fn channel_privacy(&self, channel_id: &str) -> Result<Option<ChannelPrivacy>> {
        let url = format!("{}/api/privacy/channels/{channel_id}", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            anyhow::bail!("Channel privacy failed: {}", resp.status());
        }
        resp.json().await.map(Some).context("parse channel privacy")
    }

    // -- Lore: channel-as-repo setup + browsing --

    /// Parse a wire channel id (`ch_2f`) into the numeric id the lore API
    /// routes expect. Same contract as the web client's parseLoreChannelId.
    pub fn parse_channel_id(wire: &str) -> Option<i64> {
        wire.strip_prefix("ch_")
            .and_then(|hex| i64::from_str_radix(hex, 16).ok())
    }

    pub async fn create_channel(&self, name: &str, channel_type: &str) -> Result<Channel> {
        let url = format!("{}/api/channels", self.base_url);
        let resp = self
            .auth(self.client.post(&url))
            .json(&serde_json::json!({ "name": name, "channel_type": channel_type }))
            .send()
            .await?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            let err = body["error"].as_str().unwrap_or("unknown error");
            anyhow::bail!("Create channel failed ({status}): {err}");
        }
        let id = body["id"].as_str().unwrap_or_default().to_string();
        if id.is_empty() {
            anyhow::bail!("Create channel response missing id: {body}");
        }
        let ctype = body["type"]
            .as_str()
            .or_else(|| body["channel_type"].as_str())
            .unwrap_or(channel_type)
            .to_string();
        Ok(Channel {
            kind: ChannelKind::from_type(&ctype),
            id,
            name: body["name"].as_str().unwrap_or(name).to_string(),
            channel_type: ctype,
            description: None,
            position: 0,
            parent_id: None,
        })
    }

    pub async fn lore_health(&self) -> Result<serde_json::Value> {
        let url = format!("{}/api/addons/lore/health", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        let status = resp.status();
        let body: serde_json::Value = resp
            .json()
            .await
            .unwrap_or(serde_json::json!({ "status": "unparseable" }));
        if !status.is_success() {
            anyhow::bail!("Lore health check failed ({status})");
        }
        Ok(body)
    }

    /// GET /repos/{id} — 404 maps to Ok(None) (channel without a repo).
    pub async fn lore_get_repo(&self, channel_id: i64) -> Result<Option<LoreRepoInfo>> {
        let url = format!("{}/api/addons/lore/repos/{channel_id}", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            anyhow::bail!("Lore repo fetch failed ({status})");
        }
        Ok(Some(LoreRepoInfo::from_json(&body)))
    }

    pub async fn lore_create_repo(&self, channel_id: i64, repo_name: &str) -> Result<LoreRepoInfo> {
        let url = format!("{}/api/addons/lore/repos", self.base_url);
        let resp = self
            .auth(self.client.post(&url))
            .json(&serde_json::json!({ "channelId": channel_id, "repoName": repo_name }))
            .send()
            .await?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            let err = body["error"].as_str().unwrap_or("unknown error");
            anyhow::bail!("Lore repo create failed ({status}): {err}");
        }
        Ok(LoreRepoInfo::from_json(&body))
    }

    /// Import a git repo (URL or local path) into a channel's lore repo.
    /// The server adopts an empty auto-created repo; a repo with content 409s.
    pub async fn lore_import(
        &self,
        channel_id: i64,
        name: &str,
        upstream: &str,
    ) -> Result<LoreRepoInfo> {
        let url = format!("{}/api/addons/lore/repos/import", self.base_url);
        let resp = self
            .auth(self.client.post(&url))
            .json(&serde_json::json!({
                "channel_id": channel_id,
                "upstream_url": upstream,
                "name": name,
            }))
            .send()
            .await?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            let err = body["error"].as_str().unwrap_or("unknown error");
            anyhow::bail!("Lore import failed ({status}): {err}");
        }
        Ok(LoreRepoInfo::from_json(&body))
    }

    pub async fn lore_list_files(&self, channel_id: i64) -> Result<Vec<LoreFile>> {
        let url = format!("{}/api/addons/lore/repos/{channel_id}/files", self.base_url);
        let resp = self.auth(self.client.get(&url)).send().await?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            anyhow::bail!("Lore file list failed ({status})");
        }
        let mut files: Vec<LoreFile> = Vec::new();
        if let Some(arr) = body.as_array() {
            for f in arr {
                files.push(LoreFile {
                    path: f["path"].as_str().unwrap_or_default().to_string(),
                    size: f["size"].as_u64().unwrap_or(0),
                    status: f["status"].as_str().unwrap_or("clean").to_string(),
                });
            }
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    /// Stage a file (batch push) without committing — the whole batch is
    /// sealed with one `lore_snapshot` afterwards.
    pub async fn lore_stage(&self, channel_id: i64, repo_path: &str, bytes: Vec<u8>) -> Result<u64> {
        let path = encode_repo_path(repo_path);
        let url = format!(
            "{}/api/addons/lore/repos/{channel_id}/files/{path}?stageOnly=true",
            self.base_url
        );
        let resp = self
            .auth(self.client.put(&url))
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .timeout(upload_timeout(bytes.len()))
            .body(bytes)
            .send()
            .await?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            let err = body["error"].as_str().unwrap_or("unknown error");
            anyhow::bail!("stage {repo_path} failed ({status}): {err}");
        }
        Ok(body["file"]["size"].as_u64().unwrap_or(0))
    }

    /// Seal a staged batch with a single commit; returns the revision hash.
    pub async fn lore_snapshot(&self, channel_id: i64, message: &str) -> Result<String> {
        let url = format!("{}/api/addons/lore/repos/{channel_id}/snapshot", self.base_url);
        let resp = self
            .auth(self.client.post(&url))
            .json(&serde_json::json!({ "message": message }))
            .send()
            .await?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        if !status.is_success() {
            let err = body["error"].as_str().unwrap_or("unknown error");
            anyhow::bail!("Lore snapshot failed ({status}): {err}");
        }
        Ok(body["revision"]["hash"]
            .as_str()
            .unwrap_or_default()
            .to_string())
    }

    /// Download a file's bytes (head revision) — used for text previews.
    pub async fn lore_download(&self, channel_id: i64, repo_path: &str) -> Result<Vec<u8>> {
        let path = encode_repo_path(repo_path);
        let url = format!(
            "{}/api/addons/lore/repos/{channel_id}/files/{path}",
            self.base_url
        );
        let resp = self.auth(self.client.get(&url)).send().await?;
        let status = resp.status();
        if !status.is_success() {
            anyhow::bail!("download {repo_path} failed ({status})");
        }
        Ok(resp.bytes().await?.to_vec())
    }
}

/// What a file can take at the longest: the server lets it arrive as slowly as
/// 256 KB in 30 seconds and answers within five minutes after the last byte.
fn upload_timeout(bytes: usize) -> std::time::Duration {
    std::time::Duration::from_secs(360 + bytes as u64 / 8_000)
}

/// Percent-encode a repo path for a URL segment: keep `/` and unreserved
/// chars, escape everything else (spaces, `#`, `?`, non-ASCII, …).
fn encode_repo_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for b in path.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_gets_the_time_that_the_slowest_accepted_line_needs() {
        for bytes in [0usize, 18_000_000, 2_000_000_000] {
            let slowest = bytes as f64 / (256.0 * 1024.0) * 30.0 + 300.0;
            assert!(upload_timeout(bytes).as_secs_f64() > slowest);
        }
    }

    #[test]
    fn logout_request_posts_bearer_to_the_logout_route() {
        let mut api = ApiClient::new("http://h:1");
        api.set_token("T".into());
        let req = api
            .logout_request()
            .expect("a signed-in client builds a logout request")
            .build()
            .expect("build request");
        assert_eq!(req.method(), reqwest::Method::POST);
        assert_eq!(req.url().as_str(), "http://h:1/api/auth/logout");
        assert_eq!(
            req.headers()
                .get(reqwest::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok()),
            Some("Bearer T"),
            "the server ends the sign-in named by the bearer token"
        );

        let signed_out = ApiClient::new("http://h:1");
        assert!(
            signed_out.logout_request().is_none(),
            "without a token there is no sign-in to end"
        );
    }

    /// One-shot HTTP server on 127.0.0.1 that answers the first request
    /// with `reply` (or never answers when None). Returns its base URL.
    async fn one_shot_server(reply: Option<&'static str>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            match reply {
                Some(r) => {
                    let _ = sock.write_all(r.as_bytes()).await;
                    let _ = sock.shutdown().await;
                }
                None => {
                    // Hold the connection open without answering.
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    drop(sock);
                }
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn newer_messages_or_the_room_anew() {
        let ask = |reply| async move {
            let api = ApiClient::new(&one_shot_server(Some(reply)).await);
            api.get_messages_after("ch_1", 80, "m1").await.expect("an answer")
        };
        let ids = |rows: Vec<Message>| rows.into_iter().map(|m| m.id).collect::<Vec<_>>();
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n";
        let answer = |messages: &str, more: bool| -> &'static str {
            Box::leak(format!(r#"{head}{{"messages":[{messages}],"has_more":{more}}}"#).into_boxed_str())
        };
        let row = |id: &str| format!(r#"{{"id":"{id}","channel_id":"ch_1"}}"#);
        assert!(matches!(ask(answer(&row("m2"), false)).await, NewerMessages::These(rows) if ids(rows.clone()) == ["m2"]));
        assert!(matches!(ask(answer("", false)).await, NewerMessages::These(rows) if rows.is_empty()));
        assert!(matches!(ask(answer(&row("m2"), true)).await, NewerMessages::LoadTheRoom));
        let both = format!("{},{}", row("m1"), row("m2"));
        assert!(matches!(ask(answer(&both, true)).await, NewerMessages::WholeRoom(rows) if rows.len() == 2));
        assert!(matches!(ask("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await, NewerMessages::LoadTheRoom));
    }

    /// The server names a staff reset at sign-in until the member chooses a
    /// password of their own. Servers from before that send nothing.
    #[test]
    fn login_response_carries_staff_reset_notice() {
        let parse = |extra: &str| -> Option<i64> {
            serde_json::from_str::<LoginResponse>(&format!(
                r#"{{"token":"T","user":{{"id":1,"username":"member"}}{extra}}}"#
            ))
            .expect("a login answer")
            .staff_password_reset
            .map(|reset| reset.at)
        };
        assert_eq!(parse(r#","staffPasswordReset":{"at":1766000000000}"#), Some(1_766_000_000_000));
        assert_eq!(parse(r#","staffPasswordReset":null"#), None);
        assert_eq!(parse(""), None);
    }

    const TOO_MANY: &str = "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nRetry-After: 30\r\nConnection: close\r\n\r\n{\"error\":\"Too many wrong passwords were tried here. Wait 30 seconds, then try again.\",\"type\":\"TooManyAttempts\",\"retryAfter\":30}";

    #[tokio::test]
    async fn too_many_wrong_passwords_show_the_servers_sentence_with_the_wait() {
        let wait = "Too many wrong passwords were tried here. Wait 30 seconds, then try again.";
        let api = signed_in(&one_shot_server(Some(TOO_MANY)).await);
        assert_eq!(api.login("iris", "x").await.unwrap_err().to_string(), wait);
        let api = signed_in(&one_shot_server(Some(TOO_MANY)).await);
        assert_eq!(api.stepup("x").await.unwrap_err().to_string(), format!("Step-up failed: {wait}"));
    }

    #[test]
    fn a_refusal_without_a_sentence_is_shown_as_it_came() {
        assert_eq!(refusal_text("Bad gateway".into()), "Bad gateway");
        assert_eq!(refusal_text("{\"code\":1}".into()), "{\"code\":1}");
    }

    fn signed_in(base: &str) -> ApiClient {
        let mut api = ApiClient::new(base);
        api.set_token("T".into());
        api
    }

    #[tokio::test]
    async fn logout_succeeds_when_the_server_ends_the_sign_in() {
        let base =
            one_shot_server(Some("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"))
                .await;
        signed_in(&base).logout().await.expect("200 ends the sign-in");
    }

    #[tokio::test]
    async fn logout_reports_a_401_as_the_sign_in_not_ended() {
        let base = one_shot_server(Some(
            "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
        ))
        .await;
        let err = signed_in(&base).logout().await.expect_err("401 is not success");
        assert!(
            err.to_string().contains("did not end the sign-in"),
            "got: {err}"
        );
    }

    #[tokio::test]
    async fn logout_gives_up_on_a_silent_server_within_about_five_seconds() {
        let base = one_shot_server(None).await;
        let started = std::time::Instant::now();
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            signed_in(&base).logout(),
        )
        .await
        .expect("logout() must give up by itself before the outer 8s guard");
        assert!(res.is_err(), "a silent server is not a finished sign-out");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(7),
            "took {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn logout_without_a_token_sends_nothing() {
        let err = ApiClient::new("http://127.0.0.1:9")
            .logout()
            .await
            .expect_err("no token, no sign-in to end");
        assert!(err.to_string().contains("not signed in"), "got: {err}");
    }

    #[test]
    fn admin_reset_password_sends_own_stepup_and_never_temporary() {
        let api = ApiClient::new("http://127.0.0.1:3001");
        let req = api
            .reset_password_request(42, "new-secret-pw", "stepup-abc")
            .expect("build request");
        assert_eq!(req.url().path(), "/api/admin/users/reset-password");
        assert_eq!(
            req.headers()
                .get("x-stepup-token")
                .and_then(|v| v.to_str().ok()),
            Some("stepup-abc"),
            "the server refuses a reset without the caller's own step-up"
        );
        let body: serde_json::Value =
            serde_json::from_slice(req.body().and_then(|b| b.as_bytes()).expect("json body"))
                .unwrap();
        assert_eq!(body["targetUserId"], 42);
        assert_eq!(body["newPassword"], "new-secret-pw");
        // The server answers 400 to temporary:true.
        assert_eq!(body["temporary"], false);

        let stepup = api.stepup_request("own-pw").expect("build request");
        assert_eq!(stepup.url().path(), "/api/auth/stepup");
        let body: serde_json::Value =
            serde_json::from_slice(stepup.body().and_then(|b| b.as_bytes()).expect("json body"))
                .unwrap();
        assert_eq!(body, serde_json::json!({ "password": "own-pw" }));
    }

    #[test]
    fn channel_kind_parses_known_and_unknown_types() {
        assert_eq!(ChannelKind::from_type("text"), ChannelKind::Text);
        assert_eq!(ChannelKind::from_type("dm"), ChannelKind::Dm);
        assert_eq!(ChannelKind::from_type("group"), ChannelKind::Group);
        assert_eq!(ChannelKind::from_type("voice"), ChannelKind::Voice);
        assert_eq!(ChannelKind::from_type("stage"), ChannelKind::Stage);
        assert_eq!(ChannelKind::from_type("lore"), ChannelKind::Lore);
        assert_eq!(ChannelKind::from_type("category"), ChannelKind::Category);
        assert_eq!(
            ChannelKind::from_type("whiteboard"),
            ChannelKind::Whiteboard
        );
        assert_eq!(
            ChannelKind::from_type("announcement"),
            ChannelKind::Announcement
        );
        assert_eq!(ChannelKind::from_type("planning"), ChannelKind::Planning);
        assert_eq!(ChannelKind::from_type("wiki"), ChannelKind::Wiki);
        assert_eq!(ChannelKind::from_type("forum"), ChannelKind::Forum);
        assert_eq!(ChannelKind::from_type("gallery"), ChannelKind::Gallery);
        assert_eq!(ChannelKind::from_type("incident"), ChannelKind::Incident);
        assert_eq!(ChannelKind::from_type("reception"), ChannelKind::Reception);
        // Unknown and empty tolerate forward: never panic, never a Text lie.
        assert_eq!(ChannelKind::from_type("brand-new-kind"), ChannelKind::Other);
        assert_eq!(ChannelKind::from_type(""), ChannelKind::Other);
    }

    #[test]
    fn channel_kind_glyphs_and_text_like() {
        for kind in [
            ChannelKind::Stage,
            ChannelKind::Planning,
            ChannelKind::Reception,
            ChannelKind::Category,
        ] {
            // The list lines names up behind it.
            assert_eq!(crate::text::width(kind.glyph()), 1);
        }

        for text_like in [ChannelKind::Text, ChannelKind::Dm, ChannelKind::Group] {
            assert!(text_like.is_text_like());
        }
        for surface in [
            ChannelKind::Voice,
            ChannelKind::Stage,
            ChannelKind::Lore,
            ChannelKind::Whiteboard,
            ChannelKind::Category,
        ] {
            assert!(!surface.is_text_like(), "{surface:?} is not text-like");
        }
    }

    #[test]
    fn ciphertext_detection_matches_server_prefix() {
        assert!(is_ciphertext("wabi-e2ee-v1:eyJoZWxsby"));
        assert!(is_ciphertext(E2EE_MESSAGE_PREFIX));
        assert!(!is_ciphertext("hello world"));
        assert!(!is_ciphertext("WABI-E2EE-V1:not-uppercase"));
        assert!(!is_ciphertext(""));
    }

    #[test]
    fn slugify_matches_server_contract() {
        assert_eq!(slugify("Hello World!"), "hello-world");
        assert_eq!(slugify("My Repo: v2"), "my-repo-v2");
        assert_eq!(slugify("---"), "");
        assert_eq!(slugify(""), "");
        assert_eq!(slugify("ch 2"), "ch-2");
        // Non-ASCII letters are separators, same as the server's ascii
        // filter; separator runs collapse to a single dash.
        assert_eq!(slugify("Ünïcode"), "n-code");
        // Leading/trailing separators don't survive.
        assert_eq!(slugify("  trim  me  "), "trim-me");
    }

    #[test]
    fn encode_repo_path_escapes_but_keeps_slashes() {
        assert_eq!(encode_repo_path("docs/readme.md"), "docs/readme.md");
        assert_eq!(encode_repo_path("a b/c#d?e"), "a%20b/c%23d%3Fe");
        assert_eq!(encode_repo_path("tilde~under_score-dot"), "tilde~under_score-dot");
        assert_eq!(encode_repo_path("ünï"), "%C3%BCn%C3%AF");
    }

    #[test]
    fn parse_channel_id_reads_hex_wire_ids() {
        assert_eq!(ApiClient::parse_channel_id("ch_2f"), Some(47));
        assert_eq!(ApiClient::parse_channel_id("ch_0"), Some(0));
        assert_eq!(ApiClient::parse_channel_id("plainly-text"), None);
        assert_eq!(ApiClient::parse_channel_id("ch_zz"), None);
    }

    #[test]
    fn message_response_parses_snake_and_camel_and_flags() {
        let raw = serde_json::json!({
            "id": "m1",
            "channel_id": "ch_1",
            "user_id": "user-9",
            "username": "avery",
            "content": "wabi-e2ee-v1:opaque",
            "message_type": "text",
            "createdAt": 1_700,
            "encrypted": false,
            "files": [{ "fileName": "plan.pdf", "fileSize": 3 }],
        });
        let msg: Message = serde_json::from_value::<MessageResponse>(raw)
            .expect("parse")
            .into_message();
        // Prefix alone marks ciphertext, even when `encrypted` is false.
        assert!(msg.encrypted);
        assert_eq!(msg.timestamp, 1_700);
        assert_eq!(msg.file_names, vec!["plan.pdf".to_string()]);
        assert!(!msg.failed);
    }
}
