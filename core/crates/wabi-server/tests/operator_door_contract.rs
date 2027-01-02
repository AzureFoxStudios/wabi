//! The operator door (owner's answer 44): when `WABI_OPERATOR_SECRET` is set,
//! the break-glass and checkpoint routes are served on a second listener bound
//! only to 127.0.0.1 (`WABI_OPERATOR_PORT`, default 3091). The loopback and
//! secret checks of `operator_auth` still apply there, the door serves nothing
//! else, and when it cannot open on its port the server refuses to start and
//! names that port and `WABI_OPERATOR_PORT`.
use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{
    ffi::OsStr,
    io::{BufRead, BufReader},
    net::SocketAddr,
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Once},
    time::{Duration, Instant},
};
#[path = "fixtures/reserved_port.rs"]
mod reserved_port;
use reserved_port::Port;
use tower::ServiceExt;
use wabi_server::{
    app_router::{build_app_router, build_operator_router},
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const SECRET: &str = "isolated-operator-door-contract-secret";
const REFUSAL: &str =
    "Operator commands are served only on this machine's operator door; see the break-glass operator section of docs/SECURITY-MODEL.md";

fn config(root: &Path) -> ServerConfig {
    assert!(std::env::var_os("WABIDB_ROOT_KEY").is_none());
    static INIT: Once = Once::new();
    INIT.call_once(|| std::env::set_var("WABI_OPERATOR_SECRET", SECRET));
    std::fs::create_dir_all(root.join("uploads")).unwrap();
    let data = root.join("data");
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: data.to_string_lossy().into(),
        uploads_dir: root.join("uploads").to_string_lossy().into(),
        jwt_secret: "isolated-operator-door-contract-key".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "operator-door-fixture".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data.join("blacklist.txt").to_string_lossy().into(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    secret: Option<&str>,
    forwarded: bool,
    body: &str,
) -> (StatusCode, Value) {
    let mut request = Request::builder().method(method).uri(path);
    if !body.is_empty() {
        request = request.header("content-type", "application/json");
    }
    if let Some(secret) = secret {
        request = request.header("x-operator-secret", secret);
    }
    if forwarded {
        request = request.header("x-forwarded-for", "203.0.113.7");
    }
    let mut request = request.body(Body::from(body.to_string())).unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo("127.0.0.1:33001".parse::<SocketAddr>().unwrap()));
    let response = tokio::time::timeout(Duration::from_secs(5), app.clone().oneshot(request))
        .await
        .expect("operator door answered")
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn operator_door_serves_break_glass_and_checkpoints() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let owner = state
        .wdb
        .create_user("door_owner", None, "generated-fixture-hash")
        .await
        .unwrap();
    let other = state
        .wdb
        .create_user("door_other", None, "generated-fixture-hash")
        .await
        .unwrap();
    state.claim_ownership(owner as i64, "door_owner").await.unwrap();
    let door = build_operator_router(state.clone());

    for path in ["/api/operator/status", "/api/operator/checkpoints/"] {
        let (status, body) = call(&door, "GET", path, Some(SECRET), false, "").await;
        assert_eq!(status, StatusCode::OK, "{path} with the secret: {body}");
        let (status, _) = call(&door, "GET", path, Some(SECRET), true, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} forwarded");
        let (status, _) = call(&door, "GET", path, None, false, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} without the secret");
        let (status, _) = call(&door, "GET", path, Some("wrong"), false, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} with a wrong secret");
    }

    let reset = format!(r#"{{"userId":{other}}}"#);
    let (status, _) = call(
        &door,
        "POST",
        "/api/operator/reset-owner",
        Some(SECRET),
        true,
        &reset,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(*state.owner_user_id.read().await, Some(owner as i64));

    // The door serves only the operator routes: no community API, no app.
    for path in ["/api/channels", "/api/setup/status", "/", "/readyz", "/socket.io/"] {
        let (status, _) = call(&door, "GET", path, Some(SECRET), false, "").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path} on the operator door");
    }
}

/// The script that stops the server says so first (`scripts/going-down.sh`).
#[tokio::test]
async fn operator_door_tells_that_the_server_goes_down() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let door = build_operator_router(state.clone());
    let (path, plan) = ("/api/operator/downtime", r#"{"inSeconds":120,"forSeconds":300}"#);
    for (secret, forwarded) in [(None, false), (Some("wrong"), false), (Some(SECRET), true)] {
        // Refused before the body is read.
        for body in [plan, "{"] {
            assert_eq!(call(&door, "POST", path, secret, forwarded, body).await.0, StatusCode::FORBIDDEN);
        }
    }
    for body in ["", "{}", r#"{"inSeconds":0,"forSeconds":0}"#, r#"{"inSeconds":120,"forSeconds":300,"note":"Hi"}"#] {
        let (status, answer) = call(&door, "POST", path, Some(SECRET), false, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {answer}");
    }
    assert_eq!(state.downtime.words(), None);

    let (status, answer) = call(&door, "POST", path, Some(SECRET), false, plan).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(answer["downtime"]["backBy"].as_i64() > answer["downtime"]["startsAt"].as_i64(), "{answer}");
    assert!(state.downtime.words().is_some());
    assert_eq!(call(&door, "DELETE", path, None, false, "").await.0, StatusCode::FORBIDDEN);
    assert!(state.downtime.words().is_some());
    assert_eq!(call(&door, "DELETE", path, Some(SECRET), false, "").await.0, StatusCode::OK);
    assert_eq!(state.downtime.words(), None);
}

const WRONG_SECRET_TEXT: &str = "Wrong or missing operator secret. Send the value of WABI_OPERATOR_SECRET from this server's settings in the x-operator-secret header.";
const FORWARDED_TEXT: &str =
    "Operator commands must come straight from a program on this machine, not through a proxy, tunnel or forwarder.";
const BAD_BODY_TEXT: &str = "reset-owner needs a JSON body such as {\"userId\": 2}";
const FALLBACK_TEXT: &str = "This port serves only the operator commands under /api/operator.";

/// Every refusal on the door says in plain words what was wrong, and
/// reset-owner checks who is asking before it reads the request body.
#[tokio::test]
async fn operator_door_refusals_say_what_happened() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let owner = state
        .wdb
        .create_user("door_refusal_owner", None, "generated-fixture-hash")
        .await
        .unwrap();
    state
        .claim_ownership(owner as i64, "door_refusal_owner")
        .await
        .unwrap();
    let door = build_operator_router(state.clone());

    for path in ["/api/operator/status", "/api/operator/checkpoints/"] {
        for secret in [Some("wrong"), None] {
            let (status, body) = call(&door, "GET", path, secret, false, "").await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{path} secret given: {}", secret.is_some());
            assert_eq!(body["error"], WRONG_SECRET_TEXT, "{path} secret given: {}", secret.is_some());
        }
        let (status, body) = call(&door, "GET", path, Some(SECRET), true, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} forwarded");
        assert_eq!(body["error"], FORWARDED_TEXT, "{path} forwarded");
    }

    // A caller without the secret learns nothing about the body: the secret
    // is checked first.
    for secret in [Some("wrong"), None] {
        let (status, body) = call(
            &door,
            "POST",
            "/api/operator/reset-owner",
            secret,
            false,
            "not json",
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "reset-owner, bad body, secret given: {}", secret.is_some());
        assert_eq!(body["error"], WRONG_SECRET_TEXT);
    }
    let (status, body) = call(
        &door,
        "POST",
        "/api/operator/reset-owner",
        Some(SECRET),
        true,
        "not json",
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "reset-owner forwarded with a bad body");
    assert_eq!(body["error"], FORWARDED_TEXT);

    // Starting a backup also checks the secret first, whatever the body says.
    let backup = "/api/operator/checkpoints";
    for bad in ["not json", r#"{"unknownField":1}"#] {
        for secret in [Some("wrong"), None] {
            let (status, body) = call(&door, "POST", backup, secret, false, bad).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{backup} body {bad}, secret given: {}", secret.is_some());
            assert_eq!(body["error"], WRONG_SECRET_TEXT, "{backup} body {bad}, secret given: {}", secret.is_some());
        }
        let (status, body) = call(&door, "POST", backup, Some(SECRET), true, bad).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{backup} forwarded with body {bad}");
        assert_eq!(body["error"], FORWARDED_TEXT, "{backup} forwarded with body {bad}");
    }

    for bad in ["not json", "{}", r#"{"userId":"two"}"#] {
        let (status, body) = call(&door, "POST", "/api/operator/reset-owner", Some(SECRET), false, bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "reset-owner with the secret and body {bad}");
        assert_eq!(body["error"], BAD_BODY_TEXT, "reset-owner with the secret and body {bad}");
    }
    assert_eq!(*state.owner_user_id.read().await, Some(owner as i64));

    for path in ["/api/channels", "/", "/api/operator/no-such-command"] {
        let (status, body) = call(&door, "GET", path, Some(SECRET), false, "").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path} on the operator door");
        assert_eq!(body["error"], FALLBACK_TEXT, "{path} on the operator door");
    }
}

fn token(state: &AppState, uid: u64) -> String {
    token_from(state, uid, 60)
}

fn token_from(state: &AppState, uid: u64, seconds_ago: i64) -> String {
    let made = chrono::Utc::now().timestamp() - seconds_ago;
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: made + 3660,
            iat: made,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

async fn me(app: &Router, bearer: &str) -> StatusCode {
    let mut request = Request::get("/api/user/me")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::empty())
        .unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo("127.0.0.1:33001".parse::<SocketAddr>().unwrap()));
    app.clone().oneshot(request).await.unwrap().status()
}

/// The main listener's refusal names no port and does not say whether a door
/// exists: it is the same text whatever `WABI_OPERATOR_PORT` holds, with or
/// without a secret, for an anonymous caller too. It points to the document
/// that tells the owner which port to use.
#[tokio::test]
async fn main_router_refusal_names_no_port() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let main = build_app_router(state);
    for secret in [None, Some(SECRET)] {
        let (status, answer) = call(&main, "GET", "/api/operator/status", secret, false, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
        let text = answer["error"].as_str().expect("a refusal text");
        assert!(!text.contains("3091"), "{text}");
        assert!(!text.chars().any(|c| c.is_ascii_digit()), "no port number: {text}");
        assert!(!text.contains("WABI_OPERATOR_PORT"), "{text}");
        assert!(text.contains("docs/SECURITY-MODEL.md"), "{text}");
        assert_eq!(text, REFUSAL);
    }
}

/// Owner's answer 44: the main listener refuses every /api/operator path,
/// even for the request that operator_auth admits (loopback peer, no
/// forwarding header, the right secret), so break-glass and checkpoint
/// commands work only through the local operator door.
#[tokio::test]
async fn main_router_refuses_operator_paths_even_for_a_console_caller() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let owner = state
        .wdb
        .create_user("main_owner", None, "generated-fixture-hash")
        .await
        .unwrap();
    let other = state
        .wdb
        .create_user("main_other", None, "generated-fixture-hash")
        .await
        .unwrap();
    state.claim_ownership(owner as i64, "main_owner").await.unwrap();
    let bearer = token(&state, owner);
    let main = build_app_router(state.clone());
    assert_eq!(me(&main, &bearer).await, StatusCode::OK, "token works before");

    let reset_missing = r#"{"userId":424242}"#.to_string();
    let reset_other = format!(r#"{{"userId":{other}}}"#);
    let requests: [(&str, &str, &str); 7] = [
        ("GET", "/api/operator/status", ""),
        ("POST", "/api/operator/revoke-all", ""),
        ("POST", "/api/operator/reset-owner", &reset_missing),
        ("POST", "/api/operator/reset-owner", &reset_other),
        ("GET", "/api/operator/checkpoints/", ""),
        ("GET", "/api/operator/checkpoints", ""),
        ("GET", "/api/operator/checkpoints/none/source-context", ""),
    ];
    for (method, path, body) in requests {
        let (status, answer) = call(&main, method, path, Some(SECRET), false, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path} on the main listener: {answer}");
        assert_eq!(answer["error"], REFUSAL, "{method} {path}");
    }
    // Unrouted paths under the prefix get the same answer, not the app.
    for path in ["/api/operator", "/api/operator/", "/api/operator/unknown"] {
        let (status, answer) = call(&main, "GET", path, Some(SECRET), false, "").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {answer}");
        assert_eq!(answer["error"], REFUSAL, "{path}");
    }
    assert_eq!(*state.owner_user_id.read().await, Some(owner as i64), "owner unchanged");
    assert_eq!(me(&main, &bearer).await, StatusCode::OK, "no revoke-all happened");
    // Neighbouring paths are not swallowed by the refusal.
    let (status, _) = call(&main, "GET", "/api/operators", None, false, "").await;
    assert_ne!(status, StatusCode::FORBIDDEN, "/api/operators is not an operator path");

    // Twin: the same requests through the operator door are served.
    let door = build_operator_router(state.clone());
    for (method, path) in [
        ("GET", "/api/operator/status"),
        ("GET", "/api/operator/checkpoints/"),
    ] {
        let (status, answer) = call(&door, method, path, Some(SECRET), false, "").await;
        assert_eq!(status, StatusCode::OK, "{method} {path} on the door: {answer}");
    }
    // There is no backup called "none". The command itself says so, not the
    // answer for paths the door does not know.
    let (status, answer) =
        call(&door, "GET", "/api/operator/checkpoints/none/source-context", Some(SECRET), false, "").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "source-context on the door: {answer}");
    assert_ne!(answer["error"], FALLBACK_TEXT, "source-context is a command of the door");
    let (status, answer) =
        call(&door, "POST", "/api/operator/reset-owner", Some(SECRET), false, &reset_other).await;
    assert_eq!(status, StatusCode::OK, "reset-owner on the door: {answer}");
    assert_eq!(*state.owner_user_id.read().await, Some(other as i64));
    let (status, answer) =
        call(&door, "POST", "/api/operator/revoke-all", Some(SECRET), false, "").await;
    assert_eq!(status, StatusCode::OK, "revoke-all on the door: {answer}");
    assert_eq!(me(&main, &bearer).await, StatusCode::UNAUTHORIZED, "revoke-all on the door ends the token");
}

/// A server that moved ends the sign-ins from before. Whoever signed in since stays, also
/// when an account was signed out on its own later than that.
#[tokio::test]
async fn a_sign_out_up_to_a_time_leaves_the_newer_sign_ins() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let owner = state.wdb.create_user("moved_owner", None, "generated-fixture-hash").await.unwrap();
    let other = state.wdb.create_user("moved_other", None, "generated-fixture-hash").await.unwrap();
    state.claim_ownership(owner as i64, "moved_owner").await.unwrap();
    state.revoke_user(other as i64).await.unwrap();
    let (main, door) = (build_app_router(state.clone()), build_operator_router(state.clone()));
    let (old, new) = (token_from(&state, owner, 1200), token_from(&state, owner, 60));
    let ask = |body: String| {
        let door = door.clone();
        async move { call(&door, "POST", "/api/operator/revoke-all", Some(SECRET), false, &body).await }
    };
    let time = |seconds_ago: i64| (chrono::Utc::now() - chrono::Duration::seconds(seconds_ago)).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    for slip in ["{}".to_string(), r#"{"before":"yesterday"}"#.into(), r#"{"befor":"2027-01-01T15:06:00Z"}"#.into(), json!({ "before": time(-600) }).to_string()] {
        let (status, answer) = ask(slip.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{slip}: {answer}");
        assert!(answer["error"].as_str().unwrap().starts_with("Nobody was signed out"), "{answer}");
        assert_eq!(me(&main, &old).await, StatusCode::OK, "{slip}");
    }

    let moved = time(600);
    let (status, answer) = ask(json!({ "before": moved }).to_string()).await;
    assert_eq!((status, answer), (StatusCode::OK, json!({ "success": true, "before": moved })));
    assert_eq!(me(&main, &old).await, StatusCode::UNAUTHORIZED, "from before the move");
    assert_eq!(me(&main, &new).await, StatusCode::OK, "from after it");

    // Once more, and for an earlier time: nothing opens again and nothing else ends.
    for again in [moved, time(3000)] {
        assert_eq!(ask(json!({ "before": again }).to_string()).await.0, StatusCode::OK);
        assert_eq!(me(&main, &old).await, StatusCode::UNAUTHORIZED);
        assert_eq!(me(&main, &new).await, StatusCode::OK);
    }
}

// ---------------------------------------------------------------------------
// The real binary
// ---------------------------------------------------------------------------

struct Server {
    child: Child,
    _door: Port,
    _root: tempfile::TempDir,
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

fn command(root: &Path, operator_port: Option<&OsStr>) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_wabi-server"));
    command
        .env_clear()
        .env("WABI_OPERATOR_SECRET", SECRET)
        .env("WABI_LOG_DIR", root.join("logs"))
        .current_dir(root)
        .args(["--data-dir", "./data", "--host", "127.0.0.1", "--port", "0"])
        .arg("--print-bound-address")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    if let Some(port) = operator_port {
        command.env("WABI_OPERATOR_PORT", port);
    }
    command
}

/// The process must exit on its own, unsuccessfully; returns its stderr.
fn refused_start(root: &Path, operator_port: Option<&OsStr>) -> String {
    let mut child = command(root, operator_port).spawn().unwrap();
    let stderr = child.stderr.take().unwrap();
    let reader = std::thread::spawn(move || std::io::read_to_string(stderr).unwrap_or_default());
    let stdout = child.stdout.take().unwrap();
    let bound = std::thread::spawn(move || {
        BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
            .any(|line| line.contains("wabi-listener-bound"))
    });
    let deadline = Instant::now() + Duration::from_secs(120);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("wabi-server kept running although its operator door could not open");
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(!status.success(), "wabi-server exited successfully");
    assert!(
        !bound.join().unwrap(),
        "wabi-server announced its listener before refusing"
    );
    reader.join().unwrap()
}

#[test]
fn explicit_operator_port_that_cannot_open_refuses_to_start() {
    let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = occupied.local_addr().unwrap().port().to_string();
    let root = tempfile::tempdir().unwrap();
    let stderr = refused_start(root.path(), Some(OsStr::new(&port)));
    assert!(stderr.contains("WABI_OPERATOR_PORT"), "{stderr}");
    assert!(stderr.contains(&format!("127.0.0.1:{port}")), "{stderr}");
    drop(occupied);
}

#[test]
fn malformed_operator_port_refuses_to_start() {
    let root = tempfile::tempdir().unwrap();
    let stderr = refused_start(root.path(), Some(OsStr::new("not-a-port")));
    assert!(stderr.contains("WABI_OPERATOR_PORT"), "{stderr}");
}

/// A value that is set but is not valid UTF-8 refuses the start like any
/// other malformed value; it does not count as unset and open the door on
/// the default port.
#[cfg(unix)]
#[test]
fn operator_port_that_is_not_text_refuses_to_start() {
    use std::os::unix::ffi::OsStrExt;
    let root = tempfile::tempdir().unwrap();
    let stderr = refused_start(root.path(), Some(OsStr::from_bytes(b"30\xff91")));
    assert!(stderr.contains("WABI_OPERATOR_PORT"), "{stderr}");
    assert!(stderr.contains("not valid text"), "{stderr}");
}

#[test]
fn defaulted_operator_port_that_cannot_open_refuses_to_start() {
    // Owner's choice for 44: the emergency commands are never silently
    // missing. Hold 3091 if it is free; if something else holds it, the door
    // cannot open there either, which is the same case.
    let _held = std::net::TcpListener::bind("127.0.0.1:3091");
    let root = tempfile::tempdir().unwrap();
    let stderr = refused_start(root.path(), None);
    assert!(stderr.contains("WABI_OPERATOR_PORT"), "{stderr}");
    assert!(stderr.contains("127.0.0.1:3091"), "{stderr}");
}

/// Starts the binary with its operator door on a free port; returns the
/// server, the main listener's address and the door's port once ready.
async fn start_with_door() -> (Server, String, u16, reqwest::Client) {
    let root = tempfile::tempdir().unwrap();
    let mut child = command(root.path(), None);
    child.stderr(Stdio::null());
    start_command(root, child).await
}

/// Starts `command` (built by `command()` for `root`) with its operator door
/// on a free port; returns once the main listener answers /readyz.
async fn start_command(
    root: tempfile::TempDir,
    mut command: Command,
) -> (Server, String, u16, reqwest::Client) {
    let door = Port::reserve();
    let port = door.address.port();
    let mut child = command
        .env("WABI_OPERATOR_PORT", port.to_string())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut sender = Some(sender);
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(record) = serde_json::from_str::<Value>(&line) {
                if record["event"] == "wabi-listener-bound" {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(record["address"].as_str().unwrap().to_string());
                    }
                }
            }
        }
    });
    let server = Server {
        child,
        _door: door,
        _root: root,
    };
    let main = receiver
        .recv_timeout(Duration::from_secs(120))
        .expect("listener address");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        if let Ok(response) = client.get(format!("http://{main}/readyz")).send().await {
            if response.status() == reqwest::StatusCode::OK {
                break;
            }
        }
        assert!(Instant::now() < deadline, "main listener never became ready");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    (server, main, port, client)
}

#[tokio::test]
async fn operator_port_serves_and_main_port_refuses() {
    let (server, main, port, client) = start_with_door().await;
    let door = client
        .get(format!("http://127.0.0.1:{port}/api/operator/status"))
        .header("x-operator-secret", SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(door.status(), reqwest::StatusCode::OK);
    let refused = client
        .get(format!("http://{main}/api/operator/status"))
        .header("x-operator-secret", SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), reqwest::StatusCode::FORBIDDEN);
    assert_eq!(refused.headers()["cache-control"], "no-store, private");
    let body: Value = refused.json().await.unwrap();
    assert_eq!(body["error"], REFUSAL);
    drop(server);
}

#[tokio::test]
async fn operator_door_opens_on_its_own_loopback_port() {
    let (server, _main, port, client) = start_with_door().await;
    let door = format!("http://127.0.0.1:{port}");
    let status = client
        .get(format!("{door}/api/operator/status"))
        .header("x-operator-secret", SECRET)
        .send()
        .await
        .unwrap();
    assert_eq!(status.status(), reqwest::StatusCode::OK);
    let refused = client
        .get(format!("{door}/api/operator/status"))
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), reqwest::StatusCode::FORBIDDEN);
    let community = client
        .get(format!("{door}/api/setup/status"))
        .send()
        .await
        .unwrap();
    assert_eq!(community.status(), reqwest::StatusCode::NOT_FOUND);
    // Ctrl+C stops both listeners and the process exits cleanly.
    let mut server = server;
    #[cfg(unix)]
    {
        unsafe { libc::kill(server.child.id() as libc::pid_t, libc::SIGINT) };
        let deadline = Instant::now() + Duration::from_secs(60);
        let status = loop {
            if let Some(status) = server.child.try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "wabi-server did not stop on SIGINT");
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert!(status.success(), "{status}");
        assert!(
            std::net::TcpStream::connect(("127.0.0.1", port)).is_err(),
            "the operator door is closed after shutdown"
        );
    }
    drop(server);
}

/// Every caller of the operator door is 127.0.0.1, so no limit keyed on the
/// caller can tell the operator from a guesser: a throttle charged before the
/// secret is checked let any local program keep the operator out with 429
/// (review r8c3-door#2), and the checkpoint routes, which check the same
/// secret, were never limited. The door therefore has no rate limit; a long
/// random secret protects it, and a weak one is warned about. Wrong secrets are
/// still refused with 403, every time, and the right secret always gets in.
#[tokio::test]
async fn operator_door_never_turns_the_right_secret_away() {
    let root = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(root.path())).await.unwrap());
    let owner = state
        .wdb
        .create_user("door_flood_owner", None, "generated-fixture-hash")
        .await
        .unwrap();
    let other = state
        .wdb
        .create_user("door_flood_other", None, "generated-fixture-hash")
        .await
        .unwrap();
    state.claim_ownership(owner as i64, "door_flood_owner").await.unwrap();
    let door = build_operator_router(state.clone());

    let reset = format!(r#"{{"userId":{other}}}"#);
    for (method, path, body) in [
        ("GET", "/api/operator/status", ""),
        ("GET", "/api/operator/checkpoints/", ""),
        ("POST", "/api/operator/reset-owner", reset.as_str()),
        ("POST", "/api/operator/revoke-all", ""),
    ] {
        let mut statuses = Vec::new();
        for _ in 0..30 {
            let (status, _) = call(&door, method, path, Some("guess"), false, body).await;
            statuses.push(status);
        }
        assert!(
            !statuses.contains(&StatusCode::TOO_MANY_REQUESTS),
            "{path}: a wrong-secret flood got 429: {statuses:?}"
        );
        assert!(
            statuses.iter().all(|s| *s == StatusCode::FORBIDDEN),
            "{path}: every wrong secret is refused with 403: {statuses:?}"
        );
    }
    assert_eq!(*state.owner_user_id.read().await, Some(owner as i64), "no wrong secret reset the owner");

    // Right after the 120 wrong requests, the operator still gets in, on
    // status and on revoke-all, both of which were flooded above.
    let (status, body) = call(&door, "GET", "/api/operator/status", Some(SECRET), false, "").await;
    assert_eq!(status, StatusCode::OK, "status with the right secret after a flood: {body}");
    let (status, body) = call(&door, "POST", "/api/operator/revoke-all", Some(SECRET), false, "").await;
    assert_eq!(status, StatusCode::OK, "revoke-all with the right secret after a flood: {body}");
}

/// A secret long and random enough to carry no warning (38 characters).
fn strong_secret() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), &uuid::Uuid::new_v4().simple().to_string()[..6])
}

/// Owner's question T2, the warn default: a short secret or an example value
/// from the docs still opens the door, but the log says what to change, the
/// door's status reply carries the same warning, and the value is never
/// printed. A long random secret gets neither.
#[tokio::test]
async fn weak_operator_secret_starts_and_warns() {
    let strong = strong_secret();
    for (secret, weak) in [
        ("short-secret", true),
        ("<your-local-operator-secret>", true),
        (strong.as_str(), false),
    ] {
        let root = tempfile::tempdir().unwrap();
        let logs = root.path().join("logs");
        let mut command = self::command(root.path(), None);
        command.env("WABI_OPERATOR_SECRET", secret);
        let (mut server, _main, port, client) = start_command(root, command).await;
        let stderr = server.child.stderr.take().unwrap();
        let stderr = std::thread::spawn(move || std::io::read_to_string(stderr).unwrap_or_default());

        // The log is written by a background thread; wait for the ready line.
        let read_logs = || -> String {
            std::fs::read_dir(&logs)
                .map(|entries| {
                    entries
                        .filter_map(Result::ok)
                        .filter_map(|entry| std::fs::read_to_string(entry.path()).ok())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default()
        };
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut log = read_logs();
        while !log.contains("Server ready on") {
            assert!(Instant::now() < deadline, "the server never logged that it is ready");
            tokio::time::sleep(Duration::from_millis(100)).await;
            log = read_logs();
        }

        let response = client
            .get(format!("http://127.0.0.1:{port}/api/operator/status"))
            .header("x-operator-secret", secret)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK, "the door stays open");
        let raw = response.text().await.unwrap();
        assert!(!raw.contains(secret), "the status reply never prints the secret");
        let body: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(body["enabled"], true);

        // Still up after the status call.
        assert!(server.child.try_wait().unwrap().is_none(), "the server stays up");
        drop(server);
        let stderr = stderr.join().unwrap();
        let output = format!("{log}\n{stderr}");
        assert!(!output.contains(secret), "the log never prints the secret");
        if weak {
            for needle in ["WABI_OPERATOR_SECRET is weak", "openssl rand -hex 32", "docker compose up -d"] {
                assert!(log.contains(needle), "the log warns about a weak secret ({needle})");
                // `docker logs` and a terminal show stderr, not the log file.
                assert!(stderr.contains(needle), "stderr warns about a weak secret ({needle})");
            }
            assert_eq!(
                stderr.matches("WABI_OPERATOR_SECRET is weak").count(),
                1,
                "stderr warns once"
            );
            assert_eq!(log.matches("WABI_OPERATOR_SECRET is weak").count(), 1, "warned once");
            let warning = body["secretWarning"].as_str().expect("a secretWarning field");
            for needle in ["WABI_OPERATOR_SECRET is weak", "openssl rand -hex 32", "docker compose up -d"] {
                assert!(warning.contains(needle), "secretWarning says what to change ({needle})");
            }
        } else {
            assert!(!log.contains("WABI_OPERATOR_SECRET is weak"), "no warning for a strong secret");
            assert!(
                !stderr.contains("WABI_OPERATOR_SECRET is weak"),
                "no stderr warning for a strong secret"
            );
            assert!(body.get("secretWarning").is_none(), "no secretWarning for a strong secret");
            let mut keys = body.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
            keys.sort();
            assert_eq!(
                keys,
                ["enabled", "loopback_only", "owner_user_id"],
                "a strong secret leaves the reply unchanged"
            );
        }
    }
}
