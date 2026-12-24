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
use std::{net::IpAddr, path::Path, sync::Arc};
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
                (now + 7200..=chrono::Utc::now().timestamp() as u64 + 7200).contains(&expiry)
            );
            // The app counts these seconds itself, so a wrong clock on the
            // person's computer does not throw a good password away.
            assert_eq!(turn["expiresInSeconds"], 7200);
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

/// Every `denied-peer-ip=` value in the bundled template, in order.
const DENIED_PEER_IPS: [&str; 42] = [
    "0.0.0.0-0.255.255.255",
    "10.0.0.0-10.255.255.255",
    "100.64.0.0-100.127.255.255",
    "127.0.0.0-127.255.255.255",
    "169.254.0.0-169.254.255.255",
    "172.16.0.0-172.31.255.255",
    "192.0.0.0-192.0.0.255",
    "192.168.0.0-192.168.255.255",
    "198.18.0.0-198.19.255.255",
    "224.0.0.0-255.255.255.255",
    "::1",
    "fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    // The same IPv4 ranges written as IPv4-mapped IPv6 (::ffff:a.b.c.d).
    "::ffff:0.0.0.0-::ffff:0.255.255.255",
    "::ffff:10.0.0.0-::ffff:10.255.255.255",
    "::ffff:100.64.0.0-::ffff:100.127.255.255",
    "::ffff:127.0.0.0-::ffff:127.255.255.255",
    "::ffff:169.254.0.0-::ffff:169.254.255.255",
    "::ffff:172.16.0.0-::ffff:172.31.255.255",
    "::ffff:192.0.0.0-::ffff:192.0.0.255",
    "::ffff:192.168.0.0-::ffff:192.168.255.255",
    "::ffff:198.18.0.0-::ffff:198.19.255.255",
    "::ffff:224.0.0.0-::ffff:255.255.255.255",
    // As well-known NAT64 (64:ff9b::/96).
    "64:ff9b::-64:ff9b::ff:ffff",
    "64:ff9b::a00:0-64:ff9b::aff:ffff",
    "64:ff9b::6440:0-64:ff9b::647f:ffff",
    "64:ff9b::7f00:0-64:ff9b::7fff:ffff",
    "64:ff9b::a9fe:0-64:ff9b::a9fe:ffff",
    "64:ff9b::ac10:0-64:ff9b::ac1f:ffff",
    "64:ff9b::c000:0-64:ff9b::c000:ff",
    "64:ff9b::c0a8:0-64:ff9b::c0a8:ffff",
    "64:ff9b::c612:0-64:ff9b::c613:ffff",
    "64:ff9b::e000:0-64:ff9b::ffff:ffff",
    // As IPv4-compatible IPv6 (::a.b.c.d); none for 0/8, whose start would
    // be all zeros, which coturn reads as no bound.
    "::a00:0-::aff:ffff",
    "::6440:0-::647f:ffff",
    "::7f00:0-::7fff:ffff",
    "::a9fe:0-::a9fe:ffff",
    "::ac10:0-::ac1f:ffff",
    "::c000:0-::c000:ff",
    "::c0a8:0-::c0a8:ffff",
    "::c612:0-::c613:ffff",
    "::e000:0-::ffff:ffff",
];

/// Public peers that no deny line and no allowed line may match.
/// The last three are the public IPv4 address 198.51.100.7 written as NAT64,
/// IPv4-mapped and IPv4-compatible IPv6.
const PUBLIC_PEERS: [&str; 7] = [
    "198.51.100.7",
    "203.0.113.5",
    "192.0.2.5",
    "2001:db8::1",
    "64:ff9b::c633:6407",
    "::ffff:198.51.100.7",
    "::c633:6407",
];

fn directives(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(str::to_owned)
        .collect()
}

/// Reads one peer-ip value more strictly than coturn 4.6.2's
/// `add_ip_list_range` (userdb.c): split on the first '-', and with no '-'
/// the end equals the start. Each end must be a full address that
/// `std::net::IpAddr` parses. coturn hands anything `inet_pton` refuses to
/// `getaddrinfo` (`make_ioa_addr`, ns_turn_ioaddr.c:193-289 of the coturn
/// 4.6.2 tag, the call at :242), which accepts names and short IPv4 forms
/// such as `10.255.255`; this refuses them.
fn parse_coturn_line(value: &str) -> Result<(IpAddr, IpAddr), String> {
    let (start, end) = value.split_once('-').unwrap_or((value, value));
    let parse = |text: &str| {
        text.parse::<IpAddr>()
            .map_err(|_| format!("`{value}`: `{text}` is not a full IP address"))
    };
    Ok((parse(start)?, parse(end)?))
}

/// Whether coturn 4.6.2 counts `peer` as inside the range `min`-`max`, the
/// way `ioa_addr_in_range` and `addr_less_eq` do (ns_turn_ioaddr.c:431-467
/// of the coturn 4.6.2 tag; `addr_any` at :54-73):
/// - an all-zero bound means no bound;
/// - addresses of different families are ordered by family number
///   (AF_INET 2 before AF_INET6 10 on Linux);
/// - IPv4 is compared as one number;
/// - IPv6 is compared byte by byte: a <= b only when every byte of a is <=
///   the same byte of b.
fn coturn_in_range(min: IpAddr, max: IpAddr, peer: IpAddr) -> bool {
    fn family(addr: IpAddr) -> u8 {
        match addr {
            IpAddr::V4(_) => 2,
            IpAddr::V6(_) => 10,
        }
    }
    fn less_eq(a: IpAddr, b: IpAddr) -> bool {
        match (a, b) {
            (IpAddr::V4(a), IpAddr::V4(b)) => u32::from(a) <= u32::from(b),
            (IpAddr::V6(a), IpAddr::V6(b)) => {
                a.octets().iter().zip(b.octets()).all(|(x, y)| *x <= y)
            }
            _ => family(a) < family(b),
        }
    }
    (min.is_unspecified() || less_eq(min, peer)) && (max.is_unspecified() || less_eq(peer, max))
}

/// The rules every peer-ip line must meet, and no line may match a public peer.
fn check_peer_line(value: &str) -> Result<(), String> {
    let (start, end) = parse_coturn_line(value)?;
    match (start, end) {
        (IpAddr::V4(a), IpAddr::V4(b)) => {
            if u32::from(a) > u32::from(b) {
                return Err(format!("`{value}`: start is after end"));
            }
            // An all-zero IPv4 bound is no bound in coturn; allow it only
            // when the other end is a non-zero IPv4 address.
            if a.is_unspecified() && b.is_unspecified() {
                return Err(format!("`{value}`: both ends are all zeros"));
            }
        }
        (IpAddr::V6(a), IpAddr::V6(b)) => {
            if a.is_unspecified() || b.is_unspecified() {
                return Err(format!("`{value}`: an IPv6 bound is all zeros"));
            }
            let (a, b) = (u128::from(a), u128::from(b));
            if a > b {
                return Err(format!("`{value}`: start is after end"));
            }
            // One CIDR block: the size is a power of two and the start is
            // aligned to it. coturn's byte-by-byte comparison then agrees
            // with numeric containment.
            let size = (b - a).checked_add(1);
            let one_block = match size {
                None => false,
                Some(size) => size.is_power_of_two() && a % size == 0,
            };
            if !one_block {
                return Err(format!("`{value}`: not one IPv6 CIDR block"));
            }
        }
        _ => return Err(format!("`{value}`: the two ends are different families")),
    }
    for peer in PUBLIC_PEERS {
        if coturn_in_range(start, end, peer.parse().unwrap()) {
            return Err(format!("`{value}`: coturn would match public peer {peer}"));
        }
    }
    Ok(())
}

/// Checks a coturn config file: the `denied-peer-ip=` values are exactly
/// the bundled forty-two, in order; `no-tcp-relay` and `no-multicast-peers`
/// are present; every deny and allowed line passes `check_peer_line`.
///
/// What this proves: the file's text, and how coturn 4.6.2 matches peers as
/// read from its source. It does not prove what a running coturn does, nor
/// that the binary in the image behaves like the 4.6.2 source. It does not
/// model coturn's external-ip mapping (ns_turn_msg.c:1549), which checks a
/// send to the relay's own public address as a send to its private address.
fn check_deny_lines(text: &str) -> Result<(), String> {
    let lines = directives(text);
    for required in ["no-tcp-relay", "no-multicast-peers"] {
        if !lines.iter().any(|line| line == required) {
            return Err(format!("missing `{required}`"));
        }
    }
    let mut denied = Vec::new();
    for line in &lines {
        for (key, is_denied) in [("denied-peer-ip", true), ("allowed-peer-ip", false)] {
            if !line.starts_with(key) {
                continue;
            }
            let value = line
                .strip_prefix(key)
                .and_then(|rest| rest.strip_prefix('='))
                .ok_or_else(|| format!("`{line}` is not written as `{key}=<value>`"))?;
            check_peer_line(value)?;
            if is_denied {
                denied.push(value);
            }
        }
    }
    if denied != DENIED_PEER_IPS {
        return Err(format!(
            "denied-peer-ip values {denied:?} are not exactly {DENIED_PEER_IPS:?}"
        ));
    }
    Ok(())
}

/// For every IPv4 `denied-peer-ip=` line, the template must also refuse the
/// same range written as IPv4-mapped IPv6 (::ffff:0:0/96), as well-known
/// NAT64 (64:ff9b::/96) and, unless its start is 0.0.0.0 (an all-zero IPv6
/// bound is no bound in coturn), as IPv4-compatible IPv6 (::/96).
fn check_ipv6_twins(text: &str) -> Result<(), String> {
    let ranges: Vec<(IpAddr, IpAddr)> = directives(text)
        .iter()
        .filter_map(|line| line.strip_prefix("denied-peer-ip="))
        .map(parse_coturn_line)
        .collect::<Result<_, _>>()?;
    for (start, end) in &ranges {
        let (IpAddr::V4(start), IpAddr::V4(end)) = (start, end) else {
            continue;
        };
        let (start, end) = (u32::from(*start) as u128, u32::from(*end) as u128);
        let mut twins = vec![
            ("IPv4-mapped", 0xffff_u128 << 32),
            ("NAT64", 0x0064_ff9b_u128 << 96),
        ];
        if start != 0 {
            twins.push(("IPv4-compatible", 0));
        }
        for (form, prefix) in twins {
            let twin = (
                IpAddr::V6((prefix | start).into()),
                IpAddr::V6((prefix | end).into()),
            );
            if !ranges.contains(&twin) {
                return Err(format!(
                    "no {form} deny line {}-{} for IPv4 range {}-{}",
                    twin.0,
                    twin.1,
                    std::net::Ipv4Addr::from(start as u32),
                    std::net::Ipv4Addr::from(end as u32)
                ));
            }
        }
    }
    Ok(())
}

/// The bundled relay must not carry a relay password holder's traffic into
/// the machine's own network, Docker's network or cloud metadata. Only the
/// person running the machine may open chosen private ranges, through
/// TURN_ALLOWED_PEER_IPS, and a bad value keeps the last good file.
/// `check_deny_lines` says what the deny-line checks prove and do not prove.
#[test]
fn coturn_relay_refuses_private_and_internal_peers_unless_listed() {
    fn allowed(lines: &[String]) -> Vec<String> {
        lines
            .iter()
            .filter(|line| line.starts_with("allowed-peer-ip"))
            .cloned()
            .collect()
    }

    let template = include_str!("../../../../turn-server/turnserver.conf.template");
    let template_lines = directives(template);
    check_deny_lines(template).unwrap();
    assert!(allowed(&template_lines).is_empty());
    check_ipv6_twins(template).unwrap();

    // coturn orders every IPv6 peer above every IPv4 address, so no IPv4
    // line refuses an IPv6 spelling of a private IPv4 address. The template
    // refuses those spellings with lines of their own.
    let deny_ranges: Vec<(IpAddr, IpAddr)> = directives(template)
        .iter()
        .filter_map(|line| line.strip_prefix("denied-peer-ip="))
        .map(|value| parse_coturn_line(value).unwrap())
        .collect();
    for peer in [
        "::ffff:10.0.0.1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "::a00:1",
        "64:ff9b::a9fe:a9fe",
        "64:ff9b::1",
    ] {
        let address: IpAddr = peer.parse().unwrap();
        assert!(
            deny_ranges
                .iter()
                .any(|(min, max)| coturn_in_range(*min, *max, address)),
            "no deny line refuses {peer}"
        );
    }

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
        check_deny_lines(&rendered).unwrap_or_else(|why| panic!("{value:?}: {why}"));
        let lines = directives(&rendered);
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
        check_deny_lines(&rendered).unwrap_or_else(|why| panic!("{value:?}: {why}"));
        let lines = directives(&rendered);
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
        // IPv6 spellings of IPv4 addresses (IPv4-mapped, IPv4-compatible,
        // NAT64 well-known and local-use prefixes, and the unspecified
        // address) are not inside fc00::/7 and stay refused.
        "::ffff:10.0.0.1",
        "::ffff:192.168.1.20-::ffff:192.168.1.30",
        "::a00:1",
        "64:ff9b::a00:1",
        "64:ff9b:1::a00:1",
        "::",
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

/// The template check must fail when a deny line is removed, when a line is
/// not written as full addresses, when an IPv6 range is not one CIDR block,
/// and when a line would refuse public peers under coturn 4.6.2's matching.
#[test]
fn coturn_deny_check_bites() {
    let template = include_str!("../../../../turn-server/turnserver.conf.template");
    check_deny_lines(template).unwrap();
    let removed_line = "denied-peer-ip=224.0.0.0-255.255.255.255\n";
    assert!(template.contains(removed_line));
    let added =
        |line: &str| template.replacen("no-tcp-relay\n", &format!("no-tcp-relay\n{line}\n"), 1);
    for (why, edited, reason) in [
        (
            "multicast line removed",
            template.replacen(removed_line, "", 1),
            "are not exactly",
        ),
        (
            "short IPv4 form",
            added("denied-peer-ip=10.0.0.0-10.255.255"),
            "is not a full IP address",
        ),
        (
            "IPv6 range not one CIDR block",
            added("denied-peer-ip=fd00::5-fd00::1:3"),
            "not one IPv6 CIDR block",
        ),
        (
            "all-zero IPv6 bound refusing IPv4 peers",
            added("denied-peer-ip=::-::ffff:ffff"),
            "an IPv6 bound is all zeros",
        ),
    ] {
        assert_ne!(edited, template, "{why}: the edit applied");
        match check_deny_lines(&edited) {
            Ok(()) => panic!("{why}: the check accepted the edited template"),
            Err(error) => assert!(error.contains(reason), "{why}: wrong reason: {error}"),
        }
    }
    // In the coturn 4.6.2 model, `::-::ffff:ffff` refuses a public IPv4 peer:
    // the all-zero start is no bound, and IPv4 orders before IPv6.
    let (min, max) = parse_coturn_line("::-::ffff:ffff").unwrap();
    assert!(coturn_in_range(min, max, "198.51.100.7".parse().unwrap()));
    // And every bundled line leaves that peer alone.
    for value in DENIED_PEER_IPS {
        let (min, max) = parse_coturn_line(value).unwrap();
        assert!(!coturn_in_range(min, max, "198.51.100.7".parse().unwrap()), "{value}");
    }
}

/// A model of whether coturn 4.6.2 relays to `peer`, given the config file
/// `config` and the addresses coturn relays from (`relay_addrs`). It follows
/// these coturn 4.6.2 lines; a coturn upgrade must re-read them:
/// - `allowed-peer-ip` / `denied-peer-ip` values, matched the way
///   `ioa_addr_in_range` does (ns_turn_ioaddr.c:431-467), see
///   `parse_coturn_line` and `coturn_in_range`;
/// - `external-ip=P/Q` maps public P to private Q and puts Q on the allowed
///   list (mainrelay.c:2003-2021);
/// - `external-ip=X` maps X to the first relay address of X's family whose
///   text does not start with "127.0.0.1" or "::1" (mainrelay.c:3131-3145;
///   first match wins, ns_turn_ioaddr.c:545-579);
/// - a peer equal to the mapped public address is checked as the private
///   address (ns_turn_msg.c:1549);
/// - then multicast, loopback, unspecified, allowed list, denied list, in
///   that order (ns_turn_server.c:260-330).
fn coturn_relays_to(config: &str, relay_addrs: &[IpAddr], mut peer: IpAddr) -> bool {
    let lines = directives(config);
    let mut allowed = Vec::new();
    let mut denied = Vec::new();
    let mut mapping: Option<(IpAddr, IpAddr)> = None;
    for line in &lines {
        if let Some(value) = line.strip_prefix("allowed-peer-ip=") {
            allowed.push(parse_coturn_line(value).unwrap());
        } else if let Some(value) = line.strip_prefix("denied-peer-ip=") {
            denied.push(parse_coturn_line(value).unwrap());
        } else if let Some(value) = line.strip_prefix("external-ip=") {
            match value.split_once('/') {
                Some((public, private)) => {
                    let public: IpAddr = public.parse().unwrap();
                    let private: IpAddr = private.parse().unwrap();
                    mapping = Some((public, private));
                    allowed.push((private, private));
                }
                None => {
                    let public: IpAddr = value.parse().unwrap();
                    mapping = relay_addrs
                        .iter()
                        .find(|addr| {
                            addr.is_ipv4() == public.is_ipv4() && {
                                let text = addr.to_string();
                                !text.starts_with("127.0.0.1") && !text.starts_with("::1")
                            }
                        })
                        .map(|private| (public, *private));
                }
            }
        }
    }
    if let Some((public, private)) = mapping {
        if peer == public {
            peer = private;
        }
    }
    let has = |directive: &str| lines.iter().any(|line| line == directive);
    if has("no-multicast-peers") && peer.is_multicast() {
        return false;
    }
    if !has("allow-loopback-peers") && peer.is_loopback() {
        return false;
    }
    if peer.is_unspecified() {
        return false;
    }
    if allowed
        .iter()
        .any(|(min, max)| coturn_in_range(*min, *max, peer))
    {
        return true;
    }
    if denied
        .iter()
        .any(|(min, max)| coturn_in_range(*min, *max, peer))
    {
        return false;
    }
    true
}

/// (i) to (iv) below match runs made with real coturn 4.6.1 on 12 December
/// 2026 in a loopback stand-in. (i) is a fact about the bare template: it
/// refuses the relay's own public address, because coturn checks it as the
/// relay's private container address, which a deny line covers. That
/// refusal of relay-to-relay calls is accidental; the task
/// f3d-relay-entrypoint-allows-own-container-address repairs it.
#[test]
fn coturn_model_matches_real_relay_runs() {
    let template = include_str!("../../../../turn-server/turnserver.conf.template");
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
    let render = |external_ip: &str| {
        std::fs::write(&output, "retained-config").unwrap();
        let result = std::process::Command::new("python3")
            .arg("-c")
            .arg(script)
            .arg(&template_path)
            .arg(&output)
            .env_clear()
            .env("TURN_EXTERNAL_IP", external_ip)
            .env("TURN_REALM", "turn.example")
            .env("TURN_HMAC_KEY", TURN_SECRET)
            .output()
            .expect("python3 is required to verify the coturn image's renderer");
        assert!(result.status.success(), "{external_ip}: {result:?}");
        std::fs::read_to_string(&output).unwrap()
    };
    let ip = |text: &str| -> IpAddr { text.parse().unwrap() };
    let relay = [ip("172.18.0.2")];

    // (i) The bare rendered file.
    let bare = render("203.0.113.50");
    for peer in [
        "203.0.113.50",
        "10.0.0.1",
        "172.17.0.1",
        "169.254.169.254",
        "127.0.0.1",
    ] {
        assert!(
            !coturn_relays_to(&bare, &relay, ip(peer)),
            "(i) bare template relays to {peer}"
        );
    }

    // (ii) The rendered file plus the relay's own container address allowed.
    let own_allowed = format!("{bare}allowed-peer-ip=172.18.0.2\n");
    for peer in ["203.0.113.50", "198.51.100.7"] {
        assert!(
            coturn_relays_to(&own_allowed, &relay, ip(peer)),
            "(ii) refuses {peer}"
        );
    }
    for peer in [
        "172.18.0.1",
        "172.18.0.3",
        "10.0.0.1",
        "169.254.169.254",
        "127.0.0.1",
    ] {
        assert!(
            !coturn_relays_to(&own_allowed, &relay, ip(peer)),
            "(ii) relays to {peer}"
        );
    }

    // (iii) A public/private pair puts the private address on the allowed list.
    let pair = render("203.0.113.50/172.18.0.2");
    assert!(
        coturn_relays_to(&pair, &relay, ip("203.0.113.50")),
        "(iii) refuses its own public address"
    );

    // (iv) No deny lines, as before c117b1e.
    assert!(
        coturn_relays_to("external-ip=203.0.113.50\n", &relay, ip("203.0.113.50")),
        "(iv) refuses its own public address"
    );
}

/// Docker's second bridge network seen from inside the relay's container:
/// 172.18.0.0/16, the relay at 172.18.0.2. Word for word as /proc/net/fib_trie
/// prints it (the block appears under Main: and again under Local:).
const FIB_TRIE_BLOCK: &str = "  +-- 0.0.0.0/0 3 0 5
     |-- 0.0.0.0
        /0 universe UNICAST
     +-- 127.0.0.0/8 2 0 2
        +-- 127.0.0.0/31 1 0 0
           |-- 127.0.0.0
              /8 host LOCAL
           |-- 127.0.0.1
              /32 host LOCAL
        |-- 127.255.255.255
           /32 link BROADCAST
     +-- 172.18.0.0/16 2 0 2
        +-- 172.18.0.0/30 2 0 2
           |-- 172.18.0.0
              /16 link UNICAST
           |-- 172.18.0.2
              /32 host LOCAL
        |-- 172.18.0.255
           /32 link BROADCAST
";
const NET_TCP_HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const NET_UDP_HEADER: &str = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n";
/// Docker's DNS listening on 127.0.0.11.
const NET_TCP_DOCKER_DNS: &str = "   0: 0B00007F:A1B2 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0\n";
const NET_UDP_DOCKER_DNS: &str = "  0: 0B00007F:C3D4 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 1 2 0 0\n";

/// The bundled relay allows its own container address, and nothing else that
/// the template refuses, only when /proc shows it alone in its network. Any
/// doubt leaves relay-to-relay calls refused with a log line and still starts
/// coturn. What this cannot prove: that /proc in the real Alpine container
/// looks like these fixtures, or that a browser call connects.
#[test]
fn relay_to_relay_calls_work_on_the_docker_install() {
    let template = include_str!("../../../../turn-server/turnserver.conf.template");
    let entrypoint = include_str!("../../../../turn-server/docker-entrypoint.sh");
    assert!(
        entrypoint.contains("/etc/coturn/turnserver.conf /proc <<'PYCODE'"),
        "the entrypoint passes /proc to the renderer"
    );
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
    let ip = |text: &str| -> IpAddr { text.parse().unwrap() };
    let relay = [ip("172.18.0.2")];
    let trie = format!("Main:\n{FIB_TRIE_BLOCK}Local:\n{FIB_TRIE_BLOCK}");

    struct Rendered {
        ok: bool,
        stdout: String,
        stderr: String,
        config: String,
    }
    let render = |external_ip: &str,
                  allowed: Option<&str>,
                  proc_files: Option<&[(&str, String)]>,
                  proc_path: Option<&Path>| {
        std::fs::write(&output, "retained-config").unwrap();
        let mut command = std::process::Command::new("python3");
        command
            .arg("-c")
            .arg(script)
            .arg(&template_path)
            .arg(&output)
            .env_clear()
            .env("TURN_EXTERNAL_IP", external_ip)
            .env("TURN_REALM", "turn.example")
            .env("TURN_HMAC_KEY", TURN_SECRET);
        if let Some(allowed) = allowed {
            command.env("TURN_ALLOWED_PEER_IPS", allowed);
        }
        let proc_dir = tempfile::tempdir().unwrap();
        if let Some(files) = proc_files {
            std::fs::create_dir(proc_dir.path().join("net")).unwrap();
            for (name, body) in files {
                std::fs::write(proc_dir.path().join("net").join(name), body).unwrap();
            }
            command.arg(proc_dir.path());
        } else if let Some(path) = proc_path {
            command.arg(path);
        }
        let result = command
            .output()
            .expect("python3 is required to verify the coturn image's renderer");
        Rendered {
            ok: result.status.success(),
            stdout: String::from_utf8_lossy(&result.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&result.stderr).into_owned(),
            config: std::fs::read_to_string(&output).unwrap(),
        }
    };
    let allowed_lines = |config: &str| -> Vec<String> {
        config
            .lines()
            .filter(|line| line.starts_with("allowed-peer-ip="))
            .map(str::to_owned)
            .collect()
    };
    let denied_lines = |config: &str| -> Vec<String> {
        config
            .lines()
            .filter(|line| line.starts_with("denied-peer-ip="))
            .map(str::to_owned)
            .collect()
    };
    let container = |trie: &str, tcp: &str, udp: &str| -> Vec<(&'static str, String)> {
        vec![
            ("fib_trie", trie.to_owned()),
            ("tcp", format!("{NET_TCP_HEADER}{NET_TCP_DOCKER_DNS}{tcp}")),
            ("udp", format!("{NET_UDP_HEADER}{NET_UDP_DOCKER_DNS}{udp}")),
        ]
    };

    // Accepted: alone in Docker's bridge network.
    let accepted = render("203.0.113.50", None, Some(&container(&trie, "", "")), None);
    assert!(accepted.ok, "{}", accepted.stderr);
    assert!(accepted.stdout.is_empty());
    assert_eq!(
        allowed_lines(&accepted.config),
        vec!["allowed-peer-ip=172.18.0.2".to_owned()]
    );
    assert!(
        accepted.stderr.contains("are allowed") && accepted.stderr.contains("its own address"),
        "{}",
        accepted.stderr
    );
    assert!(coturn_relays_to(
        &accepted.config,
        &relay,
        ip("203.0.113.50")
    ));
    for peer in [
        "172.18.0.1",
        "172.18.0.3",
        "172.17.0.1",
        "10.0.0.1",
        "169.254.169.254",
        "127.0.0.1",
    ] {
        assert!(
            !coturn_relays_to(&accepted.config, &relay, ip(peer)),
            "accepted case relays to {peer}"
        );
    }

    // Strict: any doubt leaves relay-to-relay refused, and coturn still starts.
    let second_local = format!("{trie}     |-- 172.17.0.1\n        /32 host LOCAL\n");
    let tcp_all = "   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0 100 0 0 10 0\n";
    let udp_all = "  1: 00000000:0044 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 3 2 0 0\n";
    let udp6_all = format!("{NET_UDP_HEADER}  0: 00000000000000000000000000000000:1234 00000000000000000000000000000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 4 2 0 0\n");
    let mut with_udp6 = container(&trie, "", "");
    with_udp6.push(("udp6", udp6_all));
    let no_trie: Vec<(&str, String)> = container(&trie, "", "")
        .into_iter()
        .filter(|(name, _)| *name != "fib_trie")
        .collect();
    let garbage = container("Main:\n  this is not a trie\n\u{0}\u{1}|-- not.an.address\n  /32 host LOCAL\n", "", "");
    let strict: Vec<(&str, &str, Vec<(&str, String)>)> = vec![
        ("second local address", "203.0.113.50", container(&second_local, "", "")),
        ("tcp listener on all addresses", "203.0.113.50", container(&trie, tcp_all, "")),
        ("udp on all addresses", "203.0.113.50", container(&trie, "", udp_all)),
        ("udp6 on all addresses", "203.0.113.50", with_udp6),
        ("no fib_trie", "203.0.113.50", no_trie),
        ("garbage fib_trie", "203.0.113.50", garbage),
        ("IPv6 public address", "2001:db8::5", container(&trie, "", "")),
    ];
    for (case, external_ip, files) in &strict {
        let result = render(external_ip, None, Some(files), None);
        assert!(result.ok, "{case}: coturn must still start: {}", result.stderr);
        assert!(result.stdout.is_empty(), "{case}");
        assert!(
            allowed_lines(&result.config).is_empty(),
            "{case}: {:?}",
            allowed_lines(&result.config)
        );
        assert!(
            result.stderr.contains("will be refused"),
            "{case}: {}",
            result.stderr
        );
        // Its own public address (for the IPv6 case a relay whose container
        // also holds the private IPv6 address fd00::2) stays refused.
        assert!(
            !coturn_relays_to(
                &result.config,
                &[ip("172.18.0.2"), ip("fd00::2")],
                ip(external_ip)
            ),
            "{case}: relays to its own public address"
        );
    }

    // A connection on the own address that is not listening is still alone.
    // 172.18.0.2:50000 connected to 172.18.0.5:443, state 01.
    let established = "   1: 020012AC:C350 050012AC:01BB 01 00000000:00000000 00:00000000 00000000     0        0 5 1 0 100 0 0 10 0\n";
    let result = render(
        "203.0.113.50",
        None,
        Some(&container(&trie, established, "")),
        None,
    );
    assert!(result.ok, "{}", result.stderr);
    assert_eq!(
        allowed_lines(&result.config),
        vec!["allowed-peer-ip=172.18.0.2".to_owned()]
    );

    // The operator's own list is kept, and the own address is not repeated.
    let result = render(
        "203.0.113.50",
        Some("10.1.0.5"),
        Some(&container(&trie, "", "")),
        None,
    );
    assert!(result.ok, "{}", result.stderr);
    assert_eq!(
        allowed_lines(&result.config),
        vec![
            "allowed-peer-ip=10.1.0.5".to_owned(),
            "allowed-peer-ip=172.18.0.2".to_owned()
        ]
    );
    let result = render(
        "203.0.113.50",
        Some("172.18.0.2"),
        Some(&container(&trie, "", "")),
        None,
    );
    assert!(result.ok, "{}", result.stderr);
    assert_eq!(
        allowed_lines(&result.config),
        vec!["allowed-peer-ip=172.18.0.2".to_owned()]
    );

    // A public/private pair: coturn allows the private part itself.
    let result = render(
        "203.0.113.50/172.18.0.2",
        None,
        Some(&container(&trie, "", "")),
        None,
    );
    assert!(result.ok, "{}", result.stderr);
    assert!(result.stdout.is_empty() && result.stderr.is_empty(), "{}", result.stderr);
    assert!(allowed_lines(&result.config).is_empty());
    assert!(coturn_relays_to(&result.config, &relay, ip("203.0.113.50")));

    // The build machine's real /proc: whatever it decides, coturn starts and
    // the deny list is unchanged.
    let two_args = render("203.0.113.50", None, None, None);
    assert!(two_args.ok, "{}", two_args.stderr);
    let real = render("203.0.113.50", None, None, Some(Path::new("/proc")));
    assert!(real.ok, "{}", real.stderr);
    assert!(real.stdout.is_empty());
    assert_eq!(denied_lines(&real.config), denied_lines(&two_args.config));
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
        assert_eq!(json["turn"]["expiresInSeconds"], 7200, "{method} {path}");
        let mut mac = Hmac::<Sha1>::new_from_slice(TURN_SECRET.as_bytes()).unwrap();
        mac.update(username.as_bytes());
        let password = STANDARD
            .decode(json["turn"]["credential"].as_str().unwrap())
            .unwrap();
        mac.verify_slice(&password).unwrap();
    }
}
