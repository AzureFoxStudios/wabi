//! An AI app joins one Project by a member pressing Allow, end to end.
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

const ORIGIN: &str = "https://wabi.example";
const BACK: &str = "http://127.0.0.1:36085/callback";

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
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
        })
        .await
        .unwrap(),
    )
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
        request.extensions_mut().insert(ConnectInfo("127.0.0.1:9".parse::<SocketAddr>().unwrap()));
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
        let client = self.client(id, BACK).await;
        let (status, answer) = self.allow(id, self.member, self.ask(id, &client)).await;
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
    assert_eq!(w.rpc(&id, access, "tools/list", json!({})).await.1["result"]["tools"].as_array().unwrap().len(), 10);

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

    let page = w.tool(&id, access, "create_wiki", json!({"title": "Soil", "body": "Clay"})).await;
    let edited = w.tool(&id, access, "update_wiki", json!({"pageId": page["pageId"], "expectedUpdatedAtMicros": page["updatedAtMicros"], "body": "Clay and sand"})).await;
    assert_eq!(edited["title"], "Soil");
    assert_eq!(w.tool(&id, access, "read_wiki", json!({"pageId": page["pageId"]})).await["body"], "Clay and sand");
    let brief = w.tool(&id, access, "project_brief", json!({})).await;
    assert_eq!((&brief["project"], &brief["wiki"]["total"]), (&json!("Garden club"), &json!(1)));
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
    let calls = every_tool(&card, &page);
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

#[tokio::test]
async fn no_other_site_can_frame_the_allow_page() {
    let w = world().await;
    // The app decodes the address, so every spelling of it is the same page.
    for path in ["/connect-ai/abc", "/%63onnect-ai/abc", "/connect%2Dai/abc"] {
        let (_, headers, _) = w.send(Method::GET, path, &[], "text/plain", String::new()).await;
        assert_eq!(headers["x-frame-options"], "DENY", "{path}");
        assert_eq!(headers["content-security-policy"], "frame-ancestors 'none'", "{path}");
    }
    assert!(w.send(Method::GET, "/channels/abc", &[], "text/plain", String::new()).await.1.get("x-frame-options").is_none());
}
