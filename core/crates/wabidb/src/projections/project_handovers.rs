//! A card on its way from one holder to the next: who offers it, to whom, what is
//! done and what is left, and whether somebody took it. Until it is taken the card
//! stays with whoever offers it.
use crate::engine::locks::ProjectionState;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::project_tasks::{self, ProjectTaskRecord};
use serde::{Deserialize, Serialize};

pub const INDEX_NAME: &str = "project_handovers";
pub const EVENT: &str = "project_handover_saved";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoverState {
    /// Nobody took it yet. That it was sent does not mean that it was read.
    Offered,
    Accepted,
    Declined,
    TakenBack,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectHandoverRecord {
    pub handover_id: String,
    pub channel_id: String,
    pub task_id: String,
    pub state: HandoverState,
    pub from_user_id: u64,
    #[serde(default)]
    pub from_ai: bool,
    /// `None`: whoever wants it.
    #[serde(default)]
    pub to_user_id: Option<u64>,
    #[serde(default)]
    pub done: String,
    #[serde(default)]
    pub left: String,
    #[serde(default)]
    pub answered_by_user_id: Option<u64>,
    #[serde(default)]
    pub answer: String,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    pub revision: u64,
}

/// One event, so that a taken card and its new holder are never saved apart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedHandover {
    pub handover: ProjectHandoverRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<ProjectTaskRecord>,
}

const V1: &[u8] = b"WPH1\0";

fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = V1.to_vec();
    bytes.extend(serde_json::to_vec(value).expect("project handover JSON serialization"));
    bytes
}

fn corrupt(detail: String) -> WabiError {
    WabiError::Corrupt { location: "project handover projection".into(), detail }
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    let json = bytes.strip_prefix(V1).ok_or_else(|| corrupt("unknown project handover format".into()))?;
    serde_json::from_slice(json).map_err(|error| corrupt(error.to_string()))
}

pub fn encode_event(saved: &SavedHandover) -> Vec<u8> {
    encode(saved)
}

/// Refuses an event that would write to a second room.
pub fn decode_event(bytes: &[u8]) -> Result<SavedHandover> {
    let saved: SavedHandover = decode(bytes)?;
    if saved.card.as_ref().is_some_and(|card| card.channel_id != saved.handover.channel_id || card.task_id != saved.handover.task_id) {
        return Err(corrupt("a handover names another card".into()));
    }
    Ok(saved)
}

pub fn decode_record(bytes: &[u8]) -> Result<ProjectHandoverRecord> {
    decode(bytes)
}

fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

fn encode_key(channel_id: &str, handover_id: &str) -> Vec<u8> {
    let mut key = channel_prefix(channel_id);
    key.extend_from_slice(&(handover_id.len() as u64).to_le_bytes());
    key.extend_from_slice(handover_id.as_bytes());
    key
}

pub struct ProjectHandoverProjection;

impl ProjectHandoverProjection {
    pub fn get(state: &ProjectionState, channel_id: &str, handover_id: &str) -> Result<Option<ProjectHandoverRecord>> {
        state.get(INDEX_NAME, &encode_key(channel_id, handover_id)).map(|bytes| decode_record(&bytes)).transpose()
    }

    /// Every handover of a Project, the latest change first.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectHandoverRecord>> {
        let mut rows = Vec::new();
        let mut error = None;
        state.prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| match decode_record(value) {
            Ok(row) => rows.push(row),
            Err(err) => error = Some(err),
        });
        if let Some(err) = error {
            return Err(err);
        }
        rows.sort_by(|a, b| b.updated_at_micros.cmp(&a.updated_at_micros).then_with(|| a.handover_id.cmp(&b.handover_id)));
        Ok(rows)
    }
}

impl Projection for ProjectHandoverProjection {
    fn event_type(&self) -> &str {
        EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let saved = decode_event(&event.payload)?;
        let record = &saved.handover;
        state.insert(INDEX_NAME, encode_key(&record.channel_id, &record.handover_id), encode(record), event.commit_seq);
        if let Some(card) = &saved.card {
            project_tasks::store(state, card, event.commit_seq);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn saved(room: &str) -> SavedHandover {
        SavedHandover {
            handover: ProjectHandoverRecord {
                handover_id: "handover_a".into(),
                channel_id: room.into(),
                task_id: "task_a".into(),
                state: HandoverState::Offered,
                from_user_id: 1,
                from_ai: true,
                to_user_id: None,
                done: "Dug the bed".into(),
                left: "Sow it".into(),
                answered_by_user_id: None,
                answer: String::new(),
                created_at_micros: 1,
                updated_at_micros: 1,
                revision: 1,
            },
            card: None,
        }
    }

    #[test]
    fn a_handover_reads_back_and_a_shorter_older_row_still_does() {
        let row = saved("c");
        assert_eq!(decode_event(&encode_event(&row)).unwrap(), row);
        let mut old = V1.to_vec();
        old.extend(
            serde_json::to_vec(&serde_json::json!({
                "handoverId": "h", "channelId": "c", "taskId": "t", "state": "taken_back", "fromUserId": 1,
                "createdAtMicros": 1, "updatedAtMicros": 1, "revision": 1
            }))
            .unwrap(),
        );
        assert_eq!(decode_record(&old).unwrap().state, HandoverState::TakenBack);
        assert!(decode_event(b"{}").is_err());
    }
}
