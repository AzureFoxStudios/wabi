//! Attacks of an independent review on the sign-in of members' own AIs. A test that fails proves a
//! defect; one that passes shows that a defence holds.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Method, Request},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use member_ai_world::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, member_ai_wake::NOT_FOR_PEOPLE};
use wabidb::engine::wabi_store::WabiStore;

const ORIGIN: &str = "https://wabi.example";
const BACK: &str = "http://127.0.0.1:36085/callback";

/// The whole app, `/mcp` included, over the same server.
struct Web(Router);

impl Web {
    fn of(w: &World) -> Self {
        Self(build_app_router(w.state.clone()))
    }
    async fn send(&self, method: Method, path: &str, headers: &[(&str, &str)], kind: &str, body: String) -> (u16, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", kind);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut request = request.body(Body::from(body)).unwrap();
        static CALLER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let caller = CALLER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let address = std::net::Ipv4Addr::from(u32::from(std::net::Ipv4Addr::new(127, 1, 0, 0)) + caller % 60_000);
        request.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from((address, 9))));
        let response = self.0.clone().oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }
    async fn json(&self, path: &str, who: &str, proof: Option<&str>, body: Value) -> (u16, Value) {
        let mut headers = vec![("authorization", who)];
        headers.extend(proof.map(|proof| ("x-stepup-token", proof)));
        self.send(Method::POST, path, &headers, "application/json", body.to_string()).await
    }
    async fn form(&self, path: &str, fields: &[(&str, &str)]) -> (u16, Value) {
        let body = reqwest::Url::parse_with_params("http://x/", fields).unwrap().query().unwrap().to_owned();
        self.send(Method::POST, path, &[], "application/x-www-form-urlencoded", body).await
    }
    async fn client(&self, id: &str) -> String {
        let (status, made) = self.json(&format!("/mcp/{id}/register"), "", None, json!({"client_name": "Codex", "redirect_uris": [BACK]})).await;
        assert_eq!(status, 201, "{made}");
        made["client_id"].as_str().unwrap().to_owned()
    }
    async fn page(&self, w: &World, id: &str, client: &str, who: u64) -> (u16, Value) {
        self.json(&format!("/api/ai-connections/{id}/review"), &w.person(who), None, request(id, client)).await
    }
    async fn allow(&self, w: &World, id: &str, client: &str, who: u64, proof: Option<String>) -> (u16, Value) {
        self.json(&format!("/api/ai-connections/{id}/allow"), &w.person(who), proof.as_deref(), request(id, client)).await
    }
    async fn redeem(&self, id: &str, client: &str, code: &str) -> (u16, Value) {
        self.form(&format!("/mcp/{id}/token"), &[
            ("grant_type", "authorization_code"), ("client_id", client), ("code", code), ("code_verifier", &"v".repeat(43)), ("redirect_uri", BACK),
        ]).await
    }
    async fn renew(&self, id: &str, client: &str, tokens: &Value) -> (u16, Value) {
        self.form(&format!("/mcp/{id}/token"), &[("grant_type", "refresh_token"), ("client_id", client), ("refresh_token", tokens["refresh_token"].as_str().unwrap())]).await
    }
    async fn tool(&self, app: &App, name: &str, args: Value) -> Result<Value, String> {
        let bearer = format!("Bearer {}", app.tokens["access_token"].as_str().unwrap());
        let call = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}});
        let (status, reply) = self.json(&format!("/mcp/{}", app.id), &bearer, None, call).await;
        if status != 200 {
            return Err(format!("{status}"));
        }
        let text = reply["result"]["content"][0]["text"].as_str().unwrap().to_owned();
        if reply["result"]["isError"] == true { Err(text) } else { Ok(serde_json::from_str(&text).unwrap()) }
    }
    async fn rooms(&self, app: &App) -> Vec<String> {
        let rooms = self.tool(app, "list_rooms", json!({})).await.unwrap();
        rooms["items"].as_array().unwrap().iter().map(|room| room["roomId"].as_str().unwrap().to_owned()).collect()
    }
}

/// One app that is signed in.
struct App {
    id: String,
    client: String,
    tokens: Value,
}

fn request(id: &str, client: &str) -> Value {
    json!({
        "client_id": client, "redirect_uri": BACK, "response_type": "code", "state": "s",
        "code_challenge": URL_SAFE_NO_PAD.encode(Sha256::digest("v".repeat(43))), "code_challenge_method": "S256",
        "resource": format!("{ORIGIN}/mcp/{id}"),
    })
}

fn code(answer: &Value) -> String {
    let url = reqwest::Url::parse(answer["returnUrl"].as_str().unwrap()).unwrap();
    url.query_pairs().find(|(key, _)| key == "code").unwrap().1.into_owned()
}

async fn connect(w: &World, who: u64, bot: u64, app: &str) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/connect", None, json!({"botUserId": bot, "app": app, "origin": ORIGIN})).await
}

/// An approved AI as it really is: nobody has its key.
async fn approved(w: &World, keeper: u64, name: &str, rooms: &[&str]) -> Bot {
    let (_, request) = ask(w, keeper, name).await;
    let (status, made) = approve(w, &request).await;
    assert_eq!(status, 200, "{made}");
    let id = made["botUserId"].as_u64().unwrap();
    for room in rooms {
        w.join(room, id).await;
    }
    Bot { id, key: String::new() }
}

async fn address(w: &World, keeper: u64, bot: &Bot, app: &str) -> String {
    let (status, made) = connect(w, keeper, bot.id, app).await;
    assert_eq!(status, 200, "{made}");
    made["id"].as_str().unwrap().to_owned()
}

async fn sign_in(w: &World, web: &Web, keeper: u64, bot: &Bot, app: &str) -> App {
    let id = address(w, keeper, bot, app).await;
    let client = web.client(&id).await;
    let (status, answer) = web.allow(w, &id, &client, keeper, Some(stepup(w, keeper, 0))).await;
    assert_eq!(status, 200, "{answer}");
    let (status, tokens) = web.redeem(&id, &client, &code(&answer)).await;
    assert_eq!(status, 200, "{tokens}");
    App { id, client, tokens }
}

/// The same files in a new server. The whole app holds its server until the test ends, so the
/// files are copied instead of opened again.
async fn on_a_copy(w: World) -> World {
    fn copy(from: &std::path::Path, to: &std::path::Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().map(Result::unwrap) {
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() { copy(&entry.path(), &target) } else { std::fs::copy(entry.path(), target).map(|_| ()).unwrap() }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    copy(w.dir.path(), dir.path());
    let mut config = w.state.config.clone();
    config.data_dir = dir.path().to_string_lossy().into_owned();
    config.uploads_dir = dir.path().join("uploads").to_string_lossy().into_owned();
    config.blacklist_file = dir.path().join("blacklist").to_string_lossy().into_owned();
    let state = std::sync::Arc::new(wabi_server::state::AppState::new(config).await.unwrap());
    *state.owner_user_id.write().await = Some(w.owner as i64);
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    World { dir, state, app, ..w }
}

async fn set_wake(w: &World, who: u64, bot: &Bot, own: bool, people: bool, others: bool) -> u16 {
    post(w, &w.person(who), "/bot/member-ai/wake", None, json!({"botUserId": bot.id, "myOtherAis": own, "people": people, "otherMembersAis": others})).await.0
}

async fn place(w: &World, who: u64, bot: &Bot, room: &str, allow: bool) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/channel-access", None, json!({"botUserId": bot.id, "channelId": room, "allow": allow})).await
}

async fn metadata(web: &Web, id: &str, host: &str) -> (u16, Value) {
    web.send(Method::GET, &format!("/.well-known/oauth-authorization-server/mcp/{id}"), &[("host", host)], "", String::new()).await
}

/// SECURITY-MODEL and the plan: "A guest never calls it", "whatever is set".
#[tokio::test]
async fn a_guest_never_calls_it_whatever_is_set() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let guest = w.guest("Guest_x", &room).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let open = json!({"botUserId": hers.id, "channelId": room, "allow": true});
    assert_eq!(w.call(Method::POST, "/bot/unprompted", &w.person(w.owner), open).await.0, 200);
    let (status, why) = answers(&w, &hers, "robin", guest, &room).await;
    assert!(status == 403 && why.to_string().contains(NOT_FOR_PEOPLE), "closed to people: {why}");
    assert_eq!(set_wake(&w, w.hana, &hers, true, true, false).await, 200);
    let (status, sent) = answers(&w, &hers, "robin", guest, &room).await;
    assert_eq!(status, 403, "the AI answered a guest: {sent}");
}

/// The usual small server is opened at its address in the home network.
#[tokio::test]
async fn a_strange_address_is_not_served_in_a_home_network() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[]).await;
    let strange = json!({"botUserId": hers.id, "app": "codex", "origin": "https://elsewhere.example"});
    let id = post(&w, &w.person(w.hana), "/bot/member-ai/connect", None, strange).await.1["id"].as_str().unwrap().to_owned();
    assert_eq!(metadata(&web, &id, "wabi.example").await.0, 404);
    let mut served = vec![];
    for host in ["192.168.1.4:3001", "localhost:3001", "wabi:3001"] {
        let (status, body) = metadata(&web, &id, host).await;
        if status == 200 {
            served.push(format!("{host} sends an app to {}", body["authorization_endpoint"]));
        }
    }
    assert!(served.is_empty(), "{served:#?}");
}

/// A keeper sends their AI after a message id and reads in the log whether it exists in a room closed to them.
#[tokio::test]
async fn the_log_does_not_tell_whether_a_message_elsewhere_exists() {
    let w = world().await;
    let web = Web::of(&w);
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let secret = chat_room(&w, "Secret", &[w.admin]).await;
    let there = w.state.wdb.send_message(&secret, w.admin, "hello", false, &[]).await.unwrap();
    let nowhere = format!("msg_{}", uuid::Uuid::new_v4().simple());
    let hers = approved(&w, w.hana, "robin", &[&room]).await;
    let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
    let mut answers = vec![];
    for id in [&there, &nowhere] {
        answers.push(web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": id, "text": "Hi."})).await.unwrap_err());
    }
    assert_eq!(answers[0], answers[1], "the tool itself tells nothing");
    let (_, log) = w.call(Method::GET, &format!("/bot/member-ai/audit?botUserId={}", hers.id), &w.person(w.hana), Value::Null).await;
    let named: Vec<bool> = log["entries"].as_array().unwrap().iter().filter(|line| line["event"] == "post_refused").map(|line| line["replyTo"].is_string()).collect();
    assert_eq!(named.len(), 2, "{log}");
    assert_eq!(named[0], named[1], "{log}");
}

/// The plan: `lastUsedAt` says when a program last worked as the AI.
#[tokio::test]
async fn a_paused_ai_was_not_used() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
    let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200);
    let last = async || w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.hana), Value::Null).await.1["requests"][0]["lastUsedAt"].clone();
    let before = last().await;
    assert!(web.tool(&app, "list_rooms", json!({})).await.unwrap_err().contains("paused"));
    assert_eq!(last().await, before);
}

/// With the request file gone or older at a start, `ai_connections.json` still says whose the AI is (`@`).
#[tokio::test]
async fn after_a_start_without_the_file_the_owner_gets_no_key_for_it() {
    let w = world().await;
    let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
    let web = Web::of(&w);
    let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
    web.tool(&app, "message_my_person", json!({"text": "A private word."})).await.unwrap();
    assert_eq!(w.proven(Method::POST, "/bot/rotate", json!({"botUserId": hers.id})).await.0, 409);
    std::fs::remove_file(w.file(FILE)).unwrap();
    let w = on_a_copy(w).await;
    let (status, made) = w.proven(Method::POST, "/bot/rotate", json!({"botUserId": hers.id})).await;
    if status == 200 {
        let key = format!("Bot {}", made["botToken"].as_str().unwrap());
        let chats = w.state.wdb.list_channels(Some(hers.id)).await.unwrap();
        let chat = chats.iter().find(|chat| chat.channel_id.starts_with("dm-")).unwrap();
        let (read, said) = w.call(Method::GET, &format!("/messages/{}", chat.channel_id), &key, Value::Null).await;
        panic!("the owner has a key, and with it the private chat: {read} {said}");
    }
}

/// Codes, clients, proofs and connections of two keepers in every combination.
#[tokio::test]
async fn nothing_of_one_keeper_opens_the_ai_of_another() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
    let his = approved(&w, w.milo, "wren", &[&w.project]).await;
    let (a, b) = (address(&w, w.hana, &hers, "codex").await, address(&w, w.milo, &his, "codex").await);
    let (ca, cb) = (web.client(&a).await, web.client(&b).await);
    // Milo's client at Hana's address, his proof for her, her proof for him.
    assert_eq!(web.allow(&w, &a, &cb, w.hana, Some(stepup(&w, w.hana, 0))).await.0, 400);
    assert_eq!(web.allow(&w, &a, &ca, w.hana, Some(stepup(&w, w.milo, 0))).await.0, 401);
    assert_eq!(web.allow(&w, &a, &ca, w.milo, Some(stepup(&w, w.hana, 0))).await.0, 404);
    assert_eq!(connect(&w, w.milo, hers.id, "codex").await.0, 404);
    // His own approval at her address, and with her client.
    for (at, client) in [(&a, &ca), (&a, &cb), (&b, &ca)] {
        let mine = web.allow(&w, &b, &cb, w.milo, Some(stepup(&w, w.milo, 0))).await.1;
        let (status, answer) = web.redeem(at, client, &code(&mine)).await;
        assert!(status == 400 && answer["access_token"].is_null(), "{answer}");
    }
    let mine = web.allow(&w, &b, &cb, w.milo, Some(stepup(&w, w.milo, 0))).await.1;
    let used = code(&mine);
    let tokens = web.redeem(&b, &cb, &used).await.1;
    assert_eq!(web.redeem(&b, &cb, &used).await.0, 400, "a code works once");
    assert_eq!(web.tool(&App { id: a.clone(), client: ca.clone(), tokens: tokens.clone() }, "list_rooms", json!({})).await.unwrap_err(), "401");
    assert_eq!(web.renew(&a, &ca, &tokens).await.0, 400);
    // The keeper's own id in somebody else's connection list and disconnect.
    let end = json!({"botUserId": his.id, "connectionId": a});
    assert_eq!(post(&w, &w.person(w.milo), "/bot/member-ai/disconnect", None, end).await.0, 404);
    // A key of a bot is no person.
    let plain = w.bot("helper", &[]).await;
    assert_eq!(web.json(&format!("/api/ai-connections/{a}/allow"), &plain.key, Some(&stepup(&w, w.hana, 0)), request(&a, &ca)).await.0, 403);
    let log = std::fs::read_to_string(w.file("bot_audit.jsonl")).unwrap();
    assert!(!log.contains(&used) && !log.contains(tokens["access_token"].as_str().unwrap()));
}

/// The keeper has not accepted the server's rules: their AI writes nothing, also through the app.
#[tokio::test]
async fn rules_hold_for_the_keeper_also_through_the_app() {
    let w = world().await;
    let web = Web::of(&w);
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let hers = approved(&w, w.hana, "robin", &[&w.project, &room]).await;
    let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
    let rules = json!({"text": "Be kind", "requireAckBeforePosting": true, "materialChange": true});
    let (status, saved) = w.call(Method::PUT, "/server-center/rules", &w.person(w.owner), rules).await;
    assert_eq!(status, 200, "{saved}");
    let said = w.state.wdb.send_message(&room, w.hana, "@robin hello", false, &[]).await.unwrap();
    let card = json!({"roomId": w.project, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Beans"});
    assert!(web.tool(&app, "create_card", card).await.is_err());
    assert!(web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": said, "text": "Hi."})).await.is_err());
    let (_, shown) = w.call(Method::GET, "/server-center/rules", &w.person(w.hana), Value::Null).await;
    let (status, acked) = w.call(Method::POST, "/server-center/rules/ack", &w.person(w.hana), json!({"revision": shown["rules"]["revision"]})).await;
    assert_eq!(status, 200, "{shown} {acked}");
    assert!(web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": said, "text": "Hi."})).await.is_ok());
}

/// The code is exchanged at the moment the connection ends.
#[tokio::test]
async fn a_code_that_meets_a_disconnect_gives_nothing_and_no_server_error() {
    let w = world().await;
    let web = Web::of(&w);
    let mut seen = vec![];
    for (round, keeper) in [w.hana, w.milo, w.admin, w.moderator, w.hana, w.milo, w.admin, w.moderator].into_iter().enumerate() {
        let ai = approved(&w, keeper, &format!("robin{round}"), &[&w.project]).await;
        let id = address(&w, keeper, &ai, "codex").await;
        let client = web.client(&id).await;
        let answer = web.allow(&w, &id, &client, keeper, Some(stepup(&w, keeper, 0))).await.1;
        let secret = code(&answer);
        let end = json!({"botUserId": ai.id, "connectionId": id});
        let person = w.person(keeper);
        let (tokens, ended) = tokio::join!(web.redeem(&id, &client, &secret), async {
            tokio::time::sleep(Duration::from_micros(300 * round as u64)).await;
            post(&w, &person, "/bot/member-ai/disconnect", None, end).await
        });
        assert_eq!(ended.0, 200);
        seen.push(tokens.0);
        if tokens.0 == 200 {
            let app = App { id, client, tokens: tokens.1 };
            assert_eq!(web.tool(&app, "list_rooms", json!({})).await.unwrap_err(), "404");
        }
    }
    assert!(!seen.contains(&500), "{seen:?}");
}

/// Everything at once for some seconds: nothing may wait for ever, and what ended stays ended.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn everything_at_once_does_not_stop_the_server() {
    let w = std::sync::Arc::new(world().await);
    let web = std::sync::Arc::new(Web::of(&w));
    let room = chat_room(&w, "Chat", &[w.owner, w.hana, w.milo]).await;
    let hers = std::sync::Arc::new(approved(&w, w.hana, "robin", &[&w.project, &room]).await);
    let app = std::sync::Arc::new(sign_in(&w, &web, w.hana, &hers, "codex").await);
    let other = std::sync::Arc::new(w.bot("helper", &[&room]).await);
    let until = std::time::Instant::now() + Duration::from_secs(12);
    let mut tasks = tokio::task::JoinSet::new();
    macro_rules! again {
        (|$w:ident, $web:ident, $hers:ident, $app:ident, $other:ident, $room:ident| $body:expr) => {{
            let ($w, $web, $hers, $app, $other, $room) = (w.clone(), web.clone(), hers.clone(), app.clone(), other.clone(), room.clone());
            tasks.spawn(async move {
                let mut turns = 0u32;
                while std::time::Instant::now() < until {
                    let _ = (&$w, &$web, &$hers, &$app, &$other, &$room);
                    $body;
                    turns += 1;
                }
                turns
            });
        }};
    }
    for _ in 0..3 {
        again!(|w, web, hers, app, other, room| {
            let said = w.state.wdb.send_message(&room, w.hana, "@robin hello", false, &[]).await.unwrap();
            let _ = web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": said, "text": "Hi."})).await;
            let _ = web.tool(&app, "message_my_person", json!({"text": "Hi."})).await;
            let _ = web.tool(&app, "may_i_answer", json!({"roomId": room, "messageId": said})).await;
        });
    }
    again!(|w, web, hers, app, other, room| { web.page(&w, &app.id, &app.client, w.hana).await; web.allow(&w, &app.id, &app.client, w.hana, Some(stepup(&w, w.hana, 0))).await; });
    again!(|w, web, hers, app, other, room| { set_wake(&w, w.hana, &hers, true, true, false).await; set_wake(&w, w.owner, &hers, true, false, false).await; });
    again!(|w, web, hers, app, other, room| { place(&w, w.hana, &hers, &room, false).await; place(&w, w.hana, &hers, &room, true).await; });
    again!(|w, web, hers, app, other, room| { pause(&w, w.hana, &hers, true).await; pause(&w, w.hana, &hers, false).await; });
    again!(|w, web, hers, app, other, room| { w.proven(Method::POST, "/bot/rotate", json!({"botUserId": other.id})).await; });
    again!(|w, web, hers, app, other, room| { w.call(Method::POST, "/auth/logout", &w.person(w.milo), json!({})).await; });
    again!(|w, web, hers, app, other, room| { connect(&w, w.hana, hers.id, "codex").await; });
    again!(|w, web, hers, app, other, room| { w.call(Method::GET, &format!("/bot/member-ai/audit?botUserId={}", hers.id), &w.person(w.hana), Value::Null).await; });
    again!(|w, web, hers, app, other, room| {
        w.proven(Method::POST, "/admin/policies/member_ai_placement", json!({"membersMayPlace": false})).await;
        w.proven(Method::POST, "/admin/policies/member_ai_placement", json!({"membersMayPlace": true})).await;
    });
    let done = tokio::time::timeout(Duration::from_secs(60), async {
        let mut turns = vec![];
        while let Some(count) = tasks.join_next().await { turns.push(count.unwrap()); }
        turns
    }).await;
    let turns = done.expect("something waits for ever");
    println!("turns: {turns:?}");
    assert!(turns.iter().all(|turns| *turns > 0), "{turns:?}");
    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    assert_eq!(web.tool(&app, "list_rooms", json!({})).await.unwrap_err(), "404");
}

/// Written down in the documents: only a room ban keeps an AI out that staff took out, and the
/// owner's "no" to callers is not a lock. The owner's pause is.
#[tokio::test]
async fn a_room_ban_and_the_owners_pause_are_what_a_keeper_cannot_undo() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.admin, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let out = post(&w, &w.person(w.admin), &format!("/server-center/ai-accounts/{}/remove-from-room", hers.id), None, json!({"channelId": room, "reason": "too loud"})).await;
    assert_eq!(out.0, 200, "{out:?}");
    assert_eq!(place(&w, w.hana, &hers, &room, true).await.0, 200);
    w.state.get_blacklist().await.unwrap().restrict_channel(&room, hers.id as i64, "test", None).await.unwrap();
    assert_eq!(place(&w, w.hana, &hers, &room, true).await.0, 403);
    assert_eq!(set_wake(&w, w.owner, &hers, false, false, false).await, 200);
    assert_eq!(set_wake(&w, w.hana, &hers, true, true, true).await, 200);
    assert_eq!(pause(&w, w.owner, &hers, true).await.0, 200);
    assert_eq!(pause(&w, w.hana, &hers, false).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &room).await, 403);
}
