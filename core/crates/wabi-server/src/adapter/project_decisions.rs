//! Saves what a Project decided. Agreeing on something can change up to three
//! records (the decision, the one it replaces, and the card that asked), and they
//! are saved as one event: after a crash either all of them changed or none.
use wabidb::{
    error::WabiError,
    projections::{
        project_decisions::{encode_event, DecisionState, ProjectDecisionProjection, ProjectDecisionRecord, SavedDecision, EVENT},
        project_tasks::ProjectTaskRecord,
    },
};

use super::{now_micros, WdbAdapter};

pub struct NewDecision {
    pub question: String,
    pub answer: String,
    pub reason: String,
    pub source: String,
    pub task_id: Option<String>,
    pub replaces_decision_id: Option<String>,
    /// A person agrees with it in the same step.
    pub approve: bool,
    /// It answers the question that is open on `task_id`, in these very words.
    pub answers_card: bool,
}

#[derive(Debug)]
pub enum DecisionWriteError {
    Storage(WabiError),
    NotFound,
    /// Somebody was faster.
    Changed(&'static str),
    Invalid(&'static str),
}

impl From<WabiError> for DecisionWriteError {
    fn from(error: WabiError) -> Self {
        Self::Storage(error)
    }
}

const DECIDED_ALREADY: &str = "Somebody has already decided this; reload to see what they said";
const QUESTION_CHANGED: &str = "The question on this card changed or was answered; reload to see it";
const REPLACED_ALREADY: &str = "The decision this one replaces no longer holds; reload to see what does";

impl WdbAdapter {
    pub fn list_project_decisions(&self, channel_id: &str) -> wabidb::error::Result<Vec<ProjectDecisionRecord>> {
        ProjectDecisionProjection::list(&self.engine.projection_state(), channel_id)
    }

    pub fn get_project_decision(&self, channel_id: &str, id: &str) -> wabidb::error::Result<Option<ProjectDecisionRecord>> {
        ProjectDecisionProjection::get(&self.engine.projection_state(), channel_id, id)
    }

    /// The same `decision_id` with the same words gives the stored record back, so
    /// a request whose answer got lost can be sent again.
    pub async fn create_project_decision(
        &self,
        channel_id: &str,
        decision_id: &str,
        new: NewDecision,
        actor: u64,
        actor_is_ai: bool,
    ) -> Result<ProjectDecisionRecord, DecisionWriteError> {
        // The cards' own lock: a card and its answer change together.
        let _guard = self.project_task_write.lock().await;
        if let Some(existing) = self.get_project_decision(channel_id, decision_id)? {
            let same = existing.suggested_by_user_id == actor
                && existing.question == new.question
                && existing.answer == new.answer
                && existing.reason == new.reason
                && existing.source == new.source
                && existing.task_id == new.task_id
                && existing.replaces_decision_id == new.replaces_decision_id;
            return if same { Ok(existing) } else { Err(DecisionWriteError::Changed("This operationId was used for another decision")) };
        }
        let card = match &new.task_id {
            Some(id) => Some(self.get_project_task(channel_id, id)?.ok_or(DecisionWriteError::Invalid("The card must belong to this Project"))?),
            None => None,
        };
        if new.answers_card && !card.as_ref().is_some_and(|card| asks(card, &new.question)) {
            return Err(DecisionWriteError::Changed(QUESTION_CHANGED));
        }
        if let Some(id) = &new.replaces_decision_id {
            let old = self.get_project_decision(channel_id, id)?.ok_or(DecisionWriteError::Invalid("The replaced decision must belong to this Project"))?;
            if old.state != DecisionState::Approved {
                return Err(DecisionWriteError::Changed(REPLACED_ALREADY));
            }
        }
        let now = now_micros();
        let record = ProjectDecisionRecord {
            decision_id: decision_id.to_owned(),
            channel_id: channel_id.to_owned(),
            state: DecisionState::Suggested,
            question: new.question,
            answer: new.answer,
            reason: new.reason,
            source: new.source,
            task_id: new.task_id,
            suggested_by_user_id: actor,
            suggested_by_ai: actor_is_ai,
            created_at_micros: now,
            decided_by_user_id: None,
            decided_at_micros: None,
            decided_note: String::new(),
            replaces_decision_id: new.replaces_decision_id,
            replaced_by_decision_id: None,
            updated_at_micros: now,
            revision: 1,
        };
        if new.approve {
            return self.agree(record, String::new(), actor).await;
        }
        self.save_decision("suggest_project_decision", actor, SavedDecision { decision: record, replaced: None, card: None }).await
    }

    /// A person agrees with a suggestion or says no to it.
    pub async fn review_project_decision(
        &self,
        channel_id: &str,
        decision_id: &str,
        expected_revision: u64,
        approve: bool,
        note: String,
        actor: u64,
    ) -> Result<ProjectDecisionRecord, DecisionWriteError> {
        let _guard = self.project_task_write.lock().await;
        let mut record = self.get_project_decision(channel_id, decision_id)?.ok_or(DecisionWriteError::NotFound)?;
        if record.state != DecisionState::Suggested || record.revision != expected_revision {
            return Err(DecisionWriteError::Changed(DECIDED_ALREADY));
        }
        record.revision += 1;
        if approve {
            return self.agree(record, note, actor).await;
        }
        let now = now_micros();
        record.state = DecisionState::Declined;
        record.decided_by_user_id = Some(actor);
        record.decided_at_micros = Some(now);
        record.decided_note = note;
        record.updated_at_micros = now;
        self.save_decision("decline_project_decision", actor, SavedDecision { decision: record, replaced: None, card: None }).await
    }

    /// The caller holds the write lock.
    async fn agree(&self, mut record: ProjectDecisionRecord, note: String, actor: u64) -> Result<ProjectDecisionRecord, DecisionWriteError> {
        let now = now_micros();
        record.state = DecisionState::Approved;
        record.decided_by_user_id = Some(actor);
        record.decided_at_micros = Some(now);
        record.decided_note = note;
        record.updated_at_micros = now;
        let mut replaced = None;
        if let Some(id) = &record.replaces_decision_id {
            let mut old = self
                .get_project_decision(&record.channel_id, id)?
                .filter(|old| old.state == DecisionState::Approved)
                .ok_or(DecisionWriteError::Changed(REPLACED_ALREADY))?;
            old.state = DecisionState::Replaced;
            old.replaced_by_decision_id = Some(record.decision_id.clone());
            old.updated_at_micros = now;
            old.revision += 1;
            replaced = Some(old);
        }
        // The question leaves the card only if it is still this one.
        let card = match &record.task_id {
            Some(id) => self.get_project_task(&record.channel_id, id)?.filter(|card| asks(card, &record.question)),
            None => None,
        }
        .map(|mut card| {
            card.decision = None;
            card.updated_by_user_id = actor;
            card.updated_at_micros = now;
            card.revision += 1;
            card
        });
        self.save_decision("approve_project_decision", actor, SavedDecision { decision: record, replaced, card }).await
    }

    async fn save_decision(&self, command: &str, actor: u64, saved: SavedDecision) -> Result<ProjectDecisionRecord, DecisionWriteError> {
        self.run(actor, command, saved.decision.channel_id.clone(), EVENT, 6, encode_event(&saved), true, None).await?;
        Ok(saved.decision)
    }
}

fn asks(card: &ProjectTaskRecord, question: &str) -> bool {
    card.decision.as_ref().is_some_and(|open| open.question == question)
}
