//! How word filters (safety rules) treat an admin: the owner's choice between
//! skipping them, only blocking a match, and the full rule. And how long a
//! Timeout rule may last. Made-up accounts on throwaway servers.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabi_server::{
    socketio::create_socket_layer,
    state::SafetyAdminMode::{Block, Full, Skip},
};
use wabidb::{domain::ChannelKind, domain::MemberRole, engine::wabi_store::WabiStore};

#[path = "fixtures/ai_space_server.rs"]
mod server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;
use server::Server;
use socket_client::Client;

const PATH: &str = "/admin/policies/safety_rules_for_admins";

async fn start() -> (Server, String) {
    let mut s = Server::start().await;
    s.app = s.app.clone().layer(create_socket_layer(s.state.clone()));
    let room = s.room("chat", ChannelKind::Text).await;
    for user in [s.owner, s.admin, s.moderator] {
        s.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
    }
    let rule = |pattern: &str, action: &str| json!({"id": pattern, "enabled": true, "name": pattern, "pattern": pattern,
        "match": "contains", "caseSensitive": false, "action": action, "timeoutMinutes": 5});
    let rules = json!({"enabled": true, "rules": [rule("blockword", "delete"), rule("timeoutword", "timeout"), rule("banword", "ban")]});
    let (status, reply) = s.call("PUT", "/server-center/safety", &s.bearer(s.owner), rules).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    (s, room)
}

fn save(s: &Server, text: &str) {
    std::fs::write(s.dir.path().join("admin_policies.json"), text).unwrap();
}

fn mode(name: &str) -> String {
    json!({"safety_rules_for_admins": {"mode": name}}).to_string()
}

async fn restricted(s: &Server, room: &str, user: u64) -> bool {
    let list = s.state.get_blacklist().await.unwrap();
    list.is_channel_timed_out(room, user as i64).await.is_some() || list.is_channel_banned(room, user as i64).await.is_some()
}

async fn free(s: &Server, room: &str, user: u64) {
    let list = s.state.get_blacklist().await.unwrap();
    list.remove_channel_restriction(room, user as i64, true).await.unwrap();
    list.remove_channel_restriction(room, user as i64, false).await.unwrap();
}

async fn post(s: &Server, room: &str, user: u64, text: &str) -> (StatusCode, Value) {
    s.call("POST", "/messages", &s.bearer(user), json!({"channel_id": room, "content": text})).await
}

/// The refusal code of a socket send or edit; None when it went through.
async fn send(client: &mut Client, room: &str, text: &str) -> Option<String> {
    client.emit("message", json!({"channelId": room, "clientMessageId": uuid::Uuid::new_v4().to_string(), "text": text})).await;
    let (event, reply) = client.one_of(&["message-error", "message-accepted"]).await;
    (event == "message-error").then(|| reply["code"].as_str().unwrap().to_owned())
}

async fn edit(client: &mut Client, room: &str, message: &str, text: &str) -> Option<String> {
    client.emit("edit-message", json!({"channelId": room, "messageId": message, "newText": text})).await;
    let (event, reply) = client.one_of(&["edit-error", "message-edited"]).await;
    (event == "edit-error").then(|| reply["code"].as_str().unwrap_or("none").to_owned())
}

#[tokio::test]
async fn nothing_saved_skips_admins_and_anything_unreadable_blocks() {
    let (s, _) = start().await;
    assert_eq!(s.state.safety_rules_for_admins().await, Skip);
    save(&s, &json!({"other": 1}).to_string());
    assert_eq!(s.state.safety_rules_for_admins().await, Skip);
    for broken in ["not json", "[]", r#"{"safety_rules_for_admins":{"mode":"lenient"}}"#, r#"{"safety_rules_for_admins":true}"#, r#"{"safety_rules_for_admins":{}}"#, r#"{"safety_rules_for_admins":null}"#] {
        save(&s, broken);
        assert_eq!(s.state.safety_rules_for_admins().await, Block, "{broken}");
    }
    for (name, expected) in [("skip", Skip), ("block", Block), ("full", Full)] {
        save(&s, &mode(name));
        assert_eq!(s.state.safety_rules_for_admins().await, expected);
    }
}

#[tokio::test]
async fn only_the_owner_changes_it_and_needs_no_password() {
    let (s, _) = start().await;
    let (status, reply) = s.call("GET", PATH, &s.bearer(s.admin), json!(null)).await;
    assert_eq!((status, &reply["config"]["mode"]), (StatusCode::OK, &json!("skip")), "{reply}");
    let file = || std::fs::read(s.dir.path().join("admin_policies.json")).ok();
    let before = file();
    for user in [s.admin, s.moderator, s.member] {
        let (status, reply) = s.call("POST", PATH, &s.bearer(user), json!({"mode": "full"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{reply}");
    }
    for bad in [json!({"mode": "x"}), json!({}), json!({"mode": "skip", "changedBy": 9})] {
        let (status, _) = s.call("POST", PATH, &s.bearer(s.owner), bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    assert_eq!(file(), before);
    for name in ["full", "block", "skip"] {
        let (status, reply) = s.call("POST", PATH, &s.bearer(s.owner), json!({"mode": name})).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        let saved: Value = serde_json::from_slice(&file().unwrap()).unwrap();
        assert_eq!((&saved["safety_rules_for_admins"]["mode"], &saved["safety_rules_for_admins"]["changedBy"]), (&json!(name), &json!(s.owner)));
    }
    save(&s, "not json");
    // The running server keeps its own copy, so ask a freshly started one.
    let again = wabi_server::api::routes::create_api_router(s.state.clone()).with_state(s.state.clone());
    let request = axum::http::Request::post(PATH).header("authorization", s.bearer(s.owner)).header("content-type", "application/json")
        .body(axum::body::Body::from(json!({"mode": "skip"}).to_string())).unwrap();
    assert_eq!(tower::ServiceExt::oneshot(again, request).await.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(file().unwrap(), b"not json");
}

#[tokio::test]
async fn an_admins_own_message_meets_the_rule_the_owner_chose() {
    let (s, room) = start().await;
    let mut admin = Client::connect(&s.app, &s.bearer(s.admin)).await;
    let mut owner = Client::connect(&s.app, &s.bearer(s.owner)).await;
    let (blocked, timed) = (Some("safety_rule".to_owned()), Some("safety_timeout".to_owned()));
    for (saved, expected) in [(None, &None), (Some("skip"), &None), (Some("block"), &blocked), (Some("lenient"), &blocked), (Some("full"), &timed)] {
        let _ = std::fs::remove_file(s.dir.path().join("admin_policies.json"));
        if let Some(name) = saved { save(&s, &mode(name)); }
        assert_eq!(&send(&mut admin, &room, "a timeoutword").await, expected, "{saved:?}");
        assert_eq!(restricted(&s, &room, s.admin).await, saved == Some("full"), "{saved:?}");
        free(&s, &room, s.admin).await;
        let (status, reply) = post(&s, &room, s.admin, "a banword").await;
        assert_eq!(status, if expected.is_none() { StatusCode::OK } else { StatusCode::FORBIDDEN }, "{saved:?} {reply}");
        assert_eq!(restricted(&s, &room, s.admin).await, saved == Some("full"), "{saved:?}");
        free(&s, &room, s.admin).await;

        // In every mode: the owner is never filtered, a moderator and a member always are.
        assert_eq!(send(&mut owner, &room, "timeoutword banword blockword").await, None, "{saved:?}");
        for user in [s.moderator, s.member] {
            let (status, reply) = post(&s, &room, user, "a banword").await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert!(reply["error"].as_str().unwrap().starts_with("Banned from this channel"), "{reply}");
            assert!(restricted(&s, &room, user).await);
            free(&s, &room, user).await;
        }
        assert!(!restricted(&s, &room, s.owner).await);
    }
}

#[tokio::test]
async fn an_admin_never_writes_a_filtered_word_into_somebody_elses_message() {
    let (s, room) = start().await;
    let theirs = s.state.wdb.send_message(&room, s.member, "hello", false, &[]).await.unwrap();
    let own = s.state.wdb.send_message(&room, s.admin, "mine", false, &[]).await.unwrap();
    let mut admin = Client::connect(&s.app, &s.bearer(s.admin)).await;
    admin.emit("join-channel", json!(room)).await;
    admin.event("channel-messages").await;
    for name in ["skip", "block", "full"] {
        save(&s, &mode(name));
        assert_eq!(edit(&mut admin, &room, &theirs, "blockword").await.as_deref(), Some("safety_rule"), "{name}");
        let expected = if name == "full" { "safety_timeout" } else { "safety_rule" };
        assert_eq!(edit(&mut admin, &room, &theirs, "timeoutword").await.as_deref(), Some(expected), "{name}");
        assert_eq!(restricted(&s, &room, s.admin).await, name == "full");
        assert!(!restricted(&s, &room, s.member).await, "a rule hit the author");
        free(&s, &room, s.admin).await;
        assert_eq!(s.state.wdb.get_message_typed(&theirs).await.unwrap().unwrap().content, "hello");
        admin.settle().await;
        let mine = edit(&mut admin, &room, &own, "blockword").await;
        assert_eq!(mine.is_none(), name == "skip", "{name}: {mine:?}");
    }
}

#[tokio::test]
async fn a_timeout_rule_lasts_seven_days_at_most() {
    let (s, room) = start().await;
    let policy = |minutes: Value| json!({"enabled": true, "rules": [{"id": "t", "enabled": true, "name": "t", "pattern": "timeoutword",
        "match": "contains", "caseSensitive": false, "action": "timeout", "timeoutMinutes": minutes}]});
    let bearer = s.bearer(s.admin);
    let before = s.call("GET", "/server-center/safety", &bearer, json!(null)).await.1;
    let (status, reply) = s.call("PUT", "/server-center/safety", &bearer, policy(json!(20_000))).await;
    assert_eq!((status, reply["error"].as_str()), (StatusCode::BAD_REQUEST, Some("Choose a timeout from 1 minute to 7 days")));
    assert_eq!(s.call("GET", "/server-center/safety", &bearer, json!(null)).await.1, before);
    for (sent, kept) in [(json!(null), 10), (json!(0), 10), (json!(10_080), 10_080)] {
        let (status, reply) = s.call("PUT", "/server-center/safety", &bearer, policy(sent)).await;
        assert_eq!((status, &reply["policy"]["rules"][0]["timeoutMinutes"]), (StatusCode::OK, &json!(kept)));
    }
    // One saved before the limit existed.
    let path = s.dir.path().join("server_center.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    stored["safety"]["rules"][0]["timeoutMinutes"] = json!(20_000);
    std::fs::write(&path, stored.to_string()).unwrap();
    let list = s.state.get_blacklist().await.unwrap();
    let most = || chrono::Utc::now().timestamp() as u64 + 10_080 * 60 + 5;
    assert_eq!(post(&s, &room, s.member, "timeoutword").await.0, StatusCode::FORBIDDEN);
    assert!(list.is_channel_timed_out(&room, s.member as i64).await.unwrap().expires_at.unwrap() <= most());
    let mut moderator = Client::connect(&s.app, &s.bearer(s.moderator)).await;
    assert_eq!(send(&mut moderator, &room, "timeoutword").await.as_deref(), Some("safety_timeout"));
    assert!(list.is_channel_timed_out(&room, s.moderator as i64).await.unwrap().expires_at.unwrap() <= most());
}
