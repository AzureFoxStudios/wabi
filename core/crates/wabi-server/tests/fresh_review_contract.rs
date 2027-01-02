//! What a fresh review of the server found, each with what it closed.
use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
use serde_json::{json, Value};
use std::{sync::Arc, time::{Duration, Instant}};
use tower::ServiceExt;
use wabi_server::{api::push::{woken_recently, PushKind}, conversation_erase};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::{wabi_store::WabiStore, WabiDbConfig, WabiDbEngine}};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

fn user(id: u64) -> String { format!("user-{id}") }

/// For every test here: several ask what rings for somebody, which another test must neither ring nor end.
async fn apart() -> Server { Server::start_apart(10).await }

async fn delete(client: &mut Socket, dm: &str) {
    let (event, answer) = client.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(event, "dm-deleted", "{answer}");
}

async fn open(client: &mut Socket, other: u64) -> (String, Value) {
    client.ask("create-dm", json!({"targetUserId": user(other)}), &["dm-created", "dm-error"]).await
}

async fn room(s: &Server, name: &str, kind: ChannelKind, people: &[u64]) -> String {
    let room = s.state.wdb.create_channel(name, kind, s.owner, false).await.unwrap();
    for person in people {
        s.state.wdb.add_channel_member(&room, *person, MemberRole::Member).await.unwrap();
    }
    room
}

async fn ban(s: &Server, room: &str, person: u64) {
    s.state.get_blacklist().await.unwrap().restrict_channel(room, person as i64, "banned here", None).await.unwrap();
}

// ── A file of a private chat whose closing is not saved ─────────────────────

/// The database takes no more writes, as after a full disk, while a chat is erased.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_whose_closing_was_not_saved_keeps_its_bytes() {
    let s = apart().await;
    let dm = s.dm(s.anna, s.ben).await;
    let name = s.upload(&dm, s.ben, b"canary").await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    s.state.wdb.engine().fence_local_writer().await.unwrap();
    // The next start may write again.
    std::fs::remove_file(s.file("wabidb/writer-fenced-v1")).unwrap();
    delete(&mut ben, &dm).await;
    conversation_erase::finish_pending(&s.state).await;
    conversation_erase::finish_pending(&s.state).await;
    assert!(s.file("uploads").join(&name).exists(), "erased, and nothing says that it was closed");

    let again = s.after_a_crash().await;
    conversation_erase::finish_pending(&again.state).await;
    assert!(!again.file("uploads").join(&name).exists());
    assert!(again.state.wdb.get_channel(&dm).await.unwrap().is_none());
    again.after_a_crash().await;
}

/// The same when the database takes writes again without a restart.
#[tokio::test(flavor = "multi_thread")]
async fn a_closing_that_failed_once_is_saved_before_the_bytes_go() {
    let s = apart().await;
    let dm = s.dm(s.anna, s.ben).await;
    let name = s.upload(&dm, s.ben, b"canary").await;
    let registry = &s.state.upload_registry;
    // A database that saves nothing.
    let elsewhere = tempfile::tempdir().unwrap();
    let mut closed = WabiDbConfig::new(elsewhere.path().join("wabidb"), [7; 32]);
    closed.allow_init = true;
    let closed = WabiDbEngine::open(closed).await.unwrap();
    closed.close();
    registry.revoke_canonical(&name, &closed, s.ben).await.unwrap_err();
    assert!(registry.is_revoked(&name).await && !registry.is_closed_for_good(&name, s.state.wdb.engine()).unwrap());
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    delete(&mut ben, &dm).await;
    conversation_erase::finish_pending(&s.state).await;
    assert!(!s.file("uploads").join(&name).exists());
    assert!(registry.is_closed_for_good(&name, s.state.wdb.engine()).unwrap());
    s.after_a_crash().await;
}

// ── Banned from a private chat ──────────────────────────────────────────────

/// Once somebody deleted a private chat and opened it again, news of it goes to accounts and
/// no longer to the room a banned person was taken out of.
#[tokio::test]
async fn somebody_banned_from_a_reopened_dm_hears_of_no_change_in_it() {
    let s = apart().await;
    let dm = s.dm(s.anna, s.ben).await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    assert_eq!(open(&mut anna, s.ben).await.0, "dm-created");
    let message = s.say(&dm, s.anna, "first").await;
    let edit = |text: &str| json!({"channelId": dm, "messageId": message, "newText": text});
    let answers = ["message-edited", "edit-error"];
    assert_eq!(anna.ask("edit-message", edit("second"), &answers).await.0, "message-edited");
    assert_eq!(ben.heard("message-edited").await.len(), 1);

    ban(&s, &dm, s.ben).await;
    assert_eq!(anna.ask("edit-message", edit("not for him"), &answers).await.0, "message-edited");
    anna.ask("add-emoji-reaction", json!({"channelId": dm, "messageId": message, "emojiId": "1F34C"}), &["emoji-reaction-added", "reaction-error"]).await;
    let heard = ben.drain().await;
    assert!(!json!(heard).to_string().contains(&message), "{heard:?}");

    // Nobody can say who is banned: nobody is told.
    let bans = s.state.blacklist.write().await.take();
    let io = s.state.socket_io().unwrap();
    wabi_server::socketio::emit_to_who_sees(&io, &s.state, &dm, i64::MAX, "message-edited", &edit("third")).await;
    *s.state.blacklist.write().await = bans;
    assert!(anna.heard("message-edited").await.is_empty());
}

// ── A setting that was on its way ───────────────────────────────────────────

/// An admin sends the head of a save and half of its body, and the rest after they lost what
/// the save needs.
#[tokio::test(flavor = "multi_thread")]
async fn a_save_begun_before_a_ban_is_not_carried_out_after_it() {
    let path = "/admin/policies/frontend_app_metadata";
    for lost in ["nothing", "banned", "no longer an admin", "signed out"] {
        let s = apart().await;
        let before = s.get(path, s.owner).await.1;
        let (send, rest) = tokio::sync::mpsc::unbounded_channel::<&'static str>();
        let body = Body::from_stream(futures::stream::unfold(rest, |mut rest| async move {
            Some((Ok::<_, std::io::Error>(rest.recv().await?), rest))
        }));
        let request = Request::post(path).header("authorization", format!("Bearer {}", s.token(s.admin)))
            .header("content-type", "application/json").body(body).unwrap();
        send.send(r#"{"launchPageFallbackEnabled": true, "displayName": "Taken "#).unwrap();
        let save = tokio::spawn(s.app.clone().oneshot(request));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!save.is_finished());
        match lost {
            "banned" => s.state.get_blacklist().await.unwrap().add_user(s.admin as i64, "left in anger", None).await.unwrap(),
            "no longer an admin" => {
                let role = json!({"userId": s.admin, "workspaceId": "default-workspace", "role": "Admin"});
                s.state.wdb.ingest_event("rbac", "remove_role", &role).await.unwrap();
            }
            "signed out" => { s.state.revoke_user(s.admin as i64).await.unwrap(); }
            _ => {}
        }
        send.send(r#"over"}"#).unwrap();
        drop(send);
        let answer = save.await.unwrap().unwrap();
        let status = answer.status();
        let words = String::from_utf8(to_bytes(answer.into_body(), 65536).await.unwrap().to_vec()).unwrap();
        let after = s.get(path, s.owner).await.1;
        if lost == "nothing" {
            assert_eq!(status, StatusCode::OK, "{words}");
            assert_ne!(after, before);
        } else {
            assert!([StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN].contains(&status), "{lost}: {status} {words}");
            assert_eq!(after, before, "{lost}");
        }
    }
}

// ── A big private chat opened again while it is erased ──────────────────────

/// The others get on in between, and the new chat holds nothing of the old one.
#[tokio::test(flavor = "multi_thread")]
async fn opening_a_chat_that_is_being_erased_does_not_hold_everybody_up() {
    let s = apart().await;
    let dm = s.dm(s.anna, s.bot).await;
    for n in 0..800 { s.state.wdb.create_wiki_page(&dm, &format!("p{n}"), "b", s.anna, "", "", 0).await.unwrap(); }
    let mut anna = s.socket(s.anna).await;
    delete(&mut anna, &dm).await;
    assert!(!s.state.wdb.list_wiki_pages(&dm).await.unwrap().is_empty(), "the erase was over too soon to tell");
    let began = Instant::now();
    let opening = async {
        for _ in 0..60 {
            let (event, answer) = open(&mut anna, s.bot).await;
            if event == "dm-created" { return began.elapsed(); }
            assert_eq!(answer["error"], "This chat is still being cleared. Try again in a moment.", "{answer}");
            // With the id of the chat an app would show the chat instead of these words.
            assert!(answer.get("channelId").is_none(), "{answer}");
        }
        panic!("it was never opened");
    };
    let others = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let asked = Instant::now();
        let answer = s.call("POST", "/following/poll", s.outsider, json!({"channels": []})).await;
        assert_eq!(answer.0, StatusCode::OK);
        asked.elapsed()
    };
    let (opened, waited) = tokio::join!(opening, others);
    assert!(waited * 3 < opened, "somebody else waited {waited:?} of {opened:?}");
    assert!(s.state.wdb.list_wiki_pages(&dm).await.unwrap().is_empty());
    let kept = s.state.wdb.create_wiki_page(&dm, "new", "b", s.anna, "", "", 0).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let pages = s.state.wdb.list_wiki_pages(&dm).await.unwrap();
    assert_eq!(pages.iter().map(|page| page.page_id.clone()).collect::<Vec<_>>(), [kept]);
}

// ── The upload gate and the Server Center store ─────────────────────────────

/// A report asks for the store with the upload gate held, and a new room with a lowest role is
/// stored with the store held. That goes well as long as the room does not ask for the gate,
/// here with a delete waiting there and a name that holds an address.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_room_with_a_lowest_role_does_not_ask_for_the_upload_gate() {
    let s = Arc::new(apart().await);
    let talk = room(&s, "talk", ChannelKind::Text, &[s.anna, s.ben]).await;
    let message = s.say(&talk, s.ben, "rude").await;
    let dm = s.dm(s.anna, s.bot).await;
    let mut anna = s.socket(s.anna).await;
    let call = |path: &'static str, who: u64, body: Value| {
        let s = s.clone();
        tokio::spawn(async move { s.call("POST", path, who, body).await })
    };
    // The report stops on its way at the messages in memory, and holds the gate.
    let messages = s.state.session_messages.clone().write_owned().await;
    let report = call("/server-center/reports", s.anna, json!({"channelId": talk, "messageId": message, "reason": "spam"}));
    tokio::time::sleep(Duration::from_millis(300)).await;
    anna.emit("delete-dm", json!({"channelId": dm})).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (wiki, page) = (s.clone(), talk.clone());
    let write = tokio::spawn(async move { wiki.state.wdb.create_wiki_page(&page, "plan", "/uploads/plan.txt", wiki.ben, "", "", 0).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!report.is_finished() && !write.is_finished(), "the gate is free, so this shows nothing");

    let made = call("/channels", s.owner, json!({"name": "see /uploads/plan.txt", "channel_type": "text", "min_role": "admin"}));
    let (status, answer) = tokio::time::timeout(Duration::from_secs(10), made).await.expect("the new room waits for the gate").unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    drop(messages);
    tokio::time::timeout(Duration::from_secs(10), async {
        let (status, answer) = report.await.unwrap();
        assert_eq!(status, StatusCode::OK, "{answer}");
        write.await.unwrap().unwrap();
        anna.first(&["dm-deleted"]).await;
    }).await.expect("they wait for each other for good");
}

// ── A message sent over HTTP ────────────────────────────────────────────────

async fn send(s: &Server, who: u64, room: &str, text: &str) -> Value {
    let (status, answer) = s.call("POST", "/messages", who, json!({"channel_id": room, "content": text})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    answer
}

async fn woken(who: u64, kind: PushKind, room: &str) -> bool {
    for _ in 0..50 {
        if woken_recently(who as i64, kind, room) { return true; }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// The terminal client sends this way. Its message arrives like one from the web app, once.
#[tokio::test]
async fn a_message_sent_over_http_reaches_open_apps_and_phones() {
    let s = apart().await;
    let lounge = room(&s, "lounge", ChannelKind::Text, &[s.anna, s.ben]).await;
    let live = room(&s, "live", ChannelKind::Text, &[s.anna, s.ben]).await;
    assert_eq!(s.call("PUT", &format!("/channels/{live}/retention"), s.owner, json!({"retention": "live"})).await.0, StatusCode::OK);
    let dm = s.dm(s.anna, s.ben).await;
    let device = wabi_server::push_store::PushSubscriptionRecord {
        user_id: s.ben as i64, device_id: "phone".into(), endpoint: "https://push.invalid/ben".into(), p256dh: "fixture".into(),
        auth: "fixture".into(), platform: "web".into(), user_agent: None, updated_at_ms: 1, session_jti: "fixture".into(), session_iat: 1,
    };
    s.state.push_store.upsert(device, 4).await.unwrap();
    s.state.push_store.set_push_channels(s.ben as i64, [lounge.clone()].into()).await.unwrap();
    // Anna's web app is open beside her terminal.
    let (mut anna, mut ben, mut outsider) = (s.socket(s.anna).await, s.socket(s.ben).await, s.socket(s.outsider).await);
    for client in [&mut anna, &mut ben] {
        for place in [&lounge, &live] { client.ask("join-channel", json!(place), &["channel-messages"]).await; }
        client.drain().await;
    }
    for place in [&lounge, &live, &dm] {
        let sent = send(&s, s.anna, place, "from the terminal").await;
        for client in [&mut anna, &mut ben] {
            let heard = client.heard("message").await;
            assert_eq!(heard.len(), 1, "{heard:?}");
            assert_eq!(heard[0]["channelId"], *place);
            let shown = &heard[0]["message"];
            for (key, value) in [("id", &sent["id"]), ("text", &json!("from the terminal")), ("userId", &json!(user(s.anna))),
                ("senderStableId", &json!(user(s.anna))), ("user", &sent["username"]), ("timestamp", &sent["created_at"]), ("type", &json!("text"))] {
                assert_eq!(&shown[key], value, "{key}: {shown}");
            }
        }
        assert!(outsider.heard("message").await.is_empty());
    }
    assert!(woken(s.ben, PushKind::DirectMessage, &dm).await && woken(s.ben, PushKind::ChannelMessage, &lounge).await);
    assert!(!woken_recently(s.anna as i64, PushKind::DirectMessage, &dm), "her own message");
}

/// Who may not have it over the socket does not get it this way either.
#[tokio::test]
async fn a_message_sent_over_http_passes_by_who_deleted_the_chat_or_is_banned() {
    let s = apart().await;
    let dm = s.dm(s.anna, s.ben).await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut ben, &dm).await;
    ben.drain().await;
    send(&s, s.anna, &dm, "gone for him").await;
    assert_eq!(anna.heard("message").await.len(), 1);
    assert!(ben.heard("message").await.is_empty());
    assert!(!woken(s.ben, PushKind::DirectMessage, &dm).await);

    let other = s.dm(s.anna, s.outsider).await;
    let mut outsider = s.socket(s.outsider).await;
    ban(&s, &other, s.outsider).await;
    send(&s, s.anna, &other, "not for them").await;
    assert_eq!(anna.heard("message").await.len(), 1);
    assert!(outsider.heard("message").await.is_empty());
    assert!(!woken(s.outsider, PushKind::DirectMessage, &other).await);
    assert_ne!(s.call("POST", "/messages", s.outsider, json!({"channel_id": other, "content": "let me"})).await.0, StatusCode::OK);
    assert!(anna.heard("message").await.is_empty());
}

// ── Calls ───────────────────────────────────────────────────────────────────

/// A phone that missed that the computer took the call goes on ringing. Its "no" is late.
#[tokio::test]
async fn a_late_no_on_another_device_does_not_end_the_call() {
    let s = apart().await;
    let (mut ben, mut second) = (s.socket(s.ben).await, s.socket(s.ben).await);
    let (mut computer, mut phone) = (s.socket(s.anna).await, s.socket(s.anna).await);
    let ring = json!({"targetUserId": user(s.anna), "requestId": "c"});
    let no = json!({"callerId": user(s.ben)});
    let linked = || wabi_server::socketio::dm_link_exists(&user(s.anna), &user(s.ben));
    ben.emit("call-initiate", ring.clone()).await;
    for device in [&mut computer, &mut phone] { device.first(&["call-incoming"]).await; }
    computer.emit("call-answer", no.clone()).await;
    ben.first(&["call-accepted"]).await;

    phone.emit("call-reject", no.clone()).await;
    phone.drain().await;
    assert!(ben.heard("call-rejected").await.is_empty(), "the caller's app would hang up");
    assert!(linked());

    // Ben's other device rings while they talk. Anna declines that on the phone.
    second.drain().await;
    second.emit("call-initiate", ring).await;
    phone.first(&["call-incoming"]).await;
    phone.emit("call-reject", no.clone()).await;
    assert_eq!(second.first(&["call-rejected"]).await.1["reason"], "declined");
    assert!(ben.heard("call-rejected").await.is_empty());
    assert!(linked());

    // A "no" to a ring that is over ends nothing, on the device in the call either.
    computer.emit("call-reject", json!({"callerId": user(s.ben), "ringId": "over"})).await;
    computer.drain().await;
    assert!(ben.heard("call-rejected").await.is_empty());
    assert!(linked());

    // The device that is in the call ends it.
    computer.emit("call-reject", no).await;
    ben.first(&["call-rejected"]).await;
    assert!(!linked());
}

/// A device of this person connects: it, and the calls that ring for it by what the server says.
async fn arrives(s: &Server, person: u64) -> (Socket, Value) {
    let (mut device, _) = Socket::knock(&s.app, &s.token(person)).await;
    let init = device.ask("join", json!("name"), &["init"]).await.1;
    // A second `call-incoming` is "busy" to an app of before that rings already, which ends the call.
    assert!(device.heard("call-incoming").await.is_empty());
    (device, init["ringing"].clone())
}

/// A phone changes its connection while it rings, or an app is opened: what still rings is said
/// to it as the first time. What is over is not.
#[tokio::test]
async fn a_device_that_connects_hears_which_direct_call_still_rings() {
    let s = apart().await;
    let (mut ben, phone, mut computer) = (s.socket(s.ben).await, s.socket(s.anna).await, s.socket(s.anna).await);
    let ring = json!({"targetUserId": user(s.anna), "requestId": "c", "isVideoCall": true, "routes": ["wabidb", "p2p"], "lock": "a card"});
    let (take, cancel) = (json!({"callerId": user(s.ben)}), json!({"targetUserId": user(s.anna)}));

    ben.emit("call-initiate", ring.clone()).await;
    let said = computer.first(&["call-incoming"]).await.1;
    assert_eq!(said, json!({"ringId": said["ringId"], "userId": user(s.ben), "username": "ben", "isVideoCall": true, "routes": ["wabidb", "p2p"], "lock": "a card"}));
    // The new connection of the phone is there before the old one is gone.
    let (mut phone_again, ringing) = arrives(&s, s.anna).await;
    assert_eq!(ringing, json!([said]));
    phone.close().await;
    // It rings for nobody else, and not for the caller.
    for person in [s.outsider, s.ben] {
        let (device, ringing) = arrives(&s, person).await;
        assert_eq!(ringing, json!([]), "{person}");
        device.close().await;
    }

    // Taken over the new connection. The devices that come now do not ring.
    phone_again.emit("call-answer", take.clone()).await;
    assert_eq!(ben.first(&["call-accepted"]).await.1["userId"], user(s.anna));
    computer.first(&["call-cancelled"]).await;
    assert_eq!(arrives(&s, s.anna).await.1, json!([]), "taken");
    ben.emit("call-end", json!({"participants": [user(s.anna)]})).await;
    phone_again.first(&["call-ended"]).await;

    for (way, event, word, heard) in [("declined", "call-reject", &take, "call-rejected"), ("cancelled", "call-cancel", &cancel, "call-cancelled")] {
        ben.emit("call-initiate", ring.clone()).await;
        let said = computer.first(&["call-incoming"]).await.1;
        assert_eq!(arrives(&s, s.anna).await.1, json!([said]), "{way}");
        let (from, to) = if way == "declined" { (&mut computer, &mut ben) } else { (&mut ben, &mut computer) };
        from.emit(event, word.clone()).await;
        to.first(&[heard]).await;
        assert_eq!(arrives(&s, s.anna).await.1, json!([]), "{way}");
    }
    // The caller is gone.
    computer.drain().await;
    ben.emit("call-initiate", ring).await;
    computer.first(&["call-incoming"]).await;
    ben.close().await;
    computer.first(&["call-ended"]).await;
    assert_eq!(arrives(&s, s.anna).await.1, json!([]), "the caller is gone");
}

/// What a device says about itself when it rings, and when it answers, is for the other app alone: it goes through word for word.
#[tokio::test]
async fn what_the_two_devices_of_a_direct_call_say_about_themselves_goes_through_as_it_is() {
    let s = apart().await;
    let (mut ben, mut anna) = (s.socket(s.ben).await, s.socket(s.anna).await);
    let (card, longest) = ("{\"b\": 1,  \"a\": \"\u{e4}\"}", "x".repeat(4_096));
    for (said, heard) in [
        (json!(card), json!(card)),
        (json!(longest), json!(longest)),
        // No card, or nothing that could be one: the other app hears that there is none.
        (Value::Null, Value::Null),
        (json!({"hello": {}}), Value::Null),
        (json!(format!("{longest}x")), Value::Null),
    ] {
        let mut ring = json!({"targetUserId": user(s.anna), "requestId": "c"});
        let mut take = json!({"callerId": user(s.ben)});
        if !said.is_null() {
            ring["lock"] = said.clone();
            take["lock"] = said;
        }
        ben.emit("call-initiate", ring).await;
        assert_eq!(anna.first(&["call-incoming"]).await.1.get("lock"), Some(&heard));
        anna.emit("call-answer", take).await;
        assert_eq!(ben.first(&["call-accepted"]).await.1.get("lock"), Some(&heard));
        ben.emit("call-end", json!({"participants": [user(s.anna)]})).await;
        anna.first(&["call-ended"]).await;
    }
}

/// The same for the call of a group.
#[tokio::test]
async fn a_device_that_connects_hears_which_group_call_still_rings() {
    let s = apart().await;
    let group = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider, s.guest]).await;
    let (mut ben, phone, mut computer) = (s.socket(s.ben).await, s.socket(s.anna).await, s.socket(s.anna).await);
    let start = json!({"channelId": group, "requestId": "c", "isVideoCall": true});
    let word = json!({"channelId": group, "callerId": user(s.ben), "requestId": "a"});

    ben.emit("call-initiate", start.clone()).await;
    let said = computer.first(&["call-incoming"]).await.1;
    assert_eq!(said, json!({"ringId": said["ringId"], "userId": user(s.ben), "username": "ben", "isVideoCall": true, "channelId": group, "channelName": "Trip"}));
    let (mut phone_again, ringing) = arrives(&s, s.anna).await;
    assert_eq!(ringing, json!([said]));
    phone.close().await;
    // As the first time: a guest is rung, and a timeout stops no private call.
    s.restrict(&group, s.guest).await;
    assert_eq!(arrives(&s, s.guest).await.1, json!([said]));
    // Who may not open the group any more is not rung, and who starts the call is in it.
    ban(&s, &group, s.outsider).await;
    for person in [s.outsider, s.admin, s.ben] { assert_eq!(arrives(&s, person).await.1, json!([]), "{person}"); }

    phone_again.emit("call-answer", word.clone()).await;
    phone_again.first(&["group-call-admitted"]).await;
    computer.first(&["call-cancelled"]).await;
    assert_eq!(arrives(&s, s.anna).await.1, json!([]), "taken");
    for device in [&ben, &phone_again] { device.emit("group-call-leave", json!({"channelId": group})).await; }
    for device in [&mut ben, &mut phone_again, &mut computer] { device.drain().await; }

    for way in ["declined", "cancelled"] {
        ben.emit("call-initiate", start.clone()).await;
        let said = computer.first(&["call-incoming"]).await.1;
        assert_eq!(arrives(&s, s.anna).await.1, json!([said]), "{way}");
        if way == "declined" {
            computer.emit("call-reject", word.clone()).await;
            ben.first(&["group-call-invite-cleared"]).await;
        } else {
            ben.emit("call-cancel", json!({"channelId": group})).await;
            computer.first(&["call-cancelled"]).await;
        }
        assert_eq!(arrives(&s, s.anna).await.1, json!([]), "{way}");
        ben.emit("group-call-leave", json!({"channelId": group})).await;
        ben.drain().await;
    }
}

/// A "no" that arrives late names its ring: the next call of the same person or group rings on.
/// Without a name, from an older app, it is for whatever rings.
#[tokio::test]
async fn a_no_is_for_the_ring_it_names() {
    let s = apart().await;
    let group = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider]).await;
    let (mut ben, mut anna) = (s.socket(s.ben).await, s.socket(s.anna).await);
    for (ring, cancel, no, heard) in [
        (json!({"targetUserId": user(s.anna), "requestId": "c"}), json!({"targetUserId": user(s.anna)}), json!({"callerId": user(s.ben)}), "call-rejected"),
        (json!({"channelId": group, "requestId": "c"}), json!({"channelId": group}), json!({"callerId": user(s.ben), "channelId": group}), "group-call-invite-cleared"),
    ] {
        let naming = |said: &Value| { let mut no = no.clone(); no["ringId"] = said["ringId"].clone(); no };
        ben.emit("call-initiate", ring.clone()).await;
        let first = anna.first(&["call-incoming"]).await.1;
        assert!(first["ringId"].as_str().is_some_and(|id| id.len() == 36), "{first}");
        ben.emit("call-cancel", cancel).await;
        anna.first(&["call-cancelled"]).await;

        for named in [true, false] {
            ben.emit("call-initiate", ring.clone()).await;
            let second = anna.first(&["call-incoming"]).await.1;
            assert_ne!(first["ringId"], second["ringId"]);
            anna.emit("call-reject", naming(&first)).await;
            anna.drain().await;
            assert!(ben.heard(heard).await.is_empty(), "{heard}");
            assert_eq!(arrives(&s, s.anna).await.1, json!([second]), "{heard}");
            anna.emit("call-reject", if named { naming(&second) } else { no.clone() }).await;
            ben.first(&[heard]).await;
            assert_eq!(arrives(&s, s.anna).await.1, json!([]), "{heard}");
            ben.emit("group-call-leave", json!({"channelId": group})).await;
            for device in [&mut ben, &mut anna] { device.drain().await; }
        }
    }
}

/// The phone is the only device, and the server notices that its connection is gone before the next
/// one is there. The call goes on without it, so it rings on.
#[tokio::test]
async fn a_group_call_rings_on_for_the_only_device_when_it_comes_back() {
    let s = apart().await;
    let group = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider]).await;
    let mut ben = s.socket(s.ben).await;
    let word = json!({"channelId": group, "callerId": user(s.ben), "requestId": "a"});

    for way in ["answered", "declined", "stopped", "over"] {
        let mut phone = s.socket(s.anna).await;
        ben.drain().await;
        ben.emit("call-initiate", json!({"channelId": group, "requestId": "c"})).await;
        let said = phone.first(&["call-incoming"]).await.1;
        phone.close().await;
        ben.first(&["user-left"]).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        match way {
            "stopped" => ben.emit("group-call-stop-ringing", json!({"channelId": group, "targetUserId": user(s.anna)})).await,
            "over" => ben.emit("group-call-leave", json!({"channelId": group})).await,
            _ => {}
        }

        let (mut phone, ringing) = arrives(&s, s.anna).await;
        assert_eq!(ringing, if ["stopped", "over"].contains(&way) { json!([]) } else { json!([said]) }, "{way}");
        // Nobody heard that she left a call she was not in.
        assert!(ben.heard("group-call-participant-left").await.is_empty(), "{way}");
        if way == "answered" {
            phone.emit("call-answer", word.clone()).await;
            phone.first(&["group-call-admitted"]).await;
            assert_eq!(ben.first(&["group-call-participant-joined"]).await.1["userId"], user(s.anna));
        } else if way == "declined" {
            phone.emit("call-reject", word.clone()).await;
            assert_eq!(ben.first(&["group-call-invite-cleared"]).await.1["stableUserId"], user(s.anna));
        }
        let (another, ringing) = arrives(&s, s.anna).await;
        assert_eq!(ringing, json!([]), "{way}, and one more device");
        another.close().await;
        phone.emit("group-call-leave", json!({"channelId": group})).await;
        ben.emit("group-call-leave", json!({"channelId": group})).await;
        for device in [&mut phone, &mut ben] { device.drain().await; }
        phone.close().await;
    }
}

// ── A group call that is locked from device to device ───────────────────────

/// Who comes into the call of a group says something about the device, and hears the same of every
/// other device in it.
#[tokio::test]
async fn the_devices_in_a_group_call_hear_what_each_says_about_itself() {
    let s = apart().await;
    let group = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider]).await;
    let (mut ben, mut anna, mut phone) = (s.socket(s.ben).await, s.socket(s.anna).await, s.socket(s.anna).await);
    let word = |card: &str| json!({"channelId": group, "requestId": "r", "lock": card});

    ben.emit("call-initiate", word("Ben's card")).await;
    assert_eq!(ben.first(&["group-call-started"]).await.1["with"], json!([]));
    anna.emit("call-answer", word("{ \"Anna\":\"\u{e4}\" }")).await;
    let with = anna.first(&["group-call-admitted"]).await.1["with"].clone();
    let at = with[0][1].clone();
    assert_eq!(with, json!([[user(s.ben), at, "Ben's card"]]));
    let joined = ben.first(&["group-call-participant-joined"]).await.1;
    assert_eq!((&joined["userId"], &joined["lock"]), (&json!(user(s.anna)), &json!("{ \"Anna\":\"\u{e4}\" }")));

    // Another device of hers comes with the button, as into a call that runs already.
    phone.drain().await;
    phone.emit("call-initiate", word("her phone")).await;
    let mut with = phone.first(&["group-call-started"]).await.1["with"].as_array().unwrap().clone();
    with.sort_by_key(Value::to_string);
    let mut all = [json!([user(s.ben), at, "Ben's card"]), json!([user(s.anna), joined["socketId"], "{ \"Anna\":\"\u{e4}\" }"])];
    all.sort_by_key(Value::to_string);
    assert_eq!(with, all);
    let again = ben.first(&["group-call-participant-joined"]).await.1;
    assert_eq!(again["lock"], "her phone");
    assert_ne!(again["socketId"], joined["socketId"]);
    // Her other device hears it as well, and not as somebody new. The phone does not hear of itself.
    let other = json!({"channelId": group, "userId": user(s.anna), "socketId": again["socketId"], "lock": "her phone"});
    assert_eq!(anna.first(&["group-call-device-joined"]).await.1, other);
    assert!(anna.heard("group-call-participant-joined").await.is_empty());
    for device in [&mut ben, &mut phone] { assert!(device.heard("group-call-device-joined").await.is_empty()); }
}

/// Everybody in the call can lock it: an app that cannot would hear nothing there. It stays outside
/// and is told what helps, and it rings on. Where one of those inside cannot either, everybody gets in,
/// and so does one who only lost the line.
#[tokio::test]
async fn an_app_that_cannot_lock_a_group_call_stays_out_of_a_locked_one() {
    let s = apart().await;
    let group = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider]).await;
    let (mut ben, mut anna, mut third) = (s.socket(s.ben).await, s.socket(s.anna).await, s.socket(s.outsider).await);
    let word = |card: Value| json!({"channelId": group, "requestId": "r", "lock": card});
    let answers = ["group-call-admitted", "group-call-started", "call-error"];
    // Nothing at all, "not on this device", something else, and more than a card can be.
    for cannot in [Value::Null, json!(false), json!({"a": 1}), json!("x".repeat(4_097))] {
        ben.emit("call-initiate", word(json!("a card"))).await;
        let ring = anna.first(&["call-incoming"]).await.1;
        for way in ["call-answer", "call-initiate"] {
            let (event, said) = anna.ask(way, word(cannot.clone()), &answers).await;
            assert_eq!((event.as_str(), &said["code"]), ("call-error", &json!("call_is_locked")), "{way}: {said}");
            assert_eq!((&said["channelId"], &said["requestId"]), (&json!(group), &json!("r")));
        }
        assert!(ben.heard("group-call-participant-joined").await.is_empty());
        assert_eq!(arrives(&s, s.anna).await.1, json!([ring]));
        assert_eq!(anna.ask("call-answer", word(json!("a card")), &answers).await.0, "group-call-admitted");
        for device in [&ben, &anna] { device.emit("group-call-leave", json!({"channelId": group})).await; }
        for device in [&mut ben, &mut anna, &mut third] { device.drain().await; }

        ben.emit("call-initiate", word(cannot.clone())).await;
        anna.first(&["call-incoming"]).await;
        let let_in = anna.ask("call-answer", word(json!("a card")), &answers).await.1;
        assert_eq!((&let_in["with"][0][2], &let_in["open"]), (&if cannot == json!(false) { json!(false) } else { Value::Null }, &json!(false)));
        ben.emit("group-call-leave", json!({"channelId": group})).await;
        anna.first(&["group-call-participant-left"]).await;
        // It stays open for a while, and whoever comes meanwhile hears that.
        let let_in = third.ask("call-answer", word(json!("a card")), &answers).await.1;
        assert_eq!((&let_in["with"][0][2], &let_in["open"]), (&json!("a card"), &json!(true)));
        assert_eq!(ben.ask("call-initiate", word(cannot.clone()), &answers).await.0, "group-call-started");
        for device in [&ben, &third, &anna] { device.emit("group-call-leave", json!({"channelId": group})).await; }
        for device in [&mut ben, &mut anna, &mut third] { device.drain().await; }
    }
}

/// What is said about keys goes from a device in the call to the one it names, if that is in the same call,
/// with the true sender.
#[tokio::test]
async fn words_about_keys_go_from_one_device_in_a_group_call_to_another() {
    let s = apart().await;
    let trip = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna]).await;
    let other = room(&s, "Another", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider]).await;
    let (mut ben, mut anna, mut phone, mut third) = (s.socket(s.ben).await, s.socket(s.anna).await, s.socket(s.anna).await, s.socket(s.outsider).await);
    let word = |group: &str| json!({"channelId": group, "requestId": "r", "lock": "a card"});
    ben.emit("call-initiate", word(&trip)).await;
    let with = anna.ask("call-answer", word(&trip), &["group-call-admitted"]).await.1["with"].clone();
    let computer = ben.first(&["group-call-participant-joined"]).await.1["socketId"].clone();
    // Anna's phone and somebody else are in another call.
    phone.ask("call-initiate", word(&other), &["group-call-started"]).await;
    let elsewhere = third.ask("call-answer", word(&other), &["group-call-admitted"]).await.1["with"][0][1].clone();
    let outside = phone.first(&["group-call-participant-joined"]).await.1["socketId"].clone();
    for device in [&mut ben, &mut anna, &mut phone, &mut third] { device.drain().await; }

    let call = format!("channel:{trip}");
    let keys = |to: &[(&Value, Value)]| json!({"sessionId": call, "userId": "1", "senderSocket": "made up",
        "to": to.iter().map(|(device, words)| (device.as_str().unwrap().to_owned(), words.clone())).collect::<serde_json::Map<_, _>>()});
    let (bens, nobody) = (with[0][1].clone(), json!("nobody"));
    ben.emit("call-keys", keys(&[(&elsewhere, json!(1)), (&outside, json!(2)), (&nobody, json!(3)), (&computer, json!({"keys": [1, "\u{e4}"]}))])).await;
    let said = json!({"sessionId": call, "userId": s.ben.to_string(), "senderSocket": bens, "words": {"keys": [1, "\u{e4}"]}});
    assert_eq!(anna.first(&["call-keys"]).await.1, said);
    for device in [&mut ben, &mut anna, &mut phone, &mut third] { assert!(device.heard("call-keys").await.is_empty()); }

    // Not from somebody who is not in this call, nor for another one, nor more than a call needs.
    for device in [&phone, &third] { device.emit("call-keys", keys(&[(&bens, json!(4))])).await; }
    anna.emit("call-keys", keys(&[(&bens, json!("x".repeat(8_192)))])).await;
    let many: Vec<Value> = (0..128).map(|at| json!(format!("{at}"))).collect();
    let too_many: Vec<_> = many.iter().chain([&bens]).map(|device| (device, json!(5))).collect();
    anna.emit("call-keys", keys(&too_many)).await;
    for session in [json!(null), json!(trip), json!("dm:user-1:user-2"), json!(format!("channel:{other}"))] {
        anna.emit("call-keys", json!({"sessionId": session, "to": {(bens.as_str().unwrap()): 6}})).await;
    }
    anna.emit("call-keys", json!({"sessionId": call, "to": [[bens, 7]]})).await;
    for device in [&mut anna, &mut phone, &mut third] { device.drain().await; }
    anna.emit("call-keys", keys(&too_many[1..])).await;
    assert_eq!(ben.first(&["call-keys"]).await.1["words"], 5);
    assert!(ben.heard("call-keys").await.is_empty());

    // Nor once one of the two has left.
    anna.emit("group-call-leave", json!({"channelId": trip})).await;
    ben.first(&["group-call-participant-left"]).await;
    anna.emit("call-keys", keys(&[(&bens, json!(8))])).await;
    ben.emit("call-keys", keys(&[(&computer, json!(9))])).await;
    for device in [&mut ben, &mut anna] { assert!(device.heard("call-keys").await.is_empty()); }
}

/// One of somebody's devices goes, another one stays: nobody left the call, but the others hear which
/// device needs no keys any more.
#[tokio::test]
async fn the_others_hear_which_device_left_a_group_call() {
    let s = apart().await;
    let group = room(&s, "Trip", ChannelKind::GroupDm, &[s.ben, s.anna, s.outsider]).await;
    let (mut ben, mut computer) = (s.socket(s.ben).await, s.socket(s.anna).await);
    let word = json!({"channelId": group, "requestId": "r", "lock": "a card"});
    ben.emit("call-initiate", word.clone()).await;
    computer.ask("call-answer", word.clone(), &["group-call-admitted"]).await;
    let first = ben.first(&["group-call-participant-joined"]).await.1["socketId"].clone();
    for way in ["leaves", "drops"] {
        let mut phone = s.socket(s.anna).await;
        phone.ask("call-answer", word.clone(), &["group-call-admitted"]).await;
        let second = ben.first(&["group-call-participant-joined"]).await.1["socketId"].clone();
        if way == "leaves" { phone.emit("group-call-leave", json!({"channelId": group})).await; } else { phone.close().await; }
        for device in [&mut ben, &mut computer] {
            let left = json!({"channelId": group, "userId": user(s.anna), "socketId": second, "dropped": way == "drops"});
            assert_eq!(device.first(&["group-call-device-left"]).await.1, left, "{way}");
            assert!(device.heard("group-call-participant-left").await.is_empty(), "{way}");
        }
    }
    computer.emit("group-call-leave", json!({"channelId": group})).await;
    let left = ben.first(&["group-call-participant-left"]).await.1;
    assert_eq!((&left["socketId"], &left["dropped"]), (&first, &Value::Null));
    assert!(ben.heard("group-call-device-left").await.is_empty());
    let mut tablet = s.socket(s.anna).await;
    tablet.ask("call-answer", word.clone(), &["group-call-admitted"]).await;
    tablet.close().await;
    assert_eq!(ben.first(&["group-call-participant-left"]).await.1["dropped"], true);
    ben.emit("group-call-leave", json!({"channelId": group})).await;
    for device in [&mut ben, &mut computer] { device.drain().await; }

    // Ben rings from two devices, and one of them gives up: the other one rings on.
    let mut phone = s.socket(s.ben).await;
    ben.ask("call-initiate", word.clone(), &["group-call-started"]).await;
    let second = phone.ask("call-initiate", word.clone(), &["group-call-started"]).await.1["with"][0][1].clone();
    ben.emit("call-cancel", json!({"channelId": group})).await;
    assert_eq!(phone.first(&["group-call-device-left"]).await.1["socketId"], second);
    assert!(computer.heard("call-cancelled").await.is_empty());
}

// ── A voice room that is locked from device to device ───────────────────────

/// Whoever sees a voice room reads who in it can lock it. The cards themselves are for those in the room,
/// when they ask. And who comes in with an older app reads that the room is open because of it.
#[tokio::test]
async fn the_devices_in_a_voice_room_know_who_can_lock_it_and_ask_for_their_cards() {
    let s = apart().await;
    let voice = room(&s, "voice", ChannelKind::Voice, &[s.owner, s.ben, s.anna, s.outsider]).await;
    let (mut ben, mut anna, mut phone, mut third) = (s.socket(s.ben).await, s.socket(s.anna).await, s.socket(s.anna).await, s.socket(s.outsider).await);
    let enter = |card: Value| json!({"channelId": voice, "requestId": "r", "lock": card});
    let leave = json!({"channelId": voice});
    let answers = ["voice-channel-admitted", "voice-channel-error"];

    // Alone in a room an older app opens nothing for anybody.
    assert_eq!(third.ask("voice-channel-join", enter(Value::Null), &answers).await.1["with"], json!([]));
    third.emit("voice-channel-leave", leave.clone()).await;
    assert!(third.heard("join-error").await.is_empty());
    ben.first(&["voice-channel-user-left"]).await;

    assert_eq!(ben.ask("voice-channel-join", enter(json!("Ben's card")), &answers).await.1["with"], json!([]));
    let bens = ben.first(&["voice-channel-state"]).await.1["members"][0]["socketId"].clone();
    // One who only listens is a device in the room as well.
    let with = anna.ask("voice-channel-subscribe", enter(json!("her card")), &answers).await.1["with"].clone();
    assert_eq!(with, json!([[user(s.ben), bens, true]]));
    let state = ben.first(&["voice-channel-state"]).await.1;
    let can: Vec<_> = state["members"].as_array().unwrap().iter().map(|one| (&one["userId"], &one["lock"])).collect();
    assert_eq!(can, [(&json!(user(s.ben)), &json!(true)), (&json!(user(s.anna)), &json!(true))]);
    assert!(!state.to_string().contains("card"), "the list of people is not the place for cards: {state}");
    let hers = state["members"][1]["socketId"].clone();

    let cards = |of: Value| json!({"channelId": voice, "of": of});
    let got = ben.ask("voice-channel-cards", cards(json!([hers, "nobody", bens, 7])), &["voice-channel-cards"]).await.1;
    assert_eq!(got, json!({"channelId": voice, "cards": {(hers.as_str().unwrap()): "her card", (bens.as_str().unwrap()): "Ben's card"}}));
    assert_eq!(anna.ask("voice-channel-cards", cards(json!([bens])), &["voice-channel-cards"]).await.1["cards"], json!({(bens.as_str().unwrap()): "Ben's card"}));
    // Her phone is not in the room, and nobody needs so many at once.
    phone.emit("voice-channel-cards", cards(json!([bens]))).await;
    ben.emit("voice-channel-cards", cards(json!(vec![hers.clone(); 33]))).await;
    for device in [&mut ben, &mut anna, &mut phone] { assert!(device.heard("voice-channel-cards").await.is_empty()); }

    // What they say to each other about keys goes through, also to one who only listens, and from them.
    let call = format!("channel:{voice}");
    ben.emit("call-keys", json!({"sessionId": call, "to": {(hers.as_str().unwrap()): "his"}})).await;
    assert_eq!(anna.first(&["call-keys"]).await.1, json!({"sessionId": call, "userId": s.ben.to_string(), "senderSocket": bens, "words": "his"}));
    anna.emit("call-keys", json!({"sessionId": call, "to": {(bens.as_str().unwrap()): "hers"}})).await;
    assert_eq!(ben.first(&["call-keys"]).await.1["words"], "hers");
    // Who has never heard from him gets his card with it, from the server.
    ben.emit("call-keys", json!({"sessionId": call, "card": 1, "to": {(hers.as_str().unwrap()): "his"}})).await;
    assert_eq!(anna.first(&["call-keys"]).await.1, json!({"sessionId": call, "userId": s.ben.to_string(), "senderSocket": bens, "words": "his", "lock": "Ben's card"}));
    // He speaks there, and his app asks once more to listen as well: his newest card counts.
    assert_eq!(ben.ask("voice-channel-subscribe", enter(json!("Ben's next card")), &answers).await.1["listeningOnly"], false);
    assert_eq!(anna.ask("voice-channel-cards", cards(json!([bens])), &["voice-channel-cards"]).await.1["cards"], json!({(bens.as_str().unwrap()): "Ben's next card"}));
    for device in [&mut ben, &mut anna] { device.drain().await; }
    phone.emit("call-keys", json!({"sessionId": call, "to": {(bens.as_str().unwrap()): "not from outside"}})).await;
    assert!(ben.heard("call-keys").await.is_empty());

    for (way, back) in [("voice-channel-join", "voice-channel-leave"), ("voice-channel-subscribe", "voice-channel-unsubscribe")] {
        for (cannot, reads) in [(Value::Null, Value::Null), (json!({"a": 1}), Value::Null), (json!(true), Value::Null), (json!(false), json!(false))] {
            let with = third.ask(way, enter(cannot.clone()), &answers).await.1["with"].clone();
            assert_eq!(with, json!([[user(s.ben), bens, true], [user(s.anna), hers, true]]));
            let told = third.heard("join-error").await;
            // An app that knows of locks says it in its own words.
            assert_eq!(told.len(), usize::from(reads.is_null()), "{way} {cannot}: {told:?}");
            if let Some(told) = told.first() {
                assert!(told["error"].as_str().unwrap().contains("Reload or update") && told["channelId"].is_null(), "{told}");
            }
            let state = if way == "voice-channel-join" { ben.first(&["voice-channel-joined"]).await.1["user"].clone() }
                else { ben.first(&["voice-channel-state"]).await.1["members"][2].clone() };
            assert_eq!((&state["userId"], &state["lock"]), (&json!(user(s.outsider)), &reads), "{way} {cannot}");
            // The room is open for somebody else already.
            let with = phone.ask("voice-channel-join", enter(Value::Null), &answers).await.1["with"].clone();
            assert_eq!(with[2][2], reads);
            assert!(phone.heard("join-error").await.is_empty());
            phone.emit("voice-channel-leave", leave.clone()).await;
            ben.first(&["voice-channel-user-left"]).await;
            third.emit(back, leave.clone()).await;
            ben.first(&[if way == "voice-channel-join" { "voice-channel-user-left" } else { "voice-channel-state" }]).await;
            for device in [&mut phone, &mut third, &mut ben, &mut anna] { device.drain().await; }
        }
    }

    anna.emit("voice-channel-unsubscribe", leave.clone()).await;
    ben.first(&["voice-channel-state"]).await;
    assert_eq!(ben.ask("voice-channel-cards", cards(json!([hers])), &["voice-channel-cards"]).await.1["cards"], json!({}));
}

/// A card is signed for one room. Somebody who is moved to another one can lock that as well, and everybody
/// there reads so at once. The card itself comes when their app joins.
#[tokio::test]
async fn somebody_who_is_moved_to_another_voice_room_brings_no_card_of_the_first() {
    let s = apart().await;
    let here = room(&s, "here", ChannelKind::Voice, &[s.owner, s.anna]).await;
    let there = room(&s, "there", ChannelKind::Voice, &[s.owner, s.anna]).await;
    let (mut owner, mut anna) = (s.socket(s.owner).await, s.socket(s.anna).await);
    let enter = |room: &str, card: Value| json!({"channelId": room, "requestId": "r", "lock": card});
    let answers = ["voice-channel-admitted", "voice-channel-error"];
    owner.ask("voice-channel-join", enter(&there, json!("the owner's card")), &answers).await;
    for (card, reads) in [(json!("for here"), json!(true)), (json!(false), json!(false)), (Value::Null, Value::Null)] {
        anna.ask("voice-channel-join", enter(&here, card.clone()), &answers).await;
        owner.drain().await;
        owner.emit("move-user-to-voice-channel", json!({"targetUserId": user(s.anna), "toChannelId": there})).await;
        assert_eq!(anna.first(&["voice-self-moved"]).await.1["toChannelId"], json!(there));
        let at = loop {
            let state = owner.first(&["voice-channel-state"]).await.1;
            if state["channelId"] != json!(there) { continue; }
            let Some(moved) = state["members"].as_array().unwrap().iter().find(|one| one["userId"] == json!(user(s.anna))) else { continue; };
            assert_eq!(moved["lock"], reads, "{card}");
            break moved["socketId"].clone();
        };
        let ask = json!({"channelId": there, "of": [at]});
        assert_eq!(owner.ask("voice-channel-cards", ask.clone(), &["voice-channel-cards"]).await.1["cards"], json!({}), "{card}");
        owner.drain().await;
        let at_hers = json!({"sessionId": format!("channel:{there}"), "card": 1, "to": {(at.as_str().unwrap()): 1}});
        anna.emit("call-keys", at_hers).await; // to herself, which says that no card of the first room goes along
        assert!(anna.first(&["call-keys"]).await.1.get("lock").is_none());
        anna.ask("voice-channel-join", enter(&there, json!("for there")), &answers).await;
        assert_eq!(owner.ask("voice-channel-cards", ask, &["voice-channel-cards"]).await.1["cards"], json!({(at.as_str().unwrap()): "for there"}));
        anna.emit("voice-channel-leave", json!({"channelId": there})).await;
        owner.first(&["voice-channel-user-left"]).await;
    }
}

/// Who is taken out of a voice room shares no screen there any more: the others' apps are told,
/// as after a mute.
#[tokio::test]
async fn whoever_is_thrown_out_of_a_voice_room_stops_sharing_there() {
    let s = apart().await;
    let voice = room(&s, "voice", ChannelKind::Voice, &[s.owner, s.anna, s.ben, s.admin]).await;
    let (mut owner, mut anna) = (s.socket(s.owner).await, s.socket(s.anna).await);
    let enter = json!({"channelId": voice, "requestId": "r"});
    let answers = ["voice-channel-admitted", "voice-channel-error"];
    assert_eq!(owner.ask("voice-channel-join", enter.clone(), &answers).await.0, "voice-channel-admitted");
    for way in ["kick", "ban", "role"] {
        let (event, answer) = anna.ask("voice-channel-join", enter.clone(), &answers).await;
        assert_eq!(event, "voice-channel-admitted", "{way}: {answer}");
        owner.drain().await;
        match way {
            "kick" => owner.emit("voice-channel-kick", json!({"channelId": voice, "targetUserId": user(s.anna)})).await,
            "ban" => wabi_server::socketio::evict_channel_user(&s.state.socket_io().unwrap(), &s.state, &voice, s.anna as i64).await,
            _ => {
                let (status, answer) = s.call("PUT", &format!("/server-center/channel-gates/{voice}"), s.owner, json!({"minRole": "admin"})).await;
                assert_eq!(status, StatusCode::OK, "{answer}");
            }
        }
        owner.first(&["voice-channel-user-left"]).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let stopped = owner.heard("screen-share-stopped").await;
        assert_eq!(stopped.len(), 1, "{way}: {stopped:?}");
        assert_eq!((&stopped[0]["senderId"], &stopped[0]["channelId"]), (&json!(user(s.anna)), &json!(voice)), "{way}");
    }
}
