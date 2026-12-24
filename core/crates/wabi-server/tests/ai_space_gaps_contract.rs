//! Gaps an independent review found in human spaces, and what holds now.
//! All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::{body::Body, http::{Request, StatusCode}};
use serde_json::{json, Value};
use std::time::Duration;
use wabidb::{
    domain::ChannelKind,
    engine::wabi_store::WabiStore,
    format::record::RecordKind,
    projections::{forum, messages, room_placement},
    sequencer::types::{CommandCommit, EventToWrite, RoomOwnerPrecondition},
};

const FILE: &str = "ai_spaces.json";

/// Store something as if the server's clock had shown another time.
async fn store_event(s: &Server, room: &str, event_type: &str, stream_kind: u8, plaintext: Vec<u8>) {
    let engine = s.state.wdb.engine();
    engine.get_or_create_stream_key(room).await.unwrap();
    let placement = engine.projection_state().get(room_placement::INDEX, room.as_bytes()).unwrap();
    let placement = room_placement::decode(&placement).unwrap();
    engine.run_command(CommandCommit {
        room_owner_precondition: Some(RoomOwnerPrecondition {
            channel_id: room.into(), owner_node_id: placement.owner_node_id, expected_epoch: Some(placement.epoch),
        }),
        caller_user_id: s.member,
        caller_device_id: "primary".into(),
        command_name: "test".into(),
        idempotency_key: Some(uuid::Uuid::new_v4().to_string()),
        events: vec![EventToWrite {
            stream_id: room.into(), event_type: event_type.into(), stream_kind, record_kind: RecordKind::Event, plaintext,
        }],
        essential: true,
        response_tx: tokio::sync::oneshot::channel().0,
    }).await.unwrap();
}

async fn say_at(s: &Server, room: &str, words: &str, at: i64) {
    let record = messages::MessageRecord {
        message_id: format!("msg_{}", uuid::Uuid::new_v4().simple()), channel_id: room.into(), author_user_id: s.member,
        author_device_id: String::new(), created_at_micros: at, encrypted_body_ref: words.into(), idempotency_key: None,
        edit_history: vec![], edited_at_micros: None, is_deleted: false, is_spoiler: false, files: vec![], extras: Default::default(),
    };
    store_event(s, room, "message_created", 1, messages::encode_record(&record)).await;
}

async fn thread_at(s: &Server, room: &str, words: &str, at: i64) {
    let record = forum::ForumPostRecord {
        post_id: String::new(), thread_id: String::new(), channel_id: room.into(), author_user_id: s.member, body: words.into(),
        created_at_micros: at, edited_at_micros: None, is_deleted: false, is_thread_starter: true, title: String::new(),
        tags: vec![], votes_up: 0, votes_down: 0, is_solution: false, category: None,
    };
    store_event(s, room, "forum_thread_created", 6, forum::encode_record(&record)).await;
}

async fn reads(s: &Server, path: String, credential: &str, words: &str) -> bool {
    let (status, body) = s.get(&path, credential).await;
    assert_eq!(status, StatusCode::OK, "{path}: {body}");
    body.to_string().contains(words)
}

/// The rooms `GET /bot/rooms` names to the bot.
async fn own_rooms(s: &Server) -> Vec<String> {
    let (status, body) = s.get("/bot/rooms", &s.bot_key).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["rooms"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap().to_owned()).collect()
}

#[tokio::test]
async fn a_bots_own_room_list_leaves_human_spaces_out() {
    let s = Server::start().await;
    let plain = s.room("plain", ChannelKind::Text).await;
    let closed = s.room("closed", ChannelKind::Text).await;
    let voice = s.room("voice", ChannelKind::Voice).await;
    let inner = s.room("inner", ChannelKind::Text).await;
    let kept = s.room("kept open", ChannelKind::Text).await;
    s.state.wdb.update_channel(&inner, &json!({"parent_id": voice}), s.owner).await.unwrap();
    s.mark(&kept, json!("ai")).await;
    let all = own_rooms(&s).await;
    for room in [&plain, &closed, &voice, &inner, &kept] { assert!(all.contains(room), "open rooms are listed"); }

    s.mark(&closed, json!("human")).await;
    s.mark(&voice, json!("human")).await;
    let some = own_rooms(&s).await;
    for room in [&closed, &voice, &inner] { assert!(!some.contains(room), "marked, or inside a marked voice room"); }
    for room in [&plain, &kept] { assert!(some.contains(room)); }

    let (status, _) = s.call("PUT", "/server-center/ai-spaces-default", &s.bearer(s.owner), json!({"mode": "human"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(own_rooms(&s).await, [kept.clone()], "the server-wide choice closes the rest");

    std::fs::write(s.dir.path().join(FILE), "{broken").unwrap();
    assert!(own_rooms(&s).await.is_empty(), "a damaged file closes every room");
}

#[tokio::test]
async fn chat_from_a_clock_that_ran_ahead_stays_hidden_after_a_room_opens_again() {
    let s = Server::start().await;
    let ahead = wabi_server::ai_spaces::now_micros() + 3_600_000_000;
    let text = s.room("text", ChannelKind::Text).await;
    let forum = s.room("forum", ChannelKind::Forum).await;
    let voice = s.room("voice", ChannelKind::Voice).await;
    let inner = s.room("inner", ChannelKind::Text).await;
    let follows = s.room("follows the server", ChannelKind::Text).await;
    let damaged = s.room("damaged", ChannelKind::Text).await;
    s.state.wdb.update_channel(&inner, &json!({"parent_id": voice}), s.owner).await.unwrap();
    for room in [&text, &forum, &voice] { s.mark(room, json!("human")).await; }
    say_at(&s, &text, "secret", ahead).await;
    say_at(&s, &inner, "secret", ahead).await;
    thread_at(&s, &forum, "secret", ahead).await;
    // Now the clock is right again, an hour before what was written.
    for room in [&text, &forum, &voice] { s.mark(room, json!("ai")).await; }

    let owner = s.bearer(s.owner);
    let default = |mode: &'static str| s.call("PUT", "/server-center/ai-spaces-default", &owner, json!({"mode": mode}));
    assert_eq!(default("human").await.0, StatusCode::OK);
    say_at(&s, &follows, "secret", ahead).await;
    assert_eq!(default("ai").await.0, StatusCode::OK);

    let paths = [format!("/messages/{text}"), format!("/messages/{inner}"), format!("/forum/{forum}/threads"), format!("/messages/{follows}")];
    for path in &paths {
        assert!(!reads(&s, path.clone(), &s.bot_key, "secret").await, "{path}");
        assert!(reads(&s, path.clone(), &s.bearer(s.member), "secret").await, "{path}");
    }

    std::fs::write(s.dir.path().join(FILE), "{broken").unwrap();
    say_at(&s, &damaged, "secret", ahead).await;
    assert_eq!(s.call("POST", "/server-center/ai-spaces/reset", &owner, json!(null)).await.0, StatusCode::OK);
    for path in paths.into_iter().chain([format!("/messages/{damaged}")]) {
        assert!(!reads(&s, path.clone(), &s.bot_key, "secret").await, "{path} after a reset");
    }
}

#[tokio::test]
async fn repairing_a_damaged_file_does_not_show_what_was_said_meanwhile() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    let marked = s.room("marked ai", ChannelKind::Text).await;
    s.mark(&marked, json!("ai")).await;
    let file = s.dir.path().join(FILE);
    let good = std::fs::read(&file).unwrap();
    std::fs::write(&file, "{broken").unwrap();
    assert_eq!(s.get(&format!("/messages/{room}"), &s.bot_key).await.0, StatusCode::FORBIDDEN);
    for id in [&room, &marked] { s.state.wdb.send_message(id, s.member, "secret", false, &[]).await.unwrap(); }
    std::fs::write(&file, &good).unwrap();
    for id in [&room, &marked] {
        let path = format!("/messages/{id}");
        assert!(!reads(&s, path.clone(), &s.bot_key, "secret").await);
        assert!(reads(&s, path.clone(), &s.bearer(s.member), "secret").await);
        s.state.wdb.send_message(id, s.member, "later", false, &[]).await.unwrap();
        assert!(reads(&s, path, &s.bot_key, "later").await, "the room is open again");
    }
}

/// People are never asked about the marks: with a file that nobody can finish
/// reading (a pipe with no writer) their room list still answers.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn people_never_wait_for_the_marks_file() {
    let s = std::sync::Arc::new(Server::start().await);
    let room = s.room("room", ChannelKind::Text).await;
    let file = s.dir.path().join(FILE);
    let name = std::ffi::CString::new(file.to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let mut late = Vec::new();
    for path in ["/channels".to_owned(), format!("/channels/{room}"), format!("/messages/{room}")] {
        let (s, asked) = (s.clone(), path.clone());
        let answer = tokio::spawn(async move { s.get(&asked, &s.bearer(s.member)).await.0 });
        match tokio::time::timeout(Duration::from_secs(5), answer).await {
            Ok(status) => assert_eq!(status.unwrap(), StatusCode::OK, "{path}"),
            Err(_) => {
                late.push(path);
                // Lets the stuck reader go, so the test can end.
                use std::os::unix::fs::OpenOptionsExt;
                let _ = std::fs::OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(&file);
            }
        }
    }
    assert!(late.is_empty(), "waited for the file: {late:?}");
}

#[tokio::test]
async fn to_an_outside_bot_every_answer_is_the_one_for_something_missing() {
    let s = Server::start().await;
    let owner = s.bearer(s.owner);
    let gated = s.state.wdb.create_channel("gated", ChannelKind::Text, s.owner, false).await.unwrap();
    let voice = s.state.wdb.create_channel("voice", ChannelKind::Voice, s.owner, false).await.unwrap();
    let (status, body) = s.call("PUT", &format!("/server-center/channel-gates/{gated}"), &owner, json!({"minRole": "moderator"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, album) = s.call("POST", "/albums", &owner, json!({"scopeType": "channel", "scopeId": gated, "name": "photos"})).await;
    assert_eq!(status, StatusCode::OK, "{album}");
    let album = album["id"].as_str().or(album["album"]["id"].as_str()).or(album["album_id"].as_str()).unwrap_or_else(|| panic!("{album}")).to_owned();
    let call = json!({"session_id": format!("channel:{voice}"), "channel_id": voice, "call_type": "audio-call", "max_participants": 8, "transport": "wabidb"});
    let (status, body) = s.call("POST", "/calls/sessions", &owner, call).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for room in [&gated, &voice] { s.mark(room, json!("human")).await; }

    for (real, missing) in [
        (format!("/channels/{gated}"), "/channels/ch_ffffff".to_owned()),
        (format!("/albums/{album}"), "/albums/album_ffffff".to_owned()),
        (format!("/albums/{album}/items"), "/albums/album_ffffff/items".to_owned()),
        (format!("/calls/sessions/channel:{voice}"), "/calls/sessions/channel:ch_ffffff".to_owned()),
    ] {
        let (status, body) = s.get(&real, &s.bot_key).await;
        let (none, nothing) = s.get(&missing, &s.bot_key).await;
        assert_eq!((status, none), (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND), "{real}: {body}");
        assert_eq!(body.to_string().replace(&gated, "ID"), nothing.to_string().replace("ch_ffffff", "ID"), "{real}");
        assert_eq!(s.get(&real, &owner).await.0, StatusCode::OK, "{real}: people");
    }
}

#[tokio::test]
async fn a_bot_that_sends_bytes_people_shared_gets_its_own_copy_and_learns_nothing() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    let upload = |credential: String, query: String, bytes: &'static str| {
        let request = Request::post(format!("/blobs/upload?{query}")).header("authorization", credential).body(Body::from(bytes)).unwrap();
        async { let (status, body) = s.raw(request).await; assert_eq!(status, StatusCode::OK); serde_json::from_slice::<Value>(&body).unwrap() }
    };
    let shared = upload(s.bearer(s.member), format!("originalName=layoffs.pdf&channelId={room}"), "guessed").await;
    let hash = shared["hash"].as_str().unwrap();
    s.state.blob_registry.add_storage_location(hash, "some-helper").await.unwrap();
    s.mark(&room, json!("human")).await;
    let (bytes, meta) = (format!("/blobs/{hash}"), format!("/blobs/{hash}/meta"));
    assert_eq!(s.get(&bytes, &s.bot_key).await.0, StatusCode::NOT_FOUND);

    let fresh = upload(s.bot_key.clone(), "originalName=mine.txt".into(), "nobody shared this").await;
    let copy = upload(s.bot_key.clone(), "originalName=mine.txt".into(), "guessed").await;
    let shape = |answer: &Value| {
        let mut meta = answer["meta"].clone();
        for field in ["hash", "size", "uploadedAt"] { meta[field] = json!(null); }
        meta
    };
    assert_eq!(shape(&copy), shape(&fresh), "the answer does not tell a shared file from a new one");
    assert_eq!(s.get(&bytes, &s.bot_key).await, (StatusCode::OK, json!("guessed")));
    let (status, own) = s.get(&meta, &s.bot_key).await;
    assert_eq!((status, &own["originalName"], &own["channelId"]), (StatusCode::OK, &json!("mine.txt"), &json!(null)));

    // Another bot did not send it, and people still see the first labels.
    let other = s.state.wdb.create_user("other-bot", None, "registered-test-hash").await.unwrap();
    let (key, _) = s.state.bot_registry.create(other).await.unwrap();
    assert_eq!(s.get(&bytes, &format!("Bot {key}")).await.0, StatusCode::NOT_FOUND);
    assert_eq!(s.get(&meta, &s.bearer(s.member)).await.1["originalName"], "layoffs.pdf");
    // Kept on disk, so a restart changes nothing.
    let reopened = wabi_server::blobs::BlobRegistry::new_persistent(s.dir.path());
    assert_eq!(reopened.own_copy(hash, &s.bot.to_string()).await.unwrap().original_name, "mine.txt");
}

#[tokio::test]
async fn one_room_without_its_voice_room_never_costs_anyone_the_list() {
    let s = Server::start().await;
    let (owner, member) = (s.bearer(s.owner), s.bearer(s.member));
    let plain = s.room("plain", ChannelKind::Text).await;
    let voice = s.room("voice", ChannelKind::Voice).await;
    let group = s.room("group", ChannelKind::GroupDm).await;
    for parent in ["ch_ffffff", group.as_str()] {
        for kind in ["voice", "text"] {
            let (status, body) = s.call("POST", "/channels", &owner, json!({"name": "lost", "channel_type": kind, "parent_id": parent})).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{kind} in {parent}: {body}");
        }
    }
    let (status, body) = s.call("POST", "/channels", &owner, json!({"name": "breakout", "channel_type": "voice", "parent_id": voice})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Older data can still hold such rooms.
    let orphan = s.room("orphan", ChannelKind::Voice).await;
    let loops = [s.room("loop a", ChannelKind::Voice).await, s.room("loop b", ChannelKind::Voice).await];
    for (room, parent) in [(&orphan, "ch_ffffff"), (&loops[0], loops[1].as_str()), (&loops[1], loops[0].as_str())] {
        s.state.wdb.update_channel(room, &json!({"parent_id": parent}), s.owner).await.unwrap();
    }
    for (who, credential) in [("owner", &owner), ("admin", &s.bearer(s.admin)), ("member", &member), ("bot", &s.bot_key)] {
        let (status, body) = s.get("/channels", credential).await;
        assert_eq!(status, StatusCode::OK, "{who}: {body}");
        let list = body.to_string();
        assert!(list.contains(&format!("\"{plain}\"")), "{who}");
        for room in [&orphan, &loops[0], &loops[1]] {
            assert_eq!(list.contains(&format!("\"{room}\"")), who == "owner", "{who}: only the owner sees it, to repair it");
            assert!(s.get(&format!("/messages/{room}"), credential).await.0.is_client_error(), "{who}: it stays closed");
        }
    }
    let (status, body) = s.call("DELETE", &format!("/channels/{orphan}"), &owner, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // Deleting a voice room takes its breakouts along, or is refused.
    let (status, _) = s.call("DELETE", &format!("/channels/{voice}?preserve_children=true"), &owner, json!(null)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = s.call("DELETE", &format!("/channels/{voice}"), &owner, json!(null)).await;
    assert_eq!(status, StatusCode::OK);
    let left = s.state.wdb.list_channels(None).await.unwrap();
    assert!(left.iter().all(|channel| channel.name != "breakout" && channel.name != "voice"));
}
