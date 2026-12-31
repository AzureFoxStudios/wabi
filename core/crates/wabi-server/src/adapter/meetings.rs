//! Keeps the meetings of a room: made, moved, cancelled, answered.
use std::sync::{atomic::Ordering, Arc};

use wabidb::{
    error::WabiError,
    projections::meetings::{encode_event, Coming, MeetingAnswer, MeetingProjection, MeetingRecord, MeetingState, SavedMeeting, EVENT},
};

use super::{now_micros, WdbAdapter};

/// So long before the start whoever comes is told.
pub const KNOCK_BEFORE_MILLIS: i64 = 10 * 60_000;
/// So long a meeting that is over still counts as one of now.
pub const DAY_MILLIS: i64 = 24 * 60 * 60_000;
/// One person fills no room with more than this many meetings that lie ahead.
const MOST_AHEAD: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeetingFields {
    pub title: String,
    pub note: String,
    pub starts_at_millis: i64,
    pub length_minutes: u32,
    pub voice_channel_id: Option<String>,
    pub asked_user_ids: Vec<u64>,
}

#[derive(Debug)]
pub enum MeetingWriteError {
    Storage(WabiError),
    NotFound,
    Changed(&'static str),
    Invalid(&'static str),
}

impl From<WabiError> for MeetingWriteError {
    fn from(error: WabiError) -> Self {
        Self::Storage(error)
    }
}

const CHANGED: &str = "Somebody changed this meeting in the meantime; look at it again";
const CANCELLED: &str = "This meeting was cancelled";
const MOVED: &str = "This meeting was moved; answer for the new time";
const OVER: &str = "This meeting is over";

/// Whoever hears of a meeting this late sees that it is about to begin.
fn knock_is_past(starts_at_millis: i64, now: i64) -> Option<i64> {
    (starts_at_millis - now <= KNOCK_BEFORE_MILLIS).then_some(starts_at_millis)
}

impl WdbAdapter {
    pub fn list_meetings(&self, channel_id: &str) -> wabidb::error::Result<Vec<MeetingRecord>> {
        MeetingProjection::list(&self.engine.projection_state(), channel_id)
    }

    pub fn get_meeting(&self, channel_id: &str, meeting_id: &str) -> wabidb::error::Result<Option<MeetingRecord>> {
        MeetingProjection::get(&self.engine.projection_state(), channel_id, meeting_id)
    }

    /// Those that lie ahead or were over a day ago at most, the earliest first. Of every
    /// room, also of rooms the asker may not see: check each one. Kept in memory, because
    /// it is asked for twice a minute and whenever somebody opens Wabi.
    pub fn meetings_now(&self, now_millis: i64) -> Arc<Vec<MeetingRecord>> {
        // Read before the meetings are: one that is saved in between is then looked up again.
        let as_of = self.meetings_saved.load(Ordering::Acquire);
        let mut kept = self.meetings_now.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, rows)) = kept.as_ref().filter(|(read, _)| *read == as_of) {
            return rows.clone();
        }
        let mut rows = MeetingProjection::all_since(&self.engine.projection_state(), now_millis - DAY_MILLIS);
        rows.sort_by_key(|row| row.starts_at_millis);
        let rows = Arc::new(rows);
        *kept = Some((as_of, rows.clone()));
        rows
    }

    /// Whoever makes it comes. The same `meeting_id` with the same words gives the stored
    /// record back; `true` when it is new.
    pub async fn create_meeting(&self, channel_id: &str, meeting_id: &str, new: MeetingFields, actor: u64) -> Result<(MeetingRecord, bool), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        if let Some(stored) = self.get_meeting(channel_id, meeting_id)? {
            // It may have been moved or renamed since: who made it is what tells a repeat.
            return if stored.created_by_user_id == actor { Ok((stored, false)) } else { Err(MeetingWriteError::Changed("This operationId was used for another meeting")) };
        }
        let ahead = self.list_meetings(channel_id)?.iter().filter(|row| row.created_by_user_id == actor && row.state == MeetingState::On && !row.is_over(now)).count();
        if ahead >= MOST_AHEAD {
            return Err(MeetingWriteError::Invalid("You have 20 meetings ahead in this room already; cancel one first"));
        }
        let record = MeetingRecord {
            meeting_id: meeting_id.to_owned(),
            channel_id: channel_id.to_owned(),
            title: new.title,
            note: new.note,
            state: MeetingState::On,
            starts_at_millis: new.starts_at_millis,
            length_minutes: new.length_minutes,
            voice_channel_id: new.voice_channel_id,
            asked_user_ids: new.asked_user_ids,
            answers: vec![MeetingAnswer { user_id: actor, coming: Coming::Yes, late_minutes: 0, at_millis: now }],
            moved_from_millis: None,
            knocked_for_millis: knock_is_past(new.starts_at_millis, now),
            created_by_user_id: actor,
            updated_by_user_id: actor,
            created_at_micros: micros,
            updated_at_micros: micros,
            revision: 1,
        };
        Ok((self.save_meeting("create_meeting", actor, record).await?, true))
    }

    /// Gives back the meeting before and after. Another start empties the answers: a yes
    /// to Sunday is no yes to Monday. Whoever moves it keeps their own.
    pub async fn change_meeting(&self, channel_id: &str, meeting_id: &str, expected_revision: u64, new: MeetingFields, actor: u64) -> Result<(MeetingRecord, MeetingRecord), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let before = self.meeting_to_change(channel_id, meeting_id, expected_revision, now)?;
        let mut record = before.clone();
        if new.starts_at_millis != before.starts_at_millis {
            record.moved_from_millis = Some(before.starts_at_millis);
            record.starts_at_millis = new.starts_at_millis;
            record.knocked_for_millis = knock_is_past(new.starts_at_millis, now);
            record.answers.retain_mut(|answer| {
                answer.late_minutes = 0;
                answer.user_id == actor
            });
        }
        record.title = new.title;
        record.note = new.note;
        record.length_minutes = new.length_minutes;
        record.voice_channel_id = new.voice_channel_id;
        record.asked_user_ids = new.asked_user_ids;
        if record == before {
            return Ok((before.clone(), before));
        }
        record.updated_by_user_id = actor;
        record.updated_at_micros = micros;
        record.revision += 1;
        Ok((before, self.save_meeting("change_meeting", actor, record).await?))
    }

    pub async fn cancel_meeting(&self, channel_id: &str, meeting_id: &str, expected_revision: u64, actor: u64) -> Result<MeetingRecord, MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let mut record = self.meeting_to_change(channel_id, meeting_id, expected_revision, now)?;
        record.state = MeetingState::Cancelled;
        record.updated_by_user_id = actor;
        record.updated_at_micros = micros;
        record.revision += 1;
        Ok(self.save_meeting("cancel_meeting", actor, record).await?)
    }

    /// `for_start` is the start the person saw. An answer that was pressed without a
    /// signal can come in late: of two, the later press counts.
    pub async fn answer_meeting(&self, channel_id: &str, meeting_id: &str, for_start: i64, mut answer: MeetingAnswer) -> Result<MeetingRecord, MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let mut record = self.get_meeting(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        if record.state == MeetingState::Cancelled {
            return Err(MeetingWriteError::Changed(CANCELLED));
        }
        if record.starts_at_millis != for_start {
            return Err(MeetingWriteError::Changed(MOVED));
        }
        if record.is_over(now) {
            return Err(MeetingWriteError::Invalid(OVER));
        }
        // A device whose clock runs ahead would otherwise have the last word for good.
        answer.at_millis = answer.at_millis.min(now);
        match record.answers.iter_mut().find(|old| old.user_id == answer.user_id) {
            Some(old) if old.at_millis > answer.at_millis || (old.coming == answer.coming && old.late_minutes == answer.late_minutes) => return Ok(record),
            Some(old) => *old = answer.clone(),
            None => record.answers.push(answer.clone()),
        }
        record.updated_at_micros = micros;
        Ok(self.save_meeting("answer_meeting", answer.user_id, record).await?)
    }

    /// Notes that whoever comes is told now, before anybody is: better one knock lost in
    /// a crash than two. `None` when it was moved, cancelled or knocked for already.
    pub async fn take_meeting_knock(&self, channel_id: &str, meeting_id: &str, start: i64) -> wabidb::error::Result<Option<MeetingRecord>> {
        let _guard = self.meeting_write.lock().await;
        let Some(mut record) = self.get_meeting(channel_id, meeting_id)? else { return Ok(None) };
        if record.state != MeetingState::On || record.starts_at_millis != start || record.knocked_for_millis == Some(start) {
            return Ok(None);
        }
        record.knocked_for_millis = Some(start);
        let actor = record.created_by_user_id;
        self.save_meeting("knock_for_meeting", actor, record).await.map(Some)
    }

    fn meeting_to_change(&self, channel_id: &str, meeting_id: &str, expected_revision: u64, now: i64) -> Result<MeetingRecord, MeetingWriteError> {
        let record = self.get_meeting(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        if record.state == MeetingState::Cancelled {
            return Err(MeetingWriteError::Changed(CANCELLED));
        }
        if record.revision != expected_revision {
            return Err(MeetingWriteError::Changed(CHANGED));
        }
        if record.is_over(now) {
            return Err(MeetingWriteError::Invalid(OVER));
        }
        Ok(record)
    }

    async fn save_meeting(&self, command: &str, actor: u64, meeting: MeetingRecord) -> wabidb::error::Result<MeetingRecord> {
        let saved = SavedMeeting { meeting };
        self.run(actor, command, saved.meeting.channel_id.clone(), EVENT, 6, encode_event(&saved), true, None).await?;
        self.meetings_saved.fetch_add(1, Ordering::AcqRel);
        Ok(saved.meeting)
    }
}

fn clock() -> (i64, i64) {
    let micros = now_micros();
    (micros, micros / 1000)
}
