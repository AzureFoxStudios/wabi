//! What calls an AI, and when AIs that answer each other have to stop.
#[path = "fixtures/room_placement.rs"]
mod room_placement;
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use std::{path::Path, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    ai_spaces::{self, SpaceMode},
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

const ANSWERED: &str = "already answered";
const TOO_LONG: &str = "gone on long enough";
const WAIT: &str = "Waiting for a person";
const NOT_MARKED: &str = "marked as an AI space";

fn config(path: &Path, admins: Vec<i64>) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "bot-conversation-test-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: admins,
        blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

struct Bot {
    id: u64,
    name: &'static str,
    key: String,
}

struct World {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    member: u64,
    guest: u64,
    one: Bot,
    two: Bot,
    room: String,
}

/// Two bots, the owner, a member and a guest in a text room marked as an AI space.
async fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(dir.path(), vec![])).await.unwrap());
    let owner = state.wdb.create_user("owner", None, "x").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("member", None, "x").await.unwrap();
    let guest = state.wdb.create_user("Guest_x", None, "").await.unwrap();
    let mut bots = vec![];
    for name in ["ai-one", "ai-two"] {
        let id = state.wdb.create_user(name, None, "x").await.unwrap();
        let (key, _) = state.bot_registry.create(id).await.unwrap();
        bots.push(Bot { id, name, key: format!("Bot {key}") });
    }
    let (two, one) = (bots.pop().unwrap(), bots.pop().unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    let mut w = World { dir, state, app, owner, member, guest, one, two, room: String::new() };
    w.room = w.new_room("Talk", ChannelKind::Text).await;
    w.mark(&w.room, Some(SpaceMode::Ai));
    w
}

impl World {
    /// The same data in a new process, as far as one test can.
    async fn restart(self, admins: Vec<i64>) -> Self {
        let World { dir, state, app, owner, member, guest, one, two, room } = self;
        drop(app);
        drop(state);
        let state = Arc::new(writer_drain::app_state(&config(dir.path(), admins)).await.unwrap());
        let app = create_api_router(state.clone()).with_state(state.clone());
        World { dir, state, app, owner, member, guest, one, two, room }
    }
    async fn new_room(&self, name: &str, kind: ChannelKind) -> String {
        let room = self.state.wdb.create_channel(name, kind, self.owner, false).await.unwrap();
        for id in [self.owner, self.member, self.guest, self.one.id, self.two.id] {
            self.state.wdb.add_channel_member(&room, id, MemberRole::Member).await.unwrap();
        }
        room
    }
    fn mark(&self, room: &str, mode: Option<SpaceMode>) {
        ai_spaces::update(&self.state.config.data_dir, |marks| marks.with_room_mark(room, &[], mode, self.owner as i64, 1)).unwrap();
    }
    fn person(&self, uid: u64) -> String {
        let now = chrono::Utc::now().timestamp();
        let claims = JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        };
        let key = jsonwebtoken::EncodingKey::from_secret(self.state.config.jwt_secret.as_bytes());
        format!("Bearer {}", jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap())
    }
    async fn send(&self, method: Method, path: &str, credential: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder().method(method).uri(path).header("authorization", credential).header("content-type", "application/json");
        let response = self.app.clone().oneshot(request.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }
    /// A stored message of anyone, past every route.
    async fn say(&self, uid: u64, text: &str) -> String {
        self.say_in(&self.room, uid, text).await
    }
    async fn say_in(&self, room: &str, uid: u64, text: &str) -> String {
        self.state.wdb.send_message(room, uid, text, false, &[]).await.unwrap()
    }
    async fn answer_in(&self, room: &str, bot: &Bot, to: &str, text: &str) -> Result<String, String> {
        let (status, body) = self.send(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": text, "replyTo": to})).await;
        match status {
            StatusCode::OK => Ok(body["messageId"].as_str().unwrap().to_owned()),
            StatusCode::FORBIDDEN => Err(body["error"].as_str().unwrap().to_owned()),
            other => panic!("{other}: {body}"),
        }
    }
    async fn answer(&self, bot: &Bot, to: &str, text: &str) -> Result<String, String> {
        self.answer_in(&self.room, bot, to, text).await
    }
    async fn ask(&self, room: &str, bot: &Bot, to: &str) -> (StatusCode, Value) {
        self.send(Method::GET, &format!("/bot/may-answer?channelId={room}&replyTo={to}"), &bot.key, Value::Null).await
    }
    /// The two bots answer each other, starting with the one a message calls, until one is
    /// refused. Returns how many posts were stored and the refusal.
    async fn talk(&self, room: &str, mut last: String) -> (usize, String) {
        for turn in 0..200 {
            let (speaks, next) = if turn % 2 == 0 { (&self.one, &self.two) } else { (&self.two, &self.one) };
            match self.answer_in(room, speaks, &last, &format!("@{} and you?", next.name)).await {
                Ok(message) => last = message,
                Err(why) => return (turn, why),
            }
        }
        panic!("the two never stopped");
    }
    async fn save(&self, key: &str, config: Value) -> (StatusCode, Value) {
        self.send(Method::POST, &format!("/admin/policies/{key}"), &self.person(self.owner), config).await
    }
    async fn limits(&self, chain: u32, floor: u32, room: u32, server: u32) {
        let config = json!({"chainDepth": chain, "floorPosts": floor, "roomPostsPerMinute": room, "serverPostsPerMinute": server});
        let (status, body) = self.save("ai_conversation_limits", config).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    async fn unprompted(&self, bot: &Bot) {
        let body = json!({"botUserId": bot.id, "channelId": self.room, "allow": true});
        assert_eq!(self.send(Method::POST, "/bot/unprompted", &self.person(self.owner), body).await.0, StatusCode::OK);
    }
    async fn bot_posts(&self, room: &str) -> usize {
        let all = self.state.wdb.list_messages_typed(room, 100).await.unwrap();
        all.iter().filter(|message| [self.one.id, self.two.id].contains(&message.author_user_id)).count()
    }
}

fn refused(answer: Result<String, String>, why: &str) {
    let said = answer.expect_err("the answer was taken");
    assert!(said.contains(why), "{said}");
}

// ── What calls an AI ────────────────────────────────────────────────────────

#[tokio::test]
async fn a_guests_message_calls_no_ai_and_neither_does_one_whose_author_is_gone() {
    let w = world().await;
    let plain = w.new_room("Plain", ChannelKind::Text).await;
    for room in [&w.room, &plain] {
        let from_guest = w.say_in(room, w.guest, "@ai-one hi").await;
        refused(w.answer_in(room, &w.one, &from_guest, "Hello").await, "guest");
        let leaver = w.state.wdb.create_user("leaver", None, "x").await.unwrap();
        let from_leaver = w.say_in(room, leaver, "@ai-one hi").await;
        w.state.wdb.delete_user(leaver).await.unwrap();
        refused(w.answer_in(room, &w.one, &from_leaver, "Hello").await, "no longer exists");
        assert_eq!(w.bot_posts(room).await, 0);
        let from_member = w.say_in(room, w.member, "@ai-one hi").await;
        w.answer_in(room, &w.one, &from_member, "Hello").await.unwrap();
    }
    let log = w.send(Method::GET, &format!("/bot/audit?botUserId={}", w.one.id), &w.person(w.owner), Value::Null).await.1;
    assert!(log["entries"].as_array().unwrap().iter().any(|entry| entry["event"] == "post_refused" && entry["reason"].as_str().unwrap().contains("guest")), "{log}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_ai_answers_an_ai_once_also_when_it_tries_at_the_same_moment() {
    let w = world().await;
    let called = w.say(w.member, "@ai-one please").await;
    let first = w.answer(&w.one, &called, "@ai-two yes?").await.unwrap();
    w.answer(&w.two, &first, "Yes").await.unwrap();
    refused(w.answer(&w.two, &first, "And also").await, ANSWERED);
    assert_eq!(w.bot_posts(&w.room).await, 2);
    let again = w.say(w.member, "@ai-one once more").await;
    let second = w.answer(&w.one, &again, "@ai-two and now?").await.unwrap();
    let tries = futures::future::join_all((0..8).map(|_| w.answer(&w.two, &second, "Yes"))).await;
    assert_eq!(tries.iter().filter(|answer| answer.is_ok()).count(), 1);
    assert_eq!(w.bot_posts(&w.room).await, 4);
}

/// "I am on it", and later the answer; or a long answer in parts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bot_follows_up_on_a_persons_call_a_few_times() {
    let w = world().await;
    let unmarked = w.new_room("Unmarked", ChannelKind::Text).await;
    for room in [&w.room, &unmarked] {
        let called = w.say_in(room, w.member, "@ai-one @ai-two please").await;
        for part in ["I am on it", "Part one", "Part two", "Part three", "Done"] {
            w.answer_in(room, &w.one, &called, part).await.unwrap();
        }
        refused(w.answer_in(room, &w.one, &called, "And also").await, ANSWERED);
        assert_eq!(w.ask(room, &w.one, &called).await.1["allowed"], json!(false));
        w.answer_in(room, &w.two, &called, "Me too").await.unwrap();
        assert_eq!(w.bot_posts(room).await, 6);
    }
    w.limits(100, 100, 600, 600).await;
    let again = w.say(w.member, "@ai-one once more").await;
    let tries = futures::future::join_all((0..12).map(|_| w.answer(&w.one, &again, "Yes"))).await;
    assert_eq!(tries.iter().filter(|answer| answer.is_ok()).count(), 5, "{tries:?}");
}

/// The first answer to a person is always taken. What follows it keeps to the owner's
/// limits, so it is no way round them.
#[tokio::test]
async fn follow_ups_keep_to_the_limits_and_count_in_the_conversation() {
    let w = world().await;
    let more = w.new_room("More talk", ChannelKind::Text).await;
    for (server, why) in [(100, "too often in this room"), (2, "too often; wait a minute")] {
        w.limits(100, 100, 2, server).await;
        let room = if server == 2 { &more } else { &w.room };
        let called = w.say_in(room, w.member, "@ai-one please").await;
        w.answer_in(room, &w.one, &called, "I am on it").await.unwrap();
        if server != 2 { w.answer_in(room, &w.one, &called, "Done").await.unwrap(); }
        refused(w.answer_in(room, &w.one, &called, "And also").await, why);
        let next = w.say_in(room, w.member, "@ai-one please").await;
        w.answer_in(room, &w.one, &next, "Of course").await.unwrap();
    }

    // Two follow-ups and an AI's answer make four posts, and that ends it for both.
    w.limits(4, 100, 600, 600).await;
    let called = w.say(w.member, "@ai-one talk with ai-two").await;
    let mut parts = vec![];
    for _ in 0..3 {
        parts.push(w.answer(&w.one, &called, "@ai-two hm").await.unwrap());
    }
    let last = w.answer(&w.two, &parts[0], "@ai-one hm").await.unwrap();
    refused(w.answer(&w.two, &parts[1], "Hm").await, TOO_LONG);
    refused(w.answer(&w.one, &last, "Hm").await, TOO_LONG);
    refused(w.answer(&w.one, &called, "@ai-two hm").await, TOO_LONG);

    // They are posts without a person like any other.
    w.limits(100, 3, 600, 600).await;
    let called = w.say(w.member, "@ai-one talk with ai-two").await;
    let mut last = String::new();
    for _ in 0..3 {
        last = w.answer(&w.one, &called, "@ai-two hm").await.unwrap();
    }
    refused(w.answer(&w.two, &last, "Hm").await, WAIT);
}

#[tokio::test]
async fn an_answer_that_is_not_stored_can_be_tried_again() {
    let w = world().await;
    w.limits(100, 100, 2, 100).await;
    let called = w.say(w.member, "@ai-one hi").await;
    let first = w.answer(&w.one, &called, "@ai-two hi").await.unwrap();
    room_placement::place(&w.state.wdb, &w.room, "another-node").await;
    for _ in 0..3 {
        let (status, body) = w.send(Method::POST, "/bot/send-message", &w.two.key, json!({"channel_id": w.room, "content": "Hi", "replyTo": first})).await;
        assert!(status != StatusCode::OK && !body.to_string().contains(ANSWERED), "{status} {body}");
    }
    room_placement::place(&w.state.wdb, &w.room, "test").await;
    w.answer(&w.two, &first, "Hi").await.unwrap();
}

/// The place must not come back when the message was stored after all.
#[tokio::test]
async fn hanging_up_during_an_answer_does_not_free_its_place() {
    let w = world().await;
    let called = w.say(w.member, "@ai-one hi").await;
    let from_ai = w.answer(&w.one, &called, "@ai-two hi").await.unwrap();
    let held = w.state.retention_policy_lock.write().await;
    assert!(tokio::time::timeout(Duration::from_millis(300), w.answer(&w.two, &from_ai, "Hello")).await.is_err());
    drop(held);
    for _ in 0..100 {
        if w.bot_posts(&w.room).await > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    refused(w.answer(&w.two, &from_ai, "Hello again").await, ANSWERED);
    assert_eq!(w.bot_posts(&w.room).await, 2);
}

// ── Where AIs answer each other ─────────────────────────────────────────────

#[tokio::test]
async fn two_ais_talk_in_an_ai_space_until_a_person_has_to_call_again() {
    let w = world().await;
    let called = w.say(w.member, "@ai-one talk with ai-two").await;
    let (posts, why) = w.talk(&w.room, called).await;
    assert_eq!((posts, w.bot_posts(&w.room).await), (10, 10));
    assert!(why.contains(TOO_LONG), "{why}");
    let again = w.say(w.member, "@ai-one go on").await;
    w.answer(&w.one, &again, "Gladly").await.unwrap();
}

#[tokio::test]
async fn no_other_room_lets_an_ai_answer_an_ai() {
    let w = world().await;
    let unmarked = w.new_room("Unmarked", ChannelKind::Text).await;
    let human = w.new_room("People", ChannelKind::Text).await;
    let group = w.new_room("Group", ChannelKind::GroupDm).await;
    let dm = format!("dm-user-{}-user-{}", w.one.id, w.two.id);
    w.state.wdb.create_dm_channel(&dm, "DM", Some(&[format!("user-{}", w.one.id), format!("user-{}", w.two.id)]), w.one.id as i64).await.unwrap();
    // Even with a mark that should not be there.
    for room in [&group, &dm] {
        w.mark(room, Some(SpaceMode::Ai));
    }
    let voice = w.new_room("Marked voice room", ChannelKind::Voice).await;
    w.mark(&voice, Some(SpaceMode::Ai));
    let inside = w.new_room("Inside it", ChannelKind::Text).await;
    w.state.wdb.update_channel(&inside, &json!({"parent_id": voice}), w.owner).await.unwrap();

    for (room, why) in [(&unmarked, NOT_MARKED), (&inside, NOT_MARKED), (&group, "Only a person"), (&dm, "Only a person")] {
        let from_ai = w.say_in(room, w.one.id, "@ai-two hi").await;
        refused(w.answer_in(room, &w.two, &from_ai, "Hi").await, why);
        assert_eq!(w.bot_posts(room).await, 1);
    }
    // The server-wide choice is not a mark either, not even when the owner saved it.
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_default(SpaceMode::Human, 1, 1).with_default(SpaceMode::Ai, 1, 2)).unwrap();
    let from_ai = w.say_in(&unmarked, w.one.id, "@ai-two hi").await;
    refused(w.answer_in(&unmarked, &w.two, &from_ai, "Hi").await, NOT_MARKED);
    // A person still calls an AI there, and in a human space nobody does.
    let from_person = w.say_in(&unmarked, w.member, "@ai-two hi").await;
    w.answer_in(&unmarked, &w.two, &from_person, "Hi").await.unwrap();
    w.mark(&human, Some(SpaceMode::Human));
    let from_ai = w.say_in(&human, w.one.id, "@ai-two hi").await;
    assert!(w.answer_in(&human, &w.two, &from_ai, "Hi").await.is_err());
    assert_eq!(w.bot_posts(&human).await, 1);
}

#[tokio::test]
async fn a_person_can_stop_it_at_the_next_call() {
    let w = world().await;
    let start = || async {
        let called = w.say(w.member, "@ai-one hi").await;
        w.answer(&w.one, &called, "@ai-two hi").await.unwrap()
    };
    let last = start().await;
    assert_eq!(w.save("bot_wake", json!({"ownerBotsWakeEachOther": false})).await.0, StatusCode::OK);
    refused(w.answer(&w.two, &last, "Hi").await, "turned off");
    assert_eq!(w.save("bot_wake", json!({"ownerBotsWakeEachOther": true})).await.0, StatusCode::OK);
    w.mark(&w.room, None);
    refused(w.answer(&w.two, &last, "Hi").await, NOT_MARKED);
    w.mark(&w.room, Some(SpaceMode::Ai));
    w.answer(&w.two, &last, "Hi").await.unwrap();

    let last = start().await;
    assert_eq!(w.save("bots_paused", json!({"paused": true})).await.0, StatusCode::OK);
    refused(w.answer(&w.two, &last, "Hi").await, "paused");
    std::fs::remove_file(w.dir.path().join("admin_policies.json")).unwrap();
    w.state.wdb.remove_channel_member(&w.room, w.two.id).await.unwrap();
    assert!(w.answer(&w.two, &last, "Hi").await.is_err());
    assert_eq!(w.bot_posts(&w.room).await, 3);
}

// ── The four limits ─────────────────────────────────────────────────────────

#[tokio::test]
async fn the_chain_ends_even_while_people_keep_talking() {
    let w = world().await;
    w.limits(5, 100, 600, 600).await;
    let mut last = w.say(w.member, "@ai-one talk with ai-two").await;
    for turn in 0..5 {
        let (speaks, next) = if turn % 2 == 0 { (&w.one, &w.two) } else { (&w.two, &w.one) };
        last = w.answer(speaks, &last, &format!("@{} hm", next.name)).await.unwrap();
        w.say(w.member, "nice weather").await;
    }
    refused(w.answer(&w.two, &last, "Hm").await, TOO_LONG);
}

/// One call is ten answers, whoever gives them: an answer can call several AIs at once.
#[tokio::test]
async fn three_ais_give_no_more_answers_to_one_call_than_two() {
    let w = world().await;
    w.limits(10, 10, 600, 600).await;
    let id = w.state.wdb.create_user("ai-three", None, "x").await.unwrap();
    let (key, _) = w.state.bot_registry.create(id).await.unwrap();
    let three = Bot { id, name: "ai-three", key: format!("Bot {key}") };
    w.state.wdb.add_channel_member(&w.room, id, MemberRole::Member).await.unwrap();
    let mut open = std::collections::VecDeque::from([w.say(w.member, "@ai-one talk with the others").await]);
    let mut posts = 0;
    while let Some(message) = open.pop_front() {
        for bot in [&w.one, &w.two, &three] {
            if let Ok(answer) = w.answer(bot, &message, "@ai-one @ai-two @ai-three and you?").await {
                posts += 1;
                open.push_back(answer);
                w.say(w.member, "nice weather").await;
            }
        }
    }
    assert_eq!(posts, 10);
}

#[tokio::test]
async fn ais_wait_for_a_member_and_not_for_a_guest() {
    let w = world().await;
    w.limits(100, 4, 600, 600).await;
    let called = w.say(w.member, "@ai-one talk with ai-two").await;
    let (posts, why) = w.talk(&w.room, called).await;
    assert_eq!(posts, 4);
    assert!(why.contains(WAIT), "{why}");
    let messages = w.state.wdb.list_messages_typed(&w.room, 100).await.unwrap();
    let last = messages.last().unwrap().message_id.clone();
    let mut said = vec![];
    for _ in 0..3 {
        said.push(w.say(w.guest, "go on, @ai-one").await);
    }
    refused(w.answer(&w.one, &last, "Hm").await, WAIT);
    // Taking AI posts away does not make room for more.
    for message in messages.iter().skip(1).take(3) {
        w.state.wdb.delete_message(&message.message_id, w.owner).await.unwrap();
    }
    refused(w.answer(&w.one, &last, "Hm").await, WAIT);
    w.say(w.member, "go on").await;
    let next = w.answer(&w.one, &last, "@ai-two hm").await.unwrap();
    // So many guests that the member's message is out of sight.
    for _ in 0..100 {
        w.say(w.guest, "hello?").await;
    }
    refused(w.answer(&w.two, &next, "Hm").await, WAIT);
}

#[tokio::test]
async fn one_ai_posts_only_so_often_in_a_minute() {
    let w = world().await;
    let more = w.new_room("More talk", ChannelKind::Text).await;
    w.mark(&more, Some(SpaceMode::Ai));
    w.limits(100, 100, 2, 3).await;
    let called = w.say(w.member, "@ai-one talk with ai-two").await;
    let (posts, why) = w.talk(&w.room, called).await;
    // One and two have two posts each, and it is the first one's turn.
    assert_eq!(posts, 4);
    assert!(why.contains("too often in this room"), "{why}");
    let called = w.say_in(&more, w.member, "@ai-one talk with ai-two").await;
    let (posts, why) = w.talk(&more, called).await;
    assert_eq!(posts, 2);
    assert!(why.contains("too often; wait a minute"), "{why}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn answers_at_the_same_moment_cannot_share_the_last_place() {
    for (chain, floor, room, server) in [(100, 6, 600, 600), (100, 100, 6, 600), (100, 100, 600, 6)] {
        let fresh = world().await;
        fresh.limits(chain, floor, room, server).await;
        // Five calls of a member, answered by the first bot; each answer calls the second.
        let mut calls = vec![];
        for _ in 0..5 {
            let called = fresh.say(fresh.member, "@ai-one hi").await;
            calls.push(fresh.answer(&fresh.one, &called, "@ai-two hi").await.unwrap());
        }
        // The second bot has used five of its six places, or the room has.
        if floor == 100 {
            for _ in 0..5 {
                let called = fresh.say(fresh.member, "@ai-two hi").await;
                fresh.answer(&fresh.two, &called, "hi").await.unwrap();
            }
        } else {
            for n in 0..4 {
                let called = fresh.say(fresh.member, &format!("@ai-one again {n}")).await;
                fresh.answer(&fresh.one, &called, "hi").await.unwrap();
            }
            // The member's last message is followed by one answer; four more posts follow.
            for _ in 0..4 {
                fresh.say(fresh.one.id, "hm").await;
            }
        }
        let tries = futures::future::join_all(calls.iter().map(|call| fresh.answer(&fresh.two, call, "Hi"))).await;
        assert_eq!(tries.iter().filter(|answer| answer.is_ok()).count(), 1, "{floor} {room} {server}: {tries:?}");
    }
}

#[tokio::test]
async fn people_are_answered_whatever_the_limits_are() {
    let w = world().await;
    w.limits(1, 1, 1, 1).await;
    for n in 0..7 {
        let member = w.state.wdb.create_user(&format!("member-{n}"), None, "x").await.unwrap();
        w.state.wdb.add_channel_member(&w.room, member, wabidb::domain::MemberRole::Member).await.unwrap();
        let called = w.say(member, "@ai-one hi").await;
        w.answer(&w.one, &called, "Hi").await.unwrap();
    }
    // What the owner allowed without a call goes on too.
    w.unprompted(&w.two).await;
    for _ in 0..12 {
        let (status, _) = w.send(Method::POST, "/bot/send-message", &w.two.key, json!({"channel_id": w.room, "content": "The hour"})).await;
        assert_eq!(status, StatusCode::OK);
    }
    // Those posts count for an AI that answers an AI.
    let last = w.state.wdb.list_messages_typed(&w.room, 1).await.unwrap()[0].message_id.clone();
    assert!(w.answer(&w.one, &last, "Hi").await.is_err());
}

#[tokio::test]
async fn a_restart_ends_a_conversation_and_gives_no_new_run() {
    let w = world().await;
    w.limits(10, 4, 600, 600).await;
    let called = w.say(w.member, "@ai-one talk with ai-two").await;
    let first = w.answer(&w.one, &called, "@ai-two hm").await.unwrap();
    let second = w.answer(&w.two, &first, "@ai-one hm").await.unwrap();
    let w = w.restart(vec![]).await;
    refused(w.answer(&w.one, &second, "Hm").await, TOO_LONG);
    // The member's message can be answered once more, but the posts before the restart count.
    let (posts, why) = w.talk(&w.room, called).await;
    assert_eq!(posts, 2);
    assert!(why.contains(WAIT), "{why}");
}

// ── The owner's settings ────────────────────────────────────────────────────

#[tokio::test]
async fn only_the_owner_sets_the_limits_and_what_cannot_be_read_is_strict() {
    let w = world().await;
    let admin = w.state.wdb.create_user("admin", None, "x").await.unwrap();
    let w = w.restart(vec![admin as i64]).await;
    let good = json!({"chainDepth": 5, "floorPosts": 4, "roomPostsPerMinute": 2, "serverPostsPerMinute": 3});
    for uid in [admin, w.member] {
        for (key, config) in [("ai_conversation_limits", &good), ("bot_wake", &json!({"ownerBotsWakeEachOther": false}))] {
            let (status, _) = w.send(Method::POST, &format!("/admin/policies/{key}"), &w.person(uid), config.clone()).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{uid} {key}");
        }
    }
    let read = |key: &'static str| {
        let (w, admin) = (&w, w.person(admin));
        async move { w.send(Method::GET, &format!("/admin/policies/{key}"), &admin, Value::Null).await.1["config"].clone() }
    };
    let default = json!({"chainDepth": 10, "floorPosts": 10, "roomPostsPerMinute": 6, "serverPostsPerMinute": 30});
    assert_eq!((read("ai_conversation_limits").await, read("bot_wake").await), (default, json!({"ownerBotsWakeEachOther": true, "memberAisWakeOwnerBots": false})));
    for (field, value) in [("chainDepth", json!(0)), ("chainDepth", json!(101)), ("floorPosts", json!(101)), ("roomPostsPerMinute", json!(601)), ("serverPostsPerMinute", json!(-1)), ("floorPosts", json!(1.5)), ("floorPosts", json!("4")), ("more", json!(1))] {
        let mut bad = good.clone();
        bad[field] = value;
        assert_eq!(w.save("ai_conversation_limits", bad).await.0, StatusCode::BAD_REQUEST, "{field}");
    }
    for bad in [json!({}), json!({"chainDepth": 5})] {
        assert_eq!(w.save("ai_conversation_limits", bad).await.0, StatusCode::BAD_REQUEST);
    }
    for bad in [json!({}), json!({"ownerBotsWakeEachOther": "yes"}), json!({"ownerBotsWakeEachOther": true, "guestsWakeBots": true})] {
        assert_eq!(w.save("bot_wake", bad).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(w.save("ai_conversation_limits", good.clone()).await.0, StatusCode::OK);
    let saved = read("ai_conversation_limits").await;
    assert_eq!((&saved["floorPosts"], &saved["changedBy"]), (&json!(4), &json!(w.owner)));

    // A damaged value closes; a value of the other setting does not.
    let file = w.dir.path().join("admin_policies.json");
    let called = w.say(w.member, "@ai-one hi").await;
    let last = w.answer(&w.one, &called, "@ai-two hi").await.unwrap();
    for (damaged, why) in [
        (json!({"ai_conversation_limits": {"chainDepth": 5}}), TOO_LONG),
        (json!({"ai_conversation_limits": [5, 4, 2, 3]}), TOO_LONG),
        (json!({"bot_wake": {"ownerBotsWakeEachOther": "true"}}), "turned off"),
        (json!({"bot_wake": null}), "turned off"),
    ] {
        std::fs::write(&file, damaged.to_string()).unwrap();
        refused(w.answer(&w.two, &last, "Hi").await, why);
    }
    std::fs::remove_file(&file).unwrap();
    w.answer(&w.two, &last, "Hi").await.unwrap();
}

// ── Asking first ────────────────────────────────────────────────────────────

#[tokio::test]
async fn asking_first_says_what_the_answer_would_get_and_takes_nothing() {
    let w = world().await;
    let human = w.new_room("People", ChannelKind::Text).await;
    w.mark(&human, Some(SpaceMode::Human));
    let unmarked = w.new_room("Unmarked", ChannelKind::Text).await;
    let same = |room: String, bot: &'static str, to: String| {
        let w = &w;
        async move {
            let bot = if bot == "one" { &w.one } else { &w.two };
            let (status, said) = w.ask(&room, bot, &to).await;
            assert_eq!(status, StatusCode::OK, "{said}");
            let answer = w.answer_in(&room, bot, &to, "@ai-one @ai-two hm").await;
            assert_eq!(said["allowed"], answer.is_ok(), "{said} {answer:?}");
            assert_eq!(said["reason"].as_str(), answer.as_ref().err().map(String::as_str));
            answer
        }
    };
    for room in [&human, &unmarked] {
        let from_ai = w.say_in(room, w.one.id, "@ai-two hi").await;
        assert!(same(room.clone(), "two", from_ai).await.is_err());
    }
    let room = || w.room.clone();
    refused(same(room(), "one", "none".into()).await, "not in this channel");
    let plain = w.say(w.member, "hi").await;
    refused(same(room(), "one", plain).await, "@-mention");
    let from_guest = w.say(w.guest, "@ai-one hi").await;
    refused(same(room(), "one", from_guest).await, "guest");

    let called = w.say(w.member, "@ai-one hi").await;
    // Fifty questions use up neither the answer nor a budget of one.
    w.limits(100, 100, 1, 100).await;
    for _ in 0..40 {
        assert_eq!(w.ask(&w.room, &w.one, &called).await.1, json!({"allowed": true, "reason": null}));
    }
    let first = same(room(), "one", called.clone()).await.unwrap();
    // What follows a first answer is held to the budget.
    refused(same(room(), "one", called).await, "too often in this room");
    let last = same(room(), "two", first.clone()).await.unwrap();
    refused(same(room(), "two", first).await, ANSWERED);
    refused(same(room(), "one", last.clone()).await, "too often in this room");
    w.limits(100, 100, 100, 1).await;
    refused(same(room(), "one", last.clone()).await, "too often; wait");
    w.limits(100, 2, 100, 100).await;
    refused(same(room(), "one", last.clone()).await, WAIT);
    w.limits(2, 100, 100, 100).await;
    refused(same(room(), "one", last.clone()).await, TOO_LONG);
    let log = w.send(Method::GET, &format!("/bot/audit?botUserId={}&limit=1000", w.one.id), &w.person(w.owner), Value::Null).await.1;
    assert_eq!(log["entries"].as_array().unwrap().len(), 9, "only posts are written down: {log}");

    assert_eq!(w.ask(&w.room, &Bot { id: w.member, name: "", key: w.person(w.member) }, &last).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn asking_first_has_its_own_limit_and_never_waits_for_messages() {
    let w = world().await;
    let called = w.say(w.member, "@ai-one hi").await;
    {
        let _held = w.state.retention_policy_lock.write().await;
        let asked = tokio::time::timeout(Duration::from_secs(1), w.ask(&w.room, &w.one, &called)).await;
        assert_eq!(asked.expect("it waited for the message lock").0, StatusCode::OK);
    }
    for _ in 1..60 {
        assert_eq!(w.ask(&w.room, &w.one, &called).await.0, StatusCode::OK);
    }
    assert_eq!(w.ask(&w.room, &w.one, &called).await.0, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(w.ask(&w.room, &w.two, &called).await.0, StatusCode::OK);
    w.answer(&w.one, &called, "Hi").await.unwrap();
}

#[tokio::test]
async fn asking_first_says_when_the_bot_is_timed_out_or_muted() {
    let w = world().await;
    let called = w.say(w.member, "@ai-one @ai-two hi").await;
    let end = chrono::Utc::now().timestamp() as u64 + 600;
    let blacklist = w.state.get_blacklist().await.unwrap();
    blacklist.restrict_channel(&w.room, w.one.id as i64, "test", Some(end)).await.unwrap();
    w.state.wdb.mute_user(&w.room, w.owner, w.two.id, i64::MAX).await.unwrap();
    for (bot, why) in [(&w.one, "Bot is timed out in this channel"), (&w.two, wabi_server::channel_access::READ_ONLY_TEXT)] {
        let (status, said) = w.ask(&w.room, bot, &called).await;
        assert_eq!(status, StatusCode::OK, "{said}");
        assert_eq!(said["allowed"], json!(false));
        let answer = w.answer(bot, &called, "Hi").await;
        assert_eq!(said["reason"].as_str(), answer.as_ref().err().map(String::as_str));
        refused(answer, why);
    }
}

// ── Reading what is new ─────────────────────────────────────────────────────

#[tokio::test]
async fn a_reader_can_go_on_from_a_message_and_sees_who_is_an_ai() {
    let w = world().await;
    let mut said = vec![];
    for n in 1..=5 {
        said.push(w.say(w.member, &format!("m{n}")).await);
    }
    w.say(w.one.id, "b1").await;
    let elsewhere = w.new_room("Elsewhere", ChannelKind::Text).await;
    let other = w.say_in(&elsewhere, w.member, "x").await;
    let read = |who: String, query: String| {
        let w = &w;
        async move { w.send(Method::GET, &format!("/messages/{}{query}", w.room), &who, Value::Null).await }
    };
    let texts = |page: &Value| page["messages"].as_array().unwrap().iter().map(|m| (m["content"].as_str().unwrap().to_owned(), m["author_is_bot"] == true)).collect::<Vec<_>>();
    let human = |text: &str| (text.to_owned(), false);
    let (_, page) = read(w.one.key.clone(), format!("?after={}&limit=2", said[1])).await;
    assert_eq!((texts(&page), &page["has_more"]), (vec![human("m3"), human("m4")], &json!(true)));
    let (_, page) = read(w.one.key.clone(), format!("?after={}&limit=2", said[3])).await;
    assert_eq!((texts(&page), &page["has_more"]), (vec![human("m5"), ("b1".into(), true)], &json!(false)));
    // The whole of it is as before, also for a person.
    let (_, page) = read(w.person(w.member), String::new()).await;
    assert_eq!((texts(&page).len(), &page["has_more"]), (6, &json!(false)));

    let missing = read(w.one.key.clone(), "?after=none".into()).await;
    assert_eq!(missing.0, StatusCode::NOT_FOUND);
    assert_eq!(read(w.one.key.clone(), format!("?after={other}")).await, missing);
    for limit in ["0", "101"] {
        assert_eq!(read(w.one.key.clone(), format!("?limit={limit}")).await.0, StatusCode::BAD_REQUEST);
    }
    // Written while the room was a human space: hidden from AIs, also as the place to read on from.
    w.mark(&w.room, Some(SpaceMode::Human));
    let now = chrono::Utc::now().timestamp_micros() + 1;
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&w.room, &[], Some(SpaceMode::Ai), 1, now)).unwrap();
    assert_eq!(read(w.one.key.clone(), format!("?after={}", said[1])).await, missing);
    assert_eq!(read(w.person(w.member), format!("?after={}", said[1])).await.1["messages"].as_array().unwrap().len(), 4);
}

/// People in the room are not held up by the reading an AI's answer needs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_person_posts_without_waiting_while_ais_are_busy() {
    let w = world().await;
    w.limits(100, 100, 600, 600).await;
    for n in 0..100 {
        w.say(w.member, &format!("line {n}")).await;
    }
    let called = w.say(w.member, "@ai-one hi").await;
    let from_ai = w.answer(&w.one, &called, "@ai-two hi").await.unwrap();
    let person = w.person(w.member);
    let busy = futures::future::join_all((0..200).map(|_| w.answer(&w.two, &from_ai, "Hi")));
    let send = async {
        let started = std::time::Instant::now();
        let (status, _) = w.send(Method::POST, "/messages", &person, json!({"channel_id": w.room, "content": "still here"})).await;
        (status, started.elapsed())
    };
    let (_, (status, took)) = tokio::join!(busy, send);
    assert_eq!(status, StatusCode::OK);
    assert!(took < Duration::from_secs(5), "{took:?}");
}

#[tokio::test]
async fn what_an_ai_posts_counts_with_what_its_account_writes_in_an_hour() {
    let w = world().await;
    let called = w.say(w.member, "@ai-one @ai-two please").await;
    w.state.message_budget.write_for_tests(w.one.id, 50_000_000);
    let post = async |bot: &Bot| w.send(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": w.room, "content": "Hello", "replyTo": called})).await;
    let (status, answer) = post(&w.one).await;
    assert_eq!((status, &answer["code"]), (StatusCode::TOO_MANY_REQUESTS, &json!("too_much_written")), "{answer}");
    assert_eq!(post(&w.two).await.0, StatusCode::OK);
    // The refused answer did not use up its turn.
    w.state.message_budget.pass_an_hour_for_tests();
    assert_eq!(post(&w.one).await.0, StatusCode::OK);
}
