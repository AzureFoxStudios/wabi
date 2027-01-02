//! Shared Project Kanban API. Human and bot credentials use the same channel guard.
use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::domain::ChannelKind;
use wabidb::engine::wabi_store::WabiStore;
use wabidb::projections::project_tasks::ProjectTaskRecord;

use crate::adapter::project_tasks::{
    EstimateChange, FieldChange, ProjectTaskFields, ProjectTaskWriteError,
};
use crate::auth_extractor::AuthUser;
use crate::bot_surface_limits::admit_write;
use crate::bot_work_log::{self, Target};
use crate::error::{AppError, Result};
use crate::state::AppState;

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new()
        .merge(super::project_runs::routes())
        .merge(super::project_news::routes())
        .merge(super::project_decisions::routes())
        .merge(super::project_reviews::routes())
        .merge(super::project_workroom::routes())
        .merge(super::project_search::routes())
        .merge(super::project_rules::routes())
        .merge(super::project_briefing::routes())
        .route(
            "/{channel_id}/tasks",
            axum::routing::get(list_tasks).post(create_task),
        )
        .route(
            "/{channel_id}/tasks/{task_id}/claim",
            axum::routing::post(claim_task),
        )
        .route(
            "/{channel_id}/tasks/{task_id}",
            axum::routing::get(get_task).put(update_task),
        )
        .route("/{channel_id}/history", axum::routing::get(history))
        .route("/{channel_id}/members", axum::routing::get(list_members))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::channel_access::require_channel,
        ))
        .with_state(state)
}

pub(super) const NOT_A_PROJECT: &str = "Tasks require a Planning or Project channel";

pub(crate) async fn require_project(state: &AppState, channel_id: &str) -> Result<()> {
    let channel = state
        .wdb
        .get_channel(channel_id)
        .await?
        .ok_or_else(|| AppError::NotFound("Project channel not found".into()))?;
    if !matches!(
        channel.channel_kind,
        ChannelKind::Planning | ChannelKind::Lore
    ) {
        return Err(AppError::BadRequest(
            NOT_A_PROJECT.into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate(fields: &mut ProjectTaskFields) -> Result<()> {
    fields.title = fields.title.trim().to_owned();
    if fields.title.is_empty() || fields.title.chars().count() > 200 {
        return Err(AppError::BadRequest(
            "Task title must be 1–200 characters".into(),
        ));
    }
    if fields.description.as_ref().is_some_and(|text| text.chars().count() > 16_000) {
        return Err(AppError::BadRequest("Task description is too long".into()));
    }
    if !matches!(
        fields.status.as_str(),
        "ideas" | "todo" | "in_progress" | "done" | "scrapped" | "archived"
    ) {
        return Err(AppError::BadRequest("Invalid task status".into()));
    }
    if !matches!(
        fields.priority.as_str(),
        "low" | "medium" | "high" | "urgent"
    ) {
        return Err(AppError::BadRequest("Invalid task priority".into()));
    }
    if fields
        .due_date_millis
        .is_some_and(|due| !(0..=253_402_300_799_000).contains(&due))
    {
        return Err(AppError::BadRequest("Invalid task due date".into()));
    }
    if fields
        .notes
        .as_ref()
        .is_some_and(|v| v.chars().count() > 16000)
    {
        return Err(AppError::BadRequest("Notes are too long".into()));
    }
    if let Some(items) = &fields.checklist {
        let mut ids = std::collections::HashSet::new();
        if items.len() > 100
            || items.iter().any(|v| {
                v.id.is_empty()
                    || v.id.len() > 128
                    || !ids.insert(&v.id)
                    || v.title.trim().is_empty()
                    || v.title.chars().count() > 500
            })
        {
            return Err(AppError::BadRequest(
                "Invalid checklist (up to 100 unique items)".into(),
            ));
        }
    }
    if matches!(fields.human_estimate_minutes, EstimateChange::Set(Some(v)) if v > 600_000) {
        return Err(AppError::BadRequest(
            "Estimate must be at most 10,000 hours".into(),
        ));
    }
    if let FieldChange::Set(Some(reason)) = &mut fields.blocked_reason {
        *reason = reason.trim().to_owned();
        if reason.chars().count() > 300 {
            return Err(AppError::BadRequest("Blocked reason is too long".into()));
        }
    }
    if matches!(&fields.blocked_reason, FieldChange::Set(Some(reason)) if reason.is_empty()) {
        fields.blocked_reason = FieldChange::Set(None);
    }
    if let FieldChange::Set(Some(decision)) = &mut fields.decision {
        decision.question = decision.question.trim().to_owned();
        decision.fallback = decision.fallback.trim().to_owned();
        if decision.question.is_empty() || decision.question.chars().count() > 300 {
            return Err(AppError::BadRequest(
                "A decision needs a question of 1–300 characters".into(),
            ));
        }
        if decision.fallback.chars().count() > 300 {
            return Err(AppError::BadRequest("Decision fallback is too long".into()));
        }
        if decision
            .deadline_millis
            .is_some_and(|due| !(0..=253_402_300_799_000).contains(&due))
        {
            return Err(AppError::BadRequest("Invalid decision deadline".into()));
        }
    }
    if fields
        .related_task_ids
        .as_ref()
        .is_some_and(|v| v.len() > 100)
    {
        return Err(AppError::BadRequest("Too many linked cards".into()));
    }
    if let Some(waits) = &mut fields.waits_on_task_ids {
        let mut seen = std::collections::HashSet::new();
        waits.retain(|id| seen.insert(id.clone()));
        if waits.len() > 100 {
            return Err(AppError::BadRequest("A card can wait for at most 100 others".into()));
        }
    }
    Ok(())
}

pub(crate) fn task_json(
    task: ProjectTaskRecord,
    bot: bool,
) -> Value {
    let mut value = json!(task);
    if bot {
        value
            .as_object_mut()
            .unwrap()
            .remove("humanEstimateMinutes");
    }
    value
}
/// `task_json` with what the card waits for now and which open cards wait for it.
fn card_json(state: &AppState, task: ProjectTaskRecord, bot: bool) -> Result<Value> {
    let all = state.wdb.list_project_task_steps(&task.channel_id)?;
    let mut value = task_json(task.clone(), bot);
    super::project_briefing::Links::of(&all).add_to(&mut value, &task);
    Ok(value)
}
pub(crate) fn estimate_guard(auth: &AuthUser, fields: &ProjectTaskFields) -> Result<()> {
    if auth.is_bot && fields.human_estimate_minutes != EstimateChange::Keep {
        return Err(AppError::Forbidden(
            "Human estimates cannot be read or written by bots".into(),
        ));
    }
    Ok(())
}
async fn history(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    if auth.is_bot {
        return Err(AppError::Forbidden("Estimate history is for humans".into()));
    }
    let items = state.wdb.project_task_history(&channel_id)?;
    Ok(Json(json!({"history": items})))
}

pub(crate) async fn validate_assignee(
    state: &AppState,
    channel_id: &str,
    fields: &ProjectTaskFields,
) -> Result<()> {
    if let Some(ids) = &fields.related_task_ids {
        for id in ids {
            if state.wdb.get_project_task(channel_id, id)?.is_none() {
                return Err(AppError::BadRequest(
                    "Linked card must belong to this project".into(),
                ));
            }
        }
    }
    if let Some(user_id) = fields.assignee_user_id {
        if !crate::channel_access::is_member(state, user_id as i64, channel_id).await? {
            return Err(AppError::BadRequest(
                "Assignee must be a project member".into(),
            ));
        }
    }
    Ok(())
}

// The helper programs repeat both to their AI, word for word (a test compares them).
pub(super) const DECISION_OF_PEOPLE: &str = "An AI account can raise a decision on a card but cannot change or clear one. A person does that.";
pub(super) const CARD_OF_ANOTHER: &str = "This card is held by someone else. An AI account cannot take it or hand it on. To edit it, send the current assignee (assigneeUserId) with your change.";
pub(super) const CLOSING_OF_PEOPLE: &str = "This card is held by someone else or waits for a decision. An AI account cannot finish, scrap or archive it. A person does that.";
pub(super) const ORDER_OF_PEOPLE: &str = "An AI account can add a card to wait for but cannot take one off. A person does that.";
const WAITS_FIRST: &str = "This card waits for others that are not finished. An AI account cannot start it before they are. Still open:";

/// An AI does not begin what waits for other work. People can: they may know better.
pub(super) fn require_unblocked_for_bot(state: &AppState, task: &ProjectTaskRecord) -> Result<()> {
    if task.waits_on_task_ids.is_empty() {
        return Ok(());
    }
    let all = state.wdb.list_project_task_steps(&task.channel_id)?;
    let open = super::project_briefing::Links::of(&all).still_waiting_on(task).iter().take(5).map(|other| format!("{} ({})", other.task_id, other.status)).collect::<Vec<_>>();
    if open.is_empty() {
        return Ok(());
    }
    Err(AppError::Forbidden(format!("{WAITS_FIRST} {}", open.join(", "))))
}

/// People decide, and a card belongs to whoever holds it. An AI account may ask
/// for a decision on a card that has none, and let go of a card it holds itself.
pub(crate) fn bot_card_guard(
    existing: &ProjectTaskRecord,
    fields: &ProjectTaskFields,
    bot: u64,
) -> Result<()> {
    if let (Some(open), FieldChange::Set(new)) = (&existing.decision, &fields.decision) {
        if new.as_ref() != Some(open) {
            return Err(AppError::Forbidden(
                DECISION_OF_PEOPLE.into(),
            ));
        }
    }
    if let Some(waits) = &fields.waits_on_task_ids {
        if existing.waits_on_task_ids.iter().any(|id| !waits.contains(id)) {
            return Err(AppError::Forbidden(ORDER_OF_PEOPLE.into()));
        }
    }
    let of_another = existing.assignee_user_id.is_some_and(|holder| holder != bot);
    if of_another && fields.assignee_user_id != existing.assignee_user_id {
        return Err(AppError::Forbidden(
            CARD_OF_ANOTHER.into(),
        ));
    }
    let closes = fields.status != existing.status && matches!(fields.status.as_str(), "done" | "scrapped" | "archived");
    if closes && (of_another || existing.decision.is_some()) {
        return Err(AppError::Forbidden(CLOSING_OF_PEOPLE.into()));
    }
    Ok(())
}

/// `bot_card_guard` for the card as the bot last read it. The write checks the
/// revision again, so it changes the very card that was looked at here.
pub(crate) fn require_card_left_to_people(
    state: &AppState,
    channel_id: &str,
    task_id: &str,
    expected_revision: u64,
    fields: &ProjectTaskFields,
    bot: u64,
) -> Result<()> {
    let existing = state.wdb.get_project_task(channel_id, task_id)?.ok_or_else(|| write_error(ProjectTaskWriteError::NotFound))?;
    if existing.revision != expected_revision {
        return Err(write_error(ProjectTaskWriteError::Conflict));
    }
    bot_card_guard(&existing, fields, bot)?;
    if fields.status == "in_progress" && existing.status != "in_progress" {
        require_unblocked_for_bot(state, &existing)?;
    }
    Ok(())
}

pub(crate) fn write_error(error: ProjectTaskWriteError) -> AppError {
    match error {
        ProjectTaskWriteError::Storage(error) => AppError::Wdb(error),
        ProjectTaskWriteError::NotFound => {
            AppError::NotFound("Task not found in this project".into())
        }
        ProjectTaskWriteError::Conflict => {
            AppError::Conflict("Task changed; reload before editing".into())
        }
        ProjectTaskWriteError::Waits(why) => AppError::BadRequest(why.into()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listed {
    /// The newest `updatedAtMicros` among the cards a page has already.
    changed_since: Option<i64>,
    /// `open`: a finished card comes without its long texts (`without_texts`).
    texts: Option<String>,
}

/// What a board shows of a finished card. Nearly all the text of a big Project is in those, and nobody
/// reads it there: whoever opens the card, copies it or searches gets it then. The texts are left out,
/// not cut, and `short` says so, so that no page takes what it has for the whole card and saves it.
fn without_texts(card: &mut Value) {
    let Some(card) = card.as_object_mut() else { return };
    if !matches!(card["status"].as_str(), Some("done" | "scrapped" | "archived")) && card["isArchived"] != true { return }
    let (text, _notes, steps) = (card.remove("description"), card.remove("notes"), card.remove("checklist"));
    let text = text.as_ref().and_then(Value::as_str).unwrap_or_default();
    // One line of it stands on the card.
    let start: String = text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect();
    let steps = steps.as_ref().and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    card.insert("short".into(), json!({ "start": start, "steps": steps.len(), "ticked": steps.iter().filter(|step| step["done"] == true).count() }));
}

async fn list_tasks(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Query(query): Query<Listed>,
) -> Result<Json<Value>> {
    match query.changed_since {
        Some(since) => changed_tasks(&state, &auth, &channel_id, since).await,
        None => all_tasks(&state, &auth, &channel_id, query.texts.as_deref() != Some("open")).await,
    }
    .map(Json)
}

/// This account may read the cards of this Project now, and until the answer is dropped.
pub(super) async fn admit_reader<'a>(
    state: &'a AppState, auth: &AuthUser, channel_id: &str,
) -> Result<(tokio::sync::RwLockReadGuard<'a, ()>, crate::auth_extractor::CurrentAuthorizationGuard)> {
    let membership = state.membership_gate.read().await;
    let authorization = auth.admit_current(state).await?;
    crate::channel_access::require_access(state, auth.user_id, channel_id).await?;
    require_project(state, channel_id).await?;
    Ok((membership, authorization))
}

pub(super) async fn all_tasks(state: &AppState, auth: &AuthUser, channel_id: &str, with_texts: bool) -> Result<Value> {
    let _admitted = admit_reader(state, auth, channel_id).await?;
    let tasks = state.wdb.list_project_tasks(channel_id)?;
    let links = super::project_briefing::Links::of(&tasks);
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(state, auth.user_id, tasks.iter().filter_map(|task| task.assignee_user_id).map(|id| id as i64)).await;
    }
    Ok(json!({ "tasks": tasks.iter().map(|task| {
        let mut value = task_json(task.clone(), auth.is_bot);
        links.add_to(&mut value, task);
        if !with_texts { without_texts(&mut value); }
        value
    }).collect::<Vec<_>>() }))
}

/// Only the cards that changed since. A page looks again after every change and once a
/// minute, and the whole list of a big Project has megabytes of text.
///
/// `revisions` and `times` are sums over all cards of the Project. A page whose cards add
/// up to something else has missed one and reads the whole list (`cardReads.ts`). The
/// revisions alone can add up by chance after a backup was put back.
async fn changed_tasks(state: &AppState, auth: &AuthUser, channel_id: &str, since: i64) -> Result<Value> {
    let _admitted = admit_reader(state, auth, channel_id).await?;
    let all = state.wdb.list_project_task_steps(channel_id)?;
    let links = super::project_briefing::Links::of(&all);
    let (mut changed, mut revisions, mut times) = (Vec::new(), 0, 0);
    for step in &all {
        let (mut revision, mut at) = (step.revision, step.updated_at_micros);
        if at > since {
            let Some(card) = state.wdb.get_project_task(channel_id, &step.task_id)? else { continue };
            // It can have changed once more since the list was read.
            (revision, at) = (card.revision, card.updated_at_micros);
            let mut value = task_json(card.clone(), auth.is_bot);
            links.add_to(&mut value, &card);
            changed.push(value);
        }
        revisions += revision;
        times += at.rem_euclid(1_000_000_000);
    }
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(state, auth.user_id, all.iter().filter_map(|card| card.assignee_user_id).map(|id| id as i64)).await;
    }
    Ok(json!({ "onlyChanged": true, "tasks": changed, "revisions": revisions, "times": times }))
}

async fn list_members(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let authorization = auth.admit_current(&state).await?;
    crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    let mut members = Vec::new();
    for member in state.wdb.list_channel_members(&channel_id).await? {
        if let Some(user) = state.wdb.get_user(member.user_id).await? {
            if user.is_active {
                let is_bot = authorization.is_bot_user(&state, user.user_id).await;
                let mut row = json!({ "id": user.user_id, "name": user.username, "isBot": is_bot });
                if is_bot {
                    // Whether the caller's Assistant requests may use it, not whose it is.
                    row["aiPaused"] = json!(crate::member_ai::is_paused(&state, user.user_id));
                    let usable = !auth.is_guest
                        && crate::bot_sponsor::may_use(&state, user.user_id, auth.user_id as u64, &channel_id).await.unwrap_or(false);
                    row["usableByYou"] = json!(usable);
                    // Said before anybody writes a request that is refused. A bot asks for nothing,
                    // and must not read the bot list while its own key is held.
                    if usable && !auth.is_bot && super::project_runs::has_no_program(&state, user.user_id).await {
                        row["noProgram"] = json!(true);
                    }
                }
                members.push(row);
            }
        }
    }
    members.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(Json(json!({ "members": members })))
}

pub(super) async fn get_task(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, task_id)): Path<(String, String)>,
) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    crate::channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    require_project(&state, &channel_id).await?;
    let task = state
        .wdb
        .get_project_task(&channel_id, &task_id)?
        .ok_or_else(|| AppError::NotFound("Task not found in this project".into()))?;
    Ok(Json(card_json(&state, task, auth.is_bot)?))
}

/// Ask right before a card is stored. What the fields leave out stays as it was `before`.
pub(super) async fn admit_card(
    state: &AppState, auth: &AuthUser, before: Option<&ProjectTaskRecord>, fields: &ProjectTaskFields,
) -> Result<()> {
    fn bytes(part: &impl serde::Serialize) -> usize { serde_json::to_vec(part).map_or(0, |json| json.len()) }
    crate::writing_limits::admit_card(state, auth.user_id, before.map_or(0, bytes) + bytes(fields)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateTaskPayload {
    operation_id: String,
    #[serde(flatten)]
    fields: ProjectTaskFields,
}

pub(super) async fn create_task(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(mut payload): Json<CreateTaskPayload>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Answered("card", "taskId");
    bot_work_log::run(&log_state, &caller, authorization, &room, "card_created", target, async move {
        crate::channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        estimate_guard(&auth, &payload.fields)?;
        validate(&mut payload.fields)?;
        validate_assignee(&state, &channel_id, &payload.fields).await?;
        let operation_id = uuid::Uuid::parse_str(&payload.operation_id)
            .map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
        let task_id = format!("task_{}", operation_id.simple());
        admit_write(&state, &auth, &channel_id).await?;
        admit_card(&state, &auth, None, &payload.fields).await?;
        let task = state
            .wdb
            .create_project_task(&channel_id, &task_id, payload.fields, auth.user_id as u64)
            .await
            .map_err(write_error)?;
        Ok(Json(card_json(&state, task, auth.is_bot)?))
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateTaskPayload {
    expected_revision: u64,
    #[serde(flatten)]
    fields: ProjectTaskFields,
}

pub(super) async fn update_task(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, task_id)): Path<(String, String)>,
    Json(mut payload): Json<UpdateTaskPayload>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("card", task_id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, "card_edited", target, async move {
        crate::channel_access::require_participation(&state, auth.user_id, &channel_id).await?;
        require_project(&state, &channel_id).await?;
        estimate_guard(&auth, &payload.fields)?;
        validate(&mut payload.fields)?;
        validate_assignee(&state, &channel_id, &payload.fields).await?;
        if auth.is_bot {
            require_card_left_to_people(&state, &channel_id, &task_id, payload.expected_revision, &payload.fields, auth.user_id as u64)?;
        }
        admit_write(&state, &auth, &channel_id).await?;
        let before = state.wdb.get_project_task(&channel_id, &task_id)?;
        // Another revision is refused below, and nothing is written.
        if before.as_ref().is_some_and(|card| card.revision == payload.expected_revision) {
            admit_card(&state, &auth, before.as_ref(), &payload.fields).await?;
        }
        let task = state
            .wdb
            .update_project_task(
                &channel_id,
                &task_id,
                payload.expected_revision,
                payload.fields,
                auth.user_id as u64,
            )
            .await
            .map_err(write_error)?;
        Ok(Json(card_json(&state, task, auth.is_bot)?))
    }).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ClaimTask {
    expected_revision: u64,
}
pub(super) async fn claim_task(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel, id)): Path<(String, String)>,
    Json(p): Json<ClaimTask>,
) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel.clone());
    let target = Target::Known("card", id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, "card_claimed", target, async move {
        crate::channel_access::require_participation(&state, auth.user_id, &channel).await?;
        require_project(&state, &channel).await?;
        admit_write(&state, &auth, &channel).await?;
        let task = claim_task_internal(&state, &auth, &channel, &id, p.expected_revision).await?;
        Ok(Json(card_json(&state, task, auth.is_bot)?))
    }).await
}
pub(crate) async fn claim_task_internal(
    state: &AppState,
    auth: &AuthUser,
    channel: &str,
    id: &str,
    expected: u64,
) -> Result<ProjectTaskRecord> {
    let task = state
        .wdb
        .get_project_task(channel, id)?
        .ok_or_else(|| AppError::NotFound("Card not found".into()))?;
    if task.revision != expected {
        return Err(AppError::Conflict(
            "Card changed; reload before claiming".into(),
        ));
    }
    if task
        .assignee_user_id
        .is_some_and(|id| id != auth.user_id as u64)
    {
        return Err(AppError::Conflict(
            "This task is already assigned. Use the assignee selector to explicitly reassign it"
                .into(),
        ));
    }
    if !matches!(task.status.as_str(), "todo" | "ideas" | "in_progress") {
        return Err(AppError::BadRequest(
            "Only unfinished cards can be claimed".into(),
        ));
    }
    if task.assignee_user_id == Some(auth.user_id as u64) && task.status == "in_progress" {
        return Ok(task);
    }
    if auth.is_bot {
        require_unblocked_for_bot(state, &task)?;
    }
    let fields = ProjectTaskFields {
        title: task.title.clone(),
        description: None,
        status: "in_progress".into(),
        priority: task.priority.clone(),
        due_date_millis: task.due_date_millis,
        assignee_user_id: Some(auth.user_id as u64),
        notes: None,
        checklist: None,
        related_task_ids: None,
        human_estimate_minutes: EstimateChange::Keep,
        blocked_reason: FieldChange::Keep,
        decision: FieldChange::Keep,
        waits_on_task_ids: None,
    };
    admit_card(state, auth, Some(&task), &fields).await?;
    state
        .wdb
        .update_project_task(channel, id, expected, fields, auth.user_id as u64)
        .await
        .map_err(write_error)
}
