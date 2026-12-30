//! What an independent reviewer did to get around mutes and timeouts, each kept as
//! a test: queued messages, short rules over long timeouts, lock order, a new
//! owner, and answers that give somebody else's restriction away.
use axum::{http::StatusCode, Router};
use serde_json::{json, Value};
use std::time::Duration;
use wabi_server::{channel_access::publication_gate, socketio::create_socket_layer};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};
#[path = "fixtures/ai_space_server.rs"]
mod server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;
#[path = "fixtures/unique_room.rs"]
mod rooms;
use rooms::unique_room;
use server::Server;
use socket_client::Client;

fn now() -> u64 { chrono::Utc::now().timestamp() as u64 }

struct World { s: Server, text: String, main: String, wiki: String, project: String, dm: String, admin2: u64 }

impl World {
    async fn new() -> Self {
        let mut s = Server::start().await;
        s.app = s.app.clone().layer(create_socket_layer(s.state.clone()));
        let admin2 = s.state.wdb.create_user("admin-2", None, "registered-test-hash").await.unwrap();
        s.state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": admin2, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": s.owner})).await.unwrap();
        let mut rooms = Vec::new();
        for (name, kind) in [("text", ChannelKind::Text), ("main", ChannelKind::Voice), ("wiki", ChannelKind::Wiki), ("project", ChannelKind::Planning)] {
            let room = unique_room(&s, name, kind).await;
            for user in [s.member, s.owner, s.admin, s.moderator, admin2, s.bot] {
                s.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
            }
            rooms.push(room);
        }
        let [text, main, wiki, project] = <[String; 4]>::try_from(rooms).unwrap();
        let dm = format!("dm-user-{}-user-{}", s.member.min(s.owner), s.member.max(s.owner));
        let names = [format!("user-{}", s.member), format!("user-{}", s.owner)];
        s.state.wdb.create_dm_channel(&dm, "dm", Some(&names), s.member as i64).await.unwrap();
        Self { s, text, main, wiki, project, dm, admin2 }
    }
    async fn client(&self, user: u64) -> Client { Client::connect(&self.s.app, &self.s.bearer(user)).await }
    async fn report(&self, user: u64) -> String {
        let message = self.s.state.wdb.send_message(&self.text, user, "reported", false, &[]).await.unwrap();
        let reporter = if user == self.s.owner { self.s.member } else { self.s.owner };
        let (status, reply) = self.s.call("POST", "/server-center/reports", &self.s.bearer(reporter), json!({"channelId": self.text, "messageId": message, "reason": "spam"})).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        format!("/server-center/reports/{}/action", reply["report"]["id"].as_str().unwrap())
    }
    async fn act(&self, by: u64, report: &str, kind: &str, minutes: u64) -> (StatusCode, Value) {
        self.s.call("POST", report, &self.s.bearer(by), json!({"kind": kind, "minutes": minutes, "reason": "r"})).await
    }
    fn policies(&self, v: Value) { std::fs::write(self.s.dir.path().join("admin_policies.json"), v.to_string()).unwrap(); }
    async fn rules(&self, rules: &[(&str, u64)]) {
        let rules: Vec<_> = rules.iter().map(|(w, m)| json!({"id": w, "enabled": true, "name": w, "pattern": w, "match": "contains", "caseSensitive": false, "action": "timeout", "timeoutMinutes": m})).collect();
        let (status, reply) = self.s.call("PUT", "/server-center/safety", &self.s.bearer(self.s.owner), json!({"enabled": true, "rules": rules})).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
    }
    async fn left(&self, user: u64) -> Option<i64> {
        self.s.state.get_blacklist().await.unwrap().is_channel_timed_out(&self.text, user as i64).await.and_then(|e| e.expires_at).map(|e| e as i64 - now() as i64)
    }
    async fn stored(&self, start: &str) -> usize {
        self.s.state.wdb.list_messages_typed(&self.text, 1000).await.unwrap().iter().filter(|m| m.content.starts_with(start)).count()
    }
    async fn listed(&self, user: u64) -> bool {
        let mut w = self.client(self.s.moderator).await;
        w.emit("voice-channel-subscribe", json!({"channelId": self.main})).await;
        w.event("voice-channel-admitted").await;
        w.settle().await;
        let st = w.events.iter().rev().find(|e| e[0] == "voice-channel-state").unwrap();
        st[1]["members"].as_array().unwrap().iter().any(|p| p["userId"] == format!("user-{user}").as_str())
    }
}
async fn enter(c: &mut Client, room: &str) {
    c.emit("voice-channel-join", json!({"channelId": room, "requestId": "r"})).await;
    let (e, r) = c.one_of(&["voice-channel-admitted", "voice-channel-error"]).await;
    assert_eq!(e, "voice-channel-admitted", "{r}");
    c.emit("join-wabidb-call", json!({"channelId": room, "sessionId": format!("channel:{room}"), "requestId": "q"})).await;
    c.event("wabidb-call-joined").await;
}
fn msg(room: &str, id: &str, text: &str) -> Value { json!({"channelId": room, "clientMessageId": id, "text": text}) }

/// The send waits for the retention lock (any send, edit, board save, policy
/// change holds it); staff time the person out meanwhile.
#[tokio::test]
async fn a_queued_message_is_not_stored_after_a_timeout() {
    let w = World::new().await;
    let report = w.report(w.s.member).await;
    let c = w.client(w.s.member).await;
    let held = w.s.state.retention_policy_lock.write().await;
    for i in 0..5 { c.emit("message", msg(&w.text, &format!("q{i}"), &format!("queued {i}"))).await; }
    c.emit("edit-message", json!({"channelId": w.text, "messageId": "none", "newText": "x"})).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (st, _) = w.act(w.s.owner, &report, "channel_timeout", 60).await;
    assert_eq!((st, w.stored("queued").await), (StatusCode::OK, 0));
    drop(held);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(w.stored("queued").await, 0, "a queued message was stored after the timeout");
}

/// An admin under "full rule" shortens the owner's timeout with a queued filtered word.
#[tokio::test]
async fn a_safety_rule_never_shortens_a_timeout() {
    let w = World::new().await;
    w.policies(json!({"staff_peer_actions": {"adminsOnAdmins": true}, "safety_rules_for_admins": {"mode": "full"}}));
    w.rules(&[("beet", 1)]).await;
    let report = w.report(w.s.admin).await;
    let c = w.client(w.s.admin).await;
    let held = w.s.state.retention_policy_lock.write().await;
    c.emit("message", msg(&w.text, "b", "beet")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (st, r) = w.act(w.s.owner, &report, "channel_timeout", 10_080).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let before = w.left(w.s.admin).await;
    drop(held);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let left = w.left(w.s.admin).await.unwrap();
    assert!(before.unwrap() - left < 60, "the owner's timeout was shortened to {left} seconds");
    // Also where the rule gets past every check: it keeps what ends later.
    let list = w.s.state.get_blacklist().await.unwrap();
    list.restrict_channel_by_rule(&w.text, w.s.admin as i64, "rule", Some(now() + 60)).await.unwrap();
    assert!(before.unwrap() - w.left(w.s.admin).await.unwrap() < 60);
    list.restrict_channel_by_rule(&w.text, w.s.admin as i64, "rule", Some(now() + 9_000_000)).await.unwrap();
    assert!(w.left(w.s.admin).await.unwrap() > 8_000_000);
}

/// Sends hold the retention lock and wait for the gate; a board save in a DM
/// holds the gate and waits for the retention lock.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn board_saves_and_messages_in_a_dm_never_block_each_other() {
    let w = World::new().await;
    let app: Router = w.s.app.clone();
    let mut tasks = vec![];
    for t in 0..6 {
        let (app, dm, bearer) = (app.clone(), w.dm.clone(), w.s.bearer(w.s.member));
        tasks.push(tokio::spawn(async move {
            use tower::ServiceExt;
            for i in 0..300 {
                let (m, p, b) = if t % 2 == 0 {
                    ("POST", "/messages".to_string(), json!({"channel_id": dm, "content": format!("hi {t} {i}")}))
                } else {
                    ("PUT", format!("/whiteboard/boards/channel%3A{dm}/document"), json!({"version": 0, "elements": []}))
                };
                let r = axum::http::Request::builder().method(m).uri(p).header("authorization", &bearer).header("content-type", "application/json").body(axum::body::Body::from(b.to_string())).unwrap();
                let _ = app.clone().oneshot(r).await.unwrap();
            }
        }));
    }
    let done = tokio::time::timeout(Duration::from_secs(40), futures::future::join_all(tasks)).await.is_ok();
    // Still stuck after they had every chance?
    let lock_free = tokio::time::timeout(Duration::from_secs(3), w.s.state.retention_policy_lock.write()).await.is_ok();
    assert!(done && lock_free, "requests finished: {done}, retention lock free: {lock_free}");
}

/// The moderator's browser goes away (or the 30-second request limit hits)
/// while the action waits for a room's gate.
#[tokio::test]
async fn a_dropped_staff_request_still_takes_them_out_of_voice() {
    let w = World::new().await;
    let report = w.report(w.s.member).await;
    let mut member = w.client(w.s.member).await;
    let mut owner = w.client(w.s.owner).await;
    enter(&mut member, &w.main).await;
    enter(&mut owner, &w.main).await;
    let held = publication_gate(&w.s.state, &w.text).write().await;
    let dropped = tokio::time::timeout(Duration::from_millis(500), w.act(w.s.owner, &report, "channel_timeout", 60)).await.is_err();
    drop(held);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let told = member.saw("voice-self-kicked").await;
    let still = w.listed(w.s.member).await;
    assert!(dropped && told && !still, "dropped {dropped}, told {told}, still in the room {still}");
    let center: Value = serde_json::from_slice(&std::fs::read(w.s.dir.path().join("server_center.json")).unwrap()).unwrap();
    assert_eq!(center["reports"][0]["actions"][0]["outcome"], "applied");
    // It ends: they never left, and speak without joining again.
    w.s.state.get_blacklist().await.unwrap().remove_channel_timeouts(w.s.member as i64, &[w.text.clone()]).await.unwrap();
    owner.events.clear();
    member.emit("wabidb-media", json!({"sessionId": format!("channel:{}", w.main), "kind": "audio", "seq": 5, "data": "back"})).await;
    member.settle().await;
    assert!(!owner.saw("wabidb-media").await, "heard again without joining again");
}

/// Ownership moves to an admin another admin channel-banned and voice-muted.
#[tokio::test]
async fn a_new_owner_is_not_held_by_an_old_ban_or_mute() {
    let w = World::new().await;
    w.policies(json!({"staff_peer_actions": {"adminsOnAdmins": true}}));
    let report = w.report(w.s.admin).await;
    let (st, r) = w.act(w.admin2, &report, "channel_ban", 1).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    w.s.state.wdb.mute_user(&w.main, w.admin2, w.s.admin, i64::MAX).await.unwrap();
    assert!(w.s.state.set_owner_durably(w.s.admin as i64, Some(w.s.owner as i64)).await.unwrap());
    let read = w.s.call("GET", &format!("/messages/{}", w.text), &w.s.bearer(w.s.admin), json!(null)).await;
    assert_eq!(read.0, StatusCode::OK, "{}", read.1);
    let mut owner = w.client(w.s.admin).await;
    let mut other = w.client(w.s.moderator).await;
    enter(&mut owner, &w.main).await;
    enter(&mut other, &w.main).await;
    owner.emit("wabidb-media", json!({"sessionId": format!("channel:{}", w.main), "kind": "audio", "seq": 5, "data": "hello"})).await;
    owner.settle().await;
    assert!(other.saw("wabidb-media").await, "the owner is silenced by an old mute");
}

#[tokio::test]
async fn nobody_sees_a_timed_out_person_typing() {
    let w = World::new().await;
    w.s.state.set_addon_enabled("game-sync", true).await.unwrap();
    let mut watcher = w.client(w.s.owner).await;
    let mut m = w.client(w.s.member).await;
    for c in [&mut watcher, &mut m] { c.emit("join-channel", json!(w.text)).await; c.event("channel-messages").await; c.emit("game:join", json!({"channelId": w.text})).await; }
    m.settle().await; watcher.settle().await;
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.main, w.s.member as i64, "x", Some(now() + 600)).await.unwrap();
    m.emit("typing", json!({"channelId": w.text})).await;
    m.settle().await;
    assert!(!watcher.saw("typing").await);


}

/// Rule 4's order, where the rules also wait to be accepted.
#[tokio::test]
async fn a_timeout_is_named_before_unread_rules() {
    let w = World::new().await;
    let (st, r) = w.s.call("PUT", "/server-center/rules", &w.s.bearer(w.s.owner), json!({"text": "Be kind", "requireAckBeforePosting": true, "materialChange": true})).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.main, w.s.member as i64, "x", Some(now() + 600)).await.unwrap();
    let b = w.s.bearer(w.s.member);
    for (path, body) in [("/messages".to_string(), json!({"channel_id": w.text, "content": "x"})), (format!("/wiki/{}/pages", w.wiki), json!({"title": "a", "body": "b"}))] {
        let r = w.s.call("POST", &path, &b, body).await;
        assert_eq!((r.0, &r.1["code"]), (StatusCode::FORBIDDEN, &json!("timed_out")), "{path}: {}", r.1);
    }
    let mut c = w.client(w.s.member).await;
    c.emit("message", msg(&w.text, "m", "x")).await;
    assert_eq!(c.event("message-error").await["code"], "timed_out");
    let id = w.s.state.wdb.send_message(&w.text, w.s.owner, "hello", false, &[]).await.unwrap();
    c.emit("add-emoji-reaction", json!({"channelId": w.text, "messageId": id, "emojiId": "1F44D"})).await;
    assert_eq!(c.event("reaction-error").await["code"], "timed_out");
}

/// Can the caller tell a restriction from other reasons?
#[tokio::test]
async fn a_bots_ban_and_timeout_read_the_same() {
    let w = World::new().await;
    let run = || json!({"operationId": uuid::Uuid::new_v4().to_string(), "botUserId": w.s.bot, "mode": "chat", "prompt": "Plan", "providerConsent": true});
    let path = format!("/projects/{}/runs", w.project);
    let b = w.s.bearer(w.s.member);
    assert_eq!(w.s.call("POST", &path, &b, run()).await.0, StatusCode::OK);
    let list = w.s.state.get_blacklist().await.unwrap();
    list.restrict_channel(&w.text, w.s.bot as i64, "x", Some(now() + 600)).await.unwrap();
    let timed_out = w.s.call("POST", &path, &b, run()).await;
    list.remove_channel_timeouts(w.s.bot as i64, &[w.text.clone()]).await.unwrap();
    list.restrict_channel(&w.project, w.s.bot as i64, "x", None).await.unwrap();
    let banned = w.s.call("POST", &path, &b, run()).await;
    assert_eq!(timed_out.0, StatusCode::FORBIDDEN);
    assert_eq!(timed_out, banned);
}

/// False positives: private chats and the owner while a community timeout runs.
#[tokio::test]
async fn private_chats_and_the_owner_go_on() {
    let w = World::new().await;
    for u in [w.s.member, w.s.owner] { w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.text, u as i64, "x", Some(now() + 600)).await.unwrap(); }
    let b = w.s.bearer(w.s.member);
    assert_eq!(w.s.call("POST", "/messages", &b, json!({"channel_id": w.dm, "content": "hi"})).await.0, StatusCode::OK);
    // Board versions are per process, so another test may have saved this one.
    assert_ne!(w.s.call("PUT", &format!("/whiteboard/boards/channel%3A{}/document", w.dm), &b, json!({"version": 0, "elements": []})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.s.call("POST", "/albums", &b, json!({"scopeType": "dm", "scopeId": w.dm, "name": "Pots"})).await.0, StatusCode::OK);
    let mut c = w.client(w.s.member).await;
    c.emit("message", msg(&w.dm, "d", "hi")).await;
    assert_eq!(c.one_of(&["message-error", "message-accepted"]).await.0, "message-accepted");
    let own = w.s.bearer(w.s.owner);
    assert_eq!(w.s.call("POST", "/messages", &own, json!({"channel_id": w.text, "content": "hi"})).await.0, StatusCode::OK);
}

/// One burst, a filtered word first: only messages stored later than the moment the timeout was
/// already in force are counted. Nothing is held by the test.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_burst_stops_at_the_timeout() {
    let mut out = vec![];
    for _ in 0..5 {
        let w = World::new().await;
        w.rules(&[("turnip", 60)]).await;
        let c = w.client(w.s.member).await;
        let list = w.s.state.get_blacklist().await.unwrap();
        let (room, user) = (w.text.clone(), w.s.member as i64);
        let clock = tokio::spawn(async move {
            loop {
                if list.is_channel_timed_out(&room, user).await.is_some() { return chrono::Utc::now().timestamp_micros(); }
                tokio::time::sleep(Duration::from_micros(200)).await;
            }
        });
        let all: Vec<_> = (0..40).map(|i| (format!("m{i}"), if i == 3 { "turnip".to_string() } else { format!("spam {i}") })).collect();
        futures::future::join_all(all.iter().map(|(id, t)| c.emit("message", msg(&w.text, id, t)))).await;
        let at = tokio::time::timeout(Duration::from_secs(5), clock).await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let rows = w.s.state.wdb.list_messages_typed(&w.text, 1000).await.unwrap();
        out.push((rows.len(), rows.iter().filter(|m| m.created_at_micros > at).count()));
    }
    assert!(out.iter().all(|(_, late)| *late == 0), "(stored, stored after the timeout): {out:?}");
}

/// The bot's operator claims a run whose author is timed out.
#[tokio::test]
async fn a_bot_operator_does_not_learn_about_the_author() {
    let w = World::new().await;
    let (st, r) = w.s.call("POST", &format!("/projects/{}/runs", w.project), &w.s.bearer(w.s.member), json!({"operationId": uuid::Uuid::new_v4().to_string(), "botUserId": w.s.bot, "mode": "chat", "prompt": "Plan", "providerConsent": true})).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    let run = if r.get("run").is_some() { r["run"].clone() } else { r };
    let path = format!("/projects/{}/runs/{}/claim", w.project, run["runId"].as_str().or(run["id"].as_str()).unwrap());
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.text, w.s.member as i64, "x", Some(now() + 600)).await.unwrap();
    let (status, reply) = w.s.call("POST", &path, &w.s.bot_key, json!({"expectedRevision": run["revision"], "provider": "p", "model": "m"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(!reply.to_string().contains("timed"), "{reply}");
}

/// A timed-out presenter keeps the live pointer (and so the floor).
#[tokio::test]
async fn a_timed_out_presenter_cannot_point() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use yrs::{Map, ReadTxn, StateVector, Text, Transact};
    let w = World::new().await;
    let (o, m) = (w.s.bearer(w.s.owner), w.s.bearer(w.s.member));
    assert_eq!(w.s.call("PUT", "/workspace/capabilities", &o, json!({"sheets": false, "present": true})).await.0, StatusCode::OK);
    let mut options = yrs::Options::default();
    options.offset_kind = yrs::OffsetKind::Utf16;
    let deck = yrs::Doc::with_options(options);
    let (title, body, data) = (deck.get_or_insert_text("title"), deck.get_or_insert_text("body"), deck.get_or_insert_map("data"));
    let slide = uuid::Uuid::new_v4().to_string();
    {
        let mut tx = deck.transact_mut();
        title.insert(&mut tx, 0, "Deck");
        body.insert(&mut tx, 0, "x");
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        data.insert(&mut tx, "slides", yrs::Any::from_json(&json!({slide.clone(): {"title": "A", "body": "B", "position": 0}}).to_string()).unwrap());
    }
    let update = STANDARD.encode(deck.transact().encode_state_as_update_v1(&StateVector::default()));
    let (deck_id, session) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
    let (st, made) = w.s.call("POST", "/workspace/artifacts", &m, json!({"id": deck_id, "kind": "present", "format": "native", "mode": "live", "update": update})).await;
    assert_eq!(st, StatusCode::OK, "{made}");
    let (st, r) = w.s.call("POST", "/workspace/presentations", &m, json!({"id": session, "artifactId": deck_id, "channelId": w.text, "sourceSequence": made["meta"]["sequence"]})).await;
    assert_eq!(st, StatusCode::OK, "{r}");
    w.s.state.get_blacklist().await.unwrap().restrict_channel(&w.main, w.s.member as i64, "x", Some(now() + 600)).await.unwrap();
    let p = format!("/workspace/presentations/{session}");
    let beat = w.s.call("POST", &format!("{p}/heartbeat"), &m, json!({"generation": r["generation"], "pointer": {"x": 0.25, "y": 0.75, "slideId": slide}})).await;
    let seen = w.s.call("GET", &p, &o, json!(null)).await;
    assert_eq!((beat.0, &beat.1["code"]), (StatusCode::FORBIDDEN, &json!("timed_out")));
    assert!(seen.1["pointer"].is_null());
    assert_eq!(w.s.call("POST", &p, &m, json!({"action": "blank", "generation": r["generation"], "sequence": r["sequence"]})).await.0, StatusCode::FORBIDDEN);
}
