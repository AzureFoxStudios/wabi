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
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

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
async fn switch_off(state: &AppState, user_id: i64) {
    set_active(state, user_id, false).await;
}

/// Switch an account back on, the same way.
async fn switch_on(state: &AppState, user_id: i64) {
    set_active(state, user_id, true).await;
}

async fn set_active(state: &AppState, user_id: i64, active: bool) {
    use wabidb::projections::users::{decode_record, encode_record};
    let (engine, key) = (state.wdb.engine(), (user_id as u64).to_be_bytes());
    let mut record = decode_record(&engine.projection_state().get("users", &key).unwrap().unwrap()).unwrap();
    record.is_active = active;
    engine.change_tables(move |state| state.insert("users", key, encode_record(&record))).await.unwrap();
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
    assert!(blacklist.active_user_ban_ids().await.contains(&owner), "the line is there");
    blacklist.add_user(a, "server ban", None).await.unwrap();
    // A channel ban and a timeout do not cut private access.
    blacklist.restrict_channel("p1-channel", c, "channel ban", None).await.unwrap();
    blacklist
        .restrict_channel("p1-channel-2", c, "timeout", Some(4_000_000_000))
        .await
        .unwrap();
    switch_off(&state, b).await;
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
    switch_on(&state, b).await;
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
    switch_off(&state, owner).await;
    switch_off(&state, a).await;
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

// ── A ban or its lift reaches the running listener by itself ────────────────
//
// Failure texts below never print a key: they say who is on the list.

/// Which of the fixture keys (hex characters) the last listener start allowed.
fn on_list(log: &Path) -> String {
    let args = last_spawn_args(log);
    "123456789".chars().filter(|hex| args.contains(&nodekey(*hex))).collect()
}

async fn wait_for_list(log: &Path, expected: &str, what: &str) {
    for _ in 0..80 {
        if on_list(log) == expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{what}: expected {expected}, the listener has {}", on_list(log));
}

async fn wait_for_requests(state: &AppState, expected: u64, what: &str) {
    for _ in 0..80 {
        if state.tailcat.recheck_requests() >= expected {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Settle, so one request too many is seen as well.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(state.tailcat.recheck_requests(), expected, "{what}");
}

fn full_app(state: &Arc<AppState>) -> axum::Router {
    wabi_server::api::routes::create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn http(
    app: &axum::Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: String,
) -> (StatusCode, String) {
    let mut request = Request::builder().method(method).uri(path);
    request = match token {
        Some(token) => request
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json"),
        None => request.header("content-type", "text/plain;charset=UTF-8"),
    };
    let response = tokio::time::timeout(
        Duration::from_secs(15),
        app.clone().oneshot(request.body(Body::from(body)).unwrap()),
    )
    .await
    .expect("request timed out")
    .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// A polling Socket.IO client: connect, send an event, wait for an answer.
struct Client {
    app: axum::Router,
    path: String,
    events: Vec<serde_json::Value>,
}

impl Client {
    async fn connect(app: &axum::Router, token: &str) -> Self {
        let (_, open) = http(app, "GET", "/socket.io/?EIO=4&transport=polling", None, String::new()).await;
        let open: serde_json::Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Client {
            app: app.clone(),
            path: format!("/socket.io/?EIO=4&transport=polling&sid={}", open["sid"].as_str().unwrap()),
            events: vec![],
        };
        client.post(format!("40{}", serde_json::json!({ "token": token }))).await;
        let answer = socket_connect::within_connect_deadline(async {
            loop {
                let batch = client.poll().await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    client.post("3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
        })
        .await;
        assert!(answer.starts_with("40"), "connect refused");
        client
    }
    async fn post(&self, body: String) {
        assert_eq!(http(&self.app, "POST", &self.path, None, body).await.0, StatusCode::OK);
    }
    async fn poll(&self) -> String {
        http(&self.app, "GET", &self.path, None, String::new()).await.1
    }
    async fn emit(&self, name: &str, payload: serde_json::Value) {
        self.post(format!("42{}", serde_json::json!([name, payload]))).await;
    }
    async fn event(&mut self, name: &str) -> serde_json::Value {
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Some(at) = self.events.iter().position(|event| event[0] == name) {
                    return self.events.remove(at)[1].clone();
                }
                for packet in self.poll().await.split('\u{1e}') {
                    if let Some(event) = packet.strip_prefix("42") {
                        self.events.push(serde_json::from_str(event).unwrap());
                    } else if packet == "2" {
                        self.post("3".into()).await;
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {name} event"))
    }
    async fn ban(&mut self, target: i64) {
        self.emit("admin-ban-user", serde_json::json!({"requestId": "b", "targetUserId": target})).await;
        self.event("admin-ban-success").await;
    }
    async fn unban(&mut self, target: i64) {
        self.emit("admin-unban-user", serde_json::json!({"requestId": "u", "targetUserId": target})).await;
        self.event("admin-unban-success").await;
    }
}

struct Running {
    _env: tokio::sync::MutexGuard<'static, ()>,
    tmp: tempfile::TempDir,
    log: PathBuf,
    data_dir: PathBuf,
    f: Fixture,
}

/// The listener runs with keys 1 (owner), 2 and 3 (member A, two devices) and
/// 4 (member C). Member B has no key; `viewer` is an admin with key 5.
async fn running() -> Running {
    let env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("spawn-args.log");
    std::env::set_var("WABI_TAILCAT_BINARY", write_mock_binary(tmp.path(), &log));
    let data_dir = tmp.path().join("data");
    let f = open(&data_dir).await;
    f.state.wdb.claim_owner(f.owner as u64).await.unwrap();
    write_keys(
        &data_dir,
        &[
            record("owner-key", f.owner, '1', true),
            record("a-key", f.a, '2', true),
            record("a-key-2", f.a, '3', true),
            record("c-key", f.c, '4', true),
            record("viewer-key", f.viewer, '5', true),
        ],
    );
    f.state.tailcat.set_enabled(true, f.owner).await.unwrap();
    wait_for_list(&log, "12345", "the listener starts with everybody").await;
    wait_for(&f.state, |s| s.running, "listener running").await;
    Running { _env: env, tmp, log, data_dir, f }
}

impl Running {
    fn token(&self, user_id: i64) -> String {
        let now = chrono::Utc::now().timestamp();
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &serde_json::json!({
                "sub": user_id.to_string(), "username": "tester", "is_guest": false,
                "exp": now + 3600, "iat": now, "jti": uuid::Uuid::new_v4().to_string(),
                "token_type": "access",
            }),
            &jsonwebtoken::EncodingKey::from_secret(self.f.state.config.jwt_secret.as_bytes()),
        )
        .unwrap()
    }
    async fn stop(self) {
        self.f.state.tailcat.shutdown().await;
        std::env::remove_var("WABI_TAILCAT_BINARY");
        drop(self.tmp);
    }
}

#[tokio::test]
async fn socket_ban_and_unban_ask_for_recheck_and_move_the_device() {
    let r = running().await;
    let (state, owner, a, b) = (r.f.state.clone(), r.f.owner, r.f.a, r.f.b);
    let app = full_app(&state);
    let mut client = Client::connect(&app, &r.token(owner)).await;
    let keys_before = std::fs::read(r.data_dir.join("tailcat/keys.json")).unwrap();
    let start = state.tailcat.recheck_requests();

    client.ban(a).await;
    wait_for_list(&r.log, "145", "both devices of the banned member leave").await;
    wait_for_requests(&state, start + 1, "one re-check for the ban").await;
    assert!(state.tailcat.address_for(a).await.is_none());

    client.unban(a).await;
    wait_for_list(&r.log, "12345", "both devices come back without registering").await;
    wait_for_requests(&state, start + 2, "one re-check for the lift").await;

    // Somebody without a device: asked, but the listener is left alone.
    let starts = spawn_count(&r.log);
    client.ban(b).await;
    wait_for_requests(&state, start + 3, "one re-check for the ban").await;
    assert_eq!(spawn_count(&r.log), starts, "the listener restarted for nothing");

    // An admin who is banned leaves like anybody else.
    client.ban(r.f.viewer).await;
    wait_for_list(&r.log, "1234", "the banned admin's device leaves").await;

    // A device blocked while its holder is banned stays out after the lift; a
    // forgotten one too.
    client.ban(a).await;
    wait_for_list(&r.log, "14", "the member is banned again").await;
    assert_eq!(std::fs::read(r.data_dir.join("tailcat/keys.json")).unwrap(), keys_before);
    state.tailcat.set_key_allowed("a-key", false, owner).await.unwrap();
    state.tailcat.revoke_key("viewer-key", owner).await.unwrap();
    client.unban(a).await;
    client.unban(r.f.viewer).await;
    wait_for_list(&r.log, "134", "only the device nobody blocked or forgot").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(on_list(&r.log), "134");
    r.stop().await;
}

#[tokio::test]
async fn a_quick_ban_and_lift_end_in_the_last_state() {
    let r = running().await;
    let app = full_app(&r.f.state);
    let mut client = Client::connect(&app, &r.token(r.f.owner)).await;
    for _ in 0..3 {
        client.ban(r.f.a).await;
        client.unban(r.f.a).await;
    }
    wait_for_requests(&r.f.state, 6, "each ban and lift asks").await;
    wait_for_list(&r.log, "12345", "ends lifted").await;
    client.unban(r.f.a).await;
    client.ban(r.f.a).await;
    wait_for_list(&r.log, "145", "ends banned").await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(on_list(&r.log), "145");
    r.stop().await;
}

/// The ban lands at different moments of a listener restart started by
/// somebody else's change; the member never stays on the list.
#[tokio::test]
async fn a_ban_while_the_listener_restarts_still_cuts_the_device_off() {
    let r = running().await;
    let app = full_app(&r.f.state);
    let mut client = Client::connect(&app, &r.token(r.f.owner)).await;
    for wait_ms in [0, 2, 5, 10, 20, 40] {
        r.f.state.tailcat.set_key_allowed("c-key", true, r.f.owner).await.unwrap();
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
        client.ban(r.f.a).await;
        wait_for_list(&r.log, "145", &format!("ban {wait_ms} ms into a restart")).await;
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(on_list(&r.log), "145");
        client.unban(r.f.a).await;
        wait_for_list(&r.log, "12345", "lifted").await;
    }
    r.stop().await;
}

#[tokio::test]
async fn report_server_ban_asks_for_recheck_but_channel_ban_does_not() {
    use wabidb::domain::{ChannelKind, MemberRole};
    let r = running().await;
    let state = r.f.state.clone();
    let app = full_app(&state);
    let bearer = r.token(r.f.owner);
    let room = state.wdb.create_channel("reported", ChannelKind::Text, r.f.owner as u64, false).await.unwrap();
    let mut reports = Vec::new();
    for member in [r.f.a, r.f.b] {
        state.wdb.add_channel_member(&room, member as u64, MemberRole::Member).await.unwrap();
        let message = state.wdb.send_message(&room, member as u64, "reported words", false, &[]).await.unwrap();
        let (status, body) = http(&app, "POST", "/server-center/reports", Some(&bearer),
            serde_json::json!({"channelId": room, "messageId": message, "reason": "spam"}).to_string()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        reports.push(body["report"]["id"].as_str().unwrap().to_string());
    }
    let act = |report: String, kind: &'static str| {
        let (app, bearer) = (app.clone(), bearer.clone());
        async move {
            http(&app, "POST", &format!("/server-center/reports/{report}/action"), Some(&bearer),
                serde_json::json!({"kind": kind, "reason": "test", "minutes": 10}).to_string()).await
        }
    };
    let start = state.tailcat.recheck_requests();
    let starts = spawn_count(&r.log);
    for (report, kind) in [(0, "channel_ban"), (0, "channel_timeout"), (0, "lift_channel_ban"),
        (0, "lift_channel_timeout"), (1, "server_ban")] {
        let (status, body) = act(reports[report].clone(), kind).await;
        assert_eq!(status, StatusCode::OK, "{kind}: {body}");
    }
    // B's server ban is the fixed point: exactly one request in all.
    wait_for_requests(&state, start + 1, "only the server ban asks").await;
    assert_eq!(spawn_count(&r.log), starts, "a channel ban or timeout restarted the listener");

    assert_eq!(act(reports[0].clone(), "server_ban").await.0, StatusCode::OK);
    wait_for_list(&r.log, "145", "both devices leave").await;
    assert_eq!(act(reports[0].clone(), "lift_server_ban").await.0, StatusCode::OK);
    wait_for_list(&r.log, "12345", "both devices come back").await;

    // The sign-out after the ban cannot be saved: the answer is an error, the
    // ban stands and the devices leave.
    state.wdb.engine().fence_local_writer().await.unwrap();
    assert_eq!(act(reports[0].clone(), "server_ban").await.0, StatusCode::SERVICE_UNAVAILABLE);
    wait_for_list(&r.log, "145", "devices leave although the sign-out failed").await;
    r.stop().await;
}

#[tokio::test]
async fn ban_with_failed_signout_still_cuts_off_the_device() {
    let r = running().await;
    let app = full_app(&r.f.state);
    let mut client = Client::connect(&app, &r.token(r.f.owner)).await;
    r.f.state.wdb.engine().fence_local_writer().await.unwrap();
    client.emit("admin-ban-user", serde_json::json!({"requestId": "b", "targetUserId": r.f.a})).await;
    let refused = client.event("admin-ban-error").await;
    assert_eq!(refused["error"], "Session revocation could not be saved");
    wait_for_list(&r.log, "145", "devices leave although the sign-out failed").await;
    r.stop().await;
}

/// Real failed reads: the owner's row and a member's row do not decode. The
/// owner's devices stay on, the member's are left off, and a lifted ban whose
/// account cannot be read yet is tried again by itself.
#[tokio::test]
async fn an_unreadable_row_cuts_off_the_member_but_never_the_owner() {
    let r = running().await;
    let state = r.f.state.clone();
    state.tailcat.set_owner_recheck_delay_for_tests(Duration::from_millis(100));
    let app = full_app(&state);
    let mut client = Client::connect(&app, &r.token(r.f.owner)).await;
    client.ban(r.f.c).await;
    wait_for_list(&r.log, "1235", "C is banned").await;
    // C is lifted with a row nobody can read: the list does not change now.
    client.unban(r.f.c).await;
    wait_for_list(&r.log, "12345", "C is back").await;
    let blacklist = state.get_blacklist().await.unwrap();
    blacklist.add_user(r.f.c, "test", None).await.unwrap();
    state.tailcat.recheck_key_owners().await;
    wait_for_list(&r.log, "1235", "C is banned again").await;

    let engine = state.wdb.engine();
    let row = |id: i64| (id as u64).to_be_bytes();
    let good_c = engine.projection_state().get("users", &row(r.f.c)).unwrap().unwrap();
    let put = async |id: i64, bytes: Vec<u8>| {
        let key = row(id);
        engine.change_tables(move |state| state.insert("users", key, bytes)).await.unwrap()
    };
    let damage = async |id: i64| put(id, b"not a user record".to_vec()).await;
    damage(r.f.c).await;
    blacklist.remove_user(r.f.c).await.unwrap();
    state.tailcat.recheck_key_owners().await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(on_list(&r.log), "1235", "an account that cannot be read is left off");
    put(r.f.c, good_c).await;
    wait_for_list(&r.log, "12345", "C comes back by itself once the row reads").await;

    damage(r.f.owner).await;
    damage(r.f.a).await;
    state.tailcat.recheck_key_owners().await;
    wait_for_list(&r.log, "145", "the owner stays, A is left off").await;
    assert_eq!(state.tailcat.key_owner_access(r.f.owner).await, "member");
    assert_eq!(state.tailcat.key_owner_access(r.f.a).await, "unknown");
    r.stop().await;
}

/// keys.json cannot be read while somebody is banned: the owner's device stays,
/// nobody else's does, and everybody comes back once the file reads again.
#[tokio::test]
async fn an_unreadable_key_file_never_cuts_the_owner_off() {
    let r = running().await;
    let state = r.f.state.clone();
    state.tailcat.set_owner_recheck_delay_for_tests(Duration::from_millis(100));
    let app = full_app(&state);
    let mut client = Client::connect(&app, &r.token(r.f.owner)).await;
    let path = r.data_dir.join("tailcat/keys.json");
    let good = std::fs::read(&path).unwrap();
    std::fs::write(&path, "{ damaged").unwrap();
    client.ban(r.f.a).await;
    wait_for_list(&r.log, "1", "only the owner stays").await;
    let snap = wait_for(&state, |s| s.running, "still running").await;
    assert!(snap.last_error.is_some_and(|e| e.starts_with("The saved device keys could not be read")));
    std::fs::write(&path, &good).unwrap();
    wait_for_list(&r.log, "145", "everybody but the banned member comes back").await;
    r.stop().await;
}

/// The owner is exempt from the ban rule, so the exemption moves with the
/// ownership: a banned member who becomes the owner gets their devices back.
#[tokio::test]
async fn devices_follow_a_change_of_owner() {
    let r = running().await;
    let app = full_app(&r.f.state);
    let mut client = Client::connect(&app, &r.token(r.f.owner)).await;
    client.ban(r.f.a).await;
    wait_for_list(&r.log, "145", "A is banned").await;
    assert!(r.f.state.set_owner_durably(r.f.a, None).await.unwrap());
    wait_for_list(&r.log, "12345", "the new owner's devices are on").await;
    r.stop().await;
}

/// While keys.json is damaged: the owner can still connect from the app, a
/// member is told it is not known, the admin view says so and brings the
/// listener in line, and a key change says why it is refused.
#[tokio::test]
async fn a_damaged_key_file_is_said_plainly_and_the_owner_can_still_connect() {
    let r = running().await;
    let app = full_app(&r.f.state);
    let get = |path: &'static str, who: i64| {
        let (app, token) = (app.clone(), r.token(who));
        async move {
            let (status, body) = http(&app, "GET", path, Some(&token), String::new()).await;
            (status, serde_json::from_str::<serde_json::Value>(&body).unwrap_or_default())
        }
    };
    wait_for(&r.f.state, |s| s.address.is_some(), "address").await;
    std::fs::write(r.data_dir.join("tailcat/keys.json"), "{ damaged").unwrap();
    let (status, body) = get("/addons/tailcat/status", r.f.viewer).await;
    assert_eq!((status, &body["keysUnreadable"]), (StatusCode::OK, &serde_json::json!(true)));
    wait_for_list(&r.log, "1", "looking at it brings the listener in line").await;
    wait_for(&r.f.state, |s| s.address.is_some(), "address again").await;
    let (status, body) = get("/addons/tailcat/connect", r.f.owner).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["registered"] == true && body["address"].is_string(), "the owner can connect");
    assert_eq!(get("/addons/tailcat/connect", r.f.c).await.0, StatusCode::INTERNAL_SERVER_ERROR);
    let (status, body) = http(&app, "DELETE", "/addons/tailcat/keys/c-key", Some(&r.token(r.f.viewer)), String::new()).await;
    assert!(status == StatusCode::BAD_REQUEST && body.contains("could not be read"));
    r.stop().await;
}

/// An account that breaks while its device is on the listener: showing it as
/// unknown also takes it off.
#[tokio::test]
async fn an_account_shown_as_unknown_is_off_the_listener() {
    let r = running().await;
    let state = r.f.state.clone();
    let key = (r.f.c as u64).to_be_bytes();
    state.wdb.engine().change_tables(move |state| state.insert("users", key, "not a user record")).await.unwrap();
    assert_eq!(access_of(&owner_access(&state, r.f.viewer).await, "c-key"), "unknown");
    wait_for_list(&r.log, "1235", "the unknown account's device leaves").await;
    r.stop().await;
}

/// While the server waits for a missing settings file only the owner comes in. When the
/// owner says that it goes on without it, the devices of the others come back at once.
#[tokio::test]
async fn devices_come_back_when_the_owner_goes_on_without_a_missing_file() {
    let _env = ENV_LOCK.lock().await;
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let data_dir = tmp.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::write(data_dir.join("seen_files.json"), r#"{"seen":["server_center.json"],"waiting":{"server_center.json":false}}"#).unwrap();
    let Fixture { state, owner, a, .. } = open(&data_dir).await;
    write_keys(&data_dir, &[record("owner-key", owner, '1', true), record("a-key", a, '2', true)]);
    // As at every start of a server with accounts.
    assert!(state.seen_files.is_waiting());
    state.get_blacklist().await.unwrap().hold(true);
    state.tailcat.set_enabled(true, owner).await.unwrap();
    wait_for(&state, |s| s.running && spawn_count(&args_log) > 0, "listener running").await;
    assert!(!last_spawn_args(&args_log).contains(&nodekey('2')), "only the owner while it waits");

    let before = spawn_count(&args_log);
    let now = chrono::Utc::now().timestamp();
    let proof = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &serde_json::json!({
        "sub": owner.to_string(), "username": "tester", "is_guest": false, "exp": now + 600, "iat": now, "jti": "proof", "stepup": true, "token_type": "access",
    }), &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    let answer = app.oneshot(Request::post("/admin/server-rules/start-again")
        .header("authorization", format!("Bearer {}", mint_token(&state.config.jwt_secret, &owner.to_string())))
        .header("x-stepup-token", proof).header("content-type", "application/json")
        .body(Body::from(r#"{"file":"server_center.json"}"#)).unwrap()).await.unwrap();
    let status = answer.status();
    let told = axum::body::to_bytes(answer.into_body(), 1 << 16).await.unwrap();
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&told));
    let args = wait_for_spawn_after(&args_log, before, "the wait is over").await;
    assert!(args.contains(&nodekey('1')) && args.contains(&nodekey('2')), "{args}");
}
