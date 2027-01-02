//! Application state shared across handlers

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, RwLock};

use crate::adapter::WdbAdapter;
use crate::api::upload::UploadState;
use crate::blacklist::BlacklistManager;
use crate::blobs::BlobRegistry;
use crate::bot_registry::BotRegistry;
use crate::community_roster::CommunityRosterStore;
use crate::config::ServerConfig;
use crate::jobs::JobQueue;
use crate::lore_roles::LoreRoleStore;
use crate::nodes::NodeRegistry;
use crate::upload_registry::UploadRegistry;
use wabidb::engine::wabi_store::WabiStore;

pub(crate) fn ensure_authority_not_fenced(data_dir: &str) -> anyhow::Result<()> {
    // Asked first: such a copy carries the writer fence as well, and this is
    // the reason that matters. It keeps the checkpoint's sign-in key (owner's
    // answer 42), so whatever makes one serve must first write a new key and
    // the sign-out marker (`instance_archive`); the environment's key would
    // keep old sign-ins alive without the marker. Nothing does so today.
    for (name, status) in [
        (
            "live-checkpoint-v1",
            "an inactive live checkpoint that still has its old sign-in key, so old sign-ins would work again. No command turns it into a serving server; restore a backup that was exported from a stopped server instead (docs/deployment/BACKUP_AND_RECOVERY.md) and leave this copy as it is",
        ),
        ("writer-fenced-v1", "writer-fenced"),
        ("activation-pending-v1", "activation-pending"),
    ] {
        let marker = Path::new(data_dir).join("wabidb").join(name);
        match std::fs::symlink_metadata(&marker) {
            Ok(_) => anyhow::bail!(
                "Authority data directory is {status}; refusing to serve from {}",
                marker.display()
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// The messages of Live rooms, as the apps get them, by room. They are kept nowhere else,
/// and only the last thousand of each. What a stored room holds is asked from the database.
pub type SessionMessages = Arc<RwLock<HashMap<String, Vec<serde_json::Value>>>>;

/// Composed (brand-injected) index.html, cached against the read policy value.
/// Phase 1 boot optimization: the server stamps its identity into the
/// SPA shell so first paint is branded with zero extra requests. In-memory
/// Rust state only — no persistence.
#[derive(Clone)]
pub struct ComposedIndexCache {
    pub policy: serde_json::Value,
    /// Whether the cached body carries an injected brand (fast-path key).
    pub has_custom_brand: bool,
    pub body: String,
    /// The page of `/` where the community has an address of its own: the same without a name on it.
    pub opening: Option<String>,
}

const BOTS_UNKNOWN: u8 = 0;
const BOTS_RUNNING: u8 = 1;
const BOTS_PAUSED_BY_OWNER: u8 = 2;
const BOTS_PAUSED_UNREADABLE: u8 = 3;

/// What the owner lets AIs do with each other; see `AppState::ai_talk_policy`.
#[derive(Clone, Copy, Debug)]
pub struct AiTalkPolicy {
    /// AIs may answer each other at all.
    pub on: bool,
    /// AIs of members may call those of the owner, while `on`.
    pub members_call_owners: bool,
    pub limits: crate::bot_conversation::Limits,
}

/// Shared application state
pub struct AppState {
    /// Domain modules this server was started with (`crate::domain_modules`);
    /// none in the stock server.
    pub(crate) domain_modules: Vec<crate::domain_modules::DomainModule>,
    pub config: ServerConfig,
    /// Monotonic server lifetime, including initialization; never starts on the
    /// first health/dashboard request. Runtime-only, not a persisted record.
    pub started_at: std::time::Instant,
    pub network_health: crate::api::network_health::Sampler,
    pub instance_operations: crate::instance_operations::InstanceOperations,
    pub checkpoint_jobs: crate::checkpoint_jobs::CheckpointJobs,
    pub boosters: crate::api::boosters::Boosters,
    /// `forum_extras.json`: labels and awards of forums.
    pub forum_extras: crate::sidecar_store::SidecarStore<crate::forum_extras::Extras>,
    /// WabiDB engine handle. The source of truth for all persistence.
    /// Concrete `WdbAdapter` (not the trait object) — `WabiStore` is not
    /// yet dyn-compatible (its async fns need a Send bound for `dyn Trait`).
    /// Can switch to `Arc<dyn WabiStore>` once the trait gets the fix.
    pub wdb: Arc<WdbAdapter>,
    /// Signed, owner-approved entry point list; an address is never identity.
    pub community_roster: CommunityRosterStore,
    #[allow(dead_code)]
    pub channels: RwLock<ChannelManager>,
    pub session_messages: SessionMessages,
    pub sent_ids: crate::sent_ids::SentIds,
    pub latest_bytes: crate::latest_messages::LatestBytes,
    /// Orders the rules a room's text is stored under (how long it is kept,
    /// whether it must be encrypted, who may read it) against the text itself.
    /// Whoever stores text takes it with `read`, side by side with everybody
    /// else who does; whoever changes a rule, or removes many messages at once,
    /// takes it with `write` and is alone. Taken before a publication gate, and
    /// never twice by one task: a waiting `write` stops every new `read`.
    pub retention_policy_lock: tokio::sync::RwLock<()>,
    /// Per-channel live room TTL in milliseconds. Default: 10 minutes.
    pub live_channel_ttl_ms: Arc<RwLock<HashMap<String, u64>>>,
    /// Per-channel live room message count cap. Default: 1000.
    pub live_channel_cap: Arc<RwLock<HashMap<String, u64>>>,
    pub owner_user_id: Arc<RwLock<Option<i64>>>,
    /// Serialises the fresh-server setup window (create user + claim
    /// ownership) so concurrent first registrations can't interleave:
    /// exactly one account is created before an owner exists.
    pub setup_claim_lock: tokio::sync::Mutex<()>,
    /// Private supervisor capability; never returned to browser clients or persisted.
    pub desktop_bootstrap_token: Option<String>,
    /// Orders payment creation with access-policy/block changes and legacy
    /// imports. Owned guards survive cancelled accepted HTTP writes.
    /// Runtime coordination only; WabiDB remains authoritative.
    pub payment_policy_lock: Arc<tokio::sync::Mutex<()>>,
    /// Token revocation state. A stolen/compromised JWT can be killed
    /// without rotating the signing secret: individual `jti`s, entire
    /// users, or all tokens issued before an `epoch` can be revoked.
    /// Legacy import path; canonical mutations no longer write this sidecar.
    pub revocation_file: PathBuf,
    pub revocations: Arc<RwLock<RevocationStore>>,
    /// One-time recovery codes that let the owner regain access when locked
    /// out (e.g. password changed by an attacker). Maps code-hash -> owner id.
    /// Legacy import path; canonical issuance/consumption no longer write it.
    pub recovery_file: PathBuf,
    pub recovery_codes: Arc<RwLock<HashMap<String, i64>>>,
    /// Upload session state (in-memory, not persisted)
    pub upload_state: UploadState,
    /// Core helper-node registry (authority-owned; not federation)
    pub node_registry: NodeRegistry,
    /// What the helper machines for calls said about themselves
    pub(crate) media_nodes: crate::api::media_node_catalog::MediaNodeCatalog,
    pub(crate) game_rooms: crate::game_rooms::GameRooms,
    /// Job queue for helper-node worker offload
    pub job_queue: JobQueue,
    /// Content-addressed blob registry
    /// Which files that close something were there, and which are missed.
    pub seen_files: Arc<crate::seen_files::SeenFiles>,
    pub blob_registry: BlobRegistry,
    /// Bot account registry (opaque-token lifecycle: create/rotate/disable)
    pub bot_registry: BotRegistry,
    /// What `bots_paused` last answered, so a damaged settings file is logged
    /// once and not once per bot request: one of the `BOTS_*` values. In
    /// memory only; nothing decides anything from it.
    bots_paused_last: std::sync::atomic::AtomicU8,
    pub(crate) bot_requests: crate::auth_extractor::BotRequests,
    /// Where bots may post without a trigger, and the bot audit log.
    pub bot_policy: crate::bot_policy::BotPolicy,
    /// What bots lately said in chat: one answer per message, and the limits
    /// for AIs that answer each other.
    pub bot_conversations: crate::bot_conversation::BotConversations,
    /// AI apps the owner connected to a Project, and who allowed them.
    pub ai_connections: crate::ai_connections::AiConnections,
    /// What members' own computers report, and what their AIs ask of them.
    pub ai_dispatch: crate::ai_dispatch::AiDispatch,
    pub computer_chats: crate::computer_chats::ComputerChats,
    /// Which AI was shown reading which message.
    pub ai_seen: crate::ai_seen::AiSeen,
    /// Who says they are at work in which Project. Never guessed, never stored.
    pub project_presence: crate::project_presence::ProjectPresence,
    pub member_ai_use: crate::member_ai_use::MemberAiUse,
    /// Ownership registry for files under `/uploads/` (ops metadata, not authz)
    pub upload_registry: UploadRegistry,
    pub small_copies: crate::small_copies::SmallCopies,
    pub live_encrypted_files: crate::upload_uses::LiveEncryptedFiles,
    pub live_sent: crate::message_repeats::LiveSent,
    pub message_turns: crate::message_repeats::MessageTurns,
    pub upload_links: crate::upload_links::UploadLinkSettings,
    pub pending_closings: Arc<crate::upload_uses::PendingClosings>,
    /// Media room routing registry (voice/video assignment to helper nodes)
    pub media_registry: crate::media::MediaRoomRegistry,
    /// Current Socket.IO handle for HTTP handlers that need to broadcast.
    pub sio: std::sync::RwLock<Option<socketioxide::SocketIo>>,
    /// Shared socket.io presence map (socket_id → ConnectedUser). Populated
    /// by `create_socket_layer` at startup; lets HTTP handlers (admin
    /// metrics) read online-socket counts without going through SioState.
    pub connected_users: crate::socketio::ConnectedUsers,
    /// The Socket.IO layer's live group-call sessions, installed with the
    /// layer. A channel ban runs from HTTP and automatic paths that hold only
    /// AppState, and must still take the banned account out of a call in
    /// progress. Type-erased: the socket module's own types stay inside it.
    pub group_call_sessions: std::sync::RwLock<Option<Arc<dyn std::any::Any + Send + Sync>>>,
    /// The Socket.IO layer's live voice rosters, installed with the layer the
    /// same way: a channel ban or a raised role gate must take the account's
    /// roster slots, which carry signaling and recording consent, with it.
    pub voice_channels: std::sync::RwLock<Option<Arc<dyn std::any::Any + Send + Sync>>>,
    /// The Socket.IO layer's own state, held weakly and installed the same way:
    /// an HTTP handler that must tell people how somebody looks now builds the
    /// same view a live event would. See `crate::socketio::live_state`.
    pub socket_state: std::sync::RwLock<Option<Arc<dyn std::any::Any + Send + Sync>>>,
    /// Blacklist manager for bans
    pub blacklist: RwLock<Option<Arc<BlacklistManager>>>,
    /// One serialized Server Center policy/case store shared by HTTP and live sends.
    pub(crate) server_center: Arc<RwLock<crate::api::server_center::ServerCenterStore>>,
    /// Runtime add-on switches (in-app; see addon_switches.rs). Env vars win.
    pub addon_switches: RwLock<crate::addon_switches::AddonSwitches>,
    /// Lore addon service for version-controlled binary storage
    #[cfg(feature = "wabi-lore")]
    pub lore_service: RwLock<Option<Arc<crate::lore::LoreService>>>,
    /// Where projects are backed up to, and how that went.
    #[cfg(feature = "wabi-lore")]
    pub lore_backups: crate::api::lore_backup::LoreBackups,
    /// Orders private-membership transitions against socket admission, snapshots
    /// and persisted call consent. Always acquire BEFORE call/voice/group locks.
    /// Socket dispatch owns read guards; group lifecycle commands own writers.
    /// Helpers called inside either boundary must not acquire it recursively.
    pub membership_gate: Arc<RwLock<()>>,
    /// Who deleted which DM.
    pub conversation_hidden: Arc<crate::conversation_hidden::ConversationHidden>,
    /// The community set-up that is being built, and the ones that are done.
    pub community_setups: crate::community_setup::CommunitySetups,
    /// DMs and groups that let bots change notes, whiteboards and albums.
    pub conversation_bots: crate::api::conversation_bots::ConversationBots,
    /// Which member pays for which bot (`crate::bot_sponsor`). Read from memory.
    pub bot_sponsors: crate::bot_sponsor::BotSponsors,
    /// Blocked addresses the owner uses (`crate::address_block`). Memory only.
    pub owner_addresses: crate::address_block::OwnerAddresses,
    /// What ends and what is told when the server gets another owner.
    pub owner_handover: Arc<crate::owner_handover::OwnerHandover>,
    /// Whose AI each AI account is (`bot_requests.json`).
    pub member_ais: crate::member_ai::MemberAis,
    /// Forum, wiki and card writes of AI accounts in the last minute.
    pub bot_write_budget: crate::bot_surface_limits::WriteBudget,
    /// What each account wrote in wikis and forums in the last hour.
    pub writing_budget: crate::writing_limits::WritingBudget,
    pub document_budget: crate::writing_limits::WritingBudget,
    pub whole_document_budget: crate::writing_limits::WritingBudget,
    pub taking_back_budget: crate::writing_limits::WritingBudget,
    pub settings_budget: crate::writing_limits::WritingBudget,
    pub signal_budget: crate::writing_limits::WritingBudget,
    pub message_budget: crate::writing_limits::WritingBudget,
    pub key_budget: crate::writing_limits::WritingBudget,
    pub unsent_answers: crate::unsent_answers::UnsentAnswers,
    pub live_accounts: crate::live_accounts::LiveAccounts,
    /// Who may send a person direct file offers.
    pub file_offers: crate::api::file_offers::FileOffers,
    /// Serializes every change of a channel's parent from its loop check to
    /// its write, so two opposing moves cannot each pass against the tree the
    /// other has not written yet. Taken after membership_gate.
    pub channel_tree_lock: Mutex<()>,
    /// Bounded channel locks serialize receive admission, board policy/version
    /// writes, publication and completed eviction. See channel_access.
    pub channel_publication_gates: [tokio::sync::RwLock<()>; 64],
    /// Where a room's messages wait for each other before one of them goes on to
    /// the gate above. Only `channel_access::message_turn` takes these.
    pub(crate) channel_message_gates: [Mutex<Option<crate::channel_access::Before>>; 64],
    /// Serialize each call's authorize/read/write/push boundary.
    pub call_session_locks: crate::call_access::SessionLocks,
    /// Channel that internal call-session handlers push (session_id, WsMessage) to.
    /// WebSocket connections subscribe and filter by their own session set.
    pub call_session_push: broadcast::Sender<(String, Arc<crate::websocket::WsMessage>)>,
    /// Per-server ephemeral Steam link handoffs and bounded request budgets.
    /// No raw library cache or live activity history. See api/steam.rs.
    pub steam_cache: Arc<Mutex<crate::api::steam::SteamCache>>,
    /// Shared HTTP client for Steam upstream fetches — one connection pool
    /// instead of a fresh client (TLS handshake) per cache miss.
    pub steam_http: crate::api::steam::SharedHttpClient,
    /// Game search and the pictures of games. See api/game_art.rs.
    pub game_art: Arc<crate::api::game_art::GameArt>,
    /// Guest creation rate limiter (IP → count). WS-5b.
    pub guest_rate_limiter: Arc<RwLock<HashMap<String, (u32, i64)>>>,
    /// Slows down password guessing. Memory only; see login_guard.rs.
    pub login_guard: Arc<crate::login_guard::LoginGuard>,
    /// Whether guest access was last seen open or closed, and whether this
    /// process already signed the guests out for the current closing. In
    /// memory only; see guest_departure.rs.
    pub guest_departure_clock: Arc<tokio::sync::Mutex<crate::guest_departure::DepartureClock>>,
    /// Held while one setting that may close guest access is saved.
    pub guest_closing_turn: Arc<tokio::sync::Mutex<()>>,
    pub registration_rate_limiter: Arc<RwLock<HashMap<String, (u32, i64)>>>,
    /// Web Push subscriptions, VAPID keys and per-account delivery preferences
    /// (`<data_dir>/web_push.json`). See api/push.rs.
    pub push_store: crate::push_store::WebPushStore,
    /// Tailcat private-access transport (unconditionally compiled, runtime-
    /// gated — disabled = no subprocess, zero footprint). See
    /// core/addons/tailcat/backend and docs/plans/2026-09-01-tailcat-private-access.md.
    pub tailcat: Arc<wabi_tailcat::TailcatManager>,
    /// The invitations that open private access for somebody without an account.
    pub(crate) invite_door: Arc<crate::invite_door::InviteDoor>,
    pub(crate) invite_notes: Arc<crate::invite_notes::InviteNotes>,
    pub(crate) guest_places: Arc<crate::guest_places::GuestPlaces>,
    /// Parsed profile_media per user (t_55544bc2). The init payload builds a
    /// UserView for every registered user on every socket connect; each used
    /// to serde_json-parse that user's whole layout_json. Cache maps
    /// user_id → (raw layout string, parsed profile_media); invalidated when
    /// the stored layout string changes.
    pub profile_media_cache:
        Arc<RwLock<HashMap<u64, (String, Option<serde_json::Map<String, serde_json::Value>>)>>>,
    /// User-defined Lore role tiers (capability bundles in
    /// `<data_dir>/lore_roles.json` + configurable default policy).
    pub lore_roles: Arc<LoreRoleStore>,
    /// Composed (brand-injected) index.html. Keyed by admin_policies.json
    /// mtime — admin rebrands are picked up on the next request without
    /// explicit invalidation.
    pub composed_index: tokio::sync::RwLock<Option<ComposedIndexCache>>,
    /// `/test` where the community's page has an address of its own. See `community_path`.
    pub community_path: Option<String>,
    /// The last renewal of each sign-in, for an answer that got lost. Runtime-only.
    pub(crate) renewals: crate::lost_renewals::LostRenewals,
    /// Port of the loopback-only operator door (owner's answer 44), set once
    /// by startup when that listener is bound. Runtime-only: never a
    /// ServerConfig field and never persisted.
    pub operator_port: std::sync::OnceLock<u16>,
    /// That this server goes down for an update soon. Runtime-only.
    pub downtime: crate::downtime::Downtime,
}

/// Channel manager for broadcast channels
pub struct ChannelManager {
    /// Map of channel ID to broadcast sender
    #[allow(dead_code)]
    pub channel_broadcasts:
        std::collections::HashMap<i64, tokio::sync::broadcast::Sender<ChannelEvent>>,
}

/// Channel event for broadcasting
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub enum ChannelEvent {
    Message {
        channel_id: i64,
        message_id: i64,
        content: String,
    },
    Typing {
        channel_id: i64,
        user_id: i64,
        is_typing: bool,
    },
    UserJoined {
        channel_id: i64,
        user_id: i64,
    },
    UserLeft {
        channel_id: i64,
        user_id: i64,
    },
}

/// Persisted token-revocation state.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RevocationStore {
    /// Tokens with `iat` earlier than this epoch (unix seconds) are rejected.
    /// Bumping it effectively revokes every outstanding token at once.
    pub epoch: u64,
    /// Individually revoked token IDs (`jti`) → the revoked token's `exp`
    /// (unix seconds). REST and new socket handshakes reject expired tokens;
    /// entries are pruned after exp+1h to bound file growth. Established sockets
    /// may outlive exp, so individual-jti revocation is only retained for that
    /// window. User/global revocation floors remain effective afterward.
    /// Legacy format was a bare `HashSet<String>`; deserialized via a
    /// backward-compat shim in `load_revocations`.
    #[serde(default)]
    pub jtis: HashMap<String, u64>,
    /// Entire revoked user IDs (all their tokens rejected).
    pub users: HashSet<i64>,
    /// Per-user "tokens issued before this unix-second are revoked" watermark.
    /// Set on a self-service password change to force re-auth on stale
    /// sessions on other devices. Tokens minted after the watermark (fresh
    /// logins) stay valid; the token that performed the change is kept alive
    /// via `user_jti_exemptions`. Serialized with `#[serde(default)]` so
    /// pre-existing revocation files without the field load unchanged.
    #[serde(default)]
    pub user_iat_revoked: HashMap<i64, u64>,
    /// jtis kept alive past their user's `user_iat_revoked` watermark (the
    /// session that performed the change). Replaced wholesale on every
    /// subsequent change, so it holds at most one jti per user and cannot
    /// grow without bound. Serialized with `#[serde(default)]`.
    #[serde(default)]
    pub user_jti_exemptions: HashMap<i64, HashSet<String>>,
}

impl RevocationStore {
    /// Capture the revocation cut associated with an authentication proof.
    pub(crate) fn account_watermark(&self, user_id: i64) -> (u64, u64) {
        (
            self.epoch,
            self.user_iat_revoked.get(&user_id).copied().unwrap_or(0),
        )
    }

    /// Whether every sign-in this account had was ended by somebody since it was made.
    pub(crate) fn ended_everywhere_since(&self, user_id: i64, made: i64) -> bool {
        let (epoch, floor) = self.account_watermark(user_id);
        self.users.contains(&user_id) || floor > 0 || epoch > made.max(0) as u64
    }

    pub(crate) fn next_user_floor(&self, user_id: i64, now: i64) -> u64 {
        let (epoch, floor) = self.account_watermark(user_id);
        (now.max(0) as u64)
            .saturating_add(1)
            .max(epoch.saturating_add(1))
            .max(floor.saturating_add(1))
    }

    /// The sign-in a token id belongs to: the part before the `.` of an id
    /// minted as `<sign-in>.<token>`. Only an id with exactly one `.`, both
    /// parts non-empty and a first part of 1-64 characters of `[0-9a-f-]`
    /// names a sign-in. Older ids (bare UUIDs), `lore-token:` ids and bot
    /// fingerprints return `None` and are judged exactly as before.
    pub(crate) fn sign_in_of(jti: &str) -> Option<&str> {
        let (sign_in, rest) = jti.split_once('.')?;
        if sign_in.is_empty()
            || sign_in.len() > 64
            || rest.is_empty()
            || rest.contains('.')
            || !sign_in.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
        {
            return None;
        }
        Some(sign_in)
    }

    /// The revoked-token entry that ends every token of one sign-in.
    pub(crate) fn sign_in_revocation_key(sign_in: &str) -> String {
        format!("signin:{sign_in}")
    }

    /// Whether the sign-in this token id belongs to has been ended.
    pub(crate) fn sign_in_ended(&self, jti: &str) -> bool {
        Self::sign_in_of(jti)
            .is_some_and(|sign_in| self.jtis.contains_key(&Self::sign_in_revocation_key(sign_in)))
    }

    /// Whether a token's sign-in time was raised to a sign-out this store does
    /// not know. A token made while a sign-out time lies ahead of the clock
    /// carries that time as its `iat`; its `exp` still tells when it was really
    /// made. Such a sign-out is part of this store, unless an older backup took
    /// the store's place since: then the token comes from before the restore,
    /// however late its `iat` looks. No clock is asked. Cutoffs only go up, so a
    /// token let in once never fails this later.
    pub(crate) fn from_before_a_restore(&self, sub: i64, iat: i64, exp: i64, lifetime: i64) -> bool {
        let (epoch, floor) = self.account_watermark(sub);
        iat > exp.saturating_sub(lifetime) && u64::try_from(iat).is_ok_and(|iat| iat > epoch.max(floor))
    }

    /// Pure revocation decision used by `AppState::is_token_revoked`.
    /// `sub` is the user id, `iat` the token's issued-at timestamp.
    pub fn is_revoked(&self, jti: &str, sub: i64, iat: i64) -> bool {
        // Global epoch revokes everything issued before it.
        if self.epoch != 0 && (iat as u64) < self.epoch {
            return true;
        }
        // Whole-user revocation (admin/operator/recovery) wins over any jti.
        if self.users.contains(&sub) {
            return true;
        }
        // An ended sign-in refuses every token it issued; the password-change
        // exemption below does not keep such a token alive.
        if self.sign_in_ended(jti) {
            return true;
        }
        // Per-user watermark from a password change: pre-watermark tokens are
        // rejected unless their jti is the exempted current session.
        if let Some(watermark) = self.user_iat_revoked.get(&sub) {
            if (iat as u64) < *watermark {
                let exempt = self
                    .user_jti_exemptions
                    .get(&sub)
                    .map(|set| set.contains(jti))
                    .unwrap_or(false);
                if !exempt {
                    return true;
                }
            }
        }
        // Explicitly revoked jti.
        if !jti.is_empty() && self.jtis.contains_key(jti) {
            return true;
        }
        false
    }

    /// Whether a push registration made by session (`jti`, `iat`) of
    /// `user_id` has been signed out, so the device must stop getting push.
    /// Applies the global epoch, whole-user and per-user floor (with the
    /// exempted session) arms of `is_revoked`. The explicit-jti arm is left
    /// out because its entries are pruned after expiry; the owner revoking
    /// a token from before sign-ins had an id removes only the devices that
    /// exact token registered. An ended
    /// sign-in (owner's fifth reply, answer 8) does count: its devices are
    /// also deleted at sign-out, so the pruning of that entry later does
    /// not bring them back.
    /// A legacy record (empty `jti`) carries no session: it is cut off when
    /// it was registered before the latest global or account cutoff.
    pub fn push_session_cut_off(&self, user_id: i64, jti: &str, iat: i64, updated_at_ms: i64) -> bool {
        if self.users.contains(&user_id) || self.sign_in_ended(jti) {
            return true;
        }
        if jti.is_empty() {
            let (epoch, floor) = self.account_watermark(user_id);
            let registered = (updated_at_ms.max(0) / 1000) as u64;
            return registered < epoch.max(floor);
        }
        if iat < 0 {
            return true;
        }
        let iat = iat as u64;
        if self.epoch != 0 && iat < self.epoch {
            return true;
        }
        if let Some(watermark) = self.user_iat_revoked.get(&user_id) {
            if iat < *watermark
                && !self
                    .user_jti_exemptions
                    .get(&user_id)
                    .is_some_and(|set| set.contains(jti))
            {
                return true;
            }
        }
        false
    }

    /// Drop individual-jti revocations after exp+1h to bound on-disk growth.
    /// REST/new handshakes reject expired JWTs independently. Established
    /// sockets can outlive that window: use account/global floors when their
    /// access must remain revoked beyond it. Do not mistake this retention
    /// limit for a universal guarantee that expired tokens have no live socket.
    pub fn prune_expired_jtis(&mut self, now_unix: u64) {
        // Grace window of one hour: never race the clock edge between the
        // token's own exp validation (which has leeway) and this prune.
        let cutoff = now_unix.saturating_sub(3600);
        self.jtis.retain(|_, exp| *exp > cutoff);
    }
}

/// What an admin may do to a different admin while the owner's
/// `staff_peer_actions` switch is on (see `AppState::outranks_or_peer`).
/// Each variant is one line of the help text the owner reads next to the
/// switch; a variant is added only together with an owner-approved change to
/// that help text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PeerAction {
    /// Take away another admin's admin role (Moderator or Member only).
    DemoteAdmin,
    /// Mute, deafen, kick or move another admin in community voice.
    VoiceModeration,
    /// Delete or pin another admin's community content.
    CommunityContent,
    /// Time out or channel-ban another admin in a community channel from a
    /// report, or end either. Not what the owner placed, nor what has no
    /// record of who placed it.
    ChannelRestriction,
    /// Take another admin's own AI out of a community room both can open.
    RemoveAiFromRoom,
}

/// How word filters (safety rules) treat an admin's own message: the owner's
/// `safety_rules_for_admins` setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SafetyAdminMode {
    /// As they skip the owner. This holds while nothing is saved.
    Skip,
    /// A matching message is refused; no admin is timed out or banned.
    Block,
    /// Every rule, as for a member.
    Full,
}

impl AppState {
    /// Socket.IO is installed synchronously while the router is constructed.
    /// A Tokio try_write could lose this handle forever if a startup reader
    /// happened to hold the lock at that instant.
    ///
    /// Tasks that already run use the handle at once, so "/" has to exist first.
    pub fn set_socket_io(&self, io: socketioxide::SocketIo) {
        debug_assert!(io.of("/").is_some(), "the Socket.IO handle was published before its namespace");
        *self.sio.write().expect("Socket.IO handle lock poisoned") = Some(io);
    }

    /// Clone the handle before any async broadcast so the lock is never held
    /// across an await point.
    pub fn socket_io(&self) -> Option<socketioxide::SocketIo> {
        self.sio
            .read()
            .expect("Socket.IO handle lock poisoned")
            .clone()
    }

    /// Build the application state. Opens the WabiDB engine at
    /// `<data_dir>/wabidb/`. WDB is fully decommissioned — no WDB
    /// initialization, no compat shim.
    pub async fn new(config: ServerConfig) -> anyhow::Result<Self> {
        Self::new_with_desktop_bootstrap(config, None).await
    }

    pub async fn new_with_desktop_bootstrap(
        config: ServerConfig,
        desktop_bootstrap_token: Option<String>,
    ) -> anyhow::Result<Self> {
        Self::open(config, desktop_bootstrap_token, Vec::new()).await
    }

    /// [`Self::new`] with domain modules: business records and routes
    /// supplied by crates outside this server (`crate::domain_modules`).
    pub async fn new_with_modules(
        config: ServerConfig,
        modules: Vec<crate::domain_modules::DomainModule>,
    ) -> anyhow::Result<Self> {
        Self::open(config, None, modules).await
    }

    /// What `startup` uses: the desktop bootstrap token and the host's
    /// domain modules together.
    pub async fn new_for_host(
        config: ServerConfig,
        desktop_bootstrap_token: Option<String>,
        modules: Vec<crate::domain_modules::DomainModule>,
    ) -> anyhow::Result<Self> {
        Self::open(config, desktop_bootstrap_token, modules).await
    }

    async fn open(
        config: ServerConfig,
        desktop_bootstrap_token: Option<String>,
        domain_modules: Vec<crate::domain_modules::DomainModule>,
    ) -> anyhow::Result<Self> {
        let engine_modules: Vec<wabidb::domain_modules::DomainModule> =
            domain_modules.iter().map(|module| module.engine.clone()).collect();
        anyhow::ensure!(
            crate::config::valid_node_id(&config.node_id),
            "invalid Authority node ID"
        );
        // A retired Authority must not load writable sidecars or bind HTTP /
        // Socket.IO after its WabiDB writer has been durably fenced. The
        // engine alone rejects canonical commits; other state still lives in
        // file-backed stores, so refusing the whole server is the safe default.
        ensure_authority_not_fenced(&config.data_dir)?;
        if let Some(token) = &desktop_bootstrap_token {
            anyhow::ensure!(
                token.len() >= 32,
                "Desktop bootstrap capability must have at least 32 characters"
            );
        }
        // A damaged file that stops the start is named, with what it is for and
        // what the operator can do.
        let cannot_read = |name: &'static str| {
            let path = Path::new(&config.data_dir).join(name);
            move |error: anyhow::Error| crate::small_files::stops_the_start(name, &path, error)
        };
        // First of all: what is missing must not look like a new server.
        let seen_files = crate::seen_files::SeenFiles::open(Path::new(&config.data_dir), Path::new(&config.blacklist_file));
        let blacklist = BlacklistManager::new(config.blacklist_file.clone());
        let ban_list_was_there = Path::new(&config.blacklist_file).exists();
        blacklist.load_from_file().await
            .map_err(|error| crate::small_files::stops_the_start("blacklist.txt", Path::new(&config.blacklist_file), error))?;
        // One manager, shared with the private-access check below.
        let blacklist = Arc::new(blacklist);
        crate::api::server_center::validate_sidecar(&config.data_dir).map_err(cannot_read("server_center.json"))?;
        let server_center = Arc::new(RwLock::new(crate::api::server_center::ServerCenterStore::load(
            PathBuf::from(&config.data_dir).join("server_center.json"),
        )));
        let started_at = std::time::Instant::now();
        let instance_operations = crate::instance_operations::InstanceOperations::default();
        let boosters = crate::api::boosters::Boosters::open(&config.data_dir);
        let forum_extras = crate::sidecar_store::SidecarStore::open(&config.data_dir, crate::forum_extras::FILE);
        let push_store = crate::push_store::WebPushStore::new_persistent(&config.data_dir);
        let owner_user_id = Arc::new(RwLock::new(None));
        blacklist.follow_owner(owner_user_id.clone());
        let addon_switches =
            RwLock::new(crate::addon_switches::AddonSwitches::load(&config.data_dir));
        let node_registry = NodeRegistry::new_persistent(
            config.node_id.clone(),
            PathBuf::from(&config.data_dir).join("node_registry.json"),
        ).map_err(|error| cannot_read("node_registry.json")(error.into()))?;
        let media_nodes = crate::api::media_node_catalog::MediaNodeCatalog::open(&config.data_dir);
        let job_queue =
            JobQueue::new_persistent(PathBuf::from(&config.data_dir).join("job_queue.json"));
        let blob_registry = BlobRegistry::new_persistent(PathBuf::from(&config.data_dir));
        let bot_registry = BotRegistry::new_persistent_with_operations(
            PathBuf::from(&config.data_dir), instance_operations.clone(),
        ).map_err(cannot_read("bots.json"))?;
        let community_setups = crate::community_setup::CommunitySetups::open(&config.data_dir);
        let conversation_bots = crate::api::conversation_bots::ConversationBots::open(&config.data_dir);
        let bot_sponsors = crate::bot_sponsor::BotSponsors::open(&config.data_dir);
        #[cfg(feature = "wabi-lore")]
        let lore_backups = crate::api::lore_backup::LoreBackups::open(&config.data_dir);
        let member_ais = crate::member_ai::MemberAis::open(&config.data_dir);
        let invite_door = Arc::new(crate::invite_door::InviteDoor::open(&config.data_dir));
        let file_offers = crate::api::file_offers::FileOffers::open(&config.data_dir);
        let bot_policy = crate::bot_policy::BotPolicy::load(PathBuf::from(&config.data_dir));
        let ai_connections = crate::ai_connections::AiConnections::load(
            std::path::Path::new(&config.data_dir), instance_operations.clone(),
        ).map_err(cannot_read("ai_connections.json"))?;
        let upload_links = crate::upload_links::UploadLinkSettings::open(&config.data_dir, Some(seen_files.clone()));
        let pending_closings = Arc::new(crate::upload_uses::PendingClosings::open(&config.data_dir));
        let upload_registry = UploadRegistry::new_for_authority(
            PathBuf::from(&config.data_dir),
            PathBuf::from(&config.uploads_dir),
        ).map_err(|error| cannot_read("upload_registry.json")(error.into()))?;
        let media_registry =
            crate::media::MediaRoomRegistry::new_persistent(PathBuf::from(&config.data_dir));

        // Open the WabiDB engine. This is the new source of truth.
        let wdb_data_dir = PathBuf::from(&config.data_dir).join("wabidb");
        let data_dir = Path::new(&config.data_dir);
        crate::bootstrap_guard::check_beside(&wdb_data_dir, || crate::named_accounts::beside_the_database(data_dir).len())?;
        wabidb::storage::fsync::create_dir_durable(
            data_dir,
            &wdb_data_dir,
        )
        .await?;

        // Accounts that only these files still know keep their numbers.
        let named_accounts = crate::named_accounts::all(data_dir, Path::new(&config.blacklist_file));

        // Read before the engine opens and writes to this data itself.
        let mut newest_change = crate::auth_revocations::newest_change_before_sign_out(&config.data_dir);

        let mut wdb_config = WdbAdapter::resolved_config(&wdb_data_dir)?;
        wdb_config.numbers_in_use = named_accounts.into_iter().collect();
        // Nobody gets an answer until it is done. The log has it too, but on the
        // screen of the server (`docker logs`) is only what is printed.
        use wabidb::inspect::ComesFirst;
        let comes_first = wabidb::inspect::comes_first(&wdb_data_dir);
        // Better now than afterwards: the version before does not start on what is there then.
        crate::moved_files::look(&config.data_dir, &wdb_data_dir.join("wabi.sqlite3"))?;
        if let Some(what) = comes_first {
            crate::api::retention_policy::look_at_old_file(&config.data_dir)?;
            eprintln!(
                "Wabi: {} now, once. The server answers when that is done; please do not stop it.",
                match what {
                    ComesFirst::TheMove => "the data of this server was written by an older version. It moves into one database",
                    ComesFirst::NewMessages => "the messages of this server get a new form in the database",
                }
            );
        }
        let wdb: Arc<WdbAdapter> = Arc::new(
            WdbAdapter::open_with_modules(wdb_config, config.node_id.clone(), engine_modules)
                .await?,
        );
        match comes_first {
            // When something may be missing, the job that deletes them says so at every start.
            Some(ComesFirst::TheMove) => eprintln!(
                "Wabi: the data has moved. It is in wabidb/wabi.sqlite3 now. The older files are in \
                 wabidb/before-sqlite; a note there says for how long."
            ),
            Some(ComesFirst::NewMessages) => eprintln!("Wabi: the messages have their new form."),
            None => {}
        }
        // Changes were lost in the move, and one of them can have been a new password or a
        // stolen device. So everybody signs in again, as after a restore (further down).
        if wdb.engine().must_sign_everybody_out()? {
            crate::instance_archive::write_sign_out_marker(data_dir)?;
            wdb.engine().sign_out_is_noted().await?;
            // There was no marker yet when it was read. The clock of this computer can be behind.
            newest_change = wdb.engine().latest_change_time()?.and_then(crate::instance_archive::plausible_secs);
        }
        let conversation_hidden = Arc::new(crate::conversation_hidden::ConversationHidden::new(wdb.clone()));
        // Also cover a marker created while the engine was opening.
        anyhow::ensure!(
            !wdb.engine().local_writer_fenced().await,
            "Authority data directory became writer-fenced during startup"
        );
        ensure_authority_not_fenced(&config.data_dir)?;
        // Not earlier: only now is this data directory certainly ours.
        blob_registry.forget_unfinished().await;
        // Before anybody writes: otherwise the first message of a Live room is stored.
        crate::api::retention_policy::take_over(&wdb, &config.data_dir, &seen_files).await?;
        crate::moved_files::take_over(&wdb, &config.data_dir, &seen_files).await?;
        upload_registry.reconcile_revocations(wdb.engine()).await?;
        let looked_for = upload_registry
            .reconcile_published_assets(Path::new(&config.uploads_dir), wdb.engine(), crate::upload_registry::accepted_losses())
            .await;
        if let Err(error) = looked_for {
            if let Some(most) = error.get_ref().and_then(|why| why.downcast_ref::<crate::upload_registry::MostAreLost>()) {
                anyhow::bail!(most.refuses_to_start(desktop_bootstrap_token.is_some()));
            }
            return Err(error.into());
        }
        let small_copies = crate::small_copies::SmallCopies::open(Path::new(&config.uploads_dir));
        small_copies
            .forget_erased(Path::new(&config.uploads_dir), |name| {
                upload_registry.is_closed_for_good(name, wdb.engine()).unwrap_or(false)
            })
            .await;
        let community_roster = CommunityRosterStore::open_canonical(
            &config.data_dir,
            wdb.engine().bootstrap_key(),
            wdb.engine(),
        )
        .await?;

        // Load the authoritative owner from the WDB store (migrating the
        // legacy JSON file if needed). Must happen after the engine opens.
        let owner_val = Self::load_owner(wdb.as_ref(), &config.data_dir).await?;
        *owner_user_id.write().await = owner_val;

        // Nobody can have been banned from a server without accounts, so an
        // empty file made beforehand (for a container, say) means nothing there.
        let has_accounts = wdb.list_users().await.map_or(true, |users| !users.is_empty());
        if blacklist.is_unknown() && !has_accounts {
            blacklist.nobody_was_banned_yet().await;
        }
        blacklist.hold(seen_files.is_waiting() && has_accounts);
        if seen_files.wait_is_over && !seen_files.is_waiting() { blacklist.note_opening(); }
        if !ban_list_was_there && has_accounts {
            tracing::warn!(file = %config.blacklist_file, "there was no list of banned people, although this server has accounts; a new, empty one was made. If somebody was banned, put the file back from a backup and restart the server");
        }

        // Load persisted token-revocation state.
        let revocation_file = Self::revocation_file_path(&config.data_dir);
        let mut revocation_store = crate::auth_revocations::open(&config.data_dir, wdb.engine()).await?;
        // Owner's answer 42: sign everyone out after a restore, before serving.
        crate::auth_revocations::apply_restore_sign_out(&config.data_dir, wdb.engine(), &mut revocation_store, newest_change).await?;
        let revocations = Arc::new(RwLock::new(revocation_store));

        // Load persisted recovery codes.
        let recovery_file = Self::recovery_file_path(&config.data_dir);
        let recovery_codes = Arc::new(RwLock::new(crate::recovery_codes::open(&config.data_dir, wdb.engine()).await?));

        let tailcat = wabi_tailcat::TailcatManager::new(
            config.port,
            std::path::Path::new(config.data_dir.as_str()),
        );
        let owner_handover = Arc::new(crate::owner_handover::OwnerHandover::open(&config.data_dir, invite_door.clone(), node_registry.clone(), bot_registry.clone(), tailcat.clone()));
        // Owner's answer 13: only registered members' device keys reach the
        // private-access listener, including keys registered before the rule.
        // Owner's answer P1 (a): a member banned from the server or switched
        // off is left off too, except the owner. Only server bans count, not
        // channel bans, timeouts or IP lines. The check takes no AppState
        // lock: only the WabiDB adapter, the bot registry, the blacklist's own
        // lock and the owner id.
        {
            let wdb = wdb.clone();
            let bots = bot_registry.clone();
            let owner = owner_user_id.clone();
            let bans = blacklist.clone();
            tailcat.set_key_owner_check(Arc::new(move |user_id| {
                let wdb = wdb.clone();
                let bots = bots.clone();
                let owner = owner.clone();
                let bans = bans.clone();
                Box::pin(async move {
                    use crate::api::tailcat::{private_access_standing, private_access_verdict};
                    let standing = private_access_standing(&wdb, &bots, user_id).await;
                    let is_owner = *owner.read().await == Some(user_id);
                    let banned = bans.is_user_banned(user_id).await.is_some();
                    private_access_verdict(standing, is_owner, banned)
                })
            }));
            let owner = owner_user_id.clone();
            tailcat.set_server_owner_check(Arc::new(move |user_id| {
                let owner = owner.clone();
                Box::pin(async move { *owner.read().await == Some(user_id) })
            }));
        }
        let invite_notes = Arc::new(crate::invite_notes::InviteNotes::open(&config.data_dir));
        let guest_places = Arc::new(crate::guest_places::GuestPlaces::open(&config.data_dir));
        {
            let (door, owner) = (invite_door.clone(), owner_user_id.clone());
            tailcat.set_invited_keys(Arc::new(move || {
                let (door, owner) = (door.clone(), owner.clone());
                Box::pin(async move {
                    let owner = *owner.read().await;
                    door.open_keys(owner)
                })
            }));
        }
        // User-defined Lore roles: seed `<data_dir>/lore_roles.json` when
        // missing.
        let lore_roles = LoreRoleStore::open(&config.data_dir);
        crate::api::server_center::spawn_evidence_expiry_loop(&server_center, instance_operations.clone());
        let checkpoint_jobs = crate::checkpoint_jobs::CheckpointJobs::from_environment(&config)?;
        let game_art = Arc::new(crate::api::game_art::GameArt::new(crate::api::steam::shared_http_client(), &config.data_dir));
        let state = Self {
            domain_modules,
            config,
            started_at,
            network_health: crate::api::network_health::Sampler::default(),
            instance_operations,
            checkpoint_jobs,
            boosters,
            forum_extras,
            wdb,
            community_roster,
            channels: RwLock::new(ChannelManager {
                channel_broadcasts: std::collections::HashMap::new(),
            }),
            session_messages: Arc::new(RwLock::new(HashMap::new())),
            sent_ids: Default::default(),
            latest_bytes: Default::default(),
            retention_policy_lock: tokio::sync::RwLock::new(()),
            live_channel_ttl_ms: Arc::new(RwLock::new(HashMap::new())),
            live_channel_cap: Arc::new(RwLock::new(HashMap::new())),
            owner_user_id,
            setup_claim_lock: tokio::sync::Mutex::new(()),
            desktop_bootstrap_token,
            payment_policy_lock: Arc::new(tokio::sync::Mutex::new(())),
            revocation_file,
            revocations,
            recovery_file,
            recovery_codes,
            upload_state: UploadState::new(),
            node_registry,
            media_nodes,
            game_rooms: Default::default(),
            job_queue,
            blob_registry,
            bot_registry,
            bots_paused_last: std::sync::atomic::AtomicU8::new(BOTS_UNKNOWN),
            bot_requests: Default::default(),
            bot_policy,
            bot_conversations: Default::default(),
            ai_connections,
            ai_dispatch: Default::default(),
            computer_chats: Default::default(),
            ai_seen: Default::default(),
            project_presence: Default::default(),
            member_ai_use: Default::default(),
            upload_registry,
            small_copies,
            live_encrypted_files: Default::default(),
            live_sent: Default::default(),
            message_turns: Default::default(),
            upload_links,
            pending_closings,
            seen_files,
            media_registry,
            sio: std::sync::RwLock::new(None),
            connected_users: Arc::new(RwLock::new(HashMap::new())),
            group_call_sessions: std::sync::RwLock::new(None),
            voice_channels: std::sync::RwLock::new(None),
            socket_state: std::sync::RwLock::new(None),
            blacklist: RwLock::new(Some(blacklist)),
            server_center,
            addon_switches,
            #[cfg(feature = "wabi-lore")]
            lore_service: RwLock::new(None),
            #[cfg(feature = "wabi-lore")]
            lore_backups,
            membership_gate: Default::default(),
            conversation_hidden,
            community_setups,
            conversation_bots,
            bot_sponsors,
            owner_handover,
            owner_addresses: Default::default(),
            member_ais,
            bot_write_budget: Default::default(),
            writing_budget: crate::writing_limits::WritingBudget::named("writing in an hour"),
            document_budget: crate::writing_limits::WritingBudget::named("shared files in an hour"),
            whole_document_budget: crate::writing_limits::WritingBudget::named("shared files stored whole in an hour"),
            taking_back_budget: crate::writing_limits::WritingBudget::named("taking back access to shared files in an hour"),
            settings_budget: crate::writing_limits::WritingBudget::named("settings and profile in an hour"),
            signal_budget: crate::writing_limits::WritingBudget::named("signals in calls in an hour"),
            message_budget: crate::writing_limits::WritingBudget::named("messages and keys in an hour"),
            key_budget: crate::writing_limits::WritingBudget::named("new keys in an hour"),
            unsent_answers: Default::default(),
            live_accounts: Default::default(),
            file_offers,
            channel_tree_lock: Mutex::new(()),
            channel_publication_gates: std::array::from_fn(|_| Default::default()),
            channel_message_gates: std::array::from_fn(|_| Default::default()),
            call_session_locks: Default::default(),
            call_session_push: {
                let (tx, _) = broadcast::channel(1024);
                tx
            },
            steam_cache: Arc::new(Mutex::new(Default::default())),
            steam_http: crate::api::steam::shared_http_client(),
            game_art,
            guest_rate_limiter: Arc::new(RwLock::new(HashMap::new())),
            login_guard: Default::default(),
            guest_departure_clock: Arc::new(tokio::sync::Mutex::new(
                crate::guest_departure::DepartureClock::Unknown,
            )),
            guest_closing_turn: Default::default(),
            registration_rate_limiter: Arc::new(RwLock::new(HashMap::new())),
            push_store,
            tailcat,
            invite_door,
            invite_notes,
            guest_places,
            lore_roles,
            profile_media_cache: Arc::new(RwLock::new(HashMap::new())),
            composed_index: tokio::sync::RwLock::new(None),
            community_path: crate::community_path::from_env(),
            renewals: Default::default(),
            operator_port: std::sync::OnceLock::new(),
            downtime: Default::default(),
        };
        crate::upload_uses::finish_closings(&state).await;
        state.seen_files.note();
        Ok(state)
    }

    /// Set the blacklist manager (called during startup). The private-access
    /// key owner check installed in `new` keeps the first manager, so a
    /// manager set here is not seen by it.
    pub async fn set_blacklist(&self, blacklist: BlacklistManager) {
        blacklist.follow_owner(self.owner_user_id.clone());
        let mut guard = self.blacklist.write().await;
        *guard = Some(Arc::new(blacklist));
    }

    /// Get the blacklist manager (if loaded)
    pub async fn get_blacklist(&self) -> Option<Arc<BlacklistManager>> {
        let guard = self.blacklist.read().await;
        guard.clone()
    }

    /// Effective runtime state of a compiled-in add-on: see `AddonSwitches::resolve`.
    pub async fn addon_enabled(&self, id: &str, env_var: Option<&str>, default: bool) -> bool {
        self.addon_switches
            .read()
            .await
            .resolve(id, env_var, default)
    }

    /// Persist an in-app add-on switch change (owner action).
    pub async fn set_addon_enabled(&self, id: &str, enabled: bool) -> anyhow::Result<()> {
        let mut guard = self.addon_switches.write().await;
        guard.switch(&self.config.data_dir, id, enabled)
    }

    /// Set the Lore service (called during startup)
    #[cfg(feature = "wabi-lore")]
    pub async fn set_lore_service(&self, lore: Arc<crate::lore::LoreService>) {
        // What comes from a Git server is as large as it is, so Lore asks while it comes.
        lore.set_room_check(std::sync::Arc::new(|folder, coming| Box::pin(async move {
            crate::upload_limits::require_room(&folder, coming).await
        })));
        let mut guard = self.lore_service.write().await;
        *guard = Some(lore);
    }

    /// Load the owner from the authoritative WDB store.
    async fn load_owner(wdb: &WdbAdapter, _data_dir: &str) -> anyhow::Result<Option<i64>> {
        Ok(wdb.get_owner_user_id().await?.map(|id| id as i64))
    }

    /// Returns true if the server has no owner yet (first-run state).
    pub async fn needs_setup(&self) -> bool {
        self.owner_user_id.read().await.is_none()
    }

    /// Claim ownership. Returns true if this user claimed it (i.e., was
    /// the first registrant). Persists to the WDB store so it is the
    /// authoritative source of truth and survives restarts.
    /// Fails silently if an owner already exists.
    ///
    /// Every registration asks this, so an owned server answers from a plain
    /// read and never queues the owner writer: a bot key change holds the
    /// owner reader while it waits for that bot's open request, and the
    /// request may ask who the owner is. The owner never goes back to none.
    /// The check is repeated under the writer, so claims that start together
    /// still give one owner.
    pub async fn claim_ownership(&self, user_id: i64, _username: &str) -> anyhow::Result<bool> {
        let owner = Arc::clone(&self.owner_user_id);
        let wdb = Arc::clone(&self.wdb);
        Ok(self.instance_operations.spawn(async move {
            if owner.read().await.is_some() { return Ok(false); }
            let mut guard = owner.write_owned().await;
            if guard.is_some() { return Ok(false); }
            wdb.claim_owner(user_id as u64).await?;
            *guard = Some(user_id);
            tracing::info!("[setup] owner claimed by user_id={}", user_id);
            Ok::<_, wabidb::error::WabiError>(true)
        }).await??)
    }

    /// Serialize ownership writes with code recovery and publish only after
    /// durability/application. A caller's disappearance does not stop the
    /// owned worker. An expected owner prevents a stale transfer from winning.
    ///
    /// Takes the revocations writer first, in the order transfer and code
    /// recovery use (revocations -> owner). A bot key change holds both
    /// readers while it waits for that bot's open request; waiting on
    /// revocations keeps the owner record readable for the request.
    pub async fn set_owner_durably(&self, user_id: i64, expected_owner: Option<i64>) -> wabidb::error::Result<bool> {
        let owner = Arc::clone(&self.owner_user_id);
        let revocations = Arc::clone(&self.revocations);
        let wdb = Arc::clone(&self.wdb);
        let tailcat = Arc::clone(&self.tailcat);
        let handover = Arc::clone(&self.owner_handover);
        self.instance_operations.spawn(async move {
            let _saves = handover.no_rule_is_saved_or_go_on().await;
            // Names and invitations come first in the lock order.
            let grants = crate::api::invites::GRANTS.lock().await;
            let _revocations = revocations.write_owned().await;
            let mut guard = owner.write_owned().await;
            if expected_owner.is_some_and(|expected| *guard != Some(expected)) { return Ok(false); }
            if user_id <= 0 || wdb.get_user(user_id as u64).await?.is_none() {
                return Err(wabidb::error::WabiError::Validation {
                    command: "set_owner".into(), reason: "target account does not exist".into(),
                });
            }
            if let Some(former) = guard.filter(|former| *former != user_id) {
                handover.begin_anyway(&grants, former, user_id).await;
            }
            wdb.claim_owner(user_id as u64).await?;
            *guard = Some(user_id);
            crate::api::tailcat::refresh_private_access(&tailcat);
            Ok(true)
        }).await.map_err(|error| wabidb::error::WabiError::InternalInvariantViolated {
            invariant: format!("owner publication task failed; inspect canonical owner state: {error}"),
        })?
    }

    /// Get the highest role for a user from WDB RBAC (default workspace).
    /// Maps Owner/Admin/Moderator by name; `None` ⇒ `"Guest"` for guest
    /// tokens, else `"Member"`. Used by `on_join_channel` min_role gate.
    pub async fn get_user_highest_role(&self, user_id: i64) -> String {
        if self.is_owner(user_id).await {
            return "Owner".to_string();
        }
        let is_bot = user_id > 0 && self.bot_registry.is_bot(user_id as u64).await;
        match self
            .wdb
            .get_user_role("default-workspace", user_id as u64)
            .await
        {
            Ok(role) => match role.as_deref() {
                // A bot is never staff, whatever role is stored for it.
                Some("Owner" | "Admin" | "Moderator") if is_bot => "Member".to_string(),
                Some("Owner") => "Owner".to_string(),
                Some("Admin") => "Admin".to_string(),
                Some("Moderator") => "Moderator".to_string(),
                // Artist/Developer are workspace (RBAC) tiers surfaced by exact
                // stored-role match — same rule as effective_user_role.
                Some("Developer") => "Developer".to_string(),
                Some("Artist") => "Artist".to_string(),
                _ => "Member".to_string(),
            },
            Err(_) => "Member".to_string(),
        }
    }

    /// Returns true if the user is the server owner (first registrant).
    pub async fn is_owner(&self, user_id: i64) -> bool {
        match *self.owner_user_id.read().await {
            Some(owner) => owner == user_id,
            None => false,
        }
    }

    /// Returns true if `user_id` is a registered bot account.
    pub async fn is_bot_user(&self, user_id: u64) -> bool {
        self.bot_registry.is_bot(user_id).await
    }

    /// Returns true if the user holds `role` (or a higher role) in the
    /// default workspace, per the live `rbac_roles` projection.
    ///
    /// Bot accounts hold no staff role, whatever is stored (as `is_admin`).
    pub async fn has_role(&self, user_id: i64, role: &str) -> bool {
        if user_id > 0 && self.bot_registry.is_bot(user_id as u64).await {
            return false;
        }
        let current = match self
            .wdb
            .get_user_role("default-workspace", user_id as u64)
            .await
        {
            Ok(Some(r)) => r,
            _ => return false,
        };
        let rank = |r: &str| match r {
            "Owner" => 3,
            "Admin" => 2,
            "Moderator" => 1,
            // Artist/Developer (and any other unknown role) rank 0: they are
            // orthogonal workspace tiers for Lore access, never moderation or
            // admin powers, so they can never satisfy a Moderator/Admin check.
            _ => 0,
        };
        rank(&current) >= rank(role)
    }

    /// Keep a message of a Live room. It is kept nowhere else, and when there are too many
    /// of a room, the oldest go.
    pub(crate) async fn keep_live_message(&self, room: &str, view: serde_json::Value) {
        // A delete that is closing a file must see that this message shows it.
        let _names_upload = self.wdb.upload_writes.begin("live_message", view.to_string().as_bytes()).await;
        let most = self.live_channel_cap.read().await.get(room).copied().unwrap_or(1000) as usize;
        let mut session = self.session_messages.write().await;
        let messages = session.entry(room.to_owned()).or_default();
        self.live_sent.make_room(messages, most);
        if let (Some(id), Some(at)) = (view["id"].as_str(), view["timestamp"].as_i64()) {
            self.live_sent.remember(id, at);
        }
        let bytes = crate::event_budget::Weight::bytes(&view);
        messages.push(view);
        self.latest_bytes.added(&mut session, room, bytes);
    }

    /// Returns true if the user is the server owner, is listed in the
    /// configured `admin_user_ids`, or holds the `Admin` (or higher) role.
    ///
    /// Bot accounts are never admins, whatever role or config entry they hold.
    /// Bot tokens are accepted by `AuthUser` routes, and admin status widens
    /// channel access, so a bot holding an admin role would otherwise reach
    /// every ordinary channel without the owner granting each one.
    pub async fn is_admin(&self, user_id: i64) -> bool {
        if user_id > 0 && self.bot_registry.is_bot(user_id as u64).await {
            return false;
        }
        if self.is_owner(user_id).await {
            return true;
        }
        if self.is_configured_admin(user_id).await {
            return true;
        }
        self.has_role(user_id, "Admin").await
    }

    /// Whether the operator named this account in `WABI_ADMIN_USER_IDS`. An id
    /// written there before anybody had it can fall to a guest: guests are never
    /// admins, so a row without a password does not count, nor does one that
    /// cannot be read.
    pub async fn is_configured_admin(&self, user_id: i64) -> bool {
        self.configured_admin(user_id).await.unwrap_or(false)
    }

    /// `None`: the account is named there, but it cannot be read.
    async fn configured_admin(&self, user_id: i64) -> Option<bool> {
        if !self.config.admin_user_ids.contains(&user_id) {
            return Some(false);
        }
        let account = self.wdb.get_user(user_id as u64).await.ok()?;
        Some(account.is_none_or(|user| !user.password_hash.is_empty()))
    }

    /// Staff rank of one account on the ladder owner 3 > admin 2 (configured
    /// admins included) > moderator 1 > everyone else 0. Bots, system authors
    /// (`user_id <= 0`) and the Lore tiers rank 0. `None` when the role or the
    /// account of a configured admin cannot be read, so callers can fail closed.
    ///
    /// Takes the owner from the caller and never reads `owner_user_id`, so a
    /// caller already holding that guard (payments admission) can use it.
    pub async fn staff_rank_with_owner(&self, owner: Option<i64>, user_id: i64) -> Option<u8> {
        if user_id <= 0 || self.bot_registry.is_bot(user_id as u64).await {
            return Some(0);
        }
        if owner == Some(user_id) {
            return Some(3);
        }
        if self.configured_admin(user_id).await? {
            return Some(2);
        }
        match self
            .wdb
            .get_user_role_checked("default-workspace", user_id as u64)
        {
            Ok(Some(role)) => match role.as_str() {
                "Owner" | "Admin" => Some(2),
                "Moderator" => Some(1),
                _ => Some(0),
            },
            Ok(None) => Some(0),
            Err(_) => None,
        }
    }

    /// Staff rank of one account (see `staff_rank_with_owner`), reading the
    /// server owner once.
    pub async fn staff_rank(&self, user_id: i64) -> Option<u8> {
        let owner = *self.owner_user_id.read().await;
        self.staff_rank_with_owner(owner, user_id).await
    }

    /// True when `actor` strictly outranks `target` on the staff ladder
    /// (owner 3 > admin 2 > moderator 1 > everyone else and bots 0). Equal
    /// rank is refused, nobody outranks the owner, and there is no self
    /// exemption: callers that allow self-actions check `actor == target`
    /// themselves. A failed role read fails closed (actor 0, target 3),
    /// except that the owner outranks an unknown target that is not itself:
    /// rank 3 comes only from `owner`, never from a role row, so the owner may
    /// still act on, and repair, an account whose stored role is unreadable.
    ///
    /// The AI of a member ranks as its keeper here, and nobody but the owner
    /// outranks an AI while it cannot be read whose it is. The owner's own AIs
    /// rank 0; what staff may do to such an account is `member_ai::staff_refusal`.
    pub async fn outranks_with_owner(&self, owner: Option<i64>, actor: i64, target: i64) -> bool {
        let actor_rank = self.staff_rank_with_owner(owner, actor).await.unwrap_or(0);
        if actor_rank == 3 && owner != Some(target) {
            return true;
        }
        // A member's AI stands where its keeper does.
        let target = match crate::member_ai::behind(self, target).await {
            Ok(ai) => ai.map_or(target, |ai| ai.keeper as i64),
            Err(crate::member_ai::Unknown) => return false,
        };
        actor_rank > self.staff_rank_with_owner(owner, target).await.unwrap_or(3)
    }

    /// `outranks_with_owner`, reading the server owner once.
    pub async fn outranks(&self, actor: i64, target: i64) -> bool {
        let owner = *self.owner_user_id.read().await;
        self.outranks_with_owner(owner, actor, target).await
    }

    /// The peer-aware form of `outranks`, for the owner-approved actions in
    /// `PeerAction` only. It first returns the strict answer; when that
    /// refuses, it allows `actor` on `target` only if both rank exactly admin
    /// (2), they are different accounts, neither is the owner, and the owner's
    /// `staff_peer_actions` switch reads on (`admin_peer_actions_granted`).
    /// For timeouts and bans in a channel and for taking an AI out of a room a
    /// member's AI counts as its keeper here too, so the switch reaches the AI of
    /// another admin, never the actor's own and never one of the owner's. For every
    /// other action it does not reach AIs.
    ///
    /// It reads `owner_user_id`, so it must never be called from a fn that
    /// runs the payments admission (`PaymentAdmission` / `may_act_on` /
    /// `may_lift_block`), which holds the owner guard. Every caller must be
    /// listed as Peer in `tests/staff_peer_classification_contract.rs`.
    /// Every other rank decision uses the strict `outranks`.
    pub async fn outranks_or_peer(&self, action: PeerAction, actor: i64, target: i64) -> bool {
        let owner = *self.owner_user_id.read().await;
        if self.outranks_with_owner(owner, actor, target).await {
            return true;
        }
        let reaches_ais = matches!(action, PeerAction::ChannelRestriction | PeerAction::RemoveAiFromRoom);
        let target = match crate::member_ai::behind(self, target).await {
            Ok(Some(ai)) if reaches_ais => ai.keeper as i64,
            Ok(_) => target,
            Err(crate::member_ai::Unknown) => return false,
        };
        if actor == target || owner == Some(target) || owner == Some(actor) {
            return false;
        }
        let a = self.staff_rank_with_owner(owner, actor).await;
        let t = self.staff_rank_with_owner(owner, target).await;
        if a != Some(2) || t != Some(2) {
            return false;
        }
        let granted = self.admin_peer_actions_granted().await;
        if granted {
            tracing::info!(?action, actor, target, "peer admin action allowed by staff_peer_actions");
        }
        granted
    }

    /// The owner's `staff_peer_actions` switch ("Admins can act on other
    /// admins"), read from `admin_policies.json` on every call. True only when
    /// the file holds `{"staff_peer_actions": {"adminsOnAdmins": true}}`; a
    /// missing or unreadable file, bad JSON, a missing key or a non-bool value
    /// reads as off. It takes no lock and does not cache, so it is safe to
    /// call while a handler holds the membership or owner guards.
    pub async fn admin_peer_actions_granted(&self) -> bool {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return false,
            Err(error) => {
                tracing::warn!(%error, "staff_peer_actions: policy file unreadable; switch reads as off");
                return false;
            }
        };
        let value: serde_json::Value = match serde_json::from_slice(&bytes) {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!(%error, "staff_peer_actions: policy file is not valid JSON; switch reads as off");
                return false;
            }
        };
        matches!(
            value
                .as_object()
                .and_then(|policies| policies.get("staff_peer_actions"))
                .and_then(serde_json::Value::as_object)
                .and_then(|switch| switch.get("adminsOnAdmins")),
            Some(serde_json::Value::Bool(true))
        )
    }

    /// The owner's `safety_rules_for_admins` setting, read from
    /// `admin_policies.json` on every call. Nothing saved (no file, no key)
    /// means `Skip`; anything that cannot be read or understood means `Block`.
    /// Takes no lock and keeps no cache.
    pub async fn safety_rules_for_admins(&self) -> SafetyAdminMode {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let problem = match tokio::fs::read(&path).await {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return SafetyAdminMode::Skip,
            Err(error) => error.to_string(),
            Ok(bytes) => match serde_json::from_slice::<serde_json::Value>(&bytes) {
                Err(error) => error.to_string(),
                Ok(serde_json::Value::Object(policies)) => match policies.get("safety_rules_for_admins") {
                    None => return SafetyAdminMode::Skip,
                    Some(saved) => match serde_json::from_value(saved["mode"].clone()) {
                        Ok(mode) => return mode,
                        Err(error) => error.to_string(),
                    },
                },
                Ok(_) => "the file is not a JSON object".into(),
            },
        };
        tracing::warn!(%problem, "safety_rules_for_admins cannot be read; an admin's matching message is blocked");
        SafetyAdminMode::Block
    }

    /// The owner's `ai_space_marking` setting ("Admins may mark rooms").
    pub async fn admins_may_mark_ai_spaces(&self) -> bool {
        self.owner_switch_on_when_unset("ai_space_marking", "adminsMayMark").await
    }

    /// The owner's `call_helper_machines` setting ("Admins can add call helper
    /// machines"). On when nothing is saved; an unreadable or malformed file
    /// reads as off, which means the owner alone. Never ask it about the owner:
    /// they are always allowed.
    pub async fn admins_may_add_call_helpers(&self) -> bool {
        self.owner_switch_on_when_unset("call_helper_machines", "adminsMayAdd").await
    }

    /// The owner's `report_handling` setting ("Moderators can handle reports").
    /// Never ask it about the owner or an admin: they always may.
    pub async fn moderators_handle_reports(&self) -> bool {
        self.owner_switch_on_when_unset("report_handling", "moderatorsHandle").await
    }

    /// `reference_desk_visibility`: may somebody who is not signed in read the
    /// Reference Desk? Off when the setting or its file cannot be read.
    pub async fn desk_shown_before_sign_in(&self) -> bool {
        self.owner_switch_on_when_unset("reference_desk_visibility", "beforeSignIn").await
    }

    /// The owner's `bot_blob_downloads` setting ("Bots can download files by
    /// fingerprint").
    pub async fn bot_blob_downloads_allowed(&self) -> bool {
        self.owner_switch_on_when_unset("bot_blob_downloads", "botsMayDownload").await
    }

    /// The owner's `erase_deleted_message_files` setting: whether the files of a
    /// deleted message are also erased from the disk. Off when nothing is saved.
    /// `None` when it cannot be read: nothing is erased then.
    pub async fn deleted_message_files_are_erased(&self) -> Option<bool> {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(false),
            Err(_) => return None,
        };
        let saved = crate::sidecar_store::from_object::<serde_json::Map<String, serde_json::Value>>(&bytes).ok()?;
        match saved.get("erase_deleted_message_files") {
            None => Some(false),
            Some(value) => value.get("eraseFromDisk").and_then(serde_json::Value::as_bool),
        }
    }

    /// The owner's `member_ai_placement` setting ("Members may let their AI into
    /// rooms"). It stops new placements only.
    pub async fn member_ai_placement_allowed(&self) -> bool {
        self.owner_switch_on_when_unset("member_ai_placement", "membersMayPlace").await
    }

    /// The owner's `bot_activity_log` setting: whether the bot log the owner
    /// reads keeps the ids of private chats. Only a stored `true` keeps them;
    /// anything missing, unreadable or malformed masks them. It decides what
    /// the read returns; the log file always holds the ids.
    pub async fn bot_log_keeps_private_chat_ids(&self) -> bool {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return false,
            Err(error) => {
                tracing::warn!(%error, "bot_activity_log: policy file unreadable; private chats are masked");
                return false;
            }
        };
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(policies) => policies["bot_activity_log"]["keepPrivateChatIds"] == serde_json::Value::Bool(true),
            Err(error) => {
                tracing::warn!(%error, "bot_activity_log: policy file is not valid JSON; private chats are masked");
                false
            }
        }
    }

    /// The owner's two switches of `bot_wake` ("AIs may answer each other", and
    /// "members' AIs may call the server's AIs") and the four limits (`ai_conversation_limits`), read from
    /// `admin_policies.json` on every call. On, with the default limits, when
    /// nothing was saved. What cannot be read is off, and 1 for each limit.
    pub async fn ai_talk_policy(&self) -> AiTalkPolicy {
        use crate::bot_conversation::Limits;
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let policies = match tokio::fs::read(&path).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Map<String, serde_json::Value>>(&bytes).map_err(|error| error.to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return AiTalkPolicy { on: true, members_call_owners: false, limits: Limits::DEFAULT },
            Err(error) => Err(error.to_string()),
        };
        let policies = match policies {
            Ok(policies) => policies,
            Err(error) => {
                tracing::warn!(%error, "AIs may not answer each other: admin_policies.json cannot be read");
                return AiTalkPolicy { on: false, members_call_owners: false, limits: Limits::STRICT };
            }
        };
        let wake = policies.get("bot_wake");
        let on = wake.map_or(Some(true), |stored| stored.get("ownerBotsWakeEachOther")?.as_bool());
        // A server before this switch saved the first one alone. Without that one the
        // whole setting is damaged.
        let members = on.and_then(|_| match wake.and_then(|stored| stored.get("memberAisWakeOwnerBots")) {
            None => Some(false),
            Some(saved) => saved.as_bool(),
        });
        let limits = policies.get("ai_conversation_limits").map_or(Some(Limits::DEFAULT), Limits::read);
        if on.is_none() || members.is_none() || limits.is_none() {
            tracing::warn!("bot_wake or ai_conversation_limits is malformed; the strict side holds");
        }
        AiTalkPolicy { on: on.unwrap_or(false), members_call_owners: members.unwrap_or(false), limits: limits.unwrap_or(Limits::STRICT) }
    }

    /// The owner's `channel_deletion` setting ("Admins may delete channels").
    /// Read again for every delete.
    pub async fn admins_may_delete_channels(&self) -> bool {
        self.owner_relaxed_to("channel_deletion", "adminsMayDelete", true).await
    }

    /// The owner's `guest_access_opening` setting ("Admins can turn guest
    /// access on"). Never ask it about the owner: they always may. The save of
    /// the join setting reads the same field itself, under the settings lock
    /// (`api::admin`).
    pub async fn admins_may_open_guest_access(&self) -> bool {
        self.owner_relaxed_to("guest_access_opening", "adminsMayOpen", true).await
    }

    /// The owner's `account_names` setting ("Refuse names that look like
    /// another account's name"), only read: `sync_name_rule` applies it.
    pub async fn look_alike_names_refused(&self) -> bool {
        !self.owner_relaxed_to("account_names", "refuseLookAlikes", false).await
    }

    /// Read the owner's `account_names` setting and apply it to the names
    /// WabiDB admits. True when look-alike names are refused. Call before
    /// every write that gives an account a name; a hand edit or a restored
    /// file then counts from the next one.
    pub async fn sync_name_rule(&self) -> bool {
        // Read and applied as one step, so an older answer never lands last.
        static ORDER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _order = ORDER.lock().await;
        let refuse = self.look_alike_names_refused().await;
        self.wdb.set_lookalike_names_refused(refuse);
        refuse
    }

    /// Whether `admin_policies.json` holds exactly `relaxed` for a setting
    /// whose strict side is the default. A missing file or key, an unreadable
    /// file, bad JSON and any other value read as strict. No lock, no cache.
    async fn owner_relaxed_to(&self, key: &str, field: &str, relaxed: bool) -> bool {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return false,
            Err(error) => {
                tracing::warn!(%error, key, "policy file unreadable; the strict rule applies");
                return false;
            }
        };
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(policies) => match &policies[key][field] {
                serde_json::Value::Bool(value) => *value == relaxed,
                serde_json::Value::Null if policies.is_object() && policies.get(key).is_none() => false,
                _ => {
                    tracing::warn!(key, "stored value is malformed; the strict rule applies");
                    false
                }
            },
            Err(error) => {
                tracing::warn!(%error, key, "policy file is not valid JSON; the strict rule applies");
                false
            }
        }
    }

    /// The owner's `bots_paused` switch ("Pause all bots"), read from
    /// `admin_policies.json` on every call. False when the file or the key is
    /// missing; true when the file cannot be read, is not a JSON object, or
    /// holds anything but `{"paused": true|false, ...}` there. It may refuse
    /// bots only: never call it to decide anything about a person.
    ///
    /// Safe to call while a bot credential guard or the owner guard is held; it
    /// reads only the file, takes no lock and keeps no cache.
    pub async fn bots_paused(&self) -> bool {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let (outcome, problem) = match tokio::fs::read(&path).await {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (BOTS_RUNNING, String::new()),
            Err(error) => (BOTS_PAUSED_UNREADABLE, error.to_string()),
            Ok(bytes) => match serde_json::from_slice::<serde_json::Value>(&bytes) {
                Ok(serde_json::Value::Object(policies)) => match policies.get("bots_paused") {
                    None => (BOTS_RUNNING, String::new()),
                    Some(stored) => match stored.get("paused").and_then(serde_json::Value::as_bool) {
                        Some(false) => (BOTS_RUNNING, String::new()),
                        Some(true) => (BOTS_PAUSED_BY_OWNER, String::new()),
                        None => (BOTS_PAUSED_UNREADABLE, "the stored value is malformed".into()),
                    },
                },
                Ok(_) => (BOTS_PAUSED_UNREADABLE, "the file is not a JSON object".into()),
                Err(error) => (BOTS_PAUSED_UNREADABLE, error.to_string()),
            },
        };
        let before = self.bots_paused_last.swap(outcome, std::sync::atomic::Ordering::Relaxed);
        if outcome == BOTS_PAUSED_UNREADABLE && before != BOTS_PAUSED_UNREADABLE {
            tracing::warn!(problem, "bots_paused: admin_policies.json cannot be read, so every bot is refused until it is repaired");
        } else if outcome != BOTS_PAUSED_UNREADABLE && before == BOTS_PAUSED_UNREADABLE {
            tracing::info!("bots_paused: admin_policies.json can be read again");
        }
        outcome != BOTS_RUNNING
    }

    /// The refusal for something `user_id` opened or signed earlier that is now
    /// used without its bot key (an upload in progress, a signed link). Only a
    /// bot account can be refused.
    pub(crate) async fn refuse_paused_bot_account(&self, user_id: i64) -> Result<(), crate::error::AppError> {
        if user_id > 0 && self.bot_registry.is_bot(user_id as u64).await {
            crate::auth_extractor::refuse_stopped_bot(self, user_id as u64).await?;
        }
        Ok(())
    }

    /// After a pause is saved: wait until no bot request that got in before it
    /// is still running and no admitted bot write still holds its credential.
    /// False when that took longer than `limit`; the pause holds either way.
    ///
    /// It looks again and again instead of queueing for the registry writer. A
    /// queued writer would make every later bot reader wait, with whatever
    /// other lock that request holds, and people behind that lock with it.
    pub(crate) async fn wait_for_admitted_bot_work(&self, limit: std::time::Duration) -> bool {
        let deadline = tokio::time::Instant::now() + limit;
        loop {
            if self.bot_requests.running() == 0 && !self.bot_registry.credential_write_blocked() {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    /// What guests may show as their picture and banner, and what stands in for
    /// them (owner's answer 7), read from `admin_policies.json` on every call.
    /// Guests may use their own while nothing is saved. A file or a value that
    /// cannot be read means no picture of their own; a generic one that cannot
    /// be read means none. Members and bots never depend on this.
    pub(crate) async fn guest_media_policy(&self) -> crate::api::user::GuestMediaPolicy {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let policies = match tokio::fs::read(&path).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(serde_json::json!({})),
            Err(_) => None,
        };
        let Some(serde_json::Value::Object(policies)) = policies else {
            tracing::warn!("guest pictures: policy file unreadable; guests show no picture");
            return Default::default();
        };
        crate::api::user::GuestMediaPolicy::from_policies(&policies)
    }

    /// An owner setting in `admin_policies.json` that is on until the owner
    /// turns it off, read on every call without a lock or a cache. On when the
    /// file or the key is missing; off when the file cannot be read, is not a
    /// JSON object, or holds anything but `{<field>: true|false, ...}` there.
    async fn owner_switch_on_when_unset(&self, key: &str, field: &str) -> bool {
        let path = PathBuf::from(&self.config.data_dir).join("admin_policies.json");
        let bytes = match tokio::fs::read(&path).await {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
            Err(error) => {
                tracing::warn!(%error, key, "policy file unreadable; setting reads as off");
                return false;
            }
        };
        let policies = match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(serde_json::Value::Object(policies)) => policies,
            _ => {
                tracing::warn!(key, "policy file is not a JSON object; setting reads as off");
                return false;
            }
        };
        let Some(stored) = policies.get(key) else { return true };
        match stored.as_object().and_then(|setting| setting.get(field)) {
            Some(serde_json::Value::Bool(on)) => *on,
            _ => {
                tracing::warn!(key, "stored value is malformed; setting reads as off");
                false
            }
        }
    }

    // ─── Token revocation ────────────────────────────────────────────────────

    fn revocation_file_path(data_dir: &str) -> PathBuf {
        PathBuf::from(data_dir).join("revocations.json")
    }

    /// Compatibility parser retained for callers/tests. Authority startup uses
    /// the strict decoder below and refuses corrupt legacy denial state.
    pub fn load_legacy_revocations_str(s: &str) -> RevocationStore {
        Self::decode_legacy_revocations_str(s).unwrap_or_default()
    }

    pub(crate) fn decode_legacy_revocations_str(s: &str) -> anyhow::Result<RevocationStore> {
        let json: serde_json::Value = serde_json::from_str(s)?;
        let object = json.as_object().ok_or_else(|| anyhow::anyhow!("revocations must be an object"))?;
        if object.keys().any(|key| !matches!(key.as_str(), "epoch" | "jtis" | "users" | "user_iat_revoked" | "user_jti_exemptions")) {
            anyhow::bail!("unknown field in legacy revocations");
        }
        if let Ok(v) = serde_json::from_str::<RevocationStore>(s) { return Ok(v); }
        #[derive(Deserialize)]
        struct LegacyRevocationStore {
            #[serde(default)] epoch: u64,
            #[serde(default)] jtis: Vec<String>,
            #[serde(default)] users: HashSet<i64>,
            #[serde(default)] user_iat_revoked: HashMap<i64, u64>,
            #[serde(default)] user_jti_exemptions: HashMap<i64, HashSet<String>>,
        }
        let legacy: LegacyRevocationStore = serde_json::from_str(s)?;
        Ok(RevocationStore {
            epoch: legacy.epoch,
            jtis: legacy.jtis.into_iter().map(|jti| (jti, u64::MAX)).collect(),
            users: legacy.users, user_iat_revoked: legacy.user_iat_revoked,
            user_jti_exemptions: legacy.user_jti_exemptions,
        })
    }

    /// The owned task finishes commit AND auth-view publication if the caller
    /// disconnects. Dropping a request must not strand a durable denial behind
    /// the running Authority's in-memory view. Its write guard covers both.
    async fn update_revocations<F>(&self, build: F) -> wabidb::error::Result<()>
    where F: FnOnce(&RevocationStore) -> Option<wabidb::projections::auth_revocations::Operation> + Send + 'static {
        use wabidb::projections::auth_revocations::Operation;
        let revocations = Arc::clone(&self.revocations);
        let wdb = Arc::clone(&self.wdb);
        let io = self.socket_io();
        let secret = self.config.jwt_secret.clone();
        let removals = self.livekit_removals();
        self.instance_operations.spawn(async move {
            let mut guard = revocations.clone().write_owned().await;
            let Some(operation) = build(&guard) else { return Ok(()); };
            let cutoff = (chrono::Utc::now().timestamp().max(0) as u64).saturating_sub(3600);
            let updated_jti = match &operation { Operation::Token { jti, .. } => Some(jti.as_str()), _ => None };
            let expired: Vec<_> = guard.jtis.iter()
                .filter(|(jti, exp)| **exp <= cutoff && Some(jti.as_str()) != updated_jti)
                .take(256).map(|(jti, exp)| (jti.clone(), *exp)).collect();
            let mut operations = vec![operation.clone()];
            operations.extend(expired.iter().map(|(jti, exp)| Operation::PruneToken {
                jti: jti.clone(), expires_at: *exp, cutoff,
            }));
            crate::auth_revocations::commit(wdb.engine(), false, operations).await?;
            removals.credentials_changed(&operation);
            crate::auth_credentials::publish_operation(&mut guard, operation);
            for (jti, exp) in expired {
                if guard.jtis.get(&jti) == Some(&exp) { guard.jtis.remove(&jti); }
            }
            drop(guard);
            if let Some(io) = io {
                crate::socketio::disconnect_revoked_sockets(&io, &secret, &revocations).await;
            }
            Ok(())
        }).await.map_err(|error| wabidb::error::WabiError::InternalInvariantViolated {
            invariant: format!("revocation publication task failed; inspect canonical denial state: {error}"),
        })?
    }

    pub async fn revoke_token_with_exp(&self, jti: String, exp: i64) -> wabidb::error::Result<()> {
        use wabidb::projections::auth_revocations::Operation;
        if jti.is_empty() { return Ok(()); }
        self.update_revocations(move |guard| Some(Operation::Token {
            expires_at: (exp.max(0) as u64).max(guard.jtis.get(&jti).copied().unwrap_or(0)), jti,
        })).await
    }

    /// End one sign-in (owner's fifth reply, answer 8): every token it issued
    /// is refused, its Socket.IO sockets close before this returns, and its
    /// call-state (`/ws`) connections close at their next once-a-second token
    /// recheck. Writes nothing only when the sign-in is already ended; an
    /// account floor or the global epoch is not enough, because a password
    /// change re-mints tokens of the same sign-in above the floor. The entry
    /// outlives the longest token of the sign-in (30-day refresh plus the
    /// 15-minute access).
    pub async fn end_sign_in(&self, sign_in: String) -> wabidb::error::Result<()> {
        use wabidb::projections::auth_revocations::Operation;
        let jti = RevocationStore::sign_in_revocation_key(&sign_in);
        let expires_at = (chrono::Utc::now() + chrono::Duration::days(30) + chrono::Duration::minutes(15))
            .timestamp()
            .max(0) as u64;
        self.update_revocations(move |guard| {
            (!guard.jtis.contains_key(&jti)).then_some(Operation::Token { jti, expires_at })
        })
        .await
    }

    /// Force existing sessions out; a future password login remains possible.
    pub async fn revoke_user(&self, user_id: i64) -> wabidb::error::Result<()> {
        use wabidb::projections::auth_revocations::Operation;
        self.update_revocations(move |guard| Some(Operation::UserFloor {
            user_id, floor: guard.next_user_floor(user_id, chrono::Utc::now().timestamp()),
            exempt_jtis: vec![], clear_legacy: true,
        })).await
    }

    pub async fn clear_legacy_user_revocation(&self, user_id: i64) -> wabidb::error::Result<()> {
        use wabidb::projections::auth_revocations::Operation;
        self.update_revocations(move |guard| guard.users.contains(&user_id)
            .then_some(Operation::ClearLegacyUser { user_id })).await
    }

    /// Keep only the caller's session while advancing the user's cutoff.
    pub async fn revoke_user_other_sessions(&self, user_id: i64, exempt_jti: &str) -> wabidb::error::Result<()> {
        use wabidb::projections::auth_revocations::Operation;
        let exempt_jtis = if exempt_jti.is_empty() { vec![] } else { vec![exempt_jti.to_owned()] };
        self.update_revocations(move |guard| Some(Operation::UserFloor {
            user_id, floor: guard.next_user_floor(user_id, chrono::Utc::now().timestamp()),
            exempt_jtis, clear_legacy: false,
        })).await
    }

    pub async fn revoke_all_tokens(&self) -> wabidb::error::Result<()> {
        self.update_revocations(|guard| Some(crate::auth_revocations::global_floor(guard))).await
    }

    /// End what was signed in before this moment (unix seconds) and nothing else. Does not go
    /// past the accounts' own cutoffs as the one above does: those would take newer sign-ins along.
    pub async fn revoke_tokens_before(&self, before: u64) -> wabidb::error::Result<()> {
        use wabidb::projections::auth_revocations::Operation;
        // An earlier sign-out that reaches further stays as it is.
        self.update_revocations(move |guard| (before > guard.epoch).then_some(Operation::GlobalFloor { epoch: before })).await
    }

    /// `is_token_revoked` for the whole of a session, refresh or step-up token,
    /// asked where such a token is first accepted.
    pub(crate) async fn is_session_token_refused(&self, claims: &crate::auth_extractor::JwtClaims, sub: i64) -> bool {
        let revocations = self.revocations.read().await;
        revocations.is_revoked(&claims.jti, sub, claims.iat)
            || revocations.from_before_a_restore(sub, claims.iat, claims.exp, claims.known_lifetime())
    }

    /// `is_session_token_refused` for an access token, the other way round: a good one counts as used
    /// before the lock is gone, so a renewal at the same moment sees it (`lost_renewals`).
    pub(crate) async fn accepts_access_token(&self, claims: &crate::auth_extractor::JwtClaims, sub: i64) -> bool {
        let revocations = self.revocations.read().await;
        let good = !revocations.is_revoked(&claims.jti, sub, claims.iat)
            && !revocations.from_before_a_restore(sub, claims.iat, claims.exp, claims.known_lifetime());
        if good {
            self.renewals.used(sub, &claims.jti);
        }
        good
    }

    pub async fn is_token_revoked(&self, jti: &str, sub: i64, iat: i64) -> bool {
        match crate::socketio::held_sign_ins(self) {
            Some(held) => held.is_revoked(jti, sub, iat),
            None => self.revocations.read().await.is_revoked(jti, sub, iat),
        }
    }

    // ─── Recovery-code legacy import path ───────────────────────────────────

    fn recovery_file_path(data_dir: &str) -> PathBuf {
        PathBuf::from(data_dir).join("recovery_codes.json")
    }

}

/// Partition a live channel's in-memory message buffer into alive and expired,
/// enforcing TTL and cap. Returns the IDs of expired (evicted) messages.
/// Used by the live room reaper task. Pure function for testability.
pub fn reap_live_channel_buffer(
    msgs: &mut Vec<serde_json::Value>,
    ttl_ms: u64,
    cap: u64,
    now: i64,
) -> Vec<String> {
    let mut alive: Vec<serde_json::Value> = Vec::with_capacity(msgs.len());
    let mut expired: Vec<String> = Vec::new();
    for m in msgs.drain(..) {
        let born = m.get("bornAt").and_then(|v| v.as_i64()).unwrap_or(0);
        if now - born >= ttl_ms as i64 {
            if let Some(id) = m.get("id").and_then(|v| v.as_str()) {
                expired.push(id.to_string());
            }
        } else {
            alive.push(m);
        }
    }
    if alive.len() > cap as usize {
        let excess = alive.len() - cap as usize;
        for m in alive.drain(..excess) {
            if let Some(id) = m.get("id").and_then(|v| v.as_str()) {
                expired.push(id.to_string());
            }
        }
    }
    *msgs = alive;
    expired
}

impl AppState {
    /// Generate `count` one-time recovery codes for `user_id`. The plaintext
    /// codes are returned exactly once; only their hashes are persisted.
    pub async fn generate_recovery_codes(&self, user_id: i64, count: usize) -> wabidb::error::Result<Vec<String>> {
        crate::recovery_codes::issue(Arc::clone(&self.recovery_codes), Arc::clone(&self.wdb), user_id, count, self.instance_operations.clone(), None).await
    }

    /// The same for a request, whose sign-in and step-up must still hold when its turn
    /// comes. An empty list: they do not.
    pub(crate) async fn generate_recovery_codes_for(&self, user_id: i64, count: usize, tokens: Vec<(String, i64)>) -> wabidb::error::Result<Vec<String>> {
        crate::recovery_codes::issue(Arc::clone(&self.recovery_codes), Arc::clone(&self.wdb), user_id, count, self.instance_operations.clone(), Some((Arc::clone(&self.revocations), tokens))).await
    }

    /// Consume a recovery code. Returns true only if the code is valid and
    /// bound to `user_id`. The code is single-use.
    pub async fn consume_recovery_code(&self, code: &str, user_id: i64) -> wabidb::error::Result<bool> {
        crate::recovery_codes::consume(Arc::clone(&self.recovery_codes), Arc::clone(&self.wdb), crate::recovery_codes::hash_code(code), user_id, self.instance_operations.clone()).await
    }

    /// The account an unused code belongs to, with the code as it was made. People copy
    /// codes from paper, so spaces, dashes and capital letters make no difference.
    pub(crate) async fn recovery_code_account(&self, typed: &str) -> Option<(String, i64)> {
        let typed = typed.trim();
        if typed.len() > 256 {
            return None;
        }
        let plain: String = typed.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
        let codes = self.recovery_codes.read().await;
        [typed.to_owned(), plain].into_iter().find_map(|code| {
            let account = *codes.get(&crate::recovery_codes::hash_code(&code))?;
            Some((code, account))
        })
    }

    /// How many unused codes this account holds, and how many other accounts do: those of a
    /// former owner stay after the ownership was reset at the server machine.
    pub(crate) async fn unused_recovery_codes(&self, user_id: i64) -> (usize, usize) {
        let codes = self.recovery_codes.read().await;
        let own = codes.values().filter(|holder| **holder == user_id).count();
        (own, codes.len() - own)
    }

    /// Spend a code, restore its account as owner and revoke existing sessions
    /// in one ordered event. A failed write publishes none of those changes.
    pub async fn recover_owner_with_code(&self, code: &str, user_id: i64) -> wabidb::error::Result<bool> {
        self.recover_owner_with_code_and_password(code, user_id, None).await
    }

    /// The same, and the account gets the new password in the same write.
    pub(crate) async fn recover_owner_with_code_and_password(&self, code: &str, user_id: i64, new_password_hash: Option<String>) -> wabidb::error::Result<bool> {
        crate::recovery_codes::recover(Arc::clone(&self.recovery_codes), Arc::clone(&self.revocations),
            Arc::clone(&self.owner_user_id), Arc::clone(&self.wdb), crate::recovery_codes::hash_code(code), user_id, self.livekit_removals(), self.instance_operations.clone(), self.socket_io(), self.config.jwt_secret.clone(), Arc::clone(&self.tailcat), Arc::clone(&self.owner_handover), new_password_hash).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_restored_live_checkpoint_is_refused_for_its_old_sign_in_key() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path().to_str().unwrap();
        let database = directory.path().join("wabidb");
        std::fs::create_dir(&database).unwrap();
        ensure_authority_not_fenced(data).unwrap();
        let refusal = || ensure_authority_not_fenced(data).unwrap_err().to_string();
        // As a restore leaves it, and after somebody removed the writer fence by hand.
        std::fs::write(database.join("live-checkpoint-v1"), "x").unwrap();
        std::fs::write(database.join("writer-fenced-v1"), "x").unwrap();
        assert!(refusal().contains("old sign-in key"), "{}", refusal());
        std::fs::remove_file(database.join("writer-fenced-v1")).unwrap();
        assert!(refusal().contains("old sign-in key"), "{}", refusal());
        // A retired Authority is refused for its own reason.
        std::fs::remove_file(database.join("live-checkpoint-v1")).unwrap();
        std::fs::write(database.join("writer-fenced-v1"), "x").unwrap();
        assert!(!refusal().contains("sign-in key") && refusal().contains("writer-fenced"), "{}", refusal());
    }

    #[test]
    fn a_sign_in_entry_refuses_only_that_sign_in() {
        let mut store = RevocationStore::default();
        store.jtis.insert(RevocationStore::sign_in_revocation_key("aaa"), u64::MAX);
        assert_eq!(RevocationStore::sign_in_revocation_key("aaa"), "signin:aaa");
        store.user_iat_revoked.insert(7, 100);
        store.user_jti_exemptions.insert(7, ["aaa.x1".to_string()].into_iter().collect());
        assert!(store.sign_in_ended("aaa.x1"));
        assert!(store.is_revoked("aaa.x1", 7, 50), "exemption does not bypass a sign-in entry");
        assert!(store.is_revoked("aaa.x1", 7, 200));
        assert!(store.is_revoked("aaa.x2", 7, 200));
        assert!(!store.is_revoked("bbb.x1", 7, 200));
        let plain = uuid::Uuid::new_v4().to_string();
        assert!(!store.is_revoked(&plain, 7, 200));
        assert!(!store.sign_in_ended(&plain));
        assert_eq!(RevocationStore::sign_in_of("aaa.x1"), Some("aaa"));
        for id in ["lore-token:abc", &"ab".repeat(32), "a.b.c", ".x", "x.", "", "AAA.x", "zz.x", &format!("{}.x", "a".repeat(65))] {
            assert_eq!(RevocationStore::sign_in_of(id), None, "{id}");
        }
        assert_eq!(RevocationStore::sign_in_of(&format!("{}.x", "a".repeat(64))).map(str::len), Some(64));
    }

    #[test]
    fn test_reap_live_channel_ttl_expired() {
        let now = 1000_000;
        let mut msgs = vec![
            json!({"id": "live_1", "bornAt": now - 1000, "text": "fresh"}),
            json!({"id": "live_2", "bornAt": now - 600_001, "text": "old"}),
            json!({"id": "live_3", "bornAt": now - 700_000, "text": "ancient"}),
        ];
        let expired = reap_live_channel_buffer(&mut msgs, 600_000, 100, now);
        assert_eq!(expired, vec!["live_2", "live_3"]);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["id"], "live_1");
    }

    #[test]
    fn test_reap_live_channel_cap_enforced() {
        let now = 1000_000;
        let mut msgs: Vec<serde_json::Value> = (0..5)
            .map(|i| json!({"id": format!("live_{}", i), "bornAt": now - 1000}))
            .collect();
        let expired = reap_live_channel_buffer(&mut msgs, 600_000, 2, now);
        assert_eq!(expired, vec!["live_0", "live_1", "live_2"]);
        assert_eq!(msgs.len(), 2);
    }

    #[test]
    fn test_reap_live_channel_no_born_at() {
        let now = 1000_000;
        let mut msgs = vec![json!({"id": "live_1", "text": "no bornat"})];
        let expired = reap_live_channel_buffer(&mut msgs, 1, 100, now);
        // bornAt defaults to 0, which means it's expired since now - 0 >= 1
        assert_eq!(expired, vec!["live_1"]);
        assert!(msgs.is_empty());
    }

    // ── Password-change session lifecycle ────────────────────────────────────
    //
    // Regression test for: "changing my password kicks me out and keeps me out."
    // handle_change_password now calls `revoke_user_other_sessions` instead of
    // `revoke_user`, so the bearer token that performed the change survives
    // while other pre-existing sessions for the same user are rejected. These
    // tests drive the real `RevocationStore::is_revoked` decision (the exact
    // code `AppState::is_token_revoked` runs on every authenticated request).

    #[test]
    fn password_change_keeps_current_session_revokes_other_session() {
        let mut store = RevocationStore::default();
        let user_id = 42;

        // Exactly the mutation `AppState::revoke_user_other_sessions` performs
        // when a user changes their own password.
        store.user_iat_revoked.insert(user_id, 1_000_000 + 1);
        store
            .user_jti_exemptions
            .insert(user_id, HashSet::from(["current-session-jti".to_string()]));

        // Both tokens were issued before the change watermark.
        let iat_before_change = 999_999;

        // The token used to change the password stays usable...
        assert!(!store.is_revoked("current-session-jti", user_id, iat_before_change));
        // ...while another pre-existing token for the same user is rejected.
        assert!(store.is_revoked("older-device-jti", user_id, iat_before_change));

        // A fresh token minted after the change (re-login) is NOT revoked.
        let iat_after_change = 1_000_001;
        assert!(!store.is_revoked("fresh-login-jti", user_id, iat_after_change));

        // Other users are unaffected by this user's password change.
        assert!(!store.is_revoked("random-jti", 7, iat_before_change));
    }

    #[test]
    fn second_password_change_rotates_the_exempted_session() {
        let mut store = RevocationStore::default();
        let user = 9;

        // First change: watermark 1_000, current session t1 exempted.
        store.user_iat_revoked.insert(user, 1_000);
        store
            .user_jti_exemptions
            .insert(user, HashSet::from(["t1".to_string()]));
        assert!(!store.is_revoked("t1", user, 999));

        // Second change replaces the exemption wholesale, so the exemption set
        // holds at most one jti per user (bounded growth).
        store.user_iat_revoked.insert(user, 2_000);
        store
            .user_jti_exemptions
            .insert(user, HashSet::from(["t2".to_string()]));

        // t1 lost its exemption and is now below the new watermark: revoked.
        assert!(store.is_revoked("t1", user, 999));
        // t2 (the new current session) is exempt and stays usable.
        assert!(!store.is_revoked("t2", user, 999));
        // Any third pre-existing session is revoked too.
        assert!(store.is_revoked("t3", user, 999));
    }

    #[test]
    fn full_user_revocation_still_wins_over_exemption() {
        let mut store = RevocationStore::default();
        store.user_iat_revoked.insert(42, 1_000);
        store
            .user_jti_exemptions
            .insert(42, HashSet::from(["cur".to_string()]));

        // Admin / owner / recovery flows still use the whole-user `users` set,
        // which must override any jti exemption (authentication is NOT weakened).
        store.users.insert(42);
        assert!(store.is_revoked("cur", 42, 999));
        assert!(store.is_revoked("fresh", 42, 1_001));
    }

    #[test]
    fn legacy_revocation_store_json_loads_without_new_fields() {
        // Pre-existing revocations.json files (epoch/jtis/users only) must keep
        // loading and behaving identically after the new fields are added.
        // Legacy jtis is a bare array; it deserializes via the compat shim in
        // load_revocations with u64::MAX expiry (never pruned automatically).
        let legacy = r#"{"epoch": 0, "jtis": ["revoked-jti"], "users": [7]}"#;
        let store = AppState::load_legacy_revocations_str(legacy);
        assert!(store.is_revoked("revoked-jti", 1, 5));
        assert!(store.is_revoked("anything", 7, 5));
        assert!(!store.is_revoked("ok-jti", 1, 5));
        assert!(store.user_iat_revoked.is_empty());
        assert!(store.user_jti_exemptions.is_empty());

        // New-style jtis map {jti: exp} round-trips and prunes correctly.
        let mut store = RevocationStore::default();
        store.jtis.insert("old".into(), 100);
        store.jtis.insert("live".into(), u64::MAX);
        store.prune_expired_jtis(1_000_000);
        assert!(!store.jtis.contains_key("old"));
        assert!(store.jtis.contains_key("live"));

        // New-style store round-trips through serialization without data loss.
        let mut store = RevocationStore::default();
        store.user_iat_revoked.insert(42, 1_000);
        store
            .user_jti_exemptions
            .insert(42, HashSet::from(["cur".to_string()]));
        let roundtrip: RevocationStore =
            serde_json::from_str(&serde_json::to_string(&store).unwrap()).unwrap();
        assert_eq!(roundtrip.user_iat_revoked, store.user_iat_revoked);
        assert_eq!(roundtrip.user_jti_exemptions, store.user_jti_exemptions);
    }
}
