//! A meeting in a room: what for, when, where, and who comes.
//!
//! A record of its own and not a message, so that it stands until it is over also in a
//! room that forgets its messages after a day. Every answer has a row of its own: in a big
//! room a yes would otherwise write everybody's answers once more.
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::ProjectionState;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const INDEX_NAME: &str = "meetings";
pub const EVENT: &str = "meeting_saved";
pub const ANSWER_INDEX: &str = "meeting_answers";
pub const ANSWER_EVENT: &str = "meeting_answered";
pub const ENDED_EVENT: &str = "meetings_ended";
pub const DAY_MILLIS: i64 = 24 * 60 * 60_000;
/// So long the number of a meeting that is gone is known, for a device that asks for it once
/// more after weeks without a connection. As long as that of a message.
pub(super) const KNOWN_MILLIS: i64 = 30 * DAY_MILLIS;
/// One change erases no more rows than these, so that whoever writes does not wait for it.
const ROWS_AT_ONCE: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingState {
    On,
    Cancelled,
    /// Thrown away, or its time was up: only its number is left, so that a repeated request
    /// makes no new one.
    Gone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Coming {
    Yes,
    Maybe,
    No,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingAnswer {
    pub user_id: u64,
    pub coming: Coming,
    /// "I'm five minutes late."
    #[serde(default)]
    pub late_minutes: u32,
    /// When it was pressed. Of two answers of one person the later press counts.
    pub at_millis: i64,
    /// When this person first answered, so that a change of mind keeps their place.
    #[serde(default)]
    pub first_at_millis: i64,
    /// `moves` of the meeting the person had before their eyes. A yes to Sunday is no yes to Monday, and
    /// also none to Sunday again after it was moved there and back.
    #[serde(default)]
    pub for_move: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingRecord {
    pub meeting_id: String,
    pub channel_id: String,
    pub title: String,
    #[serde(default)]
    pub note: String,
    pub state: MeetingState,
    pub starts_at_millis: i64,
    pub length_minutes: u32,
    /// The voice room it takes place in.
    #[serde(default)]
    pub voice_channel_id: Option<String>,
    /// Empty: whoever is in the room.
    #[serde(default)]
    pub asked_user_ids: Vec<u64>,
    /// Who had marked this hour when it was taken out of a question that showed names.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub could_user_ids: Vec<u64>,
    /// How often it was moved: each time asks everybody again.
    #[serde(default)]
    pub moves: u32,
    /// The start before it was last moved.
    #[serde(default)]
    pub moved_from_millis: Option<i64>,
    /// The start that was knocked for, so that nobody is knocked for twice.
    #[serde(default)]
    pub knocked_for_millis: Option<i64>,
    /// So long after its end it can be read. `None`: until somebody throws it away.
    #[serde(default)]
    pub keep_millis: Option<i64>,
    pub created_by_user_id: u64,
    pub updated_by_user_id: u64,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    /// Counts changes of the meeting itself. Answers and knocks leave it alone, or
    /// nobody could move a meeting while others are still answering.
    pub revision: u64,
}

impl MeetingRecord {
    pub fn ends_at_millis(&self) -> i64 {
        self.starts_at_millis.saturating_add(i64::from(self.length_minutes) * 60_000)
    }

    pub fn is_over(&self, now_millis: i64) -> bool {
        self.ends_at_millis() <= now_millis
    }

    /// When nobody can read it any more. `None`: when somebody throws it away. One that was
    /// cancelled goes a day after its time, sooner if it is kept for less, and after a week at
    /// most, or one for next year would stand there till then.
    fn kept_until_millis(&self) -> Option<i64> {
        let end = self.ends_at_millis();
        match self.state {
            MeetingState::On => self.keep_millis.map(|keep| end.saturating_add(keep)),
            MeetingState::Cancelled => Some(end.min(self.updated_at_micros / 1000 + 6 * DAY_MILLIS).saturating_add(self.keep_millis.map_or(DAY_MILLIS, |keep| keep.min(DAY_MILLIS)))),
            MeetingState::Gone => Some(i64::MIN),
        }
    }

    /// Whether anybody may still read it.
    pub fn is_kept(&self, now_millis: i64) -> bool {
        self.kept_until_millis().is_none_or(|until| now_millis < until)
    }

    /// When there is something to erase: what it says, or later its number.
    fn erase_at_millis(&self) -> Option<i64> {
        match self.state {
            MeetingState::Gone => Some((self.updated_at_micros / 1000).saturating_add(KNOWN_MILLIS)),
            _ => self.kept_until_millis(),
        }
    }

    fn is_to_erase(&self, now_millis: i64) -> bool {
        self.erase_at_millis().is_some_and(|at| at <= now_millis)
    }

    /// What is left of one that is gone: its number, its room, who made it and when.
    pub fn emptied(self, at_micros: i64) -> Self {
        Self {
            title: String::new(),
            note: String::new(),
            state: MeetingState::Gone,
            starts_at_millis: 0,
            length_minutes: 0,
            voice_channel_id: None,
            asked_user_ids: Vec::new(),
            could_user_ids: Vec::new(),
            moves: 0,
            moved_from_millis: None,
            knocked_for_millis: None,
            keep_millis: None,
            updated_by_user_id: 0,
            updated_at_micros: at_micros,
            revision: self.revision + 1,
            ..self
        }
    }

    /// Whether it still stands among those of now: until a day after its end.
    pub fn is_of_now(&self, now_millis: i64) -> bool {
        self.is_kept(now_millis) && now_millis < self.ends_at_millis().saturating_add(DAY_MILLIS)
    }
}

/// A meeting with who comes. Reads like its record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Meeting {
    #[serde(flatten)]
    pub record: MeetingRecord,
    /// For the start as it is now, the first first.
    pub answers: Vec<MeetingAnswer>,
}

impl std::ops::Deref for Meeting {
    type Target = MeetingRecord;
    fn deref(&self) -> &MeetingRecord {
        &self.record
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedMeeting {
    pub meeting: MeetingRecord,
    /// Of whoever made or moved it, in one piece with that.
    #[serde(default)]
    pub answer: Option<MeetingAnswer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAnswer {
    pub channel_id: String,
    pub meeting_id: String,
    pub answer: MeetingAnswer,
}

/// Meetings of one room whose time is up at this moment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedMeetings {
    pub channel_id: String,
    pub meeting_ids: Vec<String>,
    pub at_millis: i64,
}

const V1: &[u8] = b"WMT1\0";

pub(super) fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = V1.to_vec();
    bytes.extend(serde_json::to_vec(value).expect("meeting JSON serialization"));
    bytes
}

fn corrupt(detail: String) -> WabiError {
    WabiError::Corrupt { location: "meeting projection".into(), detail }
}

pub(super) fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    let json = bytes.strip_prefix(V1).ok_or_else(|| corrupt("unknown meeting format".into()))?;
    serde_json::from_slice(json).map_err(|error| corrupt(error.to_string()))
}

pub fn encode_event(saved: &SavedMeeting) -> Vec<u8> {
    encode(saved)
}

/// It holds one record and so one room; `workspace_writes` compares that room with the
/// stream it is written to. What a later step adds here has to name the same room.
pub fn decode_event(bytes: &[u8]) -> Result<SavedMeeting> {
    decode(bytes)
}

pub fn encode_answer(saved: &SavedAnswer) -> Vec<u8> {
    encode(saved)
}

pub fn decode_answer(bytes: &[u8]) -> Result<SavedAnswer> {
    decode(bytes)
}

pub fn encode_ended(ended: &EndedMeetings) -> Vec<u8> {
    encode(ended)
}

pub fn decode_ended(bytes: &[u8]) -> Result<EndedMeetings> {
    decode(bytes)
}

pub fn decode_record(bytes: &[u8]) -> Result<MeetingRecord> {
    decode(bytes)
}

pub(super) fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

pub(super) fn encode_key(channel_id: &str, meeting_id: &str) -> Vec<u8> {
    let mut key = channel_prefix(channel_id);
    key.extend_from_slice(&(meeting_id.len() as u64).to_le_bytes());
    key.extend_from_slice(meeting_id.as_bytes());
    key
}

/// One row for each person: a later answer takes the place of the one before.
fn answer_key(channel_id: &str, meeting_id: &str, user_id: u64) -> Vec<u8> {
    let mut key = encode_key(channel_id, meeting_id);
    key.extend_from_slice(&user_id.to_be_bytes());
    key
}

fn insert_answer(state: &ProjectionState, saved: &SavedAnswer) -> Result<()> {
    state.insert(ANSWER_INDEX, answer_key(&saved.channel_id, &saved.meeting_id, saved.answer.user_id), encode(saved))
}

pub struct MeetingProjection;

impl MeetingProjection {
    pub fn get(state: &ProjectionState, channel_id: &str, meeting_id: &str) -> Result<Option<MeetingRecord>> {
        state.get(INDEX_NAME, &encode_key(channel_id, meeting_id))?.map(|bytes| decode_record(&bytes)).transpose()
    }

    /// Every meeting of a room, the earliest first.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<MeetingRecord>> {
        let mut rows = Vec::new();
        state.try_prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| {
            rows.push(decode_record(value)?);
            Ok(())
        })?;
        rows.sort_by(|a, b| a.starts_at_millis.cmp(&b.starts_at_millis).then_with(|| a.meeting_id.cmp(&b.meeting_id)));
        Ok(rows)
    }

    /// An answer that cannot be read is left out, so that it does not take the meetings of
    /// every room off the screen, and the log says so.
    pub fn with_answers(state: &ProjectionState, record: MeetingRecord) -> Result<Meeting> {
        let mut answers = Vec::new();
        state.prefix_scan(ANSWER_INDEX, &encode_key(&record.channel_id, &record.meeting_id), |_key, value| match decode_answer(value) {
            Ok(saved) if saved.answer.for_move == record.moves => answers.push(saved.answer),
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, meeting = %record.meeting_id, "[meetings] an answer cannot be read and does not count"),
        })?;
        answers.sort_by_key(|answer: &MeetingAnswer| (answer.first_at_millis, answer.user_id));
        Ok(Meeting { record, answers })
    }

    /// Those of now of every room, see `is_of_now`, and when the first of all meetings has
    /// something to erase.
    pub fn all_of_now(state: &ProjectionState, now_millis: i64) -> Result<(Vec<MeetingRecord>, Option<i64>)> {
        let (mut rows, mut next) = (Vec::new(), None::<i64>);
        Self::for_each(state, |row| {
            next = next.into_iter().chain(row.erase_at_millis()).min();
            rows.extend(Some(row).filter(|row| row.is_of_now(now_millis)));
        })?;
        Ok((rows, next))
    }

    /// Those that have something to erase, by their room.
    pub fn to_erase(state: &ProjectionState, now_millis: i64) -> Result<BTreeMap<String, Vec<String>>> {
        let mut rooms: BTreeMap<String, Vec<String>> = BTreeMap::new();
        Self::for_each(state, |row| {
            if row.is_to_erase(now_millis) {
                rooms.entry(row.channel_id).or_default().push(row.meeting_id);
            }
        })?;
        Ok(rooms)
    }

    /// Whether one of these still has something to erase.
    pub fn is_any_left(state: &ProjectionState, ended: &EndedMeetings) -> Result<bool> {
        for id in &ended.meeting_ids {
            if Self::get(state, &ended.channel_id, id)?.is_some_and(|row| row.is_to_erase(ended.at_millis)) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// One that cannot be read is left out, so that it does not stop the others, and the log
    /// says so. It is never taken for one whose time is up.
    fn for_each(state: &ProjectionState, mut each: impl FnMut(MeetingRecord)) -> Result<()> {
        state.for_each(INDEX_NAME, |key, value| match decode_record(value) {
            Ok(row) => each(row),
            Err(error) => tracing::warn!(%error, key = %String::from_utf8_lossy(key), "[meetings] one cannot be read; nobody hears of it"),
        })
    }
}

impl Projection for MeetingProjection {
    fn event_type(&self) -> &str {
        EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let SavedMeeting { meeting: record, answer } = decode_event(&event.payload)?;
        let key = encode_key(&record.channel_id, &record.meeting_id);
        if record.state == MeetingState::Gone {
            // What it said and who came is in none of the server's files any more when the press is answered.
            state.erase_row(INDEX_NAME, &key)?;
            for answer in state.keys_with_prefix(ANSWER_INDEX, &key)? {
                state.erase_row(ANSWER_INDEX, &answer)?;
            }
        }
        state.insert(INDEX_NAME, key, encode(&record))?;
        match answer {
            Some(answer) => insert_answer(state, &SavedAnswer { channel_id: record.channel_id, meeting_id: record.meeting_id, answer }),
            None => Ok(()),
        }
    }
}

pub struct MeetingAnswerProjection;

impl Projection for MeetingAnswerProjection {
    fn event_type(&self) -> &str {
        ANSWER_EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        insert_answer(state, &decode_answer(&event.payload)?)
    }
}

/// Erases what the meetings said whose time is up, and who came. The number of each stays for
/// a while. More rows than go into one change are left for the next: nobody can read them.
pub struct MeetingsEndedProjection;

impl Projection for MeetingsEndedProjection {
    fn event_type(&self) -> &str {
        ENDED_EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let ended = decode_ended(&event.payload)?;
        let mut most = ROWS_AT_ONCE;
        for id in &ended.meeting_ids {
            // Looked at here once more: somebody may have kept it for longer just before.
            let Some(row) = MeetingProjection::get(state, &ended.channel_id, id)?.filter(|row| row.is_to_erase(ended.at_millis)) else { continue };
            let key = encode_key(&ended.channel_id, id);
            let answers = state.remove_first(ANSWER_INDEX, &key, most)?;
            state.erase(|_| Ok(answers))?;
            most -= answers;
            if most == 0 {
                break;
            }
            state.erase_row(INDEX_NAME, &key)?;
            if row.state != MeetingState::Gone {
                state.insert(INDEX_NAME, key, encode(&row.emptied(ended.at_millis.saturating_mul(1000))))?;
            }
            most -= 1;
            if most == 0 {
                break;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn saved(room: &str) -> SavedMeeting {
        SavedMeeting {
            meeting: MeetingRecord {
                meeting_id: "meeting_a".into(),
                channel_id: room.into(),
                title: "Plan the next field".into(),
                note: String::new(),
                state: MeetingState::On,
                starts_at_millis: 1_000_000,
                length_minutes: 60,
                voice_channel_id: None,
                asked_user_ids: vec![2],
                could_user_ids: vec![],
                moves: 0,
                moved_from_millis: None,
                knocked_for_millis: None,
                keep_millis: None,
                created_by_user_id: 1,
                updated_by_user_id: 1,
                created_at_micros: 1,
                updated_at_micros: 1,
                revision: 1,
            },
            answer: Some(yes(1, 0)),
        }
    }

    fn yes(user_id: u64, for_move: u32) -> MeetingAnswer {
        MeetingAnswer { user_id, coming: Coming::Yes, late_minutes: 0, at_millis: 1, first_at_millis: 1, for_move }
    }

    pub(crate) fn answered(room: &str) -> SavedAnswer {
        SavedAnswer { channel_id: room.into(), meeting_id: "meeting_a".into(), answer: yes(2, 0) }
    }

    #[test]
    fn a_meeting_reads_back_and_a_shorter_older_row_still_does() {
        let row = saved("c");
        assert_eq!(decode_event(&encode_event(&row)).unwrap(), row);
        let mut old = V1.to_vec();
        old.extend(
            serde_json::to_vec(&serde_json::json!({
                "meetingId": "m", "channelId": "c", "title": "t", "state": "cancelled", "startsAtMillis": 5, "lengthMinutes": 30,
                "createdByUserId": 1, "updatedByUserId": 1, "createdAtMicros": 1, "updatedAtMicros": 1, "revision": 1
            }))
            .unwrap(),
        );
        assert_eq!(decode_record(&old).unwrap().state, MeetingState::Cancelled);
        assert!(decode_event(b"{}").is_err());
    }

    #[test]
    fn answers_are_rows_of_their_own_that_count_for_one_move_and_go_with_the_meeting() {
        let state = ProjectionState::new();
        let apply = |kind: &str, payload: Vec<u8>| {
            let event = DurableEvent { commit_seq: 1, stream_id: "c".into(), event_type: kind.into(), payload };
            match kind {
                EVENT => MeetingProjection.apply(&event, &state),
                _ => MeetingAnswerProjection.apply(&event, &state),
            }
            .unwrap();
        };
        let who = || {
            let record = MeetingProjection::get(&state, "c", "meeting_a").unwrap().unwrap();
            MeetingProjection::with_answers(&state, record).unwrap().answers.iter().map(|one| one.user_id).collect::<Vec<_>>()
        };
        let mut row = saved("c");
        apply(EVENT, encode_event(&row));
        apply(ANSWER_EVENT, encode_answer(&answered("c")));
        // Another room, and another meeting whose number begins the same.
        apply(ANSWER_EVENT, encode_answer(&SavedAnswer { answer: yes(8, 0), ..answered("cc") }));
        apply(ANSWER_EVENT, encode_answer(&SavedAnswer { meeting_id: "meeting_ab".into(), answer: yes(9, 0), ..answered("c") }));
        assert_eq!(who(), [1, 2]);
        // A later version may store answers this one does not know.
        state.insert(ANSWER_INDEX, answer_key("c", "meeting_a", 3), b"new").unwrap();
        assert_eq!(who(), [1, 2], "the others still count");
        row.meeting.moves = 1;
        row.answer = Some(yes(1, 1));
        apply(EVENT, encode_event(&row));
        assert_eq!(who(), [1], "asked again");
        row.meeting.state = MeetingState::Gone;
        row.answer = None;
        apply(EVENT, encode_event(&row));
        assert_eq!(state.index_len(ANSWER_INDEX).unwrap(), 2, "only those of the other two are left");
    }

    pub(crate) fn ended(room: &str) -> EndedMeetings {
        EndedMeetings { channel_id: room.into(), meeting_ids: vec!["meeting_a".into()], at_millis: 1 }
    }

    /// One change of `meetings_ended`, at a moment.
    fn end(state: &ProjectionState, ids: &[&str], at_millis: i64) -> bool {
        let ended = EndedMeetings { meeting_ids: ids.iter().map(|id| id.to_string()).collect(), at_millis, ..ended("c") };
        let event = DurableEvent { commit_seq: 1, stream_id: "c".into(), event_type: ENDED_EVENT.into(), payload: encode_ended(&ended) };
        MeetingsEndedProjection.apply(&event, state).unwrap();
        MeetingProjection::is_any_left(state, &ended).unwrap()
    }

    fn put(state: &ProjectionState, id: &str, change: impl FnOnce(&mut MeetingRecord)) -> MeetingRecord {
        let mut row = saved("c").meeting;
        row.meeting_id = id.into();
        change(&mut row);
        state.insert(INDEX_NAME, encode_key("c", id), encode(&row)).unwrap();
        row
    }

    #[test]
    fn only_what_is_up_at_that_moment_is_emptied_and_its_number_goes_a_month_later() {
        let state = ProjectionState::new();
        let up = put(&state, "up", |row| row.keep_millis = Some(5));
        let now = up.ends_at_millis() + 5;
        put(&state, "longer", |row| row.keep_millis = Some(6));
        put(&state, "stays", |_| {});
        state.insert(INDEX_NAME, encode_key("c", "unread"), b"new").unwrap();
        insert_answer(&state, &SavedAnswer { meeting_id: "up".into(), ..answered("c") }).unwrap();
        insert_answer(&state, &SavedAnswer { meeting_id: "longer".into(), ..answered("c") }).unwrap();
        let next = |now| MeetingProjection::all_of_now(&state, now).unwrap().1;
        assert_eq!(next(now), Some(now));
        assert_eq!(MeetingProjection::to_erase(&state, now - 1).unwrap(), BTreeMap::new());
        assert_eq!(MeetingProjection::to_erase(&state, now).unwrap(), BTreeMap::from([("c".into(), vec!["up".into()])]));

        // Also when it is asked for the others: the change looks for itself.
        assert!(!end(&state, &["up", "longer", "stays", "not there"], now));
        let empty = MeetingProjection::get(&state, "c", "up").unwrap().unwrap();
        assert_eq!(empty, up.emptied(now * 1000));
        assert_eq!((empty.title.as_str(), empty.asked_user_ids.len(), empty.starts_at_millis), ("", 0, 0));
        assert!(!empty.is_kept(0) && !empty.is_kept(now));
        assert_eq!(MeetingProjection::get(&state, "c", "longer").unwrap().unwrap().title, "Plan the next field");
        assert_eq!(state.index_len(ANSWER_INDEX).unwrap(), 1);
        assert_eq!(next(now), Some(now + 1));

        assert!(!end(&state, &["longer"], now + 1));
        assert_eq!(next(now + 1), Some(now + KNOWN_MILLIS));
        assert!(!end(&state, &["up", "longer"], now + KNOWN_MILLIS));
        assert_eq!(MeetingProjection::get(&state, "c", "up").unwrap(), None);
        assert!(MeetingProjection::get(&state, "c", "longer").unwrap().is_some());
        assert_eq!(state.index_len(INDEX_NAME).unwrap(), 3, "and nobody touched the one that cannot be read");
    }

    #[test]
    fn a_meeting_with_many_answers_goes_in_steps() {
        let state = ProjectionState::new();
        let now = put(&state, "big", |row| row.keep_millis = Some(5)).ends_at_millis() + 5;
        put(&state, "small", |row| row.keep_millis = Some(5));
        for person in 0..2 * ROWS_AT_ONCE as u64 {
            insert_answer(&state, &SavedAnswer { meeting_id: "big".into(), answer: yes(person, 0), ..answered("c") }).unwrap();
        }
        let left = || state.index_len(ANSWER_INDEX).unwrap();
        assert!(end(&state, &["big", "small"], now));
        assert_eq!(left(), ROWS_AT_ONCE);
        assert!(end(&state, &["big", "small"], now));
        assert_eq!(left(), 0);
        assert!(!end(&state, &["big", "small"], now));
        assert_eq!(MeetingProjection::to_erase(&state, now).unwrap(), BTreeMap::new());
    }

    #[test]
    fn it_is_over_at_its_end_and_not_before() {
        let row = saved("c").meeting;
        assert!(!row.is_over(row.starts_at_millis + 3_599_999));
        assert!(row.is_over(row.starts_at_millis + 3_600_000));
    }

    #[test]
    fn it_stands_there_a_day_longer_and_a_cancelled_one_a_week_at_most() {
        let mut row = saved("c").meeting;
        let end = row.ends_at_millis();
        assert!(row.is_of_now(end + DAY_MILLIS - 1) && !row.is_of_now(end + DAY_MILLIS));
        assert!(row.is_kept(i64::MAX - 1), "it stays unless somebody said how long");
        row.keep_millis = Some(5);
        assert!(row.is_of_now(end + 4) && !row.is_of_now(end + 5) && !row.is_kept(end + 5));
        row.keep_millis = None;
        row.keep_millis = Some(90 * DAY_MILLIS);
        row.state = MeetingState::Cancelled;
        row.updated_at_micros = (end - 300 * DAY_MILLIS) * 1000;
        assert!(row.is_of_now(end - 293 * DAY_MILLIS - 1) && !row.is_of_now(end - 293 * DAY_MILLIS));
        assert!(!row.is_kept(end + 1), "it does not come back once its day is there");
        row.updated_at_micros = (end - DAY_MILLIS) * 1000;
        assert!(row.is_of_now(end + DAY_MILLIS - 1) && !row.is_of_now(end + DAY_MILLIS));
        row.keep_millis = Some(5);
        assert!(row.is_kept(end + 4) && !row.is_kept(end + 5), "no longer than the others of its room");
    }
}
