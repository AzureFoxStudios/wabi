//! A successful upload acknowledgement must describe complete, published bytes.

use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{net::SocketAddr, path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    app_router::build_app_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "resumable-upload-test-secret".into(),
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
    }
}

fn token(id: u64, secret: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: id.to_string(),
        username: format!("user-{id}"),
        is_guest: false,
        exp: now + 3600,
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .unwrap()
}

async fn json_call(app: &Router, path: &str, bearer: &str, body: Value) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::post(path)
                .header("authorization", format!("Bearer {bearer}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, body)
}

async fn chunk_call(
    app: &Router,
    upload_id: &str,
    upload_token: &str,
    offset: u64,
    bytes: &'static [u8],
) -> StatusCode {
    app.clone()
        .oneshot(
            Request::put(format!(
                "/upload/resumable/chunk?uploadId={upload_id}&offset={offset}"
            ))
            .header("x-upload-token", upload_token)
            .body(Body::from(bytes))
            .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn resumable_upload_rejects_gaps_and_overrun_then_publishes_complete_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(temp.path())).await.unwrap());
    let user = state
        .wdb
        .create_user("uploader", None, "registered-hash")
        .await
        .unwrap();
    let bearer = token(user, &state.config.jwt_secret);
    let app = create_api_router(state.clone()).with_state(state.clone());

    let (status, init) = json_call(
        &app,
        "/upload/resumable/init",
        &bearer,
        json!({
            "fileName": "note.txt",
            "fileSize": 4,
            "mimeType": "application/octet-stream",
            "channelId": ""
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let upload_id = init["uploadId"].as_str().unwrap();
    let upload_token = init["uploadToken"].as_str().unwrap();

    assert_eq!(
        chunk_call(&app, upload_id, upload_token, 0, b"ab").await,
        StatusCode::OK
    );
    let complete = json!({"uploadId": upload_id, "uploadToken": upload_token});
    assert!(!json_call(
        &app,
        "/upload/resumable/complete",
        &bearer,
        complete.clone()
    )
    .await
    .0
    .is_success());
    assert_eq!(
        chunk_call(&app, upload_id, upload_token, 1, b"cd").await,
        StatusCode::CONFLICT
    );
    assert!(!chunk_call(&app, upload_id, upload_token, 2, b"cde")
        .await
        .is_success());
    // The full server installs a larger default limit. The upload route must
    // retain its own bound before its Bytes extractor allocates the body.
    let full_app = build_app_router(state.clone());
    let oversized = full_app
        .oneshot(
            Request::put(format!(
                "/api/upload/resumable/chunk?uploadId={upload_id}&offset=2"
            ))
            .header("x-upload-token", upload_token)
            .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001))))
            .body(Body::from(vec![0_u8; 8 * 1024 * 1024 + 1]))
            .unwrap(),
        )
        .await
        .unwrap();
    let oversized_status = oversized.status();
    let oversized_body = to_bytes(oversized.into_body(), 4096).await.unwrap();
    assert_eq!(
        oversized_status,
        StatusCode::PAYLOAD_TOO_LARGE,
        "oversized response: {}",
        String::from_utf8_lossy(&oversized_body)
    );
    let staging = temp.path().join("uploads/.tmp").join(upload_id);
    std::fs::write(&staging, b"a").unwrap();
    assert!(!chunk_call(&app, upload_id, upload_token, 2, b"cd")
        .await
        .is_success());
    std::fs::write(&staging, b"ab").unwrap();
    assert_eq!(
        chunk_call(&app, upload_id, upload_token, 2, b"cd").await,
        StatusCode::OK
    );
    let (status, done) = json_call(&app, "/upload/resumable/complete", &bearer, complete).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(done["fileSize"], 4);
    let filename = done["fileUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/uploads/")
        .unwrap();
    assert_eq!(
        std::fs::read(temp.path().join("uploads").join(filename)).unwrap(),
        b"abcd"
    );
    assert!(state.upload_registry.get(filename).await.is_some());
    let record = state
        .wdb
        .engine()
        .projection_state()
        .get(
            wabidb::projections::upload_assets::INDEX,
            filename.as_bytes(),
        ).unwrap()
        .expect("upload hash must be durable before successful completion");
    let record = wabidb::projections::upload_assets::decode(&record).unwrap();
    assert_eq!(record.size, 4);
    assert_eq!(
        record.sha256,
        "88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589"
    );
    assert!(state.upload_state.sessions.read().await.is_empty());
}

fn guest_token(id: u64, secret: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: id.to_string(),
        username: format!("guest-{id}"),
        is_guest: true,
        exp: now + 3600,
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .unwrap()
}

/// Every file under `uploads/`, staging area included.
fn uploads_tree(root: &Path) -> Vec<std::path::PathBuf> {
    fn walk(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else {
                out.push(path);
            }
        }
    }
    let mut out = Vec::new();
    walk(&root.join("uploads"), &mut out);
    out.sort();
    out
}

async fn branding_call(app: &Router, bearer: &str) -> StatusCode {
    branding_call_with(app, &format!("Bearer {bearer}")).await
}

/// `branding_call` with the full `authorization` header value.
async fn branding_call_with(app: &Router, authorization: &str) -> StatusCode {
    let boundary = "wabi-branding-test-boundary";
    let mut body = Vec::new();
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"logo.png\"\r\nContent-Type: image/png\r\n\r\n").as_bytes());
    body.extend_from_slice(b"branding-bytes");
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    app.clone()
        .oneshot(
            Request::post("/upload")
                .header("authorization", authorization)
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn guest_resumable_init_is_forbidden() {
    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(temp.path())).await.unwrap());
    let member = state.wdb.create_user("member", None, "registered-hash").await.unwrap();
    let secret = state.config.jwt_secret.clone();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let init = json!({
        "fileName": "note.txt",
        "fileSize": 4,
        "mimeType": "application/octet-stream",
        "channelId": ""
    });

    let before = uploads_tree(temp.path());
    let (status, body) = json_call(
        &app,
        "/upload/resumable/init",
        &guest_token(member, &secret),
        init.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(
        body["error"].as_str().unwrap_or("").starts_with("Guests cannot upload"),
        "{body}"
    );
    assert_eq!(uploads_tree(temp.path()), before, "a guest staged nothing");
    assert!(state.upload_state.sessions.read().await.is_empty());

    // The same account's registered session still starts an upload.
    let (status, body) =
        json_call(&app, "/upload/resumable/init", &token(member, &secret), init).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn outsider_cannot_start_an_upload_into_a_private_conversation() {
    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(temp.path())).await.unwrap());
    let a = state.wdb.create_user("a", None, "registered-hash").await.unwrap();
    let b = state.wdb.create_user("b", None, "registered-hash").await.unwrap();
    let outsider = state.wdb.create_user("c", None, "registered-hash").await.unwrap();
    let group = state
        .wdb
        .create_channel("group", wabidb::domain::ChannelKind::GroupDm, a, false)
        .await
        .unwrap();
    for member in [a, b] {
        state
            .wdb
            .add_channel_member(&group, member, wabidb::domain::MemberRole::Member)
            .await
            .unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let init = json!({
        "fileName": "note.txt",
        "fileSize": 4,
        "mimeType": "application/octet-stream",
        "channelId": group
    });

    let before = uploads_tree(temp.path());
    let (status, body) = json_call(
        &app,
        "/upload/resumable/init",
        &token(outsider, &state.config.jwt_secret),
        init.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.get("uploadId").is_none(), "{body}");
    assert!(state.upload_state.sessions.read().await.is_empty());
    assert_eq!(uploads_tree(temp.path()), before, "no staging file was created");

    // A participant of the same room starts the same upload.
    let (status, body) = json_call(
        &app,
        "/upload/resumable/init",
        &token(a, &state.config.jwt_secret),
        init,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["uploadId"].as_str().is_some_and(|id| !id.is_empty()));
    assert_eq!(state.upload_state.sessions.read().await.len(), 1);
}

#[tokio::test]
async fn another_account_cannot_continue_or_complete_my_upload_session() {
    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(temp.path())).await.unwrap());
    let a = state.wdb.create_user("a", None, "registered-hash").await.unwrap();
    let b = state.wdb.create_user("b", None, "registered-hash").await.unwrap();
    let a_bearer = token(a, &state.config.jwt_secret);
    let b_bearer = token(b, &state.config.jwt_secret);
    let app = create_api_router(state.clone()).with_state(state.clone());

    let (status, init) = json_call(
        &app,
        "/upload/resumable/init",
        &a_bearer,
        json!({
            "fileName": "note.txt",
            "fileSize": 4,
            "mimeType": "application/octet-stream",
            "channelId": ""
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let upload_id = init["uploadId"].as_str().unwrap();
    let upload_token = init["uploadToken"].as_str().unwrap();
    let before = uploads_tree(temp.path());

    // B cannot resume A's session to learn its token.
    let (status, body) = json_call(
        &app,
        "/upload/resumable/init",
        &b_bearer,
        json!({
            "uploadId": upload_id,
            "fileName": "note.txt",
            "fileSize": 4,
            "mimeType": "application/octet-stream",
            "channelId": ""
        }),
    )
    .await;
    assert!(!status.is_success(), "{status} {body}");
    assert_ne!(body["uploadToken"].as_str(), Some(upload_token), "{body}");

    // A sends every byte, so only the uploader check stands between B and
    // publication.
    assert_eq!(
        chunk_call(&app, upload_id, upload_token, 0, b"abcd").await,
        StatusCode::OK
    );
    let staged = uploads_tree(temp.path());

    // B cannot complete A's session even holding its id and token.
    let complete = json!({"uploadId": upload_id, "uploadToken": upload_token});
    let (status, body) =
        json_call(&app, "/upload/resumable/complete", &b_bearer, complete.clone()).await;
    assert!(!status.is_success(), "{status} {body}");
    assert!(body.get("fileUrl").is_none(), "{body}");
    assert_eq!(uploads_tree(temp.path()), staged, "nothing was published");
    assert_eq!(staged.len(), before.len(), "only the staging file exists");
    {
        let sessions = state.upload_state.sessions.read().await;
        let session = sessions.get(upload_id).expect("A's session survives");
        assert_eq!(session.uploaded_bytes, 4);
        assert_eq!(session.uploader_id, Some(a as i64));
    }

    // A completes; the file is published.
    let (status, done) = json_call(&app, "/upload/resumable/complete", &a_bearer, complete).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let filename = done["fileUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/uploads/")
        .unwrap();
    assert_eq!(
        std::fs::read(temp.path().join("uploads").join(filename)).unwrap(),
        b"abcd"
    );
}

#[tokio::test]
async fn branding_upload_is_admin_only() {
    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(temp.path())).await.unwrap());
    let owner = state.wdb.create_user("owner", None, "registered-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("member", None, "registered-hash").await.unwrap();
    let secret = state.config.jwt_secret.clone();
    let app = create_api_router(state.clone()).with_state(state.clone());

    let before = uploads_tree(temp.path());
    for (who, bearer) in [
        ("member", token(member, &secret)),
        ("guest member", guest_token(member, &secret)),
        // A guest session is refused even on an admin account.
        ("guest owner", guest_token(owner, &secret)),
    ] {
        let status = branding_call(&app, &bearer).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who}");
        assert_eq!(uploads_tree(temp.path()), before, "{who} published nothing");
    }

    // A bot account is not an admin and cannot publish branding either.
    let bot = state.wdb.create_user("branding-bot", None, "bot-random-hash").await.unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    let status = branding_call_with(&app, &format!("Bot {bot_token}")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "bot");
    assert_eq!(uploads_tree(temp.path()), before, "bot published nothing");

    // The owner publishes a branding asset.
    assert_eq!(branding_call(&app, &token(owner, &secret)).await, StatusCode::OK);
    assert_eq!(uploads_tree(temp.path()).len(), before.len() + 1);
}

/// Question 46: `x-upload-token` is the chunk route's only credential (a
/// capability for one upload). A chunk carrying any other token is refused
/// and the staged bytes and the session's position stay as they were.
#[tokio::test]
async fn a_chunk_with_a_wrong_upload_token_is_refused_and_stages_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(config(temp.path())).await.unwrap());
    let a = state.wdb.create_user("a", None, "registered-hash").await.unwrap();
    let a_bearer = token(a, &state.config.jwt_secret);
    let app = create_api_router(state.clone()).with_state(state.clone());

    let (status, init) = json_call(
        &app,
        "/upload/resumable/init",
        &a_bearer,
        json!({
            "fileName": "note.txt",
            "fileSize": 4,
            "mimeType": "application/octet-stream",
            "channelId": ""
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let upload_id = init["uploadId"].as_str().unwrap();
    let upload_token = init["uploadToken"].as_str().unwrap();
    assert_eq!(
        chunk_call(&app, upload_id, upload_token, 0, b"ab").await,
        StatusCode::OK
    );

    let staging = temp.path().join("uploads/.tmp").join(upload_id);
    let wrong_token = uuid::Uuid::new_v4().to_string();
    assert_ne!(wrong_token, upload_token);
    let status = chunk_call(&app, upload_id, &wrong_token, 2, b"cd").await;
    assert!(!status.is_success(), "a wrong upload token was accepted: {status}");
    assert_eq!(std::fs::read(&staging).unwrap(), b"ab", "staged bytes unchanged");
    assert_eq!(
        state
            .upload_state
            .sessions
            .read()
            .await
            .get(upload_id)
            .unwrap()
            .uploaded_bytes,
        2,
        "the session position did not move"
    );

    // The right token, still with no sign-in, continues the upload.
    assert_eq!(
        chunk_call(&app, upload_id, upload_token, 2, b"cd").await,
        StatusCode::OK
    );
    let (status, done) = json_call(
        &app,
        "/upload/resumable/complete",
        &a_bearer,
        json!({"uploadId": upload_id, "uploadToken": upload_token}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let filename = done["fileUrl"]
        .as_str()
        .unwrap()
        .strip_prefix("/uploads/")
        .unwrap();
    assert_eq!(
        std::fs::read(temp.path().join("uploads").join(filename)).unwrap(),
        b"abcd"
    );
}
