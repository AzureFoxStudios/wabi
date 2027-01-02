//! Rooms that somebody deleted, and the end of everything that was in them.
//!
//! The change that takes a room off the list also notes it here: in [`TABLE`] for good,
//! when it went and how many messages it held, and in [`TO_ERASE`] until nothing of it
//! is stored any more. The server then asks for one step after the other
//! ([`erase_some`]). Each is a change of its own: others write in between, and after a
//! stop at any moment it is still noted what is left to do.
//!
//! Nobody hears of each message, so none gets a line in `deleted_messages`. The lines of
//! messages that were deleted before the room stay: who kept a copy of it must still
//! learn of them.
//!
//! The log of an older version does not ask for this. What the rooms deleted back then
//! left behind stays where it is; `inspect::left_behind` counts it.

use super::audit::AuditEntry;
use super::handler::{DurableEvent, Projection};
use super::{
    albums, call_participants, call_sessions, call_signals, channel_members, lore, meeting_hours, meetings, messages, project_decisions, project_handovers,
    project_reviews, project_rules, project_runs, project_tasks, room_placement, voice_restrictions, webhooks, workspace,
};
use crate::command::{EventToWrite, RoomOwnerPrecondition};
use crate::error::{Result, WabiError};
use crate::store::rows::{self, Table};
use crate::store::{end_of_prefix, ProjectionState};
use serde::{Deserialize, Serialize};

pub const TABLE: &str = "deleted_rooms";
/// Its rows have no value.
pub const TO_ERASE: &str = "rooms_to_erase";
pub const ERASED: &str = "deleted_room_erased";

/// What stays of a deleted room: no name and no text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedRoom {
    pub at_micros: i64,
    /// The account that deleted it; 0 is the server itself.
    pub by_user: u64,
    /// The number of the change it went with.
    pub seq: u64,
    /// How many messages it held then.
    pub messages: u64,
}

/// What the event `channel_deleted` says under `erase` when the content of the room goes
/// with it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Erase {
    pub at_micros: i64,
    pub by_user: u64,
}

fn unreadable(error: impl ToString) -> WabiError {
    WabiError::Corrupt { location: TABLE.into(), detail: error.to_string() }
}

// ---- Reading ---------------------------------------------------------------

/// `None`: nobody deleted it, or a version did that left its content.
pub fn get(state: &ProjectionState, room: &str) -> Result<Option<DeletedRoom>> {
    state.get(TABLE, room.as_bytes())?.map(|row| serde_json::from_slice(&row).map_err(unreadable)).transpose()
}

/// Whether something of this deleted room may still be stored.
pub fn is_left(state: &ProjectionState, room: &str) -> Result<bool> {
    Ok(state.get(TO_ERASE, room.as_bytes())?.is_some())
}

/// Every deleted room of which something may still be stored.
pub fn to_erase(state: &ProjectionState) -> Result<Vec<String>> {
    let mut rooms = Vec::new();
    state.for_each(TO_ERASE, |room, _| rooms.push(String::from_utf8_lossy(room).into_owned()))?;
    Ok(rooms)
}

// ---- The changes -----------------------------------------------------------

/// The room went off the list in this change. What it held is still there.
pub(crate) fn note(state: &ProjectionState, room: &str, seq: u64, erase: &Erase) -> Result<()> {
    let messages = messages::count_in(state, room)?;
    let deleted = DeletedRoom { at_micros: erase.at_micros, by_user: erase.by_user, seq, messages };
    state.insert(TABLE, room, serde_json::to_vec(&deleted).expect("JSON"))?;
    state.insert(TO_ERASE, room, b"")
}

/// What the event [`ERASED`] asks for.
#[derive(Serialize, Deserialize)]
struct Step {
    room: String,
    presentations: Vec<String>,
}

/// Erase the next part of a deleted room. [`is_left`] says whether it was the last.
pub fn erase_some(room: &str) -> EventToWrite {
    erase_presentations(room, Vec::new())
}

/// Erase these presentations, which were held in a deleted room. They lie among everybody's
/// documents, say only inside which room it was, and can have many megabytes each. So the
/// server looks for them beside the writer, and asks for this before [`erase_some`], whose
/// last step ends it.
pub fn erase_presentations(room: &str, presentations: Vec<String>) -> EventToWrite {
    let step = Step { room: room.into(), presentations };
    EventToWrite { stream_id: TABLE.into(), event_type: ERASED.into(), payload: serde_json::to_vec(&step).expect("JSON") }
}

/// Nothing is written into a room that is gone, whatever let the write in before. Only a
/// call that was still on there may end.
pub(crate) fn preflight(events: &[EventToWrite], owner: Option<&RoomOwnerPrecondition>, state: &ProjectionState) -> Result<()> {
    let named = owner.map(|owner| room_of(&owner.channel_id));
    for event in events.iter().filter(|event| !matches!(&*event.event_type, "call_session_ended" | "call_participant_left")) {
        // The stream of most changes is their room.
        let of_lore = room_of_lore(event);
        let stream = Some(of_lore.as_deref().unwrap_or(&event.stream_id)).filter(|stream| Some(*stream) != named);
        for room in named.into_iter().chain(stream) {
            if state.get(TABLE, room.as_bytes())?.is_some() {
                return Err(WabiError::NotFound { what: format!("room {room}, which was deleted") });
            }
        }
    }
    Ok(())
}

/// Lore names a room by its number. Its project itself may still change: the owner can give
/// it to another room. So may what is written down about a file from the chat that came into
/// the project of another room.
fn room_of_lore(event: &EventToWrite) -> Option<String> {
    const IN_ITS_ROOM: [&str; 4] = ["lore_binding_set", "lore_commit", "lore_file_change", "lore_token_minted"];
    let number = || event.stream_id.parse::<i64>().ok();
    IN_ITS_ROOM.contains(&&*event.event_type).then(number).flatten().map(|number| format!("ch_{number:x}"))
}

/// The number by which Lore names this room.
pub fn number_of(room: &str) -> Option<i64> {
    let number = i64::from_str_radix(room.strip_prefix("ch_")?, 16).ok()?;
    (format!("ch_{number:x}") == room).then_some(number)
}

/// A drawing on a file stands under the name of its room and the file.
fn room_of(name: &str) -> &str {
    name.strip_prefix(REVIEW).and_then(|rest| rest.split_once(':')).map_or(name, |(room, _)| room)
}

/// The begin of a board's name that is a drawing on a file.
const REVIEW: &str = "cad-review:";

pub struct DeletedRoomsProjection;

impl Projection for DeletedRoomsProjection {
    fn event_type(&self) -> &str {
        ERASED
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let Step { room, presentations } = serde_json::from_slice(&event.payload).map_err(unreadable)?;
        let room = room.as_str();
        if !is_left(state, room)? {
            return Ok(());
        }
        if !presentations.is_empty() {
            // Nothing else in this table goes with a room.
            let keys = presentations.into_iter().filter(|key| key.starts_with(PRESENTATION)).map(String::into_bytes);
            let rows = remove_each(state, workspace::INDEX, keys, usize::MAX)?;
            return state.erase(|_| Ok(rows)).map(drop);
        }
        let mut rows = messages::erase_first(state, room)?;
        // Fewer than one step takes: these were the last. So a small room is done in one.
        if rows < messages::MOST_AT_ONCE {
            let others = erase_first(state, room)?;
            rows += others;
            if others < ROWS_AT_ONCE {
                state.remove(TO_ERASE, room.as_bytes())?;
            }
        }
        // The log beside the database still has the pages as they were.
        state.erase(|_| Ok(rows)).map(drop)
    }
}

// ---- What belongs to a room ------------------------------------------------

/// How the name of a presentation begins, among the documents.
pub const PRESENTATION: &str = "session:";

/// Removes not more than so many rows of this table that belong to the room.
type Remove = fn(&ProjectionState, table: &str, room: &str, most: usize) -> Result<usize>;

/// Every table with something that belongs to a room, beside its messages. What is only
/// found through another row stands before that one.
const IN_A_ROOM: &[(&str, Remove)] = &[
    ("album_items", album_items_of),
    (albums::ID_INDEX, album_names_of),
    ("albums", albums_of),
    (call_signals::INDEX_NAME, signals_of),
    (call_participants::INDEX_NAME, callers_of),
    (call_sessions::INDEX_NAME, calls_of),
    ("channel_members", members_of),
    ("channel_membership_versions", version_of),
    ("forum_posts", begin_with),
    ("forum_votes", begin_with),
    ("gallery_feedback", begin_with),
    ("gallery_works", begin_with),
    ("incidents", begin_with),
    ("lore_bindings", begin_with_number),
    ("lore_commits", begin_with_number),
    ("lore_file_changes", begin_with_number),
    ("lore_tokens", lore_tokens_of),
    (meetings::ANSWER_INDEX, begin_with),
    (meetings::INDEX_NAME, begin_with),
    (meeting_hours::HOURS_INDEX, begin_with),
    (meeting_hours::INDEX_NAME, begin_with),
    (project_decisions::INDEX_NAME, begin_with),
    (project_handovers::INDEX_NAME, begin_with),
    (project_reviews::INDEX_NAME, begin_with),
    (project_rules::INDEX_NAME, begin_with),
    (project_runs::INDEX, begin_with),
    (project_runs::WORKER_INDEX, begin_with),
    ("project_task_history", begin_with),
    (project_tasks::INDEX_NAME, begin_with),
    (room_placement::INDEX, named_like),
    (voice_restrictions::DEAFENS, restrictions_of),
    (voice_restrictions::MUTES, restrictions_of),
    ("webhooks", webhooks_of),
    ("whiteboard_docs", boards_of),
    ("wiki_pages", begin_with),
    ("wiki_revisions", begin_with),
    // The whole table is looked through, so once, when nothing else is left.
    ("audit_log", settings_of),
];

/// Gone without being asked for here: the room's own rows with the delete, reactions with
/// their message.
const GO_ALONG: &[&str] = &["channels", "reactions", super::keep_times::TABLE];

/// The tables in which nothing belongs to a room, or what does stays: files (their links
/// are closed), documents (their owner still has them; the presentations beside them go with
/// [`erase_presentations`]), the name of a Lore project (its files are on the Lore server and
/// the owner can give it to another room), who took which file from the chat into a project,
/// and private chats, which end in another way.
const NOT_IN_A_ROOM: &[&str] = &[
    TABLE,
    TO_ERASE,
    "dm_identities",
    "dm_message_recipients",
    "dm_messages",
    "emotes",
    "lore_promotes",
    "lore_repos",
    "payment_account_links",
    "payment_intents",
    "payment_policies",
    "payment_user_blocks",
    "rbac_roles",
    "server_meta",
    "user_badges",
    "user_layouts",
    "users",
    super::auth_revocations::INDEX,
    super::community_roster::INDEX,
    super::friends::INDEX,
    super::game_profiles::INDEX,
    super::recovery_codes::INDEX,
    super::server_notes::TABLE,
    super::service_access::INDEX,
    super::upload_assets::INDEX,
    super::upload_revocations::INDEX,
    workspace::INDEX,
];

/// Tables of which nobody has said whether something in them belongs to a room. A new one
/// comes into one of the lists above. For tests.
#[doc(hidden)]
pub fn unlisted_tables(state: &ProjectionState) -> Vec<String> {
    let listed = |name: &str| {
        IN_A_ROOM.iter().any(|(table, _)| *table == name) || GO_ALONG.contains(&name) || NOT_IN_A_ROOM.contains(&name)
    };
    state.table_names().iter().filter(|name| !listed(name)).map(|name| name.to_string()).collect()
}

/// The most rows of these tables that one step removes. One can be a long page.
const ROWS_AT_ONCE: usize = 500;

fn erase_first(state: &ProjectionState, room: &str) -> Result<usize> {
    let mut rows = 0;
    for (table, remove) in IN_A_ROOM {
        rows += remove(state, table, room, ROWS_AT_ONCE - rows)?;
        if rows >= ROWS_AT_ONCE {
            break;
        }
    }
    Ok(rows)
}

/// The length in eight bytes, then the text: how a key of several parts names each.
fn part(text: &str) -> Vec<u8> {
    [&(text.len() as u64).to_le_bytes(), text.as_bytes()].concat()
}

fn begin_with(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    state.remove_first(table, &part(room), most)
}

fn begin_with_number(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    number_of(room).map_or(Ok(0), |number| state.remove_first(table, &number.to_le_bytes(), most))
}

fn lore_tokens_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let Some(number) = number_of(room) else { return Ok(0) };
    let mut keys = Vec::new();
    state.for_each(table, |key, row| if lore::decode_token_record(row).is_ok_and(|token| token.channel_id == number) { keys.push(key.to_vec()) })?;
    remove_each(state, table, keys, most)
}

/// Older versions wrote down what somebody had put into the settings of the room, its name
/// and description included. That it was done, and to which settings, stays.
fn settings_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let stream = format!("channel_settings:{room}");
    let mut rows = Vec::new();
    state.for_each(table, |key, row| {
        let Ok(mut entry) = serde_json::from_slice::<AuditEntry>(row) else { return };
        if entry.stream_id != stream {
            return;
        }
        let Some(settings) = entry.payload.as_object_mut().and_then(|payload| payload.remove("settings")) else { return };
        let names = settings.as_object().into_iter().flatten().map(|(name, _)| name).filter(|name| *name != "channel_id");
        entry.payload["changed"] = names.cloned().collect::<Vec<_>>().into();
        rows.push((key.to_vec(), entry));
    })?;
    rows.truncate(most);
    for (key, entry) in &rows {
        state.insert(table, key, serde_json::to_vec(entry).expect("JSON"))?;
    }
    Ok(rows.len())
}

fn named_like(state: &ProjectionState, table: &str, room: &str, _most: usize) -> Result<usize> {
    Ok(state.remove(table, room.as_bytes())?.into())
}

fn remove_each(state: &ProjectionState, table: &str, keys: impl IntoIterator<Item = Vec<u8>>, most: usize) -> Result<usize> {
    let mut rows = 0;
    for key in keys {
        if rows >= most {
            break;
        }
        rows += usize::from(state.remove(table, &key)?);
    }
    Ok(rows)
}

/// The albums of a room, by the begin of their keys. An album says itself what it belongs to.
fn albums_begin(room: &str) -> [Vec<u8>; 2] {
    ["channel", "dm"].map(|scope| [part(scope), part(room)].concat())
}

fn album_ids(state: &ProjectionState, room: &str) -> Result<Vec<String>> {
    let mut ids = Vec::new();
    for begin in albums_begin(room) {
        // The rest of the key is the length of the id, and the id: also of one that cannot be read.
        state.prefix_scan("albums", &begin, |key, _| {
            ids.push(String::from_utf8_lossy(&key[(begin.len() + 8).min(key.len())..]).into_owned());
        })?;
    }
    Ok(ids)
}

fn album_items_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let mut rows = 0;
    for album in album_ids(state, room)? {
        rows += state.remove_first(table, &part(&album), most - rows)?;
    }
    Ok(rows)
}

fn album_names_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    remove_each(state, table, album_ids(state, room)?.into_iter().map(String::into_bytes), most)
}

fn albums_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let [channel, dm] = albums_begin(room);
    let rows = state.remove_first(table, &channel, most)?;
    Ok(rows + state.remove_first(table, &dm, most - rows)?)
}

fn calls(state: &ProjectionState, room: &str) -> Result<Vec<String>> {
    let mut calls = Vec::new();
    state.for_each(call_sessions::INDEX_NAME, |_, row| {
        calls.extend(call_sessions::decode_value(row).ok().filter(|call| call.channel_id == room).map(|call| call.session_id));
    })?;
    Ok(calls)
}

/// The rows of each call: its name, a colon and a number. The name of another call can begin
/// with this one.
fn numbered_rows_of_calls(state: &ProjectionState, table: &str, calls: &[String]) -> Result<Vec<Vec<u8>>> {
    let mut keys = Vec::new();
    for call in calls {
        let begin = format!("{call}:");
        state.prefix_scan(table, begin.as_bytes(), |key, _| {
            if key[begin.len()..].iter().all(u8::is_ascii_digit) {
                keys.push(key.to_vec());
            }
        })?;
    }
    Ok(keys)
}

fn signals_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let keys = numbered_rows_of_calls(state, table, &calls(state, room)?)?;
    remove_each(state, table, keys, most)
}

fn callers_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let calls = calls(state, room)?;
    let mut keys = numbered_rows_of_calls(state, table, &calls)?;
    keys.extend(calls.iter().map(|call| call_participants::secondary_key(call)));
    remove_each(state, table, keys, most)
}

fn calls_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    remove_each(state, table, calls(state, room)?.iter().map(|call| call_sessions::encode_key(call)), most)
}

fn members_of(state: &ProjectionState, _table: &str, room: &str, most: usize) -> Result<usize> {
    let begin = channel_members::channel_prefix(room);
    let end = end_of_prefix(&begin).expect("it begins with a length");
    state.write(|sql| rows::delete_channel_members(sql, &begin, &end, most))
}

fn version_of(state: &ProjectionState, _table: &str, room: &str, _most: usize) -> Result<usize> {
    state.remove_row_of(Table::ChannelMembershipVersions, room.as_bytes()).map(usize::from)
}

fn restrictions_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let key = voice_restrictions::encode_key(room, 0);
    state.remove_first(table, &key[..key.len() - 8], most)
}

fn webhooks_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let mut keys = Vec::new();
    state.for_each(table, |key, row| if webhooks::decode_record(row).is_ok_and(|hook| hook.channel_id == room) { keys.push(key.to_vec()) })?;
    remove_each(state, table, keys, most)
}

/// Its own board, which has two spellings, and the drawings on its files.
fn boards_of(state: &ProjectionState, table: &str, room: &str, most: usize) -> Result<usize> {
    let rows = remove_each(state, table, [room.as_bytes().to_vec(), format!("channel:{room}").into_bytes()], most)?;
    Ok(rows + state.remove_first(table, format!("{REVIEW}{room}:").as_bytes(), most - rows)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{CallSession, Webhook};
    use crate::engine::WabiDbEngine;
    use crate::inspect::{self, LeftBehind};
    use crate::projections::message_lookup::tests::record;
    use crate::projections::messages::{MessageRecord, MessagesProjection, MOST_AT_ONCE};
    use crate::projections::{album_items, forum, gallery, incidents, lore, reactions, whiteboard_docs, wiki};
    use crate::tests::{command, event, files_with, golden_records, open};
    use std::collections::BTreeSet;
    use std::time::{Duration, Instant};

    fn word(room: &str) -> String {
        format!("wombat of {room}.")
    }

    /// A row of this room in one of the tables, under the key that the tools give it.
    fn row(table: &str, room: &str) -> (Vec<u8>, Vec<u8>) {
        let (album, call) = (format!("alb_{room}"), format!("call_{room}"));
        let number = number_of(room).unwrap();
        let key = match table {
            "album_items" => album_items::encode_key(&album, "one"),
            albums::ID_INDEX => album.into_bytes(),
            "albums" => albums::encode_key("channel", room, &album),
            "audit_log" => return (number.to_be_bytes().to_vec(), settings_changed(room, serde_json::json!({ "settings": {
                "channel_id": room, "description": word(room), "name": word(room),
            }}))),
            call_signals::INDEX_NAME => call_signals::encode_key(&call, 1),
            call_participants::INDEX_NAME => call_participants::encode_key(&format!("{call}:7")),
            call_sessions::INDEX_NAME => {
                let session = CallSession {
                    session_id: call.clone(),
                    channel_id: room.into(),
                    call_type: word(room),
                    host_user_id: 7,
                    started_at_micros: 1,
                    ended_at_micros: Some(2),
                    transport: "webrtc".into(),
                    max_participants: 0,
                    active: false,
                    last_updated_at_micros: 2,
                };
                return (call_sessions::encode_key(&call), call_sessions::encode_value(&session).unwrap());
            }
            "channel_members" => channel_members::encode_key(room, 7),
            "channel_membership_versions" | room_placement::INDEX => room.into(),
            "forum_posts" => forum::encode_key(room, "one", "two"),
            "gallery_feedback" => gallery::encode_feedback_key(room, "one", "two"),
            "gallery_works" => gallery::encode_key(room, "one"),
            "incidents" => incidents::encode_key(room, "one"),
            "lore_bindings" => number.to_le_bytes().to_vec(),
            "lore_commits" => lore::encode_key(number, "one"),
            "lore_file_changes" => lore::encode_change_key(number, 1),
            "lore_tokens" => {
                let token = lore::LoreTokenRecord {
                    token_hash: format!("token_{room}"),
                    channel_id: number,
                    user_id: 7,
                    scopes: word(room),
                    created_at_micros: 1,
                    revoked: false,
                };
                return (lore::encode_token_key(&token.token_hash), lore::encode_token_record(&token));
            }
            project_tasks::INDEX_NAME => project_tasks::encode_key(room, "one"),
            voice_restrictions::DEAFENS | voice_restrictions::MUTES => voice_restrictions::encode_key(room, 7),
            "webhooks" => {
                let hook = Webhook { channel_id: room.into(), name: word(room), ..golden_records::webhook() };
                return (webhooks::encode_key(&format!("hook_{room}")), webhooks::encode_record(&hook));
            }
            "whiteboard_docs" => whiteboard_docs::encode_key(&format!("channel:{room}")),
            "wiki_pages" => wiki::encode_key(room, "one"),
            "wiki_revisions" => wiki::encode_revision_key(room, "one", "two"),
            _ => [part(room), b"one".to_vec()].concat(),
        };
        (key, word(room).into_bytes())
    }

    /// Somebody changed settings of this room, as a line in the audit log.
    fn settings_changed(room: &str, payload: serde_json::Value) -> Vec<u8> {
        let stream_id = format!("channel_settings:{room}");
        serde_json::to_vec(&AuditEntry { commit_seq: 1, event_type: "channel_settings_updated".into(), stream_id, payload }).unwrap()
    }

    /// Two presentations held in the room.
    fn held_in(room: &str) -> [String; 2] {
        ["one", "two"].map(|name| format!("{PRESENTATION}{name}-{room}"))
    }

    fn fill(state: &ProjectionState, room: &str) -> Result<()> {
        for (table, _) in IN_A_ROOM {
            let (key, value) = row(table, room);
            match *table {
                "channel_members" => state.write(|sql| rows::put_channel_member(sql, &key, 7, &value))?,
                "channel_membership_versions" => state.write(|sql| rows::put_membership_version(sql, &key, &value))?,
                _ => state.insert(table, key, value)?,
            }
        }
        for presentation in held_in(room) {
            state.insert(workspace::INDEX, presentation, word(room))?;
        }
        state.insert(workspace::INDEX, format!("artifact:{room}"), "a document of its owner")?;
        state.insert("whiteboard_docs", format!("{REVIEW}{room}:file"), word(room))
    }

    /// Every row of every table, as text that can be read when a test fails.
    fn everything(state: &ProjectionState) -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        let line = |table: &str, key: &[u8], value: &[u8]| format!("{table} {} = {}", key.escape_ascii(), value.escape_ascii());
        state.for_each_index_row(|table, key, value| Ok(found.insert(line(table, key, value)) || true)).unwrap();
        for table in rows::Table::ALL {
            state.for_each_row_of(table, |key, value| Ok(found.insert(line(&format!("{table:?}"), key, value)) || true)).unwrap();
        }
        found
    }

    async fn run(engine: &WabiDbEngine, changes: Vec<EventToWrite>) -> Result<u64> {
        engine.run_command(command(changes)).await.map(|done| done.commit_seq)
    }

    fn message(room: &str, n: usize) -> EventToWrite {
        let text = if n == 0 { word(room) } else { format!("message {n}") };
        messages::created(&MessageRecord { encrypted_body_ref: text, ..record(room, &format!("msg_{room}_{n}")) })
    }

    async fn room(engine: &WabiDbEngine, room: &str, messages: usize) {
        let made = serde_json::json!({ "channel_id": room, "name": format!("room {room}") });
        run(engine, vec![event("channel_created", room, made.to_string().into_bytes())]).await.unwrap();
        run(engine, (0..messages).map(|n| message(room, n)).collect()).await.unwrap();
        let reaction = reactions::Reaction { message_id: format!("msg_{room}_1"), ..golden_records::reaction() };
        let react = event("reaction_added", &format!("reactions:{}", reaction.message_id), reactions::encode_reaction(&reaction));
        run(engine, vec![react]).await.unwrap();
    }

    async fn use_every_tool(engine: &WabiDbEngine, room: &'static str) {
        engine.change_tables(move |state| fill(state, room)).await.unwrap();
    }

    fn delete(room: &str, erase: bool) -> Vec<EventToWrite> {
        let mut payload = serde_json::json!({ "channel_id": room });
        if erase {
            payload["erase"] = serde_json::to_value(Erase { at_micros: 5, by_user: 7 }).unwrap();
        }
        vec![event("channel_deleted", &format!("channels:{room}"), payload.to_string().into_bytes())]
    }

    #[tokio::test]
    async fn a_deleted_room_goes_with_everything_and_the_one_with_a_longer_name_stays() {
        let dir = tempfile::tempdir().unwrap();
        let mut engine = open(dir.path()).await;
        let fresh = everything(engine.projection_state());
        room(&engine, "ch_8", MOST_AT_ONCE + 3).await;
        room(&engine, "ch_80", 3).await;
        run(&engine, vec![messages::deleted("ch_8", &["msg_ch_8_2".into()], 3, 1)]).await.unwrap();
        use_every_tool(&engine, "ch_8").await;
        use_every_tool(&engine, "ch_80").await;
        assert_eq!(unlisted_tables(engine.projection_state()), Vec::<String>::new());
        let before = everything(engine.projection_state());
        let others: BTreeSet<_> = before.iter().filter(|row| row.contains("ch_80")).cloned().collect();
        assert!(others.len() > IN_A_ROOM.len() && before.len() > 2 * IN_A_ROOM.len());

        let seq = run(&engine, delete("ch_8", true)).await.unwrap();
        let state = engine.projection_state().clone();
        let noted = DeletedRoom { at_micros: 5, by_user: 7, seq, messages: MOST_AT_ONCE as u64 + 2 };
        assert_eq!(get(&state, "ch_8").unwrap(), Some(noted.clone()));
        assert_eq!(to_erase(&state).unwrap(), ["ch_8"]);

        // Whoever was late.
        let named = |name: &str| serde_json::json!({ "channel_id": "ch_8", "name": name }).to_string().into_bytes();
        let of_lore = |kind: &str| event(kind, "8", Vec::new());
        for late in [message("ch_8", 9_000), event("channel_created", "ch_8", named("again")), of_lore("lore_commit"), of_lore("lore_file_change")] {
            let kind = late.event_type.clone();
            assert!(matches!(run(&engine, vec![late]).await, Err(WabiError::NotFound { .. })), "{kind}");
        }
        run(&engine, vec![event("channel_updated", "channels:ch_8", named("again"))]).await.unwrap();
        assert_eq!(channels(&state), ["ch_80"]);
        // Its owner can still give the Lore project to another room.
        run(&engine, vec![event("lore_repo_deleted", "8", 8i64.to_le_bytes().to_vec())]).await.unwrap();

        // Whoever asks for them names them. A document is none, and the room is not done with that.
        let document = "artifact:ch_8".to_string();
        let asked = held_in("ch_8").into_iter().chain([document.clone()]).collect();
        run(&engine, vec![erase_presentations("ch_8", asked)]).await.unwrap();
        assert!(is_left(&state, "ch_8").unwrap());
        let held = |room: &str| held_in(room).map(|key| state.get(workspace::INDEX, key.as_bytes()).unwrap().is_some());
        assert_eq!((held("ch_8"), held("ch_80")), ([false; 2], [true; 2]));

        let mut steps = 0;
        while is_left(engine.projection_state(), "ch_8").unwrap() {
            run(&engine, vec![erase_some("ch_8")]).await.unwrap();
            steps += 1;
            if steps == 1 {
                let left = messages::count_in(engine.projection_state(), "ch_8").unwrap();
                assert_eq!(left, 2, "more than one step");
                drop(engine);
                engine = open(dir.path()).await;
            }
        }
        let state = engine.projection_state();
        assert_eq!(get(state, "ch_8").unwrap(), Some(noted));
        let after = everything(state);
        assert_eq!(others.difference(&after).collect::<Vec<_>>(), Vec::<&String>::new());
        let of_the_other = |row: &&String| row.starts_with(TABLE) || row.contains("ch_80") || fresh.contains(*row);
        let left: Vec<_> = after.iter().filter(|row| !of_the_other(row)).collect();
        // That somebody changed its settings is still known, and not what they wrote.
        let noted = settings_changed("ch_8", serde_json::json!({ "changed": ["description", "name"] }));
        let noted = format!("audit_log {} = {}", 8u64.to_be_bytes().escape_ascii(), noted.escape_ascii());
        let of_its_owner = format!("{} {document} = a document of its owner", workspace::INDEX);
        assert_eq!(left, [&noted, &of_its_owner]);
        assert_eq!(messages::count_in(state, "ch_80").unwrap(), 3);
        // Who kept a copy of the room must still learn that this one was deleted by hand.
        let line = MessagesProjection::get_message(state, "ch_8", "msg_ch_8_2").unwrap().unwrap();
        assert!(line.is_deleted);
        assert_eq!(MessagesProjection::get_message(state, "ch_8", "msg_ch_8_1").unwrap(), None);

        // Pages that were split or merged can still have an old copy in a corner.
        engine.look_at_pages_now();
        let until = Instant::now() + Duration::from_secs(20);
        while !files_with(dir.path(), &word("ch_8")).is_empty() {
            assert!(Instant::now() < until, "{:?}", files_with(dir.path(), &word("ch_8")));
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!files_with(dir.path(), &word("ch_80")).is_empty(), "the test can find a word");
        assert_eq!(inspect::left_behind(dir.path()).unwrap(), LeftBehind::default());
        assert_eq!(inspect::problems(dir.path()).unwrap(), Vec::<String>::new());
        // Nobody asks for a step that is not needed; one more does no harm.
        run(&engine, vec![erase_some("ch_8"), erase_some("ch_80")]).await.unwrap();
        assert_eq!(everything(engine.projection_state()), after);
    }

    fn channels(state: &ProjectionState) -> Vec<String> {
        let mut found = Vec::new();
        let mut add = |key: &[u8], _: &[u8]| Ok({ found.push(String::from_utf8(key.to_vec()).unwrap()); true });
        state.for_each_row_of(rows::Table::Channels, &mut add).unwrap();
        found
    }

    /// Whoever deleted a room with an older version was not told that its messages go.
    #[tokio::test]
    async fn a_delete_from_an_older_version_is_only_counted() {
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        room(&engine, "ch_8", 3).await;
        use_every_tool(&engine, "ch_8").await;
        let before = everything(engine.projection_state());
        run(&engine, delete("ch_8", false)).await.unwrap();
        assert_eq!(get(engine.projection_state(), "ch_8").unwrap(), None);
        run(&engine, vec![erase_some("ch_8")]).await.unwrap();
        let gone: Vec<_> = before.difference(&everything(engine.projection_state())).cloned().collect();
        assert_eq!(gone.len(), 1, "only its line in the list of rooms: {gone:?}");
        assert_eq!(inspect::left_behind(dir.path()).unwrap(), LeftBehind { rooms: 1, messages: 3 });
    }

    /// The end of its messages is no news for the loop that looks for messages whose time is over.
    #[tokio::test]
    async fn messages_of_a_deleted_room_do_not_run_out() {
        let dir = tempfile::tempdir().unwrap();
        let engine = open(dir.path()).await;
        for name in ["ch_1", "ch_2"] {
            run(&engine, vec![super::super::keep_times::set(name, "1h", 0)]).await.unwrap();
            room(&engine, name, 5).await;
        }
        let over = |most| {
            let found = MessagesProjection::over(engine.projection_state(), None, i64::MAX, most).unwrap();
            found.into_iter().map(|over| over.message_id).collect::<Vec<_>>()
        };
        assert_eq!(over(20).len(), 10);
        run(&engine, delete("ch_1", true)).await.unwrap();
        assert_eq!(over(20).len(), 5);
        assert_eq!(over(2), ["msg_ch_2_0", "msg_ch_2_1"]);
    }

    #[test]
    fn a_drawing_on_a_file_belongs_to_the_room_of_the_file() {
        for (name, room) in [("cad-review:ch_8:file:1", "ch_8"), ("ch_8", "ch_8"), ("cad-review:ch_8", "cad-review:ch_8")] {
            assert_eq!(room_of(name), room);
        }
    }
}
