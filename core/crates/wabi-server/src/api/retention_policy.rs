//! How long each room keeps its messages, and the clean-up that follows from it.
//!
//! The times are in the database (`wabidb::projections::keep_times`). The writer
//! gives each message the moment at which it is over, so what is over now is one
//! short question for all rooms together. It is asked every second.

mod old_file;

use std::{collections::{BTreeMap, HashSet}, path::Path};
use futures::future::join_all;
use wabidb::projections::{keep_times::{self, RoomTimes}, messages::{MessagesProjection, Over}};
use crate::{adapter::WdbAdapter, error::{AppError, Result}, seen_files::SeenFiles, state::AppState};

pub use old_file::FILE as OLD_FILE;
pub use wabidb::projections::keep_times::{timed_ms, KeepTime, WITHOUT_A_CHOICE};

/// How many messages that are over go in one turn.
const TOGETHER: usize = 200;

/// A time somebody asked for, as it is stored.
pub(crate) fn chosen(label: &str) -> Result<String> {
    keep_times::canonical_label(label).ok_or_else(|| AppError::BadRequest("Unsupported retention duration".into()))
}

fn read_old_file(data_dir: &str) -> anyhow::Result<BTreeMap<String, RoomTimes>> {
    old_file::read(data_dir).map_err(|error| crate::small_files::stops_the_start(OLD_FILE, &Path::new(data_dir).join(OLD_FILE), error))
}

/// Whether the start will be able to read it. It is no matter when it is not there.
pub fn look_at_old_file(data_dir: &str) -> anyhow::Result<()> {
    read_old_file(data_dir).map(drop)
}

/// At the start: bring what an older version kept in a file into the database, once.
/// While a file that was there before is missing (`seen_files`), nothing is brought
/// over: the owner puts it back, or says that the server goes on without it.
pub async fn take_over(wdb: &WdbAdapter, data_dir: &str, seen: &SeenFiles) -> anyhow::Result<()> {
    if !keep_times::are_here(wdb.engine().projection_state())? {
        if seen.waits_for(OLD_FILE) {
            return Ok(());
        }
        wdb.take_over_keep_times(read_old_file(data_dir)?).await?;
    }
    seen.taken_over(OLD_FILE);
    Ok(())
}

/// The owner's word that the server goes on without the file: every room keeps its
/// messages for a day until somebody says otherwise.
pub async fn go_on_without_old_file(wdb: &WdbAdapter) -> Result<()> {
    if !keep_times::are_here(wdb.engine().projection_state())? {
        wdb.take_over_keep_times(BTreeMap::new()).await?;
    }
    Ok(())
}

/// Delete every message whose time is over, of all rooms or of one, and tell who sees
/// them. Returns how many there were.
///
/// All rooms go at the same time, and nobody who writes waits for it. A message that
/// cannot be deleted does not keep the others: it is passed over, its id is put into
/// `failed`, and the error is returned at the end.
pub async fn sweep(state: &AppState, room: Option<&str>, now_micros: i64, failed: &mut HashSet<String>) -> anyhow::Result<usize> {
    sweep_with(state, room, now_micros, failed, |room, ids| async move {
        state.wdb.erase_messages(&room, &ids, 0).await.map_err(anyhow::Error::from)
    }).await
}

async fn sweep_with<Fut: std::future::Future<Output = anyhow::Result<()>>>(
    state: &AppState, room: Option<&str>, now_micros: i64, failed: &mut HashSet<String>, delete: impl Fn(String, Vec<String>) -> Fut,
) -> anyhow::Result<usize> {
    let (mut deleted, mut first_error) = (0, None);
    loop {
        // Those that failed are still there: ask for so many more.
        let mut over = MessagesProjection::over(state.wdb.engine().projection_state(), room, now_micros, TOGETHER + failed.len())?;
        over.retain(|message| !failed.contains(&message.message_id));
        if over.is_empty() { break; }
        let mut rooms: BTreeMap<String, Vec<Over>> = BTreeMap::new();
        for message in over { rooms.entry(message.room.clone()).or_default().push(message); }
        for (gone, errors) in join_all(rooms.into_iter().map(|(room, over)| delete_in_one_room(state, room, over, &delete))).await {
            deleted += gone;
            for (id, error) in errors {
                failed.insert(id);
                first_error.get_or_insert(error);
            }
        }
        // Nothing can be deleted now: not one at a time either.
        if !state.wdb.engine().is_healthy() || state.wdb.engine().disk_is_full() { break; }
    }
    match first_error {
        Some(error) => Err(error.context(format!("{} message(s) whose time is over could not be deleted; {deleted} were", failed.len()))),
        None => Ok(deleted),
    }
}

/// How many went, and which did not.
async fn delete_in_one_room<Fut: std::future::Future<Output = anyhow::Result<()>>>(
    state: &AppState, room: String, over: Vec<Over>, delete: &impl Fn(String, Vec<String>) -> Fut,
) -> (usize, Vec<(String, anyhow::Error)>) {
    let mut errors = Vec::new();
    let ids: Vec<String> = over.iter().map(|message| message.message_id.clone()).collect();
    if let Err(error) = delete(room.clone(), ids.clone()).await {
        // One of them may be the reason. Alone, the others still go.
        for id in ids {
            let alone = if over.len() > 1 { delete(room.clone(), vec![id.clone()]).await } else { Err(anyhow::anyhow!("{error}")) };
            if let Err(error) = alone { errors.push((id, error)); }
        }
    }
    let gone: Vec<&Over> = over.iter().filter(|message| errors.iter().all(|(id, _)| *id != message.message_id)).collect();
    if gone.is_empty() { return (0, errors); }
    if let Some(messages) = state.session_messages.write().await.get_mut(&room) {
        messages.retain(|item| !item.get("id").and_then(|id| id.as_str()).is_some_and(|id| gone.iter().any(|message| message.message_id == id)));
    }
    if let Some(io) = state.socket_io() {
        // Whoever sent one of them tells the room about it first.
        let _turn = crate::channel_access::message_turn(state, &room).await;
        for message in &gone {
            crate::socketio::emit_to_who_sees(
                &io, state, &room, message.created_at_micros, "message-deleted",
                &serde_json::json!({"channelId": room, "messageId": message.message_id}),
            ).await;
        }
    }
    (gone.len(), errors)
}
