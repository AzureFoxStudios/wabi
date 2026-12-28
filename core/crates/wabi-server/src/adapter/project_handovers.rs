//! Gives a card from one holder to the next, with what is done and what is left.
use wabidb::{
    error::WabiError,
    projections::project_handovers::{encode_event, HandoverState, ProjectHandoverProjection, ProjectHandoverRecord, SavedHandover, EVENT},
};

use super::{now_micros, WdbAdapter};

#[derive(Debug, Clone)]
pub struct NewHandover {
    pub task_id: String,
    pub to_user_id: Option<u64>,
    pub done: String,
    pub left: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Accept,
    Decline,
    TakeBack,
}

#[derive(Debug)]
pub enum HandoverWriteError {
    Storage(WabiError),
    NotFound,
    Changed(&'static str),
    Invalid(&'static str),
    Forbidden(&'static str),
}

impl From<WabiError> for HandoverWriteError {
    fn from(error: WabiError) -> Self {
        Self::Storage(error)
    }
}

const OVER: &str = "Somebody already answered this; reload to see what became of it";
const MOVED: &str = "The card changed hands or was finished in the meantime, so this offer no longer holds";

impl WdbAdapter {
    pub fn list_project_handovers(&self, channel_id: &str) -> wabidb::error::Result<Vec<ProjectHandoverRecord>> {
        ProjectHandoverProjection::list(&self.engine.projection_state(), channel_id)
    }

    /// An AI can offer only a card it holds itself, a person any open card. The
    /// same `handover_id` with the same words gives the stored record back.
    pub async fn offer_project_handover(&self, channel_id: &str, handover_id: &str, new: NewHandover, actor: u64, actor_is_ai: bool) -> Result<ProjectHandoverRecord, HandoverWriteError> {
        let _guard = self.project_task_write.lock().await;
        let all = self.list_project_handovers(channel_id)?;
        if let Some(existing) = all.iter().find(|row| row.handover_id == handover_id) {
            let same = existing.from_user_id == actor && existing.task_id == new.task_id && existing.to_user_id == new.to_user_id && existing.done == new.done && existing.left == new.left;
            return if same { Ok(existing.clone()) } else { Err(HandoverWriteError::Changed("This operationId was used for another handover")) };
        }
        let card = self.get_project_task(channel_id, &new.task_id)?.ok_or(HandoverWriteError::Invalid("The card must belong to this Project"))?;
        if card.is_closed() {
            return Err(HandoverWriteError::Invalid("This card is finished or set aside"));
        }
        if actor_is_ai && card.assignee_user_id != Some(actor) {
            return Err(HandoverWriteError::Forbidden("An AI account can only hand over a card that it holds itself"));
        }
        if new.to_user_id.is_some_and(|to| Some(to) == card.assignee_user_id || (to == actor && card.assignee_user_id == Some(actor))) {
            return Err(HandoverWriteError::Invalid("They hold this card already"));
        }
        if all.iter().any(|row| row.task_id == new.task_id && row.state == HandoverState::Offered && self.still_holds(row).unwrap_or(false)) {
            return Err(HandoverWriteError::Changed("This card is offered already; take that offer back first"));
        }
        let now = now_micros();
        let record = ProjectHandoverRecord {
            handover_id: handover_id.to_owned(),
            channel_id: channel_id.to_owned(),
            task_id: new.task_id,
            state: HandoverState::Offered,
            from_user_id: actor,
            from_ai: actor_is_ai,
            to_user_id: new.to_user_id,
            done: new.done,
            left: new.left,
            answered_by_user_id: None,
            answer: String::new(),
            created_at_micros: now,
            updated_at_micros: now,
            revision: 1,
        };
        self.save_handover("offer_project_handover", actor, SavedHandover { handover: record, card: None }).await
    }

    /// Whether the card is still as it was offered: open, and with nobody new.
    pub fn still_holds(&self, row: &ProjectHandoverRecord) -> wabidb::error::Result<bool> {
        Ok(self.get_project_task(&row.channel_id, &row.task_id)?.is_some_and(|card| {
            !card.is_closed() && (!row.from_ai || card.assignee_user_id == Some(row.from_user_id))
        }))
    }

    pub async fn answer_project_handover(
        &self,
        channel_id: &str,
        handover_id: &str,
        expected_revision: u64,
        answer: Answer,
        words: String,
        actor: u64,
        actor_is_ai: bool,
    ) -> Result<ProjectHandoverRecord, HandoverWriteError> {
        let _guard = self.project_task_write.lock().await;
        let mut record = ProjectHandoverProjection::get(&self.engine.projection_state(), channel_id, handover_id)?.ok_or(HandoverWriteError::NotFound)?;
        if record.state != HandoverState::Offered || record.revision != expected_revision {
            return Err(HandoverWriteError::Changed(OVER));
        }
        let mine = record.from_user_id == actor;
        let mut card = None;
        record.state = match answer {
            Answer::TakeBack if mine || !actor_is_ai => HandoverState::TakenBack,
            Answer::TakeBack => return Err(HandoverWriteError::Forbidden("An AI account can only take back its own offer")),
            Answer::Accept | Answer::Decline if record.to_user_id.is_some_and(|to| to != actor) => {
                return Err(HandoverWriteError::Forbidden("This card is offered to somebody else"));
            }
            Answer::Decline if record.to_user_id.is_none() => {
                return Err(HandoverWriteError::Invalid("This is offered to everybody; who does not want it leaves it"));
            }
            Answer::Decline => HandoverState::Declined,
            Answer::Accept => {
                if !self.still_holds(&record)? {
                    return Err(HandoverWriteError::Changed(MOVED));
                }
                let mut taken = self.get_project_task(channel_id, &record.task_id)?.ok_or(HandoverWriteError::Changed(MOVED))?;
                if taken.assignee_user_id == Some(actor) {
                    return Err(HandoverWriteError::Invalid("You hold this card already"));
                }
                taken.assignee_user_id = Some(actor);
                taken.updated_by_user_id = actor;
                taken.updated_at_micros = now_micros();
                taken.revision += 1;
                card = Some(taken);
                HandoverState::Accepted
            }
        };
        record.answered_by_user_id = Some(actor);
        record.answer = words;
        record.updated_at_micros = now_micros();
        record.revision += 1;
        self.save_handover("answer_project_handover", actor, SavedHandover { handover: record, card }).await
    }

    async fn save_handover(&self, command: &str, actor: u64, saved: SavedHandover) -> Result<ProjectHandoverRecord, HandoverWriteError> {
        self.run(actor, command, saved.handover.channel_id.clone(), EVENT, 6, encode_event(&saved), true, None).await?;
        Ok(saved.handover)
    }
}
