//! Disposable coordinated local boundary. These fixture copies are plaintext,
//! not a shipped encrypted exporter, complete operator inventory or promotion.
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use wabi_server::{
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    instance_checkpoint::{InstanceCheckpointBoundary, StandingStill},
    state::AppState,
    upload_registry::UploadKind,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

fn config(data: &Path, uploads: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: data.to_string_lossy().into_owned(),
        uploads_dir: uploads.to_string_lossy().into_owned(),
        jwt_secret: "checkpoint-fixture-secret-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "checkpoint-site".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data.join("blacklist.txt").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

/// Longer than anything here takes.
const LONG: Duration = Duration::from_secs(30);

/// The files of the running database. A backup gets a copy of the database
/// instead, and no lock.
fn of_the_database(path: &Path) -> bool {
    path.strip_prefix("wabidb").is_ok_and(|inside| {
        let name = inside.to_string_lossy();
        name == ".lock" || name == "copies" || name.starts_with("wabi.sqlite3")
    })
}

fn copy_tree(source: &Path, target: &Path, relative: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let path = relative.join(entry.file_name());
        // Unknown files and directories are copied too.
        if of_the_database(&path) {
            continue;
        }
        let metadata = std::fs::symlink_metadata(entry.path())?;
        let destination = target.join(entry.file_name());
        if metadata.is_dir() {
            copy_tree(&entry.path(), &destination, &path)?;
        } else if metadata.is_file() && !metadata.file_type().is_symlink() {
            std::fs::copy(entry.path(), destination)?;
        } else {
            return Err(std::io::Error::other(
                "fixture tree contains an unsupported file",
            ));
        }
    }
    Ok(())
}

fn inventory(root: &Path) -> BTreeMap<PathBuf, (u64, String)> {
    fn walk(root: &Path, path: &Path, rows: &mut BTreeMap<PathBuf, (u64, String)>) {
        for entry in std::fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            let relative = entry.path().strip_prefix(root).unwrap().to_owned();
            if of_the_database(&relative) {
                continue;
            }
            if entry.file_type().unwrap().is_dir() {
                walk(root, &entry.path(), rows);
            } else {
                let bytes = std::fs::read(entry.path()).unwrap();
                rows.insert(
                    relative,
                    (bytes.len() as u64, hex::encode(Sha256::digest(&bytes))),
                );
            }
        }
    }
    let mut rows = BTreeMap::new();
    walk(root, root, &mut rows);
    rows
}

#[tokio::test]
async fn coordinated_fixture_copy_preserves_matching_database_sidecars_uploads_and_unknown_files() {
    let source = tempfile::tempdir().unwrap();
    let restored = tempfile::tempdir().unwrap();
    let data = source.path().join("data");
    let uploads = source.path().join("outside-data-uploads");
    let state = Arc::new(AppState::new(config(&data, &uploads)).await.unwrap());
    let owner = state
        .wdb
        .create_user("owner", None, "fixture-password-hash")
        .await
        .unwrap();
    state.claim_ownership(owner as i64, "owner").await.unwrap();
    let code = state
        .generate_recovery_codes(owner as i64, 1)
        .await
        .unwrap()
        .remove(0);
    state
        .revoke_token_with_exp(
            "fixture-denied".into(),
            chrono::Utc::now().timestamp() + 3600,
        )
        .await
        .unwrap();
    let channel = state
        .wdb
        .create_channel("Fixture", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, owner, MemberRole::Owner)
        .await
        .unwrap();
    let retained = state
        .wdb
        .send_message(&channel, owner, "retained fixture text", false, &[])
        .await
        .unwrap();
    let deleted = state
        .wdb
        .send_message(&channel, owner, "deleted fixture text", false, &[])
        .await
        .unwrap();
    state.wdb.delete_message(&deleted, owner).await.unwrap();
    for (name, bytes) in [
        ("kept.bin", b"kept bytes".as_slice()),
        ("revoked.bin", b"denied bytes".as_slice()),
    ] {
        state
            .upload_registry
            .publish_bytes(
                &uploads,
                state.wdb.engine(),
                name,
                name,
                Some(channel.clone()),
                Some(wabidb::command::RoomOwnerPrecondition {
                    channel_id: channel.clone(),
                    owner_node_id: state.config.node_id.clone(),
                    expected_epoch: Some(1),
                }),
                Some(owner as i64),
                UploadKind::Attachment,
                bytes,
            )
            .await
            .unwrap();
    }
    state
        .upload_registry
        .revoke_canonical("revoked.bin", state.wdb.engine(), owner)
        .await
        .unwrap();
    std::fs::remove_file(uploads.join("revoked.bin")).unwrap();
    std::fs::create_dir_all(data.join("unknown/empty")).unwrap();
    std::fs::write(data.join("unknown/component.json"), b"{\"fixture\":true}").unwrap();
    std::fs::create_dir_all(uploads.join("unknown")).unwrap();
    std::fs::write(
        uploads.join("unknown/extra.bin"),
        b"opaque upload-tree fixture",
    )
    .unwrap();

    let boundary = InstanceCheckpointBoundary::prepare(state.clone())
        .await
        .unwrap();
    let position = boundary.applied_seq();
    let content = boundary.content_fingerprint().to_owned();
    let copy_data = restored.path().join("data");
    let copy_uploads = restored.path().join("uploads");
    let copied_data = copy_data.clone();
    let copied_uploads = copy_uploads.clone();
    let (source_data, source_uploads) = boundary
        .with_files(LONG, move |frozen| {
            assert_eq!(frozen.applied_seq(), position);
            assert_eq!(frozen.content_fingerprint(), content);
            let data = Path::new(&frozen.state.config.data_dir);
            let uploads = Path::new(&frozen.state.config.uploads_dir);
            let expected_data = inventory(data);
            let expected_uploads = inventory(uploads);
            copy_tree(data, &copied_data, Path::new(""))?;
            copy_tree(uploads, &copied_uploads, Path::new(""))?;
            std::fs::copy(frozen.database(), copied_data.join("wabidb/wabi.sqlite3"))?;
            assert_eq!(inventory(data), expected_data);
            assert_eq!(inventory(uploads), expected_uploads);
            assert_eq!(inventory(&copied_data), expected_data);
            assert_eq!(inventory(&copied_uploads), expected_uploads);
            frozen.check()?;
            Ok((expected_data, expected_uploads))
        })
        .await
        .unwrap()
        .unwrap();
    assert!(!source_data.is_empty() && !source_uploads.is_empty());
    let recovered = AppState::new(config(&copy_data, &copy_uploads))
        .await
        .unwrap();
    assert_eq!(recovered.wdb.engine().applied_commit_seq(), position);
    assert_eq!(*recovered.owner_user_id.read().await, Some(owner as i64));
    assert!(
        recovered
            .is_token_revoked(
                "fixture-denied",
                owner as i64,
                chrono::Utc::now().timestamp()
            )
            .await
    );
    assert!(recovered
        .consume_recovery_code(&code, owner as i64)
        .await
        .unwrap());
    let history = recovered
        .wdb
        .list_messages_typed(&channel, 20)
        .await
        .unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].message_id, retained);
    assert!(recovered.upload_registry.is_revoked("revoked.bin").await);
    assert!(!copy_uploads.join("revoked.bin").exists());
    assert_eq!(
        std::fs::read(copy_uploads.join("kept.bin")).unwrap(),
        b"kept bytes"
    );
    assert!(copy_data.join("unknown/empty").is_dir());
    assert_eq!(
        std::fs::read(copy_uploads.join("unknown/extra.bin")).unwrap(),
        b"opaque upload-tree fixture"
    );
    // Both are isolated fixture Authorities, not a safe promotion. No user
    // endpoint is listening. The source remains usable after its pause.
    state
        .wdb
        .send_message(&channel, owner, "source resumed", false, &[])
        .await
        .unwrap();
    assert_eq!(
        state
            .wdb
            .list_messages_typed(&channel, 20)
            .await
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        recovered
            .wdb
            .list_messages_typed(&channel, 20)
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn cancelling_a_started_copy_caller_keeps_both_guards_until_blocking_work_finishes() {
    let source = tempfile::tempdir().unwrap();
    let copied = tempfile::tempdir().unwrap();
    let state = Arc::new(
        AppState::new(config(
            &source.path().join("data"),
            &source.path().join("uploads"),
        ))
        .await
        .unwrap(),
    );
    let boundary = InstanceCheckpointBoundary::prepare(state.clone())
        .await
        .unwrap();
    let before = boundary.applied_seq();
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let (finished_tx, finished_rx) = tokio::sync::oneshot::channel();
    let target = copied.path().join("data");
    let caller = tokio::spawn(async move {
        boundary
            .with_files(LONG, move |frozen| {
                assert_eq!(frozen.applied_seq(), before);
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                copy_tree(Path::new(&frozen.state.config.data_dir), &target, Path::new(""))?;
                // It is still there, though nobody waits for this any more.
                std::fs::copy(frozen.database(), target.join("wabidb/wabi.sqlite3"))?;
                frozen.check()?;
                finished_tx.send(()).unwrap();
                Ok(())
            })
            .await
            .unwrap()
            .unwrap();
    });
    entered_rx.await.unwrap();
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    let admitted = state.clone();
    let waiting = state.instance_operations.spawn(async move {
        let id = admitted
            .wdb
            .create_user("after-copy", None, "fixture-hash")
            .await
            .unwrap();
        std::fs::write(
            Path::new(&admitted.config.data_dir).join("after-copy.json"),
            b"after",
        )
        .unwrap();
        id
    });
    tokio::time::timeout(Duration::from_secs(3), async {
        while state.instance_operations.waiting_operations() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(state.wdb.engine().applied_commit_seq(), before);
    assert!(!waiting.is_finished());
    release_tx.send(()).unwrap();
    finished_rx.await.unwrap();
    let user = tokio::time::timeout(Duration::from_secs(3), waiting)
        .await
        .unwrap()
        .unwrap();
    assert!(user > 0);
    assert!(state.instance_operations.healthy_for_checkpoint());
    assert!(Path::new(&state.config.data_dir)
        .join("after-copy.json")
        .exists());
    assert!(!copied.path().join("data/after-copy.json").exists());
    assert_eq!(wabidb::inspect::newest_change(&copied.path().join("data/wabidb")).unwrap(), before);
    drop(
        InstanceCheckpointBoundary::prepare(state.clone())
            .await
            .unwrap(),
    );
}

#[tokio::test]
async fn interrupted_application_work_vetoes_a_checkpoint_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(
        AppState::new(config(
            &dir.path().join("data"),
            &dir.path().join("uploads"),
        ))
        .await
        .unwrap(),
    );
    let task = state
        .instance_operations
        .spawn(async { panic!("fixture worker interrupted") });
    assert!(task.await.unwrap_err().is_panic());
    assert!(!state.instance_operations.healthy_for_checkpoint());
    assert!(InstanceCheckpointBoundary::prepare(state.clone())
        .await
        .is_err());
    state.instance_operations.run(async {}).await;
}

#[tokio::test]
async fn an_error_copy_releases_admission_and_an_admitted_controller_refuses_itself() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(
        AppState::new(config(
            &dir.path().join("data"),
            &dir.path().join("uploads"),
        ))
        .await
        .unwrap(),
    );
    state
        .instance_operations
        .run(async {
            assert!(InstanceCheckpointBoundary::prepare(state.clone())
                .await
                .is_err());
        })
        .await;
    let boundary = InstanceCheckpointBoundary::prepare(state.clone())
        .await
        .unwrap();
    let result = boundary
        .with_files(LONG, |_| -> wabidb::error::Result<()> {
            Err(std::io::Error::other("fixture copy refused").into())
        })
        .await
        .unwrap();
    assert!(result.is_err());
    assert!(state.instance_operations.healthy_for_checkpoint());
    drop(
        InstanceCheckpointBoundary::prepare(state.clone())
            .await
            .unwrap(),
    );
}

#[tokio::test]
async fn a_drain_deadline_releases_the_queued_pause_without_interrupting_admitted_work() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(
        AppState::new(config(
            &dir.path().join("data"),
            &dir.path().join("uploads"),
        ))
        .await
        .unwrap(),
    );
    assert!(StandingStill::begin_within(state.clone(), Duration::ZERO).await.is_err());
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let task = state.instance_operations.spawn(async move {
        entered_tx.send(()).unwrap();
        release_rx.await.unwrap();
    });
    entered_rx.await.unwrap();
    let result = StandingStill::begin_within(state.clone(), Duration::from_millis(10)).await;
    assert_eq!(
        result.err().unwrap().to_string(),
        "checkpoint drain deadline elapsed"
    );
    assert!(!task.is_finished());
    assert!(state.instance_operations.healthy_for_checkpoint());
    // New work can enter after the timed-out writer is removed, even though
    // the originally admitted operation is still completing.
    tokio::time::timeout(
        Duration::from_secs(3),
        state.instance_operations.run(async {}),
    )
    .await
    .unwrap();
    release_tx.send(()).unwrap();
    task.await.unwrap();
    let still = async || StandingStill::begin_within(state.clone(), Duration::from_secs(3)).await.unwrap();
    // The copy of the database has a limit of its own, and everybody goes on when
    // it takes too long.
    let result = still().await.copy_database_within(Duration::from_nanos(1)).await;
    assert_eq!(result.err().unwrap().to_string(), "checkpoint database copy deadline elapsed");
    state.wdb.create_user("after-the-limit", None, "fixture-hash").await.unwrap();
    // The one that was given up is still made to its end, and another one waits for
    // that. Nobody stands still for it.
    copy_is_gone(&state).await;
    drop(still().await.copy_database_within(Duration::from_secs(30)).await.unwrap());
}

async fn copy_is_gone(state: &AppState) {
    tokio::time::timeout(LONG, async {
        while !state.wdb.engine().can_make_a_temporary_copy() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

/// A network share that hangs, or a disk that dies. The copy cannot be stopped, but
/// nobody has to wait for it.
#[tokio::test]
async fn everybody_goes_on_when_a_disk_does_not_answer_during_a_backup() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(
        AppState::new(config(&dir.path().join("data"), &dir.path().join("uploads"))).await.unwrap(),
    );
    let boundary = InstanceCheckpointBoundary::prepare(state.clone()).await.unwrap();
    let (answers, disk) = std::sync::mpsc::channel::<()>();
    let (checked, told) = tokio::sync::oneshot::channel();
    let given_up = boundary
        .with_files(Duration::from_millis(50), move |frozen| {
            frozen.check()?;
            disk.recv().unwrap();
            checked.send(frozen.check().unwrap_err().to_string()).unwrap();
            Ok(())
        })
        .await
        .unwrap()
        .unwrap_err()
        .to_string();
    assert!(given_up.contains("a disk did not answer in time"), "{given_up}");
    tokio::time::timeout(LONG, state.instance_operations.run(async {
        state.wdb.create_user("meanwhile", None, "fixture-hash").await.unwrap();
    }))
    .await
    .expect("the server goes on");

    // Every attempt would leave another copy of the database behind.
    let refused = InstanceCheckpointBoundary::prepare(state.clone()).await.err().unwrap().to_string();
    assert!(refused.contains("an earlier copy of the database is still being made or read"), "{refused}");
    assert_eq!(state.instance_operations.waiting_operations(), 0);
    answers.send(()).unwrap();
    assert!(told.await.unwrap().contains("the server went on before everything was copied"));
    copy_is_gone(&state).await;
    drop(InstanceCheckpointBoundary::prepare(state).await.unwrap());
}

/// The copying does not touch the database itself, so nothing has to be repaired.
#[tokio::test]
async fn a_panicking_copy_leaves_the_server_as_it_was() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(
        AppState::new(config(
            &dir.path().join("data"),
            &dir.path().join("uploads"),
        ))
        .await
        .unwrap(),
    );
    let boundary = InstanceCheckpointBoundary::prepare(state.clone())
        .await
        .unwrap();
    let failed = boundary
        .with_files(LONG, |_| -> wabidb::error::Result<()> { panic!("fixture copy panic") })
        .await;
    assert!(failed.unwrap_err().is_panic());
    let copies = dir.path().join("data/wabidb/copies");
    assert_eq!(std::fs::read_dir(&copies).unwrap().count(), 0, "a readable copy was left behind");
    state.wdb.create_user("after-the-panic", None, "fixture-hash").await.unwrap();
    drop(InstanceCheckpointBoundary::prepare(state.clone()).await.unwrap());
}
