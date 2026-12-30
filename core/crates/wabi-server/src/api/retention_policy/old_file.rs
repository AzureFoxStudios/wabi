//! What versions before layout 2 of the database kept in `channel_retention.json`.
//! It is read once, when it moves into the database, and never again. It is written
//! for whoever goes back to such a version.

use std::{collections::BTreeMap, path::Path};
use serde::{Deserialize, Serialize};
use wabidb::projections::keep_times::{canonical_label, KeepTime, RoomTimes};

pub const FILE: &str = "channel_retention.json";

const DAMAGED: &str = "Retention policy could not be read. Preserve channel_retention.json and restore it from a matching backup; do not delete it to resume startup.";

#[derive(Default, Serialize, Deserialize)]
struct OldFile {
    /// Room -> its time.
    channels: BTreeMap<String, String>,
    /// Room -> every time it had, when it had more than one.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    epochs: BTreeMap<String, Vec<KeepTime>>,
    /// Breakout room -> the voice room whose time it takes on.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    follows: BTreeMap<String, String>,
}

/// Without the file nobody gave a room a time. One that cannot be read is an error:
/// a room that keeps everything would be one that keeps a day.
pub(super) fn read(data_dir: &str) -> anyhow::Result<BTreeMap<String, RoomTimes>> {
    let bytes = match std::fs::read(Path::new(data_dir).join(FILE)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(_) => anyhow::bail!(DAMAGED),
    };
    let OldFile { channels, mut epochs, follows } = serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!(DAMAGED))?;
    let time = |from_micros, label: &str| {
        canonical_label(label).map(|label| KeepTime { from_micros, label }).ok_or_else(|| anyhow::anyhow!(DAMAGED))
    };
    let mut rooms: BTreeMap<String, RoomTimes> = BTreeMap::new();
    for (room, label) in channels {
        let now = time(0, &label)?;
        let times = match epochs.remove(&room) {
            Some(before) => before.iter().map(|before| time(before.from_micros, &before.label)).collect::<anyhow::Result<Vec<_>>>()?,
            None => vec![now.clone()],
        };
        anyhow::ensure!(!room.trim().is_empty() && times.last().is_some_and(|last| last.label == now.label), DAMAGED);
        rooms.entry(room).or_default().times = times;
    }
    anyhow::ensure!(epochs.is_empty(), DAMAGED);
    for (room, above) in follows {
        rooms.entry(room).or_default().follows = Some(above);
    }
    anyhow::ensure!(rooms.values().all(RoomTimes::is_valid), DAMAGED);
    Ok(rooms)
}

/// Write it into this folder.
pub(super) fn write(folder: &Path, rooms: BTreeMap<String, RoomTimes>) -> std::io::Result<()> {
    let mut file = OldFile::default();
    for (room, row) in rooms {
        if let Some(now) = row.times.last() {
            file.channels.insert(room.clone(), now.label.clone());
        }
        if row.times.len() > 1 {
            file.epochs.insert(room.clone(), row.times);
        }
        if let Some(above) = row.follows {
            file.follows.insert(room, above);
        }
    }
    crate::sidecar_store::write_whole(&folder.join(FILE), &serde_json::to_vec_pretty(&file)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_text(text: &[u8]) -> anyhow::Result<BTreeMap<String, RoomTimes>> {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE), text).unwrap();
        let rooms = read(dir.path().to_str().unwrap());
        assert_eq!(std::fs::read(dir.path().join(FILE)).unwrap(), text, "it stays as it is");
        rooms
    }

    #[test]
    fn everything_an_older_version_wrote_comes_over() {
        let rooms = read_text(br#"{
            "channels": {"day": "24h", "old form": "Never", "changed": "5s", "breakout": "5s"},
            "epochs": {"changed": [{"fromMicros": 0, "label": "forever"}, {"fromMicros": 7, "label": "5s"}]},
            "follows": {"breakout": "changed", "never set": "changed"}
        }"#).unwrap();
        let times = |of: &[(i64, &str)]| of.iter().map(|&(from_micros, label)| KeepTime { from_micros, label: label.into() }).collect();
        let row = |of: &[(i64, &str)], follows: Option<&str>| RoomTimes { times: times(of), follows: follows.map(String::from) };
        let expected = [
            ("breakout", row(&[(0, "5s")], Some("changed"))),
            ("changed", row(&[(0, "forever"), (7, "5s")], None)),
            ("day", row(&[(0, "24h")], None)),
            ("never set", row(&[], Some("changed"))),
            ("old form", row(&[(0, "forever")], None)),
        ];
        assert_eq!(rooms, expected.map(|(room, row)| (room.to_owned(), row)).into());
        // And goes back with whoever goes back.
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), rooms.clone()).unwrap();
        assert_eq!(read(dir.path().to_str().unwrap()).unwrap(), rooms);
        write(dir.path(), BTreeMap::new()).unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join(FILE)).unwrap().split_whitespace().collect::<String>(), r#"{"channels":{}}"#);
        // Before there were epochs and breakout rooms.
        assert_eq!(read_text(br#"{"channels":{}}"#).unwrap(), BTreeMap::new());
        assert_eq!(read(tempfile::tempdir().unwrap().path().to_str().unwrap()).unwrap(), BTreeMap::new());
    }

    #[test]
    fn a_damaged_file_is_an_error_and_not_an_empty_one() {
        for text in [
            "", "{", "{}", "null", r#"{"channels":{"room":"unknown"}}"#, r#"{"channels":{"room":"0s"}}"#, r#"{"channels":{" ":"5s"}}"#,
            r#"{"channels":{"room":"5s"},"epochs":{"room":[]}}"#,
            r#"{"channels":{"room":"5s"},"epochs":{"room":[{"fromMicros":1,"label":"5s"}]}}"#,
            r#"{"channels":{"room":"5s"},"epochs":{"room":[{"fromMicros":0,"label":"forever"}]}}"#,
            r#"{"channels":{"room":"5s"},"epochs":{"room":[{"fromMicros":0,"label":"forever"},{"fromMicros":0,"label":"5s"}]}}"#,
            r#"{"channels":{},"epochs":{"room":[{"fromMicros":0,"label":"5s"}]}}"#,
        ] {
            assert!(read_text(text.as_bytes()).is_err(), "{text}");
        }
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(FILE)).unwrap();
        assert!(read(dir.path().to_str().unwrap()).is_err());
    }
}
