//! A keeper signs an app in to their own AI with Allow; nobody else can, and it ends
//! with whatever stops the AI.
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
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, member_ai, member_ai_use::SIGN_INS_PER_MINUTE};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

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

#[tokio::test]
async fn a_keeper_signs_their_ai_in_and_it_works_as_its_own_account() {
    let w = world().await;
    let web = Web::of(&w);
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let hers = approved(&w, w.hana, "robin", &[&room, &w.project]).await;
    let keys = std::fs::read(w.file("bots.json")).unwrap();
    let (status, made) = connect(&w, w.hana, hers.id, "codex").await;
    assert_eq!((status, &made["botUserId"]), (200, &json!(hers.id)), "{made}");
    let id = made["id"].as_str().unwrap();
    assert_eq!(made["url"], format!("{ORIGIN}/mcp/{id}"));
    assert_eq!(connect(&w, w.hana, hers.id, "codex").await.1["id"], made["id"], "asking again gives the same");
    let client = web.client(id).await;
    let (status, page) = web.page(&w, id, &client, w.hana).await;
    assert_eq!((status, &page["ownAi"], &page["botName"], &page["wholeServer"]), (200, &json!(true), &json!("robin"), &json!(false)), "{page}");
    assert_eq!(page["rooms"], json!(["Chat", "Garden"]));

    let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
    for answer in [&made, &page, &app.tokens] {
        assert!(!answer.to_string().contains("wbt_"), "no key is shown");
    }
    assert_eq!(std::fs::read(w.file("bots.json")).unwrap(), keys, "no key is made or changed");
    assert_eq!(web.rooms(&app).await, [room.clone(), w.project.clone()]);
    let card = web.tool(&app, "create_card", json!({"roomId": w.project, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})).await.unwrap();
    assert_eq!(card["createdByUserId"].as_u64().unwrap_or(hers.id), hers.id);
    let said = |who: u64| w.state.wdb.send_message(&room, who, "@robin hello", false, &[]);
    let (from_hana, from_milo) = (said(w.hana).await.unwrap(), said(w.milo).await.unwrap());
    let answer = |to: String| web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": to, "text": "Hello."}));
    let sent = answer(from_hana).await.unwrap();
    let stored = w.state.wdb.get_message_typed(sent["messageId"].as_str().unwrap()).await.unwrap().unwrap();
    assert_eq!(stored.author_user_id, hers.id);
    // Nobody else uses up what she pays for.
    assert!(answer(from_milo).await.unwrap_err().contains("Only this AI's keeper"));

    // The private chat with its keeper, and with nobody else.
    web.tool(&app, "message_my_person", json!({"text": "Done."})).await.unwrap();
    let chats: Vec<_> = w.state.wdb.list_channels(Some(hers.id)).await.unwrap().into_iter().filter(|c| c.channel_kind == ChannelKind::Dm).collect();
    assert_eq!(chats.len(), 1);
    assert!(chats[0].channel_id.contains(&format!("user-{}", w.hana)), "{}", chats[0].channel_id);

    let (_, mine) = w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.hana), Value::Null).await;
    assert!(mine["requests"][0]["lastUsedAt"].is_i64());
    let log: Vec<_> = w.log(hers.id).await.iter().map(|line| line["event"].as_str().unwrap().to_owned()).collect();
    for event in ["ai_connected", "ai_allowed", "card_created", "post", "post_refused"] {
        assert!(log.contains(&event.to_owned()), "{event}: {log:?}");
    }
    let file = std::fs::read_to_string(w.file("ai_connections.json")).unwrap();
    assert!(!file.contains(app.tokens["access_token"].as_str().unwrap()) && !file.contains(app.tokens["refresh_token"].as_str().unwrap()));
}

#[tokio::test]
async fn for_anybody_else_the_address_does_not_exist() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
    let guest = w.guest("Guest_x", &w.project).await;
    let id = address(&w, w.hana, &hers, "codex").await;
    let client = web.client(&id).await;
    let nowhere = "0".repeat(32);
    for who in [w.milo, w.moderator, w.admin, w.owner] {
        let missing = web.page(&w, &nowhere, &client, who).await;
        assert_eq!(missing.0, 404);
        assert_eq!(web.page(&w, &id, &client, who).await, missing, "word for word");
        // Asked before the password, with and without one.
        for proof in [None, Some(stepup(&w, who, 0)), Some(stepup(&w, w.hana, 0))] {
            assert_eq!(web.allow(&w, &id, &client, who, proof).await, missing);
        }
        assert_eq!(connect(&w, who, hers.id, "codex").await.0, 404);
        let list = format!("/bot/member-ai/connections?botUserId={}", hers.id);
        assert_eq!(w.call(Method::GET, &list, &w.person(who), Value::Null).await.0, 404);
        let end = json!({"botUserId": hers.id, "connectionId": id});
        assert_eq!(post(&w, &w.person(who), "/bot/member-ai/disconnect", None, end).await.0, 404);
    }
    // A guest and a bot learn no more about it than about any address.
    for who in [w.as_guest(guest), w.person(guest)] {
        let ask = async |id: &str| web.json(&format!("/api/ai-connections/{id}/review"), &who, None, request(id, &client)).await;
        assert_eq!(ask(&id).await.0, ask(&nowhere).await.0);
    }
    assert_eq!(connect(&w, w.owner, w.hana, "codex").await.0, 404);

    // The owner's own list and its "remove" do not know it either, and the AI stays on.
    let (_, seen) = web.send(Method::GET, "/api/ai-connections/server", &[("authorization", &w.person(w.owner))], "", String::new()).await;
    assert_eq!(seen["connections"], json!([]));
    assert_eq!(web.json(&format!("/api/ai-connections/{id}/remove"), &w.person(w.owner), None, json!({})).await.0, 404);
    assert_eq!(web.page(&w, &id, &client, w.hana).await.0, 200);
    // Nor is it a room somebody could connect an AI to.
    let odd = json!({"channelId": "@", "app": "codex", "origin": ORIGIN});
    assert_eq!(web.json("/api/ai-connections", &w.person(w.owner), Some(&stepup(&w, w.owner, 0)), odd).await.0, 404);
}

#[tokio::test]
async fn allow_needs_the_keepers_fresh_password() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[]).await;
    let id = address(&w, w.hana, &hers, "codex").await;
    let client = web.client(&id).await;
    let person = w.person(w.hana);
    for proof in [None, Some(stepup(&w, w.hana, 130)), Some(stepup(&w, w.milo, 0)), Some(person["Bearer ".len()..].to_owned()), Some("x".into())] {
        assert_eq!(web.allow(&w, &id, &client, w.hana, proof).await.0, 401);
    }
    assert_eq!(web.allow(&w, &id, &client, w.hana, Some(stepup(&w, w.hana, 100))).await.0, 200);
    // One address and one Allow so far.
    let mut last = 200;
    for _ in 0..SIGN_INS_PER_MINUTE {
        last = web.allow(&w, &id, &client, w.hana, Some(stepup(&w, w.hana, 0))).await.0;
    }
    assert_eq!(last, 429);
}

/// Everything that stops the AI or its keeper, at the page, at Allow, at the code, at a renewal and at a call.
#[tokio::test]
async fn whatever_stops_the_ai_stops_each_step() {
    for stop in ["ban", "deleted", "paused by keeper", "paused by owner", "all paused", "switched off", "retired", "file gone", "file damaged", "other keeper"] {
        let w = world().await;
        let web = Web::of(&w);
        let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
        let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
        let (_, waiting) = web.allow(&w, &app.id, &app.client, w.hana, Some(stepup(&w, w.hana, 0))).await;
        assert!(web.tool(&app, "list_rooms", json!({})).await.is_ok());
        let proof = stepup(&w, w.hana, 0);
        let file = std::fs::read_to_string(w.file(FILE)).unwrap();
        match stop {
            "ban" => ban(&w, w.hana).await,
            "deleted" => { w.state.wdb.delete_user(w.hana).await.unwrap(); }
            "paused by keeper" => assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200),
            "paused by owner" => assert_eq!(pause(&w, w.owner, &hers, true).await.0, 200),
            "all paused" => assert_eq!(w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": true})).await.0, 200),
            "switched off" => assert_eq!(w.call(Method::POST, "/bot/disable", &w.person(w.owner), json!({"botUserId": hers.id})).await.0, 200),
            "retired" => assert_eq!(retire(&w, w.owner, &hers).await.0, 200),
            "file gone" => std::fs::remove_file(w.file(FILE)).unwrap(),
            "file damaged" => std::fs::write(w.file(FILE), "{").unwrap(),
            _ => std::fs::write(w.file(FILE), file.replace(&format!("\"memberUserId\":{}", w.hana), &format!("\"memberUserId\":{}", w.milo))
                .replace(&format!("\"memberUserId\": {}", w.hana), &format!("\"memberUserId\": {}", w.milo))).unwrap(),
        }
        let paused = stop.contains("paused");
        let page = web.page(&w, &app.id, &app.client, w.hana).await;
        let allow = web.allow(&w, &app.id, &app.client, w.hana, Some(proof)).await;
        for (answer, at) in [(&page, "page"), (&allow, "allow")] {
            let good: &[u16] = if paused { &[409] } else { &[404, 401, 403] };
            assert!(good.contains(&answer.0), "{stop}, {at}: {answer:?}");
        }
        assert!(connect(&w, w.hana, hers.id, "claude").await.0 >= 400, "{stop}");
        let redeemed = web.redeem(&app.id, &app.client, &code(&waiting)).await;
        let renewed = web.renew(&app.id, &app.client, &app.tokens).await;
        for (answer, at) in [(&redeemed, "code"), (&renewed, "renewal")] {
            let good: &[u16] = if paused { &[503] } else { &[400, 404] };
            assert!(good.contains(&answer.0) && answer.1["access_token"].is_null(), "{stop}, {at}: {answer:?}");
        }
        let why = web.tool(&app, "list_rooms", json!({})).await.unwrap_err();
        if paused { assert!(why.to_lowercase().contains("paused"), "{stop}: {why}") } else { assert!(["401", "404"].contains(&why.as_str()), "{stop}: {why}") }

        // What a pause stopped goes on afterwards, with the same sign-in.
        if stop == "paused by keeper" {
            assert_eq!(pause(&w, w.hana, &hers, false).await.0, 200);
            assert!(web.tool(&app, "list_rooms", json!({})).await.is_ok());
            assert_eq!(web.renew(&app.id, &app.client, &app.tokens).await.0, 200);
        }
        if stop == "file gone" || stop == "file damaged" {
            std::fs::write(w.file(FILE), &file).unwrap();
            assert!(web.tool(&app, "list_rooms", json!({})).await.is_ok(), "{stop}: after the repair");
        }
    }
}

/// A missing entry means "the owner's AI" elsewhere. Here it means nobody.
#[tokio::test]
async fn after_a_restart_without_the_file_nobody_uses_the_sign_in() {
    for change in ["gone", "older", "damaged", "kept"] {
        let w = world().await;
        let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
        let app = sign_in(&w, &Web::of(&w), w.hana, &hers, "codex").await;
        match change {
            "gone" => std::fs::remove_file(w.file(FILE)).unwrap(),
            "older" => std::fs::write(w.file(FILE), r#"{"requests":[]}"#).unwrap(),
            "damaged" => std::fs::write(w.file(FILE), "{").unwrap(),
            _ => {}
        }
        let w = on_a_copy(w).await;
        let web = Web::of(&w);
        if change == "kept" {
            assert_eq!(web.rooms(&app).await, [w.project.clone()], "a sign-in outlives a restart");
            continue;
        }
        for who in [w.hana, w.owner, w.admin] {
            assert_eq!(web.page(&w, &app.id, &app.client, who).await.0, 404, "{change}");
            assert_eq!(web.allow(&w, &app.id, &app.client, who, Some(stepup(&w, who, 0))).await.0, 404, "{change}");
        }
        assert_eq!(web.renew(&app.id, &app.client, &app.tokens).await.0, 400, "{change}");
        assert_eq!(web.tool(&app, "list_rooms", json!({})).await.unwrap_err(), "401", "{change}");
    }
}

/// Allow and the owner's "retire" at the same moment, again and again: the AI is off in the end.
#[tokio::test]
async fn allow_never_brings_back_what_the_owner_ended() {
    let w = world().await;
    let web = Web::of(&w);
    // Three rounds for each keeper: what one of them may do in a minute.
    for round in 0..6 {
        let keeper = [w.hana, w.milo][round % 2];
        let hers = approved(&w, keeper, &format!("robin{round}"), &[&w.project]).await;
        let id = address(&w, keeper, &hers, "codex").await;
        let client = web.client(&id).await;
        let (allowed, ended) = tokio::join!(web.allow(&w, &id, &client, keeper, Some(stepup(&w, keeper, 0))), async {
            if round % 3 != 2 { retire(&w, w.owner, &hers).await } else { w.call(Method::POST, "/bot/disable", &w.person(w.owner), json!({"botUserId": hers.id})).await }
        });
        assert_eq!(ended.0, 200, "{ended:?}");
        if allowed.0 == 200 {
            let (status, answer) = web.redeem(&id, &client, &code(&allowed.1)).await;
            assert!(status >= 400 && answer["access_token"].is_null(), "{answer}");
        }
        assert_eq!(web.page(&w, &id, &client, keeper).await.0, 404);
        assert!(connect(&w, keeper, hers.id, "codex").await.0 >= 400);
        assert!(w.state.bot_registry.authenticate(&hers.key).await.is_none());
        let kept = std::fs::read_to_string(w.file("ai_connections.json")).unwrap().contains(&id);
        assert_eq!(kept, round % 3 == 2, "a retired AI keeps no address");
    }
}

#[tokio::test]
async fn two_apps_share_one_ai_and_end_apart() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[&w.project]).await;
    let (codex, claude) = (sign_in(&w, &web, w.hana, &hers, "codex").await, sign_in(&w, &web, w.hana, &hers, "claude").await);
    assert_ne!(codex.id, claude.id);
    let list = || w.call(Method::GET, Box::leak(format!("/bot/member-ai/connections?botUserId={}", hers.id).into_boxed_str()), Box::leak(w.person(w.hana).into_boxed_str()), Value::Null);
    let (_, seen) = list().await;
    assert_eq!(seen["connections"].as_array().unwrap().len(), 2);
    assert_eq!(seen["connections"][0]["signedIn"][0]["app"], "Codex");
    // A token of one address is none at the other.
    let mixed = App { id: claude.id.clone(), client: codex.client.clone(), tokens: codex.tokens.clone() };
    assert_eq!(web.tool(&mixed, "list_rooms", json!({})).await.unwrap_err(), "401");
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200);
    let end = json!({"botUserId": hers.id, "connectionId": codex.id});
    assert_eq!(post(&w, &w.person(w.hana), "/bot/member-ai/disconnect", None, end.clone()).await.0, 200, "also while it is paused");
    assert_eq!(post(&w, &w.person(w.hana), "/bot/member-ai/disconnect", None, end).await.0, 404);
    assert_eq!(pause(&w, w.hana, &hers, false).await.0, 200);
    assert_eq!(web.tool(&codex, "list_rooms", json!({})).await.unwrap_err(), "404");
    assert!(web.tool(&claude, "list_rooms", json!({})).await.is_ok());
    assert_eq!(list().await.1["connections"].as_array().unwrap().len(), 1);
    // The owner moves the AIs of the server, and not a member's own.
    let path = format!("/api/ai-connections/{}/move", claude.id);
    assert_eq!(web.json(&path, &w.person(w.owner), Some(&stepup(&w, w.owner, 0)), json!({"origin": "https://new.example"})).await.0, 404);
    assert!(web.tool(&claude, "list_rooms", json!({})).await.is_ok());
    // The server moved: the old address ends, the account and its key stay.
    let keys = std::fs::read(w.file("bots.json")).unwrap();
    let moved = json!({"botUserId": hers.id, "app": "claude", "origin": "https://new.example"});
    assert_ne!(post(&w, &w.person(w.hana), "/bot/member-ai/connect", None, moved).await.1["id"], json!(claude.id));
    assert_eq!(web.tool(&claude, "list_rooms", json!({})).await.unwrap_err(), "404");
    assert_eq!(std::fs::read(w.file("bots.json")).unwrap(), keys);
}

#[tokio::test]
async fn it_goes_only_where_its_keeper_is_and_says_nothing_about_them() {
    let w = world().await;
    let web = Web::of(&w);
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let news = w.room("News", ChannelKind::Announcement, &[w.admin]).await;
    // The keeper is an admin: rank opens nothing to the AI.
    let theirs = approved(&w, w.admin, "robin", &[&room, &news]).await;
    let app = sign_in(&w, &web, w.admin, &theirs, "codex").await;
    assert_eq!(web.rooms(&app).await, [news.clone()], "an admin is not in the other room");
    let call = w.state.wdb.send_message(&news, w.admin, "@robin hello", false, &[]).await.unwrap();
    let why = web.tool(&app, "reply_in_chat", json!({"roomId": news, "messageId": call, "text": "Hi."})).await.unwrap_err();
    assert!(why.contains("announcement"), "{why}");
    w.leave(&news, w.admin).await;
    assert!(web.rooms(&app).await.is_empty());
    let empty = web.tool(&app, "list_rooms", json!({})).await.unwrap();
    assert!(empty["note"].as_str().unwrap().contains("The person you work for chooses"), "{empty}");

    let hers = approved(&w, w.hana, "wren", &[&w.project, &room]).await;
    let app = sign_in(&w, &web, w.hana, &hers, "codex").await;
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    w.state.get_blacklist().await.unwrap().restrict_channel_by_rule(&room, w.hana as i64, "rude", Some(until)).await.unwrap();
    let call = w.state.wdb.send_message(&room, w.hana, "@wren hello", false, &[]).await.unwrap();
    let why = web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": call, "text": "Hi."})).await.unwrap_err();
    assert!(why.contains(member_ai::KEEPER_CANNOT_WRITE) && !why.contains("imed out"), "{why}");
}

/// For an AI of the owner the filters are not asked when the owner signed it in. For the owner's
/// own AI in this sense they are, as for every bot with its own key.
#[tokio::test]
async fn word_filters_stop_it_also_when_its_keeper_is_the_owner() {
    let w = world().await;
    let web = Web::of(&w);
    let room = chat_room(&w, "Chat", &[w.owner]).await;
    let own = approved(&w, w.owner, "robin", &[&room]).await;
    let app = sign_in(&w, &web, w.owner, &own, "codex").await;
    let rule = json!({"enabled": true, "rules": [{"id": "r", "name": "No turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": "delete", "enabled": true}]});
    let (status, saved) = w.call(Method::PUT, "/server-center/safety", &w.person(w.owner), rule).await;
    assert_eq!(status, 200, "{saved}");
    let call = w.state.wdb.send_message(&room, w.owner, "@robin hello", false, &[]).await.unwrap();
    let answer = |text: &'static str| web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": call, "text": text}));
    assert!(answer("A turnip.").await.unwrap_err().contains("No turnips"));
    assert!(answer("A leek.").await.is_ok());
}

/// The keeper wrote the address. Somebody else's app must not be sent to another website by this server.
#[tokio::test]
async fn a_strange_address_is_not_served_under_the_servers_own_name() {
    let w = world().await;
    let web = Web::of(&w);
    let hers = approved(&w, w.hana, "robin", &[]).await;
    let strange = json!({"botUserId": hers.id, "app": "codex", "origin": "https://elsewhere.example"});
    let (_, made) = post(&w, &w.person(w.hana), "/bot/member-ai/connect", None, strange).await;
    let id = made["id"].as_str().unwrap();
    for path in [format!("/.well-known/oauth-protected-resource/mcp/{id}"), format!("/.well-known/oauth-authorization-server/mcp/{id}")] {
        let get = |host: &'static str| web.send(Method::GET, Box::leak(path.clone().into_boxed_str()), Box::leak(Box::new([("host", host)])), "", String::new());
        assert_eq!(get("wabi.example").await.0, 404);
        assert_eq!(get("elsewhere.example").await.0, 200);
    }
    let post_to = async |path: String, host: &'static str| { web.send(Method::POST, &path, &[("host", host)], "application/json", "{}".into()).await.0 };
    assert_eq!(post_to(format!("/mcp/{id}"), "wabi.example").await, 404);
    assert_eq!(post_to(format!("/mcp/{id}"), "elsewhere.example").await, 401);
    for bad in ["http://wabi.example", "https://wabi.example/x", "x"] {
        let body = json!({"botUserId": hers.id, "app": "claude", "origin": bad});
        assert_eq!(post(&w, &w.person(w.hana), "/bot/member-ai/connect", None, body).await.0, 400, "{bad}");
    }
}

/// What an invited AI may do is as it was: the member's rules, and everybody may call it.
#[tokio::test]
async fn a_connection_of_the_owner_works_as_before() {
    let w = world().await;
    let web = Web::of(&w);
    let room = chat_room(&w, "Chat", &[w.owner, w.hana, w.milo]).await;
    let (status, made) = web.json("/api/ai-connections/server", &w.person(w.owner), Some(&stepup(&w, w.owner, 0)), json!({"app": "codex", "origin": ORIGIN})).await;
    assert_eq!(status, 200, "{made}");
    let (id, bot) = (made["id"].as_str().unwrap().to_owned(), made["botUserId"].as_u64().unwrap());
    w.join(&room, bot).await;
    let client = web.client(&id).await;
    for who in [w.hana, w.milo] {
        let (_, page) = web.page(&w, &id, &client, who).await;
        assert_eq!((&page["ownAi"], &page["wholeServer"]), (&json!(false), &json!(true)));
        let (status, answer) = web.allow(&w, &id, &client, who, None).await;
        assert_eq!(status, 200, "no password: {answer}");
        let tokens = web.redeem(&id, &client, &code(&answer)).await.1;
        let app = App { id: id.clone(), client: client.clone(), tokens };
        assert_eq!(web.rooms(&app).await, [room.clone()]);
        let call = w.state.wdb.send_message(&room, w.owner, "@codex hello", false, &[]).await.unwrap();
        web.tool(&app, "reply_in_chat", json!({"roomId": room, "messageId": call, "text": "Hi."})).await.unwrap();
    }
    let host = [("host", "another.example")];
    assert_eq!(web.send(Method::GET, &format!("/.well-known/oauth-protected-resource/mcp/{id}"), &host, "", String::new()).await.0, 200);
}

// ── The member's own computer ───────────────────────────────────────────────

async fn computer(w: &World, who: u64) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/computer", None, json!({"origin": ORIGIN})).await
}

/// Signs the program on the computer in to the address it was given.
async fn computer_in(w: &World, web: &Web, who: u64) -> (App, Bot) {
    let (status, made) = computer(w, who).await;
    assert_eq!((status, &made["app"]), (200, &json!("other")), "{made}");
    let bot = Bot { id: made["botUserId"].as_u64().unwrap(), key: String::new() };
    (sign_in(w, web, who, &bot, "other").await, bot)
}

fn report(left: u64) -> Value {
    json!({"report": {
        "computerId": format!("c{left}"), "projects": [], "sessions": [], "updates": [],
        "limits": [{"provider": "claudeAgent", "checkedAtMillis": 1, "windows": [{"id": "seven_day", "windowMinutes": 10080, "usedPercent": 100 - left, "resetsAtMillis": 4_000_000_000_000_i64}]}],
    }})
}

#[tokio::test]
async fn two_members_each_have_their_own_claude_and_their_own_limits() {
    let w = world().await;
    let web = Web::of(&w);
    let mut seen = vec![];
    for (who, name, left) in [(w.hana, "hana-claude", 70), (w.milo, "milo-claude", 20)] {
        let ai = approved(&w, who, name, &[]).await;
        let claude = sign_in(&w, &web, who, &ai, "claude").await;
        let (program, account) = computer_in(&w, &web, who).await;
        assert_ne!(account.id, ai.id);
        let told = web.tool(&program, "sync_computer", report(left)).await.unwrap();
        // It learns of the member's AI, and never of somebody else's.
        assert_eq!(told["ais"], json!([{"id": ai.id, "name": name}]));
        seen.push((who, claude, left));
    }
    for (who, claude, left) in &seen {
        let limits = web.tool(claude, "read_usage_limits", json!({})).await.unwrap();
        assert_eq!(limits["providers"][0]["windows"][0]["leftPercent"], json!(*left as f64));
        let (_, page) = w.call(Method::GET, "/ai-connections/limits", &w.person(*who), Value::Null).await;
        assert_eq!(page["providers"][0]["windows"][0]["leftPercent"], json!(*left as f64));
    }
    let (_, owners) = w.call(Method::GET, "/ai-connections/limits", &w.person(w.owner), Value::Null).await;
    assert_eq!(owners["providers"], json!([]), "the owner sees nobody else's limits");
}

#[tokio::test]
async fn a_computer_rests_on_an_approval_and_there_is_one_for_each_member() {
    let w = world().await;
    // Nothing approved, only asked for, and somebody else's.
    assert_eq!(computer(&w, w.hana).await.0, 403);
    let (_, request) = ask(&w, w.hana, "hana-claude").await;
    assert_eq!(computer(&w, w.hana).await.0, 403);
    let (_, made) = approve(&w, &request).await;
    let ai = Bot { id: made["botUserId"].as_u64().unwrap(), key: String::new() };
    assert_eq!(computer(&w, w.milo).await.0, 403);
    let guest = w.guest("Guest_x", &w.project).await;
    assert_eq!(computer(&w, guest).await.0, 403);
    // An address that is none makes no account.
    let before = w.state.wdb.list_users().await.unwrap().len();
    let bad = post(&w, &w.person(w.hana), "/bot/member-ai/computer", None, json!({"origin": "http://wabi.example"})).await;
    assert_eq!((bad.0, w.state.wdb.list_users().await.unwrap().len()), (400, before));
    // Not on an AI the owner stopped.
    assert_eq!(pause(&w, w.owner, &ai, true).await.0, 200);
    assert_eq!(computer(&w, w.hana).await.0, 403);
    assert_eq!(pause(&w, w.owner, &ai, false).await.0, 200);

    let ((_, one), (_, two)) = tokio::join!(computer(&w, w.hana), computer(&w, w.hana));
    assert_eq!((&one["id"], &one["botUserId"]), (&two["id"], &two["botUserId"]), "two clicks, one computer");
    let bot = Bot { id: one["botUserId"].as_u64().unwrap(), key: String::new() };
    assert_eq!(w.state.wdb.get_user(bot.id).await.unwrap().unwrap().username, "hana-computer");
    let (_, owners) = w.call(Method::GET, "/bot/member-ai/requests", &w.person(w.owner), Value::Null).await;
    let rows = owners["requests"].as_array().unwrap();
    assert_eq!(rows.iter().map(|row| (row["computer"].as_bool().unwrap(), row["keptByMember"].as_u64().unwrap())).collect::<Vec<_>>(), [(false, 1), (true, 1)]);
    // The owner's table tells it apart from the AI.
    let (_, table) = w.call(Method::GET, "/bot/ais", &w.person(w.owner), Value::Null).await;
    let shown: std::collections::BTreeSet<_> = table["ais"].as_array().unwrap().iter().map(|row| (row["botUserId"].as_u64().unwrap(), row["kind"].as_str().unwrap(), row["computer"].as_bool().unwrap())).collect();
    assert_eq!(shown, [(ai.id, "member", false), (bot.id, "member", true)].into());
    // Nobody else can sign in to it.
    let web = Web::of(&w);
    let id = one["id"].as_str().unwrap();
    let client = web.client(id).await;
    for other in [w.milo, w.owner] {
        assert_ne!(web.allow(&w, id, &client, other, Some(stepup(&w, other, 0))).await.0, 200);
    }

    // Retired by the owner: another needs a new approval.
    assert_eq!(retire(&w, w.owner, &bot).await.0, 200);
    assert_eq!(computer(&w, w.hana).await.0, 403);
    approved(&w, w.hana, "hana-codex", &[]).await;
    assert_eq!(computer(&w, w.hana).await.0, 200);
}

#[tokio::test]
async fn a_computer_ends_with_the_last_approved_ai_and_with_its_member() {
    let w = world().await;
    let web = Web::of(&w);
    let first = approved(&w, w.hana, "hana-claude", &[]).await;
    let second = approved(&w, w.hana, "hana-codex", &[]).await;
    let (program, _) = computer_in(&w, &web, w.hana).await;
    assert_eq!(retire(&w, w.owner, &first).await.1["computerRetired"], false);
    assert!(web.tool(&program, "sync_computer", report(50)).await.is_ok());
    ban(&w, w.hana).await;
    assert!(web.tool(&program, "sync_computer", report(50)).await.is_err());
    unban(&w, w.hana).await;
    assert_eq!(retire(&w, w.owner, &second).await.1["computerRetired"], true);
    assert!(web.tool(&program, "sync_computer", report(50)).await.is_err());
    assert_eq!(w.call(Method::GET, "/bot/ais", &w.person(w.owner), Value::Null).await.1["ais"], json!([]), "both are gone from the table");
}

#[tokio::test]
async fn a_computer_waits_while_the_owner_has_paused_every_ai_of_its_member() {
    let w = world().await;
    let web = Web::of(&w);
    let first = approved(&w, w.hana, "hana-claude", &[]).await;
    let second = approved(&w, w.hana, "hana-codex", &[]).await;
    let (program, _) = computer_in(&w, &web, w.hana).await;
    let reports = || web.tool(&program, "sync_computer", report(50));
    // The member's own pause is about that AI alone.
    assert_eq!(pause(&w, w.hana, &first, true).await.0, 200);
    assert_eq!(pause(&w, w.hana, &second, true).await.0, 200);
    assert!(reports().await.is_ok());
    assert_eq!(pause(&w, w.owner, &first, true).await.0, 200);
    assert!(reports().await.is_ok(), "one is left");
    assert_eq!(pause(&w, w.owner, &second, true).await.0, 200);
    assert!(reports().await.unwrap_err().to_string().contains("that the server owner approved is on"));
    // It goes on by itself, without a new sign-in.
    assert_eq!(pause(&w, w.owner, &second, false).await.0, 200);
    assert!(reports().await.is_ok());
    // An AI that is switched off carries it no more than a paused one.
    assert_eq!(post(&w, &w.person(w.owner), "/bot/disable", None, json!({"botUserId": second.id})).await.0, 200);
    assert!(reports().await.is_err());
}

/// The owner sees it nowhere any more, so it may not be what lets a computer in.
#[tokio::test]
async fn a_computer_does_not_rest_on_an_ai_that_is_switched_off() {
    let w = world().await;
    let web = Web::of(&w);
    let first = approved(&w, w.hana, "hana-claude", &[]).await;
    assert_eq!(post(&w, &w.person(w.owner), "/bot/disable", None, json!({"botUserId": first.id})).await.0, 200);
    assert_eq!(computer(&w, w.hana).await.0, 403);
    let second = approved(&w, w.hana, "hana-codex", &[]).await;
    computer_in(&w, &web, w.hana).await;
    assert_eq!(retire(&w, w.owner, &second).await.1["computerRetired"], true);
}

#[tokio::test]
async fn the_owner_connects_their_computer_without_asking_themselves() {
    let w = world().await;
    let web = Web::of(&w);
    let (program, account) = computer_in(&w, &web, w.owner).await;
    assert!(web.tool(&program, "sync_computer", report(40)).await.is_ok());
    assert_eq!(computer(&w, w.owner).await.1["botUserId"], json!(account.id));
}

// ── The chats on that computer, for its member's eyes ───────────────────────

async fn look(w: &World, who: u64, asked: Value) -> (u16, Value) {
    w.call(Method::POST, "/my-computer/look", &w.person(who), asked).await
}

fn with_chats(names: Value, pages: Value) -> Value {
    let mut all = report(50);
    all["chats"] = json!({"shown": true, "names": names, "pages": pages});
    all
}

fn beans() -> Value {
    json!({"base": null, "gone": [], "away": [], "chats": [{"key": "here|garden", "title": "Secret beans", "project": "Garden", "machine": null, "doing": "working", "model": "opus",
        "by": "claudeAgent", "link": "https://app.t3.codes/threads/e/garden", "updatedAtMillis": 5}]})
}

#[tokio::test]
async fn a_member_reads_the_chats_of_their_computer_and_nobody_else_does() {
    let w = world().await;
    let web = Web::of(&w);
    assert_eq!(look(&w, w.hana, json!({})).await.1, json!({"state": "none"}));
    let ai = approved(&w, w.hana, "hana-claude", &[]).await;
    let claude = sign_in(&w, &web, w.hana, &ai, "claude").await;
    let (program, _) = computer_in(&w, &web, w.hana).await;
    assert_eq!(w.call(Method::GET, "/my-computer", &w.person(w.hana), Value::Null).await.1, json!({"computer": "hana-computer"}));
    // A program from before this says nothing of chats, and still reports.
    assert_eq!(web.tool(&program, "sync_computer", report(50)).await.unwrap()["chats"], Value::Null);
    assert_eq!(look(&w, w.hana, json!({})).await.1["state"], "old");

    let told = web.tool(&program, "sync_computer", with_chats(beans(), json!([]))).await.unwrap();
    assert_eq!((&told["chats"]["looking"], &told["chats"]["open"]), (&json!(true), &json!([])));
    let (_, seen) = look(&w, w.hana, json!({"chat": {"key": "here|garden"}})).await;
    assert_eq!((&seen["state"], &seen["list"]["chats"][0]["title"], &seen["limits"][0]["provider"]), (&json!("connected"), &json!("Secret beans"), &json!("claudeAgent")));
    let page = json!([{"key": "here|garden", "messages": [{"position": 3, "who": "ai", "text": "They are red", "atMillis": 1}], "earlier": false, "question": null, "trouble": null}]);
    let told = web.tool(&program, "sync_computer", with_chats(Value::Null, page)).await.unwrap();
    assert_eq!(told["chats"]["open"][0]["after"], 3);
    assert_eq!(look(&w, w.hana, json!({"chat": {"key": "here|garden"}})).await.1["chat"]["messages"][0]["text"], "They are red");

    // Not another member, not the owner of the server.
    for other in [w.milo, w.owner] {
        let (_, theirs) = look(&w, other, json!({"chat": {"key": "here|garden"}})).await;
        assert_eq!(theirs, json!({"state": "none"}));
    }
    // Not the member's own AI: not in its list, not as somewhere to send work, not at the page's address.
    let sessions = web.tool(&claude, "list_coding_sessions", json!({})).await.unwrap().to_string();
    assert!(!sessions.contains("beans") && !sessions.contains("garden"), "{sessions}");
    let with_token = |token: String| { let w = &w; async move { w.call(Method::POST, "/my-computer/look", &token, json!({})).await.0 } };
    assert_ne!(with_token(claude.tokens["access_token"].as_str().unwrap().into()).await, 200);

    // Closed: the text is gone at once.
    assert_eq!(w.call(Method::POST, "/my-computer/close", &w.person(w.hana), json!({"key": "here|garden"})).await.0, 200);
    let told = web.tool(&program, "sync_computer", with_chats(Value::Null, json!([]))).await.unwrap();
    assert_eq!(told["chats"]["open"], json!([]));
    assert_eq!(look(&w, w.hana, json!({"chat": {"key": "here|garden"}})).await.1["chat"]["messages"], json!([]));

    // Paused by the owner: it says so. Retired: nothing is left.
    assert_eq!(pause(&w, w.owner, &ai, true).await.0, 200);
    assert_eq!(look(&w, w.hana, json!({})).await.1["state"], "paused");
    assert_eq!(retire(&w, w.owner, &ai).await.1["computerRetired"], true);
    assert_eq!(look(&w, w.hana, json!({})).await.1, json!({"state": "none"}));
}

#[tokio::test]
async fn words_from_wabi_reach_the_computer_and_only_the_members_ais_can_look_them_up() {
    let w = world().await;
    let web = Web::of(&w);
    let ai = approved(&w, w.hana, "hana-claude", &[]).await;
    let claude = sign_in(&w, &web, w.hana, &ai, "claude").await;
    let other = approved(&w, w.milo, "milo-claude", &[]).await;
    let milos = sign_in(&w, &web, w.milo, &other, "claude").await;
    let (program, _) = computer_in(&w, &web, w.hana).await;
    let say = |token: String, key: &str, own: &str, text: &str| { let (w, body) = (&w, json!({"key": key, "own": own, "text": text})); async move { w.call(Method::POST, "/my-computer/say", &token, body).await } };
    let hana = || w.person(w.hana);
    let sync = |words: Value| { let mut all = with_chats(Value::Null, json!([])); all["words"] = words; web.tool(&program, "sync_computer", all) };

    // A program from before this cannot write, and nothing is kept for it.
    web.tool(&program, "sync_computer", with_chats(beans(), json!([]))).await.unwrap();
    look(&w, w.hana, json!({"chat": {"key": "here|garden"}})).await;
    assert_eq!(say(hana(), "here|garden", "one", "Go on").await.1, json!({"refused": "away"}));
    assert_eq!(sync(json!({"may": []})).await.unwrap()["words"], json!([]));
    assert_eq!(say(hana(), "here|garden", "one", "Go on").await.1, json!({"refused": "not_allowed"}));
    sync(json!({"may": ["here|garden"]})).await.unwrap();
    assert_eq!(look(&w, w.hana, json!({"chat": {"key": "here|garden"}})).await.1["chat"]["may"], true);

    // Only the member says anything there: not their AI, nobody else.
    assert_ne!(say(claude.tokens["access_token"].as_str().unwrap().into(), "here|garden", "one", "Go on").await.0, 200);
    for stranger in [w.milo, w.owner] { assert_eq!(say(w.person(stranger), "here|garden", "one", "Go on").await.1, json!({"refused": "away"})); }
    assert_eq!(say(hana(), "here|garden", "one", "  ").await.0, 400);
    assert_eq!(say(hana(), "here|garden", "one", &"x".repeat(20_001)).await.0, 400);

    let (_, said) = say(hana(), "here|garden", "one", " Go on ").await;
    let number = said["number"].as_str().unwrap().to_owned();
    assert_eq!(say(hana(), "here|garden", "one", "Go on").await.1, json!({"number": number, "stage": "waiting", "why": null}), "sent twice on a weak line");
    let mut got = sync(json!({"may": ["here|garden"]})).await.unwrap();
    assert!((0..60).contains(&got["words"][0].as_object_mut().unwrap().remove("age").unwrap().as_i64().unwrap()), "how old it is");
    assert_eq!(got["words"], json!([{"number": number, "key": "here|garden", "by": w.state.wdb.get_user(w.hana).await.unwrap().unwrap().username, "text": "Go on"}]));
    assert_eq!(sync(json!({"may": ["here|garden"], "outcomes": [{"number": number, "stage": "sent"}]})).await.unwrap()["words"], json!([]));

    let found = web.tool(&claude, "read_my_persons_words", json!({"number": number})).await.unwrap();
    assert_eq!((&found["text"], &found["writtenByPerson"], &found["writtenFor"]["title"]), (&json!("Go on"), &json!(true), &json!("Secret beans")));
    assert!(found["howFarItCounts"].as_str().unwrap().contains("Deleting, money and keys"));
    assert!(web.tool(&milos, "read_my_persons_words", json!({"number": number})).await.is_err());
    assert!(web.tool(&claude, "read_my_persons_words", json!({"number": "1"})).await.is_err());
}

#[tokio::test]
async fn chats_that_cannot_be_read_cost_the_computer_no_report() {
    let w = world().await;
    let web = Web::of(&w);
    approved(&w, w.hana, "hana-claude", &[]).await;
    let (program, _) = computer_in(&w, &web, w.hana).await;
    let mut odd = beans();
    odd["chats"][0]["link"] = json!("javascript:alert(1)");
    for names in [odd, json!({"what": 1}), json!({"base": null, "chats": [], "gone": ["x".repeat(160_000)], "away": []})] {
        let told = web.tool(&program, "sync_computer", with_chats(names, json!([]))).await.unwrap();
        assert!(told["chats"]["error"].is_string(), "{told}");
        assert_eq!(told["requests"], json!([]));
    }
    let (_, page) = w.call(Method::GET, "/ai-connections/limits", &w.person(w.hana), Value::Null).await;
    assert_eq!(page["providers"][0]["windows"][0]["leftPercent"], json!(50.0));
}
