//! wdbAdapter: implements `WabiStore` against the embedded WabiDB engine.
//!
//! Replaces the `WdbClient` (HTTP-to-wabiDB) path in wabi-server with a
//! direct call into the embedded `WabiDbEngine`.
//!
//! Each write method builds a `CommandCommit` and submits it via
//! `engine.run_command()`. Each read method queries the projection state and
//! deserializes the typed value (serde_json for now — the format the
//! projection handlers use).
//!
//! Status (2026-06-21): all 23 WabiStore methods implemented. Writes go
//! through the engine. Reads use `ProjectionState::get` and `for_each` with
//! serde_json value decoding. The on-disk projection handler key/value
//! formats are still being verified end-to-end; deserialization may need
//! to switch to bincode once the projection handlers' format is confirmed.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use wabidb::domain::{
    Ban, Channel, ChannelMember, EmojiRoleRule, Emote, Message, Reaction,
    RetentionPolicy, RoleDefinition, User, UserLayout, Webhook,
};
use wabidb::engine::wabi_store::WabiStore;
use wabidb::engine::{WabiDbConfig, WabiDbEngine};
use wabidb::error::{Result, WabiError};
use wabidb::format::record::RecordKind;
use wabidb::projections::lore::LoreRepoRecord;
use wabidb::projections::payments::{
    PaymentAccountLinkRecord, PaymentIntentRecord, PaymentUserBlockRecord,
};
use wabidb::projections::query::QueryableProjection;
use wabidb::sequencer::types::{CommandCommit, EventToWrite, RoomOwnerPrecondition};

pub(crate) mod friends;
pub mod album_items;
pub mod album_order;
pub(crate) mod game_profiles;
mod group_commands;
pub(crate) mod meetings;
mod message_writes;
mod messages_page;
pub(crate) use messages_page::PAGE_BYTES;
pub(crate) mod project_decisions;
pub(crate) mod project_handovers;
pub(crate) mod project_reviews;
pub(crate) mod project_rules;
pub(crate) mod project_tasks;
pub(crate) mod project_runs;
pub(crate) mod room_changes;
pub(crate) mod wiki_checks;

pub use meetings::MeetingFields;
pub use project_tasks::ProjectTaskFields;

/// Adapter from the WabiClient method shape to wabidb commands.
///
/// Holds an `Arc<WabiDbEngine>` and implements the `WabiStore` trait, which
/// is the integration surface the wabi-server's AppState holds as
/// `Arc<dyn WabiStore>`.
pub struct WdbAdapter {
    engine: Arc<WabiDbEngine>,
    group_creation_write: tokio::sync::Mutex<()>,
    roster_revision: AtomicU64,
    pub(crate) project_run_write: tokio::sync::Mutex<()>,
    project_task_write: tokio::sync::Mutex<()>,
    meeting_write: tokio::sync::Mutex<()>,
    /// Goes up with every saved meeting; `meetings_now` is what was read at one of its values.
    meetings_saved: AtomicU64,
    meetings_now: std::sync::Mutex<Option<(u64, Arc<Vec<wabidb::projections::meetings::MeetingRecord>>)>>,
    wiki_write: tokio::sync::Mutex<()>,
    /// Edit, delete and pin each read a message record and write it back
    /// whole; without this one of two at the same moment would undo the other.
    message_rewrite: tokio::sync::Mutex<()>,
    /// Per room somebody asked about, the messages that may be pinned (`pinned_messages`).
    pin_lists: std::sync::Mutex<std::collections::HashMap<String, messages_page::PinList>>,
    payment_write: tokio::sync::Mutex<()>,
    /// Adding, removing and arranging album items, each of which stores whole
    /// records. Held only around one write; nothing else is asked for under it
    /// but `upload_writes`.
    album_item_write: tokio::sync::Mutex<()>,
    /// Per room, the earliest date something new may get (`now_in`).
    clock_floor: std::sync::OnceLock<ClockFloor>,
    pub(crate) upload_writes: crate::upload_uses::UploadWrites,
    room_changes: std::sync::RwLock<Option<tokio::sync::mpsc::UnboundedSender<room_changes::RoomChange>>>,
}

type ClockFloor = Box<dyn Fn(&str) -> i64 + Send + Sync>;

impl WdbAdapter {
    /// Set once, when the server starts (`ConversationHidden::first_free_micros`).
    pub fn set_clock_floor(&self, floor: ClockFloor) {
        let _ = self.clock_floor.set(floor);
    }

    /// The date for something new in this room: the clock, and later than that
    /// only in a DM that was deleted while the clock was ahead.
    pub fn now_in(&self, channel_id: &str) -> i64 {
        now_micros().max(self.clock_floor.get().map_or(0, |floor| floor(channel_id)))
    }
}

fn changes_roster(event_type: &str) -> bool {
    matches!(
        event_type,
        "user_registered"
            | "user_updated"
            | "user_deleted"
            | "owner_claimed"
            | "user_layout_upserted"
            | "role_assigned"
            | "role_removed"
            | "badge_assigned"
            | "badge_removed"
    )
}

#[allow(dead_code)]
impl WdbAdapter {
    /// Shared admission for Project-run read/modify/write and tool completion.
    /// Keep the guard through the accepted operation; do not acquire recursively.
    pub fn project_run_gate(&self) -> &tokio::sync::Mutex<()> {
        &self.project_run_write
    }

    pub fn is_healthy(&self) -> bool {
        self.engine.is_healthy()
    }

    /// `get_user_role`, except a stored role row that does not decode is an
    /// error rather than no role, so a staff rank check can fail closed.
    pub fn get_user_role_checked(&self, workspace_id: &str, user_id: u64) -> Result<Option<String>> {
        let state = self.engine.projection_state();
        let role = wabidb::projections::audit::AuditProjection::get_role_checked(
            state,
            workspace_id,
            user_id,
        )?;
        // A legacy Owner role cannot create a second server owner or keep a
        // former owner privileged after the durable singleton changes.
        if workspace_id == "default-workspace" && role.as_deref() == Some("Owner")
            && wabidb::projections::owner::OwnerProjection::get_owner(state) != Some(user_id) {
            return Ok(Some("Member".into()));
        }
        Ok(role)
    }

    /// Engine config with the bootstrap key resolved the server way:
    /// `WABIDB_ROOT_KEY` env > persisted `<data_dir>/root_key` >
    /// generated + persisted (see `crate::secrets::resolve_root_key`).
    pub fn resolved_config(data_dir: &Path) -> Result<WabiDbConfig> {
        let key = crate::secrets::resolve_root_key(data_dir).map_err(|e| WabiError::Corrupt {
            location: "wabidb root key resolution".into(),
            detail: format!("failed to resolve bootstrap root key: {e}"),
        })?;
        let mut config = WabiDbConfig::new(
            data_dir.to_path_buf(),
            wabidb::crypto::bootstrap::BootstrapSource::Provided(key),
        );
        config.accept_unmatched_root_key = crate::secrets::accepts_lost_root_key();
        Ok(config)
    }

    /// Open the engine at the given data dir with the resolved bootstrap key.
    pub async fn open(data_dir: &Path) -> Result<Self> {
        let config = Self::resolved_config(data_dir)?;
        Self::open_with_config(config).await
    }

    /// Open with the Authority's identity selected before root-key resolution
    /// or engine startup. The adapter and sequencer share the engine identity.
    pub async fn open_with_node_id(data_dir: &Path, node_id: String) -> Result<Self> {
        if !crate::config::valid_node_id(&node_id) {
            return Err(WabiError::Validation {
                command: "configure_local_node".into(),
                reason: "invalid node ID".into(),
            });
        }
        let config = Self::resolved_config(data_dir)?;
        Self::open_with_config_and_node_id(config, node_id).await
    }

    /// Open the engine with a pre-built config.
    pub async fn open_with_config(config: WabiDbConfig) -> Result<Self> {
        Self::open_with_config_and_node_id(
            config,
            wabidb::engine::node_identity::DEFAULT_NODE_ID.into(),
        )
        .await
    }

    pub async fn open_with_config_and_node_id(
        config: WabiDbConfig,
        node_id: String,
    ) -> Result<Self> {
        Self::open_with_modules(config, node_id, Vec::new()).await
    }

    /// [`Self::open_with_config_and_node_id`] with domain modules
    /// (`wabidb::domain_modules`).
    pub async fn open_with_modules(
        config: WabiDbConfig,
        node_id: String,
        modules: Vec<wabidb::domain_modules::DomainModule>,
    ) -> Result<Self> {
        if !crate::config::valid_node_id(&node_id) {
            return Err(WabiError::Validation {
                command: "configure_local_node".into(),
                reason: "invalid node ID".into(),
            });
        }
        let data_dir = config.data_dir.clone();
        let engine = match WabiDbEngine::open_with_modules(config, node_id, modules).await {
            Err(WabiError::WrongRootKey { .. }) => {
                return Err(WabiError::WrongRootKey { explanation: crate::secrets::explain_wrong_root_key(&data_dir).await });
            }
            opened => opened?,
        };
        Ok(Self {
            engine: Arc::new(engine),
            group_creation_write: tokio::sync::Mutex::new(()),
            roster_revision: AtomicU64::new(0),
            project_run_write: tokio::sync::Mutex::new(()),
            project_task_write: tokio::sync::Mutex::new(()),
            meeting_write: tokio::sync::Mutex::new(()),
            meetings_saved: AtomicU64::new(0),
            meetings_now: Default::default(),
            wiki_write: tokio::sync::Mutex::new(()),
            message_rewrite: tokio::sync::Mutex::new(()),
            pin_lists: Default::default(),
            payment_write: tokio::sync::Mutex::new(()),
            album_item_write: Default::default(),
            clock_floor: std::sync::OnceLock::new(),
            upload_writes: Default::default(),
            room_changes: std::sync::RwLock::new(None),
        })
    }

    /// Open the engine with a passphrase-derived bootstrap key (production).
    pub async fn open_with_passphrase(
        data_dir: PathBuf,
        passphrase: String,
        salt: [u8; 16],
    ) -> Result<Self> {
        let config = WabiDbConfig::from_passphrase(data_dir, passphrase, salt);
        Self::open_with_config(config).await
    }

    pub fn roster_revision(&self) -> u64 {
        self.roster_revision.load(Ordering::Acquire)
    }

    /// Existing-format credential commands can also change roster identity.
    pub(crate) fn invalidate_roster(&self) {
        self.roster_revision.fetch_add(1, Ordering::AcqRel);
    }

    /// Compatibility assertion only. Use an identity-aware opener to select
    /// the node before startup; a running engine cannot be renamed.
    pub fn with_local_node_id(self, node_id: String) -> Result<Self> {
        if node_id != self.engine.local_node_id() {
            return Err(WabiError::Validation {
                command: "configure_local_node".into(),
                reason: "node identity is fixed at engine open; use open_with_node_id or open_with_config_and_node_id".into(),
            });
        }
        Ok(self)
    }

    /// Missing placements retain the legacy single-Authority path. A recorded
    /// remote owner is a hard stop until routed, fenced room writes exist.
    pub(crate) fn require_local_room_owner(&self, channel_id: &str, command: &str) -> Result<()> {
        self.room_owner_precondition(channel_id, command).map(|_| ())
    }

    pub(crate) fn room_owner_precondition(
        &self,
        channel_id: &str,
        command: &str,
    ) -> Result<RoomOwnerPrecondition> {
        use wabidb::projections::room_placement::{decode, INDEX};
        let Some(bytes) = self.engine.projection_state().get(INDEX, channel_id.as_bytes()) else {
            return Ok(RoomOwnerPrecondition {
                channel_id: channel_id.into(),
                owner_node_id: self.engine.local_node_id().to_owned(),
                expected_epoch: None,
            });
        };
        let placement = decode(&bytes)?;
        if placement.channel_id != channel_id {
            return Err(WabiError::Corrupt {
                location: INDEX.into(),
                detail: "room placement key does not match channel".into(),
            });
        }
        if placement.owner_node_id != self.engine.local_node_id() {
            return Err(WabiError::Validation {
                command: "room_owner_precondition".into(),
                reason: format!(
                    "{command}: room {} belongs to node {} in epoch {}; local node {} cannot accept its write",
                    channel_id, placement.owner_node_id, placement.epoch, self.engine.local_node_id()
                ),
            });
        }
        Ok(RoomOwnerPrecondition {
            channel_id: channel_id.into(),
            owner_node_id: self.engine.local_node_id().to_owned(),
            expected_epoch: Some(placement.epoch),
        })
    }

    async fn call_room_owner_precondition(
        &self,
        session_id: &str,
        command: &str,
    ) -> Result<RoomOwnerPrecondition> {
        let session =
            self.get_call_session(session_id)
                .await?
                .ok_or_else(|| WabiError::NotFound {
                    what: format!("call_session:{session_id}"),
                })?;
        if session.session_id != session_id {
            return Err(WabiError::Corrupt {
                location: "call_sessions".into(),
                detail: "call session key does not match its record".into(),
            });
        }
        let room_id = wabidb::projections::call_sessions::placement_room_id(
            &session.session_id,
            &session.channel_id,
        )?;
        self.room_owner_precondition(&room_id, command)
    }

    fn album_parent_room_id(&self, album_id: &str, command: &str) -> Result<String> {
        use wabidb::projections::albums::AlbumProjection;
        let album = AlbumProjection::get_album_by_id(&self.engine.projection_state(), album_id)?
            .filter(|album| !album.is_deleted)
            .ok_or_else(|| WabiError::Validation {
            command: command.into(),
            reason: format!("album {album_id} is missing or deleted"),
        })?;
        if !matches!(album.scope_type.as_str(), "channel" | "dm") {
            return Err(WabiError::Corrupt {
                location: "albums".into(),
                detail: format!("album {album_id} has an unsupported scope"),
            });
        }
        Ok(album.scope_id)
    }

    /// DM/group IDs are known before commit, so their placement can use the
    /// ordinary per-room event in the same aggregate command. Reopening a
    /// deleted DM advances the old epoch instead of replaying epoch one.
    fn placement_event_for_created_id(&self, channel_id: &str) -> Result<EventToWrite> {
        use wabidb::projections::room_placement::{decode, stream_id, RoomPlacementRecord, EVENT, INDEX};
        let epoch = match self.engine.projection_state().get(INDEX, channel_id.as_bytes()) {
            Some(bytes) => {
                let previous = decode(&bytes)?;
                if previous.channel_id != channel_id || previous.owner_node_id != self.engine.local_node_id() {
                    return Err(WabiError::Validation {
                        command: "create_conversation".into(),
                        reason: "conversation placement belongs to another node".into(),
                    });
                }
                previous.epoch.checked_add(1).ok_or_else(|| WabiError::Validation {
                    command: "create_conversation".into(),
                    reason: "conversation placement epoch exhausted".into(),
                })?
            }
            None => 1,
        };
        Ok(EventToWrite {
            stream_id: stream_id(channel_id),
            event_type: EVENT.into(),
            stream_kind: 6,
            record_kind: RecordKind::Event,
            plaintext: Self::payload_json(&RoomPlacementRecord {
                schema_version: 1,
                channel_id: channel_id.into(),
                epoch,
                owner_node_id: self.engine.local_node_id().to_owned(),
                replica_node_ids: vec![],
            })?,
        })
    }

    /// Reference to the underlying engine (for advanced callers).
    pub fn engine(&self) -> &WabiDbEngine {
        &*self.engine
    }

    /// Whether new account names that only look like another account's
    /// username or handle are refused (question 9). Strict unless set.
    pub fn lookalike_names_refused(&self) -> bool {
        self.engine.projection_state().lookalike_names_refused()
    }

    /// The rule a new account name meets, for a check before the write.
    pub fn name_rule(&self) -> wabidb::projections::users::NameRule {
        wabidb::projections::users::NameRule::current(&self.engine.projection_state())
    }

    /// Choose whether look-alike account names are refused; exact copies are
    /// refused either way.
    pub fn set_lookalike_names_refused(&self, refuse: bool) {
        self.engine.projection_state().set_lookalike_names_refused(refuse);
    }

    pub(crate) fn engine_handle(&self) -> Arc<WabiDbEngine> {
        Arc::clone(&self.engine)
    }

    /// Tail lookup for durable call signal allocation. Only the current call's
    /// highest key is decoded, not its entire signaling history on every write.
    pub fn last_call_signal(&self, session_id: &str) -> Result<Option<wabidb::domain::CallSignal>> {
        use wabidb::projections::call_signals;
        let mut result = Ok(None);
        self.engine.projection_state().prefix_scan_reverse(
            call_signals::INDEX_NAME,
            format!("{session_id}:").as_bytes(),
            |key, value| {
                let key = String::from_utf8_lossy(key);
                if key.rsplit_once(':').is_some_and(|(id, _)| id == session_id) {
                    result = call_signals::decode_value(value).map(Some);
                    false
                } else {
                    true
                }
            },
        );
        result
    }

    // ============================================================
    // Internal helpers
    // ============================================================

    /// Build a `CommandCommit` for the given command and submit it. Returns
    /// the resulting `commit_seq`.
    async fn run(
        &self,
        caller_user_id: u64,
        command_name: &str,
        stream_id: String,
        event_type: &str,
        stream_kind: u8,
        plaintext: Vec<u8>,
        essential: bool,
        idempotency_key: Option<String>,
    ) -> Result<u64> {
        let room_owner_precondition = wabidb::projections::workspace_writes::is_room_event(event_type)
            .then(|| self.room_owner_precondition(&stream_id, command_name))
            .transpose()?;
        self.run_with_owner_precondition(
            caller_user_id,
            command_name,
            stream_id,
            event_type,
            stream_kind,
            plaintext,
            essential,
            idempotency_key,
            room_owner_precondition,
        )
        .await
    }

    async fn run_room(
        &self,
        channel_id: &str,
        caller_user_id: u64,
        command_name: &str,
        stream_id: String,
        event_type: &str,
        stream_kind: u8,
        plaintext: Vec<u8>,
        essential: bool,
        idempotency_key: Option<String>,
    ) -> Result<u64> {
        let precondition = self.room_owner_precondition(channel_id, command_name)?;
        self.run_with_owner_precondition(
            caller_user_id,
            command_name,
            stream_id,
            event_type,
            stream_kind,
            plaintext,
            essential,
            idempotency_key,
            Some(precondition),
        )
        .await
    }

    async fn run_with_owner_precondition(
        &self,
        caller_user_id: u64,
        command_name: &str,
        stream_id: String,
        event_type: &str,
        stream_kind: u8,
        plaintext: Vec<u8>,
        essential: bool,
        idempotency_key: Option<String>,
        room_owner_precondition: Option<RoomOwnerPrecondition>,
    ) -> Result<u64> {
        let event_type_owned = event_type.to_string();
        // The room, not the stream: an album's stream is not its room's id.
        let room_id = room_owner_precondition.as_ref().map(|room| room.channel_id.clone());
        let stream_id_for_cmd = stream_id.clone();
        let plaintext_for_cmd = plaintext;
        // Held until the write is saved, so a delete that is closing one of the
        // files named here sees this use.
        let _names_upload = self.upload_writes.begin(event_type, &plaintext_for_cmd).await;
        // Ensure the stream has an encryption key (derived from bootstrap key).
        self.engine
            .get_or_create_stream_key(&stream_id_for_cmd)
            .await?;
        let cmd = CommandCommit {
            room_owner_precondition,
            caller_user_id,
            caller_device_id: "primary".into(),
            command_name: command_name.into(),
            idempotency_key,
            events: vec![EventToWrite {
                stream_id: stream_id_for_cmd,
                event_type: event_type_owned.clone(),
                stream_kind,
                record_kind: RecordKind::Event,
                plaintext: plaintext_for_cmd,
            }],
            essential,
            response_tx: tokio::sync::oneshot::channel().0,
        };
        // Mark both sides of the commit. A roster build racing a write must
        // never cache a pre-commit view under the post-commit revision.
        let roster_change = changes_roster(event_type);
        if roster_change {
            self.roster_revision.fetch_add(1, Ordering::AcqRel);
        }
        let storing = crate::room_news::concerns(event_type).then(crate::room_news::Storing::begin);
        let outcome = self.engine.run_command(cmd).await;
        drop(storing);
        if roster_change {
            self.roster_revision.fetch_add(1, Ordering::AcqRel);
        }
        let outcome = outcome?;
        self.note_room_change(event_type, room_id.as_deref());
        Ok(outcome.commit_seq)
    }

    /// Serialize a JSON-serializable value into bytes for use as the
    /// `plaintext` payload of an `EventToWrite`.
    fn payload_json<T: serde::Serialize>(value: &T) -> Result<Vec<u8>> {
        serde_json::to_vec(value).map_err(|e| WabiError::Validation {
            command: "serialize".into(),
            reason: format!("serialize failed: {}", e),
        })
    }

    /// Deserialize value bytes from the projection state into a typed
    /// domain object. Takes a slice so it can be used from both
    /// `ProjectionState::get` (returns `Vec<u8>`) and `for_each` (gives
    /// `&[u8]`).
    fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
        serde_json::from_slice(bytes).map_err(|e| WabiError::Validation {
            command: "deserialize".into(),
            reason: format!("decode failed: {}", e),
        })
    }

    /// True for nameless ghost channel rows left behind by older replays
    /// (an update event applied before any create event materialized a
    /// placeholder row with an empty name). Every real create path sets a
    /// non-empty name, an owner (or at least a created-at timestamp), so
    /// a row matching ALL of these can only be a ghost — filtering it
    /// cleans up legacy data without touching real channels.
    fn is_legacy_ghost_channel(c: &Channel) -> bool {
        c.name.trim().is_empty() && c.owner_user_id == 0 && c.created_at_micros == 0
    }
}

/// Returns current wall-clock time in microseconds since Unix epoch.
fn now_micros() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

/// Derive a URL-friendly slug from a title. Lowercases, replaces whitespace
/// with hyphens, removes non-alphanumeric characters.
fn slugify_title(title: &str) -> String {
    let slug: String = title
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-");
    if slug.is_empty() {
        "untitled".into()
    } else {
        slug
    }
}

impl WabiStore for WdbAdapter {
    // ============================================================
    // Writes
    // ============================================================

    async fn send_message(
        &self,
        channel_id: &str,
        user_id: u64,
        content: &str,
        is_spoiler: bool,
        files: &[wabidb::projections::messages::FileAttachmentRecord],
    ) -> Result<String> {
        let message_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
        self.send_message_with_extras(channel_id, user_id, content, is_spoiler, files, Default::default(), message_id)
            .await
            .map(|(message_id, _)| message_id)
    }

    async fn create_user(
        &self,
        username: &str,
        handle: Option<&str>,
        password_hash: &str,
    ) -> Result<u64> {
        use wabidb::projections::users::{encode_record, UserRecord};
        let now_micros = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros() as i64;
        let record = UserRecord {
            user_id: 0, // engine assigns
            username: username.to_string(),
            handle: handle.map(String::from),
            color: "#98D8C8".to_string(),
            password_hash: password_hash.to_string(),
            is_registered: true,
            is_active: true,
            created_at_micros: now_micros,
            last_seen_micros: now_micros,
            profile_picture: None,
            username_font: None,
            bio: None,
            status_message: None,
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                0,
                "create_user",
                "users".into(),
                "user_registered",
                6, // 6 = other
                payload,
                true,
                None,
            )
            .await?;
        Ok(seq)
    }

    async fn create_channel(
        &self,
        name: &str,
        channel_kind: wabidb::domain::ChannelKind,
        owner_user_id: u64,
        force_spoiler: bool,
    ) -> Result<String> {
        self.create_channel_with_parent(name, channel_kind, owner_user_id, force_spoiler, None).await
    }

    async fn update_channel(
        &self,
        channel_id: &str,
        patch: &serde_json::Value,
        actor_user_id: u64,
    ) -> Result<()> {
        self.require_local_room_owner(channel_id, "update_channel")?;
        let mut payload = serde_json::Map::new();
        payload.insert("channel_id".to_string(), serde_json::json!(channel_id));
        if let Some(name) = patch.get("name") {
            payload.insert("name".to_string(), name.clone());
        }
        if let Some(desc) = patch.get("description") {
            let mut desc = desc.clone();
            // It would close the room for everybody.
            if desc.as_str().is_some_and(crate::community_setup::is_marker) {
                return Err(wabidb::error::WabiError::Validation {
                    command: "update_channel".into(), reason: "this description is kept for set-ups that are not finished".into(),
                });
            }
            crate::upload_uses::plain_message_addresses(&mut desc);
            payload.insert("description".to_string(), desc);
        }
        if let Some(force) = patch.get("force_spoiler") {
            payload.insert("force_spoiler".to_string(), force.clone());
        }
        if let Some(asset) = patch.get("asset_storage") {
            payload.insert("asset_storage".to_string(), asset.clone());
        }
        if let Some(pos) = patch.get("position") {
            payload.insert("position".to_string(), pos.clone());
        }
        if let Some(parent) = patch.get("parent_id") {
            payload.insert("parent_id".to_string(), parent.clone());
        }
        let payload = serde_json::Value::Object(payload);
        self.run_room(
            channel_id,
            actor_user_id,
            "update_channel",
            format!("channels:{}", channel_id),
            "channel_updated",
            1,
            Self::payload_json(&payload)?,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn add_reaction(&self, message_id: &str, user_id: u64, emote: &str) -> Result<()> {
        use wabidb::projections::reactions::{encode_reaction, Reaction};
        let room_owner_precondition = self
            .get_message_typed(message_id)
            .await?
            .map(|message| self.room_owner_precondition(&message.channel_id, "add_reaction"))
            .transpose()?;
        let reaction = Reaction {
            message_id: message_id.to_string(),
            user_id,
            reaction_type: emote.to_string(),
            created_at_micros: now_micros(),
            key_id: "v0".to_string(),
        };
        let payload = encode_reaction(&reaction);
        self.run_with_owner_precondition(
            user_id,
            "add_reaction",
            format!("reactions:{}", message_id),
            "reaction_added",
            6,
            payload,
            false,
            None,
            room_owner_precondition,
        )
        .await?;
        Ok(())
    }

    async fn add_channel_member(
        &self,
        channel_id: &str,
        user_id: u64,
        role: wabidb::domain::MemberRole,
    ) -> Result<()> {
        use wabidb::projections::channel_members::{encode_record, ChannelMemberRecord};
        let record = ChannelMemberRecord {
            channel_id: channel_id.to_string(),
            user_id,
            joined_at_micros: now_micros(),
            role: role as u8,
            nick: None,
        };
        let payload = encode_record(&record);
        self.run_room(
            channel_id,
            user_id,
            "add_channel_member",
            format!("channel_members:{}", channel_id),
            "channel_member_added",
            1,
            payload,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn remove_channel_member(&self, channel_id: &str, user_id: u64) -> Result<()> {
        use wabidb::projections::channel_members::{encode_record, ChannelMemberRecord};
        let record = ChannelMemberRecord {
            channel_id: channel_id.to_string(),
            user_id,
            joined_at_micros: 0,
            role: 0,
            nick: None,
        };
        let payload = encode_record(&record);
        self.run_room(
            channel_id,
            user_id,
            "remove_channel_member",
            format!("channel_members:{}", channel_id),
            "channel_member_removed",
            1,
            payload,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn ban_user(
        &self,
        channel_id: &str,
        actor_user_id: u64,
        target_user_id: u64,
        reason: &str,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "actor_user_id": actor_user_id,
            "target_user_id": target_user_id,
            "reason": reason,
        });
        self.run_room(
            channel_id,
            actor_user_id,
            "ban_user",
            format!("bans:{}", channel_id),
            "ban_added",
            1,
            Self::payload_json(&payload)?,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn unban_user(
        &self,
        channel_id: &str,
        actor_user_id: u64,
        target_user_id: u64,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "actor_user_id": actor_user_id,
            "target_user_id": target_user_id,
        });
        self.run_room(
            channel_id,
            actor_user_id,
            "unban_user",
            format!("bans:{}", channel_id),
            "ban_removed",
            1,
            Self::payload_json(&payload)?,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn touch_user(&self, user_id: u64) -> Result<()> {
        let payload = serde_json::json!({ "user_id": user_id });
        self.run(
            user_id,
            "touch_user",
            format!("user:{}", user_id),
            "user_touched",
            6,
            Self::payload_json(&payload)?,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn update_user(&self, user_id: u64, updates: wabidb::domain::UserUpdate) -> Result<()> {
        use wabidb::projections::users::{encode_record, UserRecord};

        let current = self
            .get_user(user_id)
            .await?
            .ok_or_else(|| WabiError::NotFound {
                what: format!("User {} not found", user_id),
            })?;

        let record = UserRecord {
            user_id,
            username: updates.username.unwrap_or_default(),
            handle: current.handle,
            color: updates.color.unwrap_or(current.color),
            // Empty is an established no-password-change patch. Carrying the
            // snapshot hash would let a delayed profile edit undo a reset.
            password_hash: updates.password_hash.unwrap_or_default(),
            is_registered: current.is_registered,
            is_active: current.is_active,
            created_at_micros: current.created_at_micros,
            last_seen_micros: current.last_seen_micros,
            profile_picture: updates.profile_picture.or(current.profile_picture),
            username_font: updates.username_font.or(current.username_font),
            bio: updates.bio.or(current.bio),
            status_message: updates.status_message.or(current.status_message),
        };
        let payload = encode_record(&record);
        self.run(
            user_id,
            "update_user",
            format!("user:{}", user_id),
            "user_updated",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_user(&self, user_id: u64) -> Result<()> {
        // Emit shape mirrors create_user (stream "users", kind 6 = other).
        // The UserDeletionProjection owns the cascade across dependent
        // indexes; this event only carries the target user id.
        let payload = wabidb::projections::user_deletion::encode_payload(
            &wabidb::domain::UserDeleted { user_id },
        );
        self.run(
            0,
            "delete_user",
            "users".into(),
            "user_deleted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    // ============================================================
    // Reads
    // ============================================================

    async fn list_streams(&self) -> Result<Vec<String>> {
        let state = self.engine.projection_state();
        let mut out = Vec::new();
        state.for_each("streams", |_key, _value| {
            // The actual stream id isn't easily recoverable from raw bytes here;
            // this is a placeholder. The wabi-server's adapter can build its
            // own stream-id list from typed reads instead.
            out.push(String::new());
        });
        Ok(out.into_iter().filter(|s| !s.is_empty()).collect())
    }

    async fn get_message_typed(&self, message_id: &str) -> Result<Option<Message>> {
        wabidb::projections::message_lookup::get(&self.engine.projection_state(), message_id)
            .map(|record| record.map(Message::from))
    }

    async fn list_messages_typed(&self, channel_id: &str, limit: u64) -> Result<Vec<Message>> {
        use wabidb::projections::messages::MessagesProjection;
        // t_ee2420fe: bounded tail query — visits ~O(limit) index records
        // instead of decode-all + double sort. Timestamp re-sort kept: UUID-
        // generation ids carry no ordering, and the tail query may include a
        // mixed-generation boundary.
        let state = self.engine.projection_state();
        let mut out: Vec<Message> =
            MessagesProjection::list_messages_tail(&state, channel_id, limit as usize, false)?
                .into_iter()
                .map(Message::from)
                .collect();
        out.sort_by(|a, b| a.created_at_micros.cmp(&b.created_at_micros));
        Ok(out)
    }

    async fn get_message(&self, message_id: &str) -> Result<Option<String>> {
        let msg = self.get_message_typed(message_id).await?;
        Ok(msg.map(|m| serde_json::to_string(&m).unwrap_or_default()))
    }

    async fn list_messages(&self, channel_id: &str, limit: u64) -> Result<Vec<String>> {
        let msgs = self.list_messages_typed(channel_id, limit).await?;
        Ok(msgs.into_iter().map(|m| m.message_id).collect())
    }

    async fn get_user(&self, user_id: u64) -> Result<Option<User>> {
        use wabidb::projections::users::decode_record;
        let state = self.engine.projection_state();
        let key = user_id.to_be_bytes().to_vec();
        match state.get("users", &key) {
            Some(bytes) => {
                let record = decode_record(&bytes)?;
                Ok(Some(User::from(record)))
            }
            None => Ok(None),
        }
    }

    async fn get_user_by_username(&self, username: &str) -> Result<Option<User>> {
        use wabidb::projections::query::UsersFilter;
        use wabidb::projections::users::UsersProjection;
        let state = self.engine.projection_state();
        let key_lc = username.to_lowercase();
        let mut matches = UsersProjection
            .query(&state, &UsersFilter::default())?
            .into_iter()
            .filter(|r| r.username.to_lowercase() == key_lc);
        let found = matches.next();
        if matches.next().is_some() {
            return Err(WabiError::Validation {
                command: "user_identity".into(), reason: "ambiguous legacy username; administrator repair required".into(),
            });
        }
        Ok(found.map(User::from))
    }

    async fn list_users(&self) -> Result<Vec<User>> {
        use wabidb::projections::query::UsersFilter;
        use wabidb::projections::users::UsersProjection;
        let state = self.engine.projection_state();
        let out: Vec<User> = UsersProjection
            .query(&state, &UsersFilter::default())?
            .into_iter()
            .map(User::from)
            .collect();
        Ok(out)
    }

    async fn claim_owner(&self, user_id: u64) -> Result<()> {
        use wabidb::projections::owner::{OwnerProjection, OwnerRecord};
        let payload = serde_json::to_vec(&OwnerRecord {
            owner_user_id: user_id,
        })
        .map_err(|e| WabiError::Validation {
            command: "claim_owner".into(),
            reason: format!("serialize failed: {e}"),
        })?;
        self.run(
            user_id,
            "set_owner",
            "server_meta".into(),
            "owner_claimed",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn get_owner_user_id(&self) -> Result<Option<u64>> {
        use wabidb::projections::owner::OwnerProjection;
        let state = self.engine.projection_state();
        Ok(OwnerProjection::get_owner(&state))
    }

    async fn get_channel(&self, channel_id: &str) -> Result<Option<Channel>> {
        use wabidb::projections::channels::ChannelProjection;
        let state = self.engine.projection_state();
        match ChannelProjection::stored_record(&state, channel_id)? {
            Some(bytes) => {
                let channel = Self::decode::<Channel>(&bytes)?;
                // Tombstoned rows (legacy soft-deletes that predate the
                // durable channel_deleted event) and nameless ghost rows
                // must read as gone.
                if !channel.is_active || Self::is_legacy_ghost_channel(&channel) {
                    return Ok(None);
                }
                Ok(Some(channel))
            }
            None => Ok(None),
        }
    }

    async fn list_channels(&self, member_user_id: Option<u64>) -> Result<Vec<Channel>> {
        use wabidb::projections::channels::ChannelProjection;
        use wabidb::projections::query::ChannelsFilter;
        let state = self.engine.projection_state();
        // Filter out soft-deleted (is_active=false) rows here: legacy
        // deletions left tombstones in the index with no durable event,
        // and without this filter every page load re-served them to all
        // clients ("zombie channels"). Also drop legacy nameless ghost
        // rows (created by old replays applying an update before any
        // create) — they rendered as bare "#" / raw-id channels.
        let all: Vec<Channel> = ChannelProjection
            .query(&state, &ChannelsFilter::default())?
            .into_iter()
            .filter(|c| c.is_active && !Self::is_legacy_ghost_channel(c))
            .collect();
        match member_user_id {
            None => Ok(all),
            Some(uid) => {
                // Filter by membership: read the members table, then intersect.
                use wabidb::projections::channel_members::ChannelMembersProjection;
                let member_of: std::collections::HashSet<String> =
                    ChannelMembersProjection::channel_ids_of_user(&state, uid)?
                        .into_iter()
                        .collect();
                Ok(all
                    .into_iter()
                    .filter(|c| member_of.contains(&c.channel_id))
                    .collect())
            }
        }
    }

    async fn list_channel_members(&self, channel_id: &str) -> Result<Vec<ChannelMember>> {
        use wabidb::projections::channel_members::ChannelMembersProjection;
        Ok(
            ChannelMembersProjection::list_members(&self.engine.projection_state(), channel_id)?
                .into_iter()
                .map(ChannelMember::from)
                .collect(),
        )
    }

    async fn list_reactions(&self, message_id: &str) -> Result<Vec<Reaction>> {
        use wabidb::projections::query::ReactionsFilter;
        use wabidb::projections::reactions::ReactionsProjection;
        let state = self.engine.projection_state();
        let out = ReactionsProjection
            .query(
                &state,
                &ReactionsFilter {
                    message_id: Some(message_id.to_string()),
                    ..Default::default()
                },
            )?
            .into_iter()
            .map(Reaction::from)
            .collect();
        Ok(out)
    }

    async fn list_bans(&self, channel_id: &str) -> Result<Vec<Ban>> {
        let state = self.engine.projection_state();
        let mut out: Vec<Ban> = Vec::new();
        state.for_each("bans", |_key, value| {
            if let Ok(b) = Self::decode::<Ban>(value) {
                if b.channel_id == channel_id {
                    out.push(b);
                }
            }
        });
        Ok(out)
    }

    async fn list_role_definitions(&self, channel_id: &str) -> Result<Vec<RoleDefinition>> {
        let state = self.engine.projection_state();
        let mut out: Vec<RoleDefinition> = Vec::new();
        state.for_each("role_definitions", |_key, value| {
            if let Ok(r) = Self::decode::<RoleDefinition>(value) {
                if r.channel_id == channel_id {
                    out.push(r);
                }
            }
        });
        Ok(out)
    }

    async fn get_user_role(&self, workspace_id: &str, user_id: u64) -> Result<Option<String>> {
        // An undecodable row reads as no role here, as it always has.
        Ok(self.get_user_role_checked(workspace_id, user_id).unwrap_or(None))
    }

    async fn list_user_badges(
        &self,
        user_id: u64,
    ) -> Result<Vec<wabidb::projections::badges::UserBadgeRecord>> {
        let state = self.engine.projection_state();
        wabidb::projections::badges::BadgesProjection::list_user_badges(state, user_id)
    }

    // ============================================================
    // Soft-delete + edit (overwrite with updated record)
    // ============================================================

    async fn delete_channel(&self, channel_id: &str, actor_user_id: u64) -> Result<()> {
        self.require_local_room_owner(channel_id, "delete_channel")?;
        // The durable event removes the projection row before run_room
        // returns. An eager projection tombstone here would leave the room
        // hidden if admission rejects a concurrent ownership change.
        let Some(_ch) = self.get_channel(channel_id).await? else {
            // Unknown or already deleted — nothing to do (idempotent).
            return Ok(());
        };
        let payload = serde_json::json!({ "channel_id": channel_id });
        self.run_room(
            channel_id,
            actor_user_id,
            "delete_channel",
            format!("channels:{}", channel_id),
            "channel_deleted",
            1, // 1 = channel
            Self::payload_json(&payload)?,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_dm_channel(&self, channel_id: &str) -> Result<()> {
        self.delete_channel(channel_id, 0).await
    }

    async fn create_dm_channel(
        &self,
        channel_id: &str,
        name: &str,
        members: Option<&[String]>,
        my_user_id: i64,
    ) -> Result<String> {
        let member_ids: Option<Vec<u64>> = members.and_then(|members| {
            members
                .iter()
                .map(|member| {
                    member
                        .strip_prefix("user-")
                        .unwrap_or(member)
                        .parse::<u64>()
                        .ok()
                })
                .collect()
        });
        let member_ids = member_ids.ok_or_else(|| WabiError::Validation {
            command: "create_dm".into(),
            reason: "two registered participants are required".into(),
        })?;
        self.create_dm_command(channel_id, name, my_user_id as u64, &member_ids)
            .await?;
        Ok(channel_id.to_string())
    }

    async fn create_group(
        &self,
        channel_id: &str,
        name: &str,
        owner_user_id: u64,
        members: &[u64],
    ) -> Result<u64> {
        self.create_group_command(channel_id, name, owner_user_id, members)
            .await
    }

    async fn change_group_membership(
        &self,
        actor_user_id: u64,
        channel_id: &str,
        add: Option<u64>,
        remove: Option<u64>,
        owner_user_id: u64,
    ) -> Result<u64> {
        self.change_group_membership_command(actor_user_id, channel_id, add, remove, owner_user_id)
            .await
    }

    async fn get_channels_raw(
        &self,
    ) -> Result<Vec<std::collections::HashMap<String, serde_json::Value>>> {
        use wabidb::projections::channels::ChannelProjection;
        use wabidb::projections::query::ChannelsFilter;
        let state = self.engine.projection_state();
        let mut out = Vec::new();
        for c in ChannelProjection.query(&state, &ChannelsFilter::default())? {
            // Soft-deleted rows (and nameless legacy ghost rows) must
            // never reach clients — this is the socket-init channel list;
            // tombstones served here are what made deleted channels
            // reappear on every page load.
            if !c.is_active || Self::is_legacy_ghost_channel(&c) {
                continue;
            }
            let mut row = std::collections::HashMap::new();
            row.insert(
                "channel_id".into(),
                serde_json::Value::String(c.channel_id.clone()),
            );
            row.insert("id".into(), serde_json::Value::String(c.channel_id));
            row.insert("name".into(), serde_json::Value::String(c.name));
            row.insert("created_at".into(), serde_json::json!(c.created_at_micros));
            let kind = match c.channel_kind {
                wabidb::domain::ChannelKind::Text => {
                    if c.asset_storage {
                        "lore"
                    } else {
                        "text"
                    }
                }
                wabidb::domain::ChannelKind::Voice => "voice",
                wabidb::domain::ChannelKind::Dm => "dm",
                wabidb::domain::ChannelKind::GroupDm => "group",
                wabidb::domain::ChannelKind::Announcement => "announcement",
                wabidb::domain::ChannelKind::Whiteboard => "whiteboard",
                wabidb::domain::ChannelKind::Wiki => "wiki",
                wabidb::domain::ChannelKind::Forum => "forum",
                wabidb::domain::ChannelKind::Incident => "incident",
                wabidb::domain::ChannelKind::Gallery => "gallery",
                wabidb::domain::ChannelKind::Category => "category",
                wabidb::domain::ChannelKind::Lore => "lore",
                wabidb::domain::ChannelKind::Planning => "planning",
                wabidb::domain::ChannelKind::Reception => "reception",
                _ => continue,
            };
            row.insert("channel_type".into(), serde_json::json!(kind));
            row.insert("type".into(), serde_json::json!(kind));
            if let Some(desc) = &c.description {
                row.insert("description".into(), serde_json::json!(desc));
            }
            // Category/sidebar nesting uses parent_id → wire as parentId.
            // Do NOT alias into parent_channel_id (that is threads/breakouts on the FE).
            row.insert("position".into(), serde_json::json!(c.position));
            if let Some(parent) = &c.parent_id {
                row.insert("parent_id".into(), serde_json::json!(parent));
                row.insert("parentId".into(), serde_json::json!(parent));
            }
            row.insert("force_spoiler".into(), serde_json::json!(c.force_spoiler));
            row.insert(
                "asset_storage".into(),
                serde_json::json!(
                    c.asset_storage || matches!(c.channel_kind, wabidb::domain::ChannelKind::Lore)
                ),
            );
            out.push(row);
        }
        Ok(out)
    }

    async fn clear_channel_messages(&self, channel_id: &str, actor_user_id: u64) -> Result<()> {
        self.require_local_room_owner(channel_id, "clear_channel_messages")?;
        let payload = serde_json::json!({
            "channelId": channel_id,
            "clearedAtMicros": now_micros(),
        })
        .to_string()
        .into_bytes();
        self.run_room(
            channel_id,
            actor_user_id,
            "clear_channel_messages",
            channel_id.to_string(),
            "channel_messages_cleared",
            1,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_message(&self, message_id: &str, actor_user_id: u64) -> Result<()> {
        use wabidb::projections::messages::{encode_record, MessageRecord};
        let _rewrite = self.message_rewrite.lock().await;
        if let Some(mut m) = self.get_message_typed(message_id).await? {
            self.require_local_room_owner(&m.channel_id, "delete_message")?;
            m.is_deleted = true;
            m.edited_at_micros = Some(now_micros());
            let mut record = MessageRecord::from(m);
            // The event must not write the deleted text once more.
            record.erase_content();
            let payload = encode_record(&record);
            let commit_seq = self
                .run_room(
                    &record.channel_id,
                    actor_user_id,
                    "delete_message",
                    record.channel_id.clone(),
                    "message_deleted",
                    1,
                    payload,
                    true,
                    None,
                )
                .await?;
            // The `message_deleted` event empties the message in the read
            // model. The original record stays in the encrypted segment. The trait returns (), so the commit seq is
            // deliberately unused here.
            let _ = commit_seq;
        }
        Ok(())
    }

    async fn edit_message(
        &self,
        message_id: &str,
        actor_user_id: u64,
        new_content: &str,
    ) -> Result<()> {
        use wabidb::projections::messages::{encode_record, MessageRecord};
        let _rewrite = self.message_rewrite.lock().await;
        if let Some(mut m) = self.get_message_typed(message_id).await? {
            if m.is_deleted {
                // Rewriting the record would bring a deleted message back.
                return Err(WabiError::NotFound { what: format!("message {message_id}") });
            }
            self.require_local_room_owner(&m.channel_id, "edit_message")?;
            m.content = new_content.to_string();
            // Marked places and pages are positions in the old text.
            m.extras.entities_json = None;
            m.edited_at_micros = Some(now_micros());
            let record = MessageRecord::from(m);
            let payload = encode_record(&record);
            self.run_room(
                &record.channel_id,
                actor_user_id,
                "edit_message",
                record.channel_id.clone(),
                "message_edited",
                1,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    async fn remove_reaction(&self, message_id: &str, user_id: u64, emote: &str) -> Result<()> {
        use wabidb::projections::reactions::{encode_reaction, Reaction};
        let room_owner_precondition = self
            .get_message_typed(message_id)
            .await?
            .map(|message| self.room_owner_precondition(&message.channel_id, "remove_reaction"))
            .transpose()?;
        let reaction = Reaction {
            message_id: message_id.to_string(),
            user_id,
            reaction_type: emote.to_string(),
            created_at_micros: now_micros(),
            key_id: "v0".to_string(),
        };
        let payload = encode_reaction(&reaction);
        self.run_with_owner_precondition(
            user_id,
            "remove_reaction",
            format!("reactions:{}:{}:removed", message_id, emote),
            "reaction_removed",
            6,
            payload,
            false,
            None,
            room_owner_precondition,
        )
        .await?;
        Ok(())
    }

    // ============================================================
    // Mutes / deafens (per-channel voice moderation)
    // ============================================================

    async fn mute_user(
        &self,
        channel_id: &str,
        actor_user_id: u64,
        target_user_id: u64,
        until_micros: i64,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "target_user_id": target_user_id,
            "until_micros": until_micros,
            "actor_user_id": actor_user_id,
            "set_at_micros": now_micros(),
        });
        self.run_room(
            channel_id,
            actor_user_id,
            "mute_user",
            format!("mutes:{}:{}", channel_id, target_user_id),
            "user_muted",
            1,
            Self::payload_json(&payload)?,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn unmute_user(
        &self,
        channel_id: &str,
        actor_user_id: u64,
        target_user_id: u64,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "target_user_id": target_user_id,
        });
        self.run_room(
            channel_id,
            actor_user_id,
            "unmute_user",
            format!("mutes:{}:{}", channel_id, target_user_id),
            "user_unmuted",
            1,
            Self::payload_json(&payload)?,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    /// In this room or, for a voice room, in any voice room above it.
    async fn is_user_muted(&self, channel_id: &str, user_id: u64) -> Result<bool> {
        self.is_user_muted_in_lineage(&self.voice_lineage(channel_id).await?, user_id)
    }

    async fn deafen_user(
        &self,
        channel_id: &str,
        actor_user_id: u64,
        target_user_id: u64,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "target_user_id": target_user_id,
            "actor_user_id": actor_user_id,
            "set_at_micros": now_micros(),
        });
        self.run_room(
            channel_id,
            actor_user_id,
            "deafen_user",
            format!("deafens:{}:{}", channel_id, target_user_id),
            "user_deafened",
            1,
            Self::payload_json(&payload)?,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn undeafen_user(
        &self,
        channel_id: &str,
        actor_user_id: u64,
        target_user_id: u64,
    ) -> Result<()> {
        self.run_room(
            channel_id,
            actor_user_id,
            "undeafen_user",
            format!("deafens:{}:{}", channel_id, target_user_id),
            "user_undeafened",
            1,
            Self::payload_json(&serde_json::json!({
                "channel_id": channel_id,
                "target_user_id": target_user_id,
            }))?,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    /// In this room or, for a voice room, in any voice room above it.
    async fn is_user_deafened(&self, channel_id: &str, user_id: u64) -> Result<bool> {
        self.is_user_deafened_in_lineage(&self.voice_lineage(channel_id).await?, user_id)
    }

    // ============================================================
    // Emotes / webhooks / user layouts / channel retention
    // ============================================================

    async fn get_emotes(&self) -> Result<Vec<Emote>> {
        use wabidb::projections::emotes::decode_record;
        let state = self.engine.projection_state();
        let mut out = Vec::new();
        state.for_each("emotes", |_key, value| {
            if let Ok(e) = decode_record(value) {
                out.push(e);
            }
        });
        Ok(out)
    }

    async fn upsert_emote(
        &self,
        name: &str,
        image_url: &str,
        display_name: &str,
        artist: &str,
        category: &str,
        kind: &str,
        created_by_user_id: u64,
    ) -> Result<()> {
        use wabidb::domain::Emote;
        use wabidb::projections::emotes::encode_record;
        let now = now_micros();
        let emote = Emote {
            emote_id: format!("emo_{}", name),
            name: name.to_string(),
            image_url: image_url.to_string(),
            created_at_micros: now,
            created_by_user_id,
            display_name: display_name.to_string(),
            artist: artist.to_string(),
            category: if category.is_empty() {
                "custom".to_string()
            } else {
                category.to_string()
            },
            kind: if kind.is_empty() {
                "emoji".to_string()
            } else {
                kind.to_string()
            },
        };
        let payload = encode_record(&emote);
        self.run(
            created_by_user_id,
            "upsert_emote",
            "emotes".into(),
            "emote_upserted",
            6,
            payload,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_emote(&self, name: &str) -> Result<()> {
        self.run(
            0,
            "delete_emote",
            "emotes".into(),
            "emote_deleted",
            6,
            format!("emo_{}", name).into_bytes(),
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn get_emoji_role_rules(&self, message_id: &str) -> Result<Vec<EmojiRoleRule>> {
        let state = self.engine.projection_state();
        let mut out = Vec::new();
        state.for_each("emoji_role_rules", |_key, value| {
            if let Ok(r) = Self::decode::<EmojiRoleRule>(value) {
                if r.message_id == message_id {
                    out.push(r);
                }
            }
        });
        Ok(out)
    }

    async fn upsert_webhook(&self, channel_id: &str, name: &str, url: &str) -> Result<()> {
        use wabidb::domain::Webhook;
        use wabidb::projections::webhooks::encode_record;
        let now = now_micros();
        let webhook = Webhook {
            webhook_id: format!("wh_{}", uuid::Uuid::new_v4()),
            channel_id: channel_id.to_string(),
            name: name.to_string(),
            url: url.to_string(),
            created_at_micros: now,
            created_by_user_id: 0,
        };
        let payload = encode_record(&webhook);
        self.run_room(
            channel_id,
            0,
            "upsert_webhook",
            format!("webhooks:{}", channel_id),
            "webhook_upserted",
            1,
            payload,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn get_webhooks(&self, channel_id: &str) -> Result<Vec<Webhook>> {
        use wabidb::projections::webhooks::decode_record;
        let state = self.engine.projection_state();
        let mut out = Vec::new();
        state.for_each("webhooks", |_key, value| {
            if let Ok(w) = decode_record(value) {
                if w.channel_id == channel_id {
                    out.push(w);
                }
            }
        });
        Ok(out)
    }

    async fn get_user_layout(&self, user_id: u64) -> Result<Option<UserLayout>> {
        use wabidb::projections::layouts::decode_record;
        use wabidb::projections::layouts::encode_key;
        let state = self.engine.projection_state();
        let key = encode_key(user_id);
        match state.get("user_layouts", &key) {
            Some(bytes) => match decode_record(&bytes) {
                Ok(layout) => Ok(Some(layout)),
                Err(e) => Err(wabidb::error::WabiError::Validation {
                    command: "get_user_layout".into(),
                    reason: format!("failed to decode user layout record: {e}"),
                }),
            },
            None => Ok(None),
        }
    }

    async fn upsert_user_layout(&self, user_id: u64, layout_json: &str) -> Result<()> {
        use wabidb::domain::UserLayout;
        use wabidb::projections::layouts::encode_record;
        let layout = UserLayout {
            user_id,
            layout_json: layout_json.to_string(),
            updated_at_micros: now_micros(),
        };
        let payload = encode_record(&layout);
        self.run(
            user_id,
            "upsert_user_layout",
            format!("user_layouts:{}", user_id),
            "user_layout_upserted",
            6,
            payload,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn get_whiteboard_doc(&self, board_id: &str) -> Result<Option<String>> {
        use wabidb::projections::whiteboard_docs::{decode_record, encode_key};
        let state = self.engine.projection_state();
        let key = encode_key(board_id);
        match state.get("whiteboard_docs", &key) {
            Some(bytes) => match decode_record(&bytes) {
                Ok(doc) => Ok(Some(doc.doc_json)),
                Err(e) => Err(wabidb::error::WabiError::Validation {
                    command: "get_whiteboard_doc".into(),
                    reason: format!("failed to decode whiteboard doc record: {e}"),
                }),
            },
            None => Ok(None),
        }
    }

    async fn put_whiteboard_doc(&self, board_id: &str, json: &str) -> Result<()> {
        use wabidb::domain::WhiteboardDoc;
        use wabidb::projections::whiteboard_docs::encode_record;
        let channel_id = board_id.strip_prefix("channel:").unwrap_or(board_id);
        let doc = WhiteboardDoc {
            board_id: board_id.to_string(),
            doc_json: json.to_string(),
            updated_at_micros: now_micros(),
        };
        let payload = encode_record(&doc);
        self.run_room(
            channel_id,
            0,
            "put_whiteboard_doc",
            format!("whiteboard_docs:{}", board_id),
            "whiteboard_doc_upserted",
            6,
            payload,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn get_channel_retention(&self, channel_id: &str) -> Result<Option<RetentionPolicy>> {
        let state = self.engine.projection_state();
        let key = channel_id.as_bytes().to_vec();
        match state.get("channel_retention", &key) {
            Some(bytes) => Ok(Some(Self::decode::<RetentionPolicy>(&bytes)?)),
            None => Ok(None),
        }
    }

    async fn upsert_channel_retention(
        &self,
        channel_id: &str,
        days: u32,
        set_by_user_id: u64,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "days": days,
            "set_by_user_id": set_by_user_id,
        });
        self.run_room(
            channel_id,
            set_by_user_id,
            "upsert_channel_retention",
            format!("channel_retention:{}", channel_id),
            "channel_retention_upserted",
            1,
            Self::payload_json(&payload)?,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    async fn upsert_member_role(
        &self,
        channel_id: &str,
        user_id: u64,
        role: wabidb::domain::MemberRole,
    ) -> Result<()> {
        let payload = serde_json::json!({
            "channel_id": channel_id,
            "user_id": user_id,
            "role": role as u8,
        });
        self.run_room(
            channel_id,
            user_id,
            "upsert_member_role",
            format!("member_roles:{}", channel_id),
            "member_role_upserted",
            6,
            Self::payload_json(&payload)?,
            false,
            None,
        )
        .await?;
        Ok(())
    }

    /// Generic event ingest — WDB-compat routing table.
    ///
    /// Maps `(entity, op)` pairs from the old `ingest_wabi_event` funnel to
    /// typed WDB commands. Writes go through `self.run()` so they enter the
    /// stream log durably, even if no projection handler exists yet. When a
    /// future projection is added for the entity, replay from the stream log
    /// will pick up these events.
    async fn ingest_event(
        &self,
        entity: &str,
        op: &str,
        payload: &serde_json::Value,
    ) -> Result<()> {
        match (entity, op) {
            ("rbac", "assign_role") => {
                let user_id = payload.get("userId").and_then(|v| v.as_i64()).unwrap_or(0) as u64;
                let workspace_id = payload
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default");
                let role = payload
                    .get("role")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Member");
                let assigned_by = payload
                    .get("assignedBy")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0) as u64;
                let pl = serde_json::json!({
                    "user_id": user_id,
                    "workspace_id": workspace_id,
                    "role": role,
                    "assigned_by": assigned_by,
                });
                self.run(
                    assigned_by,
                    "ingest_rbac_assign_role",
                    format!("rbac:{}", workspace_id),
                    "role_assigned",
                    6,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            ("rbac", "remove_role") => {
                let user_id = payload.get("userId").and_then(|v| v.as_i64()).unwrap_or(0) as u64;
                let workspace_id = payload
                    .get("workspaceId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default");
                let role = payload
                    .get("role")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Member");
                let pl = serde_json::json!({
                    "user_id": user_id,
                    "workspace_id": workspace_id,
                    "role": role,
                });
                self.run(
                    0,
                    "ingest_rbac_remove_role",
                    format!("rbac:{}", workspace_id),
                    "role_removed",
                    6,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            ("badges", "assign_badge") => {
                let user_id = payload.get("userId").and_then(|v| v.as_i64()).unwrap_or(0) as u64;
                let badge_id = payload
                    .get("badgeId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let assigned_by = payload
                    .get("assignedBy")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0) as u64;
                let pl = serde_json::json!({
                    "user_id": user_id,
                    "badge_id": badge_id,
                    "assigned_by": assigned_by,
                });
                self.run(
                    assigned_by,
                    "ingest_badges_assign_badge",
                    format!("badges:user-{}", user_id),
                    "badge_assigned",
                    6,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            ("badges", "remove_badge") => {
                let user_id = payload.get("userId").and_then(|v| v.as_i64()).unwrap_or(0) as u64;
                let badge_id = payload
                    .get("badgeId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let pl = serde_json::json!({
                    "user_id": user_id,
                    "badge_id": badge_id,
                });
                self.run(
                    0,
                    "ingest_badges_remove_badge",
                    format!("badges:user-{}", user_id),
                    "badge_removed",
                    6,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            ("channel", "update_settings") => {
                let row = &payload["row"];
                let channel_id = row.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
                let pl = serde_json::json!({
                    "channel_id": channel_id,
                    "settings": row,
                });
                self.run(
                    0,
                    "ingest_channel_update_settings",
                    format!("channel_settings:{}", channel_id),
                    "channel_settings_updated",
                    1,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            ("channel", "update") => {
                // Merge a partial channel update into the `channels` index
                // (used for force_spoiler, name, description, position, parent_id).
                // The projection (`channel_updated`) applies only the provided fields.
                let row = &payload["row"];
                let channel_id = row.get("channel_id").and_then(|v| v.as_str()).unwrap_or("");
                // A field that was not sent stays out: a null parent_id means
                // "take the room out of its folder".
                let mut pl = serde_json::json!({ "channel_id": channel_id });
                for field in ["name", "description", "force_spoiler", "position", "parent_id"] {
                    if let Some(value) = row.get(field) {
                        pl[field] = value.clone();
                    }
                }
                self.run(
                    0,
                    "ingest_channel_update",
                    format!("channels:{}", channel_id),
                    "channel_updated",
                    1,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            // Payment event types — retained for replay-compat/audit of the
            // pre-Phase-1 envelope shape (no projection consumes these;
            // superseded by the typed payment_* projection events written by
            // the WdbAdapter payment store methods).
            ("payment", _) => {
                let pl = serde_json::json!({
                    "entity": entity,
                    "op": op,
                    "payload": payload,
                });
                self.run(
                    0,
                    "ingest_payment_event",
                    "payments".into(),
                    &format!("payment_{}", op),
                    6,
                    Self::payload_json(&pl)?,
                    false,
                    None,
                )
                .await?;
            }
            // Unknown entity/op pairs are silently logged but not persisted.
            // This matches WDB compat behavior — unknown events were
            // dropped by the WDB bridge's reducer.
            _ => {
                tracing::debug!("ingest_event: unhandled ({}, {})", entity, op);
            }
        }
        Ok(())
    }

    async fn is_user_banned(&self, _user_id: u64) -> Result<bool> {
        // Account bans live in the Authority blacklist sidecar, outside
        // WabiDB. Never return false here as an apparent authorization check.
        Err(WabiError::Validation { command: "is_user_banned".into(), reason: "Check AppState blacklist for account bans".into() })
    }

    // --- call-session state (replaces WDB call_session_* tables) ---

    async fn create_call_session(
        &self,
        session_id: String,
        channel_id: String,
        call_type: String,
        host_user_id: u64,
        max_participants: u32,
        transport: String,
    ) -> Result<u64> {
        use wabidb::commands::call_session_create;
        if let Some(existing) = self.get_call_session(&session_id).await? {
            if existing.channel_id != channel_id {
                return Err(WabiError::Validation {
                    command: "call_session_create".into(),
                    reason: "a call session cannot be rebound to another room".into(),
                });
            }
        }
        let room_id =
            wabidb::projections::call_sessions::placement_room_id(&session_id, &channel_id)?;
        let precondition = self.room_owner_precondition(&room_id, "call_session_create")?;
        let sequencer = self.engine.sequencer().ok_or_else(|| {
            wabidb::error::WabiError::InternalInvariantViolated {
                invariant: "sequencer not initialized".into(),
            }
        })?;
        call_session_create::create_call_session(
            session_id,
            channel_id,
            call_type,
            host_user_id,
            max_participants,
            transport,
            precondition,
            self.engine(),
            sequencer,
        )
        .await
        .map(|o| o.commit_seq)
    }

    async fn join_call_session(
        &self,
        session_id: String,
        user_id: u64,
        stable_user_id: String,
        is_host: bool,
    ) -> Result<u64> {
        use wabidb::commands::call_session_join;
        let precondition = self
            .call_room_owner_precondition(&session_id, "call_session_join")
            .await?;
        let sequencer = self.engine.sequencer().ok_or_else(|| {
            wabidb::error::WabiError::InternalInvariantViolated {
                invariant: "sequencer not initialized".into(),
            }
        })?;
        call_session_join::join_call_session(
            session_id,
            user_id,
            stable_user_id,
            is_host,
            precondition,
            self.engine(),
            sequencer,
        )
        .await
        .map(|o| o.commit_seq)
    }

    async fn leave_call_session(&self, session_id: String, user_id: u64) -> Result<u64> {
        use wabidb::commands::call_session_leave;
        let precondition = self
            .call_room_owner_precondition(&session_id, "call_session_leave")
            .await?;
        let sequencer = self.engine.sequencer().ok_or_else(|| {
            wabidb::error::WabiError::InternalInvariantViolated {
                invariant: "sequencer not initialized".into(),
            }
        })?;
        call_session_leave::leave_call_session(
            session_id,
            user_id,
            precondition,
            self.engine(),
            sequencer,
        )
        .await
        .map(|o| o.commit_seq)
    }

    async fn end_call_session(&self, session_id: String, actor_user_id: u64) -> Result<u64> {
        use wabidb::commands::call_session_end;
        let precondition = self
            .call_room_owner_precondition(&session_id, "call_session_end")
            .await?;
        let sequencer = self.engine.sequencer().ok_or_else(|| {
            wabidb::error::WabiError::InternalInvariantViolated {
                invariant: "sequencer not initialized".into(),
            }
        })?;
        call_session_end::end_call_session(
            session_id,
            actor_user_id,
            precondition,
            self.engine(),
            sequencer,
        )
        .await
        .map(|o| o.commit_seq)
    }

    async fn emit_call_signal(
        &self,
        session_id: String,
        from_user_id: u64,
        signal_type: String,
        target_user_id: Option<u64>,
        payload: String,
        signal_id: u64,
    ) -> Result<u64> {
        use wabidb::commands::call_signal_emit;
        let precondition = self
            .call_room_owner_precondition(&session_id, "call_signal_emit")
            .await?;
        let sequencer = self.engine.sequencer().ok_or_else(|| {
            wabidb::error::WabiError::InternalInvariantViolated {
                invariant: "sequencer not initialized".into(),
            }
        })?;
        call_signal_emit::emit_call_signal(
            session_id,
            from_user_id,
            signal_type,
            target_user_id,
            payload,
            signal_id,
            precondition,
            self.engine(),
            sequencer,
        )
        .await
        .map(|o| o.commit_seq)
    }

    async fn list_channel_call_sessions(
        &self,
        channel_id: &str,
    ) -> Result<Vec<wabidb::domain::CallSession>> {
        use wabidb::projections::call_sessions;
        let rows =
            self.engine
                .projection_state()
                .with_index(call_sessions::INDEX_NAME, |index| {
                    index
                        .iter()
                        .map(|entry| call_sessions::decode_value(entry.value()))
                        .collect::<Result<Vec<_>>>()
                })?;
        Ok(rows
            .into_iter()
            .filter(|s| s.channel_id == channel_id)
            .collect())
    }

    async fn get_call_session(
        &self,
        session_id: &str,
    ) -> Result<Option<wabidb::domain::CallSession>> {
        use wabidb::projections::call_sessions;
        let key = call_sessions::encode_key(session_id);
        match self
            .engine
            .projection_state()
            .get(call_sessions::INDEX_NAME, &key)
        {
            Some(bytes) => Ok(Some(call_sessions::decode_value(&bytes)?)),
            None => Ok(None),
        }
    }

    async fn get_call_participants(
        &self,
        session_id: &str,
    ) -> Result<Vec<wabidb::domain::CallParticipant>> {
        use wabidb::projections::call_participants;
        let secondary_key = call_participants::secondary_key(session_id);
        let mut participants = Vec::new();
        let Some(keys_bytes) = self
            .engine
            .projection_state()
            .get(call_participants::INDEX_NAME, &secondary_key)
        else {
            return Ok(participants);
        };
        let keys: Vec<String> = serde_json::from_slice(&keys_bytes).map_err(|e| {
            wabidb::error::WabiError::Validation {
                command: "get_call_participants".into(),
                reason: format!("decode secondary index: {e}"),
            }
        })?;
        for k in keys {
            let pk = call_participants::encode_key(&k);
            if let Some(bytes) = self
                .engine
                .projection_state()
                .get(call_participants::INDEX_NAME, &pk)
            {
                participants.push(call_participants::decode_value(&bytes)?);
            }
        }
        Ok(participants)
    }

    async fn get_call_signals(
        &self,
        session_id: &str,
        since_signal_id: u64,
    ) -> Result<Vec<wabidb::domain::CallSignal>> {
        use wabidb::projections::call_signals;
        let mut signals = Vec::new();
        let mut decode_error = None;
        self.engine.projection_state().prefix_scan(
            call_signals::INDEX_NAME,
            format!("{session_id}:").as_bytes(),
            |k, v| {
                // Key format: "<session_id>:<20-digit-zero-padded-signal_id>"
                let key = String::from_utf8_lossy(k);
                let Some((stored_session, id_str)) = key.rsplit_once(':') else {
                    return;
                };
                if stored_session != session_id {
                    return;
                }
                let Ok(id) = id_str.parse::<u64>() else {
                    return;
                };
                if id <= since_signal_id {
                    return;
                }
                match call_signals::decode_value(v) {
                    Ok(sig) => signals.push(sig),
                    Err(e) => decode_error = Some(e),
                }
            },
        );
        signals.sort_by_key(|s| s.signal_id);
        if let Some(error) = decode_error {
            return Err(error);
        }
        Ok(signals)
    }

    // ============================================================
    // Album / album-items
    // ============================================================

    async fn list_albums(
        &self,
        scope_type: &str,
        scope_id: &str,
    ) -> Result<Vec<wabidb::domain::Album>> {
        use wabidb::projections::albums;
        let state = self.engine.projection_state();
        let records = albums::AlbumProjection::list_albums(&state, scope_type, scope_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::Album::from)
            .collect())
    }

    async fn get_album(
        &self,
        scope_type: &str,
        scope_id: &str,
        album_id: &str,
    ) -> Result<Option<wabidb::domain::Album>> {
        use wabidb::projections::albums;
        let state = self.engine.projection_state();
        match albums::AlbumProjection::get_album(&state, scope_type, scope_id, album_id)? {
            Some(r) => Ok(Some(wabidb::domain::Album::from(r))),
            None => Ok(None),
        }
    }

    async fn create_album(
        &self,
        scope_type: &str,
        scope_id: &str,
        name: &str,
        user_id: u64,
    ) -> Result<String> {
        let name = &crate::upload_uses::plain_upload_text(name);
        use wabidb::projections::albums::{encode_record, AlbumRecord};
        if !matches!(scope_type, "channel" | "dm") {
            return Err(WabiError::Validation {
                command: "create_album".into(),
                reason: "unknown album scope".into(),
            });
        }
        let now = self.now_in(scope_id);
        let record = AlbumRecord {
            album_id: String::new(),
            scope_type: scope_type.to_string(),
            scope_id: scope_id.to_string(),
            name: name.to_string(),
            description: String::new(),
            owner_user_id: user_id,
            cover_url: String::new(),
            created_at_micros: now,
            updated_at_micros: now,
            is_deleted: false,
        };
        let payload = encode_record(&record);
        let seq = self
            .run_room(
                scope_id,
                user_id,
                "create_album",
                format!("albums:{}", scope_id),
                "album_created",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("alb_{:x}", seq))
    }

    async fn delete_album(
        &self,
        scope_type: &str,
        scope_id: &str,
        album_id: &str,
        user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::albums::{self, encode_record};
        if !matches!(scope_type, "channel" | "dm") {
            return Err(WabiError::Validation {
                command: "delete_album".into(),
                reason: "unknown album scope".into(),
            });
        }
        let state = self.engine.projection_state();
        if let Some(mut record) =
            albums::AlbumProjection::get_album(&state, scope_type, scope_id, album_id)?
        {
            record.is_deleted = true;
            record.updated_at_micros = now_micros();
            let payload = encode_record(&record);
            self.run_room(
                scope_id,
                user_id,
                "delete_album",
                format!("albums:{}", scope_id),
                "album_deleted",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    async fn list_items(&self, album_id: &str) -> Result<Vec<wabidb::domain::AlbumItem>> {
        use wabidb::projections::album_items;
        let state = self.engine.projection_state();
        let records = album_items::AlbumItemsProjection::list_items(&state, album_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::AlbumItem::from)
            .collect())
    }

    async fn add_item(
        &self,
        album_id: &str,
        url: &str,
        name: &str,
        caption: Option<&str>,
        size: Option<i64>,
        mime: Option<&str>,
        user_id: u64,
    ) -> Result<String> {
        self.add_album_item(album_id, album_items::NewItem { url, name, caption, size, mime, spoiler: false }, user_id).await
    }

    async fn delete_item(&self, album_id: &str, item_id: &str, user_id: u64) -> Result<()> {
        use wabidb::projections::album_items::{self, encode_record};
        let _writing = self.album_item_write.lock().await;
        let room_id = self.album_parent_room_id(album_id, "delete_item")?;
        let state = self.engine.projection_state();
        if let Some(mut record) =
            album_items::AlbumItemsProjection::get_item(&state, album_id, item_id)?
        {
            record.is_deleted = true;
            let payload = encode_record(&record);
            self.run_room(
                &room_id,
                user_id,
                "delete_item",
                format!("album_items:{}", album_id),
                "album_item_removed",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    // ================================================================
    // Wiki
    // ================================================================

    async fn get_wiki_page(
        &self,
        channel_id: &str,
        page_id: &str,
    ) -> Result<Option<wabidb::domain::WikiPage>> {
        use wabidb::projections::wiki;
        let state = self.engine.projection_state();
        match wiki::WikiProjection::get_page(&state, channel_id, page_id)? {
            Some(r) => Ok(Some(wabidb::domain::WikiPage::from(r))),
            None => Ok(None),
        }
    }

    async fn list_wiki_pages(&self, channel_id: &str) -> Result<Vec<wabidb::domain::WikiPage>> {
        use wabidb::projections::wiki;
        let state = self.engine.projection_state();
        let records = wiki::WikiProjection::list_pages(&state, channel_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::WikiPage::from)
            .collect())
    }

    async fn create_wiki_page(
        &self,
        channel_id: &str,
        title: &str,
        body: &str,
        author_user_id: u64,
        parent_page_id: &str,
        slug: &str,
        order_index: i64,
    ) -> Result<String> {
        let title = &crate::upload_uses::plain_upload_text(title);
        let body = &crate::upload_uses::plain_upload_text(body);
        use wabidb::projections::wiki::{encode_record, WikiPageRecord};
        let now = self.now_in(channel_id);
        let slug = if slug.is_empty() {
            slugify_title(title)
        } else {
            slug.to_string()
        };
        let record = WikiPageRecord {
            page_id: String::new(),
            channel_id: channel_id.to_string(),
            title: title.to_string(),
            body: body.to_string(),
            author_user_id,
            created_at_micros: now,
            updated_at_micros: now,
            is_deleted: false,
            parent_page_id: parent_page_id.to_string(),
            slug,
            order_index,
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                author_user_id,
                "create_wiki_page",
                channel_id.to_string(),
                "wiki_page_created",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("page_{:x}", seq))
    }

    async fn update_wiki_page(
        &self,
        channel_id: &str,
        page_id: &str,
        title: &str,
        body: &str,
        author_user_id: u64,
        parent_page_id: &str,
        slug: &str,
        order_index: i64,
    ) -> Result<()> {
        let title = &crate::upload_uses::plain_upload_text(title);
        let body = &crate::upload_uses::plain_upload_text(body);
        use wabidb::projections::wiki::{
            self, encode_record, encode_revision_record, WikiPageRecord, WikiRevisionRecord,
        };
        let state = self.engine.projection_state();
        let existing = wiki::WikiProjection::get_page(&state, channel_id, page_id)?;
        let record = match existing {
            Some(r) => {
                // Capture pre-edit state as a revision
                let revision = WikiRevisionRecord {
                    revision_id: String::new(),
                    page_id: r.page_id.clone(),
                    channel_id: r.channel_id.clone(),
                    editor_user_id: author_user_id,
                    title: r.title.clone(),
                    body: r.body.clone(),
                    summary: String::new(),
                    created_at_micros: now_micros(),
                };
                let rev_payload = encode_revision_record(&revision);
                let rev_seq = self
                    .run(
                        author_user_id,
                        "create_wiki_revision",
                        channel_id.to_string(),
                        "wiki_revision_created",
                        6,
                        rev_payload,
                        true,
                        None,
                    )
                    .await?;
                let _ = rev_seq;
                let slug = if slug.is_empty() {
                    r.slug.clone()
                } else {
                    slug.to_string()
                };
                WikiPageRecord {
                    page_id: r.page_id,
                    channel_id: r.channel_id,
                    title: title.to_string(),
                    body: body.to_string(),
                    author_user_id: r.author_user_id,
                    created_at_micros: r.created_at_micros,
                    updated_at_micros: now_micros().max(r.updated_at_micros.saturating_add(1)),
                    is_deleted: r.is_deleted,
                    parent_page_id: parent_page_id.to_string(),
                    slug,
                    order_index,
                }
            }
            None => {
                let now = now_micros();
                let slug = if slug.is_empty() {
                    slugify_title(title)
                } else {
                    slug.to_string()
                };
                WikiPageRecord {
                    page_id: page_id.to_string(),
                    channel_id: channel_id.to_string(),
                    title: title.to_string(),
                    body: body.to_string(),
                    author_user_id,
                    created_at_micros: now,
                    updated_at_micros: now,
                    is_deleted: false,
                    parent_page_id: parent_page_id.to_string(),
                    slug,
                    order_index,
                }
            }
        };
        let payload = encode_record(&record);
        self.run(
            author_user_id,
            "update_wiki_page",
            channel_id.to_string(),
            "wiki_page_edited",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_wiki_page(
        &self,
        channel_id: &str,
        page_id: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::wiki::{self, encode_record};
        let _guard = self.wiki_write.lock().await;
        let state = self.engine.projection_state();
        if let Some(mut record) = wiki::WikiProjection::get_page(&state, channel_id, page_id)? {
            record.is_deleted = true;
            record.updated_at_micros = now_micros();
            let payload = encode_record(&record);
            self.run(
                actor_user_id,
                "delete_wiki_page",
                channel_id.to_string(),
                "wiki_page_deleted",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    async fn list_wiki_revisions(
        &self,
        channel_id: &str,
        page_id: &str,
    ) -> Result<Vec<wabidb::domain::WikiRevision>> {
        use wabidb::projections::wiki;
        let state = self.engine.projection_state();
        let records = wiki::WikiRevisionProjection::list_revisions(&state, channel_id, page_id)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::WikiRevision::from)
            .collect())
    }

    async fn get_wiki_revision(
        &self,
        channel_id: &str,
        page_id: &str,
        revision_id: &str,
    ) -> Result<Option<wabidb::domain::WikiRevision>> {
        use wabidb::projections::wiki;
        let state = self.engine.projection_state();
        match wiki::WikiRevisionProjection::get_revision(&state, channel_id, page_id, revision_id)?
        {
            Some(r) => Ok(Some(wabidb::domain::WikiRevision::from(r))),
            None => Ok(None),
        }
    }

    // ================================================================
    // Forum
    // ================================================================

    async fn get_forum_post(
        &self,
        channel_id: &str,
        thread_id: &str,
        post_id: &str,
    ) -> Result<Option<wabidb::domain::ForumPost>> {
        use wabidb::projections::forum;
        let state = self.engine.projection_state();
        match forum::ForumProjection::get_post(&state, channel_id, thread_id, post_id)? {
            Some(r) => Ok(Some(wabidb::domain::ForumPost::from(r))),
            None => Ok(None),
        }
    }

    async fn list_forum_threads(&self, channel_id: &str) -> Result<Vec<wabidb::domain::ForumPost>> {
        use wabidb::projections::forum;
        let state = self.engine.projection_state();
        let records = forum::ForumProjection::list_threads(&state, channel_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::ForumPost::from)
            .collect())
    }

    async fn list_forum_posts(
        &self,
        channel_id: &str,
        thread_id: &str,
    ) -> Result<Vec<wabidb::domain::ForumPost>> {
        use wabidb::projections::forum;
        let state = self.engine.projection_state();
        let records = forum::ForumProjection::list_posts(&state, channel_id, thread_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::ForumPost::from)
            .collect())
    }

    async fn create_forum_thread(
        &self,
        channel_id: &str,
        body: &str,
        author_user_id: u64,
        title: Option<&str>,
        tags: Option<&[String]>,
        category: Option<&str>,
    ) -> Result<String> {
        let title = title.map(crate::upload_uses::plain_upload_text);
        let title = title.as_deref();
        let body = &crate::upload_uses::plain_upload_text(body);
        use wabidb::projections::forum::{encode_record, ForumPostRecord};
        let now = self.now_in(channel_id);
        let record = ForumPostRecord {
            post_id: String::new(),
            thread_id: String::new(),
            channel_id: channel_id.to_string(),
            author_user_id,
            body: body.to_string(),
            created_at_micros: now,
            edited_at_micros: None,
            is_deleted: false,
            is_thread_starter: true,
            title: title.unwrap_or("").to_string(),
            tags: tags.map(|t| t.to_vec()).unwrap_or_default(),
            votes_up: 0,
            votes_down: 0,
            is_solution: false,
            category: category.map(|c| c.to_string()),
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                author_user_id,
                "create_forum_thread",
                channel_id.to_string(),
                "forum_thread_created",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("post_{:x}", seq))
    }

    async fn create_forum_post(
        &self,
        channel_id: &str,
        thread_id: &str,
        body: &str,
        author_user_id: u64,
        tags: Option<&[String]>,
    ) -> Result<String> {
        let body = &crate::upload_uses::plain_upload_text(body);
        use wabidb::projections::forum::{encode_record, ForumPostRecord};
        let now = self.now_in(channel_id);
        let record = ForumPostRecord {
            post_id: String::new(),
            thread_id: thread_id.to_string(),
            channel_id: channel_id.to_string(),
            author_user_id,
            body: body.to_string(),
            created_at_micros: now,
            edited_at_micros: None,
            is_deleted: false,
            is_thread_starter: false,
            title: String::new(),
            tags: tags.map(|t| t.to_vec()).unwrap_or_default(),
            votes_up: 0,
            votes_down: 0,
            is_solution: false,
            category: None,
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                author_user_id,
                "create_forum_post",
                channel_id.to_string(),
                "forum_post_created",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("post_{:x}", seq))
    }

    async fn update_forum_post(
        &self,
        channel_id: &str,
        thread_id: &str,
        post_id: &str,
        body: &str,
        author_user_id: u64,
        title: Option<&str>,
        tags: Option<&[String]>,
        category: Option<&str>,
    ) -> Result<()> {
        let title = title.map(crate::upload_uses::plain_upload_text);
        let title = title.as_deref();
        let body = &crate::upload_uses::plain_upload_text(body);
        use wabidb::projections::forum::{self, encode_record, ForumPostRecord};
        let state = self.engine.projection_state();
        let existing = forum::ForumProjection::get_post(&state, channel_id, thread_id, post_id)?;
        let record = match existing {
            // A missing title or tag list leaves the stored one unchanged.
            Some(r) => ForumPostRecord {
                body: body.to_string(),
                edited_at_micros: Some(now_micros()),
                title: title.map_or_else(|| r.title.clone(), str::to_string),
                tags: tags.map_or_else(|| r.tags.clone(), <[String]>::to_vec),
                category: category.map(|c| c.to_string()),
                ..r
            },
            None => {
                let now = now_micros();
                ForumPostRecord {
                    post_id: post_id.to_string(),
                    thread_id: thread_id.to_string(),
                    channel_id: channel_id.to_string(),
                    author_user_id,
                    body: body.to_string(),
                    created_at_micros: now,
                    edited_at_micros: Some(now),
                    is_deleted: false,
                    is_thread_starter: false,
                    title: title.unwrap_or("").to_string(),
                    tags: tags.map(|t| t.to_vec()).unwrap_or_default(),
                    votes_up: 0,
                    votes_down: 0,
                    is_solution: false,
                    category: category.map(|c| c.to_string()),
                }
            }
        };
        let payload = encode_record(&record);
        self.run(
            author_user_id,
            "update_forum_post",
            channel_id.to_string(),
            "forum_post_edited",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_forum_post(
        &self,
        channel_id: &str,
        thread_id: &str,
        post_id: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::forum::{self, encode_record};
        let state = self.engine.projection_state();
        if let Some(mut record) =
            forum::ForumProjection::get_post(&state, channel_id, thread_id, post_id)?
        {
            record.is_deleted = true;
            record.edited_at_micros = Some(now_micros());
            let payload = encode_record(&record);
            self.run(
                actor_user_id,
                "delete_forum_post",
                channel_id.to_string(),
                "forum_post_deleted",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    async fn vote_forum_post(
        &self,
        channel_id: &str,
        thread_id: &str,
        post_id: &str,
        direction: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::forum::{encode_vote, VotePayload};
        let payload = encode_vote(&VotePayload {
            post_id: post_id.to_string(),
            thread_id: thread_id.to_string(),
            channel_id: channel_id.to_string(),
            direction: direction.to_string(),
            actor_user_id,
        });
        self.run(
            actor_user_id,
            "vote_forum_post",
            channel_id.to_string(),
            "forum_post_voted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn mark_forum_solution(
        &self,
        channel_id: &str,
        thread_id: &str,
        post_id: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::forum::{encode_solution, SolutionPayload};
        let payload = encode_solution(&SolutionPayload {
            post_id: post_id.to_string(),
            thread_id: thread_id.to_string(),
            channel_id: channel_id.to_string(),
            actor_user_id,
        });
        self.run(
            actor_user_id,
            "mark_forum_solution",
            channel_id.to_string(),
            "forum_post_solution_set",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn update_forum_thread_meta(
        &self,
        channel_id: &str,
        thread_id: &str,
        title: &str,
        tags: &[String],
        category: Option<&str>,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::forum::{self, encode_record};
        let state = self.engine.projection_state();
        if let Some(mut record) =
            forum::ForumProjection::get_post(&state, channel_id, thread_id, thread_id)?
        {
            record.title = title.to_string();
            record.tags = tags.to_vec();
            record.category = category.map(|c| c.to_string());
            record.edited_at_micros = Some(now_micros());
            let payload = encode_record(&record);
            self.run(
                actor_user_id,
                "update_forum_thread_meta",
                channel_id.to_string(),
                "forum_thread_meta_updated",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    // ================================================================
    // Incidents
    // ================================================================

    async fn get_incident(
        &self,
        channel_id: &str,
        incident_id: &str,
    ) -> Result<Option<wabidb::domain::Incident>> {
        use wabidb::projections::incidents;
        let state = self.engine.projection_state();
        match incidents::IncidentProjection::get_incident(&state, channel_id, incident_id)? {
            Some(r) => Ok(Some(wabidb::domain::Incident::from(r))),
            None => Ok(None),
        }
    }

    async fn list_incidents(&self, channel_id: &str) -> Result<Vec<wabidb::domain::Incident>> {
        use wabidb::projections::incidents;
        let state = self.engine.projection_state();
        let records = incidents::IncidentProjection::list_incidents(&state, channel_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::Incident::from)
            .collect())
    }

    async fn create_incident(
        &self,
        channel_id: &str,
        title: &str,
        description: &str,
        severity: &str,
        reporter_user_id: u64,
    ) -> Result<String> {
        let title = &crate::upload_uses::plain_upload_text(title);
        let description = &crate::upload_uses::plain_upload_text(description);
        use wabidb::projections::incidents::{encode_record, IncidentRecord};
        let now = self.now_in(channel_id);
        let record = IncidentRecord {
            incident_id: String::new(),
            channel_id: channel_id.to_string(),
            title: title.to_string(),
            description: description.to_string(),
            severity: severity.to_string(),
            status: "open".to_string(),
            reporter_user_id,
            assigned_user_id: None,
            created_at_micros: now,
            updated_at_micros: now,
            resolved_at_micros: None,
            is_deleted: false,
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                reporter_user_id,
                "create_incident",
                channel_id.to_string(),
                "incident_created",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("inc_{:x}", seq))
    }

    async fn update_incident(
        &self,
        channel_id: &str,
        incident_id: &str,
        title: &str,
        description: &str,
        severity: &str,
        status: &str,
        assigned_user_id: Option<u64>,
        _actor_user_id: u64,
    ) -> Result<()> {
        let title = &crate::upload_uses::plain_upload_text(title);
        let description = &crate::upload_uses::plain_upload_text(description);
        use wabidb::projections::incidents::{self, encode_record, IncidentRecord};
        let state = self.engine.projection_state();
        let existing =
            incidents::IncidentProjection::get_incident(&state, channel_id, incident_id)?;
        let now = now_micros();
        let record = match existing {
            Some(r) => IncidentRecord {
                title: title.to_string(),
                description: description.to_string(),
                severity: severity.to_string(),
                status: status.to_string(),
                assigned_user_id,
                updated_at_micros: now,
                ..r
            },
            None => IncidentRecord {
                incident_id: incident_id.to_string(),
                channel_id: channel_id.to_string(),
                title: title.to_string(),
                description: description.to_string(),
                severity: severity.to_string(),
                status: status.to_string(),
                reporter_user_id: 0,
                assigned_user_id,
                created_at_micros: now,
                updated_at_micros: now,
                resolved_at_micros: None,
                is_deleted: false,
            },
        };
        let payload = encode_record(&record);
        self.run(
            0,
            "update_incident",
            channel_id.to_string(),
            "incident_updated",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn resolve_incident(
        &self,
        channel_id: &str,
        incident_id: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::incidents::{self, encode_record};
        let state = self.engine.projection_state();
        if let Some(mut record) =
            incidents::IncidentProjection::get_incident(&state, channel_id, incident_id)?
        {
            let now = now_micros();
            record.status = "resolved".to_string();
            record.resolved_at_micros = Some(now);
            record.updated_at_micros = now;
            let payload = encode_record(&record);
            self.run(
                actor_user_id,
                "resolve_incident",
                channel_id.to_string(),
                "incident_resolved",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    // ================================================================
    // Payments (Phase 1: event-sourced projection)
    // ================================================================

    async fn get_payment_policy(&self, key: &str) -> Result<Option<serde_json::Value>> {
        use wabidb::projections::payments;
        let state = self.engine.projection_state();
        payments::PaymentsProjection::get_policy(&state, key)
    }

    async fn upsert_payment_policy(&self, key: &str, value: &serde_json::Value) -> Result<()> {
        use wabidb::projections::payments::{encode_record, PaymentPolicyRecord};
        let record = PaymentPolicyRecord::new(key, value);
        let payload = encode_record(&record);
        self.run(
            0,
            "upsert_payment_policy",
            "payments".to_string(),
            "payment_policy_upserted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn list_payment_account_links(
        &self,
        user_id: i64,
    ) -> Result<Vec<PaymentAccountLinkRecord>> {
        use wabidb::projections::payments;
        let state = self.engine.projection_state();
        payments::PaymentsProjection::list_account_links(&state, user_id)
    }

    async fn upsert_payment_account_link(&self, link: &PaymentAccountLinkRecord) -> Result<()> {
        use wabidb::projections::payments::encode_record;
        if link.metadata.is_some() {
            return Err(WabiError::Validation {
                command: "upsert_payment_account_link".into(),
                reason: "Account reference metadata is not supported by this storage version".into(),
            });
        }
        let payload = encode_record(link);
        self.run(
            link.user_id as u64,
            "upsert_payment_account_link",
            "payments".to_string(),
            "payment_account_link_upserted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_payment_account_link(&self, user_id: i64, plugin_id: &str) -> Result<()> {
        use wabidb::projections::payments::{encode_record, PaymentDeleteKey};
        let key = PaymentDeleteKey {
            user_id,
            workspace_id: None,
            plugin_id: Some(plugin_id.to_string()),
        };
        let payload = encode_record(&key);
        self.run(
            user_id as u64,
            "delete_payment_account_link",
            "payments".to_string(),
            "payment_account_link_deleted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn create_payment_intent(&self, intent: &PaymentIntentRecord) -> Result<()> {
        use wabidb::projections::payments::encode_record;
        let payload = encode_record(intent);
        self.run(
            intent.user_id as u64,
            "create_payment_intent",
            "payments".to_string(),
            "payment_intent_created",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn list_payment_intents(
        &self,
        user_id: i64,
        include_all: bool,
    ) -> Result<Vec<PaymentIntentRecord>> {
        use wabidb::projections::payments;
        let state = self.engine.projection_state();
        payments::PaymentsProjection::list_intents(&state, user_id, include_all)
    }

    async fn get_payment_intent(&self, intent_id: &str) -> Result<Option<PaymentIntentRecord>> {
        use wabidb::projections::payments;
        let state = self.engine.projection_state();
        payments::PaymentsProjection::get_intent_by_id(&state, intent_id)
    }

    async fn confirm_payment_intent(
        &self,
        intent_id: &str,
        admin_user_id: i64,
        actual_amount_minor: Option<i64>,
        reference_note: Option<String>,
    ) -> Result<Option<PaymentIntentRecord>> {
        use wabidb::projections::payments;
        let _guard = self.payment_write.lock().await;
        let state = self.engine.projection_state();
        let Some(mut record) = payments::PaymentsProjection::get_intent_by_id(&state, intent_id)?
        else {
            return Ok(None);
        };
        if record.status != "pending" {
            return Ok(None);
        }
        if actual_amount_minor.is_some_and(|amount| amount != record.amount_minor) {
            return Err(WabiError::Validation {
                command: "confirm_payment_intent".into(),
                reason: "Confirmed amount must match the original request".into(),
            });
        }
        let now = chrono::Utc::now().timestamp_millis();
        record.status = "completed".to_string();
        record.updated_at = now;
        record.confirmed_by = Some(admin_user_id);
        record.confirm_note = reference_note;
        let payload = payments::encode_record(&record);
        self.run(
            admin_user_id as u64,
            "confirm_payment_intent",
            "payments".to_string(),
            "payment_intent_confirmed",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(Some(record))
    }

    async fn reject_payment_intent(
        &self,
        intent_id: &str,
        admin_user_id: i64,
        reference_note: Option<String>,
    ) -> Result<Option<PaymentIntentRecord>> {
        use wabidb::projections::payments;
        let _guard = self.payment_write.lock().await;
        let state = self.engine.projection_state();
        let Some(mut record) = payments::PaymentsProjection::get_intent_by_id(&state, intent_id)?
        else {
            return Ok(None);
        };
        if record.status != "pending" {
            return Ok(None);
        }
        record.status = "rejected".to_string();
        record.updated_at = chrono::Utc::now().timestamp_millis();
        record.confirmed_by = Some(admin_user_id);
        record.confirm_note = reference_note;
        let payload = payments::encode_record(&record);
        self.run(
            admin_user_id as u64,
            "reject_payment_intent",
            "payments".to_string(),
            "payment_intent_rejected",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(Some(record))
    }

    async fn list_payment_user_blocks(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<PaymentUserBlockRecord>> {
        use wabidb::projections::payments;
        let state = self.engine.projection_state();
        payments::PaymentsProjection::list_user_blocks(&state, workspace_id)
    }

    async fn upsert_payment_user_block(&self, block: &PaymentUserBlockRecord) -> Result<()> {
        use wabidb::projections::payments::encode_record;
        let payload = encode_record(block);
        self.run(
            block.blocked_by_user_id.unwrap_or(0) as u64,
            "upsert_payment_user_block",
            "payments".to_string(),
            "payment_user_block_upserted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_payment_user_block(&self, workspace_id: &str, user_id: i64, actor_user_id: i64) -> Result<()> {
        use wabidb::projections::payments::{encode_record, PaymentDeleteKey};
        let key = PaymentDeleteKey {
            user_id,
            workspace_id: Some(workspace_id.to_string()),
            plugin_id: None,
        };
        let payload = encode_record(&key);
        self.run(
            actor_user_id as u64,
            "delete_payment_user_block",
            "payments".to_string(),
            "payment_user_block_deleted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    // ================================================================
    // DM (Direct Messages)
    // ================================================================

    async fn get_dm_message(
        &self,
        dm_id: &str,
        message_id: &str,
    ) -> Result<Option<wabidb::domain::DmMessage>> {
        use wabidb::projections::dm_messages;
        let state = self.engine.projection_state();
        match dm_messages::DmMessagesProjection::get_message(&state, dm_id, message_id)? {
            Some(r) => Ok(Some(wabidb::domain::DmMessage::from(r))),
            None => Ok(None),
        }
    }

    async fn list_dm_messages(&self, dm_id: &str) -> Result<Vec<wabidb::domain::DmMessage>> {
        use wabidb::projections::dm_messages;
        let state = self.engine.projection_state();
        let records = dm_messages::DmMessagesProjection::list_messages(&state, dm_id)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::DmMessage::from)
            .collect())
    }

    async fn list_dm_recipients(
        &self,
        dm_id: &str,
        message_id: &str,
    ) -> Result<Vec<wabidb::domain::DmRecipient>> {
        use wabidb::projections::dm_message_recipients;
        let state = self.engine.projection_state();
        let records = dm_message_recipients::DmMessageRecipientsProjection::list_recipients(
            &state, dm_id, message_id,
        )?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::DmRecipient::from)
            .collect())
    }

    async fn send_dm_message(
        &self,
        dm_id: &str,
        author_user_id: u64,
        content: &str,
    ) -> Result<String> {
        use wabidb::projections::dm_message_recipients::encode_record as encode_recipient;
        use wabidb::projections::dm_messages::{encode_record, DmMessageRecord};
        let now = now_micros();
        let record = DmMessageRecord {
            dm_id: dm_id.to_string(),
            message_id: String::new(),
            author_user_id,
            author_device_id: "primary".into(),
            created_at_micros: now,
            encrypted_body_ref: content.to_string(),
            idempotency_key: None,
            edit_history: vec![],
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                author_user_id,
                "send_dm_message",
                dm_id.to_string(),
                "dm_message_created",
                2,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("dm_msg_{:x}", seq))
    }

    async fn lore_create_repo(
        &self,
        channel_id: i64,
        repo_name: &str,
        lore_server_url: &str,
        created_by: i64,
    ) -> Result<()> {
        use wabidb::projections::lore::{encode_repo_record, LoreRepoRecord};
        let now = now_micros();
        let record = LoreRepoRecord {
            channel_id,
            repo_name: repo_name.to_string(),
            lore_server_url: lore_server_url.to_string(),
            created_by,
            created_at_micros: now,
        };
        let payload = encode_repo_record(&record);
        self.run(
            created_by as u64,
            "lore_create_repo",
            channel_id.to_string(),
            "lore_repo_registered",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_delete_repo(&self, channel_id: i64, deleted_by: i64) -> Result<()> {
        let payload = channel_id.to_le_bytes().to_vec();
        self.run(
            deleted_by as u64,
            "lore_delete_repo",
            channel_id.to_string(),
            "lore_repo_deleted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_get_repo(&self, channel_id: i64) -> Result<Option<LoreRepoRecord>> {
        use wabidb::projections::lore::LoreRepoProjection;
        let state = self.engine.projection_state();
        LoreRepoProjection::get_repo(&state, channel_id)
    }

    async fn list_lore_repos(&self) -> Result<Vec<LoreRepoRecord>> {
        use wabidb::projections::lore::LoreRepoProjection;
        let state = self.engine.projection_state();
        LoreRepoProjection::list_repos(&state)
    }

    async fn lore_set_binding(
        &self,
        binding: &wabidb::projections::lore::LoreBindingRecord,
    ) -> Result<()> {
        use wabidb::projections::lore::encode_binding_record;
        let payload = encode_binding_record(binding);
        self.run(
            binding.updated_by as u64,
            "lore_set_binding",
            binding.channel_id.to_string(),
            "lore_binding_set",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_remove_binding(&self, channel_id: i64, removed_by: i64) -> Result<()> {
        let payload = channel_id.to_le_bytes().to_vec();
        self.run(
            removed_by as u64,
            "lore_remove_binding",
            channel_id.to_string(),
            "lore_binding_removed",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_get_binding(
        &self,
        channel_id: i64,
    ) -> Result<Option<wabidb::projections::lore::LoreBindingRecord>> {
        use wabidb::projections::lore::LoreBindingProjection;
        let state = self.engine.projection_state();
        LoreBindingProjection::get_binding(&state, channel_id)
    }

    async fn list_lore_bindings(
        &self,
    ) -> Result<Vec<wabidb::projections::lore::LoreBindingRecord>> {
        use wabidb::projections::lore::LoreBindingProjection;
        let state = self.engine.projection_state();
        LoreBindingProjection::list_bindings(&state)
    }

    async fn lore_record_promote(
        &self,
        record: &wabidb::projections::lore::LorePromoteRecord,
    ) -> Result<()> {
        use wabidb::projections::lore::encode_promote_record;
        let payload = encode_promote_record(record);
        self.run(
            record.promoted_by as u64,
            "lore_record_promote",
            record.channel_id.to_string(),
            "lore_promoted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_promotes_for_message(
        &self,
        message_id: &str,
    ) -> Result<Vec<wabidb::projections::lore::LorePromoteRecord>> {
        use wabidb::projections::lore::LorePromoteProjection;
        let state = self.engine.projection_state();
        LorePromoteProjection::promotes_for_message(&state, message_id)
    }

    async fn lore_promotes_for_channel(
        &self,
        channel_id: i64,
    ) -> Result<Vec<wabidb::projections::lore::LorePromoteRecord>> {
        use wabidb::projections::lore::LorePromoteProjection;
        let state = self.engine.projection_state();
        LorePromoteProjection::promotes_for_channel(&state, channel_id)
    }

    async fn lore_commit(
        &self,
        channel_id: i64,
        commit_hash: &str,
        repo_name: &str,
        file_path: &str,
        message: &str,
        author_user_id: i64,
    ) -> Result<()> {
        use wabidb::projections::lore::{encode_record, LoreCommitRecord};
        let now = now_micros();
        let record = LoreCommitRecord {
            commit_hash: commit_hash.to_string(),
            channel_id,
            repo_name: repo_name.to_string(),
            file_path: file_path.to_string(),
            message: message.to_string(),
            author_user_id,
            timestamp_micros: now,
        };
        let payload = encode_record(&record);
        self.run(
            author_user_id as u64,
            "lore_commit",
            channel_id.to_string(),
            "lore_commit",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn list_lore_commits(
        &self,
        channel_id: i64,
    ) -> Result<Vec<wabidb::projections::lore::LoreCommitRecord>> {
        use wabidb::projections::lore::LoreCommitProjection;
        let state = self.engine.projection_state();
        LoreCommitProjection::list_commits(&state, channel_id)
    }

    async fn lore_file_change(
        &self,
        channel_id: i64,
        path: &str,
        action: &str,
        etag: Option<&str>,
        revision: &str,
        author_user_id: i64,
    ) -> Result<u64> {
        use wabidb::projections::lore::{encode_change_record, LoreFileChangeRecord};
        let record = LoreFileChangeRecord {
            // Overwritten by the projection with the authoritative commit_seq.
            seq: 0,
            channel_id,
            path: path.to_string(),
            action: action.to_string(),
            etag: etag.map(str::to_string),
            revision: revision.to_string(),
            author_user_id,
            timestamp_micros: now_micros(),
        };
        let payload = encode_change_record(&record);
        let seq = self
            .run(
                author_user_id as u64,
                "lore_file_change",
                channel_id.to_string(),
                "lore_file_change",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(seq)
    }

    async fn list_lore_file_changes(
        &self,
        channel_id: i64,
        since: u64,
    ) -> Result<Vec<wabidb::projections::lore::LoreFileChangeRecord>> {
        use wabidb::projections::lore::LoreFileChangeProjection;
        let state = self.engine.projection_state();
        LoreFileChangeProjection::list_changes(&state, channel_id, since)
    }

    async fn lore_mint_token(
        &self,
        token_hash: &str,
        channel_id: i64,
        user_id: i64,
        scopes: &str,
        created_at_micros: i64,
    ) -> Result<()> {
        use wabidb::projections::lore::{encode_token_record, LoreTokenRecord};
        let record = LoreTokenRecord {
            token_hash: token_hash.to_string(),
            channel_id,
            user_id,
            scopes: scopes.to_string(),
            created_at_micros,
            revoked: false,
        };
        let payload = encode_token_record(&record);
        self.run(
            user_id as u64,
            "lore_mint_token",
            channel_id.to_string(),
            "lore_token_minted",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_revoke_token(&self, token_hash: &str, revoked_by: i64) -> Result<()> {
        let payload = token_hash.as_bytes().to_vec();
        self.run(
            revoked_by as u64,
            "lore_revoke_token",
            "lore-tokens".to_string(),
            "lore_token_revoked",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn lore_get_token(
        &self,
        token_hash: &str,
    ) -> Result<Option<wabidb::projections::lore::LoreTokenRecord>> {
        use wabidb::projections::lore::LoreTokenProjection;
        let state = self.engine.projection_state();
        LoreTokenProjection::get_token(&state, token_hash)
    }

    async fn list_lore_tokens(
        &self,
        channel_id: i64,
    ) -> Result<Vec<wabidb::projections::lore::LoreTokenRecord>> {
        use wabidb::projections::lore::LoreTokenProjection;
        let state = self.engine.projection_state();
        LoreTokenProjection::list_tokens(&state, channel_id)
    }

    // ================================================================
    // Gallery
    // ================================================================

    async fn list_gallery_works(
        &self,
        channel_id: &str,
    ) -> Result<Vec<wabidb::domain::GalleryWork>> {
        use wabidb::projections::gallery;
        let state = self.engine.projection_state();
        let records = gallery::GalleryWorkProjection::list_works(&state, channel_id, false)?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::GalleryWork::from)
            .collect())
    }

    async fn get_gallery_work(
        &self,
        channel_id: &str,
        work_id: &str,
    ) -> Result<Option<wabidb::domain::GalleryWork>> {
        use wabidb::projections::gallery;
        let state = self.engine.projection_state();
        match gallery::GalleryWorkProjection::get_work(&state, channel_id, work_id)? {
            Some(r) => Ok(Some(wabidb::domain::GalleryWork::from(r))),
            None => Ok(None),
        }
    }

    async fn upload_gallery_work(
        &self,
        channel_id: &str,
        title: &str,
        caption: &str,
        attachment_url: &str,
        mime_type: &str,
        category: &str,
        is_wip: bool,
        author_user_id: u64,
    ) -> Result<String> {
        let title = &crate::upload_uses::plain_upload_text(title);
        let caption = &crate::upload_uses::plain_upload_text(caption);
        use wabidb::projections::gallery::{encode_record, GalleryWorkRecord};
        let now = self.now_in(channel_id);
        let record = GalleryWorkRecord {
            work_id: String::new(),
            channel_id: channel_id.to_string(),
            author_user_id,
            title: title.to_string(),
            caption: caption.to_string(),
            attachment_url: attachment_url.to_string(),
            mime_type: mime_type.to_string(),
            category: category.to_string(),
            is_wip,
            created_at_micros: now,
            updated_at_micros: now,
            is_deleted: false,
        };
        let payload = encode_record(&record);
        let seq = self
            .run(
                author_user_id,
                "upload_gallery_work",
                channel_id.to_string(),
                "gallery_work_uploaded",
                6,
                payload,
                true,
                None,
            )
            .await?;
        Ok(format!("work_{:x}", seq))
    }

    async fn edit_gallery_work(
        &self,
        channel_id: &str,
        work_id: &str,
        title: &str,
        caption: &str,
        category: &str,
        is_wip: bool,
        actor_user_id: u64,
    ) -> Result<()> {
        let title = &crate::upload_uses::plain_upload_text(title);
        let caption = &crate::upload_uses::plain_upload_text(caption);
        use wabidb::projections::gallery::{self, encode_record, GalleryWorkRecord};
        let state = self.engine.projection_state();
        let existing = gallery::GalleryWorkProjection::get_work(&state, channel_id, work_id)?;
        let record = match existing {
            Some(r) => GalleryWorkRecord {
                title: title.to_string(),
                caption: caption.to_string(),
                category: category.to_string(),
                is_wip,
                updated_at_micros: now_micros(),
                ..r
            },
            None => {
                let now = now_micros();
                GalleryWorkRecord {
                    work_id: work_id.to_string(),
                    channel_id: channel_id.to_string(),
                    author_user_id: actor_user_id,
                    title: title.to_string(),
                    caption: caption.to_string(),
                    attachment_url: String::new(),
                    mime_type: String::new(),
                    category: category.to_string(),
                    is_wip,
                    created_at_micros: now,
                    updated_at_micros: now,
                    is_deleted: false,
                }
            }
        };
        let payload = encode_record(&record);
        self.run(
            actor_user_id,
            "edit_gallery_work",
            channel_id.to_string(),
            "gallery_work_edited",
            6,
            payload,
            true,
            None,
        )
        .await?;
        Ok(())
    }

    async fn delete_gallery_work(
        &self,
        channel_id: &str,
        work_id: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::gallery::{self, encode_record};
        let state = self.engine.projection_state();
        if let Some(mut record) =
            gallery::GalleryWorkProjection::get_work(&state, channel_id, work_id)?
        {
            record.is_deleted = true;
            record.updated_at_micros = now_micros();
            let payload = encode_record(&record);
            self.run(
                actor_user_id,
                "delete_gallery_work",
                channel_id.to_string(),
                "gallery_work_deleted",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }

    async fn list_gallery_feedback(
        &self,
        channel_id: &str,
        work_id: &str,
    ) -> Result<Vec<wabidb::domain::GalleryFeedback>> {
        use wabidb::projections::gallery;
        let state = self.engine.projection_state();
        let records = gallery::GalleryFeedbackProjection::list_feedback_for_work(
            &state, channel_id, work_id, false,
        )?;
        Ok(records
            .into_iter()
            .map(wabidb::domain::GalleryFeedback::from)
            .collect())
    }

    async fn add_gallery_feedback(
        &self,
        channel_id: &str,
        work_id: &str,
        comment: &str,
        x_percent: f32,
        y_percent: f32,
        author_user_id: u64,
    ) -> Result<String> {
        use wabidb::projections::gallery::{encode_feedback_record, GalleryFeedbackRecord};
        let now = self.now_in(channel_id);
        let record = GalleryFeedbackRecord {
            feedback_id: String::new(),
            work_id: work_id.to_string(),
            channel_id: channel_id.to_string(),
            author_user_id,
            comment: comment.to_string(),
            x_percent,
            y_percent,
            created_at_micros: now,
            is_deleted: false,
        };
        let payload = encode_feedback_record(&record);
        let seq = self
            .run(
                author_user_id,
                "add_gallery_feedback",
                channel_id.to_string(),
                "gallery_feedback_added",
                6,
                payload,
                false,
                None,
            )
            .await?;
        Ok(format!("feedback_{:x}", seq))
    }

    async fn delete_gallery_feedback(
        &self,
        channel_id: &str,
        work_id: &str,
        feedback_id: &str,
        actor_user_id: u64,
    ) -> Result<()> {
        use wabidb::projections::gallery::{self, encode_feedback_record};
        let state = self.engine.projection_state();
        // We need to fetch the feedback record; list_feedback_for_work then filter by feedback_id.
        let all = gallery::GalleryFeedbackProjection::list_feedback_for_work(
            &state, channel_id, work_id, true,
        )?;
        if let Some(mut record) = all.into_iter().find(|r| r.feedback_id == feedback_id) {
            record.is_deleted = true;
            let payload = encode_feedback_record(&record);
            self.run(
                actor_user_id,
                "delete_gallery_feedback",
                channel_id.to_string(),
                "gallery_feedback_deleted",
                6,
                payload,
                true,
                None,
            )
            .await?;
        }
        Ok(())
    }
}

/// A mute or deafen that staff put on somebody in a voice room also holds in the
/// voice rooms under it (its breakout rooms). Nothing extra is stored: these walk
/// the saved parent links and read the ordinary restriction rows.
impl WdbAdapter {
    /// `channel_id`, then the voice rooms above it, nearest first. A folder is
    /// not a voice room and ends the walk. A missing room or a loop above a
    /// voice room is an error, which every caller answers with a refusal.
    pub async fn voice_lineage(&self, channel_id: &str) -> Result<Vec<String>> {
        use wabidb::domain::ChannelKind::Voice;
        let broken = |detail: &str| wabidb::error::WabiError::Corrupt {
            location: "voice rooms".into(),
            detail: detail.into(),
        };
        let mut lineage = vec![channel_id.to_owned()];
        let mut current = self.get_channel(channel_id).await?;
        while let Some(room) = current.filter(|room| room.channel_kind == Voice) {
            let Some(parent_id) = room.parent_id else { break };
            let parent = self.get_channel(&parent_id).await?
                .ok_or_else(|| broken("Voice parent is unavailable"))?;
            if parent.channel_kind != Voice { break; }
            if lineage.contains(&parent_id) { return Err(broken("Cyclic voice parent policy")); }
            if lineage.len() >= 32 { return Err(broken("Voice parent policy exceeds depth limit")); }
            lineage.push(parent_id);
            current = Some(parent);
        }
        Ok(lineage)
    }

    /// The voice rooms under `channel_id`, nearest first, without itself.
    pub async fn voice_descendants(&self, channel_id: &str) -> Result<Vec<String>> {
        let rooms = self.list_channels(None).await?;
        let mut found = vec![channel_id.to_owned()];
        let mut next = 0;
        while let Some(parent) = found.get(next).cloned() {
            next += 1;
            for room in &rooms {
                if room.channel_kind == wabidb::domain::ChannelKind::Voice
                    && room.parent_id.as_deref() == Some(parent.as_str())
                    && !found.contains(&room.channel_id)
                {
                    found.push(room.channel_id.clone());
                }
            }
        }
        found.remove(0);
        Ok(found)
    }

    pub fn is_user_muted_in_lineage(&self, lineage: &[String], user_id: u64) -> Result<bool> {
        Ok(!self.muted_in(lineage, user_id)?.is_empty())
    }

    pub fn is_user_deafened_in_lineage(&self, lineage: &[String], user_id: u64) -> Result<bool> {
        Ok(!self.deafened_in(lineage, user_id)?.is_empty())
    }

    /// The rooms of `lineage` in which a mute of `user_id` is in force. Every
    /// row is read, so a damaged one is an error even beside a good one.
    pub fn muted_in(&self, lineage: &[String], user_id: u64) -> Result<Vec<String>> {
        let (state, now) = (self.engine.projection_state(), now_micros());
        Self::rooms_where(lineage, |room| {
            use wabidb::projections::voice_restrictions::{decode_mute, encode_key, is_muted, MUTES};
            if Self::is_owner_account(state, user_id) {
                let own = state.get(MUTES, &encode_key(room, user_id)).and_then(|bytes| decode_mute(&bytes).ok());
                if own.is_some_and(|row| Self::by_somebody_else(row.muted_by_user_id, user_id)) { return Ok(false); }
            }
            is_muted(state, room, user_id, now)
        })
    }

    pub fn deafened_in(&self, lineage: &[String], user_id: u64) -> Result<Vec<String>> {
        let state = self.engine.projection_state();
        Self::rooms_where(lineage, |room| {
            use wabidb::projections::voice_restrictions::{decode_deafen, encode_key, is_deafened, DEAFENS};
            if Self::is_owner_account(state, user_id) {
                let own = state.get(DEAFENS, &encode_key(room, user_id)).and_then(|bytes| decode_deafen(&bytes).ok());
                if own.is_some_and(|row| Self::by_somebody_else(row.deafened_by_user_id, user_id)) { return Ok(false); }
            }
            is_deafened(state, room, user_id)
        })
    }

    /// The record names another account (0 is an old record without a name).
    fn by_somebody_else(placed_by: u64, user_id: u64) -> bool {
        placed_by != 0 && placed_by != user_id
    }

    /// What somebody else put on the owner before they became the owner holds
    /// nothing. A record without a name, or a damaged one, still counts: the owner
    /// lifts it.
    fn is_owner_account(state: &wabidb::engine::locks::ProjectionState, user_id: u64) -> bool {
        wabidb::projections::owner::OwnerProjection::get_owner(state) == Some(user_id)
    }

    fn rooms_where(lineage: &[String], holds: impl Fn(&str) -> Result<bool>) -> Result<Vec<String>> {
        let mut rooms = Vec::new();
        for room in lineage {
            if holds(room)? { rooms.push(room.clone()); }
        }
        Ok(rooms)
    }

    /// Whether anybody at all is muted or deafened in one of these rooms.
    pub async fn voice_restrictions_live_on(&self, channel_ids: &[String]) -> Result<bool> {
        use wabidb::projections::voice_restrictions::{decode_deafen, decode_mute, DEAFENS, MUTES};
        let (state, now) = (self.engine.projection_state(), now_micros());
        // The key starts with the room's length and id; the person's id follows.
        let on_one_of_them = |key: &[u8]| channel_ids.iter().any(|room| {
            let mut prefix = (room.len() as u64).to_be_bytes().to_vec();
            prefix.extend_from_slice(room.as_bytes());
            key.starts_with(&prefix)
        });
        let mut live = Ok(false);
        for index in [MUTES, DEAFENS] {
            state.for_each(index, |key, bytes| {
                if !matches!(live, Ok(false)) || !on_one_of_them(key) { return; }
                live = if index == MUTES {
                    decode_mute(bytes).map(|row| row.until_micros == i64::MAX || row.until_micros > now)
                } else {
                    decode_deafen(bytes).map(|_| true)
                };
            });
        }
        live
    }
}

impl WdbAdapter {
    /// Parent authority is part of the initial durable channel event. A crash
    /// cannot expose an ungated ordinary room before sidecar policy is copied.
    pub(crate) async fn create_voice_breakout(&self, name: &str, parent: &str, owner_user_id: u64) -> Result<String> {
        self.create_channel_with_parent(name, wabidb::domain::ChannelKind::Voice, owner_user_id, false, Some(parent)).await
    }

    pub(crate) async fn create_channel_with_parent(
        &self,
        name: &str,
        channel_kind: wabidb::domain::ChannelKind,
        owner_user_id: u64,
        force_spoiler: bool,
        parent_id: Option<&str>,
    ) -> Result<String> {
        let mut channel = wabidb::domain::Channel::new("", name, owner_user_id);
        channel.channel_kind = channel_kind;
        channel.force_spoiler = force_spoiler;
        channel.parent_id = parent_id.map(str::to_owned);
        self.create_room(channel).await
    }

    /// Store a new room as it is given, in one event. It gets its number here.
    pub(crate) async fn create_room(&self, mut channel: wabidb::domain::Channel) -> Result<String> {
        use wabidb::projections::room_placement::{
            RoomPlacementInitialization, INIT_EVENT, INIT_STREAM,
        };
        let owner_user_id = channel.owner_user_id;
        // L1: Lore channels always carry asset_storage so repo auto-provision fires.
        if matches!(channel.channel_kind, wabidb::domain::ChannelKind::Lore) {
            channel.asset_storage = true;
        }
        let initial_placement = RoomPlacementInitialization {
            schema_version: 1,
            owner_node_id: self.engine.local_node_id().to_owned(),
            replica_node_ids: vec![],
        };
        let seq = self
            .commit_events(
                owner_user_id,
                "create_channel",
                vec![
                    EventToWrite {
                        stream_id: "channels".into(),
                        event_type: "channel_created".into(),
                        stream_kind: 6,
                        record_kind: RecordKind::Event,
                        plaintext: Self::payload_json(&channel)?,
                    },
                    EventToWrite {
                        stream_id: INIT_STREAM.into(),
                        event_type: INIT_EVENT.into(),
                        stream_kind: 6,
                        record_kind: RecordKind::Event,
                        plaintext: Self::payload_json(&initial_placement)?,
                    },
                ],
                None,
            )
            .await?;
        Ok(format!("ch_{:x}", seq))
    }

    /// Point lookup for the kind string emitted by `get_channels_raw`.
    pub async fn get_channel_kind(&self, channel_id: &str) -> Option<String> {
        let channel = self.get_channel(channel_id).await.ok().flatten()?;
        Some(Self::kind_string(&channel).to_string())
    }

    /// Point lookup: full raw row for ONE channel, same shape as
    /// `get_channels_raw` entries (minus members, which live in the separate
    /// channel_members index — use `list_channel_members`).
    pub async fn get_channel_raw(
        &self,
        channel_id: &str,
    ) -> Result<Option<std::collections::HashMap<String, serde_json::Value>>> {
        match self.get_channel(channel_id).await? {
            Some(c) => Ok(Some(Self::channel_row(&c))),
            None => Ok(None),
        }
    }

    /// Build the raw HashMap row for a channel — same fields get_channels_raw
    /// emits, so the two stay wire-identical.
    fn channel_row(
        c: &wabidb::domain::Channel,
    ) -> std::collections::HashMap<String, serde_json::Value> {
        use wabidb::domain::ChannelKind;
        let mut row = std::collections::HashMap::new();
        row.insert(
            "channel_id".into(),
            serde_json::Value::String(c.channel_id.clone()),
        );
        row.insert("id".into(), serde_json::Value::String(c.channel_id.clone()));
        row.insert("name".into(), serde_json::Value::String(c.name.clone()));
        row.insert("created_at".into(), serde_json::json!(c.created_at_micros));
        let kind = Self::kind_string(c);
        row.insert("channel_type".into(), serde_json::json!(kind));
        row.insert("type".into(), serde_json::json!(kind));
        if let Some(desc) = &c.description {
            row.insert("description".into(), serde_json::json!(desc));
        }
        // Category/sidebar nesting uses parent_id → wire as parentId.
        // Do NOT alias into parent_channel_id (that is threads/breakouts on the FE).
        row.insert("position".into(), serde_json::json!(c.position));
        if let Some(parent) = &c.parent_id {
            row.insert("parent_id".into(), serde_json::json!(parent));
            row.insert("parentId".into(), serde_json::json!(parent));
        }
        row.insert("force_spoiler".into(), serde_json::json!(c.force_spoiler));
        row.insert(
            "asset_storage".into(),
            serde_json::json!(c.asset_storage || matches!(c.channel_kind, ChannelKind::Lore)),
        );
        row
    }

    /// The wire kind string for a channel domain object.
    fn kind_string(c: &wabidb::domain::Channel) -> &'static str {
        use wabidb::domain::ChannelKind;
        match c.channel_kind {
            ChannelKind::Text => {
                if c.asset_storage {
                    "lore"
                } else {
                    "text"
                }
            }
            ChannelKind::Voice => "voice",
            ChannelKind::Dm => "dm",
            ChannelKind::GroupDm => "group",
            ChannelKind::Announcement => "announcement",
            ChannelKind::Whiteboard => "whiteboard",
            ChannelKind::Wiki => "wiki",
            ChannelKind::Forum => "forum",
            ChannelKind::Incident => "incident",
            ChannelKind::Gallery => "gallery",
            ChannelKind::Category => "category",
            ChannelKind::Lore => "lore",
            ChannelKind::Planning => "planning",
            ChannelKind::Reception => "reception",
        }
    }

    /// Dump every message record in the `messages` projection, regardless of
    /// channel id. Used by maintenance diagnostics to detect channel-id
    /// mismatches that hide messages from `list_messages_typed`.
    pub async fn list_all_messages_typed(&self) -> anyhow::Result<Vec<Message>> {
        use wabidb::projections::messages::MessagesProjection;
        use wabidb::projections::query::MessagesFilter;
        let state = self.engine.projection_state();
        let out: Vec<Message> = MessagesProjection
            .query(
                &state,
                &MessagesFilter {
                    include_deleted: true,
                    ..Default::default()
                },
            )?
            .into_iter()
            .map(Message::from)
            .collect();
        Ok(out)
    }
}

#[cfg(test)]
mod breakout_channel_security_tests {
    use super::*;

    #[tokio::test]
    async fn breakout_parent_is_in_initial_commit_and_survives_full_event_replay() {
        let dir = tempfile::tempdir().unwrap();
        let adapter = WdbAdapter::open(dir.path()).await.unwrap();
        let owner = adapter.create_user("breakout-owner", None, "test-hash").await.unwrap();
        let parent = adapter.create_channel("parent", wabidb::domain::ChannelKind::Voice, owner, false).await.unwrap();
        let before = adapter.engine().projection_state().applied_commit_seq();
        let child = adapter.create_voice_breakout("child", &parent, owner).await.unwrap();
        assert_eq!(adapter.engine().projection_state().applied_commit_seq(), before + 1,
            "parent authority must be in the creation commit, not a later patch");
        assert_eq!(adapter.get_channel(&child).await.unwrap().unwrap().parent_id.as_deref(), Some(parent.as_str()));
        drop(adapter);
        wabidb::engine::locks::ProjectionState::remove_saved_projections_for_tests(dir.path());
        // Dropping does not wait for the engine to stop: retry only on
        // `AlreadyRunning`, every 10 ms, up to 5 s.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let reopened = loop {
            match WdbAdapter::open(dir.path()).await {
                Err(error)
                    if std::time::Instant::now() < deadline
                        && matches!(error, wabidb::error::WabiError::AlreadyRunning) =>
                {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await
                }
                other => break other.unwrap(),
            }
        };
        assert_eq!(reopened.get_channel(&child).await.unwrap().unwrap().parent_id.as_deref(), Some(parent.as_str()));
    }
}
pub(crate) mod workspace;
