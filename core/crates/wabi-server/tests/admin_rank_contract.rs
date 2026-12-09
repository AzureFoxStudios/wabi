//! Rank rule on admin revocation routes: only the owner signs every account
//! out or revokes a session by its id, and an admin revokes an upload only
//! when it strictly outranks the uploader and the file is not in a DM or
//! group. All accounts, tokens and files are fixtures.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
    upload_registry::UploadKind,
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "admin-rank-contract-only".into(),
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
        })
        .await
        .unwrap(),
    )
}

/// Owner, two RBAC admins and a member.
async fn seed(state: &AppState) -> (u64, u64, u64, u64) {
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    let admin_a = state.wdb.create_user("admin-a", None, "registered-test-hash").await.unwrap();
    let admin_b = state.wdb.create_user("admin-b", None, "registered-test-hash").await.unwrap();
    let member = state.wdb.create_user("member", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    for admin in [admin_a, admin_b] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({
                    "userId": admin, "workspaceId": "default-workspace",
                    "role": "Admin", "assignedBy": owner,
                }),
            )
            .await
            .unwrap();
    }
    (owner, admin_a, admin_b, member)
}

fn app(state: &Arc<AppState>) -> Router {
    create_api_router(state.clone()).with_state(state.clone())
}

/// A signed token with a known `jti`, issued a little in the past so a later
/// global revocation epoch certainly covers it.
fn token(state: &AppState, uid: u64, jti: &str, stepup: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp: now + 3600,
            iat: now - 10,
            jti: jti.to_string(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    bearer: &str,
    stepup: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"));
    if let Some(stepup) = stepup {
        req = req.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(
            req.body(Body::from(body.map(|v| v.to_string()).unwrap_or_default()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"body": String::from_utf8_lossy(&bytes)}));
    (status, value)
}

async fn me(app: &Router, bearer: &str) -> StatusCode {
    request(app, "GET", "/user/me", bearer, None, None).await.0
}

fn applied(state: &AppState) -> u64 {
    state.wdb.engine().projection_state().applied_commit_seq()
}

#[tokio::test]
async fn only_the_owner_signs_out_every_account() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, _, member) = seed(&state).await;
    let app = app(&state);
    let owner_token = token(&state, owner, "owner-session", false);
    let owner_stepup = token(&state, owner, "owner-stepup", true);
    let admin_token = token(&state, admin_a, "admin-session", false);
    let admin_stepup = token(&state, admin_a, "admin-stepup", true);
    let member_token = token(&state, member, "member-session", false);
    assert_eq!(me(&app, &owner_token).await, StatusCode::OK);
    assert_eq!(me(&app, &member_token).await, StatusCode::OK);

    let before = applied(&state);
    let (status, body) =
        request(&app, "POST", "/admin/revoke/all", &admin_token, Some(&admin_stepup), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a non-owner admin signed every account out: {body}");
    assert_eq!(applied(&state), before, "a refused global revocation wrote nothing");
    assert_eq!(me(&app, &owner_token).await, StatusCode::OK, "the owner is still signed in");
    assert_eq!(me(&app, &member_token).await, StatusCode::OK, "members are still signed in");

    let (status, body) =
        request(&app, "POST", "/admin/revoke/all", &owner_token, Some(&owner_stepup), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_ne!(me(&app, &member_token).await, StatusCode::OK, "the owner's revocation took effect");
}

#[tokio::test]
async fn only_the_owner_revokes_a_session_by_jti() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let owner_token = token(&state, owner, "owner-session", false);
    let admin_token = token(&state, admin_a, "admin-a-session", false);
    let peer_token = token(&state, admin_b, "admin-b-session", false);
    let member_token = token(&state, member, "member-session", false);

    for (jti, victim) in [("owner-session", &owner_token), ("admin-b-session", &peer_token), ("member-session", &member_token)] {
        let before = applied(&state);
        let (status, body) = request(
            &app,
            "POST",
            "/admin/revoke/token",
            &admin_token,
            None,
            Some(json!({"jti": jti})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "a non-owner admin revoked session {jti}: {body}");
        assert_eq!(applied(&state), before, "a refused session revocation wrote nothing");
        assert_eq!(me(&app, victim).await, StatusCode::OK, "session {jti} still works");
    }

    let (status, body) = request(
        &app,
        "POST",
        "/admin/revoke/token",
        &owner_token,
        None,
        Some(json!({"jti": "member-session"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(me(&app, &member_token).await, StatusCode::UNAUTHORIZED, "the revoked session is refused");
    assert_eq!(me(&app, &owner_token).await, StatusCode::OK);
}

#[tokio::test]
async fn upload_revocation_reaches_only_files_of_lower_rank_outside_conversations() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let text = state.wdb.create_channel("general", ChannelKind::Text, owner, false).await.unwrap();
    let group = state.wdb.create_channel("group", ChannelKind::GroupDm, member, false).await.unwrap();
    let files = [
        ("owner.bin", Some(text.clone()), Some(owner as i64)),
        ("peer.bin", Some(text.clone()), Some(admin_b as i64)),
        ("member.bin", Some(text.clone()), Some(member as i64)),
        ("group.bin", Some(group.clone()), Some(member as i64)),
        ("orphan.bin", Some(text.clone()), None),
        ("mine.bin", Some(group.clone()), Some(admin_a as i64)),
    ];
    for (name, channel, uploader) in files {
        state
            .upload_registry
            .record(name, name, channel, uploader, UploadKind::Attachment, 4)
            .await
            .unwrap();
    }
    let admin_token = token(&state, admin_a, "admin-a-session", false);
    let owner_token = token(&state, owner, "owner-session", false);
    let revoke = |bearer: String, filename: &'static str| {
        let app = app.clone();
        async move {
            request(&app, "POST", "/admin/uploads/revoke", &bearer, None, Some(json!({"filename": filename}))).await
        }
    };

    for filename in ["owner.bin", "peer.bin", "group.bin", "orphan.bin", "unregistered.bin"] {
        let before = applied(&state);
        let (status, body) = revoke(admin_token.clone(), filename).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "a non-owner admin revoked {filename}: {body}");
        assert!(!state.upload_registry.is_revoked(filename).await, "{filename} is still served");
        assert_eq!(applied(&state), before, "a refused revocation of {filename} wrote nothing");
    }

    let (status, body) = revoke(admin_token.clone(), "member.bin").await;
    assert_eq!(status, StatusCode::OK, "an admin revokes a member's channel file: {body}");
    assert!(state.upload_registry.is_revoked("member.bin").await, "and it then answers 410");
    let (status, body) = revoke(admin_token.clone(), "mine.bin").await;
    assert_eq!(status, StatusCode::OK, "an admin revokes its own file, even in a group: {body}");
    assert!(state.upload_registry.is_revoked("mine.bin").await);

    let (status, body) = revoke(owner_token.clone(), "peer.bin").await;
    assert_eq!(status, StatusCode::OK, "the owner revokes an admin's file: {body}");
    assert!(state.upload_registry.is_revoked("peer.bin").await);
}
