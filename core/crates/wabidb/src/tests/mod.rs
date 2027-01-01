//! Tests of the engine as a whole, and what the other tests of this crate
//! share.

#[cfg(target_os = "linux")]
pub(crate) mod fake_disk;
pub mod golden_records;
mod lore_integration;
#[cfg(target_os = "linux")]
mod power_cut;
mod store_flow;

use crate::command::{CommandCommit, EventToWrite};
use crate::engine::{WabiDbConfig, WabiDbEngine};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

pub(crate) const ROOT_KEY: [u8; 32] = [0x42; 32];

pub(crate) fn config(data_dir: &Path) -> WabiDbConfig {
    let mut config = WabiDbConfig::new(data_dir.to_path_buf(), ROOT_KEY);
    config.allow_init = true;
    config
}

/// Dropping the engine is a whole stop: the folder can be opened again right
/// after it.
pub(crate) async fn open(data_dir: &Path) -> WabiDbEngine {
    WabiDbEngine::open(config(data_dir)).await.unwrap()
}

pub(crate) fn event(event_type: &str, stream_id: &str, payload: Vec<u8>) -> EventToWrite {
    EventToWrite { stream_id: stream_id.into(), event_type: event_type.into(), payload }
}

pub(crate) fn command(events: Vec<EventToWrite>) -> CommandCommit {
    CommandCommit {
        caller_user_id: 1,
        command_name: "test".into(),
        idempotency_key: None,
        room_owner_precondition: None,
        events,
        essential: true,
    }
}

/// Every file below `folder` that has `text` in it.
pub(crate) fn files_with(folder: &Path, text: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files_with(&path, text));
        } else if contains(&std::fs::read(&path).unwrap(), text.as_bytes()) {
            found.push(path);
        }
    }
    found
}

/// Text that [`numbers_in`] finds again.
pub(crate) fn numbered(n: usize) -> String {
    format!("<{n:05}>").repeat(1 + n % 90)
}

/// The numbers of all texts that are in the files of a folder, without the folders in it.
pub(crate) fn numbers_in(folder: &Path) -> BTreeSet<usize> {
    let mut found = BTreeSet::new();
    for path in std::fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().path()).filter(|path| path.is_file()) {
        for window in std::fs::read(path).unwrap().windows(7) {
            if let [b'<', digits @ .., b'>'] = window {
                found.extend(std::str::from_utf8(digits).ok().and_then(|digits| digits.parse::<usize>().ok()));
            }
        }
    }
    found
}

fn contains(bytes: &[u8], wanted: &[u8]) -> bool {
    bytes.windows(wanted.len()).any(|window| window == wanted)
}
