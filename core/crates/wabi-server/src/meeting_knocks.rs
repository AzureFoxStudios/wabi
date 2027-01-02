//! Tells people about their meetings: that they were asked, that one was moved or
//! cancelled, and ten minutes before it begins.
//!
//! The knock goes by what is stored, looked at twice a minute. If the server was off at
//! that minute, it comes when the server is back, as "started 4 minutes ago", as long as
//! the meeting lasts. What was knocked for is saved with the meeting first, so a restart
//! knocks for nothing twice.
use std::{sync::Arc, time::Duration};

use futures::StreamExt;
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::{
        meeting_hours::QuestionRecord,
        meetings::{Coming, Meeting, MeetingRecord, MeetingState},
    },
};

use crate::{adapter::meetings::KNOCK_BEFORE_MILLIS, api::push, channel_access, state::AppState};

const EVERY: Duration = Duration::from_secs(30);
const AT_ONCE: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum News {
    Asked,
    Moved,
    Cancelled,
    Begins,
}

/// Never the title: it is text, and it would lie on the lock screen.
pub fn words(news: News, from: &str, starts_at_millis: i64, now: i64) -> String {
    let from = if from.trim().is_empty() { "Someone" } else { from.trim() };
    // Rounded up before it begins and down after, so that it says neither "in 0 minutes" nor too much.
    let (ahead, behind) = ((starts_at_millis - now + 59_999).div_euclid(60_000), (now - starts_at_millis).div_euclid(60_000));
    let minutes = |n: i64| if n == 1 { "1 minute".to_owned() } else { format!("{n} minutes") };
    match news {
        News::Asked => format!("{from} asks you to a meeting"),
        News::Moved => format!("{from} moved a meeting"),
        News::Cancelled => format!("{from} cancelled a meeting"),
        News::Begins if ahead > 0 => format!("Meeting in {}", minutes(ahead)),
        News::Begins if behind == 0 => "The meeting begins".to_owned(),
        News::Begins => format!("The meeting started {} ago", minutes(behind)),
    }
}

/// Whoever comes or may come.
pub fn to_knock_for(meeting: &Meeting) -> Vec<u64> {
    meeting.answers.iter().filter(|answer| answer.coming != Coming::No).map(|answer| answer.user_id).collect()
}

/// Who hears what after somebody made, changed or cancelled a meeting. Not the one who did
/// it. A meeting for the whole room calls nobody by name; it shows in the room.
pub fn who_hears(before: Option<&Meeting>, now: &Meeting, by: u64) -> Vec<(News, Vec<u64>)> {
    let Some(before) = before else {
        return vec![(News::Asked, now.asked_user_ids.iter().copied().filter(|id| *id != by).collect())];
    };
    let answer = |id: u64| before.answers.iter().find(|answer| answer.user_id == id).map(|answer| answer.coming);
    let knew = |id: u64| before.asked_user_ids.contains(&id) || answer(id).is_some();
    let mut those_who_knew: Vec<u64> = before.asked_user_ids.iter().copied().filter(|id| now.asked_user_ids.contains(id)).chain(before.answers.iter().map(|answer| answer.user_id)).filter(|id| *id != by).collect();
    those_who_knew.sort_unstable();
    those_who_knew.dedup();
    if now.state == MeetingState::Cancelled {
        // Who said no has nothing to change in their day.
        those_who_knew.retain(|id| answer(*id) != Some(Coming::No));
        return vec![(News::Cancelled, those_who_knew)];
    }
    let mut news = vec![(News::Asked, now.asked_user_ids.iter().copied().filter(|id| *id != by && !knew(*id)).collect())];
    if before.starts_at_millis != now.starts_at_millis {
        // Also who could not come to the old time: the new one may suit them.
        news.push((News::Moved, those_who_knew));
    }
    news
}

/// Without holding up whoever pressed the button.
pub(crate) fn tell_what_changed(state: &Arc<AppState>, before: Option<&Meeting>, now: &Meeting, by: i64) {
    for (news, people) in who_hears(before, now, by as u64) {
        tell(state, news, now, people, by);
    }
}

/// To whoever was asked and whoever could at that hour.
pub(crate) fn tell_of_taken_hour(state: &Arc<AppState>, meeting: &Meeting, people: Vec<u64>, by: i64) {
    tell(state, News::Asked, meeting, people, by);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuestionNews {
    WhenCanYou,
    AllAnswered,
}

/// Without holding up whoever pressed the button, and without the title, which is text.
pub(crate) fn tell_about_question(state: &Arc<AppState>, news: QuestionNews, question: &QuestionRecord, people: Vec<u64>, by: i64) {
    let people: Vec<u64> = people.into_iter().filter(|id| *id != by as u64).collect();
    if people.is_empty() {
        return;
    }
    let (state, question) = (state.clone(), question.clone());
    tokio::spawn(async move {
        let words = match news {
            QuestionNews::AllAnswered => "Everybody has answered: pick the hour".to_owned(),
            QuestionNews::WhenCanYou => {
                let from = state.wdb.get_user(by as u64).await.ok().flatten().map(|user| user.username).unwrap_or_default();
                format!("{} asks when you can", if from.trim().is_empty() { "Someone" } else { from.trim() })
            }
        };
        let useful = ((question.ends_at_millis() - chrono::Utc::now().timestamp_millis()) / 1000).clamp(60, 24 * 60 * 60) as u32;
        let (state, question, words) = (&state, &question, words.as_str());
        futures::stream::iter(people)
            .for_each_concurrent(AT_ONCE, |person| async move {
                let Ok(channel) = channel_access::require_access(state, person as i64, &question.channel_id).await else { return };
                let is_open = state.wdb.get_question(&question.channel_id, &question.meeting_id).ok().flatten().is_some();
                if is_open && push::take_meeting_gap(person as i64, by) {
                    push::notify_about_meeting(state, person as i64, &question.meeting_id, false, channel.name.trim(), words, &question.channel_id, useful).await;
                }
            })
            .await;
    });
}

fn tell(state: &Arc<AppState>, news: News, meeting: &MeetingRecord, people: Vec<u64>, by: i64) {
    if people.is_empty() {
        return;
    }
    let (state, meeting) = (state.clone(), meeting.clone());
    tokio::spawn(async move { tell_now(&state, news, &meeting, people, by).await });
}

async fn tell_now(state: &AppState, news: News, meeting: &MeetingRecord, people: Vec<u64>, by: i64) {
    let now = chrono::Utc::now().timestamp_millis();
    let from = match state.wdb.get_user(by as u64).await {
        Ok(Some(user)) => user.username,
        _ => String::new(),
    };
    let words = words(news, &from, meeting.starts_at_millis, now);
    // "In 10 minutes" is wrong soon; the rest is of no use to anybody once it is over.
    let until = if news == News::Begins { meeting.starts_at_millis + 2 * 60_000 } else { meeting.ends_at_millis() };
    let useful = ((until - now) / 1000).clamp(60, 24 * 60 * 60) as u32;
    // One push service that does not answer holds up only a few.
    futures::stream::iter(people)
        .for_each_concurrent(AT_ONCE, |person| {
            let words = &words;
            async move {
                // Several of these are on their way at once: one that is no longer true stays here.
                let is_true = state.wdb.get_meeting(&meeting.channel_id, &meeting.meeting_id).ok().flatten().is_some_and(|now| now.starts_at_millis == meeting.starts_at_millis && now.state == meeting.state);
                // They may have left the room or been banned since they were asked.
                let Ok(channel) = channel_access::require_access(state, person as i64, &meeting.channel_id).await else { return };
                if is_true && (news == News::Begins || push::take_meeting_gap(person as i64, by)) {
                    push::notify_about_meeting(state, person as i64, &meeting.meeting_id, news == News::Begins, channel.name.trim(), words, &meeting.channel_id, useful).await;
                }
            }
        })
        .await;
}

pub fn spawn(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(EVERY);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            // Only the writing waits for a backup, and a backup for it. Sending can take long.
            for meeting in state.instance_operations.run(look(&state, chrono::Utc::now().timestamp_millis())).await {
                tell(&state, News::Begins, &meeting, to_knock_for(&meeting), meeting.created_by_user_id as i64);
            }
        }
    });
}

/// One round. Gives back those whose time has come, already noted as knocked for.
pub async fn look(state: &AppState, now: i64) -> Vec<Meeting> {
    let due = |row: &&MeetingRecord| {
        row.state == MeetingState::On && row.knocked_for_millis != Some(row.starts_at_millis) && row.starts_at_millis - now <= KNOCK_BEFORE_MILLIS && !row.is_over(now)
    };
    let mut knocked = vec![];
    let rows = match state.wdb.meetings_now(now) {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(%error, "[meetings] they could not be read; it is tried again");
            return knocked;
        }
    };
    for row in rows.iter().filter(due) {
        match state.wdb.take_meeting_knock(&row.channel_id, &row.meeting_id, row.starts_at_millis).await {
            Ok(Some(meeting)) => knocked.push(meeting),
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "[meetings] a knock could not be saved; it is tried again"),
        }
    }
    knocked
}

#[cfg(test)]
mod tests {
    use super::*;
    use wabidb::projections::meetings::MeetingAnswer;

    #[test]
    fn it_says_how_long_and_never_what_for() {
        let start = 100 * 60_000;
        let at = |news, now| words(news, "Ana", start, now);
        assert_eq!(at(News::Begins, start - 10 * 60_000), "Meeting in 10 minutes");
        assert_eq!(at(News::Begins, start - 9 * 60_000 - 40_000), "Meeting in 10 minutes");
        assert_eq!(at(News::Begins, start - 1), "Meeting in 1 minute");
        assert_eq!(at(News::Begins, start), "The meeting begins");
        assert_eq!(at(News::Begins, start + 4 * 60_000 + 30_000), "The meeting started 4 minutes ago");
        assert_eq!(at(News::Asked, 0), "Ana asks you to a meeting");
        assert_eq!(words(News::Moved, " ", start, 0), "Someone moved a meeting");
    }

    fn meeting(starts_at_millis: i64, asked: &[u64], answers: &[(u64, Coming)]) -> Meeting {
        let answers = answers.iter().map(|(user_id, coming)| MeetingAnswer { user_id: *user_id, coming: *coming, late_minutes: 0, at_millis: 1, first_at_millis: 1, for_move: 0 }).collect();
        let record = MeetingRecord {
            meeting_id: "m".into(), channel_id: "room".into(), title: "Plan".into(), note: String::new(), state: MeetingState::On, starts_at_millis, length_minutes: 60,
            voice_channel_id: None, asked_user_ids: asked.to_vec(), could_user_ids: vec![], moves: 0, moved_from_millis: None, knocked_for_millis: None, keep_millis: None, created_by_user_id: 1, updated_by_user_id: 1,
            created_at_micros: 0, updated_at_micros: 0, revision: 1,
        };
        Meeting { record, answers }
    }

    #[test]
    fn who_hears_that_it_was_made_moved_or_cancelled() {
        let with = |meeting: &Meeting, change: fn(&mut MeetingRecord)| { let mut meeting = meeting.clone(); change(&mut meeting.record); meeting };
        let hear = |before: Option<&Meeting>, now: &Meeting, by| who_hears(before, now, by).into_iter().filter(|(_, people)| !people.is_empty()).collect::<Vec<_>>();
        let whole_room = meeting(100, &[], &[(1, Coming::Yes)]);
        assert_eq!(hear(None, &whole_room, 1), []);
        // 2 did not answer, 3 comes, 4 can't.
        let named = meeting(100, &[2, 3, 4], &[(1, Coming::Yes), (3, Coming::Yes), (4, Coming::No)]);
        assert_eq!(hear(None, &named, 1), [(News::Asked, vec![2, 3, 4])]);
        assert_eq!(hear(Some(&named), &named, 1), [], "another title is no news");
        assert_eq!(hear(Some(&named), &with(&named, |row| row.asked_user_ids.push(5)), 1), [(News::Asked, vec![5])]);
        // Moved by 3, a moderator, who also asks 5 and no longer asks 2.
        assert_eq!(hear(Some(&named), &meeting(200, &[3, 4, 5], &[]), 3), [(News::Asked, vec![5]), (News::Moved, vec![1, 4])]);
        assert_eq!(hear(Some(&named), &with(&named, |row| row.state = MeetingState::Cancelled), 1), [(News::Cancelled, vec![2, 3])]);
        assert_eq!(to_knock_for(&named), [1, 3]);
    }
}
