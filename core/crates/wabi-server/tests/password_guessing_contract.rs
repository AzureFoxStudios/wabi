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
use std::{
    net::SocketAddr,
    sync::{atomic::{AtomicUsize, Ordering}, Arc},
    time::Duration,
};
use tower::ServiceExt;
use wabi_server::{
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    login_guard::{LoginGuard, Source, FREE_TRIES, MAX_PER_NETWORK, MAX_STRANGERS},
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

/// The hash is what takes time. Compare the quickest answers, with a wide margin: without
/// the matching work an unknown name answers hundreds of times faster. The names take turns,
/// so a machine that is busy for a while slows all of them.
#[tokio::test]
async fn an_unknown_name_takes_as_long_as_a_real_one() {
    let server = server().await;
    let strong = bcrypt::hash("strong-pw", bcrypt::DEFAULT_COST).unwrap();
    server.state.wdb.create_user("strong", None, &strong).await.unwrap();
    let names = ["strong", "member", "visitor", "nobody"];
    let mut quickest = [f64::INFINITY; 4];
    for _ in 0..FREE_TRIES {
        for (name, best) in names.into_iter().zip(&mut quickest) {
            let start = std::time::Instant::now();
            assert_eq!(server.login(HOME, name, "guess").await.status, StatusCode::UNAUTHORIZED);
            *best = best.min(start.elapsed().as_secs_f64());
        }
    }
    for time in &quickest {
        let ratio = time / quickest[0];
        assert!((0.4..2.5).contains(&ratio), "{quickest:?}");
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
    // Wrong codes are not counted: guessing one is hopeless at any speed, and a
    // count would let anybody fill the table without a single password check.
    let before = server.state.login_guard.len();
    for _ in 0..3 * FREE_TRIES {
        assert_eq!(recover("wrong".into()).await.status, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(server.state.login_guard.len(), before);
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

// From the independent review: each of these attacks once worked or was tried.

fn source(ip: &str) -> Source {
    Source::from_ip(ip.parse().unwrap())
}

/// Wrong sign-ins with made-up names, without the hash. One network gets only
/// its own share of the table; returns how many it took to fill all of it.
fn fill_table(state: &AppState) -> u32 {
    let guard = &state.login_guard;
    for network in 0.. {
        if guard.len().0 >= MAX_STRANGERS {
            return network;
        }
        for n in 0..MAX_PER_NETWORK {
            // Spread out, because every smaller block has a limit of its own.
            let part = (n & 1) | (n & 2) << 3 | (n & 4) << 6 | (n & 8) << 9;
            let from = source(&format!("2001:db8:{network:x}:{part:x}::1"));
            let _ = guard.admit(guard.stranger(&from, &format!("made-up-{n}"))).map(|attempt| attempt.wrong());
        }
    }
    unreachable!()
}

/// Requests with an empty body: they never reach a password hash.
async fn junk(app: &Router, from: &str, path: &str, headers: &[(&str, &str)], times: usize) {
    for _ in 0..times {
        send(app, from, path, headers, json!({})).await;
    }
}

#[tokio::test]
async fn full_table_must_not_keep_the_owner_out_at_an_address_of_their_own() {
    let server = server().await;
    assert_eq!(fill_table(&server.state), 64, "it takes many networks");
    let mut seen = vec![];
    for round in 0..4 {
        // The stranger takes the turn from a brand-new address each time.
        for n in 0..FREE_TRIES + 1 {
            server.login(&format!("198.51.{round}.{n}"), "Ronin", "guess").await;
        }
        let owner = server.login("192.0.2.9", "Ronin", "owner-pw").await;
        seen.push((owner.status, owner.retry_after));
        server.skip(30);
    }
    assert!(seen.iter().all(|(status, _)| *status == StatusCode::OK), "{seen:?}");
}

/// One flooding network fills only its own share, whatever names it makes up.
#[tokio::test]
async fn a_flood_of_made_up_names_from_one_network_leaves_everybody_else_alone() {
    let server = server().await;
    let guard = &server.state.login_guard;
    for n in 0..100_000 {
        let from = source(&format!("2001:db8:bad:{:x}::1", n % 65_536));
        let _ = guard.admit(guard.stranger(&from, &format!("made-up-{n}"))).map(|attempt| attempt.wrong());
    }
    assert!(guard.len().0 as u32 <= MAX_PER_NETWORK + 256, "{:?}", guard.len());
    for n in 0..200 {
        assert!(guard.admit(guard.stranger(&source("192.0.2.9"), &format!("person-{n}"))).is_ok());
    }
    assert_eq!(server.login("192.0.2.9", "member", "member-pw").await.status, StatusCode::OK);
}

#[tokio::test]
async fn a_stranger_in_the_same_48_must_not_keep_the_owner_out() {
    let server = server().await;
    for net in 1..=5 {
        for _ in 0..FREE_TRIES {
            server.login(&format!("2001:db8:7:{net:x}::1"), "Ronin", "guess").await;
        }
    }
    let mut seen = vec![];
    for round in 0..4 {
        server.login(&format!("2001:db8:7:{:x}::1", 100 + round), "Ronin", "guess").await;
        // Another customer of the same provider, a /64 nobody guessed from.
        let owner = server.login("2001:db8:7:ffff::1", "Ronin", "owner-pw").await;
        seen.push((owner.status, owner.retry_after));
        server.skip(60);
    }
    assert!(seen.iter().all(|(status, _)| *status == StatusCode::OK), "{seen:?}");
}

/// Whoever has one address must not use up the room of a whole block of them.
#[tokio::test]
async fn one_host_in_the_same_48_must_not_use_up_the_owners_room() {
    let server = server().await;
    let guard = &server.state.login_guard;
    for n in 0..MAX_PER_NETWORK {
        let _ = guard.admit(guard.stranger(&source("2001:db8:7:1::1"), &format!("made-up-{n}"))).map(|attempt| attempt.wrong());
    }
    for _ in 0..FREE_TRIES {
        server.login("2001:db8:7:1::1", "Ronin", "guess").await;
    }
    // Next door, in the same /60, and at the far end of the /48.
    for home in ["2001:db8:7:2::1", "2001:db8:7:ffff::1"] {
        for _ in 0..3 {
            assert_eq!(server.login(home, "Ronin", "owner-pw").await.status, StatusCode::OK, "{home}");
            server.skip(30);
            server.login("2001:db8:7:1::1", "Ronin", "guess").await;
        }
    }
}

#[tokio::test]
async fn many_proofs_of_one_member_buy_one_extra_share_of_requests() {
    let server = server().await;
    let app = wabi_server::app_router::build_app_router(server.state.clone());
    let mut proofs = vec![];
    for _ in 0..20 {
        proofs.push(text(&server.login(HOME, "member", "member-pw").await, "deviceProof").to_owned());
    }
    let mut passed = [0, 0];
    for n in 0..400 {
        for (at, from, headers) in [
            (0, "198.51.100.1", vec![]),
            (1, "198.51.100.2", vec![(PROOF, proofs[n % proofs.len()].as_str())]),
        ] {
            let answer = send(&app, from, "/api/auth/login", &headers, json!({})).await;
            passed[at] += (answer.status != StatusCode::TOO_MANY_REQUESTS) as u32;
        }
    }
    assert!(passed[1] <= passed[0] * 5 / 2, "without proofs {}, with 20 proofs {}", passed[0], passed[1]);
}

/// Somebody whose password costs a normal check; the others' are weak ones, to
/// keep the tests quick.
async fn with_a_strong_password(server: &Server) {
    let hash = bcrypt::hash("strong-pw", bcrypt::DEFAULT_COST).unwrap();
    server.state.wdb.create_user("strong", None, &hash).await.unwrap();
}

/// Sends `count` sign-ins at once, each with its own made-up name, and counts
/// the ones that were answered.
fn flood(server: &Server, count: usize, from: impl Fn(usize) -> String) -> (Arc<AtomicUsize>, Vec<tokio::task::JoinHandle<Answer>>) {
    let answered = Arc::new(AtomicUsize::new(0));
    let running = (0..count)
        .map(|n| {
            let (app, answered, from) = (server.app.clone(), answered.clone(), from(n));
            tokio::spawn(async move {
                let answer = send(&app, &from, "/auth/login", &[], json!({"username": format!("made-up-{n}"), "password": "x"})).await;
                answered.fetch_add(1, Ordering::SeqCst);
                answer
            })
        })
        .collect();
    (answered, running)
}

/// A password check takes a processor for a quarter of a second. A flood of
/// them must leave room for people who signed in here before.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_flood_of_password_checks_does_not_hold_up_a_known_device() {
    let server = server().await;
    with_a_strong_password(&server).await;
    let known = server.login("192.0.2.9", "strong", "strong-pw").await;
    // More than the server can check meanwhile, however many processors it has.
    let strangers = 20 * std::thread::available_parallelism().unwrap().get();
    let (answered, running) = flood(&server, strangers, |n| format!("198.51.{}.{}", 100 + n / 250, n % 250));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let again = server.login_with("192.0.2.9", Some(text(&known, "deviceProof")), "strong", "strong-pw").await;
    assert_eq!(again.status, StatusCode::OK, "{}", again.body);
    let stepup = server.bearer("192.0.2.9", text(&known, "accessToken"), "/auth/stepup", json!({"password": "strong-pw"})).await;
    assert_eq!(stepup.status, StatusCode::OK, "{}", stepup.body);
    let answered = answered.load(Ordering::SeqCst);
    assert!(answered < strangers * 2 / 3, "{answered} of {strangers} strangers were served first");
    for task in &running {
        task.abort();
    }
}

/// One address gets two checks at a time, so others wait for at most those.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_flood_from_one_address_does_not_hold_up_a_new_device_elsewhere() {
    let server = server().await;
    with_a_strong_password(&server).await;
    // Two at a time, a quarter of a second each: far more than the 8 seconds a check may wait.
    let (answered, running) = flood(&server, 160, |_| "198.51.100.1".into());
    tokio::time::sleep(Duration::from_millis(300)).await;
    let owner = server.login("192.0.2.9", "strong", "strong-pw").await;
    assert_eq!(owner.status, StatusCode::OK, "{}", owner.body);
    let answered = answered.load(Ordering::SeqCst);
    assert!(answered < 20, "{answered} of 160 were served first");
    // Who waited too long is told so in plain words, and it is not a wrong try.
    let mut busy = 0;
    for task in running {
        let answer = task.await.unwrap();
        if answer.status == StatusCode::TOO_MANY_REQUESTS {
            assert_eq!(answer.body["type"], "PasswordChecksBusy", "{}", answer.body);
            assert!(answer.retry_after.is_some());
            busy += 1;
        }
    }
    assert!(busy > 0, "160 checks at two a time take longer than anybody should wait");
    assert_eq!(server.state.login_guard.len().0, 160 - busy);
}

#[tokio::test]
async fn a_copied_and_void_proof_must_not_use_up_the_owners_sign_in_requests() {
    let server = server().await;
    let app = wabi_server::app_router::build_app_router(server.state.clone());
    let first = server.login(HOME, "Ronin", "owner-pw").await;
    let stolen = text(&first, "deviceProof").to_owned();
    // The owner notices and changes the password: the copied proof is void now.
    let changed = server.bearer(HOME, text(&first, "accessToken"), "/auth/change-password",
        json!({"currentPassword": "owner-pw", "newPassword": "owner-new"})).await;
    let own = text(&changed, "deviceProof").to_owned();
    junk(&app, "198.51.100.66", "/api/auth/login", &[(PROOF, &stolen)], 60).await;
    let owner = send(&app, HOME, "/api/auth/login", &[(PROOF, &own)], json!({"username": "Ronin", "password": "owner-new"})).await;
    assert_eq!(owner.status, StatusCode::OK, "{}", owner.body);
}

#[tokio::test]
async fn a_copied_proof_must_not_block_the_signed_in_owners_step_up() {
    let server = server().await;
    let own = server.login(HOME, "Ronin", "owner-pw").await;
    let proof = text(&own, "deviceProof");
    for _ in 0..FREE_TRIES {
        server.login_with("198.51.100.66", Some(proof), "Ronin", "guess").await;
    }
    let stepup = server.bearer(HOME, text(&own, "accessToken"), "/auth/stepup", json!({"password": "owner-pw"})).await;
    assert_eq!(stepup.status, StatusCode::OK, "{}", stepup.body);
}

#[tokio::test]
async fn shared_address_junk_must_not_stop_a_signed_in_persons_step_up() {
    let server = server().await;
    let app = wabi_server::app_router::build_app_router(server.state.clone());
    let own = server.login("127.0.0.1", "Ronin", "owner-pw").await;
    junk(&app, "127.0.0.1", "/api/auth/stepup", &[], 60).await;
    let bearer = format!("Bearer {}", text(&own, "accessToken"));
    let stepup = send(&app, "127.0.0.1", "/api/auth/stepup", &[("authorization", &bearer)], json!({"password": "owner-pw"})).await;
    assert_eq!(stepup.status, StatusCode::OK, "{}", stepup.body);
}

#[test]
fn every_spelling_that_reaches_one_name_must_share_one_count() {
    use wabidb::projections::users::{login_name_key, names_clash, Clash};
    let reaches = |account: &str, typed: &str| {
        account.to_lowercase() == typed.to_lowercase() || names_clash(account, typed.trim(), false) == Some(Clash::Exact)
    };
    let mut bad = vec![];
    // Letters whose lowercase form is the same.
    let mut by_lower: std::collections::HashMap<String, Vec<char>> = Default::default();
    for c in '\u{21}'..=char::MAX {
        by_lower.entry(c.to_lowercase().collect()).or_default().push(c);
    }
    for same in by_lower.values().filter(|same| same.len() > 1) {
        for typed in same {
            let (account, typed) = (format!("a{}b", same[0]), format!("a{typed}b"));
            if reaches(&account, &typed) && login_name_key(&account) != login_name_key(&typed) {
                bad.push((account, typed));
            }
        }
    }
    // A Greek sigma has two small forms.
    for (account, typed) in [("ΝΙΚΟΣ", "νικοσ"), ("νικος", "ΝΙΚΟΣ"), ("αΣ㎏", "ας㎏"), ("α\u{3a3}\u{338f}", "α\u{3c3}kg")] {
        if reaches(account, typed) && login_name_key(account) != login_name_key(typed) {
            bad.push((account.into(), typed.into()));
        }
    }
    for typed in ["@iris", "\u{FF20}iris", "\u{200D}@iris", "@Iris", "\u{FE6B}iris"] {
        if reaches("@iris", typed) && login_name_key("@iris") != login_name_key(typed) {
            bad.push(("@iris".into(), typed.into()));
        }
    }
    assert!(bad.is_empty(), "{bad:?}");
}

/// A name of megabytes is refused before it is compared with every account.
#[tokio::test]
async fn a_huge_typed_name_costs_no_more_than_a_short_one() {
    let server = server().await;
    for n in 0..100 {
        server.state.wdb.create_user(&format!("person{n}"), None, "").await.unwrap();
    }
    let start = std::time::Instant::now();
    assert_eq!(server.login(HOME, &"x".repeat(1_900_000), "guess").await.status, StatusCode::UNAUTHORIZED);
    assert!(start.elapsed() < Duration::from_secs(10), "{:?}", start.elapsed());
}

/// The server finishes a request whose sender has hung up.
#[tokio::test]
async fn a_request_cut_off_during_the_check_stays_counted() {
    let server = server().await;
    for _ in 0..FREE_TRIES {
        let cut = tokio::time::timeout(Duration::from_millis(30), server.login(HOME, "nobody", "guess")).await;
        assert!(cut.is_err(), "the hash takes longer than that");
        // The check itself runs on; let it end, so the next one starts at once.
        while server.state.login_guard.checks_running() > 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
    assert_eq!(server.login(HOME, "nobody", "guess").await.status, StatusCode::TOO_MANY_REQUESTS);
}

#[test]
fn racing_threads_neither_panic_nor_free_tries() {
    let guard = Arc::new(LoginGuard::with_room_for(8, 4));
    let threads: Vec<_> = (0..8u64).map(|t| {
        let guard = guard.clone();
        std::thread::spawn(move || {
            let mut held = std::collections::VecDeque::new();
            for n in 0..40_000u64 {
                let lanes = match (n * 31 + t) % 4 {
                    0 => guard.sign_in((n % 7) as i64, Some("a")),
                    1 => guard.known_device((n % 3) as i64, "b"),
                    2 => guard.clearing(1, (n % 5) as i64),
                    _ => guard.stranger(&source(&format!("2001:db8:{}::1", n % 5)), &format!("n{}", n % 9)),
                };
                if let Ok(attempt) = guard.admit(lanes) { held.push_back(attempt); }
                if held.len() > 3 {
                    let attempt = held.pop_front().unwrap();
                    if n % 3 == 0 { attempt.right() } else { attempt.wrong() }
                }
                if n % 97 == 0 { guard.clear_account((n % 7) as i64, &["n1", "n2"]); }
                if n % 53 == 0 { guard.skip_time_for_tests(Duration::from_secs(400)); }
            }
        })
    }).collect();
    for thread in threads { thread.join().unwrap(); }
    // Everything runs out: nothing is stuck as "being checked".
    guard.skip_time_for_tests(Duration::from_secs(10_000));
    guard.admit(guard.sign_in(99, None)).ok().unwrap().wrong();
    assert!(guard.len().0 == 0 && guard.len().1 == 1, "{:?}", guard.len());
    for n in 0..9 {
        for _ in 0..FREE_TRIES {
            assert!(guard.admit(guard.stranger(&source("192.0.2.1"), &format!("n{n}"))).map(|a| a.wrong()).is_ok());
        }
    }
}

#[tokio::test]
async fn sign_ins_and_a_recovery_at_once_do_not_deadlock() {
    let server = server().await;
    let codes = server.state.generate_recovery_codes(server.owner, 3).await.unwrap();
    let work = async {
        for code in codes {
            let logins = futures::future::join_all((0..4).map(|n| server.login(["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"][n], "Ronin", "owner-pw")));
            let recover = send(&server.app, HOME, "/auth/recover", &[], json!({"userId": server.owner, "code": code}));
            let (_, used) = tokio::join!(logins, recover);
            assert_eq!(used.status, StatusCode::OK);
        }
    };
    tokio::time::timeout(Duration::from_secs(60), work).await.expect("no deadlock");
}
