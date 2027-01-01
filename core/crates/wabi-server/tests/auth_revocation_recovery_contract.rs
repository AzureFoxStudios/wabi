//! Ordered denials must survive migration, replay and failed durable writes.
//! This fixture is not a complete instance checkpoint or promotion proof.
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use serde_json::json;
use std::{path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    adapter::WdbAdapter,
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::auth_revocations::{Delta, Operation, EVENT, INDEX, READY, STREAM},
    command::{CommandCommit, EventToWrite},
};

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "auth-revocation-recovery-fixture-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "fixture-site".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: path.join("blacklist.txt").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

#[tokio::test]
async fn migration_and_new_denials_survive_event_replay_despite_a_stale_sidecar() {
    let directory = tempfile::tempdir().unwrap();
    let now = chrono::Utc::now().timestamp().max(1000) as u64;
    let legacy = json!({ "epoch":now-500, "jtis":{"stolen":u64::MAX}, "users":[7],
        "user_iat_revoked":{"8":now}, "user_jti_exemptions":{"8":["own"]} });
    let file = directory.path().join("revocations.json");
    std::fs::write(&file, legacy.to_string()).unwrap();
    let state = AppState::new(config(directory.path())).await.unwrap();
    assert!(state.is_token_revoked("stolen", 9, now as i64).await);
    assert!(state.is_token_revoked("ordinary", 7, now as i64).await);
    assert!(state.is_token_revoked("other", 8, now as i64 - 20).await);
    assert!(!state.is_token_revoked("own", 8, now as i64 - 20).await);
    state
        .revoke_user_other_sessions(8, "changed")
        .await
        .unwrap();
    state.clear_legacy_user_revocation(7).await.unwrap();
    state
        .revoke_token_with_exp("later-stolen".into(), i64::MAX)
        .await
        .unwrap();
    state
        .revoke_token_with_exp("later-stolen".into(), 1)
        .await
        .unwrap();
    assert_eq!(
        state.revocations.read().await.jtis["later-stolen"],
        i64::MAX as u64
    );
    let floor = state.revocations.read().await.user_iat_revoked[&8];
    assert!(!state.is_token_revoked("changed", 8, now as i64 - 20).await);
    assert!(state.is_token_revoked("own", 8, now as i64 - 20).await);
    assert!(!state.is_token_revoked("ordinary", 7, now as i64).await);
    let commit = state.wdb.engine().applied_commit_seq();
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        legacy.to_string(),
        "canonical writes leave legacy import source unchanged"
    );
    drop(state);
    let stopped = writer_drain::wait_for_stopped_engine(&directory.path().join("wabidb")).await;
    std::fs::write(&file, "stale and malformed legacy file after migration").unwrap();
    drop(stopped);
    let reopened = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert_eq!(
        reopened.wdb.engine().applied_commit_seq(),
        commit,
        "no second import of the stale file"
    );
    assert_eq!(
        reopened.revocations.read().await.user_iat_revoked[&8],
        floor
    );
    assert!(
        reopened
            .is_token_revoked("later-stolen", 9, now as i64)
            .await
    );
    assert!(reopened.is_token_revoked("own", 8, now as i64 - 20).await);
    assert!(
        !reopened
            .is_token_revoked("changed", 8, now as i64 - 20)
            .await
    );
    assert!(!reopened.is_token_revoked("ordinary", 7, now as i64).await);
    reopened.revoke_all_tokens().await.unwrap();
    assert!(reopened.is_token_revoked("changed", 8, now as i64).await);
}

#[tokio::test]
async fn concurrent_revocations_keep_all_denials_and_advance_the_same_user_floor() {
    let directory = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(directory.path())).await.unwrap());
    let started_at = chrono::Utc::now().timestamp().max(0) as u64;
    let mut tasks = vec![];
    for n in 0..32 {
        let state = state.clone();
        tasks.push(tokio::spawn(async move {
            state
                .revoke_token_with_exp(format!("stolen-{n}"), i64::MAX)
                .await
                .unwrap();
            state.revoke_user(8).await.unwrap();
        }));
    }
    for task in tasks {
        task.await.unwrap();
    }
    let guards = state.revocations.read().await;
    assert_eq!(guards.jtis.len(), 32);
    let floor = guards.user_iat_revoked[&8];
    assert!(floor >= started_at + 32);
    drop(guards);
    let commit = state.wdb.engine().applied_commit_seq();
    drop(state);
    let reopened = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert_eq!(reopened.wdb.engine().applied_commit_seq(), commit);
    assert_eq!(reopened.revocations.read().await.jtis.len(), 32);
    assert_eq!(
        reopened.revocations.read().await.user_iat_revoked[&8],
        floor
    );
}

#[tokio::test]
async fn a_fenced_writer_does_not_publish_memory_denials_or_acknowledge_logout() {
    let directory = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(directory.path())).await.unwrap());
    let uid = state
        .wdb
        .create_user("member", None, "fixture-hash")
        .await
        .unwrap();
    let now = chrono::Utc::now().timestamp();
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: "member".into(),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: "logout-fixture".into(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let before = state.wdb.engine().applied_commit_seq();
    state.wdb.engine().fence_local_writer().await.unwrap();
    let response = app
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/auth/logout")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let payload: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_ne!(payload.get("success"), Some(&json!(true)));
    assert!(state.revoke_user(uid as i64).await.is_err());
    assert!(state
        .revoke_user_other_sessions(uid as i64, "own")
        .await
        .is_err());
    assert!(state.revoke_all_tokens().await.is_err());
    assert_eq!(state.wdb.engine().applied_commit_seq(), before);
    assert!(state.revocations.read().await.jtis.is_empty());
    assert!(state.revocations.read().await.user_iat_revoked.is_empty());
    assert_eq!(state.revocations.read().await.epoch, 0);
}

#[tokio::test]
async fn invalid_legacy_revocations_refuse_startup_instead_of_resetting_security() {
    for value in [
        "broken json",
        "{\"jtis\":true}",
        "{\"unknownSecurityField\":[]}",
    ] {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("revocations.json");
        std::fs::write(&file, value).unwrap();
        let error = AppState::new(config(directory.path())).await.err().unwrap();
        assert!(error
            .to_string()
            .contains("invalid legacy session revocations"));
        assert_eq!(std::fs::read_to_string(file).unwrap(), value);
    }
}

#[tokio::test]
async fn an_interrupted_batched_import_resumes_without_exposing_partial_denials() {
    let directory = tempfile::tempdir().unwrap();
    let now = chrono::Utc::now().timestamp();
    let jtis: serde_json::Map<String, serde_json::Value> = (0..1100)
        .map(|n| (format!("legacy-{n}"), json!(i64::MAX)))
        .collect();
    std::fs::write(
        directory.path().join("revocations.json"),
        json!({
            "epoch":0,"jtis":jtis,"users":[7]
        })
        .to_string(),
    )
    .unwrap();
    let db = WdbAdapter::open(&directory.path().join("wabidb"))
        .await
        .unwrap();
    db.engine()
        .run_command(CommandCommit {
            caller_user_id: 0,
            command_name: "partial_auth_import".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            events: vec![EventToWrite {
                stream_id: STREAM.into(),
                event_type: EVENT.into(),
                payload: serde_json::to_vec(&Delta {
                    schema_version: 1,
                    migration: true,
                    operations: vec![Operation::Token {
                        jti: "legacy-0".into(),
                        expires_at: i64::MAX as u64,
                    }],
                })
                .unwrap(),
            }],
        })
        .await
        .unwrap();
    assert!(db.engine().projection_state().get(INDEX, READY).unwrap().is_none());
    drop(db);
    let state = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert_eq!(state.revocations.read().await.jtis.len(), 1100);
    assert!(state.is_token_revoked("legacy-0", 9, now).await);
    assert!(state.is_token_revoked("legacy-1099", 9, now).await);
    assert!(state.is_token_revoked("unlisted", 7, now).await);
    assert!(state
        .wdb
        .engine()
        .projection_state()
        .get(INDEX, READY).unwrap()
        .is_some());
}

#[tokio::test]
async fn cancellation_after_admission_cannot_strand_a_committed_denial_outside_the_auth_view() {
    let directory = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(directory.path())).await.unwrap());
    let held = state.revocations.write().await;
    let request_state = state.clone();
    let caller = tokio::spawn(async move {
        request_state
            .revoke_token_with_exp("cancelled-caller".into(), i64::MAX)
            .await
    });
    // The owned worker has been created but cannot acquire its auth-view guard.
    // This proves cancellation occurs after admission, independent of timing.
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while Arc::strong_count(&state.revocations) < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    drop(held);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if state
                .revocations
                .read()
                .await
                .jtis
                .contains_key("cancelled-caller")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(
        state
            .is_token_revoked("cancelled-caller", 9, chrono::Utc::now().timestamp())
            .await
    );
    assert!(state
        .wdb
        .engine()
        .projection_state()
        .get(INDEX, b"token:cancelled-caller").unwrap()
        .is_some());
    drop(state);
    let reopened = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert!(
        reopened
            .is_token_revoked("cancelled-caller", 9, chrono::Utc::now().timestamp())
            .await
    );
}

/// Owner's answer 42: a plain restore or `rotate-signing-key` leaves a marker,
/// and the next start signs everyone out through the global floor before it
/// serves, whatever the marker is. One it cannot remove refuses the start
/// instead of being skipped or applied at every start.
#[cfg(unix)]
#[tokio::test]
async fn a_restore_sign_out_marker_is_applied_once_and_never_skipped() {
    use wabi_server::instance_archive::RESTORE_SIGN_OUT_MARKER;
    let directory = tempfile::tempdir().unwrap();
    let marker = directory.path().join(RESTORE_SIGN_OUT_MARKER);
    let earlier = chrono::Utc::now().timestamp() - 10;
    let state = AppState::new(config(directory.path())).await.unwrap();
    assert!(!state.is_token_revoked("before-restore", 8, earlier).await);
    drop(state);
    drop(writer_drain::wait_for_stopped_engine(&directory.path().join("wabidb")).await);

    // A symlink is not trusted as a file, and not ignored either: everyone is
    // signed out, the link goes, and what it pointed at is untouched.
    let elsewhere = directory.path().join("unrelated");
    std::fs::write(&elsewhere, "keep").unwrap();
    std::os::unix::fs::symlink(&elsewhere, &marker).unwrap();
    let state = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert!(state.is_token_revoked("before-restore", 8, earlier).await);
    assert!(std::fs::symlink_metadata(&marker).is_err());
    assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), "keep");
    let epoch = state.revocations.read().await.epoch;
    drop(state);
    drop(writer_drain::wait_for_stopped_engine(&directory.path().join("wabidb")).await);

    // Without a marker the next start writes no new floor.
    let state = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert_eq!(state.revocations.read().await.epoch, epoch);
    drop(state);
    drop(writer_drain::wait_for_stopped_engine(&directory.path().join("wabidb")).await);

    // A marker that cannot be removed refuses the start.
    std::fs::create_dir(&marker).unwrap();
    let refused = writer_drain::app_state(&config(directory.path())).await.err().unwrap();
    assert!(format!("{refused:#}").contains(RESTORE_SIGN_OUT_MARKER), "{refused:#}");
    assert!(marker.is_dir());
}

/// Gives the last change in a file of the older version's index another time.
fn last_change_at(index: &Path, seconds: i64) {
    let crc32c = |bytes: &[u8]| {
        let bit = |crc: u32, _| (crc >> 1) ^ (0x82f6_3b78 * (crc & 1));
        !bytes.iter().fold(!0, |crc, byte| (0..8).fold(crc ^ u32::from(*byte), bit))
    };
    let mut bytes = std::fs::read(index).unwrap();
    // A head of 16 bytes, then for each change its length, the change and its checksum. The
    // time comes after the number.
    let (mut at, mut last) = (16, 0..0);
    while at < bytes.len() {
        let length = u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        last = at + 4..at + 4 + length;
        at = last.end + 4;
    }
    assert_eq!(bytes[last.end..], crc32c(&bytes[last.clone()]).to_le_bytes());
    bytes[last.start + 8..last.start + 16].copy_from_slice(&(seconds * 1_000_000).to_le_bytes());
    let checksum = crc32c(&bytes[last.clone()]).to_le_bytes();
    bytes[last.end..].copy_from_slice(&checksum);
    std::fs::write(index, bytes).unwrap();
}

/// When changes were lost while the data of an older version came over, one of them can have
/// been a new password: everybody signs in again, once. Also whoever signed in later than it
/// is now by the clock of this computer, which can be behind.
#[tokio::test]
async fn a_move_with_losses_signs_everybody_out_once() {
    fn copy(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let (path, target) = { let entry = entry.unwrap(); (entry.path(), to.join(entry.file_name())) };
            if path.is_dir() { copy(&path, &target) } else { std::fs::copy(&path, &target).map(drop).unwrap() }
        }
    }
    const ACCEPT: &str = wabidb::engine::ACCEPT_MISSING_CHANGES;
    let directory = tempfile::tempdir().unwrap();
    let database = directory.path().join("wabidb");
    copy(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../wabidb/tests/fixtures/before_sqlite/cut_off"), &database);
    std::fs::write(database.join("root_key"), format!("{}\n", hex::encode([0x42; 32]))).unwrap();
    // The log is not whole, and the saved tables that had the missing part are gone.
    std::fs::remove_dir_all(database.join("projections")).unwrap();
    std::fs::remove_file(database.join("global/commit-index/00000001.widx")).unwrap();
    let later = chrono::Utc::now().timestamp() + 3600;
    last_change_at(&database.join("global/commit-index/00000003.widx"), later);

    let refused = writer_drain::app_state(&config(directory.path())).await.err().unwrap();
    assert!(format!("{refused:#}").contains(ACCEPT), "{refused:#}");
    drop(writer_drain::wait_for_stopped_engine(&database).await);

    std::env::set_var(ACCEPT, "yes");
    let state = writer_drain::app_state(&config(directory.path())).await;
    std::env::remove_var(ACCEPT);
    let state = state.unwrap();
    assert!(state.is_token_revoked("from before", 8, later - 1).await);
    assert!(!directory.path().join(wabi_server::instance_archive::RESTORE_SIGN_OUT_MARKER).exists());
    let epoch = state.revocations.read().await.epoch;
    drop(state);
    drop(writer_drain::wait_for_stopped_engine(&database).await);

    let state = writer_drain::app_state(&config(directory.path())).await.unwrap();
    assert_eq!(state.revocations.read().await.epoch, epoch, "once is enough");
}
