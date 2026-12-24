use crate::engine::locks::ProjectionState;
use crate::error::Result;
use crate::format::versioned::{self, RecordFormat};
use crate::projections::codec::RecordCodec;
use crate::projections::handler::{DurableEvent, Projection};
use crate::projections::query::{apply_limit, MessagesFilter, QueryableProjection};
use crate::projections::read_model::{self, Table};
use serde::{Deserialize, Serialize};

pub use crate::domain::MessageExtras;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileAttachmentRecord {
    pub file_url: String,
    pub file_name: String,
    pub file_size: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MessageRecord {
    pub message_id: String,
    pub channel_id: String,
    pub author_user_id: u64,
    pub author_device_id: String,
    pub created_at_micros: i64,
    pub encrypted_body_ref: String,
    pub idempotency_key: Option<String>,
    pub edit_history: Vec<(i64, String)>,
    pub edited_at_micros: Option<i64>,
    pub is_deleted: bool,
    /// When true the message is hidden behind a spoiler veil by default.
    /// Added after the initial schema; missing on older on-disk records,
    /// which decode via `MessageRecordV0` and default to `false`.
    pub is_spoiler: bool,
    /// File attachments uploaded with the message. Empty on older records
    /// (defaults to `vec![]` during decode).
    #[serde(default)]
    pub files: Vec<FileAttachmentRecord>,
    /// Pin, reply, GIF, emoji and marked references; version 2 of the layout.
    #[serde(default)]
    pub extras: MessageExtras,
}

/// Version 1 of the layout, and the last one written without a header. Never
/// change it. Borrows when encoding, owns when decoding.
#[derive(Serialize)]
struct MessageRecordV1Ref<'a> {
    message_id: &'a str,
    channel_id: &'a str,
    author_user_id: u64,
    author_device_id: &'a str,
    created_at_micros: i64,
    encrypted_body_ref: &'a str,
    idempotency_key: &'a Option<String>,
    edit_history: &'a [(i64, String)],
    edited_at_micros: Option<i64>,
    is_deleted: bool,
    is_spoiler: bool,
    files: &'a [FileAttachmentRecord],
}

#[derive(Deserialize)]
struct MessageRecordV1 {
    message_id: String,
    channel_id: String,
    author_user_id: u64,
    author_device_id: String,
    created_at_micros: i64,
    encrypted_body_ref: String,
    idempotency_key: Option<String>,
    edit_history: Vec<(i64, String)>,
    edited_at_micros: Option<i64>,
    is_deleted: bool,
    is_spoiler: bool,
    files: Vec<FileAttachmentRecord>,
}

impl From<MessageRecordV1> for MessageRecord {
    fn from(v1: MessageRecordV1) -> Self {
        Self {
            message_id: v1.message_id,
            channel_id: v1.channel_id,
            author_user_id: v1.author_user_id,
            author_device_id: v1.author_device_id,
            created_at_micros: v1.created_at_micros,
            encrypted_body_ref: v1.encrypted_body_ref,
            idempotency_key: v1.idempotency_key,
            edit_history: v1.edit_history,
            edited_at_micros: v1.edited_at_micros,
            is_deleted: v1.is_deleted,
            is_spoiler: v1.is_spoiler,
            files: v1.files,
            extras: MessageExtras::default(),
        }
    }
}

/// Pre-`is_spoiler` schema, used as a fallback so messages written before
/// the field existed still decode (defaulting `is_spoiler` to `false`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct MessageRecordV0 {
    pub message_id: String,
    pub channel_id: String,
    pub author_user_id: u64,
    pub author_device_id: String,
    pub created_at_micros: i64,
    pub encrypted_body_ref: String,
    pub idempotency_key: Option<String>,
    pub edit_history: Vec<(i64, String)>,
    pub edited_at_micros: Option<i64>,
    pub is_deleted: bool,
}

impl RecordCodec for MessageRecord {
    fn codec_name() -> &'static str {
        "messages"
    }

    fn encode(&self) -> Vec<u8> {
        encode_record(self)
    }

    fn decode(buf: &[u8]) -> Result<Self> {
        decode_record(buf)
    }
}

impl From<MessageRecord> for crate::domain::Message {
    fn from(r: MessageRecord) -> Self {
        Self {
            message_id: r.message_id,
            channel_id: r.channel_id,
            author_user_id: r.author_user_id,
            author_username: None,
            author_display_name: None,
            author_device_id: r.author_device_id,
            content: r.encrypted_body_ref,
            message_type: r.extras.message_type(!r.files.is_empty()).to_string(),
            created_at_micros: r.created_at_micros,
            edited_at_micros: r.edited_at_micros,
            commit_seq: 0,
            is_deleted: r.is_deleted,
            is_spoiler: r.is_spoiler,
            files: r
                .files
                .into_iter()
                .map(|f| crate::domain::FileAttachmentRecord {
                    file_url: f.file_url,
                    file_name: f.file_name,
                    file_size: f.file_size,
                })
                .collect(),
            extras: r.extras,
        }
    }
}

impl From<crate::domain::Message> for MessageRecord {
    fn from(m: crate::domain::Message) -> Self {
        Self {
            message_id: m.message_id,
            channel_id: m.channel_id,
            author_user_id: m.author_user_id,
            author_device_id: m.author_device_id,
            created_at_micros: m.created_at_micros,
            encrypted_body_ref: m.content,
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: m.edited_at_micros,
            is_deleted: m.is_deleted,
            is_spoiler: m.is_spoiler,
            files: m
                .files
                .into_iter()
                .map(|f| FileAttachmentRecord {
                    file_url: f.file_url,
                    file_name: f.file_name,
                    file_size: f.file_size,
                })
                .collect(),
            extras: m.extras,
        }
    }
}

/// Versioned durable layout of [`MessageRecord`]; see `format::versioned`.
const FORMAT: RecordFormat = RecordFormat::new(*b"MESG", "messages projection");

/// Version 2 is written only for a message that has something in `extras`.
/// Every other message keeps the version-1 bytes it always had, so a replay of
/// an older log still produces the rows an older build saved.
pub fn encode_record(r: &MessageRecord) -> Vec<u8> {
    if !r.extras.is_empty() {
        return versioned::encode(&FORMAT, 2, r);
    }
    versioned::encode_v1(
        &FORMAT,
        &MessageRecordV1Ref {
            message_id: &r.message_id,
            channel_id: &r.channel_id,
            author_user_id: r.author_user_id,
            author_device_id: &r.author_device_id,
            created_at_micros: r.created_at_micros,
            encrypted_body_ref: &r.encrypted_body_ref,
            idempotency_key: &r.idempotency_key,
            edit_history: &r.edit_history,
            edited_at_micros: r.edited_at_micros,
            is_deleted: r.is_deleted,
            is_spoiler: r.is_spoiler,
            files: &r.files,
        },
    )
}

pub fn decode_record(buf: &[u8]) -> Result<MessageRecord> {
    decode_record_lenient(buf)
}

/// Decode a `MessageRecord`. Versioned bytes decode by their version byte;
/// unversioned bytes (written before Task 3.1) use the old fallback below.
pub fn decode_record_lenient(buf: &[u8]) -> Result<MessageRecord> {
    versioned::decode(
        &FORMAT,
        buf,
        |version, body| match version {
            1 => Some(versioned::payload::<MessageRecordV1>(&FORMAT, body).map(MessageRecord::from)),
            2 => Some(versioned::payload(&FORMAT, body)),
            _ => None,
        },
        decode_unversioned,
    )
}

/// Unversioned bytes: the version-1 layout, falling back to the pre-`is_spoiler`
/// schema so records written before the field existed still load (with
/// `is_spoiler` defaulting to `false`).
fn decode_unversioned(buf: &[u8]) -> Result<MessageRecord> {
    match postcard::from_bytes::<MessageRecordV1>(buf) {
        Ok(r) => Ok(r.into()),
        Err(_) => {
            let v0 = postcard::from_bytes::<MessageRecordV0>(buf).map_err(|e| {
                crate::error::WabiError::Corrupt {
                    location: "messages projection".into(),
                    detail: format!("postcard decode failed: {e}"),
                }
            })?;
            Ok(MessageRecord {
                message_id: v0.message_id,
                channel_id: v0.channel_id,
                author_user_id: v0.author_user_id,
                author_device_id: v0.author_device_id,
                created_at_micros: v0.created_at_micros,
                encrypted_body_ref: v0.encrypted_body_ref,
                idempotency_key: v0.idempotency_key,
                edit_history: v0.edit_history,
                edited_at_micros: v0.edited_at_micros,
                is_deleted: v0.is_deleted,
                is_spoiler: false,
                files: vec![],
                extras: Default::default(),
            })
        }
    }
}

/// A message key as text, for error messages: `channel <id>, message <id>`.
pub(crate) fn describe_key(key: &[u8]) -> String {
    fn take(bytes: &[u8]) -> Option<(&str, &[u8])> {
        let length = usize::try_from(u64::from_le_bytes(bytes.get(..8)?.try_into().ok()?)).ok()?;
        let end = 8usize.checked_add(length)?;
        Some((std::str::from_utf8(bytes.get(8..end)?).ok()?, bytes.get(end..)?))
    }
    take(key)
        .and_then(|(channel, rest)| take(rest).map(|(message, _)| (channel, message)))
        .map_or_else(
            || format!("key {}", hex::encode(key)),
            |(channel, message)| format!("channel {channel}, message {message}"),
        )
}

pub fn encode_key(channel_id: &str, message_id: &str) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(channel_id.as_bytes());
    buf.extend_from_slice(&(message_id.len() as u64).to_le_bytes());
    buf.extend_from_slice(message_id.as_bytes());
    buf
}

/// Extract the commit sequence from a message id, if it encodes one.
///
/// Two id generations exist on disk:
/// - `msg_{:x}` (legacy seq-hex, mixed width) — parseable
/// - `msg_<uuid-simple>` (current) — NOT parseable; returns None
///
/// Used only by the bounded tail query to decide whether index order can be
/// trusted for early exit (see `list_messages_tail`).
fn parse_seq_from_message_id(message_id: &str) -> Option<u64> {
    message_id
        .strip_prefix("msg_")
        .and_then(|h| u64::from_str_radix(h, 16).ok())
}

/// True when a message id belongs to the current UUID generation
/// (`uuid::Uuid::simple()` = exactly 32 hex chars). Legacy seq-hex ids are at
/// most 16 chars (`msg_{:x}` of a u64), so length is an unambiguous
/// discriminator. UUID ids carry no ordering among themselves — the caller
/// re-sorts by timestamp, so bounded walks must not early-exit while any
/// remain.
fn is_uuid_generation_id(message_id: &str) -> bool {
    match message_id.strip_prefix("msg_") {
        Some(rest) => rest.len() >= 32,
        None => false,
    }
}

pub struct MessagesProjection;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMessagesCleared {
    pub channel_id: String,
    pub cleared_at_micros: i64,
}

/// A stable history boundary within one channel. Message IDs are UUIDs, so
/// the timestamp and ID together provide a total order for cursor pages.
pub enum MessagePageCursor<'a> {
    Latest,
    Before(&'a str),
    After(&'a str),
}

pub struct MessagePage {
    pub messages: Vec<MessageRecord>,
    pub has_more: bool,
}

struct PageCollector {
    cursor: Option<(i64, String)>,
    after: bool,
    target: usize,
    timestamp: Option<i64>,
    bucket: std::collections::BTreeMap<String, MessageRecord>,
    messages: Vec<MessageRecord>,
}

impl PageCollector {
    fn flush(&mut self) {
        let mut bucket: Vec<_> = std::mem::take(&mut self.bucket)
            .into_values()
            .filter(|record| !record.is_deleted)
            .filter(|record| match &self.cursor {
                Some((time, id)) if self.after =>
                    (record.created_at_micros, record.message_id.as_str()) > (*time, id.as_str()),
                Some((time, id)) =>
                    (record.created_at_micros, record.message_id.as_str()) < (*time, id.as_str()),
                None => true,
            })
            .collect();
        // BTreeMap yields ascending IDs. Newest-first pages reverse each
        // timestamp bucket before the final page is turned chronological.
        if !self.after {
            bucket.reverse();
        }
        self.messages.extend(bucket);
    }

    fn visit(&mut self, value: &[u8]) -> Result<bool> {
        let record = decode_record(value)?;
        if self.timestamp.is_some_and(|time| time != record.created_at_micros) {
            self.flush();
            if self.messages.len() >= self.target {
                return Ok(false);
            }
        }
        self.timestamp = Some(record.created_at_micros);
        // The time index contains every edit/delete version. Reverse scans
        // see the latest first; forward scans replace old versions until the
        // whole timestamp bucket has been visited.
        if self.after {
            self.bucket.insert(record.message_id.clone(), record);
        } else {
            self.bucket.entry(record.message_id.clone()).or_insert(record);
        }
        Ok(true)
    }

    fn finish(mut self, limit: usize) -> MessagePage {
        self.flush();
        let has_more = self.messages.len() > limit;
        self.messages.truncate(limit);
        if !self.after {
            self.messages.reverse();
        }
        MessagePage { messages: self.messages, has_more }
    }
}

pub(crate) fn prefix_successor(prefix: &[u8]) -> Vec<u8> {
    let mut next = prefix.to_vec();
    for index in (0..next.len()).rev() {
        if next[index] < u8::MAX {
            next[index] += 1;
            next.truncate(index + 1);
            return next;
        }
    }
    // Channel prefixes begin with an encoded length and cannot consist only
    // of 0xff bytes in a valid record.
    unreachable!("channel prefix has no successor")
}

/// Key prefix shared by every row of one channel, in both tables.
fn channel_prefix(channel_id: &str) -> Vec<u8> {
    let mut prefix = (channel_id.len() as u64).to_le_bytes().to_vec();
    prefix.extend_from_slice(channel_id.as_bytes());
    prefix
}

/// Key of a `message_versions` row: one per message event, in a channel's
/// time order. Messages sharing a timestamp stay in commit order, and a later
/// event of one message sorts after its earlier ones.
fn version_key(channel_id: &str, created_at_micros: i64, commit_seq: u64, message_id: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(8 + channel_id.len() + 8 + 8 + 8 + message_id.len());
    key.extend_from_slice(&(channel_id.len() as u64).to_le_bytes());
    key.extend_from_slice(channel_id.as_bytes());
    key.extend_from_slice(&created_at_micros.to_be_bytes()); // BE: sortable
    key.extend_from_slice(&commit_seq.to_be_bytes());
    key.extend_from_slice(&(message_id.len() as u64).to_le_bytes());
    key.extend_from_slice(message_id.as_bytes());
    key
}

/// Store one event's version of a message: it becomes the latest row, and a
/// version row is added. Both rows hold the same bytes and take their id from
/// `record`, so the tables cannot disagree about a message's id.
fn store_version(state: &ProjectionState, record: &MessageRecord, commit_seq: u64) -> Result<()> {
    let value = encode_record(record);
    let key = encode_key(&record.channel_id, &record.message_id);
    let version = version_key(
        &record.channel_id,
        record.created_at_micros,
        commit_seq,
        &record.message_id,
    );
    state.read_model().write(|conn| {
        read_model::put_message(
            conn,
            &key,
            &record.channel_id,
            &record.message_id,
            record.author_user_id,
            &value,
        )?;
        read_model::put_version(conn, &version, &record.channel_id, &record.message_id, &value)
    })
}

impl Projection for MessagesProjection {
    fn event_type(&self) -> &str {
        "message_created"
    }

    fn event_types(&self) -> Vec<&str> {
        vec![
            "message_created",
            "message_edited",
            "message_deleted",
            "channel_messages_cleared",
        ]
    }

    fn stores_in_read_model(&self) -> bool {
        true
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        // Startup replay begins at the snapshot of the in-memory projections.
        // The read model may already hold later commits; its own
        // `applied_commit_seq` says which.
        if event.commit_seq <= state.read_model().replay_floor() {
            return Ok(());
        }
        match event.event_type.as_str() {
            "message_created" => self.apply_created(event, state),
            "message_edited" => self.apply_edited(event, state),
            "message_deleted" => self.apply_deleted(event, state),
            "channel_messages_cleared" => self.apply_channel_cleared(event, state),
            _ => Ok(()),
        }
    }
}

impl MessagesProjection {
    /// Look up a single message by its channel and message ID.
    pub fn get_message(
        state: &ProjectionState,
        channel_id: &str,
        message_id: &str,
    ) -> Result<Option<MessageRecord>> {
        let key = encode_key(channel_id, message_id);
        state
            .read_model()
            .read(|conn| read_model::get(conn, Table::Messages, &key))?
            .map(|bytes| decode_record(&bytes))
            .transpose()
    }

    /// List messages in a channel. When `include_deleted` is false (the
    /// common case), soft-deleted records are filtered out.
    pub fn list_messages(
        state: &ProjectionState,
        channel_id: &str,
        include_deleted: bool,
    ) -> Result<Vec<MessageRecord>> {
        let prefix = channel_prefix(channel_id);
        let upper = prefix_successor(&prefix);
        let mut results = Vec::new();
        state.read_model().read(|conn| {
            read_model::scan(conn, Table::Messages, &prefix, Some(&upper), false, |_key, value| {
                if let Ok(record) = decode_record(value) {
                    if include_deleted || !record.is_deleted {
                        results.push(record);
                    }
                }
                Ok(true)
            })
        })?;
        Ok(results)
    }

    /// Bounded tail query (t_ee2420fe): fetch the most recent `limit`
    /// messages of a channel by walking the time-ordered version rows
    /// backwards, visiting O(limit) records instead of decode-all + sort +
    /// truncate.
    ///
    /// Edit and delete events add version rows (later commit sequence in the
    /// key) rather than overwriting, so walking backwards the first row seen
    /// per message id is its latest state; older versions are skipped.
    pub fn list_messages_tail(
        state: &ProjectionState,
        channel_id: &str,
        limit: usize,
        include_deleted: bool,
    ) -> Result<Vec<MessageRecord>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let prefix = channel_prefix(channel_id);
        let upper = prefix_successor(&prefix);

        let mut results_rev: Vec<MessageRecord> = Vec::new();
        let mut seen_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
        state.read_model().read(|conn| {
            read_model::scan(conn, Table::MessageVersions, &prefix, Some(&upper), true, |_key, value| {
                if results_rev.len() >= limit {
                    return Ok(false); // window full — early exit
                }
                let record = match decode_record(value) {
                    Ok(r) => r,
                    Err(_) => return Ok(true),
                };
                if !seen_ids.insert(record.message_id.clone()) {
                    return Ok(true); // older version of an already-resolved message
                }
                if !include_deleted && record.is_deleted {
                    return Ok(true);
                }
                results_rev.push(record);
                Ok(true)
            })
        })?;
        results_rev.reverse();
        results_rev.truncate(limit);
        Ok(results_rev)
    }

    /// Read a bounded chronological page from the time-ordered version rows.
    /// The cursor is looked up through the channel-scoped primary key, so a
    /// message from another room cannot reveal or steer this room's history.
    /// `has_more` describes the requested direction: older for Latest/Before,
    /// newer for After.
    pub fn list_messages_page(
        state: &ProjectionState,
        channel_id: &str,
        cursor: MessagePageCursor<'_>,
        limit: usize,
    ) -> Result<MessagePage> {
        if limit == 0 {
            return Ok(MessagePage { messages: Vec::new(), has_more: false });
        }
        let after = matches!(&cursor, MessagePageCursor::After(_));
        let boundary = match cursor {
            MessagePageCursor::Latest => None,
            MessagePageCursor::Before(id) | MessagePageCursor::After(id) => {
                let record = Self::get_message(state, channel_id, id)?.ok_or_else(||
                    crate::error::WabiError::Validation {
                        command: "load_history".into(),
                        reason: "Cursor message was not found in this channel".into(),
                    })?;
                Some((record.created_at_micros, record.message_id))
            }
        };
        let prefix = channel_prefix(channel_id);
        let mut lower = prefix.clone();
        let mut upper = prefix_successor(&prefix);
        if let Some((time, _)) = &boundary {
            if after {
                lower.extend_from_slice(&time.to_be_bytes());
            } else {
                // Include the complete boundary timestamp bucket; the ID
                // comparison inside PageCollector excludes the cursor itself.
                let mut timestamp_prefix = prefix.clone();
                timestamp_prefix.extend_from_slice(&time.to_be_bytes());
                upper = prefix_successor(&timestamp_prefix);
            }
        }
        let mut page = PageCollector {
            cursor: boundary,
            after,
            target: limit.saturating_add(1),
            timestamp: None,
            bucket: std::collections::BTreeMap::new(),
            messages: Vec::new(),
        };
        state.read_model().read(|conn| {
            read_model::scan(conn, Table::MessageVersions, &lower, Some(&upper), !after, |_key, value| {
                page.visit(value)
            })
        })?;
        Ok(page.finish(limit))
    }

    /// The ids of a channel's pinned messages that are not deleted. Reads every
    /// message of the channel: no index holds pins.
    pub fn pinned_message_ids(state: &ProjectionState, channel_id: &str) -> Result<Vec<String>> {
        let prefix = channel_prefix(channel_id);
        let upper = prefix_successor(&prefix);
        let mut ids = Vec::new();
        state.read_model().read(|conn| {
            read_model::scan(conn, Table::Messages, &prefix, Some(&upper), false, |_key, value| {
                if let Ok(record) = decode_record(value) {
                    if record.extras.is_pinned && !record.is_deleted {
                        ids.push(record.message_id);
                    }
                }
                Ok(true)
            })
        })?;
        Ok(ids)
    }

    /// Select expired records before applying a batch limit. A busy channel's
    /// recent tail must not hide older records from the retention sweep.
    /// Uses the nonnegative Unix-microsecond time order; no wire change.
    pub fn list_messages_expired(
        state: &ProjectionState,
        channel_id: &str,
        cutoff_micros: i64,
        limit: usize,
    ) -> Result<Vec<MessageRecord>> {
        Self::list_messages_in_time_range(state, channel_id, 0, cutoff_micros, limit)
    }

    /// Select a policy epoch's own creation interval before applying a batch
    /// limit. Older forever-retained messages cannot crowd out newer expired
    /// rows when a channel switches to a short future-only timer.
    pub fn list_messages_in_time_range(
        state: &ProjectionState,
        channel_id: &str,
        from_micros: i64,
        through_micros: i64,
        limit: usize,
    ) -> Result<Vec<MessageRecord>> {
        let from_micros = from_micros.max(0);
        if limit == 0 || through_micros < from_micros { return Ok(Vec::new()); }
        let prefix = channel_prefix(channel_id);
        let mut lower = prefix.clone();
        lower.extend_from_slice(&(from_micros as u64).to_be_bytes());
        let mut upper = prefix.clone();
        // All supported timestamps are nonnegative. u64 also represents the
        // exclusive successor of i64::MAX without overflowing.
        upper.extend_from_slice(&(through_micros as u64 + 1).to_be_bytes());
        let mut seen = std::collections::HashSet::new();
        let mut records = Vec::with_capacity(limit.min(1000));
        state.read_model().read(|conn| {
            read_model::scan(conn, Table::MessageVersions, &lower, Some(&upper), true, |_key, value| {
                let record = decode_record(value)?;
                // Edits and deletes add versions at the same original
                // timestamp. Resolve the latest version before applying the limit.
                if !seen.insert(record.message_id.clone()) || record.is_deleted { return Ok(true); }
                if record.created_at_micros >= from_micros && record.created_at_micros <= through_micros {
                    records.push(record);
                    if records.len() == limit { return Ok(false); }
                }
                Ok(true)
            })
        })?;
        Ok(records)
    }

    /// For each uploaded file in `names`: whether a message other than
    /// `except_message_id`, in any room, still names it: as a file, or in its
    /// text, picture or marked references. Only the latest version of a message counts and only
    /// while it is not deleted. A row that names the file and cannot be read is
    /// an error, which the caller must take as "in use".
    ///
    /// Text of an encrypted room is unreadable here. The files of an encrypted
    /// message are named outside its envelope, so those are seen.
    pub fn live_messages_naming_uploads(
        state: &ProjectionState,
        names: &crate::projections::upload_uses::Names,
        except_message_id: &str,
    ) -> Result<Vec<bool>> {
        Self::live_messages_naming_uploads_outside(state, names, except_message_id, &[])
    }

    /// The same, and a message in one of `except_rooms` does not count either:
    /// deleting a room takes it off the list and leaves its messages stored.
    pub fn live_messages_naming_uploads_outside(
        state: &ProjectionState,
        names: &crate::projections::upload_uses::Names,
        except_message_id: &str,
        except_rooms: &[String],
    ) -> Result<Vec<bool>> {
        let mut used = vec![false; names.all().len()];
        state.read_model().read(|conn| {
            read_model::scan(conn, Table::Messages, &[], None, false, |_key, value| {
                // Almost every row ends here, without being decoded.
                let mut found = names.found_in(value);
                found.retain(|&at| !used[at]);
                if found.is_empty() {
                    return Ok(true);
                }
                let record = decode_record(value)?;
                if record.is_deleted || record.message_id == except_message_id || except_rooms.contains(&record.channel_id) {
                    return Ok(true);
                }
                for at in found {
                    let name = names.all()[at].as_str();
                    used[at] = record.files.iter().any(|file| crate::projections::upload_uses::address_ends_in(&file.file_url, name))
                        || std::iter::once(&record.encrypted_body_ref)
                            .chain(&record.extras.gif_url)
                            .chain(&record.extras.emoji_url)
                            .chain(&record.extras.entities_json)
                            .any(|text| text.contains(name));
                }
                Ok(used.contains(&false))
            })
        })?;
        Ok(used)
    }

    /// Remove all soft-deleted messages: their latest row and every stored
    /// version, so an older live version cannot reappear. Returns the number
    /// of rows removed (one latest row plus one row per event of each removed
    /// message).
    ///
    /// Nothing in the server calls this. Compaction is not an event, so a
    /// read model rebuilt from the log holds the removed rows again.
    pub fn compact(state: &ProjectionState) -> usize {
        let model = state.read_model();
        let removed = model.write(|conn| {
            let mut deleted = Vec::new();
            read_model::scan(conn, Table::Messages, &[], None, false, |key, value| {
                if let Ok(record) = decode_record_lenient(value) {
                    if record.is_deleted {
                        deleted.push((key.to_vec(), record.channel_id, record.message_id));
                    }
                }
                Ok(true)
            })?;
            let mut removed = 0;
            for (key, channel_id, message_id) in deleted {
                removed += read_model::delete_message(conn, &key)?;
                removed += read_model::delete_versions(conn, &channel_id, &message_id)?;
            }
            Ok(removed)
        });
        match removed.and_then(|removed| {
            model.finish_commit(model.messages_applied_seq()).map(|()| removed)
        }) {
            Ok(removed) => removed,
            Err(error) => {
                model.rollback();
                tracing::error!("messages compaction failed: {error}");
                0
            }
        }
    }

    fn apply_created(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let mut record: MessageRecord = decode_record(&event.payload)?;
        // Prefer the id stamped by the writer (UUID). Only fall back to
        // commit_seq when older producers left message_id empty.
        // commit_seq-only ids collapse in client keyed lists when anything
        // reuses a seq ("new message eats old").
        if record.message_id.trim().is_empty() {
            record.message_id = format!("msg_{:x}", event.commit_seq);
        }
        store_version(state, &record, event.commit_seq)
    }

    fn apply_edited(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let update: MessageRecord = decode_record(&event.payload)?;
        store_version(state, &update, event.commit_seq)
    }

    fn apply_deleted(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let update: MessageRecord = decode_record(&event.payload)?;
        store_version(state, &update, event.commit_seq)
    }

    fn apply_channel_cleared(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        let clear: ChannelMessagesCleared = serde_json::from_slice(&event.payload).map_err(|e| {
            crate::error::WabiError::Corrupt {
                location: "channel_messages_cleared event".into(),
                detail: e.to_string(),
            }
        })?;
        if clear.channel_id.is_empty() || clear.channel_id != event.stream_id {
            return Err(crate::error::WabiError::Corrupt {
                location: "channel_messages_cleared event".into(),
                detail: "channel does not match the event stream".into(),
            });
        }
        let prefix = channel_prefix(&clear.channel_id);
        let upper = prefix_successor(&prefix);
        let mut records = Vec::new();
        // Read inside this commit's transaction, so messages created by
        // earlier events of the same command are cleared too.
        state.read_model().write(|conn| {
            read_model::scan(conn, Table::Messages, &prefix, Some(&upper), false, |_key, value| {
                let record = decode_record(value)?;
                if !record.is_deleted {
                    records.push(record);
                }
                Ok(true)
            })
        })?;
        for mut record in records {
            record.is_deleted = true;
            record.edited_at_micros = Some(clear.cleared_at_micros);
            store_version(state, &record, event.commit_seq)?;
        }
        Ok(())
    }
}

impl QueryableProjection for MessagesProjection {
    type Record = MessageRecord;
    type Filter = MessagesFilter;

    fn query(
        &self,
        state: &ProjectionState,
        filter: &MessagesFilter,
    ) -> Result<Vec<MessageRecord>> {
        match (&filter.channel_id, &filter.author_id) {
            // Channel-scoped queries use the time-ordered version rows:
            // walk BACKWARDS from the newest and stop at `limit`.
            // O(limit) instead of decode-all + sort + truncate (finding #4).
            (Some(channel_id), _) => {
                let prefix = channel_prefix(channel_id);
                let upper = prefix_successor(&prefix);
                let limit = filter.limit.unwrap_or(usize::MAX);
                let since_seq = filter.since_seq;
                let mut results: Vec<MessageRecord> = Vec::with_capacity(limit.min(1024));
                // Walking backwards, the FIRST row seen for a message id is
                // its newest state (later events land on later keys). Track
                // seen ids so edit/delete duplicates of the same message are
                // collapsed to their latest version.
                let mut seen_ids: std::collections::HashSet<String> =
                    std::collections::HashSet::new();
                state.read_model().read(|conn| {
                    read_model::scan(conn, Table::MessageVersions, &prefix, Some(&upper), true, |_key, value| {
                        if results.len() >= limit {
                            return Ok(false); // early exit — window is full
                        }
                        let Ok(record) = decode_record(value) else {
                            return Ok(true);
                        };
                        if !seen_ids.insert(record.message_id.clone()) {
                            return Ok(true); // older version of an already-resolved message
                        }
                        if !filter.include_deleted && record.is_deleted {
                            return Ok(true); // skip, keep walking
                        }
                        if let Some(author) = filter.author_id {
                            if record.author_user_id != author {
                                return Ok(true);
                            }
                        }
                        // seq-monotonic output is preserved by the key's
                        // commit order; `since_seq` filters legacy
                        // hex-seq ids (UUID ids never match and are
                        // always newer than any stored watermark).
                        if let Some(since) = since_seq {
                            let seq = record
                                .message_id
                                .strip_prefix("msg_")
                                .and_then(|h| u64::from_str_radix(h, 16).ok());
                            if matches!(seq, Some(s) if s < since) {
                                return Ok(true);
                            }
                        }
                        results.push(record);
                        Ok(true)
                    })
                })?;
                // The walk is newest-first; callers expect oldest-first.
                results.reverse();
                Ok(results)
            }
            // Author-scoped queries (no channel) use the author index.
            (None, Some(author_id)) => {
                let mut results = Vec::new();
                state.read_model().read(|conn| {
                    read_model::messages_by_author(conn, *author_id, |value| {
                        if let Ok(record) = decode_record(value) {
                            if filter.include_deleted || !record.is_deleted {
                                results.push(record);
                            }
                        }
                    })
                })?;
                filter_since_and_limit(results, filter)
            }
            // No indexed dimension: scan every latest row.
            (None, None) => {
                let mut results = Vec::new();
                state.read_model().read(|conn| {
                    read_model::scan(conn, Table::Messages, &[], None, false, |_key, value| {
                        if let Ok(record) = decode_record(value) {
                            if filter.include_deleted || !record.is_deleted {
                                results.push(record);
                            }
                        }
                        Ok(true)
                    })
                })?;
                filter_since_and_limit(results, filter)
            }
        }
    }
}

/// Apply the `since_seq` / `limit` portions of a `MessagesFilter` to a result
/// set collected from the author index or a full scan. `since_seq` is derived
/// from the message id (`msg_{:x}` of its commit_seq).
///
/// **Ordering**: the scans return rows in key order (`msg_{:x}` hex). After
/// decode + filter that is NOT strictly commit_seq order when message ids
/// have mixed widths (msg_9 vs msg_10). We sort by parsed numeric commit_seq
/// so the caller gets seq-monotonic output regardless of key encoding.
fn filter_since_and_limit(
    mut results: Vec<MessageRecord>,
    filter: &MessagesFilter,
) -> Result<Vec<MessageRecord>> {
    if let Some(since) = filter.since_seq {
        results.retain(|r| {
            r.message_id
                .strip_prefix("msg_")
                .and_then(|h| u64::from_str_radix(h, 16).ok())
                .map_or(false, |seq| seq >= since)
        });
    }
    // Sort by parsed numeric commit_seq (msg_{:x}) so mixed-width hex ids
    // (e.g. msg_9, msg_f, msg_10) come in seq-monotonic order.
    // Unknown formats sort last (stable) rather than before seq 1.
    results.sort_by_key(|r| {
        r.message_id
            .strip_prefix("msg_")
            .and_then(|h| u64::from_str_radix(h, 16).ok())
            .unwrap_or(u64::MAX)
    });
    apply_limit(&mut results, filter.limit);
    Ok(results)
}


/// Number of messages stored (latest rows). Tests that used to count the
/// in-memory `messages` index use this.
#[cfg(test)]
pub(crate) fn stored_message_count(state: &ProjectionState) -> usize {
    let mut rows = 0;
    state
        .read_model()
        .for_each_row(Table::Messages, |_, _| {
            rows += 1;
            Ok(())
        })
        .unwrap();
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The projection's rows under the names and keys of the in-memory
    /// indexes it had before the read model, so these tests still state what
    /// each of those indexes held:
    /// - `messages`, `messages_by_channel`: the latest row of each message,
    ///   keyed by channel and message id;
    /// - `messages_by_author`: the same rows keyed by author and message id;
    /// - `messages_by_channel_time`: one row per message event.
    fn stored_entries(state: &ProjectionState, index: &str, prefix: &[u8]) -> Vec<(Vec<u8>, Vec<u8>)> {
        let table = match index {
            "messages_by_channel_time" => Table::MessageVersions,
            "messages" | "messages_by_channel" | "messages_by_author" => Table::Messages,
            other => panic!("not a messages index: {other}"),
        };
        let mut entries = Vec::new();
        state
            .read_model()
            .for_each_full_row(table, |columns| {
                // key, channel_id, message_id, author_user_id, record: the
                // columns themselves, so a wrong lookup column fails here.
                let [key, channel_id, message_id, author, value] = columns else {
                    panic!("unexpected columns");
                };
                let record = decode_record(value).unwrap();
                assert_eq!(*channel_id, record.channel_id.as_bytes(), "channel column");
                assert_eq!(*message_id, record.message_id.as_bytes(), "message id column");
                let key = if index == "messages_by_author" {
                    assert_eq!(*author, (record.author_user_id as i64).to_le_bytes(), "author column");
                    let mut author_key = author.to_vec();
                    author_key.extend_from_slice(&(message_id.len() as u64).to_le_bytes());
                    author_key.extend_from_slice(message_id);
                    author_key
                } else {
                    key.to_vec()
                };
                if key.starts_with(prefix) {
                    entries.push((key, value.to_vec()));
                }
                Ok(())
            })
            .unwrap();
        entries.sort();
        entries
    }

    /// What `state.get(index, key)` returned before the read model.
    fn stored_value(state: &ProjectionState, index: &str, key: &[u8]) -> Option<Vec<u8>> {
        stored_entries(state, index, key)
            .into_iter()
            .find(|(stored_key, _)| stored_key == key)
            .map(|(_, value)| value)
    }

    fn sample_msg() -> MessageRecord {
        MessageRecord {
            message_id: "msg_01".into(),
            channel_id: "ch_01".into(),
            author_user_id: 42,
            author_device_id: "dev_abc".into(),
            created_at_micros: 1_000_000,
            encrypted_body_ref: "blake3_hash_xyz".into(),
            idempotency_key: Some("ikey_1".into()),
            edit_history: vec![(500_000, "old_body".into())],
            edited_at_micros: Some(600_000),
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        }
    }

    #[test]
    fn encode_decode_roundtrip() {
        let r = sample_msg();
        let buf = encode_record(&r);
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(r, decoded);
    }

    #[test]
    fn encode_decode_no_idempotency() {
        let r = MessageRecord {
            message_id: "msg_02".into(),
            channel_id: "ch_02".into(),
            author_user_id: 7,
            author_device_id: "dev_xyz".into(),
            created_at_micros: 2_000_000,
            encrypted_body_ref: "hash2".into(),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        };
        let buf = encode_record(&r);
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(r, decoded);
    }

    #[test]
    fn encode_decode_is_deleted() {
        let r = MessageRecord {
            is_deleted: true,
            ..sample_msg()
        };
        let buf = encode_record(&r);
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(r, decoded);
        assert!(decoded.is_deleted);
    }

    /// Records written before the `is_spoiler` field existed must still
    /// decode (defaulting `is_spoiler` to `false`) so existing on-disk data
    /// survives the schema addition.
    #[test]
    fn decode_legacy_record_without_is_spoiler() {
        let legacy = MessageRecordV0 {
            message_id: "msg_legacy".into(),
            channel_id: "ch_legacy".into(),
            author_user_id: 7,
            author_device_id: "dev".into(),
            created_at_micros: 1_000_000,
            encrypted_body_ref: "body".into(),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
        };
        let buf = postcard::to_allocvec(&legacy).unwrap();
        let decoded = decode_record(&buf).unwrap();
        assert_eq!(decoded.message_id, "msg_legacy");
        assert!(!decoded.is_spoiler);
    }

    fn make_event(seq: u64, event_type: &str, record: &MessageRecord) -> DurableEvent {
        DurableEvent {
            commit_seq: seq,
            stream_id: record.channel_id.clone(),
            event_type: event_type.to_string(),
            payload: encode_record(record),
        }
    }

    fn base_record(message_id: &str, channel_id: &str, created_at_micros: i64) -> MessageRecord {
        MessageRecord {
            message_id: message_id.into(),
            channel_id: channel_id.into(),
            author_user_id: 1,
            author_device_id: "dev".into(),
            created_at_micros,
            encrypted_body_ref: format!("body-{message_id}"),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        }
    }

    // Memory set aside for the number asked for ended in "capacity overflow" here.
    #[test]
    fn asking_for_far_more_rows_than_exist_sets_aside_no_memory() {
        let state = ProjectionState::new();
        for seq in 1..=3u64 {
            let record = base_record(&format!("msg_{seq:x}"), "ch_few", 1_000 + seq as i64);
            MessagesProjection.apply(&make_event(seq, "message_created", &record), &state).unwrap();
        }
        let tail = MessagesProjection::list_messages_tail(&state, "ch_few", usize::MAX, false).unwrap();
        assert_eq!(tail.len(), 3);
        let page = MessagesProjection::list_messages_page(&state, "ch_few", MessagePageCursor::Latest, usize::MAX).unwrap();
        assert_eq!((page.messages.len(), page.has_more), (3, false));
    }

    // t_ee2420fe acceptance: tail query returns the newest N live messages
    // across the mixed id generations (legacy seq-hex + current UUID), and
    // stops early instead of scanning the whole channel.
    #[test]
    fn list_messages_tail_mixed_generations_returns_newest() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;

        // 5 legacy seq-hex ids (mixed widths — the historical ordering bug),
        // then 4 UUID-generation ids (chronologically newest).
        for seq in [2u64, 0xf, 0x10, 0x100, 0x100000] {
            let r = base_record(&format!("msg_{seq:x}"), "ch_mix", 1_000 + (seq % 7) as i64);
            proj.apply(&make_event(seq, "message_created", &r), &state)
                .unwrap();
        }
        for i in 0..4u64 {
            let r = base_record(
                &format!("msg_{:032x}", 0xA000 + i),
                "ch_mix",
                9_000_000 + i as i64,
            );
            proj.apply(&make_event(10_000 + i, "message_created", &r), &state)
                .unwrap();
        }

        // limit=3 → the three newest UUID rows.
        let tail = MessagesProjection::list_messages_tail(&state, "ch_mix", 3, false).unwrap();
        assert_eq!(tail.len(), 3);
        let ids: Vec<String> = tail.iter().map(|m| m.message_id.clone()).collect();
        assert!(
            tail.iter().all(|m| is_uuid_generation_id(&m.message_id)),
            "tail should be UUID-generation rows, got {ids:?}"
        );

        // limit=8 → all 4 UUID rows + the 4 newest legacy rows.
        let tail = MessagesProjection::list_messages_tail(&state, "ch_mix", 8, false).unwrap();
        assert_eq!(tail.len(), 8);
        let legacy_count = tail
            .iter()
            .filter(|m| !is_uuid_generation_id(&m.message_id))
            .count();
        assert_eq!(legacy_count, 4);

        // Chronological order preserved after reverse.
        assert!(
            tail.windows(2)
                .all(|w| w[0].created_at_micros <= w[1].created_at_micros),
            "tail must be chronological"
        );
    }

    #[test]
    fn prefix_scan_reverse_walks_highest_first_and_stops_early() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in [1u64, 2, 3, 4, 5] {
            let r = base_record(&format!("msg_{seq:x}"), "ch_r", seq as i64);
            proj.apply(&make_event(seq, "message_created", &r), &state)
                .unwrap();
        }
        let mut prefix = Vec::new();
        prefix.extend_from_slice(3usize.to_be_bytes().as_slice()); // unused; build real prefix below
        prefix.clear();
        prefix.extend_from_slice(&("ch_r".len() as u64).to_le_bytes());
        prefix.extend_from_slice(b"ch_r");

        let mut visited = 0usize;
        let mut keys: Vec<String> = Vec::new();
        let upper = prefix_successor(&prefix);
        state
            .read_model()
            .read(|conn| {
                read_model::scan(conn, Table::Messages, &prefix, Some(&upper), true, |k, _v| {
                    visited += 1;
                    keys.push(String::from_utf8_lossy(k).to_string());
                    Ok(visited < 2) // early exit after 2
                })
            })
            .unwrap();
        assert_eq!(visited, 2, "early exit must stop iteration");
        // Highest key first.
        let first_id_start = keys[0].rfind("msg_").expect("key embeds msg id");
        assert!(keys[0][first_id_start..].starts_with("msg_5"));
    }

    #[test]
    fn insert_and_lookup() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;

        let r = MessageRecord {
            message_id: "msg_01".into(),
            channel_id: "ch_01".into(),
            author_user_id: 42,
            author_device_id: "dev_abc".into(),
            created_at_micros: 1_000_000,
            encrypted_body_ref: "hash".into(),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        };

        let event = make_event(1, "message_created", &r);
        proj.apply(&event, &state).unwrap();

        // The writer-stamped UUID id is kept (golden rule 3: ids are UUIDs
        // end-to-end; a seq-only id collapses in client keyed lists).
        let key = encode_key("ch_01", "msg_01");
        let stored = stored_value(&state, "messages", &key).unwrap();
        let decoded = decode_record(&stored).unwrap();
        assert_eq!(decoded.message_id, "msg_01");
        assert_eq!(decoded.author_user_id, 42);

        // Legacy producers with an empty id fall back to msg_{commit_seq:x}.
        let mut legacy = r;
        legacy.message_id = String::new();
        let legacy_event = DurableEvent {
            commit_seq: 7,
            stream_id: "ch_01".into(),
            event_type: "message_created".into(),
            payload: encode_record(&legacy),
        };
        proj.apply(&legacy_event, &state).unwrap();
        let legacy_key = encode_key("ch_01", "msg_7");
        assert!(stored_value(&state, "messages", &legacy_key).is_some());
    }

    #[test]
    fn edit_overwrites_record() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;

        let r = MessageRecord {
            message_id: String::new(), // projection overrides from commit_seq
            channel_id: "ch_01".into(),
            author_user_id: 42,
            author_device_id: "dev_abc".into(),
            created_at_micros: 1_000_000,
            encrypted_body_ref: "original".into(),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        };
        let create_event = make_event(1, "message_created", &r);
        proj.apply(&create_event, &state).unwrap();

        let stored_key = encode_key("ch_01", &format!("msg_{:x}", create_event.commit_seq));
        let stored = stored_value(&state, "messages", &stored_key).unwrap();
        let mut stored_record = decode_record(&stored).unwrap();

        // Simulate editing the stored record
        stored_record.encrypted_body_ref = "edited_body".into();
        stored_record.edited_at_micros = Some(2_000_000);
        let edit_event = DurableEvent {
            commit_seq: 2,
            stream_id: "ch_01".into(),
            event_type: "message_edited".into(),
            payload: encode_record(&stored_record),
        };
        proj.apply(&edit_event, &state).unwrap();

        let decoded = decode_record(&stored_value(&state, "messages", &stored_key).unwrap()).unwrap();
        assert_eq!(decoded.encrypted_body_ref, "edited_body");
        assert_eq!(decoded.edited_at_micros, Some(2_000_000));
    }

    #[test]
    fn delete_marks_record() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;

        let r = MessageRecord {
            message_id: String::new(),
            channel_id: "ch_01".into(),
            author_user_id: 42,
            ..sample_msg()
        };
        let create_event = make_event(1, "message_created", &r);
        proj.apply(&create_event, &state).unwrap();

        let stored_key = encode_key("ch_01", &format!("msg_{:x}", create_event.commit_seq));
        let stored = stored_value(&state, "messages", &stored_key).unwrap();
        let mut stored_record = decode_record(&stored).unwrap();
        stored_record.is_deleted = true;
        let delete_event = DurableEvent {
            commit_seq: 2,
            stream_id: "ch_01".into(),
            event_type: "message_deleted".into(),
            payload: encode_record(&stored_record),
        };
        proj.apply(&delete_event, &state).unwrap();

        let decoded = decode_record(&stored_value(&state, "messages", &stored_key).unwrap()).unwrap();
        assert!(decoded.is_deleted);
    }

    #[test]
    fn missing_returns_none() {
        let state = ProjectionState::new();
        let key = encode_key("ch_99", "msg_99");
        assert!(stored_value(&state, "messages", &key).is_none());
    }

    #[test]
    fn event_type_returns_correct() {
        let proj = MessagesProjection;
        assert_eq!(proj.event_type(), "message_created");
        assert!(proj.event_types().contains(&"message_edited"));
        assert!(proj.event_types().contains(&"message_deleted"));
    }

    #[test]
    fn bad_payload_returns_error() {
        let state = ProjectionState::new();
        let event = DurableEvent {
            commit_seq: 1,
            stream_id: "ch_01".into(),
            event_type: "message_created".into(),
            payload: vec![0xff, 0xff],
        };
        let result = MessagesProjection.apply(&event, &state);
        assert!(result.is_err());
    }

    #[test]
    fn typed_get_message_after_insert() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let r = MessageRecord {
            message_id: String::new(),
            channel_id: "ch_01".into(),
            author_user_id: 42,
            author_device_id: "dev_abc".into(),
            created_at_micros: 1_000_000,
            encrypted_body_ref: "hash".into(),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        };
        let event = make_event(1, "message_created", &r);
        proj.apply(&event, &state).unwrap();
        let expected_id = format!("msg_{:x}", event.commit_seq);
        let loaded = MessagesProjection::get_message(&state, "ch_01", &expected_id)
            .unwrap()
            .unwrap();
        assert_eq!(loaded.message_id, expected_id);
        assert_eq!(loaded.author_user_id, 42);
    }

    #[test]
    fn typed_get_message_missing_returns_none() {
        let state = ProjectionState::new();
        let result = MessagesProjection::get_message(&state, "ch_99", "msg_99").unwrap();
        assert!(result.is_none());
    }

    #[test]
    fn typed_list_messages_returns_all_in_channel() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in 1..=3 {
            let r = MessageRecord {
                message_id: String::new(),
                channel_id: "ch_01".into(),
                author_user_id: seq,
                author_device_id: "dev".into(),
                created_at_micros: (seq * 1_000_000) as i64,
                encrypted_body_ref: "hash".into(),
                idempotency_key: None,
                edit_history: vec![],
                edited_at_micros: None,
                is_deleted: false,
                is_spoiler: false,
                files: vec![],
                extras: Default::default(),
            };
            proj.apply(&make_event(seq, "message_created", &r), &state)
                .unwrap();
        }
        let msgs = MessagesProjection::list_messages(&state, "ch_01", false).unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0].author_user_id, 1);
        assert_eq!(msgs[2].author_user_id, 3);
    }

    #[test]
    fn list_messages_filters_deleted() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in 1..=3 {
            let r = MessageRecord {
                message_id: String::new(),
                channel_id: "ch_01".into(),
                author_user_id: seq,
                ..sample_msg()
            };
            let event = make_event(seq, "message_created", &r);
            proj.apply(&event, &state).unwrap();
        }
        // Mark the middle message as deleted.
        let key = encode_key("ch_01", &format!("msg_{:x}", 2));
        let stored = stored_value(&state, "messages", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(4, "message_deleted", &deleted), &state)
            .unwrap();

        // Default: deleted hidden.
        let all = MessagesProjection::list_messages(&state, "ch_01", false).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|m| !m.is_deleted));

        // With include_deleted=true, all 3 + delete-event record returned.
        let with_deleted = MessagesProjection::list_messages(&state, "ch_01", true).unwrap();
        assert_eq!(with_deleted.len(), 3);
        assert!(with_deleted.iter().any(|m| m.is_deleted));
    }

    #[test]
    fn compact_removes_deleted_messages() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in 1..=3 {
            let r = MessageRecord {
                message_id: String::new(),
                channel_id: "ch_01".into(),
                author_user_id: seq,
                ..sample_msg()
            };
            let event = make_event(seq, "message_created", &r);
            proj.apply(&event, &state).unwrap();
        }
        // Delete message 2.
        let key = encode_key("ch_01", &format!("msg_{:x}", 2));
        let stored = stored_value(&state, "messages", &key).unwrap();
        let mut deleted = decode_record(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(4, "message_deleted", &deleted), &state)
            .unwrap();

        // Confirm 3 entries before compaction.
        assert_eq!(
            MessagesProjection::list_messages(&state, "ch_01", true)
                .unwrap()
                .len(),
            3
        );

        let removed = MessagesProjection::compact(&state);
        // The latest row plus both versions (create and delete). Before the
        // read model this was 6: the channel, author and ID index entries
        // were separate rows.
        assert_eq!(removed, 3);
        // After compaction: only 2 entries remain.
        assert_eq!(
            MessagesProjection::list_messages(&state, "ch_01", true)
                .unwrap()
                .len(),
            2
        );
        // The deleted message is gone even with include_deleted=true.
        assert!(
            MessagesProjection::get_message(&state, "ch_01", &format!("msg_{:x}", 2))
                .unwrap()
                .is_none()
        );
    }

    // --- Secondary index tests --------------------------------------------

    fn decode_msg_id(record: &MessageRecord, created: bool, commit_seq: u64) -> String {
        if created {
            format!("msg_{:x}", commit_seq)
        } else {
            record.message_id.clone()
        }
    }

    #[test]
    fn secondary_index_by_channel_populated_on_create() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let r = MessageRecord {
            message_id: String::new(),
            channel_id: "ch_01".into(),
            author_user_id: 42,
            ..sample_msg()
        };
        let event = make_event(1, "message_created", &r);
        proj.apply(&event, &state).unwrap();

        let expected_id = format!("msg_{:x}", event.commit_seq);
        let key = encode_key("ch_01", &expected_id);
        let value = stored_value(&state, "messages_by_channel", &key);
        assert!(
            value.is_some(),
            "messages_by_channel should contain the key"
        );
        // The value should decode back to the same message record.
        let decoded = decode_record(&value.unwrap()).unwrap();
        assert_eq!(decoded.message_id, expected_id);
        assert_eq!(decoded.channel_id, "ch_01");
    }

    #[test]
    fn secondary_index_by_channel_groups_multiple_messages() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in 1..=3 {
            let r = MessageRecord {
                message_id: String::new(),
                channel_id: "ch_01".into(),
                author_user_id: seq,
                ..sample_msg()
            };
            proj.apply(&make_event(seq, "message_created", &r), &state)
                .unwrap();
        }
        // A second channel with one message.
        let r2 = MessageRecord {
            message_id: String::new(),
            channel_id: "ch_02".into(),
            author_user_id: 99,
            ..sample_msg()
        };
        proj.apply(&make_event(4, "message_created", &r2), &state)
            .unwrap();

        let mut prefix = Vec::new();
        prefix.extend_from_slice(&("ch_01".len() as u64).to_le_bytes());
        prefix.extend_from_slice(b"ch_01");
        let mut count = 0;
        count += stored_entries(&state, "messages_by_channel", &prefix).len();
        assert_eq!(
            count, 3,
            "ch_01 should have 3 entries in messages_by_channel"
        );

        let mut prefix2 = Vec::new();
        prefix2.extend_from_slice(&("ch_02".len() as u64).to_le_bytes());
        prefix2.extend_from_slice(b"ch_02");
        let mut count2 = 0;
        count2 += stored_entries(&state, "messages_by_channel", &prefix2).len();
        assert_eq!(
            count2, 1,
            "ch_02 should have 1 entry in messages_by_channel"
        );
    }

    #[test]
    fn secondary_index_by_author_populated_on_create() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let r = MessageRecord {
            message_id: String::new(),
            channel_id: "ch_01".into(),
            author_user_id: 42,
            ..sample_msg()
        };
        let event = make_event(1, "message_created", &r);
        proj.apply(&event, &state).unwrap();

        let expected_id = format!("msg_{:x}", event.commit_seq);
        let mut key = Vec::new();
        key.extend_from_slice(&(42u64).to_le_bytes());
        key.extend_from_slice(&(expected_id.len() as u64).to_le_bytes());
        key.extend_from_slice(expected_id.as_bytes());
        let value = stored_value(&state, "messages_by_author", &key);
        assert!(value.is_some(), "messages_by_author should contain the key");
        let decoded = decode_record(&value.unwrap()).unwrap();
        assert_eq!(decoded.author_user_id, 42);
    }

    #[test]
    fn secondary_indexes_updated_on_edit_and_delete() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let r = MessageRecord {
            message_id: String::new(),
            channel_id: "ch_01".into(),
            author_user_id: 7,
            ..sample_msg()
        };
        let create_event = make_event(1, "message_created", &r);
        proj.apply(&create_event, &state).unwrap();
        let msg_id = format!("msg_{:x}", create_event.commit_seq);

        // Edit: re-inserts under the same secondary keys.
        let stored_key = encode_key("ch_01", &msg_id);
        let stored = stored_value(&state, "messages", &stored_key).unwrap();
        let mut edited = decode_record(&stored).unwrap();
        edited.encrypted_body_ref = "edited".into();
        proj.apply(
            &DurableEvent {
                commit_seq: 2,
                stream_id: "ch_01".into(),
                event_type: "message_edited".into(),
                payload: encode_record(&edited),
            },
            &state,
        )
        .unwrap();

        // By-channel key still present with edited body.
        let ch_key = encode_key("ch_01", &msg_id);
        let value = stored_value(&state, "messages_by_channel", &ch_key).unwrap();
        let decoded = decode_record(&value).unwrap();
        assert_eq!(decoded.encrypted_body_ref, "edited");

        // Delete: secondary indexes continue to hold the deleted record
        // (deletion is a soft flag in this schema; compaction removes it).
        let mut deleted = decoded;
        deleted.is_deleted = true;
        proj.apply(
            &DurableEvent {
                commit_seq: 3,
                stream_id: "ch_01".into(),
                event_type: "message_deleted".into(),
                payload: encode_record(&deleted),
            },
            &state,
        )
        .unwrap();
        assert!(stored_value(&state, "messages_by_channel", &ch_key).is_some());
        assert!(stored_value(&state, "messages_by_author", &author_key(7, &msg_id))
            .is_some());
    }

    fn author_key(author: u64, message_id: &str) -> Vec<u8> {
        let mut key = Vec::new();
        key.extend_from_slice(&(author as u64).to_le_bytes());
        key.extend_from_slice(&(message_id.len() as u64).to_le_bytes());
        key.extend_from_slice(message_id.as_bytes());
        key
    }

    #[test]
    fn secondary_indexes_built_during_replay() {
        // Simulate a full replay: a fresh state applies the same events that
        // were previously dispatched. The secondary indexes must match.
        let live = ProjectionState::new();
        let proj = MessagesProjection;
        let mut recorded = Vec::new();
        for seq in 1..=3 {
            let r = MessageRecord {
                message_id: String::new(),
                channel_id: if seq % 2 == 0 {
                    "ch_02".to_string()
                } else {
                    "ch_01".to_string()
                },
                author_user_id: seq * 10,
                ..sample_msg()
            };
            let event = make_event(seq, "message_created", &r);
            proj.apply(&event, &live).unwrap();
            recorded.push(event);
        }

        // Replay into a fresh state through the same apply path.
        let replayed = ProjectionState::new();
        for event in &recorded {
            proj.apply(event, &replayed).unwrap();
        }

        // The secondary indexes should be byte-identical.
        let live_ch: Vec<(Vec<u8>, Vec<u8>)> = collect_index(&live, "messages_by_channel");
        let replayed_ch: Vec<(Vec<u8>, Vec<u8>)> = collect_index(&replayed, "messages_by_channel");
        assert_eq!(live_ch, replayed_ch);

        let live_au: Vec<(Vec<u8>, Vec<u8>)> = collect_index(&live, "messages_by_author");
        let replayed_au: Vec<(Vec<u8>, Vec<u8>)> = collect_index(&replayed, "messages_by_author");
        assert_eq!(live_au, replayed_au);

        assert_eq!(replayed_ch.len(), 3);
        assert_eq!(replayed_au.len(), 3);
    }

    fn collect_index(state: &ProjectionState, index: &str) -> Vec<(Vec<u8>, Vec<u8>)> {
        stored_entries(state, index, &[])
    }

    // --- QueryableProjection tests -----------------------------------------

    fn query_sample(seq: u64, channel_id: &str, author: u64, deleted: bool) -> MessageRecord {
        MessageRecord {
            message_id: String::new(),
            channel_id: channel_id.into(),
            author_user_id: author,
            author_device_id: "dev".into(),
            created_at_micros: (seq * 1_000_000) as i64,
            encrypted_body_ref: format!("hash_{seq}"),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: deleted,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        }
    }

    #[test]
    fn query_by_channel_uses_secondary_index() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        // ch_01: two messages by two authors.
        proj.apply(
            &make_event(1, "message_created", &query_sample(1, "ch_01", 10, false)),
            &state,
        )
        .unwrap();
        proj.apply(
            &make_event(2, "message_created", &query_sample(2, "ch_01", 20, false)),
            &state,
        )
        .unwrap();
        // ch_02: one message by a third author.
        proj.apply(
            &make_event(3, "message_created", &query_sample(3, "ch_02", 30, false)),
            &state,
        )
        .unwrap();

        let filter = MessagesFilter {
            channel_id: Some("ch_01".into()),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|m| m.channel_id == "ch_01"));
        // Non-matching channel must not appear.
        assert!(results.iter().all(|m| m.author_user_id != 30));
    }

    #[test]
    fn query_by_channel_and_author_narrows() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        proj.apply(
            &make_event(1, "message_created", &query_sample(1, "ch_01", 10, false)),
            &state,
        )
        .unwrap();
        proj.apply(
            &make_event(2, "message_created", &query_sample(2, "ch_01", 20, false)),
            &state,
        )
        .unwrap();

        let filter = MessagesFilter {
            channel_id: Some("ch_01".into()),
            author_id: Some(10),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].author_user_id, 10);
    }

    #[test]
    fn query_by_author_uses_secondary_index() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        proj.apply(
            &make_event(1, "message_created", &query_sample(1, "ch_01", 42, false)),
            &state,
        )
        .unwrap();
        proj.apply(
            &make_event(2, "message_created", &query_sample(2, "ch_02", 99, false)),
            &state,
        )
        .unwrap();

        let filter = MessagesFilter {
            author_id: Some(42),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].author_user_id, 42);
        assert_eq!(results[0].channel_id, "ch_01");
    }

    #[test]
    fn query_limit_truncates() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in 1..=5 {
            proj.apply(
                &make_event(
                    seq,
                    "message_created",
                    &query_sample(seq, "ch_01", seq, false),
                ),
                &state,
            )
            .unwrap();
        }
        let filter = MessagesFilter {
            channel_id: Some("ch_01".into()),
            limit: Some(2),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 2);
    }

    #[test]
    fn query_filters_deleted_by_default() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        proj.apply(
            &make_event(1, "message_created", &query_sample(1, "ch_01", 1, false)),
            &state,
        )
        .unwrap();
        proj.apply(
            &make_event(2, "message_created", &query_sample(2, "ch_01", 2, false)),
            &state,
        )
        .unwrap();
        // Soft-delete message 2 (created under commit_seq 2 → msg_2).
        let key = encode_key("ch_01", &format!("msg_{:x}", 2));
        let stored = stored_value(&state, "messages", &key).expect("message 2 should exist");
        let mut deleted = decode_record_lenient(&stored).unwrap();
        deleted.is_deleted = true;
        proj.apply(&make_event(3, "message_deleted", &deleted), &state)
            .unwrap();

        let default_q = proj
            .query(
                &state,
                &MessagesFilter {
                    channel_id: Some("ch_01".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(default_q.len(), 1);

        let with_deleted = proj
            .query(
                &state,
                &MessagesFilter {
                    channel_id: Some("ch_01".into()),
                    include_deleted: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(with_deleted.len(), 2);
    }

    #[test]
    fn query_since_seq_excludes_older() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        for seq in 1..=3 {
            proj.apply(
                &make_event(
                    seq,
                    "message_created",
                    &query_sample(seq, "ch_01", seq, false),
                ),
                &state,
            )
            .unwrap();
        }
        let filter = MessagesFilter {
            channel_id: Some("ch_01".into()),
            since_seq: Some(2),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 2);
        assert!(results
            .iter()
            .all(|m| m.message_id != format!("msg_{:x}", 1)));
    }

    #[test]
    fn query_returns_messages_in_seq_monotonic_order_with_mixed_width_ids() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        // seq 7  → msg_7   (1 hex digit)
        // seq 15 → msg_f   (1 hex digit)
        // seq 16 → msg_10  (2 hex digits)
        // Lexicographic key order: msg_10, msg_7, msg_f
        // Seq-monotonic order:      msg_7, msg_f, msg_10
        for seq in &[7u64, 15, 16] {
            let r = MessageRecord {
                message_id: String::new(),
                channel_id: "ch_01".into(),
                author_user_id: *seq,
                ..sample_msg()
            };
            proj.apply(&make_event(*seq, "message_created", &r), &state)
                .unwrap();
        }
        let filter = MessagesFilter {
            channel_id: Some("ch_01".into()),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 3);
        // Must be in commit_seq order: 7, 15, 16
        assert_eq!(results[0].message_id, "msg_7");
        assert_eq!(results[1].message_id, "msg_f");
        assert_eq!(results[2].message_id, "msg_10");
        // limit=2 returns the NEWEST window (reverse walk + early exit),
        // oldest-first within the window. Chat history wants the latest
        // messages; this is the documented contract since the time index
        // (t_ee2420fe).
        let limited = proj
            .query(
                &state,
                &MessagesFilter {
                    channel_id: Some("ch_01".into()),
                    limit: Some(2),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(limited.len(), 2);
        assert_eq!(limited[0].message_id, "msg_f");
        assert_eq!(limited[1].message_id, "msg_10");
    }

    /// A7 quality gate: channel-scoped query at 10k messages stays well under
    /// the GOAL p99 target of 5ms on typical dev hardware (best-effort; we
    /// assert < 50ms to avoid CI flake on slow boxes while still catching
    /// accidental full-table scans that take hundreds of ms).
    #[test]
    fn query_index_backed_10k_channel_is_fast() {
        use std::time::Instant;
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        // 50 channels × 200 msgs = 10k
        for ch in 0..50u64 {
            let channel = format!("ch_{ch:02}");
            for i in 0..200u64 {
                let seq = ch * 200 + i + 1;
                let r = MessageRecord {
                    message_id: String::new(),
                    channel_id: channel.clone(),
                    author_user_id: i,
                    ..sample_msg()
                };
                proj.apply(&make_event(seq, "message_created", &r), &state)
                    .unwrap();
            }
        }
        let filter = MessagesFilter {
            channel_id: Some("ch_07".into()),
            ..Default::default()
        };
        // Warm
        let _ = proj.query(&state, &filter).unwrap();
        let start = Instant::now();
        let results = proj.query(&state, &filter).unwrap();
        let elapsed = start.elapsed();
        assert_eq!(results.len(), 200);
        assert!(
            elapsed.as_millis() < 50,
            "list_messages via index took {:?} (want <50ms; GOAL p99 <5ms on fast HW)",
            elapsed
        );
        // Regression: wrong channel empty
        let empty = proj
            .query(
                &state,
                &MessagesFilter {
                    channel_id: Some("ch_missing".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert!(empty.is_empty());
    }
    #[test]
    fn retention_batch_reaches_expired_messages_behind_a_busy_recent_tail() {
        let state = ProjectionState::new();
        let projection = MessagesProjection;
        let old = base_record("old-canary", "busy", 10);
        projection.apply(&make_event(1, "message_created", &old), &state).unwrap();
        for seq in 2..=1002 {
            let recent = base_record(&format!("recent-{seq}"), "busy", 1000 + seq as i64);
            projection.apply(&make_event(seq, "message_created", &recent), &state).unwrap();
        }
        assert!(MessagesProjection::list_messages_tail(&state, "busy", 1000, false).unwrap()
            .iter().all(|record| record.created_at_micros > 10));
        let expired = MessagesProjection::list_messages_expired(&state, "busy", 10, 1000).unwrap();
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].message_id, "old-canary");
        assert!(MessagesProjection::list_messages_expired(&state, "busy", 9, 1000).unwrap().is_empty());
        assert!(MessagesProjection::list_messages_expired(&state, "busy", 10, 0).unwrap().is_empty());
    }

    #[test]
    fn retention_epoch_range_skips_older_forever_history_before_batch_limit() {
        let state = ProjectionState::new();
        let projection = MessagesProjection;
        for seq in 1..=1001 {
            let old = base_record(&format!("forever-{seq}"), "room", seq as i64);
            projection.apply(&make_event(seq, "message_created", &old), &state).unwrap();
        }
        let short = base_record("short-expired", "room", 2_000);
        projection.apply(&make_event(1002, "message_created", &short), &state).unwrap();
        let expired = MessagesProjection::list_messages_in_time_range(&state, "room", 1_500, 2_000, 1).unwrap();
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].message_id, "short-expired");
        assert!(MessagesProjection::list_messages_in_time_range(&state, "room", 1_500, 1_999, 1).unwrap().is_empty());
    }

    #[test]
    fn retention_batch_resolves_edits_deletes_and_channel_boundaries_before_limit() {
        let state = ProjectionState::new();
        let projection = MessagesProjection;
        let mut deleted = base_record("deleted", "a", 20);
        projection.apply(&make_event(1, "message_created", &deleted), &state).unwrap();
        deleted.is_deleted = true;
        projection.apply(&make_event(5, "message_deleted", &deleted), &state).unwrap();
        let mut edited = base_record("edited", "a", 10);
        projection.apply(&make_event(2, "message_created", &edited), &state).unwrap();
        edited.encrypted_body_ref = "latest-canary".into();
        projection.apply(&make_event(6, "message_edited", &edited), &state).unwrap();
        let other = base_record("other", "b", 10);
        projection.apply(&make_event(3, "message_created", &other), &state).unwrap();
        let expired = MessagesProjection::list_messages_expired(&state, "a", 20, 1).unwrap();
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].message_id, "edited");
        assert_eq!(expired[0].encrypted_body_ref, "latest-canary");
        assert_eq!(MessagesProjection::list_messages_expired(&state, "a", i64::MAX, 10).unwrap().len(), 1);
    }

    fn index_count(state: &ProjectionState, index: &str, prefix: &[u8]) -> usize {
        stored_entries(state, index, prefix).len()
    }

    fn uuid_message() -> MessageRecord {
        MessageRecord {
            message_id: "0b9d6c1e-1111-4222-8333-444455556666".into(),
            channel_id: "ch_01".into(),
            author_user_id: 7,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            ..sample_msg()
        }
    }

    #[test]
    fn uuid_message_leaves_no_index_entries_after_delete_and_compact() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let mut rec = uuid_message();
        proj.apply(&make_event(5, "message_created", &rec), &state)
            .unwrap();
        rec.encrypted_body_ref = "edited".into();
        proj.apply(&make_event(6, "message_edited", &rec), &state)
            .unwrap();
        rec.is_deleted = true;
        proj.apply(&make_event(7, "message_deleted", &rec), &state)
            .unwrap();

        MessagesProjection::compact(&state);

        let mut ch_prefix = Vec::new();
        ch_prefix.extend_from_slice(&("ch_01".len() as u64).to_le_bytes());
        ch_prefix.extend_from_slice(b"ch_01");
        assert_eq!(index_count(&state, "messages", &ch_prefix), 0);
        assert_eq!(index_count(&state, "messages_by_channel", &ch_prefix), 0);
        assert_eq!(
            index_count(&state, "messages_by_author", &7u64.to_le_bytes()),
            0
        );
    }

    #[test]
    fn author_query_after_edit_returns_only_current_version() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let mut rec = uuid_message();
        proj.apply(&make_event(5, "message_created", &rec), &state)
            .unwrap();
        rec.encrypted_body_ref = "edited".into();
        proj.apply(&make_event(6, "message_edited", &rec), &state)
            .unwrap();

        let filter = MessagesFilter {
            author_id: Some(7),
            ..Default::default()
        };
        let results = proj.query(&state, &filter).unwrap();
        assert_eq!(results.len(), 1, "stale msg_<seq> row must not appear");
        assert_eq!(results[0].message_id, rec.message_id);
        assert_eq!(results[0].encrypted_body_ref, "edited");
    }

    /// Tripwire for `READ_MODEL_GENERATION`. The hash covers every row this
    /// projection stores for a fixed set of events. If it changes, replay now
    /// writes something else (a record version was bumped, or a handler
    /// stores other keys or values), and a read model written by the previous
    /// build would disagree with the log.
    ///
    /// When this fails: bump `READ_MODEL_GENERATION`, then update both values
    /// here together. Never update the hash alone.
    #[test]
    fn stored_rows_are_pinned_to_the_read_model_generation() {
        let state = ProjectionState::new();
        let proj = MessagesProjection;
        let mut own_id = uuid_message();
        proj.apply(&make_event(1, "message_created", &own_id), &state).unwrap();
        let mut assigned_id = base_record("", "ch_01", 2_000_000);
        assigned_id.files = vec![FileAttachmentRecord {
            file_url: "/uploads/a".into(),
            file_name: "a.png".into(),
            file_size: 3,
        }];
        proj.apply(&make_event(2, "message_created", &assigned_id), &state).unwrap();
        own_id.encrypted_body_ref = "edited".into();
        own_id.edited_at_micros = Some(3_000_000);
        proj.apply(&make_event(3, "message_edited", &own_id), &state).unwrap();
        proj.apply(&make_event(4, "message_created", &base_record("other", "ch_02", 4_000_000)), &state)
            .unwrap();
        let mut deleted = base_record("other", "ch_02", 4_000_000);
        deleted.is_deleted = true;
        proj.apply(&make_event(5, "message_deleted", &deleted), &state).unwrap();
        let clear = ChannelMessagesCleared { channel_id: "ch_01".into(), cleared_at_micros: 6_000_000 };
        proj.apply(
            &DurableEvent {
                commit_seq: 6,
                stream_id: "ch_01".into(),
                event_type: "channel_messages_cleared".into(),
                payload: serde_json::to_vec(&clear).unwrap(),
            },
            &state,
        )
        .unwrap();

        let mut hash = blake3::Hasher::new();
        let mut rows = 0;
        for table in [Table::Messages, Table::MessageVersions] {
            hash.update(table.name().as_bytes());
            state
                .read_model()
                .for_each_row(table, |key, record| {
                    rows += 1;
                    for bytes in [key, record] {
                        hash.update(&(bytes.len() as u64).to_le_bytes());
                        hash.update(bytes);
                    }
                    Ok(())
                })
                .unwrap();
        }
        assert_eq!(rows, 3 + 7, "three messages, seven message versions");
        let stored = hash.finalize().to_hex().to_string();
        println!("generation {} rows {stored}", read_model::READ_MODEL_GENERATION);
        assert_eq!(
            (read_model::READ_MODEL_GENERATION, stored.as_str()),
            (5, "8bd61196391107fb6ace5af422a2520b1d22b618b4a0eeac30280933c9c33dca"),
            "replay stores different rows: bump READ_MODEL_GENERATION and update this pin with it"
        );
    }

    #[test]
    fn a_file_is_in_use_while_another_live_message_names_it() {
        let state = ProjectionState::new();
        let named = |id: &str, channel: &str, urls: &[&str], text: &str| {
            let mut record = base_record(id, channel, 1_000);
            record.encrypted_body_ref = text.into();
            record.files = urls.iter().map(|url| FileAttachmentRecord {
                file_url: (*url).into(), file_name: "a.png".into(), file_size: 1,
            }).collect();
            record
        };
        let apply = |seq: u64, kind: &str, record: &MessageRecord| {
            MessagesProjection.apply(&make_event(seq, kind, record), &state).unwrap();
        };
        let uses = |name: &str, except: &str| {
            MessagesProjection::live_messages_naming_uploads(&state, &names(name), except).unwrap()[0]
        };
        let mut first = named("first", "room-a", &["/uploads/a.png"], "");
        let mut second = named("second", "room-b", &["/uploads/a.png?lk=1"], "");
        apply(1, "message_created", &first);
        assert!(!uses("a.png", "first"), "the excepted message is no use");
        assert!(uses("a.png", "other"));
        apply(2, "message_created", &second);
        assert!(uses("a.png", "first"), "another room, and an address with a query");
        assert!(!uses("other.png", "first"));
        // Edited, then deleted: neither the older row nor any other counts.
        second.encrypted_body_ref = "new words".into();
        second.edit_history = vec![(1_000, "/uploads/a.png".into())];
        apply(3, "message_edited", &second);
        assert!(uses("a.png", "first"));
        second.is_deleted = true;
        apply(4, "message_deleted", &second);
        assert!(!uses("a.png", "first"));
        first.is_deleted = true;
        apply(5, "message_deleted", &first);
        assert!(!uses("a.png", ""));
        // A pasted address, and a file whose name only ends the same.
        apply(6, "message_created", &named("text", "room-b", &[], "look: https://chat.example/uploads/a.png"));
        assert!(uses("a.png", ""));
        apply(7, "message_created", &named("near", "room-b", &["/uploads/extra-b.png"], ""));
        assert!(!uses("b.png", ""));
        // The app shows an attachment with any of these addresses.
        for (n, address) in ["https://chat.example/uploads/c1.png", "uploads/c2.png", "//uploads/c3.png?v=2", "c4.png"].iter().enumerate() {
            apply(8 + n as u64, "message_created", &named(&format!("odd{n}"), "room-b", &[address], ""));
            assert!(uses(&format!("c{}.png", n + 1), ""), "{address}");
        }
    }

    #[test]
    fn a_message_in_a_left_out_room_is_no_use_and_one_elsewhere_is() {
        let state = ProjectionState::new();
        for (seq, room, name) in [(1, "room-r", "a.png"), (2, "room-s", "b.png"), (3, "room-r", "b.png")] {
            let mut record = base_record(&format!("m{seq}"), room, 1_000);
            record.encrypted_body_ref = format!("/uploads/{name}");
            MessagesProjection.apply(&make_event(seq, "message_created", &record), &state).unwrap();
        }
        let used = |name: &str, rooms: &[&str]| {
            let rooms: Vec<String> = rooms.iter().map(|room| room.to_string()).collect();
            MessagesProjection::live_messages_naming_uploads_outside(&state, &names(name), "", &rooms).unwrap()[0]
        };
        assert!(!used("a.png", &["room-r"]));
        assert!(used("b.png", &["room-r"]), "a second room has it too");
        assert!(!used("b.png", &["room-r", "room-s"]));
        assert!(used("a.png", &[]));
    }

    fn names(name: &str) -> crate::projections::upload_uses::Names {
        crate::projections::upload_uses::Names::new(vec![name.into()]).unwrap()
    }

    #[test]
    fn a_row_that_names_the_file_and_cannot_be_read_is_an_error() {
        let state = ProjectionState::new();
        state.read_model().write(|conn| {
            read_model::put_message(conn, b"key", "room", "broken", 1, b"\xffnot a record /uploads/a.png")
        }).unwrap();
        assert!(MessagesProjection::live_messages_naming_uploads(&state, &names("a.png"), "").is_err());
        assert!(!MessagesProjection::live_messages_naming_uploads(&state, &names("b.png"), "").unwrap()[0]);
    }
}
