//! Rules of a Project: when something happens, one card is made. The rule, what it
//! did lately and the card it makes are one event, so nothing is made twice after a
//! crash and nothing is made without a trace.
use crate::engine::locks::ProjectionState;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::project_tasks::{self, ProjectTaskRecord};
use serde::{Deserialize, Serialize};

pub const INDEX_NAME: &str = "project_rules";
pub const EVENT: &str = "project_rule_saved";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleState {
    /// An idea. It does nothing until a person turns it on.
    Suggested,
    On,
    Off,
    Deleted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum RuleTrigger {
    /// `weekdays`: 0 is Monday. The offset is the one of whoever set the time.
    Schedule { weekdays: Vec<u8>, minute_of_day: u16, utc_offset_minutes: i16 },
    /// Empty words: every card.
    CardFinished {
        #[serde(default)]
        title_has: String,
    },
    /// The last card that another one waited for is closed.
    CardReady,
    CardDue { days_before: u8 },
    ReviewApproved,
    ReviewChangesRequested,
    DecisionAgreed,
    /// Somebody fills in the questions.
    Form { questions: Vec<FormQuestion> },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormQuestion {
    pub label: String,
    #[serde(default)]
    pub required: bool,
}

/// The card that a rule makes. `{title}` stands for what set the rule off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleCard {
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub priority: String,
    #[serde(default)]
    pub assignee_user_id: Option<u64>,
    #[serde(default)]
    pub due_in_days: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleOutcome {
    Made,
    /// The rule had done enough for one day.
    TooMany,
    /// Whoever turned it on may not write here any more; the rule went off.
    NoRight,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleRun {
    /// What set it off. The same cause never counts twice.
    pub cause: String,
    pub at_micros: i64,
    pub outcome: RuleOutcome,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub title: String,
    /// Who filled in the form.
    #[serde(default)]
    pub by_user_id: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRuleRecord {
    pub rule_id: String,
    pub channel_id: String,
    pub name: String,
    pub state: RuleState,
    pub trigger: RuleTrigger,
    pub card: RuleCard,
    pub made_by_user_id: u64,
    #[serde(default)]
    pub made_by_ai: bool,
    /// The rule acts with this person's rights.
    #[serde(default)]
    pub turned_on_by_user_id: Option<u64>,
    /// Nothing before this moment sets it off.
    #[serde(default)]
    pub since_micros: i64,
    /// The latest first.
    #[serde(default)]
    pub runs: Vec<RuleRun>,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    /// Of what people set. A run does not change it.
    pub revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRule {
    pub rule: ProjectRuleRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<ProjectTaskRecord>,
}

const V1: &[u8] = b"WPU1\0";

fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    let mut bytes = V1.to_vec();
    bytes.extend(serde_json::to_vec(value).expect("project rule JSON serialization"));
    bytes
}

fn corrupt(detail: String) -> WabiError {
    WabiError::Corrupt { location: "project rule projection".into(), detail }
}

fn decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    let json = bytes.strip_prefix(V1).ok_or_else(|| corrupt("unknown project rule format".into()))?;
    serde_json::from_slice(json).map_err(|error| corrupt(error.to_string()))
}

pub fn encode_event(saved: &SavedRule) -> Vec<u8> {
    encode(saved)
}

/// Refuses an event that would write to a second room.
pub fn decode_event(bytes: &[u8]) -> Result<SavedRule> {
    let saved: SavedRule = decode(bytes)?;
    if saved.card.as_ref().is_some_and(|card| card.channel_id != saved.rule.channel_id) {
        return Err(corrupt("a rule makes a card in another room".into()));
    }
    Ok(saved)
}

pub fn decode_record(bytes: &[u8]) -> Result<ProjectRuleRecord> {
    decode(bytes)
}

fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

fn encode_key(channel_id: &str, rule_id: &str) -> Vec<u8> {
    let mut key = channel_prefix(channel_id);
    key.extend_from_slice(&(rule_id.len() as u64).to_le_bytes());
    key.extend_from_slice(rule_id.as_bytes());
    key
}

pub struct ProjectRuleProjection;

impl ProjectRuleProjection {
    pub fn get(state: &ProjectionState, channel_id: &str, rule_id: &str) -> Result<Option<ProjectRuleRecord>> {
        state.get(INDEX_NAME, &encode_key(channel_id, rule_id)).map(|bytes| decode_record(&bytes)).transpose()
    }

    /// The rules of a Project that are not deleted, the oldest first.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectRuleRecord>> {
        let mut rows = Vec::new();
        let mut error = None;
        state.prefix_scan(INDEX_NAME, &channel_prefix(channel_id), |_key, value| match decode_record(value) {
            Ok(row) => rows.push(row),
            Err(err) => error = Some(err),
        });
        if let Some(err) = error {
            return Err(err);
        }
        rows.retain(|row: &ProjectRuleRecord| row.state != RuleState::Deleted);
        rows.sort_by(|a, b| a.created_at_micros.cmp(&b.created_at_micros).then_with(|| a.rule_id.cmp(&b.rule_id)));
        Ok(rows)
    }

    /// Every rule that is on, in all Projects. One that cannot be read is left out,
    /// so that it does not stop the others.
    pub fn all_on(state: &ProjectionState) -> Vec<ProjectRuleRecord> {
        let mut rows = Vec::new();
        state.for_each(INDEX_NAME, |_key, value| {
            rows.extend(decode_record(value).ok().filter(|row| row.state == RuleState::On));
        });
        rows
    }
}

impl Projection for ProjectRuleProjection {
    fn event_type(&self) -> &str {
        EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let saved = decode_event(&event.payload)?;
        let record = &saved.rule;
        state.insert(INDEX_NAME, encode_key(&record.channel_id, &record.rule_id), encode(record), event.commit_seq);
        if let Some(card) = &saved.card {
            project_tasks::store(state, card, event.commit_seq);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn saved(room: &str) -> SavedRule {
        SavedRule {
            rule: ProjectRuleRecord {
                rule_id: "rule_a".into(),
                channel_id: room.into(),
                name: "Bins".into(),
                state: RuleState::On,
                trigger: RuleTrigger::Schedule { weekdays: vec![0, 3], minute_of_day: 480, utc_offset_minutes: 420 },
                card: RuleCard { title: "Put out the bins".into(), description: String::new(), priority: "medium".into(), assignee_user_id: None, due_in_days: Some(1) },
                made_by_user_id: 1,
                made_by_ai: false,
                turned_on_by_user_id: Some(1),
                since_micros: 1,
                runs: vec![RuleRun { cause: "schedule:5".into(), at_micros: 5, outcome: RuleOutcome::Made, task_id: Some("task_auto_a".into()), title: String::new(), by_user_id: None }],
                created_at_micros: 1,
                updated_at_micros: 1,
                revision: 1,
            },
            card: None,
        }
    }

    #[test]
    fn a_rule_reads_back_with_every_kind_of_trigger() {
        for trigger in [
            RuleTrigger::Schedule { weekdays: vec![6], minute_of_day: 1, utc_offset_minutes: -210 },
            RuleTrigger::CardFinished { title_has: "roof".into() },
            RuleTrigger::CardReady,
            RuleTrigger::CardDue { days_before: 2 },
            RuleTrigger::ReviewApproved,
            RuleTrigger::ReviewChangesRequested,
            RuleTrigger::DecisionAgreed,
            RuleTrigger::Form { questions: vec![FormQuestion { label: "Where?".into(), required: true }] },
        ] {
            let mut row = saved("c");
            row.rule.trigger = trigger;
            assert_eq!(decode_event(&encode_event(&row)).unwrap(), row);
        }
        let text = serde_json::to_string(&saved("c").rule.trigger).unwrap();
        assert_eq!(text, r#"{"kind":"schedule","weekdays":[0,3],"minuteOfDay":480,"utcOffsetMinutes":420}"#);
        assert!(decode_event(b"{}").is_err());
    }
}
