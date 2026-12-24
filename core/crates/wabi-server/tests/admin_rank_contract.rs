//! Rank rule on admin revocation routes: only the owner signs every account
//! out or revokes a session by its id, and an admin revokes an upload only
//! when it strictly outranks the uploader and the file is not in a DM or
//! group. The owner removes a file stored in a DM or group it is not in only
//! after a 409 that names that chat, a resend carrying the chat's id and a log
//! line written first. All accounts, tokens and files are fixtures.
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
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
};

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

/// A stolen owner session alone must not be enough to sign somebody out: the owner
/// types the password again, as for signing an account or everybody out.
#[tokio::test]
async fn the_owner_types_the_password_again_to_revoke_a_session_by_jti() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, _, _, member) = seed(&state).await;
    let app = app(&state);
    let owner_token = token(&state, owner, "owner-session", false);
    let member_token = token(&state, member, "member-session", false);
    let revoke = |stepup: Option<String>| {
        let (app, bearer) = (app.clone(), owner_token.clone());
        async move {
            let body = Some(json!({"jti": "member-session"}));
            request(&app, "POST", "/admin/revoke/token", &bearer, stepup.as_deref(), body).await
        }
    };

    for (proof, stepup) in [
        ("no password proof", None),
        ("another account's password proof", Some(token(&state, member, "member-stepup", true))),
        ("the owner's ordinary token", Some(token(&state, owner, "owner-other-session", false))),
    ] {
        let before = applied(&state);
        let (status, body) = revoke(stepup).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{proof}: {body}");
        assert_eq!(applied(&state), before, "{proof} wrote something");
        assert_eq!(me(&app, &member_token).await, StatusCode::OK, "{proof} signed the member out");
    }

    let (status, body) = revoke(Some(token(&state, owner, "owner-stepup", true))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(me(&app, &member_token).await, StatusCode::UNAUTHORIZED);
}

/// `signin:<id>` names the entry an ended sign-in leaves behind. Written by hand
/// with an early expiry, it would stand in the way of the real ending.
#[tokio::test]
async fn revoking_by_jti_refuses_an_id_no_token_can_have() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, _, _, member) = seed(&state).await;
    let app = app(&state);
    let bearer = token(&state, owner, "owner-session", false);
    let stepup = token(&state, owner, "owner-stepup", true);
    let sign_in = "0b9a4c1e-5d0f-4a52-9a37-6f1f0d5b7c11";
    let jti = format!("{sign_in}.7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f");
    let member_token = token(&state, member, &jti, false);
    let revoke = |body: Value| request(&app, "POST", "/admin/revoke/token", &bearer, Some(&stepup), Some(body));

    for jti in ["".into(), "  ".into(), format!("signin:{sign_in}"), format!("signin:{jti}")] {
        let before = applied(&state);
        let (status, body) = revoke(json!({"jti": jti, "exp": 1})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{jti:?}: {body}");
        assert_eq!(applied(&state), before, "{jti:?} wrote something");
    }
    assert_eq!(me(&app, &member_token).await, StatusCode::OK);

    let (status, body) = revoke(json!({"jti": jti})).await;
    assert_eq!((status, &body["ended"]), (StatusCode::OK, &json!("sign-in")), "{body}");
    assert_eq!(me(&app, &member_token).await, StatusCode::UNAUTHORIZED);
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

    // The admin's own password proof changes nothing: this one is for the owner.
    let admin_stepup = token(&state, admin_a, "admin-a-stepup", true);
    for (jti, victim) in [("owner-session", &owner_token), ("admin-b-session", &peer_token), ("member-session", &member_token)] {
        let before = applied(&state);
        let (status, body) = request(
            &app,
            "POST",
            "/admin/revoke/token",
            &admin_token,
            Some(&admin_stepup),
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
        Some(&token(&state, owner, "owner-stepup", true)),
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

async fn private_chat(state: &AppState, name: &str, kind: ChannelKind, members: &[u64]) -> String {
    let id = state.wdb.create_channel(name, kind, members[0], false).await.unwrap();
    for member in members {
        state.wdb.add_channel_member(&id, *member, MemberRole::Member).await.unwrap();
    }
    id
}

fn removal_log(dir: &Path) -> Vec<Value> {
    match std::fs::read_to_string(dir.join("private_file_removals.jsonl")) {
        Ok(text) => text.lines().map(|line| serde_json::from_str(line).unwrap()).collect(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => panic!("removal log unreadable: {error}"),
    }
}

#[tokio::test]
async fn owner_removes_a_private_chat_file_only_after_confirming_that_chat() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let g = private_chat(&state, "secret group", ChannelKind::GroupDm, &[member, admin_b]).await;
    let d = private_chat(&state, "dm canary", ChannelKind::Dm, &[member, admin_b]).await;
    let h = private_chat(&state, "owner group", ChannelKind::GroupDm, &[owner, member]).await;
    let t = state.wdb.create_channel("general", ChannelKind::Text, owner, false).await.unwrap();
    for (name, channel, uploader) in [
        ("g.bin", &g, member),
        ("d.bin", &d, member),
        ("h.bin", &h, member),
        ("t.bin", &t, member),
        ("owned.bin", &g, owner),
    ] {
        state
            .upload_registry
            .record(name, name, Some(channel.clone()), Some(uploader as i64), UploadKind::Attachment, 4)
            .await
            .unwrap();
    }
    std::fs::create_dir_all(dir.path().join("uploads")).unwrap();
    let d_bytes = dir.path().join("uploads").join("d.bin");
    std::fs::write(&d_bytes, b"dddd").unwrap();
    let owner_token = token(&state, owner, "owner-session", false);
    let admin_token = token(&state, admin_a, "admin-a-session", false);
    let revoke = |bearer: String, body: Value| {
        let app = app.clone();
        async move { request(&app, "POST", "/admin/uploads/revoke", &bearer, None, Some(body)).await }
    };

    // 1. No confirm: a 409 naming the chat, and nothing changes.
    let before = applied(&state);
    let (status, body) = revoke(owner_token.clone(), json!({"filename": "g.bin"})).await;
    assert_eq!(status, StatusCode::CONFLICT, "the owner revoked a private chat's file unasked: {body}");
    assert_eq!(body["code"], "confirm_private_chat_removal", "{body}");
    assert_eq!(body["conversationId"], g.as_str(), "{body}");
    assert_eq!(body["conversationName"], "secret group", "{body}");
    assert!(!state.upload_registry.is_revoked("g.bin").await);
    assert_eq!(applied(&state), before, "a 409 wrote nothing");
    assert!(removal_log(dir.path()).is_empty(), "a 409 is not logged");

    // 2. Confirming another chat's id is not a confirm.
    let (status, body) =
        revoke(owner_token.clone(), json!({"filename": "g.bin", "confirmConversationId": d})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert!(!state.upload_registry.is_revoked("g.bin").await);
    assert_eq!(applied(&state), before);
    assert!(removal_log(dir.path()).is_empty());

    // The rank twin: an admin with the right confirm is still refused.
    let (status, body) =
        revoke(admin_token.clone(), json!({"filename": "g.bin", "confirmConversationId": g})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "server rank reached into a group: {body}");
    assert!(!state.upload_registry.is_revoked("g.bin").await);
    assert_eq!(applied(&state), before);
    assert!(removal_log(dir.path()).is_empty());

    // 3. The right confirm: revoked, and one log line without the chat's name.
    let (status, body) =
        revoke(owner_token.clone(), json!({"filename": "g.bin", "confirmConversationId": g})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.upload_registry.is_revoked("g.bin").await);
    let log = removal_log(dir.path());
    assert_eq!(log.len(), 1, "{log:?}");
    assert_eq!(log[0]["action"], "revoke");
    assert_eq!(log[0]["filename"], "g.bin");
    assert_eq!(log[0]["conversationId"], g.as_str());
    assert_eq!(log[0]["conversationKind"], "group");
    assert_eq!(log[0]["actorUserId"], owner as i64);
    assert_eq!(log[0]["uploaderId"], member as i64);
    let raw = std::fs::read_to_string(dir.path().join("private_file_removals.jsonl")).unwrap();
    assert!(!raw.contains("secret group"), "the log holds no chat name: {raw}");

    // Twins: a public channel, a group the owner is in, and the owner's own file.
    for filename in ["t.bin", "h.bin", "owned.bin"] {
        let (status, body) = revoke(owner_token.clone(), json!({"filename": filename})).await;
        assert_eq!(status, StatusCode::OK, "{filename}: {body}");
        assert!(state.upload_registry.is_revoked(filename).await, "{filename}");
    }
    assert_eq!(removal_log(dir.path()).len(), 1, "only private-chat removals are logged");

    // 4. Deleting the bytes of a DM file: a 409 naming both people, then the confirm.
    let before = applied(&state);
    let (status, body) =
        request(&app, "DELETE", "/server-center/storage/d.bin", &owner_token, None, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "confirm_private_chat_removal", "{body}");
    assert_eq!(body["conversationId"], d.as_str(), "{body}");
    let name = body["conversationName"].as_str().unwrap_or_default();
    assert!(name.contains("member") && name.contains("admin-b"), "the DM is named by both people: {body}");
    assert!(d_bytes.exists(), "a 409 deletes nothing");
    assert!(!state.upload_registry.is_revoked("d.bin").await);
    assert_eq!(applied(&state), before);
    assert_eq!(removal_log(dir.path()).len(), 1);

    let (status, body) = request(
        &app,
        "DELETE",
        &format!("/server-center/storage/d.bin?confirmConversationId={d}"),
        &owner_token,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!d_bytes.exists(), "the bytes are gone");
    let log = removal_log(dir.path());
    assert_eq!(log.len(), 2, "{log:?}");
    assert_eq!(log[1]["action"], "delete_bytes");
    assert_eq!(log[1]["filename"], "d.bin");
    assert_eq!(log[1]["conversationKind"], "dm");
}

#[tokio::test]
async fn owner_private_chat_removal_is_refused_when_it_cannot_be_logged() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, _, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let g = private_chat(&state, "secret group", ChannelKind::GroupDm, &[member, admin_b]).await;
    state
        .upload_registry
        .record("g.bin", "g.bin", Some(g.clone()), Some(member as i64), UploadKind::Attachment, 4)
        .await
        .unwrap();
    std::fs::create_dir_all(dir.path().join("private_file_removals.jsonl")).unwrap();
    let owner_token = token(&state, owner, "owner-session", false);
    let before = applied(&state);
    let (status, body) = request(
        &app,
        "POST",
        "/admin/uploads/revoke",
        &owner_token,
        None,
        Some(json!({"filename": "g.bin", "confirmConversationId": g})),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "an unlogged removal went ahead: {body}");
    assert!(!state.upload_registry.is_revoked("g.bin").await, "nothing was removed");
    assert_eq!(applied(&state), before, "nothing was written");
}

/// The raw answer bytes, so two answers can be compared byte for byte and
/// searched for names that must not appear anywhere in them.
async fn raw_get(app: &Router, path: &str, bearer: &str) -> (StatusCode, String) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(path)
                .header("authorization", format!("Bearer {bearer}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

fn filenames(rows: &Value) -> std::collections::BTreeSet<String> {
    rows.as_array()
        .unwrap_or_else(|| panic!("files is not a list: {rows}"))
        .iter()
        .map(|row| row["filename"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn admins_are_not_listed_files_stored_in_private_chats_they_are_not_in() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let g = private_chat(&state, "secret group", ChannelKind::GroupDm, &[member, admin_b]).await;
    let d = private_chat(&state, "dm canary", ChannelKind::Dm, &[member, admin_b]).await;
    let h = private_chat(&state, "shared group", ChannelKind::GroupDm, &[admin_a, member]).await;
    let t = state.wdb.create_channel("general", ChannelKind::Text, owner, false).await.unwrap();
    let records: [(&str, &str, Option<String>, i64, UploadKind); 7] = [
        ("g.bin", "g-canary.pdf", Some(g.clone()), member as i64, UploadKind::Attachment),
        ("d.bin", "d-canary.pdf", Some(d.clone()), member as i64, UploadKind::Attachment),
        ("gone.bin", "gone-canary.pdf", Some("dm-gone-123".into()), member as i64, UploadKind::Attachment),
        ("h.bin", "h-shared.pdf", Some(h.clone()), member as i64, UploadKind::Attachment),
        ("t.bin", "t-public.pdf", Some(t.clone()), member as i64, UploadKind::Attachment),
        ("mine.bin", "mine-own.pdf", Some(g.clone()), admin_a as i64, UploadKind::Attachment),
        ("avatar.bin", "avatar-pic.png", None, owner as i64, UploadKind::Avatar),
    ];
    for (name, original, channel, uploader, kind) in records {
        state.upload_registry.record(name, original, channel, Some(uploader), kind, 4).await.unwrap();
    }
    let admin_a_token = token(&state, admin_a, "admin-a-session", false);
    let admin_b_token = token(&state, admin_b, "admin-b-session", false);
    let owner_token = token(&state, owner, "owner-session", false);
    let before = applied(&state);
    let visible: std::collections::BTreeSet<String> =
        ["h.bin", "t.bin", "mine.bin", "avatar.bin"].into_iter().map(String::from).collect();

    // (1) Admin > Storage for an admin outside g, d and the gone DM.
    let (status, raw) = raw_get(&app, "/server-center/storage", &admin_a_token).await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    let body: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(filenames(&body["files"]), visible, "{body}");
    let d_quoted = format!("\"{d}\"");
    for hidden in ["g.bin", "g-canary", "d.bin", "d-canary", "gone.bin", "dm-gone-123", d_quoted.as_str()] {
        assert!(!raw.contains(hidden), "the storage list names {hidden}: {raw}");
    }
    for row in body["files"].as_array().unwrap() {
        let name = row["filename"].as_str().unwrap();
        if row["channelId"] == g.as_str() {
            assert_eq!(name, "mine.bin", "g's id is shown only on the admin's own upload: {row}");
        }
        if row["uploaderId"] == member as i64 {
            assert!(name == "h.bin" || name == "t.bin", "member is named as uploader of {name}: {row}");
        }
    }
    assert_eq!(raw.matches(&format!("\"{g}\"")).count(), 1, "g's id appears once: {raw}");
    assert_eq!(body["totalBytes"], 28, "{body}");
    assert_eq!(body["fileCount"], 7, "{body}");
    assert_eq!(body["hiddenPrivateFiles"], 3, "{body}");
    let attachments = body["summary"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["kind"] == "attachment")
        .unwrap_or_else(|| panic!("no attachment summary: {body}"))
        .clone();
    assert_eq!(attachments["count"], 6, "{body}");
    assert_eq!(attachments["bytes"], 24, "{body}");

    // (2) The owner still sees every row.
    let (status, body) = request(&app, "GET", "/server-center/storage", &owner_token, None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["files"].as_array().unwrap().len(), 7, "{body}");
    assert_eq!(body["hiddenPrivateFiles"], 0, "{body}");
    assert_eq!(body["fileCount"], 7, "{body}");

    // (3) GET /admin/uploads follows the same rule.
    let (status, raw) = raw_get(&app, "/admin/uploads", &admin_a_token).await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    let body: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(filenames(&body["files"]), visible, "{body}");
    for hidden in ["g.bin", "g-canary", "d.bin", "gone.bin", "dm-gone-123", d_quoted.as_str()] {
        assert!(!raw.contains(hidden), "the uploads list names {hidden}: {raw}");
    }
    let (status, hidden_chat) = raw_get(&app, &format!("/admin/uploads?channel_id={d}"), &admin_a_token).await;
    assert_eq!(status, StatusCode::OK, "{hidden_chat}");
    let (status, unknown) = raw_get(&app, "/admin/uploads?channel_id=no-such-channel", &admin_a_token).await;
    assert_eq!(status, StatusCode::OK, "{unknown}");
    assert_eq!(hidden_chat, unknown, "a hidden chat answers like an unknown id");
    let (status, body) =
        request(&app, "GET", &format!("/admin/uploads?channel_id={d}"), &admin_b_token, None, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(filenames(&body["files"]), ["d.bin".to_string()].into_iter().collect(), "{body}");

    // (4) Listing writes nothing.
    assert_eq!(applied(&state), before, "a list wrote to the store");
}

#[tokio::test]
async fn admin_revoke_refusal_for_a_private_chat_file_names_no_uploader() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let g = private_chat(&state, "secret group", ChannelKind::GroupDm, &[member, admin_b]).await;
    let records: [(&str, String, Option<i64>); 5] = [
        ("up.bin", g.clone(), Some(admin_b as i64)),
        ("none.bin", g.clone(), None),
        ("low.bin", g.clone(), Some(member as i64)),
        ("gone.bin", "dm-gone-123".into(), Some(member as i64)),
        ("mine.bin", g.clone(), Some(admin_a as i64)),
    ];
    for (name, channel, uploader) in records {
        state
            .upload_registry
            .record(name, name, Some(channel), uploader, UploadKind::Attachment, 4)
            .await
            .unwrap();
    }
    let admin_token = token(&state, admin_a, "admin-a-session", false);

    for filename in ["up.bin", "none.bin", "low.bin", "gone.bin"] {
        let before = applied(&state);
        let (status, body) = request(
            &app,
            "POST",
            "/admin/uploads/revoke",
            &admin_token,
            None,
            Some(json!({"filename": filename})),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "an admin outside the chat revoked {filename}: {body}");
        assert_eq!(
            body["error"],
            json!("Files in private conversations are not revoked by server rank"),
            "the refusal for {filename} says nothing about its uploader: {body}"
        );
        assert!(!state.upload_registry.is_revoked(filename).await, "{filename} is still served");
        assert_eq!(applied(&state), before, "a refused revocation of {filename} wrote nothing");
    }

    let (status, body) = request(
        &app,
        "POST",
        "/admin/uploads/revoke",
        &admin_token,
        None,
        Some(json!({"filename": "mine.bin"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "an admin still revokes its own file in that chat: {body}");
    assert!(state.upload_registry.is_revoked("mine.bin").await);
}

/// Upload `bytes` through `POST /blobs/upload` as `bearer`, tagged with
/// `channel_id` when given.
async fn upload_blob(app: &Router, bearer: &str, name: &str, channel_id: Option<&str>, bytes: &[u8]) {
    let (status, body) = try_upload_blob(app, bearer, name, channel_id, bytes).await;
    assert_eq!(status, StatusCode::OK, "upload {name}: {body}");
}

async fn try_upload_blob(
    app: &Router,
    bearer: &str,
    name: &str,
    channel_id: Option<&str>,
    bytes: &[u8],
) -> (StatusCode, String) {
    let mut uri = format!("/blobs/upload?originalName={name}&mimeType=text%2Fplain");
    if let Some(channel_id) = channel_id {
        uri.push_str(&format!("&channelId={channel_id}"));
    }
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .header("authorization", format!("Bearer {bearer}"))
                .header("content-type", "application/octet-stream")
                .body(Body::from(bytes.to_vec()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&body).into_owned())
}

async fn store_tagged_blob(state: &AppState, uploader: u64, name: &str, tag: &str, bytes: &[u8]) {
    state
        .blob_registry
        .store_blob(
            bytes,
            name.to_string(),
            "text/plain".to_string(),
            Some(uploader.to_string()),
            Some(tag.to_string()),
            None,
            None,
        )
        .await
        .unwrap();
}

fn blob_names(raw: &str) -> std::collections::BTreeSet<String> {
    let body: Value = serde_json::from_str(raw).unwrap();
    body["blobs"]
        .as_array()
        .unwrap_or_else(|| panic!("blobs is not a list: {body}"))
        .iter()
        .map(|blob| blob["originalName"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn admins_are_not_listed_blobs_tagged_with_private_chats_they_are_not_in() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let g = private_chat(&state, "secret group", ChannelKind::GroupDm, &[member, admin_b]).await;
    let t = state.wdb.create_channel("general", ChannelKind::Text, owner, false).await.unwrap();
    let member_token = token(&state, member, "member-session", false);
    let admin_a_token = token(&state, admin_a, "admin-a-session", false);
    let admin_b_token = token(&state, admin_b, "admin-b-session", false);
    let owner_token = token(&state, owner, "owner-session", false);
    state.wdb.add_channel_member(&t, member, MemberRole::Member).await.unwrap();
    upload_blob(&app, &member_token, "g-blob.txt", Some(&g), b"g blob bytes").await;
    // Stored directly: stands in for a record tagged before the upload route checked tags.
    store_tagged_blob(&state, member, "gone-blob.txt", "dm-gone-123", b"gone blob bytes").await;
    upload_blob(&app, &member_token, "t-blob.txt", Some(&t), b"t blob bytes").await;
    upload_blob(&app, &member_token, "free-blob.txt", None, b"free blob bytes").await;
    // Stored directly: stands in for a record tagged before the upload route checked tags.
    store_tagged_blob(&state, admin_a, "mine-blob.txt", &g, b"mine blob bytes").await;
    let before = applied(&state);
    let set = |names: &[&str]| -> std::collections::BTreeSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    };

    // (1) An admin outside g and the gone DM is not told those blobs exist.
    let (status, raw) = raw_get(&app, "/blobs", &admin_a_token).await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    assert_eq!(blob_names(&raw), set(&["t-blob.txt", "free-blob.txt", "mine-blob.txt"]), "{raw}");
    for hidden in ["g-blob", "dm-gone-123", "gone-blob"] {
        assert!(!raw.contains(hidden), "the blob list names {hidden}: {raw}");
    }

    // (2) The owner sees every blob.
    let (status, raw) = raw_get(&app, "/blobs", &owner_token).await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    assert_eq!(
        blob_names(&raw),
        set(&["g-blob.txt", "gone-blob.txt", "t-blob.txt", "free-blob.txt", "mine-blob.txt"]),
        "{raw}"
    );

    // (3) A member of g sees g's blobs, not the gone DM's.
    let (status, raw) = raw_get(&app, "/blobs", &admin_b_token).await;
    assert_eq!(status, StatusCode::OK, "{raw}");
    assert_eq!(
        blob_names(&raw),
        set(&["g-blob.txt", "t-blob.txt", "free-blob.txt", "mine-blob.txt"]),
        "{raw}"
    );

    // (4) The list stays admin-only.
    let (status, raw) = raw_get(&app, "/blobs", &member_token).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{raw}");

    // (5) Listing writes nothing.
    assert_eq!(applied(&state), before, "a list wrote to the store");
}

fn guest_token(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: true,
            exp: now + 3600,
            iat: now - 10,
            jti: "guest-session".into(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

#[tokio::test]
async fn blob_upload_refuses_a_room_tag_the_uploader_cannot_open() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, admin_a, admin_b, member) = seed(&state).await;
    let app = app(&state);
    let g = private_chat(&state, "secret group", ChannelKind::GroupDm, &[admin_b, owner]).await;
    let t = state.wdb.create_channel("general", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&t, member, MemberRole::Member).await.unwrap();
    let u = state.wdb.create_channel("unjoined", ChannelKind::Text, owner, false).await.unwrap();
    let member_token = token(&state, member, "member-session", false);
    let admin_a_token = token(&state, admin_a, "admin-a-session", false);
    let admin_b_token = token(&state, admin_b, "admin-b-session", false);
    let before = applied(&state);

    // Every refusal gives the same answer, whatever the reason, so the route
    // does not tell a caller whether a room exists.
    let refusals: [(&str, &str, &str); 7] = [
        ("member tags a group it is not in", &member_token, &g),
        ("admin tags a group it is not in", &admin_a_token, &g),
        ("member tags an invented DM", &member_token, "dm-invented-1"),
        ("member tags an invented group", &member_token, "group-invented-1"),
        ("member tags a missing room", &member_token, "no-such-room"),
        ("member tags a room it has not joined", &member_token, &u),
        ("member sends an empty tag", &member_token, ""),
    ];
    for (index, (case, bearer, tag)) in refusals.iter().enumerate() {
        let bytes = format!("refused blob bytes {index}");
        let (status, body) =
            try_upload_blob(&app, bearer, &format!("refused-{index}.txt"), Some(tag), bytes.as_bytes()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{case}: {body}");
        assert_eq!(body, "channel tag refused", "{case}");
    }
    assert!(
        state.blob_registry.list_blobs().await.is_empty(),
        "a refused upload was stored"
    );
    assert_eq!(applied(&state), before, "a refused upload wrote to the store");

    // Twins: a room the caller can open keeps its tag.
    let allowed: [(&str, &str, &str); 3] = [
        ("member tags a room it joined", &member_token, &t),
        ("group member tags its group", &admin_b_token, &g),
        ("admin tags an ordinary room it has not joined", &admin_a_token, &u),
    ];
    for (index, (case, bearer, tag)) in allowed.iter().enumerate() {
        let bytes = format!("allowed blob bytes {index}");
        let (status, body) =
            try_upload_blob(&app, bearer, &format!("allowed-{index}.txt"), Some(tag), bytes.as_bytes()).await;
        assert_eq!(status, StatusCode::OK, "{case}: {body}");
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["meta"]["channelId"], json!(tag), "{case}: {body}");
    }

    // An untagged upload works as before.
    let (status, body) = try_upload_blob(&app, &member_token, "free.txt", None, b"free bytes").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["meta"]["channelId"], Value::Null, "{body}");

    // A guest still cannot upload at all.
    let guest = guest_token(&state, member);
    let (status, body) = try_upload_blob(&app, &guest, "guest.txt", Some(&t), b"guest bytes").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
}
