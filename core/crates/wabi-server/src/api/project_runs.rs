//! Project-scoped assistant inbox and one bounded, fenced worker attempt.
use super::project_tasks::{
    estimate_guard, require_project, task_json, validate, validate_assignee, write_error,
};
use crate::{
    auth_extractor::AuthUser,
    bot_policy::AuditEvent,
    bot_sponsor, bot_work_log,
    error::{AppError, Result},
    state::AppState,
};
use axum::{
    extract::{Path, State},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::project_runs::{ProjectRun, ProjectWorker, RecoveryPolicy, RunStep},
};

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/{channel_id}/workers",
            axum::routing::get(workers).post(register_worker),
        )
        .route(
            "/{channel_id}/workers/{worker_id}/heartbeat",
            axum::routing::post(worker_heartbeat),
        )
        .route(
            "/{channel_id}/workers/{worker_id}",
            axum::routing::delete(disable_worker),
        )
        .route("/{channel_id}/runs", axum::routing::get(list).post(create))
        .route(
            "/{channel_id}/runs/{run_id}/control",
            axum::routing::post(control),
        )
        .route(
            "/{channel_id}/runs/{run_id}/claim",
            axum::routing::post(claim),
        )
        .route(
            "/{channel_id}/runs/{run_id}/step",
            axum::routing::post(step),
        )
}
const WORKER_CONTACT_WINDOW: i64 = 180_000_000;
async fn worker_addon(state: &AppState) -> Result<()> {
    if state
        .addon_enabled(
            "project-workers",
            Some("WABI_PROJECT_WORKERS_ENABLED"),
            false,
        )
        .await
    {
        Ok(())
    } else {
        Err(AppError::NotFound(
            "The AI Worker Connections addon is disabled".into(),
        ))
    }
}
async fn available_worker(state: &AppState, channel: &str, id: &str) -> Result<ProjectWorker> {
    worker_seen_since(state, channel, id, now() - WORKER_CONTACT_WINDOW).await
}
/// The computer a member picks for a request. While bots are paused no computer
/// can report, and the request only waits, so any registered one will do.
async fn chosen_worker(state: &AppState, channel: &str, id: &str) -> Result<ProjectWorker> {
    if state.bots_paused().await {
        return worker_seen_since(state, channel, id, i64::MIN).await;
    }
    available_worker(state, channel, id).await
}
async fn worker_seen_since(state: &AppState, channel: &str, id: &str, since: i64) -> Result<ProjectWorker> {
    let worker = state
        .wdb
        .project_worker(channel, id)?
        .filter(|w| w.enabled && w.last_seen_micros > since)
        .ok_or_else(|| {
            AppError::BadRequest(
                "Computer has not reported recently. Start its worker and refresh".into(),
            )
        })?;
    crate::channel_access::require_participation_of_other(state, worker.bot_user_id as i64, channel).await?;
    Ok(worker)
}
async fn workers(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel): Path<String>,
) -> Result<Json<Value>> {
    let _authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    admission(&state, &auth, &channel).await?;
    if worker_addon(&state).await.is_err() {
        return Ok(Json(
            json!({"enabled":false,"workers":[],"serverNowMicros":now(),"contactWindowMicros":WORKER_CONTACT_WINDOW}),
        ));
    }
    let mut workers = vec![];
    let owner = state.is_owner(auth.user_id).await;
    for worker in state
        .wdb
        .project_workers(&channel)?
        .into_iter()
        .filter(|w| w.enabled)
    {
        if crate::channel_access::require_participation(&state, worker.bot_user_id as i64, &channel)
            .await
            .is_ok()
        {
            let mut row = json!(worker);
            row["canRemove"] =
                json!(owner || auth.is_bot && worker.bot_user_id == auth.user_id as u64);
            workers.push(row);
        }
    }
    Ok(Json(
        json!({"enabled":true,"workers":workers,"serverNowMicros":now(),"contactWindowMicros":WORKER_CONTACT_WINDOW}),
    ))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegisterWorker {
    worker_id: String,
    name: String,
    harness: String,
    provider: String,
    model: String,
}
async fn register_worker(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel): Path<String>,
    Json(p): Json<RegisterWorker>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            admission(&state, &auth, &channel).await?;
            if !auth.is_bot {
                return Err(AppError::Forbidden(
                    "Only a scoped bot can enroll its computer".into(),
                ));
            }
            worker_addon(&state).await?;
            uuid::Uuid::parse_str(&p.worker_id).map_err(|_| {
                AppError::BadRequest(
                    "workerId must be a persistent UUID generated on this computer".into(),
                )
            })?;
            for (value, max) in [
                (&p.name, 80),
                (&p.harness, 80),
                (&p.provider, 100),
                (&p.model, 200),
            ] {
                if value.trim().is_empty()
                    || value.len() > max
                    || value.chars().any(char::is_control)
                {
                    return Err(AppError::BadRequest(
                        "Provide bounded computer, harness, provider and model labels".into(),
                    ));
                }
            }
            let _write = state.wdb.project_run_write.lock().await;
            if let Some(old) = state.wdb.project_worker(&channel, &p.worker_id)? {
                if old.bot_user_id != auth.user_id as u64 {
                    return Err(AppError::Forbidden(
                        "This worker belongs to another bot".into(),
                    ));
                }
                if !old.enabled {
                    return Err(AppError::Forbidden(
                        "This registration was removed. Enroll with a new worker ID".into(),
                    ));
                }
            } else if state
                .wdb
                .project_workers(&channel)?
                .iter()
                .filter(|w| w.enabled)
                .count()
                >= 64
            {
                return Err(AppError::BadRequest(
                    "Remove an unused registration before adding another computer".into(),
                ));
            }
            let worker = ProjectWorker {
                schema_version: 1,
                worker_id: p.worker_id,
                channel_id: channel,
                bot_user_id: auth.user_id as u64,
                name: p.name.trim().into(),
                harness: p.harness,
                provider: p.provider,
                model: p.model,
                last_seen_micros: now(),
                enabled: true,
            };
            state
                .wdb
                .save_project_worker(&worker, auth.user_id as u64)
                .await?;
            Ok(Json(json!(worker)))
        })
        .await
}
async fn worker_heartbeat(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            admission(&state, &auth, &channel).await?;
            let _write = state.wdb.project_run_write.lock().await;
            let mut worker = state
                .wdb
                .project_worker(&channel, &id)?
                .filter(|w| w.enabled)
                .ok_or_else(|| AppError::NotFound("Worker is not enrolled".into()))?;
            worker_addon(&state).await?;
            if !auth.is_bot || worker.bot_user_id != auth.user_id as u64 {
                return Err(AppError::Forbidden(
                    "Only this bot may report worker contact".into(),
                ));
            }
            if worker.last_seen_micros < now() - 20_000_000 {
                worker.last_seen_micros = now();
                state
                    .wdb
                    .save_project_worker(&worker, auth.user_id as u64)
                    .await?;
            }
            Ok(Json(json!(worker)))
        })
        .await
}
async fn disable_worker(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel, id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            admission(&state, &auth, &channel).await?;
            let _write = state.wdb.project_run_write.lock().await;
            let mut worker = state
                .wdb
                .project_worker(&channel, &id)?
                .ok_or_else(|| AppError::NotFound("Worker not found".into()))?;
            if auth.is_bot && worker.bot_user_id != auth.user_id as u64 {
                return Err(AppError::Forbidden(
                    "Cannot remove another bot's worker".into(),
                ));
            }
            if !auth.is_bot && (auth.is_guest || !state.is_owner(auth.user_id).await) {
                return Err(AppError::Forbidden(
                    "Only the server owner can remove a computer registration".into(),
                ));
            }
            worker.enabled = false;
            state
                .wdb
                .save_project_worker(&worker, auth.user_id as u64)
                .await?;
            Ok(Json(json!({"removed":true})))
        })
        .await
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_micros()
}
fn conflict() -> AppError {
    AppError::Conflict("Run changed or this worker attempt is no longer active".into())
}
async fn admission(state: &AppState, auth: &AuthUser, channel: &str) -> Result<()> {
    require_project(state, channel).await?;
    crate::channel_access::require_participation(state, auth.user_id, channel).await?;
    Ok(())
}
fn get(state: &AppState, channel: &str, id: &str) -> Result<ProjectRun> {
    state
        .wdb
        .project_run(channel, id)?
        .ok_or_else(|| AppError::NotFound("Run not found in this project".into()))
}
async fn save(state: &AppState, run: &mut ProjectRun, actor: u64) -> Result<()> {
    run.revision += 1;
    run.updated_at_micros = now();
    state.wdb.save_project_run(run, actor).await?;
    Ok(())
}
/// Whether this person may send a request on to another bot: whoever asked for
/// it, and staff who strictly outrank them (owner's question 32). "Admins can act
/// on other admins" does not count here.
async fn may_move_run(state: &AppState, actor: i64, creator: i64) -> bool {
    actor == creator || state.outranks(actor, creator).await
}
/// Whether this bot may (still) do this work for whoever asked for it.
async fn may_spend(state: &AppState, bot: u64, run: &ProjectRun) -> Result<bool> {
    bot_sponsor::may_use(state, bot, run.created_by_user_id, &run.channel_id).await
}
/// Why this bot may not go on with this run, as the run then says it.
async fn why_stop(state: &AppState, bot: u64, run: &ProjectRun) -> Result<Option<&'static str>> {
    if bot_sponsor::requester_is_out(state, run.created_by_user_id, &run.channel_id).await?.is_some() {
        return Ok(Some(bot_sponsor::WAITING_FOR_PERSON));
    }
    match may_spend(state, bot, run).await {
        Ok(true) => Ok(None),
        Ok(false) => Ok(Some(bot_sponsor::WAITING)),
        Err(AppError::ServiceUnavailable(_)) => Ok(Some(bot_sponsor::WAITING_UNREADABLE)),
        Err(error) => Err(error),
    }
}
/// Stop a run whose bot may not be used for it (any more), or whose person is
/// gone. A member can resume it once that is over, or cancel it.
async fn stop_unpaid(state: &AppState, run: &mut ProjectRun, actor: u64, why: &str) -> Result<()> {
    run.status = "paused".into();
    run.checkpoint = why.into();
    run.worker_id = None;
    run.lease_until_micros = 0;
    save(state, run, actor).await
}
/// A program looks at the list before each call to its AI. A run it may not go
/// on with is stopped here, so that it sees so before the next call is paid for.
async fn stop_unpaid_runs_of(state: &AppState, bot: u64, channel: &str) -> Result<()> {
    let going = |run: &ProjectRun| run.status == "running" && run.bot_user_id == bot && run.pending.is_none();
    for found in state.wdb.project_runs(channel)?.into_iter().filter(going) {
        let Some(why) = why_stop(state, bot, &found).await? else { continue };
        let _write = state.wdb.project_run_write.lock().await;
        let mut run = get(state, channel, &found.run_id)?;
        if going(&run) {
            stop_unpaid(state, &mut run, bot, why).await?;
        }
    }
    Ok(())
}
/// A program begins the first request it may take and tries again when it is
/// refused. One whose person cannot take part right now would hold up all others,
/// so a program gets those last. They stay queued: a timeout ends by itself.
async fn with_waiting_ones_last(state: &AppState, channel: &str, runs: Vec<Value>) -> Result<Vec<Value>> {
    let mut out = std::collections::HashMap::new();
    let (mut first, mut last) = (vec![], vec![]);
    for run in runs {
        let to_begin = run["status"] == "queued" || run["status"] == "running" && run["leaseUntilMicros"].as_i64() <= Some(now());
        let person = run["createdByUserId"].as_u64().unwrap_or_default();
        if to_begin && !out.contains_key(&person) {
            out.insert(person, bot_sponsor::requester_is_out(state, person, channel).await?.is_some());
        }
        if to_begin && out[&person] { last.push(run) } else { first.push(run) }
    }
    first.append(&mut last);
    Ok(first)
}
/// `botsPaused` is computed on every call from `admin_policies.json` and is
/// never stored. An unreadable file counts as paused. A bot never gets here
/// while it is true: its key is refused first. A person also gets, for each
/// run, whether they may send it on to another bot.
async fn list(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel): Path<String>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
            admission(&state, &auth, &channel).await?;
            if auth.is_bot {
                stop_unpaid_runs_of(&state, auth.user_id as u64, &channel).await?;
            }
            let worker_ids: Vec<String> = state
                .wdb
                .project_workers(&channel)?
                .into_iter()
                .filter(|w| w.enabled && w.bot_user_id == auth.user_id as u64)
                .map(|w| w.worker_id)
                .collect();
            let mut may_move = std::collections::HashMap::new();
            let mut runs = vec![];
            for run in state.wdb.project_runs(&channel)? {
                if auth.is_bot {
                    let backup = run.recovery_policy.as_ref()
                        .is_some_and(|p| p.backup_worker_ids.iter().any(|id| worker_ids.contains(id)));
                    if run.bot_user_id == auth.user_id as u64 || backup {
                        runs.push(json!(run));
                    }
                    continue;
                }
                let creator = run.created_by_user_id as i64;
                if !may_move.contains_key(&creator) {
                    let may = !auth.is_guest && may_move_run(&state, auth.user_id, creator).await;
                    may_move.insert(creator, may);
                }
                let mut row = json!(run);
                row["viewerMayMove"] = json!(may_move[&creator]);
                row["aiPaused"] = json!(crate::member_ai::is_paused(&state, run.bot_user_id));
                runs.push(row);
            }
            if auth.is_bot {
                runs = with_waiting_ones_last(&state, &channel, runs).await?;
            }
            let workers_enabled = state
                .addon_enabled(
                    "project-workers",
                    Some("WABI_PROJECT_WORKERS_ENABLED"),
                    false,
                )
                .await;
            Ok(Json(
                json!({"runs": runs,"serverNowMicros":now(),"workersEnabled":workers_enabled,"botsPaused":state.bots_paused().await}),
            ))
        })
        .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    operation_id: String,
    bot_user_id: u64,
    mode: String,
    prompt: String,
    provider_consent: bool,
    #[serde(default)]
    worker_id: Option<String>,
    #[serde(default)]
    recovery_policy: Option<RecoveryPolicy>,
}
/// What a request says that nothing begins for now. It is taken all the same.
const AI_PAUSED: &str = "This AI is paused, so the request waits. It can start once the AI is working again; you can cancel it at any time";

const NO_PROGRAM: &str = "This AI cannot do Assistant work: that needs a program that runs with the AI's own key, and nobody has a key for this one. Ask it in a chat room it is in, or choose a bot that the server owner has set up with a program. Nothing was sent";

/// Only a program that shows a bot's key can begin a request. The key of a member's
/// own AI and of a connected AI app was never shown to anybody, and an app that is
/// signed in has no tool for requests: such a request would wait until somebody
/// cancels it.
pub(super) async fn has_no_program(state: &AppState, bot: u64) -> bool {
    let Some(first) = state.bot_registry.first_key(bot).await else { return false };
    matches!(state.member_ais.of(bot), Ok(Some(_))) || state.ai_connections.holds_key(bot, &first).await
}

/// The answer to a new request: the run, and whether it has to wait for its AI.
fn created(state: &AppState, run: &ProjectRun) -> Json<Value> {
    let mut answer = json!(run);
    if run.status == "queued" && crate::member_ai::is_paused(state, run.bot_user_id) {
        answer["aiPaused"] = json!(true);
        answer["note"] = json!(AI_PAUSED);
    }
    Json(answer)
}
async fn create(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel): Path<String>,
    Json(p): Json<Create>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
        admission(&state, &auth, &channel).await?;
        if auth.is_bot {
            return Err(AppError::Forbidden(
                "Only a human can request assistant work".into(),
            ));
        }
        // Owner decision (question 4, 2026-12-10): registered members only.
        if auth.is_guest || auth.user_id <= 0 {
            return Err(AppError::Forbidden(
                "Guests cannot request assistant work; register an account first".into(),
            ));
        }
        if !p.provider_consent {
            return Err(AppError::BadRequest("Confirm that this request and selected Project content may be sent to the worker's model provider".into()));
        }
        if !matches!(p.mode.as_str(), "chat" | "work")
            || p.prompt.trim().is_empty()
            || p.prompt.chars().count() > 16000
        {
            return Err(AppError::BadRequest(
                "Choose chat or work and provide a prompt of 1–16,000 characters".into(),
            ));
        }
        if !state.bot_registry.is_bot(p.bot_user_id).await {
            return Err(AppError::BadRequest(
                "Select an authorized project bot".into(),
            ));
        }
        crate::channel_access::require_participation_of_other(&state, p.bot_user_id as i64, &channel).await?;
        bot_sponsor::require_may_use(&state, p.bot_user_id, auth.user_id as u64, &channel).await?;
        if has_no_program(&state, p.bot_user_id).await {
            return Err(AppError::Conflict(NO_PROGRAM.into()));
        }
        if let Some(id) = &p.worker_id {
            worker_addon(&state).await?;
            let worker = chosen_worker(&state, &channel, id).await?;
            if worker.bot_user_id != p.bot_user_id {
                return Err(AppError::BadRequest(
                    "Computer does not belong to the selected service".into(),
                ));
            }
            if let Some(policy) = &p.recovery_policy {
                if policy.backup_worker_ids.is_empty()
                    || policy.backup_worker_ids.len() > 8
                    || !(1..=3).contains(&policy.max_recoveries)
                {
                    return Err(AppError::BadRequest(
                        "Choose 1–8 backups and at most 3 recoveries".into(),
                    ));
                }
                for backup in &policy.backup_worker_ids {
                    let candidate = chosen_worker(&state, &channel, backup).await?;
                    if backup == id
                        || candidate.provider != worker.provider
                        || candidate.model != worker.model
                        || candidate.harness != worker.harness
                    {
                        return Err(AppError::BadRequest("Backups must be different computers with the same harness, provider and model".into()));
                    }
                    bot_sponsor::require_may_use(&state, candidate.bot_user_id, auth.user_id as u64, &channel).await?;
                }
            }
        } else if p.recovery_policy.is_some() {
            return Err(AppError::BadRequest(
                "Choose a registered computer before enabling recovery".into(),
            ));
        }
        let id = format!(
            "run_{}",
            uuid::Uuid::parse_str(&p.operation_id)
                .map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?
                .simple()
        );
        let _write = state.wdb.project_run_write.lock().await;
        if let Some(run) = state.wdb.project_run(&channel, &id)? {
            if run.created_by_user_id == auth.user_id as u64
                && run.bot_user_id == p.bot_user_id
                && run.prompt == p.prompt.trim()
                && run.mode == p.mode
                && run.target_worker_id == p.worker_id
                && run.recovery_policy == p.recovery_policy
            {
                return Ok(created(&state, &run));
            }
            return Err(conflict());
        }
        let mut run = ProjectRun {
            schema_version: 1,
            run_id: id,
            channel_id: channel,
            created_by_user_id: auth.user_id as u64,
            bot_user_id: p.bot_user_id,
            mode: p.mode,
            prompt: p.prompt.trim().into(),
            reply: String::new(),
            status: "queued".into(),
            revision: 0,
            attempt: 0,
            lease_until_micros: 0,
            created_at_micros: now(),
            updated_at_micros: now(),
            provider: String::new(),
            model: String::new(),
            checkpoint: "Waiting for the assigned worker".into(),
            pending: None,
            steps: vec![],
            worker_id: None,
            target_worker_id: p.worker_id,
            recovery_policy: p.recovery_policy,
            recovery_count: 0,
        };
        save(&state, &mut run, auth.user_id as u64).await?;
        Ok(created(&state, &run))
        })
        .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Claim {
    expected_revision: u64,
    provider: String,
    model: String,
    #[serde(default)]
    worker_id: Option<String>,
}
async fn claim(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel, id)): Path<(String, String)>,
    Json(p): Json<Claim>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
        admission(&state, &auth, &channel).await?;
        let _write = state.wdb.project_run_write.lock().await;
        let mut run = get(&state, &channel, &id)?;
        if !auth.is_bot {
            return Err(AppError::Forbidden(
                "Only the assigned bot may claim this run".into(),
            ));
        }
        let recovery = run.status == "running" && run.lease_until_micros <= now();
        if run.revision != p.expected_revision
            || !(run.status == "queued" || recovery)
            || run.pending.is_some()
        {
            return Err(conflict());
        }
        let mut used_recovery = false;
        if let Some(id) = &p.worker_id {
            worker_addon(&state).await?;
            let worker = available_worker(&state, &channel, id).await?;
            if worker.bot_user_id != auth.user_id as u64
                || worker.provider != p.provider
                || worker.model != p.model
            {
                return Err(AppError::Forbidden(
                    "Worker identity or model does not match enrollment".into(),
                ));
            }
            if recovery {
                let policy = run.recovery_policy.as_ref().ok_or_else(conflict)?;
                if !policy.automatic
                    || !policy.backup_worker_ids.contains(id)
                    || run.worker_id.as_ref() == Some(id)
                    || run.recovery_count >= policy.max_recoveries
                    || p.provider != run.provider
                    || p.model != run.model
                {
                    return Err(conflict());
                }
                if let Some(old) = &run.worker_id {
                    let old = state
                        .wdb
                        .project_worker(&channel, old)?
                        .ok_or_else(conflict)?;
                    if old.last_seen_micros > now() - WORKER_CONTACT_WINDOW {
                        return Err(conflict());
                    }
                    if old.harness != worker.harness {
                        return Err(conflict());
                    }
                }
                used_recovery = true;
            } else if run.bot_user_id != auth.user_id as u64
                || run
                    .target_worker_id
                    .as_ref()
                    .is_some_and(|target| target != id)
            {
                return Err(conflict());
            }
        } else if recovery || run.target_worker_id.is_some() || run.bot_user_id != auth.user_id as u64 {
            return Err(conflict());
        }
        // Nobody works for somebody who is out. After a timeout the request can still
        // go on; of somebody who is gone it stops, so that it holds up no other request.
        if let Some(refusal) = bot_sponsor::requester_is_out(&state, run.created_by_user_id, &channel).await? {
            if bot_sponsor::requester_is_gone(&state, run.created_by_user_id, &channel).await? {
                stop_unpaid(&state, &mut run, auth.user_id as u64, bot_sponsor::WAITING_FOR_PERSON).await?;
            }
            return Err(refusal);
        }
        // Refused before a recovery is counted: it was not used. Another chosen
        // backup may still be allowed, so the run is left as it is for that one.
        if used_recovery {
            bot_sponsor::require_may_use(&state, auth.user_id as u64, run.created_by_user_id, &channel).await
                .map_err(|error| if matches!(error, AppError::Forbidden(_)) { AppError::Conflict(bot_sponsor::NOT_SHARED.into()) } else { error })?;
        }
        if !may_spend(&state, auth.user_id as u64, &run).await? {
            stop_unpaid(&state, &mut run, auth.user_id as u64, bot_sponsor::WAITING).await?;
            return Err(AppError::Conflict(bot_sponsor::NOT_SHARED.into()));
        }
        if state
            .wdb
            .project_runs(&channel)?
            .iter()
            .any(|r| r.status == "running" && r.run_id != run.run_id)
        {
            return Err(AppError::Conflict(
                "A worker is already active in this Project. Finish, pause or take over that run first"
                    .into(),
            ));
        }
        if p.provider.trim().is_empty()
            || p.provider.len() > 100
            || p.model.trim().is_empty()
            || p.model.len() > 200
        {
            return Err(AppError::BadRequest(
                "Worker must report provider and model".into(),
            ));
        }
        if used_recovery {
            run.recovery_count += 1;
        }
        run.status = "running".into();
        run.bot_user_id = auth.user_id as u64;
        run.worker_id = p.worker_id;
        run.attempt += 1;
        run.lease_until_micros = now() + 120_000_000;
        run.provider = p.provider;
        run.model = p.model;
        run.checkpoint = "Worker connected; preparing a response".into();
        save(&state, &mut run, auth.user_id as u64).await?;
        Ok(Json(json!(run)))
        })
        .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Control {
    expected_revision: u64,
    action: String,
    #[serde(default)]
    worker_id: Option<String>,
}
async fn control(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel, id)): Path<(String, String)>,
    Json(p): Json<Control>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let operation_state = state.clone();
    authorization
        .run(&operation_state, async move {
        admission(&state, &auth, &channel).await?;
        if auth.is_bot {
            return Err(AppError::Forbidden(
                "Worker controls belong to humans".into(),
            ));
        }
        // Owner decision (question 4, 2026-12-10): registered members only.
        if auth.is_guest || auth.user_id <= 0 {
            return Err(AppError::Forbidden(
                "Guests cannot control assistant work; register an account first".into(),
            ));
        }
        let _write = state.wdb.project_run_write.lock().await;
        let mut run = get(&state, &channel, &id)?;
        let project = state
            .wdb
            .get_channel(&channel)
            .await?
            .ok_or_else(|| AppError::NotFound("Project channel not found".into()))?;
        let creator = run.created_by_user_id as i64;
        if crate::channel_access::reached_only_by_staff_bypass(&state, auth.user_id, &project).await?
            && creator != auth.user_id
            && !state.outranks(auth.user_id, creator).await
        {
            return Err(AppError::Forbidden(
                "Join this project to control runs started by members of your rank or above".into(),
            ));
        }
        if run.revision != p.expected_revision {
            return Err(conflict());
        }
        if p.worker_id.is_some() && p.action != "resume" {
            return Err(AppError::BadRequest(
                "Choose a computer only when resuming".into(),
            ));
        }
        let target = if let Some(id) = &p.worker_id {
            worker_addon(&state).await?;
            Some(chosen_worker(&state, &channel, id).await?)
        } else {
            None
        };
        if target.as_ref().is_some_and(|target| target.bot_user_id != run.bot_user_id)
            && !may_move_run(&state, auth.user_id, creator).await
        {
            return Err(AppError::Forbidden(
                "Only the person who asked, or staff above them, can move this request to another bot. You can still pause or cancel it, or resume it on the bot it uses now".into(),
            ));
        }
        if p.action == "resume" {
            if bot_sponsor::requester_is_out(&state, run.created_by_user_id, &channel).await?.is_some() {
                return Err(AppError::Forbidden(
                    "The person who asked for this cannot take part in this Project right now. You can cancel it, take it over, or ask again yourself".into(),
                ));
            }
            // The work is done for whoever asked, so the bot must be open to them. And
            // to whoever resumes: nobody else starts a member's paid AI again, or
            // sends that member's own request on to it, unless it is shared here.
            let bot = target.as_ref().map_or(run.bot_user_id, |target| target.bot_user_id);
            for person in [run.created_by_user_id, auth.user_id as u64] {
                bot_sponsor::require_may_use(&state, bot, person, &channel).await?;
            }
        }
        let active = matches!(run.status.as_str(), "queued" | "running" | "paused");
        match p.action.as_str() {
            "pause" if matches!(run.status.as_str(), "queued" | "running") => { run.status = "paused".into(); run.checkpoint = "Paused by a project member".into(); }
            "cancel" if active => { run.status = "cancelled".into(); run.checkpoint = "Cancelled by a project member".into(); }
            "takeover" if active => { run.status = "taken_over".into(); run.checkpoint = "A human has taken over; this worker may make no further edits".into(); }
            "resume" if (run.status == "paused" || run.status == "running" && run.lease_until_micros <= now()) && run.pending.is_none() && run.steps.len() < 12 => { run.status = "queued".into(); run.checkpoint = "Resumed by a project member; waiting for a new attempt".into(); }
            _ => return Err(AppError::BadRequest("This run cannot perform that action. An uncertain pending edit requires takeover or cancellation and review".into())),
        }
        run.attempt += 1;
        if p.action == "resume" {
            if let Some(target) = target {
                if !run.provider.is_empty()
                    && (target.provider != run.provider || target.model != run.model)
                {
                    return Err(AppError::BadRequest(
                        "Resume requires the same provider and model; request a new run to change them"
                            .into(),
                    ));
                }
                run.bot_user_id = target.bot_user_id;
                run.target_worker_id = Some(target.worker_id);
            }
        }
        run.worker_id = None;
        run.lease_until_micros = 0;
        save(&state, &mut run, auth.user_id as u64).await?;
        Ok(Json(json!(run)))
        })
        .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Step {
    expected_revision: u64,
    attempt: u64,
    operation_id: String,
    tool: String,
    arguments: Value,
    #[serde(default)]
    worker_id: Option<String>,
}
async fn step(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel, id)): Path<(String, String)>,
    Json(p): Json<Step>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, operation_state) = (state.clone(), state.clone());
    let (bot, room) = (auth.user_id as u64, channel.clone());
    let refused = AuditEvent::new(bot, "write_refused").channel(&room).via("project_run");
    // The run as it is now, and what this very call wrote, if it wrote something.
    let work = async move { authorization
        .run(&operation_state, async move {
            admission(&state, &auth, &channel).await?;
            let _write = state.wdb.project_run_write.lock().await;
            let mut run = get(&state, &channel, &id)?;
            if !auth.is_bot || run.bot_user_id != auth.user_id as u64 {
                return Err(AppError::Forbidden(
                    "Only the assigned bot may advance this run".into(),
                ));
            }
            if let Some(refusal) = bot_sponsor::requester_is_out(&state, run.created_by_user_id, &channel).await? {
                if run.status == "running" && run.attempt == p.attempt && run.pending.is_none() {
                    stop_unpaid(&state, &mut run, auth.user_id as u64, bot_sponsor::WAITING_FOR_PERSON).await?;
                }
                return Err(refusal);
            }
            uuid::Uuid::parse_str(&p.operation_id)
                .map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
            if let Some(old) = run.steps.iter().find(|s| s.operation_id == p.operation_id) {
                if old.tool == p.tool && old.arguments == p.arguments {
                    return Ok((Json(json!(run)), None));
                }
                return Err(conflict());
            }
            if run.revision != p.expected_revision
                || run.attempt != p.attempt
                || run.status != "running"
                || run.lease_until_micros <= now()
                || run.pending.is_some()
                || run.worker_id != p.worker_id
            {
                return Err(conflict());
            }
            if let Some(id) = &p.worker_id {
                worker_addon(&state).await?;
                let worker = available_worker(&state, &channel, id).await?;
                if worker.bot_user_id != auth.user_id as u64 {
                    return Err(conflict());
                }
            }
            if p.arguments.get("humanEstimateMinutes").is_some() {
                return Err(AppError::Forbidden(
                    "Human estimates are entirely outside worker tools".into(),
                ));
            }
            if p.arguments.to_string().len() > 64000 {
                return Err(AppError::BadRequest("Tool arguments are too large".into()));
            }
            if matches!(p.tool.as_str(), "complete" | "fail") {
                let reply = p
                    .arguments
                    .get("reply")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if reply.trim().is_empty() || reply.len() > 32000 {
                    return Err(AppError::BadRequest(
                        "Provide a reply of 1–32,000 bytes".into(),
                    ));
                }
                run.reply = reply.into();
                run.status = if p.tool == "complete" {
                    "completed"
                } else {
                    "failed"
                }
                .into();
                run.checkpoint = if p.tool == "complete" {
                    "Finished"
                } else {
                    "Worker reported a failure; review before requesting a new run"
                }
                .into();
                run.steps.push(RunStep {
                    operation_id: p.operation_id,
                    tool: p.tool,
                    arguments: p.arguments,
                    result: json!({"accepted": true}),
                });
                run.lease_until_micros = 0;
                save(&state, &mut run, auth.user_id as u64).await?;
                return Ok((Json(json!(run)), None));
            }
            // Ending a run costs nothing and stays possible; anything else needs the
            // share now, not only when the run was claimed.
            if !may_spend(&state, auth.user_id as u64, &run).await? {
                stop_unpaid(&state, &mut run, auth.user_id as u64, bot_sponsor::WAITING).await?;
                return Err(AppError::Conflict(bot_sponsor::NOT_SHARED.into()));
            }
            if run.mode != "work" || run.steps.len() >= 12 {
                return Err(AppError::Forbidden(
                    "Chat cannot execute tools; work is limited to 12 tool steps".into(),
                ));
            }
            if !matches!(
                p.tool.as_str(),
                "list_cards"
                    | "read_card"
                    | "claim_card"
                    | "create_card"
                    | "update_card"
                    | "list_pages"
                    | "read_page"
                    | "create_page"
                    | "update_page"
            ) {
                return Err(AppError::BadRequest("This tool is not allowed".into()));
            }
            if p.tool == "update_page" {
                // The bot edits on the creator's behalf, so the creator's rank governs.
                let project = state
                    .wdb
                    .get_channel(&channel)
                    .await?
                    .ok_or_else(|| AppError::NotFound("Project channel not found".into()))?;
                crate::api::wiki::require_bypass_rank(
                    &state,
                    run.created_by_user_id as i64,
                    &project,
                    string(&p.arguments, "pageId")?,
                )
                .await?;
            }
            let written = written_by(&p.tool);
            if written.is_some() {
                // Before anything of this step is stored: over the limit the run stays as it
                // is, and its program can send the same step again.
                crate::bot_surface_limits::admit_write(&state, &auth, &channel).await?;
            }
            // Persist intent before any tool side effect. A crash here leaves an uncertain
            // pending checkpoint: no automatic retry, even on the same host.
            run.pending = Some(RunStep {
                operation_id: p.operation_id.clone(),
                tool: p.tool.clone(),
                arguments: p.arguments.clone(),
                result: Value::Null,
            });
            run.checkpoint = format!("Executing {}", p.tool);
            save(&state, &mut run, auth.user_id as u64).await?;
            let outcome = tool(&state, &auth, &channel, &p).await;
            let mut line = None;
            let result = match outcome {
                Ok(v) => {
                    line = written.map(|(event, kind, id)| (event, kind, v[id].as_str().unwrap_or_default().to_owned()));
                    v
                }
                Err(AppError::Wdb(e)) => return Err(AppError::Wdb(e)),
                Err(e) => {
                    run.status = "failed".into();
                    run.reply =
                        "A Project tool was rejected. Review the checkpoint before retrying."
                            .into();
                    json!({"error": e.to_string()})
                }
            };
            let mut finished = run.pending.take().unwrap();
            finished.result = result;
            run.steps.push(finished);
            run.checkpoint = format!("{} tool steps recorded", run.steps.len());
            run.lease_until_micros = now() + 120_000_000;
            save(&state, &mut run, auth.user_id as u64).await?;
            Ok((Json(json!(run)), line))
        })
        .await };
    let (answer, _) = bot_work_log::logged(&log_state, refused, work, move |(_, line)| {
        line.as_ref().map(|(event, kind, id)| AuditEvent::new(bot, event).channel(&room).target(kind, id).via("project_run"))
    })
    .await?;
    Ok(answer)
}
/// For a tool that writes: its line in the bot log, and the field of its answer
/// that holds the id.
fn written_by(tool: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match tool {
        "claim_card" => Some(("card_claimed", "card", "taskId")),
        "create_card" => Some(("card_created", "card", "taskId")),
        "update_card" => Some(("card_edited", "card", "taskId")),
        "create_page" => Some(("wiki_page_created", "wiki_page", "pageId")),
        "update_page" => Some(("wiki_page_edited", "wiki_page", "pageId")),
        _ => None,
    }
}
fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest(format!("Missing {key}")))
}
async fn tool(state: &AppState, auth: &AuthUser, channel: &str, p: &Step) -> Result<Value> {
    let a = &p.arguments;
    match p.tool.as_str() {
        "list_cards" => Ok(
            json!({"tasks": state.wdb.list_project_tasks(channel)?.into_iter().filter(|t| !t.is_archived).take(100).map(|t| json!({"taskId": t.task_id, "title": t.title, "status": t.status, "revision": t.revision})).collect::<Vec<_>>() }),
        ),
        "read_card" => Ok(task_json(
            state
                .wdb
                .get_project_task(channel, string(a, "taskId")?)?
                .ok_or_else(|| AppError::NotFound("Card not found".into()))?,
            true,
        )),
        "claim_card" => {
            let expected = a
                .get("expectedRevision")
                .and_then(Value::as_u64)
                .ok_or_else(|| AppError::BadRequest("Missing expectedRevision".into()))?;
            Ok(task_json(
                super::project_tasks::claim_task_internal(
                    state,
                    auth,
                    channel,
                    string(a, "taskId")?,
                    expected,
                )
                .await?,
                true,
            ))
        }
        "create_card" | "update_card" => {
            let mut fields: crate::adapter::project_tasks::ProjectTaskFields =
                serde_json::from_value(a.clone())
                    .map_err(|_| AppError::BadRequest("Invalid card fields".into()))?;
            estimate_guard(auth, &fields)?;
            validate(&mut fields)?;
            validate_assignee(state, channel, &fields).await?;
            let task = if p.tool == "create_card" {
                let id = format!(
                    "task_{}",
                    uuid::Uuid::parse_str(&p.operation_id).unwrap().simple()
                );
                super::project_tasks::admit_card(state, auth, None, &fields).await?;
                state
                    .wdb
                    .create_project_task(channel, &id, fields, auth.user_id as u64)
                    .await
                    .map_err(write_error)?
            } else {
                let revision = a
                    .get("expectedRevision")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| AppError::BadRequest("Missing expectedRevision".into()))?;
                let id = string(a, "taskId")?;
                super::project_tasks::require_card_left_to_people(state, channel, id, revision, &fields, auth.user_id as u64)?;
                let before = state.wdb.get_project_task(channel, id)?;
                if before.as_ref().is_some_and(|card| card.revision == revision) {
                    super::project_tasks::admit_card(state, auth, before.as_ref(), &fields).await?;
                }
                state
                    .wdb
                    .update_project_task(
                        channel,
                        string(a, "taskId")?,
                        revision,
                        fields,
                        auth.user_id as u64,
                    )
                    .await
                    .map_err(write_error)?
            };
            Ok(task_json(task, true))
        }
        "list_pages" if a.get("query").is_some() => {
            super::wiki_lookup::lookup(state, auth.user_id, channel, super::wiki_lookup::arguments(a)?).await
        }
        "list_pages" => Ok(
            json!({"pages": state.wdb.list_wiki_pages(channel).await?.into_iter().filter(|p| !p.is_deleted).take(100).map(|p| json!({"pageId": p.page_id, "title": p.title, "parentPageId": p.parent_page_id, "authorUserId": p.author_user_id, "updatedAtMicros": p.updated_at_micros})).collect::<Vec<_>>() }),
        ),
        "read_page" => {
            string(a, "pageId")?;
            let mut value = super::wiki_lookup::lookup(
                state, auth.user_id, channel, super::wiki_lookup::arguments(a)?,
            ).await?;
            // Worker replies are checkpointed. Keep the existing 24 KB body
            // limit, but continue in the same UTF-16 units as the wiki tools.
            if let Some(body) = value["body"].as_str().filter(|body| body.len() > 24_000) {
                let mut end = 24_000;
                while !body.is_char_boundary(end) {
                    end -= 1;
                }
                let part = &body[..end];
                let next = value["offset"].as_u64().unwrap_or(0) + part.encode_utf16().count() as u64;
                value["body"] = json!(part);
                value["nextOffset"] = json!(next);
            }
            value["truncated"] = json!(!value["nextOffset"].is_null() || a["offset"].as_u64().unwrap_or(0) > 0);
            Ok(value)
        }
        "create_page" | "update_page" => {
            let title = string(a, "title")?.trim();
            let body = string(a, "body")?;
            if title.is_empty() || title.chars().count() > 200 || body.len() > 32000 {
                return Err(AppError::BadRequest("Invalid wiki title or body".into()));
            }
            let id = if p.tool == "create_page" {
                let parent = match a.get("parentPageId") {
                    Some(_) => {
                        let id = string(a, "parentPageId")?;
                        if !state.wdb.get_wiki_page(channel, id).await?.is_some_and(|page| !page.is_deleted) {
                            return Err(AppError::NotFound("Parent page not found".into()));
                        }
                        id
                    }
                    None => "",
                };
                state
                    .wdb
                    .create_wiki_page(channel, title, body, auth.user_id as u64, parent, "", 0)
                    .await?
            } else {
                let id = string(a, "pageId")?;
                let expected = a
                    .get("expectedUpdatedAtMicros")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| {
                        AppError::BadRequest("Missing expectedUpdatedAtMicros".into())
                    })?;
                state
                    .wdb
                    .update_wiki_page_checked(
                        channel,
                        id,
                        expected,
                        title,
                        body,
                        auth.user_id as u64,
                        a.get("parentPageId").and_then(Value::as_str),
                        None,
                        None,
                    )
                    .await
                    .map_err(|e| match e {
                        crate::adapter::wiki_checks::WikiWriteError::InvalidParent => AppError::BadRequest(
                            "Choose a parent outside this page’s own branch.".into(),
                        ),
                        crate::adapter::wiki_checks::WikiWriteError::Storage(e) => AppError::Wdb(e),
                        crate::adapter::wiki_checks::WikiWriteError::Conflict => conflict(),
                        _ => AppError::NotFound("Page not found".into()),
                    })?;
                id.into()
            };
            Ok(json!({"pageId": id}))
        }
        _ => Err(AppError::BadRequest("Unknown tool".into())),
    }
}
