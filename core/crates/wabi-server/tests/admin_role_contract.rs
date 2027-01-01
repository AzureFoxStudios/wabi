//! Real Socket.IO → WabiStore → RBAC projection → receipt/roster contract.
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use std::{path::Path, sync::Arc, time::Duration};
use axum::{body::{to_bytes, Body}, http::{Method, Request, StatusCode}, Router};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{api::routes::create_api_router, auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole}, state::AppState};
use wabidb::engine::wabi_store::WabiStore;

async fn server(path: &Path) -> Arc<AppState> {
    configured_server(path, vec![]).await
}

/// These fixtures put guest accounts on the server. With no saved join
/// setting guest access is closed (owner's answer 1), and a server whose guest
/// access is closed signs its guests out (answer 2), so the fixture saves
/// guest access open, as a server that has guests would.
fn admit_guests(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(
        path.join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#,
    )
    .unwrap();
}

async fn configured_server(path: &Path, admin_user_ids: Vec<i64>) -> Arc<AppState> {
    admit_guests(path);
    Arc::new(AppState::new(ServerConfig {
        host: "127.0.0.1".into(), port: 0,
        data_dir: path.to_string_lossy().into_owned(), uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "admin-role-contract-only".into(), turn_enabled: false, turn_uri: None, turn_secret: None,
        node_id: "test".into(), is_primary: true, server_role: ServerRole::Authority, authority_url: None,
        admin_user_ids, blacklist_file: path.join("blacklist").to_string_lossy().into_owned(), max_body_size: None,
        mesh_enabled: false, mesh_peers: vec![], lore: LoreAddonConfig::default(),
    }).await.unwrap())
}

fn token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &JwtClaims {
        sub: uid.to_string(), username: format!("user-{uid}"), is_guest: false,
        exp: now + 3600, iat: now, jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
    }, &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap()
}

/// A step-up token as POST /api/auth/stepup mints it, issued `age` seconds ago.
fn stepup_aged(state: &AppState, uid: u64, age: i64) -> (String, String, i64) {
    let iat = chrono::Utc::now().timestamp() - age;
    let jti = uuid::Uuid::new_v4().to_string();
    let exp = iat + wabi_server::auth_extractor::STEPUP_TTL_SECONDS;
    let token = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &JwtClaims {
        sub: uid.to_string(), username: format!("user-{uid}"), is_guest: false,
        exp, iat, jti: jti.clone(), stepup: true, token_type: "access".into(),
    }, &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap();
    (token, jti, exp)
}

fn stepup(state: &AppState, uid: u64) -> String {
    stepup_aged(state, uid, 0).0
}

fn router(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone()).with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn seed(state: &AppState) -> (u64, u64, u64) {
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    (owner, member, guest)
}

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

struct Client { app: Router, sid: String, socket_id: String, events: Vec<Value> }
impl Client {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(Duration::from_secs(3), app.clone().oneshot(Request::builder()
            .method(method).uri(path).header("content-type", "text/plain;charset=UTF-8").body(Body::from(body)).unwrap()))
            .await.expect("socket timeout").unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec()).unwrap()
    }
    fn path(&self) -> String { format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid) }
    /// The `40…`/`44…` packet answering the connect POST. Pings that share or
    /// precede it are answered and events are kept (fixtures/socket_connect.rs).
    async fn namespace_answer(&mut self) -> String {
        socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch =
                    Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut self.events);
                for _ in 0..read.pings {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
            panic!("no namespace answer to the connect packet");
        })
        .await
    }
    async fn connect(app: &Router, token: &str) -> Self {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self { app: app.clone(), sid: handshake["sid"].as_str().unwrap().into(), socket_id: String::new(), events: vec![] };
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({"token":token}))).await;
        let connected = client.namespace_answer().await;
        assert!(connected.starts_with("40"), "{connected}");
        client.socket_id = socket_connect::accepted_socket_id(&connected).unwrap();
        // Namespace acceptance is not the application's initialized state.
        // Match the real client: finish join/init before issuing admin commands.
        client.emit("join", json!("test client")).await;
        client.event("init").await;
        client
    }
    async fn emit(&self, event: &str, payload: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!([event, payload]))).await;
    }
    async fn assert_evicted(&self, state: &AppState, event: &str, payload: Value) {
        let io = state.socket_io().expect("Socket.IO fixture installed");
        assert!(!io.sockets().iter().any(|socket| socket.id.to_string() == self.socket_id),
            "revoked namespace must be removed before another event is sent");
        let response = tokio::time::timeout(Duration::from_secs(3), self.app.clone().oneshot(
            Request::post(self.path()).header("content-type", "text/plain;charset=UTF-8")
                .body(Body::from(format!("42{}", json!([event, payload])))).unwrap(),
        )).await.expect("closed socket timeout").unwrap();
        // Engine.IO may acknowledge an already queued polling POST after the
        // Socket.IO namespace has been disconnected. Authorization concerns
        // the removed namespace and the unchanged application state below.
        assert!(matches!(response.status(), StatusCode::OK | StatusCode::BAD_REQUEST),
            "unexpected closed transport response: {}", response.status());
        assert!(!io.sockets().iter().any(|socket| socket.id.to_string() == self.socket_id));
    }
    async fn event(&mut self, name: &str) -> Value {
        self.event_one_of(&[name]).await.1
    }
    async fn event_one_of(&mut self, names: &[&str]) -> (String, Value) {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|event| names.iter().any(|name| event[0] == *name)) {
                let event = self.events.remove(index);
                return (event[0].as_str().unwrap().into(), event[1].clone());
            }
            let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") { self.events.push(serde_json::from_str(payload).unwrap()); }
                else if packet == "2" { Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await; }
            }
        }
        panic!("missing {names:?} event");
    }
    async fn assign(&mut self, target: u64, role: &str, expected: &str) -> Value {
        self.assign_with(target, role, None, expected).await
    }
    async fn assign_with(&mut self, target: u64, role: &str, stepup: Option<&str>, expected: &str) -> Value {
        let request = uuid::Uuid::new_v4().to_string();
        let mut payload = json!({"targetUserId":target,"roleName":role,"requestId":request});
        if let Some(stepup) = stepup { payload["stepupToken"] = json!(stepup); }
        self.emit("assign-role", payload).await;
        let (kind, result) = self.event_one_of(&["assign-role-success", "assign-role-error"]).await;
        assert_eq!(kind, expected, "{role} for {target}: {result}");
        assert_eq!(result["requestId"], request);
        result
    }
}

#[tokio::test]
async fn catalog_is_explicit_and_legacy_rename_cannot_write_or_change_membership() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, _, _) = seed(&state).await; let app = router(&state);
    let mut client = Client::connect(&app, &token(&state, owner)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    client.emit("get-role-definitions", json!(null)).await;
    let catalog = client.event("role-definitions-updated").await;
    assert_eq!(catalog["canRename"], false);
    assert_eq!(catalog["roles"].as_array().unwrap().iter().map(|r| r["roleName"].as_str().unwrap()).collect::<Vec<_>>(),
        vec!["owner", "admin", "developer", "mod", "artist", "member", "guest"]);
    for role in ["member", "Admin", "Owner", "unknown"] {
        client.emit("set-role-display-name", json!({"roleName":role,"displayName":"rename-canary"})).await;
        assert_eq!(client.event("set-role-display-name-error").await["code"], "unsupported");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
    assert!(state.wdb.list_channel_members("").await.unwrap().is_empty());
    assert_eq!(state.get_user_highest_role(owner as i64).await, "Owner");
}

#[tokio::test]
async fn legacy_ban_rejects_without_persistence_disconnect_or_false_broadcasts() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await; let app = router(&state);
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    let mut target = Client::connect(&app, &token(&state, member)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    admin.emit("ban-user", json!({"targetUserId":member,"reason":"legacy request","requestId":"ban-canary"})).await;
    let error = admin.event("ban-error").await;
    assert_eq!(error["code"], "unsupported");
    assert_eq!(error["requestId"], "ban-canary");
    assert_eq!(error["targetUserId"], member);
    assert!(error["error"].as_str().unwrap().contains("No account access was changed"));
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);

    // A round trip on each live connection is an ordering barrier: any false
    // moderation broadcast queued before the rejection would be observed here.
    for client in [&mut admin, &mut target] {
        client.emit("get-role-definitions", json!(null)).await;
        client.event("role-definitions-updated").await;
        assert!(!client.events.iter().any(|event| event[0] == "ban" || event[0] == "user-banned"));
    }
    target.emit("ban-user", json!({"targetUserId":owner})).await;
    assert_eq!(target.event("ban-error").await["error"], "Only admins can ban users");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
}

#[tokio::test]
async fn legacy_minimum_role_settings_reject_atomically_without_false_channel_updates() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let channel = state.wdb.create_channel("public canary", wabidb::domain::ChannelKind::Text, owner, false).await.unwrap();
    let app = router(&state);
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    let mut observer = Client::connect(&app, &token(&state, member)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    let original = state.wdb.get_channel(&channel).await.unwrap().unwrap();
    let original_retention = state.channel_auto_delete_ms.read().await.get(&channel).copied();
    let original_retention_label = state.channel_auto_delete_label.read().await.get(&channel).cloned();
    for request in [
        json!({"channelId":channel,"minRole":"admin","name":"must not change","autoDeleteAfter":"1m"}),
        json!({"channelId":channel,"settings":{"minRole":"mod","name":"must not change","autoDeleteAfter":"live"}}),
        json!({"channelId":channel,"minRole":null,"settings":{"name":"must not change"}}),
        json!({"channelId":channel,"settings":{"minRole":null,"forceSpoiler":true}}),
    ] {
        admin.emit("update-channel-settings", request).await;
        let error = admin.event("channel-settings-error").await;
        assert_eq!(error["code"], "unsupported");
        assert_eq!(error["channelId"], channel);
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
        assert_eq!(state.wdb.get_channel(&channel).await.unwrap().unwrap(), original);
        assert_eq!(state.channel_auto_delete_ms.read().await.get(&channel).copied(), original_retention);
        assert_eq!(state.channel_auto_delete_label.read().await.get(&channel).cloned(), original_retention_label);
        for client in [&mut admin, &mut observer] {
            client.emit("get-role-definitions", json!(null)).await;
            client.event("role-definitions-updated").await;
            assert!(!client.events.iter().any(|event| event[0] == "channel-settings-updated" || event[0] == "channel-updated"));
        }
    }

    // Only unsupported restrictions are retired; existing flat and nested
    // settings still persist and report the same result to connected clients.
    for request in [
        json!({"channelId":channel,"name":"supported flat rename"}),
        json!({"channelId":channel,"settings":{"name":"supported nested rename","forceSpoiler":true}}),
    ] {
        let expected = request.get("settings").unwrap_or(&request)["name"].clone();
        let before_update = state.wdb.engine().projection_state().applied_commit_seq();
        admin.emit("update-channel-settings", request).await;
        assert_eq!(admin.event("channel-settings-updated").await["name"], expected);
        assert_eq!(observer.event("channel-updated").await["name"], expected);
        assert_eq!(state.wdb.get_channel(&channel).await.unwrap().unwrap().name, expected.as_str().unwrap());
        assert!(state.wdb.engine().projection_state().applied_commit_seq() > before_update);
    }
    assert!(state.wdb.get_channel(&channel).await.unwrap().unwrap().force_spoiler);
}

#[tokio::test]
async fn lowercase_assignments_have_one_durable_authority_and_update_live_and_reloaded_rosters() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await; let app = router(&state);
    let mut client = Client::connect(&app, &token(&state, owner)).await;
    for (input, stored, display) in [("admin", "Admin", "admin"), ("mod", "Moderator", "mod"), ("member", "Member", "member"), ("MoDeRaToR", "Moderator", "mod")] {
        let before = state.wdb.engine().projection_state().applied_commit_seq();
        let proof = (stored == "Admin").then(|| stepup(&state, owner));
        assert_eq!(client.assign_with(member, input, proof.as_deref(), "assign-role-success").await["role"], stored);
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before + 1);
        assert_eq!(state.wdb.get_user_role("default-workspace", member).await.unwrap().as_deref(), Some(stored));
        assert_eq!(state.get_user_highest_role(member as i64).await, stored);
        assert_eq!(client.event("user-role-updated").await["highestRole"], display);
        let mut reload = Client::connect(&app, &token(&state, member)).await;
        reload.emit("join", json!("untrusted display name")).await;
        let init = reload.event("init").await;
        for field in ["users", "serverMembers"] {
            let user = init[field].as_array().unwrap().iter().find(|user| user["dbUserId"] == member).unwrap();
            assert_eq!(user["highestRole"], display, "{field}");
        }
        assert_eq!(
            init["roleDefinitions"].as_array().unwrap().iter()
                .map(|role| role["roleName"].as_str().unwrap()).collect::<Vec<_>>(),
            vec!["owner", "admin", "developer", "mod", "artist", "member", "guest"]
        );
    }
    assert!(state.wdb.list_channel_members("").await.unwrap().is_empty());
}

#[tokio::test]
async fn role_changes_reject_unknown_guest_missing_member_and_owner_targets_without_writes() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await; let app = router(&state);
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    let mut ordinary = Client::connect(&app, &token(&state, member)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for (target, role) in [(member, "invalid"), (member, "guest"), (guest, "admin"), (999_999, "admin"), (owner, "member"), (member, "owner")] {
        admin.assign(target, role, "assign-role-error").await;
    }
    ordinary.assign(member, "admin", "assign-role-error").await;
    admin.emit("remove-role", json!({"targetUserId":owner,"roleName":"owner"})).await;
    admin.event("remove-role-error").await;
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
    assert!(!state.is_admin(member as i64).await);
    assert!(!state.is_admin(guest as i64).await);
}

#[tokio::test]
async fn authorization_rechecks_current_role_and_legacy_removal_has_an_honest_receipt() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let target = state.wdb.create_user("other-member", None, "registered-test-hash").await.unwrap();
    let app = router(&state);
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    let mut future_admin = Client::connect(&app, &token(&state, member)).await;
    admin.assign_with(member, "Admin", Some(&stepup(&state, owner)), "assign-role-success").await;
    future_admin.assign(target, "mod", "assign-role-success").await;
    admin.assign(member, "member", "assign-role-success").await;
    future_admin.assign(target, "admin", "assign-role-error").await;
    admin.emit("remove-role", json!({"targetUserId":target,"roleName":"moderator"})).await;
    assert_eq!(admin.event("remove-role-success").await["role"], "Member");
    assert_eq!(state.get_user_highest_role(target as i64).await, "Member");
}

#[tokio::test]
async fn configured_administrator_cannot_be_reported_demoted_while_retaining_access() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    // Configure the actual persisted account, independently of bootstrap
    // control events that also consume sequencer IDs.
    let mut config = state.config.clone();
    config.admin_user_ids = vec![member as i64];
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = router(&state); let mut client = Client::connect(&app, &token(&state, owner)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for role in ["member", "mod"] {
        assert!(client.assign(member, role, "assign-role-error").await["error"].as_str().unwrap().contains("server configuration"));
    }
    client.emit("remove-role", json!({"targetUserId":member,"roleName":"admin"})).await;
    assert!(client.event("remove-role-error").await["error"].as_str().unwrap().contains("server configuration"));
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
    assert!(state.is_admin(member as i64).await);
    let response = app.oneshot(Request::get("/admin/stats")
        .header("authorization", format!("Bearer {}", token(&state, owner)))
        .body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let stats: Value = serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    for role in ["Owner", "Admin", "Guest"] {
        assert_eq!(stats["roleDistribution"].as_array().unwrap().iter().find(|entry| entry["role"] == role).unwrap()["count"], 1);
    }
    let unavailable = stats["extra"]["unavailableMetrics"].as_array().unwrap();
    for metric in ["totalMessages", "totalEmojis", "mutedUsers", "openReports", "topUsers"] {
        assert!(unavailable.iter().any(|value| value == metric), "missing {metric} availability");
    }
    for available in ["totalAuditEntries", "recentAudit"] {
        assert!(!unavailable.iter().any(|value| value == available));
    }
    assert_eq!(stats["overview"]["totalAuditEntries"], 0);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
}

#[tokio::test]
#[ignore = "subprocess fixture invoked by role_assignment_survives_process_restart"]
async fn write_role_replay_fixture_child() {
    let dir = std::env::var("WABI_ROLE_REPLAY_TEST_DIR").expect("isolated replay fixture directory");
    let state = server(Path::new(&dir)).await; let (owner, member, _) = seed(&state).await;
    let app = router(&state); let mut client = Client::connect(&app, &token(&state, owner)).await;
    let _second_tab = Client::connect(&app, &token(&state, owner)).await;
    // This subprocess has exactly one server, matching the process-global
    // presence counter's production ownership. Other tests' servers cannot
    // interfere with its OnceLock while we prove the two-tab case.
    let response = app.clone().oneshot(Request::get("/admin/stats")
        .header("authorization", format!("Bearer {}", token(&state, owner)))
        .body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let stats: Value = serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    assert_eq!(stats["overview"]["onlineUsers"], 1, "two tabs belong to one online member");
    client.assign_with(member, "admin", Some(&stepup(&state, owner)), "assign-role-success").await;
}

#[tokio::test]
async fn concurrent_admin_replacements_publish_each_committed_role_in_order() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, first_admin, _) = seed(&state).await;
    let second_admin = state.wdb.create_user("second-admin", None, "registered-test-hash").await.unwrap();
    let target = state.wdb.create_user("target", None, "registered-test-hash").await.unwrap();
    for admin in [first_admin, second_admin] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId":admin,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
        })).await.unwrap();
    }
    let app = router(&state);
    // Only the owner may make an admin, so two owner sockets race here.
    let mut first = Client::connect(&app, &token(&state, owner)).await;
    let mut second = Client::connect(&app, &token(&state, owner)).await;
    let mut observer = Client::connect(&app, &token(&state, owner)).await;
    let mut first_admin_client = Client::connect(&app, &token(&state, first_admin)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    tokio::join!(
        first.emit("assign-role", json!({"targetUserId":target,"roleName":"admin","requestId":"first","stepupToken":stepup(&state, owner)})),
        second.emit("assign-role", json!({"targetUserId":target,"roleName":"mod","requestId":"second"})),
    );
    assert_eq!(first.event("assign-role-success").await["role"], "Admin");
    assert_eq!(second.event("assign-role-success").await["role"], "Moderator");
    let a = observer.event("user-role-updated").await;
    let b = observer.event("user-role-updated").await;
    assert_eq!(a["dbUserId"], target); assert_eq!(b["dbUserId"], target);
    assert_ne!(a["highestRole"], b["highestRole"], "neither committed transition may be overwritten before publication");
    let final_role = if b["highestRole"] == "admin" { "Admin" } else { "Moderator" };
    assert_eq!(state.get_user_highest_role(target as i64).await, final_role);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before + 2);

    // Demotion and another command by that same administrator have two valid
    // serial orders. Once demotion wins, stale socket identity cannot authorize
    // a new write. If the other command wins first, it must be acknowledged.
    let racing_target = state.wdb.create_user("racing-target", None, "registered-test-hash").await.unwrap();
    let before_demotion = state.wdb.engine().projection_state().applied_commit_seq();
    tokio::join!(
        observer.emit("assign-role", json!({"targetUserId":first_admin,"roleName":"member","requestId":"demote"})),
        first_admin_client.emit("assign-role", json!({"targetUserId":racing_target,"roleName":"mod","requestId":"racing"})),
    );
    assert_eq!(observer.event("assign-role-success").await["requestId"], "demote");
    let (kind, result) = first_admin_client.event_one_of(&["assign-role-success", "assign-role-error"]).await;
    assert_eq!(result["requestId"], "racing");
    let accepted = kind == "assign-role-success";
    assert_eq!(state.get_user_highest_role(first_admin as i64).await, "Member");
    assert_eq!(state.get_user_highest_role(racing_target as i64).await, if accepted { "Moderator" } else { "Member" });
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before_demotion + if accepted { 2 } else { 1 });
}

#[tokio::test]
async fn role_assignment_survives_process_restart() {
    let dir = tempfile::tempdir().unwrap();
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "write_role_replay_fixture_child", "--ignored", "--nocapture"])
        .env("WABI_ROLE_REPLAY_TEST_DIR", dir.path()).output().unwrap();
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let state = server(dir.path()).await;
    let member = state.wdb.list_users().await.unwrap().into_iter().find(|user| user.username == "member").unwrap().user_id;
    assert!(state.is_admin(member as i64).await);
    assert_eq!(state.wdb.get_user_role("default-workspace", member).await.unwrap().as_deref(), Some("Admin"));
    let app = router(&state); let mut client = Client::connect(&app, &token(&state, member)).await;
    client.emit("join", json!("restarted")).await;
    let init = client.event("init").await;
    assert_eq!(init["users"].as_array().unwrap().iter().find(|user| user["dbUserId"] == member).unwrap()["highestRole"], "admin");
    let (status, stats) = dashboard(&app, Some(&token(&state, member))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stats["overview"]["totalAuditEntries"], 1);
    assert_eq!(stats["recentAudit"][0]["action"], "role_assigned");
    assert_eq!(stats["recentAudit"][0]["targetUser"], "member");
    assert!(stats["recentAudit"][0]["createdAt"].is_null());
}

async fn admin_post(app: &Router, token: &str, stepup: Option<&str>, path: &str, body: Value) -> StatusCode {
    let mut request = Request::post(path).header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    if let Some(stepup) = stepup { request = request.header("x-stepup-token", stepup); }
    app.clone().oneshot(request.body(Body::from(body.to_string())).unwrap()).await.unwrap().status()
}

fn session(state: &AppState, uid: u64, stepup: bool) -> (JwtClaims, String) {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: uid.to_string(), username: format!("user-{uid}"), is_guest: false,
        exp: now + 600, iat: now, jti: uuid::Uuid::new_v4().to_string(), stepup, token_type: "access".into(),
    };
    let token = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims,
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap();
    (claims, token)
}

#[tokio::test]
async fn non_owner_admin_cannot_reset_revoke_or_remove_a_peer_admin() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, first_admin, _) = seed(&state).await;
    let second_admin = state.wdb.create_user("second-admin", None, "registered-test-hash").await.unwrap();
    let member = state.wdb.create_user("plain-member", None, "registered-test-hash").await.unwrap();
    for admin in [first_admin, second_admin] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId":admin,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
        })).await.unwrap();
    }
    let app = router(&state);
    let (victim_session, _) = session(&state, second_admin, false);
    let (_, attacker_stepup) = session(&state, first_admin, true);
    let attacker = token(&state, first_admin);
    let mut attacker_socket = Client::connect(&app, &attacker).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    assert_eq!(admin_post(&app, &attacker, Some(&attacker_stepup), "/admin/users/reset-password",
        json!({"targetUserId":second_admin,"newPassword":"attacker-chosen-pass-1"})).await, StatusCode::FORBIDDEN);
    assert_eq!(admin_post(&app, &attacker, Some(&attacker_stepup), "/admin/revoke/user",
        json!({"userId":second_admin})).await, StatusCode::FORBIDDEN);
    attacker_socket.emit("remove-role", json!({"targetUserId":second_admin,"roleName":"admin"})).await;
    attacker_socket.event("remove-role-error").await;

    assert_eq!(state.wdb.get_user(second_admin).await.unwrap().unwrap().password_hash, "registered-test-hash");
    assert!(!state.is_token_revoked(&victim_session.jti, second_admin as i64, victim_session.iat).await);
    assert!(state.is_admin(second_admin as i64).await);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);

    // The rule is about peers: the same admin still manages ordinary members,
    // and the owner still manages administrators.
    assert_eq!(admin_post(&app, &attacker, Some(&attacker_stepup), "/admin/revoke/user",
        json!({"userId":member})).await, StatusCode::OK);
    let (_, owner_stepup) = session(&state, owner, true);
    let owner_token = token(&state, owner);
    assert_eq!(admin_post(&app, &owner_token, Some(&owner_stepup), "/admin/revoke/user",
        json!({"userId":second_admin})).await, StatusCode::OK);
    assert!(state.is_token_revoked(&victim_session.jti, second_admin as i64, victim_session.iat).await);
    assert_eq!(admin_post(&app, &owner_token, Some(&owner_stepup), "/admin/users/reset-password",
        json!({"targetUserId":second_admin,"newPassword":"owner-chosen-pass-1"})).await, StatusCode::OK);
    assert_ne!(state.wdb.get_user(second_admin).await.unwrap().unwrap().password_hash, "registered-test-hash");
}

#[tokio::test]
async fn admin_password_reset_requires_the_callers_own_step_up() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, admin, _) = seed(&state).await;
    let member = state.wdb.create_user("plain-member", None, "registered-test-hash").await.unwrap();
    let second_admin = state.wdb.create_user("second-admin", None, "registered-test-hash").await.unwrap();
    for user in [admin, second_admin] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId":user,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
        })).await.unwrap();
    }
    let app = router(&state);
    let (member_session, _) = session(&state, member, false);
    let admin_token = token(&state, admin);
    let owner_token = token(&state, owner);
    let (_, owner_stepup) = session(&state, owner, true);
    let (_, plain_session_as_stepup) = session(&state, admin, false);
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    // A bearer token alone, a non-step-up token, or somebody else's step-up
    // proof does not let an administrator set a member's password.
    for stepup in [None, Some(plain_session_as_stepup.as_str()), Some(owner_stepup.as_str())] {
        assert_eq!(admin_post(&app, &admin_token, stepup, "/admin/users/reset-password",
            json!({"targetUserId":member,"newPassword":"admin-chosen-pass-1"})).await,
            StatusCode::UNAUTHORIZED, "reset without the caller's own step-up: {stepup:?}");
    }
    // The owner is held to the same proof.
    assert_eq!(admin_post(&app, &owner_token, None, "/admin/users/reset-password",
        json!({"targetUserId":second_admin,"newPassword":"owner-chosen-pass-1"})).await,
        StatusCode::UNAUTHORIZED);
    assert_eq!(state.wdb.get_user(member).await.unwrap().unwrap().password_hash, "registered-test-hash");
    assert_eq!(state.wdb.get_user(second_admin).await.unwrap().unwrap().password_hash, "registered-test-hash");
    assert!(!state.is_token_revoked(&member_session.jti, member as i64, member_session.iat).await);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);

    // With their own fresh step-up the administrator still resets the member,
    // and the owner still resets an administrator.
    let (_, admin_stepup) = session(&state, admin, true);
    assert_eq!(admin_post(&app, &admin_token, Some(&admin_stepup), "/admin/users/reset-password",
        json!({"targetUserId":member,"newPassword":"admin-chosen-pass-1"})).await, StatusCode::OK);
    assert!(bcrypt::verify("admin-chosen-pass-1",
        &state.wdb.get_user(member).await.unwrap().unwrap().password_hash).unwrap());
    assert!(state.is_token_revoked(&member_session.jti, member as i64, member_session.iat).await);
    assert_eq!(admin_post(&app, &owner_token, Some(&owner_stepup), "/admin/users/reset-password",
        json!({"targetUserId":second_admin,"newPassword":"owner-chosen-pass-1"})).await, StatusCode::OK);
    assert_ne!(state.wdb.get_user(second_admin).await.unwrap().unwrap().password_hash, "registered-test-hash");
}

async fn dashboard(app: &Router, token: Option<&str>) -> (StatusCode, Value) {
    let mut request = Request::get("/admin/stats");
    if let Some(token) = token { request = request.header("authorization", format!("Bearer {token}")); }
    let response = app.clone().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
    let status = response.status();
    let value = serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap();
    (status, value)
}

#[tokio::test]
async fn dashboard_returns_real_health_and_bounded_sanitized_durable_activity_without_writes() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let public = state.wdb.create_channel("public channel", wabidb::domain::ChannelKind::Text, owner, false).await.unwrap();
    let private = state.wdb.create_channel("PRIVATE-NAME-CANARY", wabidb::domain::ChannelKind::GroupDm, member, false).await.unwrap();
    let app = router(&state);
    // Waiting before the FIRST poll proves this is server lifetime, not a
    // LazyLock initialized when somebody first opens their Admin dashboard.
    tokio::time::sleep(Duration::from_millis(25)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, empty) = dashboard(&app, Some(&token(&state, owner))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["overview"]["totalAuditEntries"], 0);
    assert!(empty["recentAudit"].as_array().unwrap().is_empty());
    let health = &empty["extra"]["health"];
    assert_eq!(health["status"], "ready");
    assert_eq!(health["writerRunning"], true);
    assert_eq!(health["projectionHealthy"], true);
    assert_eq!(health["appliedCommitSeq"], before.to_string());
    assert!(health["committedSeq"].is_null());
    assert!(health["uptimeSeconds"].as_f64().unwrap() >= 0.025);
    assert!(chrono::DateTime::parse_from_rfc3339(health["sampledAt"].as_str().unwrap()).is_ok());
    assert!(health["processMemoryBytes"].is_null() || health["processMemoryBytes"].as_u64().unwrap() > 0);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);

    for role in ["Admin", "Moderator", "Member"].into_iter().cycle().take(12) {
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId":member,
            "workspaceId":"default-workspace", "role":role, "assignedBy":owner})).await.unwrap();
    }
    state.wdb.ingest_event("rbac", "remove_role", &json!({"userId":member,
        "workspaceId":"default-workspace", "role":"Member"})).await.unwrap();
    for channel in [&public, &private] {
        state.wdb.ingest_event("channel", "update_settings", &json!({"channelId":channel, "changedBy":owner,
            "changed":["PRIVATE-PAYLOAD-CANARY"], "description":"PRIVATE-PAYLOAD-CANARY", "token":"SECRET-TOKEN-CANARY"})).await.unwrap();
    }
    let before_read = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, stats) = dashboard(&app, Some(&token(&state, owner))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before_read);
    assert_eq!(stats["overview"]["totalAuditEntries"], 15);
    assert_eq!(stats["extra"]["auditCoverage"], json!(["server_roles", "channel_settings"]));
    let rows = stats["recentAudit"].as_array().unwrap();
    assert_eq!(rows.len(), 10);
    assert!(rows.windows(2).all(|pair| pair[0]["id"].as_str().unwrap().parse::<u64>().unwrap()
        > pair[1]["id"].as_str().unwrap().parse::<u64>().unwrap()));
    assert!(rows.iter().all(|row| row["createdAt"].is_null()));
    assert_eq!(rows[0]["action"], "channel_settings_updated");
    assert!(rows[0]["targetChannel"].is_null());
    assert_eq!((&rows[1]["targetChannel"], &rows[1]["performedBy"]), (&json!("public channel"), &json!("owner")));
    assert_eq!(rows[2]["action"], "role_removed");
    assert_eq!(rows[2]["targetUser"], "member");
    assert!(rows[2]["performedBy"].is_null());
    assert_eq!(rows[3]["performedBy"], "owner");
    assert_eq!(rows[3]["targetUser"], "member");
    assert_eq!(rows[3]["details"], "Assigned Member role");
    let serialized = stats.to_string();
    for secret in ["PRIVATE-NAME-CANARY", "PRIVATE-PAYLOAD-CANARY", "SECRET-TOKEN-CANARY", "registered-test-hash", "password_hash", "stream_id"] {
        assert!(!serialized.contains(secret), "must not expose {secret}");
    }
}

#[tokio::test]
async fn dashboard_is_admin_only_and_read_corruption_is_not_an_empty_server() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await; let app = router(&state);
    assert_eq!(dashboard(&app, None).await.0, StatusCode::UNAUTHORIZED);
    for user in [member, guest] { assert_eq!(dashboard(&app, Some(&token(&state, user))).await.0, StatusCode::FORBIDDEN); }
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId":member,
        "workspaceId":"default-workspace", "role":"Moderator", "assignedBy":owner})).await.unwrap();
    assert_eq!(dashboard(&app, Some(&token(&state, member))).await.0, StatusCode::FORBIDDEN);
    let engine = state.wdb.engine();
    let before = engine.applied_commit_seq();
    for (index, key) in [
        ("users", wabidb::projections::users::encode_key(999)),
        ("channels", b"broken-channel".to_vec()),
        ("audit_log", u64::MAX.to_be_bytes().to_vec()),
    ] {
        // The table of the channels has columns of its own.
        use wabidb::projections::channels::{insert_raw_for_tests, remove_raw_for_tests};
        let channel_id = (index == "channels").then(|| String::from_utf8(key.clone()).unwrap());
        let (channel, row) = (channel_id.clone(), key.clone());
        engine.change_tables(move |state| match &channel {
            Some(id) => insert_raw_for_tests(state, id, b"CORRUPTION-CANARY"),
            None => state.insert(index, row, "CORRUPTION-CANARY"),
        }).await.unwrap();
        let (status, body) = dashboard(&app, Some(&token(&state, owner))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{index}: {body}");
        assert!(body.get("overview").is_none());
        assert!(!body.to_string().contains("CORRUPTION-CANARY"));
        engine.change_tables(move |state| match &channel_id {
            Some(id) => remove_raw_for_tests(state, id),
            None => state.remove(index, &key).map(drop),
        }).await.unwrap();
        assert_eq!(dashboard(&app, Some(&token(&state, owner))).await.0, StatusCode::OK);
    }
    assert_eq!(engine.applied_commit_seq(), before);
}

#[tokio::test]
async fn dashboard_reports_degraded_when_changes_are_refused_but_reads_work() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, _, _) = seed(&state).await; let app = router(&state);
    let before = state.wdb.engine().applied_commit_seq();
    let (_, stats) = dashboard(&app, Some(&token(&state, owner))).await;
    assert_eq!(stats["extra"]["health"]["status"], "ready");
    state.wdb.engine().close();
    assert!(state.wdb.list_users().await.is_ok(), "showing what is there alone is not readiness");
    let (status, stats) = dashboard(&app, Some(&token(&state, owner))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stats["extra"]["health"]["status"], "degraded");
    assert_eq!(stats["extra"]["health"]["writerRunning"], false);
    assert_eq!(stats["extra"]["health"]["appliedCommitSeq"], before.to_string());
    assert!(!state.wdb.is_healthy());
}

#[tokio::test]
async fn badges_broadcast_authoritative_changes_and_revoked_admins_cannot_mutate() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await; let app = router(&state);
    let mut assigning_admin = Client::connect(&app, &token(&state, owner)).await;
    let mut removing_admin = Client::connect(&app, &token(&state, owner)).await;
    let mut observer = Client::connect(&app, &token(&state, member)).await;

    // Exercise real namespace fanout, not only the sender's synchronous success
    // receipt. Dropping SocketIo::emit's future would make these reads time out.
    for (event, badge, expected) in [
        ("assign-badge", "founder", json!([{"id":"founder","icon":"👑","label":"Founder"}])),
        ("remove-badge", "founder", json!([])),
        ("assign-badge", "supporter", json!([{"id":"supporter","icon":"💜","label":"Supporter"}])),
    ] {
        let request_id = format!("badge-{event}-{badge}");
        assigning_admin.emit(event, json!({"targetUserId":member,"badgeId":badge,"requestId":request_id})).await;
        let update = observer.event("user-badges-updated").await;
        assert_eq!(update["dbUserId"], member);
        assert_eq!(update["badges"], expected);
        assert!(update.get("assignedBy").is_none(), "public badge payload is not an administration audit log");
        assert!(update.get("requestId").is_none(), "private request correlation is not broadcast");
        let receipt = assigning_admin.event(&format!("{event}-success")).await;
        assert_eq!(receipt["requestId"], request_id);
        assert_eq!(receipt["targetUserId"], member);
        assert_eq!(receipt["badgeId"], badge);
        let persisted = state.wdb.list_user_badges(member).await.unwrap();
        assert_eq!(persisted.len(), expected.as_array().unwrap().len());
        if let Some(record) = persisted.first() { assert_eq!(record.badge_id, badge); }
    }

    let now = chrono::Utc::now().timestamp();
    let guest_token = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &JwtClaims {
        sub: guest.to_string(), username: "guest".into(), is_guest: true,
        exp: now + 3600, iat: now, jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
    }, &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap();
    let mut visitor = Client::connect(&app, &guest_token).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for (event, error) in [("assign-badge", "assign-badge-error"), ("remove-badge", "remove-badge-error")] {
        visitor.emit(event, json!({"targetUserId":member,"badgeId":"supporter","requestId":"guest-request"})).await;
        let denied = visitor.event(error).await;
        assert_eq!(denied["error"], "Not authorized");
        assert_eq!(denied["requestId"], "guest-request");
        assert_eq!(denied["targetUserId"], member);
        assert_eq!(denied["badgeId"], "supporter");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);

    // Both sockets were authenticated before revocation. Successful durable
    // denial now also evicts idle receivers before it returns to the caller.
    state.revoke_user(owner as i64).await.unwrap();
    let after_revocation = state.wdb.engine().projection_state().applied_commit_seq();
    assert!(after_revocation > before, "session denial is now a canonical commit");
    assigning_admin.assert_evicted(&state, "assign-badge", json!({"targetUserId":member,"badgeId":"founder"})).await;
    removing_admin.assert_evicted(&state, "remove-badge", json!({"targetUserId":member,"badgeId":"supporter"})).await;
    let retained = state.wdb.list_user_badges(member).await.unwrap();
    assert_eq!(retained.len(), 1);
    assert_eq!(retained[0].badge_id, "supporter");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), after_revocation);
    // A synchronous round trip on the observer proves no false badge mutation
    // was broadcast ahead of the revocation rejection.
    observer.emit("get-badge-catalog", Value::Null).await;
    observer.event("badge-catalog").await;
    assert!(!observer.events.iter().any(|event| event[0] == "user-badges-updated"));
}

#[tokio::test]
async fn badge_readback_failure_reports_uncertainty_without_empty_broadcast_or_success() {
    use wabidb::projections::badges::{encode_key, BadgesProjection};
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    state.wdb.ingest_event("badges", "assign_badge", &json!({
        "userId":member,"badgeId":"supporter","assignedBy":owner,
    })).await.unwrap();
    let app = router(&state);
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    let mut observer = Client::connect(&app, &token(&state, member)).await;
    // An unrelated corrupt badge row survives the requested write and makes its
    // full readback fail.
    let corrupt_key = encode_key(member, "broken-fixture");
    let key = corrupt_key.clone();
    state.wdb.engine().change_tables(|state| state.insert("user_badges", key, "BADGE-CORRUPTION-CANARY")).await.unwrap();
    assert!(state.wdb.list_user_badges(member).await.is_err());

    let projection = state.wdb.engine().projection_state();
    for (event, assigned) in [("assign-badge", true), ("remove-badge", false)] {
        let before = projection.applied_commit_seq();
        let request_id = format!("readback-{event}");
        admin.emit(event, json!({"targetUserId":member,"badgeId":"founder","requestId":request_id})).await;
        let error = admin.event(&format!("{event}-error")).await;
        assert_eq!(error["error"], "Badge change could not be confirmed");
        assert_eq!(error["requestId"], request_id);
        assert_eq!(error["targetUserId"], member);
        assert_eq!(error["badgeId"], "founder");
        assert!(!error.to_string().contains("BADGE-CORRUPTION-CANARY"));
        assert_eq!(projection.applied_commit_seq(), before + 1, "write completed before readback failed");
        assert_eq!(BadgesProjection::get_user_badge(projection, member, "founder").unwrap().is_some(), assigned);
        assert!(BadgesProjection::get_user_badge(projection, member, "supporter").unwrap().is_some());

        // Ordering barriers inspect the sender and observer, catching both a
        // fake success receipt and a synthetic empty/partial namespace update.
        for client in [&mut admin, &mut observer] {
            client.emit("get-badge-catalog", Value::Null).await;
            client.event("badge-catalog").await;
            assert!(!client.events.iter().any(|event| {
                event[0] == "user-badges-updated" || event[0] == "assign-badge-success" || event[0] == "remove-badge-success"
            }));
        }
    }

    // Removing only the injected row restores normal confirmed publication;
    // the real retained badge was never deleted as part of error handling.
    state.wdb.engine().change_tables(move |state| state.remove("user_badges", &corrupt_key).map(drop)).await.unwrap();
    admin.emit("assign-badge", json!({"targetUserId":member,"badgeId":"founder","requestId":"readback-recovered"})).await;
    assert_eq!(admin.event("assign-badge-success").await["requestId"], "readback-recovered");
    let update = observer.event("user-badges-updated").await;
    assert_eq!(update["badges"].as_array().unwrap().iter().map(|badge| badge["id"].as_str().unwrap()).collect::<Vec<_>>(),
        vec!["founder", "supporter"]);
    assert_eq!(state.wdb.list_user_badges(member).await.unwrap().len(), 2);
}

/// Bots are never staff. An admin cannot give a bot a moderator or admin
/// role, and a staff role already stored for a bot grants it nothing. The
/// Lore tiers and Member stay assignable, and people still get staff roles.
#[tokio::test]
async fn a_bot_cannot_be_given_or_use_a_moderator_or_admin_role() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let bot = state.wdb.create_user("role-bot", None, "registered-test-hash").await.unwrap();
    state.bot_registry.create(bot).await.unwrap();
    let app = router(&state);
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for role in ["mod", "admin", "owner"] {
        admin.emit("assign-role", json!({"targetUserId":bot,"roleName":role})).await;
        let (answer, body) = admin.event_one_of(&["assign-role-success", "assign-role-error"]).await;
        assert_eq!(answer, "assign-role-error", "{role} must be refused for a bot: {body}");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "a refused bot role must not be written");
    assert_eq!(state.wdb.get_user_role("default-workspace", bot).await.unwrap(), None);
    for (input, stored) in [("developer", "Developer"), ("artist", "Artist"), ("member", "Member")] {
        assert_eq!(admin.assign(bot, input, "assign-role-success").await["role"], stored);
    }
    assert_eq!(admin.assign(member, "mod", "assign-role-success").await["role"], "Moderator");
    assert!(state.has_role(member as i64, "Moderator").await);

    // A staff role stored by an older build, or by any other path.
    for role in ["Moderator", "Admin"] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId": bot, "workspaceId": "default-workspace", "role": role, "assignedBy": owner,
        })).await.unwrap();
        assert!(!state.is_admin(bot as i64).await);
        assert!(!state.has_role(bot as i64, "Moderator").await, "stored {role} must not make a bot a moderator");
        assert_eq!(state.get_user_highest_role(bot as i64).await, "Member");
    }
}

/// One shared ladder for staff powers: owner 3 > admin 2 (configured admins
/// included) > moderator 1 > everyone else 0. Bots and the Lore tiers hold no
/// staff rank, and the comparison is strict with no self exemption.
#[tokio::test]
async fn staff_rank_orders_owner_admin_moderator_and_ignores_bots_and_lore_tiers() {
    let dir = tempfile::tempdir().unwrap();
    let state = configured_server(dir.path(), vec![]).await;
    let (owner, member, _) = seed(&state).await;
    let account = |name: &'static str, role: Option<&'static str>| {
        let state = state.clone();
        async move {
            let uid = state.wdb.create_user(name, None, "registered-test-hash").await.unwrap();
            if let Some(role) = role {
                state.wdb.ingest_event("rbac", "assign_role", &json!({
                    "userId": uid, "workspaceId": "default-workspace", "role": role, "assignedBy": owner,
                })).await.unwrap();
            }
            uid as i64
        }
    };
    let admin = account("rank admin", Some("Admin")).await;
    let peer_admin = account("rank peer admin", Some("Admin")).await;
    let moderator = account("rank moderator", Some("Moderator")).await;
    let peer_moderator = account("rank peer moderator", Some("Moderator")).await;
    let developer = account("rank developer", Some("Developer")).await;
    let bot = account("rank bot", Some("Admin")).await;
    state.bot_registry.create(bot as u64).await.unwrap();
    let owner = owner as i64;
    let member = member as i64;

    // A configured admin is ranked like a stored Admin role.
    let configured_dir = tempfile::tempdir().unwrap();
    let configured = configured_server(configured_dir.path(), vec![member]).await;
    assert_eq!(configured.staff_rank(member).await, Some(2));

    assert_eq!(state.staff_rank(owner).await, Some(3));
    assert_eq!(state.staff_rank(admin).await, Some(2));
    assert_eq!(state.staff_rank(moderator).await, Some(1));
    assert_eq!(state.staff_rank(developer).await, Some(0));
    assert_eq!(state.staff_rank(member).await, Some(0));
    assert_eq!(state.staff_rank(bot).await, Some(0), "a bot holding the Admin role is not staff");
    assert_eq!(state.staff_rank(0).await, Some(0));

    assert!(state.outranks(owner, admin).await);
    assert!(state.outranks(admin, moderator).await);
    assert!(state.outranks(moderator, member).await);
    assert!(!state.outranks(admin, peer_admin).await, "equal rank is refused");
    assert!(!state.outranks(moderator, peer_moderator).await, "equal rank is refused");
    assert!(!state.outranks(admin, owner).await, "nobody outranks the owner");
    assert!(!state.outranks(bot, member).await);
    for uid in [owner, admin, moderator, member] {
        assert!(!state.outranks(uid, uid).await, "the helper has no self exemption");
    }
    assert!(state.outranks_with_owner(Some(owner), owner, admin).await);
    assert_eq!(state.staff_rank_with_owner(None, owner).await, Some(0));
}

/// A role record that no longer decodes is an unknown rank, not a member: the
/// helper fails closed (actor 0, target 3), so nobody below the owner acts on
/// an account whose stored role is unreadable (the owner may, to repair it),
/// and that account cannot act on anyone.
#[tokio::test]
async fn staff_rank_fails_closed_when_the_stored_role_does_not_decode() {
    let dir = tempfile::tempdir().unwrap();
    let state = configured_server(dir.path(), vec![]).await;
    let (owner, member, _) = seed(&state).await;
    let moderator = state.wdb.create_user("rank corrupt moderator", None, "registered-test-hash").await.unwrap();
    let unreadable = state.wdb.create_user("rank corrupt admin", None, "registered-test-hash").await.unwrap();
    for (uid, role) in [(moderator, "Moderator"), (unreadable, "Admin")] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId": uid, "workspaceId": "default-workspace", "role": role, "assignedBy": owner,
        })).await.unwrap();
    }
    // Overwrite the projection row with bytes the role record cannot decode
    // (the rbac_roles key layout: workspace length, workspace, user id).
    let workspace = "default-workspace";
    let mut key = (workspace.len() as u64).to_le_bytes().to_vec();
    key.extend_from_slice(workspace.as_bytes());
    key.extend_from_slice(&unreadable.to_le_bytes());
    let engine = state.wdb.engine();
    assert!(engine.projection_state().get("rbac_roles", &key).unwrap().is_some(), "the key layout matches the stored row");
    engine.change_tables(|state| state.insert("rbac_roles", key, "not a role record")).await.unwrap();

    let (moderator, unreadable) = (moderator as i64, unreadable as i64);
    assert_eq!(state.staff_rank(unreadable).await, None, "an unreadable role is unknown, not member");
    assert!(!state.outranks(moderator, unreadable).await, "a moderator cannot act on an unreadable role");
    assert!(!state.outranks(unreadable, member as i64).await, "an unreadable role grants no staff power");
    assert!(state.outranks(owner as i64, unreadable).await, "the owner may repair an unreadable role");
    assert_eq!(state.staff_rank(moderator).await, Some(1), "a readable row still ranks");
}

/// An admin named in the server's settings has no stored role, so the account
/// itself is what is read. When that fails, nobody but the owner may act on it.
#[tokio::test]
async fn staff_rank_is_unknown_when_the_account_of_a_configured_admin_does_not_decode() {
    // The same steps give the same numbers, and the settings need the number first.
    let (first, dir) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let number = seed(&*configured_server(first.path(), vec![]).await).await.1;
    let state = configured_server(dir.path(), vec![number as i64]).await;
    let (owner, configured, _) = seed(&state).await;
    assert_eq!(configured, number);
    let moderator = state.wdb.create_user("rank moderator", None, "registered-test-hash").await.unwrap();
    state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": moderator, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner,
    })).await.unwrap();
    let (owner, configured, moderator) = (owner as i64, configured as i64, moderator as i64);
    assert_eq!(state.staff_rank(configured).await, Some(2));

    let key = (configured as u64).to_be_bytes().to_vec();
    let engine = state.wdb.engine();
    assert!(engine.projection_state().get("users", &key).unwrap().is_some(), "the key matches the stored row");
    engine.change_tables(|state| state.insert("users", key, "not an account")).await.unwrap();

    assert_eq!(state.staff_rank(configured).await, None, "unknown, not member");
    assert!(!state.is_configured_admin(configured).await);
    assert!(!state.outranks(moderator, configured).await, "a moderator cannot act on this account");
    assert!(!state.outranks(configured, moderator).await, "nor can this account act on anyone");
    assert!(state.outranks(owner, configured).await);
}

/// The owner can still act on, and repair, an account whose stored role no
/// longer decodes; lower ranks still fail closed against it.
#[tokio::test]
async fn the_owner_can_repair_an_account_whose_stored_role_does_not_decode() {
    let dir = tempfile::tempdir().unwrap();
    let state = configured_server(dir.path(), vec![]).await;
    let (owner, _member, _) = seed(&state).await;
    let moderator = state.wdb.create_user("repair moderator", None, "registered-test-hash").await.unwrap();
    let admin = state.wdb.create_user("repair admin", None, "registered-test-hash").await.unwrap();
    let unreadable = state.wdb.create_user("repair corrupt admin", None, "registered-test-hash").await.unwrap();
    for (uid, role) in [(moderator, "Moderator"), (admin, "Admin"), (unreadable, "Admin")] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId": uid, "workspaceId": "default-workspace", "role": role, "assignedBy": owner,
        })).await.unwrap();
    }
    let workspace = "default-workspace";
    let mut key = (workspace.len() as u64).to_le_bytes().to_vec();
    key.extend_from_slice(workspace.as_bytes());
    key.extend_from_slice(&unreadable.to_le_bytes());
    let engine = state.wdb.engine();
    assert!(engine.projection_state().get("rbac_roles", &key).unwrap().is_some(), "the key layout matches the stored row");
    engine.change_tables(|state| state.insert("rbac_roles", key, "not a role record")).await.unwrap();

    let (owner, moderator, admin, unreadable) = (owner as i64, moderator as i64, admin as i64, unreadable as i64);
    assert_eq!(state.staff_rank(unreadable).await, None);
    assert!(!state.outranks(moderator, unreadable).await, "a moderator still fails closed");
    assert!(!state.outranks(admin, unreadable).await, "an admin still fails closed");
    assert!(!state.outranks(unreadable, owner).await, "nobody outranks the owner");
    assert!(state.outranks(owner, unreadable).await, "the owner may act on an unknown rank");
    assert!(!state.outranks(owner, owner).await, "the owner still has no self exemption");
    // The owner's reassignment rewrites the row and repairs the rank.
    state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": unreadable, "workspaceId": "default-workspace", "role": "Member", "assignedBy": owner,
    })).await.unwrap();
    assert_eq!(state.staff_rank(unreadable).await, Some(0), "the row decodes again");
}

/// Changing another account's server role is a staff power on that account:
/// a non-owner admin may not demote a peer admin, and may grant only roles
/// below its own rank, so only the owner makes an admin.
#[tokio::test]
async fn a_non_owner_admin_cannot_change_a_peer_admins_role_or_make_an_admin() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let admin = state.wdb.create_user("rank admin", None, "registered-test-hash").await.unwrap();
    let peer = state.wdb.create_user("rank peer admin", None, "registered-test-hash").await.unwrap();
    for uid in [admin, peer] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId":uid,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
        })).await.unwrap();
    }
    let app = router(&state);
    let mut actor = Client::connect(&app, &token(&state, admin)).await;
    let mut owner_client = Client::connect(&app, &token(&state, owner)).await;

    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for (target, role) in [(peer, "member"), (peer, "mod"), (member, "admin")] {
        let request = format!("refused-{role}-{target}");
        actor.emit("assign-role", json!({"targetUserId":target,"roleName":role,"requestId":request})).await;
        let (kind, result) = actor.event_one_of(&["assign-role-success", "assign-role-error"]).await;
        assert_eq!(result["requestId"], request);
        assert_eq!(kind, "assign-role-error", "a non-owner admin assigning {role} to {target} must be refused");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "a refused change writes nothing");
    assert_eq!(state.get_user_highest_role(peer as i64).await, "Admin");
    assert_eq!(state.get_user_highest_role(member as i64).await, "Member");

    // A role below the actor's rank on a lower-ranked account still works,
    // and the owner may make or unmake an admin.
    actor.assign(member, "mod", "assign-role-success").await;
    assert_eq!(state.get_user_highest_role(member as i64).await, "Moderator");
    owner_client.assign_with(member, "admin", Some(&stepup(&state, owner)), "assign-role-success").await;
    assert_eq!(state.get_user_highest_role(member as i64).await, "Admin");
    owner_client.assign(peer, "member", "assign-role-success").await;
    assert_eq!(state.get_user_highest_role(peer as i64).await, "Member");
}

/// Giving or taking a profile badge is a staff power on the badge holder: a
/// non-owner admin, RBAC or configured, may not touch the owner's badges or a
/// peer admin's, while it still badges a member or itself and the owner
/// badges anyone.
#[tokio::test]
async fn badges_on_the_owner_or_a_peer_admin_need_the_owner() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let admin = state.wdb.create_user("badge admin", None, "registered-test-hash").await.unwrap();
    let peer = state.wdb.create_user("badge peer admin", None, "registered-test-hash").await.unwrap();
    let configured = state.wdb.create_user("badge configured admin", None, "registered-test-hash").await.unwrap();
    for uid in [admin, peer] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId":uid,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
        })).await.unwrap();
    }
    let mut config = state.config.clone();
    config.admin_user_ids = vec![configured as i64];
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    assert!(state.is_owner(owner as i64).await);
    assert!(state.is_admin(configured as i64).await);
    let app = router(&state);
    // Indexed by OWNER, ADMIN and CONFIGURED below.
    let mut clients = [
        Client::connect(&app, &token(&state, owner)).await,
        Client::connect(&app, &token(&state, admin)).await,
        Client::connect(&app, &token(&state, configured)).await,
    ];
    const OWNER: usize = 0; const ADMIN: usize = 1; const CONFIGURED: usize = 2;
    let mut observer = Client::connect(&app, &token(&state, member)).await;

    async fn badge(client: &mut Client, event: &str, target: u64, badge: &str, request: &str) -> (String, Value) {
        client.emit(event, json!({"targetUserId":target,"badgeId":badge,"requestId":request})).await;
        let (kind, result) = client.event_one_of(&[&format!("{event}-success"), &format!("{event}-error")]).await;
        assert_eq!(result["requestId"], request);
        assert_eq!(result["targetUserId"], target);
        assert_eq!(result["badgeId"], badge);
        (kind, result)
    }
    async fn settle(observer: &mut Client) {
        observer.emit("get-badge-catalog", Value::Null).await;
        observer.event("badge-catalog").await;
    }

    let (kind, _) = badge(&mut clients[OWNER], "assign-badge", owner, "founder", "owner-self").await;
    assert_eq!(kind, "assign-badge-success");
    assert_eq!(observer.event("user-badges-updated").await["dbUserId"], owner);
    settle(&mut observer).await;
    observer.events.clear();

    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for (client, event, target, label) in [
        (ADMIN, "remove-badge", owner, "admin-removes-owner-founder"),
        (ADMIN, "assign-badge", peer, "admin-badges-peer-admin"),
        (CONFIGURED, "assign-badge", peer, "configured-admin-badges-peer-admin"),
    ] {
        let (kind, result) = badge(&mut clients[client], event, target, "founder", label).await;
        assert_eq!(kind, format!("{event}-error"), "{label} must be refused");
        assert_eq!(result["error"], "Not authorized");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "a refused badge change writes nothing");
    assert_eq!(state.wdb.list_user_badges(owner).await.unwrap().len(), 1);
    assert!(state.wdb.list_user_badges(peer).await.unwrap().is_empty());
    settle(&mut observer).await;
    assert!(!observer.events.iter().any(|event| event[0] == "user-badges-updated"),
        "a refused badge change is not broadcast");

    // A higher rank on a lower one, an account on itself, and the owner on
    // anyone still work.
    for (client, event, target, label) in [
        (ADMIN, "assign-badge", member, "admin-badges-member"),
        (ADMIN, "remove-badge", member, "admin-unbadges-member"),
        (ADMIN, "assign-badge", admin, "admin-badges-self"),
        (OWNER, "assign-badge", peer, "owner-badges-peer-admin"),
    ] {
        let (kind, _) = badge(&mut clients[client], event, target, "supporter", label).await;
        assert_eq!(kind, format!("{event}-success"), "{label} must succeed");
        assert_eq!(observer.event("user-badges-updated").await["dbUserId"], target);
    }
    assert!(state.wdb.list_user_badges(member).await.unwrap().is_empty());
    assert_eq!(state.wdb.list_user_badges(admin).await.unwrap()[0].badge_id, "supporter");
    assert_eq!(state.wdb.list_user_badges(peer).await.unwrap()[0].badge_id, "supporter");
}

/// The hand-written peer-admin guards fail closed like the rank helper: an
/// admin whose stored role no longer decodes is an unknown rank, so a non-owner
/// admin cannot reset, revoke, strip or ban it.
#[tokio::test]
async fn non_owner_admin_cannot_act_on_an_admin_whose_role_does_not_decode() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, first_admin, _) = seed(&state).await;
    let victim = state.wdb.create_user("corrupt-admin", None, "registered-test-hash").await.unwrap();
    for uid in [first_admin, victim] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({
            "userId":uid,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
        })).await.unwrap();
    }
    let workspace = "default-workspace";
    let mut key = (workspace.len() as u64).to_le_bytes().to_vec();
    key.extend_from_slice(workspace.as_bytes());
    key.extend_from_slice(&victim.to_le_bytes());
    let engine = state.wdb.engine();
    assert!(engine.projection_state().get("rbac_roles", &key).unwrap().is_some(), "the key layout matches the stored row");
    engine.change_tables(|state| state.insert("rbac_roles", key, "not a role record")).await.unwrap();
    assert!(!state.is_admin(victim as i64).await, "the corrupt row reads as no role here");

    let app = router(&state);
    let (victim_session, _) = session(&state, victim, false);
    let (_, stepup) = session(&state, first_admin, true);
    let attacker = token(&state, first_admin);
    let mut socket = Client::connect(&app, &attacker).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    assert_eq!(admin_post(&app, &attacker, Some(&stepup), "/admin/users/reset-password",
        json!({"targetUserId":victim,"newPassword":"attacker-chosen-pass-1"})).await, StatusCode::FORBIDDEN);
    assert_eq!(admin_post(&app, &attacker, Some(&stepup), "/admin/revoke/user",
        json!({"userId":victim})).await, StatusCode::FORBIDDEN);
    socket.emit("remove-role", json!({"targetUserId":victim,"roleName":"admin"})).await;
    socket.event("remove-role-error").await;
    socket.emit("admin-ban-user", json!({"targetUserId":victim,"reason":"x","requestId":"r1"})).await;
    socket.event("admin-ban-error").await;

    assert_eq!(state.wdb.get_user(victim).await.unwrap().unwrap().password_hash, "registered-test-hash");
    assert!(!state.is_token_revoked(&victim_session.jti, victim as i64, victim_session.iat).await);
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);

    // The owner may still act on, and so repair, such an account.
    let (_, owner_stepup) = session(&state, owner, true);
    assert_eq!(admin_post(&app, &token(&state, owner), Some(&owner_stepup), "/admin/revoke/user",
        json!({"userId":victim})).await, StatusCode::OK);
    assert!(state.is_token_revoked(&victim_session.jti, victim as i64, victim_session.iat).await);
}

fn guest_token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &JwtClaims {
        sub: uid.to_string(), username: "guest".into(), is_guest: true,
        exp: now + 3600, iat: now, jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
    }, &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap()
}

async fn moderator(state: &AppState, owner: u64) -> u64 {
    let uid = state.wdb.create_user("plain-moderator", None, "registered-test-hash").await.unwrap();
    state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId":uid,"workspaceId":"default-workspace","role":"Moderator","assignedBy":owner,
    })).await.unwrap();
    uid
}

async fn call(app: &Router, method: Method, token: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
    let request = Request::builder().method(method).uri(path)
        .header("authorization", format!("Bearer {token}")).header("content-type", "application/json")
        .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string()))).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Saving an admin policy is an admin power: a member, a guest and a
/// moderator are each refused before anything reaches the policy file.
#[tokio::test]
async fn non_admins_cannot_save_admin_policies_and_the_stored_policy_is_unchanged() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await;
    let moderator = moderator(&state, owner).await;
    let app = router(&state);
    let owner_token = token(&state, owner);
    let path = "/admin/policies/auth_policy";
    let file = dir.path().join("admin_policies.json");
    // The saved body is the policy itself (SavePolicyInput flattens it).
    let body = json!({"mode":"invite","allowGuest":false,"allowRegister":false,"emailVerifyRequired":false});
    let (status, original) = call(&app, Method::GET, &owner_token, path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(original["config"]["mode"], "open");
    let file_before = std::fs::read(&file).ok();

    for (label, bearer) in [("member", token(&state, member)), ("guest", guest_token(&state, guest)),
        ("moderator", token(&state, moderator))] {
        let (status, reply) = call(&app, Method::POST, &bearer, path, Some(body.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{label}: {reply}");
        assert_eq!(reply["error"], "Admin access required", "{label}");
        assert_eq!(std::fs::read(&file).ok(), file_before, "{label} wrote the policy file");
        assert_eq!(call(&app, Method::GET, &owner_token, path, None).await.1, original, "{label} changed the policy");
    }

    // The owner still saves the same body.
    let (status, reply) = call(&app, Method::POST, &owner_token, path, Some(body)).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(call(&app, Method::GET, &owner_token, path, None).await.1["config"]["mode"], "invite");
}

/// Switching a compiled-in add-on is an admin power: a member, a guest and a
/// moderator are each refused and the stored switch stays as it was.
#[tokio::test]
async fn non_admins_cannot_switch_a_compiled_in_addon() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await;
    let moderator = moderator(&state, owner).await;
    let app = router(&state);
    let file = dir.path().join("addons.json");
    assert!(!state.addon_enabled("steam", None, false).await);
    let file_before = std::fs::read(&file).ok();

    for (label, bearer) in [("member", token(&state, member)), ("guest", guest_token(&state, guest)),
        ("moderator", token(&state, moderator))] {
        let (status, reply) = call(&app, Method::POST, &bearer, "/addons/steam/switch", Some(json!({"enabled":true}))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{label}: {reply}");
        assert!(!state.addon_enabled("steam", None, false).await, "{label} switched steam on");
        assert_eq!(std::fs::read(&file).ok(), file_before, "{label} wrote the add-on switches");
    }

    // The owner still switches it.
    let (status, reply) = call(&app, Method::POST, &token(&state, owner), "/addons/steam/switch",
        Some(json!({"enabled":true}))).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["id"], "steam");
    assert_eq!(reply["enabled"], true);
    assert!(state.addon_enabled("steam", None, false).await);
}

/// Lore roles are managed by admins only: a member, a guest or a moderator
/// cannot list, create, delete or set the default policy, and nothing is
/// stored or sent.
#[tokio::test]
async fn non_admin_cannot_list_or_change_lore_roles_or_the_default_policy() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await;
    let moderator = moderator(&state, owner).await;
    let app = router(&state);
    let mut observer = Client::connect(&app, &token(&state, owner)).await;
    let before = state.lore_roles.snapshot();
    assert_ne!(before["defaultPolicy"], "open");

    for (label, bearer) in [("member", token(&state, member)), ("guest", guest_token(&state, guest)),
        ("moderator", token(&state, moderator))] {
        let mut actor = Client::connect(&app, &bearer).await;
        for (event, payload) in [
            ("lore-roles-set-default", json!({"requestId":"r1","policy":"open"})),
            ("lore-roles-upsert", json!({"requestId":"r2","id":"forged","name":"Forged","capabilities":["lore.admin"]})),
            ("lore-roles-delete", json!({"requestId":"r3","id":"forged"})),
            ("lore-roles-list", json!({"requestId":"r4"})),
            ("lore-roles-set-guest-files", json!({"requestId":"r5","allowed":true})),
        ] {
            let request = payload["requestId"].clone();
            actor.emit(event, payload).await;
            let error = actor.event("lore-roles-error").await;
            assert_eq!(error["error"], "Only admins can manage Lore roles", "{label} {event}");
            assert_eq!(error["requestId"], request, "{label} {event}");
        }
        assert!(!actor.events.iter().any(|event| event[0] == "lore-roles-updated"), "{label} was sent the roles");
        assert_eq!(state.lore_roles.snapshot(), before, "{label} changed the Lore roles");
    }
    observer.emit("get-role-definitions", json!(null)).await;
    observer.event("role-definitions-updated").await;
    assert!(!observer.events.iter().any(|event| event[0] == "lore-roles-updated"), "a refused change is not broadcast");

    // The owner still sets the default policy.
    observer.emit("lore-roles-set-default", json!({"requestId":"owner","policy":"open"})).await;
    assert_eq!(observer.event("lore-roles-updated").await["defaultPolicy"], "open");
    assert_eq!(state.lore_roles.snapshot()["defaultPolicy"], "open");
    // And whether guests may change Lore files, with a plain yes or no only.
    for allowed in [json!("true"), json!(null), json!(1)] {
        observer.emit("lore-roles-set-guest-files", json!({"requestId":"bad","allowed":allowed})).await;
        assert_eq!(observer.event("lore-roles-error").await["error"], "allowed must be true or false");
        assert!(!state.lore_roles.guest_file_changes_allowed());
    }
    observer.emit("lore-roles-set-guest-files", json!({"requestId":"yes","allowed":true})).await;
    assert_eq!(observer.event("lore-roles-updated").await["guestFileChanges"], true);
    assert!(state.lore_roles.guest_file_changes_allowed());
}

/// Removing a server role is an admin power: a member, a guest or a
/// moderator is refused, and the moderator keeps the role.
#[tokio::test]
async fn non_admin_cannot_remove_a_server_role() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, guest) = seed(&state).await;
    let moderator = moderator(&state, owner).await;
    let app = router(&state);
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    for (label, bearer) in [("member", token(&state, member)), ("guest", guest_token(&state, guest))] {
        let mut actor = Client::connect(&app, &bearer).await;
        actor.emit("remove-role", json!({"targetUserId":moderator,"roleName":"moderator"})).await;
        assert_eq!(actor.event("remove-role-error").await["error"], "Only admins can remove roles", "{label}");
        assert_eq!(state.get_user_highest_role(moderator as i64).await, "Moderator", "{label}");
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "{label} wrote a role change");
    }

    // A moderator outranks the member, so only the admin gate can refuse it.
    assert!(state.outranks(moderator as i64, member as i64).await);
    let mut actor = Client::connect(&app, &token(&state, moderator)).await;
    for target in [member, moderator] {
        actor.emit("remove-role", json!({"targetUserId":target,"roleName":"moderator"})).await;
        assert_eq!(actor.event("remove-role-error").await["error"], "Only admins can remove roles", "moderator on {target}");
    }
    assert_eq!(state.get_user_highest_role(moderator as i64).await, "Moderator");
    assert_eq!(state.get_user_highest_role(member as i64).await, "Member");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "the moderator wrote a role change");

    // The owner still removes it.
    let mut admin = Client::connect(&app, &token(&state, owner)).await;
    admin.emit("remove-role", json!({"targetUserId":moderator,"roleName":"moderator"})).await;
    assert_eq!(admin.event("remove-role-success").await["role"], "Member");
    assert_eq!(state.get_user_highest_role(moderator as i64).await, "Member");
}

/// Badges are an admin power even on one's own profile: a plain member or a
/// moderator (neither a guest) cannot give itself a badge or take one away.
#[tokio::test]
async fn ordinary_member_cannot_assign_or_remove_badges() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let moderator = moderator(&state, owner).await;
    for uid in [member, moderator] {
        state.wdb.ingest_event("badges", "assign_badge", &json!({
            "userId":uid,"badgeId":"supporter","assignedBy":owner,
        })).await.unwrap();
    }
    let app = router(&state);
    let mut observer = Client::connect(&app, &token(&state, owner)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();

    for (label, uid) in [("member", member), ("moderator", moderator)] {
        let mut actor = Client::connect(&app, &token(&state, uid)).await;
        let badges = state.wdb.list_user_badges(uid).await.unwrap();
        for (event, badge, request) in [("assign-badge", "founder", "m1"), ("remove-badge", "supporter", "m2")] {
            actor.emit(event, json!({"targetUserId":uid,"badgeId":badge,"requestId":request})).await;
            let denied = actor.event(&format!("{event}-error")).await;
            assert_eq!(denied["error"], "Not authorized", "{label} {event}");
            assert_eq!(denied["requestId"], request, "{label} {event}");
        }
        assert_eq!(state.wdb.list_user_badges(uid).await.unwrap(), badges, "{label} changed its badges");
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "{label} wrote a badge change");
    }
    observer.emit("get-badge-catalog", Value::Null).await;
    observer.event("badge-catalog").await;
    assert!(!observer.events.iter().any(|event| event[0] == "user-badges-updated"), "a refused badge change is not broadcast");

    // The owner still gives the member the same badge.
    observer.emit("assign-badge", json!({"targetUserId":member,"badgeId":"founder","requestId":"owner"})).await;
    assert_eq!(observer.event("user-badges-updated").await["dbUserId"], member);
    assert_eq!(observer.event("assign-badge-success").await["requestId"], "owner");
}

/// Question 11: making an administrator asks for the password again. The
/// owner's grant of Admin needs the owner's own step-up token minted in the
/// last two minutes and not revoked; every other role change is unchanged.
#[tokio::test]
async fn making_an_admin_needs_a_recent_owner_step_up() {
    let dir = tempfile::tempdir().unwrap(); let state = server(dir.path()).await;
    let (owner, member, _) = seed(&state).await;
    let other = state.wdb.create_user("other-member", None, "registered-test-hash").await.unwrap();
    let app = router(&state);
    let owner_access = token(&state, owner);
    let mut client = Client::connect(&app, &owner_access).await;

    let (revoked, revoked_jti, revoked_exp) = stepup_aged(&state, owner, 0);
    state.revoke_token_with_exp(revoked_jti, revoked_exp).await.unwrap();
    let stale = stepup_aged(&state, owner, 121).0;
    let for_member = stepup(&state, member);
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for (label, proof) in [
        ("no step-up", None),
        ("the owner's plain access token", Some(owner_access.as_str())),
        ("a step-up belonging to the member", Some(for_member.as_str())),
        ("a revoked owner step-up", Some(revoked.as_str())),
        ("an owner step-up minted 121 s ago", Some(stale.as_str())),
        ("garbage", Some("not-a-token")),
    ] {
        let refused = client.assign_with(member, "admin", proof, "assign-role-error").await;
        assert_eq!(refused["stepupRequired"], true, "{label}: {refused}");
        assert_eq!(refused["targetUserId"], member, "{label}");
        assert_eq!(refused["error"], "Re-enter your password to make an administrator", "{label}");
        assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before, "{label}: nothing written");
        assert_eq!(state.get_user_highest_role(member as i64).await, "Member", "{label}");
    }

    // Lower roles need no step-up, as before.
    assert_eq!(client.assign(other, "mod", "assign-role-success").await["role"], "Moderator");
    assert_eq!(client.assign(other, "member", "assign-role-success").await["role"], "Member");

    // A fresh owner step-up makes the administrator.
    let granted = client.assign_with(member, "admin", Some(&stepup(&state, owner)), "assign-role-success").await;
    assert_eq!(granted["role"], "Admin");
    assert_eq!(state.get_user_highest_role(member as i64).await, "Admin");

    // An admin with its own fresh step-up is still not the owner: the grant
    // ceiling refuses it before the step-up is looked at.
    let mut admin = Client::connect(&app, &token(&state, member)).await;
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    let refused = admin.assign_with(other, "admin", Some(&stepup(&state, member)), "assign-role-error").await;
    assert_eq!(refused["error"], "Only the server owner can make an administrator");
    assert!(refused.get("stepupRequired").is_none());
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), before);
    assert_eq!(state.get_user_highest_role(other as i64).await, "Member");
}
