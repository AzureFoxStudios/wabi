//! Durable, channel-scoped Project Kanban cards.
use crate::engine::locks::ProjectionState;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use serde::{Deserialize, Serialize};
use std::hash::{DefaultHasher, Hash, Hasher};

pub const INDEX_NAME: &str = "project_tasks";

// A new postcard record type. Future field changes require a versioned decoder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTaskRecord {
    pub task_id: String,
    pub channel_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub priority: String,
    pub due_date_millis: Option<i64>,
    pub assignee_user_id: Option<u64>,
    pub created_by_user_id: u64,
    pub updated_by_user_id: u64,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    pub revision: u64,
    pub is_archived: bool,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub checklist: Vec<ChecklistItem>,
    #[serde(default)]
    pub related_task_ids: Vec<String>,
    #[serde(default)]
    pub human_estimate_minutes: Option<u32>,
    /// Why the card cannot move ("Waiting on live API keys"). Added after V2 shipped: absent in older rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    /// A question that needs a person's answer. Added after V2 shipped: absent in older rows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<TaskDecision>,
    /// Cards of the same Project that have to be finished before this one can start.
    /// Added after V2 shipped: absent in older rows, and left out when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub waits_on_task_ids: Vec<String>,
}

impl ProjectTaskRecord {
    /// Finished, set aside or archived: nothing waits for it any more.
    pub fn is_closed(&self) -> bool {
        closed(self.is_archived, &self.status)
    }
}

fn closed(is_archived: bool, status: &str) -> bool {
    is_archived || matches!(status, "done" | "scrapped" | "archived")
}

/// One saved version of a card without its long texts: enough to say what moved,
/// when and by whom. A busy Project has thousands of versions, and the texts are
/// nearly all of their size.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTaskStep {
    pub task_id: String,
    pub title: String,
    pub status: String,
    pub priority: String,
    pub due_date_millis: Option<i64>,
    pub assignee_user_id: Option<u64>,
    pub updated_by_user_id: u64,
    pub updated_at_micros: i64,
    pub revision: u64,
    pub is_archived: bool,
    pub human_estimate_minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<TaskDecision>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub waits_on_task_ids: Vec<String>,
    /// The same number in two versions: the same description, notes and checklist.
    #[serde(skip)]
    pub texts: u64,
    #[serde(skip)]
    pub created_at_micros: i64,
}

impl ProjectTaskStep {
    /// See [`ProjectTaskRecord::is_closed`].
    pub fn is_closed(&self) -> bool {
        closed(self.is_archived, &self.status)
    }
}

impl From<ProjectTaskRecord> for ProjectTaskStep {
    fn from(card: ProjectTaskRecord) -> Self {
        let checklist: Vec<_> = card.checklist.iter().map(|item| ItemDigest { id: digest(&item.id), title: digest(&item.title), done: item.done }).collect();
        Self {
            texts: texts(digest(&card.description), digest(&card.notes), &checklist),
            created_at_micros: card.created_at_micros,
            task_id: card.task_id,
            title: card.title,
            status: card.status,
            priority: card.priority,
            due_date_millis: card.due_date_millis,
            assignee_user_id: card.assignee_user_id,
            updated_by_user_id: card.updated_by_user_id,
            updated_at_micros: card.updated_at_micros,
            revision: card.revision,
            is_archived: card.is_archived,
            human_estimate_minutes: card.human_estimate_minutes,
            blocked_reason: card.blocked_reason,
            decision: card.decision,
            waits_on_task_ids: card.waits_on_task_ids,
        }
    }
}

/// A text that is only compared: read without keeping it.
#[derive(Default, Hash)]
struct TextDigest(u64);

fn digest(text: &str) -> TextDigest {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    TextDigest(hasher.finish())
}

impl<'de> Deserialize<'de> for TextDigest {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Text;
        impl serde::de::Visitor<'_> for Text {
            type Value = TextDigest;
            fn expecting(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result {
                out.write_str("a text")
            }
            fn visit_str<E>(self, text: &str) -> std::result::Result<TextDigest, E> {
                Ok(digest(text))
            }
        }
        deserializer.deserialize_str(Text)
    }
}

#[derive(Deserialize, Hash)]
struct ItemDigest {
    id: TextDigest,
    title: TextDigest,
    done: bool,
}

fn texts(description: TextDigest, notes: TextDigest, checklist: &[ItemDigest]) -> u64 {
    let mut hasher = DefaultHasher::new();
    (description, notes, checklist).hash(&mut hasher);
    hasher.finish()
}

/// "Needs your call": the question, what happens if nobody answers, and by when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDecision {
    pub question: String,
    #[serde(default)]
    pub fallback: String,
    #[serde(default)]
    pub deadline_millis: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistItem {
    pub id: String,
    pub title: String,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyProjectTaskRecord {
    pub task_id: String,
    pub channel_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub priority: String,
    pub due_date_millis: Option<i64>,
    pub assignee_user_id: Option<u64>,
    pub created_by_user_id: u64,
    pub updated_by_user_id: u64,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    pub revision: u64,
    pub is_archived: bool,
}

const V2: &[u8] = b"WPT2\0";

pub fn encode_record(record: &ProjectTaskRecord) -> Vec<u8> {
    let mut bytes = V2.to_vec();
    bytes.extend(serde_json::to_vec(record).expect("project task JSON serialization"));
    bytes
}

pub fn decode_record(bytes: &[u8]) -> Result<ProjectTaskRecord> {
    let corrupt = |detail: String| WabiError::Corrupt {
        location: "project task projection".into(),
        detail,
    };
    if let Some(json) = bytes.strip_prefix(V2) {
        return serde_json::from_slice(json).map_err(|error| corrupt(error.to_string()));
    }
    let old: LegacyProjectTaskRecord =
        postcard::from_bytes(bytes).map_err(|error| corrupt(error.to_string()))?;
    Ok(ProjectTaskRecord {
        task_id: old.task_id,
        channel_id: old.channel_id,
        title: old.title,
        description: old.description,
        status: old.status,
        priority: old.priority,
        due_date_millis: old.due_date_millis,
        assignee_user_id: old.assignee_user_id,
        created_by_user_id: old.created_by_user_id,
        updated_by_user_id: old.updated_by_user_id,
        created_at_micros: old.created_at_micros,
        updated_at_micros: old.updated_at_micros,
        revision: old.revision,
        is_archived: old.is_archived,
        notes: String::new(),
        checklist: vec![],
        related_task_ids: vec![],
        human_estimate_minutes: None,
        blocked_reason: None,
        decision: None,
        waits_on_task_ids: vec![],
    })
}

/// A stored version without its texts, which are passed over and not kept.
pub fn decode_step(bytes: &[u8]) -> Result<ProjectTaskStep> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Row {
        task_id: String,
        title: String,
        description: TextDigest,
        status: String,
        priority: String,
        due_date_millis: Option<i64>,
        assignee_user_id: Option<u64>,
        updated_by_user_id: u64,
        created_at_micros: i64,
        updated_at_micros: i64,
        revision: u64,
        is_archived: bool,
        notes: Option<TextDigest>,
        #[serde(default)]
        checklist: Vec<ItemDigest>,
        human_estimate_minutes: Option<u32>,
        blocked_reason: Option<String>,
        decision: Option<TaskDecision>,
        #[serde(default)]
        waits_on_task_ids: Vec<String>,
    }
    let Some(json) = bytes.strip_prefix(V2) else { return decode_record(bytes).map(Into::into) };
    let row: Row = serde_json::from_slice(json).map_err(|error| WabiError::Corrupt {
        location: "project task projection".into(),
        detail: error.to_string(),
    })?;
    Ok(ProjectTaskStep {
        texts: texts(row.description, row.notes.unwrap_or_else(|| digest("")), &row.checklist),
        created_at_micros: row.created_at_micros,
        task_id: row.task_id,
        title: row.title,
        status: row.status,
        priority: row.priority,
        due_date_millis: row.due_date_millis,
        assignee_user_id: row.assignee_user_id,
        updated_by_user_id: row.updated_by_user_id,
        updated_at_micros: row.updated_at_micros,
        revision: row.revision,
        is_archived: row.is_archived,
        human_estimate_minutes: row.human_estimate_minutes,
        blocked_reason: row.blocked_reason,
        decision: row.decision,
        waits_on_task_ids: row.waits_on_task_ids,
    })
}

fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

pub fn encode_key(channel_id: &str, task_id: &str) -> Vec<u8> {
    let mut key = channel_prefix(channel_id);
    key.extend_from_slice(&(task_id.len() as u64).to_le_bytes());
    key.extend_from_slice(task_id.as_bytes());
    key
}

pub struct ProjectTaskProjection;

impl ProjectTaskProjection {
    pub fn get_task(
        state: &ProjectionState,
        channel_id: &str,
        task_id: &str,
    ) -> Result<Option<ProjectTaskRecord>> {
        state
            .get(INDEX_NAME, &encode_key(channel_id, task_id))
            .map(|bytes| decode_record(&bytes))
            .transpose()
    }

    /// Every saved version of every card, in the order they were saved.
    pub fn history(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectTaskStep>> {
        let mut steps = Vec::new();
        let mut error = None;
        state.prefix_scan(
            "project_task_history",
            &channel_prefix(channel_id),
            |_key, bytes| match decode_step(bytes) {
                Ok(step) => steps.push(step),
                Err(err) => error = Some(err),
            },
        );
        if let Some(err) = error {
            return Err(err);
        }
        steps.sort_by_key(|step| step.updated_at_micros);
        Ok(steps)
    }

    pub fn list_tasks(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectTaskRecord>> {
        let mut tasks = Self::cards(state, channel_id, decode_record)?;
        tasks.sort_by(|a, b| (a.created_at_micros, &a.task_id).cmp(&(b.created_at_micros, &b.task_id)));
        Ok(tasks)
    }

    /// The same cards in the same order, without their texts.
    pub fn list_steps(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectTaskStep>> {
        let mut tasks = Self::cards(state, channel_id, decode_step)?;
        tasks.sort_by(|a, b| (a.created_at_micros, &a.task_id).cmp(&(b.created_at_micros, &b.task_id)));
        Ok(tasks)
    }

    fn cards<T>(state: &ProjectionState, channel_id: &str, decode: fn(&[u8]) -> Result<T>) -> Result<Vec<T>> {
        let mut cards = Ok(Vec::new());
        state.prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| match (decode(value), &mut cards) {
            (Ok(card), Ok(list)) => list.push(card),
            (Err(error), _) => cards = Err(error),
            _ => {}
        });
        cards
    }
}

/// Keeps a card as it is now, and this version of it. An answer to the card's
/// question arrives inside the decision's own event and is stored through here too.
pub(super) fn store(state: &ProjectionState, record: &ProjectTaskRecord, commit_seq: u64) {
    let key = encode_key(&record.channel_id, &record.task_id);
    let mut history_key = key.clone();
    history_key.extend(record.revision.to_be_bytes());
    state.insert(INDEX_NAME, key, encode_record(record), commit_seq);
    state.insert("project_task_history", history_key, encode_record(record), commit_seq);
}

impl Projection for ProjectTaskProjection {
    fn event_type(&self) -> &str {
        "project_task_created"
    }

    fn event_types(&self) -> Vec<&str> {
        vec!["project_task_created", "project_task_updated"]
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        store(state, &decode_record(&event.payload)?, event.commit_seq);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> ProjectTaskRecord {
        ProjectTaskRecord {
            task_id: "t".into(),
            channel_id: "c".into(),
            title: "Book the coach".into(),
            description: String::new(),
            status: "todo".into(),
            priority: "high".into(),
            due_date_millis: None,
            assignee_user_id: None,
            created_by_user_id: 1,
            updated_by_user_id: 1,
            created_at_micros: 1,
            updated_at_micros: 2,
            revision: 1,
            is_archived: false,
            notes: String::new(),
            checklist: vec![],
            related_task_ids: vec![],
            human_estimate_minutes: None,
            blocked_reason: None,
            decision: None,
            waits_on_task_ids: vec![],
        }
    }

    #[test]
    fn rows_written_before_blocked_reason_and_decision_still_decode() {
        // A V2 row exactly as the previous release wrote it: no blockedReason, no decision keys.
        let mut bytes = V2.to_vec();
        bytes.extend(
            serde_json::to_vec(&serde_json::json!({
                "taskId": "t", "channelId": "c", "title": "Old", "description": "", "status": "todo",
                "priority": "low", "dueDateMillis": null, "assigneeUserId": null,
                "createdByUserId": 1, "updatedByUserId": 1, "createdAtMicros": 1, "updatedAtMicros": 2,
                "revision": 3, "isArchived": false, "notes": "", "checklist": [], "relatedTaskIds": [],
                "humanEstimateMinutes": null
            }))
            .unwrap(),
        );
        let row = decode_record(&bytes).unwrap();
        assert_eq!(row.title, "Old");
        assert_eq!(row.blocked_reason, None);
        assert_eq!(row.decision, None);
        assert!(row.waits_on_task_ids.is_empty());
    }

    #[test]
    fn plain_cards_serialize_without_the_new_keys_so_older_binaries_read_them() {
        let json = String::from_utf8(encode_record(&base())[V2.len()..].to_vec()).unwrap();
        assert!(!json.contains("blockedReason"));
        assert!(!json.contains("decision"));
        assert!(!json.contains("waitsOn"));
    }

    #[test]
    fn blocked_reason_and_decision_round_trip() {
        let mut record = base();
        record.blocked_reason = Some("Waiting on live API keys".into());
        record.decision = Some(TaskDecision {
            question: "Switch Stripe to live mode?".into(),
            fallback: "Stay in test mode".into(),
            deadline_millis: Some(1_700_000_000_000),
        });
        record.waits_on_task_ids = vec!["other".into()];
        let back = decode_record(&encode_record(&record)).unwrap();
        assert_eq!(back, record);
    }

    #[test]
    fn a_step_is_the_version_without_its_texts() {
        let mut full = base();
        full.description = "Seats for 40\nand a \"quiet\" driver".into();
        full.notes = "Asked twice".into();
        full.checklist = vec![ChecklistItem { id: "a".into(), title: "Call".into(), done: false }];
        full.human_estimate_minutes = Some(90);
        full.blocked_reason = Some("Rain".into());
        full.decision = Some(TaskDecision { question: "Which one?".into(), fallback: String::new(), deadline_millis: None });
        full.waits_on_task_ids = vec!["other".into()];
        let step = decode_step(&encode_record(&full)).unwrap();
        assert_eq!(step, ProjectTaskStep::from(full.clone()), "read from the row or made from the card: the same");
        assert_eq!(step.created_at_micros, full.created_at_micros);
        assert_eq!((step.title.as_str(), step.human_estimate_minutes, step.is_closed()), ("Book the coach", Some(90), false));
        let sent = serde_json::to_string(&step).unwrap();
        assert!(!sent.contains("Seats") && !sent.contains("Asked") && !sent.contains("texts"));

        let same = |change: &dyn Fn(&mut ProjectTaskRecord)| {
            let mut other = full.clone();
            change(&mut other);
            decode_step(&encode_record(&other)).unwrap().texts == step.texts
        };
        assert!(same(&|card| card.status = "done".into()));
        assert!(!same(&|card| card.description.push('!')));
        assert!(!same(&|card| card.notes.clear()));
        assert!(!same(&|card| card.checklist[0].done = true));
        // Text that moves from one field to the other is a change as well.
        assert!(!same(&|card| std::mem::swap(&mut card.description, &mut card.notes)));
    }

    #[test]
    fn a_step_of_a_row_from_before_v2_is_read_as_well() {
        let card = base();
        let old = LegacyProjectTaskRecord {
            task_id: card.task_id.clone(), channel_id: card.channel_id.clone(), title: card.title.clone(), description: card.description.clone(),
            status: card.status.clone(), priority: card.priority.clone(), due_date_millis: None, assignee_user_id: None, created_by_user_id: 1,
            updated_by_user_id: 1, created_at_micros: 1, updated_at_micros: 2, revision: 1, is_archived: false,
        };
        assert_eq!(decode_step(&postcard::to_allocvec(&old).unwrap()).unwrap(), ProjectTaskStep::from(card));
        assert!(decode_step(b"WPT2\0{\"taskId\":1}").is_err());
    }
}
