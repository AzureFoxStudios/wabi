//! The automations of a Project: when something happens, one card is made. An AI account
//! can suggest one; only a person turns it on, and it then acts with that person's
//! rights. What a rule can do is a short list on purpose: it runs no program, calls no
//! address and writes to no other room.
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    routing::{get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::projections::project_rules::{FormQuestion, ProjectRuleRecord, RuleCard, RuleOutcome, RuleState, RuleTrigger};

use super::{project_decisions::{linked, text}, project_tasks::require_project};
use crate::{
    adapter::project_rules::{card_text, Cause, RuleFields, RuleWriteError, MOST_ANSWERED},
    ai_spaces::is_hidden,
    auth_extractor::AuthUser,
    bot_surface_limits::admit_write,
    bot_work_log::{self, Target},
    channel_access,
    error::{AppError, Result},
    state::AppState,
};

const OF_PEOPLE: &str = "Only a person who is signed in here can turn an automation on or change it. An AI account can suggest one.";
/// The page knows this sentence (`projectRules.ts`).
const ANSWERED_BEFORE: &str = "These answers were sent before with other words, and that card is there";
const RUNS_SHOWN: usize = 10;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/{channel_id}/automations", get(list_rules).post(create_rule))
        .route("/{channel_id}/automations/{rule_id}", put(change_rule))
        .route("/{channel_id}/automations/{rule_id}/form", post(fill_in))
}

fn write_error(error: RuleWriteError) -> AppError {
    match error {
        RuleWriteError::Storage(error) => AppError::Wdb(error),
        RuleWriteError::NotFound => AppError::NotFound("Automation not found in this project".into()),
        RuleWriteError::Changed(why) => AppError::Conflict(why.into()),
        RuleWriteError::Invalid(why) => AppError::BadRequest(why.into()),
    }
}

fn view(rule: ProjectRuleRecord) -> Value {
    let mut out = json!(rule);
    if let Some(runs) = out["runs"].as_array_mut() {
        runs.truncate(RUNS_SHOWN);
    }
    out
}

pub(super) async fn list_rules(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
    let rules: Vec<_> = state.wdb.list_project_rules(&channel_id)?.into_iter().filter(|rule| !is_hidden(cutoff, rule.created_at_micros)).collect();
    if auth.is_guest {
        let mut people = vec![];
        for rule in &rules {
            people.push(rule.made_by_user_id as i64);
            people.extend(rule.turned_on_by_user_id.map(|id| id as i64));
        }
        crate::socketio::name_authors_for_guest(&state, auth.user_id, people).await;
    }
    Ok(Json(json!({ "automations": rules.into_iter().map(view).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct NewRule {
    operation_id: String,
    name: String,
    trigger: RuleTrigger,
    card: RuleCard,
    #[serde(default)]
    turn_on: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Change {
    expected_revision: u64,
    state: RuleState,
    /// All three, or none of them to only turn it on, off or away.
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    trigger: Option<RuleTrigger>,
    #[serde(default)]
    card: Option<RuleCard>,
}

fn trigger(trigger: RuleTrigger) -> Result<RuleTrigger> {
    let bad = |why: &str| Err(AppError::BadRequest(why.into()));
    Ok(match trigger {
        RuleTrigger::Schedule { mut weekdays, minute_of_day, utc_offset_minutes } => {
            weekdays.sort_unstable();
            weekdays.dedup();
            if weekdays.is_empty() || weekdays.iter().any(|day| *day > 6) || minute_of_day >= 24 * 60 || !(-14 * 60..=14 * 60).contains(&utc_offset_minutes) {
                return bad("Choose at least one weekday and a time of the day");
            }
            RuleTrigger::Schedule { weekdays, minute_of_day, utc_offset_minutes }
        }
        RuleTrigger::CardFinished { title_has } => RuleTrigger::CardFinished { title_has: text(&title_has, "The words", 100, false)? },
        RuleTrigger::CardDue { days_before } if days_before > 60 => return bad("At most 60 days before"),
        RuleTrigger::Form { questions } => {
            if questions.is_empty() || questions.len() > 20 {
                return bad("A form has 1 to 20 questions");
            }
            let questions = questions.into_iter().map(|question| Ok(FormQuestion { label: text(&question.label, "A question", 200, true)?, ..question })).collect::<Result<_>>()?;
            RuleTrigger::Form { questions }
        }
        other => other,
    })
}

async fn fields(state: &AppState, room: &str, name: &str, when: RuleTrigger, card: RuleCard) -> Result<RuleFields> {
    if !matches!(card.priority.as_str(), "low" | "medium" | "high" | "urgent") || card.due_in_days.is_some_and(|days| days > 366) {
        return Err(AppError::BadRequest("Invalid priority or due day".into()));
    }
    if let Some(assignee) = card.assignee_user_id {
        if !channel_access::is_member(state, assignee as i64, room).await? {
            return Err(AppError::BadRequest("Assignee must be a project member".into()));
        }
    }
    Ok(RuleFields {
        name: text(name, "The name", 100, true)?,
        trigger: trigger(when)?,
        card: RuleCard { title: text(&card.title, "The card's title", 200, true)?, description: linked(&text(&card.description, "The description", 4000, false)?), ..card },
    })
}

pub(super) async fn create_rule(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(body): Json<NewRule>) -> Result<Json<Value>> {
    if body.turn_on && (auth.is_bot || auth.is_guest) {
        return Err(AppError::Forbidden(OF_PEOPLE.into()));
    }
    let operation = uuid::Uuid::parse_str(&body.operation_id).map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
    let id = format!("rule_{}", operation.simple());
    write(state, auth, channel_id, "automation_suggested", id.clone(), move |state, auth, room| async move {
        let fields = fields(&state, &room, &body.name, body.trigger, body.card).await?;
        state.wdb.create_project_rule(&room, &id, fields, body.turn_on, auth.user_id as u64, auth.is_bot).await.map_err(write_error)
    })
    .await
}

pub(super) async fn change_rule(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, id)): Path<(String, String)>, Json(body): Json<Change>) -> Result<Json<Value>> {
    if auth.is_bot || auth.is_guest {
        return Err(AppError::Forbidden(OF_PEOPLE.into()));
    }
    write(state, auth, channel_id, "automation_changed", id.clone(), move |state, auth, room| async move {
        let new = match (body.name, body.trigger, body.card) {
            (Some(name), Some(when), Some(card)) => Some(fields(&state, &room, &name, when, card).await?),
            (None, None, None) => None,
            _ => return Err(AppError::BadRequest("Send name, trigger and card together, or none of them".into())),
        };
        state.wdb.change_project_rule(&room, &id, body.expected_revision, new, body.state, auth.user_id as u64).await.map_err(write_error)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Answers {
    operation_id: String,
    expected_revision: u64,
    /// One for each question, in their order.
    answers: Vec<String>,
}

/// Whoever may write in the Project can fill in a form. The card is theirs, and it goes
/// where the form says.
pub(super) async fn fill_in(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, id)): Path<(String, String)>, Json(body): Json<Answers>) -> Result<Json<Value>> {
    let operation = uuid::Uuid::parse_str(&body.operation_id).map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
    write(state, auth, channel_id, "form_filled_in", id.clone(), move |state, auth, room| async move {
        let rule = state.wdb.get_project_rule(&room, &id)?.ok_or_else(|| write_error(RuleWriteError::NotFound))?;
        let RuleTrigger::Form { questions } = &rule.trigger else {
            return Err(AppError::BadRequest("This automation has no form".into()));
        };
        if rule.state != RuleState::On || rule.revision != body.expected_revision || questions.len() != body.answers.len() {
            return Err(AppError::Conflict("This form changed or was closed; reload to see it".into()));
        }
        let cause_id = format!("form:{}", operation.simple());
        let mut lines = vec![];
        for (question, answer) in questions.iter().zip(&body.answers) {
            let answer = linked(&text(answer, &question.label, 2000, question.required)?);
            if !answer.is_empty() {
                lines.push((question.label.as_str(), answer));
            }
        }
        let first = lines.first().map(|(_, answer)| answer.lines().next().unwrap_or_default().to_owned()).ok_or_else(|| AppError::BadRequest("Answer at least one question".into()))?;
        let cause = Cause {
            id: cause_id,
            title: first,
            details: lines.iter().map(|(label, answer)| format!("**{label}**\n{answer}")).collect::<Vec<_>>().join("\n\n"),
            by_user_id: Some(auth.user_id as u64),
        };
        let length = card_text(&rule, &cause).chars().count();
        if length > MOST_ANSWERED {
            return Err(AppError::BadRequest(format!("These answers are too long for one card: {length} characters, and {MOST_ANSWERED} fit")));
        }
        const OFTEN: &str = "This form was filled in very often today. Please try again tomorrow, or write a card";
        // Sent again, because the answer to the first time got lost.
        if let Some(run) = rule.runs.iter().find(|run| run.cause == cause.id) {
            if run.outcome != RuleOutcome::Made {
                return Err(AppError::TooManyRequests(OFTEN.into()));
            }
            if !state.wdb.rule_made_the_same(&rule, run.task_id.as_deref(), &cause)? {
                return Err(AppError::Conflict(ANSWERED_BEFORE.into()));
            }
            return Ok(rule);
        }
        let may_run = crate::project_rules::may_run(&state, &rule).await?;
        let assignee = crate::project_rules::still_there(&state, &rule).await;
        let saved = state.wdb.run_project_rule(&rule, cause, may_run, assignee).await.map_err(write_error)?.ok_or_else(|| write_error(RuleWriteError::Changed("This form changed; reload to see it")))?;
        match saved.runs.first().map(|run| run.outcome) {
            Some(RuleOutcome::TooMany) => Err(AppError::TooManyRequests(OFTEN.into())),
            Some(RuleOutcome::NoRight) => Err(AppError::Conflict("This form was closed, because the person who opened it is not here any more".into())),
            _ => Ok(saved),
        }
    })
    .await
}

/// The checks every write here shares, and the line in the bot log.
async fn write<Work, Done>(state: Arc<AppState>, auth: AuthUser, channel_id: String, event: &'static str, id: String, work: Work) -> Result<Json<Value>>
where
    Work: FnOnce(Arc<AppState>, AuthUser, String) -> Done + Send + 'static,
    Done: std::future::Future<Output = Result<ProjectRuleRecord>> + Send + 'static,
{
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room, this) = (state.clone(), auth.clone(), channel_id.clone(), id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, event, Target::Known("automation", id), async move {
        let room = channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        let cutoff = channel_access::history_cutoff(&state, &auth, &room).await?;
        if state.wdb.get_project_rule(&channel_id, &this)?.is_some_and(|rule| is_hidden(cutoff, rule.created_at_micros)) {
            return Err(write_error(RuleWriteError::NotFound));
        }
        admit_write(&state, &auth, &channel_id).await?;
        Ok(Json(view(work(state, auth, channel_id).await?)))
    })
    .await
}
