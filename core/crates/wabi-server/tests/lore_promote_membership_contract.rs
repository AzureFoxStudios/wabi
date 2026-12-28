//! Promoting a chat attachment into a Lore repo must require membership of the
//! *target* repo channel, not only the channel that holds the message.
//! Real API router + real WabiDB; the Lore CLI is a protocol fixture that logs
//! every `commit` so the test can prove no commit happened.
#![cfg(all(feature = "wabi-lore", unix))]

#[path = "fixtures/fake_program.rs"]
mod fake_program;

use std::{path::Path, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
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
    projections::messages::FileAttachmentRecord,
};

fn server_config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "lore-promote-membership-test-only".into(),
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

fn jwt(state: &AppState, uid: u64, username: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: username.into(),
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

fn numeric(channel: &str) -> i64 {
    i64::from_str_radix(channel.strip_prefix("ch_").unwrap(), 16).unwrap()
}

async fn promote(
    app: &axum::Router,
    token: &str,
    payload: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/addons/lore/promote/from-message")
                .header("authorization", format!("Bearer {token}"))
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
async fn promote_requires_membership_of_the_target_repo_channel() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());

    // Owner exists so the artist is an ordinary, non-admin registered member.
    let owner = state
        .wdb
        .create_user("owner", None, "test-registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);

    // Artist: workspace role Artist (lore.stage, no lore.commit), member of X only.
    let artist = state
        .wdb
        .create_user("artist", None, "test-registered-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": artist,
                "workspaceId": "default-workspace",
                "role": "Artist",
                "assignedBy": owner,
            }),
        )
        .await
        .unwrap();

    let x = state
        .wdb
        .create_channel("x-chat", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let y = state
        .wdb
        .create_channel("y-lore", ChannelKind::Lore, owner, false)
        .await
        .unwrap();
    for (channel, uid) in [(&x, owner), (&x, artist), (&y, owner)] {
        state
            .wdb
            .add_channel_member(channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let y_id = numeric(&y);

    // Attachment bytes on disk + a message in X that references them.
    std::fs::create_dir_all(dir.path().join("uploads")).unwrap();
    std::fs::write(dir.path().join("uploads/art.png"), b"png-bytes").unwrap();
    let message_id = state
        .wdb
        .send_message(
            &x,
            artist,
            "look",
            false,
            &[FileAttachmentRecord {
                file_url: "/uploads/art.png".into(),
                file_name: "art.png".into(),
                file_size: 9,
            }],
        )
        .await
        .unwrap();

    // Lore repo on Y, backed by a CLI fixture that logs each commit.
    let commit_log = dir.path().join("commits.log");
    let binary = dir.path().join("lore-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\n\
             case \"$1:$2\" in\n\
               repository:create|stage:*|status:--scan|branch:*) exit 0 ;;\n\
               commit:*) echo commit >> '{}'\n\
                 printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n\
               status:) exit 0 ;;\n\
               *) echo unexpected >&2; exit 1 ;;\n\
             esac\n",
            commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(y_id, owner as i64, "y").await.unwrap();
    // Pre-existing file so a collision response would reveal that it exists.
    let tree = lore.repo_working_tree(y_id).await.unwrap();
    std::fs::create_dir_all(tree.join("probe")).unwrap();
    std::fs::write(tree.join("probe/art.png"), b"existing").unwrap();
    state.set_lore_service(lore).await;

    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, artist, "artist");

    // Fresh path, and a path that already exists (collision probe).
    for path in ["fresh", "probe"] {
        let (status, body) = promote(
            &app,
            &token,
            json!({
                "message_id": message_id,
                "file_url": "/uploads/art.png",
                "repo_channel_id": y_id,
                "path": path,
                "mode": "direct",
            }),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "non-member promote into {path} must be refused: {body}"
        );
    }

    assert!(
        !tree.join("fresh/art.png").exists(),
        "refused promote must not write into the target repo"
    );
    assert_eq!(
        std::fs::read(tree.join("probe/art.png")).unwrap(),
        b"existing",
        "refused promote must not overwrite existing repo files"
    );
    assert!(
        !commit_log.exists(),
        "refused promote must not create a Lore commit"
    );
    assert!(
        state.wdb.lore_promotes_for_message(&message_id).await.unwrap().is_empty(),
        "refused promote must not record provenance"
    );
}

/// A promote writes a chat announcement as the caller. A bot posts only
/// through the bot send route, where its trigger rule and audit apply, so a
/// bot token cannot promote; a person in both channels still can.
#[tokio::test]
async fn a_bot_cannot_promote_and_post_an_untriggered_announcement() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());
    let owner = state.wdb.create_user("owner", None, "test-registered-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("lore-bot", None, "test-registered-hash").await.unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    // The Artist tier gives the bot lore.stage, so only the bot rule can refuse it.
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": bot, "workspaceId": "default-workspace", "role": "Artist", "assignedBy": owner}),
        )
        .await
        .unwrap();

    let x = state.wdb.create_channel("x-chat", ChannelKind::Text, owner, false).await.unwrap();
    let y = state.wdb.create_channel("y-lore", ChannelKind::Lore, owner, false).await.unwrap();
    for (channel, uid) in [(&x, owner), (&x, bot), (&y, owner), (&y, bot)] {
        state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
    }
    let y_id = numeric(&y);

    std::fs::create_dir_all(dir.path().join("uploads")).unwrap();
    std::fs::write(dir.path().join("uploads/art.png"), b"png-bytes").unwrap();
    let message_id = state
        .wdb
        .send_message(
            &x,
            owner,
            "look",
            false,
            &[FileAttachmentRecord {
                file_url: "/uploads/art.png".into(),
                file_name: "art.png".into(),
                file_size: 9,
            }],
        )
        .await
        .unwrap();

    let commit_log = dir.path().join("commits.log");
    let binary = dir.path().join("lore-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\n\
             case \"$1:$2\" in\n\
               branch:list) echo '* main' ;;\n\
               repository:create|stage:*|status:--scan|branch:*) exit 0 ;;\n\
               commit:*) echo commit >> '{}'\n\
                 printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n\
               status:) exit 0 ;;\n\
               *) echo unexpected >&2; exit 1 ;;\n\
             esac\n",
            commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(y_id, owner as i64, "y").await.unwrap();
    let tree = lore.repo_working_tree(y_id).await.unwrap();
    state.set_lore_service(lore).await;

    let app = create_api_router(state.clone()).with_state(state.clone());
    let payload = |path: &str| {
        json!({
            "message_id": message_id,
            "file_url": "/uploads/art.png",
            "repo_channel_id": y_id,
            "path": path,
            "mode": "direct",
        })
    };
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/addons/lore/promote/from-message")
                .header("authorization", format!("Bot {bot_token}"))
                .header("content-type", "application/json")
                .body(Body::from(payload("injected").to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(status, StatusCode::FORBIDDEN, "{}", String::from_utf8_lossy(&bytes));
    let messages = state.wdb.list_messages_typed(&x, 50).await.unwrap();
    assert!(
        !messages.iter().any(|m| m.author_user_id == bot),
        "a bot must not author an untriggered chat announcement"
    );
    assert!(!tree.join("injected/art.png").exists(), "refused promote must not write");
    assert!(!commit_log.exists(), "refused promote must not commit");
    assert!(state.wdb.lore_promotes_for_message(&message_id).await.unwrap().is_empty());

    // A person who belongs to both channels still promotes.
    let (status, body) = promote(&app, &jwt(&state, owner, "owner"), payload("person")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["chat_announcement_posted"], true, "{body}");
}

/// A staff role stored for a bot grants no lore.admin: the bot cannot remove
/// a repo it was given. The owner still can.
#[tokio::test]
async fn a_bot_with_a_stored_admin_role_gets_no_lore_admin() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());
    let owner = state.wdb.create_user("owner", None, "test-registered-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("lore-bot", None, "test-registered-hash").await.unwrap();
    let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": bot, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": owner}),
        )
        .await
        .unwrap();
    let y = state.wdb.create_channel("y-lore", ChannelKind::Lore, owner, false).await.unwrap();
    for uid in [owner, bot] {
        state.wdb.add_channel_member(&y, uid, MemberRole::Member).await.unwrap();
    }
    let y_id = numeric(&y);
    let binary = dir.path().join("lore-fixture");
    fake_program::install_program(&binary, "#!/bin/sh\nexit 0\n");
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(y_id, owner as i64, "y").await.unwrap();
    state.set_lore_service(lore.clone()).await;
    state.wdb.lore_create_repo(y_id, "y", "", owner as i64).await.unwrap();

    let app = create_api_router(state.clone()).with_state(state.clone());
    let detach = |credential: String| {
        Request::builder()
            .method(Method::DELETE)
            .uri(format!("/addons/lore/repos/{y_id}?mode=detach"))
            .header("authorization", credential)
            .body(Body::empty())
            .unwrap()
    };
    let response = app.clone().oneshot(detach(format!("Bot {bot_token}"))).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(status, StatusCode::FORBIDDEN, "{}", String::from_utf8_lossy(&bytes));
    assert!(lore.repo_working_tree(y_id).await.is_some(), "a refused detach must keep the repo");

    let response = app
        .clone()
        .oneshot(detach(format!("Bearer {}", jwt(&state, owner, "owner"))))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}

/// A removed message stays readable by id until compaction. Promote must
/// treat it as gone, so the removed attachment is not republished into a
/// repo and announced in the channel it was removed from.
#[tokio::test]
async fn promote_refuses_an_attachment_of_a_deleted_message() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());

    let owner = state
        .wdb
        .create_user("owner", None, "test-registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);

    // Artist: workspace role Developer (lore.commit), member of both channels.
    let artist = state
        .wdb
        .create_user("artist", None, "test-registered-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": artist,
                "workspaceId": "default-workspace",
                "role": "Developer",
                "assignedBy": owner,
            }),
        )
        .await
        .unwrap();

    let x = state
        .wdb
        .create_channel("x-chat", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let y = state
        .wdb
        .create_channel("y-lore", ChannelKind::Lore, owner, false)
        .await
        .unwrap();
    for (channel, uid) in [(&x, owner), (&x, artist), (&y, owner), (&y, artist)] {
        state
            .wdb
            .add_channel_member(channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let y_id = numeric(&y);

    std::fs::create_dir_all(dir.path().join("uploads")).unwrap();
    std::fs::write(dir.path().join("uploads/art.png"), b"png-bytes").unwrap();
    let attachment = || {
        [FileAttachmentRecord {
            file_url: "/uploads/art.png".into(),
            file_name: "art.png".into(),
            file_size: 9,
        }]
    };
    let removed = state
        .wdb
        .send_message(&x, artist, "look", false, &attachment())
        .await
        .unwrap();
    // A moderator removes it.
    state.wdb.delete_message(&removed, owner).await.unwrap();

    let commit_log = dir.path().join("commits.log");
    let binary = dir.path().join("lore-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\n\
             case \"$1:$2\" in\n\
               branch:list) echo '* main' ;;\n\
               repository:create|stage:*|status:--scan|branch:*) exit 0 ;;\n\
               commit:*) echo commit >> '{}'\n\
                 printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n\
               status:) exit 0 ;;\n\
               *) echo unexpected >&2; exit 1 ;;\n\
             esac\n",
            commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(y_id, owner as i64, "y").await.unwrap();
    let tree = lore.repo_working_tree(y_id).await.unwrap();
    state.set_lore_service(lore).await;

    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, artist, "artist");
    let payload = |message_id: &str| {
        json!({
            "message_id": message_id,
            "file_url": "/uploads/art.png",
            "repo_channel_id": y_id,
            "path": "fresh",
            "mode": "direct",
        })
    };

    let (status, body) = promote(&app, &token, payload(&removed)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a deleted message must not promote: {body}");
    assert_eq!(
        body["error"].as_str().map(|e| e.contains("not found")),
        Some(true),
        "a deleted message answers like a missing one: {body}"
    );
    assert!(!tree.join("fresh/art.png").exists(), "refused promote wrote into the repo");
    assert!(!commit_log.exists(), "refused promote must not create a Lore commit");
    assert!(
        state.wdb.lore_promotes_for_message(&removed).await.unwrap().is_empty(),
        "refused promote must not record provenance"
    );

    // The same attachment on a live message still promotes.
    let live = state
        .wdb
        .send_message(&x, artist, "look again", false, &attachment())
        .await
        .unwrap();
    let (status, body) = promote(&app, &token, payload(&live)).await;
    assert_eq!(status, StatusCode::OK, "a live message still promotes: {body}");
}

/// Revoking an upload leaves its bytes on disk and makes `/uploads/{name}`
/// answer 410. Promote must honour the same denial, so revoked bytes are not
/// republished into a repo; an attachment that is not revoked still promotes.
#[tokio::test]
async fn promote_refuses_a_revoked_upload() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());

    let owner = state
        .wdb
        .create_user("owner", None, "test-registered-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);

    // Artist: workspace role Developer (lore.commit), member of both channels.
    let artist = state
        .wdb
        .create_user("artist", None, "test-registered-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": artist,
                "workspaceId": "default-workspace",
                "role": "Developer",
                "assignedBy": owner,
            }),
        )
        .await
        .unwrap();

    let x = state
        .wdb
        .create_channel("x-chat", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let y = state
        .wdb
        .create_channel("y-lore", ChannelKind::Lore, owner, false)
        .await
        .unwrap();
    for (channel, uid) in [(&x, owner), (&x, artist), (&y, owner), (&y, artist)] {
        state
            .wdb
            .add_channel_member(channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let y_id = numeric(&y);

    std::fs::create_dir_all(dir.path().join("uploads")).unwrap();
    std::fs::write(dir.path().join("uploads/revoked.png"), b"revoked-bytes").unwrap();
    std::fs::write(dir.path().join("uploads/art.png"), b"png-bytes").unwrap();
    let message_id = state
        .wdb
        .send_message(
            &x,
            artist,
            "look",
            false,
            &[
                FileAttachmentRecord {
                    file_url: "/uploads/revoked.png".into(),
                    file_name: "revoked.png".into(),
                    file_size: 13,
                },
                FileAttachmentRecord {
                    file_url: "/uploads/art.png".into(),
                    file_name: "art.png".into(),
                    file_size: 9,
                },
            ],
        )
        .await
        .unwrap();
    // An administrator revokes one of the two uploads; its bytes stay on disk.
    state
        .upload_registry
        .revoke_canonical("revoked.png", state.wdb.engine(), owner)
        .await
        .unwrap();
    assert!(dir.path().join("uploads/revoked.png").exists());

    let commit_log = dir.path().join("commits.log");
    let binary = dir.path().join("lore-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\n\
             case \"$1:$2\" in\n\
               branch:list) echo '* main' ;;\n\
               repository:create|stage:*|status:--scan|branch:*) exit 0 ;;\n\
               commit:*) echo commit >> '{}'\n\
                 printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n\
               status:) exit 0 ;;\n\
               *) echo unexpected >&2; exit 1 ;;\n\
             esac\n",
            commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(y_id, owner as i64, "y").await.unwrap();
    let tree = lore.repo_working_tree(y_id).await.unwrap();
    state.set_lore_service(lore).await;

    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, artist, "artist");
    let payload = |file_url: &str| {
        json!({
            "message_id": message_id,
            "file_url": file_url,
            "repo_channel_id": y_id,
            "path": "fresh",
            "mode": "direct",
        })
    };

    let (status, body) = promote(&app, &token, payload("/uploads/revoked.png")).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a revoked upload must not promote: {body}");
    assert!(
        !tree.join("fresh/revoked.png").exists(),
        "revoked bytes must not reach the repo"
    );
    assert!(!commit_log.exists(), "refused promote must not create a Lore commit");
    assert!(
        state.wdb.lore_promotes_for_message(&message_id).await.unwrap().is_empty(),
        "refused promote must not record provenance"
    );

    // The other attachment of the same message is not revoked and still promotes.
    let (status, body) = promote(&app, &token, payload("/uploads/art.png")).await;
    assert_eq!(status, StatusCode::OK, "a normal attachment still promotes: {body}");
}

/// The refusal for a chat that cannot hold Lore files names the chat, and a
/// DM's id holds both account numbers. Someone outside it, the owner too, hears
/// what they would hear for a message that does not exist.
#[tokio::test]
async fn promote_does_not_name_a_private_chat_to_an_outsider() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());
    let mut people = Vec::new();
    for name in ["owner", "xeno", "yara", "zed"] {
        people.push(state.wdb.create_user(name, None, "test-registered-hash").await.unwrap());
    }
    let [owner, x, y, z] = people[..] else { unreachable!() };
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let app = create_api_router(state.clone()).with_state(state.clone());
    let body = |id: &str| json!({ "message_id": id, "file_url": "/uploads/art.png" });
    let dm = format!("dm-user-{x}-user-{y}");
    state.wdb.create_dm_channel(&dm, "pair", Some(&[format!("user-{x}"), format!("user-{y}")]), x as i64).await.unwrap();
    let group = state.wdb.create_channel("circle", ChannelKind::GroupDm, x, false).await.unwrap();
    for uid in [x, y] {
        state.wdb.add_channel_member(&group, uid, MemberRole::Member).await.unwrap();
    }
    for (name, chat) in [("the DM", dm), ("the group", group)] {
        let message = state.wdb.send_message(&chat, x, "between us", false, &[]).await.unwrap();
        for (uid, who) in [(z, "zed"), (owner, "owner")] {
            let token = jwt(&state, uid, who);
            let (status, found) = promote(&app, &token, body(&message)).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{who} in {name}: {found}");
            assert!(!found.to_string().contains(&chat) && !found.to_string().contains("dm-"), "{found}");
            let (missing_status, missing) = promote(&app, &token, body("msg_missing")).await;
            assert_eq!(missing_status, status);
            assert_eq!(found.to_string().replace(&message, "msg_missing"), missing.to_string());
        }
        let (status, own) = promote(&app, &jwt(&state, x, "xeno"), body(&message)).await;
        // A member already knows the chat and hears what is wrong, as before.
        let reason = if name == "the DM" { "not Lore-bindable" } else { "has no attachment" };
        assert!(own["error"].as_str().unwrap().contains(reason), "{status} {own}");
    }
}
