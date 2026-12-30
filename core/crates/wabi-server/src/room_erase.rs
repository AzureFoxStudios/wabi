//! Erase what was in a deleted room: its messages, and everything its tools held.
//!
//! The delete itself notes in the database what there is to erase
//! (`wabidb::projections::deleted_rooms`). A stop at any moment therefore loses
//! nothing of it: `finish_pending` goes on, every minute and right after a start.
//! What stays, and why: `docs/architecture/overview.md`, "Deleting a room".

use std::time::{Duration, Instant};

use wabidb::{engine::wabi_store::WabiStore, projections::deleted_rooms};

use crate::{error::Result, state::AppState};

/// How long the answer to a delete waits for this. Within it a hundred thousand
/// messages go; the app waits eight seconds for the whole answer.
const ANSWER_WAITS: Duration = Duration::from_secs(3);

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

/// Erase what is left of every deleted room: of one with very many messages, or
/// after an error or a stop.
pub async fn finish_pending(state: &AppState) {
    let _one = ONE_AT_A_TIME.lock().await;
    let done = async {
        let rooms = deleted_rooms::to_erase(state.wdb.engine().projection_state())?;
        erase(state, &rooms, None).await
    };
    if let Err(error) = done.await {
        not_yet(&error);
    }
}

fn not_yet(error: &crate::error::AppError) {
    tracing::warn!(%error, "a deleted room could not be erased yet; it is tried again in a minute");
}

async fn erase(state: &AppState, rooms: &[String], until: Option<Instant>) -> Result<()> {
    for room in rooms {
        let mut left = deleted_rooms::is_left(state.wdb.engine().projection_state(), room)?;
        if left {
            // Before the last step: after that nothing says that it is still to be done.
            crate::forum_extras::forget_room(state, room)?;
        }
        while left {
            let begun = Instant::now();
            left = state.instance_operations.run(state.wdb.erase_some_of_deleted_room(room)).await?;
            if until.is_some_and(|until| Instant::now() >= until) {
                return Ok(());
            }
            if left {
                tokio::time::sleep(begun.elapsed().min(LONGEST_PAUSE)).await;
            }
        }
    }
    Ok(())
}
