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
        seen.not_taken_over(OLD_FILE);
        if seen.waits_for(OLD_FILE) {
            return Ok(());
        }
        let rooms = read_old_file(data_dir)?;
        seen.reads(OLD_FILE);
        wdb.take_over_keep_times(rooms).await?;
    }
    seen.taken_over(OLD_FILE);
    Ok(())
}

/// The owner's word that the server goes on without the file. When there is one all the
/// same, it holds: an older version wrote it while it waited for the lost one, or somebody
/// put a backup in its place after that. A room that it does not name, and to which nobody
/// gave a time since then, keeps its messages for a day.
pub async fn go_on_without_old_file(wdb: &WdbAdapter, data_dir: &str, seen: &SeenFiles) -> anyhow::Result<()> {
    if keep_times::are_here(wdb.engine().projection_state())? {
        return seen.go_on_without(OLD_FILE);
    }
    let mut rooms = old_file::read(data_dir)?;
    rooms.values_mut().for_each(for_the_older_messages_too);
    seen.go_on_without(OLD_FILE)?;
    seen.reads(OLD_FILE);
    if let Err(error) = wdb.take_over_keep_times(rooms).await {
        seen.wait_again(OLD_FILE);
        return Err(error.into());
    }
    seen.taken_over(OLD_FILE);
    Ok(())
}

/// While an older version waited for the lost file it wrote down a day as the time a room
/// had before the owner gave it another. Nobody had said that. When the owner wants the
/// messages of this room for longer, that goes for those from before as well.
fn for_the_older_messages_too(room: &mut RoomTimes) {
    let [before, said, ..] = room.times.as_mut_slice() else { return };
    let a_day = timed_ms(WITHOUT_A_CHOICE);
    if before.label == WITHOUT_A_CHOICE && (said.label == "forever" || timed_ms(&said.label) > a_day) {
        before.label = said.label.clone();
        room.times.dedup_by(|next, before| next.label == before.label);
    }
}

/// For a version that had the times in a file (`startup::write_older_files`): write that
/// file into `folder`. The database is one that nobody has open. False when nothing was
/// written, because the server still waits for the file that was lost.
pub fn write_old_file(database: &Path, folder: &Path) -> anyhow::Result<bool> {
    let tables = wabidb::inspect::tables(database)?;
    let here = keep_times::are_here(&tables)?;
    if here {
        old_file::write(folder, keep_times::all(&tables)?)?;
    }
    Ok(here)
}

/// Delete every message whose time is over, of all rooms or of one, and tell who sees
/// them. Returns how many there were.
///
/// All rooms go at the same time, and nobody who writes waits for it. A message that
/// cannot be deleted does not keep the others: it is passed over, its id is put into
/// `failed`, and the error is returned at the end. While nothing can be saved, none
/// is tried.
pub async fn sweep(state: &AppState, room: Option<&str>, now_micros: i64, failed: &mut HashSet<String>) -> anyhow::Result<usize> {
    sweep_with(state, room, now_micros, TOGETHER, failed, |room, ids| async move {
        state.wdb.erase_messages(&room, &ids, 0).await.map_err(anyhow::Error::from)
    }).await
}

async fn sweep_with<Fut: std::future::Future<Output = anyhow::Result<()>>>(
    state: &AppState, room: Option<&str>, now_micros: i64, together: usize, failed: &mut HashSet<String>, delete: impl Fn(String, Vec<String>) -> Fut,
) -> anyhow::Result<usize> {
    let (mut deleted, mut first_error) = (0, None);
    while can_save(state) {
        // Those that failed are still there: ask for so many more.
        let mut over = MessagesProjection::over(state.wdb.engine().projection_state(), room, now_micros, together + failed.len())?;
        over.retain(|message| !failed.contains(&message.message_id));
        if over.is_empty() { break; }
        let mut rooms: BTreeMap<String, Vec<Over>> = BTreeMap::new();
        for message in over { rooms.entry(message.room.clone()).or_default().push(message); }
        for done in join_all(rooms.into_iter().map(|(room, over)| delete_in_one_room(state, room, over, &delete))).await {
            let (gone, errors) = done?;
            deleted += gone;
            for (id, error) in errors {
                failed.insert(id);
                first_error.get_or_insert(error);
            }
        }
    }
    match first_error {
        Some(error) => Err(error.context(format!("{} message(s) whose time is over could not be deleted; {deleted} were", failed.len()))),
        None => Ok(deleted),
    }
}

pub(crate) fn can_save(state: &AppState) -> bool {
    state.wdb.engine().is_healthy() && !state.wdb.engine().disk_is_full()
}

/// How many went, and which did not. An error: nothing can be saved now.
async fn delete_in_one_room<Fut: std::future::Future<Output = anyhow::Result<()>>>(
    state: &AppState, room: String, over: Vec<Over>, delete: &impl Fn(String, Vec<String>) -> Fut,
) -> anyhow::Result<(usize, Vec<(String, anyhow::Error)>)> {
    let mut errors = Vec::new();
    let ids: Vec<String> = over.iter().map(|message| message.message_id.clone()).collect();
    if let Err(error) = delete(room.clone(), ids.clone()).await {
        // One of them may be the reason. Alone, the others still go.
        for id in ids {
            if !can_save(state) { return Err(error); }
            let alone = if over.len() > 1 { delete(room.clone(), vec![id.clone()]).await } else { Err(anyhow::anyhow!("{error:#}")) };
            if let Err(error) = alone { errors.push((id, error)); }
        }
    }
    let gone: Vec<&Over> = over.iter().filter(|message| errors.iter().all(|(id, _)| *id != message.message_id)).collect();
    if gone.is_empty() { return Ok((0, errors)); }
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
    Ok((gone.len(), errors))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

    async fn server() -> (tempfile::TempDir, Arc<AppState>) {
        let dir = tempfile::tempdir().unwrap();
        let path = |name: &str| dir.path().join(name).to_string_lossy().to_string();
        std::fs::create_dir_all(path("uploads")).unwrap();
        let config = crate::config::ServerConfig {
            host: "127.0.0.1".into(),
            port: 3001,
            data_dir: dir.path().to_string_lossy().to_string(),
            uploads_dir: path("uploads"),
            jwt_secret: "test-secret".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test-node".into(),
            is_primary: true,
            server_role: crate::config::ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path("blacklist.txt"),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: Default::default(),
        };
        let state = Arc::new(AppState::new(config).await.unwrap());
        (dir, state)
    }

    /// A room that keeps its messages for this long, and messages in it.
    async fn room(state: &AppState, keeps: Option<&str>, messages: usize) -> (String, Vec<String>) {
        let room = state.wdb.create_channel("room", ChannelKind::Text, 1, false).await.unwrap();
        if let Some(label) = keeps { state.wdb.set_keep_time(&room, label, &[], 1).await.unwrap(); }
        let mut sent = vec![];
        for n in 0..messages { sent.push(state.wdb.send_message(&room, 1, &format!("{n}"), false, &[]).await.unwrap()); }
        (room, sent)
    }

    async fn is_there(state: &AppState, id: &str) -> bool {
        !state.wdb.get_message_typed(id).await.unwrap().unwrap().is_deleted
    }

    #[tokio::test]
    async fn what_is_over_goes_from_every_room_in_turns_and_the_rest_stays() {
        let (_dir, state) = server().await;
        let (long, mut over) = room(&state, Some("5s"), 5).await;
        over.extend(room(&state, Some("5s"), 1).await.1);
        let kept = [room(&state, None, 1).await.1, room(&state, Some("forever"), 1).await.1].concat();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let now = chrono::Utc::now().timestamp_micros() + 5_000_000;
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let new = state.wdb.send_message(&long, 1, "new", false, &[]).await.unwrap();
        // Somebody writes at the same time. Neither waits for the other.
        let _writes = state.retention_policy_lock.read().await;
        let turns = Mutex::new(vec![]);
        let deleted = sweep_with(&state, None, now, 2, &mut HashSet::new(), |room, ids| {
            turns.lock().unwrap().push(ids.len());
            let state = &state;
            async move { Ok(state.wdb.erase_messages(&room, &ids, 0).await?) }
        }).await.unwrap();
        assert_eq!((deleted, turns.into_inner().unwrap()), (6, vec![2, 2, 1, 1]), "two at a time, the longest overdue first");
        for id in &over { assert!(!is_there(&state, id).await, "{id} is still there"); }
        for id in kept.iter().chain([&new]) { assert!(is_there(&state, id).await, "{id} is gone"); }
        assert_eq!(sweep(&state, None, now, &mut HashSet::new()).await.unwrap(), 0);
        assert_eq!(sweep(&state, Some(&long), now + 1_000_000, &mut HashSet::new()).await.unwrap(), 1);
        assert_eq!(sweep(&state, Some("no such room"), now, &mut HashSet::new()).await.unwrap(), 0);
    }

    /// Alone or in one save with others.
    #[tokio::test]
    async fn a_message_that_cannot_be_deleted_does_not_keep_the_others() {
        let (_dir, state) = server().await;
        for (which, together) in [(0, 1), (3, 1), (0, 3), (3, 3)] {
            let (room, sent) = room(&state, Some("5s"), 4).await;
            let now = chrono::Utc::now().timestamp_micros() + 6_000_000;
            let tried = Mutex::new(vec![]);
            let delete = |room: String, ids: Vec<String>| {
                let bad = ids.contains(&sent[which]);
                tried.lock().unwrap().push(ids.clone());
                let state = &state;
                async move {
                    anyhow::ensure!(!bad, "unreadable");
                    Ok(state.wdb.erase_messages(&room, &ids, 0).await?)
                }
            };
            let mut failed = HashSet::new();
            let told = format!("{:#}", sweep_with(&state, Some(&room), now, together, &mut failed, delete).await.expect_err("nobody was told"));
            assert!(told.contains("1 message(s)") && told.contains("3 were") && told.contains("unreadable"), "{told}");
            for (n, id) in sent.iter().enumerate() { assert_eq!(is_there(&state, id).await, n == which, "{n}"); }
            assert_eq!(failed, HashSet::from([sent[which].clone()]));
            // Not again before the caller says so.
            tried.lock().unwrap().clear();
            assert_eq!(sweep_with(&state, Some(&room), now, together, &mut failed, delete).await.unwrap(), 0);
            assert!(tried.lock().unwrap().is_empty());
            assert!(sweep_with(&state, Some(&room), now, together, &mut HashSet::new(), delete).await.is_err());
            assert_eq!(*tried.lock().unwrap(), [[sent[which].clone()]]);
        }
    }
}
