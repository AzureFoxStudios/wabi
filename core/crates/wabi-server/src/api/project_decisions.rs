//! The decisions of a Project. Anybody who works there may suggest one; only a
//! person makes it count. The server checks that, not the page.
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

use super::project_tasks::require_project;
use crate::{
    adapter::project_decisions::{DecisionWriteError, NewDecision},
    auth_extractor::AuthUser,
    bot_surface_limits::admit_write,
    bot_work_log::{self, Target},
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

pub(super) const AGREEING_OF_PEOPLE: &str = "Only a person who is signed in here can agree with a decision or decline it. An AI account or a guest can suggest one.";

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/{channel_id}/decisions", get(list_decisions).post(create_decision))
        .route("/{channel_id}/decisions/{decision_id}/review", post(review_decision))
}

pub(super) fn text(value: &str, name: &str, most: usize, needed: bool) -> Result<String> {
    let value = value.trim();
    if needed && value.is_empty() {
        return Err(AppError::BadRequest(format!("{name} is missing")));
    }
    if value.chars().count() > most {
        return Err(AppError::BadRequest(format!("{name} is too long (at most {most} characters)")));
    }
    Ok(value.to_owned())
}

/// A signed link to a file ends; what is kept names the file itself.
pub(super) fn linked(text: &str) -> String {
    crate::upload_uses::plain_upload_text(text)
}

fn write_error(error: DecisionWriteError) -> AppError {
    match error {
        DecisionWriteError::Storage(error) => AppError::Wdb(error),
        DecisionWriteError::NotFound => AppError::NotFound("Decision not found in this project".into()),
        DecisionWriteError::Changed(why) => AppError::Conflict(why.into()),
        DecisionWriteError::Invalid(why) => AppError::BadRequest(why.into()),
    }
}

pub(super) async fn list_decisions(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    // What people agreed on while this was a human space stays hidden from an AI account.
    let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
    let mut decisions = state.wdb.list_project_decisions(&channel_id)?;
    decisions.retain(|row| !crate::ai_spaces::is_hidden(cutoff, row.created_at_micros));
    if auth.is_guest {
        let mut people = vec![];
        for row in &decisions {
            people.push(row.suggested_by_user_id as i64);
            people.extend(row.decided_by_user_id.map(|id| id as i64));
        }
        crate::socketio::name_authors_for_guest(&state, auth.user_id, people).await;
    }
    Ok(Json(json!({ "decisions": decisions })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CreateDecision {
    operation_id: String,
    question: String,
    answer: String,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    replaces_decision_id: Option<String>,
    #[serde(default)]
    approve: bool,
    #[serde(default)]
    answers_card: bool,
}

pub(super) async fn create_decision(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(body): Json<CreateDecision>,
) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Answered("decision", "decisionId");
    bot_work_log::run(&log_state, &caller, authorization, &room, "decision_suggested", target, async move {
        channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        if body.approve && (auth.is_bot || auth.is_guest) {
            return Err(AppError::Forbidden(AGREEING_OF_PEOPLE.into()));
        }
        if body.answers_card && !body.approve {
            return Err(AppError::BadRequest("Only an agreed decision answers a card".into()));
        }
        let new = NewDecision {
            question: text(&body.question, "The question", 300, true)?,
            answer: linked(&text(&body.answer, "The answer", 2000, true)?),
            reason: linked(&text(&body.reason, "The reason", 2000, false)?),
            source: linked(&text(&body.source, "The source", 500, false)?),
            task_id: body.task_id,
            replaces_decision_id: body.replaces_decision_id,
            approve: body.approve,
            answers_card: body.answers_card,
        };
        let operation = uuid::Uuid::parse_str(&body.operation_id).map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
        let id = format!("decision_{}", operation.simple());
        admit_write(&state, &auth, &channel_id).await?;
        let saved = state.wdb.create_project_decision(&channel_id, &id, new, auth.user_id as u64, auth.is_bot).await.map_err(write_error)?;
        Ok(Json(json!(saved)))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewDecision {
    expected_revision: u64,
    approve: bool,
    #[serde(default)]
    note: String,
}

async fn review_decision(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, decision_id)): Path<(String, String)>,
    Json(body): Json<ReviewDecision>,
) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work_state = state.clone();
    authorization
        .run(&state, async move {
            let state = work_state;
            channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
            require_project(&state, &channel_id).await?;
            if auth.is_bot || auth.is_guest {
                return Err(AppError::Forbidden(AGREEING_OF_PEOPLE.into()));
            }
            let note = linked(&text(&body.note, "The note", 2000, false)?);
            let saved = state
                .wdb
                .review_project_decision(&channel_id, &decision_id, body.expected_revision, body.approve, note, auth.user_id as u64)
                .await
                .map_err(write_error)?;
            Ok(Json(json!(saved)))
        })
        .await
}
