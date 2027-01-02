//! Server Center APIs: moderation inbox, deterministic safety rules, privacy policy and storage inspection.
//!
//! Reports preserve explicitly submitted evidence, safety rules are literal and
//! local, privacy choices are explicit, and destructive storage deletion is owner-only.

use std::{collections::{HashMap, HashSet}, path::{Path as FsPath, PathBuf}, sync::Arc};

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::RwLock;

use crate::{auth_extractor::AuthUser, error::AppError, guest_departure::Departure, member_ai::StaffRefusal, state::{AppState, PeerAction}};
use wabidb::engine::wabi_store::WabiStore;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyMatch { Contains, Equals, StartsWith, EndsWith }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafetyAction { Flag, Delete, Warn, Timeout, Ban }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyRule {
    pub id: String,
    pub enabled: bool,
    pub name: String,
    pub pattern: String,
    pub r#match: SafetyMatch,
    pub case_sensitive: bool,
    pub action: SafetyAction,
    pub timeout_minutes: Option<u32>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyPolicy {
    pub enabled: bool,
    pub rules: Vec<SafetyRule>,
    pub default_flag_channel_id: Option<String>,
}
impl Default for SafetyPolicy {
    fn default() -> Self { Self { enabled: false, rules: Vec::new(), default_flag_channel_id: None } }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyPolicy {
    pub default_retention: String,
    pub private_content_automation: bool,
    pub analytics_mode: String,
    pub external_processing: String,
    pub report_evidence_preservation: String,
    #[serde(default)] pub report_evidence_days: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommunityRules {
    pub text: String,
    pub revision: u64,
    pub require_ack_before_posting: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RaidMode { pub until: Option<String> }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityRole {
    pub id: String,
    pub name: String,
    #[serde(default)] pub description: String,
    /// Members may give themselves this role in Welcome. False: only staff
    /// give or take it. Roles stored before this field existed were all
    /// self-chosen, so a missing value means true.
    #[serde(default = "self_assignable_default")] pub self_assignable: bool,
    /// Its name and holders are shown only to its holders and to staff. A role
    /// members may pick is never hidden: they have to see it to pick it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")] pub hidden: bool,
}
fn self_assignable_default() -> bool { true }
impl CommunityRole {
    fn is_hidden(&self) -> bool { self.hidden && !self.self_assignable }
}

/// Listed roles on one server. A school needs one for each class.
pub(crate) const MAX_LISTED_ROLES: usize = 256;
/// Listed roles one person holds.
const MAX_ROLES_HELD: usize = 64;
/// Rooms that ask for a listed role.
pub(crate) const MAX_ROLE_ROOMS: usize = 2048;

/// One emoji on one message that gives a listed role to whoever reacts with it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReactionRoleRule { pub emoji_id: String, pub role_id: String }

/// The role reactions set up on one message.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReactionRoleMessage { pub channel_id: String, pub rules: Vec<ReactionRoleRule> }
impl Default for PrivacyPolicy {
    fn default() -> Self {
        Self {
            default_retention: "24h".into(),
            private_content_automation: false,
            analytics_mode: "off".into(),
            external_processing: "none".into(),
            report_evidence_preservation: "explicit_report".into(),
            report_evidence_days: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportStatus { Open, Reviewing, Resolved, Dismissed }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaffComment {
    pub id: String,
    pub author_user_id: i64,
    pub author_username: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaseActionKind { ServerBan, ChannelBan, ChannelTimeout, LiftServerBan, LiftChannelBan, LiftChannelTimeout }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseAction {
    pub id: String,
    pub kind: CaseActionKind,
    pub actor_user_id: i64,
    pub actor_username: String,
    pub target_user_id: i64,
    pub reason: String,
    pub created_at: String,
    pub expires_at: Option<String>,
    /// Pending survives a crash between the case journal and restriction file.
    /// Staff must inspect a pending entry rather than assuming the action failed.
    pub outcome: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModerationReport {
    pub id: String,
    pub source: String,
    pub channel_id: String,
    pub message_id: String,
    pub message_snapshot: String,
    #[serde(default)] pub evidence_deleted_at: Option<String>,
    #[serde(default)] pub evidence_expires_at: Option<String>,
    pub message_was_deleted: bool,
    pub author_user_id: u64,
    pub author_username: String,
    pub reporter_user_id: i64,
    pub reporter_username: String,
    pub reason: String,
    pub comment: Option<String>,
    pub created_at: String,
    pub status: ReportStatus,
    pub assigned_to_user_id: Option<i64>,
    pub assigned_to_username: Option<String>,
    pub resolution: Option<String>,
    pub staff_comments: Vec<StaffComment>,
    #[serde(default)] pub actions: Vec<CaseAction>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ServerCenterData {
    #[serde(default)] safety: SafetyPolicy,
    #[serde(default)] privacy: PrivacyPolicy,
    #[serde(default)] reports: Vec<ModerationReport>,
    #[serde(default)] community_rules: CommunityRules,
    #[serde(default)] rules_acknowledged: HashMap<i64, u64>,
    #[serde(default)] raid_mode: RaidMode,
    #[serde(default)] channel_min_roles: HashMap<String, String>,
    #[serde(default)] community_roles: Vec<CommunityRole>,
    #[serde(default)] community_roles_revision: u64,
    #[serde(default)] channel_community_roles: HashMap<String, String>,
    /// More roles that open a room, beside the one above; any one of them is enough.
    /// Apart, so that an older version reads the file and asks for the first role only:
    /// fewer people get in, never more.
    #[serde(default)] channel_extra_roles: HashMap<String, Vec<String>>,
    /// Announcement channel → the AIs the owner or an admin lets post in it. An older
    /// version ignores the list and drops it at its next save: fewer post, never more.
    #[serde(default)] announcement_ais: HashMap<String, Vec<AnnouncementAi>>,
    #[serde(default)] member_community_roles: HashMap<i64, Vec<String>>,
    #[serde(default)] welcome_pending: std::collections::HashSet<i64>,
    /// The owner of this new server has not finished or skipped the first-time
    /// set-up. A file without it is a server that was set up already.
    #[serde(default)] owner_setup_pending: bool,
    /// New members are told that staff still give them a role, and staff see who has none.
    #[serde(default)] wait_for_role: bool,
    /// Message id → the role reactions on it.
    #[serde(default)] reaction_roles: HashMap<String, ReactionRoleMessage>,
    /// Timeouts ended from a profile, the newest last. An older version ignores
    /// this list and drops it at its next save.
    #[serde(default)] member_actions: Vec<MemberAction>,
    /// Report id → the files its message had. Beside the reports and not in
    /// them: whoever knows a file's name may be able to open it, and staff are
    /// sent the reports.
    #[serde(default)] report_files: HashMap<String, Vec<String>>,
}

/// An AI that may post in an Announcement channel, and the fingerprint of the key it was
/// picked with. With a new key, or switched off, it is not on the list any more.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct AnnouncementAi { bot_user_id: u64, key: String }

/// What staff did to a member outside a report.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemberAction {
    id: String,
    kind: String,
    actor_user_id: i64,
    actor_username: String,
    target_user_id: i64,
    created_at: String,
    lifted_count: usize,
    /// As in `CaseAction`: pending survives a crash before the change was saved.
    outcome: String,
}
const MAX_MEMBER_ACTIONS: usize = 1000;

pub(crate) struct ServerCenterStore {
    path: PathBuf,
    data: ServerCenterData,
    /// The file that `data` was read from or saved to.
    file: Option<FileStamp>,
}

/// Tells whether a file is still the same one, without reading it: its size, when it was
/// changed, and its number on the disk, which each save of this server changes.
#[derive(Debug, PartialEq, Eq)]
struct FileStamp { len: u64, changed: Option<std::time::SystemTime>, number: u64 }
impl FileStamp {
    fn of(file: &std::fs::Metadata) -> Self {
        #[cfg(unix)] let number = std::os::unix::fs::MetadataExt::ino(file);
        #[cfg(not(unix))] let number = 0;
        Self { len: file.len(), changed: file.modified().ok(), number }
    }
}

impl ServerCenterStore {
    pub(crate) fn load(path: PathBuf) -> Self {
        let file = std::fs::metadata(&path).ok().as_ref().map(FileStamp::of);
        let data = match std::fs::read(&path) {
            Ok(bytes) => parse_data(&bytes)
                .expect("Server Center data is damaged; preserve server_center.json and restore a matching backup"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => ServerCenterData::default(),
            Err(error) => panic!("Server Center data is unreadable; preserve server_center.json and restore a matching backup: {error}"),
        };
        Self { path, data, file }
    }

    /// Whether the file is the one in memory. Not when somebody changed or damaged it by
    /// hand while the server runs.
    fn is_what_the_file_says(&self) -> bool {
        match std::fs::metadata(&self.path) {
            Ok(file) => self.file.as_ref() == Some(&FileStamp::of(&file)),
            Err(error) => self.file.is_none() && error.kind() == std::io::ErrorKind::NotFound,
        }
    }

    fn persist(&mut self) -> anyhow::Result<()> {
        // The start asks the same of this file, so nothing else is ever written.
        validate_server_center_data(&self.data)?;
        // Readers wait for this store until the change is complete.
        crate::room_news::changed();
        crate::seen_files::before_a_save(&self.path)?;
        use std::io::Write;
        if let Some(parent) = self.path.parent() { std::fs::create_dir_all(parent)?; }
        let bytes = serde_json::to_vec_pretty(&self.data)?;
        let parent = self.path.parent().ok_or_else(|| anyhow::anyhow!("server center data path has no parent"))?;
        let temporary = parent.join(format!(".server-center-{}.tmp", uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&temporary)?;
        let result = (|| -> anyhow::Result<FileStamp> {
            file.write_all(&bytes)?; file.sync_all()?;
            let stamp = FileStamp::of(&file.metadata()?);
            drop(file);
            std::fs::rename(&temporary, &self.path)?; Ok(stamp)
        })();
        match result {
            Ok(stamp) => { self.file = Some(stamp); Ok(()) }
            Err(error) => { let _ = std::fs::remove_file(&temporary); Err(error) }
        }
    }

    fn expire_evidence(&mut self) -> anyhow::Result<usize> {
        let now = chrono::Utc::now();
        let before = self.data.clone();
        let mut expired = 0;
        for report in &mut self.data.reports {
            if report.evidence_deleted_at.is_some() || report.message_snapshot.is_empty() { continue; }
            let Some(until) = report.evidence_expires_at.as_deref() else { continue; };
            if chrono::DateTime::parse_from_rfc3339(until)? <= now {
                report.message_snapshot.clear();
                report.evidence_deleted_at = Some(now.to_rfc3339());
                expired += 1;
            }
        }
        // The names of its files are evidence too, also without any words.
        let ended = |report: &ModerationReport| report.evidence_deleted_at.is_some() || report.evidence_expires_at.as_deref()
            .and_then(|until| chrono::DateTime::parse_from_rfc3339(until).ok()).is_some_and(|until| until <= now);
        for report in self.data.reports.iter().filter(|report| ended(report)) {
            if self.data.report_files.remove(&report.id).is_some() { expired += 1; }
        }
        if expired > 0 {
            if let Err(error) = self.persist() {
                self.data = before;
                return Err(error);
            }
        }
        Ok(expired)
    }
}

pub fn validate_sidecar(data_dir: &str) -> anyhow::Result<()> {
    let path = PathBuf::from(data_dir).join("server_center.json");
    match std::fs::read(path) {
        Ok(bytes) => validate_server_center_data(&parse_data(&bytes)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// The parts this server always writes as an object. A list in their place reads
/// as "nothing chosen", which would open closed rooms and switch word filters off.
const OBJECTS: &[&str] = &["communityRules", "safety", "privacy", "raidMode", "channelMinRoles", "channelCommunityRoles"];

fn parse_data(bytes: &[u8]) -> serde_json::Result<ServerCenterData> {
    let value: Value = crate::sidecar_store::from_object(bytes)?;
    if OBJECTS.iter().any(|part| value.get(part).is_some_and(|value| !value.is_object())) {
        return Err(serde::de::Error::custom("a part of the file has the wrong shape"));
    }
    serde_json::from_value(value)
}

impl ServerCenterData {
    /// The listed roles that open a room. Holding one is enough; none means the room asks for none.
    fn room_roles<'a>(&'a self, room: &str) -> impl Iterator<Item = &'a String> + 'a {
        self.channel_community_roles.get(room).into_iter()
            .chain(self.channel_extra_roles.get(room).into_iter().flatten())
    }

    fn set_room_roles(&mut self, room: &str, roles: &[String]) {
        self.channel_community_roles.remove(room);
        self.channel_extra_roles.remove(room);
        if let Some((first, more)) = roles.split_first() {
            self.channel_community_roles.insert(room.to_owned(), first.clone());
            if !more.is_empty() { self.channel_extra_roles.insert(room.to_owned(), more.to_vec()); }
        }
    }

    /// Every room that asks for a role, with all the roles that open it.
    fn all_room_roles(&self) -> HashMap<String, Vec<String>> {
        self.channel_community_roles.keys().map(|room| (room.clone(), self.room_roles(room).cloned().collect())).collect()
    }
}

fn validate_server_center_data(data: &ServerCenterData) -> anyhow::Result<()> {
    anyhow::ensure!(data.privacy.report_evidence_days.is_none_or(|days| matches!(days, 1 | 7 | 30 | 90)),
        "Server Center report evidence lifetime is invalid; preserve server_center.json and restore a matching backup");
    if let Some(until) = data.raid_mode.until.as_deref() {
        chrono::DateTime::parse_from_rfc3339(until)
            .map_err(|error| anyhow::anyhow!("Server Center raid expiry is invalid; preserve server_center.json and restore a matching backup: {error}"))?;
    }
    for report in &data.reports {
        if let Some(until) = report.evidence_expires_at.as_deref() {
            chrono::DateTime::parse_from_rfc3339(until)
                .map_err(|error| anyhow::anyhow!("Report evidence expiry is invalid; preserve server_center.json and restore a matching backup: {error}"))?;
        }
    }
    anyhow::ensure!(data.channel_min_roles.iter().all(|(channel, role)|
        !channel.is_empty() && matches!(role.as_str(), "member" | "moderator" | "admin")),
        "Server Center channel role policy is invalid; preserve server_center.json and restore a matching backup");
    anyhow::ensure!(data.community_roles.len() <= MAX_LISTED_ROLES, "Too many community roles in Server Center data");
    let mut role_ids = std::collections::HashSet::new();
    for role in &data.community_roles {
        anyhow::ensure!(role.id.starts_with("community-") && role.id.len() <= 80
            && role.id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-'),
            "Invalid community role ID in Server Center data");
        anyhow::ensure!(!role.name.trim().is_empty() && role.name.chars().count() <= 40
            && role.description.chars().count() <= 240,
            "Invalid community role label in Server Center data");
        anyhow::ensure!(role_ids.insert(role.id.as_str()), "Duplicate community role in Server Center data");
    }
    anyhow::ensure!(data.channel_community_roles.iter().all(|(channel, role)|
        !channel.is_empty() && role_ids.contains(role.as_str())),
        "Invalid channel community role policy in Server Center data");
    anyhow::ensure!(data.channel_extra_roles.iter().all(|(channel, more)| {
        let mut seen = std::collections::HashSet::new();
        data.channel_community_roles.contains_key(channel) && !more.is_empty()
            && data.room_roles(channel).all(|role| role_ids.contains(role.as_str()) && seen.insert(role.as_str()))
    }), "Invalid channel role list in Server Center data");
    anyhow::ensure!(data.announcement_ais.iter().all(|(channel, ais)| {
        let mut seen = std::collections::HashSet::new();
        !channel.is_empty() && ais.len() <= MAX_ANNOUNCEMENT_AIS
            && ais.iter().all(|ai| ai.bot_user_id > 0 && ai.key.len() == 64 && seen.insert(ai.bot_user_id))
    }), "Invalid announcement AI list in Server Center data");
    anyhow::ensure!(data.member_community_roles.iter().all(|(user, roles)|
        *user > 0 && roles.len() <= MAX_ROLES_HELD && roles.iter().all(|role| role_ids.contains(role.as_str()))),
        "Invalid member community roles in Server Center data");
    anyhow::ensure!(data.welcome_pending.iter().all(|user| *user > 0),
        "Invalid welcome marker in Server Center data");
    anyhow::ensure!(data.reaction_roles.len() <= MAX_REACTION_ROLE_MESSAGES
        && data.reaction_roles.iter().all(|(message, entry)| !message.is_empty() && !entry.channel_id.is_empty()
            && (1..=MAX_REACTION_ROLE_RULES).contains(&entry.rules.len())
            && entry.rules.iter().all(|rule| !rule.emoji_id.is_empty() && role_ids.contains(rule.role_id.as_str()))),
        "Invalid role reactions in Server Center data");
    Ok(())
}

pub async fn channel_min_role(state: &AppState, channel_id: &str) -> Option<String> {
    state.server_center.read().await.data.channel_min_roles.get(channel_id).cloned()
}

/// Who can open a room, in the words of its settings: the lowest rank, and the
/// roles of which one is enough. A hidden role has no name here (`None`). Both
/// empty: everybody. Third, the ids of all those roles: not for anybody to see.
pub async fn who_opens_room(state: &AppState, channel_id: &str) -> (Option<String>, Vec<Option<String>>, Vec<String>) {
    let guard = state.server_center.read().await;
    let roles = guard.data.room_roles(channel_id)
        .map(|id| guard.data.community_roles.iter().find(|role| role.id == *id && !role.hidden).map(|role| role.name.clone())).collect();
    (guard.data.channel_min_roles.get(channel_id).cloned(), roles, guard.data.room_roles(channel_id).cloned().collect())
}

/// Breakouts are created under the shared membership writer. Save their
/// parent's role gates before any roster is moved or room is published.
pub(crate) async fn inherit_channel_gates(state: &AppState, parent: &str, children: &[String]) -> anyhow::Result<()> {
    let mut guard = state.server_center.write().await;
    let before = guard.data.clone();
    let minimum = guard.data.channel_min_roles.get(parent).cloned();
    let community: Vec<String> = guard.data.room_roles(parent).cloned().collect();
    for child in children {
        if let Some(role) = &minimum { guard.data.channel_min_roles.insert(child.clone(), role.clone()); }
        else { guard.data.channel_min_roles.remove(child); }
        guard.data.set_room_roles(child, &community);
    }
    if let Err(error) = guard.persist() {
        guard.data = before;
        return Err(error);
    }
    Ok(())
}

pub(crate) async fn evict_inherited_voice_policy(io: &socketioxide::SocketIo, state: &AppState, user_id: Option<i64>, before: &crate::room_news::RoomsSeen) {
    // Existing breakouts dynamically inherit Voice parent policy. Revoke
    // receive rooms while the shared admission writer still fences new media.
    match state.wdb.list_channels(None).await {
        Ok(channels) => for child in channels.into_iter().filter(|child|
            child.channel_kind == wabidb::domain::ChannelKind::Voice && child.parent_id.is_some()) {
            if let Some(user_id) = user_id {
                if !matches!(crate::channel_access::channel_role_allows(state, user_id, &child.channel_id).await, Ok(true)) {
                    crate::socketio::evict_channel_user_seen(io, state, &child.channel_id, user_id, before).await;
                }
            } else {
                crate::socketio::evict_channel_disallowed(io, state, &child.channel_id, before).await;
            }
        },
        Err(_) => for socket in io.sockets() {
            let _ = socket.emit("auth-revoked", &json!({ "reason": "Channel policy enforcement unavailable" }));
            crate::socketio::cut_off(socket);
        },
    }
}

pub async fn channel_community_role_allows(state: &AppState, user_id: i64, channel_id: &str) -> bool {
    let guard = state.server_center.read().await;
    let mut asked = guard.data.room_roles(channel_id).peekable();
    if asked.peek().is_none() { return true; }
    let held = guard.data.member_community_roles.get(&user_id);
    asked.any(|role| held.is_some_and(|held| held.contains(role)))
}

/// Whether one of the community roles that open a room is one that members pick for themselves.
pub(crate) async fn channel_role_can_be_picked(state: &AppState, channel_id: &str) -> bool {
    let guard = state.server_center.read().await;
    let pickable = guard.data.room_roles(channel_id)
        .any(|asked| guard.data.community_roles.iter().any(|role| role.self_assignable && role.id == *asked));
    pickable
}

pub async fn community_role_exists(state: &AppState, role_id: &str) -> bool {
    state.server_center.read().await.data.community_roles.iter().any(|role| role.id == role_id)
}

const MAX_REACTION_ROLE_MESSAGES: usize = 100;
const MAX_REACTION_ROLE_RULES: usize = 20;

/// Role reactions only ever give roles a member may pick for themselves.
/// Drop the rules of a role that left the list or became staff-given.
fn prune_reaction_roles(data: &mut ServerCenterData) {
    let pickable: std::collections::HashSet<String> = data.community_roles.iter()
        .filter(|role| role.self_assignable).map(|role| role.id.clone()).collect();
    for entry in data.reaction_roles.values_mut() { entry.rules.retain(|rule| pickable.contains(&rule.role_id)); }
    data.reaction_roles.retain(|_, entry| !entry.rules.is_empty());
}

pub async fn gated_channel_ids(state: &AppState) -> Vec<String> {
    let guard = state.server_center.read().await;
    guard.data.channel_min_roles.keys().chain(guard.data.channel_community_roles.keys()).cloned().collect()
}

/// The rooms somebody can lose when their roles change.
pub(crate) async fn role_bound_rooms(state: &AppState) -> Vec<String> {
    let mut rooms = gated_channel_ids(state).await;
    rooms.extend(crate::socketio::breakout_ids(state).await);
    rooms
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let store = state.server_center.clone();
    Router::new()
        .route("/privacy", get(get_privacy).put(put_privacy))
        .route("/safety", get(get_safety).put(put_safety))
        .route("/reports", get(list_reports).post(create_report))
        .route("/reports/mine", get(list_my_reports))
        .route("/reports/{report_id}/comment", post(add_staff_comment))
        .route("/reports/{report_id}/status", put(update_report_status))
        .route("/reports/{report_id}/action", post(apply_report_action))
        .route("/reports/{report_id}/evidence", delete(delete_report_evidence))
        .route("/rules", get(get_community_rules).put(put_community_rules))
        .route("/rules/ack", post(ack_community_rules))
        .route("/raid-mode", get(get_raid_mode).put(put_raid_mode))
        .route("/bans", get(list_account_bans))
        .route("/channel-gates", get(list_channel_gates))
        .route("/channel-gates/{channel_id}", put(set_channel_gate))
        .route("/announcement-ais/{channel_id}", get(get_announcement_ais).put(put_announcement_ais))
        .route("/ai-spaces", get(list_ai_spaces))
        .route("/ai-spaces/{channel_id}", get(get_ai_space).put(put_ai_space))
        .route("/ai-spaces-changes", get(list_ai_space_changes))
        .route("/ai-spaces-default", put(put_ai_spaces_default))
        .route("/ai-spaces/reset", post(reset_ai_spaces))
        .route("/community-roles", get(list_community_roles).put(put_community_roles))
        .route("/reception", get(get_reception))
        .route("/reception/complete", post(complete_reception))
        .route("/owner-setup/done", post(finish_owner_setup))
        .nest("/community-setup", super::community_setup::routes())
        .route("/reception/roles", put(put_my_community_roles))
        .route("/role-holders", get(list_role_holders))
        .route("/members/{user_id}/roles", put(put_member_roles))
        .route("/waiting-members", get(get_waiting_members).put(put_waiting_members))
        .route("/members/{user_id}/timeouts", get(get_member_timeouts))
        .route("/members/{user_id}/timeouts/lift", post(lift_member_timeouts))
        .route("/ai-accounts/{bot_user_id}/remove-from-room", post(super::member_ai::remove_from_room))
        .route("/reaction-roles/{message_id}", put(put_reaction_roles))
        .route("/storage", get(list_storage))
        .route("/storage/{filename}", delete(delete_storage_file))
        .layer(Extension(store)).with_state(state)
}

pub(crate) fn spawn_evidence_expiry_loop(
    store: &Arc<RwLock<ServerCenterStore>>,
    operations: crate::instance_operations::InstanceOperations,
) {
    let weak_store = Arc::downgrade(store);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(3600));
        loop {
            interval.tick().await;
            let Some(store) = weak_store.upgrade() else { break; };
            let result = operations
                .run(async {
                    let mut guard = store.write().await;
                    guard.expire_evidence()
                })
                .await;
            if let Err(error) = result {
                tracing::error!(%error, "report evidence expiry could not be saved");
            }
        }
    });
}

fn json_error(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "error": message }))).into_response()
}

pub(super) async fn staff_auth(headers: &HeaderMap, state: &Arc<AppState>) -> Result<(i64, String), Response> {
    let auth = crate::api::payments::authenticate_account(headers, state).await?;
    if auth.is_guest || !is_staff(state, auth.user_id).await { return Err(json_error(StatusCode::FORBIDDEN, "Staff access required")); }
    Ok((auth.user_id, auth.username))
}

/// Moderators, admins and the owner. For a registered person, not a guest or a bot.
pub(super) async fn is_staff(state: &AppState, user_id: i64) -> bool {
    state.is_admin(user_id).await
        || matches!(state.get_user_highest_role(user_id).await.to_ascii_lowercase().as_str(), "mod" | "moderator")
}

async fn get_privacy(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    Json(json!({ "policy": store.read().await.data.privacy.clone() })).into_response()
}

pub(super) fn is_default_retention(label: &str) -> bool {
    matches!(label, "live" | "1h" | "24h" | "7d" | "30d" | "forever")
}

/// What the owner of a new server chose with their account, before there is a room.
pub(super) async fn save_first_default_retention(state: &AppState, label: &str) -> anyhow::Result<()> {
    let mut guard = state.server_center.write().await;
    let before = std::mem::replace(&mut guard.data.privacy.default_retention, label.to_owned());
    if let Err(error) = guard.persist() { guard.data.privacy.default_retention = before; return Err(error); }
    Ok(())
}

async fn put_privacy(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(policy): Json<PrivacyPolicy>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    if !is_default_retention(&policy.default_retention) {
        return json_error(StatusCode::BAD_REQUEST, "Unknown default retention value");
    }
    if !matches!(policy.analytics_mode.as_str(), "off" | "local_aggregate") {
        return json_error(StatusCode::BAD_REQUEST, "Unknown analytics mode");
    }
    if !matches!(policy.external_processing.as_str(), "none" | "declared_integrations") {
        return json_error(StatusCode::BAD_REQUEST, "Unknown external processing mode");
    }
    if policy.report_evidence_preservation != "explicit_report" {
        return json_error(StatusCode::BAD_REQUEST, "Reported evidence must remain explicit");
    }
    if policy.report_evidence_days.is_some_and(|days| !matches!(days, 1 | 7 | 30 | 90)) {
        return json_error(StatusCode::BAD_REQUEST, "Choose manual, 1, 7, 30, or 90 days for new report evidence");
    }
    let mut guard = store.write().await;
    let before = guard.data.clone();
    guard.data.privacy = policy.clone();
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist Server Center privacy policy");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Could not save privacy policy");
    }
    drop(guard);
    if let Some(io) = state.socket_io() {
        let _ = io.broadcast().emit("privacy-policy-updated", &json!({
            "privateContentAutomation": policy.private_content_automation,
            "analyticsMode": policy.analytics_mode,
            "externalProcessing": policy.external_processing,
        })).await;
    }
    Json(json!({ "policy": policy })).into_response()
}

async fn get_safety(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    Json(json!({ "policy": store.read().await.data.safety.clone() })).into_response()
}

async fn put_safety(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(mut policy): Json<SafetyPolicy>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    if policy.rules.len() > 250 { return json_error(StatusCode::BAD_REQUEST, "Safety rules are limited to 250 entries"); }
    for rule in &mut policy.rules {
        rule.name = rule.name.trim().chars().take(80).collect();
        rule.pattern = rule.pattern.trim().chars().take(500).collect();
        rule.reason = rule.reason.as_ref().map(|s| s.trim().chars().take(280).collect()).filter(|s: &String| !s.is_empty());
        if rule.id.trim().is_empty() { rule.id = uuid::Uuid::new_v4().to_string(); }
        if rule.pattern.is_empty() { return json_error(StatusCode::BAD_REQUEST, "Every enabled safety rule needs a match value"); }
        if matches!(rule.action, SafetyAction::Timeout) {
            if rule.timeout_minutes.unwrap_or(0) == 0 { rule.timeout_minutes = Some(10); }
            if rule.timeout_minutes.is_some_and(|minutes| u64::from(minutes) > MAX_TIMEOUT_MINUTES) {
                return json_error(StatusCode::BAD_REQUEST, "Choose a timeout from 1 minute to 7 days");
            }
        }
    }
    let mut guard = store.write().await;
    let before = guard.data.clone();
    guard.data.safety = policy.clone();
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist Server Center safety policy");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Could not save safety rules");
    }
    Json(json!({ "policy": policy })).into_response()
}

fn needs_rules_acknowledgement(data: &ServerCenterData, user_id: i64) -> bool {
    data.community_rules.require_ack_before_posting
        && !data.community_rules.text.trim().is_empty()
        && data.rules_acknowledged.get(&user_id).copied().unwrap_or(0) < data.community_rules.revision
}

pub async fn rules_required_for_post(state: &AppState, user_id: i64) -> anyhow::Result<bool> {
    as_it_is_now(state, |data| needs_rules_acknowledgement(data, user_id)).await
}

async fn get_community_rules(
    auth: AuthUser, Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    let guard = store.read().await;
    Json(json!({
        "rules": guard.data.community_rules,
        "acknowledgedRevision": guard.data.rules_acknowledged.get(&auth.user_id).copied().unwrap_or(0),
        "needsAcknowledgement": needs_rules_acknowledgement(&guard.data, auth.user_id),
    })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutCommunityRulesInput { text: String, require_ack_before_posting: bool, material_change: bool }

async fn put_community_rules(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(input): Json<PutCommunityRulesInput>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let text = input.text.trim().to_string();
    if text.chars().count() > 12_000 { return json_error(StatusCode::BAD_REQUEST, "Rules must be at most 12,000 characters"); }
    if input.require_ack_before_posting && text.is_empty() {
        return json_error(StatusCode::BAD_REQUEST, "Add rules before requiring acknowledgement");
    }
    let mut guard = store.write().await;
    let before = guard.data.clone();
    let changed = guard.data.community_rules.text != text;
    let newly_required = input.require_ack_before_posting && !guard.data.community_rules.require_ack_before_posting;
    let revision = if (changed && (input.material_change || guard.data.community_rules.revision == 0)) || newly_required {
        guard.data.community_rules.revision.saturating_add(1)
    } else { guard.data.community_rules.revision };
    guard.data.community_rules = CommunityRules { text, revision, require_ack_before_posting: input.require_ack_before_posting };
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist community rules");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Rules could not be saved");
    }
    let rules = guard.data.community_rules.clone();
    drop(guard);
    if let Some(io) = state.socket_io() {
        let _ = io.broadcast().emit("community-rules-updated", &json!({ "revision": rules.revision })).await;
    }
    Json(json!({ "rules": rules })).into_response()
}

#[derive(Debug, Deserialize)]
struct RulesAckInput { revision: u64 }

async fn ack_community_rules(
    auth: AuthUser, Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(input): Json<RulesAckInput>,
) -> Response {
    let mut guard = store.write().await;
    if guard.data.community_rules.text.trim().is_empty() || input.revision != guard.data.community_rules.revision {
        return json_error(StatusCode::CONFLICT, "Rules changed; read the current version before continuing");
    }
    let before = guard.data.clone();
    guard.data.rules_acknowledged.insert(auth.user_id, input.revision);
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist rules acknowledgement");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Acknowledgement could not be saved");
    }
    Json(json!({ "acknowledgedRevision": input.revision })).into_response()
}

pub fn raid_mode_active(data_dir: &str) -> anyhow::Result<bool> {
    let data = read_server_center_data(data_dir)?;
    match data.raid_mode.until {
        Some(until) => Ok(chrono::DateTime::parse_from_rfc3339(&until)? > chrono::Utc::now()),
        None => Ok(false),
    }
}

async fn get_raid_mode(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if let Err(resp) = staff_auth(&headers, &state).await { return resp; }
    let raid_mode = store.read().await.data.raid_mode.clone();
    Json(json!({ "active": raid_mode.until.as_deref().and_then(|until| chrono::DateTime::parse_from_rfc3339(until).ok()).is_some_and(|until| until > chrono::Utc::now()), "until": raid_mode.until })).into_response()
}

async fn list_account_bans(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(resp) = staff_auth(&headers, &state).await { return resp; }
    let Some(blacklist) = state.get_blacklist().await else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Ban enforcement unavailable");
    };
    Json(json!({ "userIds": blacklist.active_user_ban_ids().await })).into_response()
}

async fn list_channel_gates(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let guard = store.read().await;
    Json(json!({ "minRoles": guard.data.channel_min_roles, "roleIds": guard.data.all_room_roles() })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChannelGateInput {
    min_role: Option<String>,
    /// The listed roles that open the room; one of them is enough. Left out by older
    /// apps: the room keeps the ones it has.
    role_ids: Option<Vec<String>>,
}

/// The lowest roles a room can ask for.
pub(super) const GATE_ROLES: [&str; 3] = ["member", "moderator", "admin"];
const STAFF_ONLY_AND_ROLE: &str = "Remove the room's required role before making this a staff-only room";

/// Which listed roles may open `room`, before they are saved.
fn check_room_roles(data: &ServerCenterData, room: Option<&str>, min_role: Option<&str>, roles: &[String]) -> Result<(), &'static str> {
    if roles.is_empty() { return Ok(()); }
    if matches!(min_role, Some("moderator" | "admin")) { return Err(STAFF_ONLY_AND_ROLE); }
    let mut seen = std::collections::HashSet::new();
    if !roles.iter().all(|role| seen.insert(role.as_str()) && data.community_roles.iter().any(|listed| listed.id == *role)) {
        return Err("Choose only roles from the current list");
    }
    let new_room = !room.is_some_and(|room| data.channel_community_roles.contains_key(room));
    if new_room && data.channel_community_roles.len() >= MAX_ROLE_ROOMS { return Err("Too many role-gated rooms"); }
    Ok(())
}

/// A folder too: its gate says who sees the folder and its name. It says nothing
/// about the rooms in it, which each have their own.
pub(super) fn can_be_gated(kind: wabidb::domain::ChannelKind) -> bool {
    !crate::channel_access::is_conversation(kind) && kind != wabidb::domain::ChannelKind::Reception
}

/// Store a new room with `make`, together with who may open it and its AI mark. A
/// room gets its number when it is stored, so these cannot be saved before it.
/// Every list and every way into a room asks this store for the role; it is held
/// here from before the room is there until all are saved, so nobody sees the
/// room without them. When one cannot be saved, there is no room. The caller
/// has checked the choices and holds the membership gate for reading.
/// `folders` are the folders the room stands in, the nearest first: the room is
/// for the same people as the first of them that is closed to some. It is empty
/// when somebody said who the room is for. Answers the room, its lowest role and its listed roles.
pub(super) async fn make_room<F, Fut>(
    state: &AppState, actor: i64, min_role: Option<&str>, role_ids: &[String], folders: &[String], ai_space: Option<crate::ai_spaces::SpaceMode>, make: F,
) -> Result<(String, Option<String>, Vec<String>), crate::error::AppError>
where F: FnOnce(Arc<crate::adapter::WdbAdapter>) -> Fut, Fut: std::future::Future<Output = wabidb::error::Result<String>> {
    if min_role.is_none() && role_ids.is_empty() && ai_space.is_none() && folders.is_empty() { return Ok((make(state.wdb.clone()).await?, None, Vec::new())); }
    let mut store = state.server_center.write().await;
    let closed = folders.iter().find(|folder| store.data.channel_min_roles.contains_key(*folder) || store.data.channel_community_roles.contains_key(*folder));
    let (min_role, role_ids) = match closed {
        Some(folder) => (store.data.channel_min_roles.get(folder).cloned(), store.data.room_roles(folder).cloned().collect()),
        None => (min_role.map(str::to_owned), role_ids.to_vec()),
    };
    // A role can have been removed since the form was opened.
    check_room_roles(&store.data, None, min_role.as_deref(), &role_ids).map_err(|why| crate::error::AppError::BadRequest(why.into()))?;
    let room = make(state.wdb.clone()).await?;
    let not_saved = async {
        if let Some(role) = &min_role { store.data.channel_min_roles.insert(room.clone(), role.clone()); }
        if !role_ids.is_empty() {
            store.data.set_room_roles(&room, &role_ids);
            // An older role editor must not save over it.
            store.data.community_roles_revision = store.data.community_roles_revision.saturating_add(1);
        }
        if min_role.is_some() || !role_ids.is_empty() { store.persist().map_err(|error| error.to_string())?; }
        if let Some(mode) = ai_space {
            let channel = state.wdb.get_channel(&room).await.map_err(|error| error.to_string())?.ok_or("the room is not there")?;
            let (parents, now) = (crate::ai_spaces::voice_parents(state, &channel).await, crate::ai_spaces::now_micros());
            crate::ai_spaces::update(&state.config.data_dir, |spaces| match &parents {
                Ok(parents) => spaces.with_room_mark(&room, parents, Some(mode), actor, now),
                Err(_) => spaces.with_mark_on_closed_room(&room, Some(mode), actor, now),
            }).map_err(|error| format!("{error:?}"))?;
        }
        Ok::<(), String>(())
    }.await;
    let Err(error) = not_saved else { return Ok((room, min_role, role_ids)) };
    tracing::error!(%error, "a new room was taken back: who may open it could not be saved");
    // Not shown to anybody meanwhile. The role stays in the way if this fails too.
    if let Err(cleanup) = state.wdb.delete_channel(&room, actor as u64).await {
        tracing::error!(%room, %cleanup, "a room whose role could not be saved could not be removed");
        store.data.set_room_roles(&room, &[]);
        store.data.channel_min_roles.insert(room, "admin".into());
    } else if store.data.channel_min_roles.remove(&room).is_some() | store.data.channel_community_roles.contains_key(&room) {
        store.data.set_room_roles(&room, &[]);
        if let Err(error) = store.persist() { tracing::warn!(%error, "the role of a room that was not made stays in the settings file"); }
    }
    Err(crate::error::AppError::ServiceUnavailable("Who may open the room could not be saved, so it was not made".into()))
}

// ─── For a community set-up (`api::community_setup`) ────────────────────────

/// What a set-up compares its blueprint with, and what it must find unchanged.
pub(super) struct AccessNow {
    pub roles: Vec<CommunityRole>,
    pub revision: u64,
    pub min_roles: std::collections::BTreeMap<String, String>,
    pub listed_roles: std::collections::BTreeMap<String, Vec<String>>,
    pub wait_for_role: bool,
}

pub(super) async fn access_now(state: &AppState) -> AccessNow {
    let guard = state.server_center.read().await;
    AccessNow {
        roles: guard.data.community_roles.clone(),
        revision: guard.data.community_roles_revision,
        min_roles: guard.data.channel_min_roles.clone().into_iter().collect(),
        listed_roles: guard.data.all_room_roles().into_iter().collect(),
        wait_for_role: guard.data.wait_for_role,
    }
}

fn not_saved(error: anyhow::Error) -> crate::error::AppError {
    tracing::error!(%error, "a community set-up could not save roles or gates");
    crate::error::AppError::ServiceUnavailable("Roles and access could not be saved. Nothing was opened; try to go on".into())
}

/// All roles of a set-up in one save. Those that are there already, by id, are
/// from before an interruption. `expected`: nobody changed the list meanwhile.
pub(super) async fn add_setup_roles(state: &AppState, roles: Vec<CommunityRole>, wait_for_role: bool, expected: Option<u64>) -> Result<(), crate::error::AppError> {
    let mut guard = state.server_center.write().await;
    if expected.is_some_and(|revision| revision != guard.data.community_roles_revision) {
        return Err(crate::error::AppError::Conflict("Roles changed since the preview. Look at a new preview first".into()));
    }
    let before = guard.data.clone();
    for role in roles {
        if !guard.data.community_roles.iter().any(|there| there.id == role.id) { guard.data.community_roles.push(role); }
    }
    guard.data.wait_for_role |= wait_for_role;
    if guard.data.community_roles.len() == before.community_roles.len() && guard.data.wait_for_role == before.wait_for_role { return Ok(()); }
    guard.data.community_roles_revision = guard.data.community_roles_revision.saturating_add(1);
    let saved = validate_server_center_data(&guard.data).and_then(|()| guard.persist());
    if let Err(error) = saved { guard.data = before; return Err(not_saved(error)); }
    Ok(())
}

/// Who may open a room: its staff minimum and its listed role. Never both.
pub(super) struct Gate { pub room: String, pub min_role: Option<&'static str>, pub listed_role: Option<String> }

fn set_gates(data: &mut ServerCenterData, gates: &[Gate]) -> bool {
    let mut changed = false;
    for gate in gates {
        let minimum = gate.min_role.map(str::to_owned);
        if data.channel_min_roles.get(&gate.room) != minimum.as_ref() {
            match minimum { Some(role) => data.channel_min_roles.insert(gate.room.clone(), role), None => data.channel_min_roles.remove(&gate.room) };
            changed = true;
        }
        if !data.room_roles(&gate.room).eq(gate.listed_role.iter()) {
            data.set_room_roles(&gate.room, gate.listed_role.as_slice());
            changed = true;
        }
    }
    // An older role editor must not save over it.
    if changed { data.community_roles_revision = data.community_roles_revision.saturating_add(1); }
    changed
}

fn save_gates(guard: &mut ServerCenterStore, gates: &[Gate]) -> Result<(), crate::error::AppError> {
    let before = guard.data.clone();
    if !set_gates(&mut guard.data, gates) { return Ok(()); }
    let saved = validate_server_center_data(&guard.data).and_then(|()| guard.persist());
    if let Err(error) = saved { guard.data = before; return Err(not_saved(error)); }
    Ok(())
}

/// The gates of all new rooms in one save, while every one of them is closed.
pub(super) async fn save_setup_gates(state: &AppState, gates: &[Gate]) -> Result<(), crate::error::AppError> {
    save_gates(&mut *state.server_center.write().await, gates)
}

/// Open one new room with `open`. Its gate is looked at again first and held
/// until the room is open, so it never opens with another one.
pub(super) async fn open_setup_room<Fut>(state: &AppState, gate: Gate, open: impl FnOnce() -> Fut) -> Result<(), crate::error::AppError>
where Fut: std::future::Future<Output = wabidb::error::Result<()>> {
    let mut guard = state.server_center.write().await;
    save_gates(&mut guard, std::slice::from_ref(&gate))?;
    open().await?;
    Ok(())
}

/// Take back what a set-up saved for rooms that are gone, and its roles that
/// nobody holds and no room asks for.
pub(super) async fn drop_setup_access(state: &AppState, rooms: &[String], roles: &[String], stop_waiting: bool) -> Result<(), crate::error::AppError> {
    let mut guard = state.server_center.write().await;
    let before = guard.data.clone();
    for room in rooms {
        guard.data.channel_min_roles.remove(room);
        guard.data.set_room_roles(room, &[]);
    }
    let in_use: HashSet<String> = guard.data.channel_community_roles.values()
        .chain(guard.data.channel_extra_roles.values().flatten())
        .chain(guard.data.member_community_roles.values().flatten())
        .chain(guard.data.reaction_roles.values().flat_map(|entry| entry.rules.iter().map(|rule| &rule.role_id))).cloned().collect();
    guard.data.community_roles.retain(|role| !roles.contains(&role.id) || in_use.contains(&role.id));
    if stop_waiting { guard.data.wait_for_role = false; }
    guard.data.community_roles_revision = guard.data.community_roles_revision.saturating_add(1);
    if let Err(error) = guard.persist() { guard.data = before; return Err(not_saved(error)); }
    Ok(())
}

async fn set_channel_gate(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(channel_id): Path<String>,
    Json(input): Json<ChannelGateInput>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let role = input.min_role.as_deref().filter(|value| !value.is_empty());
    if role.is_some_and(|value| !GATE_ROLES.contains(&value)) {
        return json_error(StatusCode::BAD_REQUEST, "Choose no gate, member, moderator, or admin");
    }
    let channel = match state.wdb.get_channel(&channel_id).await {
        Ok(Some(channel)) if can_be_gated(channel.channel_kind) => channel,
        Ok(Some(_)) => return json_error(StatusCode::BAD_REQUEST, "Choose an ordinary room; conversations and Welcome use separate access rules"),
        // A missing DM id answers like an existing conversation, so staff
        // cannot learn who has a DM with whom.
        Ok(None) if channel_id.starts_with("dm-") => return json_error(StatusCode::BAD_REQUEST, "Choose an ordinary room; conversations and Welcome use separate access rules"),
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "Channel not found"),
        Err(error) => { tracing::error!(%error, "channel gate lookup failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Channel access could not be checked"); }
    };
    // Who sees the room until now, worked out before anybody has to wait.
    let io = state.socket_io();
    let mut rooms = vec![channel_id.clone()];
    if channel.channel_kind == wabidb::domain::ChannelKind::Voice { rooms.extend(crate::socketio::breakout_ids(&state).await); }
    let before = crate::socketio::note_rooms(&state, &io, None, &rooms).await;
    let _membership = state.membership_gate.write().await;
    let before = crate::socketio::confirm_note(before, &state, &io, &rooms).await;
    let _message_commit = state.retention_policy_lock.write().await;
    let mut told_to_all = false;
    let (role_ids, revision) = {
        let mut guard = store.write().await;
        let had: Vec<String> = guard.data.room_roles(&channel_id).cloned().collect();
        let roles = input.role_ids.as_ref().unwrap_or(&had);
        if let Err(why) = check_room_roles(&guard.data, Some(&channel_id), role, roles) {
            return json_error(StatusCode::BAD_REQUEST, why);
        }
        let before = guard.data.clone();
        if *roles != had {
            // Roles that members pick themselves are how others find the room in Welcome.
            told_to_all = guard.data.community_roles.iter().any(|listed| listed.self_assignable && (had.contains(&listed.id) || roles.contains(&listed.id)));
            guard.data.set_room_roles(&channel_id, roles);
            // An older role editor sends the whole list of rooms back: it has to load it again.
            guard.data.community_roles_revision = guard.data.community_roles_revision.saturating_add(1);
        }
        if let Some(role) = role { guard.data.channel_min_roles.insert(channel_id.clone(), role.into()); }
        else { guard.data.channel_min_roles.remove(&channel_id); }
        if let Err(error) = guard.persist() {
            guard.data = before;
            tracing::error!(%error, "channel access policy could not be saved");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "Channel access policy could not be saved; reopen the channel");
        }
        (guard.data.room_roles(&channel_id).cloned().collect::<Vec<_>>(), guard.data.community_roles_revision)
    };
    if let (Some(io), Some(before)) = (&io, &before) {
        crate::socketio::evict_channel_disallowed(io, &state, &channel.channel_id, before).await;
        if channel.channel_kind == wabidb::domain::ChannelKind::Voice {
            evict_inherited_voice_policy(io, &state, None, before).await;
        }
    }
    drop(_message_commit);
    drop(_membership);
    if let (true, Some(io)) = (told_to_all, &io) {
        // Names no room, as when the role list is saved.
        let _ = io.broadcast().emit("channel-access-policy-updated", &json!({ "communityRolesRevision": revision })).await;
    }
    if let (Some(io), Some(before)) = (&io, &before) {
        // Whoever had the room or gets it. To anybody else nothing changed.
        crate::socketio::emit_to_viewers_of_change(io, &state, before, &channel_id, "channel-access-policy-updated",
            &json!({ "channelId": channel_id })).await;
    }
    Json(json!({ "channelId": channel_id, "minRole": role, "roleIds": role_ids })).into_response()
}

// ─── AIs that post in an Announcement channel ───────────────────────────────
//
// The owner's exception of 28 December 2026 to answer 14. It lets a picked AI write chat
// posts in that one channel and nothing else; `channel_access::require_bot_poster` is the
// only place that asks.

const MAX_ANNOUNCEMENT_AIS: usize = 32;

/// Whether this AI, with the key it is using now, was picked for this channel. An error
/// when the list cannot be read: then nobody is on it.
pub(crate) async fn posts_announcements(state: &AppState, bot: u64, key: &str, channel_id: &str) -> anyhow::Result<bool> {
    as_it_is_now(state, |data| data.announcement_ais.get(channel_id)
        .is_some_and(|ais| ais.iter().any(|ai| ai.bot_user_id == bot && ai.key == key))).await
}

/// An AI that is taken out of the channel is off its list too, so that letting it in
/// again does not bring the permission back. Call it under the membership writer.
pub(crate) async fn forget_announcement_ai(state: &AppState, bot: u64, channel_id: &str) -> anyhow::Result<()> {
    let mut guard = state.server_center.write().await;
    let Some(before) = guard.data.announcement_ais.get(channel_id).filter(|ais| ais.iter().any(|ai| ai.bot_user_id == bot)).cloned() else { return Ok(()) };
    let left = before.iter().filter(|ai| ai.bot_user_id != bot).cloned().collect();
    set_announcement_ais(&mut guard.data, channel_id, left);
    if let Err(error) = guard.persist() {
        set_announcement_ais(&mut guard.data, channel_id, before);
        return Err(error);
    }
    Ok(())
}

/// Let one AI post in this Announcement channel, with the key it has now: what
/// `put_announcement_ais` does for a pick in the settings of the channel. The caller has
/// made sure that it is one of the server's own. Call it under the membership writer.
pub(crate) async fn pick_announcement_ai(state: &AppState, bot: u64, channel_id: &str) -> anyhow::Result<()> {
    let key = state.bot_registry.fingerprint(bot).await.ok_or_else(|| anyhow::anyhow!("this AI is switched off"))?;
    let mut guard = state.server_center.write().await;
    let before = guard.data.announcement_ais.get(channel_id).cloned().unwrap_or_default();
    let mut next: Vec<_> = before.iter().filter(|ai| ai.bot_user_id != bot).cloned().collect();
    next.push(AnnouncementAi { bot_user_id: bot, key });
    anyhow::ensure!(next.len() <= MAX_ANNOUNCEMENT_AIS, "too many AIs post in this channel");
    set_announcement_ais(&mut guard.data, channel_id, next);
    if let Err(error) = guard.persist() {
        set_announcement_ais(&mut guard.data, channel_id, before);
        return Err(error);
    }
    Ok(())
}

/// The lists of channels that were deleted. One that stays lets nobody post: its channel
/// is gone. So a failed save is only noted.
pub(crate) async fn forget_announcement_channels(state: &AppState, channel_ids: &[String]) {
    let mut guard = state.server_center.write().await;
    let before = guard.data.announcement_ais.clone();
    guard.data.announcement_ais.retain(|channel, _| !channel_ids.contains(channel));
    if guard.data.announcement_ais == before { return; }
    if let Err(error) = guard.persist() {
        guard.data.announcement_ais = before;
        tracing::warn!(%error, "the announcement AI list of a deleted channel could not be removed");
    }
}

fn set_announcement_ais(data: &mut ServerCenterData, channel_id: &str, ais: Vec<AnnouncementAi>) {
    if ais.is_empty() { data.announcement_ais.remove(channel_id); } else { data.announcement_ais.insert(channel_id.to_owned(), ais); }
}

async fn require_announcement_channel(state: &AppState, channel_id: &str) -> Result<(), Response> {
    match state.wdb.get_channel(channel_id).await {
        Ok(Some(channel)) if channel.channel_kind == wabidb::domain::ChannelKind::Announcement => Ok(()),
        // A DM id gets one answer, whether there is one or not.
        Ok(None) if !channel_id.starts_with("dm-") => Err(json_error(StatusCode::NOT_FOUND, "Channel not found")),
        Ok(_) => Err(json_error(StatusCode::BAD_REQUEST, "Only an announcement channel has this list")),
        Err(error) => { tracing::error!(%error, "announcement AI room lookup failed"); Err(json_error(StatusCode::SERVICE_UNAVAILABLE, "The channel could not be read")) }
    }
}

/// The server's own AIs that are in this channel, with the fingerprint of their key. No
/// member's AI: its keeper could write there through it. None that is switched off.
async fn announcement_candidates(state: &AppState, channel_id: &str) -> anyhow::Result<Vec<(u64, String, String)>> {
    let mut ais = Vec::new();
    for (bot, name) in room_bots(state, channel_id).await? {
        if !matches!(state.member_ais.of(bot), Ok(None)) { continue; }
        if let Some(key) = state.bot_registry.fingerprint(bot).await { ais.push((bot, name, key)); }
    }
    ais.sort_by_key(|(id, name, _)| (name.to_lowercase(), *id));
    Ok(ais)
}

fn announcement_ais_json(channel_id: &str, candidates: &[(u64, String, String)], listed: &[AnnouncementAi]) -> Value {
    let rows: Vec<Value> = candidates.iter().map(|(id, name, key)| json!({
        "id": id, "name": name, "allowed": listed.iter().any(|ai| ai.bot_user_id == *id && ai.key == *key),
    })).collect();
    json!({ "channelId": channel_id, "ais": rows })
}

/// GET /announcement-ais/{channel_id}: which AIs can be picked for this channel and
/// which are, for the owner and admins.
async fn get_announcement_ais(State(state): State<Arc<AppState>>, headers: HeaderMap, Path(channel_id): Path<String>) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    state.member_ais.refresh();
    if let Err(resp) = require_announcement_channel(&state, &channel_id).await { return resp; }
    let read = async {
        let candidates = announcement_candidates(&state, &channel_id).await?;
        let listed = as_it_is_now(&state, |data| data.announcement_ais.get(&channel_id).cloned().unwrap_or_default()).await?;
        anyhow::Ok(announcement_ais_json(&channel_id, &candidates, &listed))
    };
    match read.await {
        Ok(answer) => Json(answer).into_response(),
        Err(error) => { tracing::error!(%error, "announcement AI list could not be read"); json_error(StatusCode::SERVICE_UNAVAILABLE, "The list could not be read") }
    }
}

/// What changes, not the whole list: a screen that was opened before an AI lost its place
/// does not give it back.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnnouncementAisInput {
    #[serde(default)] add: Vec<u64>,
    #[serde(default)] remove: Vec<u64>,
}

/// PUT /announcement-ais/{channel_id}, for the owner and admins. An AI's key is no sign-in
/// here, so no AI sets this for itself or for another one.
async fn put_announcement_ais(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(channel_id): Path<String>, Json(input): Json<AnnouncementAisInput>,
) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if input.add.len() + input.remove.len() > 2 * MAX_ANNOUNCEMENT_AIS || input.add.iter().any(|id| input.remove.contains(id)) {
        return json_error(StatusCode::BAD_REQUEST, "Send each AI once");
    }
    state.member_ais.refresh();
    // A post holds the reader from its check to its commit, so none lands after this.
    let membership = state.membership_gate.write().await;
    if !state.is_admin(actor).await { return json_error(StatusCode::FORBIDDEN, "Only the owner and admins can choose who posts here"); }
    if let Err(resp) = require_announcement_channel(&state, &channel_id).await { return resp; }
    let candidates = match announcement_candidates(&state, &channel_id).await {
        Ok(candidates) => candidates,
        Err(error) => { tracing::error!(%error, "announcement AI candidates could not be read"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The AIs of this channel could not be read"); }
    };
    let mut events = Vec::new();
    let listed = {
        let mut guard = store.write().await;
        let before = guard.data.announcement_ais.get(&channel_id).cloned().unwrap_or_default();
        let mut next = before.clone();
        next.retain(|ai| !input.remove.contains(&ai.bot_user_id));
        for id in &input.add {
            let Some((_, _, key)) = candidates.iter().find(|(bot, _, _)| bot == id) else {
                return json_error(StatusCode::BAD_REQUEST, "Pick one of the server's own AIs that is in this channel and switched on");
            };
            next.retain(|ai| ai.bot_user_id != *id);
            next.push(AnnouncementAi { bot_user_id: *id, key: key.clone() });
        }
        if next.len() > MAX_ANNOUNCEMENT_AIS { return json_error(StatusCode::BAD_REQUEST, "Too many AIs in this list"); }
        if next != before {
            set_announcement_ais(&mut guard.data, &channel_id, next.clone());
            if let Err(error) = guard.persist() {
                set_announcement_ais(&mut guard.data, &channel_id, before);
                tracing::error!(%error, "announcement AI list could not be saved");
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "The list could not be saved");
            }
            events.extend(next.iter().filter(|ai| !before.contains(ai)).map(|ai| (ai.bot_user_id, "announcements_allowed")));
            events.extend(before.iter().filter(|ai| !next.iter().any(|kept| kept.bot_user_id == ai.bot_user_id)).map(|ai| (ai.bot_user_id, "announcements_removed")));
        }
        next
    };
    drop(membership);
    for (bot, event) in events {
        state.bot_policy.record(crate::bot_policy::AuditEvent::new(bot, event).channel(&channel_id).actor(actor)).await;
    }
    Json(announcement_ais_json(&channel_id, &candidates, &listed)).into_response()
}

// ─── Human spaces and AI spaces (`crate::ai_spaces`) ────────────────────────

const AI_SPACES_UNREADABLE: &str = "Room AI settings cannot be read; the owner can reset them";

/// The bots among a room's members, by id and name, without those that are switched
/// off: they read and write nothing. Members already see which accounts are bots.
async fn room_bots(state: &AppState, channel_id: &str) -> anyhow::Result<Vec<(u64, String)>> {
    let (mut bots, off) = (Vec::new(), state.bot_registry.switched_off_now());
    for member in state.wdb.list_channel_members(channel_id).await? {
        if state.bot_registry.is_bot(member.user_id).await && !off.contains(&member.user_id) {
            let name = state.wdb.get_user(member.user_id).await?.map(|user| user.username).unwrap_or_default();
            bots.push((member.user_id, name));
        }
    }
    Ok(bots)
}

fn bots_json(bots: &[(u64, String)]) -> Vec<Value> {
    bots.iter().map(|(id, name)| json!({ "userId": id, "username": name })).collect()
}

/// GET /ai-spaces/{channel_id}: what holds for one room, for anyone who can
/// open it. `effective` is null for a room that never carries a mark. While
/// the marks cannot be read, `unreadable` is true and `effective` is "human".
/// `follows` is what the room would be without its own mark, `followsRoom`
/// whether that comes from the voice room it sits in.
async fn get_ai_space(
    State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>,
) -> Result<Json<Value>, crate::error::AppError> {
    let channel = crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    let admins_may_mark = state.admins_may_mark_ai_spaces().await;
    if !crate::ai_spaces::can_be_marked(channel.channel_kind) {
        return Ok(Json(json!({ "channelId": channel_id, "effective": null })));
    }
    let bots = room_bots(&state, &channel_id).await
        .map_err(|error| crate::error::AppError::Internal(format!("room members: {error}")))?;
    let read = crate::ai_spaces::load(&state.config.data_dir);
    let effective = crate::ai_spaces::room_state(&state, &channel).await;
    let parents = crate::ai_spaces::voice_parents(&state, &channel).await;
    // A voice room whose parent is gone is closed until it is marked itself.
    let follows = match (&read, &parents) {
        (Ok(spaces), Ok(parents)) => spaces.followed(parents),
        _ => (crate::ai_spaces::SpaceMode::Human, true),
    };
    // A voice room that this person is not shown is not named, and this would tell of it.
    let follows = (follows.0, follows.1 && !crate::channel_access::parent_is_hidden(&state, auth.user_id, &channel).await);
    let effective = effective.ok().flatten().map_or(crate::ai_spaces::SpaceMode::Human, |effective| effective.mode);
    Ok(Json(match read {
        Ok(spaces) => json!({
            "follows": follows.0, "followsRoom": follows.1,
            "channelId": channel_id, "mode": spaces.own_mode(&channel_id), "effective": effective,
            "default": spaces.default, "unreadable": false, "adminsMayMark": admins_may_mark, "bots": bots_json(&bots),
        }),
        Err(_) => json!({
            "channelId": channel_id, "mode": null, "effective": "human", "default": null, "unreadable": true,
            "adminsMayMark": admins_may_mark, "bots": bots_json(&bots),
        }),
    }))
}

/// GET /ai-spaces: every markable room's state, for the owner and admins.
async fn list_ai_spaces(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let admins_may_mark = state.admins_may_mark_ai_spaces().await;
    let Ok(spaces) = crate::ai_spaces::load(&state.config.data_dir) else {
        return Json(json!({ "unreadable": true, "default": null, "adminsMayMark": admins_may_mark, "rooms": {} })).into_response();
    };
    let channels = match state.wdb.list_channels(None).await {
        Ok(channels) => channels,
        Err(error) => { tracing::error!(%error, "AI space room list failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Rooms could not be read"); }
    };
    // A room follows the server-wide choice when the other choice changes it.
    let mut flipped = (*spaces).clone();
    flipped.default = match spaces.default {
        crate::ai_spaces::SpaceMode::Ai => crate::ai_spaces::SpaceMode::Human,
        crate::ai_spaces::SpaceMode::Human => crate::ai_spaces::SpaceMode::Ai,
    };
    let flipped = crate::ai_spaces::effective_rooms(&flipped, &channels);
    let rooms: serde_json::Map<String, Value> = crate::ai_spaces::effective_rooms(&spaces, &channels).into_iter()
        .map(|(id, effective)| {
            let follows_server = flipped.get(&id).is_some_and(|other| other.mode != effective.mode);
            let row = json!({ "mode": spaces.own_mode(&id), "effective": effective.mode, "followsServer": follows_server });
            (id, row)
        })
        .collect();
    Json(json!({ "unreadable": false, "default": spaces.default, "adminsMayMark": admins_may_mark, "rooms": rooms })).into_response()
}

/// GET /ai-spaces-changes: the last changes with who made them, newest first.
/// A room the reader cannot open is listed by its id only.
async fn list_ai_space_changes(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    match crate::ai_spaces::load(&state.config.data_dir) {
        Ok(spaces) => Json(json!({ "changes": spaces.changes.iter().rev().collect::<Vec<_>>() })).into_response(),
        Err(_) => json_error(StatusCode::SERVICE_UNAVAILABLE, AI_SPACES_UNREADABLE),
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AiSpaceInput {
    /// Required: a body without it must not read as "clear the mark".
    #[serde(deserialize_with = "Option::deserialize")]
    mode: Option<crate::ai_spaces::SpaceMode>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AiSpacesDefaultInput { mode: crate::ai_spaces::SpaceMode }

/// None when `actor` may mark single rooms now.
async fn ai_space_marking_refusal(state: &AppState, actor: i64) -> Option<Response> {
    if state.is_owner(actor).await { return None; }
    if !state.is_admin(actor).await {
        return Some(json_error(StatusCode::FORBIDDEN, "Admin access required"));
    }
    if !crate::ai_spaces::may_mark_rooms(state, actor).await {
        return Some(json_error(StatusCode::FORBIDDEN, "The owner has not allowed admins to mark rooms"));
    }
    None
}

fn ai_spaces_save_error(error: crate::ai_spaces::SaveError) -> Response {
    match error {
        crate::ai_spaces::SaveError::Unreadable(error) => {
            tracing::warn!(%error, "AI space change refused; the file cannot be read");
            json_error(StatusCode::SERVICE_UNAVAILABLE, AI_SPACES_UNREADABLE)
        }
        crate::ai_spaces::SaveError::Failed(error) => {
            tracing::error!(%error, "AI space change could not be saved");
            json_error(StatusCode::SERVICE_UNAVAILABLE, "Room AI settings could not be saved; nothing changed")
        }
    }
}

/// PUT /ai-spaces/{channel_id}: mark one room, or `mode: null` to follow the
/// server-wide choice.
async fn put_ai_space(
    // Signed in before the body is read.
    State(state): State<Arc<AppState>>, _account: AuthUser, headers: HeaderMap, Path(channel_id): Path<String>, Json(input): Json<AiSpaceInput>,
) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if let Some(refusal) = ai_space_marking_refusal(&state, actor).await { return refusal; }
    let not_a_room = || json_error(StatusCode::BAD_REQUEST, "Choose an ordinary room; conversations, Welcome, and category folders are never human or AI spaces");
    match state.wdb.get_channel(&channel_id).await {
        Ok(Some(channel)) if crate::ai_spaces::can_be_marked(channel.channel_kind) => {}
        Ok(Some(_)) => return not_a_room(),
        // A missing DM id answers like an existing conversation, so staff
        // cannot learn who has a DM with whom.
        Ok(None) if channel_id.starts_with("dm-") => return not_a_room(),
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "Channel not found"),
        Err(error) => { tracing::error!(%error, "AI space room lookup failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The room could not be checked"); }
    };
    // The AI accounts that lose the room are told too, so note who sees it.
    let io = state.socket_io();
    let mut rooms = vec![channel_id.clone()];
    rooms.extend(crate::socketio::breakout_ids(&state).await);
    let seen = crate::socketio::note_rooms(&state, &io, None, &rooms).await;
    // Every request a bot already had let in ends before the answer, as with
    // a role gate. The rank is checked again: it may have changed meanwhile.
    let membership = state.membership_gate.write().await;
    let seen = crate::socketio::confirm_note(seen, &state, &io, &rooms).await;
    let message_commit = state.retention_policy_lock.write().await;
    if let Some(refusal) = ai_space_marking_refusal(&state, actor).await { return refusal; }
    let channels = match state.wdb.list_channels(None).await {
        Ok(channels) => channels,
        Err(error) => { tracing::error!(%error, "AI space room list failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The room could not be checked"); }
    };
    let Some(channel) = channels.iter().find(|channel| channel.channel_id == channel_id) else {
        return json_error(StatusCode::NOT_FOUND, "Channel not found");
    };
    let parents = crate::ai_spaces::voice_parents(&state, channel).await;
    let now = crate::ai_spaces::now_micros();
    let saved = crate::ai_spaces::update_rooms(&state, &channels, |spaces| {
        match &parents {
            Ok(parents) => spaces.with_room_mark(&channel_id, parents, input.mode, actor, now),
            Err(_) => spaces.with_mark_on_closed_room(&channel_id, input.mode, actor, now),
        }
    });
    let (before, after) = match saved { Ok(saved) => saved, Err(error) => return ai_spaces_save_error(error) };
    drop(message_commit);
    drop(membership);
    let effective = crate::ai_spaces::effective_rooms(&after, &channels).get(&channel_id)
        .map_or(crate::ai_spaces::SpaceMode::Human, |effective| effective.mode);
    tracing::info!(actor, room = %channel_id, mode = ?input.mode, effective = effective.as_str(), "room AI space mark saved");
    let bots = announce_ai_space_change(&state, actor, &before, &after, &channels, seen.as_ref()).await;
    Json(json!({ "channelId": channel_id, "mode": input.mode, "effective": effective, "changedBots": bots })).into_response()
}

/// PUT /ai-spaces-default: what rooms without their own mark are. Owner only.
async fn put_ai_spaces_default(
    State(state): State<Arc<AppState>>, _account: AuthUser, headers: HeaderMap, Json(input): Json<AiSpacesDefaultInput>,
) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if !state.is_owner(actor).await { return json_error(StatusCode::FORBIDDEN, "Only the server owner can change this setting"); }
    let membership = state.membership_gate.write().await;
    let message_commit = state.retention_policy_lock.write().await;
    if !state.is_owner(actor).await { return json_error(StatusCode::FORBIDDEN, "Only the server owner can change this setting"); }
    let channels = match state.wdb.list_channels(None).await {
        Ok(channels) => channels,
        Err(error) => { tracing::error!(%error, "AI space room list failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Rooms could not be read"); }
    };
    let now = crate::ai_spaces::now_micros();
    let saved = crate::ai_spaces::update_rooms(&state, &channels, |spaces| spaces.with_default(input.mode, actor, now));
    let (before, after) = match saved { Ok(saved) => saved, Err(error) => return ai_spaces_save_error(error) };
    drop(message_commit);
    drop(membership);
    tracing::info!(actor, mode = input.mode.as_str(), "server-wide AI space choice saved");
    let bots = announce_ai_space_change(&state, actor, &before, &after, &channels, None).await;
    if let Some(io) = state.socket_io() {
        // No room is named: not everyone may know every room.
        let _ = io.broadcast().emit("ai-space-default-updated", &json!({})).await;
    }
    Json(json!({ "default": input.mode, "changedBots": bots })).into_response()
}

/// POST /ai-spaces/reset: the owner's way out of a file that cannot be read.
/// Every room follows the starting choice again (AI space), and what was
/// written before now stays hidden from AI accounts.
async fn reset_ai_spaces(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if !state.is_owner(actor).await { return json_error(StatusCode::FORBIDDEN, "Only the server owner can reset room AI settings"); }
    let membership = state.membership_gate.write().await;
    let message_commit = state.retention_policy_lock.write().await;
    if !state.is_owner(actor).await { return json_error(StatusCode::FORBIDDEN, "Only the server owner can reset room AI settings"); }
    let channels = match state.wdb.list_channels(None).await {
        Ok(channels) => channels,
        Err(error) => { tracing::error!(%error, "AI space room list failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Rooms could not be read"); }
    };
    let reset = crate::ai_spaces::reset_rooms(&state, &channels, actor, crate::ai_spaces::now_micros());
    drop(message_commit);
    drop(membership);
    match reset {
        Ok(Some(_)) => {}
        Ok(None) => return json_error(StatusCode::CONFLICT, "Room AI settings read correctly; there is nothing to reset"),
        Err(error) => { tracing::error!(%error, "AI space reset failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Room AI settings could not be reset"); }
    }
    tracing::info!(actor, "unreadable AI space file set aside and reset");
    // Until now every room was closed to AI accounts.
    if let (Ok(spaces), Ok(channels)) = (crate::ai_spaces::load(&state.config.data_dir), state.wdb.list_channels(None).await) {
        announce_ai_spaces(&state, actor, &Default::default(), &crate::ai_spaces::effective_rooms(&spaces, &channels), None).await;
    }
    if let Some(io) = state.socket_io() {
        let _ = io.broadcast().emit("ai-space-default-updated", &json!({})).await;
    }
    Json(json!({ "reset": true, "default": crate::ai_spaces::SpaceMode::Ai })).into_response()
}

async fn announce_ai_space_change(
    state: &Arc<AppState>, actor: i64, before: &crate::ai_spaces::AiSpaces, after: &crate::ai_spaces::AiSpaces,
    channels: &[wabidb::domain::Channel], seen: Option<&crate::room_news::RoomsSeen>,
) -> Vec<Value> {
    announce_ai_spaces(state, actor, &crate::ai_spaces::effective_rooms(before, channels),
        &crate::ai_spaces::effective_rooms(after, channels), seen).await
}

/// After a saved change, with no lock held: one bot log line for each bot in
/// each room that opened or closed, and, with `seen`, one signal to everybody
/// who saw that room or sees it now. A bot's devices leave a room that closed.
/// Returns the bots that lost or regained a room.
pub(crate) async fn announce_ai_spaces(
    state: &AppState, actor: i64, was: &std::collections::BTreeMap<String, crate::ai_spaces::Effective>,
    now: &std::collections::BTreeMap<String, crate::ai_spaces::Effective>, seen: Option<&crate::room_news::RoomsSeen>,
) -> Vec<Value> {
    let mut affected: std::collections::BTreeMap<u64, String> = Default::default();
    for (room, now) in now {
        if was.get(room).is_some_and(|was| was.mode == now.mode) { continue; }
        let event = match now.mode {
            crate::ai_spaces::SpaceMode::Human => "ai_space_closed",
            crate::ai_spaces::SpaceMode::Ai => "ai_space_opened",
        };
        match room_bots(state, room).await {
            Ok(bots) => for (bot, name) in bots {
                state.bot_policy.record(crate::bot_policy::AuditEvent::new(bot, event).channel(room).actor(actor)).await;
                if let (crate::ai_spaces::SpaceMode::Human, Some(io)) = (now.mode, state.socket_io()) {
                    crate::socketio::evict_ai_account(&io, state, room, bot as i64, seen).await;
                }
                affected.insert(bot, name);
            },
            Err(error) => tracing::warn!(%error, room, "AI space change saved, but the room's bots could not be listed for the bot log"),
        }
        if let (Some(seen), Some(io)) = (seen, state.socket_io()) {
            crate::socketio::emit_to_viewers_of_change(&io, state, seen, room, "ai-space-updated",
                &json!({ "channelId": room, "effective": now.mode })).await;
        }
    }
    bots_json(&affected.into_iter().collect::<Vec<_>>())
}

async fn list_community_roles(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let guard = store.read().await;
    Json(json!({ "roles": guard.data.community_roles, "channelRoles": guard.data.channel_community_roles,
        "roomRoles": guard.data.all_room_roles(), "revision": guard.data.community_roles_revision })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutCommunityRolesInput {
    expected_revision: u64,
    roles: Vec<PutRoleInput>,
    /// One role per room, from role editors that also set the rooms. Left out by the
    /// current one: who may open a room is set on the room (`set_channel_gate`).
    channel_roles: Option<HashMap<String, String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutRoleInput {
    id: String,
    name: String,
    #[serde(default)] description: String,
    /// Omitted by apps from before the field: an existing role then keeps its
    /// stored value, so an older admin screen cannot open a staff-given role
    /// to self-choice by saving. A new role without it is self-chosen.
    self_assignable: Option<bool>,
    /// Omitted: an existing role keeps its stored value here too.
    hidden: Option<bool>,
}

/// Which roles open each room once the role list is saved with only the roles in `valid`.
///
/// Without `asked` the rooms stay as they are and lose the removed roles. A room whose only
/// roles were removed would be open to everybody, so that save is refused.
///
/// With `asked` (older role editors) a room has the one role named there. Its other roles
/// stay while that one is unchanged, and take over when it was removed.
async fn rooms_after_role_save(
    state: &AppState, data: &ServerCenterData, asked: Option<HashMap<String, String>>, valid: &std::collections::HashSet<String>,
) -> Result<HashMap<String, Vec<String>>, (StatusCode, String)> {
    let mut rooms = data.all_room_roles();
    for roles in rooms.values_mut() { roles.retain(|role| valid.contains(role)); }
    let Some(asked) = asked else {
        let mut left = HashMap::new();
        for (room, roles) in rooms {
            let channel = state.wdb.get_channel(&room).await.map_err(|error| {
                tracing::error!(%error, "community role room lookup failed");
                (StatusCode::SERVICE_UNAVAILABLE, "Room access could not be checked".to_string())
            })?;
            // A deleted room keeps its role entry until now.
            let Some(channel) = channel else { continue };
            if roles.is_empty() {
                return Err((StatusCode::BAD_REQUEST, format!("Only this role opens #{}. Change who can open that channel first, or it would be open to everybody", channel.name)));
            }
            left.insert(room, roles);
        }
        return Ok(left);
    };
    let mut next: HashMap<String, Vec<String>> = HashMap::new();
    for (room, roles) in rooms {
        let unchanged = asked.get(&room) == data.channel_community_roles.get(&room);
        let removed = !asked.contains_key(&room) && data.channel_community_roles.get(&room).is_some_and(|role| !valid.contains(role));
        if (unchanged || removed) && !roles.is_empty() { next.insert(room, roles); }
    }
    for (room, role) in asked { next.entry(room).or_insert_with(|| vec![role]); }
    Ok(next)
}

async fn put_community_roles(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(input): Json<PutCommunityRolesInput>,
) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if input.channel_roles.as_ref().is_some_and(|rooms| rooms.len() > MAX_ROLE_ROOMS) { return json_error(StatusCode::BAD_REQUEST, "Too many role-gated rooms"); }
    // Before the settings are locked for writing: the check reads them.
    let io = state.socket_io();
    let mut rooms: Vec<String> = store.read().await.data.channel_community_roles.keys().chain(input.channel_roles.iter().flat_map(HashMap::keys)).cloned().collect();
    rooms.extend(crate::socketio::breakout_ids(&state).await);
    let seen = crate::socketio::note_rooms(&state, &io, None, &rooms).await;
    let _membership = state.membership_gate.write().await;
    let seen = crate::socketio::confirm_note(seen, &state, &io, &rooms).await;
    let _message_commit = state.retention_policy_lock.write().await;
    let mut guard = store.write().await;
    if guard.data.community_roles_revision != input.expected_revision {
        return json_error(StatusCode::CONFLICT, "Roles changed; reload before saving");
    }
    let mut candidate = guard.data.clone();
    candidate.community_roles = input.roles.into_iter().map(|role| {
        let stored = guard.data.community_roles.iter().find(|existing| existing.id == role.id);
        CommunityRole {
            self_assignable: role.self_assignable.or(stored.map(|role| role.self_assignable)).unwrap_or(true),
            hidden: role.hidden.or(stored.map(|role| role.hidden)).unwrap_or(false),
            id: role.id, name: role.name, description: role.description,
        }
    }).collect();
    candidate.community_roles_revision = candidate.community_roles_revision.saturating_add(1);
    let valid_ids: std::collections::HashSet<String> = candidate.community_roles.iter().map(|role| role.id.clone()).collect();
    match rooms_after_role_save(&state, &guard.data, input.channel_roles, &valid_ids).await {
        Ok(rooms) => {
            candidate.channel_community_roles.clear();
            candidate.channel_extra_roles.clear();
            for (room, roles) in &rooms { candidate.set_room_roles(room, roles); }
        }
        Err((status, why)) => return json_error(status, &why),
    }
    // Dropping a role strips it from every holder: only for holders the actor outranks.
    let dropped: Vec<&str> = guard.data.community_roles.iter().map(|role| role.id.as_str())
        .filter(|id| !valid_ids.contains(*id)).collect();
    if !dropped.is_empty() && !state.is_owner(actor).await {
        for (holder, roles) in &guard.data.member_community_roles {
            if *holder != actor && roles.iter().any(|role| dropped.contains(&role.as_str()))
                && !state.outranks(actor, *holder).await {
                return json_error(StatusCode::FORBIDDEN, "Only the owner can remove a role an administrator holds");
            }
        }
    }
    // Pruning clears role reactions too: only on messages the actor may set them on.
    if !state.is_owner(actor).await {
        let pickable: std::collections::HashSet<&str> = candidate.community_roles.iter()
            .filter(|role| role.self_assignable).map(|role| role.id.as_str()).collect();
        for (message_id, entry) in &guard.data.reaction_roles {
            if entry.rules.iter().all(|rule| pickable.contains(rule.role_id.as_str())) { continue; }
            match state.wdb.get_message_typed(message_id).await {
                Ok(Some(message)) if !message.is_deleted => {
                    let author = message.author_user_id as i64;
                    if author != actor && !state.outranks(actor, author).await {
                        return json_error(StatusCode::FORBIDDEN, "Only the owner can change role reactions on messages by an administrator");
                    }
                }
                Ok(_) => {}
                Err(error) => { tracing::error!(%error, "role reaction message lookup failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The message could not be checked"); }
            }
        }
    }
    for roles in candidate.member_community_roles.values_mut() { roles.retain(|role| valid_ids.contains(role.as_str())); }
    prune_reaction_roles(&mut candidate);
    if let Err(error) = validate_server_center_data(&candidate) {
        return json_error(StatusCode::BAD_REQUEST, &error.to_string());
    }
    let mut gone = Vec::new();
    for channel_id in candidate.channel_community_roles.keys() {
        match state.wdb.get_channel(channel_id).await {
            // The role editor sends back every entry it was given, so that a room its
            // app does not list keeps its role. One that was deleted needs none.
            Ok(None) if channel_id.starts_with("ch_") => { gone.push(channel_id.clone()); continue; }
            Ok(Some(channel)) if can_be_gated(channel.channel_kind) => {}
            Ok(_) => return json_error(StatusCode::BAD_REQUEST, "A selected room cannot require a role"),
            Err(error) => { tracing::error!(%error, "community role room lookup failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Room access could not be checked"); }
        }
        if matches!(candidate.channel_min_roles.get(channel_id).map(String::as_str), Some("moderator" | "admin")) {
            return json_error(StatusCode::BAD_REQUEST, "Staff-only rooms cannot also require a listed role");
        }
    }
    for room in &gone { candidate.set_room_roles(room, &[]); }
    let affected: std::collections::HashSet<String> = guard.data.channel_community_roles.keys()
        .chain(candidate.channel_community_roles.keys()).cloned().collect();
    let before = std::mem::replace(&mut guard.data, candidate);
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "community roles could not be saved");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Roles could not be saved");
    }
    let revision = guard.data.community_roles_revision;
    drop(guard);
    if let (Some(io), Some(seen)) = (&io, &seen) {
        for channel_id in &affected { crate::socketio::evict_channel_disallowed(io, &state, channel_id, seen).await; }
        evict_inherited_voice_policy(io, &state, None, seen).await;
    }
    drop(_message_commit);
    drop(_membership);
    // Everybody asks again, so this also covers whoever could not be checked.
    if let Some(io) = io { let _ = io.broadcast().emit("channel-access-policy-updated", &json!({ "communityRolesRevision": revision })).await; }
    Json(json!({ "revision": revision })).into_response()
}

async fn get_reception(
    State(state): State<Arc<AppState>>, auth: AuthUser,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    let all_roles = !auth.is_guest && !auth.is_bot && is_staff(&state, auth.user_id).await;
    let guard = store.read().await;
    let owned = guard.data.member_community_roles.get(&auth.user_id).cloned().unwrap_or_default();
    let roles: Vec<CommunityRole> = guard.data.community_roles.iter()
        .filter(|role| all_roles || !role.is_hidden() || owned.contains(&role.id)).cloned().collect();
    let welcome_pending = guard.data.welcome_pending.contains(&auth.user_id);
    let owner_setup_pending = guard.data.owner_setup_pending;
    let wait_for_role = guard.data.wait_for_role;
    let room_roles = guard.data.all_room_roles();
    let staff_gates = guard.data.channel_min_roles.clone();
    drop(guard);
    let can_pick = !auth.is_guest && !auth.is_bot;
    let pickable: HashSet<&str> = roles.iter().filter(|role| role.self_assignable).map(|role| role.id.as_str()).collect();
    let blacklist = match state.get_blacklist().await {
        Some(value) => value, None => return json_error(StatusCode::SERVICE_UNAVAILABLE, "Room access unavailable"),
    };
    let mut rooms = Vec::new();
    for (channel_id, role_ids) in room_roles {
        if matches!(staff_gates.get(&channel_id).map(String::as_str), Some("moderator" | "admin"))
            || blacklist.is_channel_banned(&channel_id, auth.user_id).await.is_some() { continue; }
        let channel = match state.wdb.get_channel(&channel_id).await {
            Ok(Some(channel)) if !crate::community_setup::is_unfinished(&channel) => channel,
            // A deleted room keeps its role entry; one that is being set up is not there yet.
            Ok(_) => continue,
            Err(error) => {
                tracing::error!(%error, "welcome: room could not be read");
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "Room access unavailable");
            }
        };
        // An AI account is not shown rooms it may not open.
        if auth.is_bot && (crate::ai_spaces::is_human_space(&state, &channel).await || crate::member_ai::room_is_closed(&state, auth.user_id, &channel).await) { continue; }
        // Owner's answer 41: a room behind a role is named to people who can open it, and to
        // members who may pick that role here themselves.
        if !(can_pick && role_ids.iter().any(|role| pickable.contains(role.as_str()))) {
            match crate::channel_access::channel_role_allows(&state, auth.user_id, &channel_id).await {
                Ok(true) => {}
                Ok(false) | Err(AppError::NotFound(_) | AppError::Forbidden(_)) => continue,
                Err(error) => {
                    tracing::error!(%error, "welcome: room access could not be read");
                    return json_error(StatusCode::SERVICE_UNAVAILABLE, "Room access unavailable");
                }
            }
        }
        rooms.push(json!({ "id": channel_id, "name": channel.name, "description": channel.description,
            "roleId": role_ids.first(), "roleIds": role_ids, "position": channel.position }));
    }
    rooms.sort_by_key(|room| room.get("position").and_then(|value| value.as_i64()).unwrap_or(0));
    let mut answer = json!({ "roles": roles, "myRoleIds": owned, "rooms": rooms, "welcomePending": welcome_pending,
        "canChooseRoles": can_pick,
        "waitingForRole": wait_for_role && can_pick && owned.is_empty() && !is_staff(&state, auth.user_id).await });
    // For anybody else the field is not there at all: they are not told of it.
    if can_pick && state.is_owner(auth.user_id).await {
        answer["ownerSetupPending"] = json!(owner_setup_pending);
    }
    Json(answer).into_response()
}

/// Set once, when the first account claims a new server.
pub async fn mark_owner_setup_pending(state: &AppState) -> anyhow::Result<()> {
    let mut guard = state.server_center.write().await;
    guard.data.owner_setup_pending = true;
    if let Err(error) = guard.persist() { guard.data.owner_setup_pending = false; return Err(error); }
    Ok(())
}

/// The owner finished or skipped the first-time set-up. It changes no rule.
async fn finish_owner_setup(
    State(state): State<Arc<AppState>>, auth: AuthUser,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if auth.is_guest || auth.is_bot || !state.is_owner(auth.user_id).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can do this");
    }
    let mut guard = store.write().await;
    if guard.data.owner_setup_pending {
        guard.data.owner_setup_pending = false;
        if let Err(error) = guard.persist() {
            guard.data.owner_setup_pending = true;
            tracing::error!(%error, "the end of the first-time set-up could not be saved");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "Set-up progress could not be saved");
        }
    }
    Json(json!({ "ok": true })).into_response()
}

pub async fn mark_welcome_pending(state: &AppState, user_id: i64) -> anyhow::Result<()> {
    let mut guard = state.server_center.write().await;
    let before = guard.data.clone();
    guard.data.welcome_pending.insert(user_id);
    if let Err(error) = guard.persist() { guard.data = before; return Err(error); }
    Ok(())
}

async fn complete_reception(
    auth: AuthUser,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if auth.is_guest || auth.user_id <= 0 {
        return json_error(StatusCode::FORBIDDEN, "A member account is required");
    }
    let mut guard = store.write().await;
    if !guard.data.welcome_pending.remove(&auth.user_id) {
        return Json(json!({ "ok": true })).into_response();
    }
    if let Err(error) = guard.persist() {
        guard.data.welcome_pending.insert(auth.user_id);
        tracing::error!(%error, "welcome completion could not be saved");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Welcome progress could not be saved");
    }
    Json(json!({ "ok": true })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutMyRolesInput {
    role_ids: Vec<String>,
    expected_role_ids: Vec<String>,
}

async fn put_my_community_roles(
    State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<PutMyRolesInput>,
) -> Response {
    if auth.is_guest || auth.is_bot || auth.user_id <= 0 {
        return json_error(StatusCode::FORBIDDEN, "Sign in with a member account to choose roles");
    }
    if input.role_ids.len() > MAX_ROLES_HELD { return json_error(StatusCode::BAD_REQUEST, "Choose at most 64 roles"); }
    match state.wdb.get_user(auth.user_id as u64).await {
        Ok(Some(user)) if user.is_active && !user.password_hash.is_empty() => {}
        _ => return json_error(StatusCode::FORBIDDEN, "Active member account required"),
    }
    let result = commit_member_roles(&state, auth.user_id, None, |data, held| {
        let current: std::collections::HashSet<_> = held.iter().collect();
        let expected: std::collections::HashSet<_> = input.expected_role_ids.iter().collect();
        if current != expected || expected.len() != input.expected_role_ids.len() {
            return Err((StatusCode::CONFLICT, "Your role choices changed; reload and try again"));
        }
        let valid: std::collections::HashSet<_> = data.community_roles.iter().map(|role| role.id.as_str()).collect();
        let unique: std::collections::HashSet<_> = input.role_ids.iter().map(String::as_str).collect();
        if unique.len() != input.role_ids.len() || !unique.iter().all(|role| valid.contains(role)) {
            return Err((StatusCode::BAD_REQUEST, "Choose only roles from the current list"));
        }
        // A member decides only the roles marked for self-choice. A role staff
        // gave stays whatever this request says, and one staff must give cannot
        // be picked up here.
        let staff_given: std::collections::HashSet<&str> = data.community_roles.iter()
            .filter(|role| !role.self_assignable).map(|role| role.id.as_str()).collect();
        if input.role_ids.iter().any(|role| staff_given.contains(role.as_str()) && !held.contains(role)) {
            return Err((StatusCode::FORBIDDEN, "That role is given by staff and cannot be chosen here"));
        }
        let mut next: Vec<String> = held.iter().filter(|role| staff_given.contains(role.as_str())).cloned().collect();
        next.extend(input.role_ids.iter().filter(|role| !staff_given.contains(role.as_str())).cloned());
        Ok(next)
    }).await;
    match result {
        Ok(role_ids) => Json(json!({ "myRoleIds": role_ids })).into_response(),
        Err((status, message)) => json_error(status, message),
    }
}

type RoleRefusal = (StatusCode, &'static str);

/// Every change to one member's listed roles goes through here: Welcome,
/// staff in People, and role reactions. `decide` sees the stored data and the
/// roles the member holds, under the admission writer, and returns the roles
/// they hold next. Rooms the member may no longer open are closed for them.
/// When staff act (`outranked_by`), their rank over the member is read again
/// under the writer, so a promotion that lands first refuses the change.
async fn commit_member_roles(
    state: &AppState, user_id: i64, outranked_by: Option<i64>,
    decide: impl FnOnce(&ServerCenterData, &[String]) -> Result<Vec<String>, RoleRefusal>,
) -> Result<Vec<String>, RoleRefusal> {
    let io = state.socket_io();
    let rooms = role_bound_rooms(state).await;
    let seen = crate::socketio::note_rooms(state, &io, Some(user_id), &rooms).await;
    let _membership = state.membership_gate.write().await;
    if let Some(actor) = outranked_by {
        if actor != user_id && !state.outranks(actor, user_id).await {
            return Err((StatusCode::FORBIDDEN, "Only the server owner can change another administrator's roles"));
        }
    }
    let seen = crate::socketio::confirm_note(seen, state, &io, &[]).await;
    let _message_commit = state.retention_policy_lock.write().await;
    let mut guard = state.server_center.write().await;
    let held = guard.data.member_community_roles.get(&user_id).cloned().unwrap_or_default();
    let next = decide(&guard.data, &held)?;
    if next.len() > MAX_ROLES_HELD.max(held.len()) {
        return Err((StatusCode::BAD_REQUEST, "One person can hold at most 64 roles"));
    }
    if next == held { return Ok(next); }
    let before = guard.data.clone();
    if next.is_empty() { guard.data.member_community_roles.remove(&user_id); }
    else { guard.data.member_community_roles.insert(user_id, next.clone()); }
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "member roles could not be saved");
        return Err((StatusCode::SERVICE_UNAVAILABLE, "The roles could not be saved"));
    }
    let affected: Vec<String> = guard.data.channel_community_roles.keys().cloned().collect();
    drop(guard);
    if let (Some(io), Some(seen)) = (&io, &seen) {
        for channel_id in &affected {
            if !matches!(crate::channel_access::channel_role_allows(state, user_id, channel_id).await, Ok(true)) {
                crate::socketio::evict_channel_user_seen(io, state, channel_id, user_id, seen).await;
            } else if matches!(crate::channel_access::is_member(state, user_id, channel_id).await, Ok(true)) {
                // The new role may have opened a room this person joined before.
                crate::socketio::announce_new_shared_members(state, channel_id, user_id);
            }
        }
        evict_inherited_voice_policy(io, state, Some(user_id), seen).await;
        crate::socketio::refresh_unsure(io, seen);
    }
    drop(_message_commit);
    drop(_membership);
    if let Some(io) = &io {
        let payload = json!({ "roleChangedUserId": user_id });
        // What staff did to a member is not told to guests. What a member
        // picked is told to the guests who share a room with them.
        if outranked_by.is_some() {
            crate::socketio::emit_staff_action(io, user_id, "channel-access-policy-updated", &payload);
        } else {
            crate::socketio::emit_about_account(state, io, user_id, "channel-access-policy-updated", &payload).await;
        }
    }
    Ok(next)
}

/// The role of an invitation, for the person who just came in with it.
pub(super) async fn give_invited_role(state: &AppState, user_id: i64, role_id: &str) -> Result<(), RoleRefusal> {
    commit_member_roles(state, user_id, None, |data, held| {
        if !data.community_roles.iter().any(|role| role.id == role_id) { return Err((StatusCode::CONFLICT, "The role is gone")); }
        let mut next = held.to_vec();
        if !next.iter().any(|role| role == role_id) { next.push(role_id.to_owned()); }
        Ok(next)
    }).await.map(|_| ())
}

/// A reaction was added to or removed from a message. If that emoji carries a
/// role there, the member gains or loses the role. Only roles marked for
/// self-choice move this way, checked again now: a rule never gives a role
/// staff must give, and removing a reaction never takes one staff gave.
/// Call without holding the membership gate.
pub async fn apply_reaction_role(state: &AppState, user_id: i64, channel_id: &str, message_id: &str, emoji_id: &str, added: bool) {
    let rule_role = |data: &ServerCenterData| data.reaction_roles.get(message_id)
        .filter(|entry| entry.channel_id == channel_id)
        .and_then(|entry| entry.rules.iter().find(|rule| rule.emoji_id == emoji_id))
        .map(|rule| rule.role_id.clone());
    match state.wdb.get_user(user_id.max(0) as u64).await {
        Ok(Some(user)) if user_id > 0 && user.is_active && !user.password_hash.is_empty() => {}
        _ => return,
    }
    // Each change takes the admission writer and rewrites the roles file:
    // one member flipping a reaction must not be able to do that at will.
    if !reaction_role_allowance(user_id) {
        if let Some(io) = state.socket_io() {
            let _ = io.to(format!("user-{user_id}")).emit("reaction-role-changed",
                &json!({ "error": "Too many role changes at once. Wait a minute, then react again." })).await;
        }
        return;
    }
    let mut changed: Option<(String, String)> = None;
    let result = commit_member_roles(state, user_id, None, |data, held| {
        let Some(role_id) = rule_role(data) else { return Ok(held.to_vec()); };
        let Some(role) = data.community_roles.iter().find(|role| role.id == role_id && role.self_assignable) else {
            return Ok(held.to_vec());
        };
        let mut next = held.to_vec();
        if added {
            if next.contains(&role_id) { return Ok(next); }
            if next.len() >= 16 { return Err((StatusCode::CONFLICT, "You already hold the most roles one person can have")); }
            next.push(role_id.clone());
        } else {
            if !next.contains(&role_id) { return Ok(next); }
            next.retain(|held_role| held_role != &role_id);
        }
        changed = Some((role_id, role.name.clone()));
        Ok(next)
    }).await;
    let Some(io) = state.socket_io() else { return; };
    let room = format!("user-{user_id}");
    match (result, changed) {
        (Ok(_), Some((role_id, role_name))) => {
            let _ = io.to(room).emit("reaction-role-changed", &json!({ "roleId": role_id, "roleName": role_name, "granted": added })).await;
        }
        (Err((_, message)), _) => { let _ = io.to(room).emit("reaction-role-changed", &json!({ "error": message })).await; }
        _ => {}
    }
}

const REACTION_ROLE_CHANGES_PER_MINUTE: usize = 8;

/// True when this member may change a role by reaction now: at most
/// `REACTION_ROLE_CHANGES_PER_MINUTE` in any minute.
fn reaction_role_allowance(user_id: i64) -> bool {
    static RECENT: std::sync::OnceLock<std::sync::Mutex<HashMap<i64, std::collections::VecDeque<std::time::Instant>>>> = std::sync::OnceLock::new();
    let mut recent = RECENT.get_or_init(Default::default).lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = std::time::Instant::now();
    let window = std::time::Duration::from_secs(60);
    recent.retain(|_, times| { times.retain(|at| now.duration_since(*at) < window); !times.is_empty() });
    let times = recent.entry(user_id).or_default();
    if times.len() >= REACTION_ROLE_CHANGES_PER_MINUTE { return false; }
    times.push_back(now);
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutReactionRolesInput { channel_id: String, rules: Vec<ReactionRoleRule> }

/// Staff set which emoji on one message give which role. An empty list
/// removes the message's role reactions.
async fn put_reaction_roles(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(message_id): Path<String>,
    Json(input): Json<PutReactionRolesInput>,
) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if input.rules.len() > MAX_REACTION_ROLE_RULES { return json_error(StatusCode::BAD_REQUEST, "Too many role reactions on one message"); }
    match state.wdb.get_channel(&input.channel_id).await {
        Ok(Some(channel)) if !crate::channel_access::is_conversation(channel.channel_kind) => {}
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "Role reactions belong on a message in a shared room"),
        Err(error) => { tracing::error!(%error, "role reaction room lookup failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The room could not be checked"); }
    }
    let message = match state.wdb.get_message_typed(&message_id).await {
        Ok(Some(message)) if message.channel_id == input.channel_id && !message.is_deleted => message,
        Ok(_) => return json_error(StatusCode::NOT_FOUND, "That message is not in this room"),
        Err(error) => { tracing::error!(%error, "role reaction message lookup failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The message could not be checked"); }
    };
    let author = message.author_user_id as i64;
    if author != actor && !state.outranks(actor, author).await {
        return json_error(StatusCode::FORBIDDEN, "Role reactions go only on your own messages or those of members of lower rank");
    }
    let mut emoji = std::collections::HashSet::new();
    if !input.rules.iter().all(|rule| crate::socketio::valid_reaction_emoji_id(&rule.emoji_id) && emoji.insert(rule.emoji_id.as_str())) {
        return json_error(StatusCode::BAD_REQUEST, "Use each emoji once, and only emoji people can react with");
    }
    // Entries whose message has since been deleted are cleared on any save.
    let existing: Vec<String> = store.read().await.data.reaction_roles.keys().filter(|id| **id != message_id).cloned().collect();
    let mut gone = Vec::new();
    for id in existing {
        match state.wdb.get_message_typed(&id).await {
            Ok(Some(message)) if !message.is_deleted => {}
            Ok(_) => gone.push(id),
            Err(_) => {}
        }
    }
    let mut guard = store.write().await;
    for rule in &input.rules {
        match guard.data.community_roles.iter().find(|role| role.id == rule.role_id) {
            Some(role) if role.self_assignable => {}
            Some(_) => return json_error(StatusCode::BAD_REQUEST, "A reaction can only give a role members may pick themselves"),
            None => return json_error(StatusCode::BAD_REQUEST, "Choose only roles from the current list"),
        }
        let mut asked = guard.data.room_roles(&input.channel_id).peekable();
        if asked.peek().is_some() && asked.all(|role| *role == rule.role_id) {
            return json_error(StatusCode::BAD_REQUEST, "This room needs that role, so nobody without it could react here");
        }
    }
    let before = guard.data.clone();
    for id in &gone { guard.data.reaction_roles.remove(id); }
    if input.rules.is_empty() { guard.data.reaction_roles.remove(&message_id); }
    else { guard.data.reaction_roles.insert(message_id.clone(), ReactionRoleMessage { channel_id: input.channel_id.clone(), rules: input.rules.clone() }); }
    if guard.data.reaction_roles.len() > MAX_REACTION_ROLE_MESSAGES {
        guard.data = before;
        return json_error(StatusCode::BAD_REQUEST, "Too many messages carry role reactions; remove some first");
    }
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "role reactions could not be saved");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Role reactions could not be saved");
    }
    drop(guard);
    // Only for people who see the room: nobody else's role list names it.
    if let Some(io) = state.socket_io() {
        crate::socketio::emit_to_channel_viewers(&io, &state, &[input.channel_id.as_str()], None, "channel-access-policy-updated",
            &json!({ "reactionRolesMessageId": message_id })).await;
    }
    Json(json!({ "messageId": message_id, "rules": input.rules })).into_response()
}

/// The role list and who holds each role, for any signed-in member: roles are
/// shown on people, like the staff marks. Guests see none.
async fn list_role_holders(
    State(state): State<Arc<AppState>>, auth: AuthUser,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    if auth.is_guest || auth.user_id <= 0 {
        return json_error(StatusCode::FORBIDDEN, "Sign in with a member account to see roles");
    }
    let all_roles = !auth.is_bot && is_staff(&state, auth.user_id).await;
    let (roles, holders, revision, reactions) = {
        let guard = store.read().await;
        let owned = guard.data.member_community_roles.get(&auth.user_id).cloned().unwrap_or_default();
        let (roles, kept_back): (Vec<CommunityRole>, Vec<CommunityRole>) = guard.data.community_roles.iter().cloned()
            .partition(|role| all_roles || !role.is_hidden() || owned.contains(&role.id));
        let kept_back: HashSet<String> = kept_back.into_iter().map(|role| role.id).collect();
        let mut holders = guard.data.member_community_roles.clone();
        if !kept_back.is_empty() {
            for held in holders.values_mut() { held.retain(|role| !kept_back.contains(role)); }
            holders.retain(|_, held| !held.is_empty());
        }
        (roles, holders, guard.data.community_roles_revision, guard.data.reaction_roles.clone())
    };
    // Role reactions in a room the caller cannot open are not theirs to see.
    let mut reaction_roles = HashMap::new();
    for (message_id, entry) in reactions {
        if auth.is_bot && (crate::ai_spaces::is_human_space_id(&state, &entry.channel_id).await || crate::member_ai::room_id_is_closed(&state, auth.user_id, &entry.channel_id).await) { continue; }
        if matches!(crate::channel_access::channel_role_allows(&state, auth.user_id, &entry.channel_id).await, Ok(true)) {
            reaction_roles.insert(message_id, entry);
        }
    }
    Json(json!({ "roles": roles, "holders": holders, "revision": revision, "reactionRoles": reaction_roles })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutMemberRolesInput { role_ids: Vec<String> }

/// Staff give or take any listed role, self-chosen or not. The staff ranks
/// (owner, admin, moderator) are not in this list and are never set here.
async fn put_member_roles(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(user_id): Path<i64>,
    Json(input): Json<PutMemberRolesInput>,
) -> Response {
    let actor = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if input.role_ids.len() > MAX_ROLES_HELD { return json_error(StatusCode::BAD_REQUEST, "Choose at most 64 roles"); }
    match state.wdb.get_user(user_id.max(0) as u64).await {
        Ok(Some(user)) if user_id > 0 && user.is_active && !user.password_hash.is_empty() => {}
        Ok(_) => return json_error(StatusCode::BAD_REQUEST, "Roles are for active member accounts"),
        Err(error) => { tracing::error!(%error, "member lookup for roles failed"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "The member could not be checked"); }
    }
    if let Some(refusal) = crate::member_ai::staff_refusal(&state, actor, user_id).await {
        return ai_refused(refusal);
    }
    if user_id != actor && !state.outranks(actor, user_id).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can change another administrator's roles");
    }
    let result = commit_member_roles(&state, user_id, Some(actor), |data, _held| {
        let valid: std::collections::HashSet<_> = data.community_roles.iter().map(|role| role.id.as_str()).collect();
        let unique: std::collections::HashSet<_> = input.role_ids.iter().map(String::as_str).collect();
        if unique.len() != input.role_ids.len() || !unique.iter().all(|role| valid.contains(role)) {
            return Err((StatusCode::BAD_REQUEST, "Choose only roles from the current list"));
        }
        Ok(input.role_ids.clone())
    }).await;
    match result {
        Ok(role_ids) => Json(json!({ "userId": user_id, "roleIds": role_ids })).into_response(),
        Err((status, message)) => json_error(status, message),
    }
}

/// The most people one answer names. The number is always the whole one.
const WAITING_SHOWN: usize = 200;

/// Members without any listed role, the longest waiting first, for those who
/// can give them one. Staff, bots and guests wait for nothing.
async fn get_waiting_members(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let users = match state.wdb.list_users().await {
        Ok(users) => users,
        Err(error) => { tracing::error!(%error, "waiting members could not be read"); return json_error(StatusCode::SERVICE_UNAVAILABLE, "Members could not be read"); }
    };
    let (on, with_role): (bool, HashSet<i64>) = {
        let guard = state.server_center.read().await;
        (guard.data.wait_for_role, guard.data.member_community_roles.iter().filter(|(_, held)| !held.is_empty()).map(|(user, _)| *user).collect())
    };
    let mut waiting = Vec::new();
    if on {
        let blacklist = match state.get_blacklist().await {
            Some(value) => value, None => return json_error(StatusCode::SERVICE_UNAVAILABLE, "Members could not be read"),
        };
        for user in users {
            let id = user.user_id as i64;
            if !user.is_active || user.is_bot || user.password_hash.is_empty() || with_role.contains(&id)
                || state.is_bot_user(user.user_id).await || blacklist.is_user_banned(id).await.is_some() || is_staff(&state, id).await { continue; }
            waiting.push((user.created_at_micros, id, user.username, user.handle));
        }
        waiting.sort();
    }
    let total = waiting.len();
    let members: Vec<Value> = waiting.into_iter().take(WAITING_SHOWN)
        .map(|(joined, id, username, handle)| json!({ "userId": id, "username": username, "handle": handle, "joinedAt": joined / 1000 })).collect();
    Json(json!({ "on": on, "total": total, "members": members })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PutWaitingInput { on: bool }

/// `_auth` turns a caller without an account away before the body is read.
async fn put_waiting_members(State(state): State<Arc<AppState>>, _auth: AuthUser, headers: HeaderMap, Json(input): Json<PutWaitingInput>) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    let mut guard = state.server_center.write().await;
    let before = std::mem::replace(&mut guard.data.wait_for_role, input.on);
    if let Err(error) = guard.persist() {
        guard.data.wait_for_role = before;
        tracing::error!(%error, "waiting for a role could not be saved");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "The setting could not be saved");
    }
    Json(json!({ "on": input.on })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutRaidModeInput {
    minutes: u32,
    /// What happens to the guests inside: `{mode, graceMinutes}`. Kept as it
    /// came, so a choice that makes no sense never holds up raid mode.
    #[serde(default)]
    guest_departure: Value,
}

async fn put_raid_mode(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(input): Json<PutRaidModeInput>,
) -> Response {
    if let Err(resp) = crate::api::admin::admin_auth(&headers, &state).await { return resp; }
    if input.minutes > 1440 { return json_error(StatusCode::BAD_REQUEST, "Raid posture can last at most 24 hours"); }
    let until = if input.minutes == 0 { None } else {
        Some((chrono::Utc::now() + chrono::Duration::minutes(input.minutes as i64)).to_rfc3339())
    };
    let departure = if input.minutes == 0 || input.guest_departure.is_null() { None } else {
        crate::guest_departure::parse_departure(
            Some(input.guest_departure.get("mode").unwrap_or(&Value::Null)), input.guest_departure.get("graceMinutes"))
    };
    // Guests are welcome again when raid mode ends, so a notice has to end before that.
    let departure = match departure {
        Some(Departure::Notice { minutes }) if minutes >= input.minutes => Some(match input.minutes - 1 {
            0 => Departure::SignOutNow,
            minutes => Departure::Notice { minutes },
        }),
        choice => choice,
    };
    // Note whether guest access was open before raid mode, and what the admin
    // chose for the guests inside (question 2).
    let closing = crate::guest_departure::before_closing(&state, departure).await;
    let saved = {
        let mut guard = store.write().await;
        let before = guard.data.clone();
        guard.data.raid_mode.until = until.clone();
        if let Err(error) = guard.persist() {
            guard.data = before;
            tracing::error!(%error, "failed to persist raid posture");
            false
        } else { true }
    };
    // Raid mode closes guest access: sign out the guests already inside, now or
    // after the notice chosen.
    let applied = crate::guest_departure::after_closing(&state, closing, saved).await;
    if !saved { return json_error(StatusCode::SERVICE_UNAVAILABLE, "Raid posture could not be saved"); }
    let mut answer = json!({ "active": until.is_some(), "until": until });
    if let Some(applied) = applied { answer["guestDeparture"] = applied.as_json(); }
    Json(answer).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateReportInput {
    channel_id: String,
    message_id: String,
    reason: String,
    comment: Option<String>,
    /// Plaintext intentionally disclosed by a participant reporting an E2EE
    /// message. Ignored for server-readable messages so clients cannot replace
    /// authoritative evidence with fabricated text.
    disclosed_snapshot: Option<String>,
}

/// How many reports one person may have that staff have not closed yet.
const MAX_OPEN_REPORTS: usize = 100;

/// The words a report keeps: as many as a message may have, so all but those of an older, longer
/// one. "[…]" at the end says that it went on.
fn kept_words(mut text: String) -> String {
    if let Some((end, _)) = text.char_indices().nth(crate::message_content::MAX_TEXT_CHARS) {
        text.truncate(end);
        text.push_str("\n[…]");
    }
    text
}

struct ReportEvidence {
    created_at_micros: i64,
    snapshot: String,
    deleted: bool,
    author_user_id: u64,
    author_username: String,
}

async fn report_evidence(state: &Arc<AppState>, channel_id: &str, message_id: &str) -> Result<ReportEvidence, Response> {
    match state.wdb.get_message_typed(message_id).await {
        Ok(Some(message)) if message.channel_id == channel_id => {
            let author_username = state.wdb.get_user(message.author_user_id).await.ok().flatten()
                .map(|u| u.username).unwrap_or_else(|| format!("User {}", message.author_user_id));
            return Ok(ReportEvidence {
                snapshot: message.content,
                created_at_micros: message.created_at_micros,
                deleted: message.is_deleted,
                author_user_id: message.author_user_id,
                author_username,
            });
        }
        Ok(Some(_)) => return Err(json_error(StatusCode::BAD_REQUEST, "Message does not belong to that channel")),
        Ok(None) => {}
        Err(error) => {
            tracing::debug!(%error, message_id, "durable report lookup unavailable; checking live session evidence");
        }
    }

    let live = {
        let sessions = state.session_messages.read().await;
        sessions.get(channel_id).and_then(|messages| {
            messages.iter().find(|message| message.get("id").and_then(|v| v.as_str()) == Some(message_id)).cloned()
        })
    };
    let Some(message) = live else { return Err(json_error(StatusCode::NOT_FOUND, "Message is no longer available to report")); };
    let snapshot = message.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let author_username = message.get("user").and_then(|v| v.as_str()).unwrap_or("Unknown user").to_string();
    let author_user_id = message.get("userId").and_then(|v| v.as_str())
        .and_then(|id| id.strip_prefix("user-").unwrap_or(id).parse::<u64>().ok())
        .unwrap_or(0);
    let created_at_micros = message.get("bornAt").and_then(|v| v.as_i64()).unwrap_or(0).saturating_mul(1000);
    Ok(ReportEvidence { created_at_micros, snapshot, deleted: false, author_user_id, author_username })
}

async fn create_report(
    State(state): State<Arc<AppState>>, auth: AuthUser,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Json(input): Json<CreateReportInput>,
) -> Response {
    let channel = match crate::channel_access::require_access(&state, auth.user_id, &input.channel_id).await {
        Ok(channel) => channel,
        Err(error) => return error.into_response(),
    };
    let cutoff = match crate::channel_access::history_cutoff(&state, &auth, &channel).await {
        Ok(cutoff) => cutoff,
        Err(error) => return error.into_response(),
    };
    // Until the report is saved: see `UploadWrites::hold`.
    let _files_stay = state.wdb.upload_writes.hold().await;
    let mut evidence = match report_evidence(&state, &input.channel_id, &input.message_id).await {
        Ok(evidence) => evidence,
        Err(response) => return response,
    };
    // The answer quotes the message, so nobody can report one they may not
    // read. Same answer as for a message that is gone.
    // One that was deleted or ran out is gone: the database keeps its words, and
    // nobody reads them back this way.
    if evidence.deleted || crate::ai_spaces::is_hidden(cutoff, evidence.created_at_micros) {
        return json_error(StatusCode::NOT_FOUND, "Message is no longer available to report");
    }
    let reason: String = input.reason.trim().chars().take(80).collect();
    if reason.is_empty() { return json_error(StatusCode::BAD_REQUEST, "Choose a report reason"); }
    let comment = input.comment.map(|s| s.trim().chars().take(1000).collect::<String>()).filter(|s| !s.is_empty());

    let source = if crate::api::e2ee::is_ciphertext(&evidence.snapshot) {
        // The server can prove which ciphertext/message/user was reported, but
        // by design cannot prove that the participant-disclosed plaintext is a
        // decryption of that ciphertext. Preserve and label it as disclosure,
        // never as server-verified plaintext.
        let disclosed = input.disclosed_snapshot
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let Some(disclosed) = disclosed else {
            return json_error(StatusCode::BAD_REQUEST, "Reporting an E2EE message requires explicit plaintext disclosure from your client");
        };
        evidence.snapshot = disclosed;
        "user_report_e2ee_disclosure"
    } else {
        "user_report"
    };

    let report = ModerationReport {
        id: uuid::Uuid::new_v4().to_string(), source: source.into(),
        channel_id: input.channel_id, message_id: input.message_id,
        message_snapshot: kept_words(evidence.snapshot), evidence_deleted_at: None,
        evidence_expires_at: store.read().await.data.privacy.report_evidence_days
            .map(|days| (chrono::Utc::now() + chrono::Duration::days(i64::from(days))).to_rfc3339()),
        message_was_deleted: evidence.deleted,
        author_user_id: evidence.author_user_id, author_username: evidence.author_username,
        reporter_user_id: auth.user_id, reporter_username: auth.username,
        reason, comment, created_at: chrono::Utc::now().to_rfc3339(), status: ReportStatus::Open,
        assigned_to_user_id: None, assigned_to_username: None, resolution: None, staff_comments: Vec::new(),
        actions: Vec::new(),
    };
    // Unread, the report goes without them: they are then looked for when one would be erased.
    let files = crate::upload_uses::names_in_message(&state, &report.channel_id, &report.message_id).await.ok();
    let mut guard = store.write().await;
    let open = |other: &&ModerationReport| other.source.starts_with("user_report") && other.reporter_user_id == auth.user_id
        && matches!(other.status, ReportStatus::Open | ReportStatus::Reviewing);
    // Said once already: the same words for the same reason, still kept as evidence, and no other note.
    let now = chrono::Utc::now();
    if let Some(first) = guard.data.reports.iter().filter(open).find(|other| {
        other.channel_id == report.channel_id && other.message_id == report.message_id && holds_evidence(other, now)
            && other.message_snapshot == report.message_snapshot && other.reason == report.reason
            && (report.comment.is_none() || other.comment == report.comment)
    }) {
        // Without what staff added to it: that is not the reporter's to read.
        let first = ModerationReport { assigned_to_user_id: None, assigned_to_username: None, resolution: None,
            staff_comments: Vec::new(), actions: Vec::new(), ..first.clone() };
        return Json(json!({ "report": first })).into_response();
    }
    if guard.data.reports.iter().filter(open).count() >= MAX_OPEN_REPORTS {
        return json_error(StatusCode::TOO_MANY_REQUESTS, &format!("You have {MAX_OPEN_REPORTS} reports that staff have not closed yet. \
            Wait until they have dealt with some of them, or write to them directly"));
    }
    let before = guard.data.clone();
    guard.data.reports.push(report.clone());
    if let Some(files) = files { guard.data.report_files.insert(report.id.clone(), files); }
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist moderation report");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Report could not be saved");
    }
    Json(json!({ "report": report })).into_response()
}

/// A report whose message is still needed as evidence: made by a member, not
/// closed yet, and its evidence neither removed nor run out.
fn holds_evidence(report: &ModerationReport, now: chrono::DateTime<chrono::Utc>) -> bool {
    report.source.starts_with("user_report")
        && matches!(report.status, ReportStatus::Open | ReportStatus::Reviewing)
        && report.evidence_deleted_at.is_none()
        && report.evidence_expires_at.as_deref()
            .and_then(|until| chrono::DateTime::parse_from_rfc3339(until).ok())
            .is_none_or(|until| until > now)
}

pub(crate) struct HeldEvidence {
    pub channel_id: String,
    pub message_id: String,
    pub snapshot: String,
    /// `None` for a report from before they were noted.
    pub files: Option<Vec<String>>,
}

pub(crate) async fn reports_holding_evidence(state: &AppState) -> Vec<HeldEvidence> {
    let guard = state.server_center.read().await;
    let now = chrono::Utc::now();
    guard.data.reports.iter().filter(|report| holds_evidence(report, now)).map(|report| guard.data.evidence_of(report)).collect()
}

impl ServerCenterData {
    fn evidence_of(&self, report: &ModerationReport) -> HeldEvidence {
        HeldEvidence {
            channel_id: report.channel_id.clone(),
            message_id: report.message_id.clone(),
            snapshot: report.message_snapshot.clone(),
            files: self.report_files.get(&report.id).cloned(),
        }
    }

    /// What this report held, when the change since `before` ended that.
    fn ended_since(&self, before: &ServerCenterData, report_id: &str) -> Option<HeldEvidence> {
        let now = chrono::Utc::now();
        let find = |data: &ServerCenterData| data.reports.iter().position(|report| report.id == report_id && holds_evidence(report, now));
        let held = find(before)?;
        find(self).is_none().then(|| before.evidence_of(&before.reports[held]))
    }
}

/// A report has ended: erase the files that waited for it. In a task of
/// its own, because it can read everything stored.
fn release_files(state: &Arc<AppState>, by: i64, report: HeldEvidence) {
    let app = state.clone();
    state.instance_operations.spawn(async move { crate::upload_uses::erase_waiting(&app, Some(crate::upload_uses::Released { by, report })).await });
}

/// A safety flag is a case reference, not a second content-retention path.
/// Staff can inspect a durable room's normal history while it exists; a Live
/// message disappears on its ordinary schedule unless a participant reports it.
pub async fn record_safety_flag(
    state: &AppState, channel_id: &str, message_id: &str,
    author_user_id: i64, author_username: &str, rule: &SafetyRule,
) -> anyhow::Result<()> {
    let comment = format!("Matched safety rule '{}' after the message was accepted. No message snapshot was retained by this flag.", rule.name);
    open_safety_report(state, channel_id, message_id, author_user_id, author_username, rule, comment).await
}

/// `record_safety_flag` for a message that is stored and that the room was told of. Whoever
/// wrote it hears nothing when the report cannot be saved: they would only send it again.
pub async fn report_flagged(
    state: &AppState, channel_id: &str, message_id: &str,
    author_user_id: i64, author_username: &str, rule: Option<&SafetyRule>,
) {
    let Some(rule) = rule else { return };
    if let Err(error) = record_safety_flag(state, channel_id, message_id, author_user_id, author_username, rule).await {
        tracing::error!(message_id, %error, "a safety rule marked this message for the staff, but the report could not be saved");
    }
}

/// The same for a post of a bot that a rule refused. There is no message, so the
/// report names none. A bot may try again and again: one open report for this bot,
/// room and rule says it.
pub async fn record_refused_bot_post(
    state: &AppState, channel_id: &str, bot: i64, name: &str, rule: &SafetyRule,
) -> anyhow::Result<()> {
    let comment = format!("Matched safety rule '{}'. The bot's post was refused and not kept. A rule does not time out or ban a bot.", rule.name);
    open_safety_report(state, channel_id, "", bot, name, rule, comment).await
}

/// How many open flags one account may have from one rule in one room. The newest one says
/// that more are not listed.
const MAX_OPEN_FLAGS: usize = 20;
const MORE_FLAGS: &str = "More messages of theirs that match it here are not listed until staff close some of them.";

async fn open_safety_report(
    state: &AppState, channel_id: &str, message_id: &str,
    author_user_id: i64, author_username: &str, rule: &SafetyRule, mut comment: String,
) -> anyhow::Result<()> {
    let mut guard = state.server_center.write().await;
    // The comment names the rule. What a flag says of more goes on after it.
    let listed: Vec<usize> = guard.data.reports.iter().enumerate().filter(|(_, open)| open.source == SAFETY_FLAG
        && open.author_user_id as i64 == author_user_id && open.channel_id == channel_id
        && open.comment.as_deref().is_some_and(|said| said.starts_with(&comment))
        && matches!(open.status, ReportStatus::Open | ReportStatus::Reviewing)).map(|(at, _)| at).collect();
    let more = |open: usize| format!(" This person has {open} open flags of this rule in this room. {MORE_FLAGS}");
    if message_id.is_empty() {
        if !listed.is_empty() { return Ok(()); }
    } else if listed.len() >= MAX_OPEN_FLAGS {
        if listed.iter().any(|at| guard.data.reports[*at].comment.as_deref().is_some_and(|said| said.ends_with(MORE_FLAGS))) {
            return Ok(());
        }
        // An older version stored as many as came and said nothing, or staff closed the one that says it.
        let newest = listed[listed.len() - 1];
        let before = guard.data.reports[newest].comment.replace(comment + &more(listed.len()));
        if let Err(error) = guard.persist() {
            guard.data.reports[newest].comment = before;
            return Err(error);
        }
        return Ok(());
    } else if listed.len() + 1 == MAX_OPEN_FLAGS {
        comment.push_str(&more(MAX_OPEN_FLAGS));
    }
    let before = guard.data.clone();
    let report = ModerationReport {
        id: uuid::Uuid::new_v4().to_string(), source: SAFETY_FLAG.into(),
        channel_id: channel_id.into(), message_id: message_id.into(),
        message_snapshot: String::new(), evidence_deleted_at: None, evidence_expires_at: None,
        message_was_deleted: false,
        author_user_id: u64::try_from(author_user_id)?, author_username: author_username.into(),
        reporter_user_id: 0, reporter_username: "Safety rule".into(),
        reason: rule.reason.clone().unwrap_or_else(|| format!("Safety rule: {}", rule.name)),
        comment: Some(comment),
        created_at: chrono::Utc::now().to_rfc3339(), status: ReportStatus::Open,
        assigned_to_user_id: None, assigned_to_username: None, resolution: None,
        staff_comments: Vec::new(), actions: Vec::new(),
    };
    guard.data.reports.push(report);
    if let Err(error) = guard.persist() {
        guard.data = before;
        return Err(error);
    }
    Ok(())
}

async fn list_reports(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>,
) -> Response {
    let (user_id, _) = match staff_auth(&headers, &state).await { Ok(v) => v, Err(resp) => return resp };
    // Read before the store guard: nothing below may wait on another lock.
    let is_owner = state.is_owner(user_id).await;
    let mut guard = store.write().await;
    if let Err(error) = guard.expire_evidence() {
        tracing::error!(%error, "expired report evidence could not be removed");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Report evidence expiry could not be saved");
    }
    let mut reports = guard.data.reports.clone();
    drop(guard);
    for report in &mut reports { hide_private_chat(&state, user_id, report).await; }
    let may_handle = may_handle_reports(&state, user_id).await;
    let sees = sees_reports_about(&state, user_id, is_owner);
    reports.retain(|report| sees(report.author_user_id));
    reports.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    // The app goes by this and not by the caller's role word, which says
    // nothing of an admin named in the server's configuration.
    Json(json!({ "reports": reports, "youMayHandleReports": may_handle })).into_response()
}

/// Whose messages this member of staff sees reports about. They see nothing of a report (or safety flag) about
/// their own: not that it exists, nor its room, reason or reporter. The owner is exempt. Status and comment routes
/// refuse such a case by id. Nor of one about an AI they keep, or while it cannot be read whose it is.
fn sees_reports_about(state: &AppState, reader: i64, is_owner: bool) -> impl Fn(u64) -> bool + '_ {
    let bots = state.bot_registry.ids();
    move |author| is_owner || (author as i64 != reader && (!bots.contains(&author) || match state.member_ais.of(author) {
        Ok(ai) => ai.is_none_or(|ai| ai.keeper as i64 != reader),
        Err(_) => false,
    }))
}

/// For the overview: how many reports staff have not closed yet, of those this member of staff sees in the list.
pub(crate) async fn open_reports_for(state: &AppState, reader: i64) -> u64 {
    let is_owner = state.is_owner(reader).await;
    // By author, so that many reports about one AI ask once whose it is.
    let mut about = std::collections::HashMap::<u64, u64>::new();
    for report in state.server_center.read().await.data.reports.iter().filter(|report| matches!(report.status, ReportStatus::Open | ReportStatus::Reviewing)) {
        *about.entry(report.author_user_id).or_default() += 1;
    }
    let sees = sees_reports_about(state, reader, is_owner);
    about.into_iter().filter(|(author, _)| sees(*author)).map(|(_, reports)| reports).sum()
}

/// A flag that a word filter raised in a private chat: the number of a DM names
/// both people, so staff who are not in the chat do not get it. What is left says
/// that the chat is private, which decides what staff can do about it. A report
/// that one of the people made names the chat, as they chose to.
async fn hide_private_chat(state: &AppState, reader: i64, report: &mut ModerationReport) {
    if report.source != SAFETY_FLAG { return; }
    // Kept from the reader as well when it cannot be told.
    if matches!(crate::channel_access::private_chat_hidden_from(state, reader, &report.channel_id).await, Ok(false)) { return; }
    report.channel_id = if report.channel_id.starts_with("dm-") { "dm-hidden" } else { "group-hidden" }.into();
}

const SAFETY_FLAG: &str = "safety_flag";
const ADMINS_HANDLE_REPORTS: &str = "On this server, reports are handled by admins";

/// May this member of staff take, resolve, dismiss and act on reports? Admins
/// and the owner always; moderators unless the owner says "admins only".
/// Reading reports and commenting never depend on it.
///
/// Saving the setting takes the reports lock, so a handler asks
/// `still_may_handle` once it holds that lock itself: nothing a moderator sent
/// before "admins only" lands after the owner was told it is saved.
async fn may_handle_reports(state: &AppState, user_id: i64) -> bool {
    still_may_handle(state, state.is_admin(user_id).await).await
}

/// The same with the caller's rank already read. It reads one file and waits
/// for no lock, so it may be asked while the reports lock is held.
async fn still_may_handle(state: &AppState, is_admin: bool) -> bool {
    is_admin || state.moderators_handle_reports().await
}

fn is_own_case(report: &ModerationReport, caller: i64, caller_is_owner: bool) -> bool {
    caller > 0 && report.author_user_id as i64 == caller && !caller_is_owner
}

const OWN_REPORT_REFUSAL: &str = "A report about your own message is handled by someone else";

/// Why staff may not act on an account that is an AI (`crate::member_ai`).
fn ai_refused(refusal: StaffRefusal) -> Response {
    json_error(if refusal == StaffRefusal::Unknown { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::FORBIDDEN }, refusal.text())
}

async fn list_my_reports(State(state): State<Arc<AppState>>, auth: AuthUser, Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>) -> Response {
    let mut reports: Vec<_> = store.read().await.data.reports.iter()
        .filter(|report| report.reporter_user_id == auth.user_id).cloned().collect();
    reports.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    if auth.is_bot {
        let mut open = Vec::with_capacity(reports.len());
        for report in reports {
            if !crate::ai_spaces::is_human_space_id(&state, &report.channel_id).await && !crate::member_ai::room_id_is_closed(&state, auth.user_id, &report.channel_id).await { open.push(report); }
        }
        reports = open;
    }
    let public: Vec<_> = reports.into_iter().map(|report| json!({
        "id": report.id, "channelId": report.channel_id, "messageId": report.message_id,
        "authorUsername": report.author_username, "reason": report.reason, "comment": report.comment,
        "createdAt": report.created_at, "status": report.status,
    })).collect();
    Json(json!({ "reports": public })).into_response()
}

#[derive(Debug, Deserialize)]
struct StaffCommentInput { body: String }

async fn add_staff_comment(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(report_id): Path<String>,
    Json(input): Json<StaffCommentInput>,
) -> Response {
    let (user_id, username) = match staff_auth(&headers, &state).await { Ok(v) => v, Err(resp) => return resp };
    let body: String = input.body.trim().chars().take(2000).collect();
    if body.is_empty() { return json_error(StatusCode::BAD_REQUEST, "Comment cannot be empty"); }
    // Anyone on staff may discuss a case; only a higher rank takes one about
    // a member of the commenter's rank or above into review.
    let subject = match store.read().await.data.reports.iter().find(|report| report.id == report_id) {
        Some(report) => report.author_user_id as i64,
        None => return json_error(StatusCode::NOT_FOUND, "Report not found"),
    };
    let subject_is_owner = subject > 0 && subject == user_id && state.is_owner(user_id).await;
    if subject > 0 && subject == user_id && !subject_is_owner {
        return json_error(StatusCode::FORBIDDEN, OWN_REPORT_REFUSAL);
    }
    let ai_refusal = crate::member_ai::staff_refusal(&state, user_id, subject).await;
    if ai_refusal == Some(StaffRefusal::Own) {
        return json_error(StatusCode::FORBIDDEN, OWN_REPORT_REFUSAL);
    }
    let is_admin = state.is_admin(user_id).await;
    let outranks = subject <= 0 || subject_is_owner || (ai_refusal.is_none() && state.outranks(user_id, subject).await);
    let mut guard = store.write().await;
    let may_move = outranks && still_may_handle(&state, is_admin).await;
    let before = guard.data.clone();
    let Some(report) = guard.data.reports.iter_mut().find(|report| report.id == report_id) else {
        return json_error(StatusCode::NOT_FOUND, "Report not found");
    };
    let comment = StaffComment { id: uuid::Uuid::new_v4().to_string(), author_user_id: user_id, author_username: username, body, created_at: chrono::Utc::now().to_rfc3339() };
    report.staff_comments.push(comment.clone());
    if may_move && matches!(report.status, ReportStatus::Open) { report.status = ReportStatus::Reviewing; }
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist moderation comment");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Comment could not be saved");
    }
    Json(json!({ "comment": comment })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateReportStatusInput { status: ReportStatus, resolution: Option<String>, assign_to_me: Option<bool> }

async fn update_report_status(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(report_id): Path<String>,
    Json(input): Json<UpdateReportStatusInput>,
) -> Response {
    let (user_id, username) = match staff_auth(&headers, &state).await { Ok(v) => v, Err(resp) => return resp };
    let subject = match store.read().await.data.reports.iter().find(|report| report.id == report_id) {
        Some(report) => report.author_user_id as i64,
        None => return json_error(StatusCode::NOT_FOUND, "Report not found"),
    };
    if subject > 0 && subject == user_id && !state.is_owner(user_id).await {
        return json_error(StatusCode::FORBIDDEN, OWN_REPORT_REFUSAL);
    }
    if !may_handle_reports(&state, user_id).await {
        return json_error(StatusCode::FORBIDDEN, ADMINS_HANDLE_REPORTS);
    }
    match crate::member_ai::staff_refusal(&state, user_id, subject).await {
        None => {}
        Some(StaffRefusal::Own) => return json_error(StatusCode::FORBIDDEN, OWN_REPORT_REFUSAL),
        Some(refusal) => return ai_refused(refusal),
    }
    if subject > 0 && subject != user_id && !state.outranks(user_id, subject).await {
        return json_error(StatusCode::FORBIDDEN, "A report about a member of your rank or above is handled by a higher rank");
    }
    let is_admin = state.is_admin(user_id).await;
    let mut guard = store.write().await;
    if !still_may_handle(&state, is_admin).await {
        return json_error(StatusCode::FORBIDDEN, ADMINS_HANDLE_REPORTS);
    }
    let before = guard.data.clone();
    let Some(report) = guard.data.reports.iter_mut().find(|report| report.id == report_id) else {
        return json_error(StatusCode::NOT_FOUND, "Report not found");
    };
    report.status = input.status;
    report.resolution = input.resolution.map(|s| s.trim().chars().take(1000).collect::<String>()).filter(|s| !s.is_empty());
    if input.assign_to_me.unwrap_or(false) {
        report.assigned_to_user_id = Some(user_id); report.assigned_to_username = Some(username);
    }
    let mut updated = report.clone();
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to persist moderation status");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Report status could not be saved");
    }
    let ended = guard.data.ended_since(&before, &report_id);
    drop(guard);
    if let Some(report) = ended { release_files(&state, user_id, report); }
    hide_private_chat(&state, user_id, &mut updated).await;
    Json(json!({ "report": updated })).into_response()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaseActionInput { kind: CaseActionKind, reason: Option<String>, minutes: Option<u32> }

async fn apply_report_action(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(report_id): Path<String>,
    Json(input): Json<CaseActionInput>,
) -> Response {
    let (actor_user_id, actor_username) = match staff_auth(&headers, &state).await { Ok(v) => v, Err(resp) => return resp };
    let _case_action = CASE_ACTION_GATE.lock().await;
    let report = match store.read().await.data.reports.iter().find(|report| report.id == report_id).cloned() {
        Some(report) => report,
        None => return json_error(StatusCode::NOT_FOUND, "Report not found"),
    };
    if !may_handle_reports(&state, actor_user_id).await {
        return json_error(StatusCode::FORBIDDEN, ADMINS_HANDLE_REPORTS);
    }
    let target_user_id = match i64::try_from(report.author_user_id) {
        Ok(id) => id,
        Err(_) => return json_error(StatusCode::BAD_REQUEST, "This report has no eligible target account"),
    };
    if target_user_id <= 0 || target_user_id == actor_user_id {
        return json_error(StatusCode::BAD_REQUEST, "This report has no eligible target account");
    }
    if state.is_owner(target_user_id).await {
        return json_error(StatusCode::FORBIDDEN, "The server owner cannot be restricted");
    }
    // Channel restrictions also reach a different admin while the owner's
    // "Admins can act on other admins" switch is on. Server bans never do.
    let channel_kind_action = matches!(input.kind, CaseActionKind::ChannelBan | CaseActionKind::ChannelTimeout
        | CaseActionKind::LiftChannelBan | CaseActionKind::LiftChannelTimeout);
    if let Some(refusal) = crate::member_ai::staff_refusal_or_peer(&state, actor_user_id, target_user_id, channel_kind_action.then_some(PeerAction::ChannelRestriction)).await {
        return ai_refused(refusal);
    }
    let strict = state.outranks(actor_user_id, target_user_id).await;
    let peer = !strict && channel_kind_action
        && state.outranks_or_peer(PeerAction::ChannelRestriction, actor_user_id, target_user_id).await;
    if !state.is_owner(actor_user_id).await && state.is_admin(target_user_id).await && !peer {
        return json_error(StatusCode::FORBIDDEN, "Only the owner can restrict another administrator");
    }
    if !strict && !peer {
        return json_error(StatusCode::FORBIDDEN, "You can only act on members of lower rank");
    }
    let server_action = matches!(input.kind, CaseActionKind::ServerBan | CaseActionKind::LiftServerBan);
    if server_action && !state.is_admin(actor_user_id).await {
        return json_error(StatusCode::FORBIDDEN, "Only administrators can ban an account from the server");
    }
    // Ending one there is allowed: a word filter can give it in a private chat, and
    // without this nobody, the owner included, could take it back.
    let lifts = matches!(input.kind, CaseActionKind::LiftChannelBan | CaseActionKind::LiftChannelTimeout);
    if !server_action && !lifts && matches!(state.wdb.get_channel_kind(&report.channel_id).await.as_deref(), Some("dm" | "group")) {
        return json_error(StatusCode::BAD_REQUEST, "Channel restrictions are for community channels");
    }
    let minutes = input.minutes.unwrap_or(10);
    if matches!(input.kind, CaseActionKind::ChannelTimeout) && !(1..=MAX_TIMEOUT_MINUTES).contains(&u64::from(minutes)) {
        return json_error(StatusCode::BAD_REQUEST, "Choose a timeout from 1 minute to 7 days");
    }
    let reason: String = input.reason.as_deref().unwrap_or(&report.reason).trim().chars().take(280).collect();
    if reason.is_empty() { return json_error(StatusCode::BAD_REQUEST, "Give a reason for this action"); }
    let Some(blacklist) = state.get_blacklist().await else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Restrictions could not be read");
    };
    // A lift ends every community timeout of this person, or none.
    let mut lines = Vec::new();
    if matches!(input.kind, CaseActionKind::LiftChannelTimeout) {
        lines = match community_timeout_lines(&state, &blacklist, target_user_id).await {
            Ok(lines) => lines,
            Err(response) => return response,
        };
        if let Err(response) = member_timeout_lift_check(&state, &store, actor_user_id, target_user_id, &lines, Some(PeerAction::ChannelRestriction)).await {
            return response;
        }
    } else if peer {
        let active = match input.kind {
            CaseActionKind::ChannelTimeout => blacklist.is_channel_timed_out(&report.channel_id, target_user_id).await,
            _ => blacklist.is_channel_banned(&report.channel_id, target_user_id).await,
        };
        if let Some(active) = active {
            let timeout = matches!(input.kind, CaseActionKind::ChannelTimeout);
            let owner = *state.owner_user_id.read().await;
            let guard = store.read().await;
            let placed = channel_restriction_placement(&guard.data, &report.channel_id, target_user_id, timeout, active.expires_at);
            if let Some(refusal) = peer_restriction_refusal(placed, owner) {
                return json_error(StatusCode::FORBIDDEN, refusal);
            }
        }
    }
    let expires = if matches!(input.kind, CaseActionKind::ChannelTimeout) {
        Some(chrono::Utc::now() + chrono::Duration::minutes(minutes as i64))
    } else { None };
    let mut action = CaseAction {
        id: uuid::Uuid::new_v4().to_string(), kind: input.kind.clone(),
        actor_user_id, actor_username, target_user_id, reason: reason.clone(),
        created_at: chrono::Utc::now().to_rfc3339(), expires_at: expires.as_ref().map(|at| at.to_rfc3339()),
        outcome: "pending".into(),
    };

    // The pending journal is durable before applying the restriction. If a
    // crash lands between the two files, staff see an unresolved action.
    let is_admin = state.is_admin(actor_user_id).await;
    {
        let mut guard = store.write().await;
        if !still_may_handle(&state, is_admin).await {
            return json_error(StatusCode::FORBIDDEN, ADMINS_HANDLE_REPORTS);
        }
        let before = guard.data.clone();
        let Some(current) = guard.data.reports.iter_mut().find(|item| item.id == report_id) else {
            return json_error(StatusCode::NOT_FOUND, "Report not found");
        };
        current.actions.push(action.clone());
        current.status = ReportStatus::Reviewing;
        if let Err(error) = guard.persist() {
            guard.data = before;
            tracing::error!(%error, "failed to journal moderation action");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "Action could not be recorded");
        }
    }

    // Who is banned a second time, or from a room that is closed to them, does
    // not see it: note that before the ban.
    let io = state.socket_io();
    let seen = if matches!(input.kind, CaseActionKind::ChannelBan) {
        let mut rooms = vec![report.channel_id.clone()];
        rooms.extend(crate::socketio::breakout_ids(&state).await);
        crate::socketio::note_rooms(&state, &io, Some(target_user_id), &rooms).await
    } else { None };
    let mut lifted = 0;
    let mut result = match input.kind {
            CaseActionKind::ServerBan => blacklist.add_user(target_user_id, &reason, None).await,
            CaseActionKind::ChannelBan => blacklist.restrict_channel(&report.channel_id, target_user_id, &reason, None).await,
            CaseActionKind::ChannelTimeout => blacklist.restrict_channel(&report.channel_id, target_user_id, &reason, expires.as_ref().map(|at| at.timestamp() as u64)).await,
            CaseActionKind::LiftServerBan => blacklist.remove_user(target_user_id).await,
            CaseActionKind::LiftChannelBan => blacklist.remove_channel_restriction(&report.channel_id, target_user_id, false).await,
            CaseActionKind::LiftChannelTimeout => {
                // This report's own line goes too when it has already run out.
                let mut channels: Vec<String> = lines.iter().map(|(channel, _)| channel.clone()).collect();
                if !channels.contains(&report.channel_id) { channels.push(report.channel_id.clone()); }
                blacklist.remove_channel_timeouts(target_user_id, &channels).await.map(|count| lifted = count)
            }
    };
    // The ban or its lift is saved: private access follows at once, also when
    // the sign-out below fails.
    if result.is_ok() && server_action {
        crate::api::tailcat::refresh_private_access(&state.tailcat);
    }
    if result.is_ok() && matches!(action.kind, CaseActionKind::ServerBan) {
        state.bot_sponsors.end_shares_of(target_user_id);
        if let Err(error) = state.revoke_user(target_user_id).await {
            // The ban itself is saved, and the account is cut off below.
            state.livekit_removals().signed_out(
                crate::api::livekit_removal::RemovalScope::Account { user_id: target_user_id, keep_tags: vec![] },
                chrono::Utc::now().timestamp(),
            );
            result = Err(error.into());
        }
        if let Some(io) = state.socket_io() {
            crate::socketio::evict_server_user(&io, target_user_id);
            crate::socketio::emit_staff_action(&io, target_user_id, "user-banned", &json!({ "targetUserId": target_user_id }));
        }
    }
    if result.is_ok() && matches!(action.kind, CaseActionKind::LiftServerBan) {
        if let Some(io) = state.socket_io() {
            crate::socketio::emit_staff_action(&io, target_user_id, "user-unbanned", &json!({ "targetUserId": target_user_id }));
        }
    }
    if result.is_ok() && matches!(action.kind, CaseActionKind::ChannelBan) {
        crate::api::livekit_removal::channel_banned(&state, target_user_id, &report.channel_id);
        if let (Some(io), Some(seen)) = (&io, &seen) {
            crate::socketio::evict_channel_user_seen(io, &state, &report.channel_id, target_user_id, seen).await;
            crate::socketio::refresh_unsure(io, seen);
        }
    }
    if result.is_ok() && matches!(action.kind, CaseActionKind::LiftChannelBan) {
        crate::api::livekit_removal::channel_ban_lifted(&state, target_user_id, &report.channel_id);
        crate::socketio::announce_new_shared_members(&state, &report.channel_id, target_user_id);
        // The room is back in their list without a reload.
        if let Some(io) = &io {
            crate::socketio::refresh_account(io, target_user_id);
        }
    }
    // A timeout takes the person out of every voice room. A lift puts nobody
    // back: they may join again themselves.
    if result.is_ok() && matches!(action.kind, CaseActionKind::ChannelTimeout) {
        crate::socketio::remove_timed_out_from_voice(&state, target_user_id).await;
    }
    action.outcome = if result.is_ok() { "applied".into() } else { "failed".into() };
    {
        let mut guard = store.write().await;
        let before = guard.data.clone();
        if let Some(current) = guard.data.reports.iter_mut().find(|item| item.id == report_id) {
            if let Some(saved) = current.actions.iter_mut().find(|item| item.id == action.id) {
                saved.outcome = action.outcome.clone();
            }
        }
        if result.is_ok() && matches!(action.kind, CaseActionKind::LiftChannelTimeout) {
            journal_lift_elsewhere(&mut guard.data, &lines, Some(&report_id), &action);
        }
        if let Err(error) = guard.persist() {
            guard.data = before;
            tracing::error!(%error, "moderation action outcome could not be saved");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "Action may have applied; inspect the restriction and pending case entry");
        }
    }
    if let Err(error) = result {
        tracing::error!(%error, "moderation action failed");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Restriction could not be saved; the failed action is recorded in the case");
    }
    let mut answer = json!({ "action": action });
    if matches!(input.kind, CaseActionKind::LiftChannelTimeout) { answer["liftedCount"] = json!(lifted); }
    Json(answer).into_response()
}

/// One case action or lift at a time: who placed a restriction must not change
/// between the check and the write. Safety rules do not take it; what they
/// place has no recorded placer. Take it before the store lock, and never while
/// a channel's publication gate is held.
static CASE_ACTION_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The case action that placed the restriction that is in force now: the newest
/// one of its kind for this channel and person, applied, with the same end.
/// `None` when nothing on record matches (a safety rule, a hand-written line,
/// an action whose outcome was never saved).
fn channel_restriction_placement<'a>(
    data: &'a ServerCenterData, channel_id: &str, target: i64, timeout: bool, live_expires: Option<u64>,
) -> Option<&'a CaseAction> {
    let family = |kind: &CaseActionKind| if timeout {
        matches!(kind, CaseActionKind::ChannelTimeout | CaseActionKind::LiftChannelTimeout)
    } else {
        matches!(kind, CaseActionKind::ChannelBan | CaseActionKind::LiftChannelBan)
    };
    let parse = |time: &str| chrono::DateTime::parse_from_rfc3339(time).ok();
    let newest = data.reports.iter()
        .filter(|report| report.channel_id == channel_id)
        .flat_map(|report| &report.actions)
        .filter(|action| action.target_user_id == target && family(&action.kind))
        .max_by_key(|action| parse(&action.created_at))?;
    let ends = match newest.expires_at.as_deref() {
        Some(time) => Some(parse(time)?.timestamp() as u64),
        None => None,
    };
    (matches!(newest.kind, CaseActionKind::ChannelTimeout | CaseActionKind::ChannelBan)
        && newest.outcome == "applied" && ends == live_expires).then_some(newest)
}

/// Why an admin may not lift or replace this restriction on another admin.
fn peer_restriction_refusal(placed: Option<&CaseAction>, owner: Option<i64>) -> Option<&'static str> {
    match placed {
        None => Some("This restriction has no recorded placer; only the owner can lift or replace it"),
        Some(action) if Some(action.actor_user_id) == owner =>
            Some("Only the owner can lift or replace a restriction the owner placed on an administrator"),
        Some(_) => None,
    }
}

/// The person's running timeouts that hold in every community channel, with
/// the channel each was given in. A channel that cannot be read refuses.
async fn community_timeout_lines(
    state: &AppState, blacklist: &crate::blacklist::BlacklistManager, target: i64,
) -> Result<Vec<(String, crate::blacklist::BlacklistEntry)>, Response> {
    let mut lines = Vec::new();
    for (channel, line) in blacklist.active_channel_timeouts_for_user(target).await {
        match crate::channel_access::is_private_chat_id(state, &channel).await {
            Ok(true) => {}
            Ok(false) => lines.push((channel, line)),
            Err(error) => {
                tracing::error!(%error, "a member's timeouts could not be read");
                return Err(json_error(StatusCode::SERVICE_UNAVAILABLE, "This member's timeouts could not be read"));
            }
        }
    }
    lines.sort_by_key(|(_, line)| line.expires_at.unwrap_or(u64::MAX));
    Ok(lines)
}

/// Whether `actor` may see this member's timeouts at all; the first refusals of
/// `member_timeout_lift_check`. `Ok(true)`: only as another admin.
async fn member_timeout_access(state: &AppState, actor: i64, target: i64, peer: Option<PeerAction>) -> Result<bool, Response> {
    if actor == target {
        return Err(json_error(StatusCode::FORBIDDEN, "You cannot end your own timeout"));
    }
    if state.is_owner(target).await {
        return Err(json_error(StatusCode::FORBIDDEN, "The server owner cannot be restricted"));
    }
    // An AI of the owner can be timed out by a word filter, and staff end that as
    // for a person; `member_timeout_lift_check` keeps them from what the owner placed.
    if !crate::member_ai::is_the_owners(state, actor, target).await {
        if let Some(refusal) = crate::member_ai::staff_refusal_or_peer(state, actor, target, peer).await {
            return Err(ai_refused(refusal));
        }
    }
    if state.outranks(actor, target).await {
        return Ok(false);
    }
    if let Some(action) = peer {
        if state.outranks_or_peer(action, actor, target).await {
            return Ok(true);
        }
    }
    Err(json_error(StatusCode::FORBIDDEN, if state.is_admin(target).await {
        "Only the owner can restrict another administrator"
    } else {
        "You can only act on members of lower rank"
    }))
}

/// Whether `actor` may end all of these timeouts: from the member's report, from
/// their profile, and what the profile shows. One line an admin may not lift
/// from another admin refuses them all.
async fn member_timeout_lift_check(
    state: &AppState, store: &RwLock<ServerCenterStore>, actor: i64, target: i64,
    lines: &[(String, crate::blacklist::BlacklistEntry)], peer: Option<PeerAction>,
) -> Result<(), Response> {
    if !member_timeout_access(state, actor, target, peer).await? {
        if crate::member_ai::is_the_owners(state, actor, target).await {
            let guard = store.read().await;
            if lines.iter().any(|(channel, line)| channel_restriction_placement(&guard.data, channel, target, true, line.expires_at).is_some()) {
                return Err(ai_refused(StaffRefusal::Rank));
            }
        }
        return Ok(());
    }
    let owner = *state.owner_user_id.read().await;
    let guard = store.read().await;
    for (channel, line) in lines {
        let placed = channel_restriction_placement(&guard.data, channel, target, true, line.expires_at);
        if let Some(refusal) = peer_restriction_refusal(placed, owner) {
            return Err(json_error(StatusCode::FORBIDDEN, refusal));
        }
    }
    Ok(())
}

/// Say in every other report whose timeout ended just now that it was lifted.
fn journal_lift_elsewhere(
    data: &mut ServerCenterData, lines: &[(String, crate::blacklist::BlacklistEntry)], from: Option<&str>, lift: &CaseAction,
) {
    for report in &mut data.reports {
        if Some(report.id.as_str()) == from || !lines.iter().any(|(channel, _)| *channel == report.channel_id) { continue; }
        let running = report.actions.iter().rev()
            .find(|action| matches!(action.kind, CaseActionKind::ChannelTimeout | CaseActionKind::LiftChannelTimeout))
            .is_some_and(|action| action.target_user_id == lift.target_user_id
                && matches!(action.kind, CaseActionKind::ChannelTimeout) && action.outcome == "applied");
        if !running { continue; }
        report.actions.push(CaseAction {
            id: uuid::Uuid::new_v4().to_string(),
            kind: CaseActionKind::LiftChannelTimeout,
            reason: match from {
                Some(id) => format!("Ended together with the timeout from report {id}"),
                None => "Ended from the member's profile".into(),
            },
            expires_at: None,
            outcome: "applied".into(),
            ..lift.clone()
        });
    }
}

/// The member's community timeouts for staff above them: until when, and
/// whether a report was behind each. No channel and no rule is named, because
/// staff may not be able to open the one or read the other.
async fn get_member_timeouts(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(target): Path<i64>,
) -> Response {
    let (actor, _) = match staff_auth(&headers, &state).await { Ok(v) => v, Err(resp) => return resp };
    if let Err(refusal) = member_timeout_access(&state, actor, target, Some(PeerAction::ChannelRestriction)).await { return refusal; }
    if !matches!(state.wdb.get_user(target as u64).await, Ok(Some(_))) {
        return json_error(StatusCode::NOT_FOUND, "Member not found");
    }
    let Some(blacklist) = state.get_blacklist().await else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "This member's timeouts could not be read");
    };
    let lines = match community_timeout_lines(&state, &blacklist, target).await { Ok(lines) => lines, Err(resp) => return resp };
    let can_lift = member_timeout_lift_check(&state, &store, actor, target, &lines, Some(PeerAction::ChannelRestriction)).await.is_ok();
    let guard = store.read().await;
    let timeouts: Vec<Value> = lines.iter().map(|(channel, line)| {
        let placed = channel_restriction_placement(&guard.data, channel, target, true, line.expires_at);
        json!({
            "until": line.expires_at.and_then(|end| chrono::DateTime::from_timestamp(end as i64, 0))
                .map(|end| end.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
            "source": if placed.is_some() { "report" } else { "no_report" },
            "reason": placed.map(|action| action.reason.clone()),
        })
    }).collect();
    Json(json!({ "timeouts": timeouts, "canLift": can_lift })).into_response()
}

/// End all of a member's community timeouts at once, without a report.
async fn lift_member_timeouts(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(target): Path<i64>,
) -> Response {
    let (actor, actor_username) = match staff_auth(&headers, &state).await { Ok(v) => v, Err(resp) => return resp };
    let _case_action = CASE_ACTION_GATE.lock().await;
    if let Err(refusal) = member_timeout_access(&state, actor, target, Some(PeerAction::ChannelRestriction)).await { return refusal; }
    if !matches!(state.wdb.get_user(target as u64).await, Ok(Some(_))) {
        return json_error(StatusCode::NOT_FOUND, "Member not found");
    }
    let Some(blacklist) = state.get_blacklist().await else {
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "This member's timeouts could not be read");
    };
    let lines = match community_timeout_lines(&state, &blacklist, target).await { Ok(lines) => lines, Err(resp) => return resp };
    if let Err(refusal) = member_timeout_lift_check(&state, &store, actor, target, &lines, Some(PeerAction::ChannelRestriction)).await { return refusal; }
    if lines.is_empty() { return Json(json!({ "liftedCount": 0 })).into_response(); }

    let lift = CaseAction {
        id: uuid::Uuid::new_v4().to_string(), kind: CaseActionKind::LiftChannelTimeout,
        actor_user_id: actor, actor_username, target_user_id: target, reason: String::new(),
        created_at: chrono::Utc::now().to_rfc3339(), expires_at: None, outcome: "pending".into(),
    };
    // The history first, as for a case action: a crash in between leaves an
    // unresolved entry, never an unrecorded lift.
    {
        let mut guard = store.write().await;
        let before = guard.data.clone();
        let extra = (guard.data.member_actions.len() + 1).saturating_sub(MAX_MEMBER_ACTIONS);
        guard.data.member_actions.drain(..extra);
        guard.data.member_actions.push(MemberAction {
            id: lift.id.clone(), kind: "lift_timeouts".into(), actor_user_id: actor,
            actor_username: lift.actor_username.clone(), target_user_id: target,
            created_at: lift.created_at.clone(), lifted_count: lines.len(), outcome: "pending".into(),
        });
        if let Err(error) = guard.persist() {
            guard.data = before;
            tracing::error!(%error, "failed to journal a lifted timeout");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "The lift could not be recorded, so nothing was changed");
        }
    }
    let channels: Vec<String> = lines.iter().map(|(channel, _)| channel.clone()).collect();
    let removed = blacklist.remove_channel_timeouts(target, &channels).await;
    let mut guard = store.write().await;
    let before = guard.data.clone();
    if let Some(entry) = guard.data.member_actions.iter_mut().find(|entry| entry.id == lift.id) {
        entry.outcome = if removed.is_ok() { "applied".into() } else { "failed".into() };
        entry.lifted_count = *removed.as_ref().unwrap_or(&0);
    }
    if removed.is_ok() { journal_lift_elsewhere(&mut guard.data, &lines, None, &lift); }
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "the outcome of a lifted timeout could not be saved");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "The timeouts may have ended, but the history could not be saved");
    }
    match removed {
        Ok(count) => Json(json!({ "liftedCount": count })).into_response(),
        Err(error) => {
            tracing::error!(%error, "a member's timeouts could not be ended");
            json_error(StatusCode::SERVICE_UNAVAILABLE, "The timeouts could not be ended")
        }
    }
}

async fn delete_report_evidence(
    State(state): State<Arc<AppState>>, headers: HeaderMap,
    Extension(store): Extension<Arc<RwLock<ServerCenterStore>>>, Path(report_id): Path<String>,
) -> Response {
    let caller = match crate::api::admin::admin_auth(&headers, &state).await { Ok(id) => id, Err(resp) => return resp };
    if !state.is_owner(caller).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can remove preserved report snapshots");
    }
    let mut guard = store.write().await;
    let before = guard.data.clone();
    let Some(report) = guard.data.reports.iter_mut().find(|report| report.id == report_id) else {
        return json_error(StatusCode::NOT_FOUND, "Report not found");
    };
    report.message_snapshot.clear();
    report.evidence_deleted_at = Some(chrono::Utc::now().to_rfc3339());
    guard.data.report_files.remove(&report_id);
    if let Err(error) = guard.persist() {
        guard.data = before;
        tracing::error!(%error, "failed to remove report snapshot");
        return json_error(StatusCode::SERVICE_UNAVAILABLE, "Report snapshot could not be removed");
    }
    let ended = guard.data.ended_since(&before, &report_id);
    drop(guard);
    if let Some(report) = ended { release_files(&state, caller, report); }
    Json(json!({ "success": true })).into_response()
}

/// Admin > Storage. A non-owner admin is not listed a file recorded as stored
/// in a DM or group they are not in, unless they uploaded it (fifth reply,
/// answer 4); the totals and per-kind summary still count every row, and
/// `hiddenPrivateFiles` says how many rows were left out, and `hiddenLostFiles`
/// how many of those are missing: Overview counts them too.
async fn list_storage(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let caller = match crate::api::admin::admin_auth(&headers, &state).await { Ok(caller) => caller, Err(resp) => return resp };
    let is_owner = state.is_owner(caller).await;
    // Somebody may just have put a file back.
    crate::lost_uploads::look_for_a_moment(&state).await;
    let mut uploads = Vec::new();
    for upload in state.upload_registry.list().await {
        match crate::private_file_removal::went_with_its_dm(&state, &upload).await {
            Ok(true) => {}
            Ok(false) => uploads.push(upload),
            Err(error) => {
                tracing::error!(%error, "failed to check storage rows against private chats");
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "Storage could not be checked");
            }
        }
    }
    let file_count = uploads.len();
    let mut total_bytes = 0u64;
    let (mut hidden_private_files, mut hidden_lost_files) = (0usize, 0usize);
    let uploads_dir = FsPath::new(&state.config.uploads_dir);
    let mut hidden_cache: HashMap<String, bool> = HashMap::new();
    let mut by_kind: HashMap<String, (u64, u64)> = HashMap::new();
    let mut files = Vec::with_capacity(uploads.len());
    for upload in uploads {
        total_bytes = total_bytes.saturating_add(upload.size);
        let kind = upload.kind.as_str().to_string();
        let entry = by_kind.entry(kind.clone()).or_insert((0, 0)); entry.0 += 1; entry.1 = entry.1.saturating_add(upload.size);
        match crate::private_file_removal::storage_row_hidden_from(
            &state, caller, is_owner, upload.channel_id.as_deref(), upload.uploader_id == Some(caller),
            upload.created_at.timestamp_micros(), &mut hidden_cache,
        ).await {
            Ok(false) => {}
            Ok(true) => {
                hidden_private_files += 1;
                hidden_lost_files += usize::from(state.upload_registry.is_lost_or_away(&upload.filename).await);
                continue;
            }
            Err(error) => {
                tracing::error!(%error, "failed to check storage rows against private chats");
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "Storage could not be checked");
            }
        }
        let revoked = state.upload_registry.is_revoked(&upload.filename).await;
        let on_disk = uploads_dir.join(&upload.filename).is_file();
        let lost = state.upload_registry.why_lost(&upload.filename).await;
        // Nothing went missing when its upload has not ended.
        let unfinished = !on_disk && crate::upload_registry::is_arriving(uploads_dir, &upload.filename);
        files.push(json!({
            "filename": upload.filename, "originalName": upload.original_name, "channelId": upload.channel_id,
            "uploaderId": upload.uploader_id, "kind": kind, "size": upload.size, "createdAt": upload.created_at,
            "revoked": revoked, "onDisk": on_disk, "lost": lost, "unfinished": unfinished,
        }));
    }
    let summary: Vec<_> = by_kind.into_iter().map(|(kind, (count, bytes))| json!({ "kind": kind, "count": count, "bytes": bytes })).collect();
    Json(json!({
        "totalBytes": total_bytes, "fileCount": file_count, "summary": summary, "files": files,
        "hiddenPrivateFiles": hidden_private_files,
        "hiddenLostFiles": hidden_lost_files,
        // For whoever has to put a file back.
        "folder": is_owner.then(|| std::path::absolute(&state.config.uploads_dir).ok()).flatten().map(|folder| folder.display().to_string()),
    })).into_response()
}

#[derive(Debug, Default, Deserialize)]
struct DeleteStorageQuery {
    /// The owner's confirm of the DM or group the file is stored in, when the
    /// owner is not in it (Question 27).
    #[serde(default, rename = "confirmConversationId")]
    confirm_conversation_id: Option<String>,
}

async fn delete_storage_file(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(filename): Path<String>,
    Query(query): Query<DeleteStorageQuery>,
) -> Response {
    let caller = match crate::api::admin::admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(caller).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can permanently delete upload bytes",
        );
    }
    if filename.is_empty()
        || FsPath::new(&filename)
            .file_name()
            .and_then(|name| name.to_str())
            != Some(filename.as_str())
    {
        return json_error(StatusCode::BAD_REQUEST, "Invalid upload filename");
    }
    let target = PathBuf::from(&state.config.uploads_dir).join(&filename);
    let Some(meta) = state.upload_registry.get(&filename).await else {
        return json_error(
            StatusCode::NOT_FOUND,
            "Upload is not present in the registry",
        );
    };
    match crate::private_file_removal::owner_private_chat_gate(
        &state,
        caller,
        Some(&meta),
        query.confirm_conversation_id.as_deref(),
    )
    .await
    {
        Err(response) => return response,
        Ok(None) => {}
        Ok(Some(removal)) => {
            if let Err(error) = crate::private_file_removal::append_removal_log(
                &state.config.data_dir,
                caller,
                "delete_bytes",
                &filename,
                &removal,
            ) {
                tracing::error!(%error, file=%filename, "failed to log a private-chat file removal");
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "The removal could not be logged, so nothing was removed",
                );
            }
        }
    }
    if let Err(error) = state
        .upload_registry
        .revoke_canonical(
            &filename,
            state.wdb.engine(),
            u64::try_from(caller).unwrap_or(0),
        )
        .await
    {
        tracing::error!(%error, file=%filename, "failed to persist upload revocation");
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Upload revocation could not be saved",
        );
    }
    // First, so that asking again after an error finds the file still there.
    if let Err(error) = state.small_copies.remove(&filename).await {
        tracing::error!(%error, file=%filename, "failed to remove the small copy of an upload");
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Upload could not be deleted from disk",
        );
    }
    let removed = match tokio::fs::remove_file(&target).await {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if let Err(error) = state.upload_registry.erase_when_back(&[filename.clone()]).await {
                tracing::warn!(%error, file=%filename, "should the bytes of a deleted file come back, they stay");
            }
            false
        }
        Err(error) => {
            tracing::error!(%error, file=%filename, "failed to remove upload bytes");
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Upload could not be deleted from disk",
            );
        }
    };
    let uploads_root = FsPath::new(&state.config.uploads_dir);
    if removed || tokio::fs::try_exists(uploads_root).await.unwrap_or(true) {
        if let Err(error) = crate::upload_registry::sync_upload_directory(uploads_root).await {
            tracing::error!(%error, file=%filename, "failed to sync upload deletion");
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Upload deletion could not be synced",
            );
        }
    }
    Json(json!({ "success": true, "filename": filename, "removedFromDisk": removed, "revoked": true })).into_response()
}

/// Ask the rules and filters what every message asks them. From memory: the file also holds
/// all reports, so reading it for each message would take ever longer. Every save changes the
/// memory and the file under the store's writer, so nobody meets yesterday's rules. A file that
/// somebody else changed is read as at a start, and one that is damaged is an error.
///
/// It waits for the store and for nothing else, as `channel_min_role` does.
async fn as_it_is_now<T>(state: &AppState, ask: impl FnOnce(&ServerCenterData) -> T) -> anyhow::Result<T> {
    let store = state.server_center.read().await;
    if store.is_what_the_file_says() { return Ok(ask(&store.data)); }
    drop(store);
    Ok(ask(&read_server_center_data(&state.config.data_dir)?))
}

fn read_server_center_data(data_dir: &str) -> anyhow::Result<ServerCenterData> {
    let path = PathBuf::from(data_dir).join("server_center.json");
    match std::fs::read(path) {
        Ok(bytes) => {
            let data = parse_data(&bytes)?;
            validate_server_center_data(&data)?;
            Ok(data)
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ServerCenterData::default()),
        Err(error) => Err(error.into()),
    }
}

pub fn privacy_default_retention(data_dir: &str) -> anyhow::Result<String> {
    let label = match std::fs::read(PathBuf::from(data_dir).join("server_center.json")) {
        Ok(bytes) => parse_data(&bytes)
            .map_err(|_| anyhow::anyhow!("Server privacy defaults are unreadable; preserve server_center.json and restore a matching backup"))?.privacy.default_retention,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => PrivacyPolicy::default().default_retention,
        Err(_) => anyhow::bail!("Server privacy defaults are unreadable; preserve server_center.json and restore a matching backup"),
    };
    wabidb::projections::keep_times::canonical_label(&label).ok_or_else(|| anyhow::anyhow!("The time messages are kept by default is not one a room can have; choose another in the server's privacy settings"))
}

/// The longest timeout anybody or anything can place: 7 days.
pub const MAX_TIMEOUT_MINUTES: u64 = 10_080;

/// How long a matching Timeout rule lasts. A rule saved before the limit
/// existed may hold more.
pub fn safety_timeout_minutes(rule: &SafetyRule) -> u64 {
    u64::from(rule.timeout_minutes.unwrap_or(10)).clamp(1, MAX_TIMEOUT_MINUTES)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SafetyTreatment {
    /// The rule does what it says.
    Full,
    /// A match is refused; nobody is timed out or banned.
    BlockOnly,
    /// The rules are not asked.
    Skip,
}

/// How the safety rules treat what this account writes. The owner is never
/// checked. For an admin's own message the owner's setting decides; what an
/// admin writes into somebody else's message is always at least blocked. A rank
/// that cannot be read blocks.
pub async fn safety_treatment(state: &AppState, user_id: i64, own_message: bool) -> SafetyTreatment {
    use crate::state::SafetyAdminMode;
    match state.staff_rank(user_id).await {
        Some(3) => SafetyTreatment::Skip,
        Some(2) => match state.safety_rules_for_admins().await {
            SafetyAdminMode::Full => SafetyTreatment::Full,
            SafetyAdminMode::Skip if own_message => SafetyTreatment::Skip,
            SafetyAdminMode::Skip | SafetyAdminMode::Block => SafetyTreatment::BlockOnly,
        },
        Some(_) => SafetyTreatment::Full,
        None => SafetyTreatment::BlockOnly,
    }
}

/// What Admin › Rules overview says of `server_center.json`, read from the
/// disk like the checks above. Counts and choices only: never a filter's name
/// or words, the rules text, or anything about a person.
pub(crate) struct RulesOverview {
    pub private_content_automation: bool,
    pub analytics_mode: String,
    pub external_processing: String,
    pub filters_on: bool,
    /// Filters that can match something.
    pub filters: usize,
    pub acknowledgement_required: bool,
    pub has_rules_text: bool,
    pub raid_until: Option<String>,
}

pub(crate) fn rules_overview(data_dir: &str) -> anyhow::Result<RulesOverview> {
    let data = read_server_center_data(data_dir)?;
    Ok(RulesOverview {
        private_content_automation: data.privacy.private_content_automation,
        analytics_mode: data.privacy.analytics_mode,
        external_processing: data.privacy.external_processing,
        filters_on: data.safety.enabled,
        filters: data.safety.rules.iter().filter(|rule| rule.enabled && !rule.pattern.is_empty()).count(),
        acknowledgement_required: data.community_rules.require_ack_before_posting,
        has_rules_text: !data.community_rules.text.trim().is_empty(),
        raid_until: data.raid_mode.until,
    })
}

/// Days a new report keeps its copy of the message; `None` is "until somebody
/// removes it". New reports go by this copy in memory, not by the file.
pub(crate) async fn report_evidence_days(state: &AppState) -> Option<u32> {
    state.server_center.read().await.data.privacy.report_evidence_days
}

/// Every field this file can hold, for the check that no setting is missing
/// from the Rules overview.
#[cfg(test)]
pub(crate) fn every_field() -> Value {
    serde_json::to_value(ServerCenterData::default()).unwrap()
}

pub async fn evaluate_safety_rules(state: &AppState, content: &str, private_conversation: bool) -> anyhow::Result<Option<SafetyRule>> {
    as_it_is_now(state, |data| matching_rule(data, content, private_conversation).cloned()).await
}

fn matching_rule<'a>(data: &'a ServerCenterData, content: &str, private_conversation: bool) -> Option<&'a SafetyRule> {
    if !data.safety.enabled { return None; }
    if private_conversation && !data.privacy.private_content_automation { return None; }
    data.safety.rules.iter().find(|rule| {
        if !rule.enabled || rule.pattern.is_empty() { return false; }
        let (haystack, needle) = if rule.case_sensitive { (content.to_string(), rule.pattern.clone()) }
            else { (content.to_lowercase(), rule.pattern.to_lowercase()) };
        match rule.r#match {
            SafetyMatch::Contains => haystack.contains(&needle), SafetyMatch::Equals => haystack == needle,
            SafetyMatch::StartsWith => haystack.starts_with(&needle), SafetyMatch::EndsWith => haystack.ends_with(&needle),
        }
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_role_stored_before_the_self_choice_flag_is_self_chosen() {
        let role: super::CommunityRole = serde_json::from_str(r#"{"id":"community-old","name":"Old"}"#).unwrap();
        assert!(role.self_assignable);
        let role: super::CommunityRole = serde_json::from_str(r#"{"id":"community-new","name":"New","selfAssignable":false}"#).unwrap();
        assert!(!role.self_assignable);
    }

    use super::*;
    fn rule_data(private_content_automation: bool) -> ServerCenterData {
        ServerCenterData {
            safety: SafetyPolicy { enabled: true, default_flag_channel_id: None, rules: vec![SafetyRule {
                id: "badword".into(), enabled: true, name: "Bad word".into(), pattern: "BANME".into(),
                r#match: SafetyMatch::Equals, case_sensitive: false, action: SafetyAction::Ban,
                timeout_minutes: None, reason: Some("literal test".into()),
            }]},
            privacy: PrivacyPolicy { private_content_automation, ..PrivacyPolicy::default() }, ..ServerCenterData::default()
        }
    }
    #[test]
    fn deterministic_rule_matching_is_literal_and_predictable() {
        assert!(matching_rule(&rule_data(false), "banme", false).is_some());
        assert!(matching_rule(&rule_data(false), "banme please", false).is_none());
    }
    #[test]
    fn private_automation_is_opt_in() {
        assert!(matching_rule(&rule_data(false), "banme", true).is_none());
        assert!(matching_rule(&rule_data(true), "banme", true).is_some());
    }
}
