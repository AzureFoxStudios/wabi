//! The marker behind the owner's first-time set-up (`ownerSetupPending` in
//! server_center.json): a new server sets it when its first account claims it,
//! only the owner is told about it, only the owner clears it, and clearing it
//! changes no rule. All accounts are made up.
use std::{net::SocketAddr, path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

const RECEPTION: &str = "/server-center/reception";
const DONE: &str = "/server-center/owner-setup/done";
const DESKTOP: &str = "private-desktop-bootstrap-capability-for-test";

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "owner-setup-test-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

struct Server {
    state: Arc<AppState>,
    app: Router,
}

/// Opened again after a stop, too: the data lock of the stopped one may take a moment to go.
async fn open(path: &Path, desktop: bool) -> Server {
    let state = writer_drain::retry(
        || AppState::new_with_desktop_bootstrap(config(path), desktop.then(|| DESKTOP.to_owned())),
        writer_drain::is_already_running,
    ).await.unwrap();
    let state = Arc::new(state);
    let app = create_api_router(state.clone()).with_state(state.clone());
    Server { state, app }
}

impl Server {
    async fn call(&self, method: &str, path: &str, authorization: Option<&str>, body: Value) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(path)
            .header("content-type", "application/json").header("x-wabi-bootstrap-token", DESKTOP);
        if let Some(authorization) = authorization { request = request.header("authorization", authorization); }
        let mut request = request.body(Body::from(body.to_string())).unwrap();
        static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(1);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed).to_be_bytes();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([10, 7, n[0], n[1]], 42001))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
    }

    /// Registers through the real route: (account id, credential).
    async fn register(&self, name: &str) -> (u64, String) {
        let (status, body) = self.call("POST", "/auth/register", None, json!({"username": name, "password": "Local-fixture-only-3200!"})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        (body["user"]["id"].as_u64().unwrap(), format!("Bearer {}", body["accessToken"].as_str().unwrap()))
    }

    /// `ownerSetupPending` as this person is told, or `None` when it is not there at all.
    async fn told(&self, who: &str) -> Option<bool> {
        let (status, body) = self.call("GET", RECEPTION, Some(who), Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body.get("ownerSetupPending").map(|value| value.as_bool().unwrap())
    }

    async fn done(&self, who: Option<&str>) -> StatusCode {
        self.call("POST", DONE, who, json!({})).await.0
    }

    fn token(&self, uid: u64, is_guest: bool) -> String {
        let now = chrono::Utc::now().timestamp();
        let claims = JwtClaims {
            sub: uid.to_string(), username: format!("account-{uid}"), is_guest, exp: now + 3600, iat: now,
            jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
        };
        let key = jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes());
        format!("Bearer {}", jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap())
    }

    /// An admin, a member, a guest and a bot, each with a credential.
    async fn everybody_else(&self, owner: u64) -> Vec<(&'static str, String)> {
        let (admin, admin_token) = self.register("second_admin").await;
        let row = json!({"userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner});
        self.state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
        let (moderator, moderator_token) = self.register("a_moderator").await;
        let row = json!({"userId": moderator, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner});
        self.state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
        let (_, member_token) = self.register("a_member").await;
        let guest = self.state.wdb.create_user("visitor", None, "").await.unwrap();
        let bot = self.state.wdb.create_user("helper-bot", None, "dummy-bot-hash").await.unwrap();
        let (key, _) = self.state.bot_registry.create(bot).await.unwrap();
        vec![("admin", admin_token), ("moderator", moderator_token), ("member", member_token),
            ("guest", self.token(guest, true)), ("bot", format!("Bot {key}"))]
    }
}

#[tokio::test]
async fn only_the_owner_of_a_new_server_is_told_and_only_they_finish_it() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), false).await;
    let (owner, owner_token) = s.register("first_owner").await;
    assert_eq!(s.told(&owner_token).await, Some(true));

    let others = s.everybody_else(owner).await;
    for (who, credential) in &others {
        assert_eq!(s.told(credential).await, None, "{who} is told that there is a set-up");
        assert_eq!(s.done(Some(credential)).await, StatusCode::FORBIDDEN, "{who}");
        assert_eq!(s.told(&owner_token).await, Some(true), "{who} finished the owner's set-up");
    }
    assert_eq!(s.done(None).await, StatusCode::UNAUTHORIZED);
    assert_eq!(s.told(&owner_token).await, Some(true));

    // A second device of the owner sees the same, and both may say "done".
    let second_device = s.token(owner, false);
    assert_eq!(s.told(&second_device).await, Some(true));
    assert_eq!(s.done(Some(&owner_token)).await, StatusCode::OK);
    assert_eq!(s.done(Some(&second_device)).await, StatusCode::OK);
    for credential in [&owner_token, &second_device] { assert_eq!(s.told(credential).await, Some(false)); }
    for (who, credential) in &others { assert_eq!(s.told(credential).await, None, "{who}"); }

    // Finished stays finished after a restart.
    drop(s);
    let s = open(dir.path(), false).await;
    assert_eq!(s.told(&owner_token).await, Some(false));
}

#[tokio::test]
async fn the_desktop_apps_own_server_offers_it_too_and_a_restart_keeps_it() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), true).await;
    let (_, owner) = s.register("host_owner").await;
    assert_eq!(s.told(&owner).await, Some(true));
    drop(s);
    let s = open(dir.path(), true).await;
    assert_eq!(s.told(&owner).await, Some(true), "closing the app before finishing keeps it");
    assert_eq!(s.done(Some(&owner)).await, StatusCode::OK);
}

/// An update never interrupts a server that has an owner, and a backup brings
/// back what it holds: made before the owner was through, the set-up is offered
/// once more; made afterwards, it is not.
#[tokio::test]
async fn an_older_server_is_not_interrupted_and_a_backup_brings_back_what_it_holds() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("server_center.json");
    let s = open(dir.path(), false).await;
    let (_, owner) = s.register("first_owner").await;
    let before = std::fs::read(&file).unwrap();
    assert_eq!(s.done(Some(&owner)).await, StatusCode::OK);
    let after = std::fs::read(&file).unwrap();
    drop(s);

    let mut older: Value = serde_json::from_slice(&before).unwrap();
    older.as_object_mut().unwrap().remove("ownerSetupPending").expect("the marker is in the file");
    for (what, saved, expected) in [
        ("a server set up by an older version", Some(serde_json::to_vec(&older).unwrap()), false),
        ("no file at all", None, false),
        ("a backup from before", Some(before), true),
        ("a backup from afterwards", Some(after), false),
    ] {
        match saved {
            Some(bytes) => std::fs::write(&file, bytes).unwrap(),
            // Never had one: a server that had it and lost it lets nobody join.
            None => for gone in [&file, &dir.path().join("seen_files.json")] {
                std::fs::remove_file(gone).unwrap();
            },
        }
        let s = open(dir.path(), false).await;
        assert_eq!(s.told(&owner).await, Some(expected), "{what}");
        // Somebody who registers now is not the first, so nothing is set.
        s.register(&format!("later_{}", what.len())).await;
        assert_eq!(s.told(&owner).await, Some(expected), "{what}");
        drop(s);
    }
}

#[tokio::test]
async fn finishing_changes_no_rule_and_a_failed_save_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let s = open(dir.path(), false).await;
    let (_, owner) = s.register("first_owner").await;
    let policies = dir.path().join("admin_policies.json");
    std::fs::write(&policies, r#"{"channel_deletion":{"adminsMayDelete":true}}"#).unwrap();
    let rules = |list: Value| list["rules"].clone();
    let before = rules(s.call("GET", "/admin/server-rules", Some(&owner), Value::Null).await.1);

    // The settings file's place is taken by a folder, so nothing can be saved.
    let file = dir.path().join("server_center.json");
    let saved = std::fs::read(&file).unwrap();
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    std::fs::write(file.join("in-the-way"), "").unwrap();
    assert_eq!(s.done(Some(&owner)).await, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(s.told(&owner).await, Some(true), "a failed save counted as done");
    std::fs::remove_dir_all(&file).unwrap();
    std::fs::write(&file, saved).unwrap();

    assert_eq!(s.done(Some(&owner)).await, StatusCode::OK);
    assert_eq!(std::fs::read_to_string(&policies).unwrap(), r#"{"channel_deletion":{"adminsMayDelete":true}}"#);
    let after = rules(s.call("GET", "/admin/server-rules", Some(&owner), Value::Null).await.1);
    assert_eq!(before, after);
}
