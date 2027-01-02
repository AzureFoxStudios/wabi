//! Owner's answer 13 (2026-12-11): private access is for registered members
//! only, and that covers device keys registered before the rule. A key held by
//! a guest, a bot or an account that no longer exists stays in keys.json but
//! is left off the private-access listener's `--allow` list every time the
//! listener starts. A block on a device still blocks it whoever holds it.
//!
//! A separate test binary from `tailcat_private_access_contract.rs`, so its
//! `WABI_TAILCAT_BINARY` changes cannot race that file's tests. Every test here
//! that sets the variable holds `ENV_LOCK` for its whole run.

#[path = "fixtures/fake_tailcat.rs"]
mod fake_tailcat;
use fake_tailcat::write_mock_binary;

use std::path::Path;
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

async fn open(data_dir: &Path) -> (Arc<AppState>, i64, i64) {
    let tc_dir = data_dir.join("tailcat");
    std::fs::create_dir_all(&tc_dir).unwrap();
    std::fs::write(
        tc_dir.join("settings.json"),
        r#"{"enabled": false, "pipe_port": 0}"#,
    )
    .unwrap();
    let mut state = AppState::new(test_config(data_dir)).await.unwrap();
    let owner = state
        .wdb
        .create_user("tailcat-owner", None, "unused")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("tailcat-member", None, "unused")
        .await
        .unwrap();
    state.config.admin_user_ids = vec![owner as i64];
    (Arc::new(state), owner as i64, member as i64)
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

/// A guest (password-less row), a bot and an account id with no row.
async fn guest_bot_and_missing(state: &Arc<AppState>) -> (i64, i64, i64) {
    let guest = state.wdb.create_user("filter-guest", None, "").await.unwrap() as i64;
    let bot = state
        .wdb
        .create_user("filter-bot", None, "unused")
        .await
        .unwrap();
    state.bot_registry.create(bot).await.unwrap();
    (guest, bot as i64, 987_654)
}

#[tokio::test]
async fn guest_bot_and_missing_account_keys_never_reach_the_listener() {
    let _env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let data_dir = tmp.path().join("data");
    let (state, owner, member) = open(&data_dir).await;
    let (guest, bot, missing) = guest_bot_and_missing(&state).await;

    // 1) Only keys of a guest, a bot and a missing account: nothing to allow.
    let pre_rule = [
        record("guest-key", guest, 'a', true),
        record("bot-key", bot, 'b', true),
        record("missing-key", missing, 'c', true),
    ];
    write_keys(&data_dir, &pre_rule);
    state.tailcat.set_enabled(true, owner).await.unwrap();
    let snap = wait_for(
        &state,
        |s| {
            s.last_error
                .as_deref()
                .is_some_and(|e| e.contains("No allowed device keys"))
        },
        "listener refuses to start with only filtered owners",
    )
    .await;
    assert!(!snap.running, "listener must not run: {snap:?}");
    assert_eq!(spawn_count(&args_log), 0, "no listener was started");

    // 2) A member key joins; a second registration triggers a respawn.
    let mut with_member = pre_rule.to_vec();
    with_member.push(record("member-key", member, 'd', true));
    write_keys(&data_dir, &with_member);
    let before = spawn_count(&args_log);
    state
        .tailcat
        .register_key(member, nodekey('e'), None)
        .await
        .unwrap();
    let args = wait_for_spawn_after(&args_log, before, "after member registration").await;
    assert!(args.contains(&nodekey('d')), "member key missing: {args}");
    assert!(args.contains(&nodekey('e')), "second member key missing: {args}");
    for (who, hex) in [("guest", 'a'), ("bot", 'b'), ("missing account", 'c')] {
        assert!(
            !args.contains(&nodekey(hex)),
            "{who} key reached the listener: {args}"
        );
    }
    // keys.json is not rewritten: the filtered keys are still stored.
    let stored = state.tailcat.keys();
    for id in ["guest-key", "bot-key", "missing-key"] {
        assert!(stored.iter().any(|k| k.id == id), "{id} was removed");
    }

    // 3) The admin view says why each key is (not) accepted.
    let app: axum::Router = api::routes(state.clone()).with_state(state.clone());
    let token = mint_token(&state.config.jwt_secret, &owner.to_string());
    for path in ["/status", "/keys"] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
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
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let access = |id: &str| {
            json["keys"]
                .as_array()
                .unwrap()
                .iter()
                .find(|k| k["id"] == id)
                .map(|k| k["ownerAccess"].clone())
                .unwrap_or_default()
        };
        assert_eq!(access("guest-key"), "guest", "{path}: {json}");
        assert_eq!(access("bot-key"), "bot", "{path}: {json}");
        assert_eq!(access("missing-key"), "no_account", "{path}: {json}");
        assert_eq!(access("member-key"), "member", "{path}: {json}");
    }

    // 4) One device K held twice: the guest's copy blocked, the member's
    // allowed. The block still counts although its holder is filtered out.
    let blocked_twice = [
        record("guest-copy-of-k", guest, 'f', false),
        record("member-copy-of-k", member, 'f', true),
        record("member-key", member, 'd', true),
    ];
    write_keys(&data_dir, &blocked_twice);
    let before = spawn_count(&args_log);
    state
        .tailcat
        .register_key(member, nodekey('d'), Some("relabel".into()))
        .await
        .unwrap();
    let args = wait_for_spawn_after(&args_log, before, "after the block case").await;
    assert!(args.contains(&nodekey('d')), "member key missing: {args}");
    assert!(
        !args.contains(&nodekey('f')),
        "a blocked device reached the listener: {args}"
    );

    // 5) Switched on once more, as every invitation does it: nothing happens while the list is
    // the same, and a device that was blocked meanwhile goes.
    for _ in 0..50 {
        if state.tailcat.status().await.running { break; }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let before = spawn_count(&args_log);
    state.tailcat.set_enabled(true, owner).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(spawn_count(&args_log), before, "nobody is hung up on for nothing");
    write_keys(&data_dir, &[record("member-key", member, 'd', false), record("other-key", member, 'e', true)]);
    state.tailcat.set_enabled(true, owner).await.unwrap();
    let args = wait_for_spawn_after(&args_log, before, "switched on again with another list").await;
    assert!(args.contains(&nodekey('e')) && !args.contains(&nodekey('d')), "{args}");

    state.tailcat.set_enabled(false, owner).await.unwrap();
    state.tailcat.shutdown().await;
    std::env::remove_var("WABI_TAILCAT_BINARY");
}

#[tokio::test]
async fn connect_refuses_address_to_filtered_owner() {
    let _env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let data_dir = tmp.path().join("data");
    let (state, owner, member) = open(&data_dir).await;
    let (guest, _, _) = guest_bot_and_missing(&state).await;

    write_keys(
        &data_dir,
        &[
            record("guest-key", guest, 'a', true),
            record("member-key", member, 'd', true),
        ],
    );
    state.tailcat.set_enabled(true, owner).await.unwrap();
    wait_for(
        &state,
        |s| s.running && s.address.is_some(),
        "listener running with an address",
    )
    .await;
    assert!(
        state.tailcat.address_for(member).await.is_some(),
        "a member with an allowed key gets the address"
    );
    assert!(
        state.tailcat.address_for(guest).await.is_none(),
        "a guest holding an allowed key must not get the address"
    );

    state.tailcat.set_enabled(false, owner).await.unwrap();
    state.tailcat.shutdown().await;
    std::env::remove_var("WABI_TAILCAT_BINARY");
}

/// A manager of its own (not `AppState`'s, whose account check is already
/// installed) with a check the test controls: member A's account cannot be
/// read while `a_unreadable` is true; every other owner is accepted.
/// `a_checks` counts how often A was checked.
fn manager_with_check(
    data_dir: &Path,
    a: i64,
    a_unreadable: Arc<std::sync::atomic::AtomicBool>,
    a_checks: Arc<std::sync::atomic::AtomicU64>,
) -> Arc<wabi_tailcat::TailcatManager> {
    let tc_dir = data_dir.join("tailcat");
    std::fs::create_dir_all(&tc_dir).unwrap();
    std::fs::write(
        tc_dir.join("settings.json"),
        r#"{"enabled": false, "pipe_port": 0}"#,
    )
    .unwrap();
    let manager = wabi_tailcat::TailcatManager::new(45456, data_dir);
    manager.set_key_owner_check(Arc::new(move |user_id| {
        let unreadable = a_unreadable.load(std::sync::atomic::Ordering::SeqCst);
        if user_id == a {
            a_checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        Box::pin(async move {
            if user_id == a && unreadable {
                wabi_tailcat::KeyOwnerVerdict::Unknown("store down".into())
            } else {
                wabi_tailcat::KeyOwnerVerdict::Accepted
            }
        })
    }));
    manager.set_owner_recheck_delay_for_tests(Duration::from_millis(50));
    manager
}

async fn wait_manager<F: Fn(&wabi_tailcat::StatusSnapshot) -> bool>(
    manager: &Arc<wabi_tailcat::TailcatManager>,
    cond: F,
    what: &str,
) -> wabi_tailcat::StatusSnapshot {
    for _ in 0..100 {
        let snap = manager.status().await;
        if cond(&snap) {
            return snap;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!(
        "condition not met in time: {what}; last status {:?}",
        manager.status().await
    );
}

// GOOD TEST. Caught: private access started its listener twice when it was switched on. Fixed in
//   6161d48aa.
/// Owner's answer 13 (agent's choice): a key whose owner's account could not
/// be read while the listener started is left off, and the server checks
/// again after a bounded delay. The listener restarts only when the allow
/// list would change, so re-checks never drop connected members needlessly.
#[tokio::test]
async fn failed_owner_check_is_retried() {
    let _env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let (member_a, member_b) = (101, 102);

    // Run 1: A's account cannot be read when the listener starts.
    let data_dir = tmp.path().join("data-retry");
    let a_unreadable = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let manager = manager_with_check(&data_dir, member_a, a_unreadable.clone(), Default::default());
    write_keys(
        &data_dir,
        &[
            record("a-key", member_a, 'a', true),
            record("b-key", member_b, 'b', true),
        ],
    );
    manager.set_enabled(true, 1).await.unwrap();
    let snap = wait_manager(
        &manager,
        |s| s.running && s.address.is_some() && spawn_count(&args_log) > 0,
        "listener running",
    )
    .await;
    let args = last_spawn_args(&args_log);
    assert!(args.contains(&nodekey('b')), "B's key missing: {args}");
    assert!(!args.contains(&nodekey('a')), "unchecked A key reached the listener: {args}");
    assert!(
        snap.last_error
            .as_deref()
            .is_some_and(|e| e.contains("Could not check the account")),
        "lastError must name the failed check: {snap:?}"
    );

    // The account becomes readable: a re-check restarts the listener with A.
    a_unreadable.store(false, std::sync::atomic::Ordering::SeqCst);
    let snap = wait_manager(
        &manager,
        |s| s.running && s.last_error.is_none() && last_spawn_args(&args_log).contains(&nodekey('a')),
        "re-check adds A's key and clears lastError",
    )
    .await;
    let args = last_spawn_args(&args_log);
    assert!(args.contains(&nodekey('b')), "B's key dropped: {args}: {snap:?}");
    // The re-check stops once every owner resolves: no further restarts.
    let settled = spawn_count(&args_log);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(spawn_count(&args_log), settled, "listener restarted after every owner resolved");
    manager.set_enabled(false, 1).await.unwrap();
    manager.shutdown().await;

    // Run 2: every check succeeds; one start and no restarts over many delays.
    let log_before = spawn_count(&args_log);
    let data_dir = tmp.path().join("data-ok");
    let manager = manager_with_check(
        &data_dir,
        member_a,
        Arc::new(std::sync::atomic::AtomicBool::new(false)),
        Default::default(),
    );
    write_keys(
        &data_dir,
        &[
            record("a-key", member_a, 'a', true),
            record("b-key", member_b, 'b', true),
        ],
    );
    manager.set_enabled(true, 1).await.unwrap();
    wait_manager(
        &manager,
        |s| s.running && s.address.is_some() && spawn_count(&args_log) > log_before,
        "listener running",
    )
    .await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(spawn_count(&args_log) - log_before, 1, "needless listener restart");
    manager.set_enabled(false, 1).await.unwrap();
    manager.shutdown().await;

    // Run 3: A stays unreadable; re-checks find the same list and never
    // restart the listener, so B's connection is not dropped.
    let log_before = spawn_count(&args_log);
    let data_dir = tmp.path().join("data-still-down");
    let a_checks = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let manager = manager_with_check(
        &data_dir,
        member_a,
        Arc::new(std::sync::atomic::AtomicBool::new(true)),
        a_checks.clone(),
    );
    write_keys(
        &data_dir,
        &[
            record("a-key", member_a, 'a', true),
            record("b-key", member_b, 'b', true),
        ],
    );
    manager.set_enabled(true, 1).await.unwrap();
    wait_manager(
        &manager,
        |s| s.running && s.address.is_some() && spawn_count(&args_log) > log_before,
        "listener running",
    )
    .await;
    let checks = a_checks.load(std::sync::atomic::Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert!(
        a_checks.load(std::sync::atomic::Ordering::SeqCst) >= checks + 2,
        "A's account is checked again while it cannot be read"
    );
    assert_eq!(spawn_count(&args_log) - log_before, 1, "unchanged re-check restarted the listener");
    assert!(manager.status().await.last_error.is_some(), "the failure is still reported");
    manager.set_enabled(false, 1).await.unwrap();
    manager.shutdown().await;

    // Run 4: A's is the only key and A's account cannot be read. The listener
    // still refuses to start with nothing allowed, but lastError names the
    // failed check rather than asking the admin to register a device that is
    // already registered. Once A's account reads, a retry starts it with A.
    let log_before = spawn_count(&args_log);
    let data_dir = tmp.path().join("data-only-a");
    let a_unreadable = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let manager = manager_with_check(&data_dir, member_a, a_unreadable.clone(), Default::default());
    write_keys(&data_dir, &[record("a-key", member_a, 'a', true)]);
    manager.set_enabled(true, 1).await.unwrap();
    let snap = wait_manager(
        &manager,
        |s| !s.running && s.last_error.is_some(),
        "start refused with a reason",
    )
    .await;
    let err = snap.last_error.clone().unwrap_or_default();
    assert!(
        err.starts_with("Could not check the account for"),
        "lastError must name the failed check: {snap:?}"
    );
    assert!(!err.contains("Register or allow"), "lastError blames missing devices: {snap:?}");
    assert_eq!(spawn_count(&args_log), log_before, "listener started with nothing allowed");
    a_unreadable.store(false, std::sync::atomic::Ordering::SeqCst);
    let snap = wait_manager(
        &manager,
        |s| {
            s.running
                && s.last_error.is_none()
                && spawn_count(&args_log) > log_before
                && last_spawn_args(&args_log).contains(&nodekey('a'))
        },
        "retry starts the listener with A's key",
    )
    .await;
    assert!(snap.running, "{snap:?}");
    manager.set_enabled(false, 1).await.unwrap();
    manager.shutdown().await;
    std::env::remove_var("WABI_TAILCAT_BINARY");
}
