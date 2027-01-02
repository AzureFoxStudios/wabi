//! The way back: what is in the database, as the files that the last version with
//! a log starts from ([`read_model`] and [`super::snapshot`]).
//!
//! For a server that has to go back to that version and keep what was written
//! since the move. Its log cannot be made, because the database keeps no old
//! events. That version starts without one when both files end with the same
//! change, and writes down that its log begins there.

use super::{domain_modules, old_messages, read_model, tables_differ, FORUM_VERSION};
use crate::error::{Result, WabiError};
use crate::projections::{deleted_rooms, keep_times, server_notes};
use crate::storage::fsync::fsync_dir_sync;
use crate::store::{self, at_rest, open_to_fill, schema, sql_error, ProjectionState};
use rusqlite::Connection;
use std::io::Write;
use std::path::Path;

/// Tables that no version with a log had. What is in the first two it kept in files beside its
/// data, and the server writes those. It did not note which rooms were deleted.
const ONLY_HERE: [&str; 4] = [keep_times::TABLE, server_notes::TABLE, deleted_rooms::TABLE, deleted_rooms::TO_ERASE];

/// The tables of that version. They stay as they are here when the ones of the
/// database change.
pub(super) const TABLES: &str = "
CREATE TABLE read_model_meta (
    id INTEGER PRIMARY KEY CHECK (id = 0),
    schema_version INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    sync_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE applied_commit_seq (
    projection TEXT PRIMARY KEY,
    seq INTEGER NOT NULL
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

/// Write them into `folder`, which must not exist yet, and compare every row.
/// Returns the number of the last change. No server may have the database open.
/// How long the rooms keep their messages is not in them, and neither is what the
/// server notes for itself ([`crate::projections::server_notes`]): it had both in files of its own, and
/// writes them.
pub(crate) fn write(database: &Path, folder: &Path) -> Result<u64> {
    let (newest, layout) = store::look_at_rest(database, |sql| Ok((schema::read_seq(sql)?, schema::layout_of(sql)?)))?;
    if layout != schema::SCHEMA_VERSION {
        return Err(WabiError::Corrupt {
            location: database.display().to_string(),
            detail: "an earlier version wrote it. Start this version once, stop it, and then try again".into(),
        });
    }
    store::make_new_private_folder(folder)?;
    let Err(error) = write_into(database, folder, newest) else { return Ok(newest) };
    // Half of it is of no use, and everybody who gets at it can read it.
    Err(match std::fs::remove_dir_all(folder) {
        Ok(()) => error,
        Err(left) => WabiError::Corrupt {
            location: folder.display().to_string(),
            detail: format!("{error}. The folder is not complete and could not be deleted ({left}); delete it"),
        },
    })
}

fn write_into(database: &Path, folder: &Path, newest: u64) -> Result<()> {
    let projections = folder.join("projections");
    store::make_new_private_folder(&projections)?;
    let state = store::read_only(database)?;

    messages_and_rooms(database, &read_model::path(folder), newest)?;
    let snapshot = projections.join("snapshot.json");
    every_other_table(&state, &snapshot, newest)?;
    let manifest = serde_json::json!({
        "schema_version": 1,
        "format_version": 1,
        "engine_version": "0.1.0",
        "created_at_micros": super::now_micros(),
        "highest_commit_seq": newest,
    });
    let mut file = store::make_new_private(&folder.join("storage-manifest.json"))?;
    file.write_all(manifest.to_string().as_bytes())?;
    file.sync_all()?;
    fsync_dir_sync(&projections)?;
    fsync_dir_sync(folder)?;

    let other = match tables_differ(&state, &snapshot, |table| !ONLY_HERE.contains(&table))? {
        None => store::look_at_rest(database, |here| difference(here, folder))?,
        some => some,
    };
    match other {
        None => Ok(()),
        Some(difference) => Err(WabiError::Corrupt {
            location: folder.display().to_string(),
            detail: format!("what was written is not what the database holds: {difference}"),
        }),
    }
}

/// The tables that are the same there and here, with all their columns. Messages have another form.
pub(super) const SAME_TABLES: &[read_model::Columns] = read_model::TABLES.split_at(2).1;

/// How what was written differs from the database `here`. `None`: every message says the same,
/// and every other row is the same to the last byte.
fn difference(here: &Connection, folder: &Path) -> Result<Option<String>> {
    let (rows, messages) = read_model::with_old(here, folder, || {
        // In one transaction, or each of the many questions takes and gives back its locks.
        here.execute_batch("BEGIN")?;
        let found = (read_model::tables_differ(here, SAME_TABLES)?, old_messages::difference(here, "old."));
        here.execute_batch("COMMIT")?;
        Ok(found)
    })?;
    Ok(rows.or(messages?))
}

fn messages_and_rooms(database: &Path, target: &Path, newest: u64) -> Result<()> {
    let sql = open_to_fill(target, false)?;
    let run = |text: &str| sql.execute_batch(text).map_err(sql_error);
    sql.execute("ATTACH DATABASE ?1 AS here", [at_rest(database)?]).map_err(sql_error)?;
    run("BEGIN")?;
    run(TABLES)?;
    for (table, columns) in SAME_TABLES {
        let columns = columns.join(", ");
        run(&format!("INSERT INTO main.{table} ({columns}) SELECT {columns} FROM here.{table} ORDER BY key"))?;
    }
    store::look_at_rest(database, |here| old_messages::write(here, &sql))?;
    let (layout, generation) = (read_model::LAYOUT, *read_model::GENERATIONS.end());
    run(&format!(
        "INSERT INTO read_model_meta (id, schema_version, generation) VALUES (0, {layout}, {generation}); \
         INSERT INTO applied_commit_seq (projection, seq) \
         VALUES ('messages', {newest}), ('channels', {newest}), ('channel_members', {newest}); \
         COMMIT; DETACH DATABASE here"
    ))?;
    drop(sql);
    std::fs::File::options().write(true).open(target)?.sync_all()?;
    Ok(())
}

fn every_other_table(state: &ProjectionState, target: &Path, newest: u64) -> Result<()> {
    let mut out = std::io::BufWriter::with_capacity(1 << 18, store::make_new_private(target)?);
    let modules = serde_json::to_string(&domain_modules::versions(state)?).expect("names and numbers");
    write!(
        out,
        r#"{{"watermark":{newest},"domains":{modules},"core_projections":{{"forum":{{"version":{FORUM_VERSION}}}}},"indexes":["#
    )?;
    // The rows come table after table.
    let mut table = String::new();
    state.for_each_index_row(|name, key, value| {
        if ONLY_HERE.contains(&name) {
            return Ok(true);
        }
        if name != table {
            let before = if table.is_empty() { "" } else { "]]," };
            // The name of a table has nothing that JSON would write differently.
            write!(out, r#"{before}["{name}",["#)?;
            name.clone_into(&mut table);
        } else {
            out.write_all(b",")?;
        }
        write!(out, r#"{{"key":"{}","value":"{}"}}"#, hex::encode(key), hex::encode(value))?;
        Ok(true)
    })?;
    out.write_all(if table.is_empty() { b"]}" } else { b"]]]}" })?;
    out.into_inner().map_err(std::io::IntoInnerError::into_error)?.sync_all()?;
    Ok(())
}
