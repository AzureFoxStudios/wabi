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

/// The parts of a signed address. Nothing else is taken off an address.
const LINK_PARTS: &[&str] = &["lk", "le", "lu", "ls", "lsi", "li"];

/// An upload address without its signed part: `/uploads/<name>` when the query
/// holds only link parameters (the app's `lk=0` marker included), and the same
/// for a whole address with a host in front. Every other address comes back as
/// it was. A signed part is a key that runs out, so it is
/// never stored or sent on to other people.
pub fn plain_upload_path(address: &str) -> String {
    match address.split_once('?') {
        Some((path, query))
            if !query.is_empty()
                && upload_name(&path[path.find("/uploads/").unwrap_or(0)..]).is_some()
                && (path.starts_with("/uploads/") || path.starts_with("https://") || path.starts_with("http://"))
                && query.split('#').next().unwrap_or("").split('&').all(|part| {
                    LINK_PARTS.contains(&part.split('=').next().unwrap_or(part))
                }) =>
        {
            path.to_owned()
        }
        _ => address.to_owned(),
    }
}

/// `plain_upload_path` for every address field of a message a client sent, in
/// place, by both of the spellings the app has used.
pub fn plain_message_addresses(message: &mut Value) {
    fn fix(value: &mut Value) {
        for key in ["fileUrl", "file_url", "gifUrl", "emojiUrl"] {
            if let Some(address) = value.get(key).and_then(Value::as_str) {
                let plain = plain_upload_path(address);
                if plain != address {
                    value[key] = Value::String(plain);
                }
            }
        }
    }
    fix(message);
    if let Some(files) = message.get_mut("files").and_then(Value::as_array_mut) {
        files.iter_mut().for_each(fix);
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

    async fn watch(&self, name: &str) -> Watch<'_> {
        self.lock().entry(name.to_owned()).or_insert((0, false)).0 += 1;
        let watch = Watch { writes: self, name: name.to_owned() };
        drop(self.gate.write().await);
        watch
    }
}

struct Watch<'a> {
    writes: &'a UploadWrites,
    name: String,
}

impl Watch<'_> {
    fn used(&self) -> bool {
        self.writes.lock().get(&self.name).is_none_or(|(_, used)| *used)
    }
}

impl Drop for Watch<'_> {
    fn drop(&mut self) {
        let mut watched = self.writes.lock();
        if let Some(entry) = watched.get_mut(&self.name) {
            entry.0 -= 1;
            if entry.0 == 0 {
                watched.remove(&self.name);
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

    fn messages_naming(&self, name: &str) -> Vec<String> {
        self.lock().iter().filter(|(_, names)| names.iter().any(|kept| kept == name)).map(|(id, _)| id.clone()).collect()
    }
}

type Found = Result<bool, String>;

/// Whether the file is still used anywhere the server can see, apart from the
/// message `except_message_id`. An error is a yes.
pub async fn upload_in_use_elsewhere(state: &AppState, name: &str, except_message_id: &str) -> bool {
    let found = async {
        Ok::<_, String>(used_in_database(state, name, except_message_id).await?
            || used_in_memory(state, name, except_message_id).await
            || used_in_settings(state, name).await?)
    }
    .await;
    in_use(found, name)
}

fn in_use(found: Found, name: &str) -> bool {
    found.unwrap_or_else(|error| {
        tracing::warn!(%error, file = name, "could not find out whether an uploaded file is still used; it stays open");
        true
    })
}

async fn used_in_database(state: &AppState, name: &str, except_message_id: &str) -> Found {
    let projections = state.wdb.engine().projection_state().clone();
    let (name, except) = (name.to_owned(), except_message_id.to_owned());
    tokio::task::spawn_blocking(move || {
        let error = |error: wabidb::error::WabiError| error.to_string();
        if MessagesProjection::live_messages_naming_upload(&projections, &name, &except).map_err(error)? {
            return Ok(true);
        }
        let mut found = false;
        projections
            .rows_naming(&name, |index, key, value| {
                found = row_is_a_use(&projections, &name, index, key, value)?;
                Ok(!found)
            })
            .map_err(error)?;
        Ok(found)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Whether a stored row that contains the name is a use of the file.
fn row_is_a_use(
    projections: &wabidb::engine::locks::ProjectionState,
    name: &str,
    index: &str,
    _key: &[u8],
    value: &[u8],
) -> wabidb::error::Result<bool> {
    use wabidb::projections::{upload_assets, upload_revocations, workspace};
    Ok(match index {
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
        workspace::INDEX => serde_json::from_slice::<Value>(value)
            .map_err(|error| wabidb::error::WabiError::Corrupt { location: index.into(), detail: error.to_string() })
            .map(|record| json_names(&record, name))?,
        _ => true,
    })
}

/// Whether any text in `value` contains the name, looking inside base64 too:
/// collaborative documents store their content that way.
fn json_names(value: &Value, name: &str) -> bool {
    use base64::{engine::general_purpose::STANDARD, Engine};
    match value {
        Value::String(text) => {
            text.contains(name)
                || (text.len() >= name.len()
                    && !text.starts_with("data:")
                    && STANDARD.decode(text).is_ok_and(|raw| wabidb::projections::upload_uses::contains(&raw, name.as_bytes())))
        }
        Value::Array(items) => items.iter().any(|item| json_names(item, name)),
        Value::Object(fields) => fields.iter().any(|(key, item)| key.contains(name) || json_names(item, name)),
        _ => false,
    }
}

async fn used_in_memory(state: &AppState, name: &str, except_message_id: &str) -> bool {
    let encrypted = state.live_encrypted_files.messages_naming(name);
    let sessions = state.session_messages.read().await;
    sessions.values().flatten().any(|message| {
        let id = message.get("id").and_then(Value::as_str).unwrap_or("");
        id != except_message_id && (json_names(message, name) || encrypted.iter().any(|kept| kept == id))
    })
}

async fn used_in_settings(state: &AppState, name: &str) -> Found {
    let (data_dir, name) = (state.config.data_dir.clone(), name.to_owned());
    tokio::task::spawn_blocking(move || settings_name(Path::new(&data_dir), &name))
        .await
        .map_err(|error| error.to_string())?
}

fn settings_name(data_dir: &Path, name: &str) -> Found {
    let problem = |error: std::io::Error| error.to_string();
    // As JSON writes it, for a name with a letter JSON has to escape.
    let written = serde_json::to_string(name).map_err(|error| error.to_string())?;
    let written = written.trim_matches('"').as_bytes();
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
        if !wabidb::projections::upload_uses::contains(&bytes, written) {
            continue;
        }
        if file == "server_center.json" {
            let mut content: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
            if let Some(fields) = content.as_object_mut() {
                fields.remove("reports");
                fields.remove("memberActions");
            }
            if !json_names(&content, &name) {
                continue;
            }
        }
        return Ok(true);
    }
    Ok(false)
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

/// Close the files of a message whose delete is saved: each answers "removed"
/// from now on. Only files its author uploaded to this very room, and only
/// those nothing else uses. The bytes stay on the disk. An error leaves the
/// file open and the delete as it is.
pub(crate) async fn close_files_of_deleted_message(
    state: &AppState,
    channel_id: &str,
    message_id: &str,
    author: i64,
    deleter: i64,
    names: Vec<String>,
) {
    for name in names {
        let Some(record) = state.upload_registry.get(&name).await else { continue };
        if record.kind != UploadKind::Attachment
            || record.channel_id.as_deref() != Some(channel_id)
            || record.uploader_id != Some(author)
            || state.upload_registry.is_revoked(&name).await
        {
            continue;
        }
        let watch = state.wdb.upload_writes.watch(&name).await;
        if in_use(used_in_database(state, &name, message_id).await, &name) {
            continue;
        }
        // From here to the closing no write that names an upload is saved.
        let _decided = state.wdb.upload_writes.gate.write().await;
        if watch.used()
            || used_in_memory(state, &name, message_id).await
            || in_use(used_in_settings(state, &name).await, &name)
        {
            continue;
        }
        match state.upload_registry.revoke_canonical(&name, state.wdb.engine(), deleter.max(0) as u64).await {
            Ok(_) => tracing::info!(message_id, file = %name, deleter, "a deleted message's file is closed"),
            Err(error) => tracing::warn!(%error, message_id, file = %name, deleter,
                "a message was deleted, but closing its file could not be saved"),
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
        let mut message = json!({
            "text": "/uploads/a.png?lk=1", "clientMessageId": "c-1", "fileUrl": "/uploads/a.png?lk=1&ls=ab",
            "files": [{"fileUrl": "/uploads/b.png?lk=0"}, {"file_url": "/uploads/c.png?ls=x"}, 7],
        });
        plain_message_addresses(&mut message);
        assert_eq!(message, json!({
            "text": "/uploads/a.png?lk=1", "clientMessageId": "c-1", "fileUrl": "/uploads/a.png",
            "files": [{"fileUrl": "/uploads/b.png"}, {"file_url": "/uploads/c.png"}, 7],
        }));
    }

    #[test]
    fn a_report_is_no_use_but_the_rest_of_its_file_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server_center.json");
        std::fs::write(&path, json!({"reports": [{"messageSnapshot": "/uploads/a.png"}]}).to_string()).unwrap();
        assert_eq!(settings_name(dir.path(), "a.png"), Ok(false));
        std::fs::write(&path, json!({"communityRules": {"text": "see /uploads/a.png"}}).to_string()).unwrap();
        assert_eq!(settings_name(dir.path(), "a.png"), Ok(true));
        std::fs::write(&path, "damaged /uploads/a.png").unwrap();
        assert!(settings_name(dir.path(), "a.png").is_err());
        assert_eq!(settings_name(dir.path(), "b.png"), Ok(false));
        assert!(settings_name(&dir.path().join("missing"), "a.png").is_err());
    }

    #[test]
    fn a_name_is_found_inside_a_collaborative_document() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let update = STANDARD.encode(b"\x01\x02 text /uploads/a.png \xff");
        assert!(json_names(&json!({"document": {"update": update}}), "a.png"));
        assert!(!json_names(&json!({"document": {"update": update}}), "b.png"));
    }

    #[tokio::test]
    async fn a_write_that_was_under_way_is_waited_for_and_a_later_one_is_noted() {
        let writes = std::sync::Arc::new(UploadWrites::default());
        let under_way = writes.begin("message_created", b"/uploads/a.png").await.expect("names an upload");
        let other = writes.clone();
        let close = tokio::spawn(async move {
            let watch = other.watch("a.png").await;
            assert!(!watch.used(), "noted before the watch: the look must find it");
            drop(other.begin("message_deleted", b"/uploads/a.png").await);
            drop(other.begin("message_created", b"/uploads/b.png").await);
            assert!(!watch.used());
            drop(other.begin("message_created", b"/uploads/a.png").await);
            assert!(watch.used());
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(!close.is_finished(), "the look waits for the write to be saved");
        drop(under_way);
        close.await.unwrap();
        assert!(writes.lock().is_empty());
        assert!(writes.begin("message_created", b"plain words").await.is_none());
    }
}
