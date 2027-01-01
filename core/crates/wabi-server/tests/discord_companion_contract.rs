//! The whole way to a connected Discord account, through the production router, against a
//! stand-in for Discord on this computer. Nothing here talks to Discord.
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
};

use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{HeaderMap, Method, Request, StatusCode},
    routing::{get, post},
    Json, Router,
};
use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

/// The settings are the process's environment, so one test at a time.
static ENV: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const RETURN: &str = "https://wabi.example/api/discord/link/callback";
const GAME_JAM: &str = "1047291038472619000";
const FRIENDS: &str = "1047291038472619001";

async fn server(path: &Path) -> Arc<AppState> {
    let config = ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "discord-test-only".into(),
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
    };
    Arc::new(AppState::new(config).await.unwrap())
}

fn jwt(state: &AppState, uid: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: uid.to_string(),
        username: format!("wabi-{uid}"),
        is_guest,
        exp: now + 3600,
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    };
    jsonwebtoken::encode(&Default::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes())).unwrap()
}

/* ------------------------------------------------------------ the stand-in */

#[derive(Default)]
struct Seen {
    /// What `/users/@me/guilds` gives; `None` is a failure.
    guilds: Option<Value>,
    person: Value,
    /// `code_challenge` of the sign-in address, as the real one remembers it.
    challenge: String,
    exchanged: usize,
    /// Takes half a second to say who it is.
    slow: bool,
    revoked: Vec<String>,
}
type Shared = Arc<Mutex<Seen>>;

fn form(body: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("https://form.invalid/?{body}")).unwrap().query_pairs().into_owned().collect()
}

async fn token(State(seen): State<Shared>, body: String) -> (StatusCode, Json<Value>) {
    let fields = form(&body);
    let mut seen = seen.lock().unwrap();
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(fields["code_verifier"].as_bytes()));
    let right = fields["client_id"] == "app-1"
        && fields["client_secret"] == "hush"
        && fields["grant_type"] == "authorization_code"
        && fields["redirect_uri"] == RETURN
        && fields["code"] == "good-code"
        && challenge == seen.challenge;
    if !right {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid_grant" })));
    }
    seen.exchanged += 1;
    let token = format!("token-{}", seen.exchanged);
    (StatusCode::OK, Json(json!({ "access_token": token, "refresh_token": "refresh", "token_type": "Bearer", "scope": "identify guilds" })))
}

fn bearer(headers: &HeaderMap) -> bool {
    headers["authorization"].to_str().unwrap().starts_with("Bearer token-")
}

async fn stand_in() -> (String, Shared) {
    let seen: Shared = Arc::new(Mutex::new(Seen {
        person: json!({ "id": "1047291038472619999", "username": "mira", "global_name": "Mira <3", "avatar": null, "email": "private@example.test" }),
        guilds: Some(json!([
            { "id": GAME_JAM, "name": "AI Game Jam", "icon": null, "owner": false, "permissions": "0", "approximate_member_count": 3268 },
            { "id": FRIENDS, "name": "Friends", "icon": null, "owner": true, "permissions": "8" }
        ])),
        ..Default::default()
    }));
    let app = Router::new()
        .route("/oauth2/token", post(token))
        .route(
            "/oauth2/token/revoke",
            post(|State(seen): State<Shared>, body: String| async move {
                seen.lock().unwrap().revoked.push(form(&body)["token"].clone());
            }),
        )
        .route("/users/@me", get(|State(seen): State<Shared>, headers: HeaderMap| async move {
            assert!(bearer(&headers));
            let slow = seen.lock().unwrap().slow;
            tokio::time::sleep(std::time::Duration::from_millis(if slow { 500 } else { 0 })).await;
            Json(seen.lock().unwrap().person.clone())
        }))
        .route("/users/@me/guilds", get(|State(seen): State<Shared>, headers: HeaderMap| async move {
            assert!(bearer(&headers));
            seen.lock().unwrap().guilds.clone().map(Json).ok_or(StatusCode::INTERNAL_SERVER_ERROR)
        }))
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (address, seen)
}

/* ------------------------------------------------------------ a small client */

struct World {
    app: Router,
    state: Arc<AppState>,
    seen: Shared,
    dir: tempfile::TempDir,
    _env: tokio::sync::MutexGuard<'static, ()>,
}

struct Started {
    ticket: String,
    proof: String,
}

impl World {
    async fn new() -> Self {
        let env = ENV.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let (address, seen) = stand_in().await;
        std::env::set_var("WABI_DISCORD_STAND_IN", address);
        std::env::set_var("WABI_DISCORD_CLIENT_ID", "app-1");
        std::env::set_var("WABI_DISCORD_CLIENT_SECRET", "hush");
        std::env::set_var("WABI_DISCORD_REDIRECT_URI", RETURN);
        Self { app: create_api_router(state.clone()).with_state(state.clone()), state, seen, dir, _env: env }
    }

    async fn person(&self, name: &str) -> String {
        let uid = self.state.wdb.create_user(name, None, "hash").await.unwrap();
        jwt(&self.state, uid, false)
    }

    async fn call(&self, method: Method, path: &str, token: &str, body: Value) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(format!("/discord{path}")).header("content-type", "application/json");
        if !token.is_empty() {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let response = self.app.clone().oneshot(request.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn status(&self, token: &str) -> Value {
        let (status, body) = self.call(Method::GET, "/status", token, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    /// Press Connect: what the sign-in address asks Discord for is looked at here, once and for all.
    async fn start(&self, token: &str) -> Started {
        let (status, body) = self.call(Method::POST, "/link/start", token, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let url = reqwest::Url::parse(body["authorizeUrl"].as_str().unwrap()).unwrap();
        // The person goes to Discord itself, whatever stands in for it behind the server.
        assert_eq!((url.origin().ascii_serialization().as_str(), url.path()), ("https://discord.com", "/oauth2/authorize"));
        let asked: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!((asked["scope"].as_str(), asked["redirect_uri"].as_str(), asked["response_type"].as_str()), ("identify guilds", RETURN, "code"));
        assert!(!url.as_str().contains("hush") && !url.as_str().contains(body["proof"].as_str().unwrap()));
        self.seen.lock().unwrap().challenge = asked["code_challenge"].clone();
        let started = Started { ticket: body["ticket"].as_str().unwrap().into(), proof: body["proof"].as_str().unwrap().into() };
        assert_eq!(asked["state"], started.ticket);
        started
    }

    /// Discord sends the browser back; no sign-in travels with it.
    async fn back(&self, query: &str) -> String {
        let (status, page) = self.visit(query).await;
        // Only a page about a connection of ours carries its ticket; everybody else is refused.
        assert_eq!(status, if page.contains("ticket:") { StatusCode::OK } else { StatusCode::BAD_REQUEST }, "{page}");
        page
    }

    async fn visit(&self, query: &str) -> (StatusCode, String) {
        let request = Request::get(format!("/discord/link/callback?{query}")).body(Body::empty()).unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        assert!(response.headers()["cache-control"].to_str().unwrap().contains("no-store"));
        (status, String::from_utf8(to_bytes(response.into_body(), 1 << 20).await.unwrap().to_vec()).unwrap())
    }

    async fn agreed(&self, started: &Started) -> String {
        self.back(&agreement(started)).await
    }

    async fn complete(&self, token: &str, started: &Started, code: &str) -> (StatusCode, Value) {
        self.call(Method::POST, "/link/complete", token, json!({ "ticket": started.ticket, "proof": started.proof, "code": code })).await
    }

    async fn connect(&self, token: &str) -> Value {
        let started = self.start(token).await;
        let code = code_on(&self.agreed(&started).await);
        let (status, body) = self.complete(token, &started, &code).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }
}

fn agreement(started: &Started) -> String {
    format!("code=good-code&state={}&iss=https%3A%2F%2Fdiscord.com", started.ticket)
}

fn code_on(page: &str) -> String {
    page.split("<code>").nth(1).and_then(|rest| rest.split("</code>").next()).unwrap_or_else(|| panic!("no code on {page}")).to_string()
}

#[tokio::test]
async fn a_person_connects_refreshes_and_disconnects_and_nobody_else_sees_their_list() {
    let world = World::new().await;
    let (mira, taro) = (world.person("mira").await, world.person("taro").await);
    let before = world.status(&mira).await;
    assert_eq!((&before["configured"], &before["linked"], &before["guilds"]), (&json!(true), &json!(false), &json!([])));

    let started = world.start(&mira).await;
    let page = world.agreed(&started).await;
    // The page says whose accounts these are, and nothing is written down yet.
    assert!(page.contains("Mira &lt;3") && page.contains("wabi-"), "{page}");
    assert_eq!(world.status(&mira).await["linked"], json!(false));
    assert_eq!(world.seen.lock().unwrap().revoked, ["token-1"]);
    // Typed by hand: small letters and a dash.
    let code = code_on(&page).to_lowercase().replace(' ', "-");
    let (status, linked) = world.complete(&mira, &started, &code).await;
    assert_eq!(status, StatusCode::OK, "{linked}");
    assert_eq!((&linked["linked"], &linked["account"]["globalName"]), (&json!(true), &json!("Mira <3")));
    assert_eq!((&linked["guilds"][0]["name"], &linked["guilds"][0]["members"]), (&json!("AI Game Jam"), &json!(3268)));
    assert_eq!(world.status(&mira).await, linked);
    assert_eq!(world.status(&taro).await["guilds"], json!([]));

    // The second person has another account and another list; each sees their own.
    world.seen.lock().unwrap().person = json!({ "id": "1047291038472610002", "username": "taro_d" });
    world.seen.lock().unwrap().guilds = Some(json!([{ "id": "1047291038472619002", "name": "Redot Dev" }]));
    world.connect(&taro).await;
    let (hers, his) = (world.status(&mira).await.to_string(), world.status(&taro).await.to_string());
    assert!(hers.contains("AI Game Jam") && !hers.contains("Redot Dev") && his.contains("Redot Dev") && !his.contains("AI Game Jam"));

    // On disk: private, and without anything that opens a door.
    let file = world.dir.path().join("discord_links.json");
    let saved = std::fs::read_to_string(&file).unwrap();
    for never in ["token", "refresh", "private@example.test", "good-code", "hush"] {
        assert!(!saved.contains(never), "{never} in {saved}");
    }
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::MetadataExt::mode(&std::fs::metadata(&file).unwrap()) & 0o777, 0o600);

    // One leaves; the other stays, also when the application is gone.
    std::env::remove_var("WABI_DISCORD_CLIENT_SECRET");
    let (status, gone) = world.call(Method::POST, "/unlink", &mira, Value::Null).await;
    assert_eq!((status, &gone["linked"], &gone["configured"]), (StatusCode::OK, &json!(false), &json!(false)));
    assert_eq!(world.status(&taro).await["linked"], json!(true));
    assert!(!std::fs::read_to_string(&file).unwrap().contains("mira"));
    // Nobody waits to get out, however often they press.
    for _ in 0..30 {
        assert_eq!(world.call(Method::POST, "/unlink", &mira, Value::Null).await.0, StatusCode::OK);
    }
}

#[tokio::test]
async fn no_at_discord_saves_nothing_and_says_so() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let started = world.start(&mira).await;
    let page = world.back(&format!("error=access_denied&error_description=%3Cb%3Eno%3C%2Fb%3E&state={}", started.ticket)).await;
    assert!(page.contains("You said no") && page.contains("missed:'refused'") && !page.contains("<b>no"), "{page}");
    assert_eq!(world.complete(&mira, &started, "ABCD2345").await.0, StatusCode::NOT_FOUND);
    assert_eq!(world.status(&mira).await["linked"], json!(false));
    assert_eq!(world.seen.lock().unwrap().exchanged, 0);
}

#[tokio::test]
async fn a_return_nobody_waits_for_connects_nothing() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let old = world.start(&mira).await;
    let started = world.start(&mira).await;
    let wrong = "0".repeat(64);
    // A made-up state, none, one that a newer start replaced, and a second state beside the right one.
    for query in [
        format!("code=good-code&state={wrong}"),
        "code=good-code".into(),
        format!("code=good-code&state={}", old.ticket),
        format!("code=good-code&state={}&state={wrong}", started.ticket),
    ] {
        let page = world.back(&query).await;
        assert!(page.contains("run out") && !page.contains("<code>") && !page.contains("BroadcastChannel"), "{page}");
    }
    assert_eq!(world.seen.lock().unwrap().exchanged, 0);
    // The right one still works. Loading that page again shows the same code and asks nothing twice.
    let code = code_on(&world.agreed(&started).await);
    assert_eq!(code_on(&world.agreed(&started).await), code);
    assert_eq!(world.seen.lock().unwrap().exchanged, 1);
    // Going to Discord again gives another answer of theirs, and another code; not without end.
    let again = |n: usize| format!("code=good-code&state={}&session={n}", started.ticket);
    assert_ne!(code_on(&world.back(&again(0)).await), code);
    assert_eq!(world.complete(&mira, &started, &code).await.0, StatusCode::BAD_REQUEST);
    for n in 1..4 {
        code_on(&world.back(&again(n)).await);
    }
    assert!(world.back(&again(9)).await.contains("run out"));
}

#[tokio::test]
async fn only_the_window_that_started_can_use_the_code() {
    let world = World::new().await;
    let (mira, taro) = (world.person("mira").await, world.person("taro").await);
    let started = world.start(&mira).await;
    assert_eq!(world.complete(&mira, &started, "ABCD2345").await.0, StatusCode::CONFLICT, "not before Discord answered");
    let code = code_on(&world.agreed(&started).await);
    // Somebody who got the code, the ticket and even the proof, but is another person here.
    assert_eq!(world.complete(&taro, &started, &code).await.0, StatusCode::NOT_FOUND);
    // The right person without the proof of the window that started.
    let without = Started { ticket: started.ticket.clone(), proof: "0".repeat(64) };
    assert_eq!(world.complete(&mira, &without, &code).await.0, StatusCode::NOT_FOUND);
    // A slip is forgiven, guessing is not.
    assert_eq!(world.complete(&mira, &started, "22222222").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(world.complete(&mira, &started, &code).await.0, StatusCode::OK);
    // The answer may get lost on a bad line: asking again gives the record and changes nothing.
    let (status, again) = world.complete(&mira, &started, &code).await;
    assert_eq!((status, &again), (StatusCode::OK, &world.status(&mira).await));
    assert_eq!(world.complete(&taro, &started, &code).await.0, StatusCode::NOT_FOUND);
    let page = world.visit(&agreement(&started)).await.1;
    assert!(page.contains("Discord connected") && !page.contains("<code>"), "{page}");
    // And it brings nothing back that was disconnected meanwhile.
    world.call(Method::POST, "/unlink", &mira, Value::Null).await;
    assert_eq!(world.complete(&mira, &started, &code).await.0, StatusCode::NOT_FOUND);
    let started = world.start(&mira).await;
    let code = code_on(&world.agreed(&started).await);
    for _ in 0..4 {
        assert_eq!(world.complete(&mira, &started, "22222222").await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(world.complete(&mira, &started, "22222222").await.0, StatusCode::NOT_FOUND);
    assert_eq!(world.complete(&mira, &started, &code).await.0, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_browser_that_leaves_halfway_leaves_no_token_behind_and_a_full_disk_can_be_tried_again() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let started = world.start(&mira).await;
    world.seen.lock().unwrap().slow = true;
    let left = tokio::time::timeout(std::time::Duration::from_millis(100), world.visit(&agreement(&started))).await;
    assert!(left.is_err(), "Discord was asked and has not answered");
    // The page is loaded again while the server is still asking.
    let (status, page) = world.visit(&agreement(&started)).await;
    assert!(status == StatusCode::OK && page.contains("One moment"), "{page}");
    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
    assert_eq!(world.seen.lock().unwrap().revoked, ["token-1"]);
    let code = code_on(&world.agreed(&started).await);
    assert_eq!(world.seen.lock().unwrap().exchanged, 1);

    let file = world.dir.path().join("discord_links.json");
    std::fs::write(&file, "{ not json").unwrap();
    assert_eq!(world.complete(&mira, &started, &code).await.0, StatusCode::INTERNAL_SERVER_ERROR);
    std::fs::remove_file(&file).unwrap();
    assert_eq!(world.complete(&mira, &started, &code).await.0, StatusCode::OK);
}

#[tokio::test]
async fn half_an_answer_is_none_and_the_token_goes_back_all_the_same() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let list = world.seen.lock().unwrap().guilds.take();
    let page = world.agreed(&world.start(&mira).await).await;
    assert!(page.contains("missed:'trouble'") && !page.contains("<code>"), "{page}");
    assert_eq!(world.seen.lock().unwrap().revoked, ["token-1"]);
    world.seen.lock().unwrap().guilds = list;
    // Another sender than Discord, and a code Discord doesn't know.
    for query in ["code=good-code&iss=https%3A%2F%2Fevil.example", "code=bad-code"] {
        let started = world.start(&mira).await;
        assert!(world.back(&format!("{query}&state={}", started.ticket)).await.contains("missed:'trouble'"));
    }
    assert_eq!(world.status(&mira).await["linked"], json!(false));
}

#[tokio::test]
async fn kept_channels_stay_over_a_refresh_while_their_server_is_there() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let place = |guild: &str, channel: &str, name: &str| json!({ "guildId": guild, "channelId": channel, "name": name });
    let add = |guild: &str, channel: &str, name: &str| json!({ "add": place(guild, channel, name) });
    let put = |body: Value| world.call(Method::PUT, "/places", &mira, body);
    assert_eq!(put(add(GAME_JAM, "201", "ai-tools")).await.0, StatusCode::NOT_FOUND, "nothing to keep them with yet");
    world.connect(&mira).await;
    // Two devices each add one without knowing of the other's; a name can be changed.
    for (guild, channel, name) in [(GAME_JAM, "201", "first name"), (FRIENDS, "202", "lounge"), (GAME_JAM, "203", "gone soon"), (GAME_JAM, "201", " ai-tools\u{0007} ")] {
        let (status, body) = put(add(guild, channel, name)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (_, body) = put(json!({ "remove": "203" })).await;
    assert_eq!(body["places"], json!([place(GAME_JAM, "201", "ai-tools"), place(FRIENDS, "202", "lounge")]));
    for bad in [add(GAME_JAM, "../x", "a"), add("x", "201", "a"), add(GAME_JAM, "201", "  "), add("999", "204", "not my server")] {
        assert_eq!(put(bad).await.0, StatusCode::BAD_REQUEST);
    }
    world.seen.lock().unwrap().guilds = Some(json!([{ "id": GAME_JAM, "name": "AI Game Jam 2" }]));
    let body = world.connect(&mira).await;
    assert_eq!((&body["guilds"][0]["name"], &body["places"]), (&json!("AI Game Jam 2"), &json!([place(GAME_JAM, "201", "ai-tools")])));
    // Another Discord account starts with an empty list.
    world.seen.lock().unwrap().person = json!({ "id": "1047291038472610002", "username": "other" });
    assert_eq!(world.connect(&mira).await["places"], json!([]));
}

#[tokio::test]
async fn guests_strangers_and_a_server_without_an_application_get_nothing() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let visiting = world.state.wdb.create_user("visiting", None, "").await.unwrap();
    let guest = jwt(&world.state, visiting, true);
    for (method, path, body) in [
        (Method::GET, "/status", Value::Null),
        (Method::POST, "/link/start", Value::Null),
        (Method::POST, "/link/complete", json!({ "ticket": "a", "proof": "b", "code": "c" })),
        (Method::PUT, "/places", json!({ "remove": "1" })),
        (Method::POST, "/unlink", Value::Null),
    ] {
        assert_eq!(world.call(method.clone(), path, "", body.clone()).await.0, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(world.call(method, path, &guest, body).await.0, StatusCode::FORBIDDEN, "{path}");
    }
    let started = world.start(&mira).await;
    std::env::set_var("WABI_DISCORD_REDIRECT_URI", "http://wabi.example/api/discord/link/callback");
    assert_eq!(world.status(&mira).await["configured"], json!(false));
    assert_eq!(world.call(Method::POST, "/link/start", &mira, Value::Null).await.0, StatusCode::NOT_FOUND);
    assert!(world.agreed(&started).await.contains("missed:'trouble'"));
}

#[tokio::test]
async fn a_damaged_file_is_reported_and_never_written_over() {
    let world = World::new().await;
    let mira = world.person("mira").await;
    let file = world.dir.path().join("discord_links.json");
    std::fs::write(&file, "{ not json").unwrap();
    assert_eq!(world.call(Method::POST, "/unlink", &mira, Value::Null).await.0, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(std::fs::read(&file).unwrap(), b"{ not json");
}
