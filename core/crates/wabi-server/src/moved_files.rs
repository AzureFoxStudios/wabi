//! Small files of older versions whose content is in the database now
//! (`wabidb::projections::server_notes`).
//!
//! Each of them is read once, at the first start of a version that has its content in the
//! database, and stays where it is. Until that is done nobody gets an answer from it, not
//! even "there is nothing": whoever asks takes the strict side. It is written again for
//! somebody who goes back to an older version.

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
    let tables = database.is_file().then(|| wabidb::inspect::tables(database)).transpose();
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
            let documents = match read(data_dir, file)? {
                None if (file.is_missed)(tables)? => {
                    seen.misses(file.name);
                    continue;
                }
                documents => documents.unwrap_or_default(),
            };
            bring(wdb, file, documents).await?;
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
    let documents = read(data_dir, file)?;
    seen.go_on_without(name)?;
    if let Err(error) = bring(wdb, file, documents.unwrap_or_default()).await {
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

async fn bring(wdb: &WdbAdapter, file: &MovedFile, documents: Documents) -> wabidb::error::Result<()> {
    let now = chrono::Utc::now().timestamp_micros();
    let mut lists: BTreeMap<&str, BTreeMap<String, Value>> = file.lists.iter().map(|list| (*list, BTreeMap::new())).collect();
    for ((list, key), document) in documents {
        lists.entry(list).or_default().insert(key, document);
    }
    // All lists of the file in one change.
    let events = lists.into_iter().map(|(list, documents)| server_notes::take_over(list, documents, now)).collect();
    wdb.save_notes(0, "take_over_a_file", events).await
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
