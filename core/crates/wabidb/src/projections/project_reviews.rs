//! Work that waits for somebody to look at it: a change, a picture, a build or a
//! page, what was checked, and what each person or AI said about it.
//!
//! A verdict belongs to one round. When the work comes back changed, a new round
//! begins and an earlier approval no longer counts for it.
use crate::engine::locks::ProjectionState;
use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use serde::{Deserialize, Serialize};

pub const INDEX_NAME: &str = "project_reviews";
pub const EVENT: &str = "project_review_saved";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewState {
    /// Waits for a person.
    Open,
    /// A person approved this round.
    Approved,
    /// A person asked for changes in this round.
    ChangesRequested,
    /// Taken back by whoever asked, or by a person of the Project.
    Withdrawn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewKind {
    Change,
    Artwork,
    Build,
    Document,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemRole {
    Before,
    After,
    #[default]
    Reference,
}

/// A place in this Project's Lore files. The revision is kept with it, so it stays
/// clear what was reviewed after the file moved on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LorePlace {
    pub path: String,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub start_line: Option<u32>,
    #[serde(default)]
    pub end_line: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    pub label: String,
    #[serde(default)]
    pub role: ItemRole,
    /// A web address or a file of this server. Empty when `lore` says where it is.
    #[serde(default)]
    pub link: String,
    #[serde(default)]
    pub lore: Option<LorePlace>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckResult {
    Passed,
    Failed,
    /// Said openly, so that nobody takes silence for a pass.
    NotRun,
}

/// What whoever asks says they checked. Wabi did not run it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCheck {
    pub name: String,
    pub result: CheckResult,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VerdictKind {
    Approve,
    RequestChanges,
    Comment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    pub user_id: u64,
    /// An AI's verdict is advice. It never changes the state.
    pub by_ai: bool,
    pub verdict: VerdictKind,
    #[serde(default)]
    pub note: String,
    pub round: u32,
    pub at_micros: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectReviewRecord {
    pub review_id: String,
    pub channel_id: String,
    pub title: String,
    pub kind: ReviewKind,
    pub state: ReviewState,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub items: Vec<ReviewItem>,
    #[serde(default)]
    pub checks: Vec<ReviewCheck>,
    #[serde(default)]
    pub task_id: Option<String>,
    pub asked_by_user_id: u64,
    #[serde(default)]
    pub asked_by_ai: bool,
    pub round: u32,
    #[serde(default)]
    pub verdicts: Vec<Verdict>,
    pub created_at_micros: i64,
    pub updated_at_micros: i64,
    pub revision: u64,
    /// The work was taken over, and this says with what, such as "commit 1a2b3c4". The state is
    /// `Withdrawn` then: an older program reads the row, and sees that nobody has to look any more.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub went_in_with: Option<String>,
}

const V1: &[u8] = b"WPR1\0";

pub fn encode_record(record: &ProjectReviewRecord) -> Vec<u8> {
    let mut bytes = V1.to_vec();
    bytes.extend(serde_json::to_vec(record).expect("project review JSON serialization"));
    bytes
}

pub fn decode_record(bytes: &[u8]) -> Result<ProjectReviewRecord> {
    let corrupt = |detail: String| WabiError::Corrupt {
        location: "project review projection".into(),
        detail,
    };
    let json = bytes
        .strip_prefix(V1)
        .ok_or_else(|| corrupt("unknown project review format".into()))?;
    serde_json::from_slice(json).map_err(|error| corrupt(error.to_string()))
}

fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key
}

fn encode_key(channel_id: &str, review_id: &str) -> Vec<u8> {
    let mut key = channel_prefix(channel_id);
    key.extend_from_slice(&(review_id.len() as u64).to_le_bytes());
    key.extend_from_slice(review_id.as_bytes());
    key
}

pub struct ProjectReviewProjection;

impl ProjectReviewProjection {
    pub fn get(state: &ProjectionState, channel_id: &str, review_id: &str) -> Result<Option<ProjectReviewRecord>> {
        state
            .get(INDEX_NAME, &encode_key(channel_id, review_id))
            .map(|bytes| decode_record(&bytes))
            .transpose()
    }

    /// Every review of a Project, the latest change first.
    pub fn list(state: &ProjectionState, channel_id: &str) -> Result<Vec<ProjectReviewRecord>> {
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
                .then_with(|| a.review_id.cmp(&b.review_id))
        });
        Ok(rows)
    }
}

impl Projection for ProjectReviewProjection {
    fn event_type(&self) -> &str {
        EVENT
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let record = decode_record(&event.payload)?;
        state.insert(
            INDEX_NAME,
            encode_key(&record.channel_id, &record.review_id),
            encode_record(&record),
            event.commit_seq,
        );
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn sample(room: &str) -> ProjectReviewRecord {
        ProjectReviewRecord {
            review_id: "review_a".into(),
            channel_id: room.into(),
            title: "Bed plan".into(),
            kind: ReviewKind::Artwork,
            state: ReviewState::Open,
            summary: "Two beds instead of three".into(),
            items: vec![ReviewItem {
                label: "Plan".into(),
                role: ItemRole::After,
                link: String::new(),
                lore: Some(LorePlace { path: "plan.txt".into(), revision: "r2".into(), start_line: Some(1), end_line: Some(9) }),
            }],
            checks: vec![ReviewCheck { name: "Measured".into(), result: CheckResult::NotRun, note: String::new() }],
            task_id: None,
            asked_by_user_id: 1,
            asked_by_ai: true,
            round: 1,
            verdicts: vec![Verdict { user_id: 2, by_ai: false, verdict: VerdictKind::Comment, note: "Nice".into(), round: 1, at_micros: 2 }],
            created_at_micros: 1,
            updated_at_micros: 2,
            revision: 2,
            went_in_with: None,
        }
    }

    #[test]
    fn a_review_reads_back_and_a_shorter_older_row_still_does() {
        let row = sample("c");
        assert_eq!(decode_record(&encode_record(&row)).unwrap(), row);
        let ended = ProjectReviewRecord { went_in_with: Some("commit 1a2b3c4".into()), ..row };
        assert_eq!(decode_record(&encode_record(&ended)).unwrap(), ended);
        let mut old = V1.to_vec();
        old.extend(
            serde_json::to_vec(&serde_json::json!({
                "reviewId": "r", "channelId": "c", "title": "T", "kind": "build", "state": "changes_requested",
                "askedByUserId": 1, "round": 1, "createdAtMicros": 1, "updatedAtMicros": 1, "revision": 1
            }))
            .unwrap(),
        );
        let old = decode_record(&old).unwrap();
        assert_eq!((old.state, old.went_in_with), (ReviewState::ChangesRequested, None));
        assert!(decode_record(b"{}").is_err());
    }
}
