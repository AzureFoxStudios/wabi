//! Exercise authorization through the production REST router and real WabiDB.
use std::{collections::HashSet, path::Path, sync::Arc};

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
    domain::{ChannelKind, MemberRole, UserUpdate},
    engine::wabi_store::WabiStore,
};

fn server_config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "channel-access-test-only".into(),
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

/// These fixtures put guest accounts on the server. With no saved join
/// setting guest access is closed (owner's answer 1), and a server whose guest
/// access is closed signs its guests out (answer 2), so the fixture saves
/// guest access open, as a server that has guests would.
fn admit_guests(path: &Path) {
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(
        path.join("admin_policies.json"),
        r#"{"auth_policy":{"mode":"open","allowGuest":true}}"#,
    )
    .unwrap();
}

async fn server(path: &Path) -> Arc<AppState> {
    admit_guests(path);
    Arc::new(AppState::new(server_config(path)).await.unwrap())
}
async fn reopen_server(config: ServerConfig) -> Arc<AppState> {
    // Store owners can finish before their disk workers release the advisory
    // lock. Retry only that bounded drain; never unlink its inode or suppress
    // another startup error before checking durable membership and history.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match AppState::new(config.clone()).await {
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
            Err(error) => {
                panic!("could not reopen channel fixture after writer teardown: {error:#}")
            }
        }
    }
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

fn guest_jwt(state: &AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("Guest_{uid}"),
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

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    token: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if !token.is_empty() {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

async fn users(state: &AppState) -> (u64, u64, u64) {
    let mut ids = Vec::new();
    for name in ["member", "outsider", "owner"] {
        ids.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    state.wdb.claim_owner(ids[2]).await.unwrap();
    *state.owner_user_id.write().await = Some(ids[2] as i64);
    (ids[0], ids[1], ids[2])
}

async fn channel(state: &AppState, member: u64, kind: ChannelKind) -> String {
    let id = state
        .wdb
        .create_channel("private canary", kind, member, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&id, member, MemberRole::Member)
        .await
        .unwrap();
    id
}

#[tokio::test]
async fn unsupported_group_avatar_upload_cannot_rewrite_group_or_store_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, _) = users(&state).await;
    state
        .wdb
        .create_group(
            "group-avatar-safe",
            "keep group metadata",
            member,
            &[member, outsider],
        )
        .await
        .unwrap();
    let before = state
        .wdb
        .get_channel("group-avatar-safe")
        .await
        .unwrap()
        .unwrap();
    let before_seq = state.wdb.engine().projection_state().applied_commit_seq();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let multipart = "--wabi-test\r\nContent-Disposition: form-data; name=\"channelId\"\r\n\r\ngroup-avatar-safe\r\n--wabi-test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"avatar.png\"\r\nContent-Type: image/png\r\n\r\nnot-a-real-image\r\n--wabi-test--\r\n";
    let response = app
        .oneshot(
            Request::post("/upload/group-avatar")
                .header("authorization", format!("Bearer {}", jwt(&state, member)))
                .header("content-type", "multipart/form-data; boundary=wabi-test")
                .body(Body::from(multipart))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_IMPLEMENTED);
    assert_eq!(
        state
            .wdb
            .get_channel("group-avatar-safe")
            .await
            .unwrap()
            .unwrap(),
        before
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        before_seq
    );
    let uploads = std::path::Path::new(&state.config.uploads_dir);
    if uploads.exists() {
        assert_eq!(std::fs::read_dir(uploads).unwrap().count(), 0);
    }
}

#[tokio::test]
async fn workspace_reads_require_authentication_and_channel_access() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let id = channel(&state, member, ChannelKind::Wiki).await;
    state
        .wdb
        .create_wiki_page(&id, "private canary", "secret body", member, "", "", 0)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (token, expected) in [
        ("".into(), StatusCode::UNAUTHORIZED),
        (jwt(&state, outsider), StatusCode::FORBIDDEN),
        (jwt(&state, member), StatusCode::OK),
        (jwt(&state, owner), StatusCode::OK),
    ] {
        for path in [
            format!("/messages/{id}"),
            format!("/channels/{id}/reactions"),
            format!("/wiki/{id}/pages"),
            format!("/forum/{id}/threads"),
            format!("/gallery/{id}/works"),
            format!("/incidents/{id}"),
        ] {
            let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
            assert_eq!(status, expected, "{path}: {body}");
        }
    }
}

#[tokio::test]
async fn denied_writes_do_not_reach_projections_or_live_cache() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, _) = users(&state).await;
    let id = channel(&state, member, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, outsider);
    for (path, payload) in [
        (
            "/messages".into(),
            json!({"channel_id":id, "content":"unauthorized"}),
        ),
        (
            format!("/wiki/{id}/pages"),
            json!({"title":"unauthorized", "body":"secret"}),
        ),
        (
            format!("/forum/{id}/threads"),
            json!({"body":"unauthorized"}),
        ),
        (
            format!("/gallery/{id}/works"),
            json!({"title":"unauthorized", "caption":"", "attachmentUrl":"/uploads/canary", "mimeType":"image/png", "category":"", "isWip":false}),
        ),
        (
            format!("/incidents/{id}"),
            json!({"title":"unauthorized", "description":"", "severity":"low"}),
        ),
    ] {
        let (status, body) = request(&app, Method::POST, &path, &token, payload).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {body}");
    }
    assert!(state
        .wdb
        .list_messages_typed(&id, 100)
        .await
        .unwrap()
        .is_empty());
    assert!(state.wdb.list_wiki_pages(&id).await.unwrap().is_empty());
    assert!(state.wdb.list_forum_threads(&id).await.unwrap().is_empty());
    assert!(state.wdb.list_gallery_works(&id).await.unwrap().is_empty());
    assert!(state.wdb.list_incidents(&id).await.unwrap().is_empty());
    state
        .channel_auto_delete_label
        .write()
        .await
        .insert(id.clone(), "live".into());
    assert_eq!(
        request(
            &app,
            Method::POST,
            "/messages",
            &token,
            json!({"channel_id":id,"content":"live leak"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert!(!state.session_messages.read().await.contains_key(&id));
}

#[tokio::test]
async fn shared_dm_notes_persist_for_members_and_reject_outsiders_or_peer_edits() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, outsider, recipient) = users(&state).await;
    let dm = channel(&state, author, ChannelKind::Dm).await;
    state
        .wdb
        .add_channel_member(&dm, recipient, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/conversation-notes/{dm}");
    let author_token = jwt(&state, author);
    let recipient_token = jwt(&state, recipient);
    let outsider_token = jwt(&state, outsider);
    let readable = json!({"title":"Meeting details","text":"Please bring the draft"}).to_string();

    assert_eq!(
        request(&app, Method::GET, &path, &outsider_token, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &outsider_token,
            json!({"content":readable})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, note) = request(
        &app,
        Method::POST,
        &path,
        &author_token,
        json!({"content":readable}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{note}");
    let id = note["id"].as_str().unwrap();
    assert_eq!(note["authorUserId"], author);
    assert_eq!(note["revision"], 1);
    let note_path = format!("{path}/{id}");
    let (status, received) = request(&app, Method::GET, &path, &recipient_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{received}");
    assert_eq!(
        received["notes"][0]["content"], readable,
        "recipient reads the saved note from disk"
    );
    let weak_store = Arc::downgrade(&state.wdb);
    drop(app);
    drop(state);
    for _ in 0..500 {
        if weak_store.strong_count() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(
        weak_store.strong_count(),
        0,
        "first Authority released its store before restart"
    );
    let state = reopen_server(server_config(dir.path())).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request(&app, Method::GET, &path, &recipient_token, json!(null))
            .await
            .1["notes"][0]["content"],
        readable,
        "recipient still sees the shared note after Authority restart"
    );
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &note_path,
            &recipient_token,
            json!({"content":readable,"revision":1})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );

    let revision_two =
        json!({"title":"Meeting details","text":"Bring the final draft"}).to_string();
    let (status, changed) = request(
        &app,
        Method::PUT,
        &note_path,
        &author_token,
        json!({"content":revision_two,"revision":1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["revision"], 2);
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &note_path,
            &author_token,
            json!({"content":readable,"revision":1})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(&app, Method::GET, &path, &recipient_token, json!(null))
            .await
            .1["notes"][0]["content"],
        revision_two
    );

    state
        .wdb
        .remove_channel_member(&dm, recipient)
        .await
        .unwrap();
    assert_eq!(
        request(&app, Method::GET, &path, &recipient_token, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN,
        "membership removal revokes saved note reads immediately"
    );
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &note_path,
            &outsider_token,
            json!({"revision":2})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &note_path,
            &author_token,
            json!({"revision":2})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(&app, Method::GET, &path, &author_token, json!(null))
            .await
            .1["notes"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn new_dm_shared_notes_reject_plaintext_while_encryption_is_pending() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, _, peer) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut creator = SocketClient::connect(&app, &jwt(&state, author)).await;
    creator
        .emit("create-dm", json!({"targetUserId": format!("user-{peer}")}))
        .await;
    let dm = creator.event("dm-created").await["channelId"]
        .as_str()
        .unwrap()
        .to_string();
    let path = format!("/conversation-notes/{dm}");
    let readable = json!({"title":"Do not leak","text":"pending room secret"}).to_string();
    let (status, body) = request(
        &app,
        Method::POST,
        &path,
        &jwt(&state, author),
        json!({"content":readable}),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        request(&app, Method::GET, &path, &jwt(&state, peer), json!(null))
            .await
            .1["notes"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert!(
        !dir.path().join("conversation_notes.json").exists(),
        "rejected note was never persisted"
    );
}

#[tokio::test]
async fn deleting_a_group_removes_its_shared_notes_sidecar_rows() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (author, _, recipient) = users(&state).await;
    let group = "group-shared-notes-cleanup";
    let first_revision = state
        .wdb
        .create_group(group, "notes cleanup", author, &[author, recipient])
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let path = format!("/conversation-notes/{group}");
    let readable = json!({"title":"Group plan","text":"Visible to both members"}).to_string();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &jwt(&state, author),
            json!({"content":readable})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            Method::GET,
            &path,
            &jwt(&state, recipient),
            json!(null)
        )
        .await
        .1["notes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let mut first = SocketClient::connect(&app, &jwt(&state, author)).await;
    let mut second = SocketClient::connect(&app, &jwt(&state, recipient)).await;
    let leave = |uid, revision: u64| {
        json!({"channelId":group,"requestId":uuid::Uuid::new_v4().to_string(),
        "expectedRevision":revision.to_string(),"userId":format!("user-{uid}"),"targetUserId":format!("user-{uid}")})
    };
    first
        .emit("leave-group", leave(author, first_revision))
        .await;
    let first_result = first.event("group-operation-result").await;
    assert_eq!(first_result["ok"], true, "{first_result}");
    assert_eq!(
        request(
            &app,
            Method::GET,
            &path,
            &jwt(&state, recipient),
            json!(null)
        )
        .await
        .1["notes"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "remaining member keeps the note"
    );
    let next_revision = first_result["membershipRevision"]
        .as_str()
        .unwrap()
        .parse::<u64>()
        .unwrap();
    second
        .emit("leave-group", leave(recipient, next_revision))
        .await;
    let second_result = second.event("group-operation-result").await;
    assert_eq!(second_result["ok"], true, "{second_result}");
    assert!(state.wdb.get_channel(group).await.unwrap().is_none());
    let sidecar: Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("conversation_notes.json")).unwrap())
            .unwrap();
    assert!(
        sidecar["notes"].as_array().unwrap().is_empty(),
        "deleted group notes remain in the sidecar: {sidecar}"
    );
}

#[tokio::test]
async fn private_conversations_cannot_be_discovered_or_self_joined_even_by_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let public = channel(&state, member, ChannelKind::Text).await;
    // Deliberately not dm-/group- IDs: the persisted kind, not spelling, decides privacy.
    let dm = channel(&state, member, ChannelKind::Dm).await;
    let group = channel(&state, member, ChannelKind::GroupDm).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for uid in [outsider, owner] {
        let token = jwt(&state, uid);
        for id in [&dm, &group] {
            for (method, path) in [
                (Method::POST, format!("/channels/{id}/join")),
                (Method::GET, format!("/messages/{id}")),
                (Method::GET, format!("/channels/{id}")),
            ] {
                let (status, body) = request(&app, method, &path, &token, json!(null)).await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {body}");
            }
            assert!(!state
                .wdb
                .list_channel_members(id)
                .await
                .unwrap()
                .iter()
                .any(|m| m.user_id == uid));
        }
        let (status, body) = request(&app, Method::GET, "/channels", &token, json!(null)).await;
        assert_eq!(status, StatusCode::OK);
        let ids: Vec<_> = body["channels"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(&public.as_str()));
        assert!(
            !ids.contains(&dm.as_str()) && !ids.contains(&group.as_str()),
            "{body}"
        );
    }
    assert_eq!(
        request(&app, Method::GET, "/channels", "", json!(null))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/channels/{dm}/join"),
            &jwt(&state, member),
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );
    let token = jwt(&state, outsider);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/channels/{public}/join"),
            &token,
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            "/messages",
            &token,
            json!({"channel_id":public,"content":"joined"})
        )
        .await
        .0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn album_ids_resolve_to_their_persisted_channel_before_access() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let dm = channel(&state, member, ChannelKind::Dm).await;
    let album = state
        .wdb
        .create_album("dm", &dm, "private album", member)
        .await
        .unwrap();
    let item = state
        .wdb
        .add_item(
            &album,
            "/uploads/private-canary",
            "private file",
            None,
            None,
            None,
            member,
        )
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (token, expected) in [
        (String::new(), StatusCode::UNAUTHORIZED),
        (jwt(&state, outsider), StatusCode::FORBIDDEN),
        (jwt(&state, owner), StatusCode::FORBIDDEN),
    ] {
        for (method, path, payload) in [
            (
                Method::GET,
                format!("/albums?scopeType=dm&scopeId={dm}"),
                json!(null),
            ),
            (Method::GET, format!("/albums/{album}"), json!(null)),
            (Method::GET, format!("/albums/{album}/items"), json!(null)),
            (
                Method::POST,
                "/albums".into(),
                json!({"scopeType":"channel", "scopeId":dm, "name":"spoofed scope"}),
            ),
            (
                Method::POST,
                format!("/albums/{album}/items"),
                json!({"attachmentUrl":"/uploads/x","attachmentName":"x"}),
            ),
            (
                Method::PUT,
                format!("/albums/{album}/items/reorder"),
                json!({"itemIds":[item]}),
            ),
            (
                Method::PUT,
                format!("/albums/{album}/featured"),
                json!({"featured":true}),
            ),
            (
                Method::DELETE,
                format!("/albums/{album}/items/{item}"),
                json!(null),
            ),
            (
                Method::PUT,
                format!("/albums/{album}/items/{item}/spoiler"),
                json!({"spoiler": true}),
            ),
            (
                Method::PUT,
                format!("/albums/{album}/items/{item}/words"),
                json!({"attachmentName": "changed", "caption": "changed"}),
            ),
            (Method::DELETE, format!("/albums/{album}"), json!(null)),
        ] {
            // Asked by its number, an album of a private chat answers an outsider like
            // one that is not there, so nobody counts them.
            let expected = if expected == StatusCode::FORBIDDEN && path.starts_with(&format!("/albums/{album}")) { StatusCode::NOT_FOUND } else { expected };
            let (status, body) = request(&app, method, &path, &token, payload).await;
            assert_eq!(status, expected, "{path}: {body}");
        }
    }
    assert_eq!(state.wdb.list_items(&album).await.unwrap().len(), 1);
    let token = jwt(&state, member);
    let (status, body) = request(
        &app,
        Method::GET,
        &format!("/albums/{album}/items"),
        &token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["album"]["id"], album,
        "list-items must return the album its client expects"
    );
    state.wdb.remove_channel_member(&dm, member).await.unwrap();
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/albums/{album}/items"),
            &token,
            json!(null)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn socket_policy_denies_removed_or_fabricated_membership_and_group_admin_override() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let sio = wabi_server::socketio::SioState {
        app: state.clone(),
        connected_users: Default::default(),
        voice_channels: Default::default(),
        group_call_sessions: Default::default(),
        breakout_rooms: Default::default(),
        roster_cache: Default::default(),
        event_budgets: Default::default(),
    };
    let group = channel(&state, member, ChannelKind::GroupDm).await;
    for uid in [outsider, owner] {
        assert!(!wabi_server::socketio::can_access_channel(&sio, uid as i64, &group).await);
    }
    assert!(wabi_server::socketio::can_access_channel(&sio, member as i64, &group).await);
    let dm = format!("dm-user-{member}-user-{outsider}");
    assert!(
        !wabi_server::socketio::can_access_dm(&sio, member as i64, &dm).await,
        "an ID cannot create authority"
    );
    state
        .wdb
        .create_dm_channel(
            &dm,
            "canary",
            Some(&[format!("user-{member}"), format!("user-{outsider}")]),
            member as i64,
        )
        .await
        .unwrap();
    assert!(wabi_server::socketio::can_access_dm(&sio, member as i64, &dm).await);
    state.wdb.remove_channel_member(&dm, member).await.unwrap();
    state.wdb.remove_channel_member(&dm, outsider).await.unwrap();
    assert!(
        !wabi_server::socketio::can_access_dm(&sio, member as i64, &dm).await,
        "empty membership must not restore the ID fallback"
    );
    state.wdb.delete_channel(&group, member).await.unwrap();
    assert!(!wabi_server::socketio::can_access_channel(&sio, owner as i64, &group).await);
}

#[tokio::test]
async fn authorized_album_lifecycle_is_truthful_and_cannot_change_a_different_parent() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, peer, _) = users(&state).await;
    let channel = channel(&state, member, ChannelKind::Text).await;
    state
        .wdb
        .add_channel_member(&channel, peer, MemberRole::Member)
        .await
        .unwrap();
    let album = state
        .wdb
        .create_album("channel", &channel, "owned", member)
        .await
        .unwrap();
    let other = state
        .wdb
        .create_album("channel", &channel, "other", member)
        .await
        .unwrap();
    let other_item = state
        .wdb
        .add_item(&other, "/uploads/other", "other", None, None, None, member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/albums/{album}"),
            &jwt(&state, peer),
            json!(null)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/albums/{album}/items/{other_item}"),
            &token,
            json!(null)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(state.wdb.list_items(&other).await.unwrap().len(), 1);
    for (path, payload, expected) in [
        (
            format!("/albums/{album}/items/reorder"),
            json!({"itemIds":[other_item]}),
            StatusCode::CONFLICT,
        ),
        (
            format!("/albums/{album}/featured"),
            json!({"featured":true}),
            StatusCode::NOT_IMPLEMENTED,
        ),
    ] {
        let (status, body) = request(&app, Method::PUT, &path, &token, payload).await;
        assert_eq!(status, expected, "{path}: {body}");
    }
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/albums/{album}"),
            &token,
            json!(null)
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/albums/{album}"),
            &token,
            json!(null)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/albums/{album}/items"),
            &token,
            json!({"attachmentUrl":"/uploads/x","attachmentName":"orphan"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert!(state.wdb.list_items(&album).await.unwrap().is_empty());
}

// Real Engine.IO polling through Axum, not mocked socket handlers. No external
// port or browser is needed to exercise auth, rooms, init and event routing.
struct SocketClient {
    app: Router,
    sid: String,
    socket_id: String,
    events: Vec<Value>,
}

#[tokio::test]
async fn channel_clear_commits_history_tombstones_before_live_view_changes() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, _, owner) = users(&state).await;
    let channel_id = channel(&state, owner, ChannelKind::Text).await;
    let earlier_id = state
        .wdb
        .send_message(&channel_id, owner, "clear this history", false, &[])
        .await
        .unwrap();
    state.session_messages.write().await.insert(
        channel_id.clone(),
        vec![json!({"id": earlier_id, "userId": format!("user-{owner}")})],
    );
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut client = SocketClient::connect(&app, &jwt(&state, owner)).await;

    client
        .emit("clear-channel-messages", json!({"channelId": channel_id}))
        .await;
    assert_eq!(
        client.event("channel-messages-cleared").await["channelId"],
        channel_id
    );
    assert!(state
        .wdb
        .list_messages_typed(&channel_id, 100)
        .await
        .unwrap()
        .is_empty());
    assert!(
        state
            .wdb
            .get_message_typed(&earlier_id)
            .await
            .unwrap()
            .unwrap()
            .is_deleted
    );
    assert!(!state
        .session_messages
        .read()
        .await
        .contains_key(&channel_id));

    let later_id = state
        .wdb
        .send_message(
            &channel_id,
            owner,
            "keep this after failed clear",
            false,
            &[],
        )
        .await
        .unwrap();
    state.session_messages.write().await.insert(
        channel_id.clone(),
        vec![json!({"id": later_id, "userId": format!("user-{owner}")})],
    );
    state.wdb.engine().fence_local_writer().await.unwrap();
    client
        .emit("clear-channel-messages", json!({"channelId": channel_id}))
        .await;
    let error = client.event("clear-channel-error").await;
    assert_eq!(error["channelId"], channel_id);
    assert_eq!(error["code"], "persistence_unconfirmed");
    assert_eq!(
        state
            .wdb
            .list_messages_typed(&channel_id, 100)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(
        !state
            .wdb
            .get_message_typed(&later_id)
            .await
            .unwrap()
            .unwrap()
            .is_deleted
    );
    assert!(state.session_messages.read().await[&channel_id]
        .iter()
        .any(|message| message["id"] == later_id));
}

#[tokio::test]
async fn durable_delete_waits_for_commit_but_live_delete_remains_session_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, _) = users(&state).await;
    let channel_id = channel(&state, member, ChannelKind::Text).await;
    let durable_id = state
        .wdb
        .send_message(
            &channel_id,
            member,
            "retain until deletion commits",
            false,
            &[],
        )
        .await
        .unwrap();
    let live_id = "live_test_delete";
    state.session_messages.write().await.insert(
        channel_id.clone(),
        vec![
            json!({"id": durable_id, "userId": format!("user-{member}"), "user": "member"}),
            json!({"id": live_id, "userId": format!("user-{member}"), "user": "member"}),
        ],
    );
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut client = SocketClient::connect(&app, &jwt(&state, member)).await;
    state.wdb.engine().fence_local_writer().await.unwrap();

    client
        .emit(
            "delete-message",
            json!({"channelId": channel_id, "messageId": durable_id}),
        )
        .await;
    let error = client.event("delete-error").await;
    assert_eq!(error["messageId"], durable_id);
    assert_eq!(error["code"], "persistence_unconfirmed");
    assert!(
        !state
            .wdb
            .get_message_typed(&durable_id)
            .await
            .unwrap()
            .unwrap()
            .is_deleted
    );
    assert!(state.session_messages.read().await[&channel_id]
        .iter()
        .any(|message| message["id"] == durable_id));

    client
        .emit(
            "delete-message",
            json!({"channelId": channel_id, "messageId": live_id}),
        )
        .await;
    assert_eq!(client.event("message-deleted").await["messageId"], live_id);
    assert!(state.session_messages.read().await[&channel_id]
        .iter()
        .all(|message| message["id"] != live_id));
}

#[tokio::test]
async fn cached_roster_refreshes_after_registration_and_profile_update() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, _) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));

    let mut first = SocketClient::handshake(&app, &jwt(&state, member)).await;
    first.emit("join", json!("first")).await;
    let initial = first.event("init").await;
    assert!(initial["serverMembers"]
        .as_array()
        .unwrap()
        .iter()
        .all(|user| user["username"] != "late_member"));

    let added = state
        .wdb
        .create_user("late_member", Some("late_member"), "test-hash")
        .await
        .unwrap();
    let mut second = SocketClient::handshake(&app, &jwt(&state, member)).await;
    second.emit("join", json!("second")).await;
    let after_register = second.event("init").await;
    let registered = after_register["serverMembers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["dbUserId"] == added)
        .expect("new account must appear without waiting for cache expiry");
    assert_eq!(registered["username"], "late_member");

    state
        .wdb
        .update_user(
            added,
            UserUpdate {
                bio: Some("updated bio".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mut third = SocketClient::handshake(&app, &jwt(&state, member)).await;
    third.emit("join", json!("third")).await;
    let after_profile = third.event("init").await;
    let updated = after_profile["serverMembers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["dbUserId"] == added)
        .unwrap();
    assert_eq!(updated["bio"], "updated bio");

    let bot = state
        .wdb
        .create_user("roster_bot", Some("roster_bot"), "dummy-bot-hash")
        .await
        .unwrap();
    state.bot_registry.create(bot).await.unwrap();
    // A bot is in the list of members, marked as one, but has no live connection
    // of its own (`socket_key_kinds_contract.rs`), so it never counts as online.
    let mut fourth = SocketClient::handshake(&app, &jwt(&state, member)).await;
    fourth.emit("join", json!("fourth")).await;
    let bot_init = fourth.event("init").await;
    let bot_member = bot_init["serverMembers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["dbUserId"] == bot)
        .expect("bot appears in server roster");
    assert_eq!(bot_member["isBot"], true);
    assert!(bot_init["users"].as_array().unwrap().iter().all(|user| user["dbUserId"] != bot));
    let human_member = bot_init["serverMembers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["dbUserId"] == member)
        .unwrap();
    assert_eq!(human_member["isBot"], false);
}

#[tokio::test]
async fn voice_admission_rejects_private_missing_and_nonmember_channels() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, _) = users(&state).await;
    let voice = channel(&state, member, ChannelKind::Voice).await;
    let group = channel(&state, outsider, ChannelKind::GroupDm).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut client = SocketClient::connect(&app, &jwt(&state, outsider)).await;
    for id in [&voice, &group, &"missing".to_string()] {
        for event in ["voice-channel-join", "voice-channel-subscribe"] {
            client
                .emit(event, json!({"channelId":id,"requestId":event}))
                .await;
            let error = client.event("voice-channel-error").await;
            assert_eq!(error["channelId"], *id);
            assert_eq!(error["requestId"], event);
            client
                .emit(
                    "join-wabidb-call",
                    json!({"channelId":id,"sessionId":format!("channel:{id}"),"requestId":"relay"}),
                )
                .await;
            assert_eq!(
                client.event("wabidb-call-denied").await["requestId"],
                "relay"
            );
        }
    }
}

#[tokio::test]
async fn group_answer_requires_current_membership_even_when_call_exists() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, peer, outsider) = users(&state).await;
    let group = channel(&state, member, ChannelKind::GroupDm).await;
    state
        .wdb
        .add_channel_member(&group, peer, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut caller = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut invited = SocketClient::connect(&app, &jwt(&state, peer)).await;
    let mut stranger = SocketClient::connect(&app, &jwt(&state, outsider)).await;
    caller
        .emit(
            "call-initiate",
            json!({"channelId":group,"requestId":"start"}),
        )
        .await;
    assert_eq!(
        caller.event("group-call-started").await["requestId"],
        "start"
    );
    assert_eq!(invited.event("call-incoming").await["channelId"], group);
    stranger
        .emit(
            "call-initiate",
            json!({"channelId":group,"requestId":"outsider-start"}),
        )
        .await;
    let denied = stranger.event("call-error").await;
    assert_eq!(denied["channelId"], group);
    assert_eq!(denied["requestId"], "outsider-start");
    stranger
        .emit("call-answer", json!({"channelId":group}))
        .await;
    assert_eq!(stranger.event("call-error").await["channelId"], group);
    invited
        .emit(
            "call-answer",
            json!({"channelId":group,"requestId":"answer"}),
        )
        .await;
    assert_eq!(
        invited.event("group-call-admitted").await["requestId"],
        "answer"
    );
    caller
        .emit(
            "call-initiate",
            json!({"channelId":group,"requestId":"existing"}),
        )
        .await;
    let existing = caller.event("group-call-started").await;
    assert_eq!(existing["requestId"], "existing");
    assert_eq!(existing["established"], true);
    assert_eq!(
        invited.event("group-call-participant-joined").await["userId"],
        format!("user-{member}")
    );
    invited.emit("join-wabidb-call", json!({"channelId":group,"sessionId":format!("channel:{group}"),"requestId":"group-media"})).await;
    assert_eq!(
        invited.event("wabidb-call-joined").await["requestId"],
        "group-media"
    );
    state.wdb.remove_channel_member(&group, peer).await.unwrap();
    invited
        .emit("call-answer", json!({"channelId":group}))
        .await;
    assert_eq!(invited.event("call-error").await["channelId"], group);
    invited
        .emit(
            "join-wabidb-call",
            json!({"channelId":group,"sessionId":format!("channel:{group}")}),
        )
        .await;
    invited.event("wabidb-call-denied").await;
}

#[tokio::test]
async fn direct_call_rings_invisible_account_and_unrelated_end_does_not_end_it() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (caller_id, recipient_id, stranger_id) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut caller = SocketClient::connect(&app, &jwt(&state, caller_id)).await;
    let mut recipient = SocketClient::connect(&app, &jwt(&state, recipient_id)).await;
    let stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;
    recipient
        .emit("set-presence", json!({"presence":"invisible"}))
        .await;
    // The polling fixture does not expose the layer-owned presence map, and
    // namespace broadcasts are not delivered through this test transport.
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    caller.emit("call-initiate", json!({
        "targetUserId": format!("user-{recipient_id}"), "requestId": "call-1", "isVideoCall": true,
    })).await;
    let ringing = caller.event("call-ringing").await;
    assert_eq!(ringing["targetUserId"], format!("user-{recipient_id}"));
    assert_eq!(ringing["requestId"], "call-1");
    let invite = recipient.event("call-incoming").await;
    assert_eq!(invite["userId"], format!("user-{caller_id}"));
    assert_eq!(invite["isVideoCall"], true);

    stranger.emit("call-end", json!({})).await;
    recipient
        .emit(
            "call-answer",
            json!({"callerId":format!("user-{caller_id}"),"isVideoCall":true}),
        )
        .await;
    assert_eq!(
        caller.event("call-accepted").await["userId"],
        format!("user-{recipient_id}")
    );
    assert!(
        caller.events.iter().all(|event| event[0] != "call-ended"),
        "an unrelated account ending a call must not end this call"
    );
    caller
        .emit(
            "call-end",
            json!({"participants":[format!("user-{recipient_id}")]}),
        )
        .await;
    assert_eq!(
        recipient.event("call-ended").await["userId"],
        format!("user-{caller_id}")
    );
}

#[tokio::test]
async fn invisible_account_is_absent_from_other_rosters_but_sees_itself() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (observer_id, hidden_id, stranger_id) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let hidden = SocketClient::connect(&app, &jwt(&state, hidden_id)).await;
    hidden
        .emit("set-presence", json!({"presence":"invisible"}))
        .await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    let mut observer = SocketClient::connect(&app, &jwt(&state, observer_id)).await;
    observer.events.clear();
    let mut roster_probe = SocketClient::handshake(&app, &jwt(&state, observer_id)).await;
    roster_probe.emit("join", json!("observer")).await;
    let init = roster_probe.event("init").await;
    assert!(
        init["users"]
            .as_array()
            .unwrap()
            .iter()
            .all(|u| u["dbUserId"] != json!(hidden_id)),
        "an Invisible account must not appear in another account's join roster: {}",
        init["users"]
    );

    // A second tab of the Invisible account still finds itself, masked.
    let mut second_tab = SocketClient::handshake(&app, &jwt(&state, hidden_id)).await;
    second_tab.emit("join", json!("second tab")).await;
    let own = second_tab.event("init").await;
    let me = own["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["dbUserId"] == json!(hidden_id))
        .cloned()
        .expect("the Invisible account's own tab must see itself");
    assert_eq!(me["status"], "offline");
    assert_eq!(me["statusMessage"], Value::Null);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // A later visible arrival bounds the wait: no user-joined for the hidden
    // account may arrive before it.
    let _stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;
    loop {
        let joined = observer.event("user-joined").await;
        assert_ne!(
            joined["dbUserId"],
            json!(hidden_id),
            "a new tab of an Invisible account must not announce it: {joined}"
        );
        if joined["dbUserId"] == json!(stranger_id) {
            break;
        }
    }
}

#[tokio::test]
async fn invisible_first_socket_and_presence_switches_look_like_absence_join_and_leave() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (observer_id, hidden_id, stranger_id) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut observer = SocketClient::connect(&app, &jwt(&state, observer_id)).await;
    let stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;

    // Drain observer events until the stranger's visible presence change
    // arrives; every event about the hidden account seen on the way is kept.
    async fn hidden_events_until_marker(
        observer: &mut SocketClient,
        hidden_id: u64,
        stranger_id: u64,
        marker: &str,
    ) -> Vec<Value> {
        let mut about_hidden = Vec::new();
        loop {
            let changed = observer.event("presence-changed").await;
            if changed["dbUserId"] == json!(hidden_id) {
                about_hidden.push(json!(["presence-changed", changed]));
            } else if changed["dbUserId"] == json!(stranger_id) && changed["status"] == marker {
                break;
            }
        }
        about_hidden.extend(
            observer
                .events
                .drain(..)
                .filter(|e| e[1]["dbUserId"] == json!(hidden_id) || e[1]["id"] == json!(format!("user-{hidden_id}"))),
        );
        about_hidden
    }

    async fn own_presence(client: &mut SocketClient, id: u64) -> Value {
        loop {
            let changed = client.event("presence-changed").await;
            if changed["dbUserId"] == json!(id) {
                return changed;
            }
        }
    }

    // The first socket of an Invisible account carries its presence in the
    // handshake, so it is never announced, even before restorePresence runs.
    let mut hidden = SocketClient::handshake_auth(
        &app,
        json!({"token": jwt(&state, hidden_id), "presence": "invisible"}),
    )
    .await;
    hidden.emit("join", json!("hidden")).await;
    let own = hidden.event("init").await;
    let me = own["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["dbUserId"] == json!(hidden_id))
        .cloned()
        .expect("the Invisible account's own tab must see itself");
    assert_eq!(me["status"], "offline");
    let mut roster_probe = SocketClient::handshake(&app, &jwt(&state, observer_id)).await;
    roster_probe.emit("join", json!("observer")).await;
    let init = roster_probe.event("init").await;
    assert!(
        init["users"].as_array().unwrap().iter().all(|u| u["dbUserId"] != json!(hidden_id)),
        "a first socket joining Invisible must not appear in another roster: {}",
        init["users"]
    );
    // restorePresence re-asserts the stored choice after init. The server
    // sends the account's own view last, so once it arrives anything the
    // handler sent others is already queued ahead of the stranger's marker.
    hidden.emit("set-presence", json!({"presence":"invisible"})).await;
    assert_eq!(own_presence(&mut hidden, hidden_id).await["status"], "offline");
    stranger.emit("set-presence", json!({"presence":"away"})).await;
    let leaked = hidden_events_until_marker(&mut observer, hidden_id, stranger_id, "away").await;
    assert!(
        leaked.is_empty(),
        "an Invisible first socket and its re-asserted choice must reveal nothing: {leaked:?}"
    );

    // Leaving Invisible looks like an arrival to others.
    hidden.emit("set-presence", json!({"presence":"active"})).await;
    let mine = own_presence(&mut hidden, hidden_id).await;
    assert_eq!(mine["status"], "active");
    loop {
        let joined = observer.event("user-joined").await;
        if joined["dbUserId"] == json!(hidden_id) {
            assert_eq!(joined["status"], "active");
            break;
        }
    }
    observer.events.clear();

    // Going Invisible looks exactly like a real last-socket leave to others,
    // while the account's own sockets learn the masked state.
    hidden.emit("set-presence", json!({"presence":"invisible"})).await;
    let mine = own_presence(&mut hidden, hidden_id).await;
    assert_eq!(mine["status"], "offline");
    assert_eq!(mine["statusMessage"], Value::Null);
    stranger.emit("set-presence", json!({"presence":"busy"})).await;
    let seen = hidden_events_until_marker(&mut observer, hidden_id, stranger_id, "busy").await;
    assert_eq!(
        seen,
        vec![json!(["user-left", {
            "id": format!("user-{hidden_id}"),
            "dbUserId": hidden_id,
            "username": me["username"],
        }])],
        "going Invisible must send others only the payload a real leave sends"
    );

    // The Invisible account's last socket closes: its leave stays silent,
    // since others already saw it leave when it went Invisible.
    observer.events.clear();
    close_socket(&hidden, &state).await;
    stranger.emit("set-presence", json!({"presence":"active"})).await;
    let after_close = hidden_events_until_marker(&mut observer, hidden_id, stranger_id, "active").await;
    assert!(
        after_close.is_empty(),
        "an Invisible account's last disconnect must send others nothing: {after_close:?}"
    );
    // Control: a visible account's last disconnect does reach the observer,
    // so the silence above is not a transport that never delivers leaves.
    close_socket(&stranger, &state).await;
    loop {
        let left = observer.event("user-left").await;
        assert_ne!(left["dbUserId"], json!(hidden_id), "{left}");
        if left["dbUserId"] == json!(stranger_id) {
            break;
        }
    }
}

/// Close a socket and wait until its disconnect handler has finished: the
/// handler runs under `membership_gate.read()`, so a second write() returns
/// only after its user-left decision has been made.
async fn close_socket(client: &SocketClient, state: &AppState) {
    let gate = state.membership_gate.write().await;
    SocketClient::transport(&client.app, Method::POST, &client.path(), "41".into()).await;
    tokio::task::yield_now().await;
    drop(gate);
    drop(state.membership_gate.write().await);
}

#[tokio::test]
async fn invisible_account_profile_save_does_not_announce_it_online() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (observer_id, hidden_id, stranger_id) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut hidden = SocketClient::connect(&app, &jwt(&state, hidden_id)).await;
    hidden.emit("set-presence", json!({"presence":"invisible"})).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let mut observer = SocketClient::connect(&app, &jwt(&state, observer_id)).await;
    observer.events.clear();

    hidden
        .emit("update-profile", json!({"bio":"new bio","statusMessage":"secret"}))
        .await;
    let receipt = hidden.event("profile-updated").await;
    assert_eq!(receipt["bio"], "new bio");
    assert_eq!(receipt["status"], "offline");
    assert_eq!(receipt["statusMessage"], Value::Null);
    let own = hidden.event("user-updated").await;
    assert_eq!(own["status"], "offline");
    assert_eq!(own["statusMessage"], Value::Null);

    // A later visible profile save bounds the wait, and reports the real
    // presence rather than a hardcoded "active".
    let mut stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;
    stranger.emit("set-presence", json!({"presence":"busy"})).await;
    stranger.event("presence-changed").await;
    stranger
        .emit("update-profile", json!({"bio":"visible","statusMessage":"shown"}))
        .await;
    assert_eq!(stranger.event("profile-updated").await["status"], "busy");
    loop {
        let ev = observer.event("user-updated").await;
        assert_ne!(
            ev["dbUserId"],
            json!(hidden_id),
            "an Invisible account's profile save must not reach other sockets as user-updated: {ev}"
        );
        if ev["dbUserId"] == json!(stranger_id) {
            assert_eq!(ev["status"], "busy");
            assert_eq!(ev["statusMessage"], "shown");
            break;
        }
    }
}

#[tokio::test]
async fn a_tab_joining_while_another_goes_invisible_leaves_no_ghost_online() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (observer_id, hidden_id, stranger_id) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut observer = SocketClient::connect(&app, &jwt(&state, observer_id)).await;
    let stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;
    let mut a = SocketClient::connect(&app, &jwt(&state, hidden_id)).await; // joined, Active
    let mut b = SocketClient::handshake(&app, &jwt(&state, hidden_id)).await;

    // Pin the interleaving: tab B's join registers its socket and then reads
    // the owner id, so holding that lock parks B after it is in the presence
    // map but before it announces itself. Tab A goes Invisible meanwhile.
    let owner_lock = state.owner_user_id.write().await;
    b.emit("join", json!("hidden")).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    a.emit("set-presence", json!({"presence":"invisible"})).await;
    loop {
        if a.event("presence-changed").await["status"] == "offline" {
            break;
        }
    }
    drop(owner_lock);
    b.event("init").await;
    // restorePresence re-asserts the stored choice after init.
    b.emit("set-presence", json!({"presence":"invisible"})).await;
    loop {
        if b.event("presence-changed").await["status"] == "offline" {
            break;
        }
    }
    close_socket(&a, &state).await;
    close_socket(&b, &state).await;

    // A visible marker bounds the wait for everything sent about H.
    stranger.emit("set-presence", json!({"presence":"away"})).await;
    loop {
        let changed = observer.event("presence-changed").await;
        if changed["dbUserId"] == json!(stranger_id) && changed["status"] == "away" {
            break;
        }
    }
    // Fold the observer's user-joined / user-left events for H, in order.
    let mut online = false;
    let mut seen = Vec::new();
    for e in observer.events.drain(..) {
        if e[1]["dbUserId"] != json!(hidden_id) {
            continue;
        }
        if e[0] == "user-joined" {
            online = true;
        }
        if e[0] == "user-left" {
            online = false;
        }
        seen.push(e[0].clone());
    }
    assert!(
        !online,
        "H must not stay announced online after going Invisible and closing: {seen:?}"
    );
}

#[tokio::test]
async fn racing_presence_switches_from_two_tabs_are_announced_in_the_order_they_applied() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (observer_id, hidden_id, stranger_id) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut observer = SocketClient::connect(&app, &jwt(&state, observer_id)).await;
    let stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;
    let mut a = SocketClient::connect(&app, &jwt(&state, hidden_id)).await;
    let mut b = SocketClient::connect(&app, &jwt(&state, hidden_id)).await;
    a.emit("set-presence", json!({"presence":"invisible"})).await;
    loop {
        if a.event("presence-changed").await["status"] == "offline" {
            break;
        }
    }

    // Pin the interleaving: leaving Invisible reads the owner id before it
    // sends user-joined, so holding that lock parks tab A after its change
    // and before its announcement. Tab B goes Invisible meanwhile, so the
    // account ends Invisible.
    let owner_lock = state.owner_user_id.write().await;
    a.emit("set-presence", json!({"presence":"active"})).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    b.emit("set-presence", json!({"presence":"invisible"})).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    drop(owner_lock);
    loop {
        if b.event("presence-changed").await["status"] == "offline" {
            break;
        }
    }

    // A visible marker bounds the wait for everything sent about H.
    stranger.emit("set-presence", json!({"presence":"away"})).await;
    loop {
        let changed = observer.event("presence-changed").await;
        if changed["dbUserId"] == json!(stranger_id) && changed["status"] == "away" {
            break;
        }
    }
    let mut online = false;
    let mut seen = Vec::new();
    for e in observer.events.drain(..) {
        if e[1]["dbUserId"] != json!(hidden_id) {
            continue;
        }
        if e[0] == "user-joined" {
            online = true;
        }
        if e[0] == "user-left" {
            online = false;
        }
        seen.push(e[0].clone());
    }
    assert!(
        !online,
        "the account ended Invisible, so others must last hear it leave: {seen:?}"
    );
}

#[tokio::test]
async fn direct_call_route_handshake_carries_only_known_routes_between_the_two_callers() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, _, stranger_id) = users(&state).await;
    // The direct-call link registry is process-wide and keyed by stable ID, and
    // every test database numbers its accounts from 1. Use accounts no other
    // test in this binary calls, so a parallel test cannot add or drop the link.
    let mut ids = Vec::new();
    for name in ["route_caller", "route_recipient"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    let (caller_id, recipient_id) = (ids[0], ids[1]);
    let caller_stable = format!("user-{caller_id}");
    let recipient_stable = format!("user-{recipient_id}");
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut caller = SocketClient::connect(&app, &jwt(&state, caller_id)).await;
    let mut recipient = SocketClient::connect(&app, &jwt(&state, recipient_id)).await;
    let stranger = SocketClient::connect(&app, &jwt(&state, stranger_id)).await;
    let steer = json!({"targetId": recipient_stable, "route": "wabidb"});

    // No call yet: nobody can steer a route.
    caller.emit("call-route-change", steer.clone()).await;

    // The caller's offer reaches the recipient, and the recipient's plan reaches the caller.
    caller.emit("call-initiate", json!({
        "targetUserId": recipient_stable, "requestId": "route-1", "routes": ["p2p", "wabidb"],
    })).await;
    caller.event("call-ringing").await;
    assert_eq!(recipient.event("call-incoming").await["routes"], json!(["p2p", "wabidb"]));
    recipient.emit("call-answer", json!({
        "callerId": caller_stable, "route": "p2p", "fallback": "wabidb",
    })).await;
    let accepted = caller.event("call-accepted").await;
    assert_eq!(accepted["route"], "p2p");
    assert_eq!(accepted["fallback"], "wabidb");

    // In the live call only its two accounts can steer, only with a known word,
    // and only that word is carried: never the client's own JSON.
    stranger.emit("call-route-change", steer.clone()).await;
    caller.emit("call-route-change", json!({"targetId": recipient_stable, "route": "everything"})).await;
    caller.emit("call-route-change", json!({
        "targetId": recipient_stable, "route": "wabidb", "senderId": "user-999", "sdp": "v=0",
    })).await;
    assert_eq!(
        recipient.event("call-route-change").await,
        json!({"senderId": caller_stable, "route": "wabidb"})
    );

    caller.emit("call-end", json!({"participants": [recipient_stable]})).await;
    recipient.event("call-ended").await;
    // The call is over: its route can no longer be steered.
    caller.emit("call-route-change", steer.clone()).await;

    // A malformed offer is dropped, which leaves the call un-negotiated.
    for (index, routes) in [
        json!(["sfu"]), json!(["p2p", "p2p"]), json!("p2p"),
        json!(["p2p", "wabidb", "p2p"]), json!([]), json!([{"route": "p2p"}]),
    ].into_iter().enumerate() {
        caller.emit("call-initiate", json!({
            "targetUserId": recipient_stable, "requestId": format!("bad-{index}"), "routes": routes,
        })).await;
        caller.event("call-ringing").await;
        let invite = recipient.event("call-incoming").await;
        assert!(invite.get("routes").is_none(), "malformed offer {index} was forwarded: {invite}");
        caller.emit("call-cancel", json!({"targetUserId": recipient_stable})).await;
        recipient.event("call-cancelled").await;
    }

    // A plan is forwarded whole or not at all, so the two sides cannot hold different plans.
    for (answer, expected) in [
        (json!({"route": "wabidb"}), Some(json!({"route": "wabidb", "fallback": null}))),
        (json!({"route": "p2p", "fallback": "p2p"}), None),
        (json!({"route": "p2p", "fallback": "everything"}), None),
        (json!({"route": "sfu"}), None),
        (json!({"fallback": "wabidb"}), None),
    ] {
        caller.emit("call-initiate", json!({"targetUserId": recipient_stable, "routes": ["p2p", "wabidb"]})).await;
        caller.event("call-ringing").await;
        recipient.event("call-incoming").await;
        let mut reply = answer.clone();
        reply["callerId"] = json!(caller_stable);
        recipient.emit("call-answer", reply).await;
        let accepted = caller.event("call-accepted").await;
        match expected {
            Some(plan) => {
                assert_eq!(accepted["route"], plan["route"], "{answer}");
                assert_eq!(accepted.get("fallback"), plan.get("fallback"), "{answer}");
            }
            None => assert!(
                accepted.get("route").is_none() && accepted.get("fallback").is_none(),
                "invalid plan {answer} was forwarded: {accepted}"
            ),
        }
        caller.emit("call-end", json!({"participants": [recipient_stable]})).await;
        recipient.event("call-ended").await;
    }

    assert!(
        recipient.events.iter().all(|event| event[0] != "call-route-change"),
        "only the caller's one valid in-call route change may be delivered: {:?}",
        recipient.events
    );
}

#[tokio::test]
async fn direct_call_signalling_reaches_the_callee_only_after_accept() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    // The direct-call registries are process-wide and keyed by stable ID, and
    // every test database numbers its accounts from 1. Skip past the ids the
    // other direct-call tests in this binary use, so they cannot touch this pair.
    let mut ids = Vec::new();
    for name in ["pre_1", "pre_2", "pre_3", "pre_4", "pre_5", "pre_6", "preanswer_caller", "preanswer_callee"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    let (caller_id, callee_id) = (ids[6], ids[7]);
    let caller_stable = format!("user-{caller_id}");
    let callee_stable = format!("user-{callee_id}");
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut caller = SocketClient::connect(&app, &jwt(&state, caller_id)).await;
    let mut callee = SocketClient::connect(&app, &jwt(&state, callee_id)).await;

    // Every signalling event of a direct call, in both directions, carrying
    // `tag` (the route word too: it is the only thing a route change carries).
    async fn signal_both_ways(caller: &SocketClient, callee: &SocketClient, caller_stable: &str, callee_stable: &str, tag: &str, route: &str) {
        for (event, field) in [
            ("call-offer", "offer"),
            ("call-ice-candidate", "candidate"),
            ("webrtc-offer", "offer"),
            ("webrtc-ice-candidate", "candidate"),
        ] {
            caller.emit(event, json!({"targetId": callee_stable, field: {"canary": tag}})).await;
        }
        caller.emit("call-route-change", json!({"targetId": callee_stable, "route": route})).await;
        for (event, field) in [
            ("call-answer-sdp", "answer"),
            ("call-ice-candidate", "candidate"),
            ("webrtc-answer", "answer"),
            ("webrtc-ice-candidate", "candidate"),
        ] {
            callee.emit(event, json!({"targetId": caller_stable, field: {"canary": tag}})).await;
        }
        // Handlers run concurrently; let refused ones finish before the next step.
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }
    // Events are kept in arrival order and `event` takes the first match, so
    // each first delivery must be the accepted call's: anything sent while
    // ringing or after the call ended would be found first.
    async fn expect_accepted_signalling(caller: &mut SocketClient, callee: &mut SocketClient, tag: &str) {
        for (event, field) in [
            ("call-offer", "offer"),
            ("call-ice-candidate", "candidate"),
            ("webrtc-offer", "offer"),
            ("webrtc-ice-candidate", "candidate"),
        ] {
            assert_eq!(callee.event(event).await[field]["canary"], tag, "caller -> callee {event}");
        }
        assert_eq!(callee.event("call-route-change").await["route"], "wabidb", "only the accepted call's route change");
        for (event, field) in [
            ("call-answer-sdp", "answer"),
            ("call-ice-candidate", "candidate"),
            ("webrtc-answer", "answer"),
            ("webrtc-ice-candidate", "candidate"),
        ] {
            assert_eq!(caller.event(event).await[field]["canary"], tag, "callee -> caller {event}");
        }
    }

    // Ringing: only the ring gets through. Neither side's SDP, ICE or route
    // reaches the other before the callee accepts.
    caller.emit("call-initiate", json!({"targetUserId": callee_stable, "requestId": "pre-1"})).await;
    caller.event("call-ringing").await;
    callee.event("call-incoming").await;
    signal_both_ways(&caller, &callee, &caller_stable, &callee_stable, "ringing", "p2p").await;

    // Accepted: offer, answer and ICE flow both ways.
    callee.emit("call-answer", json!({"callerId": caller_stable})).await;
    caller.event("call-accepted").await;
    signal_both_ways(&caller, &callee, &caller_stable, &callee_stable, "accepted-1", "wabidb").await;
    expect_accepted_signalling(&mut caller, &mut callee, "accepted-1").await;

    // Ended: nothing is left behind.
    caller.emit("call-end", json!({"participants": [callee_stable]})).await;
    callee.event("call-ended").await;
    signal_both_ways(&caller, &callee, &caller_stable, &callee_stable, "after-end", "p2p").await;

    // Declined: the ring is gone and grants nothing, before or after.
    caller.emit("call-initiate", json!({"targetUserId": callee_stable, "requestId": "pre-2"})).await;
    callee.event("call-incoming").await;
    // The caller cannot answer its own ring on the callee's behalf.
    caller.emit("call-answer", json!({"callerId": callee_stable})).await;
    assert_eq!(caller.event("call-error").await["code"], "caller_unavailable");
    callee.emit("call-reject", json!({"callerId": caller_stable})).await;
    caller.event("call-rejected").await;
    signal_both_ways(&caller, &callee, &caller_stable, &callee_stable, "after-decline", "p2p").await;
    callee.emit("call-answer", json!({"callerId": caller_stable})).await;
    assert_eq!(callee.event("call-error").await["code"], "caller_unavailable", "a declined ring cannot be answered later");

    // Missed: the caller gives up while it rings.
    caller.emit("call-initiate", json!({"targetUserId": callee_stable, "requestId": "pre-3"})).await;
    callee.event("call-incoming").await;
    caller.emit("call-cancel", json!({"targetUserId": callee_stable})).await;
    callee.event("call-cancelled").await;
    signal_both_ways(&caller, &callee, &caller_stable, &callee_stable, "after-missed", "p2p").await;
    callee.emit("call-answer", json!({"callerId": caller_stable})).await;
    assert_eq!(callee.event("call-error").await["code"], "caller_unavailable", "a missed ring cannot be answered later");

    // A new accepted call still works, and its signalling is the first to
    // arrive since the previous call ended.
    caller.emit("call-initiate", json!({"targetUserId": callee_stable, "requestId": "pre-4"})).await;
    callee.event("call-incoming").await;
    callee.emit("call-answer", json!({"callerId": caller_stable})).await;
    caller.event("call-accepted").await;
    signal_both_ways(&caller, &callee, &caller_stable, &callee_stable, "accepted-2", "wabidb").await;
    expect_accepted_signalling(&mut caller, &mut callee, "accepted-2").await;
    caller.emit("call-end", json!({"participants": [callee_stable]})).await;
    callee.event("call-ended").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn racing_answer_and_cancel_never_leave_a_signalling_link() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    // Registries are process-wide; skip past the ids the other direct-call
    // tests in this binary use.
    let mut ids = Vec::new();
    for name in ["r_1", "r_2", "r_3", "r_4", "r_5", "r_6", "r_7", "r_8", "race_caller", "race_callee"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    let (caller_id, callee_id) = (ids[8], ids[9]);
    let callee_stable = format!("user-{callee_id}");
    let caller_stable = format!("user-{caller_id}");
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let caller = SocketClient::connect(&app, &jwt(&state, caller_id)).await;
    let mut callee = SocketClient::connect(&app, &jwt(&state, callee_id)).await;

    for round in 0..=50 {
        caller.emit("call-initiate", json!({"targetUserId": callee_stable, "requestId": format!("race-{round}")})).await;
        // Everything the previous round let through arrives before this ring.
        callee.event("call-incoming").await;
        assert!(
            !callee.events.iter().any(|e| e[0] == "call-offer"),
            "round {}: a cancelled ring left a signalling link",
            round.max(1) - 1
        );
        if round == 50 {
            break;
        }
        // The callee answers while the caller's ring deadline cancels.
        tokio::join!(
            callee.emit("call-answer", json!({"callerId": caller_stable})),
            caller.emit("call-cancel", json!({"targetUserId": callee_stable})),
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        // Whichever won, the call is cancelled: no signalling may pass.
        caller.emit("call-offer", json!({"targetId": callee_stable, "offer": {"canary": round}})).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    caller.emit("call-cancel", json!({"targetUserId": callee_stable})).await;
}

#[tokio::test]
async fn calls_can_start_for_offline_members_without_presence_admission() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (caller_id, recipient_id, _) = users(&state).await;
    let group = channel(&state, caller_id, ChannelKind::GroupDm).await;
    state
        .wdb
        .add_channel_member(&group, recipient_id, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut caller = SocketClient::connect(&app, &jwt(&state, caller_id)).await;

    caller
        .emit(
            "call-initiate",
            json!({"targetUserId":format!("user-{recipient_id}"),"requestId":"offline-dm"}),
        )
        .await;
    assert_eq!(
        caller.event("call-ringing").await["requestId"],
        "offline-dm"
    );
    caller
        .emit(
            "call-cancel",
            json!({"targetUserId":format!("user-{recipient_id}")}),
        )
        .await;
    let mut recipient = SocketClient::connect(&app, &jwt(&state, recipient_id)).await;
    recipient
        .emit(
            "call-answer",
            json!({"callerId":format!("user-{caller_id}")}),
        )
        .await;
    assert_eq!(
        recipient.event("call-error").await["code"],
        "caller_unavailable"
    );

    caller
        .emit(
            "call-initiate",
            json!({"channelId":group,"requestId":"offline-group"}),
        )
        .await;
    let started = caller.event("group-call-started").await;
    assert_eq!(started["requestId"], "offline-group");
    assert_eq!(started["established"], false);
    caller.emit("call-cancel", json!({"channelId":group})).await;
    recipient
        .emit(
            "call-answer",
            json!({"channelId":group,"requestId":"late-group-answer"}),
        )
        .await;
    assert_eq!(
        recipient.event("call-error").await["code"],
        "caller_unavailable"
    );
}

#[tokio::test]
async fn one_member_group_call_reports_no_recipients_immediately() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (caller_id, _, _) = users(&state).await;
    let group = channel(&state, caller_id, ChannelKind::GroupDm).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut caller = SocketClient::connect(&app, &jwt(&state, caller_id)).await;
    caller
        .emit(
            "call-initiate",
            json!({"channelId":group,"requestId":"solo"}),
        )
        .await;
    let error = caller.event("call-error").await;
    assert_eq!(error["requestId"], "solo");
    assert_eq!(error["code"], "no_recipients");
}

impl SocketClient {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header("content-type", "text/plain;charset=UTF-8")
                    .body(Body::from(body))
                    .unwrap(),
            ),
        )
        .await
        .expect("socket transport timed out")
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(
            to_bytes(response.into_body(), 1024 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
        .unwrap()
    }
    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }
    async fn connect(app: &Router, token: &str) -> Self {
        let mut client = Self::handshake(app, token).await;
        client
            .emit("join", json!("client-supplied name is not identity"))
            .await;
        client.event("init").await;
        client
    }
    async fn handshake(app: &Router, token: &str) -> Self {
        Self::handshake_auth(app, json!({"token":token})).await
    }
    async fn handshake_auth(app: &Router, auth: Value) -> Self {
        let open = Self::transport(
            app,
            Method::GET,
            "/socket.io/?EIO=4&transport=polling",
            String::new(),
        )
        .await;
        let handshake: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self {
            app: app.clone(),
            sid: handshake["sid"].as_str().unwrap().into(),
            socket_id: String::new(),
            events: vec![],
        };
        Self::transport(
            app,
            Method::POST,
            &client.path(),
            format!("40{auth}"),
        )
        .await;
        // The engine queues its first ping as soon as the session opens, so the
        // namespace reply can arrive after, or in the same batch as, a `2`
        // (fixtures/socket_connect.rs).
        let answer = socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch =
                    Self::transport(app, Method::GET, &client.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    Self::transport(app, Method::POST, &client.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
            panic!("no namespace connect packet");
        })
        .await;
        client.socket_id = socket_connect::accepted_socket_id(&answer)
            .unwrap_or_else(|| panic!("namespace connect refused: {answer}"));
        client
    }
    async fn emit(&self, event: &str, data: Value) {
        Self::transport(
            &self.app,
            Method::POST,
            &self.path(),
            format!("42{}", json!([event, data])),
        )
        .await;
    }
    async fn event(&mut self, name: &str) -> Value {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|e| e[0] == name) {
                return self.events.remove(index)[1].clone();
            }
            let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(payload).unwrap());
                } else if packet == "2" {
                    Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
                }
            }
        }
        panic!("no {name} event");
    }
}

#[tokio::test]
async fn voice_consent_is_device_owned_and_kick_revokes_only_that_channels_media() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let channel_id = channel(&state, member, ChannelKind::Voice).await;
    let other = channel(&state, member, ChannelKind::Voice).await;
    let private = channel(&state, member, ChannelKind::GroupDm).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut first = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut second = SocketClient::connect(&app, &jwt(&state, member)).await;
    let moderator = SocketClient::connect(&app, &jwt(&state, owner)).await;
    let room = format!("wabidb-call-channel:{channel_id}");
    let other_room = format!("wabidb-call-channel:{other}");
    for id in [&channel_id, &other] {
        first
            .emit(
                "voice-channel-join",
                json!({"channelId":id,"requestId":"primary"}),
            )
            .await;
        assert_eq!(
            first.event("voice-channel-admitted").await["requestId"],
            "primary"
        );
        first
            .emit(
                "join-wabidb-call",
                json!({"channelId":id,"sessionId":format!("channel:{id}")}),
            )
            .await;
        first.event("wabidb-call-joined").await;
    }
    second
        .emit(
            "join-wabidb-call",
            json!({"channelId":channel_id,"sessionId":format!("channel:{channel_id}")}),
        )
        .await;
    second.event("wabidb-call-denied").await;
    second
        .emit(
            "voice-channel-subscribe",
            json!({"channelId":channel_id,"requestId":"listen"}),
        )
        .await;
    second.event("voice-channel-admitted").await;
    second
        .emit(
            "join-wabidb-call",
            json!({"channelId":channel_id,"sessionId":format!("channel:{channel_id}")}),
        )
        .await;
    second.event("wabidb-call-joined").await;
    // An unsolicited primary leave cannot eject the listener.
    first.emit("webrtc-offer", json!({"channelId":channel_id,"targetId":second.socket_id,"offer":{"type":"offer","sdp":"authorized-canary"}})).await;
    assert_eq!(
        second.event("webrtc-offer").await["offer"]["sdp"],
        "authorized-canary"
    );
    second
        .emit("voice-channel-leave", json!({"channelId":channel_id}))
        .await;
    second
        .emit(
            "join-wabidb-call",
            json!({"channelId":channel_id,"sessionId":format!("channel:{channel_id}")}),
        )
        .await;
    second.event("wabidb-call-joined").await;
    first.emit("wabidb-media", json!({"sessionId":format!("channel:{channel_id}"),"kind":"audio","seq":0,"data":"header-canary"})).await;
    assert_eq!(second.event("wabidb-media").await["data"], "header-canary");
    first
        .emit(
            "move-user-to-voice-channel",
            json!({"targetUserId":format!("user-{member}"),"toChannelId":private}),
        )
        .await;
    first.event("move-user-to-voice-channel-error").await;
    moderator
        .emit(
            "voice-channel-kick",
            json!({"channelId":channel_id,"targetUserId":format!("user-{member}")}),
        )
        .await;
    first.event("voice-self-kicked").await;
    second.event("voice-self-kicked").await;
    // Inspect the real server rooms, not the UI's reaction to a kick.
    let io = state.socket_io().unwrap();
    for client in [&first, &second] {
        let socket = io
            .sockets()
            .into_iter()
            .find(|s| s.id.to_string() == client.socket_id)
            .unwrap();
        assert!(!socket.rooms().iter().any(|r| r.as_ref() == room));
        if client.socket_id == first.socket_id {
            assert!(socket.rooms().iter().any(|r| r.as_ref() == other_room));
        }
    }
    assert!(
        wabi_server::socketio::wabidb_header_cache_snapshot(&format!("channel:{channel_id}"))
            .is_empty()
    );
    second
        .emit(
            "join-wabidb-call",
            json!({"channelId":channel_id,"sessionId":format!("channel:{channel_id}")}),
        )
        .await;
    second.event("wabidb-call-denied").await;
}

#[tokio::test]
async fn screen_and_peer_signaling_stay_in_one_call_and_reject_old_membership() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, peer, background) = users(&state).await;
    let group = "group-screen-boundary";
    let revision = state
        .wdb
        .create_group(group, "Screen", member, &[member, peer])
        .await
        .unwrap();
    let voice = channel(&state, member, ChannelKind::Voice).await;
    state
        .wdb
        .add_channel_member(&voice, background, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut sender = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut recipient = SocketClient::connect(&app, &jwt(&state, peer)).await;
    let mut listener = SocketClient::connect(&app, &jwt(&state, background)).await;
    for client in [&mut sender, &mut listener] {
        client
            .emit("voice-channel-join", json!({"channelId":voice}))
            .await;
        client.event("voice-channel-admitted").await;
    }
    sender
        .emit("call-initiate", json!({"channelId":group}))
        .await;
    sender.event("group-call-started").await;
    recipient
        .emit("call-answer", json!({"channelId":group}))
        .await;
    recipient.event("group-call-admitted").await;
    let share = json!({"channelId":group,"membershipRevision":revision.to_string(),"requestId":"group-share"});
    sender.emit("start-screen-share", share.clone()).await;
    let targets = sender.event("screen-share-targets").await;
    assert_eq!(targets["requestId"], "group-share");
    assert_eq!(targets["targets"].as_array().unwrap().len(), 1);
    assert_eq!(targets["targets"][0]["userId"], format!("user-{peer}"));
    assert_eq!(
        recipient.event("screen-share-started").await["channelId"],
        group
    );

    // An independently valid voice relationship must not authorize group SDP.
    for (event, field) in [
        ("webrtc-offer", "offer"),
        ("webrtc-answer", "answer"),
        ("webrtc-ice-candidate", "candidate"),
        ("call-offer", "offer"),
        ("call-answer-sdp", "answer"),
        ("call-ice-candidate", "candidate"),
    ] {
        sender.emit(event, json!({"targetId":listener.socket_id,"channelId":group,field:{"canary":"wrong-call"}})).await;
        sender.emit(event, json!({"targetId":recipient.socket_id,"channelId":group,"requestId":"group-share",field:{"canary":"right-call"}})).await;
        let signal = recipient.event(event).await;
        assert_eq!(signal["channelId"], group);
        assert_eq!(signal[field]["canary"], "right-call");
    }
    sender
        .emit(
            "start-screen-share",
            json!({"channelId":voice,"requestId":"voice-barrier"}),
        )
        .await;
    let barrier = listener.event("screen-share-started").await;
    assert_eq!(
        barrier["requestId"], "voice-barrier",
        "group notification must not leak to the background call"
    );
    assert!(!listener
        .events
        .iter()
        .any(|event| event[1].to_string().contains("wrong-call")));
    sender.emit("stop-screen-share", share.clone()).await;
    let stop = recipient.event("screen-share-stopped").await;
    assert_eq!(stop["requestId"], "group-share");
    assert_eq!(stop["channelId"], group);

    // Do not silently choose every active call for an old unscoped start.
    sender
        .emit("start-screen-share", json!({"requestId":"ambiguous"}))
        .await;
    assert_eq!(
        sender.event("screen-share-error").await["requestId"],
        "ambiguous"
    );
    state
        .wdb
        .change_group_membership(member, group, None, Some(peer), member)
        .await
        .unwrap();
    state
        .wdb
        .change_group_membership(member, group, Some(peer), None, member)
        .await
        .unwrap();
    sender.emit("start-screen-share", share).await;
    assert_eq!(
        sender.event("screen-share-error").await["requestId"],
        "group-share",
        "old scope cannot start after re-add"
    );
}

#[tokio::test]
async fn community_voice_never_relays_p2p_call_signaling() {
    // Server mute / deafen / listen-only are enforced on the relay and SFU.
    // Direct RTP between browsers bypasses all three, so the Authority must
    // never broker a P2P call (call-offer / call-answer-sdp /
    // call-ice-candidate) scoped to a community voice channel, whoever asks.
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let mut extra = Vec::new();
    for name in ["peer", "muted", "listener"] {
        extra.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    let (peer, muted, listener) = (extra[0], extra[1], extra[2]);
    let voice = channel(&state, member, ChannelKind::Voice).await;
    for uid in [peer, muted, listener] {
        state
            .wdb
            .add_channel_member(&voice, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    state
        .wdb
        .mute_user(&voice, owner, muted, i64::MAX)
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut speaker = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut recipient = SocketClient::connect(&app, &jwt(&state, peer)).await;
    let mut silenced = SocketClient::connect(&app, &jwt(&state, muted)).await;
    let mut listen_only = SocketClient::connect(&app, &jwt(&state, listener)).await;
    let stranger = SocketClient::connect(&app, &jwt(&state, outsider)).await;
    for client in [&mut speaker, &mut recipient, &mut silenced] {
        client
            .emit("voice-channel-join", json!({"channelId":voice}))
            .await;
        client.event("voice-channel-admitted").await;
    }
    listen_only
        .emit("voice-channel-subscribe", json!({"channelId":voice}))
        .await;
    listen_only.event("voice-channel-admitted").await;

    const CALL_SIGNALS: [(&str, &str); 3] = [
        ("call-offer", "offer"),
        ("call-answer-sdp", "answer"),
        ("call-ice-candidate", "candidate"),
    ];
    const SILENCED_SHARE_OFFER: &str = "silenced-share-offer";
    // A non-member is refused by channel access alone (control case).
    for (event, field) in CALL_SIGNALS {
        stranger
            .emit(event, json!({"targetId":recipient.socket_id,"channelId":voice,field:{"canary":format!("non-member-{event}")}}))
            .await;
    }
    for (label, sender) in [
        ("member", &speaker),
        ("server-muted", &silenced),
        ("listen-only", &listen_only),
    ] {
        for (event, field) in CALL_SIGNALS {
            sender
                .emit(event, json!({"targetId":recipient.socket_id,"channelId":voice,field:{"canary":format!("{label}-{event}")}}))
                .await;
        }
        // Same-socket barrier: screen-share signalling in this channel is
        // still relayed (its media path is separate), so once it arrives
        // every call-* emit above from this sender has been handled.
        let (barrier, field) = if label != "member" {
            // Owner answer 20: a server-muted member sends nothing in a voice
            // room, and somebody who only listens there does not either (as on
            // the relay and LiveKit), so their own share offer is dropped and
            // cannot be their barrier. They may still answer someone else's
            // share; the answer passes the same consent check and is relayed.
            sender
                .emit("webrtc-offer", json!({"targetId":recipient.socket_id,"channelId":voice,"offer":{"canary":SILENCED_SHARE_OFFER}}))
                .await;
            ("webrtc-answer", "answer")
        } else {
            ("webrtc-offer", "offer")
        };
        sender
            .emit(barrier, json!({"targetId":recipient.socket_id,"channelId":voice,field:{"canary":format!("{label}-barrier")}}))
            .await;
        assert_eq!(
            recipient.event(barrier).await[field]["canary"],
            format!("{label}-barrier")
        );
        // The offer is emitted before the barrier on the same socket, so a
        // relayed one is in the recipient's buffer once that barrier arrives.
        let muted_offer = recipient.events.iter().find(|event| {
            event[0] == "webrtc-offer" && event[1]["offer"]["canary"] == SILENCED_SHARE_OFFER
        });
        assert!(
            muted_offer.is_none(),
            "a silenced member's share offer was relayed in community voice: {muted_offer:?}"
        );
    }
    let leaked: Vec<&Value> = recipient
        .events
        .iter()
        .filter(|event| CALL_SIGNALS.iter().any(|(name, _)| event[0] == *name))
        .collect();
    assert!(
        leaked.is_empty(),
        "community voice relayed P2P call signalling: {leaked:?}"
    );
}

#[tokio::test]
async fn group_consent_is_device_owned_and_old_disconnect_cannot_evict_a_replacement() {
    async fn disconnect(client: &SocketClient, state: &AppState) {
        // Queue the disconnect behind the gate, then wait for its read-side
        // cleanup to finish. No timing sleeps or assumptions about HTTP flush.
        let gate = state.membership_gate.write().await;
        SocketClient::transport(&client.app, Method::POST, &client.path(), "41".into()).await;
        tokio::task::yield_now().await;
        drop(gate);
        drop(state.membership_gate.write().await);
    }
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, peer, _) = users(&state).await;
    let group = "group-device-reconnect";
    let revision = state
        .wdb
        .create_group(group, "Devices", member, &[member, peer])
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut original = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut other_device = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut partner = SocketClient::connect(&app, &jwt(&state, peer)).await;
    original
        .emit("call-initiate", json!({"channelId":group}))
        .await;
    original.event("group-call-started").await;
    partner
        .emit(
            "call-answer",
            json!({"channelId":group,"requestId":"answer"}),
        )
        .await;
    partner.event("group-call-admitted").await;
    other_device
        .emit(
            "join-wabidb-call",
            json!({"channelId":group,"sessionId":format!("channel:{group}")}),
        )
        .await;
    other_device.event("wabidb-call-denied").await;
    disconnect(&other_device, &state).await;
    original
        .emit(
            "join-wabidb-call",
            json!({"channelId":group,"sessionId":format!("channel:{group}")}),
        )
        .await;
    original.event("wabidb-call-joined").await;

    // Reconnect can win before the old socket's disconnect is processed.
    let mut replacement = SocketClient::connect(&app, &jwt(&state, member)).await;
    replacement.emit("call-initiate", json!({"channelId":group,"rejoin":true,"membershipRevision":revision.to_string(),"requestId":"resume"})).await;
    let admitted = replacement.event("group-call-started").await;
    assert_eq!(admitted["requestId"], "resume");
    assert_eq!(admitted["established"], true);
    partner.event("group-call-participant-joined").await;
    disconnect(&original, &state).await;
    replacement
        .emit(
            "join-wabidb-call",
            json!({"channelId":group,"sessionId":format!("channel:{group}")}),
        )
        .await;
    replacement.event("wabidb-call-joined").await;
    replacement.emit("webrtc-offer", json!({"channelId":group,"targetId":partner.socket_id,"offer":{"sdp":"replacement-alive"}})).await;
    assert_eq!(
        partner.event("webrtc-offer").await["offer"]["sdp"],
        "replacement-alive"
    );
    assert!(!partner
        .events
        .iter()
        .any(|e| e[0] == "group-call-participant-left" || e[0] == "call-ended"));

    replacement
        .emit("group-call-leave", json!({"channelId":group}))
        .await;
    let left = partner.event("group-call-participant-left").await;
    assert_eq!(
        left["userId"],
        format!("user-{member}"),
        "departure addresses the same stable key as admission"
    );
    assert_eq!(left["socketId"], replacement.socket_id);
    replacement
        .emit(
            "join-wabidb-call",
            json!({"channelId":group,"sessionId":format!("channel:{group}")}),
        )
        .await;
    replacement.event("wabidb-call-denied").await;

    state
        .wdb
        .change_group_membership(member, group, None, Some(peer), member)
        .await
        .unwrap();
    state
        .wdb
        .change_group_membership(member, group, Some(peer), None, member)
        .await
        .unwrap();
    replacement.emit("call-initiate", json!({"channelId":group,"rejoin":true,"membershipRevision":revision.to_string(),"requestId":"stale-resume"})).await;
    let denied = replacement.event("call-error").await;
    assert_eq!(denied["code"], "membership_changed");
    assert_eq!(denied["requestId"], "stale-resume");
}

/// Deleting an account (the guest reaper) removes it from every group. That
/// is a membership change like a removal: a call rejoin pinned to the
/// revision from before it must be refused, and the group's revision must
/// move, or clients and call admission never learn the member left.
#[tokio::test]
async fn deleting_a_member_account_changes_the_group_revision_like_a_removal() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, peer, _) = users(&state).await;
    let guest = state.wdb.create_user("Guest_deleted-member", None, "").await.unwrap();
    let group = "group-deleted-member";
    let revision = state
        .wdb
        .create_group(group, "Deleted member", member, &[member, peer, guest])
        .await
        .unwrap();
    state.wdb.delete_user(guest).await.unwrap();
    let after = wabidb::projections::channel_members::ChannelMembersProjection::revision(
        &state.wdb.engine().projection_state(),
        group,
    )
    .unwrap();
    assert!(after > revision, "deleting a member left the group revision at {after}");

    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut client = SocketClient::connect(&app, &jwt(&state, member)).await;
    client.emit("call-initiate", json!({"channelId":group,"rejoin":true,"membershipRevision":revision.to_string(),"requestId":"stale-after-deletion"})).await;
    let denied = client.event("call-error").await;
    assert_eq!(denied["code"], "membership_changed");
    assert_eq!(denied["requestId"], "stale-after-deletion");
}

#[tokio::test]
async fn group_readmission_can_rebuild_empty_runtime_state_without_ringing_members() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, peer, _) = users(&state).await;
    let group = "group-cold-readmission";
    let revision = state
        .wdb
        .create_group(group, "Cold", member, &[member, peer])
        .await
        .unwrap();
    // Durable membership exists, but the newly constructed Socket.IO layer has
    // no ephemeral call roster (the same boundary as a server restart).
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut first = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut second = SocketClient::connect(&app, &jwt(&state, peer)).await;
    first.emit("call-initiate", json!({"channelId":group,"rejoin":true,"membershipRevision":revision.to_string(),"requestId":"first"})).await;
    assert_eq!(
        first.event("group-call-started").await["requestId"],
        "first"
    );
    second
        .emit(
            "join-wabidb-call",
            json!({"channelId":group,"sessionId":format!("channel:{group}")}),
        )
        .await;
    second.event("wabidb-call-denied").await;
    assert!(
        !second.events.iter().any(|e| e[0] == "call-incoming"),
        "recovery is not a new ringing invitation"
    );
    second.emit("call-initiate", json!({"channelId":group,"rejoin":true,"membershipRevision":revision.to_string(),"requestId":"second"})).await;
    assert_eq!(
        second.event("group-call-started").await["established"],
        true
    );
    for client in [&mut first, &mut second] {
        client
            .emit(
                "join-wabidb-call",
                json!({"channelId":group,"sessionId":format!("channel:{group}")}),
            )
            .await;
        client.event("wabidb-call-joined").await;
    }
}

#[tokio::test]
async fn direct_relay_accepts_both_named_peers_with_legacy_ui_channel_hints_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (first_id, second_id, outsider) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let session = format!("dm:user-{first_id}:user-{second_id}");
    for uid in [first_id, second_id, outsider] {
        let mut client = SocketClient::connect(&app, &jwt(&state, uid)).await;
        client.emit("join-wabidb-call", json!({"sessionId":session,"channelId":format!("user-{second_id}"),"requestId":"direct"})).await;
        let event = if uid == outsider {
            "wabidb-call-denied"
        } else {
            "wabidb-call-joined"
        };
        assert_eq!(client.event(event).await["requestId"], "direct");
    }
}

#[tokio::test]
async fn socket_discovery_sync_and_message_mutations_obey_private_membership() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let dm = channel(&state, member, ChannelKind::Dm).await;
    let group = channel(&state, member, ChannelKind::GroupDm).await;
    let public = channel(&state, outsider, ChannelKind::Text).await;
    let message = state
        .wdb
        .send_message(&dm, member, "private canary", false, &[])
        .await
        .unwrap();
    state.session_messages.write().await.insert(
        dm.clone(),
        vec![json!({"id":"live-canary","text":"private live body"})],
    );
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut stranger = SocketClient::connect(&app, &jwt(&state, owner)).await;
    stranger.emit("join", json!("owner")).await;
    let init = stranger.event("init").await;
    let visible = init["channels"].as_array().unwrap();
    assert!(
        visible.iter().all(|c| c["id"] != dm && c["id"] != group),
        "{init}"
    );
    assert!(visible.iter().any(|c| c["id"] == public));
    for id in [&dm, &group] {
        stranger.emit("join-channel", json!(id)).await;
        assert_eq!(stranger.event("join-error").await["error"], "access denied");
    }
    stranger.emit("sync-newer", json!({"channelId":dm})).await;
    assert_eq!(
        stranger.event("sync-error").await["error"],
        "Channel access denied"
    );
    // A permitted channel ID must not authorize a message ID in a different DM.
    for (event, error_event, extra) in [
        ("edit-message", "edit-error", json!({"newText":"stolen"})),
        ("delete-message", "delete-error", json!({})),
        (
            "add-emoji-reaction",
            "reaction-error",
            json!({"emojiId":"x"}),
        ),
        ("toggle-pin-message", "pin-error", json!({})),
    ] {
        let mut payload = extra;
        payload["channelId"] = json!(public);
        payload["messageId"] = json!(message);
        stranger.emit(event, payload).await;
        assert_eq!(
            stranger.event(error_event).await["error"],
            "Message not found in channel",
            "{event}"
        );
    }
    assert_eq!(
        state
            .wdb
            .get_message_typed(&message)
            .await
            .unwrap()
            .unwrap()
            .content,
        "private canary"
    );
    assert!(state.wdb.list_reactions(&message).await.unwrap().is_empty());
    let mut participant = SocketClient::connect(&app, &jwt(&state, member)).await;
    participant
        .emit("sync-newer", json!({"channelId":dm}))
        .await;
    assert_eq!(
        participant.event("sync-newer-result").await["messages"][0]["text"],
        "private live body"
    );
    state.wdb.remove_channel_member(&dm, member).await.unwrap();
    participant
        .emit("sync-newer", json!({"channelId":dm}))
        .await;
    assert_eq!(
        participant.event("sync-error").await["error"],
        "Channel access denied"
    );
}

#[tokio::test]
async fn conversation_events_reach_only_participants_and_legacy_changes_do_not_lie() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, invited, owner) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut creator = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut stranger = SocketClient::connect(&app, &jwt(&state, owner)).await;
    let mut participant = SocketClient::connect(&app, &jwt(&state, invited)).await;
    creator
        .emit(
            "create-group",
            json!({"requestId":uuid::Uuid::new_v4().to_string(), "groupName":"private group canary", "userIds":[format!("user-{invited}")]}),
        )
        .await;
    let created = creator.event("group-created").await;
    let group = created["channelId"].as_str().unwrap();
    assert_eq!(
        participant.event("group-channel-added").await["channelId"],
        group
    );
    stranger.emit("join", json!("owner")).await;
    let init = stranger.event("init").await;
    assert!(init["channels"]
        .as_array()
        .unwrap()
        .iter()
        .all(|c| c["id"] != group));
    assert!(stranger
        .events
        .iter()
        .all(|e| e[0] != "group-channel-added"));
    participant.emit("join", json!("participant")).await;
    let init = participant.event("init").await;
    let view = init["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == group)
        .unwrap();
    assert_eq!(
        view["members"].as_array().unwrap().len(),
        2,
        "reconnect must retain participant IDs"
    );
    creator.event("group-operation-result").await;
    for (event, error, code) in [
        ("leave-group", "group-operation-result", "INVALID_REQUEST"),
        (
            "kick-group-member",
            "group-operation-result",
            "INVALID_REQUEST",
        ),
        (
            "add-group-member",
            "group-operation-result",
            "INVALID_REQUEST",
        ),
        ("update-group-avatar", "avatar-error", "NOT_IMPLEMENTED"),
    ] {
        creator.emit(event, json!({"channelId":group,"userId":format!("user-{owner}"),"targetUserId":format!("user-{invited}"),"avatarUrl":"/uploads/anything"})).await;
        assert_eq!(creator.event(error).await["code"], code, "{event}");
    }
    assert_eq!(
        state.wdb.list_channel_members(group).await.unwrap().len(),
        2
    );
    assert_eq!(
        state.wdb.get_channel(group).await.unwrap().unwrap().name,
        "private group canary"
    );
    let dm = format!("dm-user-{member}-user-{invited}");
    state
        .wdb
        .create_dm_channel(
            &dm,
            "secret DM",
            Some(&[format!("user-{member}"), format!("user-{invited}")]),
            member as i64,
        )
        .await
        .unwrap();
    stranger.emit("delete-dm", json!({"channelId":dm})).await;
    assert_eq!(
        stranger.event("dm-error").await["error"],
        "Channel access denied"
    );
    assert!(state.wdb.get_channel(&dm).await.unwrap().is_some());
    creator.emit("delete-dm", json!({"channelId":dm})).await;
    creator.event("dm-deleted").await;
    // Owner's answer 24: it is deleted for this person only. Nobody else is
    // told, and the other person keeps it.
    for other in [&mut stranger, &mut participant] {
        other.emit("join", json!("someone")).await;
        other.event("init").await;
        assert!(other.events.iter().all(|e| e[0] != "dm-deleted"));
    }
    assert!(state.wdb.get_channel(&dm).await.unwrap().is_some());
}

#[path = "fixtures/group_revocation.rs"]
mod group_revocation;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

#[tokio::test]
async fn nested_workspace_paths_cannot_alias_another_channels_records() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, _) = users(&state).await;
    let private = channel(&state, member, ChannelKind::Dm).await;
    let allowed = channel(&state, outsider, ChannelKind::Text).await;
    let page = state
        .wdb
        .create_wiki_page(&private, "secret", "canary", member, "", "", 0)
        .await
        .unwrap();
    let thread = state
        .wdb
        .create_forum_thread(&private, "canary", member, Some("secret"), None, None)
        .await
        .unwrap();
    let work = state
        .wdb
        .upload_gallery_work(
            &private,
            "secret",
            "canary",
            "/uploads/canary",
            "image/png",
            "",
            false,
            member,
        )
        .await
        .unwrap();
    let incident = state
        .wdb
        .create_incident(&private, "secret", "canary", "low", member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, outsider);
    for (path, payload) in [
        (
            format!("/wiki/{allowed}/pages/{page}"),
            json!({"title":"stolen","body":"overwritten","expectedUpdatedAtMicros":0}),
        ),
        (
            format!("/forum/{allowed}/threads/{thread}/posts/{thread}"),
            json!({"body":"overwritten"}),
        ),
        (
            format!("/gallery/{allowed}/works/{work}"),
            json!({"title":"stolen","caption":"overwritten","category":"","isWip":false}),
        ),
        (
            format!("/incidents/{allowed}/{incident}"),
            json!({"description":"overwritten"}),
        ),
    ] {
        let (status, body) = request(&app, Method::PUT, &path, &token, payload).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}: {body}");
    }
    assert_eq!(
        state
            .wdb
            .get_wiki_page(&private, &page)
            .await
            .unwrap()
            .unwrap()
            .body,
        "canary"
    );
    assert_eq!(
        state
            .wdb
            .get_forum_post(&private, &thread, &thread)
            .await
            .unwrap()
            .unwrap()
            .body,
        "canary"
    );
    assert_eq!(
        state
            .wdb
            .get_gallery_work(&private, &work)
            .await
            .unwrap()
            .unwrap()
            .caption,
        "canary"
    );
    assert_eq!(
        state
            .wdb
            .get_incident(&private, &incident)
            .await
            .unwrap()
            .unwrap()
            .description,
        "canary"
    );
}

#[tokio::test]
async fn dm_identity_uses_persisted_offline_name_and_recipient_specific_payload() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, invited, owner) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut creator = SocketClient::connect(&app, &jwt(&state, member)).await;
    creator
        .emit(
            "create-dm",
            json!({"targetUserId": format!("user-{invited}")}),
        )
        .await;
    let offline = creator.event("dm-created").await;
    assert_eq!(offline["channel"]["otherUser"]["username"], "outsider");
    assert_eq!(
        offline["channel"]["otherUser"]["id"],
        format!("user-{invited}")
    );
    let mut recipient = SocketClient::connect(&app, &jwt(&state, owner)).await;
    creator
        .emit(
            "create-dm",
            json!({"targetUserId": format!("user-{owner}")}),
        )
        .await;
    let online = creator.event("dm-created").await;
    assert_eq!(online["channel"]["otherUser"]["username"], "owner");
    let received = recipient.event("dm-channel-added").await;
    assert_eq!(received["channelId"], online["channelId"]);
    assert_eq!(
        received["channel"]["otherUser"]["id"],
        format!("user-{member}")
    );
    assert_eq!(received["otherUser"]["id"], format!("user-{member}"));
    creator
        .emit("create-dm", json!({"targetUserId": "user-999999999"}))
        .await;
    assert_eq!(
        creator.event("dm-error").await["error"],
        "Target must be an active registered user"
    );
}

#[tokio::test]
async fn dm_retention_change_reaches_only_the_participants() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let dm = channel(&state, member, ChannelKind::Dm).await;
    state
        .wdb
        .add_channel_member(&dm, owner, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut peer = SocketClient::connect(&app, &jwt(&state, owner)).await;
    let mut observer = SocketClient::connect(&app, &jwt(&state, outsider)).await;

    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/channels/{dm}/retention"),
        &jwt(&state, member),
        json!({"retention":"1h"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let update = peer.event("channel-updated").await;
    assert_eq!(update["channelId"], dm);
    assert_eq!(update["autoDeleteAfter"], "1h");

    // Same-socket barrier: anything emitted to the observer before this
    // reply is already queued ahead of the second init.
    observer.emit("join", json!("flush")).await;
    observer.event("init").await;
    assert!(
        !observer
            .events
            .iter()
            .any(|e| e[0] == "channel-updated" && e[1]["channelId"] == dm),
        "a non-participant learned of the DM and its retention: {:?}",
        observer.events
    );
}

#[tokio::test]
async fn exact_retention_loads_before_requests_and_corruption_cannot_change_live_mode() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, _) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Text).await;
    wabi_server::api::retention_policy::set(dir.path().to_str().unwrap(), &room, "live").unwrap();
    let policy_path = dir.path().join("channel_retention.json");
    let original = std::fs::read(&policy_path).unwrap();
    let config = state.config.clone();
    drop(state);
    let state = reopen_server(config.clone()).await;
    assert_eq!(
        state
            .channel_auto_delete_label
            .read()
            .await
            .get(&room)
            .map(String::as_str),
        Some("live")
    );
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (status, body) = request(
        &app,
        Method::POST,
        "/messages",
        &jwt(&state, member),
        json!({"channel_id":room,"content":"startup-live-canary"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(state
        .wdb
        .get_message_typed(body["id"].as_str().unwrap())
        .await
        .unwrap()
        .is_none());
    std::fs::write(&policy_path, b"{broken-policy").unwrap();
    // Use the persisted owner to exercise the mutation after authorization.
    let owner = state.wdb.get_owner_user_id().await.unwrap().unwrap();
    let (status, _) = request(
        &app,
        Method::PUT,
        &format!("/channels/{room}/retention"),
        &jwt(&state, owner),
        json!({"retention":"forever"}),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        state
            .channel_auto_delete_label
            .read()
            .await
            .get(&room)
            .map(String::as_str),
        Some("live")
    );
    assert_eq!(std::fs::read(&policy_path).unwrap(), b"{broken-policy");
    let weak_store = Arc::downgrade(&state.wdb);
    drop(app);
    drop(state);
    // The live send may still have a detached delivery task holding the adapter.
    for _ in 0..100 {
        if weak_store.strong_count() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(
        weak_store.strong_count(),
        0,
        "disposable writer released before restart"
    );
    assert!(AppState::new(config.clone()).await.is_err());
    assert_eq!(std::fs::read(&policy_path).unwrap(), b"{broken-policy");
    std::fs::write(&policy_path, original).unwrap();
    let restored = reopen_server(config).await;
    assert_eq!(
        restored
            .channel_auto_delete_label
            .read()
            .await
            .get(&room)
            .map(String::as_str),
        Some("live")
    );
}

#[tokio::test]
async fn socket_retention_persists_exact_modes_and_ignores_unrelated_updates() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, _, owner) = users(&state).await;
    let room = channel(&state, owner, ChannelKind::Text).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut client = SocketClient::connect(&app, &jwt(&state, owner)).await;
    for mode in ["live", "5s", "forever"] {
        client
            .emit(
                "update-channel-settings",
                json!({"channelId":room,"settings":{"autoDeleteAfter":mode}}),
            )
            .await;
        client.event("channel-settings-updated").await;
        assert_eq!(
            wabi_server::api::retention_policy::label(dir.path().to_str().unwrap(), &room)
                .unwrap()
                .as_deref(),
            Some(mode)
        );
    }
    client
        .emit(
            "update-channel-settings",
            json!({"channelId":room,"settings":{"name":"renamed"}}),
        )
        .await;
    let receipt = client.event("channel-settings-updated").await;
    assert!(receipt.get("autoDeleteAfter").is_none());
    assert!(receipt.get("forceSpoiler").is_none());
    assert_eq!(receipt["name"], "renamed");
    std::fs::write(dir.path().join("channel_retention.json"), b"{broken-policy").unwrap();
    client
        .emit(
            "update-channel-settings",
            json!({"channelId":room,"settings":{"autoDeleteAfter":"live"}}),
        )
        .await;
    client.event("channel-settings-error").await;
    assert_eq!(
        state
            .channel_auto_delete_label
            .read()
            .await
            .get(&room)
            .map(String::as_str),
        Some("forever")
    );
    assert_eq!(
        std::fs::read(dir.path().join("channel_retention.json")).unwrap(),
        b"{broken-policy"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn failed_retention_write_preserves_policy_and_rolls_back_new_channel() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, owner);
    let endpoint = format!("/channels/{room}/retention");
    assert_eq!(
        request(
            &app,
            Method::PUT,
            &endpoint,
            &token,
            json!({"retention":"5s"})
        )
        .await
        .0,
        StatusCode::OK
    );
    let path = dir.path().join("channel_retention.json");
    let original = std::fs::read(&path).unwrap();
    let count = state.wdb.list_channels(None).await.unwrap().len();
    let prior_mirror = state.wdb.get_channel_retention(&room).await.unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
    let update = request(
        &app,
        Method::PUT,
        &endpoint,
        &token,
        json!({"retention":"forever"}),
    )
    .await;
    let create = request(
        &app,
        Method::POST,
        "/channels",
        &token,
        json!({"name":"failed-policy-channel"}),
    )
    .await;
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(update.0, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(create.0, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(std::fs::read(path).unwrap(), original);
    assert_eq!(
        state
            .channel_auto_delete_label
            .read()
            .await
            .get(&room)
            .map(String::as_str),
        Some("5s")
    );
    assert_eq!(
        state.channel_auto_delete_ms.read().await.get(&room),
        Some(&5000)
    );
    assert_eq!(
        state.wdb.get_channel_retention(&room).await.unwrap(),
        prior_mirror
    );
    assert_eq!(state.wdb.list_channels(None).await.unwrap().len(), count);
}

#[tokio::test]
async fn concurrent_retention_updates_leave_disk_and_runtime_in_agreement() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, owner);
    let endpoint = format!("/channels/{room}/retention");
    let (a, b) = tokio::join!(
        request(
            &app,
            Method::PUT,
            &endpoint,
            &token,
            json!({"retention":"5s"})
        ),
        request(
            &app,
            Method::PUT,
            &endpoint,
            &token,
            json!({"retention":"forever"})
        )
    );
    assert_eq!(a.0, StatusCode::OK);
    assert_eq!(b.0, StatusCode::OK);
    let label = wabi_server::api::retention_policy::label(dir.path().to_str().unwrap(), &room)
        .unwrap()
        .unwrap();
    assert_eq!(
        state.channel_auto_delete_label.read().await.get(&room),
        Some(&label)
    );
    assert_eq!(
        state
            .channel_auto_delete_ms
            .read()
            .await
            .get(&room)
            .copied(),
        wabi_server::api::retention_policy::timed_ms(&label)
    );
}

#[tokio::test]
async fn damaged_server_defaults_reject_channel_creation_without_new_state() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_, _, owner) = users(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let count = state.wdb.list_channels(None).await.unwrap().len();
    let path = dir.path().join("server_center.json");
    for bytes in [
        b"{broken".to_vec(),
        serde_json::to_vec(&json!({"privacy": {
            "defaultRetention":"invalid", "privateContentAutomation":false,
            "analyticsMode":"off", "externalProcessing":"none", "reportEvidencePreservation":"none"
        }}))
        .unwrap(),
    ] {
        std::fs::write(&path, &bytes).unwrap();
        let response = request(
            &app,
            Method::POST,
            "/channels",
            &jwt(&state, owner),
            json!({"name":"invalid-default-channel"}),
        )
        .await;
        assert_eq!(response.0, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(state.wdb.list_channels(None).await.unwrap().len(), count);
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}

#[tokio::test]
async fn exact_retention_overrides_stale_database_day_count() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (label, expected) in [
        ("forever", None),
        ("live", None),
        ("7d", Some(7 * 86_400_000_000)),
        ("5s", Some(5_000_000)),
    ] {
        assert_eq!(
            request(
                &app,
                Method::PUT,
                &format!("/channels/{room}/retention"),
                &jwt(&state, owner),
                json!({"retention":label})
            )
            .await
            .0,
            StatusCode::OK
        );
        // Seed an actual compatibility record: the current legacy writer has no
        // projection handler, so invoking it alone would not exercise stale data.
        state.wdb.engine().projection_state().insert(
            "channel_retention",
            room.as_bytes().to_vec(),
            serde_json::to_vec(&wabidb::domain::RetentionPolicy {
                channel_id: room.clone(),
                days: 1,
                set_at_micros: 0,
                set_by_user_id: owner,
            })
            .unwrap(),
            0,
        );
        assert_eq!(
            state
                .wdb
                .get_channel_retention(&room)
                .await
                .unwrap()
                .unwrap()
                .days,
            1
        );
        let _guard = state.retention_policy_lock.write().await;
        assert_eq!(
            wabi_server::api::retention_policy::channel_expiry_micros(&state, &room)
                .await
                .unwrap(),
            expected
        );
    }
}

#[tokio::test]
async fn voice_policy_listener_capacity_and_mute_are_authority_decisions() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let voice = channel(&state, member, ChannelKind::Voice).await;
    state.wdb.add_channel_member(&voice, outsider, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let path = format!("/voice-policy/{voice}");
    let (status, _) = request(&app, Method::PUT, &path, &jwt(&state, member), json!({"entryMode":"listen_only"})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = request(&app, Method::PUT, &path, &jwt(&state, owner), json!({"entryMode":"listen_only","userLimit":1})).await;
    assert_eq!(status, StatusCode::OK);
    let mut first = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut sibling = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut second = SocketClient::connect(&app, &jwt(&state, outsider)).await;
    for device in [&mut first, &mut sibling] {
        device.emit("voice-channel-join", json!({"channelId":voice})).await;
        assert_eq!(device.event("voice-channel-admitted").await["listeningOnly"], true);
    }
    second.emit("voice-channel-join", json!({"channelId":voice,"requestId":"full"})).await;
    let denied = second.event("voice-channel-error").await;
    assert_eq!(denied["code"], "voice_full");
    first.emit("set-voice-transmit-mode", json!({"mode":"all-listening"})).await;
    first.event("voice-transmit-mode-updated").await;
    let mut roster = first.event("voice-channel-state").await;
    // Earlier roster events may precede the current request, so drain until
    // the transmitting-mode callback's full roster is seen.
    for _ in 0..3 {
        if roster["members"].as_array().unwrap().len() == 2 { break; }
        roster = first.event("voice-channel-state").await;
    }
    for participant in roster["members"].as_array().unwrap() {
        assert_eq!(participant["isListeningOnly"], true);
        assert_eq!(participant["transmitMode"], "listening");
    }
    for device in [&mut first, &mut sibling] {
        device.emit("join-wabidb-call", json!({"channelId":voice,"sessionId":format!("channel:{voice}"),"requestId":"listener-relay"})).await;
        device.event("wabidb-call-joined").await;
    }
    first.emit("wabidb-media", json!({"sessionId":format!("channel:{voice}"),"kind":"audio","payload":"POLICY-LISTENER-MUST-NOT-PUBLISH","seq":0})).await;
    first.emit("get-role-definitions", json!(null)).await;
    first.event("role-definitions-updated").await;
    sibling.emit("get-role-definitions", json!(null)).await;
    sibling.event("role-definitions-updated").await;
    assert!(!sibling.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["payload"] == "POLICY-LISTENER-MUST-NOT-PUBLISH"));
    first.emit("voice-channel-leave", json!({"channelId":voice})).await;
    first.event("voice-channel-left").await;
    // The second account is still fenced by its sibling's occupied slot.
    second.emit("voice-channel-subscribe", json!({"channelId":voice})).await;
    assert_eq!(second.event("voice-channel-error").await["code"], "voice_full");
    sibling.emit("voice-channel-leave", json!({"channelId":voice})).await;
    sibling.event("voice-channel-left").await;
    let (status, _) = request(&app, Method::PUT, &path, &jwt(&state, owner), json!({"entryMode":"muted"})).await;
    assert_eq!(status, StatusCode::OK);
    second.emit("voice-channel-join", json!({"channelId":voice})).await;
    let admitted = second.event("voice-channel-admitted").await;
    assert_eq!(admitted["listeningOnly"], false);
    assert_eq!(admitted["mutedOnEntry"], true);
    state.wdb.mute_user(&voice, owner, outsider, i64::MAX).await.unwrap();
    second.emit("voice-self-state", json!({"muted":false})).await;
    // The durable restriction remains authoritative after a self-state event.
    assert!(state.wdb.is_user_muted(&voice, outsider).await.unwrap());
}

/// A listen-only voice policy binds every admission path: a socket admitted
/// by voice-channel-subscribe instead of voice-channel-join is still pinned to
/// "listening" and its channel media is not relayed.
#[tokio::test]
async fn policy_listener_admitted_by_subscribe_cannot_publish_microphone_via_all_listening() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let voice = channel(&state, member, ChannelKind::Voice).await;
    state.wdb.add_channel_member(&voice, outsider, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let (status, _) = request(&app, Method::PUT, &format!("/voice-policy/{voice}"), &jwt(&state, owner), json!({"entryMode":"listen_only"})).await;
    assert_eq!(status, StatusCode::OK);
    let mut listener = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut speaker = SocketClient::connect(&app, &jwt(&state, outsider)).await;
    listener.emit("voice-channel-join", json!({"channelId":voice})).await;
    assert_eq!(listener.event("voice-channel-admitted").await["listeningOnly"], true);
    speaker.emit("voice-channel-subscribe", json!({"channelId":voice})).await;
    assert_eq!(speaker.event("voice-channel-admitted").await["listeningOnly"], true);
    // Drop the admission's roster so the next one is the transmit-mode reply.
    speaker.emit("get-role-definitions", json!(null)).await;
    speaker.event("role-definitions-updated").await;
    speaker.events.clear();
    speaker.emit("set-voice-transmit-mode", json!({"mode":"all-listening"})).await;
    speaker.event("voice-transmit-mode-updated").await;
    let roster = speaker.event("voice-channel-state").await;
    let speaker_id = format!("user-{outsider}");
    let entry = roster["members"].as_array().unwrap().iter()
        .find(|p| p["userId"] == speaker_id.as_str()).cloned()
        .expect("speaker appears in the voice roster");
    assert_eq!(entry["isListeningOnly"], true);
    assert_eq!(entry["transmitMode"], "listening");
    let session = format!("channel:{voice}");
    for device in [&mut listener, &mut speaker] {
        device.emit("join-wabidb-call", json!({"channelId":voice,"sessionId":session,"requestId":"subscribe-relay"})).await;
        device.event("wabidb-call-joined").await;
    }
    speaker.emit("wabidb-media", json!({"sessionId":session,"kind":"audio","payload":"SUBSCRIBE-LISTENER-MUST-NOT-PUBLISH","seq":0})).await;
    speaker.emit("get-role-definitions", json!(null)).await;
    speaker.event("role-definitions-updated").await;
    listener.emit("get-role-definitions", json!(null)).await;
    listener.event("role-definitions-updated").await;
    assert!(!listener.events.iter().any(|event| event[0] == "wabidb-media" && event[1]["payload"] == "SUBSCRIBE-LISTENER-MUST-NOT-PUBLISH"));
    // Leaving the subscription still works for a policy listener.
    listener.events.clear();
    speaker.emit("voice-channel-unsubscribe", json!({"channelId":voice})).await;
    speaker.emit("get-role-definitions", json!(null)).await;
    speaker.event("role-definitions-updated").await;
    // The listener sees a roster for this room that no longer lists the speaker.
    let lists_speaker = |roster: &Value| {
        roster["members"].as_array().unwrap().iter().any(|p| p["userId"] == speaker_id.as_str())
    };
    let mut roster = listener.event("voice-channel-state").await;
    for _ in 0..3 {
        if roster["channelId"] == voice.as_str() && !lists_speaker(&roster) {
            break;
        }
        roster = listener.event("voice-channel-state").await;
    }
    assert_eq!(roster["channelId"], voice.as_str());
    assert!(!lists_speaker(&roster), "unsubscribe removes the policy listener from the roster");
}

#[tokio::test]

async fn album_item_media_metadata_survives_rest_write_and_restart() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, _) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Gallery).await;
    let album = state.wdb.create_album("channel", &room, "Gallery", member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (status, body) = request(&app, Method::POST, &format!("/albums/{album}/items"), &jwt(&state, member),
        json!({"attachmentUrl":"/uploads/pilot.png", "attachmentName":"pilot.png", "attachmentSize":1234, "attachmentMime":"image/png"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["item"]["attachment_size"], 1234);
    assert_eq!(body["item"]["attachment_mime"], "image/png");
    let config = state.config.clone();
    drop(app);
    drop(state);
    let reopened = reopen_server(config).await;
    let items = reopened.wdb.list_items(&album).await.unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].size, Some(1234));
    assert_eq!(items[0].mime.as_deref(), Some("image/png"));
}

/// One role list: a member holds several roles, picks for themselves only the
/// roles marked for it, staff give or take any of them, and a room that needs
/// a role opens for its holders. Staff ranks are not in the list.
#[tokio::test]
async fn listed_roles_are_self_chosen_only_when_marked_and_staff_can_give_any() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (member_token, outsider_token, owner_token) = (jwt(&state, member), jwt(&state, outsider), jwt(&state, owner));
    let banana = format!("community-{}", uuid::Uuid::new_v4());
    let kiwi = format!("community-{}", uuid::Uuid::new_v4());

    let (status, body) = request(&app, Method::PUT, "/server-center/community-roles", &owner_token, json!({
        "expectedRevision": 0,
        "roles": [
            {"id": banana, "name": "Banana Jammers", "description": "", "selfAssignable": true},
            {"id": kiwi, "name": "Kiwi Killers", "description": "", "selfAssignable": false},
        ],
        "channelRoles": { room.clone(): kiwi },
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let revision = body["revision"].as_u64().unwrap();

    // The room needs Kiwi Killers: the member cannot read it yet.
    let read = format!("/messages/{room}");
    assert_eq!(request(&app, Method::GET, &read, &member_token, json!(null)).await.0, StatusCode::FORBIDDEN);

    // Nor does the room appear in the member's room list; the owner's has it.
    let listed = |token: String| {
        let (app, room) = (app.clone(), room.clone());
        async move {
            let (status, body) = request(&app, Method::GET, "/channels", &token, json!(null)).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body.to_string().contains(&room)
        }
    };
    assert!(!listed(member_token.clone()).await, "a room that needs a role is hidden from non-holders");
    assert!(listed(owner_token.clone()).await);

    // Self-choice: the marked role yes, the staff-given role no, a staff rank never.
    let pick = |role_ids: Value, expected: Value| {
        let (app, token) = (app.clone(), member_token.clone());
        async move { request(&app, Method::PUT, "/server-center/reception/roles", &token, json!({"roleIds": role_ids, "expectedRoleIds": expected})).await }
    };
    let (status, body) = pick(json!([kiwi]), json!([])).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    for rank in ["owner", "admin", "mod", "moderator"] {
        assert_eq!(pick(json!([rank]), json!([])).await.0, StatusCode::BAD_REQUEST, "{rank}");
    }
    let (status, body) = pick(json!([banana]), json!([])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(request(&app, Method::GET, &read, &member_token, json!(null)).await.0, StatusCode::FORBIDDEN);

    // Only staff give roles to someone else.
    let give = format!("/server-center/members/{member}/roles");
    let (status, _) = request(&app, Method::PUT, &give, &outsider_token, json!({"roleIds": [kiwi]})).await;
    assert_ne!(status, StatusCode::OK);
    let (status, body) = request(&app, Method::PUT, &give, &owner_token, json!({"roleIds": [banana, kiwi]})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(request(&app, Method::GET, &read, &member_token, json!(null)).await.0, StatusCode::OK);

    // Roles are visible to members: two roles on one person.
    let (status, holders) = request(&app, Method::GET, "/server-center/role-holders", &outsider_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{holders}");
    assert_eq!(holders["holders"][member.to_string()].as_array().unwrap().len(), 2);

    // Dropping every self-chosen role keeps the one staff gave.
    let (status, body) = pick(json!([]), json!([banana, kiwi])).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["myRoleIds"], json!([kiwi]));
    assert_eq!(request(&app, Method::GET, &read, &member_token, json!(null)).await.0, StatusCode::OK);

    // An older admin screen saves the list without the flag: the role stays staff-given.
    let (status, body) = request(&app, Method::PUT, "/server-center/community-roles", &owner_token, json!({
        "expectedRevision": revision,
        "roles": [{"id": banana, "name": "Banana Jammers"}, {"id": kiwi, "name": "Kiwi Killers"}],
        "channelRoles": { room.clone(): kiwi },
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, holders) = request(&app, Method::GET, "/server-center/role-holders", &owner_token, json!(null)).await;
    let flag = |id: &str| holders["roles"].as_array().unwrap().iter().find(|role| role["id"] == id).unwrap()["selfAssignable"].clone();
    assert_eq!(flag(&kiwi), json!(false));
    assert_eq!(flag(&banana), json!(true));

    // A moderator opens the role room without the role, but not an admin-only room.
    let join = format!("/channels/{room}/join");
    assert_eq!(request(&app, Method::POST, &join, &outsider_token, json!(null)).await.0, StatusCode::NOT_FOUND, "not yet staff: a room whose role only staff give is not there for others");
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": outsider,
        "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner})).await.unwrap();
    assert!(listed(outsider_token.clone()).await, "a moderator sees the room that needs a role");
    let (status, body) = request(&app, Method::POST, &join, &outsider_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(request(&app, Method::GET, &read, &outsider_token, json!(null)).await.0, StatusCode::OK);
    let staff_room = channel(&state, owner, ChannelKind::Text).await;
    let (status, body) = request(&app, Method::PUT, &format!("/server-center/channel-gates/{staff_room}"), &owner_token, json!({"minRole": "admin"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let staff_read = format!("/messages/{staff_room}");
    assert_eq!(request(&app, Method::GET, &staff_read, &outsider_token, json!(null)).await.0, StatusCode::NOT_FOUND, "a hidden room is not there");
    assert_eq!(request(&app, Method::GET, &staff_read, &owner_token, json!(null)).await.0, StatusCode::OK);

    // Demoted, the former moderator is out of the role room again.
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": outsider,
        "workspaceId": "default-workspace", "role": "Member", "assignedBy": owner})).await.unwrap();
    assert_eq!(request(&app, Method::GET, &read, &outsider_token, json!(null)).await.0, StatusCode::FORBIDDEN);
    assert!(!listed(outsider_token.clone()).await, "a demoted moderator no longer sees the role room");

    // Staff take the role away: the room closes again.
    let (status, body) = request(&app, Method::PUT, &give, &owner_token, json!({"roleIds": []})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(request(&app, Method::GET, &read, &member_token, json!(null)).await.0, StatusCode::FORBIDDEN);
}

/// Owner's answer 41: the Welcome board names a room behind a role only to people who can open it,
/// and to members who may pick that role themselves. Guests cannot pick roles.
#[tokio::test]
async fn welcome_lists_a_role_room_only_to_people_who_can_open_it_or_pick_its_role() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let moderator = state.wdb.create_user("steady-moderator", None, "x").await.unwrap();
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": moderator,
        "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner})).await.unwrap();
    let guest = state.wdb.create_user("Guest_visitor", None, "").await.unwrap();
    let jam_room = channel(&state, owner, ChannelKind::Text).await;
    let kiwi_room = channel(&state, owner, ChannelKind::Text).await;
    let gone_room = channel(&state, owner, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_token = jwt(&state, owner);
    let banana = format!("community-{}", uuid::Uuid::new_v4());
    let kiwi = format!("community-{}", uuid::Uuid::new_v4());
    let (status, body) = request(&app, Method::PUT, "/server-center/community-roles", &owner_token, json!({
        "expectedRevision": 0,
        "roles": [
            {"id": banana, "name": "Banana Jammers", "description": "", "selfAssignable": true},
            {"id": kiwi, "name": "Kiwi Killers", "description": "", "selfAssignable": false},
        ],
        "channelRoles": { jam_room.clone(): banana, kiwi_room.clone(): kiwi, gone_room.clone(): kiwi },
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let welcome = |token: String| {
        let app = app.clone();
        async move {
            let (status, body) = request(&app, Method::GET, "/server-center/reception", &token, json!(null)).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            assert_eq!(body["roles"].as_array().unwrap().len(), 2);
            body["rooms"].as_array().unwrap().iter()
                .map(|room| room["id"].as_str().unwrap().to_owned()).collect::<HashSet<_>>()
        }
    };
    for person in [member, outsider] {
        let rooms = welcome(jwt(&state, person)).await;
        assert!(rooms.contains(&jam_room), "a member may pick this room's role");
        assert!(!rooms.contains(&kiwi_room), "a member who cannot open the room is not told of it");
    }
    let rooms = welcome(guest_jwt(&state, guest)).await;
    assert!(rooms.is_empty(), "a guest can neither pick a role nor open these rooms: {rooms:?}");
    for staff in [moderator, owner] {
        assert!(welcome(jwt(&state, staff)).await.contains(&kiwi_room), "staff open a role room without the role");
    }

    let give = format!("/server-center/members/{member}/roles");
    let (status, body) = request(&app, Method::PUT, &give, &owner_token, json!({"roleIds": [kiwi]})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(welcome(jwt(&state, member)).await.contains(&kiwi_room));
    assert!(!welcome(jwt(&state, outsider)).await.contains(&kiwi_room));

    // A deleted room keeps its role entry; it is left out and never breaks the board.
    let (status, body) = request(&app, Method::DELETE, &format!("/channels/{gone_room}"), &owner_token, json!(null)).await;
    assert!(status.is_success(), "{status} {body}");
    for person in [owner, moderator, member] {
        assert!(!welcome(jwt(&state, person)).await.contains(&gone_room));
    }
}

/// Role reactions: staff link an emoji on a message to a listed role. Reacting
/// gives the role and opens its room; removing the reaction takes it back.
/// Only self-chosen roles move this way, and never a staff rank.
#[tokio::test]
async fn a_reaction_gives_and_takes_only_a_self_chosen_role() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, owner) = users(&state).await;
    let lobby = channel(&state, member, ChannelKind::Text).await;
    let jam_room = channel(&state, owner, ChannelKind::Text).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let (member_token, outsider_token, owner_token) = (jwt(&state, member), jwt(&state, outsider), jwt(&state, owner));
    let banana = format!("community-{}", uuid::Uuid::new_v4());
    let kiwi = format!("community-{}", uuid::Uuid::new_v4());
    let (status, body) = request(&app, Method::PUT, "/server-center/community-roles", &owner_token, json!({
        "expectedRevision": 0,
        "roles": [
            {"id": banana, "name": "Banana Jammers", "description": "", "selfAssignable": true},
            {"id": kiwi, "name": "Kiwi Killers", "description": "", "selfAssignable": false},
        ],
        "channelRoles": { jam_room.clone(): banana },
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let message = state.wdb.send_message(&lobby, member, "pick your fruit", false, &[]).await.unwrap();
    let rules = format!("/server-center/reaction-roles/{message}");
    let set = |token: String, rules_body: Value| {
        let (app, rules) = (app.clone(), rules.clone());
        async move { request(&app, Method::PUT, &rules, &token, rules_body).await }
    };

    // Only staff set them up, and only for roles members may pick themselves.
    let wanted = json!({"channelId": lobby, "rules": [{"emojiId": "1F34C", "roleId": banana}]});
    assert_ne!(set(member_token.clone(), wanted.clone()).await.0, StatusCode::OK);
    let (status, body) = set(owner_token.clone(), json!({"channelId": lobby, "rules": [{"emojiId": "1F95D", "roleId": kiwi}]})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    for rank in ["owner", "admin", "moderator"] {
        assert_eq!(set(owner_token.clone(), json!({"channelId": lobby, "rules": [{"emojiId": "1F34C", "roleId": rank}]})).await.0, StatusCode::BAD_REQUEST, "{rank}");
    }
    assert_eq!(set(owner_token.clone(), json!({"channelId": lobby, "rules": [{"emojiId": "not an emoji", "roleId": banana}]})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(set(owner_token.clone(), json!({"channelId": jam_room, "rules": [{"emojiId": "1F34C", "roleId": banana}]})).await.0, StatusCode::NOT_FOUND, "the message is in another room");
    let (status, body) = set(owner_token.clone(), wanted).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let holds = |user: u64| {
        let (app, token) = (app.clone(), owner_token.clone());
        async move {
            let (_, body) = request(&app, Method::GET, "/server-center/role-holders", &token, json!(null)).await;
            body["holders"][user.to_string()].as_array().cloned().unwrap_or_default()
        }
    };
    let (_, listing) = request(&app, Method::GET, "/server-center/role-holders", &outsider_token, json!(null)).await;
    assert_eq!(listing["reactionRoles"][&message]["rules"][0]["roleId"], json!(banana), "members see which emoji gives which role");

    let jam_read = format!("/messages/{jam_room}");
    assert_eq!(request(&app, Method::POST, &format!("/channels/{lobby}/join"), &outsider_token, json!(null)).await.0, StatusCode::OK);
    assert_eq!(request(&app, Method::POST, &format!("/channels/{jam_room}/join"), &outsider_token, json!(null)).await.0, StatusCode::FORBIDDEN);
    let mut socket = SocketClient::connect(&app, &outsider_token).await;
    socket.emit("join-channel", json!(lobby)).await;
    socket.event("channel-messages").await;

    // Another emoji on the same message gives nothing.
    socket.emit("add-emoji-reaction", json!({"channelId": lobby, "messageId": message, "emojiId": "1F44D"})).await;
    socket.event("emoji-reaction-added").await;
    assert!(holds(outsider).await.is_empty());

    // The linked emoji gives the role, and the role opens its room.
    socket.emit("add-emoji-reaction", json!({"channelId": lobby, "messageId": message, "emojiId": "1F34C"})).await;
    let granted = socket.event("reaction-role-changed").await;
    assert_eq!(granted, json!({"roleId": banana, "roleName": "Banana Jammers", "granted": true}));
    assert_eq!(holds(outsider).await, vec![json!(banana)]);
    assert_eq!(request(&app, Method::POST, &format!("/channels/{jam_room}/join"), &outsider_token, json!(null)).await.0, StatusCode::OK);
    assert_eq!(request(&app, Method::GET, &jam_read, &outsider_token, json!(null)).await.0, StatusCode::OK);

    // The reaction is still on the message when the room is loaded again.
    socket.emit("join-channel", json!(lobby)).await;
    let reloaded = socket.event("channel-messages").await;
    let loaded = reloaded["messages"].as_array().unwrap().iter().find(|loaded| loaded["id"] == json!(message)).unwrap().clone();
    assert_eq!(loaded["reactions"]["1F34C"], json!([format!("user-{outsider}")]), "{loaded}");
    assert_eq!(loaded["reactions"]["1F44D"], json!([format!("user-{outsider}")]));

    // Removing the reaction takes it back and closes the room.
    socket.emit("remove-emoji-reaction", json!({"channelId": lobby, "messageId": message, "emojiId": "1F34C"})).await;
    assert_eq!(socket.event("reaction-role-changed").await["granted"], json!(false));
    assert!(holds(outsider).await.is_empty());
    assert_eq!(request(&app, Method::GET, &jam_read, &outsider_token, json!(null)).await.0, StatusCode::FORBIDDEN);

    // No reaction ever touched a staff rank.
    assert!(!state.has_role(outsider as i64, "Moderator").await);

    // The role becomes staff-given: its rule is dropped, and reacting gives nothing.
    socket.emit("add-emoji-reaction", json!({"channelId": lobby, "messageId": message, "emojiId": "1F34C"})).await;
    socket.event("reaction-role-changed").await;
    let (status, body) = request(&app, Method::PUT, "/server-center/community-roles", &owner_token, json!({
        "expectedRevision": 1,
        "roles": [
            {"id": banana, "name": "Banana Jammers", "description": "", "selfAssignable": false},
            {"id": kiwi, "name": "Kiwi Killers", "description": "", "selfAssignable": false},
        ],
        "channelRoles": { jam_room.clone(): banana },
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, listing) = request(&app, Method::GET, "/server-center/role-holders", &owner_token, json!(null)).await;
    assert_eq!(listing["reactionRoles"], json!({}));
    // Removing the reaction now leaves the staff-given role alone.
    socket.emit("remove-emoji-reaction", json!({"channelId": lobby, "messageId": message, "emojiId": "1F34C"})).await;
    socket.event("emoji-reaction-removed").await;
    assert_eq!(holds(outsider).await, vec![json!(banana)]);

    // Flipping a role reaction over and over is cut off, and the member is told.
    let (status, body) = request(&app, Method::PUT, "/server-center/community-roles", &owner_token, json!({
        "expectedRevision": 2,
        "roles": [{"id": banana, "name": "Banana Jammers", "description": "", "selfAssignable": true}],
        "channelRoles": {},
    })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = set(owner_token.clone(), json!({"channelId": lobby, "rules": [{"emojiId": "1F34C", "roleId": banana}]})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(&app, Method::PUT, &format!("/server-center/members/{outsider}/roles"), &owner_token, json!({"roleIds": []})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut refused = None;
    for turn in 0..12 {
        let event = if turn % 2 == 0 { "add-emoji-reaction" } else { "remove-emoji-reaction" };
        socket.emit(event, json!({"channelId": lobby, "messageId": message, "emojiId": "1F34C"})).await;
        let outcome = socket.event("reaction-role-changed").await;
        if outcome.get("error").is_some() { refused = Some(outcome); break; }
    }
    assert!(refused.is_some_and(|outcome| outcome["error"].as_str().unwrap().contains("Too many role changes")), "rapid role flipping is refused");
}

/// A conversation's retention is its human participants' choice; a bot a
/// person added to the group cannot change it.
#[tokio::test]
async fn bot_member_cannot_change_conversation_retention() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let group = channel(&state, member, ChannelKind::GroupDm).await;
    state
        .wdb
        .add_channel_member(&group, owner, MemberRole::Member)
        .await
        .unwrap();
    let bot = state
        .wdb
        .create_user("retention_bot", Some("retention_bot"), "dummy-bot-hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    state
        .wdb
        .add_channel_member(&group, bot, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let endpoint = format!("/channels/{group}/retention");
    let (status, body) = request(
        &app,
        Method::PUT,
        &endpoint,
        &jwt(&state, member),
        json!({"retention":"live"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    for label in ["forever", "1m"] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::PUT)
                    .uri(&endpoint)
                    .header("content-type", "application/json")
                    .header("authorization", format!("Bot {token}"))
                    .body(Body::from(json!({"retention":label}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "a bot set retention {label}");
    }
    assert_eq!(
        state
            .channel_auto_delete_label
            .read()
            .await
            .get(&group)
            .map(String::as_str),
        Some("live"),
        "a bot changed the members' retention choice"
    );
    assert_eq!(
        wabi_server::api::retention_policy::label(dir.path().to_str().unwrap(), &group)
            .unwrap()
            .as_deref(),
        Some("live"),
    );

    // The other human participant still decides.
    let (status, body) = request(
        &app,
        Method::PUT,
        &endpoint,
        &jwt(&state, owner),
        json!({"retention":"forever"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        state
            .channel_auto_delete_label
            .read()
            .await
            .get(&group)
            .map(String::as_str),
        Some("forever"),
    );
}

// The first of `names` a socket receives, so a request that should be refused
// fails on the success event it got rather than on a poll timeout.
async fn first_of(client: &mut SocketClient, names: &[&str]) -> (String, Value) {
    for _ in 0..20 {
        if let Some(index) = client.events.iter().position(|e| names.iter().any(|n| e[0] == *n)) {
            let event = client.events.remove(index);
            return (event[0].as_str().unwrap().to_string(), event[1].clone());
        }
        let batch = SocketClient::transport(&client.app, Method::GET, &client.path(), String::new()).await;
        for packet in batch.split('\u{1e}') {
            if let Some(payload) = packet.strip_prefix("42") {
                client.events.push(serde_json::from_str(payload).unwrap());
            } else if packet == "2" {
                SocketClient::transport(&client.app, Method::POST, &client.path(), "3".into()).await;
            }
        }
    }
    panic!("none of {names:?}");
}

async fn ranked_text_room(state: &AppState) -> (String, [u64; 6]) {
    let mut ids = Vec::new();
    for name in ["owner", "admin-a", "admin-b", "mod-m", "mod-n", "member-u"] {
        ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
    }
    state.wdb.claim_owner(ids[0]).await.unwrap();
    *state.owner_user_id.write().await = Some(ids[0] as i64);
    for (id, role) in [(ids[1], "Admin"), (ids[2], "Admin"), (ids[3], "Moderator"), (ids[4], "Moderator")] {
        state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": id,
            "workspaceId": "default-workspace", "role": role, "assignedBy": ids[0]})).await.unwrap();
    }
    let room = channel(state, ids[0], ChannelKind::Text).await;
    for id in &ids[1..] {
        state.wdb.add_channel_member(&room, *id, MemberRole::Member).await.unwrap();
    }
    (room, [ids[0], ids[1], ids[2], ids[3], ids[4], ids[5]])
}

#[tokio::test]
async fn moderation_delete_reaches_only_authors_of_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (room, [owner, admin_a, admin_b, mod_m, mod_n, member_u]) = ranked_text_room(&state).await;
    assert!(state.has_role(mod_m as i64, "Moderator").await && !state.is_admin(mod_m as i64).await);
    assert!(state.is_admin(admin_a as i64).await && !state.is_owner(admin_a as i64).await);
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut post = |author: u64, text: &'static str| {
        let state = state.clone();
        let room = room.clone();
        async move { state.wdb.send_message(&room, author, text, false, &[]).await.unwrap() }
    };
    let by_owner = post(owner, "owner").await;
    let by_a = post(admin_a, "admin a").await;
    let by_b = post(admin_b, "admin b").await;
    let by_m = post(mod_m, "mod m").await;
    let by_n = post(mod_n, "mod n").await;
    let by_u = post(member_u, "member u").await;
    let by_u_own = post(member_u, "member u own").await;

    let mut observer = SocketClient::connect(&app, &jwt(&state, member_u)).await;
    observer.emit("join-channel", json!(room)).await;
    observer.event("channel-messages").await;
    let mut clients = std::collections::HashMap::new();
    for actor in [owner, admin_a, mod_m] {
        clients.insert(actor, SocketClient::connect(&app, &jwt(&state, actor)).await);
    }

    let present = |id: String| {
        let state = state.clone();
        async move {
            let message = state.wdb.get_message_typed(&id).await.unwrap().unwrap();
            !message.is_deleted
        }
    };
    for (actor, message) in [(mod_m, &by_owner), (mod_m, &by_a), (mod_m, &by_n), (admin_a, &by_owner), (admin_a, &by_b)] {
        let client = clients.get_mut(&actor).unwrap();
        client.emit("delete-message", json!({"channelId": room, "messageId": message})).await;
        let (name, error) = first_of(client, &["delete-error", "message-deleted"]).await;
        assert_eq!(name, "delete-error", "{actor} deleted {message}: {error}");
        assert_eq!(error["messageId"], json!(message));
        assert_eq!(error["code"], "rank", "{actor} deleting {message}: {error}");
        assert!(present(message.clone()).await, "{actor} must not delete {message}");
    }

    async fn deleted(client: &mut SocketClient, room: &str, message: &str) {
        client.emit("delete-message", json!({"channelId": room, "messageId": message})).await;
        loop {
            if client.event("message-deleted").await["messageId"] == json!(message) {
                return;
            }
        }
    }
    deleted(clients.get_mut(&mod_m).unwrap(), &room, &by_u).await;
    deleted(clients.get_mut(&admin_a).unwrap(), &room, &by_m).await;
    deleted(clients.get_mut(&owner).unwrap(), &room, &by_a).await;
    for message in [&by_u, &by_m, &by_a] {
        assert!(!present(message.clone()).await, "{message} should be deleted");
    }
    for message in [&by_owner, &by_b, &by_n] {
        assert!(present(message.clone()).await);
    }
    // The author's own delete is the last broadcast; every refused delete
    // came earlier on the same room, so none of them may have reached it.
    deleted(&mut observer, &room, &by_u_own).await;
    let broadcast: Vec<Value> = observer.events.iter().filter(|e| e[0] == "message-deleted").map(|e| e[1]["messageId"].clone()).collect();
    for message in [&by_owner, &by_b, &by_n] {
        assert!(!broadcast.contains(&json!(message)), "refused delete of {message} was broadcast");
    }
}

// A live_ message exists only in the session cache, so its author must come
// from the cached `userId` (`user-<id>` from socket sends, the bare id from
// REST). One that does not parse is left to the owner.
#[tokio::test]
async fn moderation_delete_of_live_messages_resolves_authors_from_the_session_cache() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (room, [owner, admin_a, _, mod_m, _, member_u]) = ranked_text_room(&state).await;
    state.session_messages.write().await.insert(room.clone(), vec![
        json!({"id": "live_admin", "userId": format!("user-{admin_a}")}),
        json!({"id": "live_owner", "userId": owner.to_string()}),
        json!({"id": "live_ghost", "userId": "ghost"}),
        json!({"id": "live_member", "userId": format!("user-{member_u}")}),
    ]);
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let cached = |id: &'static str| {
        let state = state.clone();
        let room = room.clone();
        async move { state.session_messages.read().await[&room].iter().any(|m| m["id"] == id) }
    };
    let mut m = SocketClient::connect(&app, &jwt(&state, mod_m)).await;
    let mut a = SocketClient::connect(&app, &jwt(&state, admin_a)).await;
    for (by_mod, id) in [(true, "live_admin"), (true, "live_owner"), (false, "live_ghost")] {
        let client = if by_mod { &mut m } else { &mut a };
        client.emit("delete-message", json!({"channelId": room, "messageId": id})).await;
        let (name, error) = first_of(client, &["delete-error", "message-deleted"]).await;
        assert_eq!(name, "delete-error", "{id}: {error}");
        assert_eq!(error["code"], "rank", "{id}: {error}");
        assert!(cached(id).await, "{id} must stay cached");
    }
    m.emit("delete-message", json!({"channelId": room, "messageId": "live_member"})).await;
    let (name, event) = first_of(&mut m, &["delete-error", "message-deleted"]).await;
    assert_eq!(name, "message-deleted", "{event}");
    assert!(!cached("live_member").await);
    let mut o = SocketClient::connect(&app, &jwt(&state, owner)).await;
    o.emit("delete-message", json!({"channelId": room, "messageId": "live_ghost"})).await;
    let (name, event) = first_of(&mut o, &["delete-error", "message-deleted"]).await;
    assert_eq!(name, "message-deleted", "{event}");
    assert!(!cached("live_ghost").await);
    assert!(cached("live_admin").await && cached("live_owner").await);
}

#[tokio::test]
async fn only_the_owner_clears_a_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (room, [owner, admin_a, _, _, _, member_u]) = ranked_text_room(&state).await;
    let first = state.wdb.send_message(&room, owner, "owner history", false, &[]).await.unwrap();
    let second = state.wdb.send_message(&room, owner, "more owner history", false, &[]).await.unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut observer = SocketClient::connect(&app, &jwt(&state, member_u)).await;
    observer.emit("join-channel", json!(room)).await;
    observer.event("channel-messages").await;
    let mut admin = SocketClient::connect(&app, &jwt(&state, admin_a)).await;
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, owner)).await;

    admin.emit("clear-channel-messages", json!({"channelId": room})).await;
    let (name, error) = first_of(&mut admin, &["clear-channel-error", "channel-messages-cleared"]).await;
    assert_eq!(name, "clear-channel-error", "a non-owner admin cleared the channel: {error}");
    assert_eq!(error["channelId"], json!(room));
    assert!(error["error"].as_str().unwrap().contains("owner"), "{error}");
    assert_eq!(state.wdb.list_messages_typed(&room, 100).await.unwrap().len(), 2);

    // A later broadcast on the same room marks that nothing came before it.
    owner_client.emit("delete-message", json!({"channelId": room, "messageId": second})).await;
    owner_client.event("message-deleted").await;
    loop {
        if observer.event("message-deleted").await["messageId"] == json!(second) {
            break;
        }
    }
    assert!(observer.events.iter().all(|e| e[0] != "channel-messages-cleared"));
    assert!(!state.wdb.get_message_typed(&first).await.unwrap().unwrap().is_deleted);
}

#[tokio::test]
async fn pinning_needs_strictly_higher_rank_outside_conversations() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (room, [owner, admin_a, admin_b, _, _, member_u]) = ranked_text_room(&state).await;
    let post = |room: String, author: u64, text: &'static str| {
        let state = state.clone();
        async move { state.wdb.send_message(&room, author, text, false, &[]).await.unwrap() }
    };
    let by_owner = post(room.clone(), owner, "owner").await;
    let by_a = post(room.clone(), admin_a, "admin a").await;
    let by_b = post(room.clone(), admin_b, "admin b").await;
    let by_u = post(room.clone(), member_u, "member u").await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut observer = SocketClient::connect(&app, &jwt(&state, member_u)).await;
    observer.emit("join-channel", json!(room)).await;
    observer.event("channel-messages").await;
    let mut admin = SocketClient::connect(&app, &jwt(&state, admin_a)).await;
    let mut owner_client = SocketClient::connect(&app, &jwt(&state, owner)).await;
    // In the room, so an accepted pin reaches the actor as the broadcast.
    for client in [&mut admin, &mut owner_client] {
        client.emit("join-channel", json!(room)).await;
        client.event("channel-messages").await;
    }

    for message in [&by_owner, &by_b] {
        admin.emit("toggle-pin-message", json!({"channelId": room, "messageId": message})).await;
        let (name, error) = first_of(&mut admin, &["pin-error", "message-pinned"]).await;
        assert_eq!(name, "pin-error", "a non-owner admin pinned {message}: {error}");
        assert_eq!(error["messageId"], json!(message));
        assert_eq!(error["code"], "rank", "{error}");
    }

    async fn pinned(client: &mut SocketClient, room: &str, message: &str) {
        client.emit("toggle-pin-message", json!({"channelId": room, "messageId": message})).await;
        loop {
            let (name, event) = first_of(client, &["pin-error", "message-pinned"]).await;
            assert_eq!(name, "message-pinned", "pin of {message} refused: {event}");
            if event["messageId"] == json!(message) {
                return;
            }
        }
    }
    pinned(&mut admin, &room, &by_u).await;
    pinned(&mut owner_client, &room, &by_a).await;
    pinned(&mut admin, &room, &by_a).await;
    // The owner's pin of the owner's message is the last broadcast; no
    // refused pin reached the room before it.
    owner_client.emit("toggle-pin-message", json!({"channelId": room, "messageId": by_owner})).await;
    let mut broadcast = Vec::new();
    loop {
        let (name, event) = first_of(&mut observer, &["pin-error", "message-pinned"]).await;
        assert_eq!(name, "message-pinned", "{event}");
        broadcast.push(event["messageId"].clone());
        if event["messageId"] == json!(by_owner) {
            break;
        }
    }
    assert!(!broadcast.contains(&json!(by_b)), "a refused pin of {by_b} was broadcast");
    assert_eq!(broadcast.iter().filter(|id| **id == json!(by_owner)).count(), 1, "a refused pin of {by_owner} was broadcast");

    // Inside a group the rank comparison does not apply: pinning there is
    // unchanged until the owner decides who may pin in a conversation.
    let group = "group-ranked-pins";
    state.wdb.create_group(group, "ranked pins", owner, &[owner, admin_a, member_u]).await.unwrap();
    let in_group = post(group.to_string(), owner, "owner in group").await;
    admin.emit("join-channel", json!(group)).await;
    admin.event("channel-messages").await;
    pinned(&mut admin, group, &in_group).await;
}

/// 1:1 DM ids are deterministic and account ids are listed, so an outsider
/// must get the same answer for someone else's DM as for one that does not exist.
#[tokio::test]
async fn outsiders_cannot_tell_an_existing_dm_from_a_missing_one() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, invited) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let existing = format!("dm-user-{member}-user-{invited}");
    state
        .wdb
        .create_dm_channel(
            &existing,
            "secret DM",
            Some(&[format!("user-{member}"), format!("user-{invited}")]),
            member as i64,
        )
        .await
        .unwrap();
    let missing = format!("dm-user-{member}-user-{outsider}");
    let token = jwt(&state, outsider);
    for (method, template) in [
        (Method::GET, "/channels/{}"),
        (Method::GET, "/messages/{}"),
        (Method::GET, "/channels/{}/retention"),
        (Method::POST, "/channels/{}/join"),
        (Method::PUT, "/channels/{}/retention"),
    ] {
        let (existing_status, existing_body) = request(
            &app,
            method.clone(),
            &template.replace("{}", &existing),
            &token,
            json!({"retention":"forever"}),
        )
        .await;
        let (missing_status, missing_body) = request(
            &app,
            method.clone(),
            &template.replace("{}", &missing),
            &token,
            json!({"retention":"forever"}),
        )
        .await;
        assert_eq!(existing_status, StatusCode::FORBIDDEN, "{method} {template}: {existing_body}");
        assert_eq!(
            (missing_status, &missing_body["error"]),
            (existing_status, &existing_body["error"]),
            "{method} {template} tells an existing DM from a missing one"
        );
    }
    assert!(state.wdb.get_channel(&missing).await.unwrap().is_none());
    assert_eq!(
        state.channel_auto_delete_label.read().await.get(&existing),
        None,
        "a refused retention write changed the DM"
    );

    let mut socket = SocketClient::connect(&app, &token).await;
    socket.emit("delete-dm", json!({"channelId": existing})).await;
    let existing_error = socket.event("dm-error").await;
    socket.emit("delete-dm", json!({"channelId": missing})).await;
    let missing_error = socket.event("dm-error").await;
    assert_eq!(existing_error["error"], "Channel access denied");
    assert_eq!(missing_error["error"], existing_error["error"]);
    assert!(state.wdb.get_channel(&existing).await.unwrap().is_some());

    // Ordinary channels keep their not-found answer.
    let (status, body) = request(&app, Method::GET, "/channels/no-such-channel", &token, json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

/// Retention changes every participant's storage, so it is a write a timeout
/// stops, while the timed-out member can still read it.
#[tokio::test]
async fn timed_out_member_cannot_change_conversation_retention() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let group = channel(&state, member, ChannelKind::GroupDm).await;
    state
        .wdb
        .add_channel_member(&group, owner, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let endpoint = format!("/channels/{group}/retention");
    let (status, body) = request(&app, Method::PUT, &endpoint, &jwt(&state, owner), json!({"retention":"live"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&group, member as i64, "timeout", Some(until))
        .await
        .unwrap();
    for label in ["forever", "1m"] {
        let (status, body) = request(&app, Method::PUT, &endpoint, &jwt(&state, member), json!({"retention":label})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "a timed-out member set retention {label}: {body}");
        assert!(body["error"].as_str().unwrap_or_default().contains("timed out"), "{body}");
    }
    assert_eq!(
        wabi_server::api::retention_policy::label(dir.path().to_str().unwrap(), &group)
            .unwrap()
            .as_deref(),
        Some("live"),
    );
    assert_eq!(
        state.channel_auto_delete_label.read().await.get(&group).map(String::as_str),
        Some("live"),
    );
    let (status, body) = request(&app, Method::GET, &endpoint, &jwt(&state, member), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(&app, Method::PUT, &endpoint, &jwt(&state, owner), json!({"retention":"forever"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// Deleting a DM removes it and its shared notes for both people; a timeout
/// stops it as it stops deleting a single note.
#[tokio::test]
async fn timed_out_dm_participant_cannot_delete_the_dm() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, invited) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let dm = format!("dm-user-{member}-user-{invited}");
    state
        .wdb
        .create_dm_channel(
            &dm,
            "secret DM",
            Some(&[format!("user-{member}"), format!("user-{invited}")]),
            member as i64,
        )
        .await
        .unwrap();
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&dm, member as i64, "timeout", Some(until))
        .await
        .unwrap();
    let mut timed_out = SocketClient::connect(&app, &jwt(&state, member)).await;
    let mut peer = SocketClient::connect(&app, &jwt(&state, invited)).await;
    timed_out.emit("delete-dm", json!({"channelId": dm})).await;
    let (name, event) = first_of(&mut timed_out, &["dm-error", "dm-deleted"]).await;
    assert_eq!(name, "dm-error", "a timed-out participant deleted the DM: {event}");
    assert!(event["error"].as_str().unwrap().contains("timed out"), "{event}");
    assert!(state.wdb.get_channel(&dm).await.unwrap().is_some());
    assert!(peer.events.iter().all(|e| e[0] != "dm-deleted"));

    peer.emit("delete-dm", json!({"channelId": dm})).await;
    let (name, event) = first_of(&mut peer, &["dm-error", "dm-deleted"]).await;
    assert_eq!(name, "dm-deleted", "{event}");
    // Owner's answer 24: a delete is for the person's own list, so the DM is
    // gone for the peer and stays for the other person.
    let reach = |uid: u64| {
        let (state, dm) = (state.clone(), dm.clone());
        async move { wabi_server::channel_access::require_access(&state, uid as i64, &dm).await.is_ok() }
    };
    assert!(!reach(invited).await && reach(member).await);
}

/// Owner's answer 24: messages whose retention ran out never come back when a
/// deleted DM is opened again. Reopening a DM that was never deleted goes
/// through the `existing` path, which create-dm does not sweep.
#[tokio::test]
async fn expired_messages_do_not_return_when_a_deleted_dm_is_reopened() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, invited) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let dm = format!("dm-user-{member}-user-{invited}");
    state
        .wdb
        .create_dm_channel(
            &dm,
            "timed DM",
            Some(&[format!("user-{member}"), format!("user-{invited}")]),
            member as i64,
        )
        .await
        .unwrap();
    wabi_server::api::retention_policy::set(&state.config.data_dir, &dm, "5s").unwrap();
    state.channel_auto_delete_label.write().await.insert(dm.clone(), "5s".into());
    state.channel_auto_delete_ms.write().await.insert(dm.clone(), 5_000);
    let expired = state.wdb.send_message(&dm, member, "expired canary", false, &[]).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
    let fresh = state.wdb.send_message(&dm, member, "fresh message", false, &[]).await.unwrap();
    let is_deleted = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_message_typed(&id).await.unwrap().unwrap().is_deleted }
    };

    // Twin: an existing DM is reopened without a sweep (the reaper covers it).
    let mut client = SocketClient::connect(&app, &jwt(&state, member)).await;
    client.emit("create-dm", json!({"targetUserId": format!("user-{invited}")})).await;
    let (name, event) = first_of(&mut client, &["dm-error", "dm-created"]).await;
    assert_eq!(name, "dm-created", "{event}");
    assert!(!is_deleted(expired.clone()).await, "create-dm swept a DM that was never deleted");

    state.wdb.delete_channel(&dm, member).await.unwrap();
    assert!(state.wdb.get_channel(&dm).await.unwrap().is_none());

    client.emit("create-dm", json!({"targetUserId": format!("user-{invited}")})).await;
    let (name, event) = first_of(&mut client, &["dm-error", "dm-created"]).await;
    assert_eq!(name, "dm-created", "{event}");
    assert_eq!(event["channelId"], json!(dm));
    client.emit("load-history", json!({"channelId": dm, "limit": 50})).await;
    let (name, loaded) = first_of(&mut client, &["history-error", "history-loaded"]).await;
    assert_eq!(name, "history-loaded", "{loaded}");
    let ids: Vec<&Value> = loaded["messages"].as_array().unwrap().iter().map(|m| &m["id"]).collect();
    assert!(!ids.contains(&&json!(expired)), "an expired message came back on reopen: {loaded}");
    assert!(ids.contains(&&json!(fresh)), "{loaded}");
    assert!(is_deleted(expired).await, "the expired message was not deleted on the server");
    assert!(!is_deleted(fresh).await);
}

/// Server rank gives no power inside a DM, so the admin-only channel delete
/// and channel-gate routes must not tell an existing DM from a missing one.
#[tokio::test]
async fn admins_cannot_tell_an_existing_dm_from_a_missing_one() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, admin, owner) = users(&state).await;
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner}),
        )
        .await
        .unwrap();
    assert!(state.is_admin(admin as i64).await);
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let existing = format!("dm-user-{member}-user-{owner}");
    state
        .wdb
        .create_dm_channel(
            &existing,
            "secret DM",
            Some(&[format!("user-{member}"), format!("user-{owner}")]),
            member as i64,
        )
        .await
        .unwrap();
    let missing = format!("dm-user-{member}-user-{admin}");
    let token = jwt(&state, admin);
    // Owner's answer 47: with the switch off an admin's delete stops before
    // the conversation check, with it on it goes through that check. Neither
    // may tell the two DMs apart.
    let policies = dir.path().join("admin_policies.json");
    let mut stored: serde_json::Value = serde_json::from_slice(&std::fs::read(&policies).unwrap()).unwrap();
    for (method, template, body, admins_may_delete) in [
        (Method::DELETE, "/channels/{}", json!(null), false),
        (Method::DELETE, "/channels/{}", json!(null), true),
        (Method::PUT, "/server-center/channel-gates/{}", json!({"minRole": null}), true),
    ] {
        stored["channel_deletion"] = json!({"adminsMayDelete": admins_may_delete});
        std::fs::write(&policies, stored.to_string()).unwrap();
        let (existing_status, existing_body) =
            request(&app, method.clone(), &template.replace("{}", &existing), &token, body.clone()).await;
        let (missing_status, missing_body) =
            request(&app, method.clone(), &template.replace("{}", &missing), &token, body).await;
        assert_ne!(existing_status, StatusCode::OK, "{method} {template}: {existing_body}");
        assert_eq!(
            (missing_status, &missing_body["error"]),
            (existing_status, &existing_body["error"]),
            "{method} {template} tells an existing DM from a missing one"
        );
    }
    assert!(state.wdb.get_channel(&existing).await.unwrap().is_some());
    assert!(state.wdb.get_channel(&missing).await.unwrap().is_none());

    // Ordinary missing channels keep their idempotent delete and not-found gate.
    let (status, body) = request(&app, Method::DELETE, "/channels/no-such-channel", &token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(
        &app,
        Method::PUT,
        "/server-center/channel-gates/no-such-channel",
        &token,
        json!({"minRole": null}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

/// Rooms are made, renamed and removed by admins: a member's create, rename
/// and delete are each refused and the room list is unchanged; the owner's
/// rename of the same room succeeds.
#[tokio::test]
async fn non_admin_cannot_create_rename_or_delete_a_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _outsider, owner) = users(&state).await;
    let room = channel(&state, owner, ChannelKind::Text).await;
    // The member can open the room, so only the admin check refuses its writes.
    state.wdb.add_channel_member(&room, member, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let member_token = jwt(&state, member);
    let before = state.wdb.list_channels(None).await.unwrap().len();
    let path = format!("/channels/{room}");

    for (method, path, body, error) in [
        (Method::POST, "/channels", json!({"name": "forged", "channel_type": "text"}), "only admins can create channels"),
        (Method::PATCH, path.as_str(), json!({"name": "renamed"}), "only admins can update channels"),
        (Method::DELETE, path.as_str(), json!(null), "only admins can delete channels"),
    ] {
        let (status, body) = request(&app, method.clone(), path, &member_token, body).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}: {body}");
        assert_eq!(body["error"], error, "{method} {path}");
    }
    let channels = state.wdb.list_channels(None).await.unwrap();
    assert_eq!(channels.len(), before, "a refused request changed the room list");
    assert!(!channels.iter().any(|c| c.name == "forged"), "a member created a room");
    let stored = state.wdb.get_channel(&room).await.unwrap().expect("a member deleted the room");
    assert_eq!(stored.name, "private canary", "a member renamed the room");

    let (status, body) = request(&app, Method::PATCH, &path, &jwt(&state, owner), json!({"name": "renamed"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(state.wdb.get_channel(&room).await.unwrap().unwrap().name, "renamed");
}

/// A room gate is an admin setting: a member and a moderator are refused, no
/// gate is stored and the member still joins; the owner sets the gate.
#[tokio::test]
async fn only_admins_set_a_room_gate() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, moderator, owner) = users(&state).await;
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": moderator,
        "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner})).await.unwrap();
    let room = channel(&state, owner, ChannelKind::Text).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_token = jwt(&state, owner);
    let gate = format!("/server-center/channel-gates/{room}");

    for (label, actor) in [("member", member), ("moderator", moderator)] {
        let (status, body) = request(&app, Method::PUT, &gate, &jwt(&state, actor), json!({"minRole": "admin"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{label}: {body}");
        assert_eq!(body["error"], "Admin access required", "{label}");
    }
    let (status, gates) = request(&app, Method::GET, "/server-center/channel-gates", &owner_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{gates}");
    assert!(gates["minRoles"].get(&room).is_none(), "a refused gate was stored: {gates}");
    let (status, body) = request(&app, Method::POST, &format!("/channels/{room}/join"), &jwt(&state, member), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = request(&app, Method::PUT, &gate, &owner_token, json!({"minRole": "admin"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["minRole"], "admin");
}

/// Raid posture, community rules and the community role list are admin
/// settings: a member's save of each is refused and the stored values are
/// unchanged; the owner turns raid posture on.
#[tokio::test]
async fn non_admin_cannot_change_raid_posture_rules_or_community_roles() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _outsider, owner) = users(&state).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_token = jwt(&state, owner);
    let member_token = jwt(&state, member);
    let (status, body) = request(&app, Method::PUT, "/server-center/rules", &owner_token,
        json!({"text": "be kind", "requireAckBeforePosting": false, "materialChange": true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rules_before = request(&app, Method::GET, "/server-center/rules", &owner_token, json!(null)).await.1["rules"].clone();
    assert_eq!(rules_before["text"], "be kind", "{rules_before}");
    let (status, roles_before) = request(&app, Method::GET, "/server-center/community-roles", &owner_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{roles_before}");

    for (path, body) in [
        ("/server-center/raid-mode", json!({"minutes": 30})),
        ("/server-center/rules", json!({"text": "forged", "requireAckBeforePosting": false, "materialChange": true})),
        ("/server-center/community-roles", json!({"expectedRevision": 0, "roles": [], "channelRoles": {}})),
    ] {
        let (status, body) = request(&app, Method::PUT, path, &member_token, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {body}");
        assert_eq!(body["error"], "Admin access required", "{path}");
    }
    let (status, raid) = request(&app, Method::GET, "/server-center/raid-mode", &owner_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{raid}");
    assert_eq!(raid["active"], false, "a member turned raid posture on: {raid}");
    let rules = request(&app, Method::GET, "/server-center/rules", &owner_token, json!(null)).await.1["rules"].clone();
    assert_eq!(rules, rules_before, "a member changed the rules");
    let roles = request(&app, Method::GET, "/server-center/community-roles", &owner_token, json!(null)).await.1;
    assert_eq!(roles["revision"], roles_before["revision"], "a member changed the role list: {roles}");

    let (status, body) = request(&app, Method::PUT, "/server-center/raid-mode", &owner_token, json!({"minutes": 30})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["active"], true);
}

/// The ban list is for staff: a member is refused, a moderator reads it.
#[tokio::test]
async fn ban_list_is_staff_only() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, moderator, owner) = users(&state).await;
    state.wdb.ingest_event("rbac", "assign_role", &json!({"userId": moderator,
        "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner})).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());

    let (status, body) = request(&app, Method::GET, "/server-center/bans", &jwt(&state, member), json!(null)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "Staff access required");
    assert!(body.get("userIds").is_none(), "a member read the ban list: {body}");

    let (status, body) = request(&app, Method::GET, "/server-center/bans", &jwt(&state, moderator), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["userIds"].is_array(), "{body}");
}

/// A guest session cannot change voice policy even when it carries an admin
/// account's id; the same account's ordinary session can.
#[tokio::test]
async fn guest_session_of_an_admin_account_cannot_change_voice_policy() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _outsider, owner) = users(&state).await;
    let voice = channel(&state, member, ChannelKind::Voice).await;
    state.wdb.add_channel_member(&voice, owner, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_token = jwt(&state, owner);
    let now = chrono::Utc::now().timestamp();
    let guest_token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: owner.to_string(),
            username: format!("user-{owner}"),
            is_guest: true,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    let path = format!("/voice-policy/{voice}");
    let (status, before) = request(&app, Method::GET, &path, &owner_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{before}");

    let (status, body) = request(&app, Method::PUT, &path, &guest_token, json!({"entryMode": "listen_only"})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert_eq!(body["error"], "only admins can change voice policy");
    let (status, after) = request(&app, Method::GET, &path, &owner_token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{after}");
    assert_eq!(after["voiceSettings"], before["voiceSettings"], "a guest session changed voice policy");

    let (status, body) = request(&app, Method::PUT, &path, &owner_token, json!({"entryMode": "listen_only"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_ne!(body["voiceSettings"], before["voiceSettings"], "{body}");
}

#[tokio::test]
async fn ordinary_member_cannot_pin_a_message() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _, owner) = users(&state).await;
    let room = channel(&state, member, ChannelKind::Text).await;
    state.wdb.add_channel_member(&room, owner, MemberRole::Member).await.unwrap();
    let by_owner = state.wdb.send_message(&room, owner, "owner", false, &[]).await.unwrap();
    let by_member = state.wdb.send_message(&room, member, "member", false, &[]).await.unwrap();
    state.session_messages.write().await.insert(room.clone(), vec![
        json!({"id": by_owner, "userId": format!("user-{owner}")}),
        json!({"id": by_member, "userId": format!("user-{member}")}),
    ]);
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut actor = SocketClient::connect(&app, &jwt(&state, member)).await;
    actor.emit("join-channel", json!(room)).await;
    actor.event("channel-messages").await;
    let pinned = |id: String| {
        let state = state.clone();
        let room = room.clone();
        async move {
            state.session_messages.read().await[&room].iter()
                .find(|m| m["id"] == json!(id)).unwrap()["isPinned"].as_bool().unwrap_or(false)
        }
    };
    // Not another account's message, and not the member's own either.
    for message in [&by_owner, &by_member] {
        actor.emit("toggle-pin-message", json!({"channelId": room, "messageId": message})).await;
        let (name, error) = first_of(&mut actor, &["pin-error", "message-pinned"]).await;
        assert_eq!(name, "pin-error", "a member pinned {message}: {error}");
        assert_eq!(error["messageId"], json!(message));
        assert_eq!(error["error"], "Only the server owner or an admin can pin messages");
        assert!(!pinned(message.clone()).await, "{message} was pinned");
    }

    let owner_client = SocketClient::connect(&app, &jwt(&state, owner)).await;
    owner_client.emit("toggle-pin-message", json!({"channelId": room, "messageId": by_member})).await;
    // The first pin the room hears is the owner's, and it pins rather than
    // undoing an earlier refused toggle.
    let (name, event) = first_of(&mut actor, &["pin-error", "message-pinned"]).await;
    assert_eq!(name, "message-pinned", "{event}");
    assert_eq!(event["messageId"], json!(by_member));
    assert_eq!(event["isPinned"], true);
    assert!(pinned(by_member.clone()).await);
    assert!(!pinned(by_owner.clone()).await);
}

// The server owner holds no rank inside a group it is not in.
#[tokio::test]
async fn outsider_leave_group_with_a_valid_revision_is_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, participant, owner) = users(&state).await;
    let group = "group-outsider-leave";
    let revision = state.wdb.create_group(group, "outsider leave", member, &[member, participant]).await.unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let leave = || json!({"requestId": uuid::Uuid::new_v4().to_string(), "channelId": group,
        "expectedRevision": revision.to_string()});
    let mut stranger = SocketClient::connect(&app, &jwt(&state, owner)).await;
    stranger.emit("leave-group", leave()).await;
    let refused = stranger.event("group-operation-result").await;
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(refused["code"], "UNAVAILABLE", "{refused}");
    assert_eq!(state.wdb.list_channel_members(group).await.unwrap().len(), 2);

    let mut leaver = SocketClient::connect(&app, &jwt(&state, participant)).await;
    leaver.emit("leave-group", leave()).await;
    let left = leaver.event("group-operation-result").await;
    assert_eq!(left["ok"], true, "{left}");
    let members = state.wdb.list_channel_members(group).await.unwrap();
    assert_eq!(members.len(), 1);
    assert_eq!(members[0].user_id, member);
}

#[tokio::test]
async fn outsider_cannot_load_group_history_even_as_server_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, participant, owner) = users(&state).await;
    let group = "group-outsider-history";
    state.wdb.create_group(group, "outsider history", member, &[member, participant]).await.unwrap();
    let message = state.wdb.send_message(group, member, "group canary", false, &[]).await.unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut stranger = SocketClient::connect(&app, &jwt(&state, owner)).await;
    stranger.emit("load-history", json!({"channelId": group, "limit": 10})).await;
    let (name, error) = first_of(&mut stranger, &["history-error", "history-loaded"]).await;
    assert_eq!(name, "history-error", "the server owner read a group it is not in: {error}");
    assert_eq!(error["error"], "access denied");
    assert_eq!(error["channelId"], group);

    let mut reader = SocketClient::connect(&app, &jwt(&state, member)).await;
    reader.emit("load-history", json!({"channelId": group, "limit": 10})).await;
    let (name, loaded) = first_of(&mut reader, &["history-error", "history-loaded"]).await;
    assert_eq!(name, "history-loaded", "{loaded}");
    assert!(loaded["messages"].as_array().unwrap().iter().any(|m| m["id"] == json!(message)), "{loaded}");
}

#[tokio::test]
async fn outsider_typing_is_refused_and_never_broadcast() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, participant, owner) = users(&state).await;
    let group = "group-outsider-typing";
    state.wdb.create_group(group, "outsider typing", member, &[member, participant]).await.unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut observer = SocketClient::connect(&app, &jwt(&state, participant)).await;
    observer.emit("join-channel", json!(group)).await;
    observer.event("channel-messages").await;
    let mut stranger = SocketClient::connect(&app, &jwt(&state, owner)).await;
    stranger.emit("typing", json!({"channelId": group})).await;
    let (name, error) = first_of(&mut stranger, &["typing-error", "typing"]).await;
    assert_eq!(name, "typing-error", "{error}");
    assert_eq!(error["error"], "Channel access denied");

    let typist = SocketClient::connect(&app, &jwt(&state, member)).await;
    typist.emit("typing", json!({"channelId": group})).await;
    // The refused request came first, so the first typing the group sees
    // must be the member's.
    let seen = observer.event("typing").await;
    assert_eq!(seen["channelId"], group);
    let name = state.wdb.get_user(member).await.unwrap().unwrap().username;
    assert_eq!(seen["usernames"], json!([name]), "{seen}");
}

#[tokio::test]
async fn guest_cannot_open_a_dm() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider, _) = users(&state).await;
    let guest = state.wdb.create_user("guest", None, "").await.unwrap();
    let now = chrono::Utc::now().timestamp();
    let guest_token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: guest.to_string(),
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
    .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut visitor = SocketClient::connect(&app, &guest_token).await;
    visitor.emit("create-dm", json!({"targetUserId": format!("user-{member}")})).await;
    let (name, error) = first_of(&mut visitor, &["dm-error", "dm-created"]).await;
    assert_eq!(name, "dm-error", "a guest opened a DM: {error}");
    assert_eq!(error["error"], "Guests cannot create DMs");
    let guest_dm = format!("user-{guest}");
    assert!(
        state.wdb.list_channels(None).await.unwrap().iter()
            .all(|c| !(c.channel_id.starts_with("dm-") && c.channel_id.contains(&guest_dm))),
        "a guest DM channel exists"
    );

    let mut registered = SocketClient::connect(&app, &jwt(&state, outsider)).await;
    registered.emit("create-dm", json!({"targetUserId": format!("user-{member}")})).await;
    let (name, created) = first_of(&mut registered, &["dm-error", "dm-created"]).await;
    assert_eq!(name, "dm-created", "{created}");
    let dm = created["channelId"].as_str().unwrap();
    // Mirror on_create_dm: the stable ids are sorted as strings, not numbers.
    let mut pair = vec![format!("user-{member}"), format!("user-{outsider}")];
    pair.sort();
    assert_eq!(dm, format!("dm-{}", pair.join("-")));
    assert!(state.wdb.get_channel(dm).await.unwrap().is_some());
    let mut members: Vec<u64> = state
        .wdb
        .list_channel_members(dm)
        .await
        .unwrap()
        .iter()
        .map(|m| m.user_id)
        .collect();
    members.sort();
    assert_eq!(members, vec![member.min(outsider), member.max(outsider)]);
}

/// Question 28: a group call is private. Its Socket.IO ring, start, join,
/// leave and cancel events reach the group's own members only; server rank,
/// the owner's included, adds no reach.
#[tokio::test]
async fn group_call_events_never_reach_staff_outside_the_group() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (x, y, owner) = users(&state).await;
    let admin = state
        .wdb
        .create_user("admin", None, "registered-test-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId":admin, "workspaceId":"default-workspace",
                    "role":"Admin", "assignedBy":owner}),
        )
        .await
        .unwrap();
    assert!(state.is_owner(owner as i64).await);
    assert!(state.is_admin(admin as i64).await);
    let group = channel(&state, x, ChannelKind::GroupDm).await;
    state
        .wdb
        .add_channel_member(&group, y, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let mut staff = vec![
        SocketClient::connect(&app, &jwt(&state, owner)).await,
        SocketClient::connect(&app, &jwt(&state, admin)).await,
    ];
    let mut caller = SocketClient::connect(&app, &jwt(&state, x)).await;
    let mut invited = SocketClient::connect(&app, &jwt(&state, y)).await;

    // Ring, answer, leave, then a second ring the caller cancels.
    caller
        .emit("call-initiate", json!({"channelId":group,"requestId":"ring"}))
        .await;
    assert_eq!(caller.event("group-call-started").await["requestId"], "ring");
    assert_eq!(invited.event("call-incoming").await["channelId"], group);
    invited
        .emit("call-answer", json!({"channelId":group,"requestId":"answer"}))
        .await;
    invited.event("group-call-admitted").await;
    caller
        .emit("call-initiate", json!({"channelId":group,"requestId":"in-call"}))
        .await;
    assert_eq!(caller.event("group-call-started").await["established"], true);
    assert_eq!(
        invited.event("group-call-participant-joined").await["userId"],
        format!("user-{x}")
    );
    invited
        .emit("group-call-leave", json!({"channelId":group}))
        .await;
    assert_eq!(
        caller.event("group-call-participant-left").await["userId"],
        format!("user-{y}")
    );
    caller
        .emit("group-call-leave", json!({"channelId":group}))
        .await;
    caller
        .emit("call-initiate", json!({"channelId":group,"requestId":"again"}))
        .await;
    let again = caller.event("group-call-started").await;
    assert_eq!(again["requestId"], "again");
    assert_eq!(again["established"], false, "the first call ended: {again}");
    assert_eq!(invited.event("call-incoming").await["channelId"], group);
    caller.emit("call-cancel", json!({"channelId":group})).await;
    assert_eq!(invited.event("call-cancelled").await["channelId"], group);

    // A direct call between x and y: ring and cancel, then ring, answer, end.
    let (x_id, y_id) = (format!("user-{x}"), format!("user-{y}"));
    caller
        .emit("call-initiate", json!({"targetUserId":y_id,"requestId":"direct-1"}))
        .await;
    assert_eq!(caller.event("call-ringing").await["requestId"], "direct-1");
    assert_eq!(invited.event("call-incoming").await["userId"], x_id);
    caller.emit("call-cancel", json!({"targetUserId":y_id})).await;
    assert_eq!(invited.event("call-cancelled").await["userId"], x_id);
    caller
        .emit("call-initiate", json!({"targetUserId":y_id,"requestId":"direct-2"}))
        .await;
    assert_eq!(caller.event("call-ringing").await["requestId"], "direct-2");
    assert_eq!(invited.event("call-incoming").await["userId"], x_id);
    invited.emit("call-answer", json!({"callerId":x_id})).await;
    assert_eq!(caller.event("call-accepted").await["userId"], y_id);
    caller.emit("call-end", json!({"participants":[y_id]})).await;
    assert_eq!(invited.event("call-ended").await["userId"], x_id);

    // Barrier: each staff socket's own init answer comes after every event
    // already sent to it, so a leaked call event would be in `events` now.
    let mut pair = [x_id.clone(), y_id.clone()];
    pair.sort();
    let direct_key = format!("dm:{}:{}", pair[0], pair[1]);
    for (client, name) in staff.iter_mut().zip(["owner", "admin"]) {
        client.emit("join", json!(name)).await;
        client.event("init").await;
        for leaked in [
            "call-incoming",
            "call-ringing",
            "call-accepted",
            "group-call-started",
            "group-call-participant-joined",
            "group-call-participant-left",
            "call-cancelled",
            "call-ended",
        ] {
            assert!(
                client.events.iter().all(|e| e[0] != leaked),
                "{name} received {leaked}: {:?}",
                client.events
            );
        }
        assert!(
            !client.events.iter().any(|e| e.to_string().contains(&group)),
            "{name} saw the group id: {:?}",
            client.events
        );
        assert!(
            !client.events.iter().any(|e| e.to_string().contains(&direct_key)),
            "{name} saw the direct call key: {:?}",
            client.events
        );
    }

    // Staff ringing the group are refused exactly like an unknown group id,
    // so the refusal does not tell them the group exists.
    for (client, name) in staff.iter_mut().zip(["owner", "admin"]) {
        let mut answers = Vec::new();
        for id in [group.as_str(), "ch_never_created"] {
            client
                .emit("call-initiate", json!({"channelId":id,"requestId":"staff"}))
                .await;
            let mut refused = client.event("call-error").await;
            let refused_map = refused.as_object_mut().unwrap();
            assert_eq!(refused_map.remove("channelId"), Some(json!(id)), "{name}");
            assert_eq!(refused_map.remove("targetUserId"), Some(json!(id)), "{name}");
            answers.push(refused);
        }
        assert_eq!(answers[0], answers[1], "{name}: a real group answers unlike an unknown id");
        assert_eq!(answers[0]["code"], "call_access_denied", "{name}: {}", answers[0]);
    }
}

/// "Delete folder, keep channels" moves only the rooms directly inside the
/// folder. A breakout stays under its voice room, so that room's membership
/// and bans still decide who may open the breakout.
#[tokio::test]
async fn keeping_a_deleted_folders_rooms_leaves_breakouts_under_their_voice_room() {
    for banned_from_voice in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let (member, _admin, owner) = users(&state).await;
        let app = create_api_router(state.clone())
            .with_state(state.clone())
            .layer(wabi_server::socketio::create_socket_layer(state.clone()));
        let owner_token = jwt(&state, owner);
        let make = |name: &'static str, kind: ChannelKind| {
            let state = state.clone();
            async move { state.wdb.create_channel(name, kind, owner, false).await.unwrap() }
        };
        let set_parent = |child: String, parent: String| {
            let state = state.clone();
            async move {
                state
                    .wdb
                    .update_channel(&child, &json!({ "parent_id": parent }), owner)
                    .await
                    .unwrap();
            }
        };
        let folder = make("folder", ChannelKind::Category).await;
        let voice = make("voice", ChannelKind::Voice).await;
        let inner = make("inner folder", ChannelKind::Category).await;
        let breakout = make("breakout", ChannelKind::Voice).await;
        let text = make("text", ChannelKind::Text).await;
        set_parent(voice.clone(), folder.clone()).await;
        set_parent(inner.clone(), folder.clone()).await;
        set_parent(breakout.clone(), voice.clone()).await;
        set_parent(text.clone(), inner.clone()).await;
        state
            .wdb
            .add_channel_member(&breakout, member, MemberRole::Member)
            .await
            .unwrap();
        if banned_from_voice {
            state
                .wdb
                .add_channel_member(&voice, member, MemberRole::Member)
                .await
                .unwrap();
            state
                .get_blacklist()
                .await
                .unwrap()
                .restrict_channel(&voice, member as i64, "ban", None)
                .await
                .unwrap();
        }
        assert!(
            wabi_server::channel_access::require_access(&state, member as i64, &breakout)
                .await
                .is_err(),
            "voice room policy must keep the member out of its breakout before the delete"
        );

        let (status, body) = request(
            &app,
            Method::DELETE,
            &format!("/channels/{folder}?preserve_children=true"),
            &owner_token,
            json!(null),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");

        assert!(state.wdb.get_channel(&folder).await.unwrap().is_none());
        let parent = |id: String| {
            let state = state.clone();
            async move { state.wdb.get_channel(&id).await.unwrap().unwrap().parent_id }
        };
        assert_eq!(parent(voice.clone()).await, None, "direct child moves to the top level");
        assert_eq!(parent(inner.clone()).await, None, "direct child moves to the top level");
        assert_eq!(
            parent(breakout.clone()).await.as_deref(),
            Some(voice.as_str()),
            "breakout stays under its voice room (banned_from_voice={banned_from_voice})"
        );
        assert_eq!(
            parent(text.clone()).await.as_deref(),
            Some(inner.as_str()),
            "a nested folder keeps its rooms"
        );
        assert!(
            wabi_server::channel_access::require_access(&state, member as i64, &breakout)
                .await
                .is_err(),
            "deleting the folder opened the breakout (banned_from_voice={banned_from_voice})"
        );
    }
}

/// The owner's answer G3: a voice room's rooms are deleted with it. Asking to
/// keep them is refused, whatever kind they are, and nothing changes. A folder
/// still keeps its rooms.
#[tokio::test]
async fn deleting_a_voice_room_cannot_keep_its_text_rooms() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (_member, admin, owner) = users(&state).await;
    let row = json!({"userId": admin, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner});
    state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let make = |name: &'static str, kind: ChannelKind, parent: Option<String>| {
        let state = state.clone();
        async move {
            let id = state.wdb.create_channel(name, kind, owner, false).await.unwrap();
            if let Some(parent) = parent {
                state.wdb.update_channel(&id, &json!({ "parent_id": parent }), owner).await.unwrap();
            }
            id
        }
    };
    let parent = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_channel(&id).await.unwrap().map(|room| room.parent_id) }
    };
    for kind in [ChannelKind::Text, ChannelKind::Wiki, ChannelKind::Forum, ChannelKind::Category] {
        let voice = make("voice", ChannelKind::Voice, None).await;
        let inside = make("inside", kind, Some(voice.clone())).await;
        let deeper = make("deeper", ChannelKind::Text, Some(inside.clone())).await;
        let delete = |who: u64, query: &'static str| {
            let (app, path, token) = (app.clone(), format!("/channels/{voice}{query}"), jwt(&state, who));
            async move { request(&app, Method::DELETE, &path, &token, json!(null)).await }
        };

        // Who may delete is asked first.
        let (status, body) = delete(admin, "?preserve_children=true").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{kind:?}: {body}");
        let (status, body) = delete(owner, "?preserve_children=true").await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{kind:?}: {body}");
        assert!(body.to_string().contains("cannot be kept"), "{body}");
        assert_eq!(parent(voice.clone()).await, Some(None), "{kind:?}: the voice room went");
        assert_eq!(parent(inside.clone()).await, Some(Some(voice.clone())), "{kind:?}");
        assert_eq!(parent(deeper.clone()).await, Some(Some(inside.clone())), "{kind:?}");

        let (status, body) = delete(owner, "").await;
        assert_eq!(status, StatusCode::OK, "{kind:?}: {body}");
        for id in [&voice, &inside, &deeper] {
            assert!(body["deletedIds"].as_array().unwrap().contains(&json!(id)), "{kind:?}: {body}");
            assert_eq!(parent(id.clone()).await, None, "{kind:?}: a room outlived its voice room");
        }
    }
    // An empty voice room, and a folder, as before.
    let empty = make("empty", ChannelKind::Voice, None).await;
    let folder = make("folder", ChannelKind::Category, None).await;
    let kept = make("kept", ChannelKind::Text, Some(folder.clone())).await;
    for id in [&empty, &folder] {
        let (status, body) = request(&app, Method::DELETE, &format!("/channels/{id}?preserve_children=true"), &jwt(&state, owner), json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    assert_eq!(parent(kept).await, Some(None), "the folder's room moves to the top level");
}

/// A voice room cannot be deleted while keeping a voice room directly inside
/// it: the breakout depends on its parent's ban, membership and gate, so the
/// delete is refused and nothing changes. A plain delete still removes the
/// breakouts with the room.
#[tokio::test]
async fn deleting_a_voice_room_cannot_keep_its_breakouts() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _admin, owner) = users(&state).await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    let owner_token = jwt(&state, owner);
    let make = |name: &'static str, kind: ChannelKind| {
        let state = state.clone();
        async move { state.wdb.create_channel(name, kind, owner, false).await.unwrap() }
    };
    let set_parent = |child: String, parent: String| {
        let state = state.clone();
        async move {
            state
                .wdb
                .update_channel(&child, &json!({ "parent_id": parent }), owner)
                .await
                .unwrap();
        }
    };
    let parent = |id: String| {
        let state = state.clone();
        async move { state.wdb.get_channel(&id).await.unwrap().unwrap().parent_id }
    };

    let voice = make("voice", ChannelKind::Voice).await;
    let breakout = make("breakout", ChannelKind::Voice).await;
    let notes = make("notes", ChannelKind::Text).await;
    set_parent(breakout.clone(), voice.clone()).await;
    set_parent(notes.clone(), voice.clone()).await;
    state
        .wdb
        .add_channel_member(&breakout, member, MemberRole::Member)
        .await
        .unwrap();
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/server-center/channel-gates/{voice}"),
        &owner_token,
        json!({"minRole": "moderator"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("/channels/{voice}?preserve_children=true"),
        &owner_token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(
        body.to_string().contains("breakout rooms cannot be kept"),
        "{body}"
    );
    assert!(state.wdb.get_channel(&voice).await.unwrap().is_some(), "voice room was deleted");
    assert_eq!(parent(breakout.clone()).await.as_deref(), Some(voice.as_str()));
    assert_eq!(parent(notes.clone()).await.as_deref(), Some(voice.as_str()));
    assert!(
        wabi_server::channel_access::require_access(&state, member as i64, &breakout)
            .await
            .is_err(),
        "the refused delete opened the breakout"
    );

    // Nor may a voice room keep any other room that is inside it.
    let other_voice = make("other voice", ChannelKind::Voice).await;
    let other_text = make("other text", ChannelKind::Text).await;
    set_parent(other_text.clone(), other_voice.clone()).await;
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("/channels/{other_voice}?preserve_children=true"),
        &owner_token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(state.wdb.get_channel(&other_voice).await.unwrap().is_some());
    assert_eq!(parent(other_text.clone()).await.as_deref(), Some(other_voice.as_str()));
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("/channels/{other_voice}"),
        &owner_token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.wdb.get_channel(&other_voice).await.unwrap().is_none());
    assert!(state.wdb.get_channel(&other_text).await.unwrap().is_none(), "the text room outlived its voice room");

    // A plain delete removes the breakout with its voice room.
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("/channels/{voice}"),
        &owner_token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.wdb.get_channel(&voice).await.unwrap().is_none());
    assert!(state.wdb.get_channel(&breakout).await.unwrap().is_none());
}
