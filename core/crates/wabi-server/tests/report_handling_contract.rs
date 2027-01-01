//! The owner's `report_handling` setting ("Moderators can handle reports"):
//! moderators and admins by default, admins only when the owner says so or
//! when the setting cannot be read. Moderators always keep reading every
//! report and adding staff comments. All accounts and messages are fixtures.
use std::{path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

/// The configured admin is the seventh account created in a fresh store.
const CONFIGURED_ADMIN: i64 = 9;

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "report-handling-contract-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "test".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![CONFIGURED_ADMIN],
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

fn jwt(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("account-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()))
}

async fn request(app: &Router, method: Method, path: &str, token: &str, body: Value) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("content-type", "application/json")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))))
}

/// owner, admin A, admin B, moderator M, moderator N, member U, configured admin C.
struct Ranked { room: String, owner: u64, admin_a: u64, admin_b: u64, mod_m: u64, mod_n: u64, member_u: u64, configured: u64 }

async fn ranked(state: &AppState) -> Ranked {
    let mut ids = Vec::new();
    for name in ["owner", "admin-a", "admin-b", "mod-m", "mod-n", "member-u", "configured-c"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    assert_eq!(ids[6] as i64, CONFIGURED_ADMIN, "the configured admin id is predicted from creation order");
    state.wdb.claim_owner(ids[0]).await.unwrap();
    *state.owner_user_id.write().await = Some(ids[0] as i64);
    for (id, role) in [(ids[1], "Admin"), (ids[2], "Admin"), (ids[3], "Moderator"), (ids[4], "Moderator")] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": id,
            "workspaceId": "default-workspace", "role": role, "assignedBy": ids[0]})).await.unwrap();
    }
    let room = state.wdb.create_channel("ranked room", ChannelKind::Text, ids[0], false).await.unwrap();
    for id in &ids {
        state.wdb.add_channel_member(&room, *id, MemberRole::Member).await.unwrap();
    }
    assert!(state.is_admin(ids[6] as i64).await && !state.has_role(ids[6] as i64, "Admin").await);
    assert!(state.is_admin(ids[1] as i64).await && !state.is_owner(ids[1] as i64).await);
    assert!(state.has_role(ids[3] as i64, "Moderator").await && !state.is_admin(ids[3] as i64).await);
    Ranked { room, owner: ids[0], admin_a: ids[1], admin_b: ids[2], mod_m: ids[3], mod_n: ids[4], member_u: ids[5], configured: ids[6] }
}

/// The member reports a message written by `author` and gets the report id.
async fn report_about(state: &AppState, app: &Router, r: &Ranked, author: u64, text: &str) -> String {
    let message = state.wdb.send_message(&r.room, author, text, false, &[]).await.unwrap();
    let (status, body) = request(app, Method::POST, "/server-center/reports", &jwt(state, r.member_u),
        json!({"channelId": r.room, "messageId": message, "reason": "spam"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["report"]["id"].as_str().unwrap().to_string()
}

async fn report(state: &AppState, app: &Router, owner: u64, id: &str) -> Value {
    let (status, body) = request(app, Method::GET, "/server-center/reports", &jwt(state, owner), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["reports"].as_array().unwrap().iter().find(|item| item["id"] == id).cloned().unwrap()
}

const SETTING: &str = "/admin/policies/report_handling";
const REFUSED: &str = "On this server, reports are handled by admins";

async fn set(state: &AppState, app: &Router, actor: u64, body: Value) -> (StatusCode, Value) {
    request(app, Method::POST, SETTING, &jwt(state, actor), body).await
}

async fn list(state: &AppState, app: &Router, actor: u64) -> Value {
    let (status, body) = request(app, Method::GET, "/server-center/reports", &jwt(state, actor), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

/// Take, act and comment on a case, as `actor`.
async fn handle(state: &AppState, app: &Router, actor: u64, id: &str, what: &str) -> (StatusCode, Value) {
    let (method, body) = match what {
        "status" => (Method::PUT, json!({"status": "resolved", "assignToMe": true})),
        "action" => (Method::POST, json!({"kind": "channel_timeout", "minutes": 10, "reason": "x"})),
        _ => (Method::POST, json!({"body": "a staff note"})),
    };
    request(app, method, &format!("/server-center/reports/{id}/{what}"), &jwt(state, actor), body).await
}

fn file(dir: &Path) -> std::path::PathBuf {
    dir.join("admin_policies.json")
}

async fn start() -> (tempfile::TempDir, Arc<AppState>, Router, Ranked) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    // Stored as a moderator, an admin by configuration: the role word alone
    // would say the wrong thing about them.
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": r.configured,
        "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": r.owner})).await.unwrap();
    let app = app(&state);
    (dir, state, app, r)
}

#[tokio::test]
async fn admins_only_refuses_moderators_but_lets_them_read_and_comment() {
    let (dir, state, app, r) = start().await;
    // Nothing saved: a moderator handles reports, as before.
    let first = report_about(&state, &app, &r, r.member_u, "first").await;
    assert_eq!(list(&state, &app, r.mod_m).await["youMayHandleReports"], true);
    assert_eq!(handle(&state, &app, r.mod_m, &first, "status").await.0, StatusCode::OK);

    let (status, answer) = set(&state, &app, r.owner, json!({"moderatorsHandle": false})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let saved: Value = serde_json::from_slice(&std::fs::read(file(dir.path())).unwrap()).unwrap();
    assert_eq!(saved["report_handling"]["moderatorsHandle"], false);
    assert_eq!(saved["report_handling"]["changedBy"], r.owner);
    chrono::DateTime::parse_from_rfc3339(saved["report_handling"]["changedAt"].as_str().unwrap()).unwrap();

    let id = report_about(&state, &app, &r, r.member_u, "second").await;
    for what in ["status", "action"] {
        let (status, body) = handle(&state, &app, r.mod_m, &id, what).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(REFUSED)), "{what}");
    }
    let case = report(&state, &app, r.owner, &id).await;
    assert_eq!((&case["status"], &case["actions"], &case["assignedToUserId"]), (&json!("open"), &json!([]), &Value::Null));
    let blacklist = state.get_blacklist().await.unwrap();
    assert!(blacklist.is_channel_timed_out(&r.room, r.member_u as i64).await.is_none(), "a refused timeout holds");

    // Reading and commenting stay; the comment does not take the case.
    assert_eq!(handle(&state, &app, r.mod_m, &id, "comment").await.0, StatusCode::OK);
    let seen = list(&state, &app, r.mod_m).await;
    assert_eq!(seen["youMayHandleReports"], false);
    let case = seen["reports"].as_array().unwrap().iter().find(|case| case["id"] == id).unwrap();
    assert_eq!((&case["status"], &case["messageSnapshot"]), (&json!("open"), &json!("second")));
    assert_eq!(case["staffComments"][0]["body"], "a staff note");

    // Admins, one of them only by configuration, and the owner are not affected.
    for admin in [r.admin_a, r.configured, r.owner] {
        let id = report_about(&state, &app, &r, r.member_u, "for an admin").await;
        assert_eq!(list(&state, &app, admin).await["youMayHandleReports"], true);
        assert_eq!(handle(&state, &app, admin, &id, "comment").await.0, StatusCode::OK);
        assert_eq!(report(&state, &app, r.owner, &id).await["status"], "reviewing");
        for what in ["action", "status"] {
            let (status, body) = handle(&state, &app, admin, &id, what).await;
            assert_eq!(status, StatusCode::OK, "{admin} {what}: {body}");
        }
    }

    // Back on, without a password.
    assert_eq!(set(&state, &app, r.owner, json!({"moderatorsHandle": true})).await.0, StatusCode::OK);
    assert_eq!(handle(&state, &app, r.mod_m, &id, "status").await.0, StatusCode::OK);
}

#[tokio::test]
async fn only_the_owner_changes_report_handling() {
    let (dir, state, app, r) = start().await;
    for (actor, message) in [
        (r.admin_a, "Only the server owner can change this setting"),
        (r.configured, "Only the server owner can change this setting"),
        (r.mod_m, "Admin access required"),
        (r.member_u, "Admin access required"),
    ] {
        for body in [json!({"moderatorsHandle": false}), json!("nonsense")] {
            let (status, answer) = set(&state, &app, actor, body).await;
            assert_eq!((status, answer["error"].as_str()), (StatusCode::FORBIDDEN, Some(message)), "{actor}");
        }
    }
    for body in [json!({}), json!({"moderatorsHandle": "no"}), json!({"moderatorsHandle": false, "x": 1})] {
        assert_eq!(set(&state, &app, r.owner, body.clone()).await.0, StatusCode::BAD_REQUEST, "{body}");
    }
    assert!(!file(dir.path()).exists());
    let (status, answer) = request(&app, Method::GET, SETTING, &jwt(&state, r.admin_a), json!(null)).await;
    assert_eq!((status, &answer["config"]), (StatusCode::OK, &json!({"moderatorsHandle": true})));
    assert_eq!(request(&app, Method::GET, SETTING, &jwt(&state, r.mod_m), json!(null)).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_setting_that_cannot_be_read_means_admins_only_and_never_stops_the_owner() {
    let (dir, state, app, r) = start().await;
    let path = file(dir.path());
    let id = report_about(&state, &app, &r, r.member_u, "text").await;
    for (text, may) in [
        (Some(r#"{}"#), true),
        (Some(r#"{"report_handling":{"moderatorsHandle":true}}"#), true),
        (Some("not json"), false),
        (Some(""), false),
        (Some("[]"), false),
        (Some(r#"{"report_handling":true}"#), false),
        (Some(r#"{"report_handling":{}}"#), false),
        (Some(r#"{"report_handling":{"moderatorsHandle":"true"}}"#), false),
        (None, false), // a directory where the file should be
    ] {
        match text {
            Some(text) => std::fs::write(&path, text).unwrap(),
            None => { std::fs::remove_file(&path).unwrap(); std::fs::create_dir(&path).unwrap(); }
        }
        assert_eq!(list(&state, &app, r.mod_m).await["youMayHandleReports"], may, "{text:?}");
        let expected = if may { StatusCode::OK } else { StatusCode::FORBIDDEN };
        assert_eq!(handle(&state, &app, r.mod_m, &id, "status").await.0, expected, "{text:?}");
        for actor in [r.admin_a, r.owner] {
            assert_eq!(handle(&state, &app, actor, &id, "status").await.0, StatusCode::OK, "{text:?}");
        }
    }
}

#[tokio::test]
async fn moderators_still_read_every_report() {
    let (_dir, state, app, r) = start().await;
    assert_eq!(set(&state, &app, r.owner, json!({"moderatorsHandle": false})).await.0, StatusCode::OK);
    let gated = state.wdb.create_channel("gated", ChannelKind::Text, r.owner, false).await.unwrap();
    let group = state.wdb.create_channel("group", ChannelKind::GroupDm, r.member_u, true).await.unwrap();
    for (room, member) in [(&gated, r.admin_a), (&gated, r.admin_b), (&group, r.member_u), (&group, r.admin_b)] {
        state.wdb.add_channel_member(room, member, MemberRole::Member).await.unwrap();
    }
    let (status, _) = request(&app, Method::PUT, &format!("/server-center/channel-gates/{gated}"), &jwt(&state, r.owner), json!({"minRole": "admin"})).await;
    assert_eq!(status, StatusCode::OK);
    for (room, reporter, text) in [(&gated, r.admin_a, "gated canary"), (&group, r.member_u, "group canary")] {
        let message = state.wdb.send_message(room, r.admin_b, text, false, &[]).await.unwrap();
        let (status, body) = request(&app, Method::POST, "/server-center/reports", &jwt(&state, reporter),
            json!({"channelId": room, "messageId": message, "reason": "spam"})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let seen = list(&state, &app, r.mod_m).await.to_string();
    assert!(seen.contains("gated canary") && seen.contains("group canary"));
}

/// Once the owner's "admins only" is answered, nothing a moderator sent
/// before it still lands, however many requests were waiting.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_a_moderator_sent_lands_after_admins_only_is_confirmed() {
    let (dir, state, app, r) = start().await;
    let handled = |dir: &Path| {
        let saved: Value = serde_json::from_slice(&std::fs::read(dir.join("server_center.json")).unwrap()).unwrap();
        saved["reports"].as_array().unwrap().iter().filter(|case| case["status"] != "open").count()
    };
    for (round, what) in ["status", "comment", "action", "status", "comment"].into_iter().enumerate() {
        assert_eq!(set(&state, &app, r.owner, json!({"moderatorsHandle": true})).await.0, StatusCode::OK);
        // Two people in turn: one may have a hundred open reports.
        let r = Ranked { room: r.room.clone(), member_u: [r.member_u, r.mod_n][round % 2], ..r };
        let mut waiting = Vec::new();
        for n in 0..24 {
            let id = report_about(&state, &app, &r, r.member_u, &format!("{round} {n}")).await;
            let (state, app, moderator) = (state.clone(), app.clone(), r.mod_m);
            waiting.push(async move { handle(&state, &app, moderator, &id, what).await });
        }
        let waiting: Vec<_> = waiting.into_iter().map(tokio::spawn).collect();
        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
        assert_eq!(set(&state, &app, r.owner, json!({"moderatorsHandle": false})).await.0, StatusCode::OK);
        let confirmed = handled(dir.path());
        for request in waiting { request.await.unwrap(); }
        assert_eq!(handled(dir.path()), confirmed, "round {round}, {what}");
    }
}

/// The overview's number is the list's: what staff have not closed yet, as far as the person asking sees it.
#[tokio::test]
async fn the_overview_counts_the_open_reports_this_person_sees() {
    let (_dir, state, app, r) = start().await;
    let waiting = async |actor: u64| {
        let (status, body) = request(&app, Method::GET, "/admin/stats", &jwt(&state, actor), json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!body["extra"]["unavailableMetrics"].as_array().unwrap().contains(&json!("openReports")));
        body["overview"]["openReports"].as_u64().unwrap()
    };
    assert_eq!(waiting(r.owner).await, 0);
    let about_mod = report_about(&state, &app, &r, r.mod_n, "buy my watches").await;
    report_about(&state, &app, &r, r.admin_a, "buy my clocks").await;
    assert_eq!((waiting(r.owner).await, waiting(r.admin_b).await), (2, 2));
    // Nobody but the owner learns here that there is a report about themselves.
    assert_eq!(waiting(r.admin_a).await, 1);
    // Somebody looks into it: that is not closed yet.
    let path = format!("/server-center/reports/{about_mod}/status");
    let (status, body) = request(&app, Method::PUT, &path, &jwt(&state, r.admin_b), json!({"status": "reviewing", "assignToMe": true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(waiting(r.owner).await, 2);
    assert_eq!(handle(&state, &app, r.admin_b, &about_mod, "status").await.0, StatusCode::OK);
    assert_eq!((waiting(r.owner).await, waiting(r.admin_a).await), (1, 0));
}
