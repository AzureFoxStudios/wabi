//! What a Project decided: the question, the answer, why, and who said so.
//!
//! A suggestion and an agreed decision are the same record in another state, so
//! nobody has to guess which of the two they are reading. An agreed decision is
//! never edited: a newer one takes its place and both stay readable.
use crate::engine::locks::ProjectionState;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::project_tasks::{self, ProjectTaskRecord};
use serde::{Deserialize, Serialize};

pub const INDEX_NAME: &str = "project_decisions";
pub const EVENT: &str = "project_decision_saved";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionState {
    /// Somebody's idea. Nobody has agreed to it.
    Suggested,
    /// A person agreed. This is what holds now.
    Approved,
    /// A person said no.
    Declined,
    /// It held until a newer decision took its place.
    Replaced,
}

/// Stored as JSON behind a marker, as the cards are: a later field is added with
/// a default, and an older row still reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDecisionRecord {
    pub decision_id: String,
    pub channel_id: String,
    pub state: DecisionState,
    pub question: String,
    pub answer: String,
    #[serde(default)]
    pub reason: String,
    /// Where it was talked about: a link or a few words.
    #[serde(default)]
    pub source: String,
    /// The card it is about, in the same Project.
    #[serde(default)]
    pub task_id: Option<String>,
    pub suggested_by_user_id: u64,
    /// Kept here, because the account can be gone when somebody reads this.
    #[serde(default)]
    pub suggested_by_ai: bool,
    pub created_at_micros: i64,
    /// Who agreed or said no. Always a person.
    #[serde(default)]
    pub decided_by_user_id: Option<u64>,
    #[serde(default)]
    pub decided_at_micros: Option<i64>,
    /// What the person added when they agreed or said no.
    #[serde(default)]
    pub decided_note: String,
    #[serde(default)]
    pub replaces_decision_id: Option<String>,
    #[serde(default)]
    pub replaced_by_decision_id: Option<String>,
    pub updated_at_micros: i64,
    pub revision: u64,
}

/// All that one step changes. It is one event, because a command writes one event
/// to a room at most, and because a crash must not leave half of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedDecision {
    pub decision: ProjectDecisionRecord,
    /// The decision that held until now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced: Option<ProjectDecisionRecord>,
    /// The card whose question this answers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<ProjectTaskRecord>,
}

const V1: &[u8] = b"WPD1\0";

fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = V1.to_vec();
    bytes.extend(serde_json::to_vec(value).expect("project decision JSON serialization"));
    bytes
}

pub fn encode_event(saved: &SavedDecision) -> Vec<u8> {
    encode(saved)
}

/// Refuses an event that would write to a second room.
pub fn decode_event(bytes: &[u8]) -> Result<SavedDecision> {
    let saved: SavedDecision = decode(bytes)?;
    let room = &saved.decision.channel_id;
    if saved.replaced.as_ref().is_some_and(|old| old.channel_id != *room) || saved.card.as_ref().is_some_and(|card| card.channel_id != *room) {
        return Err(WabiError::Corrupt {
            location: "project decision projection".into(),
            detail: "one decision names two rooms".into(),
        });
    }
    Ok(saved)
}

fn encode_record(record: &ProjectDecisionRecord) -> Vec<u8> {
    encode(record)
}

pub fn decode_record(bytes: &[u8]) -> Result<ProjectDecisionRecord> {
    decode(bytes)
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    let corrupt = |detail: String| WabiError::Corrupt {
        location: "project decision projection".into(),
        detail,
    };
    let json = bytes
        .strip_prefix(V1)
        .ok_or_else(|| corrupt("unknown project decision format".into()))?;
    serde_json::from_slice(json).map_err(|error| corrupt(error.to_string()))
}

fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

fn encode_key(channel_id: &str, decision_id: &str) -> Vec<u8> {
    let mut key = channel_prefix(channel_id);
    key.extend_from_slice(&(decision_id.len() as u64).to_le_bytes());
    key.extend_from_slice(decision_id.as_bytes());
    key
}

pub struct ProjectDecisionProjection;

impl ProjectDecisionProjection {
    pub fn get(
        state: &ProjectionState,
        channel_id: &str,
        decision_id: &str,
    ) -> Result<Option<ProjectDecisionRecord>> {
        state
            .get(INDEX_NAME, &encode_key(channel_id, decision_id))
            .map(|bytes| decode_record(&bytes))
            .transpose()
    }

    /// Every decision of a Project, the latest change first.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectDecisionRecord>> {
        let mut rows = Vec::new();
        let mut error = None;
        state.prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| {
            match decode_record(value) {
                Ok(row) => rows.push(row),
                Err(err) => error = Some(err),
            }
        });
        if let Some(err) = error {
            return Err(err);
        }
        rows.sort_by(|a, b| {
            b.updated_at_micros
                .cmp(&a.updated_at_micros)
                .then_with(|| a.decision_id.cmp(&b.decision_id))
        });
        Ok(rows)
    }
}

impl Projection for ProjectDecisionProjection {
    fn event_type(&self) -> &str {
        EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let saved = decode_event(&event.payload)?;
        for record in std::iter::once(&saved.decision).chain(&saved.replaced) {
            state.insert(
                INDEX_NAME,
                encode_key(&record.channel_id, &record.decision_id),
                encode_record(record),
                event.commit_seq,
            );
        }
        if let Some(card) = &saved.card {
            project_tasks::store(state, card, event.commit_seq);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn sample(room: &str) -> ProjectDecisionRecord {
        ProjectDecisionRecord {
            decision_id: "decision_a".into(),
            channel_id: room.into(),
            state: DecisionState::Suggested,
            question: "Which beans?".into(),
            answer: "Runner beans".into(),
            reason: "They climb".into(),
            source: String::new(),
            task_id: Some("task_a".into()),
            suggested_by_user_id: 1,
            suggested_by_ai: true,
            created_at_micros: 1,
            decided_by_user_id: None,
            decided_at_micros: None,
            decided_note: String::new(),
            replaces_decision_id: None,
            replaced_by_decision_id: None,
            updated_at_micros: 2,
            revision: 1,
        }
    }

    pub(crate) fn saved(room: &str) -> SavedDecision {
        SavedDecision { decision: sample(room), replaced: None, card: None }
    }

    #[test]
    fn one_event_never_writes_to_two_rooms() {
        let mut two = saved("c");
        two.replaced = Some(sample("c"));
        assert_eq!(decode_event(&encode_event(&two)).unwrap(), two);
        two.replaced = Some(sample("other"));
        assert!(decode_event(&encode_event(&two)).is_err());
    }

    #[test]
    fn a_decision_reads_back_and_a_shorter_older_row_still_does() {
        let row = sample("c");
        assert_eq!(decode_record(&encode_record(&row)).unwrap(), row);
        let mut old = V1.to_vec();
        old.extend(
            serde_json::to_vec(&serde_json::json!({
                "decisionId": "d", "channelId": "c", "state": "approved", "question": "Q", "answer": "A",
                "suggestedByUserId": 1, "createdAtMicros": 1, "updatedAtMicros": 1, "revision": 1
            }))
            .unwrap(),
        );
        assert_eq!(decode_record(&old).unwrap().state, DecisionState::Approved);
        assert!(decode_record(b"{}").is_err());
    }

    #[test]
    fn rooms_do_not_see_each_others_decisions() {
        let state = ProjectionState::new();
        for room in ["c", "cc"] {
            let event = DurableEvent {
                commit_seq: 1,
                stream_id: room.into(),
                event_type: EVENT.into(),
                payload: encode_event(&saved(room)),
            };
            ProjectDecisionProjection.apply(&event, &state).unwrap();
        }
        assert_eq!(ProjectDecisionProjection::list(&state, "c").unwrap().len(), 1);
        assert_eq!(ProjectDecisionProjection::list(&state, "other").unwrap().len(), 0);
    }
}
