//! "When can you?": asked, answered, and ended by taking an hour or by throwing it away.
use std::sync::{atomic::Ordering, Arc};

use wabidb::{
    command::EventToWrite,
    error::WabiError,
    projections::{
        deleted_rooms,
        meeting_hours::{
            encode_erased, encode_given, encode_question, ErasedHours, GivenHours, PersonHours, QuestionProjection, QuestionRecord, ERASED_EVENT, EVENT, GIVEN_EVENT, HALF_MILLIS,
        },
        meetings::{encode_event, Coming, Meeting, MeetingAnswer, MeetingRecord, MeetingState, SavedMeeting, EVENT as MEETING_EVENT},
    },
};

use super::{
    meetings::{clock, knock_is_past, MeetingWriteError, ENDED_TOGETHER, MOST_OF_NOW},
    WdbAdapter,
};

/// The hours that were asked about, and what the meeting will be.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestionFields {
    pub title: String,
    pub note: String,
    pub asked_user_ids: Vec<u64>,
    pub length_minutes: u32,
    pub voice_channel_id: Option<String>,
    pub keep_millis: Option<i64>,
    pub shows_names: bool,
    pub first_millis: i64,
    pub halves: u32,
}

impl WdbAdapter {
    /// The open ones of every room, also of rooms the asker may not see: check each one.
    pub fn open_questions(&self, now_millis: i64) -> wabidb::error::Result<Arc<Vec<QuestionRecord>>> {
        self.read_meetings(now_millis, |read| read.questions.clone())
    }

    /// `None` also for one that is gone or over.
    pub fn get_question(&self, channel_id: &str, meeting_id: &str) -> wabidb::error::Result<Option<QuestionRecord>> {
        Ok(QuestionProjection::get(self.engine.projection_state(), channel_id, meeting_id)?.filter(|row| row.is_open(clock().1)))
    }

    pub fn hours_of(&self, question: &QuestionRecord) -> wabidb::error::Result<Vec<PersonHours>> {
        QuestionProjection::hours(self.engine.projection_state(), &question.channel_id, &question.meeting_id)
    }

    /// The same `meeting_id` gives the stored question back; `true` when it is new.
    pub async fn ask_for_hours(&self, channel_id: &str, meeting_id: &str, new: QuestionFields, actor: u64) -> Result<(QuestionRecord, bool), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        let state = self.engine.projection_state();
        if let Some(stored) = QuestionProjection::get(state, channel_id, meeting_id)? {
            return match stored.is_open(now) && stored.created_by_user_id == actor {
                true => Ok((stored, false)),
                false => Err(MeetingWriteError::NotFound),
            };
        }
        if self.stored_meeting(channel_id, meeting_id)?.is_some() {
            return Err(MeetingWriteError::NotFound);
        }
        // Asked and thrown away in turn would otherwise have no end.
        let counts = |row: &&QuestionRecord| row.created_by_user_id == actor && (row.is_open(now) || row.created_at_micros / 1000 > now - 60 * 60_000);
        if QuestionProjection::list(state, channel_id)?.iter().filter(counts).count() >= MOST_OF_NOW {
            return Err(MeetingWriteError::TooMany("You asked for 20 meetings in this room already"));
        }
        let question = QuestionRecord {
            meeting_id: meeting_id.to_owned(),
            channel_id: channel_id.to_owned(),
            title: new.title,
            note: new.note,
            asked_user_ids: new.asked_user_ids,
            length_minutes: new.length_minutes,
            voice_channel_id: new.voice_channel_id,
            keep_millis: new.keep_millis,
            shows_names: new.shows_names,
            first_millis: new.first_millis,
            halves: new.halves,
            created_by_user_id: actor,
            created_at_micros: micros,
            gone_at_millis: None,
            hours_left: false,
        };
        self.run(actor, "ask_for_hours", channel_id.to_owned(), EVENT, encode_question(&question), true).await?;
        self.meetings_saved.fetch_add(1, Ordering::AcqRel);
        Ok((question, true))
    }

    /// Hours that were marked without a signal can come in late: of two, the later press counts.
    pub async fn give_hours(&self, channel_id: &str, meeting_id: &str, mut hours: PersonHours) -> Result<QuestionRecord, MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let question = self.get_question(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        hours.at_millis = hours.at_millis.min(clock().1);
        if self.hours_of(&question)?.iter().any(|old| old.user_id == hours.user_id && old.at_millis >= hours.at_millis) {
            return Ok(question);
        }
        let actor = hours.user_id;
        let given = GivenHours { channel_id: channel_id.to_owned(), meeting_id: meeting_id.to_owned(), hours };
        self.run(actor, "give_hours", channel_id.to_owned(), GIVEN_EVENT, encode_given(&given), true).await?;
        Ok(question)
    }

    pub async fn throw_away_question(&self, channel_id: &str, meeting_id: &str, actor: u64) -> Result<(), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        self.get_question(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        self.end_question(actor, "throw_away_question", channel_id, meeting_id, None).await?;
        Ok(())
    }

    /// Makes the meeting and erases the hours, both or neither. `true` when it is new: the
    /// same press once more gives the meeting back. Whoever takes the hour comes; whoever
    /// could is asked, because being free is no promise. `could`: the hours of those whose
    /// names may stand in the meeting for having marked that one, as they were read before.
    pub async fn take_hour(&self, channel_id: &str, meeting_id: &str, starts_at_millis: i64, could: Vec<PersonHours>, actor: u64) -> Result<(Meeting, bool), MeetingWriteError> {
        let _guard = self.meeting_write.lock().await;
        let (micros, now) = clock();
        if let Some(meeting) = self.get_meeting(channel_id, meeting_id)? {
            return Ok((meeting, false));
        }
        let question = self.get_question(channel_id, meeting_id)?.ok_or(MeetingWriteError::NotFound)?;
        let after = starts_at_millis - question.first_millis;
        let length = i64::from(question.length_minutes) * 60_000;
        if after < 0 || after % HALF_MILLIS != 0 || starts_at_millis + length > question.ends_at_millis() {
            return Err(MeetingWriteError::Invalid("Nobody was asked about that hour"));
        }
        // "Now" may take a moment to arrive.
        if starts_at_millis < now - 5 * 60_000 {
            return Err(MeetingWriteError::Invalid("That time has passed"));
        }
        // Somebody may have marked others in this moment.
        let marked = if could.is_empty() { Vec::new() } else { self.hours_of(&question)? };
        let could = could.into_iter().filter(|person| marked.contains(person)).map(|person| person.user_id).collect();
        let meeting = MeetingRecord {
            meeting_id: question.meeting_id,
            channel_id: question.channel_id,
            title: question.title,
            note: question.note,
            state: MeetingState::On,
            starts_at_millis,
            length_minutes: question.length_minutes,
            voice_channel_id: question.voice_channel_id,
            asked_user_ids: question.asked_user_ids,
            could_user_ids: could,
            moves: 0,
            moved_from_millis: None,
            knocked_for_millis: knock_is_past(starts_at_millis, now),
            keep_millis: question.keep_millis,
            created_by_user_id: question.created_by_user_id,
            updated_by_user_id: actor,
            created_at_micros: micros,
            updated_at_micros: micros,
            revision: 1,
        };
        let comes = MeetingAnswer { user_id: actor, coming: Coming::Yes, late_minutes: 0, at_millis: now, first_at_millis: now, for_move: 0 };
        let saved = SavedMeeting { meeting: meeting.clone(), answer: Some(comes) };
        self.end_question(actor, "take_hour", channel_id, meeting_id, Some(encode_event(&saved))).await?;
        Ok((self.with_answers(meeting)?, true))
    }

    /// With the meeting that came out of it, if one did. The guard is the caller's.
    async fn end_question(&self, actor: u64, command: &str, channel_id: &str, meeting_id: &str, meeting: Option<Vec<u8>>) -> wabidb::error::Result<()> {
        let erased = ErasedHours { channel_id: channel_id.to_owned(), meeting_ids: vec![meeting_id.to_owned()], at_millis: clock().1, only_if_due: false };
        let event = |event_type: &str, payload| EventToWrite { stream_id: channel_id.to_owned(), event_type: event_type.to_owned(), payload };
        let mut events = vec![event(ERASED_EVENT, encode_erased(&erased))];
        // Held until it is saved: the note can name a file, and a delete of that file has to see it.
        let mut _names_upload = None;
        if let Some(meeting) = meeting {
            _names_upload = self.upload_writes.begin(MEETING_EVENT, &meeting).await;
            events.insert(0, event(MEETING_EVENT, meeting));
        }
        self.commit_events(actor, command, events, Some(channel_id)).await?;
        self.meetings_saved.fetch_add(1, Ordering::AcqRel);
        // Nobody can read the rest any more. What goes wrong here the minute job does again.
        if let Err(error) = self.erase_steps(&ErasedHours { only_if_due: true, ..erased }).await {
            tracing::warn!(%error, "[meetings] some hours are not erased yet; it is tried again in a minute");
        }
        Ok(())
    }

    async fn erase_steps(&self, erased: &ErasedHours) -> wabidb::error::Result<()> {
        while QuestionProjection::is_any_left(self.engine.projection_state(), erased)? {
            self.run(0, "erase_hours", erased.channel_id.clone(), ERASED_EVENT, encode_erased(erased), true).await?;
        }
        Ok(())
    }

    /// The part of `erase_ended_meetings` for questions: their last day is over, a stop came
    /// in between, or their number is a month old. Gives back the first error.
    pub(super) async fn erase_ended_questions(&self, now_millis: i64) -> wabidb::error::Result<Option<WabiError>> {
        let mut first_error = None;
        for (channel_id, ids) in QuestionProjection::to_erase(self.engine.projection_state(), now_millis)? {
            if deleted_rooms::get(self.engine.projection_state(), &channel_id)?.is_some() {
                continue;
            }
            for ids in ids.chunks(ENDED_TOGETHER) {
                let erased = ErasedHours { channel_id: channel_id.clone(), meeting_ids: ids.to_vec(), at_millis: now_millis, only_if_due: true };
                let _guard = self.meeting_write.lock().await;
                if let Err(error) = self.erase_steps(&erased).await {
                    first_error.get_or_insert(error);
                }
            }
        }
        Ok(first_error)
    }
}
