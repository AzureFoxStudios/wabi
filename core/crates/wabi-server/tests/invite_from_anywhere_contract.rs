//! Somebody in another home joins with one invitation: it brings a key that
//! opens private access for what joining needs, and nothing else.
//!
//! The stand-in program carries nothing, so the tests call where its listener
//! would hand over: the port that stands in the invitation. It is a shell script,
//! so this runs on Linux and macOS only.
#![cfg(unix)]

#[path = "fixtures/fake_tailcat.rs"]
mod fake_tailcat;
#[path = "fixtures/reserved_port.rs"]
mod reserved_port;

use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use std::{net::SocketAddr, path::Path, sync::Arc, time::Duration};
use wabi_server::{
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};

const PASSWORD: &str = "Local-fixture-only-3200!";

fn config(data_dir: &Path, port: u16) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port,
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
        blacklist_file: data_dir.join("blacklist.txt").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

struct Home {
    web: reqwest::Client,
    server: u16,
    log: std::path::PathBuf,
}

impl Home {
    async fn ask(&self, port: u16, method: Method, path: &str, token: Option<&str>, body: Option<Value>) -> (StatusCode, Value) {
        let mut request = self.web.request(method, format!("http://127.0.0.1:{port}{path}"));
        if let Some(token) = token { request = request.bearer_auth(token); }
        if let Some(body) = body { request = request.json(&body); }
        let answer = request.send().await.unwrap();
        (answer.status(), answer.json().await.unwrap_or_default())
    }
    async fn get(&self, port: u16, path: &str, token: Option<&str>) -> (StatusCode, Value) {
        self.ask(port, Method::GET, path, token, None).await
    }
    async fn post(&self, port: u16, path: &str, token: Option<&str>, body: Value) -> (StatusCode, Value) {
        self.ask(port, Method::POST, path, token, Some(body)).await
    }
    async fn is_open(&self, port: u16) -> bool {
        self.web.get(format!("http://127.0.0.1:{port}/api/setup/status")).send().await.is_ok()
    }
    async fn shuts(&self, port: u16, why: &str) {
        // It stays shut: one refusal could be a listener that starts anew.
        let mut shut = 0;
        for _ in 0..80 {
            shut = if self.is_open(port).await { 0 } else { shut + 1 };
            if shut == 20 { return; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the door for invitations stayed open: {why}");
    }
    async fn opens(&self, port: u16) {
        for _ in 0..150 {
            if self.is_open(port).await { return; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the door for invitations stayed shut");
    }
    fn starts(&self, which: &str) -> Vec<String> {
        std::fs::read_to_string(format!("{}{which}", self.log.display())).unwrap_or_default().lines().map(str::to_owned).collect()
    }
}

fn key(digit: char) -> String { format!("nodekey:{}", digit.to_string().repeat(64)) }

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_friend_from_another_home_joins_with_the_invitation_alone() {
    let tmp = tempfile::tempdir().unwrap();
    let log = tmp.path().join("args.log");
    std::env::set_var("WABI_TAILCAT_BINARY", fake_tailcat::write_mock_binary(tmp.path(), &log));
    let data = tmp.path().join("data");
    std::fs::create_dir_all(data.join("tailcat")).unwrap();
    std::fs::write(data.join("tailcat/settings.json"), r#"{"enabled": false, "pipe_port": 0}"#).unwrap();
    let port = reserved_port::Port::reserve();
    let state = Arc::new(AppState::new(config(&data, port.address.port())).await.unwrap());
    let app = wabi_server::app_router::build_app_router(state.clone());
    let listener = tokio::net::TcpSocket::new_v4().unwrap();
    listener.set_reuseaddr(true).unwrap();
    listener.bind(port.address).unwrap();
    let listener = listener.listen(64).unwrap();
    tokio::spawn(async move { axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await });
    // A connection of its own for every request, so that a shut door is noticed.
    let home = Home { web: reqwest::Client::builder().pool_max_idle_per_host(0).build().unwrap(), server: port.address.port(), log };

    let (status, owner) = home.post(home.server, "/api/auth/register", None, json!({"username": "owner", "password": PASSWORD})).await;
    assert_eq!(status, StatusCode::OK, "{owner}");
    let owner_id = owner["user"]["id"].as_i64().unwrap();
    let owner = owner["token"].as_str().or(owner["accessToken"].as_str()).unwrap().to_string();
    let owner = Some(owner.as_str());
    let invite = |digit: char| json!({"expiresInHours": 24, "doorKey": key(digit)});

    // Without private access there is no such door, and no invitation is made.
    assert_eq!(home.post(home.server, "/api/invites", owner, invite('a')).await.0, StatusCode::CONFLICT);
    assert_eq!(home.post(home.server, "/api/invites", owner, json!({"expiresInHours": 24, "doorKey": "a"})).await.0, StatusCode::BAD_REQUEST);
    state.tailcat.set_enabled(true, owner_id).await.unwrap();

    // No relay: said at once, and the invitation is worth nothing.
    std::fs::write(tmp.path().join("offline"), "").unwrap();
    let (status, answer) = home.post(home.server, "/api/invites", owner, invite('a')).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{answer}");
    assert!(answer["token"].is_null());
    let listed = home.get(home.server, "/api/invites", owner).await.1;
    assert_eq!(listed["invites"][0]["revoked"], true, "{listed}");
    std::fs::remove_file(tmp.path().join("offline")).unwrap();

    // The owner's own device is in, and nothing below may cut it off.
    state.tailcat.register_key(owner_id, key('0'), None).await.unwrap();
    for _ in 0..50 {
        if state.tailcat.status().await.running { break; }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let members_before = home.starts("").len();
    assert!(home.starts("").last().unwrap().contains(&format!("--key={}/tailcat/door.private.json", data.display())));

    let (status, invitation) = home.post(home.server, "/api/invites", owner, invite('b')).await;
    assert_eq!(status, StatusCode::OK, "{invitation}");
    assert_eq!(invitation["door"]["address"], "tcINVITED1234567890");
    let door = invitation["door"]["port"].as_u64().unwrap() as u16;
    let started = home.starts(".invited");
    assert!(started.last().unwrap().contains(&format!("--allow={} {door}", key('b'))), "{started:?}");
    assert!(started.last().unwrap().contains("/tailcat/invited.private.json"));
    assert_eq!(home.post(home.server, "/api/invites", owner, invite('b')).await.0, StatusCode::CONFLICT, "one key, one invitation");
    assert_eq!(home.post(home.server, "/api/invites", owner, invite('0')).await.0, StatusCode::CONFLICT, "a device's key");

    // What joining needs, and not one path more, signed in or not.
    assert_eq!(home.get(door, "/api/setup/status", None).await.0, StatusCode::OK);
    assert_eq!(home.get(door, "/api/public/launch-page", None).await.0, StatusCode::OK);
    for path in ["/", "/api/health", "/api/channels", "/api/users", "/api/invites", "/socket.io/", "/ws", "/api/addons/tailcat/status",
        "/api/setup/status/", "/api//setup/status", "/api/setup/status%2F..", "/API/setup/status"] {
        for token in [None, owner] {
            assert_eq!(home.get(door, path, token).await.0, StatusCode::FORBIDDEN, "{path}");
        }
    }
    assert_eq!(home.post(door, "/api/auth/guest", None, json!({"username": "guest"})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(home.get(door, "/api/auth/login", None).await.0, StatusCode::FORBIDDEN);

    // The door alone is not an invitation, and the owner's password cannot be tried here.
    let (status, _) = home.post(door, "/api/auth/register", None, json!({"username": "stranger", "password": PASSWORD})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let sign_in = |name: &str| json!({"username": name, "password": PASSWORD});
    assert_eq!(home.post(home.server, "/api/auth/login", None, sign_in("owner")).await.0, StatusCode::OK);
    assert_eq!(home.post(door, "/api/auth/login", None, sign_in("owner")).await.0, StatusCode::UNAUTHORIZED);

    // In with the invitation; the answer still arrives, and the friend can come back.
    let friend = json!({"username": "friend", "password": PASSWORD, "inviteToken": invitation["token"]});
    let (status, joined) = home.post(door, "/api/auth/register", None, friend).await;
    assert_eq!(status, StatusCode::OK, "{joined}");
    let friend = joined["token"].as_str().or(joined["accessToken"].as_str()).unwrap().to_string();
    let friend = Some(friend.as_str());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(home.post(door, "/api/auth/login", None, sign_in("friend")).await.0, StatusCode::OK);
    assert_eq!(home.starts(".invited").len(), started.len(), "the door was not started again meanwhile");
    assert_eq!(home.starts("").len(), members_before, "an invitation never disturbs the members");

    // Their own device goes on the members' list; the key from the message never does.
    let device = |digit: char| json!({"publicKey": key(digit), "label": "laptop"});
    assert_eq!(home.post(door, "/api/addons/tailcat/keys", friend, device('b')).await.0, StatusCode::BAD_REQUEST);
    // As long as the members' listener does not run, the way back in stays.
    let list = || serde_json::from_slice::<Value>(&std::fs::read(data.join("tailcat/invitations.json")).unwrap()).unwrap();
    let left = || list()["keys"].as_array().unwrap().last().unwrap()["endsAt"].as_i64().unwrap() - chrono::Utc::now().timestamp();
    std::fs::write(tmp.path().join("members-fail"), "").unwrap();
    assert_eq!(home.post(door, "/api/addons/tailcat/keys", friend, device('c')).await.0, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(2500)).await;
    let tries = home.starts("").len() - members_before;
    assert!((1..=3).contains(&tries), "a listener that ends at once is started again with growing pauses: {tries} times");
    assert!(left() > 3000, "the key of the message goes on until the own device works: {} s", left());
    std::fs::remove_file(tmp.path().join("members-fail")).unwrap();
    let mut at = Value::Null;
    for _ in 0..150 {
        at = home.get(door, "/api/addons/tailcat/connect", friend).await.1;
        if at["address"].is_string() && home.starts("").last().unwrap().contains(&key('c')) { break; }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(at["address"], "tcMOCKADDRESS1234567890", "{at}");
    assert_eq!(at["invitedAddress"], "tcINVITED1234567890", "the friend compares it with the one in the message");
    assert!(home.starts("").last().unwrap().contains(&key('c')), "the friend's device is on the members' list");
    assert!(!home.starts("").iter().any(|args| args.contains(&key('b'))), "the members' door knows no invitation");
    // The answer with the address may have been lost on the way: then this key is the only way to ask again.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(left() > 3000, "being let in is not being in: {} s", left());
    let through_members_door = |token: Option<&str>| home.web
        .get(format!("http://127.0.0.1:{}/api/addons/tailcat/connect", home.server))
        .header("x-wabi-pipe-auth", state.tailcat.pipe_auth_token_for_tests())
        .bearer_auth(token.unwrap())
        .send();
    assert_eq!(through_members_door(owner).await.unwrap().status(), StatusCode::OK);
    assert!(left() > 3000, "somebody else came in: {} s", left());
    assert_eq!(home.get(home.server, "/api/addons/tailcat/connect", friend).await.0, StatusCode::OK);
    assert!(left() > 3000, "asked from somewhere else: {} s", left());
    assert_eq!(through_members_door(friend).await.unwrap().status(), StatusCode::OK);
    assert!((1..=120).contains(&left()), "the key of the message ends soon after: {} s", left());

    // The next invitation, as the app makes it, and the friend who registers once more after a lost
    // signal: whoever is inside stays inside.
    let inside = home.starts("").len();
    assert_eq!(home.post(home.server, "/api/addons/tailcat/enable", owner, json!({"confirm": true})).await.0, StatusCode::OK);
    assert_eq!(home.post(home.server, "/api/addons/tailcat/keys", friend, device('c')).await.0, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(home.starts("").len(), inside, "nobody is hung up on for an invitation");
    let status = home.get(home.server, "/api/addons/tailcat/status", owner).await.1;
    assert_eq!((status["enabled"].clone(), status["running"].clone()), (json!(true), json!(true)), "{status}");

    // A second one: the port stays, the switch shuts the door at once, and taking it back ends it.
    let (status, second) = home.post(home.server, "/api/invites", owner, invite('d')).await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["door"]["port"], door, "the port stands in the invitations that are out");
    state.tailcat.set_enabled(false, owner_id).await.unwrap();
    home.shuts(door, "private access was switched off").await;
    state.tailcat.set_enabled(true, owner_id).await.unwrap();
    state.tailcat.invited_address(&key('d')).await.unwrap();
    assert!(home.is_open(door).await);

    // The list of invitations cannot be read for a while: shut, said, and open again by itself.
    let invitations = data.join("join-invites-v1.json");
    let whole = std::fs::read(&invitations).unwrap();
    std::fs::write(&invitations, "broken").unwrap();
    state.tailcat.invitations_changed();
    home.shuts(door, "the list of invitations cannot be read").await;
    let answer = home.get(home.server, "/api/addons/tailcat/status", owner).await.1;
    assert!(answer["invitedError"].is_string(), "{answer}");
    std::fs::write(&invitations, whole).unwrap();
    home.opens(door).await;
    for id in [&invitation["id"], &second["id"]] {
        let path = format!("/api/invites/{}", id.as_str().unwrap());
        assert_eq!(home.ask(home.server, Method::DELETE, &path, owner, None).await.0, StatusCode::OK);
    }
    home.shuts(door, "every invitation was taken back").await;
    let answer = home.get(home.server, "/api/addons/tailcat/status", owner).await.1;
    assert_eq!((answer["invitedRunning"].clone(), answer["invitedError"].clone()), (json!(false), Value::Null));

    // A link for a group, taken back after somebody joined and its time was up: the list of
    // invitations has forgotten it by then, and the door has to end it all the same.
    let (status, group) = home.post(home.server, "/api/invites", owner, json!({"expiresInHours": 24, "uses": 5, "doorKey": key('f')})).await;
    assert_eq!(status, StatusCode::OK, "{group}");
    let guest = json!({"username": "guest-of-many", "password": PASSWORD, "inviteToken": group["token"]});
    let (status, next_owner) = home.post(door, "/api/auth/register", None, guest).await;
    assert_eq!(status, StatusCode::OK, "{next_owner}");
    std::fs::write(&invitations, r#"{"version": 1, "grants": []}"#).unwrap();
    state.tailcat.invitations_changed();
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert!(home.is_open(door).await, "whoever has just joined can come back");
    let path = format!("/api/invites/{}", group["id"].as_str().unwrap());
    assert_eq!(home.ask(home.server, Method::DELETE, &path, owner, None).await.0, StatusCode::OK);
    home.shuts(door, "the link was taken back").await;
    assert_eq!(home.ask(home.server, Method::DELETE, "/api/invites/unknown", owner, None).await.0, StatusCode::BAD_REQUEST);

    // The server gets another owner: the door shuts at once, and also when that fails halfway,
    // because the invitations have ended by then.
    let hand_over = || async {
        let stepup = home.post(home.server, "/api/auth/stepup", owner, json!({"password": PASSWORD})).await.1;
        home.web.post(format!("http://127.0.0.1:{}/api/admin/transfer-ownership", home.server))
            .bearer_auth(owner.unwrap())
            .header("x-stepup-token", stepup["stepup_token"].as_str().or(stepup["stepupToken"].as_str()).unwrap_or_else(|| panic!("{stepup}")))
            .json(&json!({"userId": next_owner["user"]["id"]}))
            .send().await.unwrap().status()
    };
    let note = data.join("owner_handover.json");
    std::fs::create_dir(&note).unwrap();
    assert_eq!(home.post(home.server, "/api/invites", owner, invite('1')).await.0, StatusCode::OK);
    assert_eq!(hand_over().await, StatusCode::INTERNAL_SERVER_ERROR);
    home.shuts(door, "the handover failed after the invitations had ended").await;
    std::fs::remove_dir(&note).unwrap();
    assert_eq!(home.post(home.server, "/api/invites", owner, invite('2')).await.0, StatusCode::OK);
    assert_eq!(hand_over().await, StatusCode::OK);
    home.shuts(door, "the server has another owner").await;
    let owner = next_owner["token"].as_str().or(next_owner["accessToken"].as_str());

    // A server that stops takes this door with it: the next one needs the port.
    assert_eq!(home.post(home.server, "/api/invites", owner, invite('e')).await.0, StatusCode::OK);
    assert!(home.is_open(door).await);
    state.tailcat.shutdown().await;
    assert!(!home.is_open(door).await);
}
