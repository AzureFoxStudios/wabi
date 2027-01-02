//! The parts of a chat message between the app's field names and the stored
//! record: what is read from a send, and what a stored message looks like when
//! a room is loaded again after a restart.

use crate::{error::Result as AppResult, state::AppState};
use serde_json::{json, Value};
use std::collections::HashSet;
use wabidb::domain::Message;
use wabidb::engine::wabi_store::WabiStore;
use wabidb::projections::messages::{FileAttachmentRecord, MessageExtras};

const MAX_URL: usize = 4096;
const MAX_NAME: usize = 512;
/// A file system allows 255 characters, which can take three bytes each.
const MAX_FILE_NAME: usize = 1024;
/// Far above a hand-picked selection; the app itself sets no limit.
pub(crate) const MAX_FILES: usize = 500;
const MAX_ENTITIES: usize = 200;
const MAX_ENTITIES_JSON: usize = 64 * 1024;
const MAX_UNKNOWN_ENTITIES_JSON: usize = 16 * 1024;
const MAX_QUOTE_JSON: usize = 16 * 1024;
/// What the app says about a file beside its address, name and size (`FileAttachment` in wabi-core).
const ABOUT_A_FILE: [(&str, &[&str]); 2] = [
    ("attachmentEncryption", &["scheme", "iv", "mimeType", "originalSize", "epoch", "chunkSize", "noncePrefix", "fileId"]),
    ("attachmentStorage", &["scheme", "compressed", "codec", "originalSize", "storedSize", "atRestEncrypted"]),
];
/// The longest text of a message: what the app's own field takes. The same on every way in,
/// and only for new words: a longer one from before is still read and deleted.
pub(crate) const MAX_TEXT_CHARS: usize = 20_000;
/// An encrypted message carries its text, files and marked places in one piece, and longer than
/// they were. A text of 20,000 characters fits in any script, with hundreds of files.
const MAX_ENCRYPTED_BYTES: usize = 256 * 1024;
/// All parts of a send together. The rooms' latest messages are kept in memory as they came.
const MAX_SEND_BYTES: usize = 1024 * 1024;

/// Why nobody may write a message this long, or change one to it: a code, by which the app
/// finds its own words, and the reason in English.
pub fn text_refusal(text: &str) -> Option<(&'static str, &'static str)> {
    if crate::api::e2ee::is_ciphertext(text) {
        return (text.len() > MAX_ENCRYPTED_BYTES)
            .then_some(("encrypted_message_too_long", "This encrypted message is too long. Write less in one message, or attach fewer files"));
    }
    (text.chars().count() > MAX_TEXT_CHARS)
        .then_some(("message_too_long", "A message can have at most 20,000 characters. Send the rest in a second one, or as a file"))
}

/// `text_refusal` for a whole send of the app.
pub fn send_refusal(command: &Value) -> Option<(&'static str, &'static str)> {
    text_refusal(command.get("text").and_then(Value::as_str).unwrap_or("")).or_else(|| {
        (command.to_string().len() > MAX_SEND_BYTES).then_some(("send_too_large", "This message is too large. Send its files and links in several"))
    })
}

fn attachment(value: &Value) -> Option<FileAttachmentRecord> {
    let text = |camel: &str, snake: &str| value.get(camel).or_else(|| value.get(snake)).and_then(Value::as_str);
    let file_url = text("fileUrl", "file_url").filter(|url| !url.is_empty())?;
    Some(FileAttachmentRecord {
        file_url: file_url.to_string(),
        file_name: text("fileName", "file_name")?.to_string(),
        file_size: value.get("fileSize").or_else(|| value.get("file_size")).and_then(Value::as_u64).unwrap_or(0),
    })
}

/// The files of a send. The app sends one file as top-level fields and several
/// as `files`. An unreadable entry refuses the message: storing it without the
/// file would lose the link for good, unnoticed until the next restart.
pub fn attachments(command: &Value) -> Result<Vec<FileAttachmentRecord>, &'static str> {
    const INVALID: &str = "The attached files could not be read. The message was not sent.";
    let within_limits = |files: Vec<FileAttachmentRecord>| {
        if files.len() > MAX_FILES {
            return Err("One message can carry at most 500 files. The message was not sent.");
        }
        if files.iter().any(|file| file.file_name.len() > MAX_FILE_NAME || file.file_url.len() > MAX_URL) {
            return Err("The name or address of a file is too long. The message was not sent.");
        }
        Ok(files)
    };
    let files = match command.get("files") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(entries)) => {
            entries.iter().map(attachment).collect::<Option<Vec<_>>>().ok_or(INVALID)?
        }
        Some(_) => return Err(INVALID),
    };
    if !files.is_empty() {
        return within_limits(files);
    }
    let named = |key: &str| command.get(key).and_then(Value::as_str).is_some_and(|url| !url.is_empty());
    match attachment(command) {
        None if named("fileUrl") || named("file_url") => Err(INVALID),
        file => within_limits(file.into_iter().collect()),
    }
}

/// What a send has besides its words: its files and pictures, the message it answers, its marked
/// places, its kind and whether it's covered. That makes two messages with the same words different
/// ones. Each part says what it is. A plain one carries nothing, the same as over
/// `POST /api/messages`. A file that can't be read is refused later, so here it counts for nothing.
pub fn carried(command: &Value) -> Vec<String> {
    let said = ["gifUrl", "emojiUrl", "emojiName", "replyTo", "type"].into_iter()
        .filter_map(|key| Some((key, command.get(key)?.as_str()?)))
        .filter(|(key, value)| !value.is_empty() && (*key, *value) != ("type", "text"))
        .map(|(key, value)| format!("{key} {value}"));
    let marked = command.get("entities").and_then(Value::as_array).filter(|list| !list.is_empty());
    attachments(command).unwrap_or_default().into_iter()
        .map(|file| json!(["file", file.file_url, file.file_name, file.file_size]).to_string())
        .chain(said)
        .chain(marked.map(|list| format!("entities {}", json!(list))))
        .chain(covered(command.get("isSpoiler").and_then(Value::as_bool).unwrap_or(false)))
        .collect()
}

/// Of `carried`, for a message covered by its writer.
pub fn covered(is_spoiler: bool) -> Option<String> {
    is_spoiler.then(|| "isSpoiler".to_owned())
}

/// The reply, GIF, emoji and marked references of a send, bounded because they
/// are stored.
pub fn extras(command: &Value) -> Result<MessageExtras, &'static str> {
    let text = |key: &str, limit: usize| -> Result<Option<String>, &'static str> {
        match command.get(key).and_then(Value::as_str).filter(|value| !value.is_empty()) {
            Some(value) if value.len() > limit => Err("Part of the message is too long to store."),
            value => Ok(value.map(str::to_string)),
        }
    };
    let kind = command.get("type").and_then(Value::as_str).unwrap_or("text");
    let mut extras = MessageExtras { reply_to: text("replyTo", MAX_NAME)?, ..Default::default() };
    if kind == "gif" {
        extras.gif_url = text("gifUrl", MAX_URL)?;
    }
    if kind == "emoji" {
        extras.emoji_url = text("emojiUrl", MAX_URL)?;
        extras.emoji_name = text("emojiName", MAX_NAME)?;
    }
    if let Some(Value::Array(entities)) = command.get("entities").filter(|value| value.as_array().is_some_and(|list| !list.is_empty())) {
        // References the server does not know stay in the live message only.
        let known: Vec<wabi_core::MessageEntity> =
            entities.iter().filter_map(|entity| serde_json::from_value(entity.clone()).ok()).collect();
        if !known.is_empty() {
            let stored = serde_json::to_string(&known).map_err(|_| "The marked references could not be read.")?;
            if known.len() > MAX_ENTITIES || stored.len() > MAX_ENTITIES_JSON {
                return Err("The message marks too many places, pages or people.");
            }
            extras.entities_json = Some(stored);
        }
    }
    Ok(extras)
}

/// The files to show beside a message. None for an encrypted one: its stored
/// references are placeholders, and an app that took `encrypted.bin` for the
/// attachment would save scrambled bytes. The real list is in the envelope.
pub fn file_views(message: &Message) -> Vec<Value> {
    if crate::api::e2ee::is_ciphertext(&message.content) {
        return Vec::new();
    }
    message.files.iter().map(|file| file_view(&file.file_url, &file.file_name, file.file_size)).collect()
}

pub fn file_view(url: &str, name: &str, size: u64) -> Value {
    json!({ "fileUrl": url, "fileName": name, "fileSize": size })
}

/// Put these file views in the view of a message. The app draws one file from the
/// top-level fields, several as a group.
pub fn show_files(view: &mut Value, files: Vec<Value>) {
    if let [file] = files.as_slice() {
        for field in ["fileUrl", "fileName", "fileSize"] {
            view[field] = file[field].clone();
        }
    } else {
        view["files"] = json!(files);
    }
}

/// A send as the room sees it and as it stays in memory: only the fields the app knows, each as
/// long as it can be. `files` and `marked` are what `attachments` and `extras` read from it.
pub fn show_sent(view: &mut Value, command: &Value, files: &[FileAttachmentRecord], marked: Option<String>) {
    let text = |key: &str, limit: usize| command.get(key).and_then(Value::as_str).filter(|value| value.len() <= limit);
    view["type"] = json!(text("type", MAX_NAME).unwrap_or("text"));
    view["encrypted"] = json!(command.get("encrypted").and_then(Value::as_bool));
    for (key, limit) in [("iv", MAX_NAME), ("gifUrl", MAX_URL), ("emojiUrl", MAX_URL), ("emojiName", MAX_NAME)] {
        view[key] = json!(text(key, limit));
    }
    // An id, or the quoted message in a few words.
    view["replyTo"] = json!(command.get("replyTo").filter(|quote| quote.to_string().len() <= MAX_QUOTE_JSON));
    let shown = |file: &FileAttachmentRecord, sent: &Value| {
        let mut shown = file_view(&file.file_url, &file.file_name, file.file_size);
        for (key, known) in ABOUT_A_FILE {
            if let Some(about) = sent.get(key).and_then(Value::as_object) {
                shown[key] = known.iter().filter_map(|field| Some((field.to_string(), about.get(*field)?)))
                    .filter(|(_, value)| value.is_boolean() || value.is_number() || value.as_str().is_some_and(|value| value.len() <= MAX_NAME))
                    .map(|(field, value)| (field, value.clone()))
                    .collect::<serde_json::Map<_, _>>().into();
            }
        }
        shown
    };
    match command.get("files").and_then(Value::as_array).filter(|sent| !sent.is_empty()) {
        Some(sent) => view["files"] = files.iter().zip(sent).map(|(file, sent)| shown(file, sent)).collect(),
        None => if let (Some(file), Some(view)) = (files.first(), view.as_object_mut()) {
            view.extend(shown(file, command).as_object().cloned().unwrap_or_default());
        },
    }
    // A reference this server does not know yet is shown to who is there, unless there is a lot of it.
    let few = |marks: &&Value| marks.as_array().is_some_and(|marks| marks.len() <= MAX_ENTITIES) && marks.to_string().len() <= MAX_UNKNOWN_ENTITIES_JSON;
    view["entities"] = match command.get("entities").filter(few) {
        Some(marks) => marks.clone(),
        None => marked.and_then(|marks| serde_json::from_str(&marks).ok()).unwrap_or(Value::Null),
    };
}

/// The type the app draws. The envelope of an encrypted message always reads
/// as text: what is inside is known only to the devices in the room.
pub fn message_type(message: &Message) -> &str {
    if crate::api::e2ee::is_ciphertext(&message.content) { "text" } else { &message.message_type }
}

/// A stored message in the shape a live one has, so a room looks the same when
/// it is loaded from storage as when it was sent.
pub fn stored_message_view(message: &Message, username: &str) -> Value {
    let encrypted = crate::api::e2ee::is_ciphertext(&message.content);
    let mut view = json!({
        "id": message.message_id, "userId": format!("user-{}", message.author_user_id), "user": username,
        "timestamp": message.created_at_micros / 1000, "text": message.content, "type": message_type(message),
        "authorDeviceId": message.author_device_id, "editedAt": message.edited_at_micros.map(|micros| micros / 1000),
        "isEdited": message.edited_at_micros.is_some(),
        "commitSeq": message.commit_seq, "isDeleted": message.is_deleted, "isSpoiler": message.is_spoiler,
        "isPinned": message.extras.is_pinned, "encrypted": encrypted,
    });
    let extras = &message.extras;
    for (key, value) in [
        ("replyTo", &extras.reply_to), ("gifUrl", &extras.gif_url),
        ("emojiUrl", &extras.emoji_url), ("emojiName", &extras.emoji_name),
    ] {
        if let Some(value) = value { view[key] = json!(value); }
    }
    if let Some(entities) = extras.entities_json.as_deref().and_then(|stored| serde_json::from_str::<Value>(stored).ok()) {
        view["entities"] = entities;
    }
    show_files(&mut view, file_views(message));
    view
}

// ── A DM for someone who deleted it once and opened it again ───────────────

/// The quoted ids of `quoted` that must not reach a person who sees this DM
/// only from `cutoff` on: older messages, and ones the server does not know.
/// Without a cutoff nothing is hidden and nothing is looked up.
pub async fn hidden_quotes(
    state: &AppState,
    cutoff: Option<i64>,
    channel_id: &str,
    quoted: impl Iterator<Item = &str>,
) -> AppResult<HashSet<String>> {
    let Some(cutoff) = cutoff else { return Ok(HashSet::new()) };
    let mut hidden = HashSet::new();
    for id in quoted.collect::<HashSet<_>>() {
        let written = message_time(state, channel_id, id).await?;
        if written.is_none_or(|written| written < cutoff) {
            hidden.insert(id.to_owned());
        }
    }
    Ok(hidden)
}

/// When a message of this room was written, in microseconds. `None`: there is
/// no such message here.
pub async fn message_time(state: &AppState, channel_id: &str, message_id: &str) -> AppResult<Option<i64>> {
    if let Some(stored) = state.wdb.get_message_typed(message_id).await? {
        return Ok((stored.channel_id == channel_id).then_some(stored.created_at_micros));
    }
    let sessions = state.session_messages.read().await;
    Ok(sessions.get(channel_id)
        .and_then(|messages| messages.iter().find(|view| view["id"] == message_id))
        .map(view_time))
}

/// The time in a view the app is sent. It has no finer unit than
/// milliseconds; one without a time counts as old.
fn view_time(view: &Value) -> i64 {
    view["timestamp"].as_i64().unwrap_or(0).saturating_mul(1000)
}

/// Views from memory (a live room), as this person may see them.
pub async fn views_since(
    state: &AppState, cutoff: Option<i64>, channel_id: &str, mut views: Vec<Value>,
) -> AppResult<Vec<Value>> {
    if let Some(cutoff) = cutoff {
        views.retain(|view| view_time(view) >= cutoff);
    }
    hide_quotes(state, cutoff, channel_id, &mut views).await?;
    Ok(views)
}

/// Take the quote off each view that quotes a hidden message.
pub async fn hide_quotes(
    state: &AppState, cutoff: Option<i64>, channel_id: &str, views: &mut [Value],
) -> AppResult<()> {
    if cutoff.is_none() {
        return Ok(());
    }
    let hidden = hidden_quotes(state, cutoff, channel_id, views.iter().filter_map(|view| view["replyTo"].as_str())).await?;
    for view in views {
        // The app sends the id of the message. Any other shape could carry its text.
        let shown = view["replyTo"].is_null() || view["replyTo"].as_str().is_some_and(|id| !hidden.contains(id));
        if !shown {
            view["replyTo"] = Value::Null;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_send_carries_its_files_its_picture_and_what_it_answers() {
        assert!(carried(&json!({"text": "hi", "type": "text", "replyTo": "", "gifUrl": null, "isSpoiler": false, "entities": []})).is_empty());
        let sends = [
            json!({"files": [{"fileUrl": "/uploads/a.png", "fileName": "a"}]}),
            json!({"files": [{"fileUrl": "/uploads/a.png", "fileName": "b"}]}),
            json!({"files": [{"fileUrl": "/uploads/a.png", "fileName": "a", "fileSize": 5}]}),
            json!({"gifUrl": "/uploads/a.png"}), json!({"emojiUrl": "/uploads/a.png"}), json!({"emojiUrl": "/uploads/a.png", "emojiName": "a"}),
            json!({"replyTo": "msg_1"}), json!({"replyTo": "msg_2"}), json!({"type": "gif"}), json!({"isSpoiler": true}),
            json!({"entities": [{"kind": "place"}]}), json!({"entities": [{"kind": "wiki"}]}),
        ];
        let all: HashSet<_> = sends.iter().map(carried).collect();
        assert_eq!(all.len(), sends.len());
        assert!(sends.iter().all(|send| carried(send) == carried(&send.clone())));
    }

    #[test]
    fn files_are_read_by_the_names_the_app_sends() {
        let several = attachments(&json!({"files": [
            {"fileUrl": "/uploads/a.png", "fileName": "a.png", "fileSize": 5, "mimeType": "image/png"},
            {"fileUrl": "/uploads/b.txt", "fileName": "b.txt"},
        ]})).unwrap();
        assert_eq!(several.len(), 2);
        assert_eq!((several[0].file_url.as_str(), several[0].file_size), ("/uploads/a.png", 5));
        let one = attachments(&json!({"fileUrl": "/uploads/a.png", "fileName": "a.png", "fileSize": 5})).unwrap();
        assert_eq!(one, several[..1]);
        assert!(attachments(&json!({"text": "hi", "files": null})).unwrap().is_empty());
    }

    #[test]
    fn a_file_that_cannot_be_read_refuses_the_message() {
        for files in [json!([{"fileName": "a.png"}]), json!([{"fileUrl": "/uploads/a.png"}]), json!("a.png"), json!([7])] {
            assert!(attachments(&json!({"files": files})).is_err(), "{files}");
        }
        assert!(attachments(&json!({"type": "file", "fileUrl": "/uploads/a.png"})).is_err(), "one file without a name");
    }

    /// The longest text and hundreds of files, encrypted as the app does it.
    #[test]
    fn an_encrypted_message_says_as_much_as_a_readable_one() {
        use base64::Engine;
        let sealed = |letters: usize, files: usize| {
            let file = json!({"fileUrl": format!("/uploads/{}.bin", "0".repeat(36)), "fileName": "holiday picture 0001.jpg", "fileSize": 12_345_678,
                "attachmentEncryption": {"scheme": "dm-e2ee-v1", "iv": "0123456789abcdef", "mimeType": "image/jpeg"}});
            let inside = json!({"v": 1, "text": "ก".repeat(letters), "type": "text", "options": {"files": vec![file; files]}}).to_string();
            let ciphertext = base64::engine::general_purpose::STANDARD.encode(inside);
            format!("wabi-e2ee-v1:{}", json!({"v": 1, "room": "dm-user-1-user-2", "iv": "0123456789abcdef", "ciphertext": ciphertext, "signature": "0".repeat(88)}))
        };
        let (readable, encrypted) = ("ก".repeat(MAX_TEXT_CHARS), sealed(MAX_TEXT_CHARS, 500));
        assert_eq!((text_refusal(&readable), text_refusal(&encrypted)), (None, None), "{} bytes", encrypted.len());
        assert!(text_refusal(&format!("{readable}a")).unwrap().1.contains("20,000"));
        assert!(text_refusal(&sealed(MAX_TEXT_CHARS * 4, 0)).unwrap().1.contains("encrypted"));
    }

    /// What else is in a send stays in memory with it.
    #[test]
    fn the_other_parts_of_a_send_are_bounded_too() {
        let files = vec![json!({"fileUrl": "/uploads/a.png", "fileName": "ก".repeat(255), "fileSize": 5}); MAX_FILES];
        assert_eq!(send_refusal(&json!({"channelId": "ch_1", "text": "all of them", "files": files})), None);
        for part in ["iv", "type", "emojiName", "clientMessageId", "anything"] {
            assert!(send_refusal(&json!({"channelId": "ch_1", "text": "hi", part: "a".repeat(MAX_SEND_BYTES)})).is_some(), "{part}");
        }
    }

    #[test]
    fn files_are_bounded_in_number_and_length() {
        let file = |name: &str, url: &str| json!({"fileUrl": url, "fileName": name});
        let many = |count: usize| json!({"files": vec![file("a.png", "/uploads/a.png"); count]});
        assert_eq!(attachments(&many(MAX_FILES)).unwrap().len(), MAX_FILES);
        assert!(attachments(&many(MAX_FILES + 1)).unwrap_err().contains(&MAX_FILES.to_string()));
        // The longest name a file system allows, in a script of three bytes a letter.
        let longest = "ก".repeat(255);
        assert!(attachments(&json!({"files": [file(&longest, "/uploads/a")]})).is_ok());
        for too_long in [file(&"n".repeat(MAX_FILE_NAME + 1), "/uploads/a"), file("a", &"u".repeat(MAX_URL + 1))] {
            assert!(attachments(&too_long).is_err(), "one file");
            assert!(attachments(&json!({"files": [too_long]})).is_err(), "several files");
        }
    }

    #[test]
    fn extras_are_bounded_and_belong_to_their_type() {
        assert!(extras(&json!({"text": "plain", "entities": []})).unwrap().is_empty());
        let stray = extras(&json!({"type": "text", "gifUrl": "https://media.example.com/a.gif"})).unwrap();
        assert!(stray.is_empty(), "a text message never turns into a GIF");
        assert!(extras(&json!({"type": "gif", "gifUrl": "x".repeat(MAX_URL + 1)})).is_err());
        assert!(extras(&json!({"replyTo": "x".repeat(MAX_NAME + 1)})).is_err());
        let place = json!({"kind": "place", "start": 0, "end": 4, "targetId": "pond", "label": "pond"});
        assert!(extras(&json!({"entities": vec![place.clone(); MAX_ENTITIES + 1]})).is_err());
        let kept = extras(&json!({"entities": [place, {"kind": "unknown"}]})).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&kept.entities_json.unwrap()).unwrap().as_array().unwrap().len(), 1);
    }
}
