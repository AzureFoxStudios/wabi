//! One large event must not keep a server from starting again after a power cut. The log
//! keeps an event as JSON numbers, so a shared file takes about 4.5 times its size there.

use std::path::Path;

use crate::crypto::bootstrap::BootstrapSource;
use crate::engine::{WabiDbConfig, WabiDbEngine};
use crate::error::{Result, WabiError};
use crate::format::record::{RecordKind, MAX_PAYLOAD_LEN};
use crate::projections::workspace::{self, WorkspaceRecord};
use crate::sequencer::types::{CommandCommit, CommandOutcome, EventToWrite};

async fn open(path: &Path) -> WabiDbEngine {
    let mut config = WabiDbConfig::new(path.into(), BootstrapSource::Provided([0x5A; 32]));
    config.allow_init = true;
    WabiDbEngine::open(config).await.unwrap()
}

/// Saves these files in one command.
async fn save(engine: &WabiDbEngine, files: &[(String, Vec<u8>)]) -> Result<CommandOutcome> {
    let mut events = Vec::new();
    for (key, plaintext) in files {
        let stream_id = format!("workspace:{key}");
        engine.get_or_create_stream_key(&stream_id).await?;
        events.push(EventToWrite {
            stream_id,
            stream_kind: 6,
            event_type: workspace::EVENT.into(),
            record_kind: RecordKind::Event,
            plaintext: plaintext.clone(),
        });
    }
    engine
        .run_command(CommandCommit {
            room_owner_precondition: None,
            caller_user_id: 1,
            caller_device_id: "test".into(),
            command_name: workspace::EVENT.into(),
            idempotency_key: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events,
        })
        .await
}

/// A shared file of that many bytes as the server stores it: in base64, inside a JSON record.
fn shared_file(bytes: usize) -> (String, Vec<u8>) {
    let letters = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let text: String = letters.iter().cycle().take(bytes / 3 * 4).map(|&b| char::from(b)).collect();
    let key = format!("artifact:{bytes}");
    let row = WorkspaceRecord {
        schema: 1,
        key: key.clone(),
        revision: 1,
        owner_user_id: 1,
        value: serde_json::json!({ "checkpoint": text }),
    };
    (key, serde_json::to_vec(&row).unwrap())
}

/// The path and length of every file below a folder.
fn files_below(folder: &Path) -> Vec<(std::path::PathBuf, u64)> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            found.extend(files_below(&entry.path()));
        } else {
            found.push((entry.path(), entry.metadata().unwrap().len()));
        }
    }
    found.sort();
    found
}

/// Sizes around the old limit, which was reached at about 3.7 MB, and the largest file
/// people can share. What a killed process leaves is what the system has while it runs:
/// every confirmed byte, and no snapshot from a stop, so the next start reads the log.
#[tokio::test]
async fn a_large_shared_file_is_there_after_a_power_cut() {
    let running = tempfile::tempdir().unwrap();
    let engine = open(running.path()).await;
    let files = [3_900_000, 5_200_000, 12_000_000].map(shared_file);
    for file in &files {
        save(&engine, std::slice::from_ref(file)).await.unwrap();
    }
    let left = tempfile::tempdir().unwrap();
    super::pre_versioning_fixture::copy_dir(running.path(), left.path());
    let large = files_below(&left.path().join("streams"))
        .iter()
        .filter(|(_, length)| *length > 16 * 1024 * 1024)
        .count();
    assert_eq!(large, files.len(), "every one of them has to be above the old limit");

    let again = open(left.path()).await;
    for (key, saved) in &files {
        let row = again.projection_state().get(workspace::INDEX, key.as_bytes());
        assert!(row.is_some_and(|row| row == *saved), "{key} is not what was saved");
    }
}

/// Also when a small event stands before it in the same command.
#[tokio::test]
async fn an_event_no_start_could_read_is_refused_before_a_byte_is_written() {
    let dir = tempfile::tempdir().unwrap();
    let engine = open(dir.path()).await;
    let [first, second] = [30, 60].map(shared_file);
    save(&engine, std::slice::from_ref(&first)).await.unwrap();
    let too_large = ("artifact:too-large".to_string(), vec![b'~'; MAX_PAYLOAD_LEN as usize / 4]);
    let log = || (files_below(&dir.path().join("streams")), files_below(&dir.path().join("global")));
    let before = log();
    let refused = save(&engine, &[second.clone(), too_large]).await;
    assert!(matches!(refused, Err(WabiError::Validation { .. })), "{refused:?}");
    assert_eq!(log(), before);

    save(&engine, std::slice::from_ref(&second)).await.unwrap();
    for (key, saved) in [first, second] {
        assert_eq!(engine.projection_state().get(workspace::INDEX, key.as_bytes()), Some(saved));
    }
}
