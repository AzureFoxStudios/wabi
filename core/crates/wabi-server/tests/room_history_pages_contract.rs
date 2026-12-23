//! Reading back in a community room, page by page, over the same event the
//! private chats use (`load-history`), and what each account may see of it.
use serde_json::{json, Value};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

fn ids(answer: &Value) -> Vec<String> {
    answer["messages"].as_array().unwrap_or_else(|| panic!("no messages: {answer}")).iter()
        .map(|row| row["id"].as_str().unwrap().to_owned()).collect()
}

async fn room(s: &Server, name: &str, kind: ChannelKind) -> String {
    let id = s.state.wdb.create_channel(name, kind, s.owner, false).await.unwrap();
    for person in [s.anna, s.ben, s.guest] {
        s.state.wdb.add_channel_member(&id, person, MemberRole::Member).await.unwrap();
    }
    id
}

async fn say_many(s: &Server, room: &str, count: usize) -> Vec<String> {
    let mut said = Vec::new();
    for n in 0..count {
        said.push(s.say(room, s.anna, &format!("line {n}")).await);
    }
    said
}

async fn page(who: &mut Socket, room: &str, more: Value) -> (String, Value) {
    let mut request = json!({"channelId": room, "limit": 30, "requestId": "r"});
    for (key, value) in more.as_object().unwrap() {
        request[key] = value.clone();
    }
    let (event, answer) = who.ask("load-history", request, &["history-loaded", "history-error"]).await;
    assert_eq!(answer["requestId"], "r", "an answer names its request: {event} {answer}");
    (event, answer)
}

#[tokio::test]
async fn a_community_room_pages_back_to_its_first_message_and_forward_again() {
    let s = Server::start().await;
    for kind in [ChannelKind::Text, ChannelKind::Announcement] {
        let room = room(&s, "long", kind).await;
        let said = say_many(&s, &room, 125).await;
        let mut ben = s.socket(s.ben).await;
        ben.emit("join-channel", json!(room)).await;
        let snapshot = ben.first(&["channel-messages"]).await.1;
        assert_eq!((ids(&snapshot), &snapshot["hasMore"]), (said[75..].to_vec(), &json!(true)));

        // Back to the beginning: every message once, in order.
        let mut read = ids(&snapshot);
        loop {
            let (event, answer) = page(&mut ben, &room, json!({"beforeMessageId": read[0]})).await;
            assert_eq!(event, "history-loaded", "{answer}");
            let mut older = ids(&answer);
            older.extend(read);
            read = older;
            if answer["hasMore"] != true { break; }
        }
        assert_eq!(read, said);

        let (_, newer) = page(&mut ben, &room, json!({"afterMessageId": said[10]})).await;
        assert_eq!((ids(&newer), &newer["hasMore"]), (said[11..41].to_vec(), &json!(true)));
        let (_, end) = page(&mut ben, &room, json!({"afterMessageId": said[124]})).await;
        assert_eq!((ids(&end), &end["hasMore"]), (vec![], &json!(false)));
    }
}

#[tokio::test]
async fn the_snapshot_says_when_it_holds_the_whole_room() {
    let s = Server::start().await;
    let room = room(&s, "short", ChannelKind::Text).await;
    let said = say_many(&s, &room, 50).await;
    let mut ben = s.socket(s.ben).await;
    ben.emit("join-channel", json!(room)).await;
    let snapshot = ben.first(&["channel-messages"]).await.1;
    assert_eq!((ids(&snapshot), &snapshot["hasMore"]), (said, &json!(false)));
}

#[tokio::test]
async fn a_jump_brings_the_message_and_what_stands_around_it_or_says_it_is_gone() {
    let s = Server::start().await;
    let room_id = room(&s, "long", ChannelKind::Text).await;
    let said = say_many(&s, &room_id, 60).await;
    let other = room(&s, "other", ChannelKind::Text).await;
    let elsewhere = s.say(&other, s.anna, "elsewhere").await;
    let mut ben = s.socket(s.ben).await;
    let around = |id: &str| json!({"aroundMessageId": id, "limit": 11});

    let (_, middle) = page(&mut ben, &room_id, around(&said[30])).await;
    assert_eq!(ids(&middle), said[25..36].to_vec());
    assert_eq!((&middle["hasMore"], &middle["hasNewer"]), (&json!(true), &json!(true)));
    let (_, first) = page(&mut ben, &room_id, around(&said[0])).await;
    assert_eq!((ids(&first), &first["hasMore"], &first["hasNewer"]), (said[..6].to_vec(), &json!(false), &json!(true)));
    let (_, last) = page(&mut ben, &room_id, around(&said[59])).await;
    assert_eq!((ids(&last), &last["hasMore"], &last["hasNewer"]), (said[54..].to_vec(), &json!(true), &json!(false)));

    // Gone, never there, and of another room: one answer.
    s.state.wdb.delete_message(&said[30], s.anna).await.unwrap();
    let (event, gone) = page(&mut ben, &room_id, around(&said[30])).await;
    assert_eq!((event.as_str(), &gone["code"]), ("history-error", &json!("gone")), "{gone}");
    for id in ["never", elsewhere.as_str()] {
        assert_eq!(page(&mut ben, &room_id, around(id)).await.1, gone);
    }
    // A removed message still marks a place to read on from.
    assert_eq!(ids(&page(&mut ben, &room_id, json!({"beforeMessageId": said[30], "limit": 2})).await.1), said[28..30].to_vec());
    let (event, _) = page(&mut ben, &room_id, json!({"beforeMessageId": said[3], "aroundMessageId": said[4]})).await;
    assert_eq!(event, "history-error");
}

#[tokio::test]
async fn reactions_pins_and_edits_come_with_every_page() {
    let s = Server::start().await;
    let room = room(&s, "long", ChannelKind::Text).await;
    let said = say_many(&s, &room, 60).await;
    let mut anna = s.socket(s.anna).await;
    let mut owner = s.socket(s.owner).await;
    anna.emit("join-channel", json!(room)).await;
    anna.first(&["channel-messages"]).await;
    owner.emit("join-channel", json!(room)).await;
    owner.first(&["channel-messages"]).await;
    let old = &said[2];
    anna.ask("add-emoji-reaction", json!({"channelId": room, "messageId": old, "emojiId": "👍"}), &["emoji-reaction-added"]).await;
    anna.ask("edit-message", json!({"channelId": room, "messageId": old, "newText": "put right"}), &["message-edited", "edit-error"]).await;
    let (event, answer) = owner.ask("toggle-pin-message", json!({"channelId": room, "messageId": old}), &["message-pinned", "pin-error"]).await;
    assert_eq!(event, "message-pinned", "{answer}");

    let mut ben = s.socket(s.ben).await;
    let (_, answer) = page(&mut ben, &room, json!({"beforeMessageId": said[5]})).await;
    let row = answer["messages"].as_array().unwrap().iter().find(|row| row["id"] == old.as_str()).unwrap();
    assert_eq!((&row["text"], &row["isPinned"], &row["isEdited"]), (&json!("put right"), &json!(true), &json!(true)));
    assert_eq!(row["reactions"].as_object().unwrap().values().next().unwrap(), &json!([format!("user-{}", s.anna)]));
}

#[tokio::test]
async fn the_pinned_messages_of_a_room_are_found_however_old_they_are() {
    let s = Server::start().await;
    let room_id = room(&s, "long", ChannelKind::Text).await;
    let said = say_many(&s, &room_id, 70).await;
    let mut owner = s.socket(s.owner).await;
    owner.emit("join-channel", json!(room_id)).await;
    owner.first(&["channel-messages"]).await;
    let mut ben = s.socket(s.ben).await;
    let mut pins = Vec::new();
    // Once before the list was ever asked for, and again after.
    for id in [&said[1], &said[60], &said[3]] {
        let (event, _) = owner.ask("toggle-pin-message", json!({"channelId": room_id, "messageId": id}), &["message-pinned", "pin-error"]).await;
        assert_eq!(event, "message-pinned");
        let (event, answer) = ben.ask("load-pins", json!({"channelId": room_id}), &["pins-loaded", "pins-error"]).await;
        assert_eq!(event, "pins-loaded", "{answer}");
        pins = ids(&answer);
    }
    assert_eq!(pins, [said[1].clone(), said[3].clone(), said[60].clone()]);
    owner.ask("toggle-pin-message", json!({"channelId": room_id, "messageId": said[60]}), &["message-pinned", "pin-error"]).await;
    s.state.wdb.delete_message(&said[3], s.anna).await.unwrap();
    let (_, answer) = ben.ask("load-pins", json!({"channelId": room_id}), &["pins-loaded", "pins-error"]).await;
    assert_eq!(ids(&answer), [said[1].clone()]);
    // A live room shows nothing stored, so no stored pin either.
    s.state.channel_auto_delete_label.write().await.insert(room_id.clone(), "live".into());
    let (_, live) = ben.ask("load-pins", json!({"channelId": room_id}), &["pins-loaded", "pins-error"]).await;
    assert!(ids(&live).is_empty(), "{live}");
    s.state.channel_auto_delete_label.write().await.remove(&room_id);

    let mut outsider = s.socket(s.outsider).await;
    s.state.get_blacklist().await.unwrap().restrict_channel(&room_id, s.outsider as i64, "test", None).await.unwrap();
    assert_eq!(outsider.ask("load-pins", json!({"channelId": room_id}), &["pins-loaded", "pins-error"]).await.0, "pins-error");
    // What a person deleted of a DM is not among its pins either.
    let dm = s.dm(s.anna, s.ben).await;
    let hidden = s.say(&dm, s.anna, "before").await;
    s.state.wdb.toggle_message_pin(&hidden, s.anna).await.unwrap();
    assert_eq!(ids(&ben.ask("load-pins", json!({"channelId": dm}), &["pins-loaded", "pins-error"]).await.1), [hidden]);
    ben.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    ben.ask("create-dm", json!({"targetUserId": format!("user-{}", s.anna)}), &["dm-created", "dm-error"]).await;
    assert!(ids(&ben.ask("load-pins", json!({"channelId": dm}), &["pins-loaded", "pins-error"]).await.1).is_empty());
}

/// Every way to ask for a page.
fn every_cursor(said: &[String]) -> Vec<Value> {
    vec![json!({}), json!({"beforeMessageId": said[40]}), json!({"afterMessageId": said[3]}), json!({"aroundMessageId": said[20]})]
}

#[tokio::test]
async fn a_closed_room_is_closed_on_every_page() {
    let s = Server::start().await;
    let room_id = room(&s, "staff", ChannelKind::Text).await;
    let said = say_many(&s, &room_id, 60).await;
    let mut ben = s.socket(s.ben).await;
    let mut guest = s.socket(s.guest).await;
    for ask in every_cursor(&said) {
        assert_eq!(page(&mut ben, &room_id, ask.clone()).await.0, "history-loaded");
        assert_eq!(page(&mut guest, &room_id, ask).await.0, "history-loaded", "a room open to guests");
    }
    // A timeout stops writing, not reading, as before.
    s.restrict(&room_id, s.ben).await;
    for ask in every_cursor(&said) {
        assert_eq!(page(&mut ben, &room_id, ask).await.0, "history-loaded");
    }
    ben.emit("message", json!({"channelId": room_id, "text": "hi", "type": "text", "clientMessageId": "c1"})).await;
    assert_eq!(ben.first(&["message-accepted", "message-error"]).await.0, "message-error");

    // A room for staff only is not there for them; with the gate gone, a ban closes it.
    let gate = format!("/server-center/channel-gates/{room_id}");
    let closed = |ben: Value, guest: Value| assert_eq!((ben, guest), (json!("history-error"), json!("history-error")));
    let (status, body) = s.call("PUT", &gate, s.owner, json!({"minRole": "admin"})).await;
    assert!(status.is_success(), "{body}");
    for ask in every_cursor(&said) {
        let (one, other) = (page(&mut ben, &room_id, ask.clone()).await, page(&mut guest, &room_id, ask).await);
        assert!(one.1.get("messages").is_none() && other.1.get("messages").is_none());
        closed(json!(one.0), json!(other.0));
    }
    let (status, body) = s.call("PUT", &gate, s.owner, json!({"minRole": null})).await;
    assert!(status.is_success(), "{body}");
    assert_eq!(page(&mut guest, &room_id, json!({})).await.0, "history-loaded");
    for who in [s.ben, s.guest] {
        s.state.get_blacklist().await.unwrap().restrict_channel(&room_id, who as i64, "test", None).await.unwrap();
    }
    for ask in every_cursor(&said) {
        closed(json!(page(&mut ben, &room_id, ask.clone()).await.0), json!(page(&mut guest, &room_id, ask).await.0));
    }
}

#[tokio::test]
async fn what_was_in_a_dm_before_it_was_deleted_stays_away_on_every_page() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let before = say_many(&s, &dm, 40).await;
    let mut anna = s.socket(s.anna).await;
    anna.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    anna.ask("create-dm", json!({"targetUserId": format!("user-{}", s.ben)}), &["dm-created", "dm-error"]).await;
    let after = say_many(&s, &dm, 5).await;
    for ask in [json!({}), json!({"beforeMessageId": after[4]}), json!({"afterMessageId": before[0]}), json!({"aroundMessageId": after[1]})] {
        let (event, answer) = page(&mut anna, &dm, ask).await;
        assert_eq!(event, "history-loaded");
        assert!(ids(&answer).iter().all(|id| after.contains(id)), "{answer}");
        assert_eq!(answer["hasMore"], false, "{answer}");
    }
    let (event, answer) = page(&mut anna, &dm, json!({"aroundMessageId": before[39]})).await;
    assert_eq!((event.as_str(), &answer["code"]), ("history-error", &json!("gone")));
    let mut ben = s.socket(s.ben).await;
    assert_eq!(ids(&page(&mut ben, &dm, json!({"beforeMessageId": before[5]})).await.1), before[..5].to_vec());
}

/// Everything a person can ask of a room's history, as one text.
async fn everything(who: &mut Socket, room: &str, cursors: Vec<Value>) -> Vec<(String, Value)> {
    let mut answers = Vec::new();
    for ask in cursors {
        answers.push(page(who, room, ask).await);
    }
    answers.push(who.ask("load-pins", json!({"channelId": room}), &["pins-loaded", "pins-error"]).await);
    who.emit("join-channel", json!(room)).await;
    answers.push(who.first(&["channel-messages", "join-error"]).await);
    answers
}

#[tokio::test]
async fn nothing_from_before_a_dm_was_deleted_comes_back_by_any_cursor_pin_or_quote() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let before = say_many(&s, &dm, 45).await;
    s.state.wdb.toggle_message_pin(&before[7], s.anna).await.unwrap();
    let mut anna = s.socket(s.anna).await;
    let mut ben = s.socket(s.ben).await;
    // Anna has read it all before; that gives her no way back either.
    assert!(everything(&mut anna, &dm, every_cursor(&before)).await.iter().all(|(event, _)| !event.ends_with("error")));
    anna.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    // Closed while it is deleted, and holding only what came after once it is open again.
    let open = json!({"targetUserId": format!("user-{}", s.ben)});
    anna.ask("create-dm", open, &["dm-created", "dm-error"]).await;
    let quote = s.say(&dm, s.ben, "fresh").await;
    let answered = json!({"channelId": dm, "text": "about an old one", "type": "text", "clientMessageId": "q1", "replyTo": before[2]});
    ben.emit("join-channel", json!(dm)).await;
    ben.first(&["channel-messages"]).await;
    s.call("POST", &format!("/e2ee/channels/{dm}/allow-server-readable"), s.ben, json!({})).await;
    assert_eq!(ben.ask("message", answered, &["message-accepted", "message-error"]).await.0, "message-accepted");
    let mut cursors = vec![json!({}), json!({"limit": 2}), json!({"beforeMessageId": quote}), json!({"aroundMessageId": quote})];
    for hidden in [&before[0], &before[7], &before[44]] {
        for key in ["beforeMessageId", "afterMessageId", "aroundMessageId"] {
            cursors.push(json!({ key: hidden }));
        }
    }
    for (event, answer) in everything(&mut anna, &dm, cursors.clone()).await {
        let text = answer.to_string();
        assert!(!text.contains("line "), "{event}: {text}");
        assert!(before.iter().all(|id| !text.contains(id.as_str())), "{event} names a hidden message: {text}");
        // Not even that there was something, when what is left fills the page exactly.
        assert_ne!(answer["hasMore"], true, "{event} says there is more: {text}");
    }
    // The other person keeps all of it.
    let kept = everything(&mut ben, &dm, vec![json!({"beforeMessageId": quote, "limit": 100})]).await;
    assert_eq!(ids(&kept[0].1), before);
    assert_eq!(ids(&kept[1].1), [before[7].clone()]);
}

#[tokio::test]
async fn who_left_or_was_taken_out_of_a_group_reads_no_page_no_jump_and_no_pin() {
    let s = Server::start().await;
    let group = "group-pages";
    s.state.wdb.create_group(group, "a group", s.anna, &[s.anna, s.ben, s.outsider]).await.unwrap();
    let said = say_many(&s, group, 70).await;
    s.state.wdb.toggle_message_pin(&said[3], s.anna).await.unwrap();
    let mut anna = s.socket(s.anna).await;
    let mut admin = s.socket(s.admin).await;
    for (who, by) in [(s.ben, s.ben), (s.outsider, s.anna)] {
        let mut gone = s.socket(who).await;
        let first = everything(&mut gone, group, every_cursor(&said)).await;
        assert!(first.iter().all(|(event, _)| !event.ends_with("error")), "a member reads all of it");
        // Page by page to the first message.
        let mut read = ids(&page(&mut gone, group, json!({})).await.1);
        while let (_, answer) = page(&mut gone, group, json!({"beforeMessageId": read[0]})).await {
            let mut older = ids(&answer);
            older.extend(read);
            read = older;
            if answer["hasMore"] != true { break; }
        }
        assert_eq!(read, said);
        // The person leaves, or somebody takes them out; the connection stays open.
        s.state.wdb.change_group_membership(by, group, None, Some(who), s.anna).await.unwrap();
        for (event, answer) in everything(&mut gone, group, every_cursor(&said)).await {
            assert!(event.ends_with("error"), "{event}: {answer}");
            let text = answer.to_string();
            assert!(!text.contains("line ") && said.iter().all(|id| !text.contains(id.as_str())), "{text}");
        }
    }
    // Rank on the server opens no group.
    for (event, answer) in everything(&mut admin, group, every_cursor(&said)).await {
        assert!(event.ends_with("error"), "{event}: {answer}");
    }
    let (_, pins) = anna.ask("load-pins", json!({"channelId": group}), &["pins-loaded", "pins-error"]).await;
    assert_eq!(ids(&pins), [said[3].clone()]);
}

#[tokio::test]
async fn an_ai_account_pages_no_private_chat_it_is_not_in() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let said = say_many(&s, &dm, 5).await;
    let bot = s.call("GET", &format!("/messages/{dm}?before={}", said[4]), s.bot, Value::Null).await;
    assert!(!bot.0.is_success() && !bot.1.to_string().contains("line "), "{bot:?}");
    let member = s.call("GET", &format!("/messages/{dm}"), s.anna, Value::Null).await;
    assert!(member.0.is_success() && member.1.to_string().contains("line "), "{member:?}");
}
