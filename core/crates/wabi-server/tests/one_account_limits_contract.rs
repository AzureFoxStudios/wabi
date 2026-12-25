//! How much one account may ask of the server: open reports, the length of a message, and
//! what it writes in wikis and forums.
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::time::Instant;
use wabi_server::api::server_center::validate_sidecar;
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

async fn room(s: &Server, name: &str, kind: ChannelKind) -> String {
    let room = s.state.wdb.create_channel(name, kind, s.owner, false).await.unwrap();
    for person in [s.admin, s.anna, s.ben, s.bot] {
        s.state.wdb.add_channel_member(&room, person, MemberRole::Member).await.unwrap();
    }
    room
}

async fn send(client: &mut Socket, room: &str, text: &str) -> (String, Value) {
    let message = json!({"channelId": room, "clientMessageId": uuid::Uuid::new_v4(), "text": text});
    client.ask("message", message, &["message-accepted", "message-error"]).await
}

// ── Reports ─────────────────────────────────────────────────────────────────

const REPORTS: &str = "/server-center/reports";

async fn report(s: &Server, who: u64, room: &str, message: &str) -> (StatusCode, Value) {
    s.call("POST", REPORTS, who, json!({"channelId": room, "messageId": message, "reason": "Spam", "comment": "again"})).await
}

async fn reports(s: &Server) -> Vec<Value> {
    s.get(REPORTS, s.owner).await.1["reports"].as_array().unwrap().clone()
}

#[tokio::test]
async fn a_second_report_of_a_message_answers_with_the_first() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let message = s.say(&hall, s.ben, "spam").await;
    let (status, first) = report(&s, s.anna, &hall, &message).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let id = first["report"]["id"].as_str().unwrap();

    // Staff took it up meanwhile, which is not the reporter's to read.
    let (status, noted) = s.call("POST", &format!("{REPORTS}/{id}/comment"), s.owner, json!({"body": "staff only"})).await;
    assert_eq!(status, StatusCode::OK, "{noted}");
    let taken = json!({"status": "reviewing", "assignToMe": true, "resolution": "for staff only"});
    assert_eq!(s.call("PUT", &format!("{REPORTS}/{id}/status"), s.owner, taken).await.0, StatusCode::OK);
    let (status, second) = report(&s, s.anna, &hall, &message).await;
    assert_eq!((status, &second["report"]["id"]), (StatusCode::OK, &first["report"]["id"]), "{second}");
    assert!(!second.to_string().contains("staff only"), "{second}");
    assert_eq!(second["report"]["assignedToUserId"], Value::Null, "{second}");
    assert_eq!(reports(&s).await.len(), 1);

    // Somebody else's report, and another message, are reports of their own.
    assert_eq!(report(&s, s.admin, &hall, &message).await.0, StatusCode::OK);
    assert_eq!(report(&s, s.anna, &hall, &s.say(&hall, s.ben, "more").await).await.0, StatusCode::OK);
    assert_eq!(reports(&s).await.len(), 3);
    // Once it is closed, the message can be reported again.
    assert_eq!(s.call("PUT", &format!("{REPORTS}/{id}/status"), s.owner, json!({"status": "dismissed"})).await.0, StatusCode::OK);
    let (_, again) = report(&s, s.anna, &hall, &message).await;
    assert_ne!(again["report"]["id"], first["report"]["id"]);
    assert_eq!(reports(&s).await.len(), 4);
}

#[tokio::test]
async fn somebody_with_many_open_reports_waits_for_staff() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    for n in 0..100 {
        let message = s.say(&hall, s.ben, &format!("spam {n}")).await;
        assert_eq!(report(&s, s.anna, &hall, &message).await.0, StatusCode::OK, "{n}");
    }
    let message = s.say(&hall, s.ben, "one more").await;
    let (status, answer) = report(&s, s.anna, &hall, &message).await;
    assert_eq!((status, answer["error"].as_str()), (StatusCode::TOO_MANY_REQUESTS,
        Some("You have 100 reports that staff have not closed yet. Wait until they have dealt with some of them, or write to them directly")));
    // Nobody else waits for it, and the ones that are there stay.
    assert_eq!(report(&s, s.admin, &hall, &message).await.0, StatusCode::OK);
    let list = reports(&s).await;
    assert_eq!(list.len(), 101);
    let one = list.iter().find(|report| report["reporterUserId"] == s.anna).unwrap()["id"].as_str().unwrap();
    assert_eq!(s.call("PUT", &format!("{REPORTS}/{one}/status"), s.owner, json!({"status": "resolved"})).await.0, StatusCode::OK);
    assert_eq!(report(&s, s.anna, &hall, &message).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_report_keeps_the_beginning_of_a_very_long_message() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let (whole, longer) = ("ก".repeat(12_000), "ก".repeat(500_000));
    for (text, kept) in [(&whole, whole.clone()), (&longer, format!("{whole}\n[…]"))] {
        let message = s.say(&hall, s.ben, text).await;
        let (status, answer) = report(&s, s.anna, &hall, &message).await;
        assert_eq!(status, StatusCode::OK);
        let stored = &reports(&s).await[0];
        assert_eq!(stored["id"], answer["report"]["id"]);
        assert!(stored["messageSnapshot"] == json!(kept), "{} bytes kept", stored["messageSnapshot"].as_str().unwrap().len());
    }
}

// ── The rules and filters each message meets ────────────────────────────────

/// Reports share a file with the rules and the word filters.
#[tokio::test(flavor = "multi_thread")]
async fn sending_a_message_does_not_read_all_reports_again() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let message = s.say(&hall, s.ben, "spam").await;
    assert_eq!(report(&s, s.anna, &hall, &message).await.0, StatusCode::OK);
    let mut kept: Value = serde_json::from_slice(&std::fs::read(s.file("server_center.json")).unwrap()).unwrap();
    kept["reports"] = json!(vec![kept["reports"][0].clone(); 20_000]);
    std::fs::write(s.file("server_center.json"), kept.to_string()).unwrap();
    let s = s.after_a_crash().await;

    let began = Instant::now();
    validate_sidecar(&s.state.config.data_dir).unwrap();
    let one_reading = began.elapsed();
    let mut anna = s.socket(s.anna).await;
    let began = Instant::now();
    for n in 0..5 {
        let (event, answer) = send(&mut anna, &hall, &format!("message {n}")).await;
        assert_eq!(event, "message-accepted", "{answer}");
    }
    let (status, answer) = s.call("POST", "/messages", s.anna, json!({"channel_id": hall, "content": "one more"})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let six_messages = began.elapsed();
    assert!(six_messages < one_reading, "six messages took {six_messages:?}, one reading of the file {one_reading:?}");
}

#[tokio::test]
async fn a_rule_holds_from_its_save_and_a_damaged_file_stops_messages() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    let filter = |word: &str| json!({"enabled": true, "rules": [{"id": "f", "enabled": true, "name": "words", "pattern": word,
        "match": "contains", "caseSensitive": false, "action": "delete", "timeoutMinutes": null}]});
    for (word, other) in [("apple", "pear"), ("pear", "apple")] {
        assert_eq!(s.call("PUT", "/server-center/safety", s.admin, filter(word)).await.0, StatusCode::OK);
        let (event, answer) = send(&mut anna, &hall, &format!("an {word}")).await;
        assert_eq!((event.as_str(), &answer["code"]), ("message-error", &json!("safety_rule")), "{answer}");
        assert_eq!(s.call("POST", "/messages", s.anna, json!({"channel_id": hall, "content": word})).await.0, StatusCode::FORBIDDEN);
        assert_eq!(send(&mut anna, &hall, other).await.0, "message-accepted");
    }
    let rules = json!({"text": "Be kind", "requireAckBeforePosting": true, "materialChange": true});
    assert_eq!(s.call("PUT", "/server-center/rules", s.admin, rules).await.0, StatusCode::OK);
    assert_eq!(send(&mut anna, &hall, "hello").await.1["code"], "rules_ack_required");
    let (status, answer) = s.call("POST", "/server-center/rules/ack", s.anna, json!({"revision": 1})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(send(&mut anna, &hall, "hello").await.0, "message-accepted");
    assert_eq!(send(&mut ben, &hall, "hello").await.1["code"], "rules_ack_required");

    // Damaged while the server runs: nobody can tell what the rules are.
    let whole = std::fs::read(s.file("server_center.json")).unwrap();
    for damage in [&whole[..whole.len() / 2], b"[]", b""] {
        std::fs::write(s.file("server_center.json"), damage).unwrap();
        assert_eq!(send(&mut anna, &hall, "hello").await.1["code"], "rules_unavailable");
        let (status, answer) = s.call("POST", "/messages", s.anna, json!({"channel_id": hall, "content": "hello"})).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{answer}");
    }
    std::fs::write(s.file("server_center.json"), &whole).unwrap();
    assert_eq!(send(&mut anna, &hall, "hello").await.0, "message-accepted");
    assert_eq!(send(&mut anna, &hall, "a pear").await.1["code"], "safety_rule");
}

// ── The length of a message ─────────────────────────────────────────────────

const TOO_LONG: &str = "A message can have at most 20,000 characters. Send the rest in a second one, or as a file";

#[tokio::test]
async fn every_way_to_write_a_message_has_the_same_longest_length() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let mut anna = s.socket(s.anna).await;
    anna.emit("join-channel", json!(hall)).await;
    let longest = "ก".repeat(20_000);
    let too_long = format!("{longest}ก");

    assert_eq!(send(&mut anna, &hall, &longest).await.0, "message-accepted");
    let (event, answer) = send(&mut anna, &hall, &too_long).await;
    assert_eq!((event.as_str(), &answer["code"], &answer["outcome"], &answer["error"]),
        ("message-error", &json!("message_too_long"), &json!("rejected"), &json!(TOO_LONG)));

    let rest = |text: String| s.call("POST", "/messages", s.anna, json!({"channel_id": hall, "content": text}));
    assert_eq!(rest(longest.clone()).await.0, StatusCode::OK);
    let (status, answer) = rest(too_long.clone()).await;
    assert_eq!((status, &answer["error"]), (StatusCode::BAD_REQUEST, &json!(TOO_LONG)));

    let call = s.say(&hall, s.anna, "@helper-bot tell me everything").await;
    let bot = |text: String| s.call("POST", "/bot/send-message", s.bot, json!({"channel_id": hall, "content": text, "replyTo": call}));
    let (status, answer) = bot(too_long.clone()).await;
    assert_eq!((status, &answer["error"]), (StatusCode::BAD_REQUEST, &json!(TOO_LONG)));
    let (status, answer) = bot(longest.clone()).await;
    assert_eq!(status, StatusCode::OK, "{}", answer["error"]);

    let message = s.say(&hall, s.anna, "short").await;
    let edit = |message: &str, text: &str| json!({"channelId": hall, "messageId": message, "newText": text});
    let answers = ["message-edited", "edit-error"];
    let (event, answer) = anna.ask("edit-message", edit(&message, &too_long), &answers).await;
    assert_eq!((event.as_str(), &answer["messageId"], &answer["code"], &answer["error"]),
        ("edit-error", &json!(message), &json!("message_too_long"), &json!(TOO_LONG)));
    assert_eq!(s.state.wdb.get_message_typed(&message).await.unwrap().unwrap().content, "short");
    assert_eq!(anna.ask("edit-message", edit(&message, &longest), &answers).await.0, "message-edited");

    // One from before the limit is still read, changed to something shorter, and deleted.
    let old = s.say(&hall, s.anna, &"a".repeat(30_000)).await;
    let (status, history) = s.get(&format!("/messages/{hall}"), s.anna).await;
    assert!(status == StatusCode::OK && history.to_string().contains(&"a".repeat(30_000)), "{status}");
    assert_eq!(anna.ask("edit-message", edit(&old, "shorter"), &answers).await.0, "message-edited");
    let old = s.say(&hall, s.anna, &"a".repeat(30_000)).await;
    assert_eq!(anna.ask("delete-message", json!({"channelId": hall, "messageId": old}), &["message-deleted", "delete-error"]).await.0, "message-deleted");
}
