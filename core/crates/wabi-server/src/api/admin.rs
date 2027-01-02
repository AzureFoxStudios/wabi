//! Admin API routes — policy management, compression observability,
//! runtime tuning, payment user blocks, and dashboard stats.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::RwLock;

use crate::api::payments::{is_admin_user, json_error, PaymentAccessPolicy, PaymentUserBlock};
use crate::auth_extractor::{verify_stepup_token, AuthUser, STEPUP_HEADER};
use crate::jobs::JobStatus;
use crate::state::AppState;
use wabidb::engine::wabi_store::WabiStore;

// ─── Policy Types ───────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RuntimeTuningConfig {
    #[serde(rename = "applyOnRestart")]
    pub apply_on_restart: bool,
    #[serde(rename = "threadPoolSize")]
    pub thread_pool_size: Option<i32>,
    #[serde(rename = "heavyProfilingEnabled")]
    pub heavy_profiling_enabled: bool,
    #[serde(rename = "heavyProfilingSampleRate")]
    pub heavy_profiling_sample_rate: f64,
}

impl Default for RuntimeTuningConfig {
    fn default() -> Self {
        Self {
            apply_on_restart: true,
            thread_pool_size: None,
            heavy_profiling_enabled: false,
            heavy_profiling_sample_rate: 0.1,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeskPosterBlock {
    pub id: String,
    pub kind: String,
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    #[serde(default)] pub url: Option<String>,
    #[serde(default)] pub role_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct FrontendAppMetadataPolicy {
    #[serde(default)]
    pub revision: u64,
    #[serde(rename = "displayName")]
    pub display_name: Option<String>,
    #[serde(rename = "iconUrl")]
    pub icon_url: Option<String>,
    #[serde(rename = "bannerUrl")]
    pub banner_url: Option<String>,
    #[serde(rename = "deskBackgroundUrl", default)]
    pub desk_background_url: Option<String>,
    #[serde(rename = "deskStillUrl", default)]
    pub desk_still_url: Option<String>,
    #[serde(rename = "accentColor")]
    pub accent_color: Option<String>,
    pub description: Option<String>,
    #[serde(rename = "deskWelcomeText", default)]
    pub desk_welcome_text: Option<String>,
    #[serde(rename = "deskHelpText", default)]
    pub desk_help_text: Option<String>,
    #[serde(rename = "deskHelpUrl", default)]
    pub desk_help_url: Option<String>,
    #[serde(rename = "deskHelpLabel", default)]
    pub desk_help_label: Option<String>,
    #[serde(rename = "deskPosterBlocks", default)]
    pub desk_poster_blocks: Vec<DeskPosterBlock>,
    #[serde(rename = "deskStartingRoomId", default)]
    pub desk_starting_room_id: Option<String>,
    #[serde(rename = "deskFocusedWelcome", default)]
    pub desk_focused_welcome: bool,
    pub tagline: Option<String>,
    #[serde(rename = "launchPageFallbackEnabled")]
    pub launch_page_fallback_enabled: bool,
    #[serde(rename = "brandProfile")]
    pub brand_profile: Option<String>,
}

impl Default for FrontendAppMetadataPolicy {
    fn default() -> Self {
        Self {
            revision: 0,
            display_name: None,
            icon_url: None,
            banner_url: None,
            desk_background_url: None,
            desk_still_url: None,
            accent_color: None,
            description: None,
            desk_welcome_text: None,
            desk_help_text: None,
            desk_help_url: None,
            desk_help_label: None,
            desk_poster_blocks: Vec::new(),
            desk_starting_room_id: None,
            desk_focused_welcome: false,
            tagline: None,
            launch_page_fallback_enabled: true,
            brand_profile: None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AuthPolicy {
    pub mode: String,
    #[serde(rename = "allowGuest")]
    pub allow_guest: bool,
    #[serde(rename = "allowRegister")]
    pub allow_register: bool,
    #[serde(rename = "emailVerifyRequired")]
    pub email_verify_required: bool,
}

impl Default for AuthPolicy {
    fn default() -> Self {
        Self {
            mode: "open".into(),
            // Guest access is off until the owner turns it on (question 1).
            allow_guest: false,
            allow_register: true,
            email_verify_required: false,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UploadLimitConfig {
    #[serde(rename = "perRoleBytes")]
    pub per_role_bytes: HashMap<String, Option<i64>>,
    #[serde(rename = "globalUploadCapBytes")]
    pub global_upload_cap_bytes: Option<i64>,
}

impl Default for UploadLimitConfig {
    fn default() -> Self {
        let mut per_role = HashMap::new();
        per_role.insert("new".into(), Some(10_485_760));
        per_role.insert("trusted".into(), Some(104_857_600));
        per_role.insert("moderator".into(), Some(536_870_912));
        per_role.insert("admin".into(), Some(1_073_741_824));
        per_role.insert("owner".into(), None);
        Self {
            per_role_bytes: per_role,
            global_upload_cap_bytes: Some(10_737_418_240i64),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DownloadLimitConfig {
    #[serde(rename = "perRoleBytes")]
    pub per_role_bytes: HashMap<String, Option<i64>>,
    #[serde(rename = "globalDownloadCapBytes")]
    pub global_download_cap_bytes: Option<i64>,
}

impl Default for DownloadLimitConfig {
    fn default() -> Self {
        let mut per_role = HashMap::new();
        per_role.insert("new".into(), Some(52_428_800));
        per_role.insert("trusted".into(), Some(524_288_000));
        per_role.insert("moderator".into(), Some(1_073_741_824));
        per_role.insert("admin".into(), Some(5_368_709_120i64));
        per_role.insert("owner".into(), None);
        Self {
            per_role_bytes: per_role,
            global_download_cap_bytes: Some(53_687_091_200i64),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CommunityNodeAccessPolicy {
    pub mode: String,
    #[serde(rename = "allowedUsers")]
    pub allowed_users: Vec<CommunityNodeAllowedUser>,
}

impl Default for CommunityNodeAccessPolicy {
    fn default() -> Self {
        Self {
            mode: "open".into(),
            allowed_users: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CommunityNodeAllowedUser {
    #[serde(rename = "userId")]
    pub user_id: i64,
    pub username: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CommunityNodeAnnouncementsPolicy {
    pub enabled: bool,
    #[serde(rename = "channelId")]
    pub channel_id: Option<String>,
    #[serde(rename = "onlineTemplate")]
    pub online_template: String,
    #[serde(rename = "offlineTemplate")]
    pub offline_template: String,
}

impl Default for CommunityNodeAnnouncementsPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            channel_id: None,
            online_template: "{node_id} is now online.".into(),
            offline_template: "{node_id} went offline.".into(),
        }
    }
}

// ─── Compression Types ──────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HttpTextCompressionConfig {
    pub enabled: bool,
    #[serde(rename = "minBytes")]
    pub min_bytes: u64,
    #[serde(rename = "brotliQuality")]
    pub brotli_quality: u32,
    #[serde(rename = "gzipLevel")]
    pub gzip_level: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UploadCompressionConfig {
    pub enabled: bool,
    #[serde(rename = "minBytes")]
    pub min_bytes: u64,
    #[serde(rename = "gzipLevel")]
    pub gzip_level: u32,
    #[serde(rename = "rolloutPercent")]
    pub rollout_percent: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AdminCompressionConfig {
    #[serde(rename = "httpTextCompression")]
    pub http_text_compression: HttpTextCompressionConfig,
    #[serde(rename = "uploadCompression")]
    pub upload_compression: UploadCompressionConfig,
}

impl Default for AdminCompressionConfig {
    fn default() -> Self {
        Self {
            http_text_compression: HttpTextCompressionConfig {
                enabled: true,
                min_bytes: 1024,
                brotli_quality: 4,
                gzip_level: 6,
            },
            upload_compression: UploadCompressionConfig {
                enabled: false,
                min_bytes: 10_485_760,
                gzip_level: 6,
                rollout_percent: 0,
            },
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CompressionCounters {
    #[serde(rename = "uploadCount")]
    pub upload_count: u64,
    #[serde(rename = "downloadCount")]
    pub download_count: u64,
    #[serde(rename = "uploadOriginalBytes")]
    pub upload_original_bytes: u64,
    #[serde(rename = "uploadStoredBytes")]
    pub upload_stored_bytes: u64,
    #[serde(rename = "downloadStoredBytes")]
    pub download_stored_bytes: u64,
    #[serde(rename = "downloadResponseBytes")]
    pub download_response_bytes: u64,
    #[serde(rename = "uploadStoredToOriginalRatio")]
    pub upload_stored_to_original_ratio: Option<f64>,
    #[serde(rename = "downloadResponseToStoredRatio")]
    pub download_response_to_stored_ratio: Option<f64>,
}

impl Default for CompressionCounters {
    fn default() -> Self {
        Self {
            upload_count: 0,
            download_count: 0,
            upload_original_bytes: 0,
            upload_stored_bytes: 0,
            download_stored_bytes: 0,
            download_response_bytes: 0,
            upload_stored_to_original_ratio: None,
            download_response_to_stored_ratio: None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct CompressionSummary {
    pub uploads: Vec<CompressionExtSummary>,
    pub downloads: Vec<CompressionExtSummary>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CompressionExtSummary {
    #[serde(rename = "fileExt")]
    pub file_ext: String,
    pub count: u64,
    #[serde(rename = "originalBytes")]
    pub original_bytes: u64,
    #[serde(rename = "storedBytes")]
    pub stored_bytes: u64,
    #[serde(rename = "responseBytes")]
    pub response_bytes: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct CompressionRecentSamples {
    pub uploads: Vec<Value>,
    pub downloads: Vec<Value>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ClientVideoCompression {
    pub counters: ClientVideoCounters,
    #[serde(rename = "summaryByRuntime")]
    pub summary_by_runtime: Vec<ClientVideoRuntimeSummary>,
    #[serde(rename = "topFailureCodes")]
    pub top_failure_codes: Vec<ClientVideoFailureCode>,
    #[serde(rename = "recentSamples")]
    pub recent_samples: Vec<Value>,
}

impl Default for ClientVideoCompression {
    fn default() -> Self {
        Self {
            counters: ClientVideoCounters::default(),
            summary_by_runtime: Vec::new(),
            top_failure_codes: Vec::new(),
            recent_samples: Vec::new(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ClientVideoCounters {
    #[serde(rename = "attemptCount")]
    pub attempt_count: u64,
    #[serde(rename = "successCount")]
    pub success_count: u64,
    #[serde(rename = "failureCount")]
    pub failure_count: u64,
    #[serde(rename = "cancelledCount")]
    pub cancelled_count: u64,
    #[serde(rename = "skippedCount")]
    pub skipped_count: u64,
    #[serde(rename = "timeoutCount")]
    pub timeout_count: u64,
    #[serde(rename = "notSmallerCount")]
    pub not_smaller_count: u64,
    #[serde(rename = "inputBytes")]
    pub input_bytes: u64,
    #[serde(rename = "outputBytes")]
    pub output_bytes: u64,
    #[serde(rename = "successRate")]
    pub success_rate: Option<f64>,
    #[serde(rename = "outputToInputRatio")]
    pub output_to_input_ratio: Option<f64>,
}

impl Default for ClientVideoCounters {
    fn default() -> Self {
        Self {
            attempt_count: 0,
            success_count: 0,
            failure_count: 0,
            cancelled_count: 0,
            skipped_count: 0,
            timeout_count: 0,
            not_smaller_count: 0,
            input_bytes: 0,
            output_bytes: 0,
            success_rate: None,
            output_to_input_ratio: None,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ClientVideoRuntimeSummary {
    pub runtime: String,
    pub count: u64,
    #[serde(rename = "successCount")]
    pub success_count: u64,
    #[serde(rename = "failureCount")]
    pub failure_count: u64,
    #[serde(rename = "cancelledCount")]
    pub cancelled_count: u64,
    #[serde(rename = "skippedCount")]
    pub skipped_count: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ClientVideoFailureCode {
    #[serde(rename = "failureCode")]
    pub failure_code: String,
    pub count: u64,
}

// ─── Runtime Guardrails Types ──────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RuntimeGuardrailsSnapshot {
    #[serde(rename = "uptimeSeconds")]
    pub uptime_seconds: u64,
    pub memory: MemorySnapshot,
    pub cpu: CpuSnapshot,
    #[serde(rename = "heavyProfiling")]
    pub heavy_profiling: HeavyProfilingSnapshot,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MemorySnapshot {
    #[serde(rename = "rssBytes")]
    pub rss_bytes: Option<u64>,
    #[serde(rename = "heapUsedBytes")]
    pub heap_used_bytes: Option<u64>,
    #[serde(rename = "heapTotalBytes")]
    pub heap_total_bytes: Option<u64>,
    #[serde(rename = "externalBytes")]
    pub external_bytes: Option<u64>,
    #[serde(rename = "arrayBuffersBytes")]
    pub array_buffers_bytes: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CpuSnapshot {
    #[serde(rename = "userMicros")]
    pub user_micros: Option<u64>,
    #[serde(rename = "systemMicros")]
    pub system_micros: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct HeavyProfilingSnapshot {
    pub enabled: bool,
    #[serde(rename = "eventLoopDelayP95Ms")]
    pub event_loop_delay_p95_ms: Option<f64>,
    #[serde(rename = "eventLoopDelayMaxMs")]
    pub event_loop_delay_max_ms: Option<f64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RuntimeTuningSnapshot {
    pub configured: RuntimeTuningConfig,
    #[serde(rename = "startupApplied")]
    pub startup_applied: RuntimeTuningConfig,
    #[serde(rename = "restartRequired")]
    pub restart_required: bool,
    pub effective: EffectiveTuning,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct EffectiveTuning {
    #[serde(rename = "uvThreadpoolSize")]
    pub uv_threadpool_size: Option<i32>,
    #[serde(rename = "heavyProfilingEnabled")]
    pub heavy_profiling_enabled: bool,
}

// ─── Stats Types ────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DashboardStatsResponse {
    pub overview: StatsOverview,
    /// Extended counters (registered/bot/active users, 24h-seen,
    /// channels-by-kind). Additive; older clients ignore it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extra: Option<Value>,
    #[serde(rename = "roleDistribution")]
    pub role_distribution: Vec<RoleDistEntry>,
    #[serde(rename = "statusDistribution")]
    pub status_distribution: Vec<StatusDistEntry>,
    #[serde(rename = "recentAudit")]
    pub recent_audit: Vec<Value>,
    #[serde(rename = "topUsers")]
    pub top_users: Vec<Value>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StatsOverview {
    #[serde(rename = "totalUsers")]
    pub total_users: u64,
    #[serde(rename = "onlineUsers")]
    pub online_users: u64,
    #[serde(rename = "bannedUsers")]
    pub banned_users: u64,
    #[serde(rename = "mutedUsers")]
    pub muted_users: u64,
    #[serde(rename = "totalChannels")]
    pub total_channels: u64,
    #[serde(rename = "totalRoles")]
    pub total_roles: u64,
    #[serde(rename = "totalEmojis")]
    pub total_emojis: u64,
    #[serde(rename = "totalMessages")]
    pub total_messages: u64,
    #[serde(rename = "totalAuditEntries")]
    pub total_audit_entries: u64,
    #[serde(rename = "openReports")]
    pub open_reports: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RoleDistEntry {
    pub role: String,
    pub count: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StatusDistEntry {
    pub status: String,
    pub count: u64,
}

// ─── Policy Storage ─────────────────────────────────────────────────────────

/// First-owner setup already holds the setup lock. Publish the chosen name
/// through the existing policy file; malformed existing state is never reset.
pub(crate) fn save_bootstrap_community_name(data_dir: &str, name: &str) -> anyhow::Result<()> {
    let mut store = PolicyStore::load(PathBuf::from(data_dir).join("admin_policies.json"));
    let mut metadata = store
        .get("frontend_app_metadata")?
        .unwrap_or_else(|| json!({}));
    let fields = metadata
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!("Invalid community metadata"))?;
    fields.insert("displayName".into(), json!(name));
    store.set("frontend_app_metadata".into(), metadata)
}

/// Who may join a server that is being claimed, saved under the same setup lock
/// and before its owner's account exists.
pub(crate) fn save_first_auth_policy(data_dir: &str, policy: &AuthPolicy) -> anyhow::Result<()> {
    PolicyStore::load(PathBuf::from(data_dir).join("admin_policies.json"))
        .set("auth_policy".into(), serde_json::to_value(policy)?)
}

/// What nobody may save: a way to join that this server does not have.
pub(crate) fn check_auth_policy(policy: &AuthPolicy) -> std::result::Result<(), &'static str> {
    if !matches!(policy.mode.as_str(), "open" | "invite" | "closed") || policy.email_verify_required {
        return Err("Email verification is not implemented; choose open, invite, or closed admission");
    }
    Ok(())
}

struct PolicyStore {
    path: PathBuf,
}

impl PolicyStore {
    fn load(path: PathBuf) -> Self {
        Self { path }
    }

    fn read(&self) -> anyhow::Result<HashMap<String, Value>> {
        match std::fs::read(&self.path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(error) => Err(error.into()),
        }
    }

    fn get(&self, key: &str) -> anyhow::Result<Option<Value>> {
        Ok(self.read()?.remove(key))
    }

    fn set(&mut self, key: String, value: Value) -> anyhow::Result<()> {
        use std::io::Write;
        // The same file is read by the public branding endpoints. No cache may
        // claim a publication that never reached disk, or hide a failed read.
        let mut next = self.read()?;
        next.insert(key, value);
        let bytes = serde_json::to_vec_pretty(&next)?;
        // A setting can hold more levels than a file is read with.
        serde_json::from_slice::<HashMap<String, Value>>(&bytes)?;
        let parent = self
            .path
            .parent()
            .ok_or_else(|| anyhow::anyhow!("Policy path has no parent"))?;
        #[cfg(unix)]
        let directory = std::fs::File::open(parent)?;
        let temporary = parent.join(format!(".admin-policies-{}.tmp", uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        let outcome = (|| -> anyhow::Result<()> {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temporary, &self.path)?;
            #[cfg(unix)]
            directory.sync_all()?;
            Ok(())
        })();
        if outcome.is_err() {
            // Only our unique, successfully created temporary file is removed.
            // A post-rename directory sync failure is an uncertain publication;
            // never truncate the target or attempt to roll it back.
            let _ = std::fs::remove_file(&temporary);
        }
        outcome
    }
}

fn policy_unavailable(error: &anyhow::Error) -> Response {
    tracing::error!(%error, "admin policy storage unavailable");
    json_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Server settings could not be read or published. Check the server logs before retrying.",
    )
}

#[cfg(test)]
mod policy_storage_tests {
    use super::*;

    #[test]
    fn publication_is_visible_to_independent_readers_and_preserves_other_keys() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("admin_policies.json");
        let mut first = PolicyStore::load(path.clone());
        let mut other = PolicyStore::load(path.clone());
        first
            .set("payments_access".into(), json!({"enabled":false}))
            .unwrap();
        other
            .set(
                "frontend_app_metadata".into(),
                json!({"displayName":"New identity"}),
            )
            .unwrap();
        assert_eq!(
            first.get("frontend_app_metadata").unwrap(),
            Some(json!({"displayName":"New identity"}))
        );
        assert_eq!(
            other.get("payments_access").unwrap(),
            Some(json!({"enabled":false}))
        );
        assert_eq!(
            crate::api::public::load_frontend_metadata_policy(directory.path().to_str().unwrap())
                ["displayName"],
            "New identity"
        );
        assert_eq!(
            std::fs::read_dir(directory.path()).unwrap().count(),
            1,
            "no temporary-file leftovers"
        );
    }

    #[test]
    fn corrupt_policy_is_not_empty_and_publication_never_overwrites_it() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("admin_policies.json");
        for bytes in [b"{broken".as_slice(), b"[]".as_slice(), b"null".as_slice()] {
            std::fs::write(&path, bytes).unwrap();
            let mut store = PolicyStore::load(path.clone());
            assert!(store.get("frontend_app_metadata").is_err());
            assert!(store
                .set(
                    "frontend_app_metadata".into(),
                    json!({"displayName":"Lost"})
                )
                .is_err());
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
    }

    #[test]
    fn what_is_written_can_be_read_again() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = PolicyStore::load(directory.path().join("admin_policies.json"));
        store.set("payments_access".into(), json!({"enabled":true})).unwrap();
        let levels = |count: usize| (0..count).fold(json!({}), |inside, _| json!({ "a": inside }));
        assert!(store.set("runtime_tuning".into(), levels(127)).is_err());
        assert_eq!(store.get("payments_access").unwrap(), Some(json!({"enabled":true})));
        store.set("runtime_tuning".into(), levels(100)).unwrap();
        assert_eq!(store.get("runtime_tuning").unwrap(), Some(levels(100)));
    }

    #[test]
    fn a_failed_write_has_no_cached_success_and_can_be_retried() {
        let directory = tempfile::tempdir().unwrap();
        let parent = directory.path().join("not-created-yet");
        let mut store = PolicyStore::load(parent.join("admin_policies.json"));
        assert!(store
            .set(
                "frontend_app_metadata".into(),
                json!({"displayName":"Unpublished"})
            )
            .is_err());
        assert_eq!(store.get("frontend_app_metadata").unwrap(), None);
        std::fs::create_dir(&parent).unwrap();
        store
            .set(
                "frontend_app_metadata".into(),
                json!({"displayName":"Published"}),
            )
            .unwrap();
        assert_eq!(
            store.get("frontend_app_metadata").unwrap(),
            Some(json!({"displayName":"Published"}))
        );
    }
}

// ─── Query param types ──────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct UserBlockQuery {
    #[serde(rename = "workspaceId")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateBlockInput {
    #[serde(rename = "userId")]
    pub user_id: i64,
    pub reason: Option<String>,
    #[serde(rename = "expiresAt")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct SavePolicyInput {
    #[serde(flatten)]
    pub config: Value,
}

// ─── Policy Key → Default Map ───────────────────────────────────────────────

fn policy_default(key: &str) -> Value {
    match key {
        "payments_access" => serde_json::to_value(PaymentAccessPolicy::default()).unwrap(),
        "runtime_tuning" => serde_json::to_value(RuntimeTuningConfig::default()).unwrap(),
        "frontend_app_metadata" => {
            serde_json::to_value(FrontendAppMetadataPolicy::default()).unwrap()
        }
        "auth_policy" => serde_json::to_value(AuthPolicy::default()).unwrap(),
        "upload_limits" => serde_json::to_value(UploadLimitConfig::default()).unwrap(),
        "download_limits" => serde_json::to_value(DownloadLimitConfig::default()).unwrap(),
        "community_node_access" => {
            serde_json::to_value(CommunityNodeAccessPolicy::default()).unwrap()
        }
        "community_node_announcements" => {
            serde_json::to_value(CommunityNodeAnnouncementsPolicy::default()).unwrap()
        }
        "translator_assist" => json!({ "communityTranslatorUrl": "", "label": "" }),
        "staff_peer_actions" => json!({ "adminsOnAdmins": false }),
        "ai_space_marking" => json!({ "adminsMayMark": true }),
        "channel_deletion" => json!({ "adminsMayDelete": false }),
        "account_names" => json!({ "refuseLookAlikes": true }),
        "guest_access_opening" => json!({ "adminsMayOpen": false }),
        "upload_links" => super::upload_links::defaults(),
        "bot_blob_downloads" => json!({ "botsMayDownload": true }),
        "erase_deleted_message_files" => json!({ "eraseFromDisk": false }),
        "bots_paused" => json!({ "paused": false }),
        "bot_activity_log" => json!({ "keepPrivateChatIds": false }),
        "bot_wake" => json!({ "ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": false }),
        "member_ai_placement" => json!({ "membersMayPlace": true }),
        "ai_conversation_limits" => json!(crate::bot_conversation::Limits::DEFAULT),
        "bot_surface_limits" => json!(crate::bot_surface_limits::Limits::DEFAULT),
        crate::upload_share::KEY => json!(crate::upload_share::Share::DEFAULT),
        "safety_rules_for_admins" => json!({ "mode": "skip" }),
        "guest_profile_images" => json!({ "guestImagesAllowed": true }),
        "call_helper_machines" => json!({ "adminsMayAdd": true }),
        "guest_default_media" => json!({ "avatarUrl": "", "bannerUrl": "" }),
        "report_handling" => json!({ "moderatorsHandle": true }),
        "reference_desk_visibility" => json!({ "beforeSignIn": true }),
        _ => json!({}),
    }
}

/// Validate the Translator Assist community endpoint policy and return its
/// normalized form. The server only advertises this URL to members; it never
/// fetches or proxies it (translation stays client-direct, so no SSRF surface).
pub(crate) fn normalize_translator_assist_policy(config: &Value) -> Result<Value, &'static str> {
    let obj = config.as_object().ok_or("Invalid translator policy")?;
    for key in obj.keys() {
        if key != "communityTranslatorUrl" && key != "label" {
            return Err("Unknown translator policy field");
        }
    }
    let url = match obj.get("communityTranslatorUrl") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => value.trim().to_string(),
        Some(_) => return Err("communityTranslatorUrl must be a string"),
    };
    if !url.is_empty() {
        if url.len() > 2048 {
            return Err("Community translator URL is too long");
        }
        let uri = url
            .parse::<axum::http::Uri>()
            .map_err(|_| "Community translator URL must be a full https URL")?;
        let host_ok = uri.host().is_some_and(|host| !host.is_empty());
        let has_userinfo = uri.authority().is_some_and(|a| a.as_str().contains('@'));
        if uri.scheme_str() != Some("https") || !host_ok || has_userinfo || url.contains('#') {
            return Err("Community translator URL must be a full https URL");
        }
    }
    let label = match obj.get("label") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => value.trim().to_string(),
        Some(_) => return Err("label must be a string"),
    };
    if label.chars().count() > 60 || label.chars().any(char::is_control) {
        return Err("Translator label must be at most 60 characters");
    }
    Ok(json!({ "communityTranslatorUrl": url, "label": label }))
}

/// Member-visible, read-only Translator Assist configuration. Requires an
/// authenticated member; the server never contacts the advertised endpoint.
pub async fn member_translator_config(
    _auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> Response {
    let store = PolicyStore::load(PathBuf::from(&state.config.data_dir).join("admin_policies.json"));
    let config = match store.get("translator_assist") {
        Ok(value) => value.unwrap_or_else(|| policy_default("translator_assist")),
        Err(error) => return policy_unavailable(&error),
    };
    let config = normalize_translator_assist_policy(&config)
        .unwrap_or_else(|_| policy_default("translator_assist"));
    Json(config).into_response()
}

/// What "Start again" writes in the place of a damaged `admin_policies.json`:
/// for every rule in it the same strict side the server already takes while the
/// file cannot be read. Nobody new may join, bots stay paused, and nothing is
/// handed to admins; the owner then opens what they want. Settings that are no
/// rule (names, pictures, texts) are gone and start empty.
fn strict_policies(actor: i64, at: &str) -> serde_json::Map<String, Value> {
    let rules = [
        ("auth_policy", json!({ "mode": "closed", "allowGuest": false, "allowRegister": false, "emailVerifyRequired": false })),
        ("staff_peer_actions", json!({ "adminsOnAdmins": false })),
        ("ai_space_marking", json!({ "adminsMayMark": false })),
        ("channel_deletion", json!({ "adminsMayDelete": false })),
        ("account_names", json!({ "refuseLookAlikes": true })),
        ("guest_access_opening", json!({ "adminsMayOpen": false })),
        ("bot_blob_downloads", json!({ "botsMayDownload": false })),
        ("erase_deleted_message_files", json!({ "eraseFromDisk": false })),
        ("bots_paused", json!({ "paused": true })),
        ("bot_activity_log", json!({ "keepPrivateChatIds": false })),
        ("bot_wake", json!({ "ownerBotsWakeEachOther": false, "memberAisWakeOwnerBots": false })),
        ("member_ai_placement", json!({ "membersMayPlace": false })),
        ("ai_conversation_limits", json!(crate::bot_conversation::Limits::STRICT)),
        ("bot_surface_limits", json!(crate::bot_surface_limits::Limits::STRICT)),
        (crate::upload_share::KEY, json!(crate::upload_share::Share::DEFAULT)),
        ("safety_rules_for_admins", json!({ "mode": "block" })),
        ("guest_profile_images", json!({ "guestImagesAllowed": false })),
        ("call_helper_machines", json!({ "adminsMayAdd": false })),
        ("report_handling", json!({ "moderatorsHandle": false })),
        ("reference_desk_visibility", json!({ "beforeSignIn": false })),
        // Used only when the database holds no payment rule.
        ("payments_access", serde_json::to_value(PaymentAccessPolicy { enabled: false, ..Default::default() }).unwrap()),
    ];
    rules
        .into_iter()
        .map(|(key, mut value)| {
            if !matches!(key, "auth_policy" | "payments_access") {
                value["changedBy"] = json!(actor);
                value["changedAt"] = json!(at);
            }
            (key.to_string(), value)
        })
        .collect()
}

/// Of the files that cannot be read, those `start_file_again` can replace.
pub(super) fn can_start_again(state: &AppState, unreadable: &[&'static str]) -> Vec<&'static str> {
    unreadable
        .iter()
        .copied()
        .filter(|name| state.seen_files.waits_for(name) || *name == "admin_policies.json" || (*name == "blacklist.txt" && bans_unknown(state)))
        .collect()
}

fn bans_unknown(state: &AppState) -> bool {
    state.blacklist.try_read().is_ok_and(|bans| bans.as_ref().is_some_and(|bans| bans.is_unknown()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StartAgainInput {
    file: String,
}

/// POST /server-rules/start-again: the owner's way out of a damaged file that
/// otherwise only somebody at the server machine could repair. Asks for the
/// password again. A copy of the damaged file is kept beside the new one.
/// A file that can be read is left alone (409).
async fn start_file_again(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Extension(store): Extension<Arc<RwLock<PolicyStore>>>,
    request: axum::extract::Request,
) -> Response {
    let actor = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(actor).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can start a settings file again");
    }
    let input = match <Json<StartAgainInput> as axum::extract::FromRequest<()>>::from_request(request, &()).await {
        Ok(Json(input)) => input,
        Err(rejection) => return rejection.into_response(),
    };
    // Again after the body: the ownership may have moved while it arrived.
    if !state.is_owner(actor).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can start a settings file again");
    }
    let own_way = ["admin_policies.json", "blacklist.txt"].contains(&input.file.as_str());
    if !own_way && !crate::seen_files::can_be_missed(&input.file) {
        return json_error(StatusCode::NOT_FOUND, "This file cannot be started again from here");
    }
    if let Err(refusal) = require_fresh_stepup(&headers, &state, actor).await {
        return refusal;
    }
    let nothing_to_do = || json_error(StatusCode::CONFLICT, "This file can be read; there is nothing to start again");
    let waits = state.seen_files.waits_for(&input.file);
    if !own_way && !waits {
        return nothing_to_do();
    }
    // The last step for each of them: the server waits no longer.
    let go_on = async || -> std::result::Result<(), Response> {
        if !waits {
            return Ok(());
        }
        use crate::api::retention_policy::{go_on_without_old_file, look_at_old_file, OLD_FILE};
        use crate::moved_files;
        let (data_dir, seen) = (&state.config.data_dir, &state.seen_files);
        let gone_on = if input.file == OLD_FILE {
            go_on_without_old_file(&state.wdb, data_dir, seen).await
        } else {
            moved_files::go_on_without(&state.wdb, data_dir, seen, &input.file).await
        };
        gone_on.map_err(|error| {
            // The owner is told what to do, not only the log.
            if state.seen_files.is_put_back(&input.file) {
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "This file was put back while the server runs. Restart the server so that it is read");
            }
            if input.file == OLD_FILE && look_at_old_file(data_dir).is_err() || !moved_files::can_be_read(data_dir, &input.file) {
                return json_error(StatusCode::SERVICE_UNAVAILABLE, "There is a file with this name, but it cannot be read. Put a good one in its place, or take it away, and try again");
            }
            policy_unavailable(&error)
        })?;
        if let Some(bans) = state.get_blacklist().await {
            bans.hold(state.seen_files.is_waiting());
        }
        // Everybody may come in again, also through private access.
        crate::api::tailcat::refresh_private_access(&state.tailcat);
        tracing::warn!(actor, file = %input.file, "the owner said that the server goes on without this missing file");
        Ok(())
    };
    if !own_way {
        if let Err(refusal) = go_on().await {
            return refusal;
        }
        return Json(json!({ "file": input.file, "startedAgain": true })).into_response();
    }
    if input.file == "blacklist.txt" {
        let Some(bans) = state.get_blacklist().await else { return nothing_to_do() };
        match bans.nobody_is_banned().await {
            Ok(true) => {}
            Ok(false) if !waits => return nothing_to_do(),
            Ok(false) => {}
            Err(error) => return policy_unavailable(&error),
        }
        if let Err(refusal) = go_on().await {
            return refusal;
        }
        crate::api::tailcat::refresh_private_access(&state.tailcat);
        tracing::warn!(actor, "the owner said that nobody is banned; the empty blacklist.txt was replaced");
        return Json(json!({ "file": input.file, "startedAgain": true })).into_response();
    }
    {
        let guard = store.write().await;
        let reason = match crate::sidecar_store::read::<serde_json::Map<String, Value>>(&guard.path) {
            Ok(_) if !waits => return nothing_to_do(),
            Ok(_) => "it was missing when the server started".into(),
            Err(reason) => reason,
        };
        let fresh = strict_policies(actor, &chrono::Utc::now().to_rfc3339());
        let bytes = match serde_json::to_vec_pretty(&fresh) {
            Ok(bytes) => bytes,
            Err(error) => return policy_unavailable(&error.into()),
        };
        let write = || crate::sidecar_store::write_whole(&guard.path, &bytes);
        let written = if guard.path.exists() {
            crate::sidecar_store::replacing_damaged(&guard.path, &reason, write, |error| error)
        } else {
            write()
        };
        if let Err(error) = written {
            return policy_unavailable(&error.into());
        }
    }
    if let Err(refusal) = go_on().await {
        return refusal;
    }
    state.sync_name_rule().await;
    tracing::warn!(actor, "the owner started admin_policies.json again: joining is closed and bots are paused until they are opened again");
    if let Some(io) = state.socket_io() {
        // Everybody's app reads the settings it shows again. No value is sent.
        for event in ["bots-paused-updated", "staff-peer-actions-updated", "ai-space-marking-updated", "channel-deletion-policy-updated", "account-names-updated"] {
            let _ = io.broadcast().emit(event, &json!({})).await;
        }
    }
    Json(json!({ "file": input.file, "startedAgain": true })).into_response()
}

fn is_valid_policy_key(key: &str) -> bool {
    matches!(
        key,
        "payments_access"
            | "runtime_tuning"
            | "frontend_app_metadata"
            | "auth_policy"
            | "upload_limits"
            | "download_limits"
            | "community_node_access"
            | "community_node_announcements"
            | "translator_assist"
            | "staff_peer_actions"
            | "ai_space_marking"
            | "channel_deletion"
            | "account_names"
            | "guest_access_opening"
            | "bot_blob_downloads"
            | "erase_deleted_message_files"
            | "bots_paused"
            | "bot_activity_log"
            | "bot_wake"
            | "member_ai_placement"
            | "ai_conversation_limits"
            | "bot_surface_limits"
            | "upload_share"
            | "safety_rules_for_admins"
            | "guest_profile_images"
            | "guest_default_media"
            | "call_helper_machines"
            | "upload_links"
            | "report_handling"
            | "reference_desk_visibility"
    )
}

/// The only body the owner may send for `staff_peer_actions`; who changed it
/// and when are filled in by the server.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StaffPeerActionsInput {
    admins_on_admins: bool,
}

/// The only body the owner may send for `ai_space_marking`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AiSpaceMarkingInput {
    admins_may_mark: bool,
}

/// The only body the owner may send for `channel_deletion`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ChannelDeletionInput {
    admins_may_delete: bool,
}

/// The only body the owner may send for `account_names`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AccountNamesInput {
    refuse_look_alikes: bool,
}

/// The only body the owner may send for `bot_blob_downloads`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BotBlobDownloadsInput {
    bots_may_download: bool,
}

/// The only body the owner may send for `erase_deleted_message_files`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EraseDeletedMessageFilesInput {
    erase_from_disk: bool,
}

/// The only body the owner may send for `bots_paused`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BotsPausedInput {
    paused: bool,
}

/// The only body the owner may send for `bot_activity_log`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BotActivityLogInput {
    keep_private_chat_ids: bool,
}

/// The two switches of `bot_wake`, by the names they are saved under.
const BOT_WAKE_SWITCHES: [&str; 2] = ["ownerBotsWakeEachOther", "memberAisWakeOwnerBots"];

/// What is stored for `bot_wake`, with a switch that an older server did not know at
/// its usual value.
fn whole_bot_wake(stored: Option<Value>) -> Value {
    let mut whole = stored.unwrap_or_else(|| policy_default("bot_wake"));
    if let Some(fields) = whole.as_object_mut() {
        fields.entry(BOT_WAKE_SWITCHES[1]).or_insert(json!(false));
    }
    whole
}

/// The only body the owner may send for `member_ai_placement`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MemberAiPlacementInput {
    members_may_place: bool,
}

/// The only body the owner may send for `call_helper_machines`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CallHelperMachinesInput {
    admins_may_add: bool,
}

/// The only body the owner may send for `safety_rules_for_admins`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SafetyRulesForAdminsInput {
    mode: crate::state::SafetyAdminMode,
}

/// The only body the owner may send for `guest_profile_images`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GuestProfileImagesInput {
    guest_images_allowed: bool,
}

/// The only body an admin may send for `guest_default_media`; null or an empty
/// text clears a picture.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GuestDefaultMediaInput {
    #[serde(default)]
    avatar_url: Value,
    #[serde(default)]
    banner_url: Value,
}

/// The body `{<field>: true|false}` and nothing else.
fn only_switch(body: &Value, field: &str) -> Option<bool> {
    body.as_object().filter(|fields| fields.len() == 1)?.get(field)?.as_bool()
}

/// Turning a sensitive owner setting on needs a password step-up the owner
/// made in the last two minutes.
pub(super) async fn require_fresh_stepup(headers: &axum::http::HeaderMap, state: &AppState, actor: i64) -> Result<(), Response> {
    let Some(token) = headers.get(STEPUP_HEADER).and_then(|v| v.to_str().ok()) else {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Step-up authentication required: present an X-Stepup-Token from POST /api/auth/stepup",
        ));
    };
    if let Err(e) = verify_stepup_token(state, token, actor).await {
        return Err(json_error(StatusCode::UNAUTHORIZED, &e.to_string()));
    }
    let fresh = match crate::auth_extractor::decode_token(token, &state.config.jwt_secret).await {
        Ok(claims) => {
            chrono::Utc::now().timestamp() - crate::auth_extractor::stepup_made_at(claims.iat, claims.exp) <= 120
        },
        Err(_) => false,
    };
    if !fresh {
        return Err(json_error(StatusCode::UNAUTHORIZED, "Confirm your password again to turn this on"));
    }
    Ok(())
}

// ─── Routes ─────────────────────────────────────────────────────────────────

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    let data_dir = state.config.data_dir.clone();
    let policy_store = Arc::new(RwLock::new(PolicyStore::load(
        PathBuf::from(&data_dir).join("admin_policies.json"),
    )));

    Router::new()
        .route("/policies/{key}", get(get_policy).post(save_policy))
        .route("/bots-paused/waiting", get(bots_paused_waiting))
        .route("/compression-config", get(get_compression_config))
        .route("/compression-metrics", get(get_compression_metrics))
        .route(
            "/compression-metrics/reset",
            post(reset_compression_metrics),
        )
        .route("/runtime-guardrails", get(get_runtime_guardrails))
        .route("/network-health", get(super::network_health::get))
        .route("/server-rules", get(super::server_rules::get))
        .route("/server-rules/start-again", post(start_file_again))
        .route(
            "/payments/blocks",
            get(list_payment_blocks).post(create_payment_block),
        )
        .route("/payments/blocks/{user_id}", delete(clear_payment_block))
        .route("/stats", get(get_dashboard_stats))
        .route("/revoke/user", post(revoke_user))
        .route("/guests/{user_id}/end", post(end_guest_visit))
        .route("/revoke/all", post(revoke_all))
        .route("/revoke/token", post(revoke_token))
        .route("/transfer-ownership", post(transfer_ownership))
        .route("/recovery-codes", get(unused_recovery_codes).post(recovery_codes))
        .route("/users/reset-password", post(reset_user_password))
        .route("/users/password-resets", get(super::staff_resets::list))
        .route("/users/clear-login-lockout", post(clear_login_lockout))
        .route("/users/name-clashes", get(list_name_clashes))
        .route("/uploads/revoke", post(revoke_upload))
        .route("/uploads", get(list_uploads))
        .route("/jobs/dead-lettered", get(list_dead_lettered))
        .route("/jobs/{job_id}/requeue", post(requeue_job))
        .layer(axum::Extension(policy_store))
        .with_state(state)
}

// ─── Job-queue dead-letter admin (P1/W2) ────────────────────────────────────

/// List quarantined (dead-lettered) jobs for admin inspection.
async fn list_dead_lettered(
    headers: axum::http::HeaderMap,
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, Response> {
    let caller = admin_auth(&headers, &state).await?;
    let jobs = crate::api::jobs::jobs_visible_to(
        &state,
        caller,
        state
            .job_queue
            .list_jobs(Some(JobStatus::DeadLettered))
            .await,
    )
    .await
    .map_err(|_| json_error(StatusCode::SERVICE_UNAVAILABLE, "jobs could not be checked"))?;
    let out: Vec<serde_json::Value> = jobs
        .iter()
        .map(|j| {
            serde_json::json!({
                "jobId": j.job_id,
                "kind": j.kind,
                "status": j.status,
                "retryCount": j.retry_count,
                "maxRetries": j.max_retries,
                "assignedNodeId": j.assigned_node_id,
                "createdAt": j.created_at,
                "completedAt": j.completed_at,
                "errorMessage": j.error_message,
                // Payload included: inspection is the point of the DLQ.
                "payload": j.payload,
            })
        })
        .collect();
    Ok(Json(serde_json::json!({ "jobs": out })))
}

/// Requeue a dead-lettered job: resets retry_count and returns it to Pending.
async fn requeue_job(
    headers: axum::http::HeaderMap,
    State(state): State<Arc<AppState>>,
    Path(job_id): Path<String>,
) -> Result<Response, Response> {
    let caller = admin_auth(&headers, &state).await?;
    match crate::api::jobs::job_id_hidden_from(&state, caller, &job_id).await {
        Ok(false) => {}
        Ok(true) => return Err(json_error(StatusCode::NOT_FOUND, "job not found")),
        Err(_) => {
            return Err(json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "jobs could not be checked",
            ))
        }
    }
    match state.job_queue.requeue_job(&job_id).await {
        Ok(job) => Ok(Json(serde_json::json!({
            "jobId": job.job_id,
            "status": job.status,
            "retryCount": job.retry_count,
        }))
        .into_response()),
        Err(crate::jobs::JobQueueError::JobNotFound) => {
            Err(json_error(StatusCode::NOT_FOUND, "job not found"))
        }
        Err(crate::jobs::JobQueueError::NotClaimable) => Err(json_error(
            StatusCode::CONFLICT,
            "job is not dead-lettered; requeue only applies to quarantined jobs",
        )),
        Err(e) => Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            &e.to_string(),
        )),
    }
}

// ─── Public user directory (GET /api/users) ────────────────────────────────

/// One row of the user directory consumed by the business kanban board /
/// task panels (`RegisteredUser` in the frontend).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredUserRow {
    pub user_id: i64,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_picture: Option<String>,
    pub color: String,
}

/// GET /api/users — list registered users for assignee pickers.
///
/// Any authenticated client may list the user directory; it only exposes the
/// same fields already broadcast over the presence socket (username, avatar,
/// color). A guest gets only itself and the people in rooms it has joined. Returns a JSON array (never the SPA HTML
/// fallthrough) so the frontend's `response.json()` does not throw.
pub async fn list_users(
    auth: AuthUser,
    State(state): State<Arc<AppState>>,
) -> crate::error::Result<Json<Vec<RegisteredUserRow>>> {
    let mut users = state.wdb.list_users().await?;
    if crate::guest_visibility::is_guest_viewer(&state, auth.user_id, auth.is_guest).await {
        let visible = crate::guest_visibility::guest_visible_user_ids(&state, auth.user_id).await?;
        users.retain(|user| visible.contains(&(user.user_id as i64)));
    }
    // A guest who is not here is nobody to pick; their place only waits for them.
    let mut here = crate::socketio::people_here(&state).await;
    here.insert(auth.user_id);
    users.retain(|user| !crate::guest_departure::is_guest_row(user) || here.contains(&(user.user_id as i64)));
    let guest_media = state.guest_media_policy().await;
    Ok(Json(
        users
            .into_iter()
            .map(|u| RegisteredUserRow {
                user_id: u.user_id as i64,
                username: u.username,
                profile_picture: if u.password_hash.is_empty() {
                    guest_media.picture(u.profile_picture)
                } else {
                    u.profile_picture
                },
                color: u.color,
            })
            .collect(),
    ))
}

// ─── Admin user password reset / lockout ───────────────────────────────────

#[derive(Debug, Deserialize)]
struct ResetUserPasswordRequest {
    #[serde(rename = "targetUserId")]
    target_user_id: i64,
    #[serde(rename = "newPassword")]
    new_password: String,
    // Older clients may send false; true cannot be honored without a real
    // must-change-password workflow and must not report a temporary reset.
    temporary: Option<bool>,
}

/// Whose password a staff member may reset, and so whose wrong-password counts
/// they may clear: not their own, never the owner's, and only somebody they
/// outrank.
async fn may_reset_password_of(state: &AppState, actor: i64, target: i64) -> Result<(), Response> {
    if target == actor {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Use your account password settings to change your own password",
        ));
    }
    if state.is_owner(target).await {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "The server owner's password cannot be reset here",
        ));
    }
    if !state.is_owner(actor).await && !state.outranks(actor, target).await {
        return Err(json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can reset another administrator's password",
        ));
    }
    match state.wdb.get_user_role("default-workspace", target as u64).await {
        Ok(Some(role)) if role == "Owner" => Err(json_error(
            StatusCode::FORBIDDEN,
            "The server owner's password cannot be reset here",
        )),
        Err(error) => {
            tracing::error!("Cannot authorize password reset target: {error}");
            Err(json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Account permissions are unavailable; password was not changed",
            ))
        }
        _ => Ok(()),
    }
}

/// POST /api/admin/users/reset-password — admin forcibly sets a new password
/// for a registered user. Revokes all existing tokens for the target so stale
/// sessions cannot linger. Requires the caller's own step-up token
/// (`X-Stepup-Token`), like the other account-takeover-capable admin actions.
async fn reset_user_password(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(req): Json<ResetUserPasswordRequest>,
) -> Response {
    let actor = match admin_auth_stepup_user(&headers, &state).await {
        Ok(auth) => auth,
        Err(response) => return response,
    };
    let actor_id = actor.user_id;
    if req.target_user_id <= 0 {
        return json_error(StatusCode::BAD_REQUEST, "A valid target user is required");
    }
    if let Err(refused) = may_reset_password_of(&state, actor_id, req.target_user_id).await {
        return refused;
    }
    if req.temporary == Some(true) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Temporary passwords are not supported; use a permanent password reset",
        );
    }
    if let Err(error) = super::auth::validate_new_password(&req.new_password) {
        return error.into_response();
    }
    let user_row = match state.wdb.get_user(req.target_user_id as u64).await {
        Ok(Some(u)) => u,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "User not found"),
        Err(e) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("get_user failed: {e}"),
            )
        }
    };
    if user_row.password_hash.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "Target account is guest-only; it has no password to reset",
        );
    }
    if state.bot_registry.is_bot(req.target_user_id as u64).await {
        return json_error(StatusCode::FORBIDDEN, "Manage bot credentials through the owner bot settings");
    }
    let proof = match state.password_proof(&actor, req.target_user_id).await {
        Ok(proof) => proof,
        Err(error) => return error.into_response(),
    };
    let password_hash = match bcrypt::hash(&req.new_password, bcrypt::DEFAULT_COST) {
        Ok(h) => h,
        Err(e) => {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("password hashing failed: {e}"),
            )
        }
    };
    // Recorded before the password changes (question 10): a reset that cannot
    // be recorded does not happen.
    match super::staff_resets::reset_recorded(&state, actor, req.target_user_id, proof, password_hash)
        .await
    {
        Ok(()) => {}
        Err(super::staff_resets::RecordedResetError::NotRecorded) => {
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "The reset could not be recorded; the password was not changed",
            );
        }
        Err(super::staff_resets::RecordedResetError::Refused(error)) => {
            return error.into_response();
        }
    }
    // The member may have been typing the password they forgot.
    forget_wrong_passwords(&state, &user_row);
    Json(json!({ "success": true })).into_response()
}

fn forget_wrong_passwords(state: &AppState, user: &wabidb::domain::User) {
    let names: Vec<&str> = std::iter::once(user.username.as_str()).chain(user.handle.as_deref()).collect();
    state.login_guard.clear_account(user.user_id as i64, &names);
}

#[derive(Debug, Deserialize)]
struct ClearLoginLockoutRequest {
    #[serde(rename = "targetUserId")]
    target_user_id: i64,
}

#[derive(Debug, Deserialize)]
struct RevokeUploadRequest {
    filename: String,
    /// The owner's confirm of the DM or group a file is stored in, when the
    /// owner is not in it (Question 27). Without it such a revoke answers 409.
    #[serde(default, rename = "confirmConversationId")]
    confirm_conversation_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ListUploadsQuery {
    #[serde(default)]
    channel_id: Option<String>,
}

/// POST /api/admin/users/clear-login-lockout — forget the wrong passwords
/// counted for one account, from every address and on every sign-in. The same
/// rank rule as a password reset. Nobody clears their own: a stolen admin
/// session could otherwise guess at the step-up password for ever.
async fn clear_login_lockout(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(req): Json<ClearLoginLockoutRequest>,
) -> Response {
    let actor = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if req.target_user_id <= 0 {
        return json_error(StatusCode::BAD_REQUEST, "A valid target user is required");
    }
    if let Err(refused) = may_reset_password_of(&state, actor, req.target_user_id).await {
        return refused;
    }
    let user = match state.wdb.get_user(req.target_user_id as u64).await {
        Ok(Some(user)) => user,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "User not found"),
        Err(error) => {
            tracing::error!("Cannot read the account to clear its login counts: {error}");
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, "The account could not be read");
        }
    };
    let guard = &state.login_guard;
    match guard.admit(guard.clearing(actor, req.target_user_id)) {
        Ok(cleared) => cleared.wrong(),
        Err(wait) => {
            let mut refused = json_error(
                StatusCode::TOO_MANY_REQUESTS,
                "You cleared this account's wrong passwords several times already. Wait a while, then try again.",
            );
            refused.headers_mut().insert(axum::http::header::RETRY_AFTER, wait.0.into());
            return refused;
        }
    }
    forget_wrong_passwords(&state, &user);
    Json(json!({ "success": true, "cleared": true })).into_response()
}

// ─── Auth helpers ───────────────────────────────────────────────────────────

pub(crate) async fn admin_auth(
    headers: &axum::http::HeaderMap,
    state: &Arc<AppState>,
) -> Result<i64, Response> {
    Ok(admin_auth_user(headers, state).await?.user_id)
}

async fn admin_auth_user(
    headers: &axum::http::HeaderMap,
    state: &Arc<AppState>,
) -> Result<crate::auth_extractor::AuthUser, Response> {
    let auth = crate::api::payments::authenticate_account(headers, state).await?;
    if auth.is_guest || !is_admin_user(auth.user_id, state).await {
        return Err(json_error(StatusCode::FORBIDDEN, "Admin access required"));
    }
    Ok(auth)
}

/// Like `admin_auth`, but also requires a valid step-up token in the
/// `X-Stepup-Token` header (obtained from `POST /api/auth/stepup` after
/// re-entering the password). Used to gate destructive admin operations so a
/// stolen long-lived bearer token cannot, by itself, take over the server.
async fn admin_auth_stepup(
    headers: &axum::http::HeaderMap,
    state: &Arc<AppState>,
) -> Result<i64, Response> {
    Ok(admin_auth_stepup_user(headers, state).await?.user_id)
}

async fn admin_auth_stepup_user(
    headers: &axum::http::HeaderMap,
    state: &Arc<AppState>,
) -> Result<crate::auth_extractor::AuthUser, Response> {
    let auth = match admin_auth_user(headers, state).await {
        Ok(auth) => auth,
        Err(resp) => return Err(resp),
    };
    let Some(token) = headers.get(STEPUP_HEADER).and_then(|v| v.to_str().ok()) else {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "Step-up authentication required: present an X-Stepup-Token from POST /api/auth/stepup",
        ));
    };
    if let Err(e) = verify_stepup_token(state, token, auth.user_id).await {
        return Err(json_error(StatusCode::UNAUTHORIZED, &e.to_string()));
    }
    Ok(auth)
}

// ─── Policy Handlers ────────────────────────────────────────────────────────

async fn get_policy(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Path(key): Path<String>,
    Extension(store): Extension<Arc<RwLock<PolicyStore>>>,
) -> Response {
    if let Err(resp) = admin_auth(&headers, &state).await {
        return resp;
    }
    if !is_valid_policy_key(&key) {
        return json_error(
            StatusCode::NOT_FOUND,
            &format!("Unknown policy key: {}", key),
        );
    }
    if key == "upload_links" {
        return Json(super::upload_links::settings_view(&state)).into_response();
    }
    let defaults = policy_default(&key);
    if key == "payments_access" {
        let admission = match crate::api::payments::admit_payment_admin(&headers, &state).await {
            Ok(admission) => admission,
            Err(response) => return response,
        };
        let operation_state = state.clone();
        return admission.run(&operation_state, async move {
            match crate::api::payments::load_access_policy(&state, true).await {
                Ok(policy) => {
                    Json(json!({ "key": key, "config": policy, "defaults": defaults })).into_response()
                }
                Err(error) => crate::api::payments::access_unavailable(&error),
            }
        }).await;
    }
    let config: Value = {
        let guard: tokio::sync::RwLockReadGuard<'_, PolicyStore> = store.read().await;
        match guard.get(&key) {
            Ok(config) if key == "bot_wake" => whole_bot_wake(config),
            Ok(config) => config.unwrap_or_else(|| defaults.clone()),
            Err(error) => return policy_unavailable(&error),
        }
    };
    let mut answer = json!({
        "key": key,
        "config": config,
        "defaults": defaults,
    });
    say_if_without_effect(&key, &mut answer);
    Json(answer).into_response()
}

/// A setting that is only saved says so wherever it is read or saved, also to a program
/// that is not the app. The rules overview has the same list.
fn say_if_without_effect(key: &str, answer: &mut Value) {
    if crate::api::server_rules::is_only_saved(key) {
        answer["takesEffect"] = json!(false);
        answer["note"] = json!("This is saved, but nothing on the server acts on it yet");
    }
}

/// `guestDeparture` and `graceMinutes` of a join setting save, if sent.
fn departure_from_query(query: &str) -> Option<crate::guest_departure::Departure> {
    let mut mode = None;
    let mut grace = None;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("guestDeparture", value)) => mode = Some(json!(value)),
            Some(("graceMinutes", value)) => grace = Some(value.parse::<u64>().map_or_else(|_| json!(value), |minutes| json!(minutes))),
            _ => {}
        }
    }
    crate::guest_departure::parse_departure(mode.as_ref(), grace.as_ref())
}

/// GET /api/admin/users/name-clashes: existing accounts whose names look
/// alike, for the owner alone. It changes nothing: old names stay.
async fn list_name_clashes(State(state): State<Arc<AppState>>, headers: axum::http::HeaderMap) -> Response {
    let actor = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(actor).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can see look-alike account names");
    }
    let users = match state.wdb.list_users().await {
        Ok(users) => users,
        Err(error) => return crate::error::AppError::from(error).into_response(),
    };
    let names = users.iter().map(|user| (user.user_id, user.username.as_str(), user.handle.as_deref()));
    let groups: Vec<Value> = wabidb::projections::users::group_name_clashes(names, Some(actor as u64))
        .into_iter()
        .map(|ids| {
            let accounts: Vec<Value> = ids
                .iter()
                .filter_map(|id| users.iter().find(|user| user.user_id == *id))
                .map(|user| json!({
                    "userId": user.user_id, "username": user.username,
                    "handle": user.handle, "isActive": user.is_active,
                }))
                .collect();
            json!({ "accounts": accounts })
        })
        .collect();
    Json(json!({ "groups": groups })).into_response()
}

async fn save_policy(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Path(key): Path<String>,
    Extension(store): Extension<Arc<RwLock<PolicyStore>>>,
    request: axum::extract::Request,
) -> Response {
    let actor = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !is_valid_policy_key(&key) {
        return json_error(
            StatusCode::NOT_FOUND,
            &format!("Unknown policy key: {}", key),
        );
    }
    // The owner check for the switch runs before the body is read, so a
    // non-owner gets the same refusal whatever the body is.
    let owner_only = matches!(key.as_str(), "staff_peer_actions" | "ai_space_marking" | "bot_blob_downloads" | "erase_deleted_message_files" | "bots_paused" | "bot_activity_log" | "bot_wake" | "member_ai_placement" | "ai_conversation_limits" | "bot_surface_limits" | crate::upload_share::KEY | "guest_profile_images" | "call_helper_machines" | "channel_deletion" | "account_names" | "safety_rules_for_admins" | "report_handling" | "guest_access_opening" | "upload_links");
    if owner_only && !state.is_owner(actor).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can change this setting",
        );
    }
    // What happens to the guests inside travels with the save that closes guest
    // access, in the address: nothing of it is stored with the setting.
    let departure = (key == "auth_policy").then(|| departure_from_query(request.uri().query().unwrap_or(""))).flatten();
    let input = match <Json<SavePolicyInput> as axum::extract::FromRequest<()>>::from_request(request, &()).await {
        Ok(Json(input)) => input,
        Err(rejection) => return rejection.into_response(),
    };
    // Again after the body: a ban, a sign-out, another role or a new owner may
    // have come while it arrived.
    let actor = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if owner_only && !state.is_owner(actor).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can change this setting");
    }
    if key == "upload_links" {
        return super::upload_links::save(&state, &headers, actor, input.config).await;
    }
    if key == "staff_peer_actions" {
        let requested = match serde_json::from_value::<StaffPeerActionsInput>(input.config.clone()) {
            Ok(input) => input.admins_on_admins,
            Err(_) => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    r#"Send {"adminsOnAdmins": true|false}"#,
                )
            }
        };
        // Asked before the settings are locked: a sign-out may be waiting for them.
        let proof = require_fresh_stepup(&headers, &state, actor).await;
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        let current = match guard.get(&key) {
            Ok(value) => value
                .as_ref()
                .and_then(|value| value.get("adminsOnAdmins"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            Err(error) => return policy_unavailable(&error),
        };
        if requested && !current {
            // Turning the switch on needs a recent password step-up; turning
            // it off never does.
            if let Err(refusal) = proof {
                return refusal;
            }
        }
        let value = json!({
            "adminsOnAdmins": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = guard.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(guard);
        tracing::info!(actor, admins_on_admins = requested, "staff_peer_actions switch saved");
        // Other admins' clients re-read the switch (GET stays admin-only), so
        // the signal carries no value.
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("staff-peer-actions-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "ai_space_marking" {
        let requested = match serde_json::from_value::<AiSpaceMarkingInput>(input.config.clone()) {
            Ok(input) => input.admins_may_mark,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"adminsMayMark": true|false}"#),
        };
        let value = json!({
            "adminsMayMark": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, admins_may_mark = requested, "ai_space_marking setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("ai-space-marking-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "channel_deletion" {
        let requested = match serde_json::from_value::<ChannelDeletionInput>(input.config.clone()) {
            Ok(input) => input.admins_may_delete,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"adminsMayDelete": true|false}"#),
        };
        let value = json!({
            "adminsMayDelete": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        // A delete reads the setting while it holds the membership writer.
        // Waiting for it here means no admin's delete lands after the owner is
        // told this is off.
        drop(state.membership_gate.read().await);
        tracing::info!(actor, admins_may_delete = requested, "channel_deletion setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("channel-deletion-policy-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "account_names" {
        let requested = match serde_json::from_value::<AccountNamesInput>(input.config.clone()) {
            Ok(input) => input.refuse_look_alikes,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"refuseLookAlikes": true|false}"#),
        };
        let value = json!({
            "refuseLookAlikes": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        state.sync_name_rule().await;
        tracing::info!(actor, refuse_look_alikes = requested, "account_names setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("account-names-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "bot_blob_downloads" {
        let requested = match serde_json::from_value::<BotBlobDownloadsInput>(input.config.clone()) {
            Ok(input) => input.bots_may_download,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"botsMayDownload": true|false}"#),
        };
        // Asked before the settings are locked: a sign-out may be waiting for them.
        let proof = require_fresh_stepup(&headers, &state, actor).await;
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        // A value that is missing or malformed counts as off here, so saving
        // "on" for the first time is confirmed with a password and recorded,
        // although bots may already download while nothing is saved.
        let current = match guard.get(&key) {
            Ok(value) => value
                .as_ref()
                .and_then(|value| value.get("botsMayDownload"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            Err(error) => return policy_unavailable(&error),
        };
        if requested && !current {
            if let Err(refusal) = proof {
                return refusal;
            }
        }
        let value = json!({
            "botsMayDownload": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = guard.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(guard);
        tracing::info!(actor, bots_may_download = requested, "bot_blob_downloads setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("bot-blob-downloads-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "erase_deleted_message_files" {
        let requested = match serde_json::from_value::<EraseDeletedMessageFilesInput>(input.config.clone()) {
            Ok(input) => input.erase_from_disk,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"eraseFromDisk": true|false}"#),
        };
        // Asked before the settings are locked: a sign-out may be waiting for them.
        let proof = require_fresh_stepup(&headers, &state, actor).await;
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        // A value that is missing or malformed counts as off, as it does when a file would go.
        let current = match guard.get(&key) {
            Ok(value) => value.as_ref().and_then(|value| value.get("eraseFromDisk")).and_then(Value::as_bool).unwrap_or(false),
            Err(error) => return policy_unavailable(&error),
        };
        if requested && !current {
            if let Err(refusal) = proof {
                return refusal;
            }
            // Files that waited when it was last on stay where they are.
            if !state.pending_closings.forget_waiting() {
                return policy_unavailable(&anyhow::anyhow!("the list of files that wait to be erased could not be saved"));
            }
        }
        let value = json!({
            "eraseFromDisk": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = guard.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(guard);
        if !requested {
            state.pending_closings.forget_waiting();
        }
        tracing::warn!(actor, erase_from_disk = requested, "erase_deleted_message_files setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("erase-deleted-files-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "member_ai_placement" {
        let requested = match serde_json::from_value::<MemberAiPlacementInput>(input.config.clone()) {
            Ok(input) => input.members_may_place,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"membersMayPlace": true|false}"#),
        };
        // Asked before the settings are locked: a sign-out may be waiting for them.
        let proof = require_fresh_stepup(&headers, &state, actor).await;
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        // The same reading as `AppState::member_ai_placement_allowed`.
        let current = match guard.get(&key) {
            Ok(None) => true,
            Ok(Some(value)) => value.get("membersMayPlace").and_then(Value::as_bool).unwrap_or(false),
            Err(error) => return policy_unavailable(&error),
        };
        if requested && !current {
            if let Err(refusal) = proof {
                return refusal;
            }
        }
        let value = json!({
            "membersMayPlace": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = guard.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(guard);
        tracing::info!(actor, members_may_place = requested, "member_ai_placement setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("member-ai-placement-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "bot_activity_log" {
        let requested = match serde_json::from_value::<BotActivityLogInput>(input.config.clone()) {
            Ok(input) => input.keep_private_chat_ids,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"keepPrivateChatIds": true|false}"#),
        };
        let value = json!({
            "keepPrivateChatIds": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, keep_private_chat_ids = requested, "bot_activity_log setting saved");
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "bot_wake" {
        // One of the two switches, or both. One that is not sent stays as it is.
        let sent = input.config.as_object().filter(|fields| {
            !fields.is_empty() && fields.iter().all(|(name, value)| BOT_WAKE_SWITCHES.contains(&name.as_str()) && value.is_boolean())
        });
        let Some(sent) = sent else {
            return json_error(StatusCode::BAD_REQUEST, r#"Send {"ownerBotsWakeEachOther": true|false}, {"memberAisWakeOwnerBots": true|false} or both"#);
        };
        // Read and saved under one lock, so that two saves do not undo each other.
        let mut store = store.write().await;
        let saved = match store.get(&key) {
            Ok(saved) => whole_bot_wake(saved),
            Err(error) => return policy_unavailable(&error),
        };
        // Without a readable first switch both are off now (`ai_talk_policy`).
        let whole = saved[BOT_WAKE_SWITCHES[0]].is_boolean();
        let mut value = json!({ "changedBy": actor, "changedAt": chrono::Utc::now().to_rfc3339() });
        for name in BOT_WAKE_SWITCHES {
            // A damaged value is off, and stays off.
            let kept = saved[name].as_bool().unwrap_or(false) && whole;
            value[name] = json!(sent.get(name).and_then(Value::as_bool).unwrap_or(kept));
        }
        if let Err(error) = store.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, %key, %value, "setting for AIs that answer each other saved");
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "ai_conversation_limits" {
        // Four fields and no other: all four are needed, so a fifth is not one of them.
        let exact = input.config.as_object().is_some_and(|fields| fields.len() == 4);
        let Some(limits) = crate::bot_conversation::Limits::read(&input.config).filter(|_| exact) else {
            return json_error(StatusCode::BAD_REQUEST, "Send chainDepth and floorPosts from 1 to 100, roomPostsPerMinute and serverPostsPerMinute from 1 to 600");
        };
        let mut value = json!(limits);
        value["changedBy"] = json!(actor);
        value["changedAt"] = json!(chrono::Utc::now().to_rfc3339());
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, %key, %value, "setting for AIs that answer each other saved");
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "bot_surface_limits" {
        // Two fields and no other.
        let exact = input.config.as_object().is_some_and(|fields| fields.len() == 2);
        let Some(limits) = crate::bot_surface_limits::Limits::read(&input.config).filter(|_| exact) else {
            return json_error(StatusCode::BAD_REQUEST, "Send forumWaitAfter from 1 to 100 and writesPerMinutePerRoom from 1 to 600");
        };
        let mut value = json!(limits);
        value["changedBy"] = json!(actor);
        value["changedAt"] = json!(chrono::Utc::now().to_rfc3339());
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, %value, "limits for what AIs write outside chat saved");
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == crate::upload_share::KEY {
        // One field and no other.
        let exact = input.config.as_object().is_some_and(|fields| fields.len() == 1);
        let Some(share) = crate::upload_share::Share::read(&input.config).filter(|_| exact) else {
            return json_error(StatusCode::BAD_REQUEST, "Send percent from 1 to 100");
        };
        let mut value = json!(share);
        value["changedBy"] = json!(actor);
        value["changedAt"] = json!(chrono::Utc::now().to_rfc3339());
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, %value, "how much of the free disk one person can fill saved");
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "safety_rules_for_admins" {
        let mode = match serde_json::from_value::<SafetyRulesForAdminsInput>(input.config.clone()) {
            Ok(input) => input.mode,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"mode": "skip"|"block"|"full"}"#),
        };
        let value = json!({
            "mode": mode,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, ?mode, "safety_rules_for_admins setting saved");
        // Other admins' apps read it again (GET is for admins only), so the
        // signal carries no value.
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("safety-rules-for-admins-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "bots_paused" {
        let requested = match serde_json::from_value::<BotsPausedInput>(input.config.clone()) {
            Ok(input) => input.paused,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"paused": true|false}"#),
        };
        // Asked before the settings are locked: a sign-out may be waiting for them.
        let proof = require_fresh_stepup(&headers, &state, actor).await;
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        // The same reading as `AppState::bots_paused`: nothing saved means
        // running, a malformed value means paused.
        let current = match guard.get(&key) {
            Ok(None) => false,
            Ok(Some(value)) => value.get("paused").and_then(Value::as_bool).unwrap_or(true),
            Err(error) => return policy_unavailable(&error),
        };
        // Pausing never needs a password; resuming always does.
        if !requested && current && proof.is_err() {
            return json_error(StatusCode::UNAUTHORIZED, "Confirm your password again to resume bots");
        }
        let value = json!({
            "paused": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = guard.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(guard);
        tracing::info!(actor, paused = requested, "bots_paused switch saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("bots-paused-updated", &json!({})).await;
        }
        // Not stored: whether every bot request that got in before the pause has
        // ended. The settings lock is already released.
        if requested {
            let settled = state.wait_for_admitted_bot_work(std::time::Duration::from_secs(10)).await;
            return Json(json!({ "key": key, "config": value, "inFlightSettled": settled })).into_response();
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "call_helper_machines" {
        let requested = match serde_json::from_value::<CallHelperMachinesInput>(input.config.clone()) {
            Ok(input) => input.admins_may_add,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"adminsMayAdd": true|false}"#),
        };
        // Alone from here on: no code is made or used while the rule changes.
        let _rule = state.node_registry.change_call_helper_rule().await;
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        // A settings file that cannot be read is left as it is, and nothing is cancelled.
        if let Err(error) = guard.get(&key) {
            return policy_unavailable(&error);
        }
        let mut cancelled = 0;
        if !requested {
            cancelled = match state.node_registry.expire_unused_call_helper_tokens().await {
                Ok(count) => count,
                Err(error) => return policy_unavailable(&error.into()),
            };
        }
        let value = json!({
            "adminsMayAdd": requested,
            "changedBy": actor,
            "changedAt": chrono::Utc::now().to_rfc3339(),
        });
        if let Err(error) = guard.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(guard);
        drop(_rule);
        tracing::info!(actor, admins_may_add = requested, cancelled, "call_helper_machines setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("call-helper-machines-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "guest_profile_images" || key == "guest_default_media" {
        let mut value = if key == "guest_profile_images" {
            match serde_json::from_value::<GuestProfileImagesInput>(input.config.clone()) {
                Ok(input) => json!({ "guestImagesAllowed": input.guest_images_allowed }),
                Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"guestImagesAllowed": true|false}"#),
            }
        } else {
            let media = match serde_json::from_value::<GuestDefaultMediaInput>(input.config.clone()) {
                Ok(input) => input,
                Err(_) => return json_error(StatusCode::BAD_REQUEST, r#"Send {"avatarUrl": "", "bannerUrl": ""}"#),
            };
            let checked = crate::api::user::profile_image_url(&media.avatar_url, "avatarUrl")
                .and_then(|avatar| Ok((avatar, crate::api::user::profile_image_url(&media.banner_url, "bannerUrl")?)));
            match checked {
                Ok((avatar, banner)) => json!({ "avatarUrl": avatar, "bannerUrl": banner }),
                Err(message) => return json_error(StatusCode::BAD_REQUEST, &message),
            }
        };
        value["changedBy"] = json!(actor);
        value["changedAt"] = json!(chrono::Utc::now().to_rfc3339());
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, %key, "guest picture setting saved");
        crate::socketio::republish_guest_views(&state).await;
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "guest_access_opening" {
        let Some(requested) = only_switch(&input.config, "adminsMayOpen") else {
            return json_error(StatusCode::BAD_REQUEST, r#"Send {"adminsMayOpen": true|false}"#);
        };
        let value = json!({ "adminsMayOpen": requested, "changedBy": actor, "changedAt": chrono::Utc::now().to_rfc3339() });
        // An admin's save of the join setting reads this under the same lock, so
        // none lands after the owner is told it is off.
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        tracing::info!(actor, admins_may_open = requested, "guest_access_opening setting saved");
        if let Some(io) = state.socket_io() {
            let _ = io.broadcast().emit("guest-access-opening-updated", &json!({})).await;
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "report_handling" || key == "reference_desk_visibility" {
        let field = if key == "report_handling" { "moderatorsHandle" } else { "beforeSignIn" };
        let Some(requested) = only_switch(&input.config, field) else {
            return json_error(StatusCode::BAD_REQUEST, &format!(r#"Send {{"{field}": true|false}}"#));
        };
        let value = json!({ field: requested, "changedBy": actor, "changedAt": chrono::Utc::now().to_rfc3339() });
        // Report changes wait while this is saved, and then ask again.
        let reports = if key == "report_handling" { Some(state.server_center.write().await) } else { None };
        if let Err(error) = store.write().await.set(key.clone(), value.clone()) {
            return policy_unavailable(&error);
        }
        drop(reports);
        tracing::info!(actor, %key, requested, "setting saved");
        if key == "report_handling" {
            // Open inboxes ask again what they may do; the signal carries no value.
            if let Some(io) = state.socket_io() {
                let _ = io.broadcast().emit("report-handling-updated", &json!({})).await;
            }
        }
        return Json(json!({ "key": key, "config": value })).into_response();
    }
    if key == "payments_access" {
        let policy = match crate::api::payments::parse_access_policy(&input.config) {
            Ok(policy) => policy,
            Err(message) => return json_error(StatusCode::BAD_REQUEST, message),
        };
        let admission = match crate::api::payments::admit_payment_admin(&headers, &state).await {
            Ok(admission) => admission,
            Err(response) => return response,
        };
        let operation_state = state.clone();
        return admission.run(&operation_state, async move {
            match crate::api::payments::save_access_policy(&state, &policy).await {
                Ok(()) => Json(json!({ "config": policy })).into_response(),
                Err(error) => crate::api::payments::access_unavailable(&error),
            }
        }).await;
    }
    let mut merged: Value = {
        let defaults = policy_default(&key);
        if let Some(obj) = input.config.as_object() {
            if obj.is_empty() {
                defaults
            } else {
                input.config.clone()
            }
        } else {
            defaults
        }
    };
    if key == "frontend_app_metadata" {
        // The public pictures are told apart from other files by these names.
        for field in ["iconUrl", "bannerUrl", "deskBackgroundUrl", "deskStillUrl"] {
            if let Some(address) = merged.get(field).and_then(Value::as_str) {
                merged[field] = json!(crate::upload_uses::plain_upload_path(address));
            }
        }
        let metadata = match serde_json::from_value::<FrontendAppMetadataPolicy>(merged.clone()) {
            Ok(metadata) => metadata,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid Reference Desk metadata"),
        };
        if let Some(room_id) = metadata.desk_starting_room_id.as_deref() {
            match state.wdb.get_channel(room_id).await {
                Ok(Some(room)) if matches!(room.channel_kind, wabidb::domain::ChannelKind::Text) => {}
                _ => return json_error(StatusCode::BAD_REQUEST, "Choose an available text room as the starting room"),
            }
        }
        if metadata.desk_poster_blocks.len() > 24 {
            return json_error(StatusCode::BAD_REQUEST, "Use at most 24 poster blocks");
        }
        let mut ids = std::collections::HashSet::new();
        for block in &metadata.desk_poster_blocks {
            if block.id.is_empty() || block.id.len() > 80 || !ids.insert(block.id.as_str())
                || block.text.trim().is_empty() || block.text.chars().count() > 240
                || !block.x.is_finite() || !block.y.is_finite() || !block.width.is_finite()
                || !(0.0..=100.0).contains(&block.x) || !(0.0..=100.0).contains(&block.y)
                || !(10.0..=100.0).contains(&block.width) || block.x + block.width > 100.0 {
                return json_error(StatusCode::BAD_REQUEST, "Poster block label or placement is invalid");
            }
            match block.kind.as_str() {
                "text" => {}
                "link" => {
                    let uri = block.url.as_deref().and_then(|url| url.parse::<axum::http::Uri>().ok());
                    if !uri.as_ref().is_some_and(|uri| matches!(uri.scheme_str(), Some("http" | "https")) && uri.host().is_some()) {
                        return json_error(StatusCode::BAD_REQUEST, "Poster links must use full http or https URLs");
                    }
                }
                "role" => {
                    if !crate::api::server_center::community_role_exists(&state, block.role_id.as_deref().unwrap_or("")).await {
                        return json_error(StatusCode::BAD_REQUEST, "Poster role no longer exists");
                    }
                }
                _ => return json_error(StatusCode::BAD_REQUEST, "Unknown poster block type"),
            }
        }
    }
    if key == "translator_assist" {
        merged = match normalize_translator_assist_policy(&merged) {
            Ok(value) => value,
            Err(message) => return json_error(StatusCode::BAD_REQUEST, message),
        };
    }
    if key == "auth_policy" {
        let policy = match serde_json::from_value::<AuthPolicy>(merged.clone()) {
            Ok(policy) => policy,
            Err(_) => return json_error(StatusCode::BAD_REQUEST, "Invalid admission policy"),
        };
        if let Err(reason) = check_auth_policy(&policy) {
            return json_error(StatusCode::BAD_REQUEST, reason);
        }
    }
    // Owner's answer G1. Asked before the settings lock: no lock is taken under it.
    let opens_guests = key == "auth_policy"
        && crate::api::auth::saved_policy_admits_guests(Some(&merged))
        && !state.is_owner(actor).await;
    // Note whether guest access was open before this save, so a closing is seen
    // as one, and what the admin chose for the guests inside (question 2).
    let closing = if key == "auth_policy" { Some(crate::guest_departure::before_closing(&state, departure).await) } else { None };
    let refused = {
        let mut guard: tokio::sync::RwLockWriteGuard<'_, PolicyStore> = store.write().await;
        if key == "frontend_app_metadata" {
            let current = match guard.get(&key) {
                Ok(value) => value.unwrap_or_else(|| policy_default(&key)),
                Err(error) => return policy_unavailable(&error),
            };
            let current_revision = current.get("revision").and_then(Value::as_u64).unwrap_or(0);
            let expected_revision = merged.get("revision").and_then(Value::as_u64).unwrap_or(0);
            if current_revision != expected_revision {
                return json_error(StatusCode::CONFLICT, "Server branding changed; refresh before publishing");
            }
            merged["revision"] = json!(current_revision.saturating_add(1));
        }
        // Compared and written under one lock: neither the owner's "off" nor
        // another save of this setting can slip in between.
        let forbidden = opens_guests && match (guard.get(&key), guard.get("guest_access_opening")) {
            (Ok(saved), Ok(switch)) => {
                let admins_may = switch.is_some_and(|switch| switch["adminsMayOpen"] == json!(true));
                !admins_may && !crate::api::auth::saved_policy_admits_guests(saved.as_ref())
            }
            // The save below meets the same file and says so.
            _ => false,
        };
        if forbidden {
            Some(json_error(StatusCode::FORBIDDEN, "Only the server owner can turn guest access on"))
        } else {
            guard.set(key.clone(), merged.clone()).err().map(|error| policy_unavailable(&error))
        }
    };
    let mut answer = json!({ "config": merged });
    say_if_without_effect(&key, &mut answer);
    if let Some(closing) = closing {
        // Closing guest access signs out the guests already inside, now or
        // after the notice chosen.
        if let Some(applied) = crate::guest_departure::after_closing(&state, closing, refused.is_none()).await {
            answer["guestDeparture"] = applied.as_json();
        }
    }
    match refused {
        Some(refusal) => refusal,
        None => Json(answer).into_response(),
    }
}

// ─── Compression Handlers ───────────────────────────────────────────────────

/// Whether this bot could take a request in this Project if bots were running:
/// its account and key are on, it is not banned, and it may write in the room.
async fn bot_can_work_in(state: &AppState, bot: u64, channel: &str) -> bool {
    let active = matches!(state.wdb.get_user(bot).await, Ok(Some(user)) if user.is_active);
    let banned = match state.get_blacklist().await {
        Some(blacklist) => blacklist.is_user_banned(bot as i64).await.is_some(),
        None => true,
    };
    active
        && !banned
        && state.bot_registry.is_enabled(bot).await
        && crate::channel_access::require_participation(state, bot as i64, channel).await.is_ok()
}

/// What `claim` asks besides the bot: the member who asked still takes part,
/// and a computer chosen for the request is still registered and in use.
async fn request_can_be_claimed(state: &AppState, run: &wabidb::projections::project_runs::ProjectRun, computers_on: bool) -> bool {
    if crate::channel_access::require_participation(state, run.created_by_user_id as i64, &run.channel_id).await.is_err() {
        return false;
    }
    match &run.target_worker_id {
        None => true,
        Some(id) => computers_on && matches!(
            state.wdb.project_worker(&run.channel_id, id),
            Ok(Some(worker)) if worker.enabled && worker.bot_user_id == run.bot_user_id
        ),
    }
}

/// GET /api/admin/bots-paused/waiting: how much Project Assistant work waits
/// for the bots. Owner only, and totals only: never a prompt, a person, a bot
/// or a Project. Runs of deleted Projects are left out.
async fn bots_paused_waiting(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    let actor = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(actor).await {
        return json_error(StatusCode::FORBIDDEN, "Only the server owner can see waiting requests");
    }
    let uncounted = |error: &dyn std::fmt::Display| {
        tracing::error!(%error, "waiting Project Assistant requests could not be counted");
        json_error(StatusCode::SERVICE_UNAVAILABLE, "Waiting requests could not be counted")
    };
    let runs = match state.wdb.project_runs_all() {
        Ok(runs) => runs,
        Err(error) => return uncounted(&error),
    };
    let mut projects: HashMap<String, bool> = HashMap::new();
    let mut bots: HashMap<(u64, String), bool> = HashMap::new();
    let mut open = Vec::new();
    for run in runs {
        if !matches!(run.status.as_str(), "queued" | "running") {
            continue;
        }
        if !projects.contains_key(&run.channel_id) {
            let exists = match state.wdb.get_channel(&run.channel_id).await {
                Ok(channel) => channel.is_some_and(|channel| {
                    matches!(channel.channel_kind, wabidb::domain::ChannelKind::Planning | wabidb::domain::ChannelKind::Lore)
                }),
                Err(error) => return uncounted(&error),
            };
            projects.insert(run.channel_id.clone(), exists);
        }
        if projects[&run.channel_id] {
            open.push(run);
        }
    }
    let busy: std::collections::HashSet<&str> = open.iter()
        .filter(|run| run.status == "running").map(|run| run.channel_id.as_str()).collect();
    let (mut queued, mut blocked, mut cannot_start, mut oldest) = (0u64, 0u64, 0u64, None::<i64>);
    let computers_on = state.addon_enabled("project-workers", Some("WABI_PROJECT_WORKERS_ENABLED"), false).await;
    let mut waiting_projects = std::collections::HashSet::new();
    let mut blocked_projects = std::collections::HashSet::new();
    for run in open.iter().filter(|run| run.status == "queued") {
        let key = (run.bot_user_id, run.channel_id.clone());
        let can_work = match bots.get(&key) {
            Some(known) => *known,
            None => {
                let known = bot_can_work_in(&state, run.bot_user_id, &run.channel_id).await;
                bots.insert(key, known);
                known
            }
        };
        if !can_work || !request_can_be_claimed(&state, run, computers_on).await {
            cannot_start += 1;
            continue;
        }
        queued += 1;
        waiting_projects.insert(run.channel_id.as_str());
        oldest = Some(oldest.map_or(run.created_at_micros, |oldest| oldest.min(run.created_at_micros)));
        if busy.contains(run.channel_id.as_str()) {
            blocked += 1;
            blocked_projects.insert(run.channel_id.as_str());
        }
    }
    Json(json!({
        "queued": queued,
        "projects": waiting_projects.len(),
        "blockedQueued": blocked,
        "blockedProjects": blocked_projects.len(),
        "running": open.iter().filter(|run| run.status == "running").count(),
        "cannotStart": cannot_start,
        "oldestQueuedAtMicros": oldest,
        "botsPaused": state.bots_paused().await,
    }))
    .into_response()
}

async fn get_compression_config(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Err(resp) = admin_auth(&headers, &state).await {
        return resp;
    }
    let config = AdminCompressionConfig::default();
    Json(json!({ "config": config })).into_response()
}

async fn get_compression_metrics(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Err(resp) = admin_auth(&headers, &state).await {
        return resp;
    }
    #[derive(Serialize)]
    struct EmptyMetrics {
        counters: CompressionCounters,
        summary_by_ext: CompressionSummary,
        recent_samples: CompressionRecentSamples,
        client_video_compression: Option<ClientVideoCompression>,
    }
    let metrics = EmptyMetrics {
        counters: CompressionCounters::default(),
        summary_by_ext: CompressionSummary::default(),
        recent_samples: CompressionRecentSamples::default(),
        client_video_compression: None,
    };
    Json(json!({ "metrics": metrics })).into_response()
}

async fn reset_compression_metrics(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Err(resp) = admin_auth(&headers, &state).await {
        return resp;
    }
    Json(json!({ "success": true })).into_response()
}

// ─── Runtime Guardrails Handler ─────────────────────────────────────────────

fn read_proc_self_status() -> (Option<u64>, Option<u64>, Option<u64>) {
    let rss = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|content| {
            content.lines().find_map(|line| {
                line.strip_prefix("VmRSS:").and_then(|v| {
                    v.split_whitespace()
                        .next()?
                        .parse::<u64>()
                        .ok()?
                        .checked_mul(1024)
                })
            })
        });
    let cpu = std::fs::read_to_string("/proc/self/stat")
        .ok()
        .and_then(|content| {
            let fields: Vec<_> = content.rsplit_once(')')?.1.split_whitespace().collect();
            let rate = super::network_health::tick_rate()?;
            Some((
                (fields.get(11)?.parse::<u64>().ok()? as f64 * 1_000_000.0 / rate) as u64,
                (fields.get(12)?.parse::<u64>().ok()? as f64 * 1_000_000.0 / rate) as u64,
            ))
        });
    (rss, cpu.map(|p| p.0), cpu.map(|p| p.1))
}

async fn get_runtime_guardrails(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Err(resp) = admin_auth(&headers, &state).await {
        return resp;
    }
    let uptime = state.started_at.elapsed().as_secs();
    let (rss_bytes, cpu_micros, system_micros) = read_proc_self_status();

    let guardrails = RuntimeGuardrailsSnapshot {
        uptime_seconds: uptime,
        memory: MemorySnapshot {
            rss_bytes,
            heap_used_bytes: None,
            heap_total_bytes: None,
            external_bytes: None,
            array_buffers_bytes: None,
        },
        cpu: CpuSnapshot {
            user_micros: cpu_micros,
            system_micros,
        },
        heavy_profiling: HeavyProfilingSnapshot {
            enabled: false,
            event_loop_delay_p95_ms: None,
            event_loop_delay_max_ms: None,
        },
    };

    let default_tuning = RuntimeTuningConfig::default();
    let runtime_tuning = RuntimeTuningSnapshot {
        configured: default_tuning.clone(),
        startup_applied: default_tuning.clone(),
        restart_required: false,
        effective: EffectiveTuning {
            uv_threadpool_size: None,
            heavy_profiling_enabled: false,
        },
    };

    Json(json!({
        "runtimeTuning": runtime_tuning,
        "guardrails": guardrails,
    }))
    .into_response()
}

// ─── Payment Block Handlers ─────────────────────────────────────────────────

async fn list_payment_blocks(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(_query): Query<UserBlockQuery>,
) -> Response {
    let admission = match crate::api::payments::admit_payment_admin(&headers, &state).await {
        Ok(admission) => admission,
        Err(response) => return response,
    };
    let operation_state = state.clone();
    admission.run(&operation_state, async move {
        let blocks = match state
            .wdb
            .list_payment_user_blocks("default-workspace")
            .await
        {
            Ok(blocks) => blocks,
            Err(e) => {
                return json_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &format!("failed to load payment blocks: {}", e),
                )
            }
        };
        Json(json!({ "blocks": blocks })).into_response()
    }).await
}

async fn create_payment_block(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(input): Json<CreateBlockInput>,
) -> Response {
    let admission = match crate::api::payments::admit_payment_admin(&headers, &state).await {
        Ok(admission) => admission,
        Err(response) => return response,
    };
    let admin_id = admission.user_id;
    let owner = admission.owner_id();
    let operation_state = state.clone();
    admission.run(&operation_state, async move {
        if !crate::api::payments::may_act_on(&state, owner, admin_id, input.user_id).await {
            return json_error(
                StatusCode::FORBIDDEN,
                "Only the server owner can restrict another administrator",
            );
        }
        let _policy = state.payment_policy_lock.clone().lock_owned().await;
        if let Err(response) = crate::api::payments::may_place_block(
            &state,
            owner,
            admin_id,
            "default-workspace",
            input.user_id,
        )
        .await
        {
            return response;
        }
        let now = chrono::Utc::now().timestamp_millis();
        let block = PaymentUserBlock {
            user_id: input.user_id,
            workspace_id: "default-workspace".to_string(),
            reason: input.reason.clone(),
            blocked_by_user_id: Some(admin_id),
            blocked_by_username: None,
            blocked_username: None,
            blocked_at: now,
            expires_at: input.expires_at,
        };
        if let Err(e) = state.wdb.upsert_payment_user_block(&block).await {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("failed to save payment block: {}", e),
            );
        }
        Json(json!({ "block": block })).into_response()
    }).await
}

async fn clear_payment_block(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Path(blocked_user_id): Path<i64>,
) -> Response {
    let admission = match crate::api::payments::admit_payment_admin(&headers, &state).await {
        Ok(admission) => admission,
        Err(response) => return response,
    };
    let actor = admission.user_id;
    let owner = admission.owner_id();
    let operation_state = state.clone();
    admission.run(&operation_state, async move {
        let _policy = state.payment_policy_lock.clone().lock_owned().await;
        if let Err(response) =
            crate::api::payments::may_lift_block(&state, owner, actor, blocked_user_id).await
        {
            return response;
        }
        if let Err(e) = state
            .wdb
            .delete_payment_user_block("default-workspace", blocked_user_id, actor)
            .await
        {
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                &format!("failed to clear payment block: {}", e),
            );
        }
        Json(json!({ "cleared": true })).into_response()
    }).await
}

// ─── Dashboard Stats Handler ────────────────────────────────────────────────

/// VmRSS is a Linux measurement in KiB. Missing/unsupported measurements are
/// unknown, not zero memory use. Keep this separate from legacy Node metrics.
#[cfg(any(target_os = "linux", test))]
fn parse_process_memory_bytes(status: &str) -> Option<u64> {
    let line = status.lines().find(|line| line.starts_with("VmRSS:"))?;
    let mut fields = line.split_whitespace();
    fields.next()?;
    let kib = fields.next()?.parse::<u64>().ok()?;
    if fields.next()? != "kB" || fields.next().is_some() {
        return None;
    }
    kib.checked_mul(1024)
}

fn process_memory_bytes() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/self/status")
            .ok()
            .and_then(|status| parse_process_memory_bytes(&status))
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

#[cfg(test)]
mod translator_policy_tests {
    use super::normalize_translator_assist_policy;
    use serde_json::json;

    #[test]
    fn accepts_empty_and_https_urls() {
        let empty = normalize_translator_assist_policy(&json!({})).unwrap();
        assert_eq!(empty["communityTranslatorUrl"], "");
        let ok = normalize_translator_assist_policy(&json!({
            "communityTranslatorUrl": " https://translate.example.com/translate ",
            "label": "Example"
        }))
        .unwrap();
        assert_eq!(ok["communityTranslatorUrl"], "https://translate.example.com/translate");
        assert_eq!(ok["label"], "Example");
    }

    #[test]
    fn rejects_non_https_hostless_userinfo_and_long_labels() {
        for url in [
            "http://translate.example.com/translate",
            "https:///translate",
            "/translate",
            "translate.example.com",
            "https://user:pw@translate.example.com/translate",
            "https://translate.example.com/translate#x",
            "javascript:alert(1)",
        ] {
            assert!(
                normalize_translator_assist_policy(&json!({ "communityTranslatorUrl": url })).is_err(),
                "{url}"
            );
        }
        assert!(normalize_translator_assist_policy(&json!({ "communityTranslatorUrl": 5 })).is_err());
        assert!(normalize_translator_assist_policy(&json!({ "label": "x".repeat(61) })).is_err());
        assert!(normalize_translator_assist_policy(&json!({ "label": "x".repeat(60) })).is_ok());
        assert!(normalize_translator_assist_policy(&json!({ "extra": true })).is_err());
    }
}

#[cfg(test)]
mod dashboard_tests {
    use super::{dashboard_audit_entry, parse_process_memory_bytes};

    #[test]
    fn process_memory_is_a_measurement_or_unknown_never_an_invented_zero() {
        assert_eq!(
            parse_process_memory_bytes("Name:\twabi-server\nVmRSS:\t 12345 kB\n"),
            Some(12_641_280)
        );
        assert_eq!(parse_process_memory_bytes("VmRSS: 0 kB"), Some(0));
        for content in [
            "",
            "Name: wabi-server",
            "VmRSS: unknown kB",
            "VmRSS: 123 bytes",
            "VmRSS: 123",
            "VmRSS: -1 kB",
            "VmRSS: 18446744073709551615 kB",
        ] {
            assert_eq!(parse_process_memory_bytes(content), None, "{content}");
        }
    }

    #[test]
    fn legacy_zero_actor_and_unrecognized_role_do_not_invent_identity_or_expose_payloads() {
        let entry = wabidb::projections::audit::AuditEntry {
            commit_seq: u64::MAX,
            event_type: "role_assigned".into(),
            stream_id: "PRIVATE-STREAM".into(),
            payload: serde_json::json!({"assigned_by":0,"user_id":7,"role":"SECRET-CANARY"}),
        };
        let users =
            std::collections::HashMap::from([(0, "do not guess this actor"), (7, "target")]);
        let row = dashboard_audit_entry(entry, &users, &Default::default());
        assert_eq!(row["id"], u64::MAX.to_string());
        assert!(row["performedBy"].is_null());
        assert!(row["createdAt"].is_null());
        assert_eq!(row["targetUser"], "target");
        assert_eq!(row["details"], "Assigned server role");
        assert!(!row.to_string().contains("SECRET-CANARY"));
        assert!(!row.to_string().contains("PRIVATE-STREAM"));
    }

    #[test]
    fn a_line_about_deleted_channels_says_who_when_and_how_much() {
        let users = std::collections::HashMap::from([(7, "kim")]);
        let row = |folders: u64, channels: u64, messages: u64| {
            let entry = wabidb::projections::audit::AuditEntry {
                commit_seq: 12,
                event_type: "channels_deleted".into(),
                stream_id: "channels".into(),
                payload: serde_json::json!({
                    "assigned_by": 7, "at_micros": 1_767_225_600_000_000i64,
                    "folders": folders, "channels": channels, "messages": messages,
                }),
            };
            dashboard_audit_entry(entry, &users, &Default::default())
        };
        let all = row(1, 3, 24);
        assert_eq!((&all["performedBy"], &all["details"]), (&"kim".into(), &"1 folder, 3 channels, 24 messages".into()));
        assert_eq!(all["createdAt"], "2026-01-01T00:00:00+00:00");
        assert_eq!(all["deleted"], serde_json::json!({ "folders": 1, "channels": 3, "messages": 24 }));
        assert_eq!(row(0, 1, 1)["details"], "1 channel, 1 message");
        // A folder whose channels were kept.
        assert_eq!(row(1, 0, 0)["details"], "1 folder");
    }
}

/// `lost_uploads`: uploaded files that are not there any more.
fn dashboard_health(state: &AppState, lost_uploads: usize) -> Value {
    let engine = state.wdb.engine();
    let projection = engine.projection_state();
    let writer_running = engine.is_writer_running();
    let projection_healthy = projection.is_healthy();
    json!({
        "status": if writer_running && projection_healthy { "ready" } else { "degraded" },
        "writerRunning": writer_running,
        "projectionHealthy": projection_healthy,
        "diskFull": engine.disk_is_full(),
        "lostUploads": lost_uploads,
        "olderFilesStay": engine.older_files_stay(),
        // Strings preserve the full u64 range across the JS boundary. There is
        // no public durable committed watermark; do not substitute applied seq.
        "appliedCommitSeq": projection.applied_commit_seq().to_string(),
        "committedSeq": null,
        "uptimeSeconds": state.started_at.elapsed().as_secs_f64(),
        "processMemoryBytes": process_memory_bytes(),
        "sampledAt": chrono::Utc::now().to_rfc3339(),
    })
}

/// The audit index is deliberately not a comprehensive moderation log. Return
/// only summaries of its known event types, never arbitrary stored payloads,
/// private conversation names, policy secrets or guessed actors/timestamps.
fn dashboard_audit_entry(
    entry: wabidb::projections::audit::AuditEntry,
    users: &HashMap<u64, &str>,
    public_channels: &HashMap<&str, &str>,
) -> Value {
    let user_name = |key: &str| {
        entry
            .payload
            .get(key)
            .and_then(Value::as_u64)
            // Legacy ingest used zero when no actor/target ID was recorded.
            .filter(|id| *id > 0)
            .and_then(|id| users.get(&id).copied())
    };
    let number = |key: &str| entry.payload.get(key).and_then(Value::as_u64).unwrap_or(0);
    let role = match entry
        .payload
        .get("role")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "owner" => "Owner",
        "admin" => "Admin",
        "mod" | "moderator" => "Moderator",
        "member" => "Member",
        "guest" => "Guest",
        _ => "server",
    };
    let details = match entry.event_type.as_str() {
        "role_assigned" => format!("Assigned {role} role"),
        "role_removed" => "Removed a server role".into(),
        "channel_settings_updated" => "Updated channel settings".into(),
        "channels_deleted" => so_much([(number("folders"), "folder"), (number("channels"), "channel"), (number("messages"), "message")]),
        _ => "Recorded an administration change".into(),
    };
    let channel = entry
        .payload
        .get("channel_id")
        .and_then(Value::as_str)
        .and_then(|id| public_channels.get(id).copied());
    let mut row = json!({
        "id": entry.commit_seq.to_string(),
        "action": entry.event_type,
        "performedBy": user_name("assigned_by"),
        "targetUser": user_name("user_id"),
        "targetChannel": channel,
        "details": details,
        // Only a line about deleted channels says when.
        "createdAt": entry.payload.get("at_micros").and_then(Value::as_i64)
            .and_then(chrono::DateTime::from_timestamp_micros).map(|at| at.to_rfc3339()),
    });
    if entry.event_type == "channels_deleted" {
        // For an app that says it in the reader's language.
        row["deleted"] = json!({ "folders": number("folders"), "channels": number("channels"), "messages": number("messages") });
    }
    row
}

/// "1 folder, 3 channels, 24 messages", without what there was none of.
fn so_much(what: [(u64, &str); 3]) -> String {
    let parts = what.iter().filter(|(count, _)| *count > 0);
    parts.map(|(count, one)| format!("{count} {one}{}", if *count == 1 { "" } else { "s" })).collect::<Vec<_>>().join(", ")
}

async fn get_dashboard_stats(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    let reader = match admin_auth(&headers, &state).await {
        Ok(user_id) => user_id,
        Err(resp) => return resp,
    };

    // ── Users: real counts from the user projection ──
    let users = match state.wdb.list_users().await {
        Ok(users) => users,
        Err(error) => {
            tracing::error!(%error, "admin dashboard user query failed");
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Server overview is temporarily unavailable",
            );
        }
    };
    let total_users = users.len() as u64;
    let registered_users = users.iter().filter(|u| u.is_registered).count() as u64;
    let bot_users = users.iter().filter(|u| u.is_bot).count() as u64;
    let active_users = users.iter().filter(|u| u.is_active).count() as u64;
    // "Online now" = sockets currently in the socket.io presence map.
    let online_users = crate::socketio::connected_user_count().await;
    // Recently seen (24h) from last_seen_micros.
    let now_micros = chrono::Utc::now().timestamp_micros();
    let day_us: i64 = 86_400_000_000;
    let seen_24h = users
        .iter()
        .filter(|u| u.last_seen_micros > 0 && now_micros - u.last_seen_micros < day_us)
        .count() as u64;

    // Role distribution via the existing role resolver.
    let mut role_counts: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
    for u in &users {
        // Match the effective role shown in the Socket.IO roster. A configured
        // admin is still an admin without an RBAC event; guests are not Members.
        let user_id = u.user_id as i64;
        let role = if u.password_hash.is_empty() {
            "Guest".to_string()
        } else if state.is_owner(user_id).await {
            "Owner".to_string()
        } else if state.is_admin(user_id).await {
            "Admin".to_string()
        } else {
            state.get_user_highest_role(user_id).await
        };
        *role_counts.entry(role).or_insert(0) += 1;
    }
    let mut role_distribution: Vec<RoleDistEntry> = role_counts
        .into_iter()
        .map(|(role, count)| RoleDistEntry { role, count })
        .collect();
    role_distribution.sort_by(|a, b| b.count.cmp(&a.count));

    // ── Channels: counts by kind from the channel projection ──
    let channels = match state.wdb.list_channels(None).await {
        Ok(channels) => channels,
        Err(error) => {
            tracing::error!(%error, "admin dashboard channel query failed");
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Server overview is temporarily unavailable",
            );
        }
    };
    let total_channels = channels.len() as u64;
    let mut kind_counts: serde_json::Map<String, Value> = serde_json::Map::new();
    for c in &channels {
        let kind = format!("{:?}", c.channel_kind).to_lowercase();
        *kind_counts.entry(kind).or_insert(Value::from(0u64)) = Value::from(
            kind_counts
                .get(&format!("{:?}", c.channel_kind).to_lowercase())
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                + 1,
        );
    }

    // There is no cheap live-message counter excluding deleted/timed-out data;
    // raw index length is not that count. Do not scan every message on each
    // dashboard poll. Keep the legacy numeric slot, explicitly unavailable.
    let total_messages: u64 = 0;

    use wabidb::projections::audit::AuditProjection;
    let projection = state.wdb.engine().projection_state();
    let (audit, total_audit_entries) = match AuditProjection::recent(projection, 10)
        .and_then(|recent| Ok((recent, AuditProjection::count(projection)? as u64)))
    {
        Ok(found) => found,
        Err(error) => {
            tracing::error!(%error, "admin dashboard activity query failed");
            return json_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Server overview is temporarily unavailable",
            );
        }
    };
    let user_names = users
        .iter()
        .map(|user| (user.user_id, user.username.as_str()))
        .collect();
    let public_channels = channels
        .iter()
        .filter(|channel| {
            !matches!(
                channel.channel_kind,
                wabidb::domain::ChannelKind::Dm | wabidb::domain::ChannelKind::GroupDm
            )
        })
        .map(|channel| (channel.channel_id.as_str(), channel.name.as_str()))
        .collect();
    let recent_audit = audit
        .into_iter()
        .map(|entry| dashboard_audit_entry(entry, &user_names, &public_channels))
        .collect();

    let banned_users = match state.get_blacklist().await {
        Some(blacklist) => blacklist.active_user_ban_ids().await.len() as u64,
        None => return json_error(StatusCode::SERVICE_UNAVAILABLE, "Ban enforcement unavailable"),
    };
    let stats = DashboardStatsResponse {
        overview: StatsOverview {
            total_users,
            online_users,
            banned_users,
            muted_users: 0, // unavailable legacy slot, not a measured zero
            total_channels,
            total_roles: role_distribution.len() as u64,
            total_emojis: 0, // emoji projection not wired to a count yet
            total_messages,
            total_audit_entries,
            open_reports: super::server_center::open_reports_for(&state, reader).await,
        },
        extra: Some(json!({
            "registeredUsers": registered_users,
            "botUsers": bot_users,
            "activeUsers": active_users,
            "usersSeenLast24h": seen_24h,
            "channelsByKind": kind_counts,
            "health": dashboard_health(&state, state.upload_registry.how_many_lost().await),
            "auditCoverage": ["server_roles", "channel_settings", "deleted_channels"],
            // Additive read-model metadata: zero/empty placeholders below do
            // not claim real counts or an absence of activity. Old clients
            // keep their response shape; new clients can label these honestly.
            "unavailableMetrics": ["totalMessages", "totalEmojis", "mutedUsers", "topUsers"],
        })),
        role_distribution,
        status_distribution: vec![StatusDistEntry {
            status: "online".into(),
            count: online_users,
        }],
        recent_audit,
        top_users: Vec::new(),
    };
    Json(json!(stats)).into_response()
}

// ─── Token revocation handlers ──────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct RevokeUserInput {
    #[serde(rename = "userId")]
    user_id: i64,
}

#[derive(Debug, Deserialize)]
struct RevokeTokenInput {
    jti: String,
    /// Optional token expiration (unix seconds). Supplied entries become
    /// prunable once past; omitted entries are kept indefinitely (same
    /// semantics as legacy revoked jtis).
    #[serde(default)]
    exp: Option<i64>,
}

/// Force-logout every token for a user. Cannot be used on the server owner.
async fn revoke_user(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(input): Json<RevokeUserInput>,
) -> Response {
    let actor_id = match admin_auth_stepup(&headers, &state).await {
        Ok(actor_id) => actor_id,
        Err(resp) => return resp,
    };
    if state.is_owner(input.user_id).await {
        return json_error(StatusCode::FORBIDDEN, "Cannot revoke the server owner");
    }
    if let Some(refusal) = crate::member_ai::staff_refusal(&state, actor_id, input.user_id).await {
        return json_error(StatusCode::FORBIDDEN, refusal.text());
    }
    if input.user_id != actor_id
        && !state.is_owner(actor_id).await
        && !state.outranks(actor_id, input.user_id).await
    {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can revoke another administrator's sessions",
        );
    }
    if state.revoke_user(input.user_id).await.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to durably revoke sessions");
    }
    Json(json!({ "success": true, "userId": input.user_id })).into_response()
}

/// Send a guest away: every sign-in of the visit ends, and with it the place that
/// would wait for a day. A guest cannot be banned, because nobody is behind the
/// account once it is gone. As for a ban, no password is asked for again.
async fn end_guest_visit(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Path(guest): Path<i64>,
) -> Response {
    let actor_id = match admin_auth(&headers, &state).await {
        Ok(actor_id) => actor_id,
        Err(resp) => return resp,
    };
    match crate::guest_places::send_away(&state, guest).await {
        Ok(true) => {
            tracing::info!(actor_id, guest, "a guest was sent away");
            Json(json!({ "success": true, "userId": guest })).into_response()
        }
        Ok(false) => json_error(StatusCode::CONFLICT, "This is not a guest any more"),
        Err(error) => {
            tracing::warn!(%error, guest, "a guest could not be sent away");
            json_error(StatusCode::INTERNAL_SERVER_ERROR, "The visit could not be ended")
        }
    }
}

/// Revoke ALL outstanding tokens at once (e.g. after a suspected breach).
/// Every client is forced to re-authenticate.
async fn revoke_all(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    let actor = match admin_auth_stepup(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(actor).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can sign out every account",
        );
    }
    if state.revoke_all_tokens().await.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to durably revoke sessions");
    }
    Json(json!({ "success": true })).into_response()
}

/// Sign out one session by a token id (`jti`). The owner types the password again
/// first, as for signing an account or everybody out: this reaches any session.
///
/// A token id that carries a sign-in id ends that whole sign-in, through the same
/// code as the person's own sign-out; ending the token alone would let the device
/// trade its refresh token for a new one at once. An older token id ends that token
/// only; when it is a refresh token's, the device's next refresh looks like a stolen
/// token used twice and signs that account out everywhere. `ended` in the answer says
/// which. The person, the owner included, can always sign in again.
async fn revoke_token(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(input): Json<RevokeTokenInput>,
) -> Response {
    let actor = match admin_auth_stepup(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    // A jti names no account, so no rank comparison is possible: only the
    // owner, who outranks everyone, may revoke a session by its id.
    if !state.is_owner(actor).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can revoke a session by its id",
        );
    }
    // No token has such an id. `signin:` names the entry an ended sign-in leaves
    // behind: writing it here, with the caller's expiry, could make a later real
    // ending store nothing and let the sign-in come back.
    if input.jti.trim().is_empty() || input.jti.starts_with("signin:") {
        return json_error(StatusCode::BAD_REQUEST, "That is not a token id");
    }
    let sign_in = crate::state::RevocationStore::sign_in_of(&input.jti);
    let revoked = match sign_in {
        Some(sign_in) => state.end_sign_in(sign_in.to_owned()).await,
        None => state.revoke_token_with_exp(input.jti.clone(), input.exp.unwrap_or(i64::MAX)).await,
    };
    if revoked.is_err() {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to durably revoke sessions");
    }
    // The devices this session registered stop getting push with it.
    let removed = match sign_in {
        Some(sign_in) => state.push_store.remove_for_sign_in(sign_in).await,
        None => state.push_store.remove_for_session_jti(&input.jti).await,
    };
    if let Err(error) = removed {
        tracing::warn!("revoked a session but could not remove its push devices: {error}");
    }
    let ended = if sign_in.is_some() { "sign-in" } else { "token" };
    Json(json!({ "success": true, "jti": input.jti, "ended": ended })).into_response()
}

// ─── Ownership transfer & recovery codes ────────────────────────────────────

#[derive(Debug, Deserialize)]
struct TransferOwnerInput {
    #[serde(rename = "userId")]
    user_id: i64,
}

/// Transfer ownership to another existing user. Owner-only.
async fn transfer_ownership(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(input): Json<TransferOwnerInput>,
) -> Response {
    let actor = match admin_auth_stepup_user(&headers, &state).await {
        Ok(auth) => auth,
        Err(resp) => return resp,
    };
    if !state.is_owner(actor.user_id).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the owner can transfer ownership",
        );
    }
    let stepup = headers.get(STEPUP_HEADER).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
    if let Err(error) = state.transfer_owner(actor, input.user_id, stepup).await {
        return error.into_response();
    }
    Json(json!({ "success": true, "owner_user_id": input.user_id })).into_response()
}

/// How many of the owner's recovery codes are still unused. Never a code.
async fn unused_recovery_codes(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    let caller = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(caller).await {
        return json_error(StatusCode::FORBIDDEN, "Only the owner can manage recovery codes");
    }
    let (unused, former) = state.unused_recovery_codes(caller).await;
    Json(json!({ "unused": unused, "heldByFormerOwners": former })).into_response()
}

/// Generate a fresh set of one-time recovery codes for the owner. The
/// plaintext codes are returned exactly once, and every older code ends.
async fn recovery_codes(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> Response {
    let auth = match admin_auth_stepup_user(&headers, &state).await {
        Ok(auth) => auth,
        Err(resp) => return resp,
    };
    let caller = auth.user_id;
    let token = headers.get(STEPUP_HEADER).and_then(|value| value.to_str().ok()).unwrap_or_default();
    let stepup = match crate::auth_extractor::decode_token(token, &state.config.jwt_secret).await {
        Ok(claims) => claims,
        Err(error) => return error.into_response(),
    };
    if !state.is_owner(caller).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the owner can manage recovery codes",
        );
    }
    let tokens = vec![(auth.jti, auth.iat), (stepup.jti, stepup.iat)];
    let codes = match state.generate_recovery_codes_for(caller, 5, tokens).await {
        Ok(codes) if codes.is_empty() => return json_error(StatusCode::UNAUTHORIZED, "This sign-in has ended. Sign in again"),
        Ok(codes) => codes,
        Err(_) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to save recovery codes"),
    };
    Json(json!({ "success": true, "codes": codes, "warning": "Store these safely; they are shown only once." }))
        .into_response()
}

/// Revoke an uploaded file (WS-6b). Returns 410 on subsequent access.
async fn revoke_upload(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(req): Json<RevokeUploadRequest>,
) -> Response {
    let caller = match admin_auth(&headers, &state).await {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    if !state.is_owner(caller).await {
        let meta = state.upload_registry.get(&req.filename).await;
        // A file recorded in a DM or group the caller is not in (a deleted
        // one included) gets one refusal, before the uploader and rank checks,
        // so the answer says nothing about who uploaded it.
        if let Some(meta) = meta.as_ref() {
            if let Some(channel_id) = meta.channel_id.as_deref() {
                if meta.uploader_id != Some(caller) {
                    match crate::channel_access::private_chat_hidden_from(&state, caller, channel_id).await {
                        Err(_) => {
                            return json_error(
                                StatusCode::SERVICE_UNAVAILABLE,
                                "The file's room could not be checked",
                            );
                        }
                        Ok(true) => {
                            return json_error(
                                StatusCode::FORBIDDEN,
                                "Files in private conversations are not revoked by server rank",
                            );
                        }
                        Ok(false) => {}
                    }
                }
            }
        }
        let Some(uploader) = meta.as_ref().and_then(|meta| meta.uploader_id) else {
            return json_error(
                StatusCode::FORBIDDEN,
                "Only the server owner can revoke a file with no recorded uploader",
            );
        };
        if uploader != caller && !state.outranks(caller, uploader).await {
            return json_error(
                StatusCode::FORBIDDEN,
                "You can only revoke files uploaded by members of lower rank",
            );
        }
        if let Some(channel_id) = meta.and_then(|meta| meta.channel_id) {
            if uploader != caller {
                match state.wdb.get_channel(&channel_id).await {
                    Err(_) => {
                        return json_error(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "The file's room could not be checked",
                        );
                    }
                    Ok(Some(channel))
                        if crate::channel_access::is_conversation(channel.channel_kind) =>
                    {
                        return json_error(
                            StatusCode::FORBIDDEN,
                            "Files in private conversations are not revoked by server rank",
                        );
                    }
                    Ok(_) => {}
                }
            }
        }
    } else {
        let meta = state.upload_registry.get(&req.filename).await;
        match crate::private_file_removal::owner_private_chat_gate(
            &state,
            caller,
            meta.as_ref(),
            req.confirm_conversation_id.as_deref(),
        )
        .await
        {
            Err(response) => return response,
            Ok(None) => {}
            Ok(Some(removal)) => {
                if let Err(error) = crate::private_file_removal::append_removal_log(
                    &state.config.data_dir,
                    caller,
                    "revoke",
                    &req.filename,
                    &removal,
                ) {
                    tracing::error!(%error, "failed to log a private-chat file removal");
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "The removal could not be logged, so nothing was removed",
                    );
                }
            }
        }
    }
    let newly_revoked = match state
        .upload_registry
        .revoke_canonical(&req.filename, state.wdb.engine(), u64::try_from(caller).unwrap_or(0))
        .await
    {
        Ok(revoked) => revoked,
        Err(error) => {
            tracing::error!(%error, "failed to persist upload revocation");
            return json_error(StatusCode::SERVICE_UNAVAILABLE, "Upload revocation could not be saved");
        }
    };
    Json(json!({ "success": true, "revoked": newly_revoked, "filename": req.filename }))
        .into_response()
}

/// List uploaded files (WS-6b). Optionally filter by channel. A non-owner
/// admin is not listed a file recorded as stored in a DM or group they are not
/// in, unless they uploaded it (fifth reply, answer 4); `?channel_id=` for
/// such a chat answers exactly as an unknown id does.
async fn list_uploads(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(query): Query<ListUploadsQuery>,
) -> Response {
    let caller = match admin_auth(&headers, &state).await {
        Ok(caller) => caller,
        Err(resp) => return resp,
    };
    let is_owner = state.is_owner(caller).await;
    let mut hidden_cache: HashMap<String, bool> = HashMap::new();
    let unavailable = |error: crate::error::AppError| {
        tracing::error!(%error, "failed to check upload rows against private chats");
        json_error(StatusCode::SERVICE_UNAVAILABLE, "Storage could not be checked")
    };
    let rows = match query.channel_id {
        Some(ch) => {
            match crate::private_file_removal::storage_row_hidden_from(
                &state,
                caller,
                is_owner,
                Some(&ch),
                false,
                i64::MAX,
                &mut hidden_cache,
            )
            .await
            {
                Ok(false) => state.upload_registry.by_channel(&ch).await,
                Ok(true) => Vec::new(),
                Err(error) => return unavailable(error),
            }
        }
        None => state.upload_registry.list().await,
    };
    let mut files = Vec::with_capacity(rows.len());
    for row in rows {
        match crate::private_file_removal::went_with_its_dm(&state, &row).await {
            Ok(false) => {}
            Ok(true) => continue,
            Err(error) => return unavailable(error),
        }
        match crate::private_file_removal::storage_row_hidden_from(
            &state,
            caller,
            is_owner,
            row.channel_id.as_deref(),
            row.uploader_id == Some(caller),
            row.created_at.timestamp_micros(),
            &mut hidden_cache,
        )
        .await
        {
            Ok(false) => files.push(row),
            Ok(true) => {}
            Err(error) => return unavailable(error),
        }
    }
    Json(json!({ "success": true, "files": files })).into_response()
}
