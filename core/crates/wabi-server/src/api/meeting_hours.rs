//! "When can you?": somebody asks for an hour together, everybody marks when they can, and
//! whoever asked takes one of the hours. Who was not asked learns nobody's hours, and when
//! names are off nobody learns them, whoever asked neither.
use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use wabidb::projections::{
    meeting_hours::{PersonHours, QuestionRecord, HALF_MILLIS, MOST_HALVES},
    meetings::DAY_MILLIS,
};

use super::meetings::{admit, fields, for_people, has_meetings, listed, may_change, now_millis, one, write_error, MeetingBody};
use crate::{
    adapter::{meeting_hours::QuestionFields, meetings::MeetingWriteError, MeetingFields},
    auth_extractor::AuthUser,
    channel_access,
    error::{AppError, Result},
    meeting_knocks::{tell_about_question, tell_of_taken_hour, QuestionNews},
    state::AppState,
    writing_limits,
};

/// Of more people than these only the number is told: nobody reads that many names, and it
/// would be much to send on a weak line.
const MOST_NAMED: usize = 50;
/// The last day that can be asked about: two weeks, beginning within the next week.
const FURTHEST: i64 = 22 * DAY_MILLIS;

fn bits(free: &str) -> Vec<u8> {
    STANDARD.decode(free).unwrap_or_default()
}

fn can(bits: &[u8], half: usize) -> bool {
    bits.get(half / 8).is_some_and(|byte| byte & (1 << (half % 8)) != 0)
}

fn halves_for(length_minutes: u32) -> usize {
    length_minutes.div_ceil(30).max(1) as usize
}

fn can_begin(bits: &[u8], half: usize, needed: usize) -> bool {
    (half..half + needed).all(|half| can(bits, half))
}

/// How many could begin at each half hour: free for the whole length.
fn beginners(question: &QuestionRecord, people: &[PersonHours]) -> Vec<usize> {
    let needed = halves_for(question.length_minutes);
    let people: Vec<Vec<u8>> = people.iter().map(|person| bits(&person.free)).collect();
    (0..question.halves as usize).map(|half| people.iter().filter(|bits| can_begin(bits, half, needed)).count()).collect()
}

fn was_asked(question: &QuestionRecord, user_id: i64) -> bool {
    let user_id = user_id as u64;
    question.asked_user_ids.is_empty() || question.created_by_user_id == user_id || question.asked_user_ids.contains(&user_id)
}

/// Who was asked by name and has not answered yet. Who left the room or was banned does not
/// come, and nobody waits for them. `None`: the whole room was asked.
async fn waited_for(state: &AppState, question: &QuestionRecord, people: &[PersonHours]) -> Option<Vec<u64>> {
    if question.asked_user_ids.is_empty() {
        return None;
    }
    let mut waited = vec![];
    for id in question.asked_user_ids.iter().filter(|id| people.iter().all(|person| person.user_id != **id)) {
        if channel_access::require_access(state, *id as i64, &question.channel_id).await.is_ok() {
            waited.push(*id);
        }
    }
    Some(waited)
}

/// The hours of somebody who left the room or was banned do not count.
async fn there(state: &AppState, channel_id: &str, people: Vec<PersonHours>) -> Vec<PersonHours> {
    let mut there = Vec::with_capacity(people.len());
    for person in people {
        if channel_access::require_access(state, person.user_id as i64, channel_id).await.is_ok() {
            there.push(person);
        }
    }
    there
}

fn names_show(question: &QuestionRecord, people: &[PersonHours]) -> bool {
    question.shows_names && people.len() <= MOST_NAMED
}

/// As one reader sees them.
pub(super) async fn shown(state: &AppState, auth: &AuthUser, rows: Vec<QuestionRecord>) -> Result<Vec<Value>> {
    let mut shown = Vec::with_capacity(rows.len());
    for mut row in rows {
        if let Some(voice) = row.voice_channel_id.take() {
            row.voice_channel_id = matches!(listed(state, auth, &voice).await, Ok(Some(_))).then_some(voice);
        }
        let mut value = json!({
            "meetingId": row.meeting_id, "channelId": row.channel_id, "title": row.title, "note": row.note, "askedUserIds": row.asked_user_ids,
            "lengthMinutes": row.length_minutes, "voiceChannelId": row.voice_channel_id, "keepMillis": row.keep_millis, "showsNames": row.shows_names,
            "firstMillis": row.first_millis, "halves": row.halves, "createdByUserId": row.created_by_user_id, "createdAtMicros": row.created_at_micros,
            "mayTake": row.created_by_user_id == auth.user_id as u64,
            "mayThrowAway": may_change(state, auth.user_id, row.created_by_user_id).await,
            "mayAnswer": was_asked(&row, auth.user_id)
        });
        if was_asked(&row, auth.user_id) {
            let people = state.wdb.hours_of(&row)?;
            let waited = waited_for(state, &row, &people).await;
            value["missing"] = json!(waited.as_ref().map(Vec::len));
            value["mine"] = json!(people.iter().find(|person| person.user_id == auth.user_id as u64).map(|person| &person.free));
            let people = there(state, &row.channel_id, people).await;
            value["answered"] = json!(people.len());
            if names_show(&row, &people) {
                value["waitsFor"] = json!(waited);
                value["hours"] = json!(people.iter().map(|person| json!({ "userId": person.user_id, "free": person.free, "utcOffsetMinutes": person.utc_offset_minutes })).collect::<Vec<_>>());
            } else {
                value["counts"] = json!(beginners(&row, &people));
            }
        }
        shown.push(value);
    }
    Ok(shown)
}

/// Everybody a reader's page names: for a guest, who knows only some people.
pub(super) fn people_in(shown: &[Value]) -> Vec<i64> {
    let ids = |value: &Value| value.as_array().into_iter().flatten().filter_map(Value::as_i64).collect::<Vec<_>>();
    shown
        .iter()
        .flat_map(|one| {
            let hours = one["hours"].as_array().into_iter().flatten().filter_map(|person| person["userId"].as_i64()).collect::<Vec<_>>();
            [ids(&one["askedUserIds"]), hours, one["createdByUserId"].as_i64().into_iter().collect()].concat()
        })
        .collect()
}

async fn one_question(state: &AppState, auth: &AuthUser, row: QuestionRecord) -> Result<Json<Value>> {
    Ok(Json(shown(state, auth, vec![row]).await?.remove(0)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AskBody {
    operation_id: String,
    title: String,
    #[serde(default)]
    note: String,
    length_minutes: u32,
    #[serde(default)]
    voice_channel_id: Option<String>,
    #[serde(default)]
    asked_user_ids: Vec<u64>,
    #[serde(default)]
    keep_for: Option<String>,
    shows_names: bool,
    first_millis: i64,
    halves: u32,
}

pub(super) async fn ask_for_hours(State(state): State<Arc<AppState>>, auth: AuthUser, Path(channel_id): Path<String>, Json(body): Json<AskBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            for_people(&auth)?;
            let room = channel_access::require_contribution(&work, auth.user_id, auth.is_bot, &channel_id).await?;
            has_meetings(&room)?;
            if auth.is_guest {
                return Err(AppError::Forbidden("A guest can answer a meeting, but not make one".into()));
            }
            let operation = uuid::Uuid::parse_str(&body.operation_id).map_err(|_| AppError::BadRequest("operationId must be a UUID".into()))?;
            let id = format!("meeting_{}", operation.simple());
            if let Some(stored) = work.wdb.get_question(&channel_id, &id)?.filter(|row| row.created_by_user_id == auth.user_id as u64) {
                return one_question(&work, &auth, stored).await;
            }
            // The same press once more, and an hour was taken already.
            if work.wdb.get_meeting(&channel_id, &id)?.is_some() {
                return Err(write_error(MeetingWriteError::NotFound));
            }
            if work.wdb.room_is_live(&channel_id)? {
                return Err(AppError::BadRequest("This room keeps nothing, so it has no meetings".into()));
            }
            let (first, halves) = (body.first_millis, body.halves);
            if !(1..=MOST_HALVES).contains(&halves) || halves_for(body.length_minutes) > halves as usize {
                return Err(AppError::BadRequest("Ask about at most two weeks, and longer than the meeting takes".into()));
            }
            // Every clock in the world is a multiple of a quarter of an hour away from the others.
            if first % (HALF_MILLIS / 2) != 0 {
                return Err(AppError::BadRequest("The first hour begins on a quarter of an hour".into()));
            }
            let ends = first.saturating_add(i64::from(halves) * HALF_MILLIS);
            if first < now_millis() - 2 * DAY_MILLIS || ends > now_millis() + FURTHEST {
                return Err(AppError::BadRequest("Ask about the next days".into()));
            }
            // What holds for a meeting holds for what becomes one, looked at for its last possible start.
            let last = MeetingBody {
                operation_id: String::new(),
                expected_revision: 0,
                title: body.title,
                note: body.note,
                starts_at_millis: ends.saturating_sub(i64::from(body.length_minutes) * 60_000),
                length_minutes: body.length_minutes,
                voice_channel_id: body.voice_channel_id,
                asked_user_ids: body.asked_user_ids,
                keep_for: body.keep_for,
            };
            let meeting = fields(&work, &auth, &channel_id, last, None).await?;
            admit(&work, &auth, &meeting).await?;
            let MeetingFields { title, note, length_minutes, voice_channel_id, asked_user_ids, keep_millis, .. } = meeting;
            let new = QuestionFields { title, note, asked_user_ids, length_minutes, voice_channel_id, keep_millis, shows_names: body.shows_names, first_millis: first, halves };
            let (saved, is_new) = work.wdb.ask_for_hours(&channel_id, &id, new, auth.user_id as u64).await.map_err(write_error)?;
            if is_new {
                tell_about_question(&work, QuestionNews::WhenCanYou, &saved, saved.asked_user_ids.clone(), auth.user_id);
            }
            one_question(&work, &auth, saved).await
        })
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HoursBody {
    /// One bit for each half hour, as base64, the first one lowest. None set: none of them works.
    free: String,
    utc_offset_minutes: i32,
    #[serde(default)]
    pressed_ago_millis: i64,
}

fn open_question(state: &AppState, channel_id: &str, meeting_id: &str) -> Result<QuestionRecord> {
    state.wdb.get_question(channel_id, meeting_id)?.ok_or_else(|| write_error(MeetingWriteError::NotFound))
}

/// Also in an announcement room, like an answer to a meeting.
pub(super) async fn give_hours(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>, Json(body): Json<HoursBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            for_people(&auth)?;
            channel_access::require_participation(&work, auth.user_id, &channel_id).await?;
            let question = open_question(&work, &channel_id, &meeting_id)?;
            if !was_asked(&question, auth.user_id) {
                return Err(AppError::Forbidden("You were not asked".into()));
            }
            let bytes = STANDARD.decode(&body.free).map_err(|_| AppError::BadRequest("The hours cannot be read".into()))?;
            let halves = question.halves as usize;
            if bytes.len() != halves.div_ceil(8) || (halves..bytes.len() * 8).any(|half| can(&bytes, half)) {
                return Err(AppError::BadRequest("These are the hours of another question".into()));
            }
            if !(-14 * 60..=14 * 60).contains(&body.utc_offset_minutes) {
                return Err(AppError::BadRequest("No clock is that far from the others".into()));
            }
            writing_limits::admit_bytes(&work, auth.user_id, body.free.len()).await?;
            let me = auth.user_id as u64;
            let is_first = work.wdb.hours_of(&question)?.iter().all(|person| person.user_id != me);
            let hours = PersonHours { user_id: me, free: body.free, utc_offset_minutes: body.utc_offset_minutes, at_millis: now_millis().saturating_sub(body.pressed_ago_millis.max(0)) };
            let saved = work.wdb.give_hours(&channel_id, &meeting_id, hours).await.map_err(write_error)?;
            // Whoever asked need not look every hour whether the last one has answered.
            if is_first && saved.asked_user_ids.contains(&me) && waited_for(&work, &saved, &work.wdb.hours_of(&saved)?).await.is_some_and(|waited| waited.is_empty()) {
                tell_about_question(&work, QuestionNews::AllAnswered, &saved, vec![saved.created_by_user_id], auth.user_id);
            }
            one_question(&work, &auth, saved).await
        })
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TakeBody {
    starts_at_millis: i64,
}

/// A person presses this button, and only the one who asked.
pub(super) async fn take_hour(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>, Json(body): Json<TakeBody>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            for_people(&auth)?;
            channel_access::require_contribution(&work, auth.user_id, auth.is_bot, &channel_id).await?;
            let me = auth.user_id as u64;
            // Pressed once more after a lost answer.
            if let Some(meeting) = work.wdb.get_meeting(&channel_id, &meeting_id)?.filter(|row| row.created_by_user_id == me) {
                return Ok(one(&work, &auth, meeting).await);
            }
            let question = open_question(&work, &channel_id, &meeting_id)?;
            if question.created_by_user_id != me {
                return Err(AppError::Forbidden("Whoever asked picks the hour".into()));
            }
            writing_limits::admit_bytes(&work, auth.user_id, question.title.len() + question.note.len()).await?;
            // Read before they are erased. Somebody who answers in this moment hears of it in the room.
            let half = ((body.starts_at_millis - question.first_millis).max(0) / HALF_MILLIS) as usize;
            let people = there(&work, &channel_id, work.wdb.hours_of(&question)?).await;
            let named = names_show(&question, &people);
            let mut could: Vec<PersonHours> = people.into_iter().filter(|person| can_begin(&bits(&person.free), half, halves_for(question.length_minutes))).collect();
            let mut hear: Vec<u64> = question.asked_user_ids.iter().copied().chain(could.iter().map(|person| person.user_id)).filter(|id| *id != me).collect();
            hear.sort_unstable();
            hear.dedup();
            // Nobody learns from the meeting what the question kept to itself.
            could.retain(|person| named && person.user_id != me);
            let (meeting, is_new) = work.wdb.take_hour(&channel_id, &meeting_id, body.starts_at_millis, could, me).await.map_err(write_error)?;
            if is_new {
                tell_of_taken_hour(&work, &meeting, hear, auth.user_id);
            }
            Ok(one(&work, &auth, meeting).await)
        })
        .await
}

/// The question and everybody's hours are out of the server's files when this answers.
pub(super) async fn throw_away_question(State(state): State<Arc<AppState>>, auth: AuthUser, Path((channel_id, meeting_id)): Path<(String, String)>) -> Result<Json<Value>> {
    let authorization = channel_access::admit_mutation(&state, &auth).await?;
    let work = state.clone();
    authorization
        .run(&state, async move {
            for_people(&auth)?;
            channel_access::require_contribution(&work, auth.user_id, auth.is_bot, &channel_id).await?;
            let question = open_question(&work, &channel_id, &meeting_id)?;
            if !may_change(&work, auth.user_id, question.created_by_user_id).await {
                return Err(AppError::Forbidden("Only whoever asked can take it away, or a moderator".into()));
            }
            work.wdb.throw_away_question(&channel_id, &meeting_id, auth.user_id as u64).await.map_err(write_error)?;
            Ok(Json(json!({ "gone": true })))
        })
        .await
}
