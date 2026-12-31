//! Tells people about their meetings: that they were asked, that one was moved or
//! cancelled, and ten minutes before it begins.
//!
//! The knock goes by what is stored, looked at twice a minute. If the server was off at
//! that minute, it comes when the server is back, as "started 4 minutes ago", as long as
//! the meeting lasts. What was knocked for is saved with the meeting first, so a restart
//! knocks for nothing twice.
use std::{sync::Arc, time::Duration};

use wabidb::{
    engine::wabi_store::WabiStore,
    projections::meetings::{Coming, MeetingRecord, MeetingState},
};

use crate::{adapter::meetings::KNOCK_BEFORE_MILLIS, api::push, channel_access, state::AppState};

const EVERY: Duration = Duration::from_secs(30);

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
pub fn to_knock_for(meeting: &MeetingRecord) -> Vec<u64> {
    meeting.answers.iter().filter(|answer| answer.coming != Coming::No).map(|answer| answer.user_id).collect()
}

/// Without holding up whoever pressed the button.
pub(crate) fn tell(state: &Arc<AppState>, news: News, meeting: &MeetingRecord, people: Vec<u64>, by: i64) {
    if people.iter().all(|id| *id as i64 == by) {
        return;
    }
    let (state, meeting) = (state.clone(), meeting.clone());
    tokio::spawn(async move {
        tell_now(&state, news, &meeting, people.into_iter().filter(|id| *id as i64 != by).collect(), by).await;
    });
}

async fn tell_now(state: &AppState, news: News, meeting: &MeetingRecord, people: Vec<u64>, by: i64) {
    let now = chrono::Utc::now().timestamp_millis();
    let from = match state.wdb.get_user(by as u64).await {
        Ok(Some(user)) => user.username,
        _ => String::new(),
    };
    let words = words(news, &from, meeting.starts_at_millis, now);
    // Of no use to anybody once it is over.
    let useful = ((meeting.ends_at_millis() - now) / 1000).clamp(60, 24 * 60 * 60) as u32;
    let mut room = None;
    for person in people {
        // They may have left the room or been banned since they were asked.
        let Ok(channel) = channel_access::require_access(state, person as i64, &meeting.channel_id).await else { continue };
        let room = room.get_or_insert_with(|| channel.name.trim().to_owned());
        push::notify_about_meeting(state, person as i64, &meeting.meeting_id, room, &words, &meeting.channel_id, useful).await;
    }
}

pub fn spawn(state: Arc<AppState>) {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(EVERY);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            state.instance_operations.run(look(&state, chrono::Utc::now().timestamp_millis())).await;
        }
    });
}

/// One round. Gives back which meetings were knocked for.
pub async fn look(state: &AppState, now: i64) -> Vec<String> {
    let due = |row: &&MeetingRecord| {
        row.state == MeetingState::On && row.knocked_for_millis != Some(row.starts_at_millis) && row.starts_at_millis - now <= KNOCK_BEFORE_MILLIS && !row.is_over(now)
    };
    let mut knocked = vec![];
    for row in state.wdb.meetings_now(now).iter().filter(due) {
        match state.wdb.take_meeting_knock(&row.channel_id, &row.meeting_id, row.starts_at_millis).await {
            Ok(Some(meeting)) => {
                tell_now(state, News::Begins, &meeting, to_knock_for(&meeting), meeting.created_by_user_id as i64).await;
                knocked.push(meeting.meeting_id);
            }
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "[meetings] a knock could not be saved; it is tried again"),
        }
    }
    knocked
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
