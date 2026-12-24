//! The owner's `call_helper_machines` setting: who may add a machine that
//! carries calls (a helper paired with the `media_relay` power). With nothing
//! saved the owner and admins may; "the owner alone" refuses admins, accepts
//! only a code the current owner made, hides the text of such codes from
//! admins and cancels every unused one. An unreadable settings file means "the
//! owner alone", and the owner is never refused. All accounts, codes and files
//! are fixtures. No failure text prints a pairing code.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    nodes::NodeCapability,
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const POLICY: &str = "/admin/policies/call_helper_machines";
const CODES: &str = "/nodes/pairing-tokens";
const NOT_THE_OWNER: &str = "Only the server owner can add call helper machines on this server";
const NOT_AN_OWNER_CODE: &str =
    "This server accepts call helper machines only from a pairing code its owner made";

struct Server {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: String,
    owner_id: i64,
    admin: String,
    admin_id: i64,
    /// An admin only by the server configuration.
    configured: String,
    member: String,
}

impl Server {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let mut state = AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "call-helper-setting-contract-only".into(),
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
        })
        .await
        .unwrap();
        let mut ids = Vec::new();
        for name in ["owner", "admin", "configured", "member"] {
            ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
        }
        state.config.admin_user_ids = vec![ids[2] as i64];
        state.wdb.claim_owner(ids[0]).await.unwrap();
        *state.owner_user_id.write().await = Some(ids[0] as i64);
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({"userId": ids[1], "workspaceId": "default-workspace", "role": "Admin", "assignedBy": ids[0]}),
            )
            .await
            .unwrap();
        let state = Arc::new(state);
        let app = create_api_router(state.clone()).with_state(state.clone());
        let bearer = |id: u64| token(&state, id);
        Server {
            owner: bearer(ids[0]),
            owner_id: ids[0] as i64,
            admin: bearer(ids[1]),
            admin_id: ids[1] as i64,
            configured: bearer(ids[2]),
            member: bearer(ids[3]),
            dir,
            state,
            app,
        }
    }

    async fn call(&self, method: &str, path: &str, bearer: Option<&str>, body: Value) -> (StatusCode, Value) {
        call(&self.app, method, path, bearer, &[], body).await
    }

    async fn make(&self, bearer: &str, powers: &[&str]) -> (StatusCode, Value) {
        self.call("POST", CODES, Some(bearer), json!({"label": "helper", "capabilities": powers})).await
    }

    /// A code's text, from an account that is expected to be allowed to make it.
    async fn code(&self, bearer: &str, powers: &[&str]) -> String {
        let (status, body) = self.make(bearer, powers).await;
        assert_eq!(status, StatusCode::OK);
        body["token"].as_str().unwrap().to_string()
    }

    async fn join(&self, code: &str) -> (StatusCode, Value) {
        self.call("POST", "/nodes/join", None, join_body(code)).await
    }

    async fn set(&self, on: bool) {
        let (status, body) = self.call("POST", POLICY, Some(&self.owner), json!({"adminsMayAdd": on})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["config"]["adminsMayAdd"], json!(on));
    }

    fn write_policy(&self, text: &str) {
        std::fs::write(self.dir.path().join("admin_policies.json"), text).unwrap();
    }

    fn policy(&self) -> Option<Vec<u8>> {
        std::fs::read(self.dir.path().join("admin_policies.json")).ok()
    }

    fn registry_file(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.dir.path().join("node_registry.json")).unwrap()).unwrap()
    }

    async fn machines(&self) -> usize {
        self.state.node_registry.list_nodes().await.len()
    }

    async fn codes(&self) -> usize {
        self.state.node_registry.list_pairing_tokens().await.len()
    }
}

const OWNER_ALONE: &str = r#"{"call_helper_machines":{"adminsMayAdd":false}}"#;

fn token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat: now - 10,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn join_body(code: &str) -> Value {
    json!({"token": code, "displayName": "helper", "publicKey": "fixture-key", "reachability": "outbound_only", "endpoint": null})
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    headers: &[(&str, &str)],
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
    if let Some(bearer) = bearer {
        request = request.header("authorization", format!("Bearer {bearer}"));
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let body = if body.is_null() { Body::empty() } else { Body::from(body.to_string()) };
    let response = app.clone().oneshot(request.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn owner_alone_refuses_an_admins_call_helper_code_and_nothing_else() {
    let s = Server::start().await;
    assert_eq!(s.make(&s.admin, &["media_relay"]).await.0, StatusCode::OK, "nothing saved: admins may");
    s.set(false).await;
    let stored: Value = serde_json::from_slice(&s.policy().unwrap()).unwrap();
    let stored = &stored["call_helper_machines"];
    assert_eq!((&stored["adminsMayAdd"], &stored["changedBy"]), (&json!(false), &json!(s.owner_id)));
    chrono::DateTime::parse_from_rfc3339(stored["changedAt"].as_str().unwrap()).unwrap();

    let before = s.codes().await;
    for (who, powers) in [
        (&s.admin, &["media_relay"][..]),
        (&s.configured, &["media_relay"][..]),
        (&s.admin, &["cpu_worker", "media_relay"][..]),
    ] {
        let (status, body) = s.make(who, powers).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(NOT_THE_OWNER)));
    }
    assert_eq!(s.codes().await, before, "a refused code was stored");
    for power in ["cpu_worker", "blob_cache", "standby"] {
        assert_eq!(s.make(&s.admin, &[power]).await.0, StatusCode::OK, "{power}");
    }
    assert_eq!(s.make(&s.owner, &["media_relay"]).await.0, StatusCode::OK);
    s.set(true).await;
    assert_eq!(s.make(&s.admin, &["media_relay"]).await.0, StatusCode::OK);
}

#[tokio::test]
async fn switching_to_owner_alone_cancels_unused_call_helper_codes() {
    let s = Server::start().await;
    let by_owner = s.code(&s.owner, &["media_relay"]).await;
    let by_admin = s.code(&s.admin, &["media_relay"]).await;
    let worker = s.code(&s.owner, &["cpu_worker"]).await;
    let used = s.code(&s.admin, &["media_relay"]).await;
    assert_eq!(s.join(&used).await.0, StatusCode::OK);
    let (_, list) = s.call("GET", CODES, Some(&s.admin), Value::Null).await;
    assert!(list["items"].as_array().unwrap().iter().any(|item| item["token"] == json!(by_owner)));

    s.set(false).await;
    let (status, body) = s.join(&by_owner).await;
    assert_eq!((status, body["error"].as_str()), (StatusCode::BAD_REQUEST, Some("pairing token expired")));
    assert_eq!(s.join(&by_admin).await.0, StatusCode::FORBIDDEN, "an admin's code after the switch");
    assert_eq!(s.machines().await, 1, "only the machine paired before");
    assert_eq!(s.join(&worker).await.0, StatusCode::OK);

    // Cancelled for good: allowing admins again brings no code back.
    s.set(true).await;
    for code in [&by_owner, &by_admin] {
        assert_eq!(s.join(code).await.0, StatusCode::BAD_REQUEST);
    }
    // Also after a restart: the end time is in the file.
    let now = chrono::Utc::now();
    for row in s.registry_file()["pairing_tokens"].as_array().unwrap() {
        if row["capabilities"] == json!(["media_relay"]) && row["usedAt"].is_null() {
            assert!(row["expiresAt"].as_str().unwrap().parse::<chrono::DateTime<chrono::Utc>>().unwrap() <= now);
        }
    }
}

#[tokio::test]
async fn only_the_owner_changes_the_call_helper_setting() {
    let s = Server::start().await;
    for preexisting in [false, true] {
        if preexisting {
            s.write_policy(r#"{"translator_assist":{"communityTranslatorUrl":"","label":""}}"#);
        }
        let before = s.policy();
        for who in [&s.admin, &s.configured, &s.member] {
            for body in [json!({"adminsMayAdd": false}), json!({}), json!("text")] {
                assert_eq!(s.call("POST", POLICY, Some(who), body).await.0, StatusCode::FORBIDDEN);
            }
        }
        // Not even an object: refused by the shared body reader.
        assert_eq!(s.call("POST", POLICY, Some(&s.owner), json!("text")).await.0, StatusCode::UNPROCESSABLE_ENTITY);
        for body in [json!({}), json!({"adminsMayAdd": "true"}), json!({"adminsMayAdd": true, "changedBy": 9})] {
            assert_eq!(s.call("POST", POLICY, Some(&s.owner), body).await.0, StatusCode::BAD_REQUEST);
        }
        assert!(s.policy() == before, "a refused save changed the file");
    }
    let (status, body) = s.call("GET", POLICY, Some(&s.admin), Value::Null).await;
    assert_eq!((status, &body["config"]["adminsMayAdd"]), (StatusCode::OK, &json!(true)));
    assert_eq!(s.call("GET", POLICY, Some(&s.member), Value::Null).await.0, StatusCode::FORBIDDEN);
    assert_eq!(s.make(&s.member, &["media_relay"]).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn the_reader_takes_the_strict_side_when_the_file_cannot_be_read() {
    let s = Server::start().await;
    assert!(s.state.admins_may_add_call_helpers().await, "no file");
    for (text, on) in [
        ("{}", true),
        (r#"{"call_helper_machines":{"adminsMayAdd":true}}"#, true),
        ("[]", false),
        (r#"{"call_helper_machines":true}"#, false),
        (r#"{"call_helper_machines":{}}"#, false),
        (r#"{"call_helper_machines":{"adminsMayAdd":"true"}}"#, false),
        (OWNER_ALONE, false),
        ("not json", false),
    ] {
        s.write_policy(text);
        assert_eq!(s.state.admins_may_add_call_helpers().await, on, "{text}");
    }
    // "not json" is in place.
    assert_eq!(s.make(&s.admin, &["media_relay"]).await.0, StatusCode::FORBIDDEN);
    let code = s.code(&s.owner, &["media_relay"]).await;
    for on in [true, false] {
        let (status, _) = s.call("POST", POLICY, Some(&s.owner), json!({"adminsMayAdd": on})).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
    assert_eq!(s.policy().unwrap(), b"not json");
    assert_eq!(s.join(&code).await.0, StatusCode::OK, "a save that failed cancelled the owner's code");

    let path = s.dir.path().join("admin_policies.json");
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(!s.state.admins_may_add_call_helpers().await, "a directory in its place");
    assert_eq!(s.make(&s.owner, &["media_relay"]).await.0, StatusCode::OK);
}

#[tokio::test]
async fn under_owner_alone_only_the_owners_code_pairs_a_call_helper() {
    let s = Server::start().await;
    let (status, made) = s
        .call("POST", CODES, Some(&s.admin), json!({"label": "c1", "capabilities": ["media_relay"], "createdBy": s.owner_id}))
        .await;
    assert_eq!((status, &made["createdBy"]), (StatusCode::OK, &json!(s.admin_id)));
    let c1 = made["token"].as_str().unwrap();
    assert_eq!(s.registry_file()["pairing_tokens"][0]["createdBy"], json!(s.admin_id));
    // By hand, so nothing is cancelled.
    s.write_policy(OWNER_ALONE);
    let no_maker = s
        .state
        .node_registry
        .create_pairing_token("old".into(), vec![NodeCapability::MediaRelay], Duration::from_secs(60))
        .await
        .unwrap()
        .token;
    for code in [c1, &no_maker] {
        let (status, body) = s.join(code).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(NOT_AN_OWNER_CODE)));
    }
    assert_eq!(s.machines().await, 0);
    assert!(s.state.node_registry.list_pairing_tokens().await.iter().all(|code| code.used_at.is_none()));
    assert_eq!(s.join("unknown").await.1["error"], "pairing token not found");

    let c2 = s.code(&s.owner, &["media_relay"]).await;
    assert_eq!(s.join(&c2).await.0, StatusCode::OK);
    assert_eq!(s.registry_file()["nodes"][0]["pairedBy"], json!(s.owner_id));
    let (_, list) = s.call("GET", "/nodes", Some(&s.owner), Value::Null).await;
    assert_eq!(list["nodes"][0]["pairedBy"], json!(s.owner_id));
    assert_eq!(list["nodes"][0]["capabilities"], json!(["media_relay"]));

    let worker = s.code(&s.admin, &["cpu_worker"]).await;
    assert_eq!(s.join(&worker).await.0, StatusCode::OK);
    assert_eq!(s.registry_file()["nodes"][1]["pairedBy"], json!(s.admin_id));
}

#[tokio::test]
async fn under_owner_alone_admins_do_not_see_call_helper_code_text() {
    let s = Server::start().await;
    s.code(&s.owner, &["media_relay"]).await;
    s.code(&s.owner, &["cpu_worker"]).await;
    let shown = |list: Value| -> Vec<bool> {
        list["items"].as_array().unwrap().iter()
            .map(|item| {
                assert!(item["label"] == "helper" && item["expiresAt"].is_string());
                item["token"] != ""
            })
            .collect()
    };
    for (text, admin_sees) in [("{}", vec![true, true]), (OWNER_ALONE, vec![false, true]), ("not json", vec![false, true])] {
        s.write_policy(text);
        assert_eq!(shown(s.call("GET", CODES, Some(&s.admin), Value::Null).await.1), admin_sees, "{text}");
        assert_eq!(shown(s.call("GET", CODES, Some(&s.owner), Value::Null).await.1), [true, true], "{text}");
    }
}

#[tokio::test]
async fn an_unreadable_settings_file_keeps_the_owner_able_to_pair() {
    let s = Server::start().await;
    let by_admin = s.code(&s.admin, &["media_relay"]).await;
    s.write_policy("not json");
    assert_eq!(s.join(&by_admin).await.0, StatusCode::FORBIDDEN);
    let by_owner = s.code(&s.owner, &["media_relay"]).await;
    assert_eq!(s.join(&by_owner).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_previous_owners_code_is_refused_after_a_transfer() {
    let s = Server::start().await;
    s.write_policy(OWNER_ALONE);
    let code = s.code(&s.owner, &["media_relay"]).await;
    assert!(s.state.set_owner_durably(s.admin_id, None).await.unwrap());
    assert_eq!(s.join(&code).await.0, StatusCode::FORBIDDEN);
    let code = s.code(&s.admin, &["media_relay"]).await;
    assert_eq!(s.join(&code).await.0, StatusCode::OK, "the new owner's code");
}

#[tokio::test]
async fn a_helper_machine_is_not_told_who_made_its_code() {
    let s = Server::start().await;
    let code = s.code(&s.owner, &["media_relay"]).await;
    let (status, joined) = s.join(&code).await;
    assert_eq!(status, StatusCode::OK);
    let (status, beat) = call(
        &s.app,
        "POST",
        &format!("/nodes/{}/heartbeat", joined["node"]["nodeId"].as_str().unwrap()),
        None,
        &[("x-wabi-node-secret", joined["nodeSecret"].as_str().unwrap())],
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    for answer in [&joined, &beat] {
        assert!(answer["node"]["nodeId"].is_string());
        assert!(answer["node"].get("pairedBy").is_none_or(Value::is_null));
    }
    assert_eq!(s.registry_file()["nodes"][0]["pairedBy"], json!(s.owner_id));
}

/// With the default setting too, a code made by an admin who was banned or is
/// no longer an admin pairs nothing, and the answer does not say which.
#[tokio::test]
async fn a_code_ends_with_its_makers_standing() {
    let s = Server::start().await;
    let by_banned = s.code(&s.admin, &["media_relay"]).await;
    let worker = s.code(&s.admin, &["cpu_worker"]).await;
    let blacklist = s.state.get_blacklist().await.unwrap();
    blacklist.add_user(s.admin_id, "test", None).await.unwrap();
    let banned = s.join(&by_banned).await;
    assert_eq!(banned.0, StatusCode::FORBIDDEN);
    // The owner's setting is about call helpers only; a banned maker is asked for with every power.
    assert_eq!(s.join(&worker).await, banned);
    blacklist.remove_user(s.admin_id).await.unwrap();
    s.state.wdb.ingest_event("rbac", "remove_role",
        &json!({"userId": s.admin_id, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": s.owner_id}))
        .await.unwrap();
    assert!(!s.state.is_admin(s.admin_id).await);
    assert_eq!(s.join(&by_banned).await, banned, "the same answer for both");
    assert_eq!(s.machines().await, 0);
    // A banned person's code is not the owner's trouble.
    let by_owner = s.code(&s.owner, &["media_relay"]).await;
    assert_eq!(s.join(&by_owner).await.0, StatusCode::OK);
}

#[tokio::test]
async fn one_code_used_twice_at_once_pairs_one_machine() {
    let s = Server::start().await;
    let code = s.code(&s.owner, &["media_relay"]).await;
    let (a, b, c) = tokio::join!(s.join(&code), s.join(&code), s.join(&code));
    let mut answers = [a.0, b.0, c.0];
    answers.sort();
    assert_eq!(answers, [StatusCode::OK, StatusCode::BAD_REQUEST, StatusCode::BAD_REQUEST]);
    assert_eq!(s.machines().await, 1);
}

/// Codes are made and used while the owner switches. Whatever the order, no
/// unused call helper code is left afterwards, and nobody joins with one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_code_survives_a_switch_in_the_same_moment() {
    let s = Arc::new(Server::start().await);
    for round in 0..8u64 {
        s.set(true).await;
        let mut early = Vec::new();
        for _ in 0..6 {
            early.push(s.code(&s.admin, &["media_relay"]).await);
        }
        let mut work = tokio::task::JoinSet::new();
        for code in early.clone() {
            let s = s.clone();
            work.spawn(async move {
                let status = s.join(&code).await.0;
                assert!(matches!(status, StatusCode::OK | StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN));
            });
        }
        for _ in 0..6 {
            let s = s.clone();
            work.spawn(async move {
                let status = s.make(&s.admin, &["media_relay"]).await.0;
                assert!(matches!(status, StatusCode::OK | StatusCode::FORBIDDEN));
            });
        }
        tokio::time::sleep(Duration::from_millis(round)).await;
        s.set(false).await;
        let machines = s.machines().await;
        while let Some(result) = work.join_next().await {
            result.unwrap();
        }
        assert_eq!(s.machines().await, machines, "a machine joined after the switch was answered");
        let now = chrono::Utc::now();
        let left = s.state.node_registry.list_pairing_tokens().await.iter()
            .filter(|code| code.used_at.is_none() && code.expires_at > now)
            .count();
        assert_eq!(left, 0, "round {round}: usable call helper codes left");
    }
}

#[test]
fn the_change_signal_carries_nothing() {
    let source = include_str!("../src/api/admin.rs");
    assert!(source.contains(r#"emit("call-helper-machines-updated", &json!({}))"#));
}

#[test]
fn operator_docs_describe_the_call_helper_setting() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    for (file, words) in [
        ("docs/NETWORKING.md", &["call_helper_machines", "adminsMayAdd", "media_relay"][..]),
        ("docs/deployment/SHARED_MEDIA_NODE_SETUP.md", &["/api/nodes/pairing-tokens", "/revoke"][..]),
        ("docs/deployment/BACKUP_AND_RECOVERY.md", &["call_helper_machines", "node_registry.json"][..]),
    ] {
        let text = std::fs::read_to_string(root.join(file)).unwrap();
        for word in words {
            assert!(text.contains(word), "{file} does not mention {word}");
        }
    }
}
