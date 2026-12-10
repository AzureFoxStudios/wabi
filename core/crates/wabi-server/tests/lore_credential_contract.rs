//! Repository credentials must remain capabilities, never become account logins.
//! Exercise the production API router and real WabiDB without an external Lore CLI.
#![cfg(feature = "wabi-lore")]

use std::{path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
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

fn server_config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "lore-contract-test-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "test".into(),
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

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(AppState::new(server_config(path)).await.unwrap())
}

async fn reopen_server(path: &Path) -> Arc<AppState> {
    // Dropping the last state closes admission; the disk workers keep the OS
    // lock until their admitted writes and checkpoints finish. Wait for that
    // teardown without unlinking the lock or ignoring unrelated open errors.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match AppState::new(server_config(path)).await {
            Ok(state) => return Arc::new(state),
            Err(error)
                if error
                    .downcast_ref::<wabidb::error::WabiError>()
                    .is_some_and(|error| {
                        matches!(error, wabidb::error::WabiError::AlreadyRunning)
                    })
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            Err(error) => panic!("could not reopen Lore fixture after writer teardown: {error:#}"),
        }
    }
}

fn jwt(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: "owner".into(),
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

async fn owner_and_repos(state: &AppState) -> (u64, i64, i64) {
    let uid = state
        .wdb
        .create_user("owner", None, "test-registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(uid).await.unwrap();
    *state.owner_user_id.write().await = Some(uid as i64);
    let mut ids = Vec::new();
    for name in ["one", "two"] {
        let id = state
            .wdb
            .create_channel(name, ChannelKind::Lore, uid, false)
            .await
            .unwrap();
        state
            .wdb
            .add_channel_member(&id, uid, MemberRole::Member)
            .await
            .unwrap();
        ids.push(i64::from_str_radix(id.strip_prefix("ch_").unwrap(), 16).unwrap());
    }
    (uid, ids[0], ids[1])
}

async fn connect_token(state: &AppState, uid: u64, channel: i64, scopes: &str) -> (String, String) {
    let token = format!("wblore_{}", hex::encode(rand::random::<[u8; 32]>()));
    let hash = hex::encode(Sha256::digest(token.as_bytes()));
    state
        .wdb
        .lore_mint_token(&hash, channel, uid as i64, scopes)
        .await
        .unwrap();
    (token, hash)
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    token: &str,
    payload: Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    if !token.is_empty() {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(
            builder
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let body =
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
    (status, body)
}

#[tokio::test]
async fn head_download_changes_immediately_and_missing_file_is_not_found() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let binary = dir.path().join("fixture");
    std::fs::write(
        &binary,
        include_bytes!("fixtures/lore-cli-credential-fixture.sh"),
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(channel, uid as i64, "fresh")
        .await
        .unwrap();
    state.set_lore_service(lore).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (token, _) = connect_token(&state, uid, channel, "read,write").await;
    let path = format!(
        "/addons/lore/repos/{channel}/files/{}.json",
        uuid::Uuid::new_v4()
    );
    let (status, _) = request(&app, Method::GET, &path, &token, json!(null)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    for value in [json!({"version":1}), json!({"version":2})] {
        let (status, body) = request(&app, Method::PUT, &path, &token, value.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body, value,
            "head must not reuse the previous five-minute cache"
        );
    }
    let response = app
        .oneshot(
            Request::builder()
                .uri(&path)
                .header("authorization", format!("Bearer {token}"))
                .header("range", "bytes=0-2")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    assert_eq!(
        response.headers()["content-security-policy"],
        "sandbox; default-src 'none'"
    );
    assert_eq!(to_bytes(response.into_body(), 3).await.unwrap().len(), 3);
}

#[tokio::test]
async fn detach_removes_live_access_and_keeps_working_tree() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    let repo = lore
        .register_external_mirror(
            channel,
            uid as i64,
            "source",
            "https://example.org/source.git",
        )
        .await
        .unwrap();
    std::fs::write(repo.working_tree.join("retained.txt"), b"retained").unwrap();
    state
        .wdb
        .lore_create_repo(channel, "source", "embedded://source", uid as i64)
        .await
        .unwrap();
    state.set_lore_service(lore.clone()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let auth = jwt(&state, uid);
    let base = format!("/addons/lore/repos/{channel}");
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("{base}?mode=detach"),
        &auth,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.wdb.lore_get_repo(channel).await.unwrap().is_none());
    assert!(lore.get_repo(channel).await.is_none());
    let (status, _) = request(&app, Method::GET, &base, &auth, json!(null)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        std::fs::read(repo.working_tree.join("retained.txt")).unwrap(),
        b"retained"
    );
}

#[tokio::test]
async fn mirror_manifest_reports_git_head_without_native_commit_events() {
    use std::process::Command;
    let dir = tempfile::tempdir().unwrap();
    let upstream = dir.path().join("upstream");
    std::fs::create_dir(&upstream).unwrap();
    for args in [
        vec!["init"],
        vec!["config", "user.name", "Fixture"],
        vec!["config", "user.email", "fixture@localhost"],
    ] {
        assert!(Command::new("git")
            .args(args)
            .current_dir(&upstream)
            .output()
            .unwrap()
            .status
            .success());
    }
    std::fs::write(upstream.join("README.md"), b"source").unwrap();
    assert!(Command::new("git")
        .args(["add", "README.md"])
        .current_dir(&upstream)
        .output()
        .unwrap()
        .status
        .success());
    assert!(Command::new("git")
        .args(["commit", "-m", "fixture"])
        .current_dir(&upstream)
        .output()
        .unwrap()
        .status
        .success());
    let tip = String::from_utf8(
        Command::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(&upstream)
            .output()
            .unwrap()
            .stdout,
    )
    .unwrap();
    let state = server(&dir.path().join("data")).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    let repo = lore
        .register_external_mirror(
            channel,
            uid as i64,
            "mirror",
            "https://example.org/source.git",
        )
        .await
        .unwrap();
    // API mirror sources must be public HTTPS URLs. Seed an already-fetched
    // cache directly in this offline fixture; production source validation
    // remains enabled and the manifest still reads real Git history.
    let cache = repo.working_tree.join(".mirror-cache");
    let clone = Command::new("git")
        .args(["clone", "--no-hardlinks", "--"])
        .arg(&upstream)
        .arg(&cache)
        .output()
        .unwrap();
    assert!(
        clone.status.success(),
        "{}",
        String::from_utf8_lossy(&clone.stderr)
    );
    std::fs::write(
        cache.join(".wabi-mirror-fetched-at"),
        chrono::Utc::now().timestamp().to_string(),
    )
    .unwrap();
    state.set_lore_service(lore).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (token, _) = connect_token(&state, uid, channel, "read").await;
    let (status, body) = request(
        &app,
        Method::GET,
        &format!("/addons/lore/repos/{channel}/manifest"),
        &token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["headRevision"], tip.trim());
    assert_eq!(body["readOnly"], true);
}

#[tokio::test]
async fn connect_token_is_not_an_account_credential() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let (token, _) = connect_token(&state, uid, channel, "read,write").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for path in ["/api/user/me", "/api/user/layout", "/api/user/profile/1"] {
        // create_api_router is mounted at /api by the application router.
        let (status, body) = request(
            &app,
            Method::GET,
            path.strip_prefix("/api").unwrap(),
            &token,
            json!(null),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}: {body}");
    }
    let (status, _) = request(
        &app,
        Method::GET,
        "/user/me",
        &jwt(&state, uid),
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "normal access JWT must still work");
}

#[tokio::test]
async fn connect_token_cannot_cross_repos_even_when_its_owner_can() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, first, second) = owner_and_repos(&state).await;
    let (token, _) = connect_token(&state, uid, first, "read").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (status, _) = request(
        &app,
        Method::GET,
        &format!("/addons/lore/repos/{first}/changes"),
        &token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let path = format!("/addons/lore/repos/{second}/changes");
    let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, _) = request(&app, Method::GET, &path, &jwt(&state, uid), json!(null)).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "the owner still has ordinary access"
    );
}

#[tokio::test]
async fn connect_token_cannot_mint_a_successor_or_list_other_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let (token, _) = connect_token(&state, uid, channel, "read,write").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/addons/lore/repos/{channel}/connect-tokens");
    for method in [Method::GET, Method::POST] {
        let (status, body) = request(&app, method, &path, &token, json!({"scopes":"write"})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    }
    assert_eq!(state.wdb.list_lore_tokens(channel).await.unwrap().len(), 1);
}

#[tokio::test]
async fn revocation_uses_the_identifier_returned_to_the_connect_panel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let login = jwt(&state, uid);
    let path = format!("/addons/lore/repos/{channel}/connect-tokens");
    let (status, minted) =
        request(&app, Method::POST, &path, &login, json!({"scopes":"read"})).await;
    assert_eq!(status, StatusCode::OK, "{minted}");
    let token = minted["token"].as_str().unwrap();
    let (status, listed) = request(&app, Method::GET, &path, &login, json!(null)).await;
    assert_eq!(status, StatusCode::OK);
    let id = listed["tokens"][0]["tokenHashPrefix"].as_str().unwrap();
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("{path}/{id}"),
        &login,
        json!(null),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "the current UI submits this identifier: {body}"
    );
    let (status, _) = request(
        &app,
        Method::GET,
        &format!("/addons/lore/repos/{channel}/changes"),
        token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(state
        .wdb
        .list_lore_tokens(channel)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn read_only_and_cross_repo_writes_fail_before_file_side_effects() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, other) = owner_and_repos(&state).await;
    let (read, _) = connect_token(&state, uid, channel, "read").await;
    let (write, _) = connect_token(&state, uid, channel, "read,write").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (method, suffix) in [
        (Method::PUT, "/files/example.txt"),
        (Method::DELETE, "/files/example.txt"),
        (Method::POST, "/lock/example.txt"),
        (Method::DELETE, "/lock/example.txt"),
        (Method::POST, "/snapshot"),
    ] {
        for (id, token) in [(channel, &read), (other, &write)] {
            let path = format!("/addons/lore/repos/{id}{suffix}");
            let (status, body) = request(&app, method.clone(), &path, token, json!({})).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {body}");
        }
    }
    for suffix in [
        "/files/nested/example.txt",
        "/manifest",
        "/archive",
        "/history",
        "/branches",
        "/history/example.txt",
        "/diff/example.txt?from=a&to=b",
    ] {
        let path = format!("/addons/lore/repos/{other}{suffix}");
        for method in [Method::GET, Method::HEAD] {
            let (status, body) = request(&app, method.clone(), &path, &write, json!(null)).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {body}");
        }
    }
    assert!(state
        .wdb
        .list_lore_file_changes(channel, 0)
        .await
        .unwrap()
        .is_empty());
    assert!(state
        .wdb
        .list_lore_file_changes(other, 0)
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn write_tokens_cannot_manage_repos_or_mint_download_capabilities() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let (token, hash) = connect_token(&state, uid, channel, "read,write").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (method, suffix) in [
        (Method::PATCH, ""),
        (Method::DELETE, ""),
        (Method::POST, "/external"),
        (Method::POST, "/branches"),
        (Method::GET, "/signed-url?path=example.txt"),
        (Method::POST, "/connect-tokens"),
    ] {
        let path = format!("/addons/lore/repos/{channel}{suffix}");
        let (status, body) = request(
            &app,
            method.clone(),
            &path,
            &token,
            json!({"scopes":"write"}),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}: {body}");
    }
    let path = format!("/addons/lore/repos/{channel}/connect-tokens/{hash}");
    assert_eq!(
        request(&app, Method::DELETE, &path, &token, json!(null))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    for path in [
        "/addons/lore/repos",
        "/addons/lore/repos/import",
        "/addons/lore/recordings",
        "/addons/lore/promote/from-message",
    ] {
        let (status, body) = request(
            &app,
            Method::POST,
            path,
            &token,
            json!({"channelId":channel}),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}: {body}");
    }
    assert_eq!(state.wdb.list_lore_tokens(channel).await.unwrap().len(), 1);
}

#[tokio::test]
async fn account_revocation_and_current_membership_apply_to_connect_tokens() {
    for revoke_all in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let (uid, channel, _) = owner_and_repos(&state).await;
        let (token, _) = connect_token(&state, uid, channel, "read").await;
        let app = create_api_router(state.clone()).with_state(state.clone());
        let path = format!("/addons/lore/repos/{channel}/changes");
        assert_eq!(
            request(&app, Method::GET, &path, &token, json!(null))
                .await
                .0,
            StatusCode::OK
        );
        state
            .wdb
            .remove_channel_member(&format!("ch_{channel:x}"), uid)
            .await
            .unwrap();
        assert_eq!(
            request(&app, Method::GET, &path, &token, json!(null))
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        state
            .wdb
            .add_channel_member(&format!("ch_{channel:x}"), uid, MemberRole::Member)
            .await
            .unwrap();
        if revoke_all {
            state.revoke_all_tokens().await.unwrap();
        } else {
            state.revoke_user(uid as i64).await.unwrap();
        }
        assert_eq!(
            request(&app, Method::GET, &path, &token, json!(null))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        drop(app);
        drop(state);
        let reopened = reopen_server(dir.path()).await;
        let app = create_api_router(reopened.clone()).with_state(reopened);
        assert_eq!(
            request(&app, Method::GET, &path, &token, json!(null))
                .await
                .0,
            StatusCode::UNAUTHORIZED,
            "account-wide revocation must survive restart"
        );
    }
}

#[tokio::test]
async fn token_management_is_self_service_unless_admin_and_prefix_collisions_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel, other) = owner_and_repos(&state).await;
    let member = state
        .wdb
        .create_user("member", None, "test-registered-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&format!("ch_{channel:x}"), member, MemberRole::Member)
        .await
        .unwrap();
    let (_, owner_hash) = connect_token(&state, owner, channel, "read").await;
    let (_, own_hash) = connect_token(&state, member, channel, "read").await;
    let (_, other_hash) = connect_token(&state, owner, other, "read").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/addons/lore/repos/{channel}/connect-tokens");
    let login = jwt(&state, member);
    let (status, body) = request(&app, Method::GET, &path, &login, json!(null)).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "even after losing Artist, users can manage their own credentials"
    );
    assert_eq!(body["tokens"].as_array().unwrap().len(), 1);
    assert_eq!(body["tokens"][0]["userId"], member);
    for forbidden in [&owner_hash, &other_hash] {
        assert_eq!(
            request(
                &app,
                Method::DELETE,
                &format!("{path}/{}", &forbidden[..12]),
                &login,
                json!(null)
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("{path}/{}", &own_hash[..12]),
            &login,
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );

    let hashes = [
        format!("abcdef012345{}", "a".repeat(52)),
        format!("abcdef012345{}", "b".repeat(52)),
    ];
    for hash in &hashes {
        state
            .wdb
            .lore_mint_token(hash, channel, owner as i64, "read")
            .await
            .unwrap();
    }
    let admin = jwt(&state, owner);
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("{path}/abcdef012345"),
            &admin,
            json!(null)
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    for hash in &hashes {
        assert!(state.wdb.lore_get_token(hash).await.unwrap().is_some());
    }
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("{path}/{}", hashes[0]),
            &admin,
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(state
        .wdb
        .lore_get_token(&hashes[1])
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn unrecognized_scopes_neither_mint_nor_authenticate() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _) = owner_and_repos(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for scope in [
        "overwrite",
        "read,admin",
        "",
        "read write",
        "read,write,admin",
    ] {
        let path = format!("/addons/lore/repos/{channel}/connect-tokens");
        assert_eq!(
            request(
                &app,
                Method::POST,
                &path,
                &jwt(&state, uid),
                json!({"scopes":scope})
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
        let (token, _) = connect_token(&state, uid, channel, scope).await;
        let path = format!("/addons/lore/repos/{channel}/changes");
        assert_eq!(
            request(&app, Method::GET, &path, &token, json!(null))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
}

#[tokio::test]
async fn token_scope_and_revocation_survive_reopening_wabidb() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, other) = owner_and_repos(&state).await;
    let (active, _) = connect_token(&state, uid, channel, "read").await;
    let (revoked, hash) = connect_token(&state, uid, channel, "read,write").await;
    state
        .wdb
        .lore_revoke_token(&hash, uid as i64)
        .await
        .unwrap();
    drop(state);
    let state = reopen_server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (token, id, expected) in [
        (&active, channel, StatusCode::OK),
        (&active, other, StatusCode::FORBIDDEN),
        (&revoked, channel, StatusCode::UNAUTHORIZED),
    ] {
        let path = format!("/addons/lore/repos/{id}/changes");
        let (status, body) = request(&app, Method::GET, &path, token, json!(null)).await;
        assert_eq!(status, expected, "{body}");
    }
}

#[tokio::test]
async fn single_token_revocation_accepts_legacy_and_exact_session_ids_after_restart() {
    for short in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let (uid, channel, _) = owner_and_repos(&state).await;
        let (revoked, hash) = connect_token(&state, uid, channel, "read").await;
        let (other, _) = connect_token(&state, uid, channel, "read").await;
        let id = if short { &hash[..12] } else { &hash };
        state
            .revoke_token_with_exp(format!("lore-token:{id}"), i64::MAX)
            .await
            .unwrap();
        drop(state);
        let state = reopen_server(dir.path()).await;
        let app = create_api_router(state.clone()).with_state(state);
        let path = format!("/addons/lore/repos/{channel}/changes");
        assert_eq!(
            request(&app, Method::GET, &path, &revoked, json!(null))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            request(&app, Method::GET, &path, &other, json!(null))
                .await
                .0,
            StatusCode::OK
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn scoped_tool_can_sync_files_but_cannot_bypass_revocation_with_a_cached_download() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, other) = owner_and_repos(&state).await;
    let binary = dir.path().join("lore-cli-fixture");
    std::fs::write(
        &binary,
        include_bytes!("fixtures/lore-cli-credential-fixture.sh"),
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(channel, uid as i64, "fixture")
        .await
        .unwrap();
    state
        .wdb
        .lore_create_repo(channel, "fixture", "embedded://fixture", uid as i64)
        .await
        .unwrap();
    state.set_lore_service(lore.clone()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (write, hash) = connect_token(&state, uid, channel, "read,write").await;
    let (read, _) = connect_token(&state, uid, channel, "read").await;
    let (wrong_repo, _) = connect_token(&state, uid, other, "read").await;
    let filename = format!("credential-{}.json", uuid::Uuid::new_v4());
    let base = format!("/addons/lore/repos/{channel}");
    let file = format!("{base}/files/{filename}");
    let content = json!({"editor":"test", "content":"hello"});
    let (status, uploaded) = request(&app, Method::PUT, &file, &write, content.clone()).await;
    assert_eq!(status, StatusCode::OK, "{uploaded}");
    assert_eq!(uploaded["wdbRecorded"], true);
    assert!(uploaded["cursor"].as_u64().unwrap() > 0);
    assert_eq!(
        std::fs::read(
            lore.repo_working_tree(channel)
                .await
                .unwrap()
                .join(&filename)
        )
        .unwrap(),
        content.to_string().as_bytes()
    );
    let (status, manifest) = request(
        &app,
        Method::GET,
        &format!("{base}/manifest"),
        &read,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{manifest}");
    assert!(manifest.to_string().contains(&filename));
    let (status, downloaded) = request(&app, Method::GET, &file, &read, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{downloaded}");
    assert_eq!(downloaded, content);
    let changes = state.wdb.list_lore_file_changes(channel, 0).await.unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].path, filename);

    let staged_path = format!("{file}?stage_only=true");
    let (status, body) = request(&app, Method::PUT, &staged_path, &write, content).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["staged"], true);
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("{base}/snapshot"),
        &write,
        json!({"message":"batch sync"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["wdbRecorded"], true);
    assert!(body["cursor"].as_u64().unwrap() > uploaded["cursor"].as_u64().unwrap());

    // Normal accounts can mint signed URLs; an explicitly supplied wrong
    // credential must not downgrade into the anonymous signed-download path.
    let (status, signed) = request(
        &app,
        Method::GET,
        &format!("{base}/signed-url?path={filename}"),
        &jwt(&state, uid),
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let signed_path = signed["url"]
        .as_str()
        .unwrap()
        .strip_prefix("/api")
        .unwrap();
    assert_eq!(
        request(&app, Method::GET, signed_path, "", json!(null))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, Method::GET, signed_path, &wrong_repo, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    state
        .wdb
        .lore_revoke_token(&hash, uid as i64)
        .await
        .unwrap();
    for path in [&file, signed_path] {
        assert_eq!(
            request(&app, Method::GET, path, &write, json!(null))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
    // Clean up only this UUID-named fixture's shared download-cache entry.
    let cache_name: String = format!("{channel}_{filename}")
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cache = std::env::temp_dir()
        .join("wabi-lore-cache")
        .join(cache_name);
    if cache.exists() {
        std::fs::remove_file(cache).unwrap();
    }
}

#[tokio::test]
async fn role_loss_limits_writes_and_missing_membership_prevents_minting_dead_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel, _) = owner_and_repos(&state).await;
    let uid = state
        .wdb
        .create_user("artist", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&format!("ch_{channel:x}"), uid, MemberRole::Member)
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"workspaceId":"default-workspace", "userId":uid,"role":"Artist", "assignedBy":owner}),
        )
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/addons/lore/repos/{channel}/connect-tokens");
    let (status, body) = request(
        &app,
        Method::POST,
        &path,
        &jwt(&state, uid),
        json!({"scopes":"write"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let token = body["token"].as_str().unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "remove_role",
            &json!({"workspaceId":"default-workspace", "userId":uid}),
        )
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &format!("/addons/lore/repos/{channel}/files/test.txt"),
            token,
            json!(null)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/addons/lore/repos/{channel}/changes"),
            token,
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );
    state
        .wdb
        .remove_channel_member(&format!("ch_{channel:x}"), owner)
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &jwt(&state, owner),
            json!({"scopes":"read"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn scoped_write_rechecks_revocation_after_a_stalled_request_body() {
    for (method, suffix) in [
        (Method::POST, "/snapshot"),
        (Method::PUT, "/files/guard.txt"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let (owner, channel, _) = owner_and_repos(&state).await;
        let (token, hash) = connect_token(&state, owner, channel, "read,write").await;
        let app = create_api_router(state.clone()).with_state(state.clone());
        let path = format!("/addons/lore/repos/{channel}{suffix}");
        // The valid capability reaches the absent optional service. This
        // distinguishes actual post-body denial from a broken route fixture.
        assert_eq!(
            request(
                &app,
                method.clone(),
                &path,
                &token,
                json!({"message":"guard fixture"})
            )
            .await
            .0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
        // File uploads authorize against the Lore repo before reading the
        // body, so the stalled body is only reached once a service exists.
        if suffix.starts_with("/files/") {
            use std::os::unix::fs::PermissionsExt;
            let binary = dir.path().join("fixture");
            std::fs::write(
                &binary,
                include_bytes!("fixtures/lore-cli-credential-fixture.sh"),
            )
            .unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
            let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
                lore_binary_path: binary,
                lore_data_dir: dir.path().join("lore"),
                ..Default::default()
            }));
            lore.create_repo(channel, owner as i64, "guard")
                .await
                .unwrap();
            state.set_lore_service(lore).await;
        }
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (body_tx, body_rx) = tokio::sync::oneshot::channel::<String>();
        let stream = futures::stream::once(async move {
            started_tx.send(()).unwrap();
            Ok::<_, std::io::Error>(axum::body::Bytes::from(body_rx.await.unwrap()))
        });
        let req = Request::builder()
            .method(method)
            .uri(&path)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from_stream(stream))
            .unwrap();
        let task = tokio::spawn(async move { app.oneshot(req).await.unwrap().status() });
        started_rx.await.unwrap();
        state
            .wdb
            .lore_revoke_token(&hash, owner as i64)
            .await
            .unwrap();
        let sequence = state.wdb.engine().projection_state().applied_commit_seq();
        body_tx
            .send(json!({"message":"guard fixture"}).to_string())
            .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), task)
                .await
                .unwrap()
                .unwrap(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            sequence
        );
        assert!(state
            .wdb
            .list_lore_file_changes(channel, 0)
            .await
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn members_cannot_upload_ignore_files_that_hide_the_whole_repo() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel, _) = owner_and_repos(&state).await;
    let binary = dir.path().join("fixture");
    std::fs::write(
        &binary,
        include_bytes!("fixtures/lore-cli-credential-fixture.sh"),
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(channel, owner as i64, "fresh")
        .await
        .unwrap();
    let tree = lore.repo_working_tree(channel).await.unwrap();
    state.set_lore_service(lore).await;

    // A plain member whose Artist role carries lore.stage.
    let member = state
        .wdb
        .create_user("artist", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&format!("ch_{channel:x}"), member, MemberRole::Member)
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"workspaceId":"default-workspace","userId":member,"role":"Artist","assignedBy":owner}),
        )
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);

    let put = |path: String| {
        let app = app.clone();
        let token = token.clone();
        async move {
            app.oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(format!("/addons/lore/repos/{channel}/files/{path}"))
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::from("*\n"))
                    .unwrap(),
            )
            .await
            .unwrap()
            .status()
        }
    };

    // Control: this member really can stage ordinary files.
    assert_eq!(put("ordinary.txt".into()).await, StatusCode::OK);

    for path in [
        ".wabiignore",
        ".loreignore",
        "sub/.wabiignore",
        "sub/.loreignore",
        ".WabiIgnore",
    ] {
        let target = tree.join(path);
        let before = std::fs::read(&target).ok();
        let status = put(path.to_string()).await;
        assert!(
            status.is_client_error(),
            "PUT {path} was not rejected: {status}"
        );
        assert_eq!(
            std::fs::read(&target).ok(),
            before,
            "PUT {path} changed the working tree"
        );
        // Deleting a seeded ignore file is refused the same way.
        app.clone()
            .oneshot(
                Request::builder()
                    .method(Method::DELETE)
                    .uri(format!("/addons/lore/repos/{channel}/files/{path}"))
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            std::fs::read(&target).ok(),
            before,
            "DELETE {path} changed the working tree"
        );
    }
}

#[tokio::test]
async fn signed_download_url_dies_with_a_server_ban() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _other) = owner_and_repos(&state).await;
    let member = state
        .wdb
        .create_user("member", None, "test-registered-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&format!("ch_{channel:x}"), member, MemberRole::Member)
        .await
        .unwrap();
    let binary = dir.path().join("lore-cli-fixture");
    std::fs::write(
        &binary,
        include_bytes!("fixtures/lore-cli-credential-fixture.sh"),
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(channel, uid as i64, "fixture")
        .await
        .unwrap();
    state
        .wdb
        .lore_create_repo(channel, "fixture", "embedded://fixture", uid as i64)
        .await
        .unwrap();
    state.set_lore_service(lore.clone()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (write, _) = connect_token(&state, uid, channel, "read,write").await;
    let filename = format!("signed-ban-{}.json", uuid::Uuid::new_v4());
    let base = format!("/addons/lore/repos/{channel}");
    let file = format!("{base}/files/{filename}");
    let (status, uploaded) = request(
        &app,
        Method::PUT,
        &file,
        &write,
        json!({"editor":"test", "content":"hello"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{uploaded}");

    let mut signed_paths = Vec::new();
    for principal in [member, uid] {
        let (status, signed) = request(
            &app,
            Method::GET,
            &format!("{base}/signed-url?path={filename}"),
            &jwt(&state, principal),
            json!(null),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{signed}");
        let signed_path = signed["url"]
            .as_str()
            .unwrap()
            .strip_prefix("/api")
            .unwrap()
            .to_owned();
        assert_eq!(
            request(&app, Method::GET, &signed_path, "", json!(null))
                .await
                .0,
            StatusCode::OK
        );
        signed_paths.push(signed_path);
    }

    // A server ban keeps the member's channel row and active account, so the
    // signed branch must consult the ban list itself.
    state
        .get_blacklist()
        .await
        .unwrap()
        .add_user(member as i64, "test", None)
        .await
        .unwrap();
    assert_eq!(
        request(&app, Method::GET, &signed_paths[0], "", json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&app, Method::GET, &signed_paths[1], "", json!(null))
            .await
            .0,
        StatusCode::OK
    );

    let cache_name: String = format!("{channel}_{filename}")
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cache = std::env::temp_dir()
        .join("wabi-lore-cache")
        .join(cache_name);
    if cache.exists() {
        std::fs::remove_file(cache).unwrap();
    }
}

/// A signed link serves only the revision it was signed for, or only the head
/// when it was signed without one: the holder cannot add, drop or swap it.
#[tokio::test]
async fn signed_download_url_binds_the_signed_revision() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (uid, channel, _other) = owner_and_repos(&state).await;
    let binary = dir.path().join("lore-cli-fixture");
    std::fs::write(
        &binary,
        include_bytes!("fixtures/lore-cli-credential-fixture.sh"),
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(channel, uid as i64, "fixture")
        .await
        .unwrap();
    state
        .wdb
        .lore_create_repo(channel, "fixture", "embedded://fixture", uid as i64)
        .await
        .unwrap();
    state.set_lore_service(lore.clone()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (write, _) = connect_token(&state, uid, channel, "read,write").await;
    let filename = format!("signed-revision-{}.json", uuid::Uuid::new_v4());
    let base = format!("/addons/lore/repos/{channel}");
    let (status, uploaded) = request(
        &app,
        Method::PUT,
        &format!("{base}/files/{filename}"),
        &write,
        json!({"editor":"test", "content":"hello"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{uploaded}");
    let revision = uploaded["revision"]["hash"]
        .as_str()
        .expect("upload returns its revision")
        .to_owned();
    assert!(!revision.is_empty());

    let session = jwt(&state, uid);
    let mint = |query: String| {
        let (app, session, base) = (app.clone(), session.clone(), base.clone());
        async move {
            let (status, signed) = request(
                &app,
                Method::GET,
                &format!("{base}/signed-url?{query}"),
                &session,
                json!(null),
            )
            .await;
            assert_eq!(status, StatusCode::OK, "{signed}");
            signed["url"]
                .as_str()
                .unwrap()
                .strip_prefix("/api")
                .unwrap()
                .to_owned()
        }
    };
    let head = mint(format!("path={filename}")).await;
    let pinned = mint(format!("path={filename}&revision={revision}")).await;
    let revision_part = format!("&revision={revision}");
    assert!(pinned.ends_with(&revision_part), "{pinned}");

    // The links as minted still work.
    for path in [&head, &pinned] {
        let (status, body) = request(&app, Method::GET, path, "", json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }

    let unpinned = pinned.strip_suffix(&revision_part).unwrap().to_owned();
    for tampered in [
        // A head link given a revision.
        format!("{head}{revision_part}"),
        format!("{head}&revision=other"),
        // A revision link with its revision dropped or swapped.
        unpinned.clone(),
        format!("{unpinned}&revision=other"),
        format!("{unpinned}&revision="),
    ] {
        let (status, body) = request(&app, Method::GET, &tampered, "", json!(null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{tampered} was served: {body}");
        assert_eq!(body["error"], "invalid signed URL signature", "{tampered}");
    }
}

/// Revoking another account's connect token is a staff power on that
/// account: it needs a strictly higher staff rank. Equal rank is refused,
/// nobody acts on the owner, and a lore.admin bundle gives no rank.
#[tokio::test]
async fn connect_token_revocation_protects_equal_and_higher_staff() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, channel, _) = owner_and_repos(&state).await;
    let role_user = |name: &'static str, role: &'static str| {
        let state = state.clone();
        async move {
            let uid = state
                .wdb
                .create_user(name, None, "test-registered-hash")
                .await
                .unwrap();
            if !role.is_empty() {
                state
                    .wdb
                    .ingest_event(
                        "rbac",
                        "assign_role",
                        &json!({
                            "userId": uid,
                            "workspaceId": "default-workspace",
                            "role": role,
                            "assignedBy": owner,
                        }),
                    )
                    .await
                    .unwrap();
            }
            state
                .wdb
                .add_channel_member(&format!("ch_{channel:x}"), uid, MemberRole::Member)
                .await
                .unwrap();
            uid
        }
    };
    let admin = role_user("admin_a", "Admin").await;
    let second_admin = role_user("admin_b", "Admin").await;
    let developer = role_user("developer", "developer").await;
    let member = role_user("member", "").await;
    // A Developer bundle that also holds lore.admin.
    state
        .lore_roles
        .upsert(wabi_server::lore_roles::LoreRoleDef {
            id: "developer".into(),
            name: "Developer".into(),
            description: String::new(),
            capabilities: vec!["lore.commit".into(), "lore.admin".into()],
        })
        .unwrap();

    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/addons/lore/repos/{channel}/connect-tokens");
    let revoke = |who: u64, hash: String| {
        let app = app.clone();
        let login = jwt(&state, who);
        let uri = format!("{path}/{hash}");
        async move { request(&app, Method::DELETE, &uri, &login, json!(null)).await }
    };

    // A non-owner admin cannot revoke the owner's token, which keeps working.
    let (owner_token, owner_hash) = connect_token(&state, owner, channel, "read").await;
    let (status, body) = revoke(admin, owner_hash.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin revoked the owner's token: {body}");
    assert!(state.wdb.lore_get_token(&owner_hash).await.unwrap().is_some());
    let (status, _) = request(
        &app,
        Method::GET,
        &format!("/addons/lore/repos/{channel}/changes"),
        &owner_token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "the owner's refused-revocation token must still work");

    // Equal rank: an admin cannot revoke another admin's token.
    let (_, peer_hash) = connect_token(&state, second_admin, channel, "read").await;
    let (status, body) = revoke(admin, peer_hash.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin revoked an equal admin's token: {body}");
    assert!(state.wdb.lore_get_token(&peer_hash).await.unwrap().is_some());

    // A lore.admin bundle is not a staff rank.
    let (_, admin_hash) = connect_token(&state, admin, channel, "read").await;
    let (status, body) = revoke(developer, admin_hash.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a Developer with lore.admin revoked an admin's token: {body}");
    assert!(state.wdb.lore_get_token(&admin_hash).await.unwrap().is_some());

    // Allowed: higher rank on a member, the owner on an admin, self.
    let (_, member_hash) = connect_token(&state, member, channel, "read").await;
    let (status, body) = revoke(admin, member_hash.clone()).await;
    assert_eq!(status, StatusCode::OK, "an admin revokes a member's token: {body}");
    assert!(state.wdb.lore_get_token(&member_hash).await.unwrap().is_none());
    let (status, body) = revoke(owner, admin_hash.clone()).await;
    assert_eq!(status, StatusCode::OK, "the owner revokes an admin's token: {body}");
    assert!(state.wdb.lore_get_token(&admin_hash).await.unwrap().is_none());
    let (_, own_hash) = connect_token(&state, admin, channel, "read").await;
    let (status, body) = revoke(admin, own_hash[..12].to_string()).await;
    assert_eq!(status, StatusCode::OK, "an admin revokes its own token: {body}");
    assert!(state.wdb.lore_get_token(&own_hash).await.unwrap().is_none());
}
