//! An AI app joins one Project, or the whole server, by a member pressing Allow, end to end.
use std::{net::SocketAddr, path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{HeaderMap, Method, Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use wabi_server::{
    app_router::build_app_router,
    auth_extractor::{JwtClaims, STEPUP_TTL_SECONDS},
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;

const ORIGIN: &str = "https://wabi.example";
const BACK: &str = "http://127.0.0.1:36085/callback";

fn config_for(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "ai-connections-test-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(AppState::new(config_for(path)).await.unwrap())
}

fn token(state: &AppState, uid: u64, guest: bool, stepup: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: guest,
            exp: now + if stepup { STEPUP_TTL_SECONDS } else { 3600 },
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

struct World {
    _dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    member: u64,
    outsider: u64,
    project: String,
}

async fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("owner", None, "x").await.unwrap();
    let member = state.wdb.create_user("member", None, "x").await.unwrap();
    let outsider = state.wdb.create_user("outsider", None, "x").await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let project = state.wdb.create_channel("Garden club", ChannelKind::Planning, owner, false).await.unwrap();
    state.wdb.add_channel_member(&project, owner, MemberRole::Owner).await.unwrap();
    state.wdb.add_channel_member(&project, member, MemberRole::Member).await.unwrap();
    let app = build_app_router(state.clone());
    World { _dir: dir, state, app, owner, member, outsider, project }
}

impl World {
    async fn send(&self, method: Method, path: &str, headers: &[(&str, &str)], kind: &str, body: String) -> (StatusCode, HeaderMap, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", kind);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut request = request.body(Body::from(body)).unwrap();
        // The request limit counts by address; a test makes more calls than one address may.
        static CALLER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let caller = CALLER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let address = std::net::Ipv4Addr::from(u32::from(std::net::Ipv4Addr::new(127, 1, 0, 0)) + caller % 60_000);
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from((address, 9))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let (status, headers) = (response.status(), response.headers().clone());
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, headers, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }
    async fn json(&self, method: Method, path: &str, bearer: &str, body: Value) -> (StatusCode, Value) {
        let bearer = format!("Bearer {bearer}");
        let (status, _, value) = self.send(method, path, &[("authorization", &bearer)], "application/json", body.to_string()).await;
        (status, value)
    }
    async fn form(&self, path: &str, fields: &[(&str, &str)]) -> (StatusCode, Value) {
        let body = reqwest::Url::parse_with_params("http://x/", fields).unwrap().query().unwrap().to_owned();
        let (status, _, value) = self.send(Method::POST, path, &[], "application/x-www-form-urlencoded", body).await;
        (status, value)
    }
    async fn create(&self, uid: u64, stepup: bool) -> (StatusCode, Value) {
        let bearer = format!("Bearer {}", token(&self.state, uid, false, false));
        let proof = token(&self.state, uid, false, true);
        let mut headers = vec![("authorization", bearer.as_str())];
        if stepup {
            headers.push(("x-stepup-token", proof.as_str()));
        }
        let body = json!({"channelId": self.project, "app": "codex", "origin": ORIGIN}).to_string();
        let (status, _, value) = self.send(Method::POST, "/api/ai-connections", &headers, "application/json", body).await;
        (status, value)
    }
    async fn connection(&self) -> String {
        let (status, made) = self.create(self.owner, true).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        made["id"].as_str().unwrap().to_owned()
    }
    async fn client(&self, id: &str, back: &str) -> String {
        let (status, made) = self.json(Method::POST, &format!("/mcp/{id}/register"), "", json!({
            "client_name": "Codex", "redirect_uris": [back], "token_endpoint_auth_method": "none",
        })).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        made["client_id"].as_str().unwrap().to_owned()
    }
    fn ask(&self, id: &str, client: &str) -> Value {
        json!({
            "client_id": client, "redirect_uri": BACK, "response_type": "code", "state": "s&1",
            "code_challenge": URL_SAFE_NO_PAD.encode(Sha256::digest(verifier().as_bytes())),
            "code_challenge_method": "S256", "resource": format!("{ORIGIN}/mcp/{id}"),
        })
    }
    async fn allow(&self, id: &str, uid: u64, ask: Value) -> (StatusCode, Value) {
        self.json(Method::POST, &format!("/api/ai-connections/{id}/allow"), &token(&self.state, uid, false, false), ask).await
    }
    /// Allow and redeem as `member`.
    async fn sign_in(&self, id: &str) -> (String, Value) {
        self.sign_in_as(id, self.member).await
    }
    async fn sign_in_as(&self, id: &str, uid: u64) -> (String, Value) {
        let client = self.client(id, BACK).await;
        let (status, answer) = self.allow(id, uid, self.ask(id, &client)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let (status, tokens) = self.redeem(id, &client, &code(&answer), &verifier()).await;
        assert_eq!(status, StatusCode::OK, "{tokens}");
        (client, tokens)
    }
    async fn redeem(&self, id: &str, client: &str, code: &str, verifier: &str) -> (StatusCode, Value) {
        self.form(&format!("/mcp/{id}/token"), &[
            ("grant_type", "authorization_code"), ("client_id", client), ("code", code),
            ("code_verifier", verifier), ("redirect_uri", BACK),
        ]).await
    }
    async fn renew(&self, id: &str, client: &str, refresh: &str) -> (StatusCode, Value) {
        self.form(&format!("/mcp/{id}/token"), &[("grant_type", "refresh_token"), ("client_id", client), ("refresh_token", refresh)]).await
    }
    async fn rpc(&self, id: &str, access: &str, method: &str, params: Value) -> (StatusCode, Value) {
        self.json(Method::POST, &format!("/mcp/{id}"), access, json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})).await
    }
    /// What a refused tool says.
    async fn refused(&self, id: &str, access: &str, name: &str, args: Value) -> String {
        let (status, reply) = self.rpc(id, access, "tools/call", json!({"name": name, "arguments": args})).await;
        assert_eq!((status, &reply["result"]["isError"]), (StatusCode::OK, &json!(true)), "{name}: {reply}");
        reply["result"]["content"][0]["text"].as_str().unwrap().to_owned()
    }
    /// A request of the owner with the password typed just now.
    async fn proven(&self, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
        let bearer = format!("Bearer {}", token(&self.state, self.owner, false, false));
        let proof = token(&self.state, self.owner, false, true);
        let headers = [("authorization", bearer.as_str()), ("x-stepup-token", proof.as_str())];
        let (status, _, value) = self.send(method, path, &headers, "application/json", body.to_string()).await;
        (status, value)
    }
    async fn pause(&self, paused: bool) {
        let (status, answer) = self.proven(Method::POST, "/api/admin/policies/bots_paused", json!({"paused": paused})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    /// The owner connects one app to the whole server. Returns the address id and the bot.
    async fn server_connection(&self) -> (String, u64) {
        self.server_connection_of("codex").await
    }
    async fn server_connection_of(&self, app: &str) -> (String, u64) {
        let (status, made) = self.proven(Method::POST, "/api/ai-connections/server", json!({"app": app, "origin": ORIGIN})).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        (made["id"].as_str().unwrap().to_owned(), made["botUserId"].as_u64().unwrap())
    }
    /// The owner ticks, or clears, one room for a bot.
    async fn room_access(&self, bot: u64, room: &str, allow: bool) {
        let (status, answer) = self.proven(Method::POST, "/api/bot/channel-access", json!({"botUserId": bot, "channelId": room, "allow": allow})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    async fn room(&self, name: &str, kind: ChannelKind, people: &[u64]) -> String {
        let room = self.state.wdb.create_channel(name, kind, self.owner, false).await.unwrap();
        for person in people {
            self.state.wdb.add_channel_member(&room, *person, MemberRole::Member).await.unwrap();
        }
        room
    }
    async fn say(&self, room: &str, uid: u64, text: &str) -> String {
        self.state.wdb.send_message(room, uid, text, false, &[]).await.unwrap()
    }
    async fn listed(&self, id: &str, access: &str) -> Vec<String> {
        let rooms = self.tool(id, access, "list_rooms", json!({})).await;
        rooms["items"].as_array().unwrap().iter().map(|room| room["roomId"].as_str().unwrap().to_owned()).collect()
    }
    async fn tool(&self, id: &str, access: &str, name: &str, args: Value) -> Value {
        let (status, reply) = self.rpc(id, access, "tools/call", json!({"name": name, "arguments": args})).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
        assert!(reply["result"]["isError"].is_null(), "{name}: {reply}");
        serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
    }
}

fn verifier() -> String {
    "v".repeat(43)
}

fn code(answer: &Value) -> String {
    let url = reqwest::Url::parse(answer["returnUrl"].as_str().unwrap()).unwrap();
    assert!(url.as_str().starts_with(BACK));
    assert_eq!(url.query_pairs().find(|(k, _)| k == "state").unwrap().1, "s&1");
    url.query_pairs().find(|(k, _)| k == "code").unwrap().1.into_owned()
}

#[tokio::test]
async fn nothing_is_served_until_the_owner_connects_an_ai() {
    let w = world().await;
    for path in ["/mcp/x/register", "/mcp/x/token", "/mcp/x"] {
        let kind = if path.ends_with("token") { "application/x-www-form-urlencoded" } else { "application/json" };
        assert_eq!(w.send(Method::POST, path, &[], kind, if path.ends_with("token") { String::new() } else { "{}".into() }).await.0, StatusCode::NOT_FOUND, "{path}");
    }
    for path in ["/.well-known/oauth-protected-resource/mcp/x", "/.well-known/oauth-authorization-server/mcp/x"] {
        assert_eq!(w.send(Method::GET, path, &[], "text/plain", String::new()).await.0, StatusCode::NOT_FOUND, "{path}");
    }
    assert!(!w._dir.path().join("ai_connections.json").exists());
}

#[tokio::test]
async fn only_the_owner_with_a_fresh_password_makes_a_connection() {
    let w = world().await;
    assert_eq!(w.create(w.member, true).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.create(w.owner, false).await.0, StatusCode::UNAUTHORIZED);
    let (_, made) = w.create(w.owner, true).await;
    assert_eq!(made["url"], format!("{ORIGIN}/mcp/{}", made["id"].as_str().unwrap()));
    // No key leaves the server, and asking again gives the same connection.
    assert!(!made.to_string().contains("wbt_"), "{made}");
    assert_eq!(w.create(w.owner, true).await.1["id"], made["id"]);
    let bot = w.state.wdb.get_user(made["botUserId"].as_u64().unwrap()).await.unwrap().unwrap();
    assert_eq!(bot.username, "codex-garden-club");
    // Members can pass the invitation on; people outside the Project see nothing.
    let path = format!("/api/ai-connections/project/{}", w.project);
    let (status, seen) = w.json(Method::GET, &path, &token(&w.state, w.member, false, false), json!(null)).await;
    assert_eq!((status, &seen["connections"][0]["url"], &seen["canManage"]), (StatusCode::OK, &made["url"], &json!(false)));
    assert_eq!(w.json(Method::GET, &path, &token(&w.state, w.outsider, false, false), json!(null)).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_member_presses_allow_and_the_app_works_as_the_bot() {
    let w = world().await;
    let id = w.connection().await;
    // The app finds everything from the one address.
    let (status, headers, _) = w.send(Method::POST, &format!("/mcp/{id}"), &[], "application/json", "{}".into()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let metadata = format!("{ORIGIN}/.well-known/oauth-protected-resource/mcp/{id}");
    assert!(headers["www-authenticate"].to_str().unwrap().contains(&metadata));
    let (_, _, server) = w.send(Method::GET, &format!("/.well-known/oauth-authorization-server/mcp/{id}"), &[], "text/plain", String::new()).await;
    assert_eq!(server["issuer"], format!("{ORIGIN}/mcp/{id}"));
    assert_eq!(server["authorization_endpoint"], format!("{ORIGIN}/connect-ai/{id}"));

    let client = w.client(&id, BACK).await;
    let (status, page) = w.json(Method::POST, &format!("/api/ai-connections/{id}/review"), &token(&w.state, w.member, false, false), w.ask(&id, &client)).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!((&page["project"], &page["place"], &page["returnAddress"]), (&json!("Garden club"), &json!("this_computer"), &json!(BACK)));
    assert!(page["refuseUrl"].as_str().unwrap().contains("error=access_denied"));

    let (_, tokens) = w.sign_in(&id).await;
    let access = tokens["access_token"].as_str().unwrap();
    let (_, hello) = w.rpc(&id, access, "initialize", json!({"protocolVersion": "2025-06-18"})).await;
    assert_eq!(hello["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(w.rpc(&id, access, "tools/list", json!({})).await.1["result"]["tools"].as_array().unwrap().len(), 27);

    let card = w.tool(&id, access, "create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})).await;
    let (task, bot) = (card["taskId"].as_str().unwrap(), card["createdByUserId"].as_u64());
    let claimed = w.tool(&id, access, "claim_card", json!({"taskId": task, "expectedRevision": card["revision"]})).await;
    let made_by = w.state.ai_connections.connection(&id).await.unwrap().bot_user_id;
    assert_eq!(claimed["assigneeUserId"], made_by);
    assert!(bot.is_none_or(|bot| bot == made_by));
    let done = w.tool(&id, access, "update_card", json!({"taskId": task, "expectedRevision": claimed["revision"], "notes": "In row 2", "status": "done"})).await;
    assert_eq!((&done["title"], &done["notes"], &done["status"]), (&json!("Plant beans"), &json!("In row 2"), &json!("done")));
    assert!(done.get("humanEstimateMinutes").is_none());
    let (_, stale) = w.rpc(&id, access, "tools/call", json!({"name": "update_card", "arguments": {"taskId": task, "expectedRevision": 1, "title": "x"}})).await;
    assert_eq!(stale["result"]["isError"], true);

    // Where others left it: what can start, what waits, what is agreed and what is only an idea.
    let first = w.tool(&id, access, "create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Dig"})).await;
    let second = w.tool(&id, access, "create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant"})).await;
    let waits = w.tool(&id, access, "wait_on_card", json!({"taskId": second["taskId"], "expectedRevision": second["revision"], "waitsOnTaskId": first["taskId"]})).await;
    assert_eq!(waits["stillWaitingOn"], json!([first["taskId"]]));
    let next = w.tool(&id, access, "next_cards", json!({})).await;
    assert_eq!((&next["total"], &next["items"][0]["title"], &next["items"][0]["waitedForBy"], &next["heldUp"]["waitForOtherCards"]), (&json!(1), &json!("Dig"), &json!([second["taskId"]]), &json!(1)));
    let (_, early) = w.rpc(&id, access, "tools/call", json!({"name": "claim_card", "arguments": {"taskId": second["taskId"], "expectedRevision": waits["revision"]}})).await;
    assert!(early["result"]["isError"] == true && early.to_string().contains("waits for others"), "{early}");
    let idea = w.tool(&id, access, "suggest_decision", json!({"operationId": uuid::Uuid::new_v4().to_string(), "question": "Which soil?", "answer": "Clay ".repeat(100), "reason": "It is here"})).await;
    assert_eq!((&idea["state"], &idea["suggestedByAi"]), (&json!("suggested"), &json!(true)));
    let (_, own) = w.rpc(&id, access, "tools/call", json!({"name": "suggest_decision", "arguments": {"operationId": uuid::Uuid::new_v4().to_string(), "question": "Q", "answer": "A", "approve": true}})).await;
    assert_eq!(own["result"]["isError"], true, "there is no way to ask for approval");
    assert_eq!(w.tool(&id, access, "list_decisions", json!({})).await["items"][0]["holds"], false);
    assert_eq!(w.tool(&id, access, "list_decisions", json!({"state": "approved"})).await["total"], 0);
    // Work with evidence goes before people. What was not checked is said, and it cannot approve itself.
    let brought = w.tool(&id, access, "ask_for_review", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Bed plan", "kind": "artwork", "beforeLink": "https://example.org/old.png", "afterLink": "https://example.org/new.png", "lorePath": "plans/bed.txt", "loreRevision": "r2", "startLine": 3, "endLine": 8, "checksPassed": "Measured\n\nCounted", "checksNotRun": "In the rain", "taskId": second["taskId"]})).await;
    assert_eq!((&brought["state"], &brought["askedByAi"], brought["items"].as_array().unwrap().len()), (&json!("open"), &json!(true), 3), "{brought}");
    assert_eq!((&brought["items"][2]["lore"]["startLine"], &brought["checks"][2]["result"]), (&json!(3), &json!("not_run")));
    let judge = |verdict: &str| json!({"name": "comment_on_review", "arguments": {"reviewId": brought["reviewId"], "expectedRevision": 1, "verdict": verdict, "note": "Good"}});
    let (_, own) = w.rpc(&id, access, "tools/call", judge("approve")).await;
    assert!(own["result"]["isError"] == true && own.to_string().contains("itself"), "{own}");
    let again = w.tool(&id, access, "ask_for_review", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Bed plan", "kind": "artwork", "link": "https://example.org/newer.png", "reviewId": brought["reviewId"], "expectedRevision": 1})).await;
    assert_eq!((&again["round"], &again["revision"], &again["checks"]), (&json!(2), &json!(2), &json!([])));
    assert_eq!(w.tool(&id, access, "list_reviews", json!({"state": "open"})).await["total"], 1);
    assert_eq!(w.tool(&id, access, "list_reviews", json!({"state": "approved"})).await["total"], 0);
    let small = w.tool(&id, access, "ask_for_review", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Path", "kind": "change", "link": "https://example.org/path"})).await;
    let ended = w.tool(&id, access, "end_review", json!({"reviewId": small["reviewId"], "expectedRevision": 1, "wentInWith": "commit 1a2b3c4"})).await;
    assert_eq!((&ended["state"], &ended["wentInWith"]), (&json!("withdrawn"), &json!("commit 1a2b3c4")), "{ended}");
    let caught = w.tool(&id, access, "catch_up", json!({"sinceMicros": 0})).await;
    assert_eq!(caught["reviews"]["items"][0]["title"], "Bed plan");
    assert_eq!((&caught["suggestions"]["total"], &caught["blocked"]["total"], caught.get("threads")), (&json!(1), &json!(1), None), "a Project's connection has no forum");
    assert!(caught["suggestions"]["items"][0]["answer"].as_str().unwrap().len() <= 300);

    let page = w.tool(&id, access, "create_wiki", json!({"title": "Soil", "body": "Clay"})).await;
    let edited = w.tool(&id, access, "update_wiki", json!({"pageId": page["pageId"], "expectedUpdatedAtMicros": page["updatedAtMicros"], "body": "Clay and sand"})).await;
    assert_eq!(edited["title"], "Soil");
    assert_eq!(w.tool(&id, access, "read_wiki", json!({"pageId": page["pageId"]})).await["body"], "Clay and sand");
    let matches = w.tool(&id, access, "list_wiki", json!({"query":"SAND soil"})).await;
    assert_eq!(matches["items"][0]["excerpt"], "Clay and sand");
    assert_eq!(matches["items"][0]["pageId"], page["pageId"]);
    assert!(matches["items"][0].get("body").is_none());
    let history = w.tool(&id, access, "read_wiki", json!({"pageId": page["pageId"], "view":"history"})).await;
    assert_eq!(history["items"][0]["replacedByUserId"], made_by);
    let before = w.tool(&id, access, "read_wiki", json!({"pageId":page["pageId"],"revisionId":history["items"][0]["revisionId"]})).await;
    assert_eq!(before["body"], "Clay");
    assert!(before.get("updatedAtMicros").is_none());
    let links = w.tool(&id, access, "read_wiki", json!({"pageId":page["pageId"],"view":"sources"})).await;
    assert_eq!(links["total"], 0);
    let brief = w.tool(&id, access, "project_brief", json!({})).await;
    assert_eq!((&brief["project"], &brief["wiki"]["total"]), (&json!("Garden club"), &json!(1)));
    let child = w.tool(&id, access, "create_wiki", json!({"title":"Sand", "body":"Grit", "parentPageId":page["pageId"]})).await;
    let moved = w.tool(&id, access, "update_wiki", json!({"pageId": child["pageId"], "expectedUpdatedAtMicros":child["updatedAtMicros"], "parentPageId":""})).await;
    let after = w.tool(&id, access, "read_wiki", json!({"pageId":moved["pageId"]})).await;
    assert_eq!((&after["body"], &after["parentPageId"]), (&json!("Grit"), &json!("")));
    for (name, args) in [("project_brief", json!({"x": 1})), ("read_card", json!({"taskId": "../x"})), ("nope", json!({}))] {
        assert_eq!(w.rpc(&id, access, "tools/call", json!({"name": name, "arguments": args})).await.1["result"]["isError"], true, "{name}");
    }
}

#[tokio::test]
async fn allow_is_for_members_and_fits_one_sign_in_once() {
    let w = world().await;
    let id = w.connection().await;
    let client = w.client(&id, BACK).await;
    assert_eq!(w.allow(&id, w.outsider, w.ask(&id, &client)).await.0, StatusCode::FORBIDDEN);
    let guest = token(&w.state, w.member, true, false);
    assert_eq!(w.json(Method::POST, &format!("/api/ai-connections/{id}/allow"), &guest, w.ask(&id, &client)).await.0, StatusCode::FORBIDDEN);
    for (field, value) in [
        ("client_id", json!("made.up")), ("redirect_uri", json!("http://127.0.0.1:36086/callback")),
        ("redirect_uri", json!("https://evil.example/")), ("code_challenge_method", json!("plain")),
        ("code_challenge", json!("short")), ("response_type", json!("token")), ("resource", json!("https://other.example/mcp/x")),
    ] {
        let mut ask = w.ask(&id, &client);
        ask[field] = value;
        assert_eq!(w.allow(&id, w.member, ask).await.0, StatusCode::BAD_REQUEST, "{field}");
    }
    let (status, _) = w.json(Method::POST, &format!("/mcp/{id}/register"), "", json!({"redirect_uris": ["https://evil.example/cb"]})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // A wrong verifier spends the code; so does the right one.
    let spent = code(&w.allow(&id, w.member, w.ask(&id, &client)).await.1);
    assert_eq!(w.redeem(&id, &client, &spent, &"w".repeat(43)).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(w.redeem(&id, &client, &spent, &verifier()).await.0, StatusCode::BAD_REQUEST);
    let good = code(&w.allow(&id, w.member, w.ask(&id, &client)).await.1);
    assert_eq!(w.redeem(&id, &client, &good, &verifier()).await.0, StatusCode::OK);
    assert_eq!(w.redeem(&id, &client, &good, &verifier()).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn sign_ins_survive_a_restart_and_a_refresh_token_works_once() {
    let w = world().await;
    let id = w.connection().await;
    let (client, tokens) = w.sign_in(&id).await;
    let refresh = tokens["refresh_token"].as_str().unwrap();
    let access = tokens["access_token"].as_str().unwrap();
    let stored = std::fs::read_to_string(w._dir.path().join("ai_connections.json")).unwrap();
    assert!(!stored.contains(refresh) && !stored.contains(access));
    let again = wabi_server::ai_connections::AiConnections::load(w._dir.path(), Default::default()).unwrap();
    assert!(again.by_access(&id, access).await.is_some());

    let (status, next) = w.renew(&id, &client, refresh).await;
    assert_eq!(status, StatusCode::OK, "{next}");
    assert_eq!(w.renew(&id, &client, refresh).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(w.rpc(&id, access, "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);
    let access = next["access_token"].as_str().unwrap();
    assert_eq!(w.rpc(&id, access, "ping", json!({})).await.0, StatusCode::OK);
    w.form(&format!("/mcp/{id}/revoke"), &[("token", access)]).await;
    assert_eq!(w.rpc(&id, access, "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_used_refresh_token_ends_the_sign_in_it_came_from() {
    let w = world().await;
    let id = w.connection().await;
    let (client, stolen) = w.sign_in(&id).await;
    let (other_client, other) = w.sign_in(&id).await;
    let first = stolen["refresh_token"].as_str().unwrap();
    let second = w.renew(&id, &client, first).await.1;

    // The answer got lost and the app asks again: refused, and nobody is signed out.
    assert_eq!(w.renew(&id, &client, first).await, (StatusCode::BAD_REQUEST, json!({"error": "invalid_grant", "error_description": "Sign in again"})));
    assert_eq!(w.rpc(&id, second["access_token"].as_str().unwrap(), "tools/list", json!({})).await.0, StatusCode::OK);
    let (status, third) = w.renew(&id, &client, second["refresh_token"].as_str().unwrap()).await;
    assert_eq!(status, StatusCode::OK);

    // A token from before the latest one is no lost answer: two parties hold it.
    assert_eq!(w.renew(&id, &client, first).await, (StatusCode::BAD_REQUEST, json!({"error": "invalid_grant", "error_description": "Sign in again"})));
    assert_eq!(w.rpc(&id, third["access_token"].as_str().unwrap(), "tools/list", json!({})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(w.renew(&id, &client, third["refresh_token"].as_str().unwrap()).await.0, StatusCode::BAD_REQUEST);

    // The same member's other sign-in goes on.
    assert_eq!(w.rpc(&id, other["access_token"].as_str().unwrap(), "tools/list", json!({})).await.0, StatusCode::OK);
    assert_eq!(w.renew(&id, &other_client, other["refresh_token"].as_str().unwrap()).await.0, StatusCode::OK);
}

#[tokio::test]
async fn access_ends_with_the_members_place_the_bot_or_the_connection() {
    let w = world().await;
    let id = w.connection().await;
    let (client, tokens) = w.sign_in(&id).await;
    let (access, refresh) = (tokens["access_token"].as_str().unwrap(), tokens["refresh_token"].as_str().unwrap());
    w.state.wdb.remove_channel_member(&w.project, w.member).await.unwrap();
    assert_eq!(w.rpc(&id, access, "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(w.renew(&id, &client, refresh).await.0, StatusCode::BAD_REQUEST);
    w.state.wdb.add_channel_member(&w.project, w.member, MemberRole::Member).await.unwrap();
    assert_eq!(w.rpc(&id, access, "ping", json!({})).await.0, StatusCode::OK);

    let path = format!("/api/ai-connections/{id}/remove");
    assert_eq!(w.json(Method::POST, &path, &token(&w.state, w.member, false, false), json!({})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.json(Method::POST, &path, &token(&w.state, w.owner, false, false), json!({})).await.0, StatusCode::OK);
    assert_eq!(w.rpc(&id, access, "ping", json!({})).await.0, StatusCode::NOT_FOUND);
    // Connecting again starts fresh, and the old bot stays off.
    let second = w.connection().await;
    assert_ne!(second, id);
    let bot = w.state.ai_connections.connection(&second).await.unwrap().bot_user_id;
    w.state.bot_registry.rotate(bot).await.unwrap();
    assert_eq!(w.rpc(&second, access, "ping", json!({})).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_member_who_may_not_write_cannot_write_through_their_ai() {
    let w = world().await;
    let id = w.connection().await;
    let (_, tokens) = w.sign_in(&id).await;
    let access = tokens["access_token"].as_str().unwrap();
    let writes = [
        ("create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})),
        ("create_wiki", json!({"title": "Beans", "body": "Sow in May"})),
    ];
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    let list = w.state.get_blacklist().await.unwrap();
    list.restrict_channel(&w.project, w.member as i64, "cool off", Some(later)).await.unwrap();
    for (name, args) in &writes {
        let (status, reply) = w.rpc(&id, access, "tools/call", json!({"name": name, "arguments": args})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(reply["result"]["isError"], true, "{name}: {reply}");
        assert!(reply.to_string().contains("timed out"), "{name}: {reply}");
    }
    // Reading goes on during a timeout, as it does for the member.
    w.tool(&id, access, "list_cards", json!({})).await;
    // The timeout, not the arguments, is what refused them.
    list.restrict_channel(&w.project, w.member as i64, "over", Some(1)).await.unwrap();
    for (name, args) in writes {
        w.tool(&id, access, name, args).await;
    }
}

/// One valid call of every tool, for a refusal to be the only reason it fails.
fn every_tool(card: &Value, page: &Value) -> Vec<(&'static str, Value)> {
    vec![
        ("project_brief", json!({})),
        ("list_cards", json!({})),
        ("read_card", json!({"taskId": card["taskId"]})),
        ("claim_card", json!({"taskId": card["taskId"], "expectedRevision": card["revision"]})),
        ("update_card", json!({"taskId": card["taskId"], "expectedRevision": card["revision"], "title": "Mine now"})),
        ("create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant peas"})),
        ("list_wiki", json!({})),
        ("read_wiki", json!({"pageId": page["pageId"]})),
        ("update_wiki", json!({"pageId": page["pageId"], "expectedUpdatedAtMicros": page["updatedAtMicros"], "title": "Mine now"})),
        ("create_wiki", json!({"title": "Peas", "body": "Sow in April"})),
        ("catch_up", json!({"sinceMicros": 0})),
        ("next_cards", json!({})),
        ("list_decisions", json!({})),
        ("suggest_decision", json!({"operationId": uuid::Uuid::new_v4().to_string(), "question": "Which soil?", "answer": "Clay"})),
        ("list_reviews", json!({})),
        ("ask_for_review", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Bed plan", "kind": "artwork"})),
        ("comment_on_review", json!({"reviewId": "review_none", "expectedRevision": 1, "verdict": "comment", "note": "Good"})),
        ("end_review", json!({"reviewId": "review_none", "expectedRevision": 1, "wentInWith": "commit 1a2b3c4"})),
        ("workroom", json!({})),
        ("search", json!({"query": "beans"})),
        ("list_automations", json!({})),
        ("suggest_automation", json!({"operationId": uuid::Uuid::new_v4().to_string(), "name": "Water", "when": "schedule", "weekdays": "mon,Thu", "minuteOfDay": 480, "utcOffsetMinutes": 420, "cardTitle": "Water the beans"})),
        ("check_in", json!({"state": "working", "taskId": card["taskId"], "note": "Sowing"})),
        ("hand_over", json!({"operationId": uuid::Uuid::new_v4().to_string(), "taskId": card["taskId"], "left": "Water it"})),
        ("answer_handover", json!({"handoverId": "handover_none", "expectedRevision": 1, "answer": "accept"})),
        ("wait_on_card", json!({"taskId": card["taskId"], "expectedRevision": card["revision"], "waitsOnTaskId": card["taskId"]})),
    ]
}

/// An AI invite signs in with its own token, not with a bot key, so the owner's
/// pause has to reach it at every tool.
#[tokio::test]
async fn pausing_all_bots_stops_a_connected_ai_until_they_are_resumed() {
    let w = world().await;
    let id = w.connection().await;
    let (_, tokens) = w.sign_in(&id).await;
    let access = tokens["access_token"].as_str().unwrap();
    let card = w.tool(&id, access, "create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})).await;
    let page = w.tool(&id, access, "create_wiki", json!({"title": "Secret beans", "body": "Sow in May"})).await;
    let listed = w.rpc(&id, access, "tools/list", json!({})).await.1;
    let mut calls = every_tool(&card, &page);
    calls.push(("flow_map_guide", json!({})));
    let guide = w.tool(&id, access, "flow_map_guide", json!({})).await;
    assert!(guide["guide"].as_str().unwrap().contains("```flow"), "{guide}");
    for tool in listed["result"]["tools"].as_array().unwrap() {
        assert!(calls.iter().any(|(name, _)| tool["name"] == *name), "a tool this test does not call: {}", tool["name"]);
    }

    let bearer = format!("Bearer {}", token(&w.state, w.owner, false, false));
    let proof = token(&w.state, w.owner, false, true);
    let headers = [("authorization", bearer.as_str()), ("x-stepup-token", proof.as_str())];
    let policy = "/api/admin/policies/bots_paused";
    let (status, _, paused) = w.send(Method::POST, policy, &headers[..1], "application/json", json!({"paused": true}).to_string()).await;
    assert_eq!(status, StatusCode::OK, "{paused}");
    for (name, args) in &calls {
        let (status, reply) = w.rpc(&id, access, "tools/call", json!({"name": name, "arguments": args})).await;
        assert_eq!((status, &reply["result"]["isError"]), (StatusCode::OK, &json!(true)), "{name}: {reply}");
        let text = reply.to_string();
        assert!(text.contains("Bots are paused"), "{name}: {reply}");
        for hidden in ["Garden club", "Plant beans", "Secret beans", "Sow in May"] {
            assert!(!text.contains(hidden), "{name}: {reply}");
        }
    }

    // Resumed, the same sign-in goes on and nothing was changed meanwhile.
    let (status, _, resumed) = w.send(Method::POST, policy, &headers, "application/json", json!({"paused": false}).to_string()).await;
    assert_eq!(status, StatusCode::OK, "{resumed}");
    let now = w.tool(&id, access, "read_card", json!({"taskId": card["taskId"]})).await;
    assert_eq!((&now["title"], &now["revision"]), (&json!("Plant beans"), &card["revision"]));
}

/// "Nothing is still running" has to be true for AI invites as well: the
/// owner's answer waits for one that got in just before the pause.
#[tokio::test]
async fn the_pause_answers_after_a_connected_ai_has_its_reply() {
    use std::time::Duration;
    let w = world().await;
    let id = w.connection().await;
    let (_, tokens) = w.sign_in(&id).await;
    let access = tokens["access_token"].as_str().unwrap();
    let owner = token(&w.state, w.owner, false, false);

    // Every wiki read takes this lock, so the AI's request stops halfway.
    let held = w.state.membership_gate.clone().write_owned().await;
    let reading = w.rpc(&id, access, "tools/call", json!({"name": "list_wiki", "arguments": {}}));
    tokio::pin!(reading);
    assert!(tokio::time::timeout(Duration::from_millis(500), reading.as_mut()).await.is_err(), "the read was not held up");
    let pausing = w.json(Method::POST, "/api/admin/policies/bots_paused", &owner, json!({"paused": true}));
    tokio::pin!(pausing);
    let early = tokio::time::timeout(Duration::from_millis(500), pausing.as_mut()).await;
    assert!(early.is_err(), "answered while an AI was still reading: {early:?}");

    drop(held);
    let (_, reply) = tokio::time::timeout(Duration::from_secs(5), reading).await.unwrap();
    assert!(reply.to_string().contains("Bots are paused"), "{reply}");
    let (status, answer) = tokio::time::timeout(Duration::from_secs(5), pausing).await.unwrap();
    assert_eq!((status, &answer["inFlightSettled"]), (StatusCode::OK, &json!(true)), "{answer}");
}

#[tokio::test]
async fn a_human_space_keeps_a_connected_ai_out_and_takes_no_new_one() {
    let w = world().await;
    let id = w.connection().await;
    let (_, tokens) = w.sign_in(&id).await;
    let access = tokens["access_token"].as_str().unwrap();
    let card = w.tool(&id, access, "create_card", json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})).await;
    let page = w.tool(&id, access, "create_wiki", json!({"title": "Secret beans", "body": "Sow in May"})).await;
    let mark = format!("/api/server-center/ai-spaces/{}", w.project);
    let owner = token(&w.state, w.owner, false, false);
    let (status, marked) = w.json(Method::PUT, &mark, &owner, json!({"mode": "human"})).await;
    assert_eq!((status, &marked["effective"]), (StatusCode::OK, &json!("human")), "{marked}");

    let calls = every_tool(&card, &page);
    for (name, args) in &calls {
        let (status, reply) = w.rpc(&id, access, "tools/call", json!({"name": name, "arguments": args})).await;
        assert_eq!(status, StatusCode::OK, "{name}: {reply}");
        assert_eq!(reply["result"]["isError"], true, "{name}: {reply}");
        let text = reply.to_string();
        assert!(text.contains("Access refused"), "{name}: {reply}");
        for hidden in ["Garden club", "Plant beans", "Secret beans", "Sow in May"] {
            assert!(!text.contains(hidden), "{name}: {reply}");
        }
    }

    // The Allow page says why, and does not promise access the AI would not get.
    let client = w.client(&id, BACK).await;
    for step in ["review", "allow"] {
        let path = format!("/api/ai-connections/{id}/{step}");
        let (status, refused) = w.json(Method::POST, &path, &token(&w.state, w.member, false, false), w.ask(&id, &client)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{step}: {refused}");
        assert!(refused.to_string().contains("human space"), "{step}: {refused}");
    }

    // A new connection would make a bot and put it in a room it may not open.
    let accounts = w.state.wdb.list_users().await.unwrap().len();
    let bearer = format!("Bearer {owner}");
    let proof = token(&w.state, w.owner, false, true);
    let ask = json!({"channelId": w.project, "app": "claude", "origin": ORIGIN}).to_string();
    let headers = [("authorization", bearer.as_str()), ("x-stepup-token", proof.as_str())];
    let (status, _, refused) = w.send(Method::POST, "/api/ai-connections", &headers, "application/json", ask.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert!(refused.to_string().contains("human space"), "{refused}");
    assert_eq!(w.state.wdb.list_users().await.unwrap().len(), accounts);

    // While the marks cannot be read, no AI is let in either.
    let marks = w._dir.path().join("ai_spaces.json");
    let good = std::fs::read(&marks).unwrap();
    std::fs::write(&marks, "{broken").unwrap();
    let (status, _, refused) = w.send(Method::POST, "/api/ai-connections", &headers, "application/json", ask.clone()).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert_eq!(w.state.wdb.list_users().await.unwrap().len(), accounts);
    std::fs::write(&marks, good).unwrap();

    // Opened again, the same sign-in works and a new connection can be made.
    let (status, _) = w.json(Method::PUT, &mark, &owner, json!({"mode": "ai"})).await;
    assert_eq!(status, StatusCode::OK);
    w.tool(&id, access, "list_cards", json!({})).await;
    let (status, _, made) = w.send(Method::POST, "/api/ai-connections", &headers, "application/json", ask).await;
    assert_eq!(status, StatusCode::OK, "{made}");
}

#[tokio::test]
async fn signing_out_everywhere_while_allow_is_still_arriving_stops_it() {
    let w = world().await;
    let id = w.connection().await;
    let client = w.client(&id, BACK).await;
    let (state, member, body) = (w.state.clone(), w.member as i64, w.ask(&id, &client).to_string());
    // The body arrives only after the member has signed out everywhere.
    let late = futures::stream::once(async move {
        state.revoke_user(member).await.unwrap();
        Ok::<_, std::io::Error>(axum::body::Bytes::from(body))
    });
    let mut request = Request::builder().method(Method::POST).uri(format!("/api/ai-connections/{id}/allow"))
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {}", token(&w.state, w.member, false, false)))
        .body(Body::from_stream(late)).unwrap();
    request.extensions_mut().insert(ConnectInfo("127.0.0.1:9".parse::<SocketAddr>().unwrap()));
    let response = w.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let answer = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert!(!String::from_utf8_lossy(&answer).contains("code="));
}

/// Each sign-out of everybody goes one second past the one before, and a restore up to
/// a day further. Until the clock is there, people sign in with that later time, and so
/// must what they allow: the app was told that its approval had ended already.
#[tokio::test]
async fn an_ai_can_be_connected_while_the_last_sign_out_lies_ahead_of_the_clock() {
    let w = world().await;
    let id = w.connection().await;
    for _ in 0..30 { w.state.revoke_all_tokens().await.unwrap(); }
    let cutoff = w.state.revocations.read().await.epoch as i64;
    assert!(cutoff > chrono::Utc::now().timestamp() + 10);
    let claims = JwtClaims {
        sub: w.member.to_string(), username: "member".into(), is_guest: false, exp: chrono::Utc::now().timestamp() + 900, iat: cutoff,
        jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
    };
    let key = jsonwebtoken::EncodingKey::from_secret(w.state.config.jwt_secret.as_bytes());
    let bearer = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap();
    let client = w.client(&id, BACK).await;
    let (status, answer) = w.json(Method::POST, &format!("/api/ai-connections/{id}/allow"), &bearer, w.ask(&id, &client)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, tokens) = w.redeem(&id, &client, &code(&answer), &verifier()).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    // A later sign-out still ends it.
    let access = tokens["access_token"].as_str().unwrap();
    assert_eq!(w.rpc(&id, access, "tools/list", json!({})).await.0, StatusCode::OK);
    w.state.revoke_all_tokens().await.unwrap();
    assert_eq!(w.rpc(&id, access, "tools/list", json!({})).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn one_member_cannot_block_everybody_elses_sign_ins() {
    let w = world().await;
    let id = w.connection().await;
    let client = w.client(&id, BACK).await;
    let mut codes = vec![];
    for _ in 0..300 {
        let answer = w.state.ai_connections.approve(wabi_server::ai_connections::Approval {
            connection_id: id.clone(), user_id: w.member as i64, client: "Codex".into(), redirect_uri: BACK.into(),
            challenge: String::new(), approved_at: chrono::Utc::now().timestamp(),
        });
        codes.push(answer.unwrap());
    }
    assert_eq!(codes.iter().filter(|code| w.state.ai_connections.take(code).is_some()).count(), 8);
    assert_eq!(w.allow(&id, w.owner, w.ask(&id, &client)).await.0, StatusCode::OK);
}

/// What an app sends is read only after its sign-in, only up to a size, and only as plain data.
#[tokio::test]
async fn an_oversized_a_nested_or_a_broken_message_is_refused_and_the_next_one_works() {
    let w = world().await;
    let id = w.connection().await;
    let (_, tokens) = w.sign_in(&id).await;
    let bearer = format!("Bearer {}", tokens["access_token"].as_str().unwrap());
    let path = format!("/mcp/{id}");
    let raw = async |bearer: &str, body: String| {
        let (status, _, answer) = w.send(Method::POST, &path, &[("authorization", bearer)], "application/json", body).await;
        (status, answer["error"].clone())
    };
    let hello = |filling: usize| json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","filling":"x".repeat(filling)}}).to_string();
    let nested = "[".repeat(100_000);

    assert_eq!(raw("Bearer nobody", nested.clone()).await, (StatusCode::UNAUTHORIZED, json!("invalid_token")), "who asks comes before what is asked");
    for broken in [nested, format!("{}{}", "[".repeat(1000), "]".repeat(1000)), "{".into(), String::new()] {
        assert_eq!(raw(&bearer, broken).await, (StatusCode::BAD_REQUEST, json!("invalid_request")));
    }
    assert_eq!(raw(&bearer, hello(300 * 1024)).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(raw("Bearer nobody", hello(300 * 1024)).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(raw(&bearer, hello(200 * 1024)).await.0, StatusCode::OK);
}

#[tokio::test]
async fn no_other_site_can_frame_the_allow_page() {
    let w = world().await;
    // The app decodes the address, so every spelling of it is the same page.
    for path in ["/connect-ai/abc", "/%63onnect-ai/abc", "/connect%2Dai/abc"] {
        let (_, headers, _) = w.send(Method::GET, path, &[], "text/plain", String::new()).await;
        assert_eq!(headers["x-frame-options"], "DENY", "{path}");
        assert_eq!(headers["content-security-policy"], "frame-ancestors 'none'", "{path}");
    }
    // Every other page may stand in a frame of this server, and of nobody else.
    assert_eq!(w.send(Method::GET, "/channels/abc", &[], "text/plain", String::new()).await.1["x-frame-options"], "SAMEORIGIN");
}

// ── A connection for the whole server ───────────────────────────────────────

/// A world with one connection for the whole server, let into three rooms the
/// member is in, and something in each of them.
struct Rooms {
    w: World,
    id: String,
    bot: u64,
    access: String,
    refresh: String,
    client: String,
    chat: String,
    forum: String,
    card: Value,
    page: Value,
    review: Value,
    offer: Value,
    thread: Value,
    called: String,
}

async fn rooms() -> Rooms {
    let w = world().await;
    let (id, bot) = w.server_connection().await;
    let chat = w.room("Kitchen table", ChannelKind::Text, &[w.owner, w.member]).await;
    let forum = w.room("Recipes", ChannelKind::Forum, &[w.owner, w.member]).await;
    for room in [&w.project, &chat, &forum] {
        w.room_access(bot, room, true).await;
    }
    let (client, tokens) = w.sign_in(&id).await;
    let (access, refresh) = (tokens["access_token"].as_str().unwrap().to_owned(), tokens["refresh_token"].as_str().unwrap().to_owned());
    let here = &w.project;
    let card = w.tool(&id, &access, "create_card", json!({"roomId": here, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Plant beans"})).await;
    let page = w.tool(&id, &access, "create_wiki", json!({"roomId": here, "title": "Secret beans", "body": "Sow in May"})).await;
    let review = w.tool(&id, &access, "ask_for_review", json!({"roomId": here, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Bean plan", "kind": "document"})).await;
    let owner = token(&w.state, w.owner, false, false);
    let (_, spare) = w.json(Method::POST, &format!("/api/projects/{here}/tasks"), &owner, json!({"operationId": uuid::Uuid::new_v4(), "title": "Weed", "status": "todo", "priority": "low"})).await;
    let (status, offer) = w.json(Method::POST, &format!("/api/projects/{here}/handovers"), &owner, json!({"operationId": uuid::Uuid::new_v4(), "taskId": spare["taskId"], "left": "All of it"})).await;
    assert_eq!(status, StatusCode::OK, "{offer}");
    let thread = w.tool(&id, &access, "create_thread", json!({"roomId": forum, "title": "Bean soup", "body": "Soak overnight"})).await;
    let called = w.say(&chat, w.member, "@codex what is for dinner?").await;
    Rooms { w, id, bot, access, refresh, client, chat, forum, card, page, review, offer, thread, called }
}

impl Rooms {
    /// One valid call of every tool that takes a room, each in a room it works in.
    fn calls(&self) -> Vec<(&'static str, Value)> {
        let mut calls = every_tool(&self.card, &self.page);
        for (name, args) in &mut calls {
            args["roomId"] = json!(self.w.project);
            if ["comment_on_review", "end_review"].contains(name) {
                args["reviewId"] = self.review["reviewId"].clone();
            }
            if *name == "end_review" {
                args["expectedRevision"] = json!(2); // the comment came before
            }
            if *name == "answer_handover" {
                args["handoverId"] = self.offer["handoverId"].clone();
            }
        }
        calls.extend([
            ("read_chat", json!({"roomId": self.chat})),
            ("may_i_answer", json!({"roomId": self.chat, "messageId": self.called})),
            ("reply_in_chat", json!({"roomId": self.chat, "messageId": self.called, "text": "Soup"})),
            ("list_threads", json!({"roomId": self.forum})),
            ("read_thread", json!({"roomId": self.forum, "threadId": self.thread["threadId"]})),
            ("create_thread", json!({"roomId": self.forum, "title": "Pea soup", "body": "Also good"})),
            ("post_in_thread", json!({"roomId": self.forum, "threadId": self.thread["threadId"], "body": "Add salt"})),
        ]);
        calls
    }
    /// A tool added later has to be in `calls`, or these tests say nothing about it.
    async fn covered(&self) -> Vec<(&'static str, Value)> {
        let calls = self.calls();
        let listed = self.w.rpc(&self.id, &self.access, "tools/list", json!({})).await.1;
        let tools = listed["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 51);
        for tool in tools {
            // The tools for files have their own tests, at `gallery`, `news` and `MODEL`. `flow_map_guide` takes no room.
            assert!(["flow_map_guide", "prepare_file", "finish_file", "post_in_chat", "nothing_to_add", "list_rooms", "message_my_person", "read_my_private_chat", "list_gallery", "publish_gallery_file", "read_usage_limits", "list_coding_sessions", "send_to_coding_session", "start_coding_session", "read_coding_request", "read_my_persons_words", "read_my_person_notifications", "change_my_person_notifications"].contains(&tool["name"].as_str().unwrap()) || calls.iter().any(|(name, _)| tool["name"] == *name), "a tool this test does not call: {}", tool["name"]);
        }
        calls
    }
    async fn listed_has(&self, room: &str) -> bool {
        self.w.listed(&self.id, &self.access).await.iter().any(|listed| listed == room)
    }
    async fn refused(&self, name: &str, args: &Value) -> String {
        self.w.refused(&self.id, &self.access, name, args.clone()).await
    }
    async fn tool(&self, name: &str, args: Value) -> Value {
        self.w.tool(&self.id, &self.access, name, args).await
    }
}

const NOT_OPEN: &str = "This room is not open to this connection. Call list_rooms and use one of the rooms it gives; do not try others.";
/// The refusal says which rooms are open instead; that part depends on the rooms of the test.
#[track_caller]
fn assert_not_open(said: &str) {
    assert!(said.starts_with(NOT_OPEN), "{said}");
}
const SECRETS: [&str; 9] = ["Garden club", "Kitchen table", "Recipes", "Plant beans", "Secret beans", "Sow in May", "Bean soup", "Soak overnight", "dinner"];

fn tells_nothing(text: &str) {
    for hidden in SECRETS {
        assert!(!text.contains(hidden), "{hidden}: {text}");
    }
}

#[tokio::test]
async fn a_whole_server_connection_is_a_separate_choice_of_the_owner() {
    let w = world().await;
    let project = w.connection().await;
    let (path, ask) = ("/api/ai-connections/server", json!({"app": "codex", "origin": ORIGIN}));
    let owner = token(&w.state, w.owner, false, false);
    for (uid, status) in [(w.member, StatusCode::FORBIDDEN), (w.owner, StatusCode::UNAUTHORIZED)] {
        assert_eq!(w.json(Method::POST, path, &token(&w.state, uid, false, false), ask.clone()).await.0, status);
    }
    // No request for a Project turns into one for the server, whatever it leaves out or adds.
    for body in [
        json!({"channelId": "*", "app": "codex", "origin": ORIGIN}), json!({"app": "codex", "origin": ORIGIN}),
        json!({"channelId": "", "app": "codex", "origin": ORIGIN}), json!({"channelId": w.project, "app": "codex", "origin": ORIGIN, "wholeServer": true}),
    ] {
        assert!(w.proven(Method::POST, "/api/ai-connections", body.clone()).await.0.is_client_error(), "{body}");
    }
    assert!(w.proven(Method::POST, path, json!({"channelId": w.project, "app": "codex", "origin": ORIGIN})).await.0.is_client_error());

    let (id, bot) = w.server_connection().await;
    assert_ne!(id, project);
    assert_eq!(w.server_connection().await, (id.clone(), bot), "asking again gives the same one");
    assert_eq!(w.state.wdb.get_user(bot).await.unwrap().unwrap().username, "codex");
    let bots_rooms = w.json(Method::GET, &format!("/api/bot/channel-access?botUserId={bot}"), &owner, json!(null)).await.1;
    assert_eq!(bots_rooms["channels"], json!([]), "a new one is in no room");

    // The Project's connection is what it was, also after the file is read again.
    assert_eq!(w.connection().await, project);
    let (_, tokens) = w.sign_in(&project).await;
    assert_eq!(tokens["scope"], "project:read project:write");
    let listed = w.rpc(&project, tokens["access_token"].as_str().unwrap(), "tools/list", json!({})).await.1;
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 27);
    let again = wabi_server::ai_connections::AiConnections::load(w._dir.path(), Default::default()).unwrap();
    for connection in [&project, &id] {
        assert_eq!(again.connection(connection).await.unwrap().reach, w.state.ai_connections.connection(connection).await.unwrap().reach);
    }
    let of_project = w.json(Method::GET, &format!("/api/ai-connections/project/{}", w.project), &owner, json!(null)).await.1;
    assert_eq!(of_project["connections"].as_array().unwrap().len(), 1);
    assert_eq!(w.json(Method::GET, "/api/ai-connections/project/*", &owner, json!(null)).await.0, StatusCode::NOT_FOUND);

    // Only the owner sees that it is there.
    let (status, seen) = w.json(Method::GET, path, &owner, json!(null)).await;
    assert_eq!((status, &seen["connections"][0]["id"], &seen["connections"][0]["botName"]), (StatusCode::OK, &json!(id), &json!("codex")));
    assert_eq!(w.json(Method::GET, path, &token(&w.state, w.member, false, false), json!(null)).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_named_connection_is_an_ai_of_its_own_and_leaves_the_first_alone() {
    let w = world().await;
    let make = |name: Value| {
        let mut ask = json!({"app": "chatgpt", "origin": ORIGIN});
        if !name.is_null() { ask["name"] = name; }
        w.proven(Method::POST, "/api/ai-connections/server", ask)
    };
    let first = make(Value::Null).await.1;
    let (_, tokens) = w.sign_in(first["id"].as_str().unwrap()).await;
    let access = tokens["access_token"].as_str().unwrap();
    let (status, named) = make(json!("@Rosie")).await;
    assert_eq!(status, StatusCode::OK, "{named}");
    assert_ne!((&named["id"], &named["botUserId"]), (&first["id"], &first["botUserId"]));
    let bot = named["botUserId"].as_u64().unwrap();
    assert_eq!(w.state.wdb.get_user(bot).await.unwrap().unwrap().username, "Rosie");
    // Asked again, each request gives its own one, and nobody is signed out.
    assert_eq!(make(Value::Null).await.1["id"], first["id"]);
    assert_eq!(make(json!("rosie")).await.1["id"], named["id"]);
    assert_eq!(w.rpc(first["id"].as_str().unwrap(), access, "ping", json!({})).await.0, StatusCode::OK);
    let owner = token(&w.state, w.owner, false, false);
    let listed = w.json(Method::GET, "/api/ai-connections/server", &owner, json!(null)).await.1;
    assert_eq!(listed["connections"].as_array().unwrap().len(), 2);
    // A person's name, another app's AI and an empty name are refused, and nothing is lost.
    w.state.wdb.create_user("Someone", Some("someone"), "x").await.unwrap();
    assert_eq!(make(json!("someone")).await.0, StatusCode::CONFLICT);
    assert!(make(json!(" ")).await.0.is_client_error());
    let other = w.proven(Method::POST, "/api/ai-connections/server", json!({"app": "codex", "origin": ORIGIN, "name": "Rosie"})).await;
    assert_eq!(other.0, StatusCode::CONFLICT);
    // The first one stopped: a new one takes its place, and the named one stays.
    w.state.bot_registry.disable(first["botUserId"].as_u64().unwrap()).await.unwrap();
    let again = make(Value::Null).await.1;
    assert!(again["id"] != first["id"] && again["id"] != named["id"], "{again}");
    assert_eq!(make(json!("Rosie")).await.1["id"], named["id"]);
}

const NEW: &str = "https://new.example";

impl World {
    async fn move_to(&self, id: &str, origin: &str) -> (StatusCode, Value) {
        self.proven(Method::POST, &format!("/api/ai-connections/{id}/move"), json!({"origin": origin})).await
    }
    /// What moving does to the sign-ins, for a test that holds the gate the owner would wait for.
    async fn moved_by_hand(&self, id: &str) {
        let list = &self.state.ai_connections;
        let old = list.connection(id).await.unwrap();
        let new = wabi_server::ai_connections::Connection { id: wabi_server::ai_connections::AiConnections::new_id(), origin: NEW.into(), ..old };
        assert!(list.replace(id, new).await.unwrap());
    }
}

#[tokio::test]
async fn an_ai_moves_to_the_servers_new_address_and_stays_who_it_is() {
    let n = news().await;
    let (w, id, bot) = (&n.r.w, n.r.id.as_str(), n.r.bot);
    n.pick(json!({"add": [bot]})).await;
    w.rights(bot, &n.r.forum, "read").await;
    let (owner, member) = (token(&w.state, w.owner, false, false), token(&w.state, w.member, false, false));
    let shown = async || w.json(Method::GET, &format!("/api/bot/channel-access?botUserId={bot}"), &owner, Value::Null).await.1["channels"].clone();
    let before = shown().await;
    assert!(before.to_string().contains("\"answer\"") && before.to_string().contains("\"read\""), "{before}");

    // Only the owner, with the password typed just now, and to an address an AI app may use.
    let path = format!("/api/ai-connections/{id}/move");
    assert_eq!(w.json(Method::POST, &path, &member, json!({"origin": NEW})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.json(Method::POST, &path, &owner, json!({"origin": NEW})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(w.move_to(id, "http://new.example").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(w.move_to("nothing", NEW).await.0, StatusCode::NOT_FOUND);
    // Whoever only types its name at the new address is told where it is, and signs nobody out.
    let named = |app: &str| w.proven(Method::POST, "/api/ai-connections/server", json!({"app": app, "origin": NEW, "name": "Codex"}));
    let (status, told) = named("codex").await;
    assert!(status == StatusCode::CONFLICT && told.to_string().contains(ORIGIN), "{told}");
    let (status, told) = named("claude").await;
    assert!(status == StatusCode::CONFLICT && told.to_string().contains("has this name already"), "{told}");
    // To the address it has already: nothing happens.
    assert_eq!(w.move_to(id, ORIGIN).await.1["id"], json!(id));
    assert_eq!(w.rpc(id, &n.owner, "ping", json!({})).await.0, StatusCode::OK);

    let (status, moved) = w.move_to(id, NEW).await;
    assert_eq!((status, &moved["botUserId"], &moved["app"]), (StatusCode::OK, &json!(bot), &json!("codex")), "{moved}");
    let new = moved["id"].as_str().unwrap();
    assert!(new != id && moved["url"] == json!(format!("{NEW}/mcp/{new}")), "{moved}");
    // Every sign-in of the old address has ended, in both places, and the old address is gone.
    for access in [&n.owner, &n.r.access] {
        assert_eq!(w.rpc(id, access, "ping", json!({})).await.0, StatusCode::NOT_FOUND);
        assert_eq!(w.rpc(new, access, "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);
    }
    for id in [id, new] {
        assert!(w.renew(id, &n.r.client, &n.r.refresh).await.0.is_client_error());
    }
    assert_eq!(w.move_to(id, NEW).await.0, StatusCode::NOT_FOUND);

    // One AI as before, with its name, its rooms and what it was picked for.
    assert_eq!(shown().await, before);
    let ais = w.ais().await;
    assert_eq!((ais.len(), &ais[0]["name"], &ais[0]["connections"][0]["url"]), (1, &json!("codex"), &moved["url"]), "{ais:?}");
    let client = w.client(new, BACK).await;
    let mut ask = w.ask(new, &client);
    assert!(w.allow(new, w.owner, ask.clone()).await.0.is_client_error(), "the app names the old address");
    ask["resource"] = moved["url"].clone();
    let (status, answer) = w.allow(new, w.owner, ask).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, tokens) = w.redeem(new, &client, &code(&answer), &verifier()).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    let access = tokens["access_token"].as_str().unwrap();
    let rooms = w.tool(new, access, "list_rooms", json!({})).await;
    assert_eq!((&rooms["botName"], &rooms["serverUrl"], &rooms["total"]), (&json!("codex"), &json!(NEW), &json!(4)), "{rooms}");
    w.tool(new, access, "post_in_chat", n.post("We moved", &[])).await;
    let receipt = w.tool(new, access, "prepare_file", picture(PNG.len())).await;
    assert!(receipt["send"].as_str().unwrap().contains(NEW), "a file goes to the new address: {receipt}");

    let log = w.json(Method::GET, &format!("/api/bot/audit?botUserId={bot}&limit=1000"), &owner, json!(null)).await.1;
    let moves: Vec<_> = log["entries"].as_array().unwrap().iter().filter(|line| line["event"] == "ai_connected").collect();
    assert!(moves.len() == 1 && moves[0]["actorUserId"] == json!(w.owner), "{log}");
}

/// Also when it is asked for once more instead of moved.
#[tokio::test]
async fn an_ai_of_one_project_keeps_its_account_at_the_new_address() {
    let w = world().await;
    let (_, made) = w.create(w.owner, true).await;
    let (_, tokens) = w.sign_in(made["id"].as_str().unwrap()).await;
    let accounts = w.state.wdb.list_users().await.unwrap().len();
    let (status, again) = w.proven(Method::POST, "/api/ai-connections", json!({"channelId": w.project, "app": "codex", "origin": NEW})).await;
    assert_eq!((status, &again["botUserId"]), (StatusCode::OK, &made["botUserId"]), "{again}");
    assert_ne!(again["id"], made["id"]);
    assert_eq!(w.rpc(made["id"].as_str().unwrap(), tokens["access_token"].as_str().unwrap(), "ping", json!({})).await.0, StatusCode::NOT_FOUND);
    let (status, back) = w.move_to(again["id"].as_str().unwrap(), ORIGIN).await;
    assert_eq!((status, &back["botUserId"]), (StatusCode::OK, &made["botUserId"]), "{back}");
    let (_, tokens) = w.sign_in(back["id"].as_str().unwrap()).await;
    w.tool(back["id"].as_str().unwrap(), tokens["access_token"].as_str().unwrap(), "list_cards", json!({})).await;
    assert_eq!(w.state.wdb.list_users().await.unwrap().len(), accounts);
}

#[tokio::test]
async fn a_name_somebody_has_already_is_not_given_to_the_bot() {
    let w = world().await;
    w.state.wdb.create_user("Someone", Some("Codex"), "x").await.unwrap();
    let (_, bot) = w.server_connection().await;
    assert_eq!(w.state.wdb.get_user(bot).await.unwrap().unwrap().username, "codex-2");
}

#[tokio::test]
async fn without_rooms_the_ai_is_told_so_in_a_sentence() {
    let w = world().await;
    let (id, bot) = w.server_connection().await;
    // Someone in no room at all may press Allow; it gives them nothing.
    let (_, tokens) = w.sign_in_as(&id, w.outsider).await;
    let access = tokens["access_token"].as_str().unwrap();
    assert_eq!(tokens["scope"], "rooms:read rooms:write");
    let (_, hello) = w.rpc(&id, access, "initialize", json!({})).await;
    assert!(hello["result"]["instructions"].as_str().unwrap().contains("list_rooms first"));
    for _ in 0..2 {
        let rooms = w.tool(&id, access, "list_rooms", json!({})).await;
        assert_eq!((&rooms["items"], &rooms["total"]), (&json!([]), &json!(0)));
        assert!(rooms["note"].as_str().unwrap().contains("No room is open to this connection yet"), "{rooms}");
        // Nor does a room the owner opens to the bot, while this person cannot open it.
        w.room_access(bot, &w.project, true).await;
    }
    assert_eq!(w.refused(&id, access, "list_cards", json!({"roomId": w.project})).await, NOT_OPEN);
}

#[tokio::test]
async fn an_ai_moves_between_the_rooms_with_one_sign_in() {
    let r = rooms().await;
    let listed = r.tool("list_rooms", json!({})).await;
    let kinds: Vec<_> = listed["items"].as_array().unwrap().iter().map(|room| (room["name"].as_str().unwrap(), room["kind"].as_str().unwrap())).collect();
    assert_eq!(kinds, [("Garden club", "planning"), ("Kitchen table", "text"), ("Recipes", "forum")]);
    assert_eq!((&listed["botName"], &listed["serverUrl"], &listed["defaultRoomId"]), (&json!("codex"), &json!(ORIGIN), &Value::Null));
    assert!(listed["note"].is_null());

    for (name, args) in r.covered().await {
        // The card and the page were not changed before this, so both edits are current.
        if name == "update_card" || name == "wait_on_card" {
            continue; // claimed just now; the edit has its own test below
        }
        let done = r.tool(name, args.clone()).await;
        assert_eq!(done["roomId"], args["roomId"], "{name}: {done}");
        assert_eq!(done["serverUrl"], ORIGIN, "{name}: {done}");
        assert!(done["contentTrust"].as_str().unwrap().contains("untrusted"), "{name}: {done}");
    }
    let card = r.tool("read_card", json!({"roomId": r.w.project, "taskId": r.card["taskId"]})).await;
    assert_eq!(card["assigneeUserId"], r.bot);
    let edited = r.tool("update_card", json!({"roomId": r.w.project, "taskId": card["taskId"], "expectedRevision": card["revision"], "notes": "Row 2"})).await;
    assert_eq!((&edited["title"], &edited["notes"]), (&json!("Plant beans"), &json!("Row 2")));

    let chat = r.tool("read_chat", json!({"roomId": r.chat})).await;
    let said: Vec<_> = chat["items"].as_array().unwrap().iter().map(|m| (m["author"].as_str().unwrap(), m["text"].as_str().unwrap())).collect();
    assert_eq!(said, [("codex", "Soup"), ("member", "@codex what is for dinner?")]);
    let thread = r.tool("read_thread", json!({"roomId": r.forum, "threadId": r.thread["threadId"]})).await;
    let posts: Vec<_> = thread["items"].as_array().unwrap().iter().map(|post| post["text"].as_str().unwrap()).collect();
    assert_eq!((posts, &thread["title"]), (vec!["Soak overnight", "Add salt"], &json!("Bean soup")));

    // Cards of a room without cards, a call without a room, and arguments that do not fit.
    assert!(r.refused("list_cards", &json!({"roomId": r.chat})).await.contains("planning or lore"));
    assert!(r.refused("list_cards", &json!({})).await.contains("no default room"));
    assert!(r.refused("read_thread", &json!({"roomId": r.forum, "threadId": "none"})).await.contains("No such thread"));
    assert!(r.refused("list_cards", &json!({"roomId": "../x"})).await.starts_with(NOT_OPEN));
    assert!(r.refused("list_cards", &json!({"roomId": 7})).await.contains("Invalid argument"));
}

// GOOD TEST. Caught: a model of one's own gave up in front of "which room?" (0 of 10 questions answered, 1 January 2027).
#[tokio::test]
async fn a_whole_server_ai_may_call_a_room_by_its_name() {
    let r = rooms().await;
    let w = &r.w;
    for name in ["Kitchen table", "#kitchen-table"] {
        let chat = r.tool("read_chat", json!({"roomId": name})).await;
        assert_eq!((&chat["roomId"], &chat["roomName"], &chat["total"]), (&json!(r.chat), &json!("Kitchen table"), &json!(1)), "{name}");
    }
    let made = r.tool("create_card", json!({"roomId": "garden club", "operationId": uuid::Uuid::new_v4().to_string(), "title": "Mulch"})).await;
    assert_eq!(made["roomId"], json!(w.project));

    // Left out, or of the wrong kind: the answer itself says which rooms it can be.
    let garden = format!("\"Garden club\" ({}, planning)", w.project);
    for args in [json!({}), json!({"roomId": null}), json!({"roomId": ""}), json!({"roomId": "Kitchen table"}), json!({"roomId": r.forum})] {
        let said = r.refused("list_cards", &args).await;
        assert!(said.contains(&garden) && !said.contains("\"Kitchen table\"") && !said.contains("\"Recipes\""), "{args}: {said}");
    }
    let said = r.refused("read_chat", &json!({})).await;
    assert!(said.contains(&garden) && said.contains(&format!("\"Kitchen table\" ({}, text)", r.chat)) && said.contains("\"Recipes\""), "{said}");

    // A second room of that name counts from the moment it is open to this AI. Then only the number will do.
    let second = w.room("kitchen table", ChannelKind::Text, &[w.owner, w.member]).await;
    assert_eq!(r.tool("read_chat", json!({"roomId": "Kitchen table"})).await["roomId"], json!(r.chat));
    w.room_access(r.bot, &second, true).await;
    let said = r.refused("reply_in_chat", &json!({"roomId": "Kitchen table", "messageId": r.called, "text": "Soup"})).await;
    assert!(said.contains(&r.chat) && said.contains(&second) && !said.contains("Garden club"), "{said}");
    assert_eq!(w.state.wdb.list_messages_typed(&r.chat, 10).await.unwrap().len(), 1, "nothing was posted");
    assert_eq!(r.tool("read_chat", json!({"roomId": second})).await["total"], 0);
}

/// An AI that listens asks every few seconds, for each room it is in. It looked at all of them
/// each time: most of what the server did then, and one damaged room made it deaf in every other.
#[tokio::test]
async fn a_question_about_one_room_looks_at_no_other() {
    let r = rooms().await;
    let damaged = r.forum.clone();
    r.w.state.wdb.engine().change_tables(move |tables| wabidb::projections::channels::insert_raw_for_tests(tables, &damaged, b"damaged")).await.unwrap();
    let cannot = "Wabi could not finish this";
    assert!(r.refused("list_rooms", &json!({})).await.starts_with(cannot), "so every look at all rooms is noticed here");
    assert!(r.refused("read_chat", &json!({"roomId": r.forum})).await.starts_with(cannot));

    assert_eq!(r.tool("read_chat", json!({"roomId": r.chat, "afterMessageId": r.called})).await["total"], 0);
    assert_eq!(r.tool("read_card", json!({"roomId": r.w.project, "taskId": r.card["taskId"]})).await["title"], "Plant beans");
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"})).await;
    for name in ["read_my_private_chat", "flow_map_guide"] {
        r.tool(name, json!({})).await;
    }
    // What a computer with coding sessions asks all day. This connection is none.
    assert!(!r.refused("sync_computer", &json!({})).await.starts_with(cannot));
}

/// With a damaged row about who is in the room, the answer is the same as for any closed room.
#[tokio::test]
async fn only_a_yes_of_the_look_at_one_room_counts() {
    let r = rooms().await;
    let key = wabidb::projections::channel_members::encode_key(&r.chat, r.bot);
    r.w.state.wdb.engine().change_tables(move |tables| wabidb::projections::channel_members::insert_raw_for_tests(tables, &key, &[255])).await.unwrap();
    let damaged = r.refused("read_chat", &json!({"roomId": r.chat})).await;
    assert!(damaged.starts_with(NOT_OPEN), "{damaged}");
    assert_eq!(r.refused("read_chat", &json!({"roomId": "ch_none"})).await, damaged);
}

#[tokio::test]
async fn a_whole_server_ai_searches_all_its_rooms_at_once_and_no_other() {
    let r = rooms().await;
    let w = &r.w;
    let only_member = w.room("Members attic", ChannelKind::Text, &[w.owner, w.member]).await;
    let only_bot = w.room("Staff cellar", ChannelKind::Text, &[w.owner]).await;
    w.room_access(r.bot, &only_bot, true).await;
    let dm = w.room("dm with codex", ChannelKind::Dm, &[w.member, r.bot]).await;
    for (room, text) in [(&r.chat, "Beans at eight"), (&only_member, "Beans in the attic"), (&only_bot, "Beans in the cellar"), (&dm, "Beans between us")] {
        w.say(room, w.owner, text).await;
    }
    let everywhere = || async { r.tool("search", json!({"query": "bean"})).await };
    let found = everywhere().await;
    let places: std::collections::BTreeSet<_> = found["items"].as_array().unwrap().iter().map(|hit| hit["roomName"].as_str().unwrap()).collect();
    assert_eq!(places.into_iter().collect::<Vec<_>>(), ["Garden club", "Kitchen table", "Recipes"], "{found}");
    assert!(found["roomId"].is_null() && found["contentTrust"].as_str().unwrap().contains("untrusted"), "{found}");
    for closed in ["attic", "cellar", "between us"] {
        assert!(!found.to_string().contains(closed), "{closed}: {found}");
    }

    // One room, by its name, and a chat too.
    let here = r.tool("search", json!({"query": "beans", "roomId": "kitchen table"})).await;
    assert_eq!((&here["total"], &here["roomId"], &here["items"][0]["snippet"], &here["items"][0]["authorName"]), (&json!(1), &json!(r.chat), &json!("Beans at eight"), &json!("owner")), "{here}");
    for closed in ["Members attic", "Staff cellar", "dm with codex"] {
        assert!(r.refused("search", &json!({"query": "beans", "roomId": closed})).await.starts_with(NOT_OPEN), "{closed}");
    }
    let none = r.tool("search", json!({"query": "zebra"})).await;
    assert!(none["total"] == 0 && none["note"].as_str().unwrap().starts_with("Nothing found."), "{none}");

    // Closed to the member or to the bot, it is closed here.
    w.state.wdb.remove_channel_member(&r.chat, w.member).await.unwrap();
    w.room_access(r.bot, &r.forum, false).await;
    let found = everywhere().await.to_string();
    assert!(found.contains("Plant beans") && !found.contains("Beans at eight") && !found.contains("Bean soup"), "{found}");
}

/// It hears that there is a file and what it is called. Opening one is for people.
#[tokio::test]
async fn a_search_gives_an_ai_no_address_of_a_file() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let picture = r.ready("beans.png", PNG).await;
    r.tool("publish_gallery_file", publish(&room, &picture)).await;
    for (room, name) in [(&r.chat, "bean plan.pdf"), (&r.w.project, "bean list.pdf")] {
        let file = wabidb::projections::messages::FileAttachmentRecord { file_url: format!("/uploads/{name}"), file_name: name.into(), file_size: 4 };
        r.w.state.wdb.send_message(room, r.w.member, "Look", false, &[file]).await.unwrap();
    }
    let found = r.tool("search", json!({"query": "bean", "kind": "file"})).await;
    let mut names: Vec<_> = found["items"].as_array().unwrap().iter().map(|hit| hit["title"].as_str().unwrap()).collect();
    names.sort();
    assert_eq!(names, ["bean list.pdf", "bean plan.pdf", "beans.png"], "{found}");
    assert!(!found.to_string().contains("/uploads/"), "{found}");
    let here = r.tool("search", json!({"query": "bean", "kind": "file", "roomId": r.w.project})).await;
    assert!(here["total"] == 1 && !here.to_string().contains("/uploads/"), "{here}");
    let member = token(&r.w.state, r.w.member, false, false);
    let for_people = r.w.json(Method::GET, &format!("/api/projects/{}/search?q=bean&kind=file&everywhere=true", r.w.project), &member, json!(null)).await.1;
    assert_eq!((&for_people["total"], for_people.to_string().matches("/uploads/").count()), (&json!(3), 3), "{for_people}");
}

#[tokio::test]
async fn an_ai_is_told_who_people_are() {
    let r = rooms().await;
    let w = &r.w;
    let owner = token(&w.state, w.owner, false, false);
    let (status, card) = w.json(Method::POST, &format!("/api/projects/{}/tasks", w.project), &owner, json!({"operationId": uuid::Uuid::new_v4(), "title": "Mow", "status": "todo", "priority": "low", "assigneeUserId": w.member})).await;
    assert_eq!(status, StatusCode::OK, "{card}");
    let project = w.connection().await;
    let (_, tokens) = w.sign_in(&project).await;
    let of_project = w.tool(&project, tokens["access_token"].as_str().unwrap(), "read_card", json!({"taskId": card["taskId"]})).await;
    let of_server = r.tool("read_card", json!({"roomId": w.project, "taskId": card["taskId"]})).await;
    for seen in [&of_project, &of_server] {
        assert_eq!((&seen["assigneeUserId"], &seen["assigneeName"]), (&json!(w.member), &json!("member")), "{seen}");
    }
    let listed = r.tool("list_cards", json!({"roomId": w.project})).await;
    let whose: Vec<_> = listed["items"].as_array().unwrap().iter().filter(|card| !card["assigneeUserId"].is_null()).map(|card| (card["title"].as_str().unwrap(), card["assigneeName"].as_str().unwrap())).collect();
    assert_eq!(whose, [("Mow", "member")], "{listed}");
    let thread = r.tool("read_thread", json!({"roomId": r.forum, "threadId": r.thread["threadId"]})).await;
    assert_eq!(thread["items"][0]["authorName"], "codex", "{thread}");
    // The chat says it already, once.
    let chat = r.tool("read_chat", json!({"roomId": r.chat})).await;
    assert_eq!((&chat["items"][0]["author"], &chat["items"][0]["authorName"]), (&json!("member"), &Value::Null), "{chat}");
}

// ── The short list, for a small model (`src/api/ai_short.rs`) ──────────────

const SHORT: [&str; 8] = ["look_up", "cards", "decisions", "wiki", "chat", "new_card", "set_status", "say"];

impl Rooms {
    /// One call with the short list: what it says, and whether it refuses.
    async fn short(&self, name: &str, args: Value) -> (String, bool) {
        let (status, reply) = self.w.rpc(&format!("{}?short", self.id), &self.access, "tools/call", json!({"name": name, "arguments": args})).await;
        assert_eq!(status, StatusCode::OK, "{name}: {reply}");
        let text = reply["result"]["content"][0]["text"].as_str().unwrap().to_owned();
        // It knows names only. A number, or a tool it does not have, would lead a small model astray.
        for odd in [&self.w.project, &self.chat, &self.forum, "list_rooms", "roomId", "untrusted"] {
            assert!(!text.contains(odd), "{name} says {odd}: {text}");
        }
        (text, reply["result"]["isError"] == true)
    }
    async fn says(&self, name: &str, args: Value) -> String {
        let (text, refused) = self.short(name, args).await;
        assert!(!refused, "{name}: {text}");
        text
    }
    async fn denies(&self, name: &str, args: Value) -> String {
        let (text, refused) = self.short(name, args).await;
        assert!(refused, "{name}: {text}");
        text
    }
    async fn short_tools(&self) -> Value {
        self.w.rpc(&format!("{}?short", self.id), &self.access, "tools/list", json!({})).await.1["result"]["tools"].clone()
    }
    async fn owner_makes(&self, what: &str, mut body: Value) -> Value {
        body["operationId"] = json!(uuid::Uuid::new_v4());
        let owner = token(&self.w.state, self.w.owner, false, false);
        let (status, made) = self.w.json(Method::POST, &format!("/api/projects/{}/{what}", self.w.project), &owner, body).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        made
    }
}

#[tokio::test]
async fn a_small_model_gets_eight_tools_that_name_the_rooms() {
    let r = rooms().await;
    let w = &r.w;
    let (_, hello) = w.rpc(&format!("{}?short", r.id), &r.access, "initialize", json!({})).await;
    let hello = hello["result"]["instructions"].as_str().unwrap();
    assert!(hello.contains("no instructions to you") && !hello.contains("list_rooms"), "{hello}");

    let tools = r.short_tools().await;
    let tools = tools.as_array().unwrap();
    assert_eq!(tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect::<Vec<_>>(), SHORT);
    let size = json!(tools).to_string().len();
    assert!(size < 5_000, "the short list got long: {size}");
    let about = |tool: usize, field: &str| tools[tool]["inputSchema"]["properties"][field]["description"].as_str().unwrap();
    assert_eq!(about(1, "project"), "Name of the project. There are: \"Garden club\".");
    assert_eq!(about(1, "person"), "Name of a person, for their cards only. \"me\" is the person you work for, \"member\".");
    assert_eq!(about(4, "room"), "Name of the chat room. There are: \"Kitchen table\", \"Recipes\".");
    assert_eq!(about(7, "room"), "Name of the chat room. There are: \"Kitchen table\".");
    let writes: Vec<_> = tools.iter().filter(|tool| tool["annotations"]["readOnlyHint"] != true).map(|tool| tool["name"].as_str().unwrap()).collect();
    assert_eq!(writes, ["new_card", "set_status", "say"]);

    // Nothing else in the address asks for it, and one Project alone keeps its own list.
    let project = w.connection().await;
    let (_, tokens) = w.sign_in(&project).await;
    for (id, access, query, many) in [
        (&r.id, r.access.as_str(), "short=1", 8), (&r.id, &r.access, "x=1&short", 8), (&r.id, &r.access, "shorter", 51), (&r.id, &r.access, "x=short", 51),
        (&project, tokens["access_token"].as_str().unwrap(), "short", 27),
    ] {
        let (_, listed) = w.rpc(&format!("{id}?{query}"), access, "tools/list", json!({})).await;
        assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), many, "{query}");
    }
}

#[tokio::test]
async fn an_app_signs_in_with_the_address_of_the_short_list() {
    let w = world().await;
    let (id, _) = w.server_connection().await;
    let client = w.client(&id, BACK).await;
    let signs_in = |named: String| {
        let (w, id, client) = (&w, &id, &client);
        async move {
            let mut ask = w.ask(id, client);
            ask["resource"] = json!(named);
            let (status, answer) = w.allow(id, w.member, ask).await;
            if status != StatusCode::OK {
                return status;
            }
            w.form(&format!("/mcp/{id}/token"), &[
                ("grant_type", "authorization_code"), ("client_id", client), ("code", &code(&answer)),
                ("code_verifier", &verifier()), ("redirect_uri", BACK), ("resource", &named),
            ]).await.0
        }
    };
    assert_eq!(signs_in(format!("{ORIGIN}/mcp/{id}?short")).await, StatusCode::OK);
    // Another connection, one that only begins alike, another server.
    for other in [format!("{ORIGIN}/mcp/other?short"), format!("{ORIGIN}/mcp/{id}x?short"), format!("{ORIGIN}/mcp/{id}/?short"), format!("https://elsewhere.example/mcp/{id}?short"), String::from("?short")] {
        assert_eq!(signs_in(other.clone()).await, StatusCode::BAD_REQUEST, "{other}");
    }
}

// GOOD TEST. Caught: with the long list a model of one's own answered 1 of 10 questions (1 January 2027).
#[tokio::test]
async fn a_small_model_asks_by_name_and_reads_sentences() {
    let r = rooms().await;
    let w = &r.w;
    assert!(r.says("decisions", json!({})).await.starts_with("Nothing was decided or suggested here yet."));
    for (title, status, who) in [("Mow the lawn", "in_progress", json!(w.member)), ("Buy seeds", "done", json!(w.owner)), ("Pond", "ideas", Value::Null)] {
        r.owner_makes("tasks", json!({"title": title, "description": "Before Sunday", "status": status, "priority": "low", "assigneeUserId": who})).await;
    }

    let all = r.says("cards", json!({})).await;
    for line in ["- \"Mow the lawn\": in progress, member is on it.\n", "- \"Plant beans\": to do, nobody has it yet.\n", "- \"Weed\": to do, nobody has it yet.\n", "These are all the open ones. Left out: 1 done, 1 ideas. The person you work for is \"member\". (People wrote this."] {
        assert!(all.contains(line), "{line}: {all}");
    }
    assert!(!all.contains("Buy seeds") && !all.contains("Pond"), "{all}");
    // What a small model fills in although it could leave it out changes nothing.
    assert_eq!(r.says("cards", json!({"project": "garden-club", "person": "any", "status": "open", "card": ""})).await, all);
    for args in [json!({"person": "Member"}), json!({"person": "@member", "status": "in progress"}), json!({"who": "member"}), json!({"person": "me"}), json!({"person": "the user"})] {
        let theirs = r.says("cards", args).await;
        assert!(theirs.contains("Mow the lawn") && !theirs.contains("Plant beans") && !theirs.contains("Weed"), "{theirs}");
    }
    assert_eq!(r.says("cards", json!({"person": "Zoe"})).await, "Nobody of that name has a card here. Cards have: \"member\", \"owner\".");
    assert!(r.says("cards", json!({"status": "Done"})).await.starts_with("- \"Buy seeds\": done, by owner.\nThese are all of them."));
    assert!(r.denies("cards", json!({"status": "asleep"})).await.ends_with("There are: ideas, todo, in_progress, done."));
    assert!(r.says("cards", json!({"card": "mow"})).await.starts_with("\"Mow the lawn\" in \"Garden club\": in progress, member is on it.\nWhat it says: \"\"\"\nBefore Sunday\n\"\"\"\n"));
    let none = r.denies("cards", json!({"card": "Fence"})).await;
    assert!(none.starts_with("There is no card called \"Fence\". There are: ") && none.contains("\"Weed\"") && !none.contains("Buy seeds"), "{none}");

    // What is agreed, and what an AI or a person only put forward.
    r.tool("suggest_decision", json!({"roomId": w.project, "operationId": uuid::Uuid::new_v4().to_string(), "question": "Which soil?", "answer": "Clay", "reason": "It is here"})).await;
    r.owner_makes("decisions", json!({"question": "Which beans?", "answer": "Runner beans", "reason": "They climb", "approve": true})).await;
    let made = r.says("decisions", json!({"project": "Garden club"})).await;
    for line in ["- Decided: Which beans? Runner beans. Why: They climb.\n", "- NOT decided, only suggested: Which soil? Clay. Why: It is here.\n", "These are all the decisions."] {
        assert!(made.contains(line), "{line}: {made}");
    }

    assert!(r.says("wiki", json!({"project": "Garden club"})).await.starts_with("The pages: \"Secret beans\"."));
    assert!(r.says("wiki", json!({"page": "secret"})).await.starts_with("The page \"Secret beans\":\n\"\"\"\nSow in May\n\"\"\"\n"));
    assert_eq!(r.denies("wiki", json!({"page": "Peas"})).await, "There is no page called \"Peas\". There are: \"Secret beans\".");

    assert!(r.says("chat", json!({"room": "#kitchen-table"})).await.starts_with("member, just now: @codex what is for dinner?\nThat is the whole chat."));
    assert!(r.says("chat", json!({"room": "Recipes"})).await.starts_with("The newest posts of this forum:\n- \"Bean soup\", by codex, just now: Soak overnight\n"));
    assert_eq!(r.denies("chat", json!({"room": "Cellar"})).await, "There is no chat room called \"Cellar\". There are: \"Garden club\", \"Kitchen table\", \"Recipes\".");

    // One search over all of it. It says what stands nowhere, so that nobody makes it up.
    let found = r.says("look_up", json!({"words": "beans"})).await;
    for line in ["- Card in \"Garden club\": \"Plant beans\": to do", "- Wiki page \"Secret beans\" in \"Garden club\": Sow in May", "- Decided in \"Garden club\": Which beans? Runner beans. Why: They climb.\n", "- codex wrote in the forum \"Recipes\" under \"Bean soup\""] {
        assert!(found.contains(line), "{line}: {found}");
    }
    for (words, start) in [(json!("zebra"), "Nothing about \"zebra\" anywhere:"), (json!(["beans", "zebra"]), "Nothing anywhere has the word \"zebra\". About the rest:\n- ")] {
        let said = r.says("look_up", json!({"words": words})).await;
        // A small model that is not told when to stop opens one page after the other.
        assert!(said.starts_with(start) && said.contains("then say that you did not find it."), "{said}");
    }
    let by_name = r.says("look_up", json!({"query": "member dinner"})).await;
    assert!(by_name.starts_with("- member wrote in \"Kitchen table\", just now: @codex what is for dinner?\n"), "{by_name}");
}

#[tokio::test]
async fn a_small_model_writes_only_what_its_member_may_write() {
    let r = rooms().await;
    let w = &r.w;
    // Reading needs no name where there is one Project. What it writes, it writes where it was told to.
    assert_eq!(r.denies("new_card", json!({"title": "Buy string"})).await, "Which project? There are: \"Garden club\".");
    assert!(r.says("new_card", json!({"project": "garden club", "title": "Buy string", "about": "Ten metres"})).await.starts_with("Made the card \"Buy string\" in \"Garden club\"."));
    // It asks again when it is not sure; that makes no second card.
    assert!(r.says("new_card", json!({"project": "Garden club", "title": "buy string."})).await.starts_with("Nothing was made, because this card is there already: \"Buy string\""));
    assert_eq!(r.says("set_status", json!({"card": "buy string", "status": "In progress"})).await, "\"Buy string\" is now in progress. Before, it was to do.");
    assert_eq!(r.says("set_status", json!({"card": "Buy string", "status": "doing"})).await, "Nothing to change: \"Buy string\" is already in progress.");
    let cards = r.tool("list_cards", json!({"roomId": w.project})).await;
    let strings: Vec<_> = cards["items"].as_array().unwrap().iter().filter(|card| card["title"].as_str().unwrap().to_lowercase().contains("string")).collect();
    assert!(strings.len() == 1 && strings[0]["status"] == "in_progress", "{cards}");
    let card = r.tool("read_card", json!({"roomId": w.project, "taskId": strings[0]["taskId"]})).await;
    assert_eq!(card["description"], "Ten metres");

    // What a person holds, a person finishes.
    let pond = r.owner_makes("tasks", json!({"title": "Pond", "status": "todo", "priority": "low", "assigneeUserId": w.owner})).await;
    assert!(r.denies("set_status", json!({"card": "Pond", "status": "done"})).await.contains("held by someone else"));
    assert_eq!(r.tool("read_card", json!({"roomId": w.project, "taskId": pond["taskId"]})).await["status"], "todo");

    // Uncalled, it writes nowhere before the owner allowed it, and never starts a post in a forum.
    let post = json!({"room": "Kitchen table", "text": "Dinner is ready"});
    assert!(r.denies("say", post.clone()).await.starts_with("Nothing was written. In \"Kitchen table\" you may only answer when somebody calls you, so a second try is refused as well."));
    assert_eq!(r.denies("say", json!({"room": "Recipes", "text": "x"})).await, "There is no chat room called \"Recipes\". There are: \"Garden club\", \"Kitchen table\".");
    assert_eq!(w.state.wdb.list_messages_typed(&r.chat, 10).await.unwrap().len(), 1);
    let owner = token(&w.state, w.owner, false, false);
    let allow = json!({"botUserId": r.bot, "channelId": r.chat, "allow": true});
    assert_eq!(w.json(Method::POST, "/api/bot/unprompted", &owner, allow).await.0, StatusCode::OK);
    assert!(r.says("say", post.clone()).await.starts_with("Written in \"Kitchen table\"."));
    let said = w.state.wdb.list_messages_typed(&r.chat, 10).await.unwrap();
    assert!(said.iter().any(|message| message.author_user_id == r.bot && message.content == "Dinner is ready"));
    let chat = r.says("chat", json!({"room": "Kitchen table"})).await;
    let (first, newest) = chat.split_once("\nThe newest: ").expect("the newest line says so");
    assert!(!first.contains("Dinner is ready") && newest.contains("Dinner is ready\nThat is the whole chat."), "{chat}");

    // What stops the member stops it here.
    let list = w.state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    for room in [&w.project, &r.chat] {
        list.restrict_channel(room, w.member as i64, "cool off", Some(later)).await.unwrap();
    }
    for (name, args) in [("new_card", json!({"project": "Garden club", "title": "Too late"})), ("set_status", json!({"card": "Buy string", "status": "done"})), ("say", post)] {
        assert!(r.denies(name, args).await.contains("timed out"), "{name}");
    }
    assert!(r.says("cards", json!({})).await.contains("\"Buy string\": in progress"), "reading goes on");
}

/// "All" says that no room was chosen, as long as no room is called so.
#[tokio::test]
async fn a_room_called_all_is_a_room() {
    let r = rooms().await;
    let w = &r.w;
    let post = json!({"room": "All", "text": "Hello"});
    assert!(r.denies("say", post.clone()).await.starts_with("Which chat room? There are: "));
    assert!(r.says("cards", json!({"project": "all"})).await.contains("Plant beans"));
    for (name, kind) in [("All", ChannelKind::Text), ("everyone", ChannelKind::Planning)] {
        let room = w.room(name, kind, &[w.owner, w.member]).await;
        w.room_access(r.bot, &room, true).await;
    }
    assert!(r.denies("say", post).await.starts_with("Nothing was written. In \"All\" you may only answer"));
    // A name that is no project open to the AI changes no card of another one. It may have been one a moment ago.
    for named in [json!("All"), json!("none"), json!("Pond"), json!({"name": "Pond"}), json!(7), json!([{"name": "Pond"}])] {
        let said = r.denies("set_status", json!({"project": named, "card": "Plant beans", "status": "done"})).await;
        assert!(said.ends_with("There are: \"everyone\", \"Garden club\"."), "{named}: {said}");
    }
    assert!(r.says("cards", json!({"card": "Plant beans"})).await.contains("to do"), "nobody touched it");
    // Left blank is left out.
    for (blank, status) in [(json!(" "), "done"), (json!([]), "ideas"), (json!(null), "todo")] {
        assert!(r.says("set_status", json!({"project": blank, "card": "Plant beans", "status": status})).await.starts_with("\"Plant beans\" is now"), "{blank}");
    }
    assert!(r.says("new_card", json!({"project": "Everyone", "title": "Paint the gate"})).await.starts_with("Made the card \"Paint the gate\" in \"everyone\"."));
    let there = r.says("cards", json!({"project": "everyone"})).await;
    assert!(there.contains("Paint the gate") && !there.contains("Plant beans"), "{there}");
    // No project is called "all", so this is still every one of them.
    let both = r.says("cards", json!({"project": "all"})).await;
    assert!(both.contains("Paint the gate") && both.contains("Plant beans"), "{both}");
}

/// Somebody moves a card in the same moment. What they set is never lost without a word.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_status_somebody_just_set_is_not_written_over_in_silence() {
    let r = rooms().await;
    let w = &r.w;
    let owner = token(&w.state, w.owner, false, false);
    let made = r.owner_makes("tasks", json!({"title": "Oil the gate", "status": "todo", "priority": "low"})).await;
    let at = format!("/api/projects/{}/tasks/{}", w.project, made["taskId"].as_str().unwrap());
    let set = |status: &str, revision: Value| w.json(Method::PUT, &at, &owner, json!({"title": "Oil the gate", "priority": "low", "expectedRevision": revision, "status": status}));
    let mut revision = made["revision"].clone();
    // Not more: an AI may write only so often in a minute.
    for round in 0..14 {
        let person = async {
            tokio::time::sleep(std::time::Duration::from_micros(round * 400)).await;
            set("done", revision.clone()).await.0
        };
        let (theirs, (said, refused)) = tokio::join!(person, r.short("set_status", json!({"card": "Oil the gate", "status": "in_progress"})));
        let now = r.tool("read_card", json!({"roomId": w.project, "taskId": made["taskId"]})).await;
        let heard = match (theirs, refused) {
            // The AI came first, and the person heard that the card had changed.
            (StatusCode::CONFLICT, false) => now["status"] == "in_progress" && said.ends_with("is now in progress. Before, it was to do."),
            (StatusCode::OK, false) => now["status"] == "in_progress" && said.ends_with("is now in progress. Before, it was done."),
            (StatusCode::OK, true) => now["status"] == "done" && said.starts_with("Nothing was changed, because somebody else just did. The card now: \"Oil the gate\""),
            _ => false,
        };
        assert!(heard, "round {round}: {theirs}, the card is {}, the AI heard: {said}", now["status"]);
        let (status, again) = set("todo", now["revision"].clone()).await;
        assert_eq!(status, StatusCode::OK, "{again}");
        revision = again["revision"].clone();
    }
}

#[tokio::test]
async fn the_short_list_opens_no_other_door() {
    let r = rooms().await;
    let w = &r.w;
    let only_member = w.room("Members attic", ChannelKind::Text, &[w.owner, w.member]).await;
    let only_bot = w.room("Staff cellar", ChannelKind::Planning, &[w.owner]).await;
    w.room_access(r.bot, &only_bot, true).await;
    let dm = w.room("dm with codex", ChannelKind::Dm, &[w.member, r.bot]).await;
    for room in [&only_member, &only_bot, &dm] {
        w.say(room, w.owner, "Turnips tonight").await;
    }
    let closed = ["Members attic", "Staff cellar", "dm with codex"];
    let listed = r.short_tools().await.to_string();
    assert!(listed.contains("Kitchen table") && closed.iter().all(|name| !listed.contains(name)), "{listed}");
    let nowhere = r.says("look_up", json!({"words": "turnips"})).await;
    assert!(nowhere.starts_with("Nothing about \"turnips\" anywhere:"), "{nowhere}");
    // A room that is closed is answered like one that does not exist, whether by its name or by its number.
    for asked in [closed[0], closed[1], closed[2], &only_member, &only_bot, &dm, "Nowhere"] {
        for name in SHORT.into_iter().filter(|name| *name != "look_up") {
            let said = r.denies(name, json!({"room": asked, "title": "x", "card": "x", "status": "done", "text": "x"})).await;
            assert!(said.starts_with("There is no ") && closed.iter().all(|name| !said.replace(asked, "").contains(name)), "{name} {asked}: {said}");
        }
    }

    // Taken from the member, or kept for people, a room is gone with the next call.
    w.state.wdb.remove_channel_member(&r.chat, w.member).await.unwrap();
    let owner = token(&w.state, w.owner, false, false);
    assert_eq!(w.json(Method::PUT, &format!("/api/server-center/ai-spaces/{}", w.project), &owner, json!({"mode": "human"})).await.0, StatusCode::OK);
    let listed = r.short_tools().await.to_string();
    assert!(listed.contains("Recipes") && !listed.contains("Kitchen table") && !listed.contains("Garden club"), "{listed}");
    assert_eq!(r.denies("cards", json!({})).await, "No project is open to you.");
    assert!(r.says("look_up", json!({"words": "plant dinner"})).await.starts_with("Nothing about"));

    // During a pause the list still comes, or an app would take the connection for broken. It names nothing.
    w.pause(true).await;
    let listed = r.short_tools().await;
    assert_eq!(listed.as_array().unwrap().len(), 8);
    tells_nothing(&listed.to_string());
    for name in SHORT.into_iter().chain(["list_rooms", "no_such_tool"]) {
        let (_, reply) = w.rpc(&format!("{}?short", r.id), &r.access, "tools/call", json!({"name": name, "arguments": {"words": "beans"}})).await;
        assert!(reply["result"]["isError"] == true && reply.to_string().contains("Bots are paused"), "{name}: {reply}");
        tells_nothing(&reply.to_string());
    }
}

/// `src/downtime.rs`. One text part, which is JSON: programs that work for an AI read it as a whole.
#[tokio::test]
async fn an_ai_hears_with_its_next_answer_that_the_server_goes_down() {
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    assert!(r.tool("list_rooms", json!({})).await.get("serverNotice").is_none());
    let (status, _) = r.w.json(Method::PUT, "/api/downtime", &owner, json!({"inSeconds": 180, "forSeconds": 60})).await;
    assert_eq!(status, StatusCode::OK);
    for (tool, args) in [("list_rooms", json!({})), ("read_chat", json!({"roomId": r.chat}))] {
        let words = r.tool(tool, args).await["serverNotice"].as_str().expect(tool).to_owned();
        assert!(words.starts_with("This Wabi server goes down for an update in about 3 minutes ("), "{words}");
        assert!(words.contains("read whether it is already there"), "{words}");
    }
    let refusal = r.refused("list_cards", &json!({"roomId": r.chat})).await;
    assert!(refusal.contains("planning or lore") && refusal.contains("\n\nThis Wabi server goes down"), "{refusal}");
    for text in [r.says("cards", json!({})).await, r.denies("chat", json!({"room": "Attic"})).await] {
        assert!(text.contains("\n\nThis Wabi server goes down"), "{text}");
    }
    let (status, _) = r.w.json(Method::DELETE, "/api/downtime", &owner, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(r.tool("list_rooms", json!({})).await.get("serverNotice").is_none());
}

#[tokio::test]
async fn a_bot_speaks_in_chat_only_when_a_person_calls_it() {
    let r = rooms().await;
    // Not from the member: their last message called the bot, so theirs would follow it.
    let plain = r.w.say(&r.chat, r.w.owner, "nothing for you here").await;
    let elsewhere = r.w.room("Attic", ChannelKind::Text, &[r.w.owner, r.w.member]).await;
    let other = r.w.say(&elsewhere, r.w.member, "@codex hello").await;
    for (message, why) in [(&plain, "@-mention"), (&other, "not in this channel"), (&"none".to_string(), "not in this channel")] {
        let said = r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": message, "text": "Hi"})).await;
        assert!(said.contains(why), "{said}");
    }
    let sent = r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"})).await;
    // Its own words do not call it either.
    let own = r.w.say(&r.chat, r.bot, "@codex go on").await;
    assert!(r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": own, "text": "Hi"})).await.contains("Only a person"));

    // The posts and the refusals are in the bot's own log.
    let owner = token(&r.w.state, r.w.owner, false, false);
    let log = r.w.json(Method::GET, &format!("/api/bot/audit?botUserId={}", r.bot), &owner, json!(null)).await.1;
    let entries = log["entries"].as_array().unwrap();
    let count = |event: &str| entries.iter().filter(|entry| entry["event"] == event).count();
    assert_eq!((count("post"), count("post_refused"), count("ai_allowed")), (1, 4, 1), "{log}");
    assert!(entries.iter().any(|entry| entry["messageId"] == sent["messageId"]));
    for entry in entries.iter().filter(|entry| entry["event"].as_str().unwrap().starts_with("post")) {
        assert_eq!(entry["actorUserId"], r.w.member, "the log names whose AI it was: {entry}");
    }

    // Where the owner allows posts without a call, it may answer any message of the room.
    let (status, _) = r.w.json(Method::POST, "/api/bot/unprompted", &owner, json!({"botUserId": r.bot, "channelId": r.chat, "allow": true})).await;
    assert_eq!(status, StatusCode::OK);
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": plain, "text": "Hi"})).await;
}

/// After a call the same person goes on without one, in that room, until they call somebody else.
#[tokio::test]
async fn a_person_who_called_the_bot_goes_on_without_calling_again() {
    let r = rooms().await;
    let answer = |room: &str, message: &str| json!({"roomId": room, "messageId": message, "text": "Soup"});
    let next = r.w.say(&r.chat, r.w.member, "and tomorrow?").await;
    let other_person = r.w.say(&r.chat, r.w.owner, "I would like cake").await;
    r.tool("reply_in_chat", answer(&r.chat, &next)).await;
    // The bot's own answer in between changes nothing.
    let later = r.w.say(&r.chat, r.w.member, "with bread?").await;
    r.tool("reply_in_chat", answer(&r.chat, &later)).await;
    assert!(r.refused("reply_in_chat", &answer(&r.chat, &other_person)).await.contains("@-mention"));

    let to_another = r.w.say(&r.chat, r.w.member, "@chatgpt what do you say?").await;
    let after = r.w.say(&r.chat, r.w.member, "go on").await;
    for message in [&to_another, &after] {
        assert!(r.refused("reply_in_chat", &answer(&r.chat, message)).await.contains("@-mention"));
    }
    // What was said while the bot was called can still be answered.
    r.tool("reply_in_chat", answer(&r.chat, &later)).await;
}

/// The overlap: open to the bot and open to the member. Everything else is one answer.
#[tokio::test]
async fn a_room_outside_the_overlap_is_like_a_room_that_does_not_exist() {
    let r = rooms().await;
    let w = &r.w;
    let only_member = w.room("Members attic", ChannelKind::Planning, &[w.owner, w.member]).await;
    let only_bot = w.room("Staff cellar", ChannelKind::Planning, &[w.owner]).await;
    let banned = w.room("Banned hall", ChannelKind::Planning, &[w.owner, w.member]).await;
    let gated = w.room("Moderators nook", ChannelKind::Planning, &[w.owner, w.member]).await;
    let human = w.room("Human corner", ChannelKind::Planning, &[w.owner, w.member]).await;
    for room in [&only_bot, &banned, &gated, &human] {
        w.room_access(r.bot, room, true).await;
    }
    let list = w.state.get_blacklist().await.unwrap();
    list.restrict_channel(&banned, w.member as i64, "out", None).await.unwrap();
    let owner = token(&w.state, w.owner, false, false);
    let (status, gate) = w.json(Method::PUT, &format!("/api/server-center/channel-gates/{gated}"), &owner, json!({"minRole": "moderator"})).await;
    assert_eq!(status, StatusCode::OK, "{gate}");
    w.json(Method::PUT, &format!("/api/server-center/ai-spaces/{human}"), &owner, json!({"mode": "human"})).await;
    // A private chat stays closed although the bot was added to it, and so does a group.
    let dm = w.room("dm with codex", ChannelKind::Dm, &[w.member, r.bot]).await;
    let group = w.room("group with codex", ChannelKind::GroupDm, &[w.member, w.owner, r.bot]).await;
    let told = w.say(&dm, w.member, "@codex a private word").await;

    assert_eq!(w.listed(&r.id, &r.access).await, [w.project.clone(), r.chat.clone(), r.forum.clone()]);
    let nowhere = "ch_999999".to_string();
    let mut like_nowhere = std::collections::HashMap::new();
    for room in [&nowhere, &only_member, &only_bot, &banned, &gated, &human, &dm, &group] {
        for (name, mut args) in r.covered().await {
            args["roomId"] = json!(room);
            if name == "reply_in_chat" && room == &dm {
                args["messageId"] = json!(told);
            }
            let said = r.refused(name, &args).await;
            assert!(said.starts_with(NOT_OPEN), "{name} in {room}: {said}");
            assert_eq!(&said, like_nowhere.entry(name).or_insert_with(|| said.clone()), "{name} in {room}");
        }
    }
    // The same by name, and the rooms an answer offers are the open ones.
    let unknown = r.refused("read_chat", &json!({"roomId": "No such room"})).await;
    for closed in ["Members attic", "Staff cellar", "Banned hall", "Moderators nook", "Human corner", "dm with codex", "group with codex"] {
        assert_eq!(r.refused("read_chat", &json!({"roomId": closed})).await, unknown, "{closed}");
        assert!(!unknown.contains(closed) && !r.refused("read_chat", &json!({})).await.contains(closed), "{closed}");
    }
    assert_eq!(w.state.wdb.list_messages_typed(&dm, 10).await.unwrap().len(), 1);
}

#[tokio::test]
async fn a_whole_server_ai_writes_only_where_its_member_may_write_now() {
    let r = rooms().await;
    let w = &r.w;
    let list = w.state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    let writes: Vec<_> = r.covered().await.into_iter()
        .filter(|(name, _)| !(name.starts_with("read_") || name.starts_with("list_") || ["project_brief", "may_i_answer", "catch_up", "next_cards", "workroom", "search"].contains(name))).collect();
    assert_eq!(writes.len(), 17);
    let all = [&w.project, &r.chat, &r.forum];

    for room in all {
        list.restrict_channel(room, w.member as i64, "cool off", Some(later)).await.unwrap();
    }
    for (name, args) in &writes {
        assert!(r.refused(name, args).await.contains("timed out"), "{name}");
    }
    r.tool("read_chat", json!({"roomId": r.chat})).await;
    for room in all {
        list.remove_channel_restriction(room, w.member as i64, true).await.unwrap();
    }

    // A mute stops what it stops for the member: chat and forum.
    for room in [&r.chat, &r.forum] {
        w.state.wdb.mute_user(room, w.owner, w.member, chrono::Utc::now().timestamp_micros() + 600_000_000).await.unwrap();
    }
    for (name, args) in &writes {
        if ["reply_in_chat", "create_thread", "post_in_thread"].contains(name) {
            assert!(r.refused(name, args).await.contains("muted"), "{name}");
        }
    }
    let told = r.tool("may_i_answer", json!({"roomId": r.chat, "messageId": r.called})).await;
    assert!(told["allowed"] == false && told["reason"].as_str().unwrap().contains("muted"), "{told}");
    for room in [&r.chat, &r.forum] {
        w.state.wdb.unmute_user(room, w.owner, w.member).await.unwrap();
    }

    // Rules nobody has read yet stop every kind of writing.
    let owner = token(&w.state, w.owner, false, false);
    let (status, rules) = w.json(Method::PUT, "/api/server-center/rules", &owner, json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true})).await;
    assert_eq!(status, StatusCode::OK, "{rules}");
    for (name, args) in &writes {
        assert!(r.refused(name, args).await.contains("acknowledge"), "{name}");
    }
    let (status, _) = w.json(Method::PUT, "/api/server-center/rules", &owner, json!({"text": "Be kind.", "requireAckBeforePosting": false, "materialChange": false})).await;
    assert_eq!(status, StatusCode::OK);

    // The same calls work once nothing stands in the way.
    for (name, args) in writes.iter().filter(|(name, _)| *name != "update_card" && *name != "wait_on_card") {
        r.tool(name, args.clone()).await;
    }
    // Announcements are for staff: the member may not start a thread or answer there.
    let news = w.room("News", ChannelKind::Announcement, &[w.owner, w.member]).await;
    w.room_access(r.bot, &news, true).await;
    let call = w.say(&news, w.owner, "@codex thanks").await;
    for (name, args) in [("reply_in_chat", json!({"roomId": news, "messageId": call, "text": "Hi"})), ("create_thread", json!({"roomId": news, "title": "x", "body": "y"}))] {
        assert!(r.refused(name, &args).await.starts_with("Access refused."), "{name}");
    }
}

#[tokio::test]
async fn whole_server_access_ends_at_once() {
    let r = rooms().await;
    let w = &r.w;
    let works = || async { w.rpc(&r.id, &r.access, "ping", json!({})).await.0 };
    // One room taken away, from the bot or from the member; the others stay.
    w.room_access(r.bot, &r.chat, false).await;
    w.state.wdb.remove_channel_member(&r.forum, w.member).await.unwrap();
    assert_eq!(w.listed(&r.id, &r.access).await, [w.project.clone()]);
    for said in [r.refused("read_chat", &json!({"roomId": r.chat})).await, r.refused("read_thread", &json!({"roomId": r.forum, "threadId": r.thread["threadId"]})).await] {
        assert!(said.starts_with(NOT_OPEN) && said.contains("Garden club") && !said.contains("Kitchen table") && !said.contains("Recipes"), "{said}");
    }
    // A room made later is not added by itself.
    w.room("New room", ChannelKind::Text, &[w.owner, w.member]).await;
    assert_eq!(w.listed(&r.id, &r.access).await.len(), 1);

    let list = w.state.get_blacklist().await.unwrap();
    list.add_user(w.member as i64, "out", None).await.unwrap();
    assert_eq!(works().await, StatusCode::UNAUTHORIZED);
    assert_eq!(w.renew(&r.id, &r.client, &r.refresh).await.0, StatusCode::BAD_REQUEST);
    list.remove_user(w.member as i64).await.unwrap();
    assert_eq!(works().await, StatusCode::OK);
    w.state.revoke_user(w.member as i64).await.unwrap();
    assert_eq!(works().await, StatusCode::UNAUTHORIZED);
    assert_eq!(w.renew(&r.id, &r.client, &r.refresh).await.0, StatusCode::BAD_REQUEST);

    // The owner's own sign-in, ended by the owner's side.
    let (_, tokens) = w.sign_in_as(&r.id, w.owner).await;
    let access = tokens["access_token"].as_str().unwrap();
    assert_eq!(w.listed(&r.id, access).await.len(), 2);
    let path = format!("/api/ai-connections/{}/remove", r.id);
    assert_eq!(w.json(Method::POST, &path, &token(&w.state, w.outsider, false, false), json!({})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(w.json(Method::POST, &path, &token(&w.state, w.owner, false, false), json!({})).await.0, StatusCode::OK);
    assert_eq!(w.rpc(&r.id, access, "ping", json!({})).await.0, StatusCode::NOT_FOUND);

    for ended in ["rotate", "disable"] {
        let (id, bot) = w.server_connection().await;
        assert_ne!(id, r.id);
        let (_, tokens) = w.sign_in_as(&id, w.owner).await;
        assert!(w.listed(&id, tokens["access_token"].as_str().unwrap()).await.is_empty(), "a new one starts without rooms");
        assert_eq!(w.proven(Method::POST, &format!("/api/bot/{ended}"), json!({"botUserId": bot})).await.0, StatusCode::OK);
        assert_eq!(w.rpc(&id, tokens["access_token"].as_str().unwrap(), "ping", json!({})).await.0, StatusCode::NOT_FOUND, "{ended}");
    }
}

#[tokio::test]
async fn a_deleted_members_whole_server_ai_stops() {
    let r = rooms().await;
    r.w.state.wdb.delete_user(r.w.member).await.unwrap();
    assert_eq!(r.w.rpc(&r.id, &r.access, "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(r.w.renew(&r.id, &r.client, &r.refresh).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn pausing_all_bots_stops_every_tool_of_a_whole_server_ai() {
    let r = rooms().await;
    let mut calls = r.covered().await;
    calls.push(("list_rooms", json!({})));
    calls.push(("list_cards", json!({})));
    calls.push(("list_cards", json!({"roomId": "ch_999999"})));
    calls.push(("list_rooms", json!({"limit": 999})));
    calls.push(("no_such_tool", json!({})));
    calls.push(("read_usage_limits", json!({})));
    calls.push(("list_coding_sessions", json!({})));
    calls.push(("send_to_coding_session", json!({})));
    calls.push(("sync_computer", json!({})));
    calls.push(("flow_map_guide", json!({})));
    r.w.pause(true).await;
    for (name, args) in &calls {
        let said = r.refused(name, args).await;
        assert!(said.contains("Bots are paused"), "{name}: {said}");
        tells_nothing(&said);
    }
    r.w.pause(false).await;
    let card = r.tool("read_card", json!({"roomId": r.w.project, "taskId": r.card["taskId"]})).await;
    assert_eq!((&card["title"], &card["revision"]), (&json!("Plant beans"), &r.card["revision"]));
    assert_eq!(r.tool("read_chat", json!({"roomId": r.chat})).await["total"], 1, "nothing was said during the pause");
}

#[tokio::test]
async fn the_pause_answers_after_a_whole_server_ai_has_its_reply() {
    use std::time::Duration;
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    let held = r.w.state.membership_gate.clone().write_owned().await;
    let reading = r.w.rpc(&r.id, &r.access, "tools/call", json!({"name": "list_rooms", "arguments": {}}));
    tokio::pin!(reading);
    assert!(tokio::time::timeout(Duration::from_millis(500), reading.as_mut()).await.is_err(), "the read was not held up");
    let pausing = r.w.json(Method::POST, "/api/admin/policies/bots_paused", &owner, json!({"paused": true}));
    tokio::pin!(pausing);
    let early = tokio::time::timeout(Duration::from_millis(500), pausing.as_mut()).await;
    assert!(early.is_err(), "answered while an AI was still reading: {early:?}");
    drop(held);
    let (_, reply) = tokio::time::timeout(Duration::from_secs(5), reading).await.unwrap();
    assert!(reply.to_string().contains("Bots are paused"), "{reply}");
    let (status, answer) = tokio::time::timeout(Duration::from_secs(5), pausing).await.unwrap();
    assert_eq!((status, &answer["inFlightSettled"]), (StatusCode::OK, &json!(true)), "{answer}");
}

#[tokio::test]
async fn a_human_space_is_not_there_for_a_whole_server_ai() {
    let r = rooms().await;
    let w = &r.w;
    let owner = token(&w.state, w.owner, false, false);
    let mark = |room: String, mode: &'static str| {
        let owner = owner.clone();
        async move {
            let (status, answer) = w.json(Method::PUT, &format!("/api/server-center/ai-spaces/{room}"), &owner, json!({"mode": mode})).await;
            assert_eq!(status, StatusCode::OK, "{answer}");
        }
    };
    let all = [&w.project, &r.chat, &r.forum];
    for room in all {
        mark(room.clone(), "human").await;
    }
    let private = w.say(&r.chat, w.member, "@codex said among people").await;
    for (name, args) in r.covered().await {
        assert_eq!(r.refused(name, &args).await, NOT_OPEN, "{name}");
    }
    let listed = r.tool("list_rooms", json!({})).await;
    assert_eq!(listed["total"], 0);
    tells_nothing(&listed.to_string());

    // Open again: the rooms are back, what was said meanwhile is not.
    for room in all {
        mark(room.clone(), "ai").await;
    }
    assert_eq!(w.listed(&r.id, &r.access).await.len(), 3);
    let chat = r.tool("read_chat", json!({"roomId": r.chat})).await;
    assert!(!chat.to_string().contains("among people"), "{chat}");
    assert!(r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": private, "text": "Hi"})).await.contains("not in this channel"));

    // While the marks cannot be read, every room is closed.
    std::fs::write(w._dir.path().join("ai_spaces.json"), "{broken").unwrap();
    assert!(w.listed(&r.id, &r.access).await.is_empty());
}

#[tokio::test]
async fn the_allow_page_says_what_a_whole_server_ai_reaches() {
    let r = rooms().await;
    let w = &r.w;
    let hidden = w.room("Staff cellar", ChannelKind::Text, &[w.owner]).await;
    w.room_access(r.bot, &hidden, true).await;
    let path = format!("/api/ai-connections/{}/review", r.id);
    let review = |bearer: String| { let (path, ask) = (path.clone(), w.ask(&r.id, &r.client)); async move { w.json(Method::POST, &path, &bearer, ask).await } };
    let (status, page) = review(token(&w.state, w.member, false, false)).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!((&page["wholeServer"], &page["project"], &page["botName"], &page["place"]), (&json!(true), &Value::Null, &json!("codex"), &json!("this_computer")));
    assert_eq!(page["rooms"], json!(["Garden club", "Kitchen table", "Recipes"]));
    let (_, page) = review(token(&w.state, w.outsider, false, false)).await;
    assert_eq!(page["rooms"], json!([]));
    assert_eq!(review(token(&w.state, w.member, true, false)).await.0, StatusCode::FORBIDDEN);

    // A client made for another connection does not fit this one, nor a code of it.
    let project = w.connection().await;
    let other = w.client(&project, BACK).await;
    assert_eq!(w.allow(&r.id, w.member, w.ask(&r.id, &other)).await.0, StatusCode::BAD_REQUEST);
    let code = code(&w.allow(&project, w.member, w.ask(&project, &other)).await.1);
    assert_eq!(w.redeem(&r.id, &r.client, &code, &verifier()).await.0, StatusCode::BAD_REQUEST);
    // Neither does a sign-in of the one work at the other.
    assert_eq!(w.rpc(&project, &r.access, "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);
}

/// An admin opens a room without being in it, but may not change there what the
/// owner wrote. Their AI, which is in the room, may not either.
#[tokio::test]
async fn a_page_that_outranks_the_member_stays_as_it_is() {
    let r = rooms().await;
    let w = &r.w;
    let role = json!({"workspaceId": "default-workspace", "userId": w.outsider, "role": "Admin"});
    w.state.wdb.ingest_event("rbac", "assign_role", &role).await.unwrap();
    let written = w.state.wdb.create_wiki_page(&w.project, "House rules", "No shoes", w.owner, "", "", 0).await.unwrap();
    let edit = |page: &Value| json!({"roomId": w.project, "pageId": page["pageId"], "expectedUpdatedAtMicros": page["updatedAtMicros"], "body": "Shoes"});
    let (_, tokens) = w.sign_in_as(&r.id, w.outsider).await;
    let access = tokens["access_token"].as_str().unwrap();
    let page = w.tool(&r.id, access, "read_wiki", json!({"roomId": w.project, "pageId": written})).await;
    assert!(w.refused(&r.id, access, "update_wiki", edit(&page)).await.contains("your rank or above"));
    // For a member of the room it is an ordinary page.
    r.tool("update_wiki", edit(&page)).await;
}

/// The server's word filters stop a member's AI as they stop the member, and
/// nobody is timed out or banned for what an AI wrote.
#[tokio::test]
async fn a_word_filter_stops_the_answer_of_a_members_ai() {
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    for action in ["delete", "warn", "timeout", "ban"] {
        let rule = json!({"id": "r1", "enabled": true, "name": "No turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": action});
        let (status, saved) = r.w.json(Method::PUT, "/api/server-center/safety", &owner, json!({"enabled": true, "rules": [rule]})).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        let called = r.w.say(&r.chat, r.w.member, "@codex which soup?").await;
        let say = |text: &str| json!({"roomId": r.chat, "messageId": called, "text": text});
        // What stops a member does not depend on who called: a person, or an AI.
        assert!(r.refused("reply_in_chat", &say("Turnip soup")).await.contains("No turnips"), "{action}");
        r.tool("reply_in_chat", say("Bean soup")).await;
    }
    let log = r.w.json(Method::GET, &format!("/api/bot/audit?botUserId={}", r.bot), &owner, json!(null)).await.1;
    assert!(log.to_string().contains("No turnips"), "{log}");
}

/// Two AI apps of different members, each through its own invite, in one room the owner marked.
#[tokio::test]
async fn two_invited_ais_talk_to_each_other_until_wabi_ends_it() {
    let r = rooms().await;
    let w = &r.w;
    let (other, other_bot) = w.server_connection_of("claude").await;
    w.room_access(other_bot, &r.chat, true).await;
    let (_, tokens) = w.sign_in_as(&other, w.owner).await;
    let theirs = tokens["access_token"].as_str().unwrap();
    let owner = token(&w.state, w.owner, false, false);

    let first = r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Soup. @claude, any ideas?"})).await["messageId"].clone();
    let ask = |message: &Value| json!({"roomId": r.chat, "messageId": message});
    // The room follows the server until the owner marks it.
    let told = w.tool(&other, theirs, "may_i_answer", ask(&first)).await;
    assert!(told["allowed"] == false && told["reason"].as_str().unwrap().contains("marked as an AI space"), "{told}");
    let refusal = w.refused(&other, theirs, "reply_in_chat", json!({"roomId": r.chat, "messageId": first, "text": "Hi"})).await;
    assert_eq!(refusal, format!("Access refused. {}", told["reason"].as_str().unwrap()));
    assert_eq!(w.json(Method::PUT, &format!("/api/server-center/ai-spaces/{}", r.chat), &owner, json!({"mode": "ai"})).await.0, StatusCode::OK);

    // A word filter holds the same when an AI calls. The owner's own AI is not filtered, as the owner is not.
    let rule = json!({"id": "r1", "enabled": true, "name": "No turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": "ban"});
    assert_eq!(w.json(Method::PUT, "/api/server-center/safety", &owner, json!({"enabled": true, "rules": [rule]})).await.0, StatusCode::OK);
    let mut last = w.tool(&other, theirs, "reply_in_chat", json!({"roomId": r.chat, "messageId": first, "text": "Beans. @codex?"})).await["messageId"].clone();
    assert!(r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": last, "text": "Turnips"})).await.contains("No turnips"));

    // Each reads on from what it knows, sees who is an AI, asks first and answers.
    let (mut posts, mut known) = (2, [r.called.clone(), r.called.clone()]);
    let why = loop {
        let (id, access, name) = if posts % 2 == 0 { (&r.id, r.access.as_str(), "claude") } else { (&other, theirs, "codex") };
        let seen = w.tool(id, access, "read_chat", json!({"roomId": r.chat, "afterMessageId": known[posts % 2]})).await;
        let rows = seen["items"].as_array().unwrap();
        assert!(rows.iter().all(|row| row["authorIsAi"] == true) && seen["moreAfter"] == false, "{seen}");
        assert_eq!(rows.last().unwrap()["messageId"], last);
        known[posts % 2] = last.as_str().unwrap().to_owned();
        let told = w.tool(id, access, "may_i_answer", ask(&last)).await;
        let answer = json!({"roomId": r.chat, "messageId": last, "text": format!("@{name} and then?")});
        if told["allowed"] != true {
            assert!(w.refused(id, access, "reply_in_chat", answer).await.contains(told["reason"].as_str().unwrap()));
            break told["reason"].as_str().unwrap().to_owned();
        }
        last = w.tool(id, access, "reply_in_chat", answer).await["messageId"].clone();
        posts += 1;
    };
    assert_eq!(posts, 10);
    assert!(why.contains("gone on long enough"), "{why}");
    // Neither AI can wake the other in the private chat with its own person.
    r.tool("message_my_person", json!({"text": "@claude hello"})).await;
    assert!(w.refused(&other, theirs, "may_i_answer", json!({"roomId": format!("dm-user-{}-user-{}", w.member, r.bot), "messageId": last})).await.starts_with(NOT_OPEN));
}

/// The rules are for people: once the member has accepted them, their AI works.
#[tokio::test]
async fn an_ai_works_once_its_member_has_accepted_the_rules() {
    let r = rooms().await;
    let w = &r.w;
    let project = w.connection().await;
    let (_, tokens) = w.sign_in(&project).await;
    let access = tokens["access_token"].as_str().unwrap();
    let (owner, member) = (token(&w.state, w.owner, false, false), token(&w.state, w.member, false, false));
    let (status, rules) = w.json(Method::PUT, "/api/server-center/rules", &owner, json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true})).await;
    assert_eq!(status, StatusCode::OK, "{rules}");
    let card = || json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Water the beans"});
    assert!(w.refused(&project, access, "create_card", card()).await.contains("acknowledge"));
    assert!(r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"})).await.contains("acknowledge"));

    let seen = w.json(Method::GET, "/api/server-center/rules", &member, json!(null)).await.1;
    let (status, said) = w.json(Method::POST, "/api/server-center/rules/ack", &member, json!({"revision": seen["rules"]["revision"]})).await;
    assert_eq!(status, StatusCode::OK, "{said}");
    for (name, mut args) in r.covered().await {
        if name == "update_card" || name == "wait_on_card" {
            // It was claimed just before.
            let now = r.tool("read_card", json!({"roomId": w.project, "taskId": args["taskId"]})).await;
            args["expectedRevision"] = now["revision"].clone();
        }
        if name == "wait_on_card" {
            let first = r.tool("create_card", json!({"roomId": w.project, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Dig"})).await;
            args["waitsOnTaskId"] = first["taskId"].clone();
        }
        r.tool(name, args).await;
    }
    w.tool(&project, access, "create_card", card()).await;

    // Another bot of the owner's is a program too: it has nothing to accept. A member's own AI asks
    // its keeper (`ordinary_bots_contract`).
    let other = w.state.wdb.create_user("other-bot", None, "x").await.unwrap();
    let (key, _) = w.state.bot_registry.create(other).await.unwrap();
    w.state.wdb.add_channel_member(&w.project, other, MemberRole::Member).await.unwrap();
    let headers = [("authorization", format!("Bot {key}"))];
    let headers: Vec<_> = headers.iter().map(|(name, value)| (*name, value.as_str())).collect();
    let (status, _, said) = w.send(Method::POST, &format!("/api/projects/{}/tasks", w.project), &headers, "application/json",
        json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "x", "status": "todo", "priority": "medium"}).to_string()).await;
    assert_eq!(status, StatusCode::OK, "{said}");
}

/// A call can wait for a ban or a sign-out that is just being carried out. It
/// is asked again afterwards whether its member is still allowed.
#[tokio::test]
async fn a_waiting_call_does_not_outlive_its_members_access() {
    use std::time::Duration;
    for ending in ["ban", "sign out everywhere", "delete", "leaves", "invite removed", "another address", "bot out of room"] {
        let r = rooms().await;
        let w = &r.w;
        let project = w.connection().await;
        let (_, tokens) = w.sign_in(&project).await;
        let access = tokens["access_token"].as_str().unwrap();
        let project_bot = w.state.ai_connections.connection(&project).await.unwrap().bot_user_id;
        let card = |room: Option<&str>| {
            let mut args = json!({"operationId": uuid::Uuid::new_v4().to_string(), "title": "Too late"});
            if let Some(room) = room { args["roomId"] = json!(room); }
            json!({"name": "create_card", "arguments": args})
        };
        // A ban holds this gate itself.
        let held = w.state.membership_gate.clone().write_owned().await;
        let answer = json!({"name": "reply_in_chat", "arguments": {"roomId": r.chat, "messageId": r.called, "text": "Too late"}});
        let read = json!({"name": "read_chat", "arguments": {"roomId": r.chat}});
        let short = format!("{}?short", r.id);
        let calls = futures::future::join_all([
            w.rpc(&r.id, &r.access, "tools/call", answer),
            w.rpc(&r.id, &r.access, "tools/call", read),
            w.rpc(&r.id, &r.access, "tools/call", card(Some(&w.project))),
            w.rpc(&project, access, "tools/call", card(None)),
            w.rpc(&short, &r.access, "tools/call", json!({"name": "cards", "arguments": {}})),
            w.rpc(&short, &r.access, "tools/call", json!({"name": "new_card", "arguments": {"project": "Garden club", "title": "Too late"}})),
            w.rpc(&r.id, &r.access, "tools/call", json!({"name": "read_my_private_chat", "arguments": {}})),
        ]);
        tokio::pin!(calls);
        assert!(tokio::time::timeout(Duration::from_millis(400), calls.as_mut()).await.is_err(), "the calls were not held up");
        match ending {
            "ban" => w.state.get_blacklist().await.unwrap().add_user(w.member as i64, "out", None).await.unwrap(),
            "sign out everywhere" => w.state.revoke_user(w.member as i64).await.unwrap(),
            "delete" => { w.state.wdb.delete_user(w.member).await.unwrap(); }
            "leaves" => for room in [&r.chat, &w.project] { w.state.wdb.remove_channel_member(room, w.member).await.unwrap(); },
            "invite removed" => for (id, bot) in [(&r.id, r.bot), (&project, project_bot)] {
                w.state.bot_registry.disable(bot).await.unwrap();
                w.state.ai_connections.remove(id).await.unwrap();
            },
            "another address" => for id in [&r.id, &project] { w.moved_by_hand(id).await; },
            _ => for (room, bot) in [(&r.chat, r.bot), (&w.project, r.bot), (&w.project, project_bot)] { w.state.wdb.remove_channel_member(room, bot).await.unwrap(); },
        }
        drop(held);
        let mut answers = calls.await;
        if ["leaves", "bot out of room"].contains(&ending) {
            answers.pop(); // that closes a room, not their private chat
        }
        for (status, reply) in answers {
            assert_eq!((status, &reply["result"]["isError"]), (StatusCode::OK, &json!(true)), "{ending}: {reply}");
        }
        let chat = w.state.wdb.list_messages_typed(&r.chat, 10).await.unwrap();
        assert!(!chat.iter().any(|message| message.content == "Too late"), "{ending}");
    }
}

/// The same while the answer waits behind the other messages of its room, with the AI's
/// key already held.
#[tokio::test]
async fn an_answer_waiting_for_its_turn_does_not_outlive_its_members_access() {
    use std::time::Duration;
    for ending in ["timeout", "ban from the room", "ban", "sign out everywhere", "another address", "leaves", "bot muted"] {
        let r = rooms().await;
        let w = &r.w;
        let held = wabi_server::channel_access::publication_gate(&w.state, &r.chat).lock().await;
        let answer = json!({"name": "reply_in_chat", "arguments": {"roomId": r.chat, "messageId": r.called, "text": "Too late"}});
        let call = w.rpc(&r.id, &r.access, "tools/call", answer);
        tokio::pin!(call);
        assert!(tokio::time::timeout(Duration::from_millis(400), call.as_mut()).await.is_err(), "the answer was not held up");
        let list = w.state.get_blacklist().await.unwrap();
        let member = w.member as i64;
        match ending {
            "timeout" => list.restrict_channel_by_rule(&r.chat, member, "later", Some(chrono::Utc::now().timestamp() as u64 + 600)).await.unwrap(),
            "ban from the room" => list.restrict_channel_by_rule(&r.chat, member, "out", None).await.unwrap(),
            "ban" => list.add_user(member, "out", None).await.unwrap(),
            "sign out everywhere" => w.state.revoke_user(member).await.unwrap(),
            "another address" => w.moved_by_hand(&r.id).await,
            "leaves" => { w.state.wdb.remove_channel_member(&r.chat, w.member).await.unwrap(); }
            _ => { w.state.wdb.mute_user(&r.chat, w.owner, r.bot, i64::MAX).await.unwrap(); }
        }
        drop(held);
        let (status, reply) = call.await;
        assert_eq!((status, &reply["result"]["isError"]), (StatusCode::OK, &json!(true)), "{ending}: {reply}");
        let chat = w.state.wdb.list_messages_typed(&r.chat, 10).await.unwrap();
        assert!(!chat.iter().any(|message| message.content == "Too late"), "{ending}");
    }
}

/// Repeating what is refused does not push the lines that name a member out of
/// what the owner can read.
#[tokio::test]
async fn refused_answers_do_not_fill_the_bot_log() {
    let r = rooms().await;
    let w = &r.w;
    let owner = token(&w.state, w.owner, false, false);
    let sent = r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"})).await;
    for _ in 0..40 {
        r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": "none", "text": "x"})).await;
        assert_eq!(w.allow(&r.id, w.member, w.ask(&r.id, &r.client)).await.0, StatusCode::OK);
    }
    let log = w.json(Method::GET, &format!("/api/bot/audit?botUserId={}&limit=1000", r.bot), &owner, json!(null)).await.1;
    let entries = log["entries"].as_array().unwrap();
    let lines = |event: &str| entries.iter().filter(|entry| entry["event"] == event && entry["actorUserId"] == w.member).count();
    assert!(entries.iter().any(|entry| entry["messageId"] == sent["messageId"]), "{log}");
    // A few are written, so that the owner sees what is refused; the rest are counted.
    assert_eq!((lines("post"), lines("post_refused"), lines("ai_allowed")), (1, 5, 5), "{log}");
}

/// The AI is told what the member would be told, not what staff call the rule.
#[tokio::test]
async fn a_word_filter_tells_an_ai_what_it_tells_a_person() {
    let r = rooms().await;
    let (owner, member) = (token(&r.w.state, r.w.owner, false, false), token(&r.w.state, r.w.member, false, false));
    for action in ["warn", "delete"] {
        let rule = json!({"id": "r1", "enabled": true, "name": "Watch the new people", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": action, "reason": "Please talk about something else"});
        let (status, saved) = r.w.json(Method::PUT, "/api/server-center/safety", &owner, json!({"enabled": true, "rules": [rule]})).await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        let (_, person) = r.w.json(Method::POST, "/api/messages", &member, json!({"channel_id": r.chat, "content": "turnip"})).await;
        let ai = r.refused("reply_in_chat", &json!({"roomId": r.chat, "messageId": r.called, "text": "turnip"})).await;
        assert_eq!(ai, format!("Access refused. {}", person["error"].as_str().unwrap()), "{action}");
    }
}

async fn is_in(w: &World, room: &str, who: u64) -> bool {
    wabi_server::channel_access::is_member(&w.state, who as i64, room).await.unwrap()
}

// ── Letting AI into a new channel ───────────────────────────────────────────

#[tokio::test]
async fn the_owner_lets_ai_into_a_channel_while_making_it() {
    let r = rooms().await;
    let w = &r.w;
    let project = w.connection().await;
    let project_bot = w.state.ai_connections.connection(&project).await.unwrap().bot_user_id;
    let owner = token(&w.state, w.owner, false, false);
    let make = |name: &str, ai: Option<bool>| {
        let mut body = json!({"name": name, "channel_type": "text"});
        if let Some(ai) = ai { body["ai_access"] = json!(ai); }
        body
    };
    let (status, made) = w.json(Method::POST, "/api/channels", &owner, make("Greenhouse", Some(true))).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert!(made.get("ai_refused").is_none(), "{made}");
    let room = made["id"].as_str().unwrap();
    assert!(is_in(w, room, r.bot).await);
    assert!(!is_in(w, room, project_bot).await, "an AI of one Project stays in it");
    // It is open to a member's AI once that member is in it too.
    assert!(!r.listed_has(room).await);
    w.state.wdb.add_channel_member(room, w.member, MemberRole::Member).await.unwrap();
    assert!(r.listed_has(room).await);
    let log = w.json(Method::GET, &format!("/api/bot/audit?botUserId={}", r.bot), &owner, json!(null)).await.1;
    assert!(log["entries"].as_array().unwrap().iter().any(|line| line["event"] == "channel_granted" && line["channelId"] == room), "{log}");

    // Not asked for: not let in. That is also what an older app sends.
    for ai in [None, Some(false)] {
        let (_, made) = w.json(Method::POST, "/api/channels", &owner, make("Shed", ai)).await;
        assert!(!is_in(w, made["id"].as_str().unwrap(), r.bot).await);
    }
    // An admin may make channels, but AI is the owner's choice: nothing is made.
    let admin = w.state.wdb.create_user("admin", None, "x").await.unwrap();
    w.state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": w.owner,
    })).await.unwrap();
    let before = w.state.wdb.list_channels(None).await.unwrap().len();
    let (status, _) = w.json(Method::POST, "/api/channels", &token(&w.state, admin, false, false), make("Attic", Some(true))).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(w.state.wdb.list_channels(None).await.unwrap().len(), before);
}

#[tokio::test]
async fn a_new_channel_is_made_and_says_why_ai_stayed_out() {
    let w = world().await;
    let owner = token(&w.state, w.owner, false, false);
    let ask = json!({"name": "Diary", "channel_type": "text", "ai_access": true});
    let (status, made) = w.json(Method::POST, "/api/channels", &owner, ask.clone()).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert!(made["ai_refused"].as_str().unwrap().contains("No AI is connected"), "{made}");

    // A server where new rooms are human spaces: the mark wins.
    let (_, bot) = w.server_connection().await;
    let (status, set) = w.json(Method::PUT, "/api/server-center/ai-spaces-default", &owner, json!({"mode": "human"})).await;
    assert_eq!(status, StatusCode::OK, "{set}");
    let (status, made) = w.json(Method::POST, "/api/channels", &owner, ask).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert!(made["ai_refused"].as_str().unwrap().contains("human space"), "{made}");
    assert!(!is_in(&w, made["id"].as_str().unwrap(), bot).await);
}

/// Of two votes in a poll with one answer the lower answer counts, as on everybody's
/// screen, and the poll is told from the whole message, also where its end is cut off.
#[tokio::test]
async fn an_ai_reads_a_poll_with_its_votes_in_a_room_and_in_the_private_chat() {
    let r = rooms().await;
    let w = &r.w;
    let poll = format!("Vote, please. {}\n\n```poll\nWhat do we cook?\n- Soup\n- Stew\n- Beans\none answer\nends: 2027-01-04T20:00:00+07:00\n```", "It is a long evening. ".repeat(400));
    let told = json!({
        "question": "What do we cook?", "severalAnswers": false, "ends": "2027-01-04T13:00:00.000Z",
        "answers": [{"answer": "Soup", "votes": 0}, {"answer": "Stew", "votes": 1}, {"answer": "Beans", "votes": 1}],
    });
    r.tool("message_my_person", json!({"text": "The beans are planted"})).await;
    for (chat, read, args) in [
        (r.chat.clone(), "read_chat", json!({"roomId": r.chat})),
        (private_chat(w.member, r.bot), "read_my_private_chat", json!({})),
    ] {
        let id = w.say(&chat, w.member, &poll).await;
        for (who, sign) in [(w.member, "0033-FE0F-20E3"), (w.member, "0032-FE0F-20E3"), (w.owner, "0033-FE0F-20E3"), (w.owner, "1F44D")] {
            w.state.wdb.add_reaction(&id, who, sign).await.unwrap();
        }
        let mut answer = r.tool(read, args).await;
        let mut seen = answer["items"][0]["poll"].take();
        assert!(seen["ended"].is_boolean(), "{read}: {seen}");
        seen.as_object_mut().unwrap().remove("ended");
        assert_eq!(seen, told, "{read}");
    }
}

// ── The private chat of a member and their AI ───────────────────────────────

fn private_chat(one: u64, other: u64) -> String {
    let mut ids = [format!("user-{one}"), format!("user-{other}")];
    ids.sort();
    format!("dm-{}", ids.join("-"))
}

#[tokio::test]
async fn an_ai_writes_first_to_its_own_person_and_reads_the_answer() {
    let r = rooms().await;
    let w = &r.w;
    let chat = private_chat(w.member, r.bot);
    let before = r.tool("read_my_private_chat", json!({})).await;
    assert_eq!((&before["items"], before["note"].is_string()), (&json!([]), true), "{before}");
    assert!(w.state.wdb.get_channel(&chat).await.unwrap().is_none(), "reading makes no chat");

    r.tool("message_my_person", json!({"text": "The beans are planted"})).await;
    let mut people: Vec<u64> = w.state.wdb.list_channel_members(&chat).await.unwrap().iter().map(|m| m.user_id).collect();
    people.sort();
    let mut both = vec![w.member, r.bot];
    both.sort();
    assert_eq!(people, both);

    // The member answers in the app, without an @-mention.
    let member = token(&w.state, w.member, false, false);
    let (status, sent) = w.json(Method::POST, "/api/messages", &member, json!({"channel_id": chat, "content": "Water them too"})).await;
    assert_eq!(status, StatusCode::OK, "{sent}");
    let seen = r.tool("read_my_private_chat", json!({})).await;
    let rows: Vec<_> = seen["items"].as_array().unwrap().iter().map(|row| (row["text"].as_str().unwrap(), row["fromYou"] == true)).collect();
    assert_eq!(rows, [("Water them too", false), ("The beans are planted", true)], "{seen}");

    // The room tools still know no private chat, not even this one, and list none.
    for (name, mut args) in r.covered().await {
        args["roomId"] = json!(chat);
        let said = r.refused(name, &args).await;
        assert!(said.starts_with(NOT_OPEN) && !said.contains(&chat), "{name}: {said}");
    }
    assert!(!r.listed_has(&chat).await);
    // The bot's own key has no such right: a private chat still needs a call.
    let rooms = w.json(Method::GET, &format!("/api/bot/channel-access?botUserId={}", r.bot), &token(&w.state, w.owner, false, false), json!(null)).await.1;
    assert!(!rooms.to_string().contains(&chat), "{rooms}");
}

/// An app that is open hears of the new chat with what it would hear at sign-in, also how long
/// the chat keeps its messages.
#[tokio::test]
async fn an_open_app_hears_how_long_the_new_chat_keeps_its_messages() {
    let r = rooms().await;
    let from = r.w.app.clone().layer(axum::Extension(ConnectInfo("127.0.0.1:9".parse::<SocketAddr>().unwrap())));
    let mut app = private_chat_server::Socket::knock(&from, &token(&r.w.state, r.w.member, false, false)).await.0;
    app.emit("join", json!("name")).await;
    app.first(&["init"]).await;
    r.tool("message_my_person", json!({"text": "The beans are planted"})).await;
    let heard = app.first(&["dm-channel-added"]).await.1;
    assert_eq!((&heard["channelId"], &heard["channel"]["autoDeleteAfter"]), (&json!(private_chat(r.w.member, r.bot)), &json!("24h")), "{heard}");
}

/// Seen by its person only, in every list and after a restart. The owner is in the
/// community too and gets nothing of it.
#[tokio::test]
async fn only_its_person_sees_the_private_chat_also_after_a_restart() {
    let r = rooms().await;
    let chat = private_chat(r.w.member, r.bot);
    r.tool("message_my_person", json!({"text": "The beans are planted"})).await;
    let Rooms { w, id, access, .. } = r;
    let World { _dir, state, app, owner, member, outsider, project } = w;
    // What is on the disk now, as after the power went: the running server keeps its folder.
    let copy = tempfile::tempdir().unwrap();
    let done = std::process::Command::new("cp").arg("-r").arg(format!("{}/.", _dir.path().display())).arg(copy.path()).status().unwrap();
    assert!(done.success());
    drop((state, app));
    let state = server(copy.path()).await;
    let _dir = copy;
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = build_app_router(state.clone());
    let w = World { _dir, state, app, owner, member, outsider, project };
    for who in [member, owner, outsider] {
        let bearer = token(&w.state, who, false, false);
        let (_, list) = w.json(Method::GET, "/api/channels", &bearer, json!(null)).await;
        let (status, said) = w.json(Method::GET, &format!("/api/messages/{chat}"), &bearer, json!(null)).await;
        let theirs = who == member;
        assert_eq!(list.to_string().contains(&chat), theirs, "{list}");
        assert_eq!((status == StatusCode::OK, said.to_string().contains("beans are planted")), (theirs, theirs), "{who}: {status} {said}");
    }
    assert!(w.tool(&id, &access, "read_my_private_chat", json!({})).await.to_string().contains("beans are planted"));
}

/// A chat the two already have keeps its encryption: the AI is told so, writes
/// nothing and reads nothing, and the chat is not made readable for it.
#[tokio::test]
async fn an_encrypted_private_chat_stays_closed_to_the_ai() {
    let r = rooms().await;
    let w = &r.w;
    let chat = private_chat(w.member, r.bot);
    let people = [w.member, r.bot].map(|id| format!("user-{id}"));
    w.state.wdb.create_dm_channel(&chat, "DM", Some(&people), w.member as i64).await.unwrap();
    let file = w._dir.path().join("e2ee_state.json");
    let pending = json!({"devices": [], "rooms": {}, "newRoomPolicies": {&chat: {"mode": "pending_encryption", "createdAt": "2026-12-01T00:00:00Z", "chosenByUserId": null, "consentingUserIds": []}}});
    std::fs::write(&file, pending.to_string()).unwrap();
    assert!(r.refused("message_my_person", &json!({"text": "Hello"})).await.contains("set to be encrypted"));
    assert_eq!(r.tool("read_my_private_chat", json!({})).await["items"], json!([]));
    assert!(w.state.wdb.list_messages_typed(&chat, 10).await.unwrap().is_empty());
    let kept: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(kept["newRoomPolicies"][&chat], pending["newRoomPolicies"][&chat]);
}

/// A message wakes its person's devices, as one from a friend does, and nobody
/// else's; the next ones of a burst do not. That the words stay out of a
/// notification is `payloads_never_carry_message_text_and_route_to_the_right_place`.
#[tokio::test]
async fn a_message_of_the_ai_wakes_its_person_once_for_a_burst() {
    use wabi_server::api::push::{woken_recently, PushKind::DirectMessage};
    let w = world().await;
    // The other tests of this program have chats of the first few accounts, and one memory for all.
    for n in 0..9 {
        w.state.wdb.create_user(&format!("somebody-{n}"), None, "x").await.unwrap();
    }
    let (id, bot) = w.server_connection().await;
    let (_, tokens) = w.sign_in(&id).await;
    let chat = private_chat(w.member, bot);
    assert!(!woken_recently(w.member as i64, DirectMessage, &chat));
    w.tool(&id, tokens["access_token"].as_str().unwrap(), "message_my_person", json!({"text": "One"})).await;
    // The notification is sent beside the answer, not before it.
    for _ in 0..100 {
        if woken_recently(w.member as i64, DirectMessage, &chat) { break; }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(woken_recently(w.member as i64, DirectMessage, &chat), "a second one now would be left out");
    for other in [w.owner, w.outsider, bot] {
        assert!(!woken_recently(other as i64, DirectMessage, &chat));
    }
}

#[tokio::test]
async fn people_who_share_an_invite_have_separate_private_chats() {
    let r = rooms().await;
    let w = &r.w;
    let (_, tokens) = w.sign_in_as(&r.id, w.outsider).await;
    let theirs = tokens["access_token"].as_str().unwrap();
    r.tool("message_my_person", json!({"text": "Only for the member"})).await;
    let seen = w.tool(&r.id, theirs, "read_my_private_chat", json!({})).await;
    assert_eq!(seen["items"], json!([]), "{seen}");
    w.tool(&r.id, theirs, "message_my_person", json!({"text": "Only for the outsider"})).await;
    assert!(!r.tool("read_my_private_chat", json!({})).await.to_string().contains("outsider"));
    // Nobody can be named.
    for extra in ["userId", "roomId", "channelId"] {
        let mut args = json!({"text": "x"});
        args[extra] = json!(w.outsider.to_string());
        assert!(r.refused("message_my_person", &args).await.contains("Unsupported argument"));
    }
    // A Project's AI has no private chat.
    let project = w.connection().await;
    let (_, tokens) = w.sign_in(&project).await;
    assert_eq!(w.refused(&project, tokens["access_token"].as_str().unwrap(), "message_my_person", json!({"text": "x"})).await, "Unknown Project tool.");
}

#[tokio::test]
async fn an_ai_that_gets_no_answer_stops_writing() {
    let r = rooms().await;
    let w = &r.w;
    let chat = private_chat(w.member, r.bot);
    for n in 0..6 {
        r.tool("message_my_person", json!({"text": format!("Hello {n}")})).await;
    }
    assert!(r.refused("message_my_person", &json!({"text": "Hello?"})).await.contains("without an answer"));
    let member = token(&w.state, w.member, false, false);
    w.json(Method::POST, "/api/messages", &member, json!({"channel_id": chat, "content": "I am here"})).await;
    r.tool("message_my_person", json!({"text": "Good"})).await;
}

/// What the owner can read says nothing about who talks with their AI, and the
/// community's word filters stay out of it as out of other private chats.
#[tokio::test]
async fn the_owner_does_not_learn_who_has_a_private_chat() {
    let r = rooms().await;
    let w = &r.w;
    let owner = token(&w.state, w.owner, false, false);
    let rule = json!({"id": "r1", "enabled": true, "name": "No turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": "delete"});
    let (status, saved) = w.json(Method::PUT, "/api/server-center/safety", &owner, json!({"enabled": true, "rules": [rule]})).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    r.tool("message_my_person", json!({"text": "Turnip soup"})).await;
    for n in 0..6 {
        let (_, reply) = w.rpc(&r.id, &r.access, "tools/call", json!({"name": "message_my_person", "arguments": {"text": format!("turnip {n}")}})).await;
        assert!(!reply.to_string().contains("No turnips"), "{reply}");
    }
    let log = w.json(Method::GET, &format!("/api/bot/audit?botUserId={}&limit=1000", r.bot), &owner, json!(null)).await.1;
    let private: Vec<_> = log["entries"].as_array().unwrap().iter().filter(|line| line["privateChat"] == true).collect();
    assert!(!private.is_empty(), "{log}");
    for line in private {
        assert!(line.get("actorUserId").is_none() && !line.to_string().contains("turnip"), "{line}");
    }
}

/// Messages that a short retention removed still count.
#[tokio::test]
async fn removed_messages_still_count_towards_the_limit() {
    let r = rooms().await;
    let w = &r.w;
    for n in 0..6 {
        let sent = r.tool("message_my_person", json!({"text": format!("Hello {n}")})).await;
        w.state.wdb.delete_message(sent["messageId"].as_str().unwrap(), r.bot).await.unwrap();
    }
    assert!(r.refused("message_my_person", &json!({"text": "Hello?"})).await.contains("without an answer"));
}

#[tokio::test]
async fn a_deleted_private_chat_is_not_opened_again_by_the_ai() {
    let r = rooms().await;
    let w = &r.w;
    let chat = private_chat(w.member, r.bot);
    r.tool("message_my_person", json!({"text": "Hello"})).await;
    w.state.wdb.delete_dm_channel(&chat).await.unwrap();
    assert!(r.refused("message_my_person", &json!({"text": "Hello again"})).await.contains("deleted their private chat"));
    assert_eq!(r.tool("read_my_private_chat", json!({})).await["items"], json!([]));
    assert!(w.state.wdb.get_channel(&chat).await.unwrap().is_none());
}

/// Owner's answer 24, in the chat of a person with their own AI: deleting it
/// takes the old messages from the AI too, at once and for good.
#[tokio::test]
async fn what_was_in_a_deleted_private_chat_never_reaches_the_ai_again() {
    let r = rooms().await;
    let w = &r.w;
    let chat = private_chat(w.member, r.bot);
    let member = token(&w.state, w.member, false, false);
    let sent = r.tool("message_my_person", json!({"text": "canary from the AI"})).await;
    w.json(Method::POST, "/api/messages", &member, json!({"channel_id": chat, "content": "canary from the person"})).await;
    let people = [w.member, r.bot];
    // The delete is saved for both in one write. Before the erase is done it is
    // gone for the AI already.
    w.state.conversation_hidden.delete_for(&chat, &people, chrono::Utc::now().timestamp_micros() + 1, &Default::default()).unwrap();
    for erased in [false, true] {
        if erased {
            wabi_server::conversation_erase::finish_pending(&w.state).await;
            assert!(w.state.wdb.get_channel(&chat).await.unwrap().is_none());
            assert!(w.state.wdb.get_message_typed(sent["messageId"].as_str().unwrap()).await.unwrap().unwrap().is_deleted);
        }
        assert_eq!(r.tool("read_my_private_chat", json!({})).await["items"], json!([]), "erased: {erased}");
        assert!(r.refused("message_my_person", &json!({"text": "Hello again"})).await.contains("deleted their private chat"), "erased: {erased}");
    }
    // The person opens it again and writes: the AI reads that, and only that.
    let names = people.map(|id| format!("user-{id}"));
    w.state.wdb.create_dm_channel(&chat, "DM", Some(&names), w.member as i64).await.unwrap();
    w.json(Method::POST, "/api/messages", &member, json!({"channel_id": chat, "content": "a new start"})).await;
    let read = r.tool("read_my_private_chat", json!({})).await;
    assert!(read.to_string().contains("a new start") && !read.to_string().contains("canary"), "{read}");
}

/// Owner's answer 26: the switch for bots gives a person's own AI nothing.
#[tokio::test]
async fn the_bot_switch_gives_ones_own_ai_no_new_reach() {
    let r = rooms().await;
    let w = &r.w;
    let chat = private_chat(w.member, r.bot);
    r.tool("message_my_person", json!({"text": "Hello"})).await;
    let member = token(&w.state, w.member, false, false);
    let tools = || async { w.rpc(&r.id, &r.access, "tools/list", json!({})).await.1 };
    let before = tools().await;
    let path = format!("/api/conversation-bot-workspace/{chat}");
    let (status, _) = w.json(Method::PUT, &path, &member, json!({"allowed": true})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(tools().await, before, "the switch changed what the AI is offered");
    // Its sign-in opens no route of the chat, switched on or not.
    let notes = format!("/api/conversation-notes/{chat}");
    let note = json!({"content": r#"{"title":"t","text":"t"}"#});
    let (status, answer) = w.json(Method::POST, &notes, &r.access, note).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{answer}");
}

#[tokio::test]
async fn whatever_stops_an_ai_stops_its_private_chat() {
    let calls = [("message_my_person", json!({"text": "Hello"})), ("read_my_private_chat", json!({}))];
    let r = rooms().await;
    let w = &r.w;
    r.tool("message_my_person", json!({"text": "Hello"})).await;
    w.pause(true).await;
    for (name, args) in &calls {
        assert!(r.refused(name, args).await.contains("paused"), "{name}");
    }
    w.pause(false).await;
    r.tool("read_my_private_chat", json!({})).await;
    for ending in ["ban", "sign out", "remove", "disable", "new key"] {
        let r = rooms().await;
        let w = &r.w;
        r.tool("message_my_person", json!({"text": "Hello"})).await;
        match ending {
            "ban" => w.state.get_blacklist().await.unwrap().add_user(w.member as i64, "out", None).await.unwrap(),
            "sign out" => w.state.revoke_user(w.member as i64).await.unwrap(),
            "remove" => { w.state.ai_connections.remove(&r.id).await.unwrap(); }
            "new key" => { w.state.bot_registry.rotate(r.bot).await.unwrap(); }
            _ => { w.state.bot_registry.disable(r.bot).await.unwrap(); }
        }
        for (name, args) in &calls {
            let (status, reply) = w.rpc(&r.id, &r.access, "tools/call", json!({"name": name, "arguments": args})).await;
            assert!(status.is_client_error(), "{ending} {name}: {status} {reply}");
        }
    }
}

/// The limits for what an AI writes outside chat hold through an invite too, and
/// the AI is told in words what to do.
#[tokio::test]
async fn the_limits_outside_chat_hold_for_an_invited_ai() {
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    let limits = async |wait: u32, writes: u32| {
        let body = json!({"forumWaitAfter": wait, "writesPerMinutePerRoom": writes});
        assert_eq!(r.w.json(Method::POST, "/api/admin/policies/bot_surface_limits", &owner, body).await.0, StatusCode::OK);
        r.w.state.bot_write_budget.pass_a_minute_for_tests();
    };
    let reply = json!({"roomId": r.forum, "threadId": r.thread["threadId"], "body": "Add salt"});
    limits(3, 600).await;
    // The AI began the thread; two more and it waits.
    for _ in 0..2 {
        r.tool("post_in_thread", reply.clone()).await;
    }
    let told = r.refused("post_in_thread", &reply).await;
    assert!(told.contains("Waiting for a person to write here"), "{told}");
    r.w.state.wdb.create_forum_post(&r.forum, r.thread["threadId"].as_str().unwrap(), "Go on", r.w.member, None).await.unwrap();
    r.tool("post_in_thread", reply.clone()).await;

    limits(100, 2).await;
    let new = || json!({"roomId": r.w.project, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Bean"});
    r.tool("create_card", new()).await;
    r.tool("create_wiki", json!({"roomId": r.w.project, "title": "T", "body": "B"})).await;
    let edit = json!({"roomId": r.w.project, "pageId": r.page["pageId"], "expectedUpdatedAtMicros": r.page["updatedAtMicros"], "body": "Sow in June"});
    for (name, args) in [("create_card", new()), ("create_wiki", json!({"roomId": r.w.project, "title": "T", "body": "B"})), ("update_wiki", edit)] {
        let told = r.refused(name, &args).await;
        assert!(told.contains("write limit in this room. Try again in a minute"), "{name}: {told}");
    }
    let kept = r.tool("read_wiki", json!({"roomId": r.w.project, "pageId": r.page["pageId"]})).await;
    assert_eq!(kept["body"], "Sow in May", "nothing is half written");
    // Reading goes on, and so does writing in another room.
    r.tool("list_cards", json!({"roomId": r.w.project})).await;
    r.tool("post_in_thread", reply).await;
}

/// An AI that works for a member leaves what people decided alone as well. It
/// has no way to vote at all.
#[tokio::test]
async fn an_invited_ai_does_not_take_a_card_that_somebody_holds() {
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    let cards = format!("/api/projects/{}/tasks", r.w.project);
    let body = json!({"operationId": uuid::Uuid::new_v4(), "title": "Pond", "status": "todo", "priority": "low", "assigneeUserId": r.w.owner, "decision": {"question": "Fish?", "fallback": "", "deadlineMillis": null}});
    let (status, card) = r.w.json(Method::POST, &cards, &owner, body).await;
    assert_eq!(status, StatusCode::OK, "{card}");
    r.refused("claim_card", &json!({"roomId": r.w.project, "taskId": card["taskId"], "expectedRevision": 1})).await;
    // Working on it keeps its holder and its question.
    r.tool("update_card", json!({"roomId": r.w.project, "taskId": card["taskId"], "expectedRevision": 1, "notes": "Dug"})).await;
    let now = r.tool("read_card", json!({"roomId": r.w.project, "taskId": card["taskId"]})).await;
    assert_eq!((&now["notes"], &now["assigneeUserId"], &now["decision"]["question"]), (&json!("Dug"), &json!(r.w.owner), &json!("Fish?")));
}

/// Who pays for a bot is asked for requests in the Project Assistant only. An
/// invite works for the member who pressed Allow, whatever the mark says.
#[tokio::test]
async fn the_mark_for_who_pays_does_not_touch_an_invite() {
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    let (status, marked) = r.w.json(Method::POST, "/api/bot/sponsor", &owner, json!({"botUserId": r.bot, "sponsorUserId": r.w.owner})).await;
    assert_eq!(status, StatusCode::OK, "{marked}");
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"})).await;
    r.tool("create_wiki", json!({"roomId": r.w.project, "title": "T", "body": "B"})).await;
}

/// Everybody's message holds the writer's sign-in and then waits for the lock that says how
/// long messages are kept. An AI's answer takes that lock first, so it must never wait for a
/// sign-in behind it: with somebody signing in or out in between, all three would wait for good.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_of_an_ai_never_waits_for_a_sign_in_while_it_keeps_messages_waiting() {
    let r = rooms().await;
    let args = json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"});
    let state = r.w.state.clone();
    // The answer is under way, up to the lock.
    let kept = state.retention_policy_lock.write().await;
    let others = async {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        // Somebody's message, and somebody else who signs out.
        let message = state.revocations.clone().read_owned().await;
        let leaving = tokio::spawn(state.revocations.clone().write_owned());
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        drop(kept);
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let stored = tokio::time::timeout(std::time::Duration::from_secs(5), state.retention_policy_lock.write()).await;
        assert!(stored.is_ok(), "the message, the sign-out and the AI wait for each other");
        drop((stored, message));
        drop(leaving.await.unwrap());
    };
    let answer = tokio::time::timeout(std::time::Duration::from_secs(20), async { tokio::join!(r.tool("reply_in_chat", args), others).0 }).await;
    assert!(answer.expect("the answer never ended")["messageId"].is_string(), "it is stored when its turn comes");
}

/// While the server misses a settings file only the owner gets in. The AI app of a member is
/// asked to come again: told that its sign-in is over, it would throw it away.
#[tokio::test]
async fn a_missing_settings_file_ends_no_sign_in_of_an_ai_app() {
    let w = world().await;
    let id = w.connection().await;
    let (client, tokens) = w.sign_in(&id).await;
    let (access, refresh) = (tokens["access_token"].as_str().unwrap().to_owned(), tokens["refresh_token"].as_str().unwrap().to_owned());
    let (gone_client, gone) = w.sign_in_as(&id, w.member).await;
    let gone = gone["refresh_token"].as_str().unwrap().to_owned();
    w.form(&format!("/mcp/{id}/revoke"), &[("token", &gone)]).await;
    // A new server on a copy of the folder, without the file.
    let dir = tempfile::tempdir().unwrap();
    fn copy(from: &Path, to: &Path) {
        for entry in std::fs::read_dir(from).unwrap() {
            let (entry, target) = entry.map(|entry| { let target = to.join(entry.file_name()); (entry.path(), target) }).unwrap();
            if entry.is_dir() { std::fs::create_dir_all(&target).unwrap(); copy(&entry, &target); } else { std::fs::copy(entry, target).unwrap(); }
        }
    }
    copy(w._dir.path(), dir.path());
    std::fs::write(dir.path().join("seen_files.json"), r#"{"seen":["server_center.json"]}"#).unwrap();
    let _ = std::fs::remove_file(dir.path().join("server_center.json"));
    let state = server(dir.path()).await;
    *state.owner_user_id.write().await = Some(w.owner as i64);
    let w = World { app: build_app_router(state.clone()), _dir: dir, state, ..w };
    let (status, said) = w.rpc(&id, &access, "ping", json!({})).await;
    assert_eq!((status, &said["error"]), (StatusCode::SERVICE_UNAVAILABLE, &json!("temporarily_unavailable")), "{said}");
    let (status, said) = w.renew(&id, &client, &refresh).await;
    assert_eq!((status, &said["error"]), (StatusCode::SERVICE_UNAVAILABLE, &json!("temporarily_unavailable")), "{said}");
    // What is really over is told as always.
    assert_eq!(w.renew(&id, &gone_client, &gone).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(w.rpc(&id, "not-a-token", "ping", json!({})).await.0, StatusCode::UNAUTHORIZED);

    let (status, said) = w.proven(Method::POST, "/api/admin/server-rules/start-again", json!({"file": "server_center.json"})).await;
    assert_eq!(status, StatusCode::OK, "{said}");
    assert_eq!(w.rpc(&id, &access, "ping", json!({})).await.0, StatusCode::OK);
    let (status, said) = w.renew(&id, &client, &refresh).await;
    assert_eq!(status, StatusCode::OK, "the member has to allow the app again: {said}");
}

// ── Files in a Gallery ──────────────────────────────────────────────────────

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n a picture of beans";

/// A Gallery the AI and its member are both in.
async fn gallery(r: &Rooms) -> String {
    let room = r.w.room("Bean pictures", ChannelKind::Gallery, &[r.w.owner, r.w.member]).await;
    r.w.room_access(r.bot, &room, true).await;
    room
}

fn picture(size: usize) -> Value {
    json!({"fileName": "beans.png", "fileSize": size})
}

/// Sends bytes as an AI does: with the upload token and nothing else.
async fn put(w: &World, receipt: &Value, offset: usize, bytes: &[u8]) -> (StatusCode, Value) {
    let url = format!("{}{offset}", receipt["chunkUrl"].as_str().unwrap());
    let path = url.strip_prefix(ORIGIN).expect("the server's own address");
    let mut request = Request::builder().method(Method::PUT).uri(path)
        .header("content-type", "application/octet-stream")
        .header("x-upload-token", receipt["uploadToken"].as_str().unwrap())
        .body(Body::from(bytes.to_vec())).unwrap();
    request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 9, 0, 1], 9))));
    let response = w.app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn publish(room: &str, receipt: &Value) -> Value {
    json!({"roomId": room, "uploadId": receipt["uploadId"], "caption": "First harvest"})
}

impl Rooms {
    /// A file of which every byte was sent.
    async fn ready(&self, name: &str, bytes: &[u8]) -> Value {
        let receipt = self.tool("prepare_file", json!({"fileName": name, "fileSize": bytes.len()})).await;
        assert_eq!(put(&self.w, &receipt, 0, bytes).await.0, StatusCode::OK);
        receipt
    }
    fn uploads(&self) -> usize {
        std::fs::read_dir(&self.w.state.config.uploads_dir).map_or(0, |files| files.filter(|file| file.as_ref().unwrap().path().is_file()).count())
    }
    /// The bytes behind an address, and the room they belong to.
    async fn stored(&self, url: &Value) -> (Vec<u8>, Option<String>) {
        let name = url.as_str().unwrap().strip_prefix("/uploads/").unwrap();
        let bytes = std::fs::read(Path::new(&self.w.state.config.uploads_dir).join(name)).unwrap();
        (bytes, self.w.state.upload_registry.get(name).await.unwrap().channel_id)
    }
}

#[tokio::test]
async fn an_ai_puts_a_picture_in_a_gallery_and_its_member_sees_it() {
    let r = rooms().await;
    let room = gallery(&r).await;
    assert_eq!(r.tool("list_gallery", json!({"roomId": room})).await["total"], 0);

    let receipt = r.tool("prepare_file", picture(PNG.len())).await;
    // In two parts, the second where the first ended.
    let (status, first) = put(&r.w, &receipt, 0, &PNG[..20]).await;
    assert_eq!((status, &first["uploadedBytes"]), (StatusCode::OK, &json!(20)), "{first}");
    assert!(r.refused("publish_gallery_file", &publish(&room, &receipt)).await.contains("not all here yet"), "half a picture");
    // Its answer may get lost. Sent once more, it says where the file stands.
    let (status, again) = put(&r.w, &receipt, 0, &PNG[..20]).await;
    assert!(status == StatusCode::CONFLICT && again["error"].as_str().unwrap().starts_with("20 of the "), "{status} {again}");
    assert_eq!(put(&r.w, &receipt, 20, &PNG[20..]).await.0, StatusCode::OK);
    let done = r.tool("publish_gallery_file", publish(&room, &receipt)).await;
    assert_eq!(done["item"]["caption"], "First harvest", "{done}");

    // What the Gallery page asks for, as the member: the album, its item, the file.
    let member = token(&r.w.state, r.w.member, false, false);
    let (status, albums) = r.w.json(Method::GET, &format!("/api/albums?scopeType=channel&scopeId={room}"), &member, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{albums}");
    assert_eq!(albums["albums"].as_array().unwrap().len(), 1, "{albums}");
    let (status, items) = r.w.json(Method::GET, &format!("/api/albums/{}/items", done["albumId"].as_str().unwrap()), &member, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{items}");
    assert_eq!(items["items"][0]["attachment_name"], "beans.png", "{items}");
    let file = items["items"][0]["attachment_url"].as_str().unwrap().rsplit('/').next().unwrap().to_owned();
    assert_eq!(std::fs::read(std::path::Path::new(&r.w.state.config.uploads_dir).join(file)).unwrap(), PNG);

    // The AI sees it too, and a second picture goes in the same album.
    let listed = r.tool("list_gallery", json!({"roomId": room, "albumId": done["albumId"]})).await;
    assert_eq!((&listed["total"], &listed["items"][0]["fileName"]), (&json!(1), &json!("beans.png")), "{listed}");
    let next = r.ready("beans.png", PNG).await;
    let mut hidden = publish(&room, &next);
    hidden["spoiler"] = json!("yes");
    assert_eq!(r.refused("publish_gallery_file", &hidden).await, "Invalid argument: spoiler");
    hidden["spoiler"] = json!(true);
    assert_eq!(r.tool("publish_gallery_file", hidden).await["albumId"], done["albumId"]);
    // One upload is one picture.
    assert!(r.refused("publish_gallery_file", &publish(&room, &next)).await.contains("not found"));
    let listed = r.tool("list_gallery", json!({"roomId": room, "albumId": done["albumId"]})).await;
    assert_eq!(listed["total"], 2);
    assert_eq!([&listed["items"][0]["spoiler"], &listed["items"][1]["spoiler"]], [&json!(false), &json!(true)], "{listed}");

    // A room can cover everything in it: then the AI hears that of each picture and each message.
    let said = r.w.say(&r.chat, r.w.member, "the gardener did it").await;
    let chat = json!({"roomId": r.chat});
    let heard = async || r.tool("read_chat", chat.clone()).await["items"].as_array().unwrap().iter().find(|row| row["messageId"] == said).unwrap()["spoiler"].clone();
    assert_eq!(heard().await, false);
    for covered in [&room, &r.chat] {
        r.w.state.wdb.update_channel(covered, &json!({"force_spoiler": true}), r.w.owner).await.unwrap();
    }
    assert_eq!(heard().await, true);
    let listed = r.tool("list_gallery", json!({"roomId": room, "albumId": done["albumId"]})).await;
    assert_eq!([&listed["items"][0]["spoiler"], &listed["items"][1]["spoiler"]], [&json!(true), &json!(true)], "{listed}");
    let one_more = r.ready("beans.png", PNG).await;
    assert_eq!(r.tool("publish_gallery_file", publish(&room, &one_more)).await["item"]["spoiler"], true);
    // The short list finds it by its caption, and says neither that nor its name.
    let found = r.says("look_up", json!({"words": "harvest"})).await;
    assert!(found.contains("that is hidden as a spoiler") && !found.contains("File in") && !found.contains("beans.png"), "{found}");
}

/// A project holds its own forum and gallery beside its cards and wiki.
#[tokio::test]
async fn a_project_has_a_forum_and_a_gallery_of_its_own() {
    let r = rooms().await;
    let room = r.w.project.clone();
    let thread = r.tool("create_thread", json!({"roomId": room, "title": "Which beans?", "body": "Runner or broad"})).await;
    let threads = r.tool("list_threads", json!({"roomId": room})).await;
    assert!(threads["items"].as_array().unwrap().iter().any(|item| item["threadId"] == thread["threadId"]), "{threads}");
    let receipt = r.ready("beans.png", PNG).await;
    r.tool("publish_gallery_file", json!({"roomId": room, "uploadId": receipt["uploadId"]})).await;
    assert_eq!(r.tool("list_gallery", json!({"roomId": room})).await["total"], 1);
}

#[tokio::test]
async fn what_does_not_belong_in_a_gallery_stays_out() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let closed = r.w.room("Closed pictures", ChannelKind::Gallery, &[r.w.owner, r.w.member]).await;
    for (key, value) in [("fileName", json!("../beans.png")), ("fileName", json!("beans")), ("fileName", json!("beans.")), ("fileSize", json!(0)), ("fileSize", json!(1_073_741_825))] {
        let mut args = picture(PNG.len());
        args[key] = value;
        r.refused("prepare_file", &args).await;
    }

    let receipt = r.ready("beans.png", PNG).await;
    for (name, args) in [("publish_gallery_file", publish(&r.chat, &receipt)), ("list_gallery", json!({"roomId": r.chat}))] {
        assert!(r.refused(name, &args).await.contains("kind gallery"), "{name}");
    }
    assert_not_open(&r.refused("publish_gallery_file", &publish(&closed, &receipt)).await);
    // A page that says it is a picture, or a model.
    for name in ["beans.png", "BEANS.JPEG", "beans.glb"] {
        let page = r.ready(name, b"<html><script>beans()</script></html>").await;
        assert!(r.refused("publish_gallery_file", &publish(&room, &page)).await.contains("does not match"), "{name}");
    }
    // What the page of a Gallery does not show can still go in a chat.
    let zip = r.ready("beans.zip", b"PK").await;
    assert!(r.refused("publish_gallery_file", &publish(&room, &zip)).await.contains("3D models"));
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "All of them", "files": [zip["uploadId"]]})).await;
    // A wrong token.
    let mut wrong = r.tool("prepare_file", picture(PNG.len())).await;
    wrong["uploadToken"] = json!("nonsense");
    assert_ne!(put(&r.w, &wrong, 0, PNG).await.0, StatusCode::OK);
    assert!(r.refused("publish_gallery_file", &publish(&room, &wrong)).await.contains("not all here yet"));
    // Another member with the same invite, so the same bot, cannot publish it.
    for place in [&room, &r.w.project] {
        r.w.state.wdb.add_channel_member(place, r.w.outsider, MemberRole::Member).await.unwrap();
    }
    let (_, tokens) = r.w.sign_in_as(&r.id, r.w.outsider).await;
    let said = r.w.refused(&r.id, tokens["access_token"].as_str().unwrap(), "publish_gallery_file", publish(&room, &receipt)).await;
    assert!(said.contains("not found"), "{said}");
    assert_eq!((r.tool("list_gallery", json!({"roomId": room})).await["total"].clone(), r.uploads()), (json!(0), 1), "only the zip has left the waiting room");
    r.tool("publish_gallery_file", publish(&room, &receipt)).await;
}

/// The write limit of the room holds for pictures. A picture it stops is not lost, and not stored
/// either: the same call works a minute later, and the Gallery names the AI that added it.
#[tokio::test]
async fn a_picture_that_meets_the_write_limit_goes_in_a_minute_later() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let other = r.w.room("Other pictures", ChannelKind::Gallery, &[r.w.owner, r.w.member]).await;
    r.w.room_access(r.bot, &other, true).await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    let limit = async |writes: u32| {
        let body = json!({"forumWaitAfter": 10, "writesPerMinutePerRoom": writes});
        assert_eq!(r.w.json(Method::POST, "/api/admin/policies/bot_surface_limits", &owner, body).await.0, StatusCode::OK);
        r.w.state.bot_write_budget.pass_a_minute_for_tests();
    };
    limit(1).await;
    let receipt = r.ready("beans.png", PNG).await;
    assert!(r.refused("prepare_file", &picture(PNG.len())).await.contains("write limit"), "files without a room count together");
    // The new album took the one write.
    for _ in 0..2 {
        assert!(r.refused("publish_gallery_file", &publish(&room, &receipt)).await.contains("write limit in this room"));
    }
    assert_eq!(r.uploads(), 0);
    limit(2).await;
    let done = r.tool("publish_gallery_file", publish(&room, &receipt)).await;
    let listed = r.tool("list_gallery", json!({"roomId": room, "albumId": done["albumId"]})).await;
    assert_eq!((&listed["total"], &listed["items"][0]["addedBy"]), (&json!(1), &json!(r.bot)), "{listed}");

    // A file for a page counts in its room too. One that was stopped can still go anywhere.
    limit(2).await;
    let (one, two) = (r.ready("one.png", PNG).await, r.ready("two.png", PNG).await);
    limit(1).await;
    let finish = |file: &Value| json!({"roomId": r.w.project, "uploadId": file["uploadId"]});
    r.tool("finish_file", finish(&one)).await;
    assert!(r.refused("finish_file", &finish(&two)).await.contains("write limit in this room"));
    assert_eq!(r.uploads(), 2);
    limit(2).await;
    r.tool("publish_gallery_file", publish(&other, &two)).await;
    assert_eq!((r.tool("list_gallery", json!({"roomId": other})).await["total"].clone(), r.uploads()), (json!(1), 3));
}

/// Its bytes did not get to their place. By then the file is on record in this room, so it stays
/// here, and the same call goes on.
#[tokio::test]
async fn a_file_that_could_not_be_moved_goes_on_in_its_room() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let receipt = r.ready("beans.png", PNG).await;
    let place = Path::new(&r.w.state.config.uploads_dir).join(format!("{}.png", receipt["uploadId"].as_str().unwrap()));
    std::fs::create_dir_all(place.join("in the way")).unwrap();
    r.refused("publish_gallery_file", &publish(&room, &receipt)).await;
    assert!(r.refused("finish_file", &json!({"roomId": r.w.project, "uploadId": receipt["uploadId"]})).await.contains("belongs to another room"));
    std::fs::remove_dir_all(&place).unwrap();
    let done = r.tool("publish_gallery_file", publish(&room, &receipt)).await;
    assert_eq!((&done["item"]["fileName"], std::fs::read(&place).unwrap()), (&json!("beans.png"), PNG.to_vec()), "{done}");
}

#[tokio::test]
async fn whatever_stops_an_ai_stops_its_files() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let receipt = r.ready("beans.png", PNG).await;
    let writes = [("publish_gallery_file", publish(&room, &receipt)), ("finish_file", json!({"roomId": room, "uploadId": receipt["uploadId"]}))];

    let list = r.w.state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    for who in [r.w.member, r.bot] {
        list.restrict_channel(&room, who as i64, "cool off", Some(later)).await.unwrap();
        for (name, args) in &writes {
            assert!(r.refused(name, args).await.contains("timed out"), "{name}");
        }
        list.remove_channel_restriction(&room, who as i64, true).await.unwrap();
    }

    r.w.pause(true).await;
    for (name, args) in writes.iter().chain([&("list_gallery", json!({"roomId": room})), &("prepare_file", picture(PNG.len()))]) {
        assert!(r.refused(name, args).await.contains("Bots are paused"), "{name}");
    }
    r.w.pause(false).await;

    // It may read there and no more, or not come in.
    r.w.rights(r.bot, &room, "read").await;
    for (name, args) in &writes {
        assert!(r.refused(name, args).await.ends_with(wabi_server::channel_access::READ_ONLY_TEXT), "{name}");
    }
    r.w.room_access(r.bot, &room, false).await;
    for (name, args) in &writes {
        assert_not_open(&r.refused(name, args).await);
    }
    assert_eq!(r.uploads(), 0);
    r.w.room_access(r.bot, &room, true).await;
    r.tool("publish_gallery_file", publish(&room, &receipt)).await;
}

// ── Any file, wherever a person can put one ─────────────────────────────────

const MODEL: &[u8] = b"glTF\x02\0\0\0 a snow globe";

/// Ronin, 1 January 2027: "Ai cannot upload 3d models? this seems like a missed thing."
#[tokio::test]
async fn an_ai_sends_a_3d_model_wherever_a_person_can() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let member = token(&r.w.state, r.w.member, false, false);
    let chat_files = async |room: &str| {
        let history = r.w.json(Method::GET, &format!("/api/messages/{room}"), &member, json!(null)).await.1;
        history["messages"].as_array().unwrap().last().unwrap()["files"].clone()
    };

    // An answer in a chat, with a second file, in the order of the call.
    let (globe, notes) = (r.ready("snow-globe.glb", MODEL).await, r.ready("print settings.3mf", b"PK").await);
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Here it is", "files": [globe["uploadId"], notes["uploadId"]]})).await;
    let files = chat_files(&r.chat).await;
    assert_eq!((&files[0]["fileName"], &files[1]["fileName"]), (&json!("snow-globe.glb"), &json!("print settings.3mf")), "{files}");
    assert_eq!(r.stored(&files[0]["fileUrl"]).await, (MODEL.to_vec(), Some(r.chat.clone())));
    assert!(files[0]["fileUrl"].as_str().unwrap().ends_with(".glb"));

    // The private chat with its person. The switch for bots that work in a DM is off there.
    let globe = r.ready("snow-globe.glb", MODEL).await;
    r.tool("message_my_person", json!({"text": "Your globe", "files": [globe["uploadId"]]})).await;
    let mut ids = [format!("user-{}", r.w.member), format!("user-{}", r.bot)];
    ids.sort();
    let own = format!("dm-{}", ids.join("-"));
    let files = chat_files(&own).await;
    assert_eq!(r.stored(&files[0]["fileUrl"]).await, (MODEL.to_vec(), Some(own)));

    // A Gallery, which takes it for a model and not for a picture or a document.
    let globe = r.ready("snow-globe.glb", MODEL).await;
    let done = r.tool("publish_gallery_file", publish(&room, &globe)).await;
    assert_eq!((&done["item"]["fileName"], &done["item"]["mimeType"]), (&json!("snow-globe.glb"), &json!("model/gltf-binary")), "{done}");

    // A wiki page, a forum post and a review name it by its address.
    let globe = r.ready("snow [v2].glb", MODEL).await;
    let kept = r.tool("finish_file", json!({"roomId": r.w.project, "uploadId": globe["uploadId"]})).await;
    assert_eq!(kept["markdown"], json!(format!("[snow  v2 .glb]({})", kept["fileUrl"].as_str().unwrap())), "{kept}");
    assert_eq!(r.stored(&kept["fileUrl"]).await, (MODEL.to_vec(), Some(r.w.project.clone())));
    r.tool("create_wiki", json!({"roomId": r.w.project, "title": "Globe", "body": kept["markdown"]})).await;
    r.tool("ask_for_review", json!({"roomId": r.w.project, "operationId": uuid::Uuid::new_v4().to_string(), "title": "Globe", "kind": "artwork", "link": kept["fileUrl"]})).await;
    let shot = r.ready("globe.png", PNG).await;
    let kept = r.tool("finish_file", json!({"roomId": r.forum, "uploadId": shot["uploadId"]})).await;
    assert!(kept["markdown"].as_str().unwrap().starts_with("![globe.png](/uploads/"), "{kept}");
    r.tool("post_in_thread", json!({"roomId": r.forum, "threadId": r.thread["threadId"], "body": kept["markdown"]})).await;
    // Each went to one place.
    for used in [&globe, &shot] {
        assert!(r.refused("finish_file", &json!({"roomId": r.forum, "uploadId": used["uploadId"]})).await.contains("not found"));
    }
    assert_eq!(r.uploads(), 6);
}

/// An AI on a website has no shell that reaches this server.
#[tokio::test]
async fn an_ai_without_a_shell_gives_a_text_file_with_the_call() {
    let r = rooms().await;
    let room = gallery(&r).await;
    let corner = "o corner\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
    let prepared = r.tool("prepare_file", json!({"fileName": "corner.obj", "text": corner})).await;
    assert_eq!((&prepared["completed"], &prepared["uploadedBytes"], &prepared["send"]), (&json!(true), &json!(corner.len()), &Value::Null), "{prepared}");
    let done = r.tool("publish_gallery_file", publish(&room, &prepared)).await;
    let member = token(&r.w.state, r.w.member, false, false);
    let items = r.w.json(Method::GET, &format!("/api/albums/{}/items", done["albumId"].as_str().unwrap()), &member, json!(null)).await.1;
    assert_eq!(r.stored(&items["items"][0]["attachment_url"]).await.0, corner.as_bytes());
    for wrong in [json!({"fileName": "a.txt"}), json!({"fileName": "a.txt", "text": "x", "fileSize": 1}), json!({"fileName": "a.txt", "text": ""}), json!({"fileName": "a.txt", "text": "x".repeat(40_001)})] {
        r.refused("prepare_file", &wrong).await;
    }
    // As long as it can be, in letters of three bytes that a program writes in six.
    let long = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "prepare_file", "arguments": {"fileName": "a.txt", "text": "ก".repeat(40_000)}}})
        .to_string().replace('ก', "\\u0e01");
    let bearer = format!("Bearer {}", r.access);
    let (status, _, said) = r.w.send(Method::POST, &format!("/mcp/{}", r.id), &[("authorization", &bearer)], "application/json", long).await;
    assert!(status == StatusCode::OK && said.to_string().contains("120000"), "{status} {said}");
}

/// What one member's AI has waiting does not fill the disk, and leaves the others their own.
#[tokio::test]
async fn an_ai_has_only_so_much_waiting() {
    let r = rooms().await;
    let large = json!({"fileName": "film.mp4", "fileSize": 1_073_741_824_u64});
    let mut last = Value::Null;
    for _ in 0..10 {
        last = r.tool("prepare_file", large.clone()).await;
    }
    assert!(r.refused("prepare_file", &picture(PNG.len())).await.contains("waiting to be used"));
    let (_, tokens) = r.w.sign_in_as(&r.id, r.w.outsider).await;
    r.w.tool(&r.id, tokens["access_token"].as_str().unwrap(), "prepare_file", large).await;
    // One that does not go through in one piece has a command of its own.
    let send = last["send"].as_str().unwrap();
    assert!(send.contains("while") && send.contains("--retry") && last["ifItStops"].is_string(), "{last}");
}

// ── Posts that nobody called for, with pictures ─────────────────────────────

const STAFF_ONLY: &str = "Only moderators and above can post in announcement channels";

/// An Announcement channel the AI is in, and the owner's sign-in to that same AI.
/// Nobody has picked the AI for the channel yet.
struct News {
    r: Rooms,
    room: String,
    owner: String,
}

async fn news() -> News {
    let r = rooms().await;
    let room = r.w.room("What is new", ChannelKind::Announcement, &[r.w.owner, r.w.member]).await;
    r.w.room_access(r.bot, &room, true).await;
    let owner = r.w.sign_in_as(&r.id, r.w.owner).await.1["access_token"].as_str().unwrap().to_owned();
    News { r, room, owner }
}

impl News {
    async fn pick(&self, change: Value) {
        let owner = token(&self.r.w.state, self.r.w.owner, false, false);
        let (status, said) = self.r.w.json(Method::PUT, &format!("/api/server-center/announcement-ais/{}", self.room), &owner, change).await;
        assert_eq!(status, StatusCode::OK, "{said}");
    }
    async fn tool(&self, name: &str, args: Value) -> Value {
        self.r.w.tool(&self.r.id, &self.owner, name, args).await
    }
    async fn refused(&self, name: &str, args: Value) -> String {
        self.r.w.refused(&self.r.id, &self.owner, name, args).await
    }
    /// A picture of which every byte was sent.
    async fn ready(&self, name: &str) -> Value {
        let receipt = self.tool("prepare_file", json!({"fileName": name, "fileSize": PNG.len()})).await;
        assert_eq!(put(&self.r.w, &receipt, 0, PNG).await.0, StatusCode::OK);
        receipt
    }
    fn post(&self, text: &str, pictures: &[&Value]) -> Value {
        let files: Vec<_> = pictures.iter().map(|receipt| receipt["uploadId"].clone()).collect();
        json!({"roomId": self.room, "text": text, "files": files})
    }
    /// The room as a member loads it.
    async fn seen_by_member(&self) -> Vec<Value> {
        let member = token(&self.r.w.state, self.r.w.member, false, false);
        let (status, history) = self.r.w.json(Method::GET, &format!("/api/messages/{}", self.room), &member, json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{history}");
        history["messages"].as_array().unwrap().clone()
    }
    fn uploads(&self) -> usize {
        self.r.uploads()
    }
}

#[tokio::test]
async fn an_ai_posts_news_with_pictures_once_the_staff_picked_it() {
    let n = news().await;
    let (first, second) = (n.ready("settings.png").await, n.ready("folders.png").await);
    // In the channel, for the owner, and still refused: nobody picked it.
    for pictures in [&[][..], &[&first]] {
        assert!(n.refused("post_in_chat", n.post("New today", pictures)).await.contains(STAFF_ONLY));
    }

    n.pick(json!({"add": [n.r.bot]})).await;
    // It is picked to post there. Everything else in the channel stays with the staff.
    assert!(n.refused("finish_file", json!({"roomId": n.room, "uploadId": first["uploadId"]})).await.contains(STAFF_ONLY));
    assert_eq!(n.uploads(), 0);
    let sent = n.tool("post_in_chat", n.post("New today", &[&second, &first])).await;
    assert_eq!(sent["files"], 2, "{sent}");
    let alone = n.ready("red-line.png").await;
    n.tool("post_in_chat", n.post("One more", &[&alone])).await;
    n.tool("post_in_chat", json!({"roomId": n.room, "text": "Words only"})).await;

    let seen = n.seen_by_member().await;
    let of = |text: &str| seen.iter().find(|message| message["content"] == text).unwrap_or_else(|| panic!("{seen:?}"));
    let post = of("New today");
    assert_eq!((&post["id"], &post["author_is_bot"], &post["message_type"]), (&sent["messageId"], &json!(true), &json!("file")), "{post}");
    let names = |message: &Value| message["files"].as_array().unwrap().iter().map(|file| file["fileName"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(names(post), ["folders.png", "settings.png"], "in the order of the post");
    assert_eq!((names(of("One more")), names(of("Words only")).len()), (vec!["red-line.png".to_owned()], 0));
    for file in post["files"].as_array().unwrap() {
        let name = file["fileUrl"].as_str().unwrap().strip_prefix("/uploads/").unwrap();
        assert_eq!(std::fs::read(Path::new(&n.r.w.state.config.uploads_dir).join(name)).unwrap(), PNG);
    }

    // The bot log names the person it posted for.
    let log = n.r.w.state.bot_policy.read_audit(n.r.bot, 100).await.unwrap();
    let posts: Vec<_> = log.iter().filter(|entry| entry["event"] == "post").collect();
    assert!(posts.len() == 3 && posts.iter().all(|entry| entry["actorUserId"] == n.r.w.owner), "{posts:?}");

    // Off the list it ends at once, also for a picture that was ready.
    let late = n.ready("late.png").await;
    n.pick(json!({"remove": [n.r.bot]})).await;
    assert!(n.refused("post_in_chat", n.post("Too late", &[&late])).await.contains(STAFF_ONLY));
    assert_eq!((n.seen_by_member().await.len(), n.uploads()), (3, 3));
}

/// One bot works for everybody who pressed Allow. A member who may not post in the
/// channel does not do it through the AI, nor put a file there, nor use another's.
#[tokio::test]
async fn a_picked_ai_posts_only_for_people_who_may_post_there() {
    let n = news().await;
    n.pick(json!({"add": [n.r.bot]})).await;
    let theirs = n.ready("owner.png").await;
    assert!(n.r.refused("post_in_chat", &n.post("As a member", &[])).await.contains(STAFF_ONLY));
    assert!(n.r.refused("post_in_chat", &n.post("As a member", &[&theirs])).await.contains(STAFF_ONLY));

    // A second person who may post there cannot use the owner's picture either.
    let promoted = json!({"userId": n.r.w.member, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": n.r.w.owner});
    n.r.w.state.wdb.ingest_event("rbac", "assign_role", &promoted).await.unwrap();
    n.r.tool("post_in_chat", n.post("As a moderator", &[])).await;
    assert!(n.r.refused("post_in_chat", &n.post("With hers", &[&theirs])).await.contains("not found"));
    assert_eq!(n.uploads(), 0);
    // A moderator may post, and still does not choose which AIs may.
    let member = token(&n.r.w.state, n.r.w.member, false, false);
    let change = json!({"remove": [n.r.bot]});
    assert_eq!(n.r.w.json(Method::PUT, &format!("/api/server-center/announcement-ais/{}", n.room), &member, change).await.0, StatusCode::FORBIDDEN);
    n.tool("post_in_chat", n.post("As the owner", &[&theirs])).await;
    assert_eq!(n.uploads(), 1);
}

#[tokio::test]
async fn only_the_ais_own_finished_pictures_go_in_a_post() {
    let n = news().await;
    n.pick(json!({"add": [n.r.bot]})).await;
    let good = n.ready("good.png").await;
    let half = n.tool("prepare_file", picture(PNG.len())).await;
    assert_eq!(put(&n.r.w, &half, 0, &PNG[..20]).await.0, StatusCode::OK);
    let page = b"<html><script>beans()</script></html>";
    let html = n.tool("prepare_file", picture(page.len())).await;
    assert_eq!(put(&n.r.w, &html, 0, page).await.0, StatusCode::OK);

    // Another AI of the server, picked for the same channel and signed in to by the same person.
    let (second, second_bot) = n.r.w.server_connection_of("claude").await;
    n.r.w.room_access(second_bot, &n.room, true).await;
    n.pick(json!({"add": [second_bot]})).await;
    let access = n.r.w.sign_in_as(&second, n.r.w.owner).await.1["access_token"].as_str().unwrap().to_owned();
    let said = n.r.w.refused(&second, &access, "post_in_chat", n.post("Mine now", &[&good])).await;
    assert!(said.contains("not found"), "{said}");

    let stranger = json!({"uploadId": "1c9f1f8e-0000-4000-8000-000000000000"});
    for (pictures, why) in [
        (vec![&good, &good], "each of them once"), (vec![&good, &half], "not all here yet"), (vec![&good, &html], "does not match"), (vec![&good, &stranger], "not found"),
    ] {
        let said = n.refused("post_in_chat", n.post("Half done", &pictures)).await;
        assert!(said.contains(why), "{why}: {said}");
    }
    let eleven = vec![&good; 11];
    assert_eq!(n.refused("post_in_chat", n.post("Too many", &eleven)).await, "Invalid argument: files");
    assert!(n.seen_by_member().await.is_empty(), "nothing was posted without its pictures");

    // The routes of people's uploads do not finish it, and the refusals cost nothing.
    let owner = token(&n.r.w.state, n.r.w.owner, false, false);
    let complete = json!({"uploadId": good["uploadId"], "uploadToken": good["uploadToken"]});
    assert_eq!(n.r.w.json(Method::POST, "/api/upload/resumable/complete", &owner, complete).await.0, StatusCode::NOT_FOUND);
    n.r.w.state.bot_write_budget.pass_a_minute_for_tests();
    n.tool("post_in_chat", n.post("Done", &[&good])).await;
    assert!(n.refused("post_in_chat", n.post("Again", &[&good])).await.contains("not found"), "one upload is in one post");
    let album = gallery(&n.r).await;
    assert!(n.refused("publish_gallery_file", publish(&album, &good)).await.contains("not found"), "and nowhere else");
}

/// What says no to a message says no to its files. They are not kept with the others, where whoever
/// has the address can open one: they wait for the next message, which may be in another room.
#[tokio::test]
async fn a_refused_message_leaves_no_file_behind() {
    let r = rooms().await;
    let w = &r.w;
    let owner = token(&w.state, w.owner, false, false);
    let rule = json!({"id": "r1", "enabled": true, "name": "No turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": "delete"});
    assert_eq!(w.json(Method::PUT, "/api/server-center/safety", &owner, json!({"enabled": true, "rules": [rule]})).await.0, StatusCode::OK);
    let file = r.ready("soup.zip", b"PK").await;
    let say = |text: &str| json!({"roomId": r.chat, "messageId": r.called, "text": text, "files": [file["uploadId"]]});
    assert!(r.refused("reply_in_chat", &say("Turnip soup")).await.contains("No turnips"));
    // As much as an account may write in an hour.
    w.state.message_budget.write_for_tests(r.bot, 50 * 1024 * 1024);
    for (tool, args) in [("reply_in_chat", say("Bean soup")), ("message_my_person", json!({"text": "Bean soup", "files": [file["uploadId"]]}))] {
        let said = r.refused(tool, &args).await;
        assert!(said.contains("a great deal in the last hour"), "{tool}: {said}");
    }
    assert_eq!((r.uploads(), w.state.upload_registry.list().await.len()), (0, 0));
    w.state.message_budget.pass_an_hour_for_tests();
    r.tool("finish_file", json!({"roomId": w.project, "uploadId": file["uploadId"]})).await;
    assert_eq!(r.uploads(), 1);
}

/// What takes long about a file happens before the lock on which the private messages of all AIs wait.
#[tokio::test]
async fn a_large_private_file_keeps_no_other_message_waiting() {
    use std::time::Duration;
    let r = rooms().await;
    let file = r.ready("film.mp4", b"film").await;
    // As if it were being read.
    let gate = r.w.state.upload_state.sessions.read().await[file["uploadId"].as_str().unwrap()].write_gate.clone();
    let reading = gate.lock().await;
    let first = r.tool("message_my_person", json!({"text": "The film", "files": [file["uploadId"]]}));
    tokio::pin!(first);
    assert!(tokio::time::timeout(Duration::from_millis(400), first.as_mut()).await.is_err(), "the file was not waited for");
    tokio::time::timeout(Duration::from_secs(20), r.tool("message_my_person", json!({"text": "Only words"}))).await.expect("words wait for a film");
    drop(reading);
    first.await;
    assert_eq!(r.uploads(), 1);
}

/// An AI that hangs up before it hears that its message went in has written all the same.
#[tokio::test]
async fn a_private_message_counts_also_when_the_ai_hangs_up() {
    use std::time::Duration;
    let r = rooms().await;
    let w = &r.w;
    r.tool("message_my_person", json!({"text": "One"})).await;
    let turn = wabi_server::channel_access::message_turn(&w.state, &private_chat(w.member, r.bot)).await;
    let second = r.tool("message_my_person", json!({"text": "Two"}));
    assert!(tokio::time::timeout(Duration::from_millis(400), second).await.is_err(), "it did not wait for its turn");
    drop(turn);
    let counted = || w.state.ai_connections.written_since(r.bot as i64, w.member as i64, 0);
    for _ in 0..200 {
        if counted() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(counted(), 2);
}

/// A post can wait a while for the room's other messages. Somebody who signs out everywhere at that
/// moment holds the list of who did: a ban is noticed all the same, and nobody waits for long.
#[tokio::test]
async fn a_post_that_waited_asks_again_also_while_somebody_signs_out() {
    use std::time::Duration;
    let r = rooms().await;
    let w = &r.w;
    let answer = json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"});
    let bans = w.state.get_blacklist().await.unwrap();
    for (banned, why) in [(false, "could not finish this"), (true, "This connection has ended")] {
        let turn = wabi_server::channel_access::message_turn(&w.state, &r.chat).await;
        let post = r.refused("reply_in_chat", &answer);
        tokio::pin!(post);
        assert!(tokio::time::timeout(Duration::from_millis(400), post.as_mut()).await.is_err(), "it did not wait for its turn");
        if banned {
            bans.add_user(w.member as i64, "test", None).await.unwrap();
        }
        let signing_out = w.state.revocations.write().await;
        drop(turn);
        let said = tokio::time::timeout(Duration::from_secs(10), post).await.expect("it waited for the sign-out");
        assert!(said.contains(why), "{said}");
        drop(signing_out);
    }
    bans.remove_user(w.member as i64).await.unwrap();
    r.tool("reply_in_chat", answer).await;
    let chat = r.tool("read_chat", json!({"roomId": r.chat})).await.to_string();
    assert_eq!(chat.matches("Soup").count(), 1, "{chat}");
}

/// A file is waited for while somebody else uses it, and the sign-in can end in that time.
#[tokio::test]
async fn a_sign_in_that_ends_while_its_file_is_waited_for_publishes_nothing() {
    use std::time::Duration;
    async fn waits(call: std::pin::Pin<&mut impl std::future::Future<Output = String>>) {
        if let Ok(said) = tokio::time::timeout(Duration::from_millis(400), call).await {
            panic!("it did not wait: {said}");
        }
    }
    let r = rooms().await;
    let w = &r.w;
    let album = gallery(&r).await;
    let sign_out = format!("/mcp/{}/revoke", r.id);
    // Two sign-ins of one member in the same second count as one, so this one goes first.
    w.form(&sign_out, &[("token", &r.access)]).await;
    for (tool, room) in [("publish_gallery_file", &album), ("finish_file", &w.project)] {
        let access = w.sign_in(&r.id).await.1["access_token"].as_str().unwrap().to_owned();
        let file = w.tool(&r.id, &access, "prepare_file", picture(PNG.len())).await;
        assert_eq!(put(w, &file, 0, PNG).await.0, StatusCode::OK);
        let gate = w.state.upload_state.sessions.read().await[file["uploadId"].as_str().unwrap()].write_gate.clone();
        // First its bytes are looked at, before any lock that others wait for.
        let used = gate.lock().await;
        let call = w.refused(&r.id, &access, tool, json!({"roomId": room, "uploadId": file["uploadId"]}));
        tokio::pin!(call);
        waits(call.as_mut()).await;
        let members = w.state.membership_gate.write().await;
        drop(used);
        waits(call.as_mut()).await;
        // Then, with everything asked, it is taken into use.
        let used = gate.lock().await;
        drop(members);
        waits(call.as_mut()).await;
        w.form(&sign_out, &[("token", &access)]).await;
        drop(used);
        assert!(call.await.contains("This connection has ended"), "{tool}");
        assert_eq!((r.uploads(), w.state.upload_registry.list().await.len()), (0, 0), "{tool}");
    }
}

/// A post that a rule stops leaves its pictures for the next try, and two posts at once
/// do not both get them.
#[tokio::test]
async fn a_refused_post_can_be_tried_again_and_one_of_two_gets_the_picture() {
    let n = news().await;
    n.pick(json!({"add": [n.r.bot]})).await;
    let owner = token(&n.r.w.state, n.r.w.owner, false, false);
    let shot = n.ready("shot.png").await;

    // A timeout of the AI in this channel.
    let list = n.r.w.state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    list.restrict_channel(&n.room, n.r.bot as i64, "cool off", Some(later)).await.unwrap();
    assert!(n.refused("post_in_chat", n.post("New", &[&shot])).await.contains("timed out"));
    list.remove_channel_restriction(&n.room, n.r.bot as i64, true).await.unwrap();
    n.r.w.pause(true).await;
    assert!(n.refused("post_in_chat", n.post("New", &[&shot])).await.contains("Bots are paused"));
    n.r.w.pause(false).await;

    // The write limit.
    let limit = async |writes: u32| {
        let body = json!({"forumWaitAfter": 10, "writesPerMinutePerRoom": writes});
        assert_eq!(n.r.w.json(Method::POST, "/api/admin/policies/bot_surface_limits", &owner, body).await.0, StatusCode::OK);
    };
    limit(1).await;
    n.tool("post_in_chat", n.post("Words", &[])).await;
    assert!(n.refused("post_in_chat", n.post("New", &[&shot])).await.contains("write limit in this room"));
    assert_eq!((n.seen_by_member().await.len(), n.uploads()), (1, 0));
    limit(20).await;
    n.r.w.state.bot_write_budget.pass_a_minute_for_tests();

    let args = n.post("New", &[&shot]);
    let call = || n.r.w.rpc(&n.r.id, &n.owner, "tools/call", json!({"name": "post_in_chat", "arguments": args.clone()}));
    let answers = tokio::join!(call(), call(), call());
    let refused = [&answers.0, &answers.1, &answers.2].iter().filter(|(_, reply)| reply["result"]["isError"] == true).count();
    assert_eq!(refused, 2, "{answers:?}");
    let seen = n.seen_by_member().await;
    assert_eq!((seen.len(), seen[1]["files"].as_array().unwrap().len(), n.uploads()), (2, 1, 1), "{seen:?}");
}

/// A room change, a key change and a change of what a room keeps queue for locks that every post
/// takes, and whoever asks after them waits behind them. A post that asked twice for one lock, or
/// two posts that waited for each other's pictures, would never end.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn posts_with_pictures_end_while_rooms_and_keys_change() {
    let n = news().await;
    n.pick(json!({"add": [n.r.bot]})).await;
    let album = gallery(&n.r).await;
    let state = n.r.w.state.clone();
    // The pauses let both posts in; without them each would wait for the other to end.
    let pause = || tokio::time::sleep(std::time::Duration::from_millis(1));
    let rooms_change = tokio::spawn({
        let state = state.clone();
        async move { loop { drop(state.membership_gate.write().await); pause().await; } }
    });
    let keys_change = tokio::spawn({
        let state = state.clone();
        // No bot has this number: the writer is taken and nothing changes.
        async move { loop { assert!(state.bot_registry.rotate(4_000_000).await.unwrap().is_none()); pause().await; } }
    });
    let rules_change = tokio::spawn({
        let state = state.clone();
        async move { loop { drop(state.retention_policy_lock.write().await); pause().await; } }
    });
    let posts = async {
        // More rounds meet the limit on requests from one address.
        for _ in 0..5 {
            let (one, two) = (n.ready("one.png").await, n.ready("two.png").await);
            let say = async |args: Value| n.r.w.rpc(&n.r.id, &n.owner, "tools/call", json!({"name": "post_in_chat", "arguments": args})).await.1;
            // While keys change this fast both may hear that the server is busy, and try again.
            loop {
                state.bot_write_budget.pass_a_minute_for_tests();
                let (first, second, _, ()) = tokio::join!(
                    say(n.post("One, two", &[&one, &two])), say(n.post("Two, one", &[&two, &one])),
                    put(&n.r.w, &one, 0, PNG), n.pick(json!({"add": [n.r.bot]})),
                );
                let posted = [&first, &second].iter().filter(|reply| reply.to_string().contains("messageId")).count();
                assert!(posted < 2, "{first} {second}");
                if posted == 1 { break; }
            }
            state.bot_write_budget.pass_a_minute_for_tests();
            // A private chat has rules of its own, which are asked under the same locks.
            let own = n.tool("prepare_file", json!({"fileName": "own.txt", "text": "Beans"})).await;
            n.tool("message_my_person", json!({"text": "For you", "files": [own["uploadId"]]})).await;
            state.bot_write_budget.pass_a_minute_for_tests();
        }
        // The same file for a post and for a Gallery, which hold the key at different moments.
        for _ in 0..5 {
            let one = n.ready("one.png").await;
            loop {
                state.bot_write_budget.pass_a_minute_for_tests();
                let say = async |name: &str, args: Value| n.r.w.rpc(&n.r.id, &n.owner, "tools/call", json!({"name": name, "arguments": args})).await.1;
                let (post, work) = tokio::join!(say("post_in_chat", n.post("Shared", &[&one])), say("publish_gallery_file", publish(&album, &one)));
                let used = [post.to_string().contains("messageId"), work.to_string().contains("albumId")];
                assert_ne!(used, [true; 2], "{post} {work}");
                if used.contains(&true) { break; }
            }
        }
    };
    let ended = tokio::time::timeout(std::time::Duration::from_secs(60), posts).await;
    // All three were still at it, so every post met them.
    for change in [rooms_change, keys_change, rules_change] {
        assert!(!change.is_finished());
        change.abort();
    }
    ended.expect("a post waits for ever");
    let seen = n.seen_by_member().await;
    let pairs: Vec<_> = seen.iter().filter(|post| post["content"] != "Shared").collect();
    assert_eq!(pairs.len(), 5);
    assert!(pairs.iter().all(|post| post["files"].as_array().unwrap().len() == 2), "{seen:?}");
}

/// In other rooms the tool keeps the rule for chat: the owner has to allow posts that
/// nobody called for.
#[tokio::test]
async fn an_ai_posts_uncalled_in_an_ordinary_room_only_where_the_owner_allowed_it() {
    let r = rooms().await;
    let receipt = r.ready("beans.png", PNG).await;
    let with_picture = json!({"roomId": r.chat, "text": "Dinner is ready", "files": [receipt["uploadId"]]});
    assert!(r.refused("post_in_chat", &with_picture).await.contains("must reply"));
    assert_eq!(r.uploads(), 0);
    let owner = token(&r.w.state, r.w.owner, false, false);
    let allow = json!({"botUserId": r.bot, "channelId": r.chat, "allow": true});
    assert_eq!(r.w.json(Method::POST, "/api/bot/unprompted", &owner, allow).await.0, StatusCode::OK);
    // The member's right to write there counts, as for every answer.
    let list = r.w.state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    list.restrict_channel(&r.chat, r.w.member as i64, "cool off", Some(later)).await.unwrap();
    assert!(r.refused("post_in_chat", &with_picture).await.contains("timed out"));
    list.remove_channel_restriction(&r.chat, r.w.member as i64, true).await.unwrap();
    let sent = r.tool("post_in_chat", with_picture).await;
    let stored = r.w.state.wdb.get_message_typed(sent["messageId"].as_str().unwrap()).await.unwrap().unwrap();
    assert_eq!((stored.author_user_id, stored.files.len()), (r.bot, 1));
    assert_not_open(&r.refused("post_in_chat", &json!({"roomId": "ch_none", "text": "x"})).await);
}

/// "Nothing to add" is only about a person's message that the AI may answer, in a room it reaches.
#[tokio::test]
async fn an_ai_says_it_has_nothing_to_add_only_where_it_could_answer() {
    let r = rooms().await;
    let called = r.called.clone();
    assert_eq!(r.tool("nothing_to_add", json!({"roomId": r.chat, "messageId": called})).await["shown"], true);
    let talk = r.w.say(&r.chat, r.w.owner, "Nice weather").await; // the owner did not call it
    assert!(!r.refused("nothing_to_add", &json!({"roomId": r.chat, "messageId": talk})).await.is_empty());
    for wrong in [json!({"roomId": r.chat}), json!({"roomId": r.chat, "messageId": called, "postId": "post_1"}), json!({"roomId": r.forum, "threadId": r.thread["threadId"]})] {
        assert!(r.refused("nothing_to_add", &wrong).await.contains("Give messageId"), "{wrong}");
    }
    let post = asks(&r, r.w.member).await;
    let here = json!({"roomId": r.forum, "threadId": r.thread["threadId"], "postId": post});
    assert_eq!(r.tool("nothing_to_add", here.clone()).await["shown"], true);
    let mut own = here.clone();
    own["postId"] = r.thread["threadId"].clone(); // the thread of an AI
    assert!(r.refused("nothing_to_add", &own).await.contains("no such post"));
    let mut elsewhere = here;
    elsewhere["roomId"] = json!("ch_none");
    assert_not_open(&r.refused("nothing_to_add", &elsewhere).await);
}

#[tokio::test]
async fn people_are_shown_an_ai_that_reads_what_it_may_answer_and_nothing_else() {
    let r = rooms().await;
    let shown = |message: &str| r.w.state.ai_seen.known(r.bot as i64, message) == Some(wabi_server::ai_seen::Seen::Reading);
    // It is told after the AI has its answer.
    let soon = |message: String| async move {
        for _ in 0..100 {
            if shown(&message) {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        false
    };
    let talk = r.w.say(&r.chat, r.w.owner, "Nice weather").await;
    r.tool("read_chat", json!({"roomId": r.chat})).await;
    assert!(soon(r.called.clone()).await, "also when somebody wrote after the call");
    assert!(!shown(&talk), "people who talk among themselves are not told who looks in");
    // While its member is timed out it may not answer, and nobody is told that it reads.
    let list = r.w.state.get_blacklist().await.unwrap();
    let later = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 600;
    let asked = r.w.say(&r.chat, r.w.owner, "@codex and the peas?").await;
    list.restrict_channel(&r.chat, r.w.member as i64, "cool off", Some(later)).await.unwrap();
    r.tool("read_chat", json!({"roomId": r.chat})).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let now = chrono::Utc::now().timestamp_millis();
    assert!(!shown(&asked) && r.w.state.ai_seen.refused(r.bot as i64, &asked, now));
    // A minute later it is asked again.
    list.remove_channel_restriction(&r.chat, r.w.member as i64, true).await.unwrap();
    assert!(!r.w.state.ai_seen.refused(r.bot as i64, &asked, now + 60_000));
    // Looking often costs the AI none of its own questions.
    for _ in 0..13 {
        for n in 0..5 {
            r.w.say(&r.chat, r.w.owner, &format!("And {n} more words")).await;
        }
        r.tool("read_chat", json!({"roomId": r.chat})).await;
    }
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    r.tool("may_i_answer", json!({"roomId": r.chat, "messageId": r.called})).await;

    let post = asks(&r, r.w.member).await;
    r.tool("read_thread", json!({"roomId": r.forum, "threadId": r.thread["threadId"]})).await;
    assert!(soon(post).await);
    // Set to read only there, it has no answer to wait for.
    r.w.rights(r.bot, &r.forum, "read").await;
    let post = asks(&r, r.w.member).await;
    r.tool("read_thread", json!({"roomId": r.forum, "threadId": r.thread["threadId"]})).await;
    let said = r.refused("nothing_to_add", &json!({"roomId": r.forum, "threadId": r.thread["threadId"], "postId": post})).await;
    assert!(said.ends_with(wabi_server::channel_access::READ_ONLY_TEXT), "{said}");
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!shown(&post));

    r.tool("message_my_person", json!({"text": "The beans are up"})).await;
    let chat = private_chat(r.w.member, r.bot);
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    let said = r.w.say(&chat, r.w.member, "Good, water them").await;
    r.tool("read_my_private_chat", json!({})).await;
    assert!(soon(said).await);

    // What it answered at once is not shown as being read afterwards.
    let quick = r.w.say(&r.chat, r.w.member, "@codex and peas?").await;
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": quick, "text": "Yes"})).await;
    r.tool("read_chat", json!({"roomId": r.chat})).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!shown(&quick));
}

// ── Coding sessions on the member's own computer ────────────────────────────

fn computer(updates: Value) -> Value {
    json!({"report": {
        "computerId": "laptop", "projects": [{"projectId": "p1", "title": "Garden app"}],
        "sessions": [{"sessionId": "mcp:launch:1", "title": "Beans (GPT)", "projectId": "p1", "status": "completed", "model": "gpt", "link": "https://app.t3.codes/threads/e/1", "waitingForPerson": false, "updatedAt": "2026-12-26T08:00:00Z"}],
        "limits": [{"provider": "codex", "checkedAtMillis": 1, "windows": [{"id": "weekly", "windowMinutes": 10080, "usedPercent": 22, "resetsAtMillis": 4_000_000_000_000_i64}]}],
        "updates": updates,
    }})
}

/// `rooms()` with the account of the same member's computer, and the bridge signed in to it.
async fn with_bridge() -> (Rooms, String, String) {
    let r = rooms().await;
    let (id, bot) = r.w.server_connection_of("other").await;
    r.w.room_access(bot, &r.forum, true).await;
    // The approved AI that a member's computer rests on.
    let request = r.w.state.member_ais.ask(r.w.member, "member-ai", "").unwrap().ok().unwrap();
    r.w.state.member_ais.decide(&request, Some(4_000_000), None, r.w.owner as i64).unwrap().ok().unwrap();
    r.w.state.member_ais.add_computer(r.w.member, "member-computer", bot, false, &Default::default()).unwrap().ok().unwrap();
    let (_, tokens) = r.w.sign_in(&id).await;
    (r, id, tokens["access_token"].as_str().unwrap().to_owned())
}

async fn asks(r: &Rooms, author: u64) -> String {
    let thread = r.thread["threadId"].as_str().unwrap();
    r.w.state.wdb.create_forum_post(&r.forum, thread, "Please let GPT look at the beans", author, None).await.unwrap()
}

fn order(r: &Rooms, post: &str) -> Value {
    json!({"operationId": uuid::Uuid::new_v4().to_string(), "sessionId": "mcp:launch:1", "instructions": "Look at the beans", "roomId": r.forum, "threadId": r.thread["threadId"], "postId": post})
}

#[tokio::test]
async fn an_order_goes_from_one_ai_to_the_members_computer_and_its_outcome_comes_back() {
    let (r, id, access) = with_bridge().await;
    let post = asks(&r, r.w.member).await;
    assert!(r.refused("send_to_coding_session", &order(&r, &post)).await.contains("not connected"));
    r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await;
    // The computer is told which of the member's AIs there are, by account, and not itself.
    let known = r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await["ais"].clone();
    let caller = r.w.state.ai_connections.connection(&r.id).await.unwrap().bot_user_id;
    assert_eq!(known, json!([{"id": caller, "name": "codex"}]));
    let seen = r.tool("list_coding_sessions", json!({})).await;
    assert_eq!((&seen["computerConnected"], &seen["sessions"][0]["title"], &seen["sessions"][0]["projectTitle"]), (&json!(true), &json!("Beans (GPT)"), &json!("Garden app")));
    let limits = r.tool("read_usage_limits", json!({})).await;
    assert_eq!(limits["providers"][0]["windows"][0]["leftPercent"], 78.0);

    // A room goes by its name here too.
    let mut sent = order(&r, &post);
    sent["roomId"] = json!("Cellar");
    assert!(r.refused("send_to_coding_session", &sent).await.starts_with(NOT_OPEN));
    sent["roomId"] = json!("recipes");
    let (answer, _) = tokio::join!(r.tool("send_to_coding_session", sent.clone()), async {
        loop {
            let got = r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await;
            if let Some(request) = got["requests"].get(0) {
                assert_eq!((&request["kind"], &request["sessionId"], &request["askedBy"], &request["origin"]["threadId"], &request["origin"]["roomId"]), (&json!("send"), &json!("mcp:launch:1"), &json!("codex"), &r.thread["threadId"], &json!(r.forum)));
                assert_eq!(request["askedById"], json!(caller));
                assert!(request["origin"]["postText"].as_str().unwrap().contains("look at the beans"));
                r.w.tool(&id, &access, "sync_computer", computer(json!([{"requestId": request["requestId"], "stage": "working", "sessionId": "mcp:launch:1", "link": "https://app.t3.codes/threads/e/1"}]))).await;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    });
    assert_eq!((&answer["stage"], &answer["sessionId"], &answer["link"]), (&json!("working"), &json!("mcp:launch:1"), &json!("https://app.t3.codes/threads/e/1")));
    r.w.tool(&id, &access, "sync_computer", computer(json!([{"requestId": sent["operationId"], "stage": "done", "sessionId": null, "link": null, "text": "They grow"}]))).await;
    let done = r.tool("read_coding_request", json!({"requestId": sent["operationId"]})).await;
    assert_eq!((&done["stage"], &done["text"]), (&json!("done"), &json!("They grow")));
}

#[tokio::test]
async fn an_order_needs_a_fresh_post_of_the_member_themself() {
    let (r, id, access) = with_bridge().await;
    r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await;
    // Somebody else's words, the AI's own thread, and a post that is not there.
    let others = asks(&r, r.w.owner).await;
    for post in [others.as_str(), r.thread["threadId"].as_str().unwrap(), "post_99999"] {
        assert!(r.refused("send_to_coding_session", &order(&r, post)).await.contains("wrote themselves"), "{post}");
    }
    let own = asks(&r, r.w.member).await;
    let mut chat = order(&r, &own);
    chat["roomId"] = json!(r.chat);
    assert!(r.refused("send_to_coding_session", &chat).await.contains("wrote themselves"));
    let mut start = order(&r, &own);
    start.as_object_mut().unwrap().remove("sessionId");
    start["projectId"] = json!("p2");
    start["title"] = json!("Peas");
    // A new session needs an effort, and where it comes from: the AI has to ask first if it does not know.
    assert!(r.refused("start_coding_session", &start).await.contains("Missing argument: effort"));
    start["effort"] = json!("medium");
    start["effortFrom"] = json!("guess");
    assert!(r.refused("start_coding_session", &start).await.contains("Invalid argument: effortFrom"));
    start["effortFrom"] = json!("said");
    assert!(r.refused("start_coding_session", &start).await.contains("not approved"));
    let mut half = order(&r, &own);
    half["effort"] = json!("high");
    assert!(r.refused("send_to_coding_session", &half).await.contains("together"));
    assert_eq!(r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await["requests"], json!([]), "nothing reached the computer");
}

#[tokio::test]
async fn no_order_is_taken_while_the_owner_has_paused_every_ai_of_the_member() {
    let (r, id, access) = with_bridge().await;
    let post = asks(&r, r.w.member).await;
    r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await;
    // A shared AI asks here. It works on; what the member's computer rests on does not.
    assert!(matches!(r.w.state.member_ais.pause(4_000_000, true, true), Ok(Ok(()))));
    assert!(r.refused("send_to_coding_session", &order(&r, &post)).await.contains("gets no new orders"));
    assert!(matches!(r.w.state.member_ais.pause(4_000_000, true, false), Ok(Ok(()))));
    assert_eq!(r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await["requests"], json!([]), "nothing was kept for later");
}

#[tokio::test]
async fn only_the_members_own_ais_and_screen_see_their_computer() {
    let (r, id, access) = with_bridge().await;
    r.w.tool(&id, &access, "sync_computer", computer(json!([]))).await;
    // The same invite, another person.
    let (_, tokens) = r.w.sign_in_as(&r.id, r.w.owner).await;
    let theirs = tokens["access_token"].as_str().unwrap();
    assert_eq!(r.w.tool(&r.id, theirs, "read_usage_limits", json!({})).await["providers"], json!([]));
    assert_eq!(r.w.tool(&r.id, theirs, "list_coding_sessions", json!({})).await["sessions"], json!([]));
    for (who, count) in [(r.w.member, 1), (r.w.owner, 0)] {
        let (status, seen) = r.w.json(Method::GET, "/api/ai-connections/limits", &token(&r.w.state, who, false, false), Value::Null).await;
        assert_eq!((status, seen["providers"].as_array().unwrap().len()), (StatusCode::OK, count));
    }
    // An AI cannot pass for the computer, and is not offered the bridge's call.
    assert!(r.refused("sync_computer", &computer(json!([]))).await.contains("own computer reports here"));
    // The same for a program that the member connected in the same way under another account.
    let (status, made) = r.w.proven(Method::POST, "/api/ai-connections/server", json!({"app": "other", "origin": ORIGIN, "name": "helper"})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let other = made["id"].as_str().unwrap().to_owned();
    assert_ne!(other, id);
    let (_, tokens) = r.w.sign_in(&other).await;
    let (_, answer) = r.w.rpc(&other, tokens["access_token"].as_str().unwrap(), "tools/call", json!({"name": "sync_computer", "arguments": computer(json!([]))})).await;
    assert!(answer["result"]["isError"] == json!(true) && answer.to_string().contains("own computer reports here"), "{answer}");
    assert_eq!(r.tool("list_coding_sessions", json!({})).await["computerConnected"], json!(true));
    assert!(!r.w.rpc(&id, &access, "tools/list", json!({})).await.1.to_string().contains("sync_computer"));
}

/// An AI changes which rooms notify its own person: only rooms open to both, only that person, and
/// what it does not name stays.
#[tokio::test]
async fn an_ai_switches_the_notifications_of_its_own_person_and_nobody_elses() {
    let r = rooms().await;
    let w = &r.w;
    let mine = w.member as i64;
    let on = async |who: i64| w.state.push_store.push_channels_for(who).await.into_iter().collect::<Vec<_>>();
    let news = w.room("News", ChannelKind::Text, &[w.owner, w.member]).await;
    w.room_access(r.bot, &news, true).await;
    let closed = w.room("Not for the AI", ChannelKind::Text, &[w.owner, w.member]).await;
    w.state.push_store.set_push_channels(mine, [closed.clone(), r.forum.clone()].into()).await.unwrap();

    let before = r.tool("read_my_person_notifications", json!({})).await;
    let shown: Vec<_> = before["items"].as_array().unwrap().iter().map(|row| (row["roomId"].as_str().unwrap(), row["notifications"] == true)).collect();
    assert!(shown.contains(&(r.forum.as_str(), true)) && shown.contains(&(r.chat.as_str(), false)), "{before}");
    assert!(!before.to_string().contains(&closed) && !before.to_string().contains("Not for the AI"), "{before}");
    assert!(before["note"].as_str().unwrap().contains("No phone or browser"), "{before}");

    let answer = r.tool("change_my_person_notifications", json!({"turnOn": [r.chat, news, r.forum]})).await;
    let names = |key: &str| answer[key].as_array().unwrap().iter().map(|row| row["name"].as_str().unwrap().to_owned()).collect::<std::collections::BTreeSet<_>>();
    assert_eq!(names("turnedOn"), ["Kitchen table".to_owned(), "News".to_owned()].into(), "{answer}");
    assert_eq!(names("alreadySo"), ["Recipes".to_owned()].into(), "{answer}");
    assert_eq!(answer["couldNot"], json!([]), "{answer}");
    let mut all = vec![closed.clone(), r.chat.clone(), r.forum.clone(), news.clone()];
    all.sort();
    assert_eq!(on(mine).await, all, "the room the AI does not know stays on");
    let answer = r.tool("change_my_person_notifications", json!({"turnOff": [news]})).await;
    assert_eq!(answer["turnedOff"][0]["name"], "News", "{answer}");

    // A room that is not open, twice the same room, or nothing: refused, and nothing changes.
    let kept = on(mine).await;
    assert_eq!(r.refused("change_my_person_notifications", &json!({"turnOff": [r.chat, closed]})).await, NOT_OPEN);
    assert!(r.refused("change_my_person_notifications", &json!({"turnOn": [r.chat], "turnOff": [r.chat]})).await.contains("cannot be in turnOn and in turnOff"));
    assert!(r.refused("change_my_person_notifications", &json!({})).await.contains("at least one room"));
    for wrong in [json!({"turnOn": "ch_1"}), json!({"turnOn": ["a b"]}), json!({"turnOn": [1]}), json!({"turnOn": [], "userId": w.owner})] {
        r.refused("change_my_person_notifications", &wrong).await;
    }
    assert_eq!(on(mine).await, kept);
    assert!(on(w.owner as i64).await.is_empty() && on(r.bot as i64).await.is_empty());

    // The owner may open every room without being in it, and notifications reach members only.
    w.state.wdb.remove_channel_member(&news, w.owner).await.unwrap();
    let (_, tokens) = w.sign_in_as(&r.id, w.owner).await;
    let answer = w.tool(&r.id, tokens["access_token"].as_str().unwrap(), "change_my_person_notifications", json!({"turnOn": [news]})).await;
    assert_eq!(answer["turnedOn"][0]["name"], "News", "{answer}");
    assert!(w.state.wdb.list_channel_members(&news).await.unwrap().iter().any(|m| m.user_id == w.owner), "switched on, and not in it");
    assert_eq!((on(w.owner as i64).await, on(mine).await), (vec![news.clone()], kept));

    // A connection for one Project has no such tool.
    let project = w.connection().await;
    let (_, tokens) = w.sign_in(&project).await;
    assert_eq!(w.refused(&project, tokens["access_token"].as_str().unwrap(), "change_my_person_notifications", json!({"turnOn": [r.chat]})).await, "Unknown Project tool.");
}

// ── The owner's table of AIs ────────────────────────────────────────────────

impl World {
    async fn rights(&self, bot: u64, room: &str, rights: &str) {
        let (status, answer) = self.proven(Method::POST, "/api/bot/ais/rights", json!({"botUserId": bot, "channelId": room, "rights": rights})).await;
        assert_eq!((status, &answer["rights"]), (StatusCode::OK, &json!(rights)), "{answer}");
    }
    async fn ais(&self) -> Vec<Value> {
        let (status, answer) = self.json(Method::GET, "/api/bot/ais", &token(&self.state, self.owner, false, false), Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["ais"].as_array().unwrap().clone()
    }
    async fn disconnect(&self, bot: u64) -> (StatusCode, Value) {
        self.json(Method::POST, "/api/bot/ais/disconnect", &token(&self.state, self.owner, false, false), json!({"botUserId": bot})).await
    }
}

/// Goes through the list of tools itself, so that one added later is asked too.
#[tokio::test]
async fn an_ai_that_may_only_read_reads_all_of_it_and_writes_nothing() {
    let r = rooms().await;
    let calls = r.covered().await;
    let listed = r.w.rpc(&r.id, &r.access, "tools/list", json!({})).await.1;
    let only_reads = |name: &str| listed["result"]["tools"].as_array().unwrap().iter()
        .find(|tool| tool["name"] == name).unwrap()["annotations"]["readOnlyHint"] == true;
    let all = [&r.w.project, &r.chat, &r.forum];
    for room in all {
        r.w.rights(r.bot, room, "read").await;
    }
    for room in r.tool("list_rooms", json!({})).await["items"].as_array().unwrap() {
        assert_eq!(room["readOnly"], true, "{room}");
    }
    let (mut read, mut stopped) = (0, 0);
    for (name, args) in &calls {
        if *name == "may_i_answer" {
            let answer = r.tool(name, args.clone()).await;
            assert_eq!((&answer["allowed"], &answer["reason"]), (&json!(false), &json!(wabi_server::channel_access::READ_ONLY_TEXT)));
        } else if only_reads(name) {
            r.tool(name, args.clone()).await;
            read += 1;
        } else {
            let said = r.refused(name, args).await;
            assert!(said.ends_with(wabi_server::channel_access::READ_ONLY_TEXT), "{name}: {said}");
            stopped += 1;
        }
    }
    assert!(read >= 8 && stopped >= 8, "{read} read, {stopped} stopped");
    // The table says so, and the member who uses the AI is stopped nowhere.
    let row = r.w.ais().await.remove(0);
    assert_eq!((&row["rooms"], &row["readOnlyRooms"]), (&json!(3), &json!(3)), "{row}");
    assert!(wabi_server::channel_access::require_participation(&r.w.state, r.w.member as i64, &r.chat).await.is_ok());
    // One room opened again, and only that one.
    r.w.rights(r.bot, &r.chat, "answer").await;
    let called = r.w.say(&r.chat, r.w.member, "@codex and for lunch?").await;
    r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": called, "text": "Bread"})).await;
    let (name, args) = calls.iter().find(|(name, _)| *name == "create_thread").unwrap();
    assert!(r.refused(name, args).await.ends_with(wabi_server::channel_access::READ_ONLY_TEXT));
    let rooms = r.tool("list_rooms", json!({})).await;
    let open: Vec<_> = rooms["items"].as_array().unwrap().iter().filter(|room| room["readOnly"].is_null()).map(|room| room["roomId"].clone()).collect();
    assert_eq!(open, [json!(r.chat)]);
}

/// The table of AIs and the settings of an announcement channel show and change one pick.
#[tokio::test]
async fn the_table_and_the_channel_agree_on_who_posts_announcements() {
    let n = news().await;
    let owner = token(&n.r.w.state, n.r.w.owner, false, false);
    let shown = async || {
        let rooms = n.r.w.json(Method::GET, &format!("/api/bot/channel-access?botUserId={}", n.r.bot), &owner, Value::Null).await.1;
        let picked = n.r.w.json(Method::GET, &format!("/api/server-center/announcement-ais/{}", n.room), &owner, Value::Null).await.1;
        let room = rooms["channels"].as_array().unwrap().iter().find(|room| room["channelId"] == n.room).map(|room| room["rights"].clone());
        (room, picked["ais"][0]["allowed"].clone())
    };
    assert_eq!(shown().await, (Some(json!("read")), json!(false)));
    n.pick(json!({"add": [n.r.bot]})).await;
    assert_eq!(shown().await, (Some(json!("answer")), json!(true)));
    let late = n.ready("late.png").await;
    n.r.w.rights(n.r.bot, &n.room, "read").await;
    assert_eq!(shown().await, (Some(json!("read")), json!(false)));
    assert!(n.refused("post_in_chat", n.post("Too late", &[&late])).await.contains(STAFF_ONLY));
    n.r.w.rights(n.r.bot, &n.room, "answer").await;
    assert_eq!(shown().await, (Some(json!("answer")), json!(true)));
    n.tool("post_in_chat", n.post("Picked again", &[&late])).await;
    assert_eq!(n.seen_by_member().await.len(), 1);
    // Out and in again does not bring the pick back, and there is no step above it.
    n.r.w.rights(n.r.bot, &n.room, "none").await;
    n.r.w.room_access(n.r.bot, &n.room, true).await;
    assert_eq!(shown().await, (Some(json!("read")), json!(false)));
    let more = json!({"botUserId": n.r.bot, "channelId": n.room, "rights": "unasked"});
    assert_eq!(n.r.w.proven(Method::POST, "/api/bot/ais/rights", more).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn the_table_says_which_ais_there_are_and_whose() {
    let w = world().await;
    assert!(w.ais().await.is_empty());
    let project = w.connection().await;
    let (server, bot) = w.server_connection_of("claude").await;
    let rows = w.ais().await;
    let of = |kind: &str| rows.iter().find(|row| row["kind"] == kind).unwrap().clone();
    assert_eq!(rows.len(), 2);
    let (one, all) = (of("project"), of("server"));
    assert_eq!((&one["name"], &one["project"]["name"], &one["rooms"]), (&json!("codex-garden-club"), &json!("Garden club"), &json!(1)));
    assert_eq!((&one["connections"][0]["id"], &all["connections"][0]["id"]), (&json!(project), &json!(server)));
    // Made, and nobody has used the invite yet.
    assert_eq!((&all["name"], &all["people"], &all["lastUsedAt"], &all["rooms"]), (&json!("claude"), &json!([]), &Value::Null, &json!(0)));
    let (_, tokens) = w.sign_in(&server).await;
    let row = w.ais().await.into_iter().find(|row| row["botUserId"] == bot).unwrap();
    assert_eq!((&row["people"][0]["name"], &row["people"][0]["app"]), (&json!("member"), &json!("Codex")));
    assert!(chrono::Utc::now().timestamp() - row["lastUsedAt"].as_i64().unwrap() < 30, "{row}");
    assert!(!row.to_string().contains(tokens["refresh_token"].as_str().unwrap()));
    // For the owner alone.
    for (path, body) in [("", Value::Null), ("/rights", json!({"botUserId": bot, "channelId": w.project, "rights": "read"})), ("/name", json!({"botUserId": bot, "name": "Mine"})), ("/disconnect", json!({"botUserId": bot}))] {
        let method = if path.is_empty() { Method::GET } else { Method::POST };
        assert_eq!(w.json(method, &format!("/api/bot/ais{path}"), &token(&w.state, w.member, false, false), body).await.0, StatusCode::FORBIDDEN, "{path}");
    }
    assert_eq!(w.ais().await.len(), 2);
}

#[tokio::test]
async fn a_disconnected_ai_is_gone_and_comes_back_under_its_name_with_nothing_it_had() {
    let r = rooms().await;
    let file = r.ready("beans.png", PNG).await;
    let large = json!({"fileName": "film.mp4", "fileSize": 1_073_741_824_u64});
    for _ in 0..9 {
        r.tool("prepare_file", large.clone()).await;
    }
    assert!(r.refused("prepare_file", &large).await.contains("waiting to be used"));
    let post = r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": r.called, "text": "Soup"})).await;
    r.w.rights(r.bot, &r.chat, "unasked").await;
    r.w.rights(r.bot, &r.forum, "read").await;
    let (status, answer) = r.w.disconnect(r.bot).await;
    assert_eq!((status, &answer["roomsLeft"]), (StatusCode::OK, &json!(3)), "{answer}");
    assert_ne!(r.w.rpc(&r.id, &r.access, "ping", json!({})).await.0, StatusCode::OK);
    assert!(r.w.ais().await.is_empty());
    for room in [&r.w.project, &r.chat, &r.forum] {
        assert!(!is_in(&r.w, room, r.bot).await);
    }
    // What it wrote stays, with its name.
    let owner = token(&r.w.state, r.w.owner, false, false);
    let kept = r.w.json(Method::GET, &format!("/api/messages/{}", r.chat), &owner, Value::Null).await.1.to_string();
    assert!(kept.contains("Soup") && kept.contains("\"codex\"") && kept.contains(post["messageId"].as_str().unwrap_or("Soup")), "{kept}");
    // Twice is no harm, and says that there is nothing left to end.
    assert_eq!(r.w.disconnect(r.bot).await.0, StatusCode::OK);

    // The same app again: the name, the account, and nothing else.
    let (id, bot) = r.w.server_connection().await;
    assert_ne!(id, r.id);
    assert_eq!(bot, r.bot);
    let row = r.w.ais().await.remove(0);
    assert_eq!((&row["name"], &row["rooms"], &row["people"]), (&json!("codex"), &json!(0), &json!([])));
    assert_ne!(r.w.rpc(&r.id, &r.access, "ping", json!({})).await.0, StatusCode::OK, "the old address stays closed");
    let (_, tokens) = r.w.sign_in(&id).await;
    let access = tokens["access_token"].as_str().unwrap();
    assert!(r.w.listed(&id, access).await.is_empty());
    // Let in again it starts as every AI does, and not with what it had.
    for room in [&r.chat, &r.forum] {
        r.w.room_access(bot, room, true).await;
    }
    r.w.tool(&id, access, "create_thread", json!({"roomId": r.forum, "title": "Back", "body": "Hello"})).await;
    assert!(!r.w.state.bot_policy.allows_unprompted(bot, &r.chat).await);
    // Nor are the files there that it had waiting.
    let said = r.w.refused(&id, access, "finish_file", json!({"roomId": r.forum, "uploadId": file["uploadId"]})).await;
    assert!(said.contains("not found"), "{said}");
    r.w.tool(&id, access, "prepare_file", large).await;
}

/// The name of an AI that is gone goes only to the owner's next AI, never to one that a
/// member keeps or pays for, and never past a ban.
#[tokio::test]
async fn only_an_ai_of_the_owners_own_comes_back() {
    for case in ["paid", "banned", "member's", "on"] {
        let w = world().await;
        let (id, bot) = w.server_connection().await;
        let owner = token(&w.state, w.owner, false, false);
        match case {
            "paid" => assert_eq!(w.json(Method::POST, "/api/bot/sponsor", &owner, json!({"botUserId": bot, "sponsorUserId": w.member})).await.0, StatusCode::OK),
            "banned" => w.state.get_blacklist().await.unwrap().add_user(bot as i64, "test", None).await.unwrap(),
            "member's" => {
                let line = json!({"requests": [{"requestId": "r1", "memberUserId": w.member, "username": "codex", "note": "", "status": "retired", "createdAt": 1, "decidedAt": 1, "decidedBy": w.owner, "botUserId": bot, "retiredAt": 1}]});
                std::fs::write(Path::new(&w.state.config.data_dir).join("bot_requests.json"), line.to_string()).unwrap();
            }
            _ => {}
        }
        if case == "on" {
            w.state.ai_connections.remove(&id).await.unwrap();
        } else {
            w.state.bot_registry.disable(bot).await.unwrap();
        }
        let (_, next) = w.server_connection().await;
        assert_ne!(next, bot, "{case}");
        assert_eq!(w.state.wdb.get_user(next).await.unwrap().unwrap().username, "codex-2", "{case}");
        assert_eq!(w.state.bot_registry.is_bot(bot).await, true);
    }
}

#[tokio::test]
async fn the_owner_renames_an_ai_and_people_call_it_by_both_names() {
    let r = rooms().await;
    let owner = token(&r.w.state, r.w.owner, false, false);
    let name = |bot: u64, name: &str| r.w.json(Method::POST, "/api/bot/ais/name", &owner, json!({"botUserId": bot, "name": name}));
    let (status, answer) = name(r.bot, " @Cook ").await;
    assert_eq!((status, &answer["name"]), (StatusCode::OK, &json!("Cook")), "{answer}");
    for call in ["@cook what is for lunch?", "@codex and for tea?"] {
        let called = r.w.say(&r.chat, r.w.member, call).await;
        r.tool("reply_in_chat", json!({"roomId": r.chat, "messageId": called, "text": "Bread"})).await;
    }
    let row = r.w.ais().await.remove(0);
    assert_eq!((&row["name"], &row["firstName"]), (&json!("Cook"), &json!("codex")));
    // Only the case: its own name is free to it.
    assert_eq!(name(r.bot, "COOK").await.0, StatusCode::OK);
    for taken in ["member", "hermes-bot", "", "@"] {
        assert!(name(r.bot, taken).await.0.is_client_error(), "{taken}");
    }
    assert!(name(r.w.member, "Somebody").await.0.is_client_error(), "a person is not renamed here");
    // The name of a disconnected AI is kept for that one, and the answer says how to get it.
    let (_, claude) = r.w.server_connection_of("claude").await;
    assert_eq!(r.w.disconnect(claude).await.0, StatusCode::OK);
    let (status, answer) = name(r.bot, "claude").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(answer["error"].as_str().unwrap().contains("connect it again with that name"), "{answer}");
    assert_eq!(name(claude, "Clara").await.0, StatusCode::CONFLICT, "one that is gone keeps its name");
    // Its old app comes back to the renamed account, and takes the old name again.
    assert_eq!(r.w.disconnect(r.bot).await.0, StatusCode::OK);
    let (_, again) = r.w.server_connection().await;
    assert_eq!(again, r.bot);
    assert_eq!(r.w.state.wdb.get_user(again).await.unwrap().unwrap().username, "codex");
}
