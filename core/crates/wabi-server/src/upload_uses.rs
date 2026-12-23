//! Where an uploaded file is used, and closing the files of a deleted message.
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
//! - reports and staff case notes. Closing erases no bytes, so a report loses
//!   nothing on the disk, and a removed picture does not stay open because
//!   somebody reported it.
//!
//! So a store added later counts from the start. What cannot be seen, and so
//! does not keep a file open: text inside encrypted rooms and encrypted notes
//! (the file list of an encrypted message is outside its envelope and is seen),
//! messages waiting in somebody's app, whiteboards and documents open and not
//! saved yet, and Lore repositories.
//!
//! Any error while looking counts as "in use": the file stays open.

use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    sync::Mutex,
};

use serde_json::Value;
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::{album_items, albums, forum, gallery, incidents, messages::MessagesProjection, wiki},
};

use crate::{state::AppState, upload_registry::UploadKind};

pub use wabidb::projections::upload_uses::upload_name;
use wabidb::projections::upload_uses::Names;

/// The parts of a signed address. Nothing else is taken off an address.
const LINK_PARTS: &[&str] = &["lk", "le", "lu", "ls", "lsi", "li"];

/// Whether a query is a signed link, or the mark of an updated app. With
/// anything added to a link the rest of it is still a key, so it goes too.
fn is_link_query(query: &str) -> bool {
    let keys: Vec<&str> = query.split('#').next().unwrap_or("").split('&')
        // As it stands in a web page's source.
        .map(|part| part.trim_start_matches("amp;"))
        .map(|part| part.split('=').next().unwrap_or(part))
        .collect();
    (keys.contains(&"lk") && keys.contains(&"ls")) || (!query.is_empty() && keys.iter().all(|key| LINK_PARTS.contains(key)))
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

/// `plain_upload_path` for every file address inside a text.
pub fn plain_upload_text(text: &str) -> String {
    const START: &str = "/uploads/";
    let mut plain = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(START) {
        let end = rest[at..]
            .find(|c: char| c.is_whitespace() || c.is_control() || "\"'`<>()[]{}|,\\".contains(c))
            .map_or(rest.len(), |length| at + length);
        plain.push_str(&rest[..at]);
        plain.push_str(&plain_upload_path(&rest[at..end]));
        rest = &rest[end..];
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

/// Whether the file is still used anywhere the server can see, apart from the
/// message `except_message_id`. An error is a yes.
pub async fn upload_in_use_elsewhere(state: &AppState, name: &str, except_message_id: &str) -> bool {
    let names = [name.to_owned()];
    in_use(used_in_database(state, &names, except_message_id).await, &names)[0]
        || used_in_memory(state, &names, except_message_id).await[0]
        || in_use(used_in_settings(state, &names).await, &names)[0]
}

fn in_use(found: Found, names: &[String]) -> Vec<bool> {
    found.unwrap_or_else(|error| {
        tracing::warn!(%error, files = ?names, "could not find out whether uploaded files are still used; they stay open");
        vec![true; names.len()]
    })
}

async fn used_in_database(state: &AppState, names: &[String], except_message_id: &str) -> Found {
    let projections = state.wdb.engine().projection_state().clone();
    let (names, except) = (names.to_vec(), except_message_id.to_owned());
    tokio::task::spawn_blocking(move || {
        let error = |error: wabidb::error::WabiError| error.to_string();
        let names = Names::new(names).map_err(error)?;
        let mut used = MessagesProjection::live_messages_naming_uploads(&projections, &names, &except).map_err(error)?;
        if !used.contains(&false) {
            return Ok(used);
        }
        projections
            .rows_naming(&names, |index, key, value| {
                row_uses(&projections, &names, &mut used, index, key, value)?;
                Ok(used.contains(&false))
            })
            .map_err(error)?;
        Ok(used)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Mark the files a stored row uses. The row contains at least one name, or is
/// a workspace document.
fn row_uses(
    projections: &wabidb::engine::locks::ProjectionState,
    names: &Names,
    used: &mut [bool],
    index: &str,
    key: &[u8],
    value: &[u8],
) -> wabidb::error::Result<()> {
    use wabidb::projections::{upload_assets, upload_revocations, workspace};
    let counts = match index {
        upload_assets::INDEX | upload_revocations::INDEX | "audit_log" => false,
        "albums" => !albums::decode_record(value)?.is_deleted,
        "album_items" => {
            let item = album_items::decode_record(value)?;
            !item.is_deleted
                && albums::AlbumProjection::get_album_by_id(projections, &item.album_id)?
                    .is_none_or(|album| !album.is_deleted)
        }
        "gallery_works" => !gallery::decode_record(value)?.is_deleted,
        "gallery_feedback" => !gallery::decode_feedback_record(value)?.is_deleted,
        "forum_posts" => !forum::decode_record(value)?.is_deleted,
        "incidents" => !incidents::decode_record(value)?.is_deleted,
        "wiki_pages" => !wiki::decode_record(value)?.is_deleted,
        "wiki_revisions" => {
            let revision = wiki::decode_revision_record(value)?;
            projections
                .get("wiki_pages", &wiki::encode_key(&revision.channel_id, &revision.page_id))
                .map(|page| wiki::decode_record(&page))
                .transpose()?
                .is_none_or(|page| !page.is_deleted)
        }
        workspace::INDEX => {
            let record = serde_json::from_slice::<Value>(value).map_err(|error| {
                wabidb::error::WabiError::Corrupt { location: index.into(), detail: error.to_string() }
            })?;
            json_names(&record, names, used);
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

async fn used_in_memory(state: &AppState, names: &[String], except_message_id: &str) -> Vec<bool> {
    let Ok(finder) = Names::new(names.to_vec()) else { return vec![true; names.len()] };
    let mut used = vec![false; names.len()];
    let encrypted = state.live_encrypted_files.messages_naming(names);
    let sessions = state.session_messages.read().await;
    for message in sessions.values().flatten() {
        let id = message.get("id").and_then(Value::as_str).unwrap_or("");
        if id != except_message_id {
            json_names(message, &finder, &mut used);
            encrypted.get(id).into_iter().flatten().for_each(|&at| used[at] = true);
        }
    }
    used
}

async fn used_in_settings(state: &AppState, names: &[String]) -> Found {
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
        if !file.ends_with(".json") || file == "upload_registry.json" || !entry.file_type().map_err(problem)?.is_file() {
            continue;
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
                fields.remove("memberActions");
            }
            json_names(&content, &names, &mut used);
        } else {
            found.into_iter().for_each(|at| used[at] = true);
        }
    }
    Ok(used)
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
        Ok(Some(message)) => message.files.iter().for_each(|file| add(&file.file_url)),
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

/// How many files are closed before other writes that name a file go on.
const CLOSED_AT_ONCE: usize = 16;

/// Close the files of a message whose delete is saved: each answers "removed"
/// from now on. Only files its author uploaded to this very room, and only
/// those nothing else uses. The bytes stay on the disk. An error leaves the
/// file open and the delete as it is.
///
/// It reads everything stored once, however many files there are. Call it
/// without the membership gate: a ban waits for that, and everybody behind it.
pub(crate) async fn close_files_of_deleted_message(
    state: &AppState,
    channel_id: &str,
    message_id: &str,
    author: i64,
    deleter: i64,
    names: Vec<String>,
) {
    let mut open = Vec::new();
    for name in names {
        let Some(record) = state.upload_registry.get(&name).await else { continue };
        if record.kind == UploadKind::Attachment
            && record.channel_id.as_deref() == Some(channel_id)
            && record.uploader_id == Some(author)
            && !state.upload_registry.is_revoked(&name).await
        {
            open.push(name);
        }
    }
    if open.is_empty() {
        return;
    }
    let writes = &state.wdb.upload_writes;
    let _one_at_a_time = writes.closing.lock().await;
    let watch = writes.watch(&open).await;
    let used = in_use(used_in_database(state, &open, message_id).await, &open);
    let unused: Vec<String> = open.into_iter().zip(used).filter(|(_, used)| !used).map(|(name, _)| name).collect();
    for names in unused.chunks(CLOSED_AT_ONCE) {
        // From here to the closing no write that names an upload is saved.
        let _decided = writes.gate.write().await;
        let in_memory = used_in_memory(state, names, message_id).await;
        let in_settings = in_use(used_in_settings(state, names).await, names);
        for (at, name) in names.iter().enumerate() {
            if watch.used(name) || in_memory[at] || in_settings[at] {
                continue;
            }
            match state.upload_registry.revoke_canonical(name, state.wdb.engine(), deleter.max(0) as u64).await {
                Ok(_) => tracing::info!(message_id, file = %name, deleter, "a deleted message's file is closed"),
                Err(error) => tracing::warn!(%error, message_id, file = %name, deleter,
                    "a message was deleted, but closing its file could not be saved"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_signed_part_is_taken_off_an_address() {
        for (address, plain) in [
            ("/uploads/a.png?lk=1&le=1&lu=2&lsi=x&li=3&ls=ab", "/uploads/a.png"),
            ("/uploads/a.png?lk=0", "/uploads/a.png"),
            ("/uploads/a.png?lk=0#t=3", "/uploads/a.png"),
            ("/uploads/a.png?v=2", "/uploads/a.png?v=2"),
            ("/uploads/a.png?lk=1&v=2", "/uploads/a.png?lk=1&v=2"),
            // What is left of a link with something added is still a key.
            ("/uploads/a.png?lk=1&ls=ab&v=2", "/uploads/a.png"),
            ("HTTP://chat.example/uploads/a.png?lk=1&ls=ab", "HTTP://chat.example/uploads/a.png"),
            ("/uploads/a%2epng", "/uploads/a.png"),
            ("/uploads/a%2epng?v=2", "/uploads/a.png?v=2"),
            ("/uploads/a%20b.png", "/uploads/a%20b.png"),
            ("/uploads/%2e%2e", "/uploads/%2e%2e"),
            ("/uploads/a.png?", "/uploads/a.png?"),
            ("/uploads/a.png", "/uploads/a.png"),
            // The app names custom emoji by their whole address.
            ("https://chat.example/uploads/a.png?lk=1&ls=ab", "https://chat.example/uploads/a.png"),
            ("https://chat.example/uploads/a.png?size=2", "https://chat.example/uploads/a.png?size=2"),
            ("javascript:/uploads/a.png?lk=1", "javascript:/uploads/a.png?lk=1"),
            ("", ""),
        ] {
            assert_eq!(plain_upload_path(address), plain, "{address}");
        }
    }

    #[test]
    fn a_message_keeps_everything_but_the_signed_parts() {
        let link = "lk=1&le=5&lu=7&lsi=ab&li=1&ls=cd";
        let mut message = json!({
            "text": format!("look: https://chat.example/uploads/a.png?{link}, or (/uploads/b.png?{link}) and /uploads/c.png?v=2"),
            "clientMessageId": "c-1", "fileUrl": format!("/uploads/a.png?{link}"), "entities": [{"offset": 90}],
            "files": [{"fileUrl": "/uploads/b.png?lk=0"}, {"file_url": format!("/uploads/c.png?{link}")}, 7],
        });
        plain_message_addresses(&mut message);
        assert_eq!(message, json!({
            "text": "look: https://chat.example/uploads/a.png, or (/uploads/b.png) and /uploads/c.png?v=2",
            "clientMessageId": "c-1", "fileUrl": "/uploads/a.png",
            "files": [{"fileUrl": "/uploads/b.png"}, {"file_url": "/uploads/c.png"}, 7],
        }), "marked places are positions in the old text");
        let mut same = json!({"text": "see /uploads/a.png", "entities": [{"label": format!("/uploads/a.png?{link}")}]});
        plain_message_addresses(&mut same);
        assert_eq!(same, json!({"text": "see /uploads/a.png", "entities": [{"label": "/uploads/a.png"}]}));
        assert_eq!(plain_upload_text(&format!("<img src=\"/uploads/a.png?{}\">", link.replace('&', "&amp;"))), "<img src=\"/uploads/a.png\">");
        assert_eq!(plain_upload_text("nothing here ก"), "nothing here ก");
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
