//! How much one account may ask of the server: open reports, the length of a message, and
//! what it writes in wikis, forums and projects, draws on boards, and holds of roles.
use axum::http::StatusCode;
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;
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

type Lines = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The live connection as the app has it. A single request carries less than 100,000 bytes.
async fn websocket(s: &Server, who: u64) -> Lines {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = s.app.clone();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (mut lines, _) = tokio_tungstenite::connect_async(format!("ws://{address}/socket.io/?EIO=4&transport=websocket")).await.unwrap();
    lines.send(Message::Text(format!("40{}", json!({"token": s.token(who)})).into())).await.unwrap();
    while !lines.next().await.unwrap().unwrap().to_text().unwrap().starts_with("40") {}
    lines.send(Message::Text(format!("42{}", json!(["join", "name"])).into())).await.unwrap();
    next(&mut lines, "init").await;
    // The first ping comes at the start.
    lines.send(Message::Text("3".into())).await.unwrap();
    lines
}

/// What the server says next by this name.
async fn next(lines: &mut Lines, name: &str) -> Value {
    loop {
        let line = tokio::time::timeout(Duration::from_secs(20), lines.next()).await.expect("nothing came").expect("the line was cut").unwrap();
        let event: Value = line.to_text().ok().and_then(|text| serde_json::from_str(text.strip_prefix("42")?).ok()).unwrap_or_default();
        if event[0] == name {
            return event[1].clone();
        }
    }
}

// ── A line that takes nothing ───────────────────────────────────────────────

/// So many things may wait for one connection. An app for which a message is lost would show a
/// room with a gap and not know it. So it has to connect again, and then it loads the room.
#[tokio::test]
async fn an_app_that_misses_a_message_has_to_connect_again() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let mut slow = websocket(&s, s.anna).await;
    slow.send(Message::Text(format!("42{}", json!(["join-channel", hall])).into())).await.unwrap();
    next(&mut slow, "channel-messages").await;
    let (io, blacklist) = (s.state.socket_io().unwrap(), s.state.get_blacklist().await.unwrap());
    // More than the queue and what the system takes for a line that nobody reads.
    let text = "a".repeat(200_000);
    for n in 0..500 {
        let message = json!({"id": format!("m{n}"), "text": text});
        wabi_server::socketio::deliver_message(&s.state, &io, &blacklist, &hall, false, s.ben as i64, "ben", message).await;
    }
    let mut messages = 0;
    while let Some(Ok(line)) = tokio::time::timeout(Duration::from_secs(20), slow.next()).await.expect("messages are missing, and the line is still open") {
        messages += usize::from(line.to_text().is_ok_and(|text| text.starts_with(r#"42["message""#)));
    }
    assert!((1..500).contains(&messages), "{messages}");
    websocket(&s, s.anna).await;
}

// ── Reports ─────────────────────────────────────────────────────────────────

const REPORTS: &str = "/server-center/reports";

async fn report(s: &Server, who: u64, room: &str, message: &str) -> (StatusCode, Value) {
    report_for(s, who, room, message, "Spam", Some("again")).await
}

async fn report_for(s: &Server, who: u64, room: &str, message: &str, reason: &str, note: Option<&str>) -> (StatusCode, Value) {
    s.call("POST", REPORTS, who, json!({"channelId": room, "messageId": message, "reason": reason, "comment": note})).await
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
async fn a_report_that_says_something_new_stands_beside_the_first() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let message = s.say(&hall, s.ben, "you are silly").await;
    let id = |answer: &Value| answer["report"]["id"].as_str().unwrap().to_owned();
    let (_, first) = report_for(&s, s.anna, &hall, &message, "Spam", None).await;

    // Changed to something worse, reported once more, and deleted.
    let mut ben = s.socket(s.ben).await;
    ben.emit("join-channel", json!(hall)).await;
    let edit = json!({"channelId": hall, "messageId": message, "newText": "I will come to your house"});
    assert_eq!(ben.ask("edit-message", edit, &["message-edited", "edit-error"]).await.0, "message-edited");
    let (status, words) = report_for(&s, s.anna, &hall, &message, "Spam", None).await;
    assert_eq!(status, StatusCode::OK, "{words}");
    let (_, reason) = report_for(&s, s.anna, &hall, &message, "Threat", None).await;
    let (_, note) = report_for(&s, s.anna, &hall, &message, "Threat", Some("now he threatens me")).await;
    // Each of them once more, and one that only leaves the note out: nothing new.
    for (sent, again) in [
        (&words, report_for(&s, s.anna, &hall, &message, "Spam", None).await),
        (&reason, report_for(&s, s.anna, &hall, &message, "Threat", None).await),
        (&note, report_for(&s, s.anna, &hall, &message, "Threat", Some(" now he threatens me ")).await),
    ] {
        assert_eq!((again.0, id(&again.1)), (StatusCode::OK, id(sent)));
    }
    assert_eq!(ben.ask("delete-message", json!({"channelId": hall, "messageId": message}), &["message-deleted", "delete-error"]).await.0, "message-deleted");

    let mut kept: Vec<_> = reports(&s).await.iter().map(|report| (id(&json!({"report": report})), report["messageSnapshot"].clone(), report["reason"].clone(), report["comment"].clone())).collect();
    let threat = json!("I will come to your house");
    let mut wanted = vec![
        (id(&first), json!("you are silly"), json!("Spam"), Value::Null),
        (id(&words), threat.clone(), json!("Spam"), Value::Null),
        (id(&reason), threat.clone(), json!("Threat"), Value::Null),
        (id(&note), threat, json!("Threat"), json!("now he threatens me")),
    ];
    kept.sort_by(|a, b| a.0.cmp(&b.0));
    wanted.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(kept, wanted);
}

#[tokio::test]
async fn a_message_is_reported_again_after_its_copy_is_gone() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let message = s.say(&hall, s.ben, "you are silly").await;
    let (_, first) = report(&s, s.anna, &hall, &message).await;
    let first = first["report"]["id"].as_str().unwrap();

    // Staff removed it.
    let (status, removed) = s.call("DELETE", &format!("{REPORTS}/{first}/evidence"), s.owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{removed}");
    let (status, second) = report(&s, s.anna, &hall, &message).await;
    assert_eq!((status, &second["report"]["messageSnapshot"]), (StatusCode::OK, &json!("you are silly")), "{second}");
    assert_ne!(second["report"]["id"], first);

    // It ran out, and nothing has cleared it away yet.
    let mut stored: Value = serde_json::from_slice(&std::fs::read(s.file("server_center.json")).unwrap()).unwrap();
    for report in stored["reports"].as_array_mut().unwrap() {
        report["evidenceExpiresAt"] = json!((chrono::Utc::now() - chrono::Duration::minutes(1)).to_rfc3339());
    }
    std::fs::write(s.file("server_center.json"), stored.to_string()).unwrap();
    let s = s.after_a_crash().await;
    let (status, third) = report(&s, s.anna, &hall, &message).await;
    assert_eq!((status, &third["report"]["messageSnapshot"]), (StatusCode::OK, &json!("you are silly")), "{third}");
    assert_ne!(third["report"]["id"], second["report"]["id"]);
    let kept = reports(&s).await.iter().filter(|report| report["messageSnapshot"] == "you are silly").count();
    assert_eq!((kept, reports(&s).await.len()), (1, 3));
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
    // Neither does another reason for one that is there. The same report again is no new one.
    let there = reports(&s).await[0]["messageId"].as_str().unwrap().to_owned();
    assert_eq!(report_for(&s, s.anna, &hall, &there, "Threat", None).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(report(&s, s.anna, &hall, &there).await.0, StatusCode::OK);
    // Nobody else waits for it, and the ones that are there stay.
    assert_eq!(report(&s, s.admin, &hall, &message).await.0, StatusCode::OK);
    let list = reports(&s).await;
    assert_eq!(list.len(), 101);
    let one = list.iter().find(|report| report["reporterUserId"] == s.anna).unwrap()["id"].as_str().unwrap();
    assert_eq!(s.call("PUT", &format!("{REPORTS}/{one}/status"), s.owner, json!({"status": "resolved"})).await.0, StatusCode::OK);
    assert_eq!(report(&s, s.anna, &hall, &message).await.0, StatusCode::OK);
}

/// As much as a message may have, so that nobody hides the worst behind filler.
#[tokio::test]
async fn a_report_keeps_the_whole_message_and_the_beginning_of_an_older_longer_one() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let (whole, longer) = (format!("{}I will hurt you", "ก".repeat(19_985)), "ก".repeat(500_000));
    let cut = format!("{}\n[…]", "ก".repeat(20_000));
    for (text, kept) in [(&whole, &whole), (&longer, &cut)] {
        // Readable, and as its reader discloses it.
        for (stored, disclosed) in [(text.as_str(), Value::Null), ("wabi-e2ee-v1:{}", json!(text))] {
            let message = s.say(&hall, s.ben, stored).await;
            let (status, answer) = s.call("POST", REPORTS, s.anna,
                json!({"channelId": hall, "messageId": message, "reason": "Threat", "disclosedSnapshot": disclosed})).await;
            assert_eq!(status, StatusCode::OK, "{}", answer["error"]);
            let stored = &reports(&s).await[0];
            assert_eq!(stored["id"], answer["report"]["id"]);
            assert!(stored["messageSnapshot"] == json!(kept), "{} characters kept", stored["messageSnapshot"].as_str().unwrap().chars().count());
        }
    }
}

/// A word filter that only flags adds a report of its own for each message.
#[tokio::test]
async fn a_filter_lists_so_many_messages_of_one_person_in_a_room() {
    let s = Server::start().await;
    let (hall, yard) = (room(&s, "hall", ChannelKind::Text).await, room(&s, "yard", ChannelKind::Text).await);
    let rule = |id: &str, name: &str, word: &str| json!({"id": id, "enabled": true, "name": name, "pattern": word,
        "match": "contains", "caseSensitive": false, "action": "flag", "timeoutMinutes": null});
    let rules = json!({"enabled": true, "rules": [rule("a", "apples", "apple"), rule("b", "pears", "pear")]});
    assert_eq!(s.call("PUT", "/server-center/safety", s.admin, rules).await.0, StatusCode::OK);
    let (s, hall, yard) = (&s, hall.as_str(), yard.as_str());
    let post = |who: u64, room: &'static str, text: &'static str| async move {
        let room = if room == "hall" { hall } else { yard };
        let (status, answer) = s.call("POST", "/messages", who, json!({"channel_id": room, "content": text})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    };
    // The newest first, as staff see them: how many there are, and which say that more are not listed.
    let listed = || async {
        let list = reports(s).await;
        let said: Vec<_> = (0..list.len()).filter(|at| list[*at]["comment"].as_str().unwrap()
            .ends_with("This person has 20 open flags of this rule in this room. More messages of theirs that match it here are not listed until staff close some of them.")).collect();
        (list.len(), said)
    };

    for _ in 0..25 { post(s.ben, "hall", "an apple").await; }
    assert_eq!(listed().await, (20, vec![0]));
    // Another rule, another room and another person count for themselves.
    post(s.ben, "hall", "a pear").await;
    post(s.ben, "yard", "an apple").await;
    post(s.anna, "hall", "an apple").await;
    assert_eq!(listed().await, (23, vec![3]));

    // Staff close one: the next is listed, and is the last one again.
    let one = reports(s).await[10]["id"].as_str().unwrap().to_owned();
    assert_eq!(s.call("PUT", &format!("{REPORTS}/{one}/status"), s.owner, json!({"status": "dismissed"})).await.0, StatusCode::OK);
    for _ in 0..3 { post(s.ben, "hall", "an apple").await; }
    assert_eq!(listed().await, (24, vec![0, 4]));
}

/// A server of before that limit has stored more, and none of them says that more are not listed.
#[tokio::test]
async fn more_flags_than_the_limit_from_before_say_that_more_are_not_listed() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let rules = json!({"enabled": true, "rules": [{"id": "a", "enabled": true, "name": "apples", "pattern": "apple",
        "match": "contains", "caseSensitive": false, "action": "flag", "timeoutMinutes": null}]});
    assert_eq!(s.call("PUT", "/server-center/safety", s.admin, rules).await.0, StatusCode::OK);
    let apple = json!({"channel_id": hall, "content": "an apple"});
    assert_eq!(s.call("POST", "/messages", s.ben, apple.clone()).await.0, StatusCode::OK);
    let mut kept: Value = serde_json::from_slice(&std::fs::read(s.file("server_center.json")).unwrap()).unwrap();
    kept["reports"] = (10..35).map(|at| {
        let mut flag = kept["reports"][0].clone();
        (flag["id"], flag["createdAt"]) = (json!(format!("flag-{at}")), json!(format!("2026-01-01T00:00:{at}+00:00")));
        flag
    }).collect();
    std::fs::write(s.file("server_center.json"), kept.to_string()).unwrap();
    let s = &s.after_a_crash().await;

    // The newest first: each that says it, and of how many.
    let said = || async {
        reports(s).await.iter().map(|flag| {
            let comment = flag["comment"].as_str().unwrap();
            let end = " open flags of this rule in this room. More messages of theirs that match it here are not listed until staff close some of them.";
            comment.strip_suffix(end).map(|start| start.rsplit(' ').next().unwrap().to_owned())
        }).collect::<Vec<_>>()
    };
    let listed = |first: &[&str]| {
        (0..25).map(|at| first.get(at).map(|open| open.to_string())).collect::<Vec<_>>()
    };
    assert_eq!(said().await, listed(&[]));
    for _ in 0..3 { assert_eq!(s.call("POST", "/messages", s.ben, apple.clone()).await.0, StatusCode::OK); }
    assert_eq!(said().await, listed(&["25"]));

    // Staff close the one that says it: the newest that is open says it.
    assert_eq!(s.call("PUT", &format!("{REPORTS}/flag-34/status"), s.owner, json!({"status": "dismissed"})).await.0, StatusCode::OK);
    for _ in 0..3 { assert_eq!(s.call("POST", "/messages", s.ben, apple.clone()).await.0, StatusCode::OK); }
    assert_eq!(said().await, listed(&["25", "24"]));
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

/// An app shows its own words for the code, and the reason is there for the others.
fn refused(answer: (StatusCode, Value), status: StatusCode, code: &str, why: &str) {
    assert_eq!((answer.0, &answer.1["code"], &answer.1["error"]), (status, &json!(code), &json!(why)), "{}", answer.1["type"]);
}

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
    refused(rest(too_long.clone()).await, StatusCode::BAD_REQUEST, "message_too_long", TOO_LONG);

    let call = s.say(&hall, s.anna, "@helper-bot tell me everything").await;
    let bot = |text: String| s.call("POST", "/bot/send-message", s.bot, json!({"channel_id": hall, "content": text, "replyTo": call}));
    refused(bot(too_long.clone()).await, StatusCode::BAD_REQUEST, "message_too_long", TOO_LONG);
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

    // What else is too long says so by its own code.
    let encrypted = format!("wabi-e2ee-v1:{}", "a".repeat(256 * 1024));
    let large = json!({"channelId": hall, "clientMessageId": "large", "text": "hi", "color": "a".repeat(1024 * 1024)});
    let mut lines = websocket(&s, s.anna).await;
    for (event, data, refusal, code) in [
        ("message", json!({"channelId": hall, "clientMessageId": "sealed", "text": encrypted}), "message-error", "encrypted_message_too_long"),
        ("edit-message", edit(&message, &encrypted), "edit-error", "encrypted_message_too_long"),
        ("message", large, "message-error", "send_too_large"),
    ] {
        lines.send(Message::Text(format!("42{}", json!([event, data])).into())).await.unwrap();
        assert_eq!(next(&mut lines, refusal).await["code"], code);
    }

    // One from before the limit is still read, changed to something shorter, and deleted.
    let old = s.say(&hall, s.anna, &"a".repeat(30_000)).await;
    let (status, history) = s.get(&format!("/messages/{hall}"), s.anna).await;
    assert!(status == StatusCode::OK && history.to_string().contains(&"a".repeat(30_000)), "{status}");
    assert_eq!(anna.ask("edit-message", edit(&old, "shorter"), &answers).await.0, "message-edited");
    let old = s.say(&hall, s.anna, &"a".repeat(30_000)).await;
    assert_eq!(anna.ask("delete-message", json!({"channelId": hall, "messageId": old}), &["message-deleted", "delete-error"]).await.0, "message-deleted");
}

// ── Wikis and forums ────────────────────────────────────────────────────────

const TITLE: (&str, &str) = ("title_too_long", "A title, address or tag can have at most 300 characters");
const TAGS: (&str, &str) = ("too_many_tags", "A post can have at most 100 tags");
const BODY: (&str, &str) = ("body_too_long", "A page or post can have at most 200,000 characters. Divide it into several");
const HOUR: &str = "You have written or drawn a great deal in the last hour. Wait a while, then save again";

#[tokio::test]
async fn a_page_and_a_post_have_a_longest_length() {
    let s = Server::start().await;
    let (wiki, forum) = (room(&s, "wiki", ChannelKind::Wiki).await, room(&s, "forum", ChannelKind::Forum).await);
    let (pages, threads) = (format!("/wiki/{wiki}/pages"), format!("/forum/{forum}/threads"));
    let (title, body) = ("t".repeat(300), "ก".repeat(200_000));
    let (long_title, long_body) = (format!("{title}t"), format!("{body}ก"));
    let refused = |answer: (StatusCode, Value), (code, why): (&str, &str)| refused(answer, StatusCode::BAD_REQUEST, code, why);

    let (status, page) = s.call("POST", &pages, s.anna, json!({"title": title, "body": body})).await;
    assert_eq!(status, StatusCode::OK, "{}", page["error"]);
    refused(s.call("POST", &pages, s.anna, json!({"title": long_title, "body": "b"})).await, TITLE);
    refused(s.call("POST", &pages, s.anna, json!({"title": "t", "body": "b", "slug": long_title})).await, TITLE);
    refused(s.call("POST", &pages, s.anna, json!({"title": "t", "body": "b", "parentPageId": long_title})).await, TITLE);
    refused(s.call("POST", &pages, s.anna, json!({"title": "t", "body": long_body})).await, BODY);
    let page_path = format!("{pages}/{}", page["pageId"].as_str().unwrap());
    let at = &page["updatedAtMicros"];
    refused(s.call("PUT", &page_path, s.anna, json!({"expectedUpdatedAtMicros": at, "title": "t", "body": long_body})).await, BODY);
    refused(s.call("PUT", &page_path, s.anna, json!({"expectedUpdatedAtMicros": at, "title": long_title, "body": "b"})).await, TITLE);

    let (status, thread) = s.call("POST", &threads, s.anna, json!({"title": title, "body": body, "tags": ["one"], "category": "c"})).await;
    assert_eq!(status, StatusCode::OK, "{}", thread["error"]);
    refused(s.call("POST", &threads, s.anna, json!({"title": long_title, "body": "b"})).await, TITLE);
    refused(s.call("POST", &threads, s.anna, json!({"title": "t", "body": "b", "tags": ["ok", long_title]})).await, TITLE);
    refused(s.call("POST", &threads, s.anna, json!({"title": "t", "body": "b", "category": long_title})).await, TITLE);
    refused(s.call("POST", &threads, s.anna, json!({"title": "t", "body": "b", "tags": vec!["a"; 101]})).await, TAGS);
    refused(s.call("POST", &threads, s.anna, json!({"title": "t", "body": long_body})).await, BODY);
    let posts = format!("{threads}/{}/posts", thread["post_id"].as_str().unwrap());
    refused(s.call("POST", &posts, s.anna, json!({"body": long_body})).await, BODY);
    refused(s.call("POST", &posts, s.anna, json!({"body": "b", "tags": [long_title]})).await, TITLE);
    let (status, post) = s.call("POST", &posts, s.anna, json!({"body": "short"})).await;
    assert_eq!(status, StatusCode::OK, "{post}");
    refused(s.call("PUT", &format!("{posts}/{}", post["post_id"].as_str().unwrap()), s.anna, json!({"body": long_body})).await, BODY);
    refused(s.call("POST", &pages, s.bot, json!({"title": "t", "body": long_body})).await, BODY);

    // The owner and admins bring in what they have, whole.
    for who in [s.owner, s.admin] {
        let (status, page) = s.call("POST", &pages, who, json!({"title": long_title, "body": "a".repeat(900_000)})).await;
        assert_eq!(status, StatusCode::OK, "{}", page["error"]);
        // Such a page, or one from before the limit, is still sorted, corrected and made shorter by the others.
        let path = format!("{pages}/{}", page["pageId"].as_str().unwrap());
        let mut at = page["updatedAtMicros"].clone();
        for (body, expected) in [("b".repeat(900_000), StatusCode::OK), ("b".repeat(900_001), StatusCode::BAD_REQUEST), ("b".repeat(300_000), StatusCode::OK)] {
            let (status, saved) = s.call("PUT", &path, s.anna, json!({"expectedUpdatedAtMicros": at, "title": long_title, "body": body})).await;
            assert_eq!(status, expected, "{}", saved["error"]);
            if status == StatusCode::OK { at = saved["updatedAtMicros"].clone(); }
        }
    }
}

#[tokio::test]
async fn one_account_writes_so_much_in_wikis_and_forums_in_an_hour() {
    let s = Server::start().await;
    let (wiki, forum) = (room(&s, "wiki", ChannelKind::Wiki).await, room(&s, "forum", ChannelKind::Forum).await);
    let (pages, threads) = (format!("/wiki/{wiki}/pages"), format!("/forum/{forum}/threads"));
    let big = "🙂".repeat(200_000);
    let page = |who: u64| s.call("POST", &pages, who, json!({"title": "t", "body": big}));

    // 0.8 MB each: 25 of them are 20 MB. The last edit counts what the page keeps as its old version too.
    let (_, first) = page(s.anna).await;
    for n in 1..23 { assert_eq!(page(s.anna).await.0, StatusCode::OK, "{n}"); }
    let path = format!("{pages}/{}", first["pageId"].as_str().unwrap());
    let edit = json!({"expectedUpdatedAtMicros": first["updatedAtMicros"], "title": "t", "body": "short"});
    let (status, edited) = s.call("PUT", &path, s.anna, edit).await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    refused(page(s.anna).await, StatusCode::TOO_MANY_REQUESTS, "too_much_written", HOUR);
    // The forum counts with the wiki, in the older way to begin a thread too.
    assert_eq!(s.call("POST", &threads, s.anna, json!({"body": big})).await.0, StatusCode::TOO_MANY_REQUESTS);
    let mut anna = s.socket(s.anna).await;
    let mut started = 0;
    let answer = loop {
        let (event, answer) = anna.ask("create-thread", json!({"parentChannelId": forum, "name": "a"}), &["thread-created", "create-thread-error"]).await;
        if event == "create-thread-error" { break answer; }
        started += 1;
        assert!(started < 100, "threads without end");
        anna.drain().await;
    };
    assert_eq!((&answer["code"], &answer["error"]), (&json!("too_much_written"), &json!(HOUR)));

    // Nothing that is there is kept from anybody, and nobody else waits.
    let at = edited["updatedAtMicros"].clone();
    assert_eq!(s.get(&path, s.anna).await.0, StatusCode::OK);
    assert_eq!(s.call("DELETE", &format!("{path}?expectedUpdatedAtMicros={at}"), s.anna, Value::Null).await.0, StatusCode::OK);
    assert_eq!(page(s.ben).await.0, StatusCode::OK);
    s.state.writing_budget.pass_an_hour_for_tests();
    assert_eq!(page(s.anna).await.0, StatusCode::OK);

    // A whole wiki that an admin brings in comes in at once.
    let whole = "a".repeat(1_900_000);
    for n in 0..11 {
        assert_eq!(s.call("POST", &pages, s.admin, json!({"title": "t", "body": whole})).await.0, StatusCode::OK, "{n}");
    }
}

// ── Boards ──────────────────────────────────────────────────────────────────

/// Save a board of so many bytes; the code of the refusal, if any.
async fn draw(lines: &mut Lines, board: &str, version: u64, bytes: usize) -> Option<String> {
    let document = json!({"boardId": board, "version": version, "elements": [{"id": "one", "type": "text", "text": "a".repeat(bytes)}]});
    saved(lines, board, version, json!(["whiteboard:snapshot", {"boardId": board, "document": document}])).await
}

/// The same as only what changed.
async fn draw_change(lines: &mut Lines, board: &str, version: u64, bytes: usize) -> Option<String> {
    let change = json!({"elements": [{"id": "one", "put": {"id": "one", "type": "text", "text": "a".repeat(bytes)}}]});
    saved(lines, board, version, json!(["whiteboard:save", {"boardId": board, "saveId": "s", "base": version, "change": change}])).await
}

async fn saved(lines: &mut Lines, board: &str, version: u64, save: Value) -> Option<String> {
    lines.send(Message::Text(format!("42{save}").into())).await.unwrap();
    loop {
        let line = tokio::time::timeout(Duration::from_secs(20), lines.next()).await.expect("nothing came");
        let line = line.unwrap_or_else(|| panic!("cut at {board} {version}")).unwrap();
        if line == Message::Text("2".into()) {
            lines.send(Message::Text("3".into())).await.unwrap();
        }
        let event: Value = line.to_text().ok().and_then(|text| serde_json::from_str(text.strip_prefix("42")?).ok()).unwrap_or_default();
        match event[0].as_str() {
            Some("whiteboard:ack") if event[1]["boardId"] == board => return None,
            Some("whiteboard:error") => return Some(event[1]["code"].as_str().unwrap().into()),
            _ => {}
        }
    }
}

#[tokio::test]
async fn a_board_counts_only_what_it_grows_by() {
    let s = Server::start().await;
    let hall = room(&s, "hall", ChannelKind::Text).await;
    let mut anna = websocket(&s, s.anna).await;
    // An evening on one large board: it saves itself again and again.
    let own = format!("channel:{hall}");
    for version in 0..15 {
        assert_eq!(draw(&mut anna, &own, version, 1_900_000).await, None, "{version}");
    }
    // Marks on many drawings add up.
    let mut kept = 0;
    let refusal = loop {
        match draw(&mut anna, &format!("cad-review:{hall}:drawing{kept}"), 0, 1_900_000).await {
            None => kept += 1,
            Some(code) => break code,
        }
        assert!(kept < 20, "boards without end");
    };
    assert_eq!((refusal.as_str(), kept), ("too_much_written", 9));
    assert_eq!(draw_change(&mut anna, &format!("cad-review:{hall}:drawing{kept}"), 0, 1_900_000).await.as_deref(), Some("too_much_written"));
    // What is there is still drawn on, and made smaller.
    assert_eq!(draw_change(&mut anna, &own, 15, 1_900_000).await, None);
    assert_eq!(draw(&mut anna, &own, 16, 1_900_000).await, None);
    assert_eq!(draw(&mut anna, &own, 17, 10).await, None);
    let mut ben = websocket(&s, s.ben).await;
    assert_eq!(draw(&mut ben, &format!("cad-review:{hall}:drawing{kept}"), 0, 1_900_000).await, None);
}

#[tokio::test]
async fn opening_a_board_costs_what_its_size_says() {
    let s = Server::start().await;
    let own = format!("channel:{}", room(&s, "hall", ChannelKind::Text).await);
    let mut anna = websocket(&s, s.anna).await;
    let mut opened = async |times: usize| {
        let began = std::time::Instant::now();
        for _ in 0..times {
            anna.send(Message::Text(format!("42{}", json!(["whiteboard:join", {"boardId": own}])).into())).await.unwrap();
        }
        let mut came = 0;
        while came < times {
            let line = tokio::time::timeout(Duration::from_secs(20), anna.next()).await.expect("nothing came").unwrap().unwrap();
            if line == Message::Text("2".into()) {
                anna.send(Message::Text("3".into())).await.unwrap();
            }
            came += usize::from(line.to_text().is_ok_and(|text| text.starts_with(r#"42["whiteboard:joined""#)));
        }
        began.elapsed()
    };
    let small = opened(40).await;
    let large = json!({"version": 1, "elements": [{"id": "a", "type": "text", "text": "a".repeat(1_900_000)}]});
    s.state.wdb.put_whiteboard_doc(&own, &large.to_string()).await.unwrap();
    let large = opened(40).await;
    assert!(small < Duration::from_secs(3) && large > Duration::from_secs(4), "{small:?} {large:?}");
}

#[tokio::test]
async fn a_room_keeps_marks_on_a_thousand_drawings() {
    let s = Server::start().await;
    let (hall, office) = (room(&s, "hall", ChannelKind::Text).await, room(&s, "office", ChannelKind::Text).await);
    for n in 0..1_000 {
        s.state.wdb.put_whiteboard_doc(&format!("cad-review:{hall}:{n}"), r#"{"version":1,"elements":[]}"#).await.unwrap();
    }
    let mut anna = websocket(&s, s.anna).await;
    assert_eq!(draw(&mut anna, &format!("cad-review:{hall}:new"), 0, 10).await.as_deref(), Some("too_many_reviews"));
    assert_eq!(draw_change(&mut anna, &format!("cad-review:{hall}:new"), 0, 10).await.as_deref(), Some("too_many_reviews"));
    assert_eq!(draw(&mut anna, &format!("cad-review:{hall}:7"), 1, 10).await, None);
    assert_eq!(draw(&mut anna, &format!("channel:{hall}"), 0, 10).await, None);
    assert_eq!(draw(&mut anna, &format!("cad-review:{office}:new"), 0, 10).await, None);
}

// ── Projects ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn cards_count_with_what_an_account_writes_in_an_hour() {
    let s = Server::start().await;
    let cards = format!("/projects/{}/tasks", room(&s, "project", ChannelKind::Planning).await);
    let (_, card) = s.call("POST", &cards, s.anna, json!({"operationId": uuid::Uuid::new_v4(), "title": "t", "status": "todo", "priority": "low"})).await;
    let path = format!("{cards}/{}", card["taskId"].as_str().unwrap());
    let save = async |who: u64, revision: u64, text: &str| {
        s.call("PUT", &path, who, json!({"expectedRevision": revision, "title": "t", "status": "todo", "priority": "low", "description": text})).await
    };
    // Each save keeps the whole card once more: 64,000 bytes before, and as much after.
    let long = "🙂".repeat(16_000);
    let mut revision = card["revision"].as_u64().unwrap();
    let refusal = loop {
        let (status, answer) = save(s.anna, revision, &long).await;
        if status != StatusCode::OK { break (status, answer); }
        revision = answer["revision"].as_u64().unwrap();
        assert!(revision < 1_000, "saves without end");
    };
    refused(refusal, StatusCode::TOO_MANY_REQUESTS, "too_much_written", HOUR);
    assert!(revision > 100, "{revision}");
    // Somebody else was faster: that is what the app has to hear, and it counts for nothing.
    assert_eq!(save(s.anna, revision - 1, &long).await.0, StatusCode::CONFLICT);
    // A new card and taking one over count as well.
    let new = || json!({"operationId": uuid::Uuid::new_v4(), "title": "t", "status": "todo", "priority": "low", "description": long});
    let mut made = 0;
    while s.call("POST", &cards, s.anna, new()).await.0 == StatusCode::OK {
        made += 1;
        assert!(made < 3, "cards without end");
    }
    assert_eq!(s.call("POST", &format!("{path}/claim"), s.anna, json!({"expectedRevision": revision})).await.0, StatusCode::TOO_MANY_REQUESTS);

    // It stays to read, nobody else waits, and an hour later it goes on.
    assert_eq!(s.get(&cards, s.anna).await.0, StatusCode::OK);
    let (status, answer) = save(s.ben, revision, "short").await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    s.state.writing_budget.pass_an_hour_for_tests();
    assert_eq!(s.call("POST", &cards, s.anna, new()).await.0, StatusCode::OK);
}

// ── Roles ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn one_person_holds_at_most_64_roles() {
    let s = Server::start().await;
    let id = |n: usize| format!("community-role{n}");
    let roles: Vec<Value> = (0..66).map(|n| json!({"id": id(n), "name": format!("Role {n}"), "selfAssignable": n > 0})).collect();
    let (status, answer) = s.call("PUT", "/server-center/community-roles", s.owner, json!({"expectedRevision": 0, "roles": roles})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, answer) = s.call("PUT", &format!("/server-center/members/{}/roles", s.anna), s.owner, json!({"roleIds": [id(0)]})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let choose = async |held: &[String], chosen: std::ops::Range<usize>| {
        let chosen: Vec<String> = chosen.map(id).collect();
        s.call("PUT", "/server-center/reception/roles", s.anna, json!({"expectedRoleIds": held, "roleIds": chosen})).await
    };
    // The one staff gave counts with the chosen ones.
    assert_eq!(choose(&[id(0)], 1..65).await.0, StatusCode::BAD_REQUEST);
    let (status, answer) = choose(&[id(0)], 1..64).await;
    assert_eq!((status, answer["myRoleIds"].as_array().map(Vec::len)), (StatusCode::OK, Some(64)), "{answer}");
    validate_sidecar(s.dir.path().to_str().unwrap()).unwrap();
}

// ── Shared documents ────────────────────────────────────────────────────────

#[tokio::test]
async fn shared_documents_take_in_so_much_in_an_hour() {
    use wabi_server::writing_limits::admit_document;
    let s = Server::start().await;
    let update = {
        use base64::Engine;
        use yrs::{Doc, ReadTxn, StateVector, Text, Transact};
        let doc = Doc::new();
        let title = doc.get_or_insert_text("title");
        title.insert(&mut doc.transact_mut(), 0, "Plan");
        let state = doc.transact().encode_state_as_update_v1(&StateVector::default());
        base64::engine::general_purpose::STANDARD.encode(state)
    };
    let make = async |who: u64, id: uuid::Uuid| {
        s.call("POST", "/workspace/artifacts", who, json!({"id": id, "kind": "document", "format": "text", "mode": "live", "update": update})).await
    };
    let first = uuid::Uuid::new_v4();
    let (status, answer) = make(s.anna, first).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    // A folder of large files later.
    admit_document(&s.state, s.anna as i64, 99_999_000).await.unwrap();
    for _ in 0..200 { let _ = admit_document(&s.state, s.anna as i64, 10).await; }
    refused(make(s.anna, uuid::Uuid::new_v4()).await, StatusCode::TOO_MANY_REQUESTS, "too_much_written", HOUR);
    // What is there opens, also when it is sent again, and nobody else waits.
    assert_eq!(make(s.anna, first).await.0, StatusCode::OK);
    let (_, list) = s.get("/workspace/artifacts", s.anna).await;
    assert_eq!((list["artifacts"].as_array().unwrap().len(), &list["artifacts"][0]["title"]), (1, &json!("Plan")));
    for who in [s.ben, s.admin] {
        assert_eq!(make(who, uuid::Uuid::new_v4()).await.0, StatusCode::OK);
    }
}
