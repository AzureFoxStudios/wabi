//! Looking for words in a whole room: `load-history` with `find`. One question, and only the
//! messages that have them come back, however far back they are. All accounts and texts are
//! made up.
use serde_json::{json, Value};
use wabi_server::api::e2ee::MESSAGE_PREFIX;
use wabidb::{domain::{ChannelKind, MemberRole, MessageExtras}, engine::wabi_store::WabiStore, projections::messages::FileAttachmentRecord};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

async fn room(s: &Server, name: &str) -> String {
    let id = s.state.wdb.create_channel(name, ChannelKind::Text, s.owner, false).await.unwrap();
    for person in [s.anna, s.ben, s.guest] {
        s.state.wdb.add_channel_member(&id, person, MemberRole::Member).await.unwrap();
    }
    id
}

async fn ask(who: &mut Socket, room: &str, limit: u64, find: Value) -> (String, Value) {
    let request = json!({"channelId": room, "requestId": "r", "limit": limit, "find": find});
    let (event, answer) = who.ask("load-history", request, &["history-loaded", "history-error"]).await;
    assert_eq!(answer["requestId"], "r", "an answer names its request: {event} {answer}");
    (event, answer)
}

/// The texts that are found, the oldest first, and what the answer says about the rest.
async fn find(who: &mut Socket, room: &str, limit: u64, find: Value) -> (Vec<String>, Value) {
    let (event, answer) = ask(who, room, limit, find).await;
    assert_eq!(event, "history-loaded", "{answer}");
    assert_eq!(answer["hasMore"], !answer["found"]["below"].is_null());
    let texts = answer["messages"].as_array().unwrap().iter().map(|row| row["text"].as_str().unwrap().to_owned());
    (texts.collect(), answer["found"].clone())
}

fn all() -> Value {
    json!({"below": null})
}

#[tokio::test]
async fn words_from_far_back_are_found_with_one_question() {
    let s = Server::start().await;
    let (here, elsewhere) = (room(&s, "here").await, room(&s, "elsewhere").await);
    let first = s.say(&here, s.anna, "The Quokka was ÄRGERLICH").await;
    for n in 0..250 { s.say(&here, s.ben, &format!("line {n}")).await; }
    let edited = s.say(&here, s.ben, "not yet").await;
    s.state.wdb.edit_message(&edited, s.ben, "a second quokka").await.unwrap();
    let gone = s.say(&here, s.ben, "a quokka that was deleted").await;
    s.state.wdb.delete_message(&gone, s.ben).await.unwrap();
    s.say(&elsewhere, s.ben, "a quokka elsewhere").await;
    s.state.wdb.add_reaction(&first, s.ben, "👍").await.unwrap();

    let mut ben = s.socket(s.ben).await;
    let both = vec!["The Quokka was ÄRGERLICH".to_owned(), "a second quokka".into()];
    assert_eq!(find(&mut ben, &here, 50, json!({"text": "QUOKKA"})).await, (both.clone(), all()));
    assert_eq!(find(&mut ben, &here, 50, json!({"text": "ärgerlich"})).await, (both[..1].to_vec(), all()));
    assert_eq!(find(&mut ben, &here, 50, json!({"text": "not yet"})).await, (vec![], all()), "what stood there before");
    // By the name of who wrote it, alone or with words.
    assert_eq!(find(&mut ben, &here, 50, json!({"by": "Anna"})).await, (both[..1].to_vec(), all()));
    assert_eq!(find(&mut ben, &here, 50, json!({"by": "ben", "text": "quokka"})).await, (both[1..].to_vec(), all()));
    assert_eq!(find(&mut ben, &here, 50, json!({"by": "nobody"})).await, (vec![], all()));
    // As complete as on any page.
    let (_, answer) = ask(&mut ben, &here, 50, json!({"text": "quokka", "by": "anna"})).await;
    let message = &answer["messages"][0];
    assert_eq!((&message["id"], &message["user"], &message["reactions"]["👍"]), (&json!(first), &json!("anna"), &json!([format!("user-{}", s.ben)])));

    // One at a time, from the newest back; then the rest of the room.
    let (newest, rest) = find(&mut ben, &here, 1, json!({"text": "quokka"})).await;
    assert_eq!(newest, both[1..]);
    let (older, rest) = find(&mut ben, &here, 1, json!({"text": "quokka", "below": rest["below"]})).await;
    assert_eq!((older, rest), (both[..1].to_vec(), all()), "the first message of the room is the last that is looked at");

    for nothing in [json!({}), json!({"text": "  "}), json!({"text": "x".repeat(3_000)}), json!({"has": vec!["image"; 21]})] {
        assert_eq!(ask(&mut ben, &here, 50, nothing).await.0, "history-error");
    }
}

#[tokio::test]
async fn pictures_files_and_links_are_found_by_what_they_are() {
    let s = Server::start().await;
    let here = room(&s, "here").await;
    let file = |name: &str| FileAttachmentRecord { file_url: format!("/uploads/{name}"), file_name: name.into(), file_size: 1 };
    for (text, files) in [
        ("one picture", vec![file("a.PNG")]), ("a film and a text", vec![file("b.mp4"), file("c.txt")]),
        ("look at HTTPS://example.com", vec![]), ("only words", vec![]),
    ] {
        s.state.wdb.send_message(&here, s.anna, text, false, &files).await.unwrap();
    }
    let gif = MessageExtras { gif_url: Some("https://example.com/a.gif".into()), ..Default::default() };
    s.state.wdb.send_message_with_extras(&here, s.anna, "a gif", false, &[], gif, "msg_gif".into()).await.unwrap();
    let mut ben = s.socket(s.ben).await;
    for (kinds, found) in [
        (vec!["image"], vec!["one picture"]), (vec!["video"], vec!["a film and a text"]),
        (vec!["file"], vec!["one picture", "a film and a text"]), (vec!["link"], vec!["look at HTTPS://example.com"]),
        (vec!["gif"], vec!["a gif"]), (vec!["image", "LINK"], vec!["one picture", "look at HTTPS://example.com"]),
        (vec!["something else"], vec![]),
    ] {
        assert_eq!(find(&mut ben, &here, 50, json!({"has": kinds})).await, (found.iter().map(|text| text.to_string()).collect(), all()), "{kinds:?}");
    }
    assert_eq!(find(&mut ben, &here, 50, json!({"has": ["file"], "text": "film"})).await.0, ["a film and a text"]);
}

#[tokio::test]
async fn nobody_finds_what_they_may_not_read() {
    let s = Server::start().await;
    let staff = room(&s, "staff").await;
    s.say(&staff, s.owner, "quokka for the staff").await;
    let mut ben = s.socket(s.ben).await;
    assert_eq!(find(&mut ben, &staff, 50, json!({"text": "quokka"})).await.0.len(), 1);
    let (status, body) = s.call("PUT", &format!("/server-center/channel-gates/{staff}"), s.owner, json!({"minRole": "admin"})).await;
    assert!(status.is_success(), "{body}");
    let (event, answer) = ask(&mut ben, &staff, 50, json!({"text": "quokka"})).await;
    assert_eq!((event.as_str(), &answer["code"]), ("history-error", &json!("denied")));
    assert!(answer.get("messages").is_none() && answer.get("found").is_none());

    // A private chat of others, and one that she deleted: what came before stays away from her.
    let dm = s.dm(s.anna, s.ben).await;
    for n in 0..3 { s.say(&dm, s.ben, &format!("quokka {n}")).await; }
    let mut outsider = s.socket(s.outsider).await;
    assert_eq!(ask(&mut outsider, &dm, 50, json!({"text": "quokka"})).await.0, "history-error");
    let mut anna = s.socket(s.anna).await;
    assert_eq!(find(&mut anna, &dm, 50, json!({"text": "quokka"})).await.0.len(), 3);
    anna.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(ask(&mut anna, &dm, 50, json!({"text": "quokka"})).await.0, "history-error");
    anna.ask("create-dm", json!({"targetUserId": format!("user-{}", s.ben)}), &["dm-created", "dm-error"]).await;
    s.say(&dm, s.ben, "quokka, later").await;
    assert_eq!(find(&mut anna, &dm, 50, json!({"text": "quokka"})).await, (vec!["quokka, later".into()], all()), "not even that there was more");
    assert_eq!(find(&mut ben, &dm, 50, json!({"text": "quokka"})).await.0.len(), 4);
}

#[tokio::test]
async fn what_changes_while_it_looks_is_sent_as_it_is_now() {
    let s = Server::start().await;
    let here = room(&s, "here").await;
    let mut ben = s.socket(s.ben).await;
    for pause in [50, 250, 1_000, 4_000] {
        let (gone, edited) = (s.say(&here, s.anna, "quokka one").await, s.say(&here, s.anna, "quokka two").await);
        // The server has looked, and its answer waits here.
        let gate = s.state.membership_gate.clone().write_owned().await;
        ben.emit("load-history", json!({"channelId": here, "requestId": "r", "limit": 50, "find": {"text": "quokka"}})).await;
        tokio::time::sleep(std::time::Duration::from_millis(pause)).await;
        s.state.wdb.delete_message(&gone, s.anna).await.unwrap();
        s.state.wdb.edit_message(&edited, s.anna, "something else").await.unwrap();
        drop(gate);
        let (event, answer) = ben.first(&["history-loaded", "history-error"]).await;
        assert_eq!(event, "history-loaded", "{answer}");
        let found = answer["messages"].as_array().unwrap();
        // On a slow computer both had changed before it looked.
        if found.is_empty() { continue; }
        assert_eq!(found.iter().map(|row| row["text"].as_str().unwrap()).collect::<Vec<_>>(), ["something else"]);
        assert!(!answer.to_string().contains(&gone), "not even that it was there");
        return;
    }
    panic!("it never looked before the messages changed");
}

#[tokio::test]
async fn what_only_the_devices_can_read_is_never_found_by_its_words() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    s.say(&dm, s.anna, "a quokka anybody can read").await;
    let sealed = format!("{MESSAGE_PREFIX}{{\"body\":\"quokka\"}}");
    s.say(&dm, s.anna, &sealed).await;
    let mut ben = s.socket(s.ben).await;
    assert_eq!(find(&mut ben, &dm, 50, json!({"text": "quokka"})).await, (vec!["a quokka anybody can read".to_owned()], all()));
    assert_eq!(find(&mut ben, &dm, 50, json!({"text": "e2ee"})).await, (vec![], all()), "nor by how it is wrapped");
    // Who wrote it is no secret to the server.
    assert_eq!(find(&mut ben, &dm, 50, json!({"by": "anna"})).await, (vec!["a quokka anybody can read".into(), sealed], all()));
}
