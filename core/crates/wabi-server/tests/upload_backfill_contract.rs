use std::{path::Path, process::Command, time::Duration};
use wabi_server::{
    adapter::WdbAdapter,
    upload_registry::{UploadKind, UploadRegistry},
};
use wabidb::projections::upload_assets;

async fn run_backfill(data: &Path, uploads: &Path, apply: bool) -> std::process::Output {
    // Dropping the adapter stops admission, but disk writers retain ownership
    // while draining. Let them run on this test's current-thread runtime and
    // prove the persistent lock is free before a blocking stopped-only CLI.
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(data.join("wabidb/.lock"))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if fs4::fs_std::FileExt::try_lock_exclusive(&lock).unwrap() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("background writers must release ownership before stopped backfill");
    drop(lock);

    let mut command = Command::new(env!("CARGO_BIN_EXE_wabi-upload-backfill"));
    command
        .arg("--data-dir")
        .arg(data)
        .arg("--uploads-dir")
        .arg(uploads);
    if apply {
        command.arg("--apply");
    }
    command.output().unwrap()
}

#[tokio::test]
async fn stopped_backfill_previews_commits_and_refuses_fenced_data() {
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let uploads = tmp.path().join("uploads");
    std::fs::create_dir_all(&uploads).unwrap();
    let adapter = open_released(&data.join("wabidb")).await;
    let registry = UploadRegistry::new_persistent(&data).unwrap();
    registry
        .record(
            "legacy.bin",
            "legacy.bin",
            None,
            Some(7),
            UploadKind::Attachment,
            6,
        )
        .await
        .unwrap();
    std::fs::write(uploads.join("legacy.bin"), b"legacy").unwrap();
    drop(adapter);

    let preview = run_backfill(&data, &uploads, false).await;
    assert!(
        preview.status.success(),
        "{}",
        String::from_utf8_lossy(&preview.stderr)
    );
    let preview_json: serde_json::Value = serde_json::from_slice(&preview.stdout).unwrap();
    assert_eq!(preview_json["applied"], false);
    assert_eq!(preview_json["report"]["eligible"], 1);
    assert_eq!(preview_json["report"]["committed"], 0);
    let adapter = open_released(&data.join("wabidb")).await;
    assert!(adapter
        .engine()
        .projection_state()
        .get(upload_assets::INDEX, b"legacy.bin").unwrap()
        .is_none());
    drop(adapter);

    let applied = run_backfill(&data, &uploads, true).await;
    assert!(
        applied.status.success(),
        "{}",
        String::from_utf8_lossy(&applied.stderr)
    );
    let applied_json: serde_json::Value = serde_json::from_slice(&applied.stdout).unwrap();
    assert_eq!(applied_json["report"]["committed"], 1);
    let adapter = open_released(&data.join("wabidb")).await;
    assert!(adapter
        .engine()
        .projection_state()
        .get(upload_assets::INDEX, b"legacy.bin").unwrap()
        .is_some());
    drop(adapter);

    std::fs::write(data.join("wabidb/writer-fenced-v1"), b"fenced\n").unwrap();
    let fenced = run_backfill(&data, &uploads, true).await;
    assert!(!fenced.status.success());
    assert!(String::from_utf8_lossy(&fenced.stderr).contains("refusing to backfill"));
}

/// Open the adapter once a previous one on the same directory has released the
/// engine's advisory lock (dropping an adapter does not wait for the engine to
/// stop). Retries only on `AlreadyRunning`, every 10 ms, for up to 5 s.
async fn open_released(dir: &std::path::Path) -> wabi_server::adapter::WdbAdapter {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match wabi_server::adapter::WdbAdapter::open(dir).await {
            Err(error)
                if std::time::Instant::now() < deadline
                    && matches!(error, wabidb::error::WabiError::AlreadyRunning) =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await
            }
            other => return other.unwrap(),
        }
    }
}
