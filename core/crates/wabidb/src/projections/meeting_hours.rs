//! "When can you?": somebody asks for an hour together, and everybody marks when they can.
//! Whoever asked takes one of the hours that fit, and it becomes a meeting with the same
//! number. That change also empties the question and erases what people marked, so that
//! nothing is left of when somebody was free. The same happens when it is thrown away and
//! when its last day is over.
use super::meetings::{channel_prefix, decode, encode, encode_key, KNOWN_MILLIS};
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::ProjectionState;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const INDEX_NAME: &str = "meeting_questions";
pub const EVENT: &str = "hours_asked";
pub const HOURS_INDEX: &str = "meeting_hours";
pub const GIVEN_EVENT: &str = "hours_given";
pub const ERASED_EVENT: &str = "hours_erased";
pub const HALF_MILLIS: i64 = 30 * 60_000;
/// Two weeks, also when the clock goes back in them.
pub const MOST_HALVES: u32 = 14 * 48 + 2;
/// One change erases no more rows than these, like the steps of a deleted room.
const ROWS_AT_ONCE: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRecord {
    /// The meeting that comes out of it gets this number, so that two presses make one.
    pub meeting_id: String,
    pub channel_id: String,
    pub title: String,
    #[serde(default)]
    pub note: String,
    /// Empty: whoever is in the room.
    #[serde(default)]
    pub asked_user_ids: Vec<u64>,
    pub length_minutes: u32,
    #[serde(default)]
    pub voice_channel_id: Option<String>,
    /// For the meeting, as in its own record.
    #[serde(default)]
    pub keep_millis: Option<i64>,
    /// Whether people see who can when, or only how many.
    pub shows_names: bool,
    /// So many half hours from this moment on were asked about.
    pub first_millis: i64,
    pub halves: u32,
    pub created_by_user_id: u64,
    pub created_at_micros: i64,
    /// An hour was taken, it was thrown away, or its last day is over. Only its number is left.
    #[serde(default)]
    pub gone_at_millis: Option<i64>,
    /// Gone, and there were more hours than one change erases.
    #[serde(default)]
    pub hours_left: bool,
}

impl QuestionRecord {
    pub fn ends_at_millis(&self) -> i64 {
        self.first_millis.saturating_add(i64::from(self.halves) * HALF_MILLIS)
    }

    pub fn is_open(&self, now_millis: i64) -> bool {
        self.gone_at_millis.is_none() && now_millis < self.ends_at_millis()
    }

    fn erase_at_millis(&self) -> i64 {
        match self.gone_at_millis {
            _ if self.hours_left => i64::MIN,
            Some(at) => at.saturating_add(KNOWN_MILLIS),
            None => self.ends_at_millis(),
        }
    }

    /// What is left of one that is gone: its number, its room, who asked and when.
    fn emptied(self, at_millis: i64, hours_left: bool) -> Self {
        Self {
            title: String::new(),
            note: String::new(),
            asked_user_ids: Vec::new(),
            length_minutes: 0,
            voice_channel_id: None,
            keep_millis: None,
            shows_names: false,
            first_millis: 0,
            halves: 0,
            gone_at_millis: Some(self.gone_at_millis.unwrap_or(at_millis)),
            hours_left,
            ..self
        }
    }
}

/// When one person can.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonHours {
    pub user_id: u64,
    /// One bit for each half hour, as base64. None set: none of them works.
    pub free: String,
    /// Of their clock, to tell whether an hour lies in their night.
    pub utc_offset_minutes: i32,
    /// When they pressed it: without a signal it is sent later.
    pub at_millis: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GivenHours {
    pub channel_id: String,
    pub meeting_id: String,
    pub hours: PersonHours,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErasedHours {
    pub channel_id: String,
    pub meeting_ids: Vec<String>,
    pub at_millis: i64,
    /// Only those that have something to erase by themselves at that moment.
    pub only_if_due: bool,
}

pub fn encode_question(question: &QuestionRecord) -> Vec<u8> {
    encode(question)
}

pub fn decode_question(bytes: &[u8]) -> Result<QuestionRecord> {
    decode(bytes)
}

pub fn encode_given(given: &GivenHours) -> Vec<u8> {
    encode(given)
}

pub fn decode_given(bytes: &[u8]) -> Result<GivenHours> {
    decode(bytes)
}

pub fn encode_erased(erased: &ErasedHours) -> Vec<u8> {
    encode(erased)
}

pub fn decode_erased(bytes: &[u8]) -> Result<ErasedHours> {
    decode(bytes)
}

pub struct QuestionProjection;

impl QuestionProjection {
    pub fn get(state: &ProjectionState, channel_id: &str, meeting_id: &str) -> Result<Option<QuestionRecord>> {
        state.get(INDEX_NAME, &encode_key(channel_id, meeting_id))?.map(|bytes| decode_question(&bytes)).transpose()
    }

    /// Every question of a room, also those that are gone.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<QuestionRecord>> {
        let mut rows = Vec::new();
        state.try_prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| {
            rows.push(decode_question(value)?);
            Ok(())
        })?;
        Ok(rows)
    }

    /// What people marked, the first first. One that cannot be read does not count, and the log says so.
    pub fn hours(state: &ProjectionState, channel_id: &str, meeting_id: &str) -> Result<Vec<PersonHours>> {
        let mut people = Vec::new();
        state.prefix_scan(HOURS_INDEX, &encode_key(channel_id, meeting_id), |_key, value| match decode_given(value) {
            Ok(given) => people.push(given.hours),
            Err(error) => tracing::warn!(%error, question = %meeting_id, "[meetings] somebody's hours cannot be read and do not count"),
        })?;
        people.sort_by_key(|person: &PersonHours| (person.at_millis, person.user_id));
        Ok(people)
    }

    /// The open ones of every room, and when the first of all has something to erase.
    pub fn all_open(state: &ProjectionState, now_millis: i64) -> Result<(Vec<QuestionRecord>, Option<i64>)> {
        let (mut rows, mut next) = (Vec::new(), None::<i64>);
        Self::for_each(state, |row| {
            next = next.into_iter().chain([row.erase_at_millis()]).min();
            rows.extend(Some(row).filter(|row| row.is_open(now_millis)));
        })?;
        Ok((rows, next))
    }

    /// Those that have something to erase, by their room.
    pub fn to_erase(state: &ProjectionState, now_millis: i64) -> Result<BTreeMap<String, Vec<String>>> {
        let mut rooms: BTreeMap<String, Vec<String>> = BTreeMap::new();
        Self::for_each(state, |row| {
            if row.erase_at_millis() <= now_millis {
                rooms.entry(row.channel_id).or_default().push(row.meeting_id);
            }
        })?;
        Ok(rooms)
    }

    /// Whether the change has to be made once more.
    pub fn is_any_left(state: &ProjectionState, erased: &ErasedHours) -> Result<bool> {
        for id in &erased.meeting_ids {
            if Self::get(state, &erased.channel_id, id)?.is_some_and(|row| is_due(&row, erased)) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// One that cannot be read is never taken for one that is over.
    fn for_each(state: &ProjectionState, mut each: impl FnMut(QuestionRecord)) -> Result<()> {
        state.for_each(INDEX_NAME, |key, value| match decode_question(value) {
            Ok(row) => each(row),
            Err(error) => tracing::warn!(%error, key = %String::from_utf8_lossy(key), "[meetings] a question cannot be read; nobody hears of it"),
        })
    }
}

fn is_due(row: &QuestionRecord, erased: &ErasedHours) -> bool {
    row.erase_at_millis() <= erased.at_millis || (!erased.only_if_due && row.gone_at_millis.is_none())
}

impl Projection for QuestionProjection {
    fn event_type(&self) -> &str {
        EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let question = decode_question(&event.payload)?;
        state.insert(INDEX_NAME, encode_key(&question.channel_id, &question.meeting_id), encode(&question))
    }
}

pub struct HoursGivenProjection;

impl Projection for HoursGivenProjection {
    fn event_type(&self) -> &str {
        GIVEN_EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let given = decode_given(&event.payload)?;
        // Hours without a question would be erased by nobody.
        if QuestionProjection::get(state, &given.channel_id, &given.meeting_id)?.is_none_or(|question| question.gone_at_millis.is_some()) {
            return Err(WabiError::Validation { command: GIVEN_EVENT.into(), reason: "nobody asks for these hours any more".into() });
        }
        let mut key = encode_key(&given.channel_id, &given.meeting_id);
        key.extend_from_slice(&given.hours.user_id.to_be_bytes());
        // What they marked before is in none of the server's files either.
        state.erase_row(HOURS_INDEX, &key)?;
        state.insert(HOURS_INDEX, key, encode(&given))
    }
}

/// Empties the questions first, so that nobody reads or gives hours any more, and erases the
/// hours with them. More rows than go into one change are left for the next.
pub struct HoursErasedProjection;

impl Projection for HoursErasedProjection {
    fn event_type(&self) -> &str {
        ERASED_EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let erased = decode_erased(&event.payload)?;
        let mut most = ROWS_AT_ONCE;
        for id in &erased.meeting_ids {
            if most == 0 {
                break;
            }
            let Some(row) = QuestionProjection::get(state, &erased.channel_id, id)?.filter(|row| is_due(row, &erased)) else { continue };
            let key = encode_key(&erased.channel_id, id);
            let hours = state.remove_first(HOURS_INDEX, &key, most)?;
            state.erase(|_| Ok(hours))?;
            state.erase_row(INDEX_NAME, &key)?;
            let hours_left = hours == most;
            // Its month is over, and nothing hangs on it any more.
            let forgotten = !hours_left && row.gone_at_millis.is_some_and(|at| at.saturating_add(KNOWN_MILLIS) <= erased.at_millis);
            if !forgotten {
                state.insert(INDEX_NAME, key, encode(&row.emptied(erased.at_millis, hours_left)))?;
            }
            most = most.saturating_sub(hours + 1);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    const ENDS: i64 = 48 * HALF_MILLIS;

    pub(crate) fn asked(room: &str) -> QuestionRecord {
        QuestionRecord {
            meeting_id: "meeting_q".into(),
            channel_id: room.into(),
            title: "Plan the next field".into(),
            note: "Bring the map.".into(),
            asked_user_ids: vec![2, 3],
            length_minutes: 60,
            voice_channel_id: None,
            keep_millis: Some(crate::projections::meetings::DAY_MILLIS),
            shows_names: true,
            first_millis: 0,
            halves: 48,
            created_by_user_id: 1,
            created_at_micros: 1,
            gone_at_millis: None,
            hours_left: false,
        }
    }

    pub(crate) fn given(room: &str) -> GivenHours {
        GivenHours { channel_id: room.into(), meeting_id: "meeting_q".into(), hours: PersonHours { user_id: 2, free: "AAAAAAD/".into(), utc_offset_minutes: 420, at_millis: 5 } }
    }

    pub(crate) fn erased(room: &str) -> ErasedHours {
        ErasedHours { channel_id: room.into(), meeting_ids: vec!["meeting_q".into()], at_millis: 1, only_if_due: true }
    }

    fn apply(projection: &dyn Projection, state: &ProjectionState, payload: Vec<u8>) -> Result<()> {
        projection.apply(&DurableEvent { commit_seq: 1, stream_id: "c".into(), event_type: projection.event_type().into(), payload }, state)
    }

    fn ask(state: &ProjectionState, id: &str, people: u64) {
        apply(&QuestionProjection, state, encode_question(&QuestionRecord { meeting_id: id.into(), ..asked("c") })).unwrap();
        for user_id in 0..people {
            give(state, id, user_id).unwrap();
        }
    }

    fn give(state: &ProjectionState, id: &str, user_id: u64) -> Result<()> {
        let hours = PersonHours { user_id, ..given("c").hours };
        apply(&HoursGivenProjection, state, encode_given(&GivenHours { meeting_id: id.into(), hours, ..given("c") }))
    }

    /// Whether there is more to do after it.
    fn erase(state: &ProjectionState, ids: &[&str], at_millis: i64, only_if_due: bool) -> bool {
        let erased = ErasedHours { meeting_ids: ids.iter().map(|id| id.to_string()).collect(), at_millis, only_if_due, ..erased("c") };
        apply(&HoursErasedProjection, state, encode_erased(&erased)).unwrap();
        QuestionProjection::is_any_left(state, &erased).unwrap()
    }

    fn get(state: &ProjectionState, id: &str) -> Option<QuestionRecord> {
        QuestionProjection::get(state, "c", id).unwrap()
    }

    fn rows(state: &ProjectionState) -> [usize; 2] {
        [INDEX_NAME, HOURS_INDEX].map(|table| state.index_len(table).unwrap())
    }

    #[test]
    fn a_later_answer_takes_the_place_of_the_one_before() {
        let state = ProjectionState::new();
        ask(&state, "a", 2);
        give(&state, "a", 1).unwrap();
        assert_eq!(QuestionProjection::hours(&state, "c", "a").unwrap().iter().map(|person| person.user_id).collect::<Vec<_>>(), [0, 1]);
        assert!(get(&state, "a").unwrap().is_open(ENDS - 1) && !get(&state, "a").unwrap().is_open(ENDS));
    }

    #[test]
    fn a_question_that_is_gone_takes_the_hours_along_and_takes_no_more() {
        let state = ProjectionState::new();
        ask(&state, "a", 3);
        ask(&state, "b", 1);
        // Not its time yet: the minute job leaves it alone, a press does not.
        assert!(!erase(&state, &["a"], ENDS - 1, true));
        assert_eq!(rows(&state), [2, 4]);
        assert!(!erase(&state, &["a", "not there"], 7, false));
        assert_eq!(rows(&state), [2, 1]);
        let empty = get(&state, "a").unwrap();
        assert_eq!((empty.title.as_str(), empty.asked_user_ids.len(), empty.halves, empty.gone_at_millis), ("", 0, 0, Some(7)));
        assert!(!empty.is_open(0));
        assert!(give(&state, "a", 9).is_err() && give(&state, "never asked", 9).is_err());
        assert_eq!(rows(&state), [2, 1]);
        // A second press changes nothing, not even when it is forgotten.
        assert!(!erase(&state, &["a"], 8, false));
        assert_eq!(get(&state, "a").unwrap(), empty);
    }

    #[test]
    fn what_is_over_goes_by_itself_and_its_number_a_month_later() {
        let state = ProjectionState::new();
        ask(&state, "a", 1);
        let next = || QuestionProjection::all_open(&state, 0).unwrap().1;
        let due = |now| QuestionProjection::to_erase(&state, now).unwrap().into_values().flatten().collect::<Vec<_>>();
        assert_eq!((next(), due(ENDS - 1).len(), due(ENDS)), (Some(ENDS), 0, vec!["a".to_owned()]));
        assert!(!erase(&state, &["a"], ENDS, true));
        assert_eq!((rows(&state), next()), ([1, 0], Some(ENDS + KNOWN_MILLIS)));
        assert!(!erase(&state, &["a"], ENDS + KNOWN_MILLIS, true));
        assert_eq!((rows(&state), next()), ([0, 0], None));
    }

    #[test]
    fn many_hours_go_in_steps_and_nothing_is_forgotten_in_between() {
        let state = ProjectionState::new();
        ask(&state, "big", ROWS_AT_ONCE as u64 + 3);
        ask(&state, "small", 1);
        assert!(erase(&state, &["big"], 7, false));
        // A stop here: what is left is due at once, and nobody can read or add to it.
        assert_eq!((rows(&state), QuestionProjection::to_erase(&state, 0).unwrap()), ([2, 4], BTreeMap::from([("c".into(), vec!["big".into()])])));
        assert!(get(&state, "big").unwrap().title.is_empty() && give(&state, "big", 1).is_err());
        assert!(!erase(&state, &["big"], 8, true));
        assert_eq!((rows(&state), get(&state, "big").unwrap().gone_at_millis), ([2, 1], Some(7)));
    }
}
