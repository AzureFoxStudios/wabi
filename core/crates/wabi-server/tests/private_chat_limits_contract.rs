//! Groups, their keys, notes and devices for encryption: how much of them one account makes.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

const HOUR: usize = 20_000_000;

fn refused((status, answer): (StatusCode, Value), code: &str) {
    assert!(status.is_client_error(), "{status} {answer}");
    assert_eq!(answer["code"], code, "{answer}");
    assert!(!answer["error"].as_str().unwrap().is_empty());
}

fn fine((status, answer): (StatusCode, Value)) -> Value {
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer
}

fn key() -> String {
    format!("{}AAAAAAAAAAAA", uuid::Uuid::new_v4().simple())
}

async fn device(s: &Server, who: u64, name: &str) -> (StatusCode, Value) {
    s.call("POST", "/e2ee/devices", who, json!({"deviceId": name, "encryptionPublicKey": key(), "signingPublicKey": key()})).await
}

async fn group(s: &Server, socket: &mut Socket, with: u64) -> Value {
    socket.emit("create-group", json!({"requestId": uuid::Uuid::new_v4(), "groupName": "Trip", "userIds": [format!("user-{with}")]})).await;
    let answer = socket.first(&["group-operation-result"]).await.1;
    socket.events.clear();
    if answer["ok"] == true {
        assert!(s.state.wdb.get_channel(answer["channelId"].as_str().unwrap()).await.unwrap().is_some());
    }
    answer
}

#[tokio::test]
async fn new_groups_count_with_what_an_account_writes_in_an_hour() {
    let s = Server::start().await;
    let mut anna = s.socket(s.anna).await;
    for _ in 0..20 {
        assert_eq!(group(&s, &mut anna, s.ben).await["ok"], true);
    }
    s.state.writing_budget.pass_an_hour_for_tests();
    s.state.writing_budget.write_for_tests(s.anna, HOUR - 50_000);
    assert_eq!(group(&s, &mut anna, s.ben).await["ok"], true);
    let answer = group(&s, &mut anna, s.ben).await;
    assert_eq!((&answer["ok"], &answer["code"]), (&json!(false), &json!("too_much_written")), "{answer}");
    let mut ben = s.socket(s.ben).await;
    assert_eq!(group(&s, &mut ben, s.anna).await["ok"], true);
    s.state.writing_budget.write_for_tests(s.admin, 2 * HOUR);
    let mut admin = s.socket(s.admin).await;
    assert_eq!(group(&s, &mut admin, s.anna).await["ok"], true);
}

#[tokio::test]
async fn an_account_adds_so_many_devices_in_an_hour() {
    let s = Server::start().await;
    for n in 0..20 {
        fine(device(&s, s.anna, &format!("device-{n}")).await);
        fine(s.call("DELETE", &format!("/e2ee/devices/device-{n}"), s.anna, Value::Null).await);
    }
    assert_eq!(device(&s, s.anna, "device-20").await.0, StatusCode::BAD_REQUEST);
    fine(device(&s, s.ben, "device-20").await);

    // An hour later there is room again, and a device that is there can always say so.
    let file = s.file("e2ee_state.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    for device in stored["devices"].as_array_mut().unwrap() {
        device["createdAt"] = json!("2026-01-01T00:00:00+00:00");
    }
    std::fs::write(&file, stored.to_string()).unwrap();
    let (encryption, signing) = (key(), key());
    let same = json!({"deviceId": "device-21", "encryptionPublicKey": encryption, "signingPublicKey": signing});
    for _ in 0..30 {
        fine(s.call("POST", "/e2ee/devices", s.anna, same.clone()).await);
    }
}

#[tokio::test]
async fn keys_of_a_room_count_with_the_messages_of_an_account() {
    let s = Server::start().await;
    let mut anna = s.socket(s.anna).await;
    let room = group(&s, &mut anna, s.ben).await["channelId"].as_str().unwrap().to_owned();
    for who in [s.anna, s.ben] {
        fine(device(&s, who, &format!("device-{who}")).await);
    }
    let set = async |who: u64, epoch: u64| {
        let status = fine(s.get(&format!("/e2ee/channels/{room}"), who).await);
        let keys: Vec<_> = [s.anna, s.ben].iter().map(|to| json!({
            "recipientUserId": to, "recipientDeviceId": format!("device-{to}"), "ephemeralPublicKey": key(), "salt": "c2FsdA", "iv": "aXY",
            "ciphertext": "a".repeat(400), "senderDeviceId": format!("device-{who}"), "signature": "c2ln",
        })).collect();
        s.call("POST", &format!("/e2ee/channels/{room}/{}", if epoch == 1 { "enable" } else { "rekey" }), who,
            json!({"senderDeviceId": format!("device-{who}"), "epoch": epoch, "membershipRevision": status["currentMembershipRevision"], "envelopes": keys})).await
    };
    // People come and go all evening.
    for epoch in 1..=100 {
        fine(set(s.anna, epoch).await);
    }
    s.state.message_budget.write_for_tests(s.anna, 50_000_000);
    refused(set(s.anna, 101).await, "too_much_written");
    fine(set(s.ben, 101).await);
}

#[tokio::test]
async fn notes_have_an_hour_and_a_total() {
    let s = Server::start().await;
    let room = s.dm(s.anna, s.ben).await;
    let path = format!("/conversation-notes/{room}");
    let note = |bytes: usize| json!({"title": "List", "text": "a".repeat(bytes)}).to_string();
    let first = fine(s.call("POST", &path, s.anna, json!({"content": note(100)})).await);
    let one = format!("{path}/{}", first["id"].as_str().unwrap());
    s.state.writing_budget.write_for_tests(s.anna, HOUR);
    refused(s.call("POST", &path, s.anna, json!({"content": note(100)})).await, "too_much_written");
    refused(s.call("PUT", &one, s.anna, json!({"content": note(100), "revision": 1})).await, "too_much_written");
    fine(s.call("POST", &path, s.ben, json!({"content": note(100)})).await);
    s.state.writing_budget.pass_an_hour_for_tests();

    // Notes in other conversations, almost as many as fit.
    let file = s.file("conversation_notes.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    let mut other = stored["notes"][0].clone();
    other["channelId"] = json!("group-elsewhere");
    for n in 0..1_047 {
        other["id"] = json!(format!("note-{n}"));
        other["content"] = json!("a".repeat(10_000));
        stored["notes"].as_array_mut().unwrap().push(other.clone());
    }
    std::fs::write(&file, stored.to_string()).unwrap();
    let longer = fine(s.call("PUT", &one, s.anna, json!({"content": note(10_000), "revision": 1})).await);
    refused(s.call("POST", &path, s.anna, json!({"content": note(10_000)})).await, "notes_full");
    refused(s.call("PUT", &one, s.anna, json!({"content": note(19_999), "revision": longer["revision"]})).await, "notes_full");
    // Shorter always goes, and so does deleting.
    let shorter = fine(s.call("PUT", &one, s.anna, json!({"content": note(5_000), "revision": longer["revision"]})).await);
    fine(s.call("DELETE", &one, s.anna, json!({"revision": shorter["revision"]})).await);
    fine(s.call("POST", &path, s.ben, json!({"content": note(10_000)})).await);
}

#[tokio::test]
async fn a_sign_in_is_short() {
    let mut s = Server::start().await;
    s.app = s.app.layer(axum::extract::connect_info::MockConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 4000))));
    let ask = async |path: &str, bytes: usize| s.call("POST", path, s.anna, json!({"username": "somebody", "password": "a".repeat(bytes)})).await.0;
    for path in ["/auth/register", "/auth/login", "/auth/recover"] {
        assert_eq!(ask(path, 100_000).await, StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        assert_ne!(ask(path, 100).await, StatusCode::PAYLOAD_TOO_LARGE, "{path}");
    }
}
