//! What a human space closes to an AI account, and that people lose nothing.
//! All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::{body::Body, http::{Request, StatusCode}};
use serde_json::{json, Value};
use std::time::Duration;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const REFUSAL: &str = "This is a human space; AI accounts cannot open it";

/// The routes a member uses in these rooms. A bot placed there uses the same.
struct Rooms { text: String, forum: String, project: String, thread: String }

async fn rooms(s: &Server) -> Rooms {
    let text = s.room("salary talks", ChannelKind::Text).await;
    let forum = s.room("forum", ChannelKind::Forum).await;
    let project = s.room("project", ChannelKind::Planning).await;
    let thread = s.state.wdb.create_forum_thread(&forum, "first post", s.member, Some("a title"), None, None).await.unwrap();
    s.state.wdb.send_message(&text, s.member, "hello", false, &[]).await.unwrap();
    Rooms { text, forum, project, thread }
}

fn calls(r: &Rooms) -> Vec<(&'static str, String, Value)> {
    let Rooms { text, forum, project, thread } = r;
    vec![
        ("GET", format!("/messages/{text}"), json!(null)),
        ("GET", format!("/channels/{text}"), json!(null)),
        ("GET", format!("/channels/{text}/reactions"), json!(null)),
        ("GET", format!("/server-center/ai-spaces/{text}"), json!(null)),
        ("GET", format!("/forum/{forum}/threads"), json!(null)),
        ("GET", format!("/forum/{forum}/threads/{thread}/posts"), json!(null)),
        ("POST", format!("/forum/{forum}/threads/{thread}/posts"), json!({"body": "a reply"})),
        ("POST", format!("/forum/{forum}/threads/{thread}/posts/{thread}/vote"), json!({"direction": "up"})),
        ("GET", format!("/wiki/{project}/pages"), json!(null)),
        ("GET", format!("/projects/{project}/tasks"), json!(null)),
    ]
}

async fn mark_all(s: &Server, r: &Rooms, mode: &str) {
    for room in [&r.text, &r.forum, &r.project] { s.mark(room, json!(mode)).await; }
}

async fn listed_rooms(s: &Server, credential: &str) -> Vec<String> {
    let (status, body) = s.get("/channels", credential).await;
    assert_eq!(status, StatusCode::OK);
    body["channels"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap().to_owned()).collect()
}

#[tokio::test]
async fn an_ai_account_is_refused_everywhere_in_a_human_space_and_people_are_not() {
    let s = Server::start().await;
    let r = rooms(&s).await;
    let member = s.bearer(s.member);
    for (method, path, body) in calls(&r) {
        for credential in [&member, &s.bot_key] {
            let (status, answer) = s.call(method, &path, credential, body.clone()).await;
            // A bot's vote is refused everywhere, for its own reason.
            if path.ends_with("/vote") && *credential == s.bot_key {
                assert!(status == StatusCode::FORBIDDEN && answer.to_string().contains("cannot vote"), "{answer}");
                continue;
            }
            assert_eq!(status, StatusCode::OK, "AI space, {method} {path}: {answer}");
        }
    }
    mark_all(&s, &r, "human").await;
    for (method, path, body) in calls(&r) {
        let (status, answer) = s.call(method, &path, &s.bot_key, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {answer}");
        let text = answer.to_string();
        assert!(text.contains(REFUSAL), "{method} {path}: {text}");
        assert!(!text.contains("salary") && !text.contains("title"), "the refusal names nothing: {text}");
        let (status, answer) = s.call(method, &path, &member, body).await;
        assert_eq!(status, StatusCode::OK, "a person, {method} {path}: {answer}");
    }
    let everything = [r.text.clone(), r.forum.clone(), r.project.clone()];
    let seen = listed_rooms(&s, &s.bot_key).await;
    assert!(everything.iter().all(|room| !seen.contains(room)), "{seen:?}");
    let seen = listed_rooms(&s, &member).await;
    assert!(everything.iter().all(|room| seen.contains(room)));

    mark_all(&s, &r, "ai").await;
    let (status, _) = s.get(&format!("/messages/{}", r.text), &s.bot_key).await;
    assert_eq!(status, StatusCode::OK, "it was never taken out of the room");
    let seen = listed_rooms(&s, &s.bot_key).await;
    assert!(everything.iter().all(|room| seen.contains(room)));
}

#[tokio::test]
async fn lists_that_name_rooms_leave_human_spaces_out_for_ai_accounts() {
    let s = Server::start().await;
    let room = s.room("salary talks", ChannelKind::Text).await;
    let lobby = s.room("lobby", ChannelKind::Text).await;
    let message = s.state.wdb.send_message(&lobby, s.owner, "pick a role", false, &[]).await.unwrap();
    let (owner, member) = (s.bearer(s.owner), s.bearer(s.member));
    let roles = json!({"expectedRevision": 0, "roles": [{"id": "community-reader", "name": "Reader"}], "channelRoles": {&room: "community-reader"}});
    let (status, body) = s.call("PUT", "/server-center/community-roles", &owner, roles).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let given = json!({"roleIds": ["community-reader"]});
    for user in [s.bot, s.member] {
        let (status, body) = s.call("PUT", &format!("/server-center/members/{user}/roles"), &owner, given.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let rules = json!({"channelId": lobby, "rules": [{"emojiId": "1F34C", "roleId": "community-reader"}]});
    let (status, body) = s.call("PUT", &format!("/server-center/reaction-roles/{message}"), &owner, rules).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let filed = json!({"channelId": lobby, "messageId": message, "reason": "spam"});
    assert_eq!(s.call("POST", "/server-center/reports", &s.bot_key, filed).await.0, StatusCode::OK);

    let lists = [("/server-center/reception", &room), ("/server-center/role-holders", &lobby), ("/server-center/reports/mine", &lobby)];
    let names = |list: &'static str, room: &str, credential: &str| {
        let (s, room, credential) = (&s, format!("\"{room}\""), credential.to_owned());
        async move { s.get(list, &credential).await.1.to_string().contains(&room) }
    };
    for (list, room) in lists { assert!(names(list, room, &s.bot_key).await, "{list}"); }
    for room in [&room, &lobby] { s.mark(room, json!("human")).await; }
    for (list, room) in lists { assert!(!names(list, room, &s.bot_key).await, "{list}"); }
    for (list, room) in &lists[..2] { assert!(names(list, room, &member).await, "a person, {list}"); }
    let (status, body) = s.call("POST", &format!("/channels/{room}/join"), &s.bot_key, json!(null)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(body.to_string().contains(REFUSAL));
}

#[tokio::test]
async fn to_an_ai_account_outside_the_room_a_human_space_is_not_there() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("not for the bot", ChannelKind::Text, s.owner, false).await.unwrap();
    let project = s.state.wdb.create_channel("nor this", ChannelKind::Planning, s.owner, false).await.unwrap();
    for id in [&room, &project] { s.mark(id, json!("human")).await; }
    for (method, before, after) in [("GET", "/channels/", ""), ("POST", "/channels/", "/join"), ("GET", "/messages/", ""), ("GET", "/wiki/", "/pages")] {
        let mut answers = Vec::new();
        for id in [room.as_str(), project.as_str(), "ch_ffffff"] {
            let (status, body) = s.call(method, &format!("{before}{id}{after}"), &s.bot_key, json!(null)).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method} {before}{id}{after}: {body}");
            answers.push(body.to_string().replace(id, "ID"));
        }
        assert!(answers.iter().all(|answer| *answer == answers[0]), "{answers:?}");
    }
}

#[tokio::test]
async fn an_ai_account_cannot_answer_a_call_or_be_placed_or_be_handed_project_work() {
    let s = Server::start().await;
    let r = rooms(&s).await;
    let call = s.state.wdb.send_message(&r.text, s.member, "@helper-bot hello?", false, &[]).await.unwrap();
    mark_all(&s, &r, "human").await;
    let answer = json!({"channel_id": r.text, "content": "hi", "replyTo": call});
    let (status, body) = s.call("POST", "/bot/send-message", &s.bot_key, answer.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let run = json!({"operationId": uuid::Uuid::new_v4(), "botUserId": s.bot, "mode": "chat", "prompt": "help", "providerConsent": true});
    let (status, body) = s.call("POST", &format!("/projects/{}/runs", r.project), &s.bearer(s.member), run.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.to_string().contains("human space"), "the person is told why: {body}");

    let grant = |room: &str, allow: bool| json!({"botUserId": s.bot, "channelId": room, "allow": allow});
    let (owner, stepup) = (s.bearer(s.owner), s.stepup(0));
    let (status, _) = s.call("POST", "/bot/channel-access", &owner, grant(&r.text, false)).await;
    assert_eq!(status, StatusCode::OK, "taking a bot out always works");
    let (status, body) = s.call_stepped_up("POST", "/bot/channel-access", &owner, Some(&stepup), grant(&r.text, true)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // The owner's screen knows the reason by how it starts (botRoomAccess.ts).
    assert!(body["error"].as_str().unwrap().starts_with("This is a human space;"), "{body}");
    let file = s.dir.path().join("ai_spaces.json");
    let good = std::fs::read(&file).unwrap();
    std::fs::write(&file, "{broken").unwrap();
    let (status, body) = s.call_stepped_up("POST", "/bot/channel-access", &owner, Some(&stepup), grant(&r.text, true)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(body["error"].as_str().unwrap().starts_with("The human space settings cannot be read"), "{body}");
    std::fs::write(&file, good).unwrap();

    mark_all(&s, &r, "ai").await;
    let (status, _) = s.call_stepped_up("POST", "/bot/channel-access", &owner, Some(&stepup), grant(&r.text, true)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = s.call("POST", &format!("/projects/{}/runs", r.project), &s.bearer(s.member), run).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn project_work_already_running_stops_at_its_next_step() {
    let s = Server::start().await;
    let project = s.room("project", ChannelKind::Planning).await;
    let run = json!({"operationId": uuid::Uuid::new_v4(), "botUserId": s.bot, "mode": "chat", "prompt": "help", "providerConsent": true});
    let runs = format!("/projects/{project}/runs");
    let (status, run) = s.call("POST", &runs, &s.bearer(s.member), run).await;
    assert_eq!(status, StatusCode::OK, "{run}");
    let id = run["id"].as_str().or(run["runId"].as_str()).unwrap_or_else(|| panic!("{run}")).to_owned();
    let claim = json!({"expectedRevision": run["revision"], "provider": "made-up", "model": "made-up"});
    s.mark(&project, json!("human")).await;
    let (status, body) = s.call("POST", &format!("{runs}/{id}/claim"), &s.bot_key, claim.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    s.mark(&project, json!("ai")).await;
    let (status, claimed) = s.call("POST", &format!("{runs}/{id}/claim"), &s.bot_key, claim).await;
    assert_eq!(status, StatusCode::OK, "{claimed}");
    s.mark(&project, json!("human")).await;
    let step = json!({"operationId": uuid::Uuid::new_v4(), "expectedRevision": claimed["revision"], "attempt": claimed["attempt"],
        "tool": "finish", "arguments": {"answer": "done"}});
    let (status, body) = s.call("POST", &format!("{runs}/{id}/step"), &s.bot_key, step).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, _) = s.get(&runs, &s.bearer(s.member)).await;
    assert_eq!(status, StatusCode::OK, "people still see the run");
}

#[tokio::test]
async fn unreadable_marks_close_every_community_room_to_ai_accounts_only() {
    let s = Server::start().await;
    let r = rooms(&s).await;
    std::fs::write(s.dir.path().join("ai_spaces.json"), "{broken").unwrap();
    for (method, path, body) in calls(&r) {
        let (status, _) = s.call(method, &path, &s.bot_key, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
        let (status, _) = s.call(method, &path, &s.bearer(s.member), body).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}");
    }
    assert!(!listed_rooms(&s, &s.bot_key).await.contains(&r.text));
    // Private chats are not community rooms: their members decide.
    let group = s.room("group", ChannelKind::GroupDm).await;
    assert_eq!(s.get(&format!("/messages/{group}"), &s.bot_key).await.0, StatusCode::OK);
}

#[tokio::test]
async fn rooms_inside_a_human_voice_room_are_closed_too() {
    let s = Server::start().await;
    let voice = s.room("voice", ChannelKind::Voice).await;
    let notes = s.room("notes", ChannelKind::Text).await;
    s.state.wdb.update_channel(&notes, &json!({"parent_id": voice}), s.owner).await.unwrap();
    let path = format!("/messages/{notes}");
    assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::OK);
    s.mark(&voice, json!("human")).await;
    assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::FORBIDDEN);
    // Deleting the voice room but keeping what was inside is refused, and opens nothing.
    let (status, body) = s.call("DELETE", &format!("/channels/{voice}?preserve_children=true"), &s.bearer(s.owner), json!(null)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(s.state.wdb.get_channel(&notes).await.unwrap().unwrap().parent_id.as_deref(), Some(voice.as_str()));
    assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::FORBIDDEN);
    // Moving it out first, in the steps of the channel settings, must not open it either.
    let before = wabi_server::ai_spaces::before_moves(&s.state, &[(notes.as_str(), None)], s.owner as i64).await.unwrap();
    s.state.wdb.update_channel(&notes, &json!({"parent_id": null}), s.owner).await.unwrap();
    wabi_server::ai_spaces::after_moves(&s.state, before, s.owner as i64, None).await;
    let (status, body) = s.call("DELETE", &format!("/channels/{voice}"), &s.bearer(s.owner), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(s.state.wdb.get_channel(&notes).await.unwrap().unwrap().parent_id, None);
    assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::FORBIDDEN);
    s.mark(&notes, json!("ai")).await;
    assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::OK);
}

/// A bot's request holds its own key's registry reader while the room is
/// checked. Reading the bot list a second time through the same lock would wait
/// behind a queued rotation, and the rotation behind the request.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bot_read_and_a_key_rotation_never_wait_for_each_other() {
    let s = std::sync::Arc::new(Server::start().await);
    let room = s.room("general", ChannelKind::Text).await;
    let other = s.state.wdb.create_user("other-bot", None, "registered-test-hash").await.unwrap();
    s.state.bot_registry.create(other).await.unwrap();
    s.mark(&room, json!("human")).await;
    let rotations = {
        let registry = s.state.bot_registry.clone();
        tokio::spawn(async move { for _ in 0..200 { registry.rotate(other).await.unwrap(); } })
    };
    let readers: Vec<_> = (0..4).map(|_| {
        let (s, path) = (s.clone(), format!("/messages/{room}"));
        tokio::spawn(async move { for _ in 0..200 { assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::FORBIDDEN); } })
    }).collect();
    tokio::time::timeout(Duration::from_secs(40), async {
        rotations.await.unwrap();
        for reader in readers { reader.await.unwrap(); }
    }).await.expect("a bot read and a key rotation wait for each other");
}

#[tokio::test]
async fn files_first_tagged_with_a_human_space_are_closed_to_ai_accounts() {
    let s = Server::start().await;
    let room = s.room("general", ChannelKind::Text).await;
    let member = s.bearer(s.member);
    let upload = |credential: String, query: String, bytes: &'static str| {
        let request = Request::post(format!("/blobs/upload?{query}")).header("authorization", credential).body(Body::from(bytes)).unwrap();
        async { let (status, body) = s.raw(request).await; assert_eq!(status, StatusCode::OK); serde_json::from_slice::<Value>(&body).unwrap() }
    };
    let tagged = upload(member.clone(), format!("originalName=layoffs.pdf&channelId={room}"), "tagged").await;
    let untagged = upload(member.clone(), "originalName=open.pdf".into(), "untagged").await;
    let paths = |blob: &Value| { let hash = blob["hash"].as_str().unwrap(); [format!("/blobs/{hash}"), format!("/blobs/{hash}/meta")] };
    s.mark(&room, json!("human")).await;
    for path in paths(&tagged) {
        let (status, body) = s.get(&path, &s.bot_key).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body, s.get("/blobs/absent", &s.bot_key).await.1);
        assert_eq!(s.get(&path, &member).await.0, StatusCode::OK);
    }
    for path in paths(&untagged) { assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::OK); }
    s.mark(&room, json!("ai")).await;
    for path in paths(&tagged) { assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::OK); }
    // A deleted room's files keep what the room was.
    s.mark(&room, json!("human")).await;
    s.state.wdb.delete_channel(&room, s.owner).await.unwrap();
    for path in paths(&tagged) { assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::NOT_FOUND); }
    // Sending the same bytes again must not hand the room's labels to the bot.
    let again = upload(s.bot_key.clone(), "originalName=mine.pdf".into(), "tagged").await;
    assert_eq!((&again["hash"], &again["meta"]["originalName"], &again["meta"]["channelId"]),
        (&tagged["hash"], &json!("mine.pdf"), &json!(null)));
    // Also when it was one only through the voice room it sat in.
    let voice = s.room("voice", ChannelKind::Voice).await;
    let inner = s.room("inner", ChannelKind::Text).await;
    s.state.wdb.update_channel(&inner, &json!({"parent_id": voice}), s.owner).await.unwrap();
    let inside = upload(member.clone(), format!("originalName=inner.pdf&channelId={inner}"), "inside").await;
    s.mark(&voice, json!("human")).await;
    s.state.wdb.delete_channel(&inner, s.owner).await.unwrap();
    for path in paths(&inside) { assert_eq!(s.get(&path, &s.bot_key).await.0, StatusCode::NOT_FOUND); }
}

#[tokio::test]
async fn a_room_made_inside_a_human_voice_room_is_never_outside_it() {
    let s = Server::start().await;
    let voice = s.room("voice", ChannelKind::Voice).await;
    s.mark(&voice, json!("human")).await;
    let (status, made) = s.call("POST", "/channels", &s.bearer(s.owner), json!({"name": "born secret", "channel_type": "text", "parentId": voice})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(made["parent_id"], json!(voice), "{made}");
    let id = made["id"].as_str().unwrap();
    assert_eq!(s.state.wdb.get_channel(id).await.unwrap().unwrap().parent_id, Some(voice));
    assert!(!listed_rooms(&s, &s.bot_key).await.contains(&id.to_owned()));
}

#[tokio::test]
async fn a_webhook_gets_nothing_from_a_human_space() {
    let s = Server::start().await;
    let room = s.room("general", ChannelKind::Text).await;
    let (sent, mut received) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hook", listener.local_addr().unwrap());
    let app = axum::Router::new().route("/hook", axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
        let sent = sent.clone();
        async move { sent.send(body).unwrap(); }
    }));
    let hook = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    s.state.wdb.upsert_webhook(&room, "hook", &url).await.unwrap();
    let say = |text: &'static str| {
        let body = json!({"channel_id": room, "content": text});
        async { assert_eq!(s.call("POST", "/messages", &s.bearer(s.member), body).await.0, StatusCode::OK); }
    };
    s.mark(&room, json!("human")).await;
    say("between people").await;
    s.mark(&room, json!("ai")).await;
    say("open again").await;
    let first = tokio::time::timeout(Duration::from_secs(10), received.recv()).await.unwrap().unwrap();
    assert_eq!(first["content"], "open again");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(received.try_recv().is_err());
    hook.abort();
}
