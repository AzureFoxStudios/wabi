//! What the server keeps in memory of the latest messages, and what the room is told of a message.
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

async fn hall(s: &Server) -> String {
    let hall = s.state.wdb.create_channel("hall", ChannelKind::Text, s.owner, false).await.unwrap();
    for person in [s.anna, s.ben] {
        s.state.wdb.add_channel_member(&hall, person, MemberRole::Member).await.unwrap();
    }
    hall
}

async fn send(client: &mut Socket, room: &str, more: Value) -> (String, Value) {
    let mut message = json!({"channelId": room, "clientMessageId": uuid::Uuid::new_v4(), "text": "hello"});
    message.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    client.ask("message", message, &["message-accepted", "message-error"]).await
}

async fn kept(s: &Server, room: &str) -> Vec<Value> {
    s.state.session_messages.read().await.get(room).cloned().unwrap_or_default()
}

#[tokio::test]
async fn a_message_is_told_and_kept_with_the_fields_the_app_knows() {
    let s = Server::start().await;
    let hall = hall(&s).await;
    let mut anna = s.socket(s.anna).await;
    let storage = json!({"scheme": "wabi-storage-v1", "compressed": false, "codec": "identity", "originalSize": 5, "storedSize": 5, "atRestEncrypted": false});
    let mut with_more = storage.clone();
    with_more["more"] = json!([1, 2, 3]);
    with_more["codec"] = json!("identity");
    let file = json!({"fileUrl": "https://example.com/a.bin", "fileName": "a.bin", "fileSize": 5, "attachmentStorage": with_more, "more": [1, 2, 3]});

    // One file at the top, as the app sends one, and several in a list.
    let mut one = file.clone();
    one["type"] = json!("file");
    one["iv"] = json!([1, 2, 3]);
    one["encrypted"] = json!({"more": 1});
    assert_eq!(send(&mut anna, &hall, one).await.0, "message-accepted");
    assert_eq!(send(&mut anna, &hall, json!({"type": "file", "files": [file, file]})).await.0, "message-accepted");
    let place = json!({"kind": "of tomorrow", "id": "x", "offset": 0, "length": 1});
    assert_eq!(send(&mut anna, &hall, json!({"replyTo": "m1", "entities": [place]})).await.0, "message-accepted");
    assert_eq!(send(&mut anna, &hall, json!({"replyTo": {"id": "m1", "text": "x"}, "entities": vec![place.clone(); 201]})).await.0, "message-accepted");

    let kept = kept(&s, &hall).await;
    assert!(!json!(kept).to_string().contains("more"), "{kept:?}");
    assert_eq!((&kept[0]["type"], &kept[0]["fileName"], &kept[0]["fileSize"], &kept[0]["attachmentStorage"]), (&json!("file"), &json!("a.bin"), &json!(5), &storage));
    assert_eq!((&kept[0]["iv"], &kept[0]["encrypted"]), (&Value::Null, &Value::Null));
    assert_eq!(kept[1]["files"].as_array().unwrap().len(), 2);
    assert_eq!(kept[1]["files"][1], json!({"fileUrl": "https://example.com/a.bin", "fileName": "a.bin", "fileSize": 5, "attachmentStorage": storage}));
    // A mark this server does not know yet is still told, but not hundreds of them.
    assert_eq!((&kept[2]["replyTo"], &kept[2]["entities"]), (&json!("m1"), &json!([place])));
    assert_eq!((&kept[3]["replyTo"], &kept[3]["entities"]), (&json!({"id": "m1", "text": "x"}), &Value::Null));
    let long = json!({"id": "m1", "text": "a".repeat(20_000)});
    assert_eq!(send(&mut anna, &hall, json!({"replyTo": long})).await.0, "message-accepted");
    assert_eq!(self::kept(&s, &hall).await[4]["replyTo"], Value::Null);

    let (answer, refused) = send(&mut anna, &hall, json!({"clientMessageId": "a".repeat(513)})).await;
    assert_eq!((answer.as_str(), &refused["code"]), ("message-error", &json!("invalid_request")));
}

#[tokio::test]
async fn the_latest_messages_of_a_room_take_so_many_bytes_and_the_history_stays_whole() {
    let s = Server::start().await;
    let hall = hall(&s).await;
    let mut anna = s.socket(s.anna).await;
    // Sent as the bots send them, one after the other: 60 kB each, 12 MB together.
    let text = "ภ".repeat(20_000);
    let mut last = String::new();
    for _ in 0..200 {
        let (answer, told) = send(&mut anna, &hall, json!({"text": text})).await;
        assert_eq!(answer, "message-accepted", "{told}");
        last = told["messageId"].as_str().unwrap().to_owned();
    }
    let kept = kept(&s, &hall).await;
    let bytes: usize = kept.iter().map(|message| message["text"].as_str().unwrap().len()).sum();
    assert!((5_000_000..8_400_000).contains(&bytes), "{} messages, {bytes} bytes", kept.len());
    assert_eq!(kept.last().unwrap()["id"], json!(last));
    // The rest comes from the database.
    let (status, page) = s.get(&format!("/messages/{hall}?limit=50"), s.ben).await;
    assert_eq!(status, StatusCode::OK, "{page}");
}

#[tokio::test]
async fn messages_and_changes_to_them_have_an_hour_of_their_own() {
    const HOUR: usize = 50_000_000;
    let s = Server::start().await;
    let hall = hall(&s).await;
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    let (_, first) = send(&mut anna, &hall, json!({})).await;
    let edit = json!({"channelId": hall, "messageId": first["messageId"], "newText": "changed"});
    let answers = ["message-edited", "edit-error"];
    // Whoever writes a great deal: ten thousand messages, and pages of text.
    s.state.message_budget.write_for_tests(s.anna, 10_000 * 500 + 200 * 60_000);
    for _ in 0..100 {
        assert_eq!(send(&mut anna, &hall, json!({"text": "ภ".repeat(20_000)})).await.0, "message-accepted");
    }
    // The hour of pages and cards is another one.
    s.state.writing_budget.write_for_tests(s.anna, HOUR);
    assert_eq!(send(&mut anna, &hall, json!({})).await.0, "message-accepted");

    s.state.message_budget.write_for_tests(s.anna, HOUR);
    let (answer, refused) = send(&mut anna, &hall, json!({})).await;
    assert_eq!((answer.as_str(), &refused["code"], &refused["outcome"]), ("message-error", &json!("too_much_written"), &json!("rejected")));
    let (answer, refused) = anna.ask("edit-message", edit.clone(), &answers).await;
    assert_eq!((answer.as_str(), &refused["code"]), ("edit-error", &json!("too_much_written")));
    let web = json!({"channel_id": hall, "content": "over the web"});
    let (status, refused) = s.call("POST", "/messages", s.anna, web.clone()).await;
    assert_eq!((status, &refused["code"]), (StatusCode::TOO_MANY_REQUESTS, &json!("too_much_written")));
    // Whoever has a chat of two pins there. A pin stores the message once more, like an edit.
    let chat = s.dm(s.anna, s.ben).await;
    let files: Vec<_> = (0..500).map(|n| json!({"fileUrl": format!("https://example.com/{}", "a".repeat(200)), "fileName": format!("{n}.png")})).collect();
    s.state.message_budget.pass_an_hour_for_tests();
    let (_, album) = send(&mut anna, &hall, json!({"files": files})).await;
    let edit_album = json!({"channelId": hall, "messageId": album["messageId"], "newText": "the lake"});
    anna.ask("join-channel", json!(hall), &["channel-messages"]).await;
    for _ in 0..20 {
        assert_eq!(anna.ask("edit-message", edit_album.clone(), &answers).await.0, "message-edited");
    }
    s.state.message_budget.pass_an_hour_for_tests();
    s.state.message_budget.write_for_tests(s.anna, HOUR - 150_000);
    assert_eq!(anna.ask("edit-message", edit_album.clone(), &answers).await.0, "message-edited");
    let (answer, refused) = anna.ask("edit-message", edit_album, &answers).await;
    assert_eq!((answer.as_str(), &refused["code"]), ("edit-error", &json!("too_much_written")));

    s.state.message_budget.pass_an_hour_for_tests();
    let stored: Vec<_> = (0..500).map(|n| wabidb::projections::messages::FileAttachmentRecord { file_url: format!("https://example.com/{}", "a".repeat(200)), file_name: format!("{n}.png"), file_size: 0 }).collect();
    let album = s.state.wdb.send_message(&chat, s.ben, "", false, &stored).await.unwrap();
    s.state.message_budget.write_for_tests(s.anna, HOUR - 150_000);
    let pin = json!({"channelId": chat, "messageId": album});
    let pins = ["message-pinned", "pin-error"];
    anna.ask("join-channel", json!(chat), &["channel-messages"]).await;
    assert_eq!(anna.ask("toggle-pin-message", pin.clone(), &pins).await.1["isPinned"], json!(true));
    let (answer, refused) = anna.ask("toggle-pin-message", pin, &pins).await;
    assert_eq!((answer.as_str(), &refused["code"]), ("pin-error", &json!("too_much_written")));
    assert!(s.state.wdb.get_message_typed(&album).await.unwrap().unwrap().extras.is_pinned);

    s.state.message_budget.write_for_tests(s.admin, HOUR);
    s.state.wdb.add_channel_member(&hall, s.admin, MemberRole::Member).await.unwrap();
    let mut admin = s.socket(s.admin).await;

    // Nobody else waits, nor do admins, and an hour later it goes on.
    assert_eq!(send(&mut ben, &hall, json!({})).await.0, "message-accepted");
    assert_eq!(send(&mut admin, &hall, json!({})).await.0, "message-accepted");
    s.state.message_budget.pass_an_hour_for_tests();
    anna.drain().await;
    assert_eq!(send(&mut anna, &hall, json!({})).await.0, "message-accepted");
    // Only who has the room open is told of a change.
    anna.ask("join-channel", json!(hall), &["channel-messages"]).await;
    assert_eq!(anna.ask("edit-message", edit, &answers).await.0, "message-edited");
    assert_eq!(s.call("POST", "/messages", s.anna, web).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_live_room_opens_with_its_newest_messages() {
    let s = Server::start().await;
    let hall = hall(&s).await;
    s.state.channel_auto_delete_label.write().await.insert(hall.clone(), "live".into());
    let mut anna = s.socket(s.anna).await;
    let mut last = Value::Null;
    for _ in 0..30 {
        // Written as six bytes each.
        last = send(&mut anna, &hall, json!({"text": "\u{1}".repeat(20_000)})).await.1["messageId"].clone();
    }
    assert_eq!(kept(&s, &hall).await.len(), 30);
    let mut ben = s.socket(s.ben).await;
    for (event, data, answer) in [
        ("join-channel", json!(hall), "channel-messages"),
        ("join-channel", json!(hall), "live-buffer-snapshot"),
        ("sync-newer", json!({"channelId": hall}), "sync-newer-result"),
    ] {
        let (_, opened) = ben.ask(event, data, &[answer]).await;
        let messages = opened["messages"].as_array().unwrap();
        assert!((10..20).contains(&messages.len()), "{answer}: {}", messages.len());
        assert!(opened.to_string().len() < 2_200_000);
        assert_eq!(messages.last().unwrap()["id"], last);
    }
}
