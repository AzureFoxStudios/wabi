//! Authored content must retain its owner across REST mutations and revocation.
use std::{path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body, Bytes},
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

async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "resource-ownership-test-only".into(),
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

fn jwt(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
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

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let res = app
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
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn users(state: &AppState) -> (u64, u64, u64) {
    let mut ids = Vec::new();
    for name in ["author", "other member", "staff"] {
        ids.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    (ids[0], ids[1], ids[2])
}

async fn channel(state: &AppState, members: &[u64], kind: ChannelKind) -> String {
    let id = state
        .wdb
        .create_channel("ownership canary", kind, members[0], false)
        .await
        .unwrap();
    for &member in members {
        state
            .wdb
            .add_channel_member(&id, member, MemberRole::Member)
            .await
            .unwrap();
    }
    id
}

async fn role(state: &AppState, uid: u64, name: &str) {
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": uid, "workspaceId": "default-workspace", "role": name, "assignedBy": uid,
            }),
        )
        .await
        .unwrap();
}

fn forum_edit(body: &str) -> Value {
    json!({"body": body, "title": "original title", "tags": [], "category": "General"})
}

fn work_edit(title: &str) -> Value {
    json!({"title": title, "caption": "caption", "category": "General", "isWip": false})
}

#[tokio::test]
async fn another_channel_member_cannot_rewrite_or_destroy_authored_content() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, other, _) = users(&state).await;
    let ch = channel(&state, &[author, other], ChannelKind::Forum).await;
    let thread = state
        .wdb
        .create_forum_thread(
            &ch,
            "original body",
            author,
            Some("original title"),
            None,
            Some("General"),
        )
        .await
        .unwrap();
    let work = state
        .wdb
        .upload_gallery_work(
            &ch,
            "original work",
            "caption",
            "/uploads/example.png",
            "image/png",
            "General",
            false,
            author,
        )
        .await
        .unwrap();
    let feedback = state
        .wdb
        .add_gallery_feedback(&ch, &work, "original feedback", 10.0, 20.0, author)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, other);
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (method, path, body) in [
        (
            Method::PUT,
            format!("/forum/{ch}/threads/{thread}/posts/{thread}"),
            forum_edit("forged victim body"),
        ),
        (
            Method::DELETE,
            format!("/forum/{ch}/threads/{thread}/posts/{thread}"),
            Value::Null,
        ),
        (
            Method::PUT,
            format!("/gallery/{ch}/works/{work}"),
            work_edit("forged work"),
        ),
        (
            Method::DELETE,
            format!("/gallery/{ch}/works/{work}"),
            Value::Null,
        ),
        (
            Method::DELETE,
            format!("/gallery/{ch}/works/{work}/feedback/{feedback}"),
            Value::Null,
        ),
    ] {
        assert_eq!(
            request(&app, method, &path, &token, body).await.0,
            StatusCode::FORBIDDEN,
            "{path}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    let post = state
        .wdb
        .get_forum_post(&ch, &thread, &thread)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(post.body, "original body");
    assert!(!post.is_deleted);
    let gallery = state
        .wdb
        .get_gallery_work(&ch, &work)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(gallery.title, "original work");
    assert!(!gallery.is_deleted);
    assert_eq!(
        state
            .wdb
            .list_gallery_feedback(&ch, &work)
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn author_and_current_moderator_can_mutate_but_removed_role_cannot() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, other, staff) = users(&state).await;
    let ch = channel(&state, &[author, other, staff], ChannelKind::Forum).await;
    let thread = state
        .wdb
        .create_forum_thread(
            &ch,
            "original body",
            author,
            Some("original title"),
            None,
            Some("General"),
        )
        .await
        .unwrap();
    let work = state
        .wdb
        .upload_gallery_work(
            &ch,
            "original work",
            "caption",
            "/uploads/example.png",
            "image/png",
            "General",
            false,
            author,
        )
        .await
        .unwrap();
    let feedback = state
        .wdb
        .add_gallery_feedback(&ch, &work, "original feedback", 10.0, 20.0, author)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/forum/{ch}/threads/{thread}/posts/{thread}");
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &path,
            &jwt(&state, author),
            forum_edit("author edit")
        )
        .await
        .0,
        StatusCode::OK
    );
    // Category organization remains collaborative, without author impersonation.
    let mut metadata = forum_edit("author edit");
    metadata["category"] = json!("Collaborative category");
    assert_eq!(
        request(&app, Method::PUT, &path, &jwt(&state, other), metadata)
            .await
            .0,
        StatusCode::OK
    );
    role(&state, staff, "Moderator").await;
    let token = jwt(&state, staff);
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &path,
            &token,
            forum_edit("moderator edit")
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &format!("/gallery/{ch}/works/{work}"),
            &token,
            work_edit("moderator work edit")
        )
        .await
        .0,
        StatusCode::OK
    );
    role(&state, staff, "Artist").await;
    assert_eq!(
        request(&app, Method::DELETE, &path, &token, Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/gallery/{ch}/works/{work}"),
            &token,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/gallery/{ch}/works/{work}/feedback/{feedback}"),
            &jwt(&state, author),
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    role(&state, staff, "Moderator").await;
    assert_eq!(
        request(&app, Method::DELETE, &path, &token, Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/gallery/{ch}/works/{work}"),
            &jwt(&state, author),
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn private_conversation_staff_members_cannot_moderate_other_authors() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, staff) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::GroupDm).await;
    let thread = state
        .wdb
        .create_forum_thread(
            &ch,
            "private body",
            author,
            Some("original title"),
            None,
            Some("General"),
        )
        .await
        .unwrap();
    role(&state, staff, "Admin").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/forum/{ch}/threads/{thread}/posts/{thread}");
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &path,
            &jwt(&state, staff),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    state
        .wdb
        .add_channel_member(&ch, staff, MemberRole::Member)
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &path,
            &jwt(&state, staff),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert!(
        !state
            .wdb
            .get_forum_post(&ch, &thread, &thread)
            .await
            .unwrap()
            .unwrap()
            .is_deleted
    );
}

#[tokio::test]
async fn nonexistent_solution_target_cannot_clear_the_existing_solution() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::Forum).await;
    let thread = state
        .wdb
        .create_forum_thread(&ch, "question", author, Some("original title"), None, None)
        .await
        .unwrap();
    let reply = state
        .wdb
        .create_forum_post(&ch, &thread, "answer", member, None)
        .await
        .unwrap();
    state
        .wdb
        .mark_forum_solution(&ch, &thread, &reply, author)
        .await
        .unwrap();
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/forum/{ch}/threads/{thread}/posts/missing/solution"),
            &jwt(&state, member),
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    assert!(
        state
            .wdb
            .get_forum_post(&ch, &thread, &reply)
            .await
            .unwrap()
            .unwrap()
            .is_solution
    );
}

#[tokio::test]
async fn only_thread_author_or_moderator_can_choose_a_solution() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, staff) = users(&state).await;
    let ch = channel(&state, &[author, member, staff], ChannelKind::Forum).await;
    let thread = state
        .wdb
        .create_forum_thread(&ch, "question", author, Some("original title"), None, None)
        .await
        .unwrap();
    let mine = state
        .wdb
        .create_forum_post(&ch, &thread, "my answer", member, None)
        .await
        .unwrap();
    let theirs = state
        .wdb
        .create_forum_post(&ch, &thread, "other answer", staff, None)
        .await
        .unwrap();
    let own = state
        .wdb
        .create_forum_post(&ch, &thread, "author's own answer", author, None)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let path = |post: &str| format!("/forum/{ch}/threads/{thread}/posts/{post}/solution");
    for (uid, post) in [
        (member, &mine),
        (member, &theirs),
        (member, &thread),
        (author, &own),
    ] {
        assert_eq!(
            request(&app, Method::POST, &path(post), &jwt(&state, uid), Value::Null)
                .await
                .0,
            StatusCode::FORBIDDEN,
            "user {uid} must not choose {post} as the solution"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    for post in [&mine, &theirs, &own, &thread] {
        assert!(
            !state
                .wdb
                .get_forum_post(&ch, &thread, post)
                .await
                .unwrap()
                .unwrap()
                .is_solution
        );
    }
    assert_eq!(
        request(&app, Method::POST, &path(&theirs), &jwt(&state, author), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    role(&state, staff, "Moderator").await;
    assert_eq!(
        request(&app, Method::POST, &path(&mine), &jwt(&state, staff), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert!(
        state
            .wdb
            .get_forum_post(&ch, &thread, &mine)
            .await
            .unwrap()
            .unwrap()
            .is_solution
    );
}

#[tokio::test]
async fn moderator_cannot_choose_their_own_reply_as_solution() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, _, staff) = users(&state).await;
    let ch = channel(&state, &[author, staff], ChannelKind::Forum).await;
    let thread = state
        .wdb
        .create_forum_thread(&ch, "question", author, Some("t"), None, None)
        .await
        .unwrap();
    let staffs = state
        .wdb
        .create_forum_post(&ch, &thread, "staff answer", staff, None)
        .await
        .unwrap();
    let authors = state
        .wdb
        .create_forum_post(&ch, &thread, "author answer", author, None)
        .await
        .unwrap();
    role(&state, staff, "Moderator").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |post: &str| format!("/forum/{ch}/threads/{thread}/posts/{post}/solution");
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    assert_eq!(
        request(&app, Method::POST, &path(&staffs), &jwt(&state, staff), Value::Null)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    assert!(
        !state
            .wdb
            .get_forum_post(&ch, &thread, &staffs)
            .await
            .unwrap()
            .unwrap()
            .is_solution
    );
    // A moderator may still mark the thread author's own answer.
    assert_eq!(
        request(&app, Method::POST, &path(&authors), &jwt(&state, staff), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn foreign_nested_ids_cannot_alias_into_a_permitted_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, other, _) = users(&state).await;
    let allowed = channel(&state, &[other], ChannelKind::Forum).await;
    let hidden = channel(&state, &[author], ChannelKind::Forum).await;
    let thread = state
        .wdb
        .create_forum_thread(
            &hidden,
            "secret",
            author,
            Some("original title"),
            None,
            None,
        )
        .await
        .unwrap();
    let work = state
        .wdb
        .upload_gallery_work(
            &hidden,
            "secret",
            "caption",
            "/uploads/example.png",
            "image/png",
            "General",
            false,
            author,
        )
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let before = state.wdb.engine().projection_state().applied_commit_seq();
    for (method, path, body) in [
        (
            Method::PUT,
            format!("/forum/{allowed}/threads/{thread}/posts/{thread}"),
            forum_edit("alias"),
        ),
        (
            Method::POST,
            format!("/forum/{allowed}/threads/{thread}/posts/{thread}/solution"),
            Value::Null,
        ),
        (
            Method::PUT,
            format!("/gallery/{allowed}/works/{work}"),
            work_edit("alias"),
        ),
        (
            Method::DELETE,
            format!("/gallery/{allowed}/works/{work}"),
            Value::Null,
        ),
    ] {
        assert_eq!(
            request(&app, method, &path, &jwt(&state, other), body)
                .await
                .0,
            StatusCode::NOT_FOUND,
            "{path}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        before
    );
    assert!(state
        .wdb
        .get_forum_post(&allowed, &thread, &thread)
        .await
        .unwrap()
        .is_none());
    assert!(state
        .wdb
        .get_gallery_work(&allowed, &work)
        .await
        .unwrap()
        .is_none());
}

/// The first poll is a deterministic checkpoint: channel middleware admitted
/// the request and the handler is now awaiting the attacker's unfinished body.
async fn removed_while_reading_body(
    state: Arc<AppState>,
    app: Router,
    uid: u64,
    ch: String,
    method: Method,
    path: String,
    body: Value,
) -> StatusCode {
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (body_tx, body_rx) = tokio::sync::oneshot::channel::<Value>();
    let stream = futures::stream::once(async move {
        let _ = started_tx.send(());
        Ok::<Bytes, std::io::Error>(Bytes::from(body_rx.await.unwrap().to_string()))
    });
    let req = Request::builder()
        .method(method)
        .uri(&path)
        .header("authorization", format!("Bearer {}", jwt(&state, uid)))
        .header("content-type", "application/json")
        .body(Body::from_stream(stream))
        .unwrap();
    let task = tokio::spawn(async move { app.oneshot(req).await.unwrap().status() });
    let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(2), started_rx)
        .await
        .unwrap_or_else(|_| panic!("{path} did not poll the request body"));
    if checkpoint.is_err() {
        let status = task.await.unwrap();
        panic!("{path} returned {status} without reading the request body");
    }
    {
        let _gate = state.membership_gate.write().await;
        state.wdb.remove_channel_member(&ch, uid).await.unwrap();
    }
    body_tx.send(body).unwrap();
    task.await.unwrap()
}

#[tokio::test]
async fn removal_during_streamed_body_denies_all_workspace_mutations() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::Forum).await;
    let album = state
        .wdb
        .create_album("channel", &ch, "album", author)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (method, path, body) in [
        (
            Method::POST,
            "/messages".into(),
            json!({"channel_id":ch, "content":"post removal canary"}),
        ),
        (
            Method::POST,
            format!("/forum/{ch}/threads"),
            json!({"body":"post removal canary", "title":"canary"}),
        ),
        (
            Method::POST,
            format!("/gallery/{ch}/works"),
            json!({"title":"canary", "caption":"post removal canary", "attachmentUrl":"/uploads/test.png", "mimeType":"image/png", "category":"General", "isWip":false}),
        ),
        (
            Method::POST,
            format!("/incidents/{ch}"),
            json!({"title":"canary", "description":"post removal canary", "severity":"low"}),
        ),
        (
            Method::POST,
            "/albums".into(),
            json!({"scopeType":"channel", "scopeId":ch, "name":"canary"}),
        ),
        (
            Method::POST,
            format!("/albums/{album}/items"),
            json!({"attachmentUrl":"/uploads/test.png", "attachmentName":"canary"}),
        ),
        (
            Method::PUT,
            format!("/whiteboard/boards/channel%3A{ch}/document"),
            json!({"version":0, "elements":[]}),
        ),
    ] {
        state
            .wdb
            .add_channel_member(&ch, member, MemberRole::Member)
            .await
            .unwrap();
        assert_eq!(
            removed_while_reading_body(
                state.clone(),
                app.clone(),
                member,
                ch.clone(),
                method,
                path.clone(),
                body
            )
            .await,
            StatusCode::FORBIDDEN,
            "{path}"
        );
    }
    assert!(state.wdb.list_forum_threads(&ch).await.unwrap().is_empty());
    assert!(state
        .wdb
        .list_messages_typed(&ch, 100)
        .await
        .unwrap()
        .is_empty());
    assert!(state.wdb.list_gallery_works(&ch).await.unwrap().is_empty());
    assert!(state.wdb.list_incidents(&ch).await.unwrap().is_empty());
    assert_eq!(
        state.wdb.list_albums("channel", &ch).await.unwrap().len(),
        1
    );
    assert!(state.wdb.list_items(&album).await.unwrap().is_empty());
    assert!(state
        .wdb
        .get_whiteboard_doc(&format!("channel:{ch}"))
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn revoked_credential_during_body_cannot_publish_even_while_member() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::Forum).await;
    let album = state
        .wdb
        .create_album("channel", &ch, "album", author)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (method, path, body) in [
        (
            Method::POST,
            "/messages".into(),
            json!({"channel_id":ch,"content":"revoked canary"}),
        ),
        (
            Method::POST,
            format!("/forum/{ch}/threads"),
            json!({"body":"revoked canary","title":"canary"}),
        ),
        (
            Method::POST,
            format!("/gallery/{ch}/works"),
            json!({"title":"canary","caption":"revoked canary","attachmentUrl":"/uploads/test.png","mimeType":"image/png","category":"General","isWip":false}),
        ),
        (
            Method::POST,
            format!("/incidents/{ch}"),
            json!({"title":"canary","description":"revoked canary","severity":"low"}),
        ),
        (
            Method::POST,
            "/albums".into(),
            json!({"scopeType":"channel","scopeId":ch,"name":"canary"}),
        ),
        (
            Method::POST,
            format!("/albums/{album}/items"),
            json!({"attachmentUrl":"/uploads/test.png","attachmentName":"canary"}),
        ),
        (
            Method::PUT,
            format!("/whiteboard/boards/channel%3A{ch}/document"),
            json!({"version":0,"elements":[]}),
        ),
        (
            Method::POST,
            "/e2ee/devices".into(),
            json!({"deviceId":"revoked-device","encryptionPublicKey":"A".repeat(44),"signingPublicKey":"B".repeat(44)}),
        ),
        (
            Method::POST,
            "/following/poll".into(),
            json!({"channels":[{"channelId":ch}]}),
        ),
    ] {
        let token = jwt(&state, member);
        let claims = wabi_server::auth_extractor::decode_token(&token, &state.config.jwt_secret)
            .await
            .unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (body_tx, body_rx) = tokio::sync::oneshot::channel::<Value>();
        let stream = futures::stream::once(async move {
            let _ = started_tx.send(());
            Ok::<Bytes, std::io::Error>(Bytes::from(body_rx.await.unwrap().to_string()))
        });
        let req = Request::builder()
            .method(method)
            .uri(&path)
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from_stream(stream))
            .unwrap();
        let request_app = app.clone();
        let task = tokio::spawn(async move { request_app.oneshot(req).await.unwrap().status() });
        let checkpoint = tokio::time::timeout(std::time::Duration::from_secs(2), started_rx)
            .await
            .unwrap_or_else(|_| panic!("{path} did not poll the request body"));
        if checkpoint.is_err() {
            let status = task.await.unwrap();
            panic!("{path} returned {status} without reading the request body");
        }
        // The request has passed both authentication and any channel middleware.
        // Revocation must remain possible while its body is unfinished.
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            state.revoke_token_with_exp(claims.jti, claims.exp),
        )
        .await
        .unwrap()
        .unwrap();
        // Credential denial is itself a durable event. Only the subsequently
        // released unauthorized body must leave the sequencer unchanged.
        let sequence = state.wdb.engine().projection_state().applied_commit_seq();
        body_tx.send(body).unwrap();
        assert_eq!(task.await.unwrap(), StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            sequence,
            "{path} persisted content after credential denial",
        );
        assert!(
            wabi_server::channel_access::is_member(&state, member as i64, &ch)
                .await
                .unwrap()
        );
    }
    assert!(state.wdb.list_forum_threads(&ch).await.unwrap().is_empty());
    assert!(state
        .wdb
        .list_messages_typed(&ch, 100)
        .await
        .unwrap()
        .is_empty());
    assert!(state.wdb.list_gallery_works(&ch).await.unwrap().is_empty());
    assert!(state.wdb.list_incidents(&ch).await.unwrap().is_empty());
    assert_eq!(
        state.wdb.list_albums("channel", &ch).await.unwrap().len(),
        1
    );
    assert!(state.wdb.list_items(&album).await.unwrap().is_empty());
    assert!(state
        .wdb
        .get_whiteboard_doc(&format!("channel:{ch}"))
        .await
        .unwrap()
        .is_none());
    assert!(!dir.path().join("e2ee_state.json").exists());
}

#[tokio::test]
async fn removed_member_waiting_for_encryption_policy_cannot_select_plaintext() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::GroupDm).await;
    // Seed the documented JSON policy sidecar; production's initializer is
    // crate-private and must stay out of the public API just for this fixture.
    std::fs::write(
        std::path::Path::new(&state.config.data_dir).join("e2ee_state.json"),
        serde_json::to_vec(&json!({
            "devices": [], "rooms": {},
            "newRoomPolicies": { (ch.clone()): {
                "mode": "pending_encryption", "createdAt": "2026-10-01T00:00:00Z",
                "chosenByUserId": null, "consentingUserIds": []
            }}
        }))
        .unwrap(),
    )
    .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let membership = state.membership_gate.write().await;
    let policy = state.retention_policy_lock.write().await;
    let req = Request::post(format!("/e2ee/channels/{ch}/allow-server-readable"))
        .header("authorization", format!("Bearer {}", jwt(&state, member)))
        .body(Body::empty())
        .unwrap();
    let mut response = Box::pin(app.clone().oneshot(req));
    // Legacy admission passes membership and parks on the policy mutex. The
    // fixed route instead parks on membership before observing mutable state.
    assert!(futures::poll!(response.as_mut()).is_pending());
    state.wdb.remove_channel_member(&ch, member).await.unwrap();
    drop(membership);
    drop(policy);
    assert_eq!(response.await.unwrap().status(), StatusCode::FORBIDDEN);
    let (status, value) = request(
        &app,
        Method::GET,
        &format!("/e2ee/channels/{ch}"),
        &jwt(&state, author),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["serverReadableSelected"], false);
    assert_eq!(value["pendingDefault"], true);
}

#[tokio::test]
async fn channel_deletion_waits_for_admitted_content_operations() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, _, staff) = users(&state).await;
    let ch = channel(&state, &[author], ChannelKind::Forum).await;
    role(&state, staff, "Admin").await;
    // This is about waiting, not about who: the owner lets admins delete.
    let policies = dir.path().join("admin_policies.json");
    let mut stored: Value = std::fs::read(&policies).map(|bytes| serde_json::from_slice(&bytes).unwrap()).unwrap_or(json!({}));
    stored["channel_deletion"] = json!({"adminsMayDelete": true});
    std::fs::write(&policies, stored.to_string()).unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let admitted = state.membership_gate.read().await;
    let token = jwt(&state, staff);
    let path = format!("/channels/{ch}");
    let mut deletion = tokio::spawn(async move {
        request(&app, Method::DELETE, &path, &token, Value::Null)
            .await
            .0
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), &mut deletion)
            .await
            .is_err()
    );
    assert!(state.wdb.get_channel(&ch).await.unwrap().is_some());
    drop(admitted);
    assert_eq!(deletion.await.unwrap(), StatusCode::OK);
    assert!(state.wdb.get_channel(&ch).await.unwrap().is_none());
}

#[tokio::test]
async fn pending_private_content_readers_recheck_after_membership_removal() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::GroupDm).await;
    let album = state
        .wdb
        .create_album("dm", &ch, "private album", author)
        .await
        .unwrap();
    let board = format!("channel:{ch}");
    state
        .wdb
        .put_whiteboard_doc(&board, r#"{"version":1,"canary":"private content"}"#)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);
    let cases = vec![
        (Method::GET, format!("/forum/{ch}/threads"), Value::Null),
        (Method::HEAD, format!("/gallery/{ch}/works"), Value::Null),
        (Method::GET, format!("/gallery/{ch}/works"), Value::Null),
        (Method::GET, format!("/incidents/{ch}"), Value::Null),
        (
            Method::GET,
            format!("/albums?scopeType=dm&scopeId={ch}"),
            Value::Null,
        ),
        (Method::GET, format!("/albums/{album}"), Value::Null),
        (Method::GET, format!("/albums/{album}/items"), Value::Null),
        (
            Method::GET,
            format!("/whiteboard/boards/{board}/document"),
            Value::Null,
        ),
        (
            Method::GET,
            format!("/whiteboard/boards/{board}/fonts"),
            Value::Null,
        ),
        (
            Method::POST,
            "/following/poll".into(),
            json!({"channels":[{"channelId":ch}]}),
        ),
    ];
    for (method, path, body) in cases {
        let membership = state.membership_gate.write().await;
        let mut pending = Box::pin(
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(&path)
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            ),
        );
        assert!(
            futures::poll!(pending.as_mut()).is_pending(),
            "{path} read content while a membership change owned admission"
        );
        state.wdb.remove_channel_member(&ch, member).await.unwrap();
        drop(membership);
        let response = tokio::time::timeout(std::time::Duration::from_secs(1), pending)
            .await
            .unwrap()
            .unwrap();
        if path == "/following/poll" {
            assert_eq!(response.status(), StatusCode::OK);
            let body = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["channels"], json!([]));
        } else {
            // An album asked by its number is not there for outsiders of a private chat.
            let refused = if path.starts_with("/albums/") { StatusCode::NOT_FOUND } else { StatusCode::FORBIDDEN };
            assert_eq!(response.status(), refused, "{path}");
        }
        let membership = state.membership_gate.write().await;
        state
            .wdb
            .add_channel_member(&ch, member, MemberRole::Member)
            .await
            .unwrap();
        drop(membership);
    }
    let (status, value) = request(
        &app,
        Method::GET,
        &format!("/whiteboard/boards/{board}/document"),
        &jwt(&state, author),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["canary"], "private content");
}

#[tokio::test]
async fn waiting_private_readers_recheck_credentials_without_nested_auth_reads() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::GroupDm).await;
    let board = format!("channel:{ch}");
    state
        .wdb
        .put_whiteboard_doc(&board, r#"{"version":1,"canary":"private content"}"#)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (method, path, body) in [
        (Method::GET, format!("/forum/{ch}/threads"), Value::Null),
        (Method::HEAD, format!("/gallery/{ch}/works"), Value::Null),
        (Method::GET, format!("/incidents/{ch}"), Value::Null),
        (
            Method::GET,
            format!("/albums?scopeType=dm&scopeId={ch}"),
            Value::Null,
        ),
        (
            Method::GET,
            format!("/whiteboard/boards/{board}/document"),
            Value::Null,
        ),
        (Method::GET, format!("/e2ee/channels/{ch}"), Value::Null),
        (Method::GET, format!("/messages/{ch}"), Value::Null),
        (
            Method::POST,
            "/following/poll".into(),
            json!({"channels":[{"channelId":ch}]}),
        ),
    ] {
        let token = jwt(&state, member);
        let claims = wabi_server::auth_extractor::decode_token(&token, &state.config.jwt_secret)
            .await
            .unwrap();
        let membership = state.membership_gate.write().await;
        let mut pending = Box::pin(
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(&path)
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bearer {token}"))
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            ),
        );
        assert!(
            futures::poll!(pending.as_mut()).is_pending(),
            "{path} did not wait for membership admission"
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            state.revoke_token_with_exp(claims.jti, claims.exp),
        )
        .await
        .unwrap()
        .unwrap();
        drop(membership);
        let response = tokio::time::timeout(std::time::Duration::from_secs(2), pending)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
        assert!(
            wabi_server::channel_access::is_member(&state, member as i64, &ch)
                .await
                .unwrap()
        );
    }
    assert_eq!(
        state.wdb.get_whiteboard_doc(&board).await.unwrap().unwrap(),
        r#"{"version":1,"canary":"private content"}"#
    );
}

/// Successful controls keep the adversarial tests honest: every paused route
/// must be a real endpoint admitting the same ordinary authenticated principal.
#[tokio::test]
async fn valid_members_can_use_every_body_and_read_admission_route() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let ch = channel(&state, &[author, member], ChannelKind::Forum).await;
    let album = state
        .wdb
        .create_album("channel", &ch, "control album", author)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);
    for (method, path, body) in [
        (
            Method::POST,
            "/messages".into(),
            json!({"channel_id":ch,"content":"allowed message"}),
        ),
        (
            Method::POST,
            format!("/forum/{ch}/threads"),
            json!({"body":"allowed thread","title":"control"}),
        ),
        (
            Method::POST,
            format!("/gallery/{ch}/works"),
            json!({"title":"control","caption":"allowed work","attachmentUrl":"/uploads/test.png","mimeType":"image/png","category":"General","isWip":false}),
        ),
        (
            Method::POST,
            format!("/incidents/{ch}"),
            json!({"title":"control","description":"allowed incident","severity":"low"}),
        ),
        (
            Method::POST,
            "/albums".into(),
            json!({"scopeType":"channel","scopeId":ch,"name":"allowed album"}),
        ),
        (
            Method::POST,
            format!("/albums/{album}/items"),
            json!({"attachmentUrl":"/uploads/test.png","attachmentName":"allowed item"}),
        ),
        (
            Method::PUT,
            format!("/whiteboard/boards/channel%3A{ch}/document"),
            json!({"version":0,"elements":[]}),
        ),
        (
            Method::POST,
            "/e2ee/devices".into(),
            json!({"deviceId":"allowed-device","encryptionPublicKey":"A".repeat(44),"signingPublicKey":"B".repeat(44)}),
        ),
        (
            Method::POST,
            "/following/poll".into(),
            json!({"channels":[{"channelId":ch}]}),
        ),
    ] {
        let (status, response) = request(&app, method, &path, &token, body).await;
        assert!(
            status.is_success(),
            "authorized write control {path}: {status} {response}"
        );
    }
    assert_eq!(
        state.wdb.list_messages_typed(&ch, 100).await.unwrap().len(),
        1
    );
    assert_eq!(state.wdb.list_forum_threads(&ch).await.unwrap().len(), 1);
    assert_eq!(state.wdb.list_gallery_works(&ch).await.unwrap().len(), 1);
    assert_eq!(state.wdb.list_incidents(&ch).await.unwrap().len(), 1);
    assert_eq!(
        state.wdb.list_albums("channel", &ch).await.unwrap().len(),
        2
    );
    assert_eq!(state.wdb.list_items(&album).await.unwrap().len(), 1);
    assert!(state
        .wdb
        .get_whiteboard_doc(&format!("channel:{ch}"))
        .await
        .unwrap()
        .is_some());
    let private = channel(&state, &[author, member], ChannelKind::GroupDm).await;
    let board = format!("channel:{private}");
    let private_album = state
        .wdb
        .create_album("dm", &private, "private control", author)
        .await
        .unwrap();
    state
        .wdb
        .put_whiteboard_doc(
            &board,
            r#"{"version":1,"canary":"allowed private content"}"#,
        )
        .await
        .unwrap();
    for (method, path, body) in [
        (
            Method::GET,
            format!("/forum/{private}/threads"),
            Value::Null,
        ),
        (
            Method::HEAD,
            format!("/gallery/{private}/works"),
            Value::Null,
        ),
        (
            Method::GET,
            format!("/gallery/{private}/works"),
            Value::Null,
        ),
        (Method::GET, format!("/incidents/{private}"), Value::Null),
        (
            Method::GET,
            format!("/albums?scopeType=dm&scopeId={private}"),
            Value::Null,
        ),
        (Method::GET, format!("/albums/{private_album}"), Value::Null),
        (
            Method::GET,
            format!("/albums/{private_album}/items"),
            Value::Null,
        ),
        (
            Method::GET,
            format!("/whiteboard/boards/{board}/document"),
            Value::Null,
        ),
        (
            Method::GET,
            format!("/whiteboard/boards/{board}/fonts"),
            Value::Null,
        ),
        (
            Method::GET,
            format!("/e2ee/channels/{private}"),
            Value::Null,
        ),
        (Method::GET, format!("/messages/{private}"), Value::Null),
        (
            Method::POST,
            "/following/poll".into(),
            json!({"channels":[{"channelId":private}]}),
        ),
    ] {
        let (status, response) = request(&app, method, &path, &token, body).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "authorized read control {path}: {response}"
        );
    }
}

#[tokio::test]
async fn another_channel_member_cannot_delete_album_items_they_did_not_add() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, other, staff) = users(&state).await;
    let ch = channel(&state, &[author, other, staff], ChannelKind::Gallery).await;
    let album = state.wdb.create_album("channel", &ch, "owned", author).await.unwrap();
    let mut items = Vec::new();
    for (file, uploader) in [("author.png", author), ("other.png", other), ("author-2.png", author)] {
        items.push(
            state
                .wdb
                .add_item(&album, &format!("/uploads/{file}"), file, None, None, Some("image/png"), uploader)
                .await
                .unwrap(),
        );
        state
            .upload_registry
            .record(file, file, Some(ch.clone()), Some(uploader as i64),
                wabi_server::upload_registry::UploadKind::Attachment, 10)
            .await
            .unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |item: &str| format!("/albums/{album}/items/{item}");

    // A member who neither owns the album nor added the item cannot remove it.
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for uid in [other, staff] {
        assert_eq!(
            request(&app, Method::DELETE, &path(&items[0]), &jwt(&state, uid), Value::Null).await.0,
            StatusCode::FORBIDDEN,
            "user {uid}"
        );
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
    assert_eq!(state.wdb.list_items(&album).await.unwrap().len(), 3);

    // The member who uploaded an item's file, a moderator and the album's owner still can.
    assert_eq!(
        request(&app, Method::DELETE, &path(&items[1]), &jwt(&state, other), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    role(&state, staff, "Moderator").await;
    assert_eq!(
        request(&app, Method::DELETE, &path(&items[0]), &jwt(&state, staff), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, Method::DELETE, &path(&items[2]), &jwt(&state, author), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert!(state.wdb.list_items(&album).await.unwrap().is_empty());
}

#[tokio::test]
async fn album_delete_needs_write_access_and_staff_cannot_moderate_private_albums() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, staff) = users(&state).await;
    let group = channel(&state, &[author, member, staff], ChannelKind::GroupDm).await;
    let private = state.wdb.create_album("dm", &group, "private album", author).await.unwrap();
    role(&state, staff, "Admin").await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for uid in [member, staff] {
        let (status, body) = request(&app, Method::DELETE, &format!("/albums/{private}"),
            &jwt(&state, uid), Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "user {uid}: {body}");
    }
    assert_eq!(state.wdb.list_albums("dm", &group).await.unwrap().len(), 1);

    // A timed-out owner cannot perform this write either.
    let room = channel(&state, &[author, staff], ChannelKind::Text).await;
    let owned = state.wdb.create_album("channel", &room, "owned", author).await.unwrap();
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    state.get_blacklist().await.unwrap()
        .restrict_channel(&room, author as i64, "timeout", Some(until)).await.unwrap();
    let (status, body) = request(&app, Method::DELETE, &format!("/albums/{owned}"),
        &jwt(&state, author), Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(state.wdb.list_albums("channel", &room).await.unwrap().len(), 1);

    // The owner of the private album, and staff in an ordinary channel, still can.
    assert_eq!(
        request(&app, Method::DELETE, &format!("/albums/{private}"), &jwt(&state, author), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(&app, Method::DELETE, &format!("/albums/{owned}"), &jwt(&state, staff), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert!(state.wdb.list_albums("dm", &group).await.unwrap().is_empty());
    assert!(state.wdb.list_albums("channel", &room).await.unwrap().is_empty());
}

#[tokio::test]
async fn timed_out_member_cannot_write_conversation_notes_but_can_read() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, member, _) = users(&state).await;
    let group = channel(&state, &[author, member], ChannelKind::GroupDm).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/conversation-notes/{group}");
    let readable = json!({"title":"t","text":"before"}).to_string();
    let (status, created) = request(&app, Method::POST, &path, &jwt(&state, author),
        json!({"content": readable})).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let note_id = created["id"].as_str().unwrap().to_string();

    let until = chrono::Utc::now().timestamp() as u64 + 600;
    state.get_blacklist().await.unwrap()
        .restrict_channel(&group, author as i64, "timeout", Some(until)).await.unwrap();

    let blocked = json!({"title":"t","text":"during timeout"}).to_string();
    let (status, body) = request(&app, Method::POST, &path, &jwt(&state, author),
        json!({"content": blocked.clone()})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = request(&app, Method::PUT, &format!("{path}/{note_id}"), &jwt(&state, author),
        json!({"content": blocked, "revision": 1})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = request(&app, Method::DELETE, &format!("{path}/{note_id}"), &jwt(&state, author),
        json!({"revision": 1})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    // Timed-out members keep read access, and nothing changed.
    let (status, list) = request(&app, Method::GET, &path, &jwt(&state, author), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["notes"].as_array().unwrap().len(), 1);
    assert_eq!(list["notes"][0]["revision"], 1);
    assert!(list["notes"][0]["content"].as_str().unwrap().contains("before"));

    // A member who is not timed out can still write.
    let other = json!({"title":"m","text":"member note"}).to_string();
    let (status, body) = request(&app, Method::POST, &path, &jwt(&state, member),
        json!({"content": other})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn another_member_cannot_rewrite_or_resolve_someone_elses_incident() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, other, staff) = users(&state).await;
    let assignee = state
        .wdb
        .create_user("assignee", None, "registered-test-hash")
        .await
        .unwrap();
    role(&state, staff, "Moderator").await;
    let ch = channel(&state, &[author, other, staff, assignee], ChannelKind::Incident).await;
    let inc = state
        .wdb
        .create_incident(&ch, "original", "original body", "low", author)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, other);
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (method, path, body) in [
        (
            Method::PUT,
            format!("/incidents/{ch}/{inc}"),
            json!({"title": "forged", "description": "forged text"}),
        ),
        (
            Method::PUT,
            format!("/incidents/{ch}/{inc}"),
            json!({"status": "closed", "assignedUserId": other}),
        ),
        (
            Method::POST,
            format!("/incidents/{ch}/{inc}/resolve"),
            Value::Null,
        ),
    ] {
        assert_eq!(
            request(&app, method, &path, &token, body).await.0,
            StatusCode::FORBIDDEN,
            "{path}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    let stored = state.wdb.get_incident(&ch, &inc).await.unwrap().unwrap();
    assert_eq!(stored.title, "original");
    assert_eq!(stored.description, "original body");
    assert_eq!(stored.assigned_user_id, None);
    assert_ne!(stored.status, "resolved");

    // The reporter edits and assigns; the assignee may move the status but
    // not rewrite the reporter's text; staff and the assignee can resolve.
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/incidents/{ch}/{inc}"),
        &jwt(&state, author),
        json!({"title": "reporter edit", "assignedUserId": assignee}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let assignee_token = jwt(&state, assignee);
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &format!("/incidents/{ch}/{inc}"),
            &assignee_token,
            json!({"description": "assignee forged text"}),
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/incidents/{ch}/{inc}"),
        &assignee_token,
        json!({"status": "investigating"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // A program that sends the whole incident back as it is changes nothing, and nothing is written.
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let whole = json!({"title": "reporter edit", "description": "original body", "severity": "low",
        "status": "investigating", "assignedUserId": assignee});
    let (status, body) = request(&app, Method::PUT, &format!("/incidents/{ch}/{inc}"), &assignee_token, whole).await;
    assert_eq!((status, body["status"].as_str()), (StatusCode::OK, Some("investigating")), "{body}");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/incidents/{ch}/{inc}"),
        &jwt(&state, staff),
        json!({"description": "moderator note"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("/incidents/{ch}/{inc}/resolve"),
        &assignee_token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let stored = state.wdb.get_incident(&ch, &inc).await.unwrap().unwrap();
    assert_eq!(stored.title, "reporter edit");
    assert_eq!(stored.description, "moderator note");
    assert_eq!(stored.reporter_user_id, author);
    assert_eq!(stored.status, "resolved");
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/incidents/{ch}/missing/resolve"),
            &token,
            Value::Null,
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
}

/// Owner, admins A and B, moderators M and N, member U, all in one forum channel.
async fn ranked_forum(state: &AppState) -> ([u64; 6], String) {
    let mut ids = [0u64; 6];
    for (slot, name) in ["owner", "admin a", "admin b", "moderator m", "moderator n", "member u"]
        .into_iter()
        .enumerate()
    {
        ids[slot] = state
            .wdb
            .create_user(name, None, "registered-test-hash")
            .await
            .unwrap();
    }
    let [owner, admin_a, admin_b, mod_m, mod_n, _] = ids;
    *state.owner_user_id.write().await = Some(owner as i64);
    role(state, admin_a, "Admin").await;
    role(state, admin_b, "Admin").await;
    role(state, mod_m, "Moderator").await;
    role(state, mod_n, "Moderator").await;
    let ch = channel(state, &ids, ChannelKind::Forum).await;
    (ids, ch)
}

#[tokio::test]
async fn forum_staff_reach_only_posts_by_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, admin_a, admin_b, mod_m, mod_n, member], ch) = ranked_forum(&state).await;
    let mut threads = std::collections::HashMap::new();
    for author in [owner, admin_a, admin_b, mod_m, mod_n, member] {
        let thread = state
            .wdb
            .create_forum_thread(
                &ch,
                "original body",
                author,
                Some("original title"),
                None,
                Some("General"),
            )
            .await
            .unwrap();
        threads.insert(author, thread);
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |author: u64| {
        let thread = &threads[&author];
        format!("/forum/{ch}/threads/{thread}/posts/{thread}")
    };
    let post = |author: u64| {
        let state = state.clone();
        let ch = ch.clone();
        let thread = threads[&author].clone();
        async move {
            state
                .wdb
                .get_forum_post(&ch, &thread, &thread)
                .await
                .unwrap()
                .unwrap()
        }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(owner),
        &jwt(&state, mod_m),
        forum_edit("moderator rewrite of the owner's post"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "moderator rewrote the owner's post: {body}");
    for (actor, author) in [
        (mod_m, admin_a),
        (mod_m, mod_n),
        (mod_m, owner),
        (admin_a, admin_b),
        (admin_a, owner),
    ] {
        let (status, body) =
            request(&app, Method::DELETE, &path(author), &jwt(&state, actor), Value::Null).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "user {actor} deleted the post of equal or higher rank {author}: {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused forum moderation wrote something"
    );
    assert_eq!(post(owner).await.body, "original body");
    for author in [owner, admin_a, admin_b, mod_n] {
        assert!(!post(author).await.is_deleted);
    }

    // Recategorising stays a member feature, without changing the text.
    let mut metadata = forum_edit("original body");
    metadata["category"] = json!("Moved by moderator");
    assert_eq!(
        request(&app, Method::PUT, &path(owner), &jwt(&state, mod_m), metadata)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(post(owner).await.body, "original body");

    // A higher rank still reaches a lower one, and an author its own post.
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &path(member),
            &jwt(&state, mod_m),
            forum_edit("moderator edit")
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(post(member).await.body, "moderator edit");
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &path(mod_n),
            &jwt(&state, mod_n),
            forum_edit("own edit")
        )
        .await
        .0,
        StatusCode::OK
    );
    for (actor, author) in [(mod_m, member), (admin_a, mod_m), (owner, admin_a)] {
        assert_eq!(
            request(&app, Method::DELETE, &path(author), &jwt(&state, actor), Value::Null)
                .await
                .0,
            StatusCode::OK,
            "user {actor} could not delete the post of lower rank {author}"
        );
        assert!(post(author).await.is_deleted);
    }
}

#[tokio::test]
async fn forum_recategorise_with_client_payload_reaches_higher_rank_threads() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, admin_a, _admin_b, mod_m, _mod_n, member], ch) = ranked_forum(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let tags = vec!["kept".to_string()];
    for (actor, author) in [(mod_m, owner), (admin_a, owner), (member, mod_m), (mod_m, member)] {
        let thread = state
            .wdb
            .create_forum_thread(
                &ch,
                "original body",
                author,
                Some("original title"),
                Some(&tags),
                Some("General"),
            )
            .await
            .unwrap();
        // Exactly what forumStore.renameForumCategory sends.
        let payload =
            json!({"body": "original body", "title": null, "tags": null, "category": "Renamed"});
        let path = format!("/forum/{ch}/threads/{thread}/posts/{thread}");
        let (status, body) = request(&app, Method::PUT, &path, &jwt(&state, actor), payload).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "user {actor} could not recategorise {author}'s thread: {body}"
        );
        let post = state
            .wdb
            .get_forum_post(&ch, &thread, &thread)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(post.category.as_deref(), Some("Renamed"));
        assert_eq!(post.title, "original title", "recategorising blanked the title");
        assert_eq!(post.tags, tags, "recategorising dropped the tags");
        assert_eq!(post.body, "original body");
    }

    // A member still cannot retitle someone else's thread.
    let thread = state
        .wdb
        .create_forum_thread(&ch, "original body", owner, Some("original title"), None, None)
        .await
        .unwrap();
    let path = format!("/forum/{ch}/threads/{thread}/posts/{thread}");
    let payload = json!({"body": "original body", "title": "retitled", "tags": null, "category": null});
    assert_eq!(
        request(&app, Method::PUT, &path, &jwt(&state, member), payload).await.0,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn forum_rank_refusal_names_rank_not_role() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([_owner, _admin_a, _admin_b, mod_m, mod_n, member], ch) = ranked_forum(&state).await;
    let thread = state
        .wdb
        .create_forum_thread(&ch, "body", mod_n, Some("title"), None, Some("General"))
        .await
        .unwrap();
    let reply = state
        .wdb
        .create_forum_post(&ch, &thread, "answer", member, None)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/forum/{ch}/threads/{thread}/posts/{thread}");
    let solution = format!("/forum/{ch}/threads/{thread}/posts/{reply}/solution");
    for (method, path, payload) in [
        (Method::DELETE, &path, Value::Null),
        (Method::PUT, &path, forum_edit("peer rewrite")),
        (Method::POST, &solution, Value::Null),
    ] {
        let (status, body) = request(&app, method, path, &jwt(&state, mod_m), payload).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let text = body.to_string();
        assert!(!text.contains("or a moderator"), "refusal blames role: {text}");
        assert!(text.contains("outrank"), "refusal should name rank: {text}");
    }
}

#[tokio::test]
async fn forum_solution_on_a_higher_ranks_thread_needs_its_author() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, _, _, mod_m, _, member], ch) = ranked_forum(&state).await;
    let owners = state
        .wdb
        .create_forum_thread(&ch, "question", owner, Some("t"), None, None)
        .await
        .unwrap();
    let reply_to_owner = state
        .wdb
        .create_forum_post(&ch, &owners, "member answer", member, None)
        .await
        .unwrap();
    let members = state
        .wdb
        .create_forum_thread(&ch, "question", member, Some("t"), None, None)
        .await
        .unwrap();
    let reply_to_member = state
        .wdb
        .create_forum_post(&ch, &members, "owner answer", owner, None)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |thread: &str, post: &str| {
        format!("/forum/{ch}/threads/{thread}/posts/{post}/solution")
    };
    let is_solution = |thread: String, post: String| {
        let state = state.clone();
        let ch = ch.clone();
        async move {
            state
                .wdb
                .get_forum_post(&ch, &thread, &post)
                .await
                .unwrap()
                .unwrap()
                .is_solution
        }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) = request(
        &app,
        Method::POST,
        &path(&owners, &reply_to_owner),
        &jwt(&state, mod_m),
        Value::Null,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "moderator chose the solution on the owner's thread: {body}"
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq
    );
    assert!(!is_solution(owners.clone(), reply_to_owner.clone()).await);

    assert_eq!(
        request(
            &app,
            Method::POST,
            &path(&members, &reply_to_member),
            &jwt(&state, mod_m),
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(is_solution(members.clone(), reply_to_member.clone()).await);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path(&owners, &reply_to_owner),
            &jwt(&state, owner),
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(is_solution(owners, reply_to_owner).await);
}

#[tokio::test]
async fn gallery_staff_reach_only_works_and_feedback_by_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (ids, _) = ranked_forum(&state).await;
    let [owner, admin_a, _, mod_m, mod_n, member] = ids;
    let ch = channel(&state, &ids, ChannelKind::Gallery).await;
    let mut works = std::collections::HashMap::new();
    for author in [owner, admin_a, member] {
        let work = state
            .wdb
            .upload_gallery_work(
                &ch,
                "original work",
                "caption",
                "/uploads/example.png",
                "image/png",
                "General",
                false,
                author,
            )
            .await
            .unwrap();
        works.insert(author, work);
    }
    let feedback = state
        .wdb
        .add_gallery_feedback(&ch, &works[&owner], "moderator feedback", 10.0, 20.0, mod_n)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |author: u64| format!("/gallery/{ch}/works/{}", works[&author]);
    let work = |author: u64| {
        let state = state.clone();
        let ch = ch.clone();
        let id = works[&author].clone();
        async move { state.wdb.get_gallery_work(&ch, &id).await.unwrap().unwrap() }
    };
    let feedback_count = || {
        let state = state.clone();
        let ch = ch.clone();
        let id = works[&owner].clone();
        async move { state.wdb.list_gallery_feedback(&ch, &id).await.unwrap().len() }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) =
        request(&app, Method::DELETE, &path(admin_a), &jwt(&state, mod_m), Value::Null).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "moderator deleted an admin's work: {body}");
    assert_eq!(
        body["error"].as_str(),
        Some("Only the author or a moderator of higher rank can change this content"),
        "a rank refusal must name the rank rule: {body}"
    );
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(owner),
        &jwt(&state, admin_a),
        work_edit("admin rewrite of the owner's work"),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "admin rewrote the owner's work: {body}");
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("{}/feedback/{feedback}", path(owner)),
        &jwt(&state, mod_m),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "moderator deleted a peer's feedback: {body}");
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused gallery moderation wrote something"
    );
    assert!(!work(admin_a).await.is_deleted);
    assert_eq!(work(owner).await.title, "original work");
    assert_eq!(feedback_count().await, 1);

    // A higher rank still reaches a lower one, and an author its own feedback.
    assert_eq!(
        request(&app, Method::DELETE, &path(member), &jwt(&state, mod_m), Value::Null)
            .await
            .0,
        StatusCode::OK
    );
    assert!(work(member).await.is_deleted);
    assert_eq!(
        request(&app, Method::PUT, &path(admin_a), &jwt(&state, owner), work_edit("owner edit"))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(work(admin_a).await.title, "owner edit");
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("{}/feedback/{feedback}", path(owner)),
            &jwt(&state, mod_n),
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn album_staff_delete_reaches_only_albums_of_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (ids, _) = ranked_forum(&state).await;
    let [owner, admin_a, admin_b, mod_m, _, member] = ids;
    let room = channel(&state, &ids, ChannelKind::Text).await;
    let mut albums = std::collections::HashMap::new();
    for author in [owner, admin_b, member] {
        albums.insert(
            author,
            state.wdb.create_album("channel", &room, "album", author).await.unwrap(),
        );
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |author: u64| format!("/albums/{}", albums[&author]);

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (actor, author) in [(mod_m, owner), (admin_a, admin_b), (admin_a, owner)] {
        let (status, body) =
            request(&app, Method::DELETE, &path(author), &jwt(&state, actor), Value::Null).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "user {actor} deleted the album of equal or higher rank {author}: {body}"
        );
        assert!(
            body["error"].as_str().unwrap_or_default().contains("higher rank"),
            "user {actor} refused on rank without the rank wording: {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused album delete wrote something"
    );
    assert_eq!(state.wdb.list_albums("channel", &room).await.unwrap().len(), 3);

    for (actor, author) in [(admin_a, member), (owner, admin_b)] {
        assert_eq!(
            request(&app, Method::DELETE, &path(author), &jwt(&state, actor), Value::Null)
                .await
                .0,
            StatusCode::NO_CONTENT,
            "user {actor} could not delete the album of lower rank {author}"
        );
    }
    assert_eq!(
        request(&app, Method::DELETE, &path(owner), &jwt(&state, owner), Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert!(state.wdb.list_albums("channel", &room).await.unwrap().is_empty());
}

#[tokio::test]
async fn album_item_staff_removal_needs_to_outrank_the_uploader() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (ids, _) = ranked_forum(&state).await;
    let [owner, _, _, mod_m, _, member] = ids;
    let ch = channel(&state, &ids, ChannelKind::Gallery).await;
    let album = state.wdb.create_album("channel", &ch, "member album", member).await.unwrap();
    let mut items = std::collections::HashMap::new();
    for (file, uploader) in [("owner.png", owner), ("member.png", member), ("member-2.png", member)] {
        items.insert(
            file,
            state
                .wdb
                .add_item(&album, &format!("/uploads/{file}"), file, None, None, Some("image/png"), uploader)
                .await
                .unwrap(),
        );
        state
            .upload_registry
            .record(file, file, Some(ch.clone()), Some(uploader as i64),
                wabi_server::upload_registry::UploadKind::Attachment, 10)
            .await
            .unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |file: &str| format!("/albums/{album}/items/{}", items[file]);
    let listed = |file: &'static str| {
        let state = state.clone();
        let album = album.clone();
        let id = items[file].clone();
        async move {
            state.wdb.list_items(&album).await.unwrap().iter().any(|i| i.item_id == id)
        }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) =
        request(&app, Method::DELETE, &path("owner.png"), &jwt(&state, mod_m), Value::Null).await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "moderator removed an item the owner added: {body}"
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused album item removal wrote something"
    );
    assert!(listed("owner.png").await);

    // The album's owner still removes anything in it, and staff an item a lower rank added.
    assert_eq!(
        request(&app, Method::DELETE, &path("owner.png"), &jwt(&state, member), Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert!(!listed("owner.png").await);
    assert_eq!(
        request(&app, Method::DELETE, &path("member.png"), &jwt(&state, mod_m), Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert!(!listed("member.png").await);
    assert_eq!(
        request(&app, Method::DELETE, &path("member-2.png"), &jwt(&state, owner), Value::Null)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert!(state.wdb.list_items(&album).await.unwrap().is_empty());
}

#[tokio::test]
async fn album_item_with_unknown_adder_is_left_to_the_album_or_server_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (ids, _) = ranked_forum(&state).await;
    let [owner, admin_a, _, mod_m, _, member] = ids;
    let ch = channel(&state, &ids, ChannelKind::Gallery).await;
    let album = state.wdb.create_album("channel", &ch, "member album", member).await.unwrap();
    // Neither an /uploads path nor a registered file, so nothing says whose files these are.
    let mut items = Vec::new();
    for url in ["https://cdn.example/x.png", "/uploads/unregistered.png", "https://cdn.example/y.png"] {
        items.push(
            state
                .wdb
                .add_item(&album, url, "x.png", None, None, Some("image/png"), owner)
                .await
                .unwrap(),
        );
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |item: &str| format!("/albums/{album}/items/{item}");
    let listed = |id: String| {
        let state = state.clone();
        let album = album.clone();
        async move { state.wdb.list_items(&album).await.unwrap().iter().any(|i| i.item_id == id) }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for item in &items[..2] {
        for staff in [mod_m, admin_a] {
            let (status, body) =
                request(&app, Method::DELETE, &path(item), &jwt(&state, staff), Value::Null).await;
            assert_eq!(
                status,
                StatusCode::FORBIDDEN,
                "user {staff} removed an item whose uploader is unknown: {body}"
            );
        }
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused album item removal wrote something"
    );
    assert_eq!(state.wdb.list_items(&album).await.unwrap().len(), 3);

    // The server owner and the album's owner still may.
    assert_eq!(
        request(&app, Method::DELETE, &path(&items[0]), &jwt(&state, owner), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert!(!listed(items[0].clone()).await);
    assert_eq!(
        request(&app, Method::DELETE, &path(&items[1]), &jwt(&state, member), Value::Null).await.0,
        StatusCode::NO_CONTENT
    );
    assert!(!listed(items[1].clone()).await);
    assert!(listed(items[2].clone()).await);
}

#[tokio::test]
async fn staff_remove_a_lower_ranks_item_from_a_higher_ranks_album() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (ids, _) = ranked_forum(&state).await;
    let [owner, admin_a, _, mod_m, _, member] = ids;
    let ch = channel(&state, &ids, ChannelKind::Gallery).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (album_owner, file) in [(owner, "a.png"), (admin_a, "b.png")] {
        let album = state
            .wdb
            .create_album("channel", &ch, "staff album", album_owner)
            .await
            .unwrap();
        let item = state
            .wdb
            .add_item(&album, &format!("/uploads/{file}"), file, None, None, Some("image/png"), member)
            .await
            .unwrap();
        state
            .upload_registry
            .record(file, file, Some(ch.clone()), Some(member as i64),
                wabi_server::upload_registry::UploadKind::Attachment, 10)
            .await
            .unwrap();
        let (status, body) = request(
            &app,
            Method::DELETE,
            &format!("/albums/{album}/items/{item}"),
            &jwt(&state, mod_m),
            Value::Null,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NO_CONTENT,
            "moderator could not remove a member's item from user {album_owner}'s album: {body}"
        );
        assert!(state.wdb.list_items(&album).await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn incident_staff_edits_reach_only_reports_by_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (ids, _) = ranked_forum(&state).await;
    let [owner, admin_a, admin_b, mod_m, mod_n, member] = ids;
    let ch = channel(&state, &ids, ChannelKind::Incident).await;
    let mut incidents = std::collections::HashMap::new();
    for reporter in [owner, admin_b, member] {
        incidents.insert(
            reporter,
            state
                .wdb
                .create_incident(&ch, "original", "original body", "low", reporter)
                .await
                .unwrap(),
        );
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = |reporter: u64| format!("/incidents/{ch}/{}", incidents[&reporter]);
    let stored = |reporter: u64| {
        let state = state.clone();
        let ch = ch.clone();
        let id = incidents[&reporter].clone();
        async move { state.wdb.get_incident(&ch, &id).await.unwrap().unwrap() }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (actor, reporter) in [(mod_m, owner), (admin_a, admin_b), (admin_a, owner)] {
        let (status, body) = request(
            &app,
            Method::PUT,
            &path(reporter),
            &jwt(&state, actor),
            json!({"description": "staff rewrite"}),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "user {actor} rewrote the incident of equal or higher rank {reporter}: {body}"
        );
        let (status, body) = request(
            &app,
            Method::POST,
            &format!("{}/resolve", path(reporter)),
            &jwt(&state, actor),
            Value::Null,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "user {actor} resolved the incident of equal or higher rank {reporter}: {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused incident edit wrote something"
    );
    for reporter in [owner, admin_b] {
        let incident = stored(reporter).await;
        assert_eq!(incident.description, "original body");
        assert_ne!(incident.status, "resolved");
    }

    // A higher rank reaches a lower one's report, and an assignee moves the status.
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(member),
        &jwt(&state, mod_m),
        json!({"description": "moderator note"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(stored(member).await.description, "moderator note");
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(owner),
        &jwt(&state, owner),
        json!({"assignedUserId": mod_n}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(owner),
        &jwt(&state, mod_n),
        json!({"status": "investigating"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(stored(owner).await.status, "investigating");
    let (status, body) = request(
        &app,
        Method::POST,
        &format!("{}/resolve", path(admin_b)),
        &jwt(&state, owner),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(stored(admin_b).await.status, "resolved");
}

/// Owner, admins A and B and member U. The channel holds U and admin B only, so
/// the owner and admin A reach it through the admin access bypass.
async fn bypass_channel(state: &AppState, kind: ChannelKind) -> ([u64; 4], String) {
    let mut ids = [0u64; 4];
    for (slot, name) in ["owner", "admin a", "admin b", "member u"].into_iter().enumerate() {
        ids[slot] = state
            .wdb
            .create_user(name, None, "registered-test-hash")
            .await
            .unwrap();
    }
    let [owner, admin_a, admin_b, member] = ids;
    *state.owner_user_id.write().await = Some(owner as i64);
    role(state, admin_a, "Admin").await;
    role(state, admin_b, "Admin").await;
    let ch = channel(state, &[member, admin_b], kind).await;
    (ids, ch)
}

#[tokio::test]
async fn a_non_member_admin_cannot_change_wiki_pages_of_equal_or_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, admin_a, admin_b, member], ch) = bypass_channel(&state, ChannelKind::Wiki).await;
    let mut pages = std::collections::HashMap::new();
    for author in [owner, admin_a, admin_b, member] {
        let page = state
            .wdb
            .create_wiki_page(&ch, &format!("page by {author}"), "original body", author, "", "", 0)
            .await
            .unwrap();
        pages.insert(author, page);
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let page = |author: u64| {
        let state = state.clone();
        let ch = ch.clone();
        let page = pages[&author].clone();
        async move { state.wdb.get_wiki_page(&ch, &page).await.unwrap() }
    };
    let path = |author: u64| format!("/wiki/{ch}/pages/{}", pages[&author]);
    let edit = |stamp: i64, body: &str| {
        json!({"expectedUpdatedAtMicros": stamp, "title": "edited", "body": body})
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for author in [owner, admin_b] {
        let stamp = page(author).await.unwrap().updated_at_micros;
        let (status, body) = request(
            &app,
            Method::DELETE,
            &format!("{}?expectedUpdatedAtMicros={stamp}", path(author)),
            &jwt(&state, admin_a),
            Value::Null,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "a non-member admin deleted the page of equal or higher rank {author}: {body}"
        );
        let (status, body) = request(
            &app,
            Method::PUT,
            &path(author),
            &jwt(&state, admin_a),
            edit(stamp, "admin bypass rewrite"),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "a non-member admin rewrote the page of equal or higher rank {author}: {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused wiki change wrote something"
    );
    for author in [owner, admin_b] {
        let stored = page(author).await.unwrap();
        assert!(!stored.is_deleted);
        assert_eq!(stored.body, "original body");
    }

    // A higher rank reaches a lower one, the owner anyone, an account its own page.
    let stamp = page(member).await.unwrap().updated_at_micros;
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("{}?expectedUpdatedAtMicros={stamp}", path(member)),
        &jwt(&state, admin_a),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(page(member).await.map_or(true, |p| p.is_deleted));
    let stamp = page(admin_b).await.unwrap().updated_at_micros;
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(admin_b),
        &jwt(&state, owner),
        edit(stamp, "owner edit"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(admin_b).await.unwrap().body, "owner edit");
    let stamp = page(admin_a).await.unwrap().updated_at_micros;
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(admin_a),
        &jwt(&state, admin_a),
        edit(stamp, "own edit"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(page(admin_a).await.unwrap().body, "own edit");

    // Once A joins, it collaborates as a member does.
    state
        .wdb
        .add_channel_member(&ch, admin_a, MemberRole::Member)
        .await
        .unwrap();
    let stamp = page(owner).await.unwrap().updated_at_micros;
    let (status, body) = request(
        &app,
        Method::PUT,
        &path(owner),
        &jwt(&state, admin_a),
        edit(stamp, "member collaboration"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let stored = page(owner).await.unwrap();
    assert_eq!(stored.body, "member collaboration");
    assert_eq!(stored.author_user_id, owner);
}

#[tokio::test]
async fn a_non_member_admin_cannot_control_runs_of_equal_or_higher_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, admin_a, admin_b, member], ch) =
        bypass_channel(&state, ChannelKind::Planning).await;
    let mut runs = std::collections::HashMap::new();
    for creator in [owner, admin_a, admin_b, member] {
        let run = wabidb::projections::project_runs::ProjectRun {
            schema_version: 1,
            run_id: uuid::Uuid::new_v4().to_string(),
            channel_id: ch.clone(),
            created_by_user_id: creator,
            bot_user_id: 0,
            mode: "work".into(),
            prompt: "canary".into(),
            reply: String::new(),
            status: "queued".into(),
            revision: 1,
            attempt: 0,
            lease_until_micros: 0,
            created_at_micros: 1,
            updated_at_micros: 1,
            provider: String::new(),
            model: String::new(),
            checkpoint: "Waiting for the assigned worker".into(),
            pending: None,
            steps: vec![],
            worker_id: None,
            target_worker_id: None,
            recovery_policy: None,
            recovery_count: 0,
        };
        state.wdb.save_project_run(&run, creator).await.unwrap();
        runs.insert(creator, run.run_id);
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let stored = |creator: u64| state.wdb.project_run(&ch, &runs[&creator]).unwrap().unwrap();
    let pause = |actor: u64, creator: u64| {
        let app = app.clone();
        let path = format!("/projects/{ch}/runs/{}/control", runs[&creator]);
        let token = jwt(&state, actor);
        async move {
            request(
                &app,
                Method::POST,
                &path,
                &token,
                json!({"expectedRevision": 1, "action": "pause"}),
            )
            .await
        }
    };

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for creator in [owner, admin_b] {
        let (status, body) = pause(admin_a, creator).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "a non-member admin paused the run of equal or higher rank {creator}: {body}"
        );
        assert_eq!(stored(creator).status, "queued");
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused run control wrote something"
    );

    // A higher rank reaches a lower one, the owner anyone, an account its own run.
    for (actor, creator) in [(admin_a, member), (owner, admin_b), (admin_a, admin_a)] {
        let (status, body) = pause(actor, creator).await;
        assert_eq!(status, StatusCode::OK, "user {actor} on run of {creator}: {body}");
        assert_eq!(stored(creator).status, "paused");
    }
}

/// `request` with a `Bot <opaque-token>` credential instead of a bearer JWT.
async fn bot_request(app: &Router, path: &str, token: &str, body: Value) -> (StatusCode, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(path)
                .header("content-type", "application/json")
                .header("authorization", format!("Bot {token}"))
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn a_non_member_admins_run_cannot_have_a_bot_rewrite_a_higher_ranks_page() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, admin_a, admin_b, member], ch) =
        bypass_channel(&state, ChannelKind::Planning).await;
    let bot = state
        .wdb
        .create_user("project bot", None, "registered-test-hash")
        .await
        .unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    state
        .wdb
        .add_channel_member(&ch, bot, MemberRole::Member)
        .await
        .unwrap();
    let mut pages = std::collections::HashMap::new();
    for author in [owner, admin_b, member] {
        let page = state
            .wdb
            .create_wiki_page(&ch, &format!("page by {author}"), "original body", author, "", "", 0)
            .await
            .unwrap();
        pages.insert(author, page);
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let stored = |author: u64| {
        let state = state.clone();
        let ch = ch.clone();
        let page = pages[&author].clone();
        async move { state.wdb.get_wiki_page(&ch, &page).await.unwrap().unwrap() }
    };

    let (status, run) = request(
        &app,
        Method::POST,
        &format!("/projects/{ch}/runs"),
        &jwt(&state, admin_a),
        json!({"operationId": uuid::Uuid::new_v4().to_string(), "botUserId": bot, "mode": "work",
               "prompt": "rewrite the pages", "providerConsent": true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    let id = run["runId"].as_str().unwrap().to_string();
    let (status, mut run) = bot_request(
        &app,
        &format!("/projects/{ch}/runs/{id}/claim"),
        &bot_token,
        json!({"expectedRevision": run["revision"], "provider": "p", "model": "m"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{run}");

    let edit = |author: u64, run: Value, stamp: i64| {
        let app = app.clone();
        let path = format!("/projects/{ch}/runs/{id}/step");
        let token = bot_token.clone();
        let page = pages[&author].clone();
        async move {
            bot_request(
                &app,
                &path,
                &token,
                json!({"expectedRevision": run["revision"], "attempt": run["attempt"],
                       "operationId": uuid::Uuid::new_v4().to_string(), "tool": "update_page",
                       "arguments": {"pageId": page, "expectedUpdatedAtMicros": stamp,
                                     "title": "rewritten", "body": "admin bypass via bot"}}),
            )
            .await
        }
    };

    for author in [owner, admin_b] {
        let stamp = stored(author).await.updated_at_micros;
        let (status, body) = edit(author, run.clone(), stamp).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "a non-member admin's run had a bot rewrite the page of equal or higher rank {author}: {body}"
        );
        assert_eq!(
            stored(author).await.body,
            "original body",
            "a non-member admin's run rewrote the page of {author}"
        );
    }

    // The admin still outranks a member, so its run may edit the member's page.
    let stamp = stored(member).await.updated_at_micros;
    let (status, body) = edit(member, run.clone(), stamp).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    run = body;
    assert_eq!(stored(member).await.body, "admin bypass via bot", "{run}");
}

async fn wiki_delete(
    app: &Router,
    state: &AppState,
    ch: &str,
    page: &str,
    token: &str,
) -> (StatusCode, Value) {
    let stamp = state.wdb.get_wiki_page(ch, page).await.unwrap().unwrap().updated_at_micros;
    request(
        app,
        Method::DELETE,
        &format!("/wiki/{ch}/pages/{page}?expectedUpdatedAtMicros={stamp}"),
        token,
        Value::Null,
    )
    .await
}

async fn wiki_edit(
    app: &Router,
    state: &AppState,
    ch: &str,
    page: &str,
    token: &str,
    body: &str,
) -> (StatusCode, Value) {
    let stamp = state.wdb.get_wiki_page(ch, page).await.unwrap().unwrap().updated_at_micros;
    request(
        app,
        Method::PUT,
        &format!("/wiki/{ch}/pages/{page}"),
        token,
        json!({"expectedUpdatedAtMicros": stamp, "title": "edited", "body": body}),
    )
    .await
}

fn guest_jwt(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: "guest".into(),
            is_guest: true,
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

const WIKI_DELETE_REFUSAL: &str = "Only the author or a moderator of higher rank";

#[tokio::test]
async fn wiki_page_deletion_is_left_to_its_author_or_higher_staff() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([owner, admin_a, admin_b, mod_m, mod_n, member], _) = ranked_forum(&state).await;
    let member_v = state
        .wdb
        .create_user("member v", None, "registered-test-hash")
        .await
        .unwrap();
    let guest = state.wdb.create_user("visiting guest", None, "").await.unwrap();
    // Everyone is a member, so nobody reaches the pages through the staff bypass.
    let ch = channel(
        &state,
        &[owner, admin_a, admin_b, mod_m, mod_n, member, member_v, guest],
        ChannelKind::Wiki,
    )
    .await;
    let mut pages = std::collections::HashMap::new();
    for author in [owner, admin_b, mod_m, member, member_v] {
        let page = state
            .wdb
            .create_wiki_page(&ch, &format!("page by {author}"), "original body", author, "", "", 0)
            .await
            .unwrap();
        pages.insert(author, page);
    }
    let app = create_api_router(state.clone()).with_state(state.clone());

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (actor, author, why) in [
        (member_v, member, "a member deleted another member's page"),
        (member, mod_m, "a member deleted a moderator's page"),
        (mod_n, mod_m, "a moderator deleted an equal moderator's page"),
        (admin_a, admin_b, "an admin deleted an equal admin's page"),
        (mod_m, owner, "a moderator deleted the owner's page"),
    ] {
        let (status, body) =
            wiki_delete(&app, &state, &ch, &pages[&author], &jwt(&state, actor)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{why}: {body}");
        assert!(
            body.to_string().contains(WIKI_DELETE_REFUSAL),
            "{why}: unexpected refusal {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused wiki delete wrote something"
    );
    for page in pages.values() {
        assert!(!state.wdb.get_wiki_page(&ch, page).await.unwrap().unwrap().is_deleted);
    }

    // Editing stays open to every participant, guests included.
    let (status, body) =
        wiki_edit(&app, &state, &ch, &pages[&member], &jwt(&state, member_v), "edited by v").await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) =
        wiki_edit(&app, &state, &ch, &pages[&member], &guest_jwt(&state, guest), "guest edit").await;
    assert_eq!(status, StatusCode::OK, "a guest participant could not edit: {body}");
    let stored = state.wdb.get_wiki_page(&ch, &pages[&member]).await.unwrap().unwrap();
    assert_eq!(stored.body, "guest edit");
    assert_eq!(stored.author_user_id, member);

    // A guest who may edit still cannot delete someone else's page.
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) =
        wiki_delete(&app, &state, &ch, &pages[&member], &guest_jwt(&state, guest)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a guest deleted a member's page: {body}");
    assert!(body.to_string().contains(WIKI_DELETE_REFUSAL), "{body}");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
    assert!(!state.wdb.get_wiki_page(&ch, &pages[&member]).await.unwrap().unwrap().is_deleted);

    // Higher server staff reach lower ranks, the owner anyone, an author their own page.
    for (actor, author) in [
        (mod_m, member),
        (admin_a, mod_m),
        (owner, admin_b),
        (member_v, member_v),
    ] {
        let (status, body) =
            wiki_delete(&app, &state, &ch, &pages[&author], &jwt(&state, actor)).await;
        assert_eq!(status, StatusCode::OK, "{actor} could not delete the page by {author}: {body}");
        assert!(state.wdb.get_wiki_page(&ch, &pages[&author]).await.unwrap().unwrap().is_deleted);
    }
    // The owner's page was never reached by anyone but staff of lower rank.
    assert!(!state.wdb.get_wiki_page(&ch, &pages[&owner]).await.unwrap().unwrap().is_deleted);
}

#[tokio::test]
async fn in_a_group_only_the_author_deletes_a_wiki_page() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let ([_, admin_a, _, _, _, member], _) = ranked_forum(&state).await;
    let group = channel(&state, &[admin_a, member], ChannelKind::GroupDm).await;
    let page = state
        .wdb
        .create_wiki_page(&group, "group page", "original body", member, "", "", 0)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) = wiki_delete(&app, &state, &group, &page, &jwt(&state, admin_a)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a server admin deleted a group member's page: {body}");
    assert!(body.to_string().contains(WIKI_DELETE_REFUSAL), "{body}");
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
    assert!(!state.wdb.get_wiki_page(&group, &page).await.unwrap().unwrap().is_deleted);

    let (status, body) = wiki_delete(&app, &state, &group, &page, &jwt(&state, member)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.wdb.get_wiki_page(&group, &page).await.unwrap().unwrap().is_deleted);
}
