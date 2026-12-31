//! Small files of older versions whose content is in the database now
//! (`wabidb::projections::server_notes`).
//!
//! Each of them is read once, at the first start of a version that has its content in the
//! database. Until that is done nobody gets an answer from it, not even "there is nothing":
//! whoever asks takes the strict side. It stays where it is until the server has run on ten
//! different days ([`forget`]), and is written again for somebody who goes back to an older
//! version.

use crate::{adapter::WdbAdapter, seen_files::SeenFiles};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path};
use wabidb::{projections::server_notes, store::ProjectionState};

/// Documents by their list and their key in it.
pub(crate) type Documents = BTreeMap<(&'static str, String), Value>;

pub(crate) struct MovedFile {
    pub name: &'static str,
    /// Where its content is now.
    pub lists: &'static [&'static str],
    /// The documents in it. An error quotes nothing from it.
    pub read: fn(&[u8]) -> anyhow::Result<Documents>,
    /// The file again, as an older version reads it.
    pub write: fn(&ProjectionState) -> wabidb::error::Result<Vec<u8>>,
    /// The database shows that there has to be one.
    pub is_missed: fn(&ProjectionState) -> wabidb::error::Result<bool>,
    /// A server without it is right when this is so.
    pub right_when: &'static str,
    /// Set what the file should say and does not to its strict side, and tell the operator.
    pub complete: fn(&ProjectionState, &mut Documents, Found) -> wabidb::error::Result<Option<String>>,
}

/// What became of the file whose content comes into the database.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Found {
    /// It is there. It can still be a new one in the place of one that was lost: an older
    /// version takes a missing file for "nothing was ever set" and begins again.
    There,
    /// It is gone, and a version that had it ran here, or the owner goes on without it.
    Lost,
    /// Nobody can tell that there ever was one.
    Never,
}

const FILES: &[MovedFile] = &[crate::api::e2ee::OLD_FILE, crate::conversation_hidden::OLD_FILE];

fn read(data_dir: &str, file: &MovedFile) -> anyhow::Result<Option<Documents>> {
    let path = Path::new(data_dir).join(file.name);
    let found = match std::fs::read(&path) {
        Ok(bytes) => (file.read)(&bytes).map(Some),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    };
    found.map_err(|error| crate::small_files::stops_the_start(file.name, &path, error))
}

fn is_here(tables: &ProjectionState, file: &MovedFile) -> wabidb::error::Result<bool> {
    for list in file.lists {
        if !server_notes::are_here(tables, list)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Before the database is opened: whether this start can read what it will bring over. After
/// that an older version could not open the database any more.
pub fn look(data_dir: &str, database: &Path) -> anyhow::Result<()> {
    // An empty file is what a start leaves that was cut off before it wrote anything.
    let is_there = std::fs::metadata(database).is_ok_and(|file| file.is_file() && file.len() > 0);
    let tables = is_there.then(|| wabidb::inspect::tables(database)).transpose();
    // What is wrong with the database is said when it is opened.
    let Ok(tables) = tables else { return Ok(()) };
    for file in FILES {
        if !tables.as_ref().is_some_and(|tables| is_here(tables, file).unwrap_or(false)) {
            read(data_dir, file)?;
        }
    }
    Ok(())
}

/// At the start: bring over what is not in the database yet. While a file that was there
/// before is missing nothing is brought over: the owner puts it back, or says that the
/// server goes on without it.
pub async fn take_over(wdb: &WdbAdapter, data_dir: &str, seen: &SeenFiles) -> anyhow::Result<()> {
    for file in FILES {
        let tables = wdb.engine().projection_state();
        if !is_here(tables, file)? {
            seen.not_taken_over(file.name);
            if seen.waits_for(file.name) {
                continue;
            }
            let (documents, found) = match read(data_dir, file)? {
                Some(documents) => (documents, Found::There),
                None if (file.is_missed)(tables)? => {
                    seen.misses(file.name);
                    continue;
                }
                None if !seen.is_from_before => (Documents::new(), Found::Never),
                None => {
                    tell(&format!("{} is not there. That is right when {}", file.name, file.right_when));
                    (Documents::new(), Found::Lost)
                }
            };
            bring(wdb, file, documents, found).await?;
        }
        seen.taken_over(file.name);
    }
    Ok(())
}

/// The owner's word that the server goes on without the file: nothing was in it. When there
/// is one all the same, it holds: an older version ran meanwhile, or somebody put a backup
/// in its place after that. Any other file is only not waited for any more.
pub async fn go_on_without(wdb: &WdbAdapter, data_dir: &str, seen: &SeenFiles, name: &str) -> anyhow::Result<()> {
    let file = match FILES.iter().find(|file| file.name == name) {
        Some(file) if !is_here(wdb.engine().projection_state(), file)? => file,
        _ => return seen.go_on_without(name),
    };
    let (documents, found) = read(data_dir, file)?.map_or((Documents::new(), Found::Lost), |documents| (documents, Found::There));
    seen.go_on_without(name)?;
    if let Err(error) = bring(wdb, file, documents, found).await {
        seen.wait_again(name);
        return Err(error.into());
    }
    seen.taken_over(name);
    Ok(())
}

/// Whether the file of this name, when it is one of these and there, can be read.
pub fn can_be_read(data_dir: &str, name: &str) -> bool {
    FILES.iter().filter(|file| file.name == name).all(|file| read(data_dir, file).is_ok())
}

async fn bring(wdb: &WdbAdapter, file: &MovedFile, mut documents: Documents, found: Found) -> wabidb::error::Result<()> {
    let now = chrono::Utc::now().timestamp_micros();
    let strict = (file.complete)(wdb.engine().projection_state(), &mut documents, found)?;
    let mut lists: BTreeMap<&str, BTreeMap<String, Value>> = file.lists.iter().map(|list| (*list, BTreeMap::new())).collect();
    for ((list, key), document) in documents {
        lists.entry(list).or_default().insert(key, document);
    }
    // All lists of the file in one change.
    let events = lists.into_iter().map(|(list, documents)| server_notes::take_over(list, documents, now)).collect();
    wdb.save_notes(0, "take_over_a_file", events).await?;
    strict.as_deref().map(tell);
    Ok(())
}

/// Delete the files whose content is in the database, `channel_retention.json` too, when the
/// server has run on ten different days since. Until then somebody can go back by hand with
/// them. They still say what people delete meanwhile, so they stay no longer. When one of
/// them changed, somebody put it there: the days begin anew. `day` is the number of today's
/// date. While `may_go` is false the days only run. The answer: whether none is left.
pub async fn forget(wdb: &WdbAdapter, seen: &SeenFiles, day: i64, may_go: bool) -> anyhow::Result<bool> {
    let files = seen.moved_and_still_there();
    let mut as_they_are = Vec::new();
    for file in &files {
        let about = std::fs::metadata(file)?;
        let changed = about.modified()?.duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs());
        let name = file.file_name().unwrap_or(file.as_os_str()).to_string_lossy();
        as_they_are.push(format!("{name} {} {changed}", about.len()));
    }
    if files.is_empty() {
        return Ok(true);
    }
    if !wdb.engine().ran_ten_days_with(as_they_are.join(", "), day).await? || !may_go {
        return Ok(false);
    }
    for file in &files {
        std::fs::remove_file(file)?;
        tracing::info!("{} is deleted: what was in it is in the database", file.display());
    }
    Ok(true)
}

fn tell(what: &str) {
    tracing::warn!("{what}");
    eprintln!("Wabi: {what}.");
}

/// For a version that had them in files (`startup::write_older_files`): write those files
/// into `folder`. Says of each whether it was written: not while this server still waits
/// for it. The database is one that nobody has open.
pub fn write_old_files(database: &Path, folder: &Path) -> anyhow::Result<Vec<(&'static str, bool)>> {
    let tables = wabidb::inspect::tables(database)?;
    let write = |file: &MovedFile| -> anyhow::Result<bool> {
        let here = is_here(&tables, file)?;
        if here {
            crate::sidecar_store::write_whole(&folder.join(file.name), &(file.write)(&tables)?)?;
        }
        Ok(here)
    };
    FILES.iter().map(|file| match write(file) {
        Ok(written) => Ok((file.name, written)),
        Err(error) => Err(error.context(format!("{} cannot be written", file.name))),
    }).collect()
}
