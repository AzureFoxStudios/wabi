//! Meetings of a room. Whoever may write there asks and answers; whoever asked, and
//! whoever may delete their messages there, moves and cancels. People only: an AI
//! account gets its own way in later, with a person's press at the end.
use std::{collections::HashMap, sync::Arc};

use axum::{
    extract::{Path, Query, State},
    routing::{delete, get, post, put},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::{
    domain::{Channel, ChannelKind},
    engine::wabi_store::WabiStore,
    projections::meetings::{Coming, Meeting, MeetingAnswer, MeetingRecord, MeetingState, DAY_MILLIS as DAY},
};

use super::{
    meeting_hours,
    project_decisions::{linked, text},
};
use crate::{
    adapter::meetings::{MeetingFields, MeetingWriteError},
    auth_extractor::AuthUser,
    channel_access,
    error::{AppError, Result},
    meeting_knocks::tell_what_changed,
    state::AppState,
    writing_limits,
};

/// Of those that are over, this many at most in one answer.
const MOST_PAST: usize = 200;
const MOST_ASKED: usize = 50;
const HOUR: u64 = 60 * 60_000;

pub fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", get(list_meetings_everywhere))
        .route("/{channel_id}", get(list_meetings).post(create_meeting))
        .route("/{channel_id}/people", get(list_people_to_ask))
        .route("/{channel_id}/questions", post(meeting_hours::ask_for_hours))
        .route("/{channel_id}/questions/{meeting_id}", delete(meeting_hours::throw_away_question))
        .route("/{channel_id}/questions/{meeting_id}/hours", post(meeting_hours::give_hours))
        .route("/{channel_id}/questions/{meeting_id}/take", post(meeting_hours::take_hour))
        .route("/{channel_id}/{meeting_id}", put(change_meeting).delete(throw_away_meeting))
        .route("/{channel_id}/{meeting_id}/answer", post(answer_meeting))
        .route("/{channel_id}/{meeting_id}/cancel", post(cancel_meeting))
        .route("/{channel_id}/{meeting_id}/keep", post(keep_meeting))
}

pub(super) fn write_error(error: MeetingWriteError) -> AppError {
    match error {
        MeetingWriteError::Storage(error) => AppError::Wdb(error),
        MeetingWriteError::NotFound => AppError::NotFound("Meeting not found in this room".into()),
        MeetingWriteError::Changed(why) => AppError::Conflict(why.into()),
        MeetingWriteError::Invalid(why) => AppError::BadRequest(why.into()),
        MeetingWriteError::TooMany(why) => AppError::TooManyRequests(why.into()),
    }
}

pub(super) fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub(super) fn for_people(auth: &AuthUser) -> Result<()> {
    if auth.is_bot {
        return Err(AppError::Forbidden("Meetings are for people here; an AI account cannot use them yet".into()));
    }
    Ok(())
}

/// The server cannot read a private chat, and a meeting is readable text.
pub(super) fn has_meetings(room: &Channel) -> Result<()> {
    if channel_access::is_conversation(room.channel_kind) || room.channel_kind == ChannelKind::Category {
        return Err(AppError::BadRequest("There are no meetings here; make it in a room".into()));
    }
    Ok(())
}

/// Whoever made it, or staff of a higher rank. The switch that lets admins act on other admins doesn't reach this.
pub(super) async fn may_change(state: &AppState, user_id: i64, made_by: u64) -> bool {
    let made_by = made_by as i64;
    made_by == user_id
        || (state.is_admin(user_id).await || state.has_role(user_id, "Moderator").await)
            && state.outranks(user_id, made_by).await
}

/// A room of this account's list, also one they have never been in: a press lets them in.
pub(super) async fn listed(state: &AppState, auth: &AuthUser, channel_id: &str) -> Result<Option<Channel>> {
    let Some(blacklist) = state.get_blacklist().await else {
        return Err(AppError::Internal("the list of bans is not there yet".into()));
    };
    let Some(room) = state.wdb.get_channel(channel_id).await.map_err(|e| AppError::Internal(format!("wdb get_channel: {e}")))? else {
        return Ok(None);
    };
    Ok(channel_access::shown_in_room_list(state, &blacklist, auth.user_id, &room).await?.then_some(room))
}

/// Who marked this hour and has not answered since, for whoever could see that when it was
/// still being looked for. Without those who left the room since, were banned or are gone.
async fn could(state: &AppState, row: &Meeting, user_id: i64) -> Vec<u64> {
    let me = user_id as u64;
    if !row.asked_user_ids.is_empty() && row.created_by_user_id != me && !row.asked_user_ids.contains(&me) {
        return Vec::new();
    }
    let mut could = Vec::new();
    for id in row.could_user_ids.iter().copied().filter(|id| row.answers.iter().all(|answer| answer.user_id != *id)) {
        if channel_access::require_access(state, id as i64, &row.channel_id).await.is_ok() {
            could.push(id);
        }
    }
    could
}

/// As one reader sees them: with what they may do, and without a voice room that is
/// closed to them, or of which that can't be told.
async fn shown(state: &AppState, auth: &AuthUser, rows: Vec<Meeting>) -> Vec<Value> {
    let (mut may, mut open) = (HashMap::new(), HashMap::new());
    let mut shown = Vec::with_capacity(rows.len());
    for mut row in rows {
        if let Some(voice) = row.record.voice_channel_id.take() {
            if !open.contains_key(&voice) {
                open.insert(voice.clone(), matches!(listed(state, auth, &voice).await, Ok(Some(_))));
            }
            row.record.voice_channel_id = open[&voice].then_some(voice);
        }
        if !may.contains_key(&row.created_by_user_id) {
            may.insert(row.created_by_user_id, may_change(state, auth.user_id, row.created_by_user_id).await);
        }
        row.record.could_user_ids = could(state, &row, auth.user_id).await;
        let mut value = json!(row);
        value["mayChange"] = json!(may[&row.created_by_user_id]);
        shown.push(value);
    }
    shown
}

async fn name_for_guest(state: &AppState, auth: &AuthUser, rows: &[Meeting], questions: &[Value]) {
    if auth.is_guest {
        let mut people = meeting_hours::people_in(questions);
        for row in rows {
            people.push(row.created_by_user_id as i64);
            people.extend(row.asked_user_ids.iter().map(|id| *id as i64));
            people.extend(row.answers.iter().map(|one| one.user_id as i64));
            people.extend(could(state, row, auth.user_id).await.into_iter().map(|id| id as i64));
        }
        crate::socketio::name_authors_for_guest(state, auth.user_id, people.into_iter()).await;
    }
}

pub(super) async fn one(state: &AppState, auth: &AuthUser, row: Meeting) -> Json<Value> {
    Json(shown(state, auth, vec![row]).await.remove(0))
}

#[derive(Deserialize)]
struct ListQuery {
    /// Also those that were over more than a day ago.
    #[serde(default)]
    past: bool,
}

/// What lies ahead in one room, or was over in the last day.
async fn list_meetings(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Query(query): Query<ListQuery>) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    for_people(&auth)?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    has_meetings(&room)?;
    let now = now_millis();
    let (past, mut rows): (Vec<_>, Vec<_>) = state.wdb.list_meetings(&channel_id)?.into_iter().partition(|row| !row.is_of_now(now));
    if query.past {
        let skip = past.len().saturating_sub(MOST_PAST);
        rows.extend(past.into_iter().skip(skip));
    }
    let rows = rows.into_iter().map(|row| state.wdb.with_answers(row)).collect::<wabidb::error::Result<Vec<Meeting>>>()?;
    let questions = state.wdb.open_questions(now)?.iter().filter(|row| row.channel_id == channel_id && row.is_open(now)).cloned().collect();
    let questions = meeting_hours::shown(&state, &auth, questions).await?;
    name_for_guest(&state, &auth, &rows, &questions).await;
    Ok(Json(json!({ "meetings": shown(&state, &auth, rows).await, "questions": questions, "nowMillis": now })))
}

/// The same for every room that is open to the caller, in one answer, so that opening a
/// room asks for nothing.
async fn list_meetings_everywhere(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    for_people(&auth)?;
    let now = now_millis();
    let mut open: HashMap<String, bool> = HashMap::new();
    let mut rows = vec![];
    for row in state.wdb.meetings_now(now)?.iter().filter(|row| row.is_of_now(now)) {
        if !open.contains_key(&row.channel_id) {
            open.insert(row.channel_id.clone(), channel_access::require_access(&state, auth.user_id, &row.channel_id).await.is_ok());
        }
        if open[&row.channel_id] {
            rows.push(state.wdb.with_answers(row.clone())?);
        }
    }
    let mut questions = vec![];
    for row in state.wdb.open_questions(now)?.iter().filter(|row| row.is_open(now)) {
        if !open.contains_key(&row.channel_id) {
            open.insert(row.channel_id.clone(), channel_access::require_access(&state, auth.user_id, &row.channel_id).await.is_ok());
        }
        if open[&row.channel_id] {
            questions.push(row.clone());
        }
    }
    let questions = meeting_hours::shown(&state, &auth, questions).await?;
    name_for_guest(&state, &auth, &rows, &questions).await;
    Ok(Json(json!({ "meetings": shown(&state, &auth, rows).await, "questions": questions, "nowMillis": now })))
}

/// Whoever is in the room and can be asked by name: no AI, no guest, not the caller.
async fn list_people_to_ask(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>) -> Result<Json<Value>> {
    let _membership = state.membership_gate.read().await;
    let _authorization = auth.admit_current(&state).await?;
    for_people(&auth)?;
    let room = channel_access::require_access(&state, auth.user_id, &channel_id).await?;
    has_meetings(&room)?;
    let mut people = vec![];
    for member in state.wdb.list_channel_members(&channel_id).await? {
        if member.user_id as i64 == auth.user_id || !can_be_asked(&state, member.user_id, &channel_id).await? {
            continue;
        }
        if let Some(user) = state.wdb.get_user(member.user_id).await? {
            people.push(json!({ "id": user.user_id, "name": user.username }));
        }
    }
    people.sort_by_key(|one| one["name"].as_str().unwrap_or_default().to_lowercase());
    Ok(Json(json!({ "people": people })))
}

/// A guest has nothing that a push could reach, and is gone when they close the page.
/// Somebody can still be on the list of a room that their roles no longer open.
async fn can_be_asked(state: &AppState, id: u64, channel_id: &str) -> Result<bool> {
    let there = state.wdb.get_user(id).await?.is_some_and(|user| user.is_active && !crate::guest_departure::is_guest_row(&user));
    Ok(there
        && !state.is_bot_user(id).await
        && channel_access::is_member(state, id as i64, channel_id).await?
        && channel_access::require_access(state, id as i64, channel_id).await.is_ok())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MeetingBody {
    #[serde(default)]
    pub(super) operation_id: String,
    #[serde(default)]
    pub(super) expected_revision: u64,
    pub(super) title: String,
    #[serde(default)]
    pub(super) note: String,
    pub(super) starts_at_millis: i64,
    pub(super) length_minutes: u32,
    #[serde(default)]
    pub(super) voice_channel_id: Option<String>,
    #[serde(default)]
    pub(super) asked_user_ids: Vec<u64>,
    /// "7d" or "forever", counted from its end. Left out: as it was, or as the room does it.
    #[serde(default)]
    pub(super) keep_for: Option<String>,
}

/// On the ladder that rooms have, from an hour to a year, in whole hours.
fn keep_millis(label: &str) -> Result<Option<i64>> {
    if label == "forever" {
        return Ok(None);
    }
    super::retention_policy::timed_ms(label)
        .filter(|millis| (HOUR..=365 * DAY as u64).contains(millis) && millis % HOUR == 0)
        .map(|millis| Some(millis as i64))
        .ok_or_else(|| AppError::BadRequest("Kept for an hour up to a year, or forever".into()))
}

/// `before` is the meeting as it is stored: what stays as it was needs no second look,
/// or nobody could rename a meeting that has begun or that asked somebody who left.
pub(super) async fn fields(state: &AppState, auth: &AuthUser, channel_id: &str, body: MeetingBody, before: Option<&MeetingRecord>) -> Result<MeetingFields> {
    let now = now_millis();
    let title = linked(&text(&body.title, "What it is for", 120, true)?);
    let note = linked(&text(&body.note, "The note", 2000, false)?);
    if !(5..=24 * 60).contains(&body.length_minutes) {
        return Err(AppError::BadRequest("A meeting takes between 5 minutes and a day".into()));
    }
    if before.is_none_or(|before| before.starts_at_millis != body.starts_at_millis) {
        // "Now" may take a moment to arrive.
        if body.starts_at_millis < now - 5 * 60_000 {
            return Err(AppError::BadRequest("That time has passed".into()));
        }
        if body.starts_at_millis > now + 2 * 366 * DAY {
            return Err(AppError::BadRequest("At most two years ahead".into()));
        }
    }
    // Over as soon as it is made: nobody could come, and it would be a way around cancelling.
    let end = |start: i64, minutes: u32| start.saturating_add(i64::from(minutes) * 60_000);
    if before.is_none_or(|before| (before.starts_at_millis, before.length_minutes) != (body.starts_at_millis, body.length_minutes)) && end(body.starts_at_millis, body.length_minutes) <= now {
        return Err(AppError::BadRequest("It would be over already".into()));
    }
    let mut voice = body.voice_channel_id.filter(|id| !id.is_empty());
    // Whoever may not see the voice room was not shown it, and cannot mean to take it away.
    if let (None, Some(kept)) = (&voice, before.and_then(|before| before.voice_channel_id.as_ref())) {
        if listed(state, auth, kept).await?.is_none() {
            voice = Some(kept.clone());
        }
    }
    if let Some(voice) = voice.as_ref().filter(|voice| before.is_none_or(|before| before.voice_channel_id.as_ref() != Some(*voice))) {
        if listed(state, auth, voice).await?.is_none_or(|room| room.channel_kind != ChannelKind::Voice) {
            return Err(AppError::BadRequest("Pick a voice room for it".into()));
        }
    }
    // Whoever made it comes anyway. A moderator who changes it may well be one of those asked.
    let maker = before.map_or(auth.user_id as u64, |before| before.created_by_user_id);
    let mut asked: Vec<u64> = vec![];
    for id in body.asked_user_ids {
        if id == maker || asked.contains(&id) {
            continue;
        }
        if before.is_none_or(|before| !before.asked_user_ids.contains(&id)) && !can_be_asked(state, id, channel_id).await? {
            return Err(AppError::BadRequest("You can only ask people who are in this room".into()));
        }
        asked.push(id);
        if asked.len() > MOST_ASKED {
            return Err(AppError::BadRequest("At most 50 people by name; leave it empty to ask the whole room".into()));
        }
    }
    let keep_millis = match (&body.keep_for, before) {
        (Some(label), _) => keep_millis(label)?,
        (None, Some(before)) => before.keep_millis,
        // To the millisecond: who set a room to forget after a day promised that to the people in it.
        (None, None) => super::retention_policy::timed_ms(state.wdb.keep_times(channel_id)?.label()).map(|room| room as i64),
    };
    Ok(MeetingFields { title, note, starts_at_millis: body.starts_at_millis, length_minutes: body.length_minutes, voice_channel_id: voice, asked_user_ids: asked, keep_millis })
}

/// A meeting that is made or changed is stored whole. Cancelling and
/// throwing away are never refused for it.
pub(super) async fn admit(state: &AppState, auth: &AuthUser, fields: &MeetingFields) -> Result<()> {
    writing_limits::admit_bytes(state, auth.user_id, fields.title.len() + fields.note.len() + fields.asked_user_ids.len() * 8).await
}

async fn create_meeting(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(body): Json<MeetingBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            for_people(&auth)?;
            let room = channel_access::require_contribution(&work, auth.user_id, auth.is_bot, &channel_id).await?;
            has_meetings(&room)?;
            // It pushes to others, and a guest is gone when they close the page.
            if auth.is_guest {
                return Err(AppError::Forbidden("A guest can answer a meeting, but not make one".into()));
            }
            let operation = uuid::Uuid::parse_str(&body.operation_id).map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
            let id = format!("meeting_{}", operation.simple());
            // Sent again after a lost answer: what was right then may not be any more.
            if let Some(stored) = work.wdb.get_meeting(&channel_id, &id)?.filter(|row| row.created_by_user_id == auth.user_id as u64) {
                return Ok(one(&work, &auth, stored).await);
            }
            // Nothing stays in such a room, and nobody who comes later would find it.
            if work.wdb.room_is_live(&channel_id)? {
                return Err(AppError::BadRequest("This room keeps nothing, so it has no meetings".into()));
            }
            let new = fields(&work, &auth, &channel_id, body, None).await?;
            admit(&work, &auth, &new).await?;
            let (saved, is_new) = work.wdb.create_meeting(&channel_id, &id, new, auth.user_id as u64).await.map_err(write_error)?;
            if is_new {
                tell_what_changed(&work, None, &saved, auth.user_id);
            }
            Ok(one(&work, &auth, saved).await)
        })
        .await
}

async fn to_change(state: &AppState, auth: &AuthUser, channel_id: &str, meeting_id: &str) -> Result<Meeting> {
    for_people(auth)?;
    channel_access::require_contribution(state, auth.user_id, auth.is_bot, channel_id).await?;
    let before = state.wdb.get_meeting(channel_id, meeting_id)?.ok_or_else(|| write_error(MeetingWriteError::NotFound))?;
    if !may_change(state, auth.user_id, before.created_by_user_id).await {
        return Err(AppError::Forbidden("Only whoever made this meeting can change it, or a moderator".into()));
    }
    Ok(before)
}

async fn change_meeting(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>, Json(body): Json<MeetingBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            let stored = to_change(&work, &auth, &channel_id, &meeting_id).await?;
            let expected = body.expected_revision;
            let new = fields(&work, &auth, &channel_id, body, Some(&stored.record)).await?;
            admit(&work, &auth, &new).await?;
            let (before, saved) = work.wdb.change_meeting(&channel_id, &meeting_id, expected, new, auth.user_id as u64).await.map_err(write_error)?;
            tell_what_changed(&work, Some(&before), &saved, auth.user_id);
            Ok(one(&work, &auth, saved).await)
        })
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelBody {
    expected_revision: u64,
}

async fn cancel_meeting(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>, Json(body): Json<CancelBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            let stored = to_change(&work, &auth, &channel_id, &meeting_id).await?;
            if stored.state == MeetingState::Cancelled {
                return Ok(one(&work, &auth, stored).await);
            }
            let saved = work.wdb.cancel_meeting(&channel_id, &meeting_id, body.expected_revision, auth.user_id as u64).await.map_err(write_error)?;
            tell_what_changed(&work, Some(&stored), &saved, auth.user_id);
            Ok(one(&work, &auth, saved).await)
        })
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeepBody {
    keep_for: String,
}

async fn keep_meeting(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>, Json(body): Json<KeepBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            let stored = to_change(&work, &auth, &channel_id, &meeting_id).await?;
            let keep = keep_millis(&body.keep_for)?;
            writing_limits::admit_bytes(&work, auth.user_id, stored.title.len() + stored.note.len()).await?;
            let saved = work.wdb.keep_meeting(&channel_id, &meeting_id, keep, auth.user_id as u64).await.map_err(write_error)?;
            Ok(one(&work, &auth, saved).await)
        })
        .await
}

/// One that is over. What it said and who came has left the server's files when this answers.
async fn throw_away_meeting(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            to_change(&work, &auth, &channel_id, &meeting_id).await?;
            work.wdb.throw_away_meeting(&channel_id, &meeting_id, auth.user_id as u64).await.map_err(write_error)?;
            Ok(Json(json!({ "gone": true })))
        })
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerBody {
    coming: Coming,
    #[serde(default)]
    late_minutes: u32,
    /// `moves` of the meeting the person had before their eyes. Not its start: it can be
    /// moved there and back while an answer waits for a signal.
    for_move: u32,
    /// How long ago they pressed it; an answer given without a signal is sent later. Not
    /// the time of day: the clock of a device can be wrong by minutes.
    #[serde(default)]
    pressed_ago_millis: i64,
}

/// Also in an announcement room: like a reaction, it adds no words of one's own.
async fn answer_meeting(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>, Json(body): Json<AnswerBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            for_people(&auth)?;
            channel_access::require_participation(&work, auth.user_id, &channel_id).await?;
            let answer = MeetingAnswer {
                user_id: auth.user_id as u64,
                coming: body.coming,
                late_minutes: if body.coming == Coming::No { 0 } else { body.late_minutes.min(120) },
                for_move: body.for_move,
                at_millis: now_millis().saturating_sub(body.pressed_ago_millis.max(0)),
                first_at_millis: 0,
            };
            writing_limits::admit_bytes(&work, auth.user_id, 0).await?;
            let saved = work.wdb.answer_meeting(&channel_id, &meeting_id, answer).await.map_err(write_error)?;
            Ok(one(&work, &auth, saved).await)
        })
        .await
}
