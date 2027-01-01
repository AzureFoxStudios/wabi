//! Saves work that waits for a look and what was said about it.
use wabidb::{
    error::WabiError,
    projections::project_reviews::{
        encode_record, ProjectReviewProjection, ProjectReviewRecord, ReviewCheck, ReviewItem, ReviewKind, ReviewState, Verdict, VerdictKind, EVENT,
    },
};

use super::{now_micros, WdbAdapter};

/// How many verdicts one review keeps.
const MOST_VERDICTS: usize = 200;

/// What is shown for a look: the same for a first time and for a new round.
#[derive(Debug, Clone)]
pub struct ReviewWork {
    pub title: String,
    pub kind: ReviewKind,
    pub summary: String,
    pub items: Vec<ReviewItem>,
    pub checks: Vec<ReviewCheck>,
    pub task_id: Option<String>,
}

#[derive(Debug)]
pub enum ReviewWriteError {
    Storage(WabiError),
    NotFound,
    /// Somebody was faster, or it is already over.
    Changed(&'static str),
    Invalid(&'static str),
    Forbidden(&'static str),
}

impl From<WabiError> for ReviewWriteError {
    fn from(error: WabiError) -> Self {
        Self::Storage(error)
    }
}

const CHANGED: &str = "This review changed; reload to see what was said";
const OVER: &str = "This review is over. Ask for a new round to have it looked at again";

impl WdbAdapter {
    pub fn list_project_reviews(&self, channel_id: &str) -> wabidb::error::Result<Vec<ProjectReviewRecord>> {
        ProjectReviewProjection::list(&self.engine.projection_state(), channel_id)
    }

    pub fn get_project_review(&self, channel_id: &str, id: &str) -> wabidb::error::Result<Option<ProjectReviewRecord>> {
        ProjectReviewProjection::get(&self.engine.projection_state(), channel_id, id)
    }

    /// The same `review_id` with the same work gives the stored record back, so a
    /// request whose answer got lost can be sent again.
    pub async fn ask_project_review(&self, channel_id: &str, review_id: &str, work: ReviewWork, actor: u64, actor_is_ai: bool) -> Result<ProjectReviewRecord, ReviewWriteError> {
        let _guard = self.project_task_write.lock().await;
        if let Some(existing) = self.get_project_review(channel_id, review_id)? {
            let same = existing.asked_by_user_id == actor
                && existing.title == work.title
                && existing.kind == work.kind
                && existing.task_id == work.task_id
                && existing.summary == work.summary
                && existing.items == work.items
                && existing.checks == work.checks;
            return if same { Ok(existing) } else { Err(ReviewWriteError::Changed("This operationId was used for another review")) };
        }
        self.require_card(channel_id, &work)?;
        let now = now_micros();
        let record = ProjectReviewRecord {
            review_id: review_id.to_owned(),
            channel_id: channel_id.to_owned(),
            title: work.title,
            kind: work.kind,
            state: ReviewState::Open,
            summary: work.summary,
            items: work.items,
            checks: work.checks,
            task_id: work.task_id,
            asked_by_user_id: actor,
            asked_by_ai: actor_is_ai,
            round: 1,
            verdicts: vec![],
            created_at_micros: now,
            updated_at_micros: now,
            revision: 1,
            went_in_with: None,
        };
        self.save_review("ask_project_review", actor, record).await
    }

    /// The work came back changed. What was said about the last round stays
    /// readable and counts for that round only. An AI can do this for work it
    /// brought itself, a person for any.
    pub async fn renew_project_review(&self, channel_id: &str, review_id: &str, expected_revision: u64, work: ReviewWork, actor: u64, actor_is_ai: bool) -> Result<ProjectReviewRecord, ReviewWriteError> {
        let _guard = self.project_task_write.lock().await;
        let mut record = self.current(channel_id, review_id, expected_revision)?;
        if actor_is_ai && record.asked_by_user_id != actor {
            return Err(ReviewWriteError::Forbidden("An AI account can only bring back work it asked a review for itself"));
        }
        self.require_card(channel_id, &work)?;
        record.title = work.title;
        record.kind = work.kind;
        record.summary = work.summary;
        record.items = work.items;
        record.checks = work.checks;
        record.task_id = work.task_id;
        record.round += 1;
        record.state = ReviewState::Open;
        record.went_in_with = None;
        self.save_changed("renew_project_review", actor, record).await
    }

    /// Only a person's word changes the state. An AI's is kept as advice, and
    /// none may judge work it brought itself.
    pub async fn judge_project_review(&self, channel_id: &str, review_id: &str, expected_revision: u64, verdict: VerdictKind, note: String, actor: u64, actor_is_ai: bool) -> Result<ProjectReviewRecord, ReviewWriteError> {
        let _guard = self.project_task_write.lock().await;
        let mut record = self.current(channel_id, review_id, expected_revision)?;
        if verdict != VerdictKind::Comment && record.state == ReviewState::Withdrawn {
            return Err(ReviewWriteError::Changed(OVER));
        }
        if actor_is_ai && verdict != VerdictKind::Comment && record.asked_by_user_id == actor {
            return Err(ReviewWriteError::Forbidden("An AI account cannot judge work it brought itself"));
        }
        if record.verdicts.len() >= MOST_VERDICTS {
            return Err(ReviewWriteError::Invalid("This review has too many comments; ask for a new one"));
        }
        if !actor_is_ai {
            match verdict {
                VerdictKind::Approve => record.state = ReviewState::Approved,
                VerdictKind::RequestChanges => record.state = ReviewState::ChangesRequested,
                VerdictKind::Comment => {}
            }
        }
        record.verdicts.push(Verdict { user_id: actor, by_ai: actor_is_ai, verdict, note, round: record.round, at_micros: now_micros() });
        self.save_changed("judge_project_review", actor, record).await
    }

    /// Nobody has to look at it any more: whoever asked takes it back, or the work went in, and
    /// `went_in_with` says with what. An AI can't say so while a person wants something changed.
    pub async fn withdraw_project_review(&self, channel_id: &str, review_id: &str, expected_revision: u64, went_in_with: Option<String>, actor: u64, actor_is_ai: bool) -> Result<ProjectReviewRecord, ReviewWriteError> {
        let _guard = self.project_task_write.lock().await;
        let mut record = self.current(channel_id, review_id, expected_revision)?;
        if actor_is_ai && record.asked_by_user_id != actor {
            return Err(ReviewWriteError::Forbidden("An AI account can only take back a review it asked for itself"));
        }
        if went_in_with.is_some() {
            if record.state == ReviewState::Withdrawn {
                return Err(ReviewWriteError::Changed(OVER));
            }
            if actor_is_ai && record.state == ReviewState::ChangesRequested {
                return Err(ReviewWriteError::Forbidden("A person asked for changes here. Bring the work back with them first"));
            }
            record.went_in_with = went_in_with;
        }
        record.state = ReviewState::Withdrawn;
        self.save_changed("withdraw_project_review", actor, record).await
    }

    fn current(&self, channel_id: &str, review_id: &str, expected_revision: u64) -> Result<ProjectReviewRecord, ReviewWriteError> {
        let record = self.get_project_review(channel_id, review_id)?.ok_or(ReviewWriteError::NotFound)?;
        if record.revision != expected_revision {
            return Err(ReviewWriteError::Changed(CHANGED));
        }
        Ok(record)
    }

    fn require_card(&self, channel_id: &str, work: &ReviewWork) -> Result<(), ReviewWriteError> {
        match &work.task_id {
            Some(id) if self.get_project_task(channel_id, id)?.is_none() => Err(ReviewWriteError::Invalid("The card must belong to this Project")),
            _ => Ok(()),
        }
    }

    async fn save_changed(&self, command: &str, actor: u64, mut record: ProjectReviewRecord) -> Result<ProjectReviewRecord, ReviewWriteError> {
        record.revision += 1;
        record.updated_at_micros = now_micros();
        self.save_review(command, actor, record).await
    }

    async fn save_review(&self, command: &str, actor: u64, record: ProjectReviewRecord) -> Result<ProjectReviewRecord, ReviewWriteError> {
        self.run(actor, command, record.channel_id.clone(), EVENT, 6, encode_record(&record), true, None).await?;
        Ok(record)
    }
}
