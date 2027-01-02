//! Groups, their keys, notes and devices for encryption: how much of them one account makes.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::{engine::wabi_store::WabiStore, projections::{channel_members::ChannelMembersProjection, server_notes::ENCRYPTION_DEVICES}};

#[path = "fixtures/saved_notes.rs"]
mod saved_notes;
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
async fn somebody_added_to_a_group_counts_and_leaving_is_never_refused() {
    let s = Server::start().await;
    let mut anna = s.socket(s.anna).await;
    let id = group(&s, &mut anna, s.ben).await["channelId"].clone();
    let change = async |socket: &mut Socket, event: &str, who: u64| {
        let revision = ChannelMembersProjection::revision(&s.state.wdb.engine().projection_state(), id.as_str().unwrap()).unwrap().to_string();
        let ask = json!({"requestId": uuid::Uuid::new_v4(), "channelId": id, "expectedRevision": revision, "userId": format!("user-{who}"), "targetUserId": format!("user-{who}")});
        socket.emit(event, ask).await;
        let answer = socket.first(&["group-operation-result"]).await.1;
        socket.events.clear();
        answer
    };
    for _ in 0..30 {
        assert_eq!(change(&mut anna, "add-group-member", s.outsider).await["ok"], true);
        assert_eq!(change(&mut anna, "kick-group-member", s.outsider).await["ok"], true);
    }
    s.state.writing_budget.write_for_tests(s.anna, HOUR);
    let answer = change(&mut anna, "add-group-member", s.outsider).await;
    assert_eq!((&answer["ok"], &answer["code"]), (&json!(false), &json!("too_much_written")), "{answer}");
    assert_eq!(change(&mut anna, "kick-group-member", s.ben).await["ok"], true);
    assert_eq!(change(&mut anna, "leave-group", s.anna).await["ok"], true);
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
    let anna = s.anna.to_string();
    let stored = || serde_json::from_str::<Vec<Value>>(&saved_notes::read_note(&s.state, ENCRYPTION_DEVICES, &anna).unwrap()).unwrap();
    let mut devices = stored();
    for device in &mut devices {
        device["createdAt"] = json!("2026-01-01T00:00:00+00:00");
    }
    saved_notes::write_note(&s.state, ENCRYPTION_DEVICES, &anna, json!(devices)).await;
    let (encryption, signing) = (key(), key());
    let same = json!({"deviceId": "device-21", "encryptionPublicKey": encryption, "signingPublicKey": signing});
    fine(s.call("POST", "/e2ee/devices", s.anna, same.clone()).await);
    let saved = s.state.wdb.engine().applied_commit_seq();
    for _ in 0..30 {
        fine(s.call("POST", "/e2ee/devices", s.anna, same.clone()).await);
        fine(s.call("DELETE", "/e2ee/devices/device-0", s.anna, Value::Null).await);
    }
    // Neither says anything new, so nothing is saved for it. An hour later the device is seen again.
    assert_eq!(s.state.wdb.engine().applied_commit_seq(), saved);
    let mut devices = stored();
    devices.iter_mut().find(|device| device["deviceId"] == "device-21").unwrap()["lastSeenAt"] = json!("2026-01-01T00:00:00+00:00");
    saved_notes::write_note(&s.state, ENCRYPTION_DEVICES, &anna, json!(devices)).await;
    let seen = fine(s.call("POST", "/e2ee/devices", s.anna, same).await);
    assert!(!seen["device"]["lastSeenAt"].as_str().unwrap().starts_with("2026-01-01"), "{seen}");
}

#[tokio::test]
async fn keys_of_a_room_count_with_the_messages_of_an_account() {
    let s = Server::start().await;
    let mut anna = s.socket(s.anna).await;
    let room = group(&s, &mut anna, s.ben).await["channelId"].as_str().unwrap().to_owned();
    for who in [s.anna, s.ben] {
        fine(device(&s, who, &format!("device-{who}")).await);
    }
    let set_with = async |who: u64, epoch: u64, wrapped: usize| {
        let status = fine(s.get(&format!("/e2ee/channels/{room}"), who).await);
        let keys: Vec<_> = [s.anna, s.ben].iter().map(|to| json!({
            "recipientUserId": to, "recipientDeviceId": format!("device-{to}"), "ephemeralPublicKey": key(), "salt": "c2FsdA", "iv": "aXY",
            "ciphertext": "a".repeat(wrapped), "senderDeviceId": format!("device-{who}"), "signature": "c2ln",
        })).collect();
        s.call("POST", &format!("/e2ee/channels/{room}/{}", if epoch == 1 { "enable" } else { "rekey" }), who,
            json!({"senderDeviceId": format!("device-{who}"), "epoch": epoch, "membershipRevision": status["currentMembershipRevision"], "envelopes": keys})).await
    };
    let set = async |who: u64, epoch: u64| set_with(who, epoch, 64).await;
    // Longer than any key.
    assert_eq!(set_with(s.anna, 1, 257).await.0, StatusCode::BAD_REQUEST);
    // Keys are there for good, so an hour adds only so many. New ones in place of old ones always go.
    s.state.key_budget.write_for_tests(s.anna, 2_000_000);
    refused(set(s.anna, 1).await, "too_much_written");
    s.state.key_budget.pass_an_hour_for_tests();
    fine(set(s.anna, 1).await);
    s.state.key_budget.write_for_tests(s.anna, 2_000_000);
    // People come and go all evening.
    for epoch in 2..=100 {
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
