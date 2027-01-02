//! Erase a DM once everyone in it has deleted it (owner's answer to question
//! 24). What is left to erase is read from the marks alone
//! (`crate::conversation_hidden`), so an erase that was cut short, by an error
//! or a crash, is done again from the start: every step may run twice, and the
//! marks go last. Until then nobody can open the DM.
//!
//! The text is gone from the database then, as with every deleted message
//! (docs/architecture/PERSISTENCE_MODEL.md, "What a delete does"); backups that
//! were made before still have it.

use std::{path::Path, time::{Duration, Instant}};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore, projections::{forum::ForumProjection, messages::MessagesProjection}};

use crate::{
    channel_access::{marks_unreadable, people_in_number},
    conversation_hidden::{all_deleted, unseen_before},
    error::{AppError, Result},
    state::AppState,
    upload_uses::{close_unused_of_chat, look_for_uses_outside_chat, ChatFiles, OutsideUse},
};

async fn people(state: &AppState, channel_id: &str) -> Result<Vec<u64>> {
    Ok(state.wdb.list_channel_members(channel_id).await?.into_iter().map(|member| member.user_id).collect())
}

/// True when this DM has marks and nobody keeps it any more.
async fn is_due(state: &AppState, channel_id: &str) -> Result<bool> {
    let marks = state.conversation_hidden.marks(channel_id).map_err(marks_unreadable)?;
    if marks.is_empty() {
        return Ok(false);
    }
    Ok(match state.wdb.get_channel(channel_id).await? {
        Some(channel) if channel.channel_kind != ChannelKind::Dm => false,
        Some(_) => all_deleted(&marks, &people(state, channel_id).await?),
        // The DM itself went, and the marks did not: only the rest is left. Or this is
        // another database, an older one or an empty one, and in the right one somebody
        // still has the DM and its files.
        None => people_in_number(channel_id).is_some_and(|both| all_deleted(&marks, &both.map(|person| person as u64))),
    })
}

/// The moment before which nobody in this DM sees anything, when each of them
/// deleted it at some time.
pub(crate) async fn unseen(state: &AppState, channel_id: &str) -> Result<Option<i64>> {
    let marks = state.conversation_hidden.marks(channel_id).map_err(marks_unreadable)?;
    if marks.is_empty() {
        return Ok(None);
    }
    let people = people(state, channel_id).await?;
    Ok(if people.is_empty() { None } else { unseen_before(&marks, &people) })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Turn {
    NotDue,
    /// The turn is over and something is left.
    More,
    Done,
}

/// How many things (posts, pages, works, files) one turn erases.
const TURN: usize = 40;

/// How long opening a chat goes on with its erase. The app waits eight seconds
/// for an answer.
const OPENING_ERASES: Duration = Duration::from_secs(5);

/// One turn, for a caller that holds the gate already. Most chats are done with
/// it. False when something is left. `looked` is `look_before_delete`; without
/// it, files that still open are left for `finish_in_turns`.
///
/// Call it with the membership gate held for writing: then no message, note or
/// upload that was let in before is still on its way.
pub(crate) async fn finish_part(state: &AppState, channel_id: &str, looked: Option<&ChatFiles<'_>>) -> Result<bool> {
    Ok(erase(state, channel_id, TURN, looked).await? != Turn::More)
}

/// Where the files of this DM are used, looked for before the gate is taken, when the
/// delete of `user_id` will be the last one. It reads everything stored, so it is
/// done for somebody in the DM only.
pub(crate) async fn look_before_delete<'a>(state: &'a AppState, channel_id: &str, user_id: i64) -> Option<ChatFiles<'a>> {
    let marks = state.conversation_hidden.marks(channel_id).ok()?;
    let mut leaving = false;
    for person in people(state, channel_id).await.ok()? {
        if person as i64 == user_id {
            leaving = true;
        } else if !marks.contains_key(&person) && !state.is_bot_user(person).await {
            return None;
        }
    }
    if !leaving || state.wdb.get_channel_kind(channel_id).await.as_deref() != Some("dm") {
        return None;
    }
    Some(look_for_uses_outside_chat(state, channel_id).await)
}

/// Erase the DM if everyone deleted it, for a caller that does not hold the
/// gate. It takes it for one turn at a time. Between two turns the marks keep
/// the DM closed; `create-dm` makes nothing new there before the erase has
/// ended, and then this stops.
pub async fn finish_in_turns(state: &AppState, channel_id: &str) -> Result<()> {
    finish_until(state, channel_id, None).await
}

/// `finish_in_turns` before somebody opens the chat again, for a few seconds.
pub(crate) async fn finish_before_opening(state: &AppState, channel_id: &str) -> Result<()> {
    finish_until(state, channel_id, Some(Instant::now() + OPENING_ERASES)).await
}

async fn finish_until(state: &AppState, channel_id: &str, until: Option<Instant>) -> Result<()> {
    if !is_due(state, channel_id).await? {
        return Ok(());
    }
    let mut looked = look_for_uses_outside_chat(state, channel_id).await;
    while is_due(state, channel_id).await? {
        // Nobody can open the DM any more, so this does not go on for ever.
        if !looked.is_complete(state, channel_id).await {
            looked = look_for_uses_outside_chat(state, channel_id).await;
        }
        let _membership = state.membership_gate.write().await;
        if erase(state, channel_id, TURN, Some(&looked)).await? != Turn::More || until.is_some_and(|until| Instant::now() >= until) {
            break;
        }
    }
    Ok(())
}

/// `looked`: what is known about the files. Without it an open file is left for
/// the next turn.
async fn erase(state: &AppState, channel_id: &str, mut left: usize, looked: Option<&ChatFiles<'_>>) -> Result<Turn> {
    if !is_due(state, channel_id).await? {
        return Ok(Turn::NotDue);
    }
    let actor = state.conversation_hidden.marks(channel_id).map_err(marks_unreadable)?
        .keys().next().copied().unwrap_or(0);
    let there = state.wdb.get_channel(channel_id).await?.is_some();
    {
        let _retention = state.retention_policy_lock.write().await;
        if state.wdb.last_message_made(channel_id)?.is_some() {
            state.wdb.clear_channel_messages(channel_id, actor).await?;
        }
        state.session_messages.write().await.remove(channel_id);
    }
    if there && !erase_rooms_tools(state, channel_id, actor, &mut left).await? {
        return Ok(Turn::More);
    }
    // Before the files: a note of this DM that names one is no use outside it.
    crate::api::conversation_notes::remove_channel_notes(&state.config.data_dir, channel_id)?;
    if !erase_files(state, channel_id, actor, &mut left, looked).await? {
        return Ok(Turn::More);
    }
    state.upload_state.drop_channel(channel_id).await?;
    crate::call_access::end_with_dm(state, channel_id, actor).await?;
    crate::socketio::evict_channel_games(state, channel_id);
    crate::api::e2ee::forget_albums_agreement(state, channel_id).await?;
    crate::api::workspace::unlink_channel(state, channel_id).await?;
    state.conversation_bots.forget(channel_id).map_err(not_erased)?;
    state.live_channel_ttl_ms.write().await.remove(channel_id);
    state.live_channel_cap.write().await.remove(channel_id);
    state.wdb.delete_channel(channel_id, actor).await?;
    state.conversation_hidden.forget(channel_id).await?;
    tracing::info!("a direct chat was erased: everyone in it had deleted it");
    Ok(Turn::Done)
}

fn not_erased(error: crate::sidecar_store::SidecarError) -> AppError {
    AppError::Internal(format!("a deleted chat could not be erased completely: {error}"))
}

/// Take one from what this turn may still do; false when nothing is left.
fn one_more(left: &mut usize) -> bool {
    let more = *left > 0;
    *left = left.saturating_sub(1);
    more
}

/// Forum, wiki, albums, gallery, incidents and whiteboards of the DM. False
/// when the turn ended before all of it was gone.
async fn erase_rooms_tools(state: &AppState, channel_id: &str, actor: u64, left: &mut usize) -> Result<bool> {
    // Threads whose first post is already deleted can still hold replies.
    let threads = ForumProjection::list_threads(&state.wdb.engine().projection_state(), channel_id, true)?;
    for thread in threads {
        for post in state.wdb.list_forum_posts(channel_id, &thread.post_id).await? {
            if !one_more(left) { return Ok(false); }
            state.wdb.delete_forum_post(channel_id, &thread.post_id, &post.post_id, actor).await?;
        }
    }
    for page in state.wdb.list_wiki_pages(channel_id).await? {
        if !one_more(left) { return Ok(false); }
        state.wdb.delete_wiki_page(channel_id, &page.page_id, actor).await?;
    }
    for scope in ["channel", "dm"] {
        for album in state.wdb.list_albums(scope, channel_id).await? {
            if !one_more(left) { return Ok(false); }
            state.wdb.delete_album(scope, channel_id, &album.album_id, actor).await?;
        }
    }
    for work in state.wdb.list_gallery_works(channel_id).await? {
        if !one_more(left) { return Ok(false); }
        state.wdb.delete_gallery_work(channel_id, &work.work_id, actor).await?;
    }
    for incident in state.wdb.list_incidents(channel_id).await? {
        // There is no delete for an incident; an empty one is left, which no
        // list shows.
        if !crate::api::incidents::erased(&incident) {
            if !one_more(left) { return Ok(false); }
            let empty = wabidb::domain::IncidentUpdate {
                title: Some(String::new()),
                description: Some(String::new()),
                severity: Some(String::new()),
                status: Some(crate::api::incidents::ERASED.into()),
                assigned_user_id: Some(None),
            };
            state.wdb.update_incident(channel_id, &incident.incident_id, empty, actor).await?;
        }
    }
    for board in crate::api::whiteboard_policy::boards_in_use(state, channel_id).await? {
        // Nor for a board. It keeps counting its versions, so a late save of
        // the old drawing does not fit any more.
        let Some(stored) = state.wdb.get_whiteboard_doc(&board).await? else { continue };
        let old: serde_json::Value = serde_json::from_str(&stored).unwrap_or_default();
        let version = old["version"].as_u64().unwrap_or(0);
        if old["elements"].as_array().is_none_or(|elements| !elements.is_empty()) || old.as_object().is_some_and(|fields| fields.len() > 3) {
            if !one_more(left) { return Ok(false); }
            let empty = serde_json::json!({ "boardId": board, "version": version + 1, "elements": [] });
            state.wdb.put_whiteboard_doc(&board, &empty.to_string()).await?;
        }
        crate::socketio::remove_board_version(&board);
    }
    Ok(true)
}

/// Files uploaded to the DM: the address stops working, then the bytes go. One that
/// is used outside the DM stays as it is, like the files of a deleted message or room.
/// Not the store by fingerprint (`blobs`): the same bytes sent to another room
/// share one entry there, and nothing tells that they were.
async fn erase_files(state: &AppState, channel_id: &str, actor: u64, left: &mut usize, looked: Option<&ChatFiles<'_>>) -> Result<bool> {
    let folder = Path::new(&state.config.uploads_dir);
    let (mut open, mut unsaved, mut going, mut away) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let mut all = true;
    for file in state.upload_registry.by_channel(channel_id).await {
        // The registry only holds names it made, but this deletes: look again.
        if Path::new(&file.filename).file_name().and_then(|name| name.to_str()) != Some(file.filename.as_str()) {
            continue;
        }
        let revoked = state.upload_registry.is_revoked(&file.filename).await;
        let saved = state.upload_registry.is_closed_for_good(&file.filename, state.wdb.engine())?;
        if saved && !folder.join(&file.filename).exists() {
            away.push(file.filename);
            continue;
        }
        let outside = looked.map_or(OutsideUse::Unknown, |looked| looked.about(&file.filename));
        if !revoked && outside == OutsideUse::Used {
            continue;
        }
        if (!revoked && outside == OutsideUse::Unknown) || !one_more(left) {
            all = false;
            break;
        }
        if saved { going.push(file.filename) } else if revoked { unsaved.push(file.filename) } else { open.push(file.filename) }
    }
    // Almost all of these were erased already. One that is only away, as with its disk, goes
    // when it comes back.
    state.upload_registry.erase_when_back(&away).await?;
    // Closed in memory only, by a closing that could not be saved. A start that finds a
    // file neither closed nor on the disk calls it lost, so that is saved first.
    if !unsaved.is_empty() {
        state.upload_registry.revoke_all(&unsaved, state.wdb.engine(), actor).await?;
        going.extend(unsaved);
    }
    if let Some(looked) = looked {
        if !open.is_empty() && state.seen_files.is_waiting() {
            return Err(AppError::ServiceUnavailable("a settings file is missing and may name the files of this chat".into()));
        }
        going.extend(close_unused_of_chat(state, looked, channel_id, &open, actor).await?);
    }
    let mut removed = false;
    for name in going {
        // First: the next round passes over a file that is gone already.
        state.small_copies.remove(&name).await?;
        match tokio::fs::remove_file(folder.join(&name)).await {
            Ok(()) => removed = true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => state.upload_registry.erase_when_back(&[name]).await?,
            Err(error) => return Err(error.into()),
        }
    }
    if removed {
        crate::upload_registry::sync_upload_directory(folder).await?;
    }
    Ok(all)
}

/// Finish what an error or a crash left, and drop messages and notes nobody sees any
/// more. Every minute, for the first time right after the server started.
pub async fn finish_pending(state: &AppState) {
    let ids = match state.conversation_hidden.channel_ids() {
        Ok(ids) => ids,
        Err(error) => {
            tracing::warn!(%error, "deleted chats were not looked through");
            return;
        }
    };
    for id in ids {
        let result = async {
            if is_due(state, &id).await? {
                finish_in_turns(state, &id).await?;
            } else if let Some(before) = unseen(state, &id).await? {
                drop_messages_before(state, &id, before).await?;
                // The file is looked at without the lock; almost always nothing is left.
                if !crate::api::conversation_notes::has_notes_before(&state.config.data_dir, &id, before)? {
                    return Ok(());
                }
                let _policy = state.retention_policy_lock.write().await;
                crate::api::conversation_notes::remove_notes_before(&state.config.data_dir, &id, before)?;
            }
            Ok::<_, AppError>(())
        }.await;
        if let Err(error) = result {
            tracing::warn!(%error, "a deleted chat could not be erased yet; it is tried again in a minute");
        }
    }
}

/// How many messages one save deletes here.
const TOGETHER: usize = 200;

/// What everyone in a DM deleted for themselves is over, whatever time the DM keeps
/// its messages. Nobody is told: nobody sees it.
async fn drop_messages_before(state: &AppState, channel_id: &str, before: i64) -> Result<()> {
    loop {
        // The first messages of a room are its oldest.
        let ids = MessagesProjection::first_made_before(state.wdb.engine().projection_state(), channel_id, before, TOGETHER)?;
        if ids.is_empty() { return Ok(()); }
        state.wdb.erase_messages(channel_id, &ids, 0).await?;
        if let Some(messages) = state.session_messages.write().await.get_mut(channel_id) {
            messages.retain(|item| !item.get("id").and_then(|id| id.as_str()).is_some_and(|id| ids.iter().any(|gone| gone == id)));
        }
    }
}
