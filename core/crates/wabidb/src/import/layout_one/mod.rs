//! A database of layout 1, as versions of January 2027 had it.
//!
//! The files of a version with a log are brought into this layout first, and from there they take
//! the same steps as every database of that time ([`super::old_messages::bring_up`]). So this
//! module, and what fills it, stay as they are when the tables of today change: the way out of
//! those files was tried with many hundreds of damaged folders, and it stays the one that was tried.

pub(crate) mod messages;
pub(super) mod rows;

use crate::error::Result;
use crate::store::{self, Opened};
use std::path::Path;

/// Its tables with columns of their own.
///
/// `messages`: the latest version of each message. `key` is the length-prefixed channel id
/// followed by the length-prefixed message id. The channel is part of the key because very old
/// rooms may share a message id.
///
/// `message_versions`: the same messages in the order they were written. `key` is the
/// length-prefixed channel id, the time it was made and the number of the change (both
/// big-endian), then the length-prefixed message id. An edit or a delete replaces the row, so old
/// text is not kept.
const TABLES: &str = "
CREATE TABLE about (
    name TEXT PRIMARY KEY,
    value NOT NULL
) WITHOUT ROWID;
CREATE TABLE messages (
    key BLOB PRIMARY KEY,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    author_user_id INTEGER NOT NULL,
    record BLOB NOT NULL
) WITHOUT ROWID;
CREATE INDEX messages_by_id ON messages (message_id);
CREATE INDEX messages_by_author ON messages (author_user_id);
CREATE TABLE message_versions (
    key BLOB PRIMARY KEY,
    channel_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    record BLOB NOT NULL
) WITHOUT ROWID;
CREATE INDEX message_versions_by_message ON message_versions (channel_id, message_id);
CREATE TABLE channels (
    key BLOB PRIMARY KEY,
    record BLOB NOT NULL
) WITHOUT ROWID;
CREATE TABLE channel_members (
    key BLOB PRIMARY KEY,
    user_id INTEGER NOT NULL,
    record BLOB NOT NULL
) WITHOUT ROWID;
CREATE INDEX channel_members_by_user ON channel_members (user_id);
CREATE TABLE channel_membership_versions (
    key BLOB PRIMARY KEY,
    record BLOB NOT NULL
) WITHOUT ROWID;
";

/// An empty database of this layout in a new file, for filling it before anybody else knows it.
/// `with_undo`: [`store::ProjectionState::undo`] will be needed.
pub(super) fn make(path: &Path, with_undo: bool) -> Result<Opened> {
    store::make(path, with_undo, TABLES, 1)
}
