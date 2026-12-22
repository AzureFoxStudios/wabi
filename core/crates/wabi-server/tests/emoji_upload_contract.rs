//! The public upload route creates bounded emotes without replacing another
//! member's existing server-wide asset, including concurrent same-name creates.
use std::{path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body, Bytes},
    http::{Request, StatusCode},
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
use wabidb::engine::wabi_store::WabiStore;

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "emoji-test-only".into(),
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

fn jwt(state: &AppState, user_id: u64, guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: user_id.to_string(),
            username: format!("user-{user_id}"),
            is_guest: guest,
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

async fn upload(
    app: &Router,
    token: &str,
    fields: &[(&str, &str)],
    filename: &str,
    bytes: &[u8],
) -> (StatusCode, Value) {
    let boundary = "wabi-emoji-test-boundary";
    let mut body = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());
    }
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: image/webp\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let response = app
        .clone()
        .oneshot(
            Request::post("/emoji/upload")
                .header("authorization", format!("Bearer {token}"))
                .header(
                    "content-type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

const WEBP: &[u8] = b"RIFF\x10\x00\x00\x00WEBPVP8Lfixture";

fn published_file_count(directory: &Path) -> usize {
    std::fs::read_dir(directory)
        .unwrap()
        .filter(|entry| entry.as_ref().unwrap().file_type().unwrap().is_file())
        .count()
}

#[tokio::test]
async fn members_can_create_but_cannot_replace_existing_server_emotes() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-hash")
        .await
        .unwrap();
    let creator = state
        .wdb
        .create_user("creator", None, "registered-hash")
        .await
        .unwrap();
    let other = state
        .wdb
        .create_user("other", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, creator, false);
    let (status, body) = upload(
        &app,
        &token,
        &[
            ("name", " wave "),
            ("displayName", " Wave "),
            ("type", "sticker"),
        ],
        "claimed.html",
        WEBP,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["emoji"]["name"], "wave");
    assert_eq!(body["emoji"]["displayName"], "Wave");
    assert_eq!(body["emoji"]["type"], "sticker");
    let url = body["emoji"]["url"].as_str().unwrap();
    assert!(
        url.ends_with(".webp"),
        "Image format owns stored extension: {url}"
    );
    let saved = state.wdb.get_emotes().await.unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].created_by_user_id, creator);
    assert_eq!(saved[0].image_url, url);
    assert_eq!(
        std::fs::read(
            directory
                .path()
                .join("uploads")
                .join(url.strip_prefix("/uploads/").unwrap())
        )
        .unwrap(),
        WEBP
    );
    for user in [creator, other, owner] {
        let (status, body) = upload(
            &app,
            &jwt(&state, user, false),
            &[("name", "wave")],
            "replacement.webp",
            WEBP,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
    }
    assert_eq!(state.wdb.get_emotes().await.unwrap(), saved);
    assert_eq!(published_file_count(&directory.path().join("uploads")), 1);
}

#[tokio::test]
async fn invalid_metadata_and_images_fail_before_publication() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let user = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, user, false);
    let long_label = "x".repeat(61);
    for fields in [
        vec![("name", "bad:name")],
        vec![("name", "wave"), ("type", "script")],
        vec![("name", "wave"), ("artist", long_label.as_str())],
    ] {
        let (status, body) = upload(&app, &token, &fields, "asset.webp", WEBP).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    let (status, body) = upload(
        &app,
        &token,
        &[("name", "wave")],
        "asset.webp",
        b"RIFFnot-an-imageWEBP",
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, body) = upload(
        &app,
        &jwt(&state, user, true),
        &[("name", "wave")],
        "asset.webp",
        WEBP,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(state.wdb.get_emotes().await.unwrap().is_empty());
    assert!(
        !directory.path().join("uploads").exists()
            || std::fs::read_dir(directory.path().join("uploads"))
                .unwrap()
                .next()
                .is_none()
    );
}

#[tokio::test]
async fn simultaneous_shortcode_claims_publish_exactly_one_asset() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let a = state
        .wdb
        .create_user("a", None, "registered-hash")
        .await
        .unwrap();
    let b = state
        .wdb
        .create_user("b", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token_a = jwt(&state, a, false);
    let token_b = jwt(&state, b, false);
    let fields = [("name", "shared")];
    let (first, second) = tokio::join!(
        upload(&app, &token_a, &fields, "a.webp", WEBP),
        upload(&app, &token_b, &fields, "b.webp", WEBP)
    );
    assert!(
        matches!(
            (first.0, second.0),
            (StatusCode::OK, StatusCode::CONFLICT) | (StatusCode::CONFLICT, StatusCode::OK)
        ),
        "{first:?} {second:?}"
    );
    let saved = state.wdb.get_emotes().await.unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].name, "shared");
    assert_eq!(published_file_count(&directory.path().join("uploads")), 1);
}

fn uploaded_files(directory: &Path) -> usize {
    let uploads = directory.join("uploads");
    if uploads.exists() {
        published_file_count(&uploads)
    } else {
        0
    }
}

/// Send `path` a multipart body whose file part stops halfway. `during_body`
/// runs once the handler has authenticated and is waiting for the rest of
/// the body; the tail is sent after it.
async fn streamed_upload<F, Fut>(
    app: &Router,
    path: &str,
    token: &str,
    fields: &[(&str, &str)],
    during_body: F,
) -> (StatusCode, Value)
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let boundary = "wabi-emoji-stream-boundary";
    let mut head = Vec::new();
    for (name, value) in fields {
        head.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());
    }
    head.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"asset.webp\"\r\nContent-Type: image/webp\r\n\r\n").as_bytes());
    let (first, rest) = WEBP.split_at(8);
    head.extend_from_slice(first);
    let mut tail = rest.to_vec();
    tail.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (tail_tx, tail_rx) = tokio::sync::oneshot::channel::<Vec<u8>>();
    let stream = futures::stream::StreamExt::chain(
        futures::stream::once(async move { Ok::<Bytes, std::io::Error>(Bytes::from(head)) }),
        futures::stream::once(async move {
            let _ = started_tx.send(());
            Ok::<Bytes, std::io::Error>(Bytes::from(tail_rx.await.unwrap()))
        }),
    );
    let request = Request::post(path)
        .header("authorization", format!("Bearer {token}"))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from_stream(stream))
        .unwrap();
    let task = tokio::spawn({
        let app = app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
        }
    });
    let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(5), started_rx)
        .await
        .unwrap_or_else(|_| panic!("{path} did not read past the start of the body"));
    if checkpoint.is_err() {
        let (status, body) = task.await.unwrap();
        panic!("{path} returned {status} {body} before reading the body");
    }
    during_body().await;
    tail_tx.send(tail).unwrap();
    task.await.unwrap()
}

#[tokio::test]
async fn ban_during_body_wait_refuses_emote_publication() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let user = state
        .wdb
        .create_user("trickler", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, user, false);
    let ban_state = state.clone();
    let (status, body) = streamed_upload(
        &app,
        "/emoji/upload",
        &token,
        &[("name", "late")],
        || async move {
            ban_state
                .get_blacklist()
                .await
                .unwrap()
                .add_user(user as i64, "test", None)
                .await
                .unwrap();
            ban_state.revoke_user(user as i64).await.unwrap();
        },
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert!(state.wdb.get_emotes().await.unwrap().is_empty());
    assert_eq!(uploaded_files(directory.path()), 0);
}

#[tokio::test]
async fn registered_member_still_uploads_an_emote() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let user = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, user, false);
    let (status, body) =
        streamed_upload(&app, "/emoji/upload", &token, &[("name", "kept")], || async {}).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let saved = state.wdb.get_emotes().await.unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].name, "kept");
    assert_eq!(saved[0].created_by_user_id, user);
    assert_eq!(uploaded_files(directory.path()), 1);
}

#[tokio::test]
async fn demoted_admin_branding_upload_is_refused() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let admin = state
        .wdb
        .create_user("admin", None, "registered-hash")
        .await
        .unwrap();
    let assign = |role: &'static str| {
        let state = state.clone();
        async move {
            state
                .wdb
                .ingest_event(
                    "rbac",
                    "assign_role",
                    &json!({
                        "userId": admin, "workspaceId": "default-workspace",
                        "role": role, "assignedBy": owner,
                    }),
                )
                .await
                .unwrap();
        }
    };
    assign("Admin").await;
    assert!(state.is_admin(admin as i64).await);
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, admin, false);

    // An admin who stays admin publishes the asset.
    let (status, body) = streamed_upload(&app, "/upload", &token, &[], || async {}).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(uploaded_files(directory.path()), 1);

    // Demoted while the body is still arriving: nothing is published.
    let demote_state = state.clone();
    let (status, body) = streamed_upload(&app, "/upload", &token, &[], || async move {
        assign("Member").await;
        assert!(!demote_state.is_admin(admin as i64).await);
    })
    .await;
    assert!(
        matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED),
        "{status} {body}"
    );
    assert_eq!(uploaded_files(directory.path()), 1);
}

/// POST `/upload` with a multipart body that sends its head and then never
/// completes. A handler that reads the body before refusing would wait here.
async fn never_ending_branding_upload(app: &Router, token: &str) -> (StatusCode, Value) {
    let boundary = "wabi-branding-stall-boundary";
    let mut head = Vec::new();
    head.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"asset.webp\"\r\nContent-Type: image/webp\r\n\r\n").as_bytes());
    head.extend_from_slice(&WEBP[..8]);
    let stream = futures::stream::StreamExt::chain(
        futures::stream::once(async move { Ok::<Bytes, std::io::Error>(Bytes::from(head)) }),
        futures::stream::pending::<Result<Bytes, std::io::Error>>(),
    );
    let request = Request::post("/upload")
        .header("authorization", format!("Bearer {token}"))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(Body::from_stream(stream))
        .unwrap();
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        app.clone().oneshot(request),
    )
    .await
    .expect("/upload waited on the body instead of refusing first")
    .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn branding_upload_refuses_a_non_admin_before_reading_the_body() {
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());

    for (who, token) in [
        ("member", jwt(&state, member, false)),
        ("guest", jwt(&state, member, true)),
        ("guest owner", jwt(&state, owner, true)),
    ] {
        let (status, body) = never_ending_branding_upload(&app, &token).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who}: {body}");
        assert_eq!(uploaded_files(directory.path()), 0, "{who}");
    }

    // The owner's upload is admitted and reads the body to the end.
    let (status, body) =
        streamed_upload(&app, "/upload", &jwt(&state, owner, false), &[], || async {}).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(uploaded_files(directory.path()), 1);
}

#[tokio::test]
async fn member_refusal_on_simple_upload_does_not_name_branding() {
    // Member clients (gallery, albums, screenshots, map) POST /api/upload and
    // show the server's `error` text, so it must not name a feature they never used.
    let directory = tempfile::tempdir().unwrap();
    let state = server(directory.path()).await;
    let owner = state
        .wdb
        .create_user("owner", None, "registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state
        .wdb
        .create_user("member", None, "registered-hash")
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());

    for (who, token) in [
        ("member", jwt(&state, member, false)),
        ("guest", jwt(&state, member, true)),
    ] {
        let (status, body) = never_ending_branding_upload(&app, &token).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who}: {body}");
        let error = body["error"].as_str().unwrap_or_default();
        assert!(!error.is_empty(), "{who}: refusal must carry a readable error");
        assert!(!error.to_lowercase().contains("branding"), "{who}: {error}");
        assert_eq!(uploaded_files(directory.path()), 0, "{who}");
    }
}
