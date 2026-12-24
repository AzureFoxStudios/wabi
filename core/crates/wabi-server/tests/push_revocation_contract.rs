//! Owner decision 12 (docs/plans/2026-12-08-authorization-adjudication.md):
//! push notifications to a person's devices stop after a ban, a deactivation,
//! a staff password reset, a per-account sign-out, signing out one sign-in
//! or sign-everyone-out. A device that signs in again gets push at once.
//! The owner revoking one access token by its id removes only a device that
//! token itself registered; it does not end the sign-in, so a device that
//! registered with an earlier token of the same sign-in keeps push.
//!
//! Every push goes through `send_push_to_user`, which delivers only to
//! `deliverable_subscriptions`. Most tests check that set directly;
//! `sending_to_a_signed_out_account_attempts_no_delivery` goes through
//! `send_push_to_user` itself. Real delivery to a push service is not
//! testable here.
use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::push::{deliverable_subscriptions, send_push_to_user},
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    push_store::{now_ms, PushSubscriptionRecord},
    state::AppState,
    web_push::Urgency,
};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

const PASSWORD: &str = "member-password-1";

struct Fixture {
    _directory: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: u64,
    a: u64,
    b: u64,
}

fn server_config(path: &std::path::Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "push-revocation-fixture-only".into(),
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
    }
}

async fn fixture() -> Fixture {
    let (directory, state, owner, a, b) = community().await;
    let app = api(&state).layer(wabi_server::socketio::create_socket_layer(state.clone()));
    Fixture { _directory: directory, state, app, owner, a, b }
}

fn api(state: &Arc<AppState>) -> Router {
    wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone())
}

async fn community() -> (tempfile::TempDir, Arc<AppState>, u64, u64, u64) {
    let directory = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(directory.path())).await.unwrap());
    let hash = bcrypt::hash(PASSWORD, 4).unwrap();
    let owner = state.wdb.create_user("push-owner", None, &hash).await.unwrap();
    state.claim_ownership(owner as i64, "push-owner").await.unwrap();
    let a = state.wdb.create_user("push-member-a", None, &hash).await.unwrap();
    let b = state.wdb.create_user("push-member-b", None, &hash).await.unwrap();
    (directory, state, owner, a, b)
}

fn token(state: &AppState, uid: u64, jti: &str, iat: i64, stepup: bool) -> String {
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("account-{uid}"),
            is_guest: false,
            iat,
            exp: chrono::Utc::now().timestamp() + 600,
            jti: jti.into(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn record(uid: u64, device: &str, jti: &str, iat: i64) -> PushSubscriptionRecord {
    PushSubscriptionRecord {
        user_id: uid as i64,
        device_id: device.into(),
        endpoint: format!("https://push.invalid/{uid}/{device}"),
        p256dh: "p256dh".into(),
        auth: "auth".into(),
        platform: "test".into(),
        user_agent: None,
        updated_at_ms: now_ms(),
        session_jti: jti.into(),
        session_iat: iat,
    }
}

async fn register(state: &AppState, record: PushSubscriptionRecord) {
    state.push_store.upsert(record, 10).await.unwrap();
}

async fn deliverable(state: &AppState, uid: u64) -> Vec<String> {
    let mut devices: Vec<String> = deliverable_subscriptions(state, uid as i64)
        .await
        .into_iter()
        .map(|record| record.device_id)
        .collect();
    devices.sort();
    devices
}

async fn stored(state: &AppState, uid: u64) -> Vec<String> {
    let mut devices: Vec<String> = state
        .push_store
        .list_for_user(uid as i64)
        .await
        .into_iter()
        .map(|record| record.device_id)
        .collect();
    devices.sort();
    devices
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    bearer: Option<&str>,
    stepup: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(bearer) = bearer {
        builder = builder.header("authorization", format!("Bearer {bearer}"));
    }
    if let Some(stepup) = stepup {
        builder = builder.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

/// A real password sign-in, as the web client does it.
async fn sign_in(app: &Router, username: &str) -> String {
    let (status, body) = request(
        app,
        Method::POST,
        "/auth/login",
        None,
        None,
        json!({ "username": username, "password": PASSWORD }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["accessToken"]
        .as_str()
        .or_else(|| body["token"].as_str())
        .unwrap_or_else(|| panic!("no access token in {body}"))
        .to_string()
}

/// A real device registration over HTTP with a usable P-256 key.
async fn subscribe(app: &Router, bearer: &str, device: &str) -> (StatusCode, Value) {
    let key = p256::ecdsa::SigningKey::random(&mut rand::rngs::OsRng);
    let public = p256::PublicKey::from(key.verifying_key());
    request(
        app,
        Method::POST,
        "/push/subscribe",
        Some(bearer),
        None,
        json!({
            "endpoint": format!("https://push.invalid/http/{device}"),
            "keys": {
                "p256dh": URL_SAFE_NO_PAD.encode(public.to_sec1_bytes()),
                "auth": URL_SAFE_NO_PAD.encode([7u8; 16]),
            },
            "deviceId": device,
        }),
    )
    .await
}

#[tokio::test]
async fn revoked_user_devices_get_no_push() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "a-session", issued)).await;
    register(&f.state, record(f.b, "b-phone", "b-session", issued)).await;
    // Twin: with no revocation both devices are deliverable.
    assert_eq!(deliverable(&f.state, f.a).await, ["a-phone"]);
    assert_eq!(deliverable(&f.state, f.b).await, ["b-phone"]);

    f.state.revoke_user(f.a as i64).await.unwrap();
    assert!(deliverable(&f.state, f.a).await.is_empty(), "a signed-out account still gets push");
    assert!(stored(&f.state, f.a).await.is_empty(), "the cut-off device record is deleted");
    assert_eq!(deliverable(&f.state, f.b).await, ["b-phone"], "another account is untouched");

    // Twin: signing in right after the sign-out works at once.
    let fresh = sign_in(&f.app, "push-member-a").await;
    let (status, body) = subscribe(&f.app, &fresh, "a-phone-again").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(deliverable(&f.state, f.a).await, ["a-phone-again"]);
}

#[tokio::test]
async fn staff_reset_stops_push() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "a-session", issued)).await;
    register(&f.state, record(f.b, "b-phone", "b-session", issued)).await;
    let owner = token(&f.state, f.owner, "owner-session", issued, false);
    let stepup = token(&f.state, f.owner, "owner-stepup", issued, true);
    let (status, body) = request(
        &f.app,
        Method::POST,
        "/admin/users/reset-password",
        Some(&owner),
        Some(&stepup),
        json!({ "targetUserId": f.a, "newPassword": "a-brand-new-password" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(deliverable(&f.state, f.a).await.is_empty(), "push outlived a staff password reset");
    assert!(stored(&f.state, f.a).await.is_empty());
    assert_eq!(deliverable(&f.state, f.b).await, ["b-phone"]);
}

#[tokio::test]
async fn sign_everyone_out_stops_push_for_all() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.owner, "owner-phone", "owner-session", issued)).await;
    register(&f.state, record(f.a, "a-phone", "a-session", issued)).await;
    register(&f.state, record(f.b, "b-phone", "b-session", issued)).await;
    let owner = token(&f.state, f.owner, "owner-session", issued, false);
    let stepup = token(&f.state, f.owner, "owner-stepup", issued, true);
    let (status, body) =
        request(&f.app, Method::POST, "/admin/revoke/all", Some(&owner), Some(&stepup), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for uid in [f.owner, f.a, f.b] {
        assert!(deliverable(&f.state, uid).await.is_empty(), "account {uid} still gets push");
        assert!(stored(&f.state, uid).await.is_empty());
    }
}

#[tokio::test]
async fn owner_revoking_the_token_that_registered_a_device_removes_that_device() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "a-phone-session", issued)).await;
    register(&f.state, record(f.a, "a-laptop", "a-laptop-session", issued)).await;
    let owner = token(&f.state, f.owner, "owner-session", issued, false);
    let (status, body) = request(
        &f.app,
        Method::POST,
        "/admin/revoke/token",
        Some(&owner),
        Some(&token(&f.state, f.owner, "owner-stepup", issued, true)),
        json!({ "jti": "a-phone-session", "exp": issued + 600 }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(stored(&f.state, f.a).await, ["a-laptop"], "the revoked token's device is removed");
    assert_eq!(deliverable(&f.state, f.a).await, ["a-laptop"], "the other session keeps push");
}

#[tokio::test]
async fn real_server_ban_stops_push() {
    let f = fixture().await;
    let room = f.state.wdb.create_channel("push room", ChannelKind::Text, f.owner, false).await.unwrap();
    for uid in [f.owner, f.a, f.b] {
        f.state.wdb.add_channel_member(&room, uid, MemberRole::Member).await.unwrap();
    }
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "a-session", issued)).await;
    register(&f.state, record(f.b, "b-phone", "b-session", issued)).await;
    let message = f.state.wdb.send_message(&room, f.a, "reported", false, &[]).await.unwrap();
    let (status, body) = request(
        &f.app,
        Method::POST,
        "/server-center/reports",
        Some(&token(&f.state, f.b, "b-session", issued, false)),
        None,
        json!({ "channelId": room, "messageId": message, "reason": "spam" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let report = body["report"]["id"].as_str().unwrap().to_string();
    let owner = token(&f.state, f.owner, "owner-session", issued, false);
    let act = |kind: &'static str| {
        let (app, owner, report) = (f.app.clone(), owner.clone(), report.clone());
        async move {
            request(
                &app,
                Method::POST,
                &format!("/server-center/reports/{report}/action"),
                Some(&owner),
                None,
                json!({ "kind": kind, "reason": "push contract" }),
            )
            .await
        }
    };

    let (status, body) = act("server_ban").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(deliverable(&f.state, f.a).await.is_empty(), "a banned account still gets push");
    assert_eq!(deliverable(&f.state, f.b).await, ["b-phone"]);

    let (status, body) = act("lift_server_ban").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The ban signed the member out: the old device stays silent and is
    // deleted, until the member signs in again.
    assert!(deliverable(&f.state, f.a).await.is_empty(), "the ban's sign-out was forgotten");
    assert!(stored(&f.state, f.a).await.is_empty(), "the cut-off device record is deleted");
    let fresh = sign_in(&f.app, "push-member-a").await;
    let (status, body) = subscribe(&f.app, &fresh, "a-phone").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(deliverable(&f.state, f.a).await, ["a-phone"], "a new sign-in gets push at once");
}

#[tokio::test]
async fn deactivated_account_gets_no_push() {
    let f = fixture().await;
    register(&f.state, record(f.a, "a-phone", "a-session", now())).await;
    assert_eq!(deliverable(&f.state, f.a).await, ["a-phone"]);
    let projection = f.state.wdb.engine().projection_state();
    let mut user = wabidb::projections::users::decode_record(
        &projection.get("users", &f.a.to_be_bytes()).unwrap(),
    )
    .unwrap();
    user.is_active = false;
    projection.insert(
        "users",
        f.a.to_be_bytes().to_vec(),
        wabidb::projections::users::encode_record(&user),
        f.state.wdb.engine().barrier().current(),
    );
    assert!(deliverable(&f.state, f.a).await.is_empty(), "an inactive account still gets push");
    assert_eq!(stored(&f.state, f.a).await, ["a-phone"], "the record is kept, not deleted");
}

#[tokio::test]
async fn own_password_change_keeps_push_for_the_session_that_changed_it() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "a-phone-session", issued)).await;
    register(&f.state, record(f.a, "a-laptop", "a-laptop-session", issued)).await;
    let phone = token(&f.state, f.a, "a-phone-session", issued, false);
    let (status, body) = request(
        &f.app,
        Method::POST,
        "/auth/change-password",
        Some(&phone),
        None,
        json!({ "currentPassword": PASSWORD, "newPassword": "a-brand-new-password" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        deliverable(&f.state, f.a).await,
        ["a-phone"],
        "the session that changed the password keeps push; the other session's device does not"
    );
}

/// The claims inside a token this fixture signed, without checking expiry.
fn claims_of(state: &AppState, token: &str) -> JwtClaims {
    let mut validation = jsonwebtoken::Validation::default();
    validation.validate_exp = false;
    jsonwebtoken::decode::<JwtClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(state.config.jwt_secret.as_bytes()),
        &validation,
    )
    .unwrap()
    .claims
}

/// Owner's fifth reply, answer 8: signing out one sign-in ends it on the
/// server. Its push devices stop and are deleted even when the access token
/// had already expired (so the device's own push DELETE would be refused),
/// while another sign-in of the same account keeps push.
#[tokio::test]
async fn signing_out_one_sign_in_stops_its_push_only() {
    let f = fixture().await;
    let first = sign_in(&f.app, "push-member-a").await;
    let second = sign_in(&f.app, "push-member-a").await;
    let first_claims = claims_of(&f.state, &first);
    let second_claims = claims_of(&f.state, &second);
    assert_ne!(
        first_claims.jti.split_once('.').map(|(sign_in, _)| sign_in),
        second_claims.jti.split_once('.').map(|(sign_in, _)| sign_in),
        "two logins are two sign-ins"
    );
    register(&f.state, record(f.a, "a-phone", &first_claims.jti, first_claims.iat)).await;
    register(&f.state, record(f.a, "a-laptop", &second_claims.jti, second_claims.iat)).await;
    register(&f.state, record(f.b, "b-phone", "b-session", now())).await;
    // Twin: before the sign-out both sign-ins get push.
    assert_eq!(deliverable(&f.state, f.a).await, ["a-laptop", "a-phone"]);

    // The phone's access token has expired by the time it signs out.
    let expired = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims { exp: now() - 600, ..first_claims.clone() },
        &jsonwebtoken::EncodingKey::from_secret(f.state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    let (status, body) = request(&f.app, Method::POST, "/auth/logout", Some(&expired), None, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    assert_eq!(stored(&f.state, f.a).await, ["a-laptop"], "sign-out deletes that sign-in's device");
    assert_eq!(deliverable(&f.state, f.a).await, ["a-laptop"], "the other sign-in keeps push");
    assert_eq!(deliverable(&f.state, f.b).await, ["b-phone"], "another account is untouched");
}

/// A record of an ended sign-in that was not deleted at sign-out (for example
/// the deletion failed) is still never delivered to, and is deleted at the
/// next delivery attempt. Other sign-ins and legacy records are unaffected.
#[tokio::test]
async fn ended_sign_in_gets_no_push_at_delivery() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "0123abcd-0e0d.token-one", issued)).await;
    register(&f.state, record(f.a, "a-laptop", "4567cdef-0eee.token-two", issued)).await;
    register(&f.state, record(f.a, "a-legacy", "", issued)).await;
    assert_eq!(deliverable(&f.state, f.a).await, ["a-laptop", "a-legacy", "a-phone"]);

    f.state.end_sign_in("0123abcd-0e0d".into()).await.unwrap();
    assert_eq!(deliverable(&f.state, f.a).await, ["a-laptop", "a-legacy"], "an ended sign-in still gets push");
    assert_eq!(stored(&f.state, f.a).await, ["a-laptop", "a-legacy"], "the ended sign-in's device is deleted");
}

/// The send path itself, not only the filter: sending to a signed-out
/// account or an ended sign-in attempts no delivery at all (an empty set
/// returns (0, 0) before any push service is contacted) and deletes the
/// cut-off records. If sending read every stored record instead, it would
/// try the `push.invalid` endpoints and report failures.
#[tokio::test]
async fn sending_to_a_signed_out_account_attempts_no_delivery() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "a-phone", "a-session", issued)).await;
    register(&f.state, record(f.b, "b-phone", "0123abcd-0e0d.token-one", issued)).await;

    f.state.revoke_user(f.a as i64).await.unwrap();
    f.state.end_sign_in("0123abcd-0e0d".into()).await.unwrap();
    // The sign-out's own clean-up is not what is tested here: put the
    // ended sign-in's device back as if that deletion had failed.
    register(&f.state, record(f.b, "b-phone", "0123abcd-0e0d.token-one", issued)).await;

    let sent = send_push_to_user(&f.state, f.a as i64, &json!({}), Urgency::Normal, 60, None).await;
    assert_eq!(sent, (0, 0), "a delivery was attempted to a signed-out account");
    assert!(stored(&f.state, f.a).await.is_empty(), "the signed-out account's device is deleted");

    let sent = send_push_to_user(&f.state, f.b as i64, &json!({}), Urgency::Normal, 60, None).await;
    assert_eq!(sent, (0, 0), "a delivery was attempted to an ended sign-in");
    assert!(stored(&f.state, f.b).await.is_empty(), "the ended sign-in's device is deleted");
}

/// Asks the server about one push address, as the settings screen does.
async fn device_status(app: &Router, bearer: Option<&str>, endpoint: &str) -> (StatusCode, Value) {
    request(app, Method::POST, "/push/device-status", bearer, None, json!({ "endpoint": endpoint })).await
}

/// The settings screen asks whether this device really gets notifications.
/// The answer is about the caller's own account only, follows the same rule
/// as delivery, and asking changes nothing.
#[tokio::test]
async fn device_status_answers_only_for_the_callers_own_deliverable_device() {
    let f = fixture().await;
    let endpoint = "https://push.invalid/http/a-dev";
    let a = sign_in(&f.app, "push-member-a").await;
    let b = sign_in(&f.app, "push-member-b").await;
    let (status, body) = subscribe(&f.app, &a, "a-dev").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let listed = json!({ "registered": true, "eligible": true });
    let not_listed = json!({ "registered": false, "eligible": true });
    assert_eq!(device_status(&f.app, Some(&a), endpoint).await, (StatusCode::OK, listed.clone()));
    assert_eq!(device_status(&f.app, Some(&a), &format!("  {endpoint} ")).await, (StatusCode::OK, listed.clone()));

    // Somebody else's address and an unknown one: the same answer, and A keeps the device.
    let foreign = device_status(&f.app, Some(&b), endpoint).await;
    assert_eq!(foreign, (StatusCode::OK, not_listed.clone()));
    assert_eq!(device_status(&f.app, Some(&b), "https://push.invalid/http/nobody").await, foreign);
    assert_eq!(deliverable(&f.state, f.a).await, ["a-dev"]);

    // A sign-out of the account cuts the device off. Asking says so and deletes nothing.
    f.state.revoke_user(f.a as i64).await.unwrap();
    let a = sign_in(&f.app, "push-member-a").await;
    assert_eq!(device_status(&f.app, Some(&a), endpoint).await, (StatusCode::OK, not_listed.clone()));
    assert_eq!(stored(&f.state, f.a).await, ["a-dev"], "asking must not delete the record");
    let (status, body) = subscribe(&f.app, &a, "a-dev").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(device_status(&f.app, Some(&a), endpoint).await, (StatusCode::OK, listed));

    assert_eq!(request(&f.app, Method::POST, "/push/device-status", None, None, json!({})).await.0, StatusCode::UNAUTHORIZED);
    for bad in ["", "   ", &"x".repeat(2049)] {
        assert_eq!(device_status(&f.app, Some(&a), bad).await.0, StatusCode::BAD_REQUEST);
    }
}

/// Every way to cut a device off, asked about with a sign-in that still works
/// or a new one: the answer turns to "no".
#[tokio::test]
async fn device_status_says_no_after_every_cut_off() {
    let f = fixture().await;
    let issued = now();
    let endpoint = format!("https://push.invalid/{}/phone", f.a);
    let ask = || async {
        let fresh = sign_in(&f.app, "push-member-a").await;
        device_status(&f.app, Some(&fresh), &endpoint).await.1["registered"].clone()
    };
    let owner = token(&f.state, f.owner, "owner-session", issued, false);
    let stepup = token(&f.state, f.owner, "owner-stepup", issued, true);

    // This sign-in was signed out on its own.
    register(&f.state, record(f.a, "phone", "0123abcd-0e0d.token-one", issued)).await;
    assert_eq!(ask().await, true);
    f.state.end_sign_in("0123abcd-0e0d".into()).await.unwrap();
    assert_eq!(ask().await, false, "after signing that device out");

    // The owner signs everyone out.
    register(&f.state, record(f.a, "phone", "a-session", issued)).await;
    assert_eq!(ask().await, true);
    let (status, body) =
        request(&f.app, Method::POST, "/admin/revoke/all", Some(&owner), Some(&stepup), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(ask().await, false, "after sign everyone out");
}

/// A staff password reset cuts the device off. The member signs in with the
/// new password and is told the truth about it.
#[tokio::test]
async fn device_status_says_no_after_a_staff_password_reset() {
    let f = fixture().await;
    let issued = now();
    register(&f.state, record(f.a, "phone", "a-session", issued)).await;
    let (status, body) = request(
        &f.app,
        Method::POST,
        "/admin/users/reset-password",
        Some(&token(&f.state, f.owner, "owner-session", issued, false)),
        Some(&token(&f.state, f.owner, "owner-stepup", issued, true)),
        json!({ "targetUserId": f.a, "newPassword": PASSWORD }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let fresh = sign_in(&f.app, "push-member-a").await;
    let endpoint = format!("https://push.invalid/{}/phone", f.a);
    let (status, body) = device_status(&f.app, Some(&fresh), &endpoint).await;
    assert_eq!((status, &body["registered"]), (StatusCode::OK, &json!(false)), "{body}");
}

/// A guest and a bot key have no devices: they get a plain "no". A banned
/// person is refused before the question is looked at.
#[tokio::test]
async fn device_status_for_a_guest_a_bot_and_a_banned_person() {
    let f = fixture().await;
    let endpoint = "https://push.invalid/http/a-dev";
    let no = json!({ "registered": false, "eligible": false });

    let guest = f.state.wdb.create_user("push-guest", None, "!guest").await.unwrap();
    let guest_token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: guest.to_string(),
            username: "push-guest".into(),
            is_guest: true,
            iat: now(),
            exp: now() + 600,
            jti: "guest-session".into(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(f.state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    assert_eq!(device_status(&f.app, Some(&guest_token), endpoint).await, (StatusCode::OK, no.clone()));

    let bot = f.state.wdb.create_user("push-bot", None, "x").await.unwrap();
    let (key, _) = f.state.bot_registry.create(bot).await.unwrap();
    let response = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/push/device-status")
                .header("content-type", "application/json")
                .header("authorization", format!("Bot {key}"))
                .body(Body::from(json!({ "endpoint": endpoint }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), no);

    let a = sign_in(&f.app, "push-member-a").await;
    assert_eq!(subscribe(&f.app, &a, "a-dev").await.0, StatusCode::OK);
    f.state.get_blacklist().await.unwrap().add_user(f.a as i64, "test", None).await.unwrap();
    let (status, body) = device_status(&f.app, Some(&a), endpoint).await;
    assert!(status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN, "{status} {body}");
    assert!(body.get("registered").is_none(), "{body}");
}

/// A restore on the command line leaves the sign-out marker beside the data,
/// and the restored `web_push.json` still lists the devices of the backup.
/// The first start signs everyone out; from then on no listed device gets
/// push, and one registered after a new sign-in does.
#[tokio::test]
async fn a_restored_backup_sends_nothing_to_the_devices_it_lists() {
    // Without the socket layer: it would keep the first server alive.
    let (directory, state, _, a, b) = community().await;
    let app = api(&state);
    let old = sign_in(&app, "push-member-a").await;
    assert_eq!(subscribe(&app, &old, "a-phone").await.0, StatusCode::OK);
    register(&state, record(b, "b-legacy", "", now())).await;
    assert_eq!(deliverable(&state, a).await, ["a-phone"]);
    assert_eq!(deliverable(&state, b).await, ["b-legacy"]);
    drop(app);
    drop(state);

    // As the restore command writes it, one second later so that the devices
    // are clearly older than the restore.
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    std::fs::write(
        directory.path().join(wabi_server::instance_archive::RESTORE_SIGN_OUT_MARKER),
        format!("sign everyone out at the next start\nnot-before-unix-seconds: {}\n", now()),
    )
    .unwrap();
    let started = std::time::Instant::now();
    let state = loop {
        match AppState::new(server_config(directory.path())).await {
            Ok(state) => break Arc::new(state),
            // The first server's disk workers may hold the lock a moment longer.
            Err(error) if error.to_string().contains("already running") && started.elapsed().as_secs() < 10 => {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            Err(error) => panic!("the restored data did not open: {error:#}"),
        }
    };
    let app = api(&state);
    assert_eq!(stored(&state, a).await, ["a-phone"], "the backup's list is what is judged here");

    let fresh = sign_in(&app, "push-member-a").await;
    let (status, body) = device_status(&app, Some(&fresh), "https://push.invalid/http/a-phone").await;
    assert_eq!((status, &body["registered"]), (StatusCode::OK, &json!(false)), "{body}");
    assert!(deliverable(&state, a).await.is_empty(), "a device from before the restore still gets push");
    assert!(deliverable(&state, b).await.is_empty(), "an older device record without a sign-in still gets push");
    assert_eq!(subscribe(&app, &fresh, "a-phone-again").await.0, StatusCode::OK);
    assert_eq!(deliverable(&state, a).await, ["a-phone-again"]);
}
