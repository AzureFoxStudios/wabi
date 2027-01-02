//! Keeps the meetings of a room: made, moved, cancelled, answered.
use std::sync::{atomic::Ordering, Arc};

use wabidb::{
    error::WabiError,
    projections::{deleted_rooms, meeting_hours::{QuestionProjection, QuestionRecord}},
    projections::meetings::{
        encode_answer, encode_ended, encode_event, Coming, EndedMeetings, Meeting, MeetingAnswer, MeetingProjection, MeetingRecord, MeetingState, SavedAnswer, SavedMeeting, ANSWER_EVENT, ENDED_EVENT, EVENT,
    },
};

use super::{now_micros, WdbAdapter};

/// So long before the start whoever comes is told.
pub const KNOCK_BEFORE_MILLIS: i64 = 10 * 60_000;
/// One person fills no room with more than this many meetings of now. Cancelled ones
/// count, and so does everything from the last hour: making short ones or making and
/// cancelling in turn would otherwise have no end.
pub(super) const MOST_OF_NOW: usize = 20;
/// So many meetings of a room are ended in one change.
pub(super) const ENDED_TOGETHER: usize = 50;

/// What was read of all meetings when `meetings_saved` had this value.
pub(super) struct Read {
    as_of: u64,
    now: Arc<Vec<MeetingRecord>>,
    pub(super) questions: Arc<Vec<QuestionRecord>>,
    /// When the first of all meetings and questions has something to erase.
    next_to_erase: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeetingFields {
    pub title: String,
    pub note: String,
    pub starts_at_millis: i64,
    pub length_minutes: u32,
    pub voice_channel_id: Option<String>,
    pub asked_user_ids: Vec<u64>,
    pub keep_millis: Option<i64>,
}

#[derive(Debug)]
pub enum MeetingWriteError {
    Storage(WabiError),
    NotFound,
    Changed(&'static str),
    Invalid(&'static str),
    TooMany(&'static str),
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
const GONE_AT_ONCE: &str = "It would be gone at once; throw it away instead";

/// Whoever hears of a meeting this late sees that it is about to begin.
pub(super) fn knock_is_past(starts_at_millis: i64, now: i64) -> Option<i64> {
    (starts_at_millis - now <= KNOCK_BEFORE_MILLIS).then_some(starts_at_millis)
}

impl WdbAdapter {
    /// Without the answers: whoever lists them may not need all.
    pub fn list_meetings(&self, channel_id: &str) -> wabidb::error::Result<Vec<MeetingRecord>> {
        let now = clock().1;
        Ok(MeetingProjection::list(&self.engine.projection_state(), channel_id)?.into_iter().filter(|row| row.is_kept(now)).collect())
    }

    pub fn get_meeting(&self, channel_id: &str, meeting_id: &str) -> wabidb::error::Result<Option<Meeting>> {
        let now = clock().1;
        self.stored_meeting(channel_id, meeting_id)?.filter(|row| row.is_kept(now)).map(|row| self.with_answers(row)).transpose()
    }

    pub fn with_answers(&self, row: MeetingRecord) -> wabidb::error::Result<Meeting> {
        MeetingProjection::with_answers(&self.engine.projection_state(), row)
    }

    /// Also one whose time is up or that was thrown away.
    pub(super) fn stored_meeting(&self, channel_id: &str, meeting_id: &str) -> wabidb::error::Result<Option<MeetingRecord>> {
        MeetingProjection::get(&self.engine.projection_state(), channel_id, meeting_id)
    }

    /// Those that lie ahead or were over a day ago at most, the earliest first. Of every
    /// room, also of rooms the asker may not see: check each one. Kept in memory, because
    /// it is asked for twice a minute and whenever somebody opens Wabi; an answer leaves it alone.
    pub fn meetings_now(&self, now_millis: i64) -> wabidb::error::Result<Arc<Vec<MeetingRecord>>> {
        self.read_meetings(now_millis, |read| read.now.clone())
    }

    pub(super) fn read_meetings<T>(&self, now_millis: i64, take: impl FnOnce(&Read) -> T) -> wabidb::error::Result<T> {
        // Read before the meetings are: one that is saved in between is then looked up again.
        let as_of = self.meetings_saved.load(Ordering::Acquire);
        let mut kept = self.meetings_now.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(read) = kept.as_ref().filter(|read| read.as_of == as_of) {
            return Ok(take(read));
        }
        let (mut rows, next_to_erase) = MeetingProjection::all_of_now(&self.engine.projection_state(), now_millis)?;
        rows.sort_by_key(|row| row.starts_at_millis);
        let (questions, next_question) = QuestionProjection::all_open(&self.engine.projection_state(), now_millis)?;
        let next_to_erase = next_to_erase.into_iter().chain(next_question).min();
        Ok(take(kept.insert(Read { as_of, now: Arc::new(rows), questions: Arc::new(questions), next_to_erase })))
    }

    /// Erases what meetings said whose time is up, and who came. A month later their number
    /// goes too. Nobody is told: a page hides them by itself when their time is up. `false`:
    /// none was due, and for that the database was not read.
    pub async fn erase_ended_meetings(&self, now_millis: i64) -> wabidb::error::Result<bool> {
        if self.read_meetings(now_millis, |read| read.next_to_erase)?.is_none_or(|next| next > now_millis) {
            return Ok(false);
        }
        let mut first_error = self.erase_ended_questions(now_millis).await?;
        for (channel_id, ids) in MeetingProjection::to_erase(&self.engine.projection_state(), now_millis)? {
            // A deleted room is erased with everything in it, and takes no change any more.
            if deleted_rooms::get(&self.engine.projection_state(), &channel_id)?.is_some() {
                continue;
            }
            for ids in ids.chunks(ENDED_TOGETHER) {
                let ended = EndedMeetings { channel_id: channel_id.clone(), meeting_ids: ids.to_vec(), at_millis: now_millis };
                // What stands in the way of this room is nothing of the others'.
                if let Err(error) = self.end_meetings(&ended).await {
                    first_error.get_or_insert(error);
                }
            }
        }
        self.meetings_saved.fetch_add(1, Ordering::AcqRel);
        first_error.map_or(Ok(true), Err)
    }

    async fn end_meetings(&self, ended: &EndedMeetings) -> wabidb::error::Result<()> {
        while MeetingProjection::is_any_left(&self.engine.projection_state(), ended)? {
            // Taken anew for every step, so that whoever answers or moves one comes in between.
            let _guard = self.meeting_write.lock().await;
            self.run(0, "end_meetings", ended.channel_id.clone(), ENDED_EVENT, encode_ended(ended), true).await?;
        }
        Ok(())
    }

    /// Whoever makes it comes. The same `meeting_id` with the same words gives the stored
    /// record back; `true` when it is new.
    pub async fn create_meeting(&self, channel_id: &str, meeting_id: &str, new: MeetingFields, actor: u64) -> Result<(Meeting, bool), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        if let Some(stored) = self.stored_meeting(channel_id, meeting_id)? {
            if !stored.is_kept(now) {
                return Err(MeetingWriteError::NotFound);
            }
            // It may have been moved or renamed since: who made it is what tells a repeat.
            return if stored.created_by_user_id == actor { Ok((self.with_answers(stored)?, false)) } else { Err(MeetingWriteError::Changed("This operationId was used for another meeting")) };
        }
        // That number belongs to the meeting its question becomes.
        if QuestionProjection::get(self.engine.projection_state(), channel_id, meeting_id)?.is_some() {
            return Err(MeetingWriteError::Changed("This operationId was used for a question"));
        }
        let counts = |row: &MeetingRecord| (!row.is_over(now) && row.is_of_now(now)) || row.created_at_micros / 1000 > now - 60 * 60_000;
        let mine = MeetingProjection::list(&self.engine.projection_state(), channel_id)?.iter().filter(|row| row.created_by_user_id == actor && counts(row)).count();
        if mine >= MOST_OF_NOW {
            return Err(MeetingWriteError::TooMany("You have 20 meetings in this room already"));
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
            could_user_ids: Vec::new(),
            moves: 0,
            moved_from_millis: None,
            knocked_for_millis: knock_is_past(new.starts_at_millis, now),
            keep_millis: new.keep_millis,
            created_by_user_id: actor,
            updated_by_user_id: actor,
            created_at_micros: micros,
            updated_at_micros: micros,
            revision: 1,
        };
        let comes = MeetingAnswer { user_id: actor, coming: Coming::Yes, late_minutes: 0, at_millis: now, first_at_millis: now, for_move: 0 };
        Ok((self.save_meeting("create_meeting", actor, record, Some(comes)).await?, true))
    }

    /// Gives back the meeting before and after. Another start asks anew: a yes to
    /// Sunday is no yes to Monday. Whoever moves it keeps their own.
    pub async fn change_meeting(&self, channel_id: &str, meeting_id: &str, expected_revision: u64, new: MeetingFields, actor: u64) -> Result<(Meeting, Meeting), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let before = self.meeting_to_change(channel_id, meeting_id, expected_revision, now)?;
        let mut record = before.record.clone();
        let mut own = None;
        if new.starts_at_millis != before.starts_at_millis {
            record.moved_from_millis = Some(before.starts_at_millis);
            record.starts_at_millis = new.starts_at_millis;
            record.knocked_for_millis = knock_is_past(new.starts_at_millis, now);
            record.moves += 1;
            own = before.answers.iter().find(|answer| answer.user_id == actor).map(|answer| MeetingAnswer { late_minutes: 0, for_move: record.moves, ..answer.clone() });
        }
        // Who could then said nothing about another hour, nor about a longer one, and said it only to those who were asked.
        let asks_more = !before.asked_user_ids.is_empty() && (new.asked_user_ids.is_empty() || new.asked_user_ids.iter().any(|id| !before.asked_user_ids.contains(id)));
        if record.moves != before.moves || new.length_minutes > before.length_minutes || asks_more {
            record.could_user_ids.clear();
        }
        // Whoever is no longer asked is not waited for.
        record.could_user_ids.retain(|id| new.asked_user_ids.is_empty() || new.asked_user_ids.contains(id));
        record.title = new.title;
        record.note = new.note;
        record.length_minutes = new.length_minutes;
        record.voice_channel_id = new.voice_channel_id;
        record.asked_user_ids = new.asked_user_ids;
        record.keep_millis = new.keep_millis;
        if record == before.record {
            return Ok((before.clone(), before));
        }
        record.updated_by_user_id = actor;
        record.updated_at_micros = micros;
        record.revision += 1;
        Ok((before, self.save_meeting("change_meeting", actor, record, own).await?))
    }

    pub async fn cancel_meeting(&self, channel_id: &str, meeting_id: &str, expected_revision: u64, actor: u64) -> Result<Meeting, MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let mut record = self.meeting_to_change(channel_id, meeting_id, expected_revision, now)?.record;
        record.state = MeetingState::Cancelled;
        record.updated_by_user_id = actor;
        record.updated_at_micros = micros;
        record.revision += 1;
        Ok(self.save_meeting("cancel_meeting", actor, record, None).await?)
    }

    /// Also of one that is over: longer, shorter, or until somebody throws it away.
    pub async fn keep_meeting(&self, channel_id: &str, meeting_id: &str, keep_millis: Option<i64>, actor: u64) -> Result<Meeting, MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let before = self.get_meeting(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        if before.state == MeetingState::Cancelled {
            return Err(MeetingWriteError::Changed(CANCELLED));
        }
        if before.keep_millis == keep_millis {
            return Ok(before);
        }
        let mut record = before.record;
        let (micros, now) = clock();
        record.keep_millis = keep_millis;
        if !record.is_kept(now) {
            return Err(MeetingWriteError::Invalid(GONE_AT_ONCE));
        }
        record.updated_by_user_id = actor;
        record.updated_at_micros = micros;
        record.revision += 1;
        Ok(self.save_meeting("keep_meeting", actor, record, None).await?)
    }

    /// Its words, people and answers go. Only once its time has passed: one that lies ahead
    /// is cancelled, and stays crossed out so that whoever counts on it hears of it.
    pub async fn throw_away_meeting(&self, channel_id: &str, meeting_id: &str, actor: u64) -> Result<(), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let record = self.get_meeting(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?.record;
        if !record.is_over(now) {
            return Err(MeetingWriteError::Invalid("This meeting is not over yet"));
        }
        self.save_meeting("throw_away_meeting", actor, record.emptied(micros), None).await?;
        Ok(())
    }

    /// `answer.for_move` is the move the person saw. An answer that was pressed without a
    /// signal can come in late: of two, the later press counts.
    pub async fn answer_meeting(&self, channel_id: &str, meeting_id: &str, mut answer: MeetingAnswer) -> Result<Meeting, MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let now = clock().1;
        let meeting = self.get_meeting(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        if meeting.state == MeetingState::Cancelled {
            return Err(MeetingWriteError::Changed(CANCELLED));
        }
        if meeting.moves != answer.for_move {
            return Err(MeetingWriteError::Changed(MOVED));
        }
        if meeting.is_over(now) {
            return Err(MeetingWriteError::Invalid(OVER));
        }
        answer.at_millis = answer.at_millis.min(now);
        let old = meeting.answers.iter().find(|old| old.user_id == answer.user_id);
        // The same once more is saved too: a "no" from in between that comes in late must not win.
        if old.is_some_and(|old| old.at_millis >= answer.at_millis) {
            return Ok(meeting);
        }
        answer.first_at_millis = old.map_or(answer.at_millis, |old| old.first_at_millis);
        let actor = answer.user_id;
        let saved = SavedAnswer { channel_id: channel_id.to_owned(), meeting_id: meeting_id.to_owned(), answer };
        self.run(actor, "answer_meeting", channel_id.to_owned(), ANSWER_EVENT, encode_answer(&saved), true).await?;
        Ok(self.with_answers(meeting.record)?)
    }

    /// Notes that whoever comes is told now, before anybody is: better one knock lost in
    /// a crash than two. `None` when it was moved, cancelled or knocked for already.
    pub async fn take_meeting_knock(&self, channel_id: &str, meeting_id: &str, start: i64) -> wabidb::error::Result<Option<Meeting>> {
        let _guard = self.meeting_write.lock().await;
        let Some(Meeting { mut record, .. }) = self.get_meeting(channel_id, meeting_id)? else { return Ok(None) };
        if record.state != MeetingState::On || record.starts_at_millis != start || record.knocked_for_millis == Some(start) {
            return Ok(None);
        }
        record.knocked_for_millis = Some(start);
        let actor = record.created_by_user_id;
        self.save_meeting("knock_for_meeting", actor, record, None).await.map(Some)
    }

    fn meeting_to_change(&self, channel_id: &str, meeting_id: &str, expected_revision: u64, now: i64) -> Result<Meeting, MeetingWriteError> {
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

    async fn save_meeting(&self, command: &str, actor: u64, meeting: MeetingRecord, answer: Option<MeetingAnswer>) -> wabidb::error::Result<Meeting> {
        let saved = SavedMeeting { meeting, answer };
        self.run(actor, command, saved.meeting.channel_id.clone(), EVENT, encode_event(&saved), true).await?;
        self.meetings_saved.fetch_add(1, Ordering::AcqRel);
        self.with_answers(saved.meeting)
    }
}

pub(super) fn clock() -> (i64, i64) {
    let micros = now_micros();
    (micros, micros / 1000)
}
