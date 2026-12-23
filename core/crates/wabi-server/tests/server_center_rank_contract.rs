//! Server Center staff powers follow the rank rule: a case action, a case
//! status, listed roles and role reactions reach another account (or its
//! message) only when the actor strictly outranks that account.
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
            jwt_secret: "server-center-rank-test-only".into(),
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

#[tokio::test]
async fn case_actions_need_strictly_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let blacklist = state.get_blacklist().await.unwrap();
    let act = |actor: u64, id: String, body: Value| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move { request(&app, Method::POST, &format!("/server-center/reports/{id}/action"), &token, body).await }
    };
    let timeout = json!({"kind": "channel_timeout", "minutes": 10, "reason": "cool off"});
    let lift = json!({"kind": "lift_channel_timeout", "reason": "lifted"});

    // Moderator N cannot time out moderator M, and nothing is journalled.
    let about_m = report_about(&state, &app, &r, r.mod_m, "moderator message").await;
    let (status, body) = act(r.mod_n, about_m.clone(), timeout.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a moderator timed out a peer moderator: {body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.mod_m as i64).await.is_none());
    assert_eq!(report(&state, &app, r.owner, &about_m).await["actions"], json!([]));

    // An admin can; a peer moderator cannot lift it, and the timeout stays.
    let (status, body) = act(r.admin_a, about_m.clone(), timeout.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.mod_m as i64).await.is_some());
    let (status, body) = act(r.mod_n, about_m.clone(), lift.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a moderator lifted a peer moderator's timeout: {body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.mod_m as i64).await.is_some());
    assert_eq!(report(&state, &app, r.owner, &about_m).await["actions"].as_array().unwrap().len(), 1);
    let (status, body) = act(r.admin_a, about_m.clone(), lift).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.mod_m as i64).await.is_none());

    // A configured admin is no higher than a stored admin; the owner is.
    let about_b = report_about(&state, &app, &r, r.admin_b, "admin message").await;
    let (status, body) = act(r.configured, about_b.clone(), timeout.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.admin_b as i64).await.is_none());
    let (status, body) = act(r.owner, about_b, timeout.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.admin_b as i64).await.is_some());

    // A moderator still acts on a member.
    let about_u = report_about(&state, &app, &r, r.member_u, "member message").await;
    let (status, body) = act(r.mod_n, about_u, timeout).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(blacklist.is_channel_timed_out(&r.room, r.member_u as i64).await.is_some());
}

#[tokio::test]
async fn case_status_about_equal_or_higher_rank_needs_a_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let set = |actor: u64, id: String| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move {
            request(&app, Method::PUT, &format!("/server-center/reports/{id}/status"), &token,
                json!({"status": "dismissed", "resolution": "nothing here", "assignToMe": true})).await
        }
    };

    let about_b = report_about(&state, &app, &r, r.admin_b, "admin message").await;
    let (status, body) = set(r.admin_a, about_b.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin closed a case about a peer admin: {body}");
    let unchanged = report(&state, &app, r.owner, &about_b).await;
    assert_eq!(unchanged["status"], "open");
    assert!(unchanged["resolution"].is_null() && unchanged["assignedToUserId"].is_null(), "{unchanged}");

    let about_n = report_about(&state, &app, &r, r.mod_n, "moderator message").await;
    let (status, body) = set(r.mod_m, about_n.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a moderator closed a case about a peer moderator: {body}");
    assert_eq!(report(&state, &app, r.owner, &about_n).await["status"], "open");
    let (status, body) = set(r.admin_a, about_n.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(report(&state, &app, r.owner, &about_n).await["status"], "dismissed");

    let (status, body) = set(r.owner, about_b.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(report(&state, &app, r.owner, &about_b).await["status"], "dismissed");

    // A moderator still handles a case about a member, and a missing case is 404.
    let about_u = report_about(&state, &app, &r, r.member_u, "member message").await;
    assert_eq!(set(r.mod_m, about_u).await.0, StatusCode::OK);
    assert_eq!(set(r.mod_m, "no-such-report".into()).await.0, StatusCode::NOT_FOUND);
}

async fn roles_setup(state: &AppState, app: &Router, owner: u64) -> String {
    let role = format!("community-{}", uuid::Uuid::new_v4());
    let (status, body) = request(app, Method::PUT, "/server-center/community-roles", &jwt(state, owner), json!({
        "expectedRevision": 0,
        "roles": [{"id": role, "name": "Banana Jammers", "description": "", "selfAssignable": true}],
        "channelRoles": {},
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    role
}

async fn role_holders(state: &AppState, app: &Router, owner: u64) -> Value {
    let (status, body) = request(app, Method::GET, "/server-center/role-holders", &jwt(state, owner), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

#[tokio::test]
async fn listed_roles_of_the_owner_or_a_peer_admin_need_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let role = roles_setup(&state, &app, r.owner).await;
    let put = |actor: u64, target: u64, roles: Value| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move {
            request(&app, Method::PUT, &format!("/server-center/members/{target}/roles"), &token, json!({"roleIds": roles})).await
        }
    };
    for target in [r.owner, r.admin_b] {
        let (status, body) = put(r.owner, target, json!([role])).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    for target in [r.owner, r.admin_b] {
        let (status, body) = put(r.admin_a, target, json!([])).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "admin A changed the listed roles of {target}: {body}");
        assert_eq!(role_holders(&state, &app, r.owner).await["holders"][target.to_string()], json!([role]));
    }

    let (status, body) = put(r.admin_a, r.mod_m, json!([role])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = put(r.admin_a, r.admin_a, json!([role])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = put(r.owner, r.admin_b, json!([])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let holders = role_holders(&state, &app, r.owner).await["holders"].clone();
    assert_eq!(holders[r.mod_m.to_string()], json!([role]));
    assert_eq!(holders[r.admin_a.to_string()], json!([role]));
    assert!(holders[r.admin_b.to_string()].as_array().map_or(true, Vec::is_empty), "{holders}");
}

#[tokio::test]
async fn listed_roles_rank_is_read_under_the_membership_writer() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let role = roles_setup(&state, &app, r.owner).await;
    let path = format!("/server-center/members/{}/roles", r.mod_m);
    let (status, body) = request(&app, Method::PUT, &path, &jwt(&state, r.owner), json!({"roleIds": [role]})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Hold the writer, as assign-role does, while admin A's request is in flight.
    let gate = state.membership_gate.clone().write_owned().await;
    let pending = tokio::spawn({
        let (app, token, path) = (app.clone(), jwt(&state, r.admin_a), path.clone());
        async move { request(&app, Method::PUT, &path, &token, json!({"roleIds": []})).await }
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!pending.is_finished(), "the request did not wait for the membership writer");
    // The owner makes M an admin while the writer is held.
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": r.mod_m,
        "workspaceId": "default-workspace", "role": "Admin", "assignedBy": r.owner})).await.unwrap();
    assert!(state.has_role(r.mod_m as i64, "Admin").await);
    drop(gate);
    let (status, body) = pending.await.unwrap();
    assert_eq!(status, StatusCode::FORBIDDEN, "admin A changed a peer admin's roles: {body}");
    assert_eq!(role_holders(&state, &app, r.owner).await["holders"][r.mod_m.to_string()], json!([role]));
}

#[tokio::test]
async fn role_reactions_go_only_on_messages_of_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let role = roles_setup(&state, &app, r.owner).await;
    let rules = json!([{"emojiId": "1F34C", "roleId": role}]);
    let put = |actor: u64, message: String, rules: Value| {
        let (app, token, room) = (app.clone(), jwt(&state, actor), r.room.clone());
        async move {
            request(&app, Method::PUT, &format!("/server-center/reaction-roles/{message}"), &token,
                json!({"channelId": room, "rules": rules})).await
        }
    };
    let post = |author: u64, text: &'static str| {
        let (state, room) = (state.clone(), r.room.clone());
        async move { state.wdb.send_message(&room, author, text, false, &[]).await.unwrap() }
    };

    let by_owner = post(r.owner, "owner message").await;
    let by_peer = post(r.admin_b, "peer admin message").await;
    for message in [&by_owner, &by_peer] {
        let (status, body) = put(r.admin_a, message.clone(), rules.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "admin A put role reactions on {message}: {body}");
        assert!(role_holders(&state, &app, r.owner).await["reactionRoles"].get(message.as_str()).is_none());
    }

    // Clearing is refused the same way once the owner has set rules.
    let (status, body) = put(r.owner, by_peer.clone(), rules.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(put(r.admin_a, by_peer.clone(), json!([])).await.0, StatusCode::FORBIDDEN);
    assert!(role_holders(&state, &app, r.owner).await["reactionRoles"].get(by_peer.as_str()).is_some());

    let by_member = post(r.member_u, "member message").await;
    let by_a = post(r.admin_a, "admin A message").await;
    let (status, body) = put(r.admin_a, by_member.clone(), rules.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = put(r.admin_a, by_a.clone(), rules.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = put(r.owner, by_a.clone(), json!([])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let listed = role_holders(&state, &app, r.owner).await["reactionRoles"].clone();
    assert!(listed.get(by_member.as_str()).is_some() && listed.get(by_a.as_str()).is_none(), "{listed}");
}

#[tokio::test]
async fn removing_a_listed_role_held_by_the_owner_or_a_peer_admin_needs_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let role = |name: &str| json!({"id": format!("community-{name}"), "name": name, "description": "", "selfAssignable": false});
    let list = |names: &[&str]| Value::Array(names.iter().map(|name| role(name)).collect());
    let put_list = |actor: u64, revision: u64, roles: Value| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move {
            request(&app, Method::PUT, "/server-center/community-roles", &token,
                json!({"expectedRevision": revision, "roles": roles, "channelRoles": {}})).await
        }
    };
    let give = |target: u64, ids: Value| {
        let (app, token) = (app.clone(), jwt(&state, r.owner));
        async move {
            let (status, body) = request(&app, Method::PUT, &format!("/server-center/members/{target}/roles"), &token,
                json!({"roleIds": ids})).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
    };
    let all = ["owners", "peers", "members", "selfs"];
    let (status, body) = put_list(r.owner, 0, list(&all)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    give(r.owner, json!(["community-owners"])).await;
    give(r.admin_b, json!(["community-peers"])).await;
    give(r.member_u, json!(["community-members"])).await;
    give(r.mod_m, json!(["community-members"])).await;
    give(r.admin_a, json!(["community-selfs"])).await;
    let before = role_holders(&state, &app, r.owner).await;
    assert_eq!(before["revision"], 1);

    // Admin A cannot drop a role the owner or a peer admin holds; nothing is written.
    for (kept, holder) in [(["peers", "members", "selfs"], r.owner), (["owners", "members", "selfs"], r.admin_b)] {
        let (status, body) = put_list(r.admin_a, 1, list(&kept)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "admin A removed a role held by {holder}: {body}");
        assert_eq!(role_holders(&state, &app, r.owner).await, before, "a refused removal changed the roles");
    }
    // The configured admin is no higher than a stored admin either.
    let (status, body) = put_list(r.configured, 1, list(&["owners", "members", "selfs"])).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(role_holders(&state, &app, r.owner).await, before);

    // Renaming a role the owner holds, keeping its id, is still allowed.
    let mut renamed = list(&all);
    renamed[0]["name"] = json!("Owners renamed");
    let (status, body) = put_list(r.admin_a, 1, renamed).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let after = role_holders(&state, &app, r.owner).await;
    assert_eq!(after["roles"][0]["name"], "Owners renamed");
    assert_eq!(after["holders"][r.owner.to_string()], json!(["community-owners"]));

    // A role held only by a member and a moderator, and one held by admin A itself, can go.
    let (status, body) = put_list(r.admin_a, 2, list(&["owners", "peers"])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let holders = role_holders(&state, &app, r.owner).await["holders"].clone();
    for gone in [r.member_u, r.mod_m, r.admin_a] {
        assert!(holders[gone.to_string()].as_array().map_or(true, Vec::is_empty), "{holders}");
    }

    // The owner removes the roles the owner and a peer admin hold.
    let (status, body) = put_list(r.owner, 3, list(&[])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let holders = role_holders(&state, &app, r.owner).await["holders"].clone();
    for gone in [r.owner, r.admin_b] {
        assert!(holders[gone.to_string()].as_array().map_or(true, Vec::is_empty), "{holders}");
    }
}

#[tokio::test]
async fn role_list_changes_do_not_clear_role_reactions_on_higher_rank_messages() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let role = roles_setup(&state, &app, r.owner).await;
    let put_list = |actor: u64, revision: u64, roles: Value| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move {
            request(&app, Method::PUT, "/server-center/community-roles", &token,
                json!({"expectedRevision": revision, "roles": roles, "channelRoles": {}})).await
        }
    };
    let link = |actor: u64, message: String| {
        let (app, token, room, role) = (app.clone(), jwt(&state, actor), r.room.clone(), role.clone());
        async move {
            let (status, body) = request(&app, Method::PUT, &format!("/server-center/reaction-roles/{message}"), &token,
                json!({"channelId": room, "rules": [{"emojiId": "1F34C", "roleId": role}]})).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
    };
    let by_owner = state.wdb.send_message(&r.room, r.owner, "owner message", false, &[]).await.unwrap();
    link(r.owner, by_owner.clone()).await;
    let before = role_holders(&state, &app, r.owner).await;
    let revision = before["revision"].as_u64().unwrap();

    // Flipping the role to staff-given (keeping its id), or deleting it while
    // nobody holds it, would clear the owner's links: refused, nothing written.
    for roles in [json!([{"id": role, "name": "Banana Jammers", "selfAssignable": false}]), json!([])] {
        let (status, body) = put_list(r.admin_a, revision, roles).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "admin A cleared the owner's role reactions: {body}");
        assert_eq!(role_holders(&state, &app, r.owner).await, before, "a refused change touched the roles");
    }

    // The owner still may.
    let (status, body) = put_list(r.owner, revision, json!([])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(role_holders(&state, &app, r.owner).await["reactionRoles"].get(by_owner.as_str()).is_none());
    let revision = revision + 1;
    let (status, body) = put_list(r.owner, revision,
        json!([{"id": role, "name": "Banana Jammers", "selfAssignable": true}])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // Links on a member's message are admin A's to clear.
    let by_member = state.wdb.send_message(&r.room, r.member_u, "member message", false, &[]).await.unwrap();
    link(r.admin_a, by_member.clone()).await;
    let (status, body) = put_list(r.admin_a, revision + 1,
        json!([{"id": role, "name": "Banana Jammers", "selfAssignable": false}])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(role_holders(&state, &app, r.owner).await["reactionRoles"].get(by_member.as_str()).is_none());
}

#[tokio::test]
async fn staff_comment_does_not_move_a_case_about_equal_or_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let comment = |actor: u64, id: String| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move { request(&app, Method::POST, &format!("/server-center/reports/{id}/comment"), &token, json!({"body": "looking"})).await }
    };

    // A peer moderator may discuss a case about moderator N, but it stays open.
    let about_n = report_about(&state, &app, &r, r.mod_n, "moderator message").await;
    let (status, body) = comment(r.mod_m, about_n.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let case = report(&state, &app, r.owner, &about_n).await;
    assert_eq!(case["status"], "open", "a peer moderator's comment moved the case: {case}");

    // Same for an admin commenting on a case about the owner or a peer admin.
    for subject in [r.owner, r.admin_b] {
        let about = report_about(&state, &app, &r, subject, "higher message").await;
        assert_eq!(comment(r.admin_a, about.clone()).await.0, StatusCode::OK);
        assert_eq!(report(&state, &app, r.owner, &about).await["status"], "open");
    }

    // A higher rank's comment still takes the case into review.
    let (status, body) = comment(r.admin_a, about_n.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(report(&state, &app, r.owner, &about_n).await["status"], "reviewing");

    // A moderator commenting on a member's case still moves it.
    let about_u = report_about(&state, &app, &r, r.member_u, "member message").await;
    assert_eq!(comment(r.mod_m, about_u.clone()).await.0, StatusCode::OK);
    assert_eq!(report(&state, &app, r.owner, &about_u).await["status"], "reviewing");
}

/// The member reports `author`'s message with a note of their own.
async fn report_with_note(state: &AppState, app: &Router, r: &Ranked, author: u64, text: &str, note: &str) -> String {
    let message = state.wdb.send_message(&r.room, author, text, false, &[]).await.unwrap();
    let (status, body) = request(app, Method::POST, "/server-center/reports", &jwt(state, r.member_u),
        json!({"channelId": r.room, "messageId": message, "reason": "spam", "comment": note})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["report"]["id"].as_str().unwrap().to_string()
}

async fn list_as(state: &AppState, app: &Router, actor: u64) -> Value {
    let (status, body) = request(app, Method::GET, "/server-center/reports", &jwt(state, actor), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

fn find(list: &Value, id: &str) -> Value {
    list["reports"].as_array().unwrap().iter().find(|item| item["id"] == id).cloned()
        .unwrap_or_else(|| panic!("report {id} missing from {list}"))
}

/// The record (row 18): a staff member sees nothing of a report about their
/// own message. The case is absent from their list, and no string tied to it
/// (its id, room, message, reason, quote, reporter or staff talk) appears.
fn assert_absent(list: &Value, id: &str, leaks: &[&str]) {
    let reports = list["reports"].as_array().unwrap();
    assert!(reports.iter().all(|item| item["id"] != id), "the subject's list shows case {id}: {list}");
    let text = list.to_string();
    for leaked in std::iter::once(id).chain(leaks.iter().copied()) {
        assert!(!text.contains(leaked), "the subject's list leaks {leaked:?}: {text}");
    }
}

fn assert_full_view(view: &Value, r: &Ranked, snapshot: &str, staff_comment: &str) {
    assert!(view.get("aboutYou").is_none(), "{view}");
    assert_eq!(view["reporterUserId"], r.member_u, "{view}");
    // The name of now; the sign-in of this fixture says `account-<id>`.
    assert_eq!(view["reporterUsername"], "member-u", "{view}");
    assert_eq!(view["comment"], "from member-u", "{view}");
    assert_eq!(view["messageSnapshot"], snapshot, "{view}");
    assert_eq!(view["staffComments"][0]["body"], staff_comment, "{view}");
}

#[tokio::test]
async fn a_reported_staff_member_cannot_open_the_report_about_them() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let comment = |actor: u64, id: String, text: &'static str| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move {
            let (status, body) = request(&app, Method::POST, &format!("/server-center/reports/{id}/comment"), &token, json!({"body": text})).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
    };

    let about_n = report_with_note(&state, &app, &r, r.mod_n, "secret moderator words", "from member-u").await;
    comment(r.admin_a, about_n.clone(), "member_u says this").await;
    let rule = wabi_server::api::server_center::SafetyRule {
        id: "rule-1".into(), enabled: true, name: "flag words".into(), pattern: "x".into(),
        r#match: wabi_server::api::server_center::SafetyMatch::Contains, case_sensitive: false,
        action: wabi_server::api::server_center::SafetyAction::Flag, timeout_minutes: None,
        reason: Some("flagged words".into()),
    };
    wabi_server::api::server_center::record_safety_flag(&state, &r.room, "msg-x", r.mod_n as i64, "mod-n", &rule).await.unwrap();

    // Moderator N sees neither case: not the report, not the safety flag.
    let mine = list_as(&state, &app, r.mod_n).await;
    assert!(mine["reports"].as_array().unwrap().is_empty(), "{mine}");
    let member_name = format!("account-{}", r.member_u);
    assert_absent(&mine, &about_n, &["member-u", &member_name, "secret moderator words", "member_u says this",
        "Safety rule", "flag words", "flagged words", "safety_flag", "msg-x", &r.room]);

    // Allowed twins: a peer moderator and an admin see the case whole.
    for viewer in [r.mod_m, r.admin_a] {
        let list = list_as(&state, &app, viewer).await;
        assert_full_view(&find(&list, &about_n), &r, "secret moderator words", "member_u says this");
        let flag_view = list["reports"].as_array().unwrap().iter().find(|item| item["source"] == "safety_flag").cloned().unwrap();
        assert!(flag_view.get("aboutYou").is_none(), "{flag_view}");
        assert_eq!(flag_view["reporterUsername"], "Safety rule", "{flag_view}");
    }

    // Admin B, with the owner's comment on the case about them.
    let about_b = report_with_note(&state, &app, &r, r.admin_b, "secret admin words", "from member-u").await;
    comment(r.owner, about_b.clone(), "owner looked").await;
    let b_list = list_as(&state, &app, r.admin_b).await;
    // (B's list holds the case about N, which names member U, so the leak
    // check here is on what only the case about B carries.)
    assert_absent(&b_list, &about_b, &["secret admin words", "owner looked"]);
    // Admin B still sees the case about moderator N, which is not about them.
    assert_full_view(&find(&b_list, &about_n), &r, "secret moderator words", "member_u says this");
    let a_list = list_as(&state, &app, r.admin_a).await;
    assert_full_view(&find(&a_list, &about_b), &r, "secret admin words", "owner looked");

    // The owner is exempt: a report about the owner's own message shows whole.
    let about_owner = report_with_note(&state, &app, &r, r.owner, "owner words", "from member-u").await;
    comment(r.admin_a, about_owner.clone(), "admin a looked").await;
    let o_list = list_as(&state, &app, r.owner).await;
    assert_full_view(&find(&o_list, &about_owner), &r, "owner words", "admin a looked");
}

#[tokio::test]
async fn a_report_from_a_dm_does_not_reach_the_staff_member_it_is_about() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    // Member U reports moderator N's message in the DM between the two of them,
    // with a free-text reason naming themselves.
    let dm = state.wdb.create_channel("u and n", ChannelKind::Dm, r.member_u, false).await.unwrap();
    for id in [r.member_u, r.mod_n] {
        state.wdb.add_channel_member(&dm, id, MemberRole::Member).await.unwrap();
    }
    let message = state.wdb.send_message(&dm, r.mod_n, "dm words", false, &[]).await.unwrap();
    let (status, body) = request(&app, Method::POST, "/server-center/reports", &jwt(&state, r.member_u),
        json!({"channelId": dm, "messageId": message, "reason": "from member-u in our dm"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let id = body["report"]["id"].as_str().unwrap().to_string();

    let n_list = list_as(&state, &app, r.mod_n).await;
    assert_absent(&n_list, &id, &[&dm, &message, "from member-u in our dm", "dm words", "member-u",
        &format!("account-{}", r.member_u)]);

    // The twins: a peer moderator, an admin and the owner see it whole.
    for viewer in [r.mod_m, r.admin_a, r.owner] {
        let case = find(&list_as(&state, &app, viewer).await, &id);
        assert_eq!(case["channelId"], dm, "{case}");
        assert_eq!(case["messageId"], message, "{case}");
        assert_eq!(case["reason"], "from member-u in our dm", "{case}");
        assert_eq!(case["reporterUserId"], r.member_u, "{case}");
    }
}

#[tokio::test]
async fn a_staff_member_cannot_handle_or_comment_on_a_report_about_them() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let r = ranked(&state).await;
    let app = app(&state);
    let refusal = "A report about your own message is handled by someone else";
    let set = |actor: u64, id: String| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move {
            request(&app, Method::PUT, &format!("/server-center/reports/{id}/status"), &token,
                json!({"status": "dismissed", "resolution": "mine", "assignToMe": true})).await
        }
    };
    let comment = |actor: u64, id: String| {
        let (app, token) = (app.clone(), jwt(&state, actor));
        async move { request(&app, Method::POST, &format!("/server-center/reports/{id}/comment"), &token, json!({"body": "context"})).await }
    };

    for subject in [r.mod_n, r.admin_a] {
        let about = report_about(&state, &app, &r, subject, "staff message").await;
        let (status, body) = set(subject, about.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "the subject handled their own case: {body}");
        assert_eq!(body["error"], refusal);
        let case = report(&state, &app, r.owner, &about).await;
        assert_eq!(case["status"], "open", "{case}");
        assert!(case["resolution"].is_null() && case["assignedToUserId"].is_null(), "{case}");

        let (status, body) = comment(subject, about.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "the subject commented on their own case: {body}");
        assert_eq!(body["error"], refusal);
        let case = report(&state, &app, r.owner, &about).await;
        assert_eq!(case["staffComments"], json!([]), "{case}");
        assert_eq!(case["status"], "open", "{case}");

        // Twins: a higher rank handles the same case.
        let handler = if subject == r.mod_n { r.admin_a } else { r.owner };
        let (status, body) = set(handler, about.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(report(&state, &app, r.owner, &about).await["status"], "dismissed");
    }

    // The owner is exempt on a report about the owner's own message.
    let about_owner = report_about(&state, &app, &r, r.owner, "owner message").await;
    let (status, body) = set(r.owner, about_owner.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(report(&state, &app, r.owner, &about_owner).await["status"], "dismissed");
    let fresh = report_about(&state, &app, &r, r.owner, "owner message again").await;
    let (status, body) = comment(r.owner, fresh.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(report(&state, &app, r.owner, &fresh).await["status"], "reviewing");
}
