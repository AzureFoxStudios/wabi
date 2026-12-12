//! Real HTTP configuration/authentication contract for optional TURN support.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha1::Sha1;
use sha2::digest::KeyInit;
use std::{path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const TURN_SECRET: &str = "turn-runtime-contract-hmac-secret-only";

async fn server(
    path: &Path,
    enabled: bool,
    uri: Option<&str>,
    secret: Option<&str>,
) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "turn-runtime-contract-account-secret-only".into(),
            turn_enabled: enabled,
            turn_uri: uri.map(str::to_owned),
            turn_secret: secret.map(str::to_owned),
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

fn token(
    state: &AppState,
    uid: u64,
    guest: bool,
    kind: &str,
    stepup: bool,
    wrong_signature: bool,
) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("turn-{uid}"),
            is_guest: guest,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup,
            token_type: kind.into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(if wrong_signature {
            b"wrong-account-key"
        } else {
            state.config.jwt_secret.as_bytes()
        }),
    )
    .unwrap()
}

fn router(state: &Arc<AppState>) -> Router {
    Router::new()
        .nest("/api", create_api_router(state.clone()))
        .with_state(state.clone())
}

async fn get(app: &Router, path: &str, bearer: Option<&str>) -> (StatusCode, Value) {
    let mut request = Request::get(path);
    if let Some(token) = bearer {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let body = serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap())
        .unwrap();
    (status, body)
}

#[tokio::test]
async fn runtime_and_credentials_share_actual_endpoint_and_hmac_for_registered_and_guest_accounts()
{
    for (uri, host, port, tls) in [
        ("turn.example:3478", "turn.example", 3478, false),
        ("turn://192.0.2.5:4910", "192.0.2.5", 4910, false),
        ("turns:[2001:db8::5]:443", "[2001:db8::5]", 443, true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path(), true, Some(uri), Some(TURN_SECRET)).await;
        let member = state
            .wdb
            .create_user("turn-member", None, "test-hash")
            .await
            .unwrap();
        let guest = state.wdb.create_user("turn-guest", None, "").await.unwrap();
        let app = router(&state);
        let before = state.wdb.engine().projection_state().applied_commit_seq();
        let (status, runtime) = get(&app, "/api/media/runtime", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            runtime["media"]["turn"],
            serde_json::json!({"configured":true,"server":null,"port":null,"useTurns":tls})
        );
        assert!(!runtime.to_string().contains(TURN_SECRET));
        assert!(!runtime.to_string().contains(host));
        for (uid, is_guest) in [(member, false), (guest, true)] {
            let now = chrono::Utc::now().timestamp() as u64;
            let bearer = token(&state, uid, is_guest, "access", false, false);
            let (status, body) = get(&app, "/api/media/turn-credentials", Some(&bearer)).await;
            assert_eq!(status, StatusCode::OK);
            let turn = &body["turn"];
            assert_eq!(turn["server"], host);
            assert_eq!(turn["port"], port);
            assert_eq!(turn["useTurns"], tls);
            assert_eq!(turn["source"], "origin");
            assert!(turn["relayId"].is_null());
            let expiry = turn["expiresAt"].as_u64().unwrap();
            assert!(
                (now + 86400..=chrono::Utc::now().timestamp() as u64 + 86400).contains(&expiry)
            );
            let username = turn["username"].as_str().unwrap();
            assert_eq!(username, format!("{expiry}:{uid}"));
            // Validate the actual API output against coturn's REST HMAC
            // contract, not against another JSON field or a fixed placeholder.
            let mut mac = Hmac::<Sha1>::new_from_slice(TURN_SECRET.as_bytes()).unwrap();
            mac.update(username.as_bytes());
            let password = STANDARD
                .decode(turn["credential"].as_str().unwrap())
                .unwrap();
            mac.verify_slice(&password).unwrap();
            let mut wrong_key = Hmac::<Sha1>::new_from_slice(b"wrong-turn-hmac-key").unwrap();
            wrong_key.update(username.as_bytes());
            assert!(wrong_key.verify_slice(&password).is_err());
            assert!(!body.to_string().contains(TURN_SECRET));
        }
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            before,
            "credentials are ephemeral, not a parallel database write"
        );
    }
}

/// Owner answer 14: the call relay's host and port are hidden until sign-in.
/// Callers who are not signed in, bots and bad tokens still learn whether the
/// relay is set up and whether it uses TLS; members and guests get the address.
#[tokio::test]
async fn runtime_names_the_relay_address_only_to_signed_in_people() {
    for (uri, host, port, tls) in [
        ("turn.example:3478", "turn.example", 3478, false),
        ("turn://192.0.2.5:4910", "192.0.2.5", 4910, false),
        ("turns:[2001:db8::5]:443", "[2001:db8::5]", 443, true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path(), true, Some(uri), Some(TURN_SECRET)).await;
        let member = state
            .wdb
            .create_user("turn-member", None, "test-hash")
            .await
            .unwrap();
        let guest = state.wdb.create_user("turn-guest", None, "").await.unwrap();
        let bot = state
            .wdb
            .create_user("turn_runtime_bot", None, "dummy-bot-hash")
            .await
            .unwrap();
        let (bot_opaque, _) = state.bot_registry.create(bot).await.unwrap();
        let app = router(&state);

        let hidden =
            serde_json::json!({"configured":true,"server":null,"port":null,"useTurns":tls});
        let shown = serde_json::json!({"configured":true,"server":host,"port":port,"useTurns":tls});

        let bad_bearer = format!(
            "Bearer {}",
            token(&state, member, false, "access", false, true)
        );
        let bot_credential = format!("Bot {bot_opaque}");
        for (who, credential) in [
            ("anonymous", None),
            ("bot", Some(bot_credential.as_str())),
            ("wrong-key token", Some(bad_bearer.as_str())),
        ] {
            let (status, body) = match credential {
                Some(authorization) => call(&app, "GET", "/api/media/runtime", authorization).await,
                None => {
                    let (status, body) = get(&app, "/api/media/runtime", None).await;
                    (status, body.to_string())
                }
            };
            assert_eq!(status, StatusCode::OK, "{uri} {who}: {body}");
            let runtime: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(runtime["media"]["turn"], hidden, "{uri} {who}: {body}");
            assert!(!body.contains(host), "{uri} {who}: {body}");
            assert!(!body.contains(TURN_SECRET));
        }

        for (who, uid, is_guest) in [("member", member, false), ("guest", guest, true)] {
            let bearer = token(&state, uid, is_guest, "access", false, false);
            let (status, runtime) = get(&app, "/api/media/runtime", Some(&bearer)).await;
            assert_eq!(status, StatusCode::OK, "{uri} {who}: {runtime}");
            assert_eq!(runtime["media"]["turn"], shown, "{uri} {who}: {runtime}");
            assert!(!runtime.to_string().contains(TURN_SECRET));
        }
    }
}

#[tokio::test]
async fn disabled_or_incomplete_turn_never_advertises_a_working_configuration() {
    for (enabled, uri, secret) in [
        (false, None, None),
        (true, Some("turn.example"), None),
        (true, Some("turn:host:invalid"), Some(TURN_SECRET)),
        (true, None, Some(TURN_SECRET)),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path(), enabled, uri, secret).await;
        let uid = state
            .wdb
            .create_user("turn-member", None, "test-hash")
            .await
            .unwrap();
        let bearer = token(&state, uid, false, "access", false, false);
        let app = router(&state);
        let (_, runtime) = get(&app, "/api/media/runtime", None).await;
        assert_eq!(
            runtime["media"]["turn"],
            serde_json::json!({"configured":false,"server":null,"port":null,"useTurns":false})
        );
        let (status, body) = get(&app, "/api/media/turn-credentials", Some(&bearer)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.get("turn").is_none());
        assert!(!body.to_string().contains(TURN_SECRET));
    }
}

#[tokio::test]
async fn credentials_require_current_account_access_not_missing_wrong_kind_or_revoked_proofs() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path(), true, Some("turn.example"), Some(TURN_SECRET)).await;
    let uid = state
        .wdb
        .create_user("turn-member", None, "test-hash")
        .await
        .unwrap();
    let app = router(&state);
    assert_eq!(
        get(&app, "/api/media/turn-credentials", None).await.0,
        StatusCode::UNAUTHORIZED
    );
    for bearer in [
        "invalid-account-token".into(),
        token(&state, uid, false, "access", false, true),
        token(&state, uid, false, "refresh", false, false),
        token(&state, uid, false, "access", true, false),
    ] {
        let (status, body) = get(&app, "/api/media/turn-credentials", Some(&bearer)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(body.get("turn").is_none());
    }
    let bearer = token(&state, uid, false, "access", false, false);
    state.revoke_user(uid as i64).await.unwrap();
    let (status, body) = get(&app, "/api/media/turn-credentials", Some(&bearer)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(body.get("turn").is_none());
}

#[test]
fn coturn_template_uses_rest_auth_and_only_allocates_published_relay_ports() {
    let template = include_str!("../../../../turn-server/turnserver.conf.template");
    let directives: Vec<_> = template
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('#'))
        .collect();
    assert!(directives.contains(&"use-auth-secret"));
    assert!(directives.contains(&"static-auth-secret=${TURN_HMAC_KEY}"));
    assert!(
        !directives.contains(&"oauth"),
        "REST HMAC credentials do not use the OAuth test-key mechanism"
    );
    assert!(directives.contains(&"min-port=49160"));
    assert!(directives.contains(&"max-port=49200"));
    let compose = include_str!("../../../../docker-compose.yml");
    let dockerfile = include_str!("../../../../turn-server/Dockerfile");
    assert!(compose.contains("49160-49200:49160-49200/udp"));
    assert!(dockerfile.contains("49160-49200/udp"));
}

#[test]
fn coturn_renderer_requires_an_explicit_ip_and_rejects_config_injection_before_overwrite() {
    // Exercise the exact Python embedded in the entrypoint against temporary
    // paths, without Docker, live credentials or process-global environment edits.
    let entrypoint = include_str!("../../../../turn-server/docker-entrypoint.sh");
    let script = entrypoint
        .split_once("<<'PYCODE'\n")
        .unwrap()
        .1
        .split_once("\nPYCODE")
        .unwrap()
        .0;
    let dir = tempfile::tempdir().unwrap();
    let template = dir.path().join("template");
    let output = dir.path().join("output");
    std::fs::write(
        &template,
        include_str!("../../../../turn-server/turnserver.conf.template"),
    )
    .unwrap();
    for (ip, realm, secret, valid) in [
        (Some("192.0.2.5"), "turn.example", TURN_SECRET, true),
        (
            Some("192.0.2.5/172.19.0.2"),
            "turn.example",
            TURN_SECRET,
            true,
        ),
        (Some("2001:db8::5"), "turn.example", TURN_SECRET, true),
        (None, "turn.example", TURN_SECRET, false),
        (Some("0.0.0.0"), "turn.example", TURN_SECRET, false),
        (Some("turn.example"), "turn.example", TURN_SECRET, false),
        (Some("192.0.2.5/::1"), "turn.example", TURN_SECRET, false),
        (
            Some("192.0.2.5\nno-auth"),
            "turn.example",
            TURN_SECRET,
            false,
        ),
        (
            Some("192.0.2.5"),
            "turn.example\nno-auth",
            TURN_SECRET,
            false,
        ),
        (
            Some("192.0.2.5"),
            "turn.example",
            "private-secret-canary\nno-auth",
            false,
        ),
        (Some("192.0.2.5"), "turn.example", "", false),
    ] {
        std::fs::write(&output, "retained-config").unwrap();
        let mut command = std::process::Command::new("python3");
        command
            .arg("-c")
            .arg(script)
            .arg(&template)
            .arg(&output)
            .env_clear()
            .env("TURN_REALM", realm)
            .env("TURN_HMAC_KEY", secret);
        if let Some(ip) = ip {
            command.env("TURN_EXTERNAL_IP", ip);
        }
        let result = command
            .output()
            .expect("python3 is required to verify the coturn image's existing renderer");
        assert_eq!(result.status.success(), valid);
        assert!(
            result.stdout.is_empty(),
            "renderer never prints generated credentials"
        );
        assert!(!String::from_utf8_lossy(&result.stderr).contains("private-secret-canary"));
        let rendered = std::fs::read_to_string(&output).unwrap();
        if valid {
            assert!(rendered.contains(&format!("external-ip={}\n", ip.unwrap())));
            assert!(rendered.contains("min-port=49160\nmax-port=49200"));
            assert!(!rendered.contains("${"));
        } else {
            assert_eq!(
                rendered, "retained-config",
                "invalid settings must not overwrite the last generated file"
            );
        }
    }
}

/// The bundled relay must not carry a relay password holder's traffic into
/// the machine's own network, Docker's network or cloud metadata. Only the
/// person running the machine may open chosen private ranges, through
/// TURN_ALLOWED_PEER_IPS, and a bad value keeps the last good file.
#[test]
fn coturn_relay_refuses_private_and_internal_peers_unless_listed() {
    const DENIED: [&str; 8] = [
        "denied-peer-ip=10.0.0.0-10.255.255.255",
        "denied-peer-ip=172.16.0.0-172.31.255.255",
        "denied-peer-ip=192.168.0.0-192.168.255.255",
        "denied-peer-ip=100.64.0.0-100.127.255.255",
        "denied-peer-ip=169.254.0.0-169.254.255.255",
        "denied-peer-ip=127.0.0.0-127.255.255.255",
        "denied-peer-ip=::1",
        "denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    ];
    fn directives(text: &str) -> Vec<String> {
        text.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(str::to_owned)
            .collect()
    }
    fn assert_refusing(lines: &[String]) {
        for required in ["no-tcp-relay", "no-multicast-peers"]
            .into_iter()
            .chain(DENIED)
        {
            assert!(
                lines.iter().any(|line| line == required),
                "missing `{required}`"
            );
        }
    }
    fn allowed(lines: &[String]) -> Vec<String> {
        lines
            .iter()
            .filter(|line| line.starts_with("allowed-peer-ip"))
            .cloned()
            .collect()
    }

    let template = include_str!("../../../../turn-server/turnserver.conf.template");
    let template_lines = directives(template);
    assert_refusing(&template_lines);
    assert!(allowed(&template_lines).is_empty());

    let entrypoint = include_str!("../../../../turn-server/docker-entrypoint.sh");
    let script = entrypoint
        .split_once("<<'PYCODE'\n")
        .unwrap()
        .1
        .split_once("\nPYCODE")
        .unwrap()
        .0;
    let dir = tempfile::tempdir().unwrap();
    let template_path = dir.path().join("template");
    let output = dir.path().join("output");
    std::fs::write(&template_path, template).unwrap();
    let run = |allowed_peers: Option<&str>| {
        std::fs::write(&output, "retained-config").unwrap();
        let mut command = std::process::Command::new("python3");
        command
            .arg("-c")
            .arg(script)
            .arg(&template_path)
            .arg(&output)
            .env_clear()
            .env("TURN_EXTERNAL_IP", "192.0.2.5")
            .env("TURN_REALM", "turn.example")
            .env("TURN_HMAC_KEY", TURN_SECRET);
        if let Some(value) = allowed_peers {
            command.env("TURN_ALLOWED_PEER_IPS", value);
        }
        let result = command
            .output()
            .expect("python3 is required to verify the coturn image's renderer");
        assert!(result.stdout.is_empty(), "renderer prints nothing to stdout");
        (result, std::fs::read_to_string(&output).unwrap())
    };

    // Unset or empty: nothing is opened.
    for value in [None, Some(""), Some("   ")] {
        let (result, rendered) = run(value);
        assert!(result.status.success(), "{value:?}: {result:?}");
        let lines = directives(&rendered);
        assert_refusing(&lines);
        assert!(allowed(&lines).is_empty(), "{value:?}");
    }

    // Chosen private addresses are appended, trimmed, one line each.
    for (value, expected) in [
        ("192.168.1.20", vec!["allowed-peer-ip=192.168.1.20"]),
        (
            " 10.0.0.0-10.0.0.255 , fd00::5",
            vec!["allowed-peer-ip=10.0.0.0-10.0.0.255", "allowed-peer-ip=fd00::5"],
        ),
    ] {
        let (result, rendered) = run(Some(value));
        assert!(result.status.success(), "{value:?}: {result:?}");
        let lines = directives(&rendered);
        assert_refusing(&lines);
        assert_eq!(allowed(&lines), expected, "{value:?}");
    }

    // Anything public, internal-but-not-private, malformed, backwards,
    // mixed-family, spanning outside one private range or injecting a
    // directive is refused before the file is touched.
    for value in [
        "8.8.8.8",
        "192.0.2.20",
        "127.0.0.1",
        "169.254.169.254",
        "0.0.0.0",
        "turn.example",
        "10.0.0.9-10.0.0.1",
        "10.0.0.1-fd00::1",
        "10.0.0.1-192.168.0.1",
        "10.0.0.0-11.0.0.0",
        "10.0.0.1,",
        "fd00::1%eth0",
        "10.0.0.1\nno-auth",
        "10.0.0.1 no-auth",
    ] {
        let (result, rendered) = run(Some(value));
        assert!(!result.status.success(), "{value:?} must be refused");
        assert!(
            String::from_utf8_lossy(&result.stderr).contains("TURN_ALLOWED_PEER_IPS"),
            "{value:?}: {result:?}"
        );
        assert_eq!(
            rendered, "retained-config",
            "{value:?}: a refused value must not overwrite the last generated file"
        );
    }

    let compose = include_str!("../../../../docker-compose.yml");
    let coturn = compose
        .split_once("\n  coturn:\n")
        .expect("coturn service")
        .1;
    let coturn_block: String = coturn
        .lines()
        .take_while(|line| line.is_empty() || line.starts_with("    "))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        coturn_block.contains("- TURN_ALLOWED_PEER_IPS=${TURN_ALLOWED_PEER_IPS:-}"),
        "docker-compose.yml passes TURN_ALLOWED_PEER_IPS to coturn"
    );
}

const TURN_ROUTES: [(&str, &str); 3] = [
    ("POST", "/api/auth/turn-credentials"),
    ("GET", "/api/media-turn/turn-credentials"),
    ("GET", "/api/media/turn-credentials"),
];

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    authorization: &str,
) -> (StatusCode, String) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", authorization)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&body).into_owned())
}

/// Owner decision on question 22: bot accounts receive no call relay
/// password on any of the three routes; people still do.
#[tokio::test]
async fn bot_accounts_receive_no_turn_credentials_on_any_route() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path(), true, Some("turn.example"), Some(TURN_SECRET)).await;
    let bot = state
        .wdb
        .create_user("turn_bot", Some("turn_bot"), "dummy-bot-hash")
        .await
        .unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let member = state
        .wdb
        .create_user("turn-member", None, "test-hash")
        .await
        .unwrap();
    let app = router(&state);
    let bot_bearer = token(&state, bot, false, "access", false, false);
    let member_bearer = token(&state, member, false, "access", false, false);
    for (method, path) in TURN_ROUTES {
        let (status, body) = call(&app, method, path, &format!("Bot {bot_token}")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {body}");
        let json: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        assert!(json.get("turn").is_none(), "{method} {path}: {body}");
        assert!(!body.contains(TURN_SECRET));
        assert!(!body.contains("credential\""), "{method} {path}: {body}");

        // A bearer account token for the bot id is already refused.
        let (status, body) = call(&app, method, path, &format!("Bearer {bot_bearer}")).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}: {body}");
        assert!(!body.contains("\"turn\""));

        // A person still receives a valid coturn HMAC credential.
        let (status, body) = call(&app, method, path, &format!("Bearer {member_bearer}")).await;
        assert_eq!(status, StatusCode::OK, "{method} {path}: {body}");
        let json: Value = serde_json::from_str(&body).unwrap();
        let username = json["turn"]["username"].as_str().unwrap();
        assert!(username.ends_with(&format!(":{member}")));
        let mut mac = Hmac::<Sha1>::new_from_slice(TURN_SECRET.as_bytes()).unwrap();
        mac.update(username.as_bytes());
        let password = STANDARD
            .decode(json["turn"]["credential"].as_str().unwrap())
            .unwrap();
        mac.verify_slice(&password).unwrap();
    }
}
