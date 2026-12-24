//! Job queue for helper-node worker offload.
//!
//! Phase 2: primary owns the queue; workers pull jobs matching their capabilities
//! and report results. No arbitrary addon code execution yet.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use thiserror::Error;
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::nodes::{NodeCapability, NodeRegistry, NodeRegistryError};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JobKind {
    Thumbnail,
    TranscodeVideo,
    TranscodeAudio,
    SearchIndex,
    GenerateWaveform,
    ModerationScan,
    BlobMirror,
    MediaRelay,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum JobStatus {
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled,
    /// Exceeded the retry cap — quarantined for admin inspection. Never
    /// returned by `claim_next`; recoverable only via explicit requeue.
    DeadLettered,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub job_id: String,
    pub kind: JobKind,
    pub payload: serde_json::Value,
    pub status: JobStatus,
    pub assigned_node_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub claimed_at: Option<DateTime<Utc>>,
    pub completed_at: Option<DateTime<Utc>>,
    pub result_payload: Option<serde_json::Value>,
    pub error_message: Option<String>,
    pub retry_count: u32,
    pub max_retries: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitJobRequest {
    pub kind: JobKind,
    pub payload: serde_json::Value,
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimJobRequest {
    pub node_id: String,
    pub node_secret: String,
    /// Retained on the wire for backwards compatibility/diagnostics. The queue
    /// never trusts this list for authorization; registered node capabilities
    /// are authoritative.
    pub capabilities: Vec<NodeCapability>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobResultRequest {
    pub node_id: String,
    pub node_secret: String,
    pub success: bool,
    #[serde(default)]
    pub result_payload: Option<serde_json::Value>,
    #[serde(default)]
    pub error_message: Option<String>,
}

fn default_max_retries() -> u32 {
    3
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct JobQueueData {
    jobs: Vec<Job>,
    /// How many join-token jobs each node was handed in a row.
    #[serde(skip)]
    tokens_in_a_row: HashMap<String, u32>,
}

#[derive(Clone, Debug)]
pub struct JobQueue {
    storage_path: Option<PathBuf>,
    inner: Arc<RwLock<JobQueueData>>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum JobQueueError {
    #[error("job not found")]
    JobNotFound,
    #[error("job is not in a claimable state or is owned by another node")]
    NotClaimable,
    #[error("node secret did not match")]
    InvalidNodeSecret,
    #[error("node has been revoked")]
    NodeRevoked,
    #[error("no matching job for node capabilities")]
    NoMatchingJob,
    #[error("persistence failed: {0}")]
    Persistence(String),
}

/// The media jobs that take people out of a LiveKit call.
pub const REMOVE_PARTICIPANTS: &str = "remove_participants";
pub const REMOVE_ROOM_PARTICIPANTS: &str = "remove_room_participants";

/// The Media Node keeps up to 1024 removals waiting (MAX_QUEUED_REMOVALS there) and
/// refuses more, and three refusals set a job aside. So it is handed no more than
/// this many at once; the rest wait here.
const MAX_REMOVALS_AT_NODE: usize = 256;
/// Of those, removals that end single sign-ins. Anybody can make many by signing in
/// and out, and the node works through them in order: a ban must not wait for that.
const MAX_SIGN_OUTS_AT_NODE: usize = 32;
/// After this many join tokens in a row, a node gets the oldest other job. One
/// member can ask for tokens as fast as a node may claim jobs, and would otherwise
/// hold back every removal and every mute.
const TOKENS_IN_A_ROW: u32 = 4;
/// A removal still running after this long was lost with a node that was killed.
/// It must not count against the limit for good.
const REMOVAL_LOST_AFTER_MINUTES: i64 = 10;
/// Finished removals are of no use to anybody, and every write saves the whole file.
const FINISHED_REMOVALS_KEPT_MINUTES: i64 = 60;

/// For Admin › Rules overview.
pub(crate) fn file_is_damaged(path: &Path) -> bool {
    match std::fs::read(path) {
        Ok(bytes) => crate::sidecar_store::from_object::<JobQueueData>(&bytes).is_err(),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

impl JobQueue {
    #[cfg(test)]
    pub fn new_in_memory() -> Self {
        Self {
            storage_path: None,
            inner: Arc::new(RwLock::new(JobQueueData::default())),
        }
    }

    pub fn new_persistent(storage_path: PathBuf) -> Self {
        // The queue holds job results such as minted LiveKit tokens; an older
        // build wrote it with the process umask, so make an existing file
        // private before using it, like the node registry.
        #[cfg(unix)]
        if let Ok(metadata) = std::fs::symlink_metadata(&storage_path) {
            use std::os::unix::fs::PermissionsExt;
            if metadata.is_file() && metadata.permissions().mode() & 0o077 != 0 {
                if let Err(error) =
                    std::fs::set_permissions(&storage_path, std::fs::Permissions::from_mode(0o600))
                {
                    tracing::warn!(
                        path = %storage_path.display(),
                        %error,
                        "cannot make job queue private"
                    );
                }
            }
        }
        let (data, unusable): (JobQueueData, _) = crate::sidecar_store::read_or_set_aside(
            &storage_path, "Work that waited for a helper machine is forgotten.");
        Self {
            // Without a path the queue lives in memory only.
            storage_path: unusable.is_none().then_some(storage_path),
            inner: Arc::new(RwLock::new(data)),
        }
    }

    pub async fn submit(&self, req: SubmitJobRequest) -> Job {
        let job = new_job(req);
        let mut data = self.inner.write().await;
        data.jobs.push(job.clone());
        self.persist_locked(&data).await.ok();
        job
    }

    /// Queue LiveKit removals with one write to disk. They are in the queue even
    /// when that write fails; the error says that a restart would lose them.
    pub async fn submit_removals(&self, payloads: Vec<serde_json::Value>) -> Result<(), JobQueueError> {
        let mut data = self.inner.write().await;
        let now = Utc::now();
        data.jobs.retain(|job| {
            !is_removal(job)
                || matches!(job.status, JobStatus::Pending | JobStatus::Running)
                || now - job.completed_at.unwrap_or(job.created_at)
                    < chrono::Duration::minutes(FINISHED_REMOVALS_KEPT_MINUTES)
        });
        data.jobs.extend(payloads.into_iter().map(|payload| {
            new_job(SubmitJobRequest { kind: JobKind::MediaRelay, payload, max_retries: 2 })
        }));
        self.persist_locked(&data).await
    }

    /// Take the released rooms out of one account's channel-ban removals that are
    /// older than its lifted ban. A waiting job with no room left is cancelled. One a
    /// node already holds runs there or not, but is not handed out a second time.
    /// Returns how many jobs were cancelled.
    pub async fn release_room_bans(
        &self,
        account_prefix: &str,
        released_rooms: &HashSet<String>,
        lifted_at_ms: i64,
    ) -> usize {
        let mut data = self.inner.write().await;
        let (mut cancelled, mut changed) = (0, false);
        for job in data.jobs.iter_mut() {
            if !matches!(job.status, JobStatus::Pending | JobStatus::Running)
                || media_operation(job) != REMOVE_ROOM_PARTICIPANTS
                || job.payload["mode"] != "ban"
                || job.payload["accountPrefix"] != account_prefix
                || job.payload["cutoffAtMs"].as_i64().is_none_or(|at| at >= lifted_at_ms)
            {
                continue;
            }
            let Some(rooms) = job.payload["rooms"].as_array_mut() else { continue };
            let before = rooms.len();
            rooms.retain(|room| !room["roomId"].as_str().is_some_and(|id| released_rooms.contains(id)));
            changed |= rooms.len() != before;
            if rooms.is_empty() && job.status == JobStatus::Pending {
                job.status = JobStatus::Cancelled;
                job.completed_at = Some(Utc::now());
                cancelled += 1;
            }
        }
        if changed {
            self.persist_locked(&data).await.ok();
        }
        cancelled
    }

    pub async fn claim_next(
        &self,
        node_registry: &NodeRegistry,
        req: ClaimJobRequest,
    ) -> Result<Job, JobQueueError> {
        // Authenticate the actual Authority-issued node credential. Never trust
        // nodeId alone and never grant capabilities merely because the helper
        // included them in the claim request.
        let node = node_registry
            .authenticate_node(&req.node_id, &req.node_secret)
            .await
            .map_err(map_node_auth_error)?;

        let mut data = self.inner.write().await;
        // A job may optionally carry an Authority-selected assignedNodeId in its
        // payload (media routing uses this). Such a job is claimable only by that
        // exact node. Untargeted legacy jobs remain pool-claimable.
        // Somebody waits for a join token, so that job goes first. Then a lifted ban:
        // behind a row of removals it would let the node throw out somebody who is
        // allowed back in. `min_by_key` keeps the oldest-first order among equals.
        let now = Utc::now();
        let at_node: Vec<&Job> = data
            .jobs
            .iter()
            .filter(|j| {
                j.status == JobStatus::Running
                    && j.assigned_node_id.as_deref() == Some(node.node_id.as_str())
                    && is_removal(j)
                    && !is_release(j)
                    && j.claimed_at.is_some_and(|at| {
                        now - at < chrono::Duration::minutes(REMOVAL_LOST_AFTER_MINUTES)
                    })
            })
            .collect();
        let node_is_full = at_node.len() >= MAX_REMOVALS_AT_NODE;
        let sign_outs_wait =
            at_node.iter().filter(|j| is_single_sign_out(j)).count() >= MAX_SIGN_OUTS_AT_NODE;
        let token_turn = data.tokens_in_a_row.get(&node.node_id).copied().unwrap_or(0) < TOKENS_IN_A_ROW;
        let idx = data
            .jobs
            .iter()
            .enumerate()
            .filter(|(_, j)| {
                j.status == JobStatus::Pending
                    && job_targets_node(j, &node.node_id)
                    && job_kind_matches_capabilities(&j.kind, &node.capabilities)
                    && (!node_is_full || !is_removal(j) || is_release(j))
                    && !(sign_outs_wait && is_single_sign_out(j))
            })
            .min_by_key(|(_, j)| match () {
                () if somebody_waits_for(j, now) => if token_turn { 0 } else { 4 },
                () if is_release(j) => 1,
                () if is_single_sign_out(j) => 3,
                () => 2,
            })
            .map(|(idx, _)| idx);
        let Some(idx) = idx else {
            return Err(JobQueueError::NoMatchingJob);
        };
        if somebody_waits_for(&data.jobs[idx], now) {
            *data.tokens_in_a_row.entry(node.node_id.clone()).or_default() += 1;
        } else {
            data.tokens_in_a_row.remove(&node.node_id);
        }
        let job = &mut data.jobs[idx];
        job.status = JobStatus::Running;
        job.assigned_node_id = Some(node.node_id);
        job.claimed_at = Some(Utc::now());
        job.completed_at = None;
        let updated = job.clone();
        self.persist_locked(&data).await.ok();
        Ok(updated)
    }

    pub async fn report_result(
        &self,
        node_registry: &NodeRegistry,
        job_id: &str,
        req: JobResultRequest,
    ) -> Result<Job, JobQueueError> {
        node_registry
            .authenticate_node(&req.node_id, &req.node_secret)
            .await
            .map_err(map_node_auth_error)?;

        let mut data = self.inner.write().await;
        let job = data
            .jobs
            .iter_mut()
            .find(|j| j.job_id == job_id)
            .ok_or(JobQueueError::JobNotFound)?;

        // Only the node that successfully claimed the running job may complete
        // or fail it. This stops one paired helper from forging another helper's
        // result, which is especially important when Media Nodes are shared.
        if job.status != JobStatus::Running
            || job.assigned_node_id.as_deref() != Some(req.node_id.as_str())
        {
            return Err(JobQueueError::NotClaimable);
        }

        if req.success {
            job.status = JobStatus::Completed;
            job.result_payload = req.result_payload;
            job.error_message = None;
        } else {
            job.retry_count += 1;
            if was_lifted(job) {
                job.status = JobStatus::Cancelled;
            } else if job.retry_count > job.max_retries {
                // Retry cap exceeded — quarantine instead of terminal-fail.
                // Dead-letter preserves payload + error for admin inspection.
                job.status = JobStatus::DeadLettered;
            } else {
                job.status = JobStatus::Pending;
                job.assigned_node_id = None;
                job.claimed_at = None;
            }
            job.error_message = req.error_message;
        }
        job.completed_at = Some(Utc::now());
        let updated = job.clone();
        if let Some(warning) = removal_set_aside_warning(&updated) {
            tracing::warn!("{warning}");
        }
        self.persist_locked(&data).await.ok();
        Ok(updated)
    }

    pub async fn list_jobs(&self, status_filter: Option<JobStatus>) -> Vec<Job> {
        let data = self.inner.read().await;
        match status_filter {
            Some(s) => data
                .jobs
                .iter()
                .filter(|j| j.status == s)
                .cloned()
                .collect(),
            None => data.jobs.clone(),
        }
    }

    pub async fn cancel_job(&self, job_id: &str) -> Result<Job, JobQueueError> {
        let mut data = self.inner.write().await;
        let job = data
            .jobs
            .iter_mut()
            .find(|j| j.job_id == job_id)
            .ok_or(JobQueueError::JobNotFound)?;
        job.status = JobStatus::Cancelled;
        let updated = job.clone();
        self.persist_locked(&data).await.ok();
        Ok(updated)
    }

    /// Admin recovery path: return a dead-lettered job to the claimable pool.
    /// Resets retry_count so the cap applies fresh. Only DeadLettered jobs are
    /// eligible — requeueing a running/completed job would corrupt state.
    pub async fn requeue_job(&self, job_id: &str) -> Result<Job, JobQueueError> {
        let mut data = self.inner.write().await;
        let job = data
            .jobs
            .iter_mut()
            .find(|j| j.job_id == job_id)
            .ok_or(JobQueueError::JobNotFound)?;
        if job.status != JobStatus::DeadLettered {
            return Err(JobQueueError::NotClaimable);
        }
        job.status = JobStatus::Pending;
        job.retry_count = 0;
        job.assigned_node_id = None;
        job.claimed_at = None;
        let updated = job.clone();
        self.persist_locked(&data).await.ok();
        Ok(updated)
    }

    pub async fn reap_stale_jobs(
        &self,
        node_registry: &NodeRegistry,
        running_timeout: Duration,
    ) -> Vec<Job> {
        let mut requeued = Vec::new();
        let mut data = self.inner.write().await;
        let now = Utc::now();
        let Ok(timeout) = chrono::Duration::from_std(running_timeout) else {
            return requeued;
        };
        for job in data.jobs.iter_mut() {
            if job.status != JobStatus::Running {
                continue;
            }
            let Some(claimed) = job.claimed_at else {
                continue;
            };
            if now - claimed <= timeout {
                continue;
            }
            // Check if the assigned node is still online
            if let Some(node_id) = &job.assigned_node_id {
                let nodes = node_registry.list_nodes().await;
                let node_online = nodes
                    .iter()
                    .any(|n| n.node_id == *node_id && n.status == crate::nodes::NodeStatus::Online);
                if node_online {
                    // Node is alive — maybe just slow. Don't reap yet.
                    continue;
                }
            }
            // Requeue — unless the retry cap is exhausted, in which case the
            // job dead-letters instead of looping forever (a vanished node +
            // poison job would otherwise requeue every reap tick forever).
            job.assigned_node_id = None;
            job.claimed_at = None;
            job.retry_count += 1;
            if was_lifted(job) {
                job.status = JobStatus::Cancelled;
            } else if job.retry_count > job.max_retries {
                job.status = JobStatus::DeadLettered;
            } else {
                job.status = JobStatus::Pending;
            }
            if let Some(warning) = removal_set_aside_warning(job) {
                tracing::warn!("{warning}");
            }
            requeued.push(job.clone());
        }
        if !requeued.is_empty() {
            self.persist_locked(&data).await.ok();
        }
        requeued
    }

    async fn persist_locked(&self, data: &JobQueueData) -> Result<(), JobQueueError> {
        let Some(path) = &self.storage_path else {
            return Ok(());
        };
        let path = path.clone();
        let content = serde_json::to_string_pretty(data)
            .map_err(|e| JobQueueError::Persistence(e.to_string()))?;
        tokio::task::spawn_blocking(move || persist_private_queue(&path, content.as_bytes()))
            .await
            .map_err(|error| JobQueueError::Persistence(error.to_string()))?
    }
}

/// Write the queue through a fresh 0600 temporary file and rename it into
/// place, so job results (minted LiveKit tokens) are never readable by other
/// local accounts, not even briefly.
fn persist_private_queue(path: &Path, content: &[u8]) -> Result<(), JobQueueError> {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;

    let parent = path
        .parent()
        .ok_or_else(|| JobQueueError::Persistence("job queue path has no parent".into()))?;
    fs::create_dir_all(parent).map_err(|error| JobQueueError::Persistence(error.to_string()))?;

    let temporary = parent.join(format!(".job-queue-{}.tmp", Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&temporary)?;
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        #[cfg(unix)]
        fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|error| {
        JobQueueError::Persistence(format!(
            "could not save job queue {}: {error}",
            path.display()
        ))
    })
}

fn map_node_auth_error(error: NodeRegistryError) -> JobQueueError {
    match error {
        NodeRegistryError::NodeRevoked => JobQueueError::NodeRevoked,
        _ => JobQueueError::InvalidNodeSecret,
    }
}

/// What to log when a removal is given up, or `None` for any other job. It names no
/// person: the job id leads an operator to the job.
fn removal_set_aside_warning(job: &Job) -> Option<String> {
    if job.status != JobStatus::DeadLettered || !is_removal(job) {
        return None;
    }
    let node = job.payload.get("assignedNodeId").and_then(|value| value.as_str()).unwrap_or("unknown");
    let error = job.error_message.as_deref().unwrap_or("the Media Node stopped answering");
    if is_release(job) {
        return Some(format!(
            "a lifted channel ban did not reach the Media Node, which may keep removing the person \
             from that LiveKit room for an hour or longer. If the error says unsupported media \
             operation, update the Media Node program (scripts/wabi-media-node.py) to match this \
             Wabi server. Job {}, node {node}, error: {error}",
            job.job_id
        ));
    }
    let call = match media_operation(job) {
        REMOVE_ROOM_PARTICIPANTS => "that LiveKit room",
        _ => "a LiveKit call",
    };
    Some(format!(
        "a LiveKit removal was not carried out; the person may still be in {call}. If the \
         error says unsupported media operation, update the Media Node program \
         (scripts/wabi-media-node.py) to match this Wabi server. Job {}, node {node}, error: {error}",
        job.job_id
    ))
}

fn new_job(req: SubmitJobRequest) -> Job {
    Job {
        job_id: new_id("job"),
        kind: req.kind,
        payload: req.payload,
        status: JobStatus::Pending,
        assigned_node_id: None,
        created_at: Utc::now(),
        claimed_at: None,
        completed_at: None,
        result_payload: None,
        error_message: None,
        retry_count: 0,
        max_retries: req.max_retries,
    }
}

/// Whether this job says that a channel ban was lifted. The Media Node carries it
/// out at once, without asking LiveKit.
fn is_release(job: &Job) -> bool {
    media_operation(job) == REMOVE_ROOM_PARTICIPANTS && job.payload["mode"] == "release"
}

/// Whether this removal ends single sign-ins only, not an account or everybody.
fn is_single_sign_out(job: &Job) -> bool {
    media_operation(job) == REMOVE_PARTICIPANTS
        && job.payload["signInTags"].as_array().is_some_and(|tags| !tags.is_empty())
}

/// Whether every room of this channel-ban removal was released since it was handed
/// to a node. If the node gives it back, it must not go out again: a restarted node
/// has forgotten that the ban was lifted.
fn was_lifted(job: &Job) -> bool {
    media_operation(job) == REMOVE_ROOM_PARTICIPANTS
        && job.payload["rooms"].as_array().is_some_and(Vec::is_empty)
}

/// Whether this job takes people out of a LiveKit call, or lifts such a removal.
fn is_removal(job: &Job) -> bool {
    matches!(media_operation(job), REMOVE_PARTICIPANTS | REMOVE_ROOM_PARTICIPANTS)
}

/// The `operation` a media job carries, or "" for any other job.
fn media_operation(job: &Job) -> &str {
    if job.kind != JobKind::MediaRelay {
        return "";
    }
    job.payload.get("operation").and_then(|value| value.as_str()).unwrap_or("")
}

/// Whether a person is still waiting for this join token. The request gives up
/// after 15 seconds (`api::media::MEDIA_TOKEN_WAIT`); an older token job has no
/// one behind it and must not hold up the removals.
fn somebody_waits_for(job: &Job, now: DateTime<Utc>) -> bool {
    media_operation(job) == "mint_token" && now - job.created_at < chrono::Duration::seconds(30)
}

fn job_targets_node(job: &Job, node_id: &str) -> bool {
    job.payload
        .get("assignedNodeId")
        .and_then(|value| value.as_str())
        .is_none_or(|target| target == node_id)
}

fn job_kind_matches_capabilities(kind: &JobKind, capabilities: &[NodeCapability]) -> bool {
    let required = match kind {
        JobKind::Thumbnail => &[NodeCapability::ThumbnailWorker][..],
        JobKind::TranscodeVideo => &[NodeCapability::TranscodeWorker][..],
        JobKind::TranscodeAudio => &[NodeCapability::TranscodeWorker][..],
        JobKind::SearchIndex => &[NodeCapability::SearchIndexer][..],
        JobKind::GenerateWaveform => &[NodeCapability::TranscodeWorker][..],
        JobKind::ModerationScan => &[NodeCapability::CpuWorker][..],
        JobKind::BlobMirror => &[NodeCapability::BlobCache][..],
        JobKind::MediaRelay => &[NodeCapability::MediaRelay][..],
    };
    required.iter().any(|cap| capabilities.contains(cap))
}

fn new_id(prefix: &str) -> String {
    format!("{}-{}", prefix, Uuid::new_v4())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::{JoinNodeRequest, NodeCapability, NodeReachability, NodeRegistry};

    fn test_queue() -> JobQueue {
        JobQueue::new_in_memory()
    }

    fn test_registry(_node_id: &str) -> NodeRegistry {
        NodeRegistry::new_in_memory("authority-test".to_string())
    }

    async fn pair_node(
        reg: &NodeRegistry,
        name: &str,
        capabilities: Vec<NodeCapability>,
    ) -> crate::nodes::JoinNodeResponse {
        let token = reg
            .create_pairing_token(name.to_string(), capabilities, Duration::from_secs(60))
            .await
            .unwrap();
        reg.join_with_token(JoinNodeRequest {
            token: token.token,
            display_name: name.to_string(),
            public_key: format!("pk-{name}"),
            reachability: NodeReachability::OutboundOnly,
            endpoint: None,
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn submit_creates_pending_job() {
        let q = test_queue();
        let job = q
            .submit(SubmitJobRequest {
                kind: JobKind::Thumbnail,
                payload: serde_json::json!({"fileId": "abc123"}),
                max_retries: 2,
            })
            .await;
        assert_eq!(job.status, JobStatus::Pending);
        assert_eq!(job.kind, JobKind::Thumbnail);
        assert!(job.job_id.starts_with("job-"));

        let pending = q.list_jobs(Some(JobStatus::Pending)).await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].job_id, job.job_id);
    }

    #[tokio::test]
    async fn claim_matches_registered_capabilities_and_transitions_to_running() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let good = pair_node(
            &reg,
            "thumb-worker",
            vec![NodeCapability::ThumbnailWorker, NodeCapability::CpuWorker],
        )
        .await;
        let bad = pair_node(&reg, "bad", vec![NodeCapability::CpuWorker]).await;

        let job = q
            .submit(SubmitJobRequest {
                kind: JobKind::Thumbnail,
                payload: serde_json::json!({"fileId": "img"}),
                max_retries: 1,
            })
            .await;

        // A helper cannot escalate by self-declaring ThumbnailWorker.
        let bad_claim = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: bad.node.node_id.clone(),
                    node_secret: bad.node_secret.clone(),
                    capabilities: vec![NodeCapability::ThumbnailWorker],
                },
            )
            .await;
        assert!(matches!(bad_claim, Err(JobQueueError::NoMatchingJob)));

        let claimed = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: good.node.node_id.clone(),
                    node_secret: good.node_secret.clone(),
                    capabilities: vec![],
                },
            )
            .await
            .unwrap();

        assert_eq!(claimed.job_id, job.job_id);
        assert_eq!(claimed.status, JobStatus::Running);
        assert_eq!(claimed.assigned_node_id, Some(good.node.node_id));
    }

    #[tokio::test]
    async fn wrong_secret_cannot_claim_job() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "worker", vec![NodeCapability::ThumbnailWorker]).await;
        q.submit(SubmitJobRequest {
            kind: JobKind::Thumbnail,
            payload: serde_json::json!({}),
            max_retries: 1,
        })
        .await;

        let claim = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: node.node.node_id,
                    node_secret: "wrong".into(),
                    capabilities: vec![NodeCapability::ThumbnailWorker],
                },
            )
            .await;
        assert_eq!(claim.unwrap_err(), JobQueueError::InvalidNodeSecret);
    }

    #[tokio::test]
    async fn targeted_media_job_can_only_be_claimed_by_selected_node() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let selected = pair_node(&reg, "selected", vec![NodeCapability::MediaRelay]).await;
        let other = pair_node(&reg, "other", vec![NodeCapability::MediaRelay]).await;
        let job = q
            .submit(SubmitJobRequest {
                kind: JobKind::MediaRelay,
                payload: serde_json::json!({"assignedNodeId": selected.node.node_id}),
                max_retries: 1,
            })
            .await;

        let other_claim = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: other.node.node_id,
                    node_secret: other.node_secret,
                    capabilities: vec![NodeCapability::MediaRelay],
                },
            )
            .await;
        assert_eq!(other_claim.unwrap_err(), JobQueueError::NoMatchingJob);

        let claimed = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: selected.node.node_id.clone(),
                    node_secret: selected.node_secret.clone(),
                    capabilities: vec![],
                },
            )
            .await
            .unwrap();
        assert_eq!(claimed.job_id, job.job_id);
    }

    fn media_job(node_id: &str, operation: &str, extra: serde_json::Value) -> SubmitJobRequest {
        let mut payload = serde_json::json!({"operation": operation, "assignedNodeId": node_id});
        for (key, value) in extra.as_object().into_iter().flatten() {
            payload[key] = value.clone();
        }
        SubmitJobRequest { kind: JobKind::MediaRelay, payload, max_retries: 2 }
    }

    async fn claim(
        q: &JobQueue,
        reg: &NodeRegistry,
        node: &crate::nodes::JoinNodeResponse,
    ) -> Result<Job, JobQueueError> {
        q.claim_next(
            reg,
            ClaimJobRequest {
                node_id: node.node.node_id.clone(),
                node_secret: node.node_secret.clone(),
                capabilities: vec![],
            },
        )
        .await
    }

    /// Somebody joining a call gives up after 15 seconds, so their token job
    /// must not wait behind a row of others.
    #[tokio::test]
    async fn a_join_token_job_is_handed_out_before_older_jobs() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        let mut expected = Vec::new();
        for _ in 0..3 {
            let job = q.submit(media_job(&node.node.node_id, "update_participant_permissions", serde_json::json!({}))).await;
            expected.push(job.job_id);
        }
        let token = q.submit(media_job(&node.node.node_id, "mint_token", serde_json::json!({}))).await;
        expected.insert(0, token.job_id);
        let mut claimed = Vec::new();
        for _ in 0..4 {
            claimed.push(claim(&q, &reg, &node).await.unwrap().job_id);
        }
        assert_eq!(claimed, expected);
    }

    /// Its request gave up long ago. Many of these must not keep a removal waiting.
    #[tokio::test]
    async fn a_join_token_job_nobody_waits_for_keeps_its_place() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        let removal = q.submit(media_job(&node.node.node_id, "update_participant_permissions", serde_json::json!({}))).await;
        q.submit(media_job(&node.node.node_id, "mint_token", serde_json::json!({}))).await;
        q.inner.write().await.jobs[1].created_at = Utc::now() - chrono::Duration::seconds(31);
        assert_eq!(claim(&q, &reg, &node).await.unwrap().job_id, removal.job_id);
    }

    #[tokio::test]
    async fn a_join_token_job_of_another_node_is_never_handed_out() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        let other = pair_node(&reg, "other", vec![NodeCapability::MediaRelay]).await;
        q.submit(media_job(&other.node.node_id, "mint_token", serde_json::json!({}))).await;
        assert_eq!(claim(&q, &reg, &node).await.unwrap_err(), JobQueueError::NoMatchingJob);
        let own = q.submit(media_job(&node.node.node_id, "update_participant_permissions", serde_json::json!({}))).await;
        assert_eq!(claim(&q, &reg, &node).await.unwrap().job_id, own.job_id);
    }

    /// The node refuses what does not fit in its own queue, and a job refused
    /// three times is set aside: somebody would stay in the call.
    #[tokio::test]
    async fn a_node_is_never_handed_more_removals_than_it_can_hold() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        let target = serde_json::json!({"operation": REMOVE_PARTICIPANTS, "assignedNodeId": node.node.node_id});
        q.submit_removals(vec![target; MAX_REMOVALS_AT_NODE + 1]).await.unwrap();
        let first = claim(&q, &reg, &node).await.unwrap();
        for _ in 1..MAX_REMOVALS_AT_NODE {
            claim(&q, &reg, &node).await.unwrap();
        }
        assert_eq!(claim(&q, &reg, &node).await.unwrap_err(), JobQueueError::NoMatchingJob);
        // Other work still goes out, and a finished removal makes room.
        let token = q.submit(media_job(&node.node.node_id, "mint_token", serde_json::json!({}))).await;
        assert_eq!(claim(&q, &reg, &node).await.unwrap().job_id, token.job_id);
        q.report_result(&reg, &first.job_id, result_from(&node, true)).await.unwrap();
        claim(&q, &reg, &node).await.unwrap();
        // Removals lost with a killed node stop counting.
        q.submit_removals(vec![serde_json::json!({"operation": REMOVE_PARTICIPANTS})]).await.unwrap();
        assert!(claim(&q, &reg, &node).await.is_err());
        for job in q.inner.write().await.jobs.iter_mut().filter(|job| job.status == JobStatus::Running) {
            job.claimed_at = Some(Utc::now() - chrono::Duration::minutes(11));
        }
        claim(&q, &reg, &node).await.unwrap();
    }

    #[tokio::test]
    async fn join_tokens_cannot_hold_back_other_jobs_for_good() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        q.submit_removals(vec![serde_json::json!({"operation": REMOVE_PARTICIPANTS}); 2]).await.unwrap();
        for _ in 0..12 {
            q.submit(media_job(&node.node.node_id, "mint_token", serde_json::json!({}))).await;
        }
        let mut order = String::new();
        while let Ok(job) = claim(&q, &reg, &node).await {
            order.push(if media_operation(&job) == "mint_token" { 't' } else { 'r' });
        }
        assert_eq!(order, "ttttrttttrtttt");
    }

    /// Anybody can sign in and out all day. A ban goes first, and the node never
    /// holds a long row of those.
    #[tokio::test]
    async fn single_sign_outs_wait_behind_a_ban() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        let sign_out = serde_json::json!({"operation": REMOVE_PARTICIPANTS, "signInTags": ["aa"]});
        q.submit_removals(vec![sign_out; MAX_SIGN_OUTS_AT_NODE + 1]).await.unwrap();
        let ban = serde_json::json!({"operation": REMOVE_PARTICIPANTS, "signInTags": [], "accountPrefixes": ["user:7:"]});
        q.submit_removals(vec![ban.clone()]).await.unwrap();
        assert_eq!(claim(&q, &reg, &node).await.unwrap().payload, ban);
        for _ in 0..MAX_SIGN_OUTS_AT_NODE {
            claim(&q, &reg, &node).await.unwrap();
        }
        assert!(claim(&q, &reg, &node).await.is_err());
        q.submit_removals(vec![ban.clone()]).await.unwrap();
        assert_eq!(claim(&q, &reg, &node).await.unwrap().payload, ban);
    }

    fn room_job(mode: &str, account: &str, at_ms: i64, rooms: &[&str]) -> serde_json::Value {
        serde_json::json!({
            "operation": REMOVE_ROOM_PARTICIPANTS, "mode": mode, "accountPrefix": account, "cutoffAtMs": at_ms,
            "rooms": rooms.iter().map(|id| serde_json::json!({"roomId": id})).collect::<Vec<_>>(),
        })
    }

    #[tokio::test]
    async fn a_lifted_ban_goes_before_removals_but_after_a_join_token() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        let removals = vec![room_job("ban", "user:7:", 1, &["a"]); MAX_REMOVALS_AT_NODE + 1];
        q.submit_removals(removals).await.unwrap();
        for _ in 0..MAX_REMOVALS_AT_NODE {
            claim(&q, &reg, &node).await.unwrap();
        }
        // The node holds as many removals as it may; a lifted ban still goes out.
        q.submit_removals(vec![room_job("release", "user:7:", 2, &["a"])]).await.unwrap();
        q.submit(media_job(&node.node.node_id, "mint_token", serde_json::json!({}))).await;
        let mut order = Vec::new();
        while let Ok(job) = claim(&q, &reg, &node).await {
            order.push(media_operation(&job).to_string() + job.payload["mode"].as_str().unwrap_or(""));
        }
        assert_eq!(order, ["mint_token", "remove_room_participantsrelease"]);
    }

    #[tokio::test]
    async fn a_lifted_ban_calls_back_only_its_own_waiting_removals() {
        let q = test_queue();
        q.submit_removals(vec![
            room_job("ban", "user:7:", 1, &["a", "b"]),  // called back
            room_job("ban", "user:7:", 1, &["a", "c"]),  // a ban in c still holds
            room_job("ban", "user:7:", 9, &["a"]),       // banned again since
            room_job("ban", "user:70:", 1, &["a"]),      // somebody else
            room_job("kick", "user:7:", 1, &["a"]),      // a kick is not a ban
            room_job("release", "user:7:", 1, &["a"]),
            serde_json::json!({"operation": REMOVE_PARTICIPANTS, "accountPrefix": "user:7:"}),
            room_job("ban", "user:7:", 1, &["a"]),
            room_job("ban", "user:7:", 1, &["a"]),
        ])
        .await
        .unwrap();
        {
            let mut data = q.inner.write().await;
            data.jobs[7].status = JobStatus::Running;
            data.jobs[8].status = JobStatus::Completed;
        }
        let released = ["a", "b"].map(String::from).into();
        assert_eq!(q.release_room_bans("user:7:", &released, 5).await, 1);
        let status: Vec<_> = q.list_jobs(None).await.into_iter().map(|job| job.status).collect();
        use JobStatus::*;
        assert_eq!(status, [Cancelled, Pending, Pending, Pending, Pending, Pending, Pending, Running, Completed]);
    }

    #[tokio::test]
    async fn only_removals_finished_an_hour_ago_are_forgotten() {
        let q = test_queue();
        let removal = || serde_json::json!({"operation": REMOVE_PARTICIPANTS});
        q.submit_removals(vec![removal(); 5]).await.unwrap();
        q.submit(media_job("n", "mint_token", serde_json::json!({}))).await;
        {
            let mut data = q.inner.write().await;
            for job in &mut data.jobs {
                job.created_at = Utc::now() - chrono::Duration::hours(2);
            }
            use JobStatus::*;
            for (job, status) in data.jobs.iter_mut().zip([Completed, DeadLettered, Cancelled, Pending, Running, Completed]) {
                job.status = status;
            }
        }
        q.submit_removals(vec![removal()]).await.unwrap();
        let left: Vec<_> = q.list_jobs(None).await.into_iter().map(|job| (media_operation(&job).to_string(), job.status)).collect();
        let op = REMOVE_PARTICIPANTS.to_string();
        assert_eq!(left, [
            (op.clone(), JobStatus::Pending),
            (op.clone(), JobStatus::Running),
            ("mint_token".into(), JobStatus::Completed),
            (op, JobStatus::Pending),
        ]);
    }

    #[tokio::test]
    async fn a_removal_that_is_set_aside_says_so_and_names_nobody() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let node = pair_node(&reg, "media", vec![NodeCapability::MediaRelay]).await;
        q.submit_removals(vec![serde_json::json!({
            "operation": REMOVE_PARTICIPANTS, "assignedNodeId": node.node.node_id,
            "accountPrefixes": ["user:42:"], "identities": ["user:42"],
        })])
        .await
        .unwrap();
        let mut last = q.list_jobs(None).await.remove(0);
        for _ in 0..3 {
            assert_eq!(removal_set_aside_warning(&last), None, "{:?}", last.status);
            let job = claim(&q, &reg, &node).await.unwrap();
            last = q.report_result(&reg, &job.job_id, result_from(&node, false)).await.unwrap();
        }
        assert_eq!(last.status, JobStatus::DeadLettered);
        let warning = removal_set_aside_warning(&last).unwrap();
        for part in ["may still be in a LiveKit call", "update the Media Node", &last.job_id, &node.node.node_id,
            "unsupported media operation: remove_participants"] {
            assert!(warning.contains(part), "no {part:?} in: {warning}");
        }
        assert!(!warning.contains("user:"), "{warning}");

        last.payload = serde_json::json!({"operation": REMOVE_ROOM_PARTICIPANTS, "mode": "kick", "accountPrefix": "user:42:"});
        let warning = removal_set_aside_warning(&last).unwrap();
        assert!(warning.contains("may still be in that LiveKit room"), "{warning}");
        assert!(warning.contains("update the Media Node") && !warning.contains("user:"), "{warning}");

        last.payload["mode"] = "release".into();
        let warning = removal_set_aside_warning(&last).unwrap();
        assert!(warning.contains("a lifted channel ban") && !warning.contains("user:"), "{warning}");

        last.payload = serde_json::json!({"operation": "mint_token"});
        assert_eq!(removal_set_aside_warning(&last), None);
    }

    fn result_from(node: &crate::nodes::JoinNodeResponse, success: bool) -> JobResultRequest {
        JobResultRequest {
            node_id: node.node.node_id.clone(),
            node_secret: node.node_secret.clone(),
            success,
            result_payload: None,
            error_message: (!success).then(|| "unsupported media operation: remove_participants".into()),
        }
    }

    #[tokio::test]
    async fn report_success_requires_claim_owner_and_secret() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let owner = pair_node(&reg, "owner", vec![NodeCapability::ThumbnailWorker]).await;
        let other = pair_node(&reg, "other", vec![NodeCapability::ThumbnailWorker]).await;
        let job = q
            .submit(SubmitJobRequest {
                kind: JobKind::Thumbnail,
                payload: serde_json::json!({"fileId": "img"}),
                max_retries: 1,
            })
            .await;

        q.claim_next(
            &reg,
            ClaimJobRequest {
                node_id: owner.node.node_id.clone(),
                node_secret: owner.node_secret.clone(),
                capabilities: vec![],
            },
        )
        .await
        .unwrap();

        let forged = q
            .report_result(
                &reg,
                &job.job_id,
                JobResultRequest {
                    node_id: other.node.node_id,
                    node_secret: other.node_secret,
                    success: true,
                    result_payload: None,
                    error_message: None,
                },
            )
            .await;
        assert_eq!(forged.unwrap_err(), JobQueueError::NotClaimable);

        let wrong_secret = q
            .report_result(
                &reg,
                &job.job_id,
                JobResultRequest {
                    node_id: owner.node.node_id.clone(),
                    node_secret: "wrong".into(),
                    success: true,
                    result_payload: None,
                    error_message: None,
                },
            )
            .await;
        assert_eq!(wrong_secret.unwrap_err(), JobQueueError::InvalidNodeSecret);

        let result = q
            .report_result(
                &reg,
                &job.job_id,
                JobResultRequest {
                    node_id: owner.node.node_id,
                    node_secret: owner.node_secret,
                    success: true,
                    result_payload: Some(serde_json::json!({"ok": true})),
                    error_message: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(result.status, JobStatus::Completed);
    }

    #[tokio::test]
    async fn report_failure_retries_then_dead_letters_after_max() {
        let q = test_queue();
        let reg = test_registry("ignored");
        let joined = pair_node(&reg, "worker", vec![NodeCapability::ThumbnailWorker]).await;
        let job = q
            .submit(SubmitJobRequest {
                kind: JobKind::Thumbnail,
                payload: serde_json::json!({"fileId": "img"}),
                max_retries: 1,
            })
            .await;

        q.claim_next(
            &reg,
            ClaimJobRequest {
                node_id: joined.node.node_id.clone(),
                node_secret: joined.node_secret.clone(),
                capabilities: vec![],
            },
        )
        .await
        .unwrap();

        let r1 = q
            .report_result(
                &reg,
                &job.job_id,
                JobResultRequest {
                    node_id: joined.node.node_id.clone(),
                    node_secret: joined.node_secret.clone(),
                    success: false,
                    result_payload: None,
                    error_message: Some("oom".to_string()),
                },
            )
            .await
            .unwrap();
        assert_eq!(r1.status, JobStatus::Pending);
        assert_eq!(r1.retry_count, 1);

        q.claim_next(
            &reg,
            ClaimJobRequest {
                node_id: joined.node.node_id.clone(),
                node_secret: joined.node_secret.clone(),
                capabilities: vec![],
            },
        )
        .await
        .unwrap();

        let r2 = q
            .report_result(
                &reg,
                &job.job_id,
                JobResultRequest {
                    node_id: joined.node.node_id.clone(),
                    node_secret: joined.node_secret.clone(),
                    success: false,
                    result_payload: None,
                    error_message: Some("oom again".to_owned()),
                },
            )
            .await
            .unwrap();
        assert_eq!(r2.status, JobStatus::DeadLettered);
        assert_eq!(r2.retry_count, 2);

        let claim = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: joined.node.node_id.clone(),
                    node_secret: joined.node_secret.clone(),
                    capabilities: vec![],
                },
            )
            .await;
        assert_eq!(claim.unwrap_err(), JobQueueError::NoMatchingJob);

        let requeued = q.requeue_job(&job.job_id).await.unwrap();
        assert_eq!(requeued.status, JobStatus::Pending);
        assert_eq!(requeued.retry_count, 0);
        let claimed = q
            .claim_next(
                &reg,
                ClaimJobRequest {
                    node_id: joined.node.node_id,
                    node_secret: joined.node_secret,
                    capabilities: vec![],
                },
            )
            .await
            .unwrap();
        assert_eq!(claimed.job_id, job.job_id);

        let wrong = q.requeue_job(&job.job_id).await;
        assert_eq!(wrong.unwrap_err(), JobQueueError::NotClaimable);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn persisted_job_queue_is_private() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("job_queue.json");
        let q = JobQueue::new_persistent(path.clone());
        let job = q
            .submit(SubmitJobRequest {
                kind: JobKind::MediaRelay,
                payload: serde_json::json!({"room": "r"}),
                max_retries: 1,
            })
            .await;

        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "job queue mode {mode:o}");
        let reopened = JobQueue::new_persistent(path.clone());
        let jobs = reopened.list_jobs(None).await;
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].job_id, job.job_id);
        let leftovers: Vec<_> = std::fs::read_dir(temp.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name != "job_queue.json")
            .collect();
        assert!(leftovers.is_empty(), "temporary files left: {leftovers:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn existing_world_readable_job_queue_is_tightened() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("job_queue.json");
        let seed = JobQueue::new_in_memory();
        let job = seed
            .submit(SubmitJobRequest {
                kind: JobKind::Thumbnail,
                payload: serde_json::json!({"fileId": "img"}),
                max_retries: 1,
            })
            .await;
        let content = serde_json::to_string_pretty(&*seed.inner.read().await).unwrap();
        std::fs::write(&path, content).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        let q = JobQueue::new_persistent(path.clone());
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o077, 0, "job queue mode after open {mode:o}");
        let jobs = q.list_jobs(None).await;
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].job_id, job.job_id);

        // Loosen the file again after open (a restore or an operator copy):
        // only the write path can make it private now, whatever the umask.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let inode_before = std::fs::metadata(&path).unwrap().ino();

        q.submit(SubmitJobRequest {
            kind: JobKind::Thumbnail,
            payload: serde_json::json!({"fileId": "img2"}),
            max_retries: 1,
        })
        .await;
        let meta = std::fs::metadata(&path).unwrap();
        let mode = meta.permissions().mode();
        assert_eq!(mode & 0o077, 0, "job queue mode after submit {mode:o}");
        assert_ne!(
            meta.ino(),
            inode_before,
            "job queue must be replaced by a fresh file, not truncated in place"
        );
        assert_eq!(
            JobQueue::new_persistent(path).list_jobs(None).await.len(),
            2
        );
    }
}
