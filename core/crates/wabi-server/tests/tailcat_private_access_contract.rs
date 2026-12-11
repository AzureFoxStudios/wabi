//! Tailcat private-access contract (docs/plans/2026-09-01-tailcat-private-access.md):
//! - enable/disable lifecycle against a mock listener binary: subprocess comes
//!   up, address blob captured, disable is an instant kill
//! - per-member keys: registration reaches the listener's --allow list;
//!   revocation removes it (hot bounce, no server restart)
//! - settings persist (auto-respawn intent survives restart)
//! - pipe-aware rate-limit keying: authenticated loopback IP buckets remain
//!   stable across connections; untrusted tags fall back to the peer IP
//! - admin gating on the HTTP surface

#[path = "fixtures/fake_program.rs"]
mod fake_program;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::util::ServiceExt;
use wabidb::engine::wabi_store::WabiStore;

use wabi_server::api::tailcat as api;
use wabi_server::config::{LoreAddonConfig, ServerConfig, ServerRole};
use wabi_server::state::AppState;

fn test_config(data_dir: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 45454,
        data_dir: data_dir.to_string_lossy().into_owned(),
        uploads_dir: data_dir.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "test-jwt-secret".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "node-test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data_dir
            .join("blacklist.txt")
            .to_string_lossy()
            .into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig {
            enabled: false,
            mode: "sidecar".into(),
            server_url: "lore://localhost:10000".into(),
            binary_path: "lore".into(),
            data_dir: "/var/wabi/lore".into(),
            default_blob_max_size_mb: 1024,
            auto_create_repos: true,
            recordings_channel_name: None,
        },
    }
}

/// Mock `tailcat`: `version` prints; `serve` records its args (so tests can
/// assert the allow-list) then writes a fake address blob and sleeps. It
/// also enforces tailcat's real CLI rule - flags must precede positional
/// args - so an arg-order regression fails here, not just in the field.
fn write_mock_binary(dir: &Path, args_log: &Path) -> PathBuf {
    let path = dir.join("tailcat-mock.sh");
    let script = format!(
        "#!/usr/bin/env bash\n\
if [ \"$1\" = \"version\" ]; then echo \"v0.4.0-mock\"; exit 0; fi\n\
if [ \"$1\" = \"serve\" ]; then\n\
  shift\n\
  seen_positional=0\n\
  for arg in \"$@\"; do\n\
    if [[ \"$arg\" == --* ]]; then\n\
      if [ \"$seen_positional\" = \"1\" ]; then\n\
        echo \"mock: flag after positional arg: $arg\" >&2\n\
        exit 1\n\
      fi\n\
    else\n\
      seen_positional=1\n\
    fi\n\
  done\n\
  echo \"$@\" >> \"{}\"\n\
  printf 'tcMOCKADDRESS1234567890' > \"$TAILCAT_ADDR_FILE\"\n\
  exec sleep 600\n\
fi\n\
exit 1\n",
        args_log.display()
    );
    fake_program::install_program(&path, script);
    path
}

async fn open(data_dir: &Path) -> (Arc<AppState>, i64, i64) {
    // Pre-seed pipe_port=0 (OS-assigned ephemeral) so the forwarder never
    // collides with real ports in CI.
    let tc_dir = data_dir.join("tailcat");
    std::fs::create_dir_all(&tc_dir).unwrap();
    std::fs::write(
        tc_dir.join("settings.json"),
        r#"{"enabled": false, "pipe_port": 0}"#,
    )
    .unwrap();
    let mut state = AppState::new(test_config(data_dir)).await.unwrap();
    // Signed HTTP fixtures must name actual active accounts.
    let owner = state
        .wdb
        .create_user("tailcat-owner", None, "unused")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("tailcat-member", None, "unused")
        .await
        .unwrap();
    state.config.admin_user_ids = vec![owner as i64];
    (Arc::new(state), owner as i64, member as i64)
}

async fn wait_for<F: Fn(&wabi_tailcat::StatusSnapshot) -> bool>(
    state: &Arc<AppState>,
    cond: F,
    what: &str,
) -> wabi_tailcat::StatusSnapshot {
    for _ in 0..50 {
        let snap = state.tailcat.status().await;
        if cond(&snap) {
            return snap;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("condition not met in time: {what}");
}

fn last_spawn_args(log: &Path) -> String {
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .next_back()
        .unwrap_or("")
        .to_string()
}

fn mint_token(secret: &str, sub: &str) -> String {
    let claims = serde_json::json!({
        "sub": sub,
        "username": "tester",
        "is_guest": false,
        "exp": 9999999999i64,
        "iat": 0,
        "jti": "test",
        "token_type": "access",
    });
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .unwrap()
}

#[tokio::test]
async fn enable_disable_lifecycle_and_allow_list() {
    let tmp = tempfile::tempdir().unwrap();
    let args_log = tmp.path().join("spawn-args.log");
    let mock = write_mock_binary(tmp.path(), &args_log);
    std::env::set_var("WABI_TAILCAT_BINARY", &mock);
    let data_dir = tmp.path().join("data");
    let (state, owner, member) = open(&data_dir).await;
    let normalized_member = state
        .wdb
        .create_user("tailcat-normalized-member", None, "unused")
        .await
        .unwrap() as i64;

    // Disabled by default: not running, no address, nothing spawned.
    let snap = state.tailcat.status().await;
    assert!(!snap.enabled && !snap.running, "must start disabled");
    assert!(!args_log.exists(), "no subprocess before enabling");

    // Zero allowed keys must never launch an unrestricted listener.
    state.tailcat.set_enabled(true, owner).await.unwrap();
    assert!(!state.tailcat.status().await.running);
    let initial = state
        .tailcat
        .register_key(
            owner,
            "nodekey:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            None,
        )
        .await
        .unwrap();
    // A registered device allows the listener to start.
    state.tailcat.set_enabled(true, owner).await.unwrap();
    let snap = wait_for(
        &state,
        |s| s.running && s.address.is_some(),
        "running+address after enable",
    )
    .await;
    assert_eq!(snap.address.as_deref(), Some("tcMOCKADDRESS1234567890"));
    assert_eq!(snap.binary_version.as_deref(), Some("v0.4.0-mock"));
    assert!(last_spawn_args(&args_log).contains(
        "--allow=nodekey:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    ));

    // Register a member key: the listener bounces with the key allow-listed.
    state
        .tailcat
        .register_key(
            member,
            "nodekey:7777777777777777777777777777777777777777777777777777777777777777".into(),
            Some("laptop".into()),
        )
        .await
        .unwrap();
    let mut allow_ok = false;
    for _ in 0..50 {
        if last_spawn_args(&args_log)
            .contains("nodekey:7777777777777777777777777777777777777777777777777777777777777777")
        {
            allow_ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(allow_ok, "allow-list must reach the listener args");

    // Raw (unprefixed) keys are normalized to nodekey: form.
    state
        .tailcat
        .register_key(
            normalized_member,
            "8888888888888888888888888888888888888888888888888888888888888888".into(),
            None,
        )
        .await
        .unwrap();
    let mut normalized = false;
    for _ in 0..50 {
        if last_spawn_args(&args_log)
            .contains("nodekey:8888888888888888888888888888888888888888888888888888888888888888")
        {
            normalized = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(normalized, "raw key must normalize to nodekey: form");

    // Revoke: the key disappears from subsequent spawns.
    let key_id = state
        .tailcat
        .keys()
        .iter()
        .find(|k| k.user_id == normalized_member)
        .map(|k| k.id.clone())
        .unwrap();
    state.tailcat.revoke_key(&key_id, owner).await.unwrap();
    let mut revoked = false;
    for _ in 0..50 {
        let args = last_spawn_args(&args_log);
        if args.contains("nodekey:7777777777777777777777777777777777777777777777777777777777777777")
            && !args.contains("8888888888888888888888888888888888888888888888888888888888888888")
        {
            revoked = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        revoked,
        "revocation must remove the key from the allow-list"
    );

    // Address for members: only for key holders while enabled (the revoke
    // bounce re-spawns the listener, so poll for the address to return).
    let mut addr_ok = false;
    for _ in 0..50 {
        if state.tailcat.address_for(member).await.is_some() {
            addr_ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(addr_ok, "key holder must receive the address after bounce");
    assert!(state.tailcat.address_for(99).await.is_none());

    // Device block cannot be bypassed by registering the same key again.
    state
        .tailcat
        .set_key_allowed(&initial.id, false, owner)
        .await
        .unwrap();
    let repeated = state
        .tailcat
        .register_key(
            owner,
            "nodekey:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            None,
        )
        .await
        .unwrap();
    assert!(!repeated.allowed);
    assert!(
        !state
            .tailcat
            .register_key(owner, "A".repeat(64), None)
            .await
            .unwrap()
            .allowed
    );
    assert!(state
        .tailcat
        .register_key(owner, "".into(), None)
        .await
        .is_err());
    assert!(state
        .tailcat
        .register_key(owner, "nodekey:".into(), None)
        .await
        .is_err());
    assert!(
        !state
            .tailcat
            .register_key(
                owner,
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
                None
            )
            .await
            .unwrap()
            .allowed,
        "prefix alias must not bypass a device block"
    );
    assert!(state.tailcat.address_for(owner).await.is_none());
    // Reserve a conflict: failed change must leave the saved port unchanged.
    let conflict = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let before = state.tailcat.pipe_port();
    assert!(state
        .tailcat
        .set_pipe_port(conflict.local_addr().unwrap().port(), owner)
        .await
        .is_err());
    assert_eq!(state.tailcat.pipe_port(), before);
    let available = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = available.local_addr().unwrap().port();
    drop(available);
    state.tailcat.set_pipe_port(port, owner).await.unwrap();
    assert_eq!(state.tailcat.pipe_port(), port);
    assert!(
        tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .is_ok()
    );
    assert!(state.tailcat.set_pipe_port(45454, owner).await.is_err());
    assert!(state.tailcat.set_pipe_port(0, owner).await.is_err());

    // Disable: instant kill.
    state.tailcat.set_enabled(false, owner).await.unwrap();
    let snap = wait_for(&state, |s| !s.running, "stopped after disable").await;
    assert!(!snap.enabled);
    assert!(snap.address.is_none());
    assert!(state.tailcat.address_for(member).await.is_none());

    // Persistence: the disable decision survives a "restart".
    let persisted = std::fs::read_to_string(data_dir.join("tailcat/settings.json")).unwrap();
    assert!(persisted.contains("\"enabled\": false"), "got: {persisted}");
    let audit = std::fs::read_to_string(data_dir.join("tailcat/audit.jsonl")).unwrap();
    assert!(audit.contains("\"action\":\"enable\""));
    assert!(audit.contains("\"action\":\"key-revoke\""));

    // Process shutdown reaps the listener without changing the saved choice.
    state.tailcat.set_enabled(true, owner).await.unwrap();
    wait_for(&state, |s| s.running, "running again before shutdown").await;
    state.tailcat.shutdown().await;
    let snap = state.tailcat.status().await;
    assert!(
        !snap.running,
        "shutdown waits for the owned listener to exit"
    );
    assert!(snap.enabled, "shutdown must preserve private-access intent");
    let persisted = std::fs::read_to_string(data_dir.join("tailcat/settings.json")).unwrap();
    assert!(persisted.contains("\"enabled\": true"));

    std::env::remove_var("WABI_TAILCAT_BINARY");
}

#[tokio::test]
async fn rate_limit_keying_is_stable_across_authenticated_pipe_connections() {
    let tmp = tempfile::tempdir().unwrap();
    let (state, _, _) = open(&tmp.path().join("data")).await;
    let peer: std::net::SocketAddr = "127.0.0.1:54321".parse().unwrap();

    // No headers: plain peer IP (public path unchanged).
    let key = state
        .tailcat
        .rate_limit_key(&axum::http::HeaderMap::new(), &peer);
    assert_eq!(key, "127.0.0.1");

    // Spoofed token (public client pretending to be the forwarder): ignored.
    let mut spoofed = axum::http::HeaderMap::new();
    spoofed.insert("x-wabi-pipe-auth", "forged".parse().unwrap());
    spoofed.insert("x-wabi-pipe-client", "127.0.0.1:1".parse().unwrap());
    let key = state.tailcat.rate_limit_key(&spoofed, &peer);
    assert_eq!(key, "127.0.0.1", "spoofed pipe headers must not be trusted");

    // A validated tag carries a socket address, not a remote member identity.
    // Its port changes whenever the same caller reconnects.
    let mut piped = axum::http::HeaderMap::new();
    piped.insert(
        "x-wabi-pipe-auth",
        state.tailcat.pipe_auth_token_for_tests().parse().unwrap(),
    );
    piped.insert("x-wabi-pipe-client", "127.0.0.1:41000".parse().unwrap());
    let key = state.tailcat.rate_limit_key(&piped, &peer);
    assert_eq!(key, "pipe:127.0.0.1");
    piped.insert("x-wabi-pipe-client", "127.0.0.1:41001".parse().unwrap());
    assert_eq!(state.tailcat.rate_limit_key(&piped, &peer), key);

    // Only the loopback forwarder may authenticate this tag.
    let public_peer = "198.51.100.4:41000".parse().unwrap();
    assert_eq!(
        state.tailcat.rate_limit_key(&piped, &public_peer),
        "198.51.100.4"
    );
    piped.insert("x-wabi-pipe-client", "caller-controlled".parse().unwrap());
    assert_eq!(state.tailcat.rate_limit_key(&piped, &peer), "127.0.0.1");
    piped.remove("x-wabi-pipe-client");
    assert_eq!(state.tailcat.rate_limit_key(&piped, &peer), "127.0.0.1");
}

#[tokio::test]
async fn fresh_forwarder_connections_cannot_reset_guest_creation_allowance() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let tmp = tempfile::tempdir().unwrap();
    let (state, _, _) = open(&tmp.path().join("data")).await;
    // Guest access is off until the owner turns it on (question 1).
    std::fs::write(
        tmp.path().join("data").join("admin_policies.json"),
        br#"{"auth_policy":{"mode":"open","allowGuest":true,"allowRegister":true,"emailVerifyRequired":false}}"#,
    )
    .unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    let authority = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let authority_addr = authority.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(
            authority,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pipe_addr = listener.local_addr().unwrap();
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    let forwarder = tokio::spawn(wabi_tailcat::forwarder::run_listener(
        listener,
        authority_addr,
        state.tailcat.pipe_auth_token_for_tests().to_owned(),
        shutdown,
    ));

    let mut source_ports = std::collections::HashSet::new();
    for attempt in 0..6 {
        let mut connection = tokio::net::TcpStream::connect(pipe_addr).await.unwrap();
        source_ports.insert(connection.local_addr().unwrap().port());
        let body = format!(r#"{{"username":"pipe-guest-{attempt}"}}"#);
        let request = format!(
            "POST /auth/guest HTTP/1.1\r\nHost: {pipe_addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nx-wabi-pipe-auth: forged\r\nx-wabi-pipe-client: 198.51.100.{}:1\r\n\r\n{body}",
            body.len(),
            attempt + 1,
        );
        connection.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        tokio::time::timeout(
            Duration::from_secs(5),
            connection.read_to_end(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        let status = std::str::from_utf8(&response)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        assert_eq!(status, if attempt < 5 { "200" } else { "403" });
    }
    assert!(source_ports.len() > 1, "exercise actual source-port churn");
    let limiter = state.guest_rate_limiter.read().await;
    assert_eq!(limiter.len(), 1);
    assert_eq!(limiter["pipe:127.0.0.1"].0, 6);
    drop(limiter);

    stop.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(2), forwarder)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn http_surface_admin_gating_and_member_connect() {
    let tmp = tempfile::tempdir().unwrap();
    let (state, owner, member) = open(&tmp.path().join("data")).await;
    let secret = state.config.jwt_secret.clone();
    let app: axum::Router = api::routes(state.clone()).with_state(state.clone());

    // Unauthenticated status: rejected.
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/status")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    // Non-admin: forbidden even with a valid token.
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/status")
                .header(
                    "authorization",
                    format!("Bearer {}", mint_token(&secret, &member.to_string())),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);

    // Admin: 200.
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/status")
                .header(
                    "authorization",
                    format!("Bearer {}", mint_token(&secret, &owner.to_string())),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);

    // Populated admin views must match the browser contract without changing JSON storage.
    state
        .tailcat
        .register_key(member, "7".repeat(64), Some("Field laptop".into()))
        .await
        .unwrap();
    for path in ["/status", "/keys"] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(
                        "authorization",
                        format!("Bearer {}", mint_token(&secret, &owner.to_string())),
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let key = &value["keys"][0];
        assert_eq!(key["userId"], member);
        assert!(key["publicKey"]
            .as_str()
            .unwrap()
            .ends_with(&"7".repeat(64)));
        assert!(key["createdAt"].is_string());
        assert_eq!(key["allowed"], true);
        assert!(key.get("public_key").is_none());
    }

    // Enable without confirm body: refused (cognitive-friction contract).
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/enable")
                .header(
                    "authorization",
                    format!("Bearer {}", mint_token(&secret, &owner.to_string())),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::BAD_REQUEST);

    // Member connect info: authenticated, but no address while disabled.
    let unregistered = state
        .wdb
        .create_user("tailcat-no-device", None, "unused")
        .await
        .unwrap();
    let res = app
        .oneshot(
            Request::builder()
                .uri("/connect")
                .header(
                    "authorization",
                    format!("Bearer {}", mint_token(&secret, &unregistered.to_string())),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["enabled"], false);
    assert_eq!(json["registered"], false);
    assert!(json["address"].is_null());
}

/// Even authentic transport tagging does not grant an account or admin role.
#[tokio::test]
async fn valid_pipe_tag_never_grants_account_or_admin_authorization() {
    let tmp = tempfile::tempdir().unwrap();
    let (state, _, member) = open(&tmp.path().join("data")).await;
    let app: axum::Router = api::routes(state.clone()).with_state(state.clone());
    let token = state.tailcat.pipe_auth_token_for_tests();
    let routes = [
        ("GET", "/status", "{}"),
        ("GET", "/keys", "{}"),
        ("POST", "/enable", r#"{"confirm":true}"#),
        ("POST", "/disable", "{}"),
        ("PUT", "/port", r#"{"pipePort":45678}"#),
        ("PUT", "/keys/test/access", r#"{"allowed":true}"#),
        ("DELETE", "/keys/test", "{}"),
    ];
    for (method, path, body) in routes {
        for authenticated in [false, true] {
            let mut request = Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("x-wabi-pipe-auth", token)
                .header("x-wabi-pipe-client", "127.0.0.1:41000");
            if authenticated {
                request = request.header(
                    "authorization",
                    format!(
                        "Bearer {}",
                        mint_token(&state.config.jwt_secret, &member.to_string())
                    ),
                );
            }
            let response = app
                .clone()
                .oneshot(request.body(Body::from(body)).unwrap())
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                if authenticated {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::UNAUTHORIZED
                },
                "{method} {path}, authenticated={authenticated}"
            );
        }
    }
    let response = app
        .oneshot(
            Request::builder()
                .uri("/connect")
                .header("x-wabi-pipe-auth", token)
                .header("x-wabi-pipe-client", "127.0.0.1:41000")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

/// The audit tail (who changed the pipe, which keys were revoked) is admin-only:
/// a valid pipe tag alone and an ordinary member are refused without any entries.
#[tokio::test]
async fn audit_tail_is_admin_only_even_with_a_valid_pipe_tag() {
    let tmp = tempfile::tempdir().unwrap();
    let (state, owner, member) = open(&tmp.path().join("data")).await;
    let app: axum::Router = api::routes(state.clone()).with_state(state.clone());
    let token = state.tailcat.pipe_auth_token_for_tests();
    let owner_bearer = format!(
        "Bearer {}",
        mint_token(&state.config.jwt_secret, &owner.to_string())
    );
    let member_bearer = format!(
        "Bearer {}",
        mint_token(&state.config.jwt_secret, &member.to_string())
    );
    // Seed one audited admin action so a leak would have something to show.
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/disable")
                .header("authorization", &owner_bearer)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!state.tailcat.audit_tail(50).is_empty());

    for (bearer, expected) in [
        (None, StatusCode::UNAUTHORIZED),
        (Some(&member_bearer), StatusCode::FORBIDDEN),
    ] {
        let mut request = Request::builder()
            .uri("/audit")
            .header("x-wabi-pipe-auth", token)
            .header("x-wabi-pipe-client", "127.0.0.1:41000");
        if let Some(bearer) = bearer {
            request = request.header("authorization", bearer);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "bearer={bearer:?}");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(!text.contains("entries"), "refused audit leaked: {text}");
        assert!(!text.contains("\"disable\""), "refused audit leaked: {text}");
    }

    let response = app
        .oneshot(
            Request::builder()
                .uri("/audit")
                .header("authorization", &owner_bearer)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let entries = json["entries"].as_array().expect("entries array");
    assert!(entries
        .iter()
        .any(|e| e["action"] == "disable" && e["actor"] == owner));
}

/// Answer 13 (owner, 2026-12-11): private access is for registered members
/// only. A guest or a bot may not register a device key, and is refused the
/// whole connection-info answer, even for a key it registered before the rule.
#[tokio::test]
async fn private_access_refuses_guest_and_bot_auth_users() {
    use wabidb::engine::wabi_store::WabiStore;
    let tmp = tempfile::tempdir().unwrap();
    let (state, _, _) = open(tmp.path()).await;
    let bot_id = state
        .wdb
        .create_user("enrollment-bot", None, "unused")
        .await
        .unwrap();
    let (bot_token, _) = state.bot_registry.create(bot_id).await.unwrap();
    let guest_id = state.wdb.create_user("guest", None, "").await.unwrap();
    let mint = |sub: u64, is_guest: bool, jti: &str| {
        let claims = serde_json::json!({
            "sub": sub.to_string(), "username": "guest", "is_guest": is_guest,
            "exp": 9999999999i64, "iat": 0, "jti": jti, "token_type": "access"
        });
        jsonwebtoken::encode(
            &jsonwebtoken::Header::default(),
            &claims,
            &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        )
        .unwrap()
    };
    let guest_token = mint(guest_id, true, "guest-enrollment");
    // A token that does not say "guest" for a password-less (guest) row is
    // still refused: the account row decides, not only the claim.
    let unflagged_guest_token = mint(guest_id, false, "guest-unflagged");
    let app = api::routes(state.clone()).with_state(state.clone());
    let refused = [
        (format!("Bearer {guest_token}"), 'a', guest_id as i64),
        (format!("Bearer {unflagged_guest_token}"), 'c', guest_id as i64),
        (format!("Bot {bot_token}"), 'b', bot_id as i64),
    ];
    for (credential, digit, user_id) in &refused {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/keys")
                    .header("authorization", credential)
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({"publicKey": digit.to_string().repeat(64)}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(!state.tailcat.keys().iter().any(|k| k.user_id == *user_id));
    }
    assert!(
        !state.tailcat.status().await.enabled,
        "enrollment alone does not enable transport"
    );

    // (a) Keys a guest or a bot registered before the rule do not open
    // /connect: the whole answer is refused, not only the address.
    state
        .tailcat
        .register_key(guest_id as i64, "d".repeat(64), None)
        .await
        .unwrap();
    state
        .tailcat
        .register_key(bot_id as i64, "e".repeat(64), None)
        .await
        .unwrap();
    for (credential, _, _) in &refused {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/connect")
                    .header("authorization", credential)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(!text.contains("address"), "refusal leaks address: {text}");
        assert!(!text.contains("pipePort"), "refusal leaks pipePort: {text}");
    }

    // (b) A registered member still registers a key, allowed at once.
    let member_id = state
        .wdb
        .create_user("registered-member", None, "member-password-hash")
        .await
        .unwrap();
    let member_token = mint(member_id, false, "member-enrollment");
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/keys")
                .header("authorization", format!("Bearer {member_token}"))
                .header("content-type", "application/json")
                .body(Body::from(
                    serde_json::json!({"publicKey": "f".repeat(64)}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(state
        .tailcat
        .keys()
        .iter()
        .any(|k| k.user_id == member_id as i64 && k.allowed));
}

/// Revoking, blocking or re-allowing a device key is a staff power on the
/// key's owner: a non-owner admin may not touch the server owner's key or a
/// peer admin's, and may not lift a block on its own key, while it still
/// manages a member's keys and revokes or blocks its own, and the owner
/// manages anyone's.
#[tokio::test]
async fn device_key_admin_actions_reach_only_keys_of_lower_rank() {
    let tmp = tempfile::tempdir().unwrap();
    let (state, owner, member) = open(&tmp.path().join("data")).await;
    *state.owner_user_id.write().await = Some(owner);
    let admin = state.wdb.create_user("tailcat-admin", None, "unused").await.unwrap() as i64;
    let peer = state.wdb.create_user("tailcat-peer-admin", None, "unused").await.unwrap() as i64;
    for uid in [admin, peer] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &serde_json::json!({
                    "userId": uid, "workspaceId": "default-workspace",
                    "role": "Admin", "assignedBy": owner,
                }),
            )
            .await
            .unwrap();
    }
    assert!(state.is_owner(owner).await);
    assert!(state.is_admin(admin).await && !state.is_owner(admin).await);
    assert!(state.is_admin(peer).await);
    let secret = state.config.jwt_secret.clone();
    let app: axum::Router = api::routes(state.clone()).with_state(state.clone());

    let mut ids = std::collections::HashMap::new();
    for (uid, digit) in [(owner, "1"), (peer, "2"), (member, "3"), (admin, "4")] {
        let record = state
            .tailcat
            .register_key(uid, digit.repeat(64), None)
            .await
            .unwrap();
        ids.insert(uid, record.id);
    }
    let send = |method: &'static str, path: String, actor: i64, body: Option<bool>| {
        let app = app.clone();
        let token = mint_token(&secret, &actor.to_string());
        async move {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", format!("Bearer {token}"));
            let request = match body {
                Some(allowed) => request
                    .header("content-type", "application/json")
                    .body(Body::from(serde_json::json!({ "allowed": allowed }).to_string())),
                None => request.body(Body::empty()),
            };
            app.oneshot(request.unwrap()).await.unwrap().status()
        }
    };
    let allowed = |uid: i64| {
        state
            .tailcat
            .keys()
            .iter()
            .find(|k| k.user_id == uid)
            .map(|k| k.allowed)
    };

    // The owner blocks the peer admin's key.
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&peer]), owner, Some(false)).await,
        StatusCode::OK
    );
    // The admin blocks its own key.
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&admin]), admin, Some(false)).await,
        StatusCode::OK
    );

    let keys_before = serde_json::to_string(&state.tailcat.keys()).unwrap();
    let audit_before = state.tailcat.audit_tail(1000).len();
    let mut accepted = Vec::new();
    for (method, path, body, label) in [
        ("PUT", format!("/keys/{}/access", ids[&owner]), Some(false), "admin blocks the owner's key"),
        ("PUT", format!("/keys/{}/access", ids[&peer]), Some(false), "admin blocks a peer admin's key"),
        ("PUT", format!("/keys/{}/access", ids[&peer]), Some(true), "admin re-allows a peer admin's key the owner blocked"),
        ("PUT", format!("/keys/{}/access", ids[&admin]), Some(true), "admin re-allows its own blocked key"),
        ("DELETE", format!("/keys/{}", ids[&admin]), None, "admin forgets its own blocked key"),
        ("DELETE", format!("/keys/{}", ids[&owner]), None, "admin revokes the owner's key"),
        ("DELETE", format!("/keys/{}", ids[&peer]), None, "admin revokes a peer admin's key"),
    ] {
        let status = send(method, path, admin, body).await;
        if status != StatusCode::FORBIDDEN {
            accepted.push(format!("{label}: {status}"));
        }
    }
    assert!(accepted.is_empty(), "must be refused: {accepted:?}");
    assert_eq!(
        serde_json::to_string(&state.tailcat.keys()).unwrap(),
        keys_before,
        "a refused key change writes nothing"
    );
    assert_eq!(
        state.tailcat.audit_tail(1000).len(),
        audit_before,
        "a refused key change is not audited"
    );
    assert_eq!(allowed(owner), Some(true));
    assert_eq!(allowed(peer), Some(false));
    assert_eq!(allowed(admin), Some(false));

    // A higher rank on a lower one, an account on itself, and the owner on
    // anyone still work.
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&member]), admin, Some(false)).await,
        StatusCode::OK,
        "admin blocks a member's key"
    );
    assert_eq!(allowed(member), Some(false));
    assert_eq!(
        send("DELETE", format!("/keys/{}", ids[&member]), admin, None).await,
        StatusCode::OK,
        "admin revokes a member's key"
    );
    assert_eq!(allowed(member), None);
    // Forgetting its own blocked key and registering it again would lift
    // the block, so the admin's block stays until the owner lifts it.
    let again = state.tailcat.register_key(admin, "4".repeat(64), None).await.unwrap();
    assert!(!again.allowed, "re-registering a blocked device stays blocked");
    assert_eq!(allowed(admin), Some(false));
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&admin]), owner, Some(true)).await,
        StatusCode::OK,
        "the owner re-allows the admin's key"
    );
    assert_eq!(
        send("DELETE", format!("/keys/{}", ids[&admin]), admin, None).await,
        StatusCode::OK,
        "admin revokes its own allowed key"
    );
    assert_eq!(allowed(admin), None);
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&peer]), owner, Some(true)).await,
        StatusCode::OK,
        "the owner re-allows a peer admin's key"
    );
    assert_eq!(allowed(peer), Some(true));
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&owner]), owner, Some(false)).await,
        StatusCode::OK,
        "the owner blocks its own key"
    );
    assert_eq!(
        send("PUT", format!("/keys/{}/access", ids[&owner]), owner, Some(true)).await,
        StatusCode::OK,
        "the owner re-allows its own key"
    );
    assert_eq!(allowed(owner), Some(true));
}

/// A key another account already holds is refused with one plain 409, the
/// same body whoever holds it (member, guest, bot, blocked copy), naming no
/// account; nothing is taken over; a malformed key is still a 400; the
/// holder re-registering its own key still succeeds.
#[tokio::test]
async fn held_device_key_refusal_is_one_plain_conflict() {
    use wabidb::engine::wabi_store::WabiStore;
    let tmp = tempfile::tempdir().unwrap();
    let (state, owner, member_a) = open(tmp.path()).await;
    let member_c = state
        .wdb
        .create_user("tailcat-c", None, "unused")
        .await
        .unwrap() as i64;
    let guest = state
        .wdb
        .create_user("tailcat-guest", None, "")
        .await
        .unwrap() as i64;
    let bot = state
        .wdb
        .create_user("tailcat-bot", None, "unused")
        .await
        .unwrap();
    state.bot_registry.create(bot).await.unwrap();
    let bot = bot as i64;

    let seeded = [("5", member_a), ("6", guest), ("7", bot), ("8", member_a)];
    let mut blocked_id = String::new();
    for (digit, holder) in seeded {
        let record = state
            .tailcat
            .register_key(holder, digit.repeat(64), None)
            .await
            .unwrap();
        if digit == "8" {
            blocked_id = record.id;
        }
    }
    state
        .tailcat
        .set_key_allowed(&blocked_id, false, owner)
        .await
        .unwrap();

    let secret = state.config.jwt_secret.clone();
    let app = api::routes(state.clone()).with_state(state.clone());
    let post = |user: i64, key: String| {
        let app = app.clone();
        let token = mint_token(&secret, &user.to_string());
        async move {
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/keys")
                        .header("authorization", format!("Bearer {token}"))
                        .header("content-type", "application/json")
                        .body(Body::from(
                            serde_json::json!({"publicKey": key}).to_string(),
                        ))
                        .unwrap(),
                )
                .await
                .unwrap();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, body)
        }
    };

    // (a) A key a member holds: 409 with the plain message, no account id.
    let (status, first) = post(member_c, "5".repeat(64)).await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "{}",
        String::from_utf8_lossy(&first)
    );
    let json: serde_json::Value = serde_json::from_slice(&first).unwrap();
    assert_eq!(json["error"], wabi_tailcat::DEVICE_KEY_HELD);
    assert_eq!(json["type"], "Conflict");
    assert!(!json["error"]
        .as_str()
        .unwrap()
        .contains(&member_a.to_string()));

    // (b) Guest, bot and blocked-copy holders give the very same body.
    for digit in ["6", "7", "8"] {
        let (status, body) = post(member_c, digit.repeat(64)).await;
        assert_eq!(status, StatusCode::CONFLICT, "holder of {digit}");
        assert_eq!(body, first, "holder of {digit} is told apart");
    }

    // (c) Nothing was taken over: one record per key, original holder.
    let stored: Vec<serde_json::Value> = serde_json::from_slice(
        &std::fs::read(tmp.path().join("tailcat").join("keys.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(stored.len(), seeded.len());
    for (digit, holder) in seeded {
        let matching: Vec<_> = stored
            .iter()
            .filter(|k| {
                k["public_key"]
                    .as_str()
                    .unwrap()
                    .ends_with(&digit.repeat(64))
            })
            .collect();
        assert_eq!(matching.len(), 1, "key {digit}");
        assert_eq!(matching[0]["user_id"], holder, "key {digit}");
    }

    // (d) A malformed key is still a 400.
    let (status, _) = post(member_c, "zz".into()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // (e) The holder re-registering its own key still succeeds.
    let (status, body) = post(member_a, "5".repeat(64)).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
}
