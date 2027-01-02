//! Erase what was in a deleted room: its messages, everything its tools held, and
//! at last the files uploaded there (`upload_uses::erase_files_of_rooms`).
//!
//! The delete itself notes in the database what there is to erase
//! (`wabidb::projections::deleted_rooms`). A stop at any moment therefore loses
//! nothing of it: `finish_pending` goes on, every minute and right after a start.
//! What stays, and why: `docs/architecture/overview.md`, "Deleting a room".

use std::time::{Duration, Instant};

use wabidb::projections::deleted_rooms;

use crate::{adapter::deleted_rooms::HeldIn, error::Result, state::AppState, upload_uses::RoomsClosing};

/// How long the answer to a delete waits for this. Within it a hundred thousand
/// messages go; the app waits fifteen seconds for the whole answer.
const ANSWER_WAITS: Duration = Duration::from_secs(3);

/// Presentations of so many bytes together go in one step, or a single one that is larger.
const PRESENTATIONS_AT_ONCE: usize = 8 * 1024 * 1024;

/// Between two steps others write, for as long as the step took and no longer than this.
const LONGEST_PAUSE: Duration = Duration::from_millis(50);

/// Two at once would only take turns on the same rooms.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// What the answer to a delete says about the messages of the rooms.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Erased {
    /// How many there were.
    pub messages: u64,
    /// The rest goes on without anybody waiting for it.
    pub going_on: bool,
}

/// Erase these rooms, for a few seconds. Of one that was not deleted nothing goes.
pub(crate) async fn finish(state: &AppState, rooms: &[String]) -> Result<Erased> {
    let until = Instant::now() + ANSWER_WAITS;
    if let Ok(_one) = tokio::time::timeout(ANSWER_WAITS, ONE_AT_A_TIME.lock()).await {
        if let Err(error) = erase(state, rooms, Some(until)).await {
            not_yet(&error);
        }
    }
    let stored = state.wdb.engine().projection_state();
    let mut erased = Erased::default();
    for room in rooms {
        erased.messages += deleted_rooms::get(stored, room)?.map_or(0, |room| room.messages);
        erased.going_on |= deleted_rooms::is_left(stored, room)?;
    }
    Ok(erased)
}

/// Close the files of these rooms and erase the rooms, where nobody waits for an answer.
/// Call it without the membership gate.
pub(crate) async fn finish_noted(state: &AppState, noted: &RoomsClosing) {
    crate::upload_uses::close_files_of_noted_rooms(state, noted).await;
    if let Err(error) = finish(state, &noted.rooms).await {
        tracing::warn!(%error, rooms = ?noted.rooms, "whether these rooms are erased cannot be told");
    }
}

/// Erase what is left of every deleted room: of one with very many messages, or
/// after an error or a stop. Then its files.
pub async fn finish_pending(state: &AppState) {
    let done = async {
        let _one = ONE_AT_A_TIME.lock().await;
        let rooms = deleted_rooms::to_erase(state.wdb.engine().projection_state())?;
        erase(state, &rooms, None).await
    };
    if let Err(error) = done.await {
        not_yet(&error);
    }
    crate::upload_uses::erase_files_of_rooms(state).await;
}

fn not_yet(error: &crate::error::AppError) {
    tracing::warn!(%error, "a deleted room could not be erased yet; it is tried again in a minute");
}

async fn erase(state: &AppState, rooms: &[String], until: Option<Instant>) -> Result<()> {
    let mut left = Vec::new();
    for room in rooms {
        if deleted_rooms::is_left(state.wdb.engine().projection_state(), room)? {
            left.push(room.clone());
        }
    }
    if left.is_empty() {
        return Ok(());
    }
    let looking = state.wdb.presentations_held_in(&left);
    let held = match until {
        // The answer does not wait longer for this either. The rest comes within a minute.
        Some(until) => match tokio::time::timeout_at(until.into(), looking).await {
            Ok(held) => held?,
            Err(_) => return Ok(()),
        },
        None => looking.await?,
    };
    for room in &left {
        let held = held.iter().filter(|presentation| presentation.room == *room);
        if let Err(error) = erase_room(state, room, in_steps(held), until).await {
            // What stands in the way of this room is nothing of the others'.
            tracing::warn!(%room, %error, "a deleted room could not be erased yet; it is tried again in a minute");
        }
        if is_over(until) {
            break;
        }
    }
    Ok(())
}

fn is_over(until: Option<Instant>) -> bool {
    until.is_some_and(|until| Instant::now() >= until)
}

/// The names of these presentations, so many together as one step erases.
fn in_steps<'a>(held: impl Iterator<Item = &'a HeldIn>) -> Vec<Vec<String>> {
    let (mut steps, mut step, mut size) = (Vec::new(), Vec::new(), 0);
    for presentation in held {
        if !step.is_empty() && size + presentation.size > PRESENTATIONS_AT_ONCE {
            steps.push(std::mem::take(&mut step));
            size = 0;
        }
        size += presentation.size;
        step.push(presentation.key.clone());
    }
    steps.push(step);
    steps
}

/// Everything beside the tables of the room goes before the last step: after that
/// nothing says that it is still to be done.
async fn erase_room(state: &AppState, room: &str, mut presentations: Vec<Vec<String>>, until: Option<Instant>) -> Result<()> {
    crate::forum_extras::forget_room(state, room)?;
    // Only private chats have shared notes, and of those only a group ends here.
    if room.starts_with("group-") {
        crate::api::conversation_notes::remove_channel_notes(&state.config.data_dir, room)?;
    }
    #[cfg(feature = "wabi-lore")]
    if let Some(project) = deleted_rooms::number_of(room) {
        state.lore_backups.forget(project);
    }
    loop {
        let begun = Instant::now();
        let next = presentations.pop().unwrap_or_default();
        let left = state.instance_operations.run(state.wdb.erase_some_of_deleted_room(room, next)).await?;
        if !left || is_over(until) {
            return Ok(());
        }
        tokio::time::sleep(begun.elapsed().min(LONGEST_PAUSE)).await;
    }
}
