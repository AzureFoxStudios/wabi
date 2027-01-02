//! A meeting in a room: what for, when, where, and who comes.
//!
//! A record of its own and not a message, so that it stands until it is over also in a
//! room that forgets its messages after a day. Every answer has a row of its own: in a big
//! room a yes would otherwise write everybody's answers once more.
use crate::engine::locks::ProjectionState;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use serde::{Deserialize, Serialize};

pub const INDEX_NAME: &str = "meetings";
pub const EVENT: &str = "meeting_saved";
pub const ANSWER_INDEX: &str = "meeting_answers";
pub const ANSWER_EVENT: &str = "meeting_answered";
pub const DAY_MILLIS: i64 = 24 * 60 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingState {
    On,
    Cancelled,
    /// Thrown away: only its number is left, so that a repeated request makes no new one.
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

    /// Whether anybody may still read it. One that was cancelled goes a day after its time,
    /// sooner if it is kept for less, and after a week at most, or one for next year would
    /// stand there till then.
    pub fn is_kept(&self, now_millis: i64) -> bool {
        let end = self.ends_at_millis();
        match self.state {
            MeetingState::On => self.keep_millis.is_none_or(|keep| now_millis < end.saturating_add(keep)),
            MeetingState::Cancelled => now_millis < end.min(self.updated_at_micros / 1000 + 6 * DAY_MILLIS).saturating_add(self.keep_millis.map_or(DAY_MILLIS, |keep| keep.min(DAY_MILLIS))),
            MeetingState::Gone => false,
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

const V1: &[u8] = b"WMT1\0";

fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = V1.to_vec();
    bytes.extend(serde_json::to_vec(value).expect("meeting JSON serialization"));
    bytes
}

fn corrupt(detail: String) -> WabiError {
    WabiError::Corrupt { location: "meeting projection".into(), detail }
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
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

pub fn decode_record(bytes: &[u8]) -> Result<MeetingRecord> {
    decode(bytes)
}

fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

fn encode_key(channel_id: &str, meeting_id: &str) -> Vec<u8> {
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

fn insert_answer(state: &ProjectionState, saved: &SavedAnswer, commit_seq: u64) {
    state.insert(ANSWER_INDEX, answer_key(&saved.channel_id, &saved.meeting_id, saved.answer.user_id), encode(saved), commit_seq);
}

pub struct MeetingProjection;

impl MeetingProjection {
    pub fn get(state: &ProjectionState, channel_id: &str, meeting_id: &str) -> Result<Option<MeetingRecord>> {
        state.get(INDEX_NAME, &encode_key(channel_id, meeting_id)).map(|bytes| decode_record(&bytes)).transpose()
    }

    /// Every meeting of a room, the earliest first.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<MeetingRecord>> {
        let mut rows = Vec::new();
        let mut error = None;
        state.prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| match decode_record(value) {
            Ok(row) => rows.push(row),
            Err(err) => error = Some(err),
        });
        if let Some(err) = error {
            return Err(err);
        }
        rows.sort_by(|a, b| a.starts_at_millis.cmp(&b.starts_at_millis).then_with(|| a.meeting_id.cmp(&b.meeting_id)));
        Ok(rows)
    }

    /// An answer that cannot be read is left out, so that it does not take the meetings of
    /// every room off the screen, and the log says so.
    pub fn with_answers(state: &ProjectionState, record: MeetingRecord) -> Meeting {
        let mut answers = Vec::new();
        state.prefix_scan(ANSWER_INDEX, &encode_key(&record.channel_id, &record.meeting_id), |_key, value| match decode_answer(value) {
            Ok(saved) if saved.answer.for_move == record.moves => answers.push(saved.answer),
            Ok(_) => {}
            Err(error) => tracing::warn!(%error, meeting = %record.meeting_id, "[meetings] an answer cannot be read and does not count"),
        });
        answers.sort_by_key(|answer: &MeetingAnswer| (answer.first_at_millis, answer.user_id));
        Meeting { record, answers }
    }

    /// Those of now of every room, see `is_of_now`. One that cannot be read is left out,
    /// so that it does not stop the others, and the log says so.
    pub fn all_of_now(state: &ProjectionState, now_millis: i64) -> Vec<MeetingRecord> {
        let mut rows = Vec::new();
        state.for_each(INDEX_NAME, |key, value| match decode_record(value) {
            Ok(row) => rows.extend(Some(row).filter(|row| row.is_of_now(now_millis))),
            Err(error) => tracing::warn!(%error, key = %String::from_utf8_lossy(key), "[meetings] one cannot be read; nobody hears of it"),
        });
        rows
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
            let mut answers = Vec::new();
            state.prefix_scan(ANSWER_INDEX, &key, |key, _value| answers.push(key.to_vec()));
            for answer in answers {
                state.remove(ANSWER_INDEX, &answer);
            }
        }
        state.insert(INDEX_NAME, key, encode(&record), event.commit_seq);
        if let Some(answer) = answer {
            insert_answer(state, &SavedAnswer { channel_id: record.channel_id, meeting_id: record.meeting_id, answer }, event.commit_seq);
        }
        Ok(())
    }
}

pub struct MeetingAnswerProjection;

impl Projection for MeetingAnswerProjection {
    fn event_type(&self) -> &str {
        ANSWER_EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        insert_answer(state, &decode_answer(&event.payload)?, event.commit_seq);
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
            MeetingProjection::with_answers(&state, record).answers.iter().map(|one| one.user_id).collect::<Vec<_>>()
        };
        let mut row = saved("c");
        apply(EVENT, encode_event(&row));
        apply(ANSWER_EVENT, encode_answer(&answered("c")));
        // Another room, and another meeting whose number begins the same.
        apply(ANSWER_EVENT, encode_answer(&SavedAnswer { answer: yes(8, 0), ..answered("cc") }));
        apply(ANSWER_EVENT, encode_answer(&SavedAnswer { meeting_id: "meeting_ab".into(), answer: yes(9, 0), ..answered("c") }));
        assert_eq!(who(), [1, 2]);
        // A later version may store answers this one does not know.
        state.insert(ANSWER_INDEX, answer_key("c", "meeting_a", 3), b"new".to_vec(), 1);
        assert_eq!(who(), [1, 2], "the others still count");
        row.meeting.moves = 1;
        row.answer = Some(yes(1, 1));
        apply(EVENT, encode_event(&row));
        assert_eq!(who(), [1], "asked again");
        row.meeting.state = MeetingState::Gone;
        row.answer = None;
        apply(EVENT, encode_event(&row));
        assert_eq!(state.index_len(ANSWER_INDEX), 2, "only those of the other two are left");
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
