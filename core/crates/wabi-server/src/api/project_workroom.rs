//! The workroom of a Project: who says they are at work right now, on what, who has
//! time, and which cards wait for somebody to take them over.
//!
//! It keeps apart what somebody said, how long ago, and what nobody knows. A card
//! marked In progress whose holder has said nothing lately is listed as exactly
//! that. A message, a claim or an open page never counts as being at work.
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::projections::project_handovers::{HandoverState, ProjectHandoverRecord};

use super::{
    project_briefing,
    project_decisions::{linked, text},
    project_tasks::{require_project, require_unblocked_for_bot},
};
use crate::{
    ai_spaces::is_hidden,
    adapter::project_handovers::{Answer, HandoverWriteError, NewHandover},
    auth_extractor::AuthUser,
    bot_surface_limits::admit_write,
    bot_work_log::{self, Target},
    channel_access,
    error::{AppError, Result},
    project_presence::{CheckIn, Doing},
    state::AppState,
};

const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
/// The same time a Project worker's computer has on the Connections page.
const COMPUTER_MICROS: i64 = 180_000_000;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/{channel_id}/workroom", get(workroom))
        .route("/{channel_id}/workroom/me", post(check_in).delete(check_out))
        .route("/{channel_id}/handovers", post(offer))
        .route("/{channel_id}/handovers/{handover_id}/answer", post(answer))
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_micros()
}

fn write_error(error: HandoverWriteError) -> AppError {
    match error {
        HandoverWriteError::Storage(error) => AppError::Wdb(error),
        HandoverWriteError::NotFound => AppError::NotFound("Handover not found in this project".into()),
        HandoverWriteError::Changed(why) => AppError::Conflict(why.into()),
        HandoverWriteError::Invalid(why) => AppError::BadRequest(why.into()),
        HandoverWriteError::Forbidden(why) => AppError::Forbidden(why.into()),
    }
}

pub(super) async fn workroom(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
    let now = now();
    let tasks = state.wdb.list_project_tasks(&channel_id)?;
    let title = |id: &str| tasks.iter().find(|task| task.task_id == id).map(|task| task.title.clone());

    // Somebody who left the Project is not in its workroom, whatever they said before.
    let mut heard = vec![];
    for row in state.project_presence.list(&channel_id, now) {
        if !is_hidden(cutoff, row.since_micros) && channel_access::require_access(&state, row.user_id, &channel_id).await.is_ok() {
            heard.push(row);
        }
    }
    let fresh = |row: &CheckIn| now <= row.fresh_until();
    let people: Vec<Value> = heard
        .iter()
        .map(|row| {
            let mut out = json!(row);
            out["fresh"] = json!(fresh(row));
            out["freshUntilMicros"] = json!(row.fresh_until());
            out["taskTitle"] = json!(row.task_id.as_deref().and_then(title));
            out
        })
        .collect();
    let mut silent: Vec<_> = tasks
        .iter()
        .filter(|task| task.status == "in_progress" && !task.is_closed())
        .filter(|task| !heard.iter().any(|row| fresh(row) && row.task_id.as_deref() == Some(&task.task_id)))
        .collect();
    silent.sort_by_key(|task| std::cmp::Reverse(task.updated_at_micros));
    let silent: Vec<_> = silent.into_iter().map(project_briefing::line).collect();

    let mut offers = vec![];
    let mut answered = vec![];
    for row in state.wdb.list_project_handovers(&channel_id)?.into_iter().filter(|row| !is_hidden(cutoff, row.created_at_micros)) {
        let open = row.state == HandoverState::Offered;
        if open && !state.wdb.still_holds(&row)? {
            continue;
        }
        let list = if open { &mut offers } else if now - row.updated_at_micros <= DAY_MICROS { &mut answered } else { continue };
        let mut out = json!(row);
        out["taskTitle"] = json!(title(&row.task_id));
        list.push(out);
    }

    let mut computers = vec![];
    if state.addon_enabled("project-workers", Some("WABI_PROJECT_WORKERS_ENABLED"), false).await {
        let active = |id: &str| state.wdb.project_runs(&channel_id).map(|runs| runs.iter().filter(|run| run.worker_id.as_deref() == Some(id) && run.status == "running" && run.lease_until_micros > now).count());
        for worker in state.wdb.project_workers(&channel_id)?.into_iter().filter(|worker| worker.enabled) {
            computers.push(json!({
                "workerId": worker.worker_id, "name": worker.name, "model": worker.model, "botUserId": worker.bot_user_id, "running": active(&worker.worker_id)?,
                "lastSeenMicros": worker.last_seen_micros, "connected": now - worker.last_seen_micros <= COMPUTER_MICROS,
            }));
        }
    }
    let mut out = json!({
        "asOfMicros": now, "people": people, "silent": silent, "offers": offers, "answered": answered, "computers": computers,
    });
    // A member's own coding sessions are theirs to see and nobody else's.
    if !auth.is_bot && !auth.is_guest {
        let mine = state.ai_dispatch.overview(auth.user_id, now / 1_000_000);
        if !mine["lastSeenMillis"].is_null() {
            out["yourComputer"] = json!({"connected": mine["computerConnected"], "lastSeenMillis": mine["lastSeenMillis"], "sessions": mine["sessions"]});
        }
    }
    if auth.is_guest {
        let mut named: Vec<i64> = heard.iter().map(|row| row.user_id).collect();
        for row in offers.iter().chain(&answered) {
            named.extend(["fromUserId", "toUserId", "answeredByUserId"].iter().filter_map(|key| row[*key].as_i64()));
        }
        named.extend(tasks.iter().filter_map(|task| task.assignee_user_id.map(|id| id as i64)));
        crate::socketio::name_authors_for_guest(&state, auth.user_id, named).await;
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Said {
    state: Doing,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    note: String,
    #[serde(default)]
    free_for: Option<u32>,
}

/// Not in the bot log: it is said again every few minutes and changes no content.
pub(super) async fn check_in(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(body): Json<Said>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let operation = state.clone();
    authorization
        .run(&operation, async move {
            channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
            require_project(&state, &channel_id).await?;
            admit_write(&state, &auth, &channel_id).await?;
            if let Some(id) = &body.task_id {
                if state.wdb.get_project_task(&channel_id, id)?.is_none() {
                    return Err(AppError::BadRequest("The card must belong to this Project".into()));
                }
            }
            if body.free_for.is_some_and(|more| more > 50) {
                return Err(AppError::BadRequest("freeFor is at most 50".into()));
            }
            let now = now();
            let row = CheckIn {
                user_id: auth.user_id,
                by_ai: auth.is_bot,
                state: body.state,
                task_id: body.task_id,
                note: linked(&text(&body.note, "The note", 300, false)?),
                free_for: body.free_for,
                since_micros: now,
                heard_at_micros: now,
            };
            if !state.project_presence.say(&channel_id, row.clone()) {
                return Err(AppError::Conflict("Too many are in this workroom already".into()));
            }
            let mut out = json!(row);
            out["sayAgainWithinSeconds"] = json!((row.fresh_until() - now) / 1_000_000);
            Ok(Json(out))
        })
        .await
}

pub(super) async fn check_out(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    let _authorization = channel_access::admit_mutation(&state, &auth).await?;
    channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    state.project_presence.stop(&channel_id, auth.user_id, now());
    Ok(Json(json!({"left": true})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Offer {
    operation_id: String,
    task_id: String,
    #[serde(default)]
    to_user_id: Option<u64>,
    #[serde(default)]
    done: String,
    left: String,
}

pub(super) async fn offer(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(body): Json<Offer>) -> Result<Json<Value>> {
    let operation = uuid::Uuid::parse_str(&body.operation_id).map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
    let id = format!("handover_{}", operation.simple());
    let new = NewHandover {
        task_id: body.task_id,
        to_user_id: body.to_user_id,
        done: linked(&text(&body.done, "What is done", 2000, false)?),
        left: linked(&text(&body.left, "What is left", 2000, true)?),
    };
    write(state, auth, channel_id, "handover_offered", id.clone(), move |state, auth, room| async move {
        if let Some(to) = new.to_user_id {
            if !channel_access::is_member(&state, to as i64, &room).await? {
                return Err(AppError::BadRequest("They must be a project member".into()));
            }
        }
        state.wdb.offer_project_handover(&room, &id, new, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Choice {
    Accept,
    Decline,
    TakeBack,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Answered {
    expected_revision: u64,
    answer: Choice,
    #[serde(default)]
    note: String,
}

pub(super) async fn answer(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, id)): Path<(String, String)>, Json(body): Json<Answered>) -> Result<Json<Value>> {
    let note = linked(&text(&body.note, "The note", 1000, false)?);
    write(state, auth, channel_id, "handover_answered", id.clone(), move |state, auth, room| async move {
        let answer = match body.answer {
            Choice::Accept => Answer::Accept,
            Choice::Decline => Answer::Decline,
            Choice::TakeBack => Answer::TakeBack,
        };
        if auth.is_bot && answer == Answer::Accept {
            // Taking over is no way round the order of the cards.
            let row = state.wdb.list_project_handovers(&room)?.into_iter().find(|row| row.handover_id == id);
            if let Some(card) = row.map(|row| state.wdb.get_project_task(&room, &row.task_id)).transpose()?.flatten() {
                require_unblocked_for_bot(&state, &card)?;
            }
        }
        state.wdb.answer_project_handover(&room, &id, body.expected_revision, answer, note, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

/// The checks both writes share, and the line in the bot log.
async fn write<Work, Done>(state: Arc<AppState>, auth: AuthUser, channel_id: String, event: &'static str, id: String, work: Work) -> Result<Json<Value>>
where
    Work: FnOnce(Arc<AppState>, AuthUser, String) -> Done + Send + 'static,
    Done: std::future::Future<Output = Result<ProjectHandoverRecord>> + Send + 'static,
{
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room, this) = (state.clone(), auth.clone(), channel_id.clone(), id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, event, Target::Known("handover", id), async move {
        let room = channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
        if state.wdb.list_project_handovers(&channel_id)?.iter().any(|row| row.handover_id == this && is_hidden(cutoff, row.created_at_micros)) {
            return Err(write_error(HandoverWriteError::NotFound));
        }
        admit_write(&state, &auth, &channel_id).await?;
        Ok(Json(json!(work(state, auth, channel_id).await?)))
    })
    .await
}
