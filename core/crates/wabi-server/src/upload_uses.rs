//! Where an uploaded file is used, and closing and erasing the files of a
//! deleted message or room.
//!
//! Nothing records who uses a file, so it is looked for by its stored name in
//! everything that is stored. The search does not work from a list of places
//! that count: it reads every message, every index of the database, every
//! `*.json` settings file in the data directory and the messages kept only in
//! memory, and leaves out only what is named here:
//!
//! - the upload records and their closings (they are about the file itself) and
//!   the audit log;
//! - deleted album items, albums, gallery works and feedback, forum posts, wiki
//!   pages (with their old versions) and incidents;
//! - reports and staff case notes. A removed picture does not stay open because
//!   somebody reported it. While the report is open its bytes stay on the disk
//!   (`held_by_reports`);
//! - for a deleted room: what lies in the rooms that went with it.
//!
//! So a store added later counts from the start. What cannot be seen, and so
//! does not keep a file open: text inside encrypted rooms and encrypted notes
//! (the file list of an encrypted message is outside its envelope and is seen),
//! messages waiting in somebody's app, whiteboards and documents open and not
//! saved yet, and Lore repositories.
//!
//! Any error while looking counts as "in use": the file stays open.
//!
//! **Erasing.** The files of a deleted room always go: whoever may delete it
//! erases everything in it. Those of a deleted message go only while the owner's
//! rule `erase_deleted_message_files` is on, only if it was on when they were
//! closed, and only for its author or somebody above them. A file to be erased is
//! noted in `upload_closings.json` before it is closed and struck off after it is
//! gone, so a stop at any moment leaves a closed file and the rest is done later.
//!
//! **Locks**, in this order: `closing` (one close or erase at a time), then the
//! `gate` of `UploadWrites`, then for a moment each `session_messages`, the
//! registry's own lock and the database. The Server Center store comes after the
//! gate: a report takes it with the gate held, and a close reads it with
//! `closing` held and the gate free. So nobody may ask for the gate while holding
//! that store. Making a room with a lowest role writes to the database with the
//! store held, and does not ask: `begin` is not called for a new room.
//! Nothing here takes the membership gate, and nobody may wait for `closing`
//! while holding it, the Server Center store or the settings.

use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{atomic::{AtomicI64, Ordering}, Mutex},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::{album_items, albums, forum, gallery, incidents, meeting_hours, meetings, messages::MessagesProjection, project_decisions, project_handovers, project_reviews, project_rules, project_tasks, wiki},
};

use crate::{sidecar_store::SidecarStore, state::AppState, upload_registry::UploadKind};

pub use wabidb::projections::upload_uses::upload_name;
use wabidb::projections::upload_uses::Names;

/// Whether a query is a signed link, or the mark of an updated app. With
/// anything added to a link the rest of it is still a key, so it goes too. The
/// wish for the small copy of a photo goes as well: the photo is what is meant. A
/// query of another kind belongs to somebody else and stays.
fn is_link_query(query: &str) -> bool {
    let (query, small) = crate::small_copies::split_query(query.split('#').next().unwrap_or(""));
    if small && query.is_empty() {
        return true;
    }
    let parts: Vec<&str> = query.split('&')
        // As it stands in a web page's source.
        .map(|part| part.trim_start_matches("amp;"))
        .collect();
    let signature = |part: &&str| part.strip_prefix("ls=")
        .is_some_and(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()));
    parts == ["lk=0"] || (parts.contains(&"lk=1") && parts.iter().any(signature))
}

/// `/uploads/<name>` with the name as the file is stored: `%2e` is a dot. An
/// encoded name would not be found when a use of the file is looked for.
fn plain_name(path: &str) -> Option<String> {
    let name = path.strip_prefix("/uploads/")?;
    let decoded = urlencoding::decode(name).ok().filter(|decoded| {
        name.contains('%') && decoded.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    });
    let name = decoded.as_deref().unwrap_or(name);
    upload_name(&format!("/uploads/{name}")).map(|name| format!("/uploads/{name}"))
}

/// An upload address without its signed part: `/uploads/<name>` when the query
/// is a link (the app's `lk=0` marker included), and the same for a whole
/// address with a host in front. Every other address comes back as it was. A
/// signed part is a key that runs out, so it is never stored or sent on to
/// other people.
pub fn plain_upload_path(address: &str) -> String {
    let (path, query) = match address.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (address, None),
    };
    let Some(at) = path.find("/uploads/") else { return address.to_owned() };
    let host = &path[..at];
    let is_web = |scheme: &str| host.get(..scheme.len()).is_some_and(|start| start.eq_ignore_ascii_case(scheme));
    if !(host.is_empty() || is_web("https://") || is_web("http://")) {
        return address.to_owned();
    }
    let Some(plain) = plain_name(&path[at..]) else { return address.to_owned() };
    match query {
        Some(query) if !is_link_query(query) => format!("{host}{plain}?{query}"),
        _ => format!("{host}{plain}"),
    }
}

/// The signed part taken off every file address inside a text. Everything else
/// in it stays as it is, except that an encoded name of this server is written
/// out: `/uploads/a%2epng`.
pub fn plain_upload_text(text: &str) -> String {
    const START: &str = "/uploads/";
    let ends = |c: char| c.is_whitespace() || c.is_control() || "\"'`<>()[]{}|,*\\".contains(c);
    let mut plain = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(START) {
        // With something in front it is an address of a host, maybe another one.
        let own = rest[..at].chars().next_back().map_or(plain.is_empty(), ends);
        let after = &rest[at + START.len()..];
        let name_end = after.find(|c| ends(c) || c == '?' || c == '#').unwrap_or(after.len());
        plain.push_str(&rest[..at]);
        let path = &rest[at..at + START.len() + name_end];
        plain.push_str(&plain_name(path).filter(|_| own).unwrap_or_else(|| path.to_owned()));
        rest = &after[name_end..];
        if let Some(query) = rest.strip_prefix('?') {
            // Only what a link is made of, so the full stop after it stays.
            let end = query.find(|c: char| !(c.is_ascii_alphanumeric() || "=&;%_-".contains(c))).unwrap_or(query.len());
            if is_link_query(&query[..end]) {
                rest = &query[end..];
            }
        }
    }
    plain.push_str(rest);
    plain
}

/// `plain_upload_text` for every text of a message a client sent, in place.
pub fn plain_message_addresses(message: &mut Value) {
    fn fix(value: &mut Value) {
        match value {
            Value::String(text) if text.contains("/uploads/") => {
                let plain = plain_upload_text(text);
                if plain != *text {
                    *text = plain;
                }
            }
            Value::Array(items) => items.iter_mut().for_each(fix),
            Value::Object(fields) => fields.values_mut().for_each(fix),
            _ => {}
        }
    }
    let before = message.get("text").cloned();
    fix(message);
    // Marked places are positions in the old text.
    if message.get("text").cloned() != before {
        if let Some(fields) = message.as_object_mut() {
            fields.remove("entities");
        }
    }
}

/// The short address of an upload that was written with the whole address of this server.
/// `host` is the address the sender's app reaches the server by, as in its `Host` header.
/// Nobody else's address passes: scheme, host and port have to fit, and nothing stands
/// before or between them.
fn short_address<'a>(address: &'a str, host: &str) -> Option<&'a str> {
    let (scheme, rest) = address.split_once("://")?;
    let port = match scheme.to_ascii_lowercase().as_str() { "https" => ":443", "http" => ":80", _ => return None };
    let at = rest.find('/')?;
    let bare = |host: &str| host.to_ascii_lowercase().strip_suffix(port).map_or_else(|| host.to_ascii_lowercase(), str::to_owned);
    (!host.is_empty() && bare(&rest[..at]) == bare(host)).then_some(&rest[at..])
}

/// Attachments of a message a client sends, in place: a file of this server under the whole
/// address of this server gets its short address. Under the whole one it would not be closed
/// when the message is deleted, because that names a file of any server. Every other address
/// and all other words stay as they are.
pub(crate) async fn shorten_own_attachments(state: &AppState, host: &str, message: &mut Value) {
    let mut short = Vec::new();
    let files = message.get("files").and_then(Value::as_array).map_or(0, |files| files.len().min(crate::message_content::MAX_FILES));
    for place in std::iter::once(String::new()).chain((0..files).map(|at| format!("/files/{at}"))) {
        for key in ["fileUrl", "file_url"] {
            let field = format!("{place}/{key}");
            let Some(address) = message.pointer(&field).and_then(Value::as_str).and_then(|address| short_address(address, host)) else { continue };
            // What is no file of this server may be one of another at the same address.
            let Some(name) = upload_name(address) else { continue };
            if state.upload_registry.get(name).await.is_some() {
                short.push((field, address.to_owned()));
            }
        }
    }
    for (field, address) in short {
        if let Some(value) = message.pointer_mut(&field) { *value = Value::String(address); }
    }
}

/// Writes that name an upload, seen by a close that is looking for uses.
///
/// A write holds `gate` for reading from before it is noted until it is saved.
/// A close takes it for writing twice: before looking, so that every write that
/// was not noted is already saved and is found; and to decide, so that nothing
/// is saved between the last look and the closing.
#[derive(Default)]
pub struct UploadWrites {
    gate: tokio::sync::RwLock<()>,
    watched: Mutex<HashMap<String, (usize, bool)>>,
    /// Documents saved while something is watched, by their key. Their content
    /// is not plain text, so the close reads them again before it decides.
    documents: Mutex<BTreeSet<String>>,
    /// One message's files are looked for at a time, so many deletes at once
    /// do not read everything many times at once.
    closing: tokio::sync::Mutex<()>,
}

impl UploadWrites {
    /// Call with the content of a write; hold the answer until it is saved.
    /// `None`: it names no upload.
    pub(crate) async fn begin(&self, event_type: &str, content: &[u8]) -> Option<tokio::sync::RwLockReadGuard<'_, ()>> {
        use wabidb::projections::upload_uses::contains;
        // A delete writes the whole record once more. It is not a use.
        if event_type.ends_with("_deleted") || !contains(content, b"/uploads/") {
            return None;
        }
        let guard = self.gate.read().await;
        for (name, (_, used)) in self.lock().iter_mut() {
            *used |= contains(content, name.as_bytes());
        }
        Some(guard)
    }

    /// `begin` for a workspace document.
    pub(crate) async fn begin_document(&self, key: &str) -> tokio::sync::RwLockReadGuard<'_, ()> {
        let guard = self.gate.read().await;
        if !self.lock().is_empty() {
            self.changed_documents().insert(key.to_owned());
        }
        guard
    }

    fn changed_documents(&self) -> std::sync::MutexGuard<'_, BTreeSet<String>> {
        self.documents.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// For a report: from before its message is read until the report is saved.
    /// A delete that comes later then finds the report, and a report that comes
    /// later finds the message deleted.
    pub(crate) async fn hold(&self) -> tokio::sync::RwLockReadGuard<'_, ()> {
        self.gate.read().await
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (usize, bool)>> {
        self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    async fn watch(&self, names: &[String]) -> Watch<'_> {
        for name in names {
            self.lock().entry(name.clone()).or_insert((0, false)).0 += 1;
        }
        let watch = Watch { writes: self, names: names.to_vec() };
        drop(self.gate.write().await);
        watch
    }
}

struct Watch<'a> {
    writes: &'a UploadWrites,
    names: Vec<String>,
}

impl Watch<'_> {
    fn used(&self, name: &str) -> bool {
        self.writes.lock().get(name).is_none_or(|(_, used)| *used)
    }
}

impl Drop for Watch<'_> {
    fn drop(&mut self) {
        let mut watched = self.writes.lock();
        for name in &self.names {
            if let Some(entry) = watched.get_mut(name) {
                entry.0 -= 1;
                if entry.0 == 0 {
                    watched.remove(name);
                }
            }
        }
        if watched.is_empty() {
            self.writes.changed_documents().clear();
        }
    }
}

/// The files of encrypted messages in rooms that keep nothing. Such a message
/// is only in memory, where its files are left out because the app must not
/// take them for the real list; without this its delete could not close them.
#[derive(Default)]
pub struct LiveEncryptedFiles(Mutex<VecDeque<(String, Vec<String>)>>);

/// A room keeps at most 1000 such messages; the oldest are forgotten first.
const MAX_LIVE_ENCRYPTED: usize = 20_000;

impl LiveEncryptedFiles {
    pub fn remember(&self, message_id: &str, names: Vec<String>) {
        if names.is_empty() {
            return;
        }
        let mut kept = self.lock();
        if kept.len() == MAX_LIVE_ENCRYPTED {
            kept.pop_front();
        }
        kept.push_back((message_id.to_owned(), names));
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, VecDeque<(String, Vec<String>)>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn of(&self, message_id: &str) -> Vec<String> {
        self.lock().iter().find(|(id, _)| id == message_id).map(|(_, names)| names.clone()).unwrap_or_default()
    }

    /// Each message that names one of `names`, with which.
    fn messages_naming(&self, names: &[String]) -> HashMap<String, Vec<usize>> {
        let wanted: HashMap<&str, usize> = names.iter().enumerate().map(|(at, name)| (name.as_str(), at)).collect();
        self.lock().iter().filter_map(|(id, kept)| {
            let found: Vec<usize> = kept.iter().filter_map(|name| wanted.get(name.as_str()).copied()).collect();
            (!found.is_empty()).then(|| (id.clone(), found))
        }).collect()
    }
}

/// For each name whether it is used, or why that could not be found out.
type Found = Result<Vec<bool>, String>;

/// What does not count as a use: the deleted message, or the deleted rooms.
#[derive(Clone, Copy, Default)]
struct Except<'a> {
    message: &'a str,
    rooms: &'a [String],
}

/// Whether the file is still used anywhere the server can see, apart from the
/// message `except_message_id`. An error is a yes.
pub async fn upload_in_use_elsewhere(state: &AppState, name: &str, except_message_id: &str) -> bool {
    used_apart_from(state, &[name.to_owned()], Except { message: except_message_id, rooms: &[] }).await[0]
}

/// Whether the file is still used anywhere apart from the rooms `rooms`. A use
/// whose room is not known counts, and an error is a yes.
pub async fn upload_in_use_outside_rooms(state: &AppState, name: &str, rooms: &[String]) -> bool {
    used_apart_from(state, &[name.to_owned()], Except { message: "", rooms }).await[0]
}

async fn used_apart_from(state: &AppState, names: &[String], except: Except<'_>) -> Vec<bool> {
    let mut used = in_use(used_in_database(state, names, except).await, names);
    for more in [used_in_memory(state, names, except).await, in_use(used_in_settings(state, names).await, names)] {
        used.iter_mut().zip(more).for_each(|(used, more)| *used |= more);
    }
    used
}

fn in_use(found: Found, names: &[String]) -> Vec<bool> {
    found.unwrap_or_else(|error| {
        tracing::warn!(%error, files = ?names, "could not find out whether uploaded files are still used; they stay open");
        vec![true; names.len()]
    })
}

async fn used_in_database(state: &AppState, names: &[String], except: Except<'_>) -> Found {
    let projections = state.wdb.engine().projection_state().clone();
    let (names, message, rooms) = (names.to_vec(), except.message.to_owned(), except.rooms.to_vec());
    tokio::task::spawn_blocking(move || {
        let error = |error: wabidb::error::WabiError| error.to_string();
        let names = Names::new(names).map_err(error)?;
        let mut used = MessagesProjection::live_messages_naming_uploads_outside(&projections, &names, &message, &rooms).map_err(error)?;
        if !used.contains(&false) {
            return Ok(used);
        }
        projections
            .rows_naming(&names, |index, key, value| {
                row_uses(&projections, &names, &rooms, &mut used, index, key, value)?;
                Ok(used.contains(&false))
            })
            .map_err(error)?;
        Ok(used)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Mark the files a stored row uses. The row contains at least one name, or is
/// a workspace document. What lies in one of `gone_rooms` is no use, nor a
/// presentation held there; a document has an owner who still opens it, so it counts.
fn row_uses(
    projections: &wabidb::store::ProjectionState,
    names: &Names,
    gone_rooms: &[String],
    used: &mut [bool],
    index: &str,
    key: &[u8],
    value: &[u8],
) -> wabidb::error::Result<()> {
    use wabidb::projections::{deleted_rooms, upload_assets, upload_revocations, workspace};
    let there = |room: &String| !gone_rooms.contains(room);
    // An album belongs to a room or to a private chat; both are named the same way.
    let album_there = |album: &albums::AlbumRecord| !album.is_deleted && there(&album.scope_id);
    let counts = match index {
        upload_assets::INDEX | upload_revocations::INDEX | meetings::ANSWER_INDEX | meeting_hours::HOURS_INDEX | "audit_log" => false,
        "albums" => album_there(&albums::decode_record(value)?),
        "album_items" => {
            let item = album_items::decode_record(value)?;
            !item.is_deleted
                && albums::AlbumProjection::get_album_by_id(projections, &item.album_id)?
                    .is_none_or(|album| album_there(&album))
        }
        "gallery_works" => {
            let work = gallery::decode_record(value)?;
            !work.is_deleted && there(&work.channel_id)
        }
        "gallery_feedback" => {
            let feedback = gallery::decode_feedback_record(value)?;
            !feedback.is_deleted && there(&feedback.channel_id)
        }
        "forum_posts" => {
            let post = forum::decode_record(value)?;
            !post.is_deleted && there(&post.channel_id)
        }
        "incidents" => {
            let incident = incidents::decode_record(value)?;
            !incident.is_deleted && there(&incident.channel_id)
        }
        "wiki_pages" => {
            let page = wiki::decode_record(value)?;
            !page.is_deleted && there(&page.channel_id)
        }
        "wiki_revisions" => {
            let revision = wiki::decode_revision_record(value)?;
            there(&revision.channel_id) && projections
                .get("wiki_pages", &wiki::encode_key(&revision.channel_id, &revision.page_id))?
                .map(|page| wiki::decode_record(&page))
                .transpose()?
                .is_none_or(|page| !page.is_deleted)
        }
        project_tasks::INDEX_NAME => gone_rooms.is_empty() || there(&project_tasks::decode_record(value)?.channel_id),
        meetings::INDEX_NAME => gone_rooms.is_empty() || there(&meetings::decode_record(value)?.channel_id),
        meeting_hours::INDEX_NAME => gone_rooms.is_empty() || there(&meeting_hours::decode_question(value)?.channel_id),
        project_rules::INDEX_NAME => gone_rooms.is_empty() || there(&project_rules::decode_record(value)?.channel_id),
        project_handovers::INDEX_NAME => gone_rooms.is_empty() || there(&project_handovers::decode_record(value)?.channel_id),
        project_reviews::INDEX_NAME => gone_rooms.is_empty() || there(&project_reviews::decode_record(value)?.channel_id),
        project_decisions::INDEX_NAME => gone_rooms.is_empty() || there(&project_decisions::decode_record(value)?.channel_id),
        // The names `whiteboard_policy::boards_in_use` lists for a room.
        "whiteboard_docs" => {
            let board = String::from_utf8_lossy(key);
            !gone_rooms.iter().any(|room| {
                board == *room || board.strip_prefix("channel:") == Some(room)
                    || board.strip_prefix("cad-review:").and_then(|rest| rest.strip_prefix(room.as_str())).is_some_and(|rest| rest.starts_with(':'))
            })
        }
        workspace::INDEX => {
            let record = serde_json::from_slice::<Value>(value).map_err(|error| {
                wabidb::error::WabiError::Corrupt { location: index.into(), detail: error.to_string() }
            })?;
            let held_in = record["value"]["channelId"].as_str().filter(|_| key.starts_with(deleted_rooms::PRESENTATION.as_bytes()));
            if gone_rooms.iter().any(|room| held_in == Some(room)) {
                return Ok(());
            }
            json_names(&record, names, used);
            if key.starts_with(b"artifact:") && used.contains(&false) {
                let text = crate::api::workspace_crdt::shown_text(&record["value"]).map_err(|detail| {
                    wabidb::error::WabiError::Corrupt { location: index.into(), detail }
                })?;
                names.found_in(text.as_bytes()).into_iter().for_each(|at| used[at] = true);
            }
            return Ok(());
        }
        _ => true,
    };
    if counts {
        for at in names.found_in(value).into_iter().chain(names.found_in(key)) {
            used[at] = true;
        }
    }
    Ok(())
}

/// Mark the names any text in `value` contains, looking inside base64 too:
/// collaborative documents store their content that way.
fn json_names(value: &Value, names: &Names, used: &mut [bool]) {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mut mark = |bytes: &[u8]| names.found_in(bytes).into_iter().for_each(|at| used[at] = true);
    match value {
        Value::String(text) => {
            mark(text.as_bytes());
            if !text.starts_with("data:") {
                if let Ok(raw) = STANDARD.decode(text) {
                    mark(&raw);
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| json_names(item, names, used)),
        Value::Object(fields) => fields.iter().for_each(|(key, item)| {
            names.found_in(key.as_bytes()).into_iter().for_each(|at| used[at] = true);
            json_names(item, names, used);
        }),
        _ => {}
    }
}

/// The documents saved since the look at everything began. The caller holds the
/// gate, so none is on its way.
async fn used_in_changed_documents(state: &AppState, names: &[String]) -> Found {
    let keys: Vec<String> = state.wdb.upload_writes.changed_documents().iter().cloned().collect();
    if keys.is_empty() {
        return Ok(vec![false; names.len()]);
    }
    let (projections, names) = (state.wdb.engine().projection_state().clone(), names.to_vec());
    tokio::task::spawn_blocking(move || {
        use wabidb::projections::workspace::INDEX;
        let names = Names::new(names).map_err(|error| error.to_string())?;
        let mut used = vec![false; names.all().len()];
        for key in keys {
            if let Some(value) = projections.get(INDEX, key.as_bytes()).map_err(|error| error.to_string())? {
                row_uses(&projections, &names, &[], &mut used, INDEX, key.as_bytes(), &value).map_err(|error| error.to_string())?;
            }
        }
        Ok(used)
    })
    .await
    .map_err(|error| error.to_string())?
}

async fn used_in_memory(state: &AppState, names: &[String], except: Except<'_>) -> Vec<bool> {
    let Ok(finder) = Names::new(names.to_vec()) else { return vec![true; names.len()] };
    let mut used = vec![false; names.len()];
    let encrypted = state.live_encrypted_files.messages_naming(names);
    let sessions = state.session_messages.read().await;
    let rooms = sessions.iter().filter(|(room, _)| !except.rooms.contains(room));
    for message in rooms.flat_map(|(_, messages)| messages) {
        let id = message.get("id").and_then(Value::as_str).unwrap_or("");
        if id != except.message {
            json_names(message, &finder, &mut used);
            encrypted.get(id).into_iter().flatten().for_each(|&at| used[at] = true);
        }
    }
    used
}

async fn used_in_settings(state: &AppState, names: &[String]) -> Found {
    if state.seen_files.is_waiting() {
        return Err("a settings file is missing and may name them".into());
    }
    let (data_dir, names) = (state.config.data_dir.clone(), names.to_vec());
    tokio::task::spawn_blocking(move || settings_name(Path::new(&data_dir), &names))
        .await
        .map_err(|error| error.to_string())?
}

fn settings_name(data_dir: &Path, names: &[String]) -> Found {
    let problem = |error: std::io::Error| error.to_string();
    let finder = |names: Vec<String>| Names::new(names).map_err(|error| error.to_string());
    // As JSON writes it, for a name with a letter JSON has to escape.
    let written = names.iter()
        .map(|name| serde_json::to_string(name).map(|name| name.trim_matches('"').to_owned()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let (names, written) = (finder(names.to_vec())?, finder(written)?);
    let mut used = vec![false; names.all().len()];
    for entry in std::fs::read_dir(data_dir).map_err(problem)? {
        let entry = entry.map_err(problem)?;
        let file = entry.file_name();
        let file = file.to_string_lossy();
        // Also one that was set aside damaged: somebody may put it back.
        let set_aside = file.contains(".json.damaged-") || file.contains(".json.bad-");
        if !(file.ends_with(".json") || set_aside) || file.starts_with("upload_registry.json") || file.starts_with(PENDING_FILE) {
            continue;
        }
        // Follows a link; one that leads nowhere is an error.
        match std::fs::metadata(entry.path()) {
            Ok(found) if found.is_dir() => continue,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && std::fs::symlink_metadata(entry.path()).is_err() => {}
            Err(error) => return Err(problem(error)),
        }
        let bytes = match std::fs::read(entry.path()) {
            Ok(bytes) => bytes,
            // Another save replaced it by a rename in this moment: look again.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => match std::fs::read(entry.path()) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(problem(error)),
            },
            Err(error) => return Err(problem(error)),
        };
        let found = written.found_in(&bytes);
        if found.is_empty() {
            continue;
        }
        if file == "server_center.json" {
            let mut content: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
            if let Some(fields) = content.as_object_mut() {
                fields.remove("reports");
                fields.remove("reportFiles");
                fields.remove("memberActions");
            }
            json_names(&content, &names, &mut used);
        } else {
            found.into_iter().for_each(|at| used[at] = true);
        }
    }
    Ok(used)
}

/// Every `/uploads/<name>` in a text, up to where the address ends.
/// An address before a full stop, or marked with `_` or `-`, is there twice: with and without.
fn addresses_in(text: &str) -> impl Iterator<Item = &str> {
    text.match_indices("/uploads/").flat_map(|(at, start)| {
        let address = &text[at..];
        let end = address[start.len()..].find(|c: char| !(c.is_ascii_alphanumeric() || "._-".contains(c)));
        let address = &address[..end.map_or(address.len(), |end| start.len() + end)];
        let bare = address.trim_end_matches(['.', '_', '-']);
        std::iter::once(bare).chain((bare != address).then_some(address))
    })
}

/// The stored names of the files of a message, read before it is deleted.
pub(crate) async fn files_of_message(state: &AppState, channel_id: &str, message_id: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut add = |address: &str| {
        if let Some(name) = upload_name(address).filter(|name| !names.iter().any(|known| known == name)) {
            names.push(name.to_owned());
        }
    };
    match state.wdb.get_message_typed(message_id).await {
        Ok(Some(message)) => {
            message.files.iter().for_each(|file| add(&file.file_url));
            // A bot's post carries no files: it can only write their address.
            if state.bot_registry.is_bot(message.author_user_id).await {
                addresses_in(&message.content).for_each(&mut add);
            }
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(%error, message_id, "the files of a message being deleted could not be read; they stay open"),
    }
    for name in state.live_encrypted_files.of(message_id) {
        add(&format!("/uploads/{name}"));
    }
    let sessions = state.session_messages.read().await;
    let shown = sessions.get(channel_id).and_then(|messages| {
        messages.iter().find(|message| message.get("id").and_then(Value::as_str) == Some(message_id))
    });
    if let Some(message) = shown {
        let files = message.get("files").and_then(Value::as_array).into_iter().flatten();
        for value in std::iter::once(message).chain(files) {
            for key in ["fileUrl", "file_url"] {
                if let Some(address) = value.get(key).and_then(Value::as_str) {
                    add(address);
                }
            }
        }
    }
    names
}

/// Every upload a message names anywhere, for a report about it. More than its
/// delete may close.
pub(crate) async fn names_in_message(state: &AppState, channel_id: &str, message_id: &str) -> Result<Vec<String>, String> {
    let mut texts = Vec::new();
    if let Some(message) = state.wdb.get_message_typed(message_id).await.map_err(|error| error.to_string())? {
        texts.extend(message.files.into_iter().map(|file| file.file_url));
        texts.push(message.content);
        texts.extend([message.extras.gif_url, message.extras.emoji_url, message.extras.entities_json].into_iter().flatten());
    }
    texts.extend(state.live_encrypted_files.of(message_id).into_iter().map(|name| format!("/uploads/{name}")));
    if let Some(message) = state.session_messages.read().await.get(channel_id).into_iter().flatten()
        .find(|message| message.get("id").and_then(Value::as_str) == Some(message_id)) {
        texts.push(message.to_string());
    }
    let mut names: Vec<String> = texts.iter().flat_map(|text| addresses_in(text)).filter_map(upload_name).map(str::to_owned).collect();
    names.sort();
    names.dedup();
    Ok(names)
}

const PENDING_FILE: &str = "upload_closings.json";

/// A deleted message whose files are being closed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Closing {
    pub channel_id: String,
    pub message_id: String,
    pub author: i64,
    pub deleter: i64,
    pub files: Vec<String>,
    /// The rule to erase was on, and the deleter is the author or above them.
    #[serde(default)]
    pub erase: bool,
    /// Whether the log of erased files may name the room. Not for a private chat.
    #[serde(default)]
    pub community: bool,
}

/// Deleted rooms whose files are being closed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct RoomsClosing {
    pub rooms: Vec<String>,
    pub deleter: i64,
}

/// Closed files of a deleted message that are still to be erased. They stay here
/// while a report holds them or the disk refuses.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Waiting {
    message_id: String,
    /// Not set for a private chat: the number of a DM names both people.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel_id: Option<String>,
    author: i64,
    deleter: i64,
    files: Vec<String>,
}

/// Closed files of deleted rooms that are still to be erased.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct RoomFiles {
    deleter: i64,
    files: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Pending {
    #[serde(default)]
    closings: Vec<Closing>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    rooms: Vec<RoomsClosing>,
    /// An older version drops it at its next save: the files stay on the disk.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    waiting: Vec<Waiting>,
    /// The same goes for these.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    room_files: Vec<RoomFiles>,
}

/// Whether the files that are closed are erased afterwards.
enum Erase<'a> {
    No,
    /// As this says, with the files it is about.
    OfMessage(&'a Waiting),
    OfRooms,
}

/// Noted before the message is deleted and forgotten when its files are closed,
/// so a server that is stopped in between finishes at its next start. Nobody
/// can delete the message a second time.
pub struct PendingClosings {
    saved: SidecarStore<Pending>,
    /// After an erase that failed: not tried again before this second.
    try_again: AtomicI64,
    /// Waiting files that something named when they were looked at, and when to look again.
    named: Mutex<HashMap<String, i64>>,
}

const TRY_AGAIN_SECONDS: i64 = 600;
const LOOK_AGAIN_SECONDS: i64 = 24 * 3600;

impl PendingClosings {
    pub fn open(data_dir: &str) -> Self {
        Self { saved: SidecarStore::open(data_dir, PENDING_FILE), try_again: AtomicI64::new(0), named: Default::default() }
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool {
        self.saved.is_damaged()
    }

    pub(crate) fn note(&self, closing: &Closing) {
        self.change(|pending| pending.closings.push(closing.clone()));
    }

    fn forget(&self, message_id: &str) {
        self.change(|pending| pending.closings.retain(|closing| closing.message_id != message_id));
    }

    pub(crate) fn note_rooms(&self, rooms: &RoomsClosing) {
        self.change(|pending| pending.rooms.push(rooms.clone()));
    }

    fn forget_rooms(&self, rooms: &RoomsClosing) {
        self.change(|pending| pending.rooms.retain(|noted| noted != rooms));
    }

    /// The rule was switched: what waits from before is not erased.
    pub(crate) fn forget_waiting(&self) -> bool {
        self.change(|pending| {
            pending.waiting.clear();
            pending.closings.iter_mut().for_each(|closing| closing.erase = false);
        })
    }

    fn named(&self) -> std::sync::MutexGuard<'_, HashMap<String, i64>> {
        self.named.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn something_waits(&self) -> bool {
        self.saved.get().is_ok_and(|pending| !pending.waiting.is_empty())
    }

    /// Without this note a delete still works, so it is never refused for it.
    /// False when it could not be saved.
    fn change(&self, change: impl FnOnce(&mut Pending)) -> bool {
        let saved = self.saved.update_or_replace(change);
        if let Err(error) = &saved {
            tracing::warn!(%error, "which files are being closed or erased could not be noted");
        }
        saved.is_ok()
    }
}

/// Finish what a stop cut short. Before the server answers anybody.
pub(crate) async fn finish_closings(state: &AppState) {
    // What a missing settings file names cannot be told: all of this waits for the next start.
    if state.seen_files.is_waiting() { return; }
    let Ok(pending) = state.pending_closings.saved.get() else { return };
    for closing in &pending.closings {
        // Noted, but the delete was not saved: the message is still there.
        let there = match state.wdb.get_message_typed(&closing.message_id).await {
            Ok(message) => message.is_some_and(|message| !message.is_deleted),
            Err(_) => continue,
        };
        if !there {
            close_files_of_deleted_message(state, closing).await;
        } else {
            state.pending_closings.forget(&closing.message_id);
        }
    }
    for noted in &pending.rooms {
        close_files_of_noted_rooms(state, noted).await;
    }
    erase_waiting(state, None).await;
}

/// How many files are closed before other writes that name a file go on.
const CLOSED_AT_ONCE: usize = 100;

/// Close the files of a message whose delete is saved: each answers "removed"
/// from now on. Only files its author uploaded to this very room (a bot also those it
/// uploaded without a room), and only those nothing else uses. The bytes stay on the disk
/// unless the owner's rule says to erase them. An error leaves the
/// file open and the delete as it is.
///
/// It reads everything stored once, however many files there are. Call it
/// without the membership gate: a ban waits for that, and everybody behind it.
pub(crate) async fn close_files_of_deleted_message(state: &AppState, closing: &Closing) {
    // What it names cannot be told. The note stays for the start after it is back.
    if state.seen_files.is_waiting() { return; }
    let Closing { channel_id, message_id, author, deleter, files, .. } = closing;
    let by_bot = *author > 0 && state.bot_registry.is_bot(*author as u64).await;
    let mut open = Vec::new();
    for name in files {
        let Some(record) = state.upload_registry.get(name).await else { continue };
        if record.kind == UploadKind::Attachment
            && record.channel_id.as_deref().map_or(by_bot, |room| room == channel_id)
            && record.uploader_id == Some(*author)
            && !state.upload_registry.is_revoked(name).await
        {
            open.push(name.clone());
        }
    }
    let erase = closing.erase && state.deleted_message_files_are_erased().await == Some(true);
    let waiting = erase.then(|| Waiting {
        message_id: message_id.clone(),
        channel_id: closing.community.then(|| channel_id.clone()),
        author: *author,
        deleter: *deleter,
        files: Vec::new(),
    });
    let _one_at_a_time = state.wdb.upload_writes.closing.lock().await;
    let erasing = waiting.as_ref().map_or(Erase::No, Erase::OfMessage);
    let result = close_unused(state, open, Except { message: message_id, rooms: &[] }, *deleter, erasing).await;
    if result.stopped > 0 {
        tracing::info!(message_id, files = result.stopped, deleter, "the files of a deleted message are closed");
    }
    if result.not_saved == 0 {
        state.pending_closings.forget(message_id);
    }
    if erase {
        erase_noted(state, Some(message_id), None).await;
    }
}

/// What became of the files of deleted rooms.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Closed {
    pub stopped: usize,
    pub still_used: usize,
    /// The disk refused: tried again at the next start.
    pub not_saved: usize,
}

/// Close every file uploaded to those of the noted rooms that are gone, except what
/// something outside them uses. `erase_files_of_rooms` erases them, and those that were
/// closed before. Call it without the membership gate.
pub(crate) async fn close_files_of_noted_rooms(state: &AppState, noted: &RoomsClosing) -> Closed {
    if state.seen_files.is_waiting() { return Closed::default(); }
    let mut gone = RoomsClosing { rooms: Vec::new(), deleter: noted.deleter };
    for room in &noted.rooms {
        match state.wdb.get_channel(room).await {
            Ok(None) => gone.rooms.push(room.clone()),
            // Its delete was not saved.
            Ok(Some(_)) => {}
            // The note stays for the next start.
            Err(_) => return Closed::default(),
        }
    }
    let _one_at_a_time = state.wdb.upload_writes.closing.lock().await;
    let (open, closed) = state.upload_registry.files_of_rooms(&gone.rooms).await;
    let uploads = Path::new(&state.config.uploads_dir);
    let (closed, away): (Vec<String>, Vec<String>) = closed.into_iter().partition(|name| uploads.join(name).exists());
    // Almost all of these were erased already. One that is only away, as with its disk, goes
    // when it comes back.
    let away_is_noted = state.upload_registry.erase_when_back(&away).await;
    if let Err(error) = &away_is_noted {
        tracing::warn!(%error, files = away.len(), "which files of a deleted room are to go when they come back could not be saved; it is tried again at the next start");
    }
    if !closed.is_empty() {
        state.pending_closings.change(|pending| pending.room_files.push(RoomFiles { deleter: gone.deleter, files: closed }));
    }
    let result = close_unused(state, open, Except { message: "", rooms: &gone.rooms }, gone.deleter, Erase::OfRooms).await;
    if result != Closed::default() {
        tracing::info!(rooms = ?gone.rooms, deleter = gone.deleter, ?result, "the files of deleted rooms are closed");
    }
    if result.not_saved == 0 && away_is_noted.is_ok() {
        state.pending_closings.forget_rooms(noted);
    }
    result
}

/// What was found out about the files of a private chat before it is erased. While it
/// lives, a write that names one of them is noticed.
pub(crate) struct ChatFiles<'a> {
    watch: Watch<'a>,
    unused: Vec<String>,
    /// Unused at the look, but the closing found them in use: in a settings file, or meanwhile.
    left_open: std::sync::Mutex<std::collections::HashSet<String>>,
}

/// What the look says about one open file.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum OutsideUse {
    Unused,
    Used,
    /// It came after the look.
    Unknown,
}

impl ChatFiles<'_> {
    pub(crate) fn about(&self, name: &str) -> OutsideUse {
        if self.left_open.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains(name) {
            OutsideUse::Used
        } else if self.unused.iter().any(|unused| unused == name) {
            OutsideUse::Unused
        } else if self.watch.names.iter().any(|known| known == name) {
            OutsideUse::Used
        } else {
            OutsideUse::Unknown
        }
    }

    /// Whether every open file of the chat was there at the look.
    pub(crate) async fn is_complete(&self, state: &AppState, chat: &str) -> bool {
        state.upload_registry.open_files_of_rooms(&[chat.to_owned()]).await.iter().all(|name| self.about(name) != OutsideUse::Unknown)
    }
}

/// Which open files of this private chat nothing outside it uses. It reads everything
/// stored, so call it without the membership gate where that is possible.
pub(crate) async fn look_for_uses_outside_chat<'a>(state: &'a AppState, chat: &str) -> ChatFiles<'a> {
    let rooms = [chat.to_owned()];
    let open = state.upload_registry.open_files_of_rooms(&rooms).await;
    let watch = state.wdb.upload_writes.watch(&open).await;
    let unused = if open.is_empty() {
        open
    } else {
        let used = in_use(used_in_database(state, &open, Except { message: "", rooms: &rooms }).await, &open);
        open.into_iter().zip(used).filter(|(_, used)| !used).map(|(name, _)| name).collect()
    };
    ChatFiles { watch, unused, left_open: Default::default() }
}

/// Close those of `names` that are still unused. The answer: which were closed. The others count
/// as used from here on, so the next turn passes over them. When it cannot be found out, that is
/// an error: the chat stays marked, and it is tried again later.
/// The caller may hold the membership gate; nobody who has the gate of
/// `UploadWrites` waits for that.
pub(crate) async fn close_unused_of_chat(state: &AppState, looked: &ChatFiles<'_>, chat: &str, names: &[String], actor: u64) -> std::io::Result<Vec<String>> {
    let rooms = [chat.to_owned()];
    let names: Vec<String> = names.iter().filter(|name| looked.about(name) == OutsideUse::Unused).cloned().collect();
    if names.is_empty() {
        return Ok(names);
    }
    let _decided = state.wdb.upload_writes.gate.write().await;
    let in_memory = used_in_memory(state, &names, Except { message: "", rooms: &rooms }).await;
    let in_settings = used_in_settings(state, &names).await.map_err(std::io::Error::other)?;
    let in_documents = used_in_changed_documents(state, &names).await.map_err(std::io::Error::other)?;
    let (mut closing, mut used) = (Vec::new(), Vec::new());
    for (at, name) in names.into_iter().enumerate() {
        let list = if looked.watch.used(&name) || in_memory[at] || in_settings[at] || in_documents[at] { &mut used } else { &mut closing };
        list.push(name);
    }
    looked.left_open.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).extend(used);
    if !closing.is_empty() {
        state.upload_registry.revoke_all(&closing, state.wdb.engine(), actor).await?;
    }
    Ok(closing)
}

/// Close what nothing else uses. A file to be erased is noted as waiting for that
/// before it is closed. The caller holds `closing`.
async fn close_unused(state: &AppState, open: Vec<String>, except: Except<'_>, deleter: i64, erase: Erase<'_>) -> Closed {
    let mut result = Closed::default();
    if open.is_empty() {
        return result;
    }
    let writes = &state.wdb.upload_writes;
    let watch = writes.watch(&open).await;
    let used = in_use(used_in_database(state, &open, except).await, &open);
    let all = open.len();
    let unused: Vec<String> = open.into_iter().zip(used).filter(|(_, used)| !used).map(|(name, _)| name).collect();
    for names in unused.chunks(CLOSED_AT_ONCE) {
        // From here to the closing no write that names an upload is saved.
        let _decided = writes.gate.write().await;
        let in_memory = used_in_memory(state, names, except).await;
        let in_settings = in_use(used_in_settings(state, names).await, names);
        let in_documents = in_use(used_in_changed_documents(state, names).await, names);
        let names: Vec<String> = names.iter().enumerate()
            .filter(|(at, name)| !watch.used(name) && !in_memory[*at] && !in_settings[*at] && !in_documents[*at])
            .map(|(_, name)| name.clone())
            .collect();
        if names.is_empty() {
            continue;
        }
        // Not noted: closed all the same, and never erased.
        match erase {
            Erase::No => {}
            Erase::OfMessage(waiting) => {
                state.pending_closings.change(|pending| pending.waiting.push(Waiting { files: names.clone(), ..waiting.clone() }));
            }
            Erase::OfRooms => {
                state.pending_closings.change(|pending| pending.room_files.push(RoomFiles { deleter, files: names.clone() }));
            }
        }
        if let Err(error) = state.upload_registry.revoke_all(&names, state.wdb.engine(), deleter.max(0) as u64).await {
            tracing::warn!(%error, files = ?names, deleter, "closing the files of something deleted could not be saved");
        }
        let saved = names.iter().filter(|name| matches!(state.upload_registry.is_closed_for_good(name, state.wdb.engine()), Ok(true))).count();
        result.stopped += saved;
        result.not_saved += names.len() - saved;
    }
    result.still_used = all - result.stopped - result.not_saved;
    result
}

/// Somebody closed a report or removed its evidence.
pub(crate) struct Released {
    pub by: i64,
    pub report: crate::api::server_center::HeldEvidence,
}

/// Erase what waits and nothing holds any more. `released`: what ended a report
/// just now. Call it without any lock.
pub(crate) async fn erase_waiting(state: &AppState, released: Option<Released>) {
    if state.pending_closings.something_waits() {
        // Looked at anew when a report ends, and at a start.
        state.pending_closings.named().clear();
        let _one_at_a_time = state.wdb.upload_writes.closing.lock().await;
        erase_noted(state, None, released.as_ref()).await;
    }
}

/// `erase_waiting` for the minute sweep: evidence that ran out, and what failed before.
pub(crate) async fn sweep_waiting(state: &AppState) {
    if state.pending_closings.something_waits() && chrono::Utc::now().timestamp() >= state.pending_closings.try_again.load(Ordering::Relaxed) {
        let _one_at_a_time = state.wdb.upload_writes.closing.lock().await;
        erase_noted(state, None, None).await;
    }
}

/// So many files of deleted rooms are erased before a live backup gets its turn.
const ERASED_AT_ONCE: usize = 50;

/// Erase the closed files of deleted rooms. Whether something else uses them was looked
/// for when they were closed, and nobody could open them since, so no later use counts.
/// The owner's rule is not asked: it is about messages.
pub(crate) async fn erase_files_of_rooms(state: &AppState) {
    // The missing file may hold the reports.
    if state.seen_files.is_waiting() { return; }
    let Ok(pending) = state.pending_closings.saved.get() else { return };
    let now = chrono::Utc::now().timestamp();
    if pending.room_files.is_empty() || now < state.pending_closings.try_again.load(Ordering::Relaxed) { return; }
    let engine = state.wdb.engine();
    let (mut ready, mut done) = (Vec::new(), Vec::new());
    for RoomFiles { deleter, files } in &pending.room_files {
        let held = held_by_reports(state, "", files).await;
        for (name, held) in files.iter().zip(held) {
            match state.upload_registry.is_closed_for_good(name, engine) {
                Ok(true) if !held => ready.push((*deleter, name.as_str())),
                // It was found in use after all. Or closing it is still to be finished.
                Ok(false) if pending.rooms.is_empty() => done.push(name.as_str()),
                _ => {}
            }
        }
    }
    let strike_off = |done: &[&str]| state.pending_closings.change(|pending| {
        pending.room_files.iter_mut().for_each(|waiting| waiting.files.retain(|name| !done.contains(&name.as_str())));
        pending.room_files.retain(|waiting| !waiting.files.is_empty());
    });
    if !done.is_empty() { strike_off(&done); }
    for files in ready.chunks(ERASED_AT_ONCE) {
        let (erased, problem) = state.instance_operations.run(async {
            let (mut erased, mut problem) = (Vec::new(), None);
            for (deleter, name) in files {
                match erase_file_of_room(state, *deleter, name).await {
                    Ok(()) => erased.push(*name),
                    Err(error) => problem = Some((name, error)),
                }
            }
            (erased, problem)
        }).await;
        if let Some((name, error)) = problem {
            state.pending_closings.try_again.store(now + TRY_AGAIN_SECONDS, Ordering::Relaxed);
            tracing::warn!(%error, file = %name, "a file of a deleted room could not be erased and stays on the disk; it is tried again");
        }
        // One file may be in the way. When not one of them went, the disk refuses all.
        if erased.is_empty() || !strike_off(&erased) { return; }
    }
    if !ready.is_empty() {
        tracing::info!(files = ready.len(), "the files of deleted rooms are erased from the disk");
    }
}

async fn erase_file_of_room(state: &AppState, deleter: i64, name: &str) -> std::io::Result<()> {
    let file = state.upload_registry.get(name).await;
    let line = serde_json::json!({
        "atMicros": chrono::Utc::now().timestamp_micros(),
        "actorUserId": deleter,
        "authorUserId": file.as_ref().and_then(|file| file.uploader_id),
        "channelId": file.as_ref().and_then(|file| file.channel_id.as_deref()),
        "filename": name,
    });
    let log = || add_to_erase_log(&state.config.data_dir, &line);
    state.upload_registry.erase_revoked_bytes(Path::new(&state.config.uploads_dir), state.wdb.engine(), name, log).await?;
    state.small_copies.remove(name).await
}

/// `just_closed`: only the files of this message, whose uses were looked for a
/// moment ago. The caller holds `closing`.
async fn erase_noted(state: &AppState, just_closed: Option<&str>, released: Option<&Released>) {
    // The missing file may hold the reports.
    if state.seen_files.is_waiting() { return; }
    let now = chrono::Utc::now().timestamp();
    match state.deleted_message_files_are_erased().await {
        Some(true) => {}
        Some(false) => {
            state.pending_closings.forget_waiting();
            return;
        }
        // It cannot be read. Nothing is erased, and nothing forgotten.
        None => return,
    }
    let Ok(pending) = state.pending_closings.saved.get() else { return };
    let mut ready: Vec<(&Waiting, String, Option<i64>)> = Vec::new();
    let mut done: Vec<(String, String)> = Vec::new();
    for waiting in pending.waiting.iter().filter(|waiting| just_closed.is_none_or(|id| id == waiting.message_id)) {
        let held = held_by_reports(state, &waiting.message_id, &waiting.files).await;
        let freed = match released {
            Some(released) => report_needs(state, &released.report, &waiting.message_id, &waiting.files).await,
            None => vec![false; waiting.files.len()],
        };
        for ((name, held), freed) in waiting.files.iter().zip(held).zip(freed) {
            // It cannot be read. Not erased, and not forgotten.
            let Ok(closed) = state.upload_registry.is_closed_for_good(name, state.wdb.engine()) else { continue };
            if !closed {
                // Closing it is still to be finished, or it was found in use after all.
                if !pending.closings.iter().any(|closing| closing.message_id == waiting.message_id) {
                    done.push((waiting.message_id.clone(), name.clone()));
                }
            } else if !held && state.pending_closings.named().get(name).is_none_or(|again| now >= *again) {
                ready.push((waiting, name.clone(), released.filter(|_| freed).map(|released| released.by)));
            }
        }
    }
    let names: Vec<String> = ready.iter().map(|(_, name, _)| name.clone()).collect();
    let used = if names.is_empty() {
        Vec::new()
    } else if just_closed.is_some() {
        // Settings files are saved without the gate, so one can have been a moment too late.
        in_use(used_in_settings(state, &names).await, &names)
    } else {
        used_apart_from(state, &names, Except::default()).await
    };
    for ((waiting, name, released_by), used) in ready.into_iter().zip(used) {
        if used {
            tracing::info!(message_id = waiting.message_id, file = %name, "a closed file stays on the disk for now: something names it");
            state.pending_closings.named().insert(name, now + LOOK_AGAIN_SECONDS);
            continue;
        }
        let log = || log_erase(&state.config.data_dir, waiting, &name, released_by);
        let erased = async {
            state.upload_registry.erase_revoked_bytes(Path::new(&state.config.uploads_dir), state.wdb.engine(), &name, log).await?;
            state.small_copies.remove(&name).await
        };
        match erased.await {
            Ok(()) => done.push((waiting.message_id.clone(), name)),
            Err(error) => {
                state.pending_closings.try_again.store(now + TRY_AGAIN_SECONDS, Ordering::Relaxed);
                tracing::warn!(%error, message_id = waiting.message_id, file = %name, "a closed file could not be erased and stays on the disk; it is tried again");
            }
        }
    }
    if !done.is_empty() {
        state.pending_closings.change(|pending| {
            for waiting in &mut pending.waiting {
                waiting.files.retain(|name| !done.iter().any(|(message, file)| *message == waiting.message_id && file == name));
            }
            pending.waiting.retain(|waiting| !waiting.files.is_empty());
        });
    }
}

/// For each file of a deleted message whether a member's open report still needs
/// it: one about this message, or one about another message that had it. Without a
/// `message_id` the files are those of a deleted room.
async fn held_by_reports(state: &AppState, message_id: &str, names: &[String]) -> Vec<bool> {
    let mut held = vec![false; names.len()];
    for report in crate::api::server_center::reports_holding_evidence(state).await {
        let needed = report_needs(state, &report, message_id, names).await;
        held.iter_mut().zip(needed).for_each(|(held, needed)| *held |= needed);
    }
    held
}

async fn report_needs(state: &AppState, report: &crate::api::server_center::HeldEvidence, message_id: &str, names: &[String]) -> Vec<bool> {
    if report.message_id == message_id && !message_id.is_empty() {
        return vec![true; names.len()];
    }
    let files = match &report.files {
        Some(files) => files.clone(),
        // From before the files were noted with a report. A deleted message no longer says
        // which files it had, and one that went with its room is not there at all. So
        // nothing goes until the report is closed.
        None => match (state.wdb.get_message_typed(&report.message_id).await, names_in_message(state, &report.channel_id, &report.message_id).await) {
            (Ok(Some(message)), Ok(files)) if !message.is_deleted => files,
            // A message of a room that stores none.
            (Ok(None), Ok(files)) if !files.is_empty() => files,
            _ => return vec![true; names.len()],
        },
    };
    names.iter().map(|name| report.snapshot.contains(name) || files.contains(name)).collect()
}

const ERASE_LOG: &str = "erased_message_files.jsonl";

/// The line for a file of a deleted message. A private chat is not named.
fn log_erase(data_dir: &str, waiting: &Waiting, name: &str, released_by: Option<i64>) -> std::io::Result<()> {
    let mut line = serde_json::json!({
        "atMicros": chrono::Utc::now().timestamp_micros(),
        "actorUserId": waiting.deleter,
        "authorUserId": waiting.author,
        "messageId": waiting.message_id,
        "filename": name,
    });
    if let Some(room) = &waiting.channel_id {
        line["channelId"] = room.as_str().into();
    }
    if let Some(user) = released_by {
        line["reportClosedByUserId"] = user.into();
    }
    add_to_erase_log(data_dir, &line)?;
    tracing::info!(file = %name, message_id = waiting.message_id, deleter = waiting.deleter, "a deleted message's file is erased from the disk");
    Ok(())
}

/// The same for one that was not there when it should have gone, and came back. Who deleted it
/// is not known any more.
pub(crate) fn log_late_erase(data_dir: &str, name: &str) -> std::io::Result<()> {
    let at = chrono::Utc::now().timestamp_micros();
    add_to_erase_log(data_dir, &serde_json::json!({ "atMicros": at, "filename": name, "cameBack": true }))
}

/// One line for a file that is about to be erased, on the disk before it goes.
/// Whoever runs the machine can read and change it.
fn add_to_erase_log(data_dir: &str, line: &Value) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).read(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(Path::new(data_dir).join(ERASE_LOG))?;
    // A stop in the middle of a line: the next one begins on its own.
    let mut last = [b'\n'];
    if file.seek(SeekFrom::End(0))? > 0 {
        file.seek(SeekFrom::End(-1))?;
        file.read_exact(&mut last)?;
    }
    let start = if last == *b"\n" { "" } else { "\n" };
    file.write_all(format!("{start}{line}\n").as_bytes())?;
    file.sync_data()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn link() -> String {
        format!("lk=1&le=5&lu=7&lsi=ab&li=1&ls={}", "0c".repeat(32))
    }

    #[test]
    fn only_the_signed_part_is_taken_off_an_address() {
        let link = link();
        for (address, plain) in [
            (format!("/uploads/a.png?{link}"), "/uploads/a.png"),
            // What is left of a link with something added is still a key.
            (format!("/uploads/a.png?{link}&v=2"), "/uploads/a.png"),
            (format!("/uploads/a.png?v=2&{link}"), "/uploads/a.png"),
            // The app names custom emoji by their whole address.
            (format!("https://chat.example/uploads/a.png?{link}"), "https://chat.example/uploads/a.png"),
            (format!("HTTP://chat.example/uploads/a.png?{link}"), "HTTP://chat.example/uploads/a.png"),
            ("/uploads/a.png?lk=0".into(), "/uploads/a.png"),
            ("/uploads/a.png?lk=0#t=3".into(), "/uploads/a.png"),
            ("/uploads/a.png?lk=0&size=small".into(), "/uploads/a.png"),
            ("/uploads/a.png?size=small".into(), "/uploads/a.png"),
            (format!("/uploads/a.png?{link}&size=small"), "/uploads/a.png"),
            ("/uploads/a%2epng".into(), "/uploads/a.png"),
            ("/uploads/a%2epng?v=2".into(), "/uploads/a.png?v=2"),
        ] {
            assert_eq!(plain_upload_path(&address), plain, "{address}");
        }
        for same in [
            "/uploads/a.png?v=2", "/uploads/a.png?lk=1&v=2", "/uploads/a.png?", "/uploads/a.png", "/uploads/a%20b.png", "/uploads/%2e%2e",
            "https://elsewhere.example/uploads/a.png?ls=1", "https://chat.example/uploads/a.png?size=2", "javascript:/uploads/a.png?lk=0", "",
        ] {
            assert_eq!(plain_upload_path(same), same);
        }
    }

    #[test]
    fn in_a_text_nothing_but_links_changes() {
        let link = link();
        for (text, plain) in [
            (format!("look: https://chat.example/uploads/a.png?{link}, or (/uploads/b.png?{link})."), "look: https://chat.example/uploads/a.png, or (/uploads/b.png)."),
            (format!("**/uploads/a.png?{link}** bold"), "**/uploads/a.png** bold"),
            (format!("see /uploads/a.png?{link}. End"), "see /uploads/a.png. End"),
            (format!("<img src=\"/uploads/a.png?{}\">", link.replace('&', "&amp;")), "<img src=\"/uploads/a.png\">"),
            (format!("/uploads/a.png?{link}/uploads/b.png?{link}"), "/uploads/a.png/uploads/b.png"),
            ("see /uploads/a%2epng".into(), "see /uploads/a.png"),
        ] {
            assert_eq!(plain_upload_text(&text), plain, "{text}");
        }
        for same in [
            "https://elsewhere.example/uploads/a.png?ls=1", "https://elsewhere.example/uploads/my%2Dfile%2ejpg?w=2", "/uploads/", "nothing ก here",
            "/uploads/a.png?v=2 and /uploads/c.png?lk=1", "wabi-e2ee-v1:abc/uploads/def+/=",
        ] {
            assert_eq!(plain_upload_text(same), same);
        }
    }

    #[test]
    fn a_message_keeps_everything_but_the_signed_parts() {
        let link = link();
        let mut message = json!({
            "text": format!("look /uploads/a.png?{link}"), "clientMessageId": "c-1", "fileUrl": format!("/uploads/a.png?{link}"),
            "entities": [{"offset": 90}], "files": [{"fileUrl": "/uploads/b.png?lk=0"}, {"file_url": format!("/uploads/c.png?{link}")}, 7],
        });
        plain_message_addresses(&mut message);
        assert_eq!(message, json!({
            "text": "look /uploads/a.png", "clientMessageId": "c-1", "fileUrl": "/uploads/a.png",
            "files": [{"fileUrl": "/uploads/b.png"}, {"file_url": "/uploads/c.png"}, 7],
        }), "marked places are positions in the old text");
        let mut same = json!({"text": "see /uploads/a.png", "entities": [{"label": format!("/uploads/a.png?{link}")}]});
        plain_message_addresses(&mut same);
        assert_eq!(same, json!({"text": "see /uploads/a.png", "entities": [{"label": "/uploads/a.png"}]}));
    }

    fn one(name: &str) -> Vec<String> {
        vec![name.to_owned()]
    }

    #[test]
    fn a_report_is_no_use_but_the_rest_of_its_file_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server_center.json");
        std::fs::write(&path, json!({"reports": [{"messageSnapshot": "/uploads/a.png"}]}).to_string()).unwrap();
        assert_eq!(settings_name(dir.path(), &one("a.png")), Ok(vec![false]));
        std::fs::write(&path, json!({"communityRules": {"text": "see /uploads/a.png"}}).to_string()).unwrap();
        assert_eq!(settings_name(dir.path(), &one("a.png")), Ok(vec![true]));
        std::fs::write(&path, "damaged /uploads/a.png").unwrap();
        assert!(settings_name(dir.path(), &one("a.png")).is_err());
        assert_eq!(settings_name(dir.path(), &one("b.png")), Ok(vec![false]));
        assert!(settings_name(&dir.path().join("missing"), &one("a.png")).is_err());
    }

    #[test]
    fn a_name_is_found_inside_a_collaborative_document() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let update = STANDARD.encode(b"\x01\x02 text /uploads/a.png \xff");
        let names = Names::new(vec!["a.png".into(), "b.png".into()]).unwrap();
        let mut used = [false, false];
        json_names(&json!({"document": {"update": update}}), &names, &mut used);
        assert_eq!(used, [true, false]);
    }

    #[tokio::test]
    async fn a_write_that_was_under_way_is_waited_for_and_a_later_one_is_noted() {
        let writes = std::sync::Arc::new(UploadWrites::default());
        let under_way = writes.begin("message_created", b"/uploads/a.png").await.expect("names an upload");
        let other = writes.clone();
        let close = tokio::spawn(async move {
            let watch = other.watch(&one("a.png")).await;
            assert!(!watch.used("a.png"), "noted before the watch: the look must find it");
            drop(other.begin("message_deleted", b"/uploads/a.png").await);
            drop(other.begin("message_created", b"/uploads/b.png").await);
            assert!(!watch.used("a.png"));
            drop(other.begin("message_created", b"/uploads/a.png").await);
            assert!(watch.used("a.png"));
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(!close.is_finished(), "the look waits for the write to be saved");
        drop(under_way);
        close.await.unwrap();
        assert!(writes.lock().is_empty());
        assert!(writes.begin("message_created", b"plain words").await.is_none());
    }
}
