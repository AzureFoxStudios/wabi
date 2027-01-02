//! Who learns from an answer whether an account number exists. A registered member is given
//! the list of all accounts anyway, so nothing is hidden from them; what refuses one account
//! still says the same as for one that is not there. A guest is not given that list, and
//! learns nothing from trying.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use base64::{engine::general_purpose::STANDARD, Engine};
use wabidb::engine::wabi_store::WabiStore;
use yrs::{Text, ReadTxn, Transact};
use axum::http::StatusCode;
use private_chat_server::{Server, Socket};
use serde_json::{json, Value};

const NOBODY: u64 = 987_654;
const GROUP_REQUEST: &str = "9b2d4a52-3f0e-4c50-8a3c-6b8c7c1c2f11";

fn pair(one: u64, other: u64) -> String {
    let mut pair = [format!("user-{one}"), format!("user-{other}")];
    pair.sort();
    format!("dm:{}:{}", pair[0], pair[1])
}

/// Every way to name one account, and the answer without the number in it.
async fn tries(s: &Server, socket: &mut Socket, who: u64, target: u64) -> Vec<(&'static str, String)> {
    let mut said = vec![];
    let id = format!("user-{target}");
    let without = |answer: String| answer.replace(&id, "user-X").replace(&format!("User {target} "), "User X ");
    let call = json!({"session_id": pair(who, target), "channel_id": "hint", "call_type": "audio-call", "transport": "wabidb", "max_participants": 2});
    for (name, path, body) in [
        ("direct call", "/calls/sessions", call),
        ("friend request", "/friends/requests", json!({"user_id": target})),
    ] {
        let (status, answer) = s.call("POST", path, who, body).await;
        assert!(!answer.to_string().contains("deserialize"), "{name}: {answer}");
        said.push((name, without(format!("{status} {answer}"))));
    }
    let (status, answer) = s.get(&format!("/user/profile/{target}"), who).await;
    said.push(("profile", without(format!("{status} {answer}"))));
    for (name, event, body, answers) in [
        ("ring", "call-initiate", json!({"targetUserId": id, "requestId": "r"}), ["call-error", "call-ringing"]),
        ("private chat", "create-dm", json!({"targetUserId": id}), ["dm-error", "dm-created"]),
        ("group", "create-group", json!({"requestId": GROUP_REQUEST, "groupName": "G", "userIds": [id]}), ["group-operation-result", "-"]),
        ("file offer", "p2p-offer", json!({"transferId": "t", "targetId": id, "offer": {"sdp": "x"}}), ["p2p-error", "-"]),
    ] {
        let (event, answer) = socket.ask(event, body, &answers).await;
        assert_ne!(answer["code"], "INVALID_REQUEST", "{answer}");
        said.push((name, without(format!("{event} {answer}"))));
    }
    said
}

#[tokio::test(flavor = "multi_thread")]
async fn a_guest_learns_from_no_answer_who_exists() {
    let s = Server::start().await;
    let mut guest = s.socket(s.guest).await;
    // Shares no room with the guest.
    let there = tries(&s, &mut guest, s.guest, s.outsider).await;
    assert_eq!(there, tries(&s, &mut guest, s.guest, NOBODY).await);
    s.state.wdb.delete_user(s.outsider).await.unwrap();
    assert_eq!(there, tries(&s, &mut guest, s.guest, s.outsider).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_gets_the_list_of_all_accounts_and_one_answer_for_all_that_are_gone() {
    let s = Server::start().await;
    // A guest is in the list while they are here.
    let _guest = s.socket(s.guest).await;
    let (status, list) = s.get("/users", s.anna).await;
    assert_eq!(status, StatusCode::OK);
    let listed = list.to_string();
    for there in [s.owner, s.admin, s.ben, s.outsider, s.guest, s.bot] {
        assert!(listed.contains(&format!("\"user_id\":{there}")) || listed.contains(&format!("\"userId\":{there}")), "{there} {listed}");
    }
    let mut anna = s.socket(s.anna).await;
    s.state.wdb.delete_user(s.outsider).await.unwrap();
    let refused = tries(&s, &mut anna, s.anna, NOBODY).await;
    println!("{refused:#?}");
    assert_eq!(tries(&s, &mut anna, s.anna, s.outsider).await, refused);
    assert_eq!(refused, tries(&s, &mut anna, s.anna, NOBODY).await);
}

/// Sharing a document told "no such account" from "a guest".
#[tokio::test(flavor = "multi_thread")]
async fn sharing_a_document_says_the_same_about_nobody_and_a_guest() {
    let s = Server::start().await;
    let id = uuid::Uuid::new_v4().to_string();
    let doc = yrs::Doc::new();
    doc.get_or_insert_text("title").insert(&mut doc.transact_mut(), 0, "Lesson");
    let empty = STANDARD.encode(doc.transact().encode_state_as_update_v1(&yrs::StateVector::default()));
    let (status, made) = s.call("POST", "/workspace/artifacts", s.anna, json!({"id": id, "kind": "document", "format": "markdown", "mode": "live", "update": empty})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let share = |with: u64| {
        let mut grants = serde_json::Map::new();
        grants.insert(with.to_string(), json!("viewer"));
        let body = json!({"expectedRevision": 1, "grants": Value::Object(grants), "channelId": null, "channelRole": "viewer", "mode": "live"});
        let (s, path) = (&s, format!("/workspace/artifacts/{id}/access"));
        async move { s.call("POST", &path, s.anna, body).await }
    };
    let nobody = share(NOBODY).await;
    assert_eq!(nobody.0, StatusCode::BAD_REQUEST, "{}", nobody.1);
    assert_eq!(share(s.guest).await, nobody);
    assert_eq!(share(s.ben).await.0, StatusCode::OK);
}
