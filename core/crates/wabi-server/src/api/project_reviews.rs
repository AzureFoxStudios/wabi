//! The review queue of a Project: work that waits for a look, what was checked, and
//! what was said. Approving here is a person's word about the work. It merges,
//! publishes and finishes nothing.
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::projections::project_reviews::{LorePlace, ProjectReviewRecord, ReviewCheck, ReviewItem, ReviewKind, VerdictKind};

use super::{project_decisions::{linked, text}, project_tasks::require_project};
use crate::{
    ai_spaces::is_hidden,
    adapter::project_reviews::{ReviewWork, ReviewWriteError},
    auth_extractor::AuthUser,
    bot_surface_limits::admit_write,
    bot_work_log::{self, Target},
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

const JUDGING_OF_PEOPLE: &str = "A guest can comment on a review but not approve it or ask for changes";
const MOST_ITEMS: usize = 20;
const MOST_CHECKS: usize = 50;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/{channel_id}/reviews", get(list_reviews).post(ask_review))
        .route("/{channel_id}/reviews/{review_id}", put(renew_review))
        .route("/{channel_id}/reviews/{review_id}/verdicts", post(judge_review))
        .route("/{channel_id}/reviews/{review_id}/withdraw", post(withdraw_review))
}

fn write_error(error: ReviewWriteError) -> AppError {
    match error {
        ReviewWriteError::Storage(error) => AppError::Wdb(error),
        ReviewWriteError::NotFound => AppError::NotFound("Review not found in this project".into()),
        ReviewWriteError::Changed(why) => AppError::Conflict(why.into()),
        ReviewWriteError::Invalid(why) => AppError::BadRequest(why.into()),
        ReviewWriteError::Forbidden(why) => AppError::Forbidden(why.into()),
    }
}

pub(super) async fn list_reviews(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    // What people looked at while this was a human space stays hidden from an AI account.
    let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
    let mut reviews = state.wdb.list_project_reviews(&channel_id)?;
    reviews.retain(|row| !is_hidden(cutoff, row.created_at_micros));
    if auth.is_guest {
        let mut people = vec![];
        for row in &reviews {
            people.push(row.asked_by_user_id as i64);
            people.extend(row.verdicts.iter().map(|said| said.user_id as i64));
        }
        crate::socketio::name_authors_for_guest(&state, auth.user_id, people).await;
    }
    Ok(Json(json!({ "reviews": reviews })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Work {
    /// For a new review.
    #[serde(default)]
    operation_id: Option<String>,
    /// For a new round of one.
    #[serde(default)]
    expected_revision: Option<u64>,
    title: String,
    kind: ReviewKind,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    items: Vec<ReviewItem>,
    #[serde(default)]
    checks: Vec<ReviewCheck>,
    #[serde(default)]
    task_id: Option<String>,
}

fn place(place: LorePlace) -> Result<LorePlace> {
    let path = text(&place.path, "The file path", 500, true)?;
    if path.starts_with('/') || path.contains('\\') || path.split('/').any(|part| part.is_empty() || part == "." || part == "..") {
        return Err(AppError::BadRequest("The file path must lead to a file inside this Project".into()));
    }
    let fits = match (place.start_line, place.end_line) {
        (None, None) => true,
        (Some(start), None) => start > 0,
        (Some(start), Some(end)) => start > 0 && end >= start,
        (None, Some(_)) => false,
    };
    if !fits {
        return Err(AppError::BadRequest("The lines are not in order".into()));
    }
    Ok(LorePlace { path, revision: text(&place.revision, "The revision", 128, false)?, ..place })
}

/// Only what a page can open safely: a web address or a file of this server.
fn address(link: &str) -> Result<String> {
    let link = linked(&text(link, "A link", 2000, false)?);
    let web = link.starts_with("https://") || link.starts_with("http://");
    if link.is_empty() || ((web || link.starts_with("/uploads/")) && !link.contains(char::is_whitespace)) {
        return Ok(link);
    }
    Err(AppError::BadRequest("A link must be a web address or a file uploaded here".into()))
}

fn work(body: Work) -> Result<ReviewWork> {
    if body.items.len() > MOST_ITEMS || body.checks.len() > MOST_CHECKS {
        return Err(AppError::BadRequest(format!("A review holds at most {MOST_ITEMS} things to look at and {MOST_CHECKS} checks")));
    }
    let mut items = vec![];
    for item in body.items {
        let (link, lore) = (address(&item.link)?, item.lore.map(place).transpose()?);
        if link.is_empty() == lore.is_none() {
            return Err(AppError::BadRequest("Each thing to look at needs either a link or a file".into()));
        }
        items.push(ReviewItem { label: text(&item.label, "A name", 200, true)?, role: item.role, link, lore });
    }
    let mut checks = vec![];
    for check in body.checks {
        checks.push(ReviewCheck { name: text(&check.name, "A check", 200, true)?, result: check.result, note: linked(&text(&check.note, "The note", 500, false)?) });
    }
    Ok(ReviewWork {
        title: text(&body.title, "The title", 200, true)?,
        kind: body.kind,
        summary: linked(&text(&body.summary, "The summary", 4000, false)?),
        items,
        checks,
        task_id: body.task_id,
    })
}

pub(super) async fn ask_review(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(body): Json<Work>) -> Result<Json<Value>> {
    let operation = body.operation_id.as_deref().and_then(|id| uuid::Uuid::parse_str(id).ok()).ok_or_else(|| AppError::BadRequest("operationId must be a UUID".into()))?;
    let id = format!("review_{}", operation.simple());
    let work = work(body)?;
    write(state, auth, channel_id, "review_asked", id.clone(), move |state, auth, room| async move {
        state.wdb.ask_project_review(&room, &id, work, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

pub(super) async fn renew_review(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, id)): Path<(String, String)>, Json(body): Json<Work>) -> Result<Json<Value>> {
    let revision = body.expected_revision.ok_or_else(|| AppError::BadRequest("expectedRevision is missing".into()))?;
    let work = work(body)?;
    write(state, auth, channel_id, "review_renewed", id.clone(), move |state, auth, room| async move {
        state.wdb.renew_project_review(&room, &id, revision, work, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Said {
    expected_revision: u64,
    verdict: VerdictKind,
    #[serde(default)]
    note: String,
}

pub(super) async fn judge_review(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, id)): Path<(String, String)>, Json(body): Json<Said>) -> Result<Json<Value>> {
    if auth.is_guest && body.verdict != VerdictKind::Comment {
        return Err(AppError::Forbidden(JUDGING_OF_PEOPLE.into()));
    }
    // Who asks for changes has to say which.
    let note = linked(&text(&body.note, "The comment", 4000, body.verdict != VerdictKind::Approve)?);
    write(state, auth, channel_id, "review_commented", id.clone(), move |state, auth, room| async move {
        state.wdb.judge_project_review(&room, &id, body.expected_revision, body.verdict, note, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Withdraw {
    expected_revision: u64,
    /// Said when the work was taken over instead of taken back.
    #[serde(default)]
    went_in_with: Option<String>,
}

pub(super) async fn withdraw_review(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, id)): Path<(String, String)>, Json(body): Json<Withdraw>) -> Result<Json<Value>> {
    if auth.is_guest {
        return Err(AppError::Forbidden(JUDGING_OF_PEOPLE.into()));
    }
    let with = body.went_in_with.map(|with| text(&with, "What it went in with", 200, true)).transpose()?;
    write(state, auth, channel_id, "review_withdrawn", id.clone(), move |state, auth, room| async move {
        state.wdb.withdraw_project_review(&room, &id, body.expected_revision, with, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

/// The checks every write here shares, and the line in the bot log.
async fn write<Work, Done>(state: Arc<AppState>, auth: AuthUser, channel_id: String, event: &'static str, id: String, work: Work) -> Result<Json<Value>>
where
    Work: FnOnce(Arc<AppState>, AuthUser, String) -> Done + Send + 'static,
    Done: std::future::Future<Output = Result<ProjectReviewRecord>> + Send + 'static,
{
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room, this) = (state.clone(), auth.clone(), channel_id.clone(), id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, event, Target::Known("review", id), async move {
        let room = channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
        if state.wdb.get_project_review(&channel_id, &this)?.is_some_and(|row| is_hidden(cutoff, row.created_at_micros)) {
            return Err(write_error(ReviewWriteError::NotFound));
        }
        admit_write(&state, &auth, &channel_id).await?;
        Ok(Json(json!(work(state, auth, channel_id).await?)))
    })
    .await
}
