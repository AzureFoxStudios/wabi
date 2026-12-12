//! Owner's answer P1 (a), 2026-12-11: "ban + use their resources is on par
//! stealing". While a member is banned from the server, or their account is
//! switched off, the device keys they registered are left off the
//! private-access listener's `--allow` list; lifting the ban brings them back
//! without registering again, and keys.json is never rewritten. The owner's
//! own devices are never cut off this way, and a channel ban or timeout does
//! not cut private access. Two quick re-checks restart the listener at most
//! once.
//!
//! A separate test binary, so its `WABI_TAILCAT_BINARY` changes cannot race
//! the other tailcat test files (the variable is read once, in
//! `TailcatManager::new`). The test holds `ENV_LOCK` for its whole run.
//! Helpers copied from `tailcat_owner_filter_contract.rs`.

#[path = "fixtures/fake_program.rs"]
mod fake_program;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::util::ServiceExt;
use wabidb::engine::wabi_store::WabiStore;

use wabi_server::api::tailcat as api;
use wabi_server::config::{LoreAddonConfig, ServerConfig, ServerRole};
use wabi_server::state::AppState;

static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn test_config(data_dir: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 45455,
        data_dir: data_dir.to_string_lossy().into_owned(),
        uploads_dir: data_dir.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "test-jwt-secret".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "node-test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data_dir
            .join("blacklist.txt")
            .to_string_lossy()
            .into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig {
            enabled: false,
            mode: "sidecar".into(),
            server_url: "lore://localhost:10000".into(),
            binary_path: "lore".into(),
            data_dir: "/var/wabi/lore".into(),
            default_blob_max_size_mb: 1024,
            auto_create_repos: true,
            recordings_channel_name: None,
        },
    }
}

/// Mock `tailcat` (copied from tailcat_private_access_contract.rs): `serve`
/// records its args, writes a fake address blob and sleeps.
fn write_mock_binary(dir: &Path, args_log: &Path) -> PathBuf {
    let path = dir.join("tailcat-mock.sh");
    let script = format!(
        "#!/usr/bin/env bash\n\
if [ \"$1\" = \"version\" ]; then echo \"v0.4.0-mock\"; exit 0; fi\n\
if [ \"$1\" = \"serve\" ]; then\n\
  shift\n\
  seen_positional=0\n\
  for arg in \"$@\"; do\n\
    if [[ \"$arg\" == --* ]]; then\n\
      if [ \"$seen_positional\" = \"1\" ]; then\n\
        echo \"mock: flag after positional arg: $arg\" >&2\n\
        exit 1\n\
      fi\n\
    else\n\
      seen_positional=1\n\
    fi\n\
  done\n\
  echo \"$@\" >> \"{}\"\n\
  printf 'tcMOCKADDRESS1234567890' > \"$TAILCAT_ADDR_FILE\"\n\
  exec sleep 600\n\
fi\n\
exit 1\n",
        args_log.display()
    );
    fake_program::install_program(&path, script);
    path
}

async fn wait_for<F: Fn(&wabi_tailcat::StatusSnapshot) -> bool>(
    state: &Arc<AppState>,
    cond: F,
    what: &str,
) -> wabi_tailcat::StatusSnapshot {
    for _ in 0..50 {
        let snap = state.tailcat.status().await;
        if cond(&snap) {
            return snap;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!(
        "condition not met in time: {what}; last status {:?}",
        state.tailcat.status().await
    );
}

fn last_spawn_args(log: &Path) -> String {
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .next_back()
        .unwrap_or("")
        .to_string()
}

fn spawn_count(log: &Path) -> usize {
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .count()
}

async fn wait_for_spawn_after(log: &Path, before: usize, what: &str) -> String {
    for _ in 0..50 {
        if spawn_count(log) > before {
            return last_spawn_args(log);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("no new listener start: {what}");
}

fn mint_token(secret: &str, sub: &str) -> String {
    let claims = serde_json::json!({
        "sub": sub,
        "username": "tester",
        "is_guest": false,
        "exp": 9999999999i64,
        "iat": 0,
        "jti": "test",
        "token_type": "access",
    });
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .unwrap()
}

fn record(id: &str, user_id: i64, hex: char, allowed: bool) -> serde_json::Value {
    serde_json::json!({
        "allowed": allowed,
        "id": id,
        "user_id": user_id,
        "public_key": format!("nodekey:{}", hex.to_string().repeat(64)),
        "label": null,
        "created_at": "2026-12-01T00:00:00Z",
    })
}

fn write_keys(data_dir: &Path, records: &[serde_json::Value]) {
    std::fs::write(
        data_dir.join("tailcat/keys.json"),
        serde_json::to_vec_pretty(records).unwrap(),
    )
    .unwrap();
}

fn nodekey(hex: char) -> String {
    format!("nodekey:{}", hex.to_string().repeat(64))
}


struct Fixture {
    state: Arc<AppState>,
    owner: i64,
    a: i64,
    b: i64,
    c: i64,
    viewer: i64,
}

/// The owner, members A, B and C (all with password hashes) and an admin
/// who holds no key and reads the admin view (the owner is banned by hand
/// below, and sign-in refuses a banned account).
async fn open(data_dir: &Path) -> Fixture {
    let tc_dir = data_dir.join("tailcat");
    std::fs::create_dir_all(&tc_dir).unwrap();
    std::fs::write(
        tc_dir.join("settings.json"),
        r#"{"enabled": false, "pipe_port": 0}"#,
    )
    .unwrap();
    let mut state = AppState::new(test_config(data_dir)).await.unwrap();
    let mut ids = Vec::new();
    for name in ["p1-owner", "p1-member-a", "p1-member-b", "p1-member-c", "p1-viewer"] {
        ids.push(state.wdb.create_user(name, None, "hash").await.unwrap() as i64);
    }
    state.config.admin_user_ids = vec![ids[0], ids[4]];
    let state = Arc::new(state);
    *state.owner_user_id.write().await = Some(ids[0]);
    Fixture { state, owner: ids[0], a: ids[1], b: ids[2], c: ids[3], viewer: ids[4] }
}

/// Switch an account off in the users projection (pattern from
/// `auth_credentials.rs`'s owner-target tests).
fn switch_off(state: &AppState, user_id: i64) {
    set_active(state, user_id, false);
}

/// Switch an account back on, the same way.
fn switch_on(state: &AppState, user_id: i64) {
    set_active(state, user_id, true);
}

fn set_active(state: &AppState, user_id: i64, active: bool) {
    let projection = state.wdb.engine().projection_state();
    let key = (user_id as u64).to_be_bytes();
    let mut record =
        wabidb::projections::users::decode_record(&projection.get("users", &key).unwrap())
            .unwrap();
    record.is_active = active;
    projection.insert(
        "users",
        key.to_vec(),
        wabidb::projections::users::encode_record(&record),
        state.wdb.engine().barrier().current(),
    );
}

async fn owner_access(state: &Arc<AppState>, viewer: i64) -> serde_json::Value {
    let app: axum::Router = api::routes(state.clone()).with_state(state.clone());
    let token = mint_token(&state.config.jwt_secret, &viewer.to_string());
    let response = app
        .oneshot(
            Request::builder()
                .uri("/status")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&body).unwrap()
}

fn access_of(json: &serde_json::Value, id: &str) -> serde_json::Value {
    json["keys"]
        .as_array()
        .unwrap()
        .iter()
        .find(|k| k["id"] == id)
        .map(|k| k["ownerAccess"].clone())
        .unwrap_or_default()
}

#[tokio::test]
async fn banned_and_switched_off_devices_leave_the_listener_and_return_on_unban() {
    let _env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let data_dir = tmp.path().join("data");
    let Fixture { state, owner, a, b, c, viewer } = open(&data_dir).await;

    write_keys(
        &data_dir,
        &[
            record("owner-key", owner, '1', true),
            record("a-key", a, '2', true),
            record("b-key", b, '3', true),
            record("c-key", c, '4', true),
        ],
    );
    let blacklist = state.get_blacklist().await.expect("blacklist loaded");
    // A ban line the operator wrote by hand for the owner.
    let mut lines = std::fs::read_to_string(&state.config.blacklist_file).unwrap_or_default();
    lines.push_str(&format!("user|{owner}|hand-written|0\n"));
    std::fs::write(&state.config.blacklist_file, lines).unwrap();
    blacklist.reload().await.unwrap();
    assert!(blacklist.is_user_banned(owner).await.is_some());
    blacklist.add_user(a, "server ban", None).await.unwrap();
    // A channel ban and a timeout do not cut private access.
    blacklist.restrict_channel("p1-channel", c, "channel ban", None).await.unwrap();
    blacklist
        .restrict_channel("p1-channel-2", c, "timeout", Some(4_000_000_000))
        .await
        .unwrap();
    switch_off(&state, b);
    let keys_before = std::fs::read(data_dir.join("tailcat/keys.json")).unwrap();

    // 1) The listener starts with the owner's and C's keys only.
    state.tailcat.set_enabled(true, owner).await.unwrap();
    wait_for(
        &state,
        |s| s.running && spawn_count(&args_log) > 0,
        "listener running",
    )
    .await;
    let args = last_spawn_args(&args_log);
    assert!(args.contains(&nodekey('1')), "owner's key missing: {args}");
    assert!(args.contains(&nodekey('4')), "C's key missing: {args}");
    assert!(!args.contains(&nodekey('2')), "banned A's key reached the listener: {args}");
    assert!(!args.contains(&nodekey('3')), "switched-off B's key reached the listener: {args}");

    // 2) The admin view says why.
    let json = owner_access(&state, viewer).await;
    assert_eq!(access_of(&json, "a-key"), "banned", "{json}");
    assert_eq!(access_of(&json, "b-key"), "inactive", "{json}");
    assert_eq!(access_of(&json, "owner-key"), "member", "{json}");
    assert_eq!(access_of(&json, "c-key"), "member", "{json}");

    // 3) Lifting A's ban and asking for a re-check brings A back, with one
    // restart and no new registration.
    let before = spawn_count(&args_log);
    let requests = state.tailcat.recheck_requests();
    blacklist.remove_user(a).await.unwrap();
    state.tailcat.recheck_key_owners().await;
    assert_eq!(state.tailcat.recheck_requests(), requests + 1);
    let args = wait_for_spawn_after(&args_log, before, "after lifting A's ban").await;
    assert!(args.contains(&nodekey('2')), "A's key did not come back: {args}");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(spawn_count(&args_log), before + 1, "exactly one restart");

    // 4) A re-check with nothing changed does not restart the listener.
    wait_for(&state, |s| s.running, "listener running again").await;
    state.tailcat.recheck_key_owners().await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(spawn_count(&args_log), before + 1, "unchanged re-check restarted the listener");

    // 4b) Switching B back on and asking for a re-check brings B back, with
    // one restart and no new registration.
    let before = spawn_count(&args_log);
    switch_on(&state, b);
    state.tailcat.recheck_key_owners().await;
    let args = wait_for_spawn_after(&args_log, before, "after switching B back on").await;
    assert!(args.contains(&nodekey('3')), "switched-on B's key did not come back: {args}");
    assert!(args.contains(&nodekey('1')), "owner's key dropped: {args}");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(spawn_count(&args_log), before + 1, "exactly one restart");
    assert_eq!(access_of(&owner_access(&state, viewer).await, "b-key"), "member");
    wait_for(&state, |s| s.running, "listener running after B came back").await;

    // 5) Two bans, each followed at once by a re-check, run together: one
    // restart, and it leaves both off.
    let before = spawn_count(&args_log);
    tokio::join!(
        async {
            blacklist.add_user(a, "banned again", None).await.unwrap();
            state.tailcat.recheck_key_owners().await;
        },
        async {
            blacklist.add_user(c, "server ban", None).await.unwrap();
            state.tailcat.recheck_key_owners().await;
        },
    );
    let args = wait_for_spawn_after(&args_log, before, "after banning A and C").await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(spawn_count(&args_log), before + 1, "two quick re-checks restarted twice");
    let args_now = last_spawn_args(&args_log);
    assert_eq!(args, args_now);
    assert!(!args.contains(&nodekey('2')), "banned A's key reached the listener: {args}");
    assert!(!args.contains(&nodekey('4')), "banned C's key reached the listener: {args}");
    assert!(args.contains(&nodekey('1')), "owner's key dropped: {args}");

    // 6) Nothing stored was rewritten.
    assert_eq!(
        std::fs::read(data_dir.join("tailcat/keys.json")).unwrap(),
        keys_before,
        "keys.json changed"
    );

    state.tailcat.set_enabled(false, owner).await.unwrap();
    state.tailcat.shutdown().await;
    std::env::remove_var("WABI_TAILCAT_BINARY");
}

/// The owner's own devices stay on the listener when the owner's account is
/// switched off; a member switched off by the same re-check is left off, so
/// the re-check is seen to run.
#[tokio::test]
async fn switching_the_owner_off_keeps_the_owners_devices_on_the_listener() {
    let _env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let data_dir = tmp.path().join("data");
    let Fixture { state, owner, a, c, viewer, .. } = open(&data_dir).await;

    write_keys(
        &data_dir,
        &[
            record("owner-key", owner, '1', true),
            record("a-key", a, '2', true),
            record("c-key", c, '4', true),
        ],
    );
    state.tailcat.set_enabled(true, owner).await.unwrap();
    wait_for(
        &state,
        |s| s.running && spawn_count(&args_log) > 0,
        "listener running",
    )
    .await;
    let args = last_spawn_args(&args_log);
    assert!(args.contains(&nodekey('1')) && args.contains(&nodekey('2')), "{args}");

    let before = spawn_count(&args_log);
    switch_off(&state, owner);
    switch_off(&state, a);
    state.tailcat.recheck_key_owners().await;
    let args = wait_for_spawn_after(&args_log, before, "after switching A off").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(spawn_count(&args_log), before + 1, "exactly one restart");
    assert_eq!(last_spawn_args(&args_log), args);
    assert!(!args.contains(&nodekey('2')), "switched-off A's key reached the listener: {args}");
    assert!(args.contains(&nodekey('4')), "C's key missing: {args}");
    assert!(args.contains(&nodekey('1')), "switched-off owner's key was cut off: {args}");

    let json = owner_access(&state, viewer).await;
    assert_eq!(access_of(&json, "owner-key"), "member", "{json}");
    assert_eq!(access_of(&json, "a-key"), "inactive", "{json}");

    state.tailcat.set_enabled(false, owner).await.unwrap();
    state.tailcat.shutdown().await;
    std::env::remove_var("WABI_TAILCAT_BINARY");
}
