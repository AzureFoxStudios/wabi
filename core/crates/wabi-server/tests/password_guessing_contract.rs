//! Repeated wrong passwords become slow, and nobody can use that to keep
//! somebody else out (docs/plans/2026-12-22-password-guessing.md). The clock is
//! moved, never slept.
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    login_guard::FREE_TRIES,
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const HOME: &str = "203.0.113.7";
const PROOF: &str = "x-wabi-device-proof";

struct Answer {
    status: StatusCode,
    retry_after: Option<u64>,
    body: Value,
}

struct Server {
    _dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: i64,
}

async fn server() -> Server {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let state = Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "password-guessing-fixture".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "fixture".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path.join("blacklist.txt").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    );
    let hash = |password: &str| bcrypt::hash(password, 4).unwrap();
    let owner = state.wdb.create_user("Ronin", Some("ronin_h"), &hash("owner-pw")).await.unwrap() as i64;
    state.claim_ownership(owner, "Ronin").await.unwrap();
    state.wdb.create_user("member", None, &hash("member-pw")).await.unwrap();
    state.wdb.create_user("visitor", None, "").await.unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    Server { _dir: dir, state, app, owner }
}

async fn send(app: &Router, from: &str, path: &str, headers: &[(&str, &str)], body: Value) -> Answer {
    let peer: SocketAddr = if from.contains(':') { format!("[{from}]:4000") } else { format!("{from}:4000") }
        .parse()
        .unwrap();
    let mut request = Request::post(path)
        .extension(ConnectInfo(peer))
        .header("content-type", "application/json");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = app.clone().oneshot(request.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let status = response.status();
    let retry_after = response
        .headers()
        .get("retry-after")
        .map(|value| value.to_str().unwrap().parse().unwrap());
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.unwrap();
    Answer { status, retry_after, body: serde_json::from_slice(&bytes).unwrap_or(Value::Null) }
}

impl Server {
    async fn login_with(&self, from: &str, proof: Option<&str>, name: &str, password: &str) -> Answer {
        let headers: Vec<_> = proof.map(|proof| (PROOF, proof)).into_iter().collect();
        send(&self.app, from, "/auth/login", &headers, json!({"username": name, "password": password})).await
    }

    async fn login(&self, from: &str, name: &str, password: &str) -> Answer {
        self.login_with(from, None, name, password).await
    }

    async fn bearer(&self, from: &str, token: &str, path: &str, body: Value) -> Answer {
        send(&self.app, from, path, &[("authorization", &format!("Bearer {token}"))], body).await
    }

    /// Wrong passwords for `name` until the address has to wait.
    async fn use_up(&self, from: &str, name: &str) {
        for _ in 0..FREE_TRIES {
            assert_eq!(self.login(from, name, "guess").await.status, StatusCode::UNAUTHORIZED);
        }
        assert_eq!(self.login(from, name, "guess").await.status, StatusCode::TOO_MANY_REQUESTS);
    }

    fn skip(&self, seconds: u64) {
        self.state.login_guard.skip_time_for_tests(Duration::from_secs(seconds));
    }
}

fn text<'a>(answer: &'a Answer, field: &str) -> &'a str {
    answer.body[field].as_str().unwrap_or_else(|| panic!("{field} in {}", answer.body))
}

#[tokio::test]
async fn wrong_passwords_become_slow_with_a_plain_sentence_and_a_right_one_clears_them() {
    let server = server().await;
    // A few typing mistakes go unnoticed.
    for _ in 0..FREE_TRIES - 1 {
        assert_eq!(server.login(HOME, "Ronin", "typo").await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(server.login(HOME, "Ronin", "owner-pw").await.status, StatusCode::OK);
    server.use_up(HOME, "Ronin").await;

    // During the wait even the right password is not looked at.
    let waiting = server.login(HOME, "Ronin", "owner-pw").await;
    assert_eq!(waiting.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(waiting.retry_after, Some(30));
    assert_eq!(waiting.body["type"], "TooManyAttempts");
    assert_eq!(waiting.body["retryAfter"], 30);
    assert_eq!(
        text(&waiting, "error"),
        "Too many wrong passwords were tried here. Wait 30 seconds, then try again."
    );
    server.skip(30);
    assert_eq!(server.login(HOME, "Ronin", "guess").await.status, StatusCode::UNAUTHORIZED);
    let longer = server.login(HOME, "Ronin", "guess").await;
    assert_eq!(longer.retry_after, Some(60), "the wait grows");
    server.skip(60);
    assert_eq!(server.login(HOME, "Ronin", "owner-pw").await.status, StatusCode::OK);
    server.use_up(HOME, "Ronin").await;
}

#[tokio::test]
async fn many_sign_ins_one_after_another_are_never_slowed() {
    let server = server().await;
    for _ in 0..30 {
        assert_eq!(server.login(HOME, "member", "member-pw").await.status, StatusCode::OK);
    }
}

#[tokio::test]
async fn a_flood_from_many_addresses_never_keeps_the_owner_out() {
    let server = server().await;
    let known = server.login(HOME, "Ronin", "owner-pw").await;
    for host in 1..=6 {
        server.use_up(&format!("198.51.100.{host}"), "Ronin").await;
    }
    // A new device at an address of its own, with typing mistakes.
    for _ in 0..FREE_TRIES - 1 {
        assert_eq!(server.login("192.0.2.9", "Ronin", "typo").await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(server.login("192.0.2.9", "Ronin", "owner-pw").await.status, StatusCode::OK);
    // The signed-in session keeps working, step-up included.
    let stepup = server.bearer(HOME, text(&known, "accessToken"), "/auth/stepup", json!({"password": "owner-pw"})).await;
    assert_eq!(stepup.status, StatusCode::OK);
}

/// Behind a proxy without WABI_TRUSTED_PROXIES everybody has one address.
#[tokio::test]
async fn behind_one_shared_address_others_and_known_devices_are_not_held_up() {
    let server = server().await;
    let first = server.login("127.0.0.1", "Ronin", "owner-pw").await;
    let proof = text(&first, "deviceProof").to_owned();
    server.use_up("127.0.0.1", "Ronin").await;

    assert_eq!(server.login("127.0.0.1", "member", "member-pw").await.status, StatusCode::OK);
    for _ in 0..3 {
        let again = server.login_with("127.0.0.1", Some(&proof), "Ronin", "owner-pw").await;
        assert_eq!(again.status, StatusCode::OK, "{}", again.body);
        assert_eq!(server.login("127.0.0.1", "Ronin", "guess").await.status, StatusCode::TOO_MANY_REQUESTS);
    }
    // A refresh keeps the device known, on the same count.
    let refreshed = send(&server.app, "127.0.0.1", "/auth/refresh", &[], json!({"refreshToken": text(&first, "refreshToken")})).await;
    let renewed = text(&refreshed, "deviceProof").to_owned();
    for proof in [&proof, &renewed, &proof, &renewed, &proof] {
        assert_eq!(server.login_with("127.0.0.1", Some(proof), "Ronin", "guess").await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(server.login_with("127.0.0.1", Some(&renewed), "Ronin", "guess").await.status, StatusCode::TOO_MANY_REQUESTS);
    // A thief who used up a copied proof does not block the device elsewhere.
    assert_eq!(server.login_with("192.0.2.9", Some(&proof), "Ronin", "owner-pw").await.status, StatusCode::OK);
}

#[tokio::test]
async fn a_proof_counts_only_for_its_own_account_and_not_after_a_password_change() {
    let server = server().await;
    let member = server.login(HOME, "member", "member-pw").await;
    let proof = text(&member, "deviceProof").to_owned();
    server.use_up(HOME, "Ronin").await;
    let borrowed = server.login_with(HOME, Some(&proof), "Ronin", "guess").await;
    assert_eq!(borrowed.status, StatusCode::TOO_MANY_REQUESTS, "somebody else's proof buys no tries");
    let forged = server.login_with(HOME, Some("1.1.ab.99999999999.00"), "Ronin", "guess").await;
    assert_eq!(forged.status, StatusCode::TOO_MANY_REQUESTS);

    let changed = server
        .bearer(HOME, text(&member, "accessToken"), "/auth/change-password",
            json!({"currentPassword": "member-pw", "newPassword": "member-new"}))
        .await;
    assert_eq!(changed.status, StatusCode::OK, "{}", changed.body);
    server.use_up(HOME, "member").await;
    assert_eq!(server.login_with(HOME, Some(&proof), "member", "member-new").await.status, StatusCode::TOO_MANY_REQUESTS);
    let fresh = text(&changed, "deviceProof");
    assert_eq!(server.login_with(HOME, Some(fresh), "member", "member-new").await.status, StatusCode::OK);
}

#[tokio::test]
async fn step_up_and_password_change_share_one_count_for_each_sign_in() {
    let server = server().await;
    let stolen = server.login(HOME, "Ronin", "owner-pw").await;
    let token = text(&stolen, "accessToken");
    for n in 0..FREE_TRIES {
        // From a different address each time: only the sign-in counts.
        let from = format!("198.51.100.{n}");
        let answer = if n % 2 == 0 {
            server.bearer(&from, token, "/auth/stepup", json!({"password": "guess"})).await
        } else {
            server.bearer(&from, token, "/auth/change-password", json!({"currentPassword": "guess", "newPassword": "thief-pw"})).await
        };
        assert_eq!(answer.status, StatusCode::UNAUTHORIZED);
    }
    for (path, body) in [
        ("/auth/stepup", json!({"password": "owner-pw"})),
        ("/auth/change-password", json!({"currentPassword": "owner-pw", "newPassword": "thief-pw"})),
    ] {
        let answer = server.bearer(HOME, token, path, body).await;
        assert_eq!(answer.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(answer.retry_after, Some(30));
    }
    // Refreshing the stolen session buys no new tries.
    let refreshed = send(&server.app, HOME, "/auth/refresh", &[], json!({"refreshToken": text(&stolen, "refreshToken")})).await;
    let answer = server.bearer(HOME, text(&refreshed, "accessToken"), "/auth/stepup", json!({"password": "guess"})).await;
    assert_eq!(answer.status, StatusCode::TOO_MANY_REQUESTS);
    // The owner signs in again and steps up at once.
    let own = server.login(HOME, "Ronin", "owner-pw").await;
    let stepup = server.bearer(HOME, text(&own, "accessToken"), "/auth/stepup", json!({"password": "owner-pw"})).await;
    assert_eq!(stepup.status, StatusCode::OK);
}

#[tokio::test]
async fn unknown_names_guests_bots_and_accounts_answer_and_slow_down_alike() {
    let server = server().await;
    let bot = server.state.wdb.create_user("helper", None, &bcrypt::hash("bot", 4).unwrap()).await.unwrap();
    server.state.bot_registry.create(bot).await.unwrap();
    let mut seen: Vec<Vec<(StatusCode, Option<u64>, Value)>> = vec![];
    for name in ["Ronin", "ronin_h", "member", "visitor", "helper", "nobody"] {
        let mut answers = vec![];
        for _ in 0..=FREE_TRIES {
            let answer = server.login(HOME, name, "guess").await;
            answers.push((answer.status, answer.retry_after, answer.body));
        }
        seen.push(answers);
    }
    assert_eq!(seen[0][0].0, StatusCode::UNAUTHORIZED);
    assert_eq!(seen[0][FREE_TRIES as usize].0, StatusCode::TOO_MANY_REQUESTS);
    assert!(seen.iter().all(|answers| answers == &seen[0]), "{seen:#?}");
}

/// The hash is what takes time. Compare medians, with a wide margin: without
/// the matching work an unknown name answers hundreds of times faster.
#[tokio::test]
async fn an_unknown_name_takes_as_long_as_a_real_one() {
    let server = server().await;
    let strong = bcrypt::hash("strong-pw", bcrypt::DEFAULT_COST).unwrap();
    server.state.wdb.create_user("strong", None, &strong).await.unwrap();
    let mut medians = vec![];
    for name in ["strong", "member", "visitor", "nobody"] {
        let mut times = vec![];
        for _ in 0..FREE_TRIES {
            let start = std::time::Instant::now();
            assert_eq!(server.login(HOME, name, "guess").await.status, StatusCode::UNAUTHORIZED);
            times.push(start.elapsed().as_secs_f64());
        }
        times.sort_by(f64::total_cmp);
        medians.push(times[times.len() / 2]);
    }
    for median in &medians {
        let ratio = median / medians[0];
        assert!((0.4..2.5).contains(&ratio), "{medians:?}");
    }
}

#[tokio::test]
async fn tries_sent_at_the_same_moment_do_not_pass_the_limit() {
    let server = server().await;
    let tries = (0..40).map(|_| server.login(HOME, "Ronin", "guess"));
    let answers = futures::future::join_all(tries).await;
    let checked = answers.iter().filter(|answer| answer.status == StatusCode::UNAUTHORIZED).count();
    assert_eq!(checked, FREE_TRIES as usize);
}

#[tokio::test]
async fn a_right_recovery_code_always_works_and_lets_the_owner_sign_in() {
    let server = server().await;
    let codes = server.state.generate_recovery_codes(server.owner, 1).await.unwrap();
    server.use_up("127.0.0.1", "Ronin").await;
    let recover = |code: String| send(&server.app, "127.0.0.1", "/auth/recover", &[], json!({"userId": server.owner, "code": code}));
    for _ in 0..FREE_TRIES {
        assert_eq!(recover("wrong".into()).await.status, StatusCode::UNAUTHORIZED);
    }
    let refused = recover("wrong".into()).await;
    assert_eq!(refused.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(refused.retry_after, Some(30));
    let used = recover(codes[0].clone()).await;
    assert_eq!(used.status, StatusCode::OK, "{}", used.body);
    let proof = text(&used, "deviceProof");
    assert_eq!(server.login("127.0.0.1", "Ronin", "owner-pw").await.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(server.login_with("127.0.0.1", Some(proof), "Ronin", "owner-pw").await.status, StatusCode::OK);
}

#[tokio::test]
async fn staff_clear_the_count_only_for_people_whose_password_they_may_reset() {
    let server = server().await;
    let hash = bcrypt::hash("admin-pw", 4).unwrap();
    let mut admins = vec![];
    for name in ["admin_a", "admin_b"] {
        let id = server.state.wdb.create_user(name, None, &hash).await.unwrap() as i64;
        server.state.wdb
            .ingest_event("rbac", "assign_role", &json!({"userId": id, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": server.owner}))
            .await
            .unwrap();
        admins.push(id);
    }
    let member = server.state.wdb.get_user_by_username("member").await.unwrap().unwrap().user_id as i64;
    let admin = server.login("192.0.2.50", "admin_a", "admin-pw").await;
    let admin = text(&admin, "accessToken");
    let plain = server.login("192.0.2.50", "member", "member-pw").await;
    async fn server_clear(app: &Router, token: &str, target: i64) -> StatusCode {
        send(app, "192.0.2.50", "/admin/users/clear-login-lockout", &[("authorization", &format!("Bearer {token}"))], json!({"targetUserId": target})).await.status
    }
    for name in ["member", "Ronin", "admin_a", "admin_b"] {
        server.use_up(HOME, name).await;
    }
    for target in [server.owner, admins[0], admins[1]] {
        assert_eq!(server_clear(&server.app, admin, target).await, StatusCode::FORBIDDEN);
    }
    assert_eq!(server_clear(&server.app, text(&plain, "accessToken"), member).await, StatusCode::FORBIDDEN);
    for (name, password) in [("member", "member-pw"), ("Ronin", "owner-pw"), ("admin_b", "admin-pw")] {
        assert_eq!(server.login(HOME, name, password).await.status, StatusCode::TOO_MANY_REQUESTS);
    }
    assert_eq!(server_clear(&server.app, admin, member).await, StatusCode::OK);
    assert_eq!(server.login(HOME, "member", "member-pw").await.status, StatusCode::OK);
    assert_eq!(server.login(HOME, "Ronin", "owner-pw").await.status, StatusCode::TOO_MANY_REQUESTS);
    // A stolen admin session cannot clear for ever to go on guessing.
    for _ in 1..FREE_TRIES {
        assert_eq!(server_clear(&server.app, admin, member).await, StatusCode::OK);
    }
    assert_eq!(server_clear(&server.app, admin, member).await, StatusCode::TOO_MANY_REQUESTS);
}

/// The general request limit must not undo it: a flood on the sign-in route
/// from a shared address uses up that address's requests, but not a known
/// device's, and never the recovery code's.
#[tokio::test]
async fn a_request_flood_from_a_shared_address_leaves_known_devices_and_recovery_open() {
    let server = server().await;
    let proof = text(&server.login("127.0.0.1", "Ronin", "owner-pw").await, "deviceProof").to_owned();
    let codes = server.state.generate_recovery_codes(server.owner, 1).await.unwrap();
    let app = wabi_server::app_router::build_app_router(server.state.clone());
    let login = |proof: Option<String>, password: &'static str| {
        let app = app.clone();
        async move {
            let headers: Vec<_> = proof.as_deref().map(|proof| (PROOF, proof)).into_iter().collect();
            send(&app, "127.0.0.1", "/api/auth/login", &headers, json!({"username": "Ronin", "password": password})).await
        }
    };
    let mut limited = false;
    for _ in 0..60 {
        limited |= login(None, "guess").await.body["type"] == "RateLimitExceeded";
    }
    assert!(limited, "the general limit still holds for strangers");
    assert_eq!(login(Some(format!("{proof}0")), "owner-pw").await.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(login(Some(proof), "owner-pw").await.status, StatusCode::OK);
    for _ in 0..60 {
        let wrong = send(&app, "127.0.0.1", "/api/auth/recover", &[], json!({"userId": server.owner, "code": "wrong"})).await;
        assert_ne!(wrong.body["type"], "RateLimitExceeded");
    }
    let right = send(&app, "127.0.0.1", "/api/auth/recover", &[], json!({"userId": server.owner, "code": codes[0]})).await;
    assert_eq!(right.status, StatusCode::OK, "{}", right.body);
}
