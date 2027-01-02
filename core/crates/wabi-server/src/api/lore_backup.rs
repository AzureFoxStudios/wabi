//! The Git backup of a project's files (`wabi_lore::git_backup`): where it goes, who set it
//! up, and how the last one went.
//!
//! It sends everything a project holds to another place, so only the owner of the server
//! sets it up, sees it or starts it, and only in rooms they are a member of. When somebody
//! else becomes the owner the backups stand still until that person says where they go.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing, Json, Router,
};
use serde::{Deserialize, Serialize};
use wabi_lore::git_backup::{check_address, BackupMade, BackupProblem, BRANCH};
use wabidb::engine::wabi_store::WabiStore;

use crate::auth_extractor::AuthUser;
use crate::error::{AppError, Result};
use crate::sidecar_store::{SidecarError, SidecarStore};
use crate::state::AppState;

pub const FILE: &str = "lore_backups.json";
/// After one that failed, the next by itself comes this much later.
const TRY_AGAIN: i64 = 30 * 60;

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Backup {
    address: String,
    /// Kept in this private file only. It is never given out and never logged.
    token: String,
    automatic: bool,
    owner: i64,
    #[serde(default)]
    made_at: Option<i64>,
    #[serde(default)]
    commit: Option<String>,
    #[serde(default)]
    files: usize,
    #[serde(default)]
    left_out: usize,
    #[serde(default)]
    left_out_names: Vec<String>,
    #[serde(default)]
    problem: Option<String>,
    #[serde(default)]
    problem_at: Option<i64>,
    /// When files were brought back from it.
    #[serde(default)]
    restored_at: Option<i64>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Backups {
    #[serde(default)]
    projects: BTreeMap<String, Backup>,
}

pub struct LoreBackups {
    saved: SidecarStore<Backups>,
    /// Goes up with every change in any project.
    changes: AtomicU64,
    /// Project -> what `changes` was when its last backup began.
    seen: std::sync::Mutex<BTreeMap<i64, u64>>,
    /// The project whose backup runs. One at a time, also over projects.
    running: std::sync::Mutex<Option<i64>>,
    turn: tokio::sync::Mutex<()>,
}

impl LoreBackups {
    pub fn open(data_dir: &str) -> Self {
        Self {
            saved: SidecarStore::open(data_dir, FILE),
            changes: AtomicU64::new(1),
            seen: Default::default(),
            running: Default::default(),
            turn: Default::default(),
        }
    }

    pub(crate) fn note_change(&self) {
        self.changes.fetch_add(1, Ordering::Relaxed);
    }

    /// A project that is gone, or that got other files, has no backup set up any more.
    /// What was already sent elsewhere stays there.
    pub(crate) fn forget(&self, channel_id: i64) {
        if let Err(error) = self.saved.update(|all| all.projects.remove(&channel_id.to_string())) {
            tracing::warn!(channel_id, %error, "a project's Git backup could not be forgotten");
        }
    }

    fn of(&self, channel_id: i64) -> Result<Option<Backup>> {
        Ok(self.saved.get().map_err(unsaved)?.projects.get(&channel_id.to_string()).cloned())
    }

    fn runs(&self) -> std::sync::MutexGuard<'_, Option<i64>> {
        self.running.lock().unwrap_or_else(|held| held.into_inner())
    }
}

fn unsaved(error: SidecarError) -> AppError {
    tracing::error!(%error, "Git backup settings");
    AppError::Internal(format!("{FILE} could not be read or saved"))
}

struct NoLongerRuns<'a>(&'a LoreBackups);

impl Drop for NoLongerRuns<'_> {
    fn drop(&mut self) {
        *self.0.runs() = None;
    }
}

/// One backup, from what is set up now. The answer is written down for the owner.
async fn make(state: &AppState, channel_id: i64, look: bool) {
    let backups = &state.lore_backups;
    let _turn = backups.turn.lock().await;
    make_now(state, channel_id, look).await;
}

/// Brings one version back into the empty project, and says so. A backup right after it
/// shows that both sides hold the same.
async fn bring_back(state: &AppState, channel_id: i64, commit: String) {
    let backups = &state.lore_backups;
    let _turn = backups.turn.lock().await;
    let (Ok(Some(backup)), Some(lore)) = (backups.of(channel_id), state.lore_service.read().await.clone()) else { return };
    if *state.owner_user_id.read().await != Some(backup.owner) { return; }
    let went = {
        *backups.runs() = Some(channel_id);
        let _runs = NoLongerRuns(backups);
        match lore.git_restore(channel_id, backup.owner, &backup.address, &commit).await {
            Ok(repo) => state.wdb.lore_create_repo(channel_id, &repo.repo_name, &repo.lore_server_url, backup.owner).await.map_err(|error| {
                tracing::error!(channel_id, %error, "a project that came back from its backup could not be written down");
                BackupProblem::Here
            }),
            Err(problem) => Err(problem),
        }
    };
    let now = chrono::Utc::now().timestamp();
    let brought = went.is_ok();
    let saved = backups.saved.update(|all| {
        let Some(kept) = all.projects.get_mut(&channel_id.to_string()) else { return };
        match went {
            Ok(_) => kept.restored_at = Some(now),
            Err(problem) => write_down(kept, Err(problem), now),
        }
    });
    if let Err(error) = saved {
        tracing::warn!(channel_id, %error, "how bringing back a backup went could not be saved");
    }
    if brought { make_now(state, channel_id, true).await; }
}

/// `make`, by who has the turn.
async fn make_now(state: &AppState, channel_id: i64, look: bool) {
    let backups = &state.lore_backups;
    let (Ok(Some(backup)), Some(lore)) = (backups.of(channel_id), state.lore_service.read().await.clone()) else { return };
    if *state.owner_user_id.read().await != Some(backup.owner) { return; }
    *backups.runs() = Some(channel_id);
    let _runs = NoLongerRuns(backups);
    let changes = backups.changes.load(Ordering::Relaxed);
    let went = lore.git_backup(channel_id, &backup.address, &backup.token, look).await;
    if went.is_ok() {
        backups.seen.lock().unwrap_or_else(|held| held.into_inner()).insert(channel_id, changes);
    }
    let now = chrono::Utc::now().timestamp();
    let saved = backups.saved.update(|all| {
        // Set up anew or removed meanwhile: this answer is about something else.
        let Some(kept) = all.projects.get_mut(&channel_id.to_string()) else { return };
        if (&kept.address, &kept.token, kept.owner) != (&backup.address, &backup.token, backup.owner) { return; }
        write_down(kept, went, now);
    });
    if let Err(error) = saved {
        tracing::warn!(channel_id, %error, "how a Git backup went could not be saved");
    }
}

fn write_down(kept: &mut Backup, went: std::result::Result<BackupMade, BackupProblem>, now: i64) {
    match went {
        Ok(made) => {
            kept.made_at = Some(now);
            kept.commit = Some(made.commit);
            kept.files = made.files;
            kept.left_out = made.left_out;
            kept.left_out_names = made.left_out_names;
            kept.problem = None;
            kept.problem_at = None;
        }
        Err(problem) => {
            kept.problem = Some(problem.code().to_owned());
            kept.problem_at = Some(now);
        }
    }
}

/// Every few minutes: the projects that changed and are backed up by themselves.
pub async fn make_what_is_due(state: &AppState) {
    let backups = &state.lore_backups;
    let Ok(all) = backups.saved.get() else { return };
    let now = chrono::Utc::now().timestamp();
    for (project, backup) in &all.projects {
        let Ok(channel_id) = project.parse::<i64>() else { continue };
        match state.wdb.get_channel(&format!("ch_{channel_id:x}")).await {
            Ok(Some(_)) => {}
            // The room was deleted: nobody could switch this off any more.
            Ok(None) => {
                backups.forget(channel_id);
                continue;
            }
            Err(_) => continue,
        }
        let changes = backups.changes.load(Ordering::Relaxed);
        let seen = backups.seen.lock().unwrap_or_else(|held| held.into_inner()).get(&channel_id).copied();
        let waits = backup.problem_at.is_some_and(|at| now < at + TRY_AGAIN);
        if backup.automatic && !waits && seen != Some(changes) {
            make(state, channel_id, false).await;
        }
    }
}

/// The owner, signed in as themselves, in a room they are in. Runs `work` with that held.
async fn as_owner<T: Send + 'static>(
    state: &Arc<AppState>,
    auth: &AuthUser,
    channel_id: i64,
    work: impl std::future::Future<Output = Result<T>> + Send + 'static,
) -> Result<T> {
    let admission = crate::channel_access::admit_mutation(state, auth).await?;
    super::lore::ensure_channel_member(state, channel_id, auth.user_id).await?;
    let owner = state.owner_user_id.clone().read_owned().await;
    if auth.is_guest || auth.is_bot || *owner != Some(auth.user_id) {
        return Err(AppError::Forbidden("Only the owner of this server sets up a Git backup".into()));
    }
    admission.run(state, async move {
        let _owner = owner;
        work.await
    }).await
}

/// What an earlier owner set up is nothing of this one's, until they set it up themselves.
fn shown(state: &AppState, channel_id: i64, owner: i64) -> Result<Json<serde_json::Value>> {
    let backup = state.lore_backups.of(channel_id)?.filter(|backup| backup.owner == owner).map(|backup| serde_json::json!({
        "address": backup.address, "automatic": backup.automatic, "branch": BRANCH,
        "madeAt": backup.made_at, "commit": backup.commit, "files": backup.files,
        "leftOut": backup.left_out, "leftOutNames": backup.left_out_names,
        "problem": backup.problem, "problemAt": backup.problem_at, "restoredAt": backup.restored_at,
        "running": *state.lore_backups.runs() == Some(channel_id),
    }));
    Ok(Json(serde_json::json!({ "backup": backup })))
}

async fn show(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<i64>) -> Result<Json<serde_json::Value>> {
    let (of, owner) = (state.clone(), auth.user_id);
    as_owner(&state, &auth, channel_id, async move { shown(&of, channel_id, owner) }).await
}

#[derive(Deserialize)]
struct SetUp {
    address: String,
    /// Left out: the one that is there stays, as long as the address does.
    token: Option<String>,
    automatic: bool,
}

async fn set_up(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<i64>, Json(wanted): Json<SetUp>) -> Result<Json<serde_json::Value>> {
    let (of, owner) = (state.clone(), auth.user_id);
    as_owner(&state, &auth, channel_id, async move {
        let address = wanted.address.trim().to_owned();
        check_address(&address).map_err(|_| AppError::BadRequest("The address must be a public https address without a name or password in it".into()))?;
        let token = wanted.token.map(|token| token.trim().to_owned()).filter(|token| !token.is_empty());
        if token.as_ref().is_some_and(|token| token.len() > 1000 || !token.bytes().all(|byte| byte.is_ascii_graphic())) {
            return Err(AppError::BadRequest("That is not an access token".into()));
        }
        let lore = of.lore_service.read().await.clone().ok_or_else(|| AppError::Internal("Lore addon not initialized".into()))?;
        let repo = lore.get_repo(channel_id).await.ok_or_else(|| AppError::NotFound("No Lore repo for this channel".into()))?;
        if repo.read_only() {
            return Err(AppError::BadRequest("A read-only copy of a repository elsewhere is not backed up from here".into()));
        }
        of.lore_backups.saved.update(|all| {
            // Two projects in one branch would take turns replacing each other's files.
            if all.projects.iter().any(|(project, other)| *project != channel_id.to_string() && other.owner == owner && same_place(&other.address, &address)) {
                return Err(AppError::Conflict("Another project is backed up there".into()));
            }
            let before = all.projects.get(&channel_id.to_string()).filter(|before| before.address == address && before.owner == owner);
            // A token is never sent to an address it was not given for.
            let Some(token) = token.or_else(|| before.map(|before| before.token.clone())) else {
                return Err(AppError::BadRequest("An access token is needed".into()));
            };
            let next = Backup { address, token, automatic: wanted.automatic, owner, problem: None, problem_at: None, ..before.cloned().unwrap_or_default() };
            all.projects.insert(channel_id.to_string(), next);
            Ok(())
        }).map_err(unsaved)??;
        shown(&of, channel_id, owner)
    }).await
}

fn same_place(one: &str, other: &str) -> bool {
    let plain = |address: &str| address.trim_end_matches('/').trim_end_matches(".git").to_lowercase();
    plain(one) == plain(other)
}

/// The versions that can be brought back.
async fn versions(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<i64>) -> Result<Json<serde_json::Value>> {
    let (of, owner) = (state.clone(), auth.user_id);
    as_owner(&state, &auth, channel_id, async move {
        let set_up = of.lore_backups.of(channel_id)?.is_some_and(|backup| backup.owner == owner);
        let versions = match of.lore_service.read().await.clone() {
            Some(lore) if set_up => lore.git_backup_versions(channel_id).await,
            _ => vec![],
        };
        Ok(Json(serde_json::json!({ "versions": versions })))
    }).await
}

#[derive(Deserialize)]
struct BringBack {
    commit: String,
}

/// Starts it and answers at once, as `start` does.
async fn restore(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<i64>, Json(wanted): Json<BringBack>) -> Result<Json<serde_json::Value>> {
    let (of, owner) = (state.clone(), auth.user_id);
    as_owner(&state, &auth, channel_id, async move {
        if of.lore_backups.of(channel_id)?.is_none_or(|backup| backup.owner != owner) {
            return Err(AppError::NotFound("No Git backup is set up here".into()));
        }
        let mut answer = shown(&of, channel_id, owner)?;
        if of.lore_backups.runs().is_some() {
            return Err(AppError::Conflict("A backup runs now".into()));
        }
        tokio::spawn(async move { bring_back(&of, channel_id, wanted.commit).await });
        answer.0["backup"]["running"] = true.into();
        Ok(answer)
    }).await
}

async fn remove(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<i64>) -> Result<Json<serde_json::Value>> {
    let (of, owner) = (state.clone(), auth.user_id);
    as_owner(&state, &auth, channel_id, async move {
        of.lore_backups.saved.update(|all| all.projects.remove(&channel_id.to_string())).map_err(unsaved)?;
        shown(&of, channel_id, owner)
    }).await
}

/// Starts it and answers at once: the first one of a large project takes minutes. The page
/// asks `show` how it goes.
async fn start(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<i64>) -> Result<Json<serde_json::Value>> {
    let (of, owner) = (state.clone(), auth.user_id);
    as_owner(&state, &auth, channel_id, async move {
        if of.lore_backups.of(channel_id)?.is_none_or(|backup| backup.owner != owner) {
            return Err(AppError::NotFound("No Git backup is set up here".into()));
        }
        let mut answer = shown(&of, channel_id, owner)?;
        if of.lore_backups.runs().is_none() {
            tokio::spawn(async move { make(&of, channel_id, true).await });
        }
        answer.0["backup"]["running"] = true.into();
        Ok(answer)
    }).await
}

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/repos/{channel_id}/backup", routing::get(show).put(set_up).delete(remove))
        .route("/repos/{channel_id}/backup/run", routing::post(start))
        .route("/repos/{channel_id}/backup/versions", routing::get(versions))
        .route("/repos/{channel_id}/backup/restore", routing::post(restore))
}
