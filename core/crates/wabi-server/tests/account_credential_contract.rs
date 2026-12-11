//! Credential writes and delayed profile events must agree at the durable boundary.
use wabi_server::adapter::WdbAdapter;
use wabidb::{
    crypto::aes_gcm_record::decrypt_record,
    engine::wabi_store::WabiStore,
    format::record::RecordKind,
    sequencer::types::{CommandCommit, EventToWrite, ReplayEnvelope},
    stream_log::segment_reader::SegmentReader,
};

async fn account_fixture() -> (
    tempfile::TempDir,
    std::sync::Arc<wabi_server::state::AppState>,
    u64,
) {
    use wabi_server::config::{LoreAddonConfig, ServerConfig, ServerRole};
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path();
    let state = std::sync::Arc::new(
        wabi_server::state::AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "credential-http-fixture-only".into(),
            turn_enabled: false,
            turn_uri: None,
            turn_secret: None,
            node_id: "fixture".into(),
            is_primary: true,
            server_role: ServerRole::Authority,
            authority_url: None,
            admin_user_ids: vec![],
            blacklist_file: path.join("blacklist.txt").to_string_lossy().into_owned(),
            max_body_size: None,
            mesh_enabled: false,
            mesh_peers: vec![],
            lore: LoreAddonConfig::default(),
        })
        .await
        .unwrap(),
    );
    let owner = state
        .wdb
        .create_user("http-owner", None, "owner-hash")
        .await
        .unwrap();
    state
        .claim_ownership(owner as i64, "http-owner")
        .await
        .unwrap();
    (directory, state, owner)
}

fn account_token(state: &wabi_server::state::AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &wabi_server::auth_extractor::JwtClaims {
            sub: uid.to_string(),
            username: "fixture".into(),
            is_guest: false,
            iat: now,
            exp: now + 3600,
            jti: "http-owner-session".into(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

async fn account_post(
    app: &axum::Router,
    token: &str,
    path: &str,
    body: serde_json::Value,
) -> axum::http::StatusCode {
    account_post_with(app, token, None, path, body).await
}

/// `account_post` with an optional X-Stepup-Token header.
async fn account_post_with(
    app: &axum::Router,
    token: &str,
    stepup: Option<&str>,
    path: &str,
    body: serde_json::Value,
) -> axum::http::StatusCode {
    use tower::ServiceExt;
    let mut request = axum::http::Request::post(path)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json");
    if let Some(stepup) = stepup {
        request = request.header("x-stepup-token", stepup);
    }
    app.clone()
        .oneshot(
            request
                .body(axum::body::Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

fn account_stepup_token(state: &wabi_server::state::AppState, uid: u64) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &wabi_server::auth_extractor::JwtClaims {
            sub: uid.to_string(),
            username: "fixture".into(),
            is_guest: false,
            iat: now,
            exp: now + 600,
            jti: "http-owner-stepup".into(),
            stepup: true,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

/// Admin password reset requires the caller's own step-up token.
async fn admin_reset_post(
    app: &axum::Router,
    token: &str,
    stepup: &str,
    body: serde_json::Value,
) -> axum::http::StatusCode {
    use tower::ServiceExt;
    app.clone()
        .oneshot(
            axum::http::Request::post("/admin/users/reset-password")
                .header("authorization", format!("Bearer {token}"))
                .header("x-stepup-token", stepup)
                .header("content-type", "application/json")
                .body(axum::body::Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn overlong_admin_reset_and_bot_reset_are_denied_without_credential_changes() {
    let (_directory, state, owner) = account_fixture().await;
    let password = format!("{}OLD", "x".repeat(72));
    let hash = bcrypt::hash(&password, 4).unwrap();
    let target = state
        .wdb
        .create_user("http-reset-target", None, &hash)
        .await
        .unwrap();
    let bot = state
        .wdb
        .create_user("http-reset-bot", None, "bot-random-hash")
        .await
        .unwrap();
    let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
    let token = account_token(&state, owner);
    let stepup = account_stepup_token(&state, owner);
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    for password in [format!("{}NEW", "x".repeat(72)), "💬".repeat(19)] {
        assert_eq!(
            admin_reset_post(
                &app,
                &token,
                &stepup,
                serde_json::json!({"targetUserId":target,"newPassword":password})
            )
            .await,
            axum::http::StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        state
            .wdb
            .get_user(target)
            .await
            .unwrap()
            .unwrap()
            .password_hash,
        hash
    );
    assert!(bcrypt::verify(&password, &hash).unwrap());
    assert!(
        !state
            .is_token_revoked(
                "target-session",
                target as i64,
                chrono::Utc::now().timestamp()
            )
            .await
    );
    assert_eq!(
        admin_reset_post(
            &app,
            &token,
            &stepup,
            serde_json::json!({"targetUserId":bot,"newPassword":"known-human-password"})
        )
        .await,
        axum::http::StatusCode::FORBIDDEN
    );
    assert_eq!(
        state
            .wdb
            .get_user(bot)
            .await
            .unwrap()
            .unwrap()
            .password_hash,
        "bot-random-hash"
    );
    assert_eq!(state.bot_registry.authenticate(&opaque).await, Some(bot));
}

#[tokio::test]
async fn failed_bot_persistence_is_an_http_error_for_disable_and_rotation() {
    let (directory, state, owner) = account_fixture().await;
    let bot = state
        .wdb
        .create_user("http-persist-bot", None, "bot-random-hash")
        .await
        .unwrap();
    let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
    let path = directory.path().join("bots.json");
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    let token = account_token(&state, owner);
    // Rotation needs the owner's recent password step-up (question 11).
    let stepup = account_stepup_token(&state, owner);
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    for operation in ["disable", "rotate"] {
        assert_eq!(
            account_post_with(
                &app,
                &token,
                Some(&stepup),
                &format!("/bot/{operation}"),
                serde_json::json!({"botUserId":bot})
            )
            .await,
            axum::http::StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(state.bot_registry.authenticate(&opaque).await, Some(bot));
    }
}

#[tokio::test]
async fn non_owner_admin_member_and_bot_cannot_create_rotate_or_disable_bots() {
    use tower::ServiceExt;
    let (_directory, state, owner) = account_fixture().await;
    let bot = state
        .wdb
        .create_user("http-managed-bot", None, "bot-random-hash")
        .await
        .unwrap();
    let (opaque, _) = state.bot_registry.create(bot).await.unwrap();
    let admin = state
        .wdb
        .create_user("http-bot-admin", None, "admin-hash")
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &serde_json::json!({
                "userId":admin,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
            }),
        )
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("http-bot-member", None, "member-hash")
        .await
        .unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());

    // An admin is not the owner: no bot account is created.
    assert_eq!(
        account_post(
            &app,
            &account_token(&state, admin),
            "/bot/create",
            serde_json::json!({"username":"admin-made-bot"})
        )
        .await,
        axum::http::StatusCode::FORBIDDEN
    );
    assert!(state
        .wdb
        .get_user_by_username("admin-made-bot")
        .await
        .unwrap()
        .is_none());

    // A member cannot rotate the bot's token away.
    assert_eq!(
        account_post(
            &app,
            &account_token(&state, member),
            "/bot/rotate",
            serde_json::json!({"botUserId":bot})
        )
        .await,
        axum::http::StatusCode::FORBIDDEN
    );
    assert_eq!(state.bot_registry.authenticate(&opaque).await, Some(bot));

    // The bot's own credential cannot disable itself.
    let status = app
        .clone()
        .oneshot(
            axum::http::Request::post("/bot/disable")
                .header("authorization", format!("Bot {opaque}"))
                .header("content-type", "application/json")
                .body(axum::body::Body::from(
                    serde_json::json!({"botUserId":bot}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap()
        .status();
    assert_eq!(status, axum::http::StatusCode::FORBIDDEN);
    assert_eq!(state.bot_registry.authenticate(&opaque).await, Some(bot));

    // The owner may rotate with a recent password step-up (question 11),
    // which invalidates the old token.
    assert_eq!(
        account_post_with(
            &app,
            &account_token(&state, owner),
            Some(&account_stepup_token(&state, owner)),
            "/bot/rotate",
            serde_json::json!({"botUserId":bot})
        )
        .await,
        axum::http::StatusCode::OK
    );
    assert_eq!(state.bot_registry.authenticate(&opaque).await, None);
}

#[tokio::test]
async fn delayed_profile_event_cannot_restore_a_password_from_before_a_reset() {
    let directory = tempfile::tempdir().unwrap();
    let store = WdbAdapter::open(directory.path()).await.unwrap();
    let uid = store
        .create_user("profile-race", None, "old-password-hash")
        .await
        .unwrap();
    store
        .update_user(
            uid,
            wabidb::domain::UserUpdate {
                bio: Some("profile submitted before password reset".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    // Capture the real adapter-built event, then deliver that already-built
    // profile patch after a credential reset, as a delayed sequencer write.
    let stream = format!("user:{uid}");
    let segment = directory
        .path()
        .join("streams/other")
        .join(wabidb::sequencer::stream_dir_name(&stream))
        .join("events/00000001.wseg");
    let records = SegmentReader::open(segment)
        .await
        .unwrap()
        .read_records()
        .await
        .unwrap();
    let record = records.last().unwrap();
    let key = store
        .engine()
        .key_registry()
        .lock()
        .await
        .get_active_key(&stream, record.header.commit_seq)
        .unwrap()
        .key_material;
    let plaintext = decrypt_record(
        &key,
        record.header.commit_seq,
        &record.header.encode(),
        &record.payload,
    )
    .unwrap();
    let envelope: ReplayEnvelope = serde_json::from_slice(&plaintext).unwrap();
    assert_eq!(envelope.event_type, "user_updated");
    store
        .update_user(
            uid,
            wabidb::domain::UserUpdate {
                password_hash: Some("new-password-hash".into()),
                username: Some("new-login-name".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .engine()
        .run_command(CommandCommit {
            caller_user_id: uid,
            caller_device_id: "fixture".into(),
            command_name: "delayed_profile_patch".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events: vec![EventToWrite {
                stream_id: stream,
                event_type: envelope.event_type,
                stream_kind: 6,
                record_kind: RecordKind::Event,
                plaintext: envelope.payload,
            }],
        })
        .await
        .unwrap();
    let user = store.get_user(uid).await.unwrap().unwrap();
    assert_eq!(
        user.password_hash, "new-password-hash",
        "profile writes must never carry a credential replacement"
    );
    assert_eq!(
        user.username, "new-login-name",
        "a bio-only patch must not restore a stale login name"
    );
    assert_eq!(
        user.bio.as_deref(),
        Some("profile submitted before password reset")
    );
}

#[tokio::test]
async fn concurrent_registration_and_rename_cannot_claim_another_login_name() {
    let directory = tempfile::tempdir().unwrap();
    let store = std::sync::Arc::new(WdbAdapter::open(directory.path()).await.unwrap());
    let (first, second) = tokio::join!(
        store.create_user("CaseSensitive", None, "hash-one"),
        store.create_user("casesensitive", None, "hash-two"),
    );
    assert_eq!(usize::from(first.is_ok()) + usize::from(second.is_ok()), 1);
    assert_eq!(store.list_users().await.unwrap().len(), 1);
    let owner = store
        .get_user_by_username("CASESENSITIVE")
        .await
        .unwrap()
        .unwrap();
    let attacker = store
        .create_user("attacker", None, "attacker-hash")
        .await
        .unwrap();
    assert!(store
        .update_user(
            attacker,
            wabidb::domain::UserUpdate {
                username: Some("CaseSensitive".into()),
                ..Default::default()
            }
        )
        .await
        .is_err());
    assert_eq!(
        store
            .get_user_by_username("casesensitive")
            .await
            .unwrap()
            .unwrap()
            .user_id,
        owner.user_id
    );
    let (first, second) = tokio::join!(
        store.update_user(
            owner.user_id,
            wabidb::domain::UserUpdate {
                username: Some("newname".into()),
                ..Default::default()
            }
        ),
        store.update_user(
            attacker,
            wabidb::domain::UserUpdate {
                username: Some("NewName".into()),
                ..Default::default()
            }
        ),
    );
    assert_eq!(usize::from(first.is_ok()) + usize::from(second.is_ok()), 1);
    assert!(store
        .get_user_by_username("NEWNAME")
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn ambiguous_legacy_login_names_fail_closed_without_breaking_record_decode() {
    let directory = tempfile::tempdir().unwrap();
    let store = WdbAdapter::open(directory.path()).await.unwrap();
    let uid = store
        .create_user("legacy", None, "original-hash")
        .await
        .unwrap();
    let state = store.engine().projection_state();
    let bytes = state.get("users", &uid.to_be_bytes()).unwrap();
    let mut record = wabidb::projections::users::decode_record(&bytes).unwrap();
    record.user_id = uid + 1000;
    record.username = "LEGACY".into();
    state.insert(
        "users",
        record.user_id.to_be_bytes().to_vec(),
        wabidb::projections::users::encode_record(&record),
        store.engine().barrier().current(),
    );
    assert_eq!(store.list_users().await.unwrap().len(), 2);
    assert!(store.get_user_by_username("legacy").await.is_err());
}

// ── Staff password resets are recorded and the member is told (question 10) ──

/// One JSON request against the router: status and decoded body.
async fn staff_reset_call(
    app: &axum::Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    stepup: Option<&str>,
    body: Option<serde_json::Value>,
) -> (axum::http::StatusCode, serde_json::Value) {
    use tower::ServiceExt;
    let mut request = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    if let Some(stepup) = stepup {
        request = request.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(
            request
                .body(axum::body::Body::from(
                    body.map(|b| b.to_string()).unwrap_or_default(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| serde_json::json!({"body": String::from_utf8_lossy(&bytes)}));
    (status, value)
}

async fn staff_reset_login(
    app: &axum::Router,
    username: &str,
    password: &str,
) -> serde_json::Value {
    let (status, body) = staff_reset_call(
        app,
        "POST",
        "/auth/login",
        None,
        None,
        Some(serde_json::json!({"username":username,"password":password})),
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::OK, "login {username}: {body}");
    body
}

async fn staff_reset_make_admin(
    state: &wabi_server::state::AppState,
    owner: u64,
    name: &str,
) -> u64 {
    let admin = state
        .wdb
        .create_user(name, None, &bcrypt::hash("admin-password", 4).unwrap())
        .await
        .unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &serde_json::json!({
                "userId":admin,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner,
            }),
        )
        .await
        .unwrap();
    admin
}

async fn staff_reset_list(
    app: &axum::Router,
    token: &str,
) -> (axum::http::StatusCode, serde_json::Value) {
    staff_reset_call(app, "GET", "/admin/users/password-resets", Some(token), None, None).await
}

#[tokio::test]
async fn staff_reset_is_recorded_and_announced_until_the_member_sets_a_password() {
    let (_directory, state, owner) = account_fixture().await;
    let admin = staff_reset_make_admin(&state, owner, "reset-staff-admin").await;
    let member = state
        .wdb
        .create_user("reset-member", None, &bcrypt::hash("member-old", 4).unwrap())
        .await
        .unwrap();
    let bystander = state
        .wdb
        .create_user("reset-bystander", None, &bcrypt::hash("bystander-pw", 4).unwrap())
        .await
        .unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());

    // Before any reset nobody is told anything.
    let before = staff_reset_login(&app, "reset-member", "member-old").await;
    assert!(before["staffPasswordReset"].is_null(), "{before}");

    let started = chrono::Utc::now().timestamp_millis();
    assert_eq!(
        admin_reset_post(
            &app,
            &account_token(&state, admin),
            &account_stepup_token(&state, admin),
            serde_json::json!({"targetUserId":member,"newPassword":"staff-chosen"})
        )
        .await,
        axum::http::StatusCode::OK
    );

    // Told at every sign-in until they set their own password.
    let first = staff_reset_login(&app, "reset-member", "staff-chosen").await;
    let at = first["staffPasswordReset"]["at"].as_i64().unwrap_or_else(|| panic!("{first}"));
    assert!(at >= started, "{first}");
    let second = staff_reset_login(&app, "reset-member", "staff-chosen").await;
    assert_eq!(second["staffPasswordReset"]["at"].as_i64(), Some(at));
    // Another member is not told.
    let other = staff_reset_login(&app, "reset-bystander", "bystander-pw").await;
    assert!(other["staffPasswordReset"].is_null(), "{other}");

    // The owner sees who reset whom, and when.
    let (status, listed) = staff_reset_list(&app, &account_token(&state, owner)).await;
    assert_eq!(status, axum::http::StatusCode::OK, "{listed}");
    let resets = listed["resets"].as_array().unwrap();
    assert_eq!(resets.len(), 1, "{listed}");
    assert_eq!(resets[0]["targetUserId"].as_u64(), Some(member));
    assert_eq!(resets[0]["actorUserId"].as_u64(), Some(admin));
    assert_eq!(resets[0]["atMs"].as_i64(), Some(at));
    assert_eq!(resets[0]["targetUsername"], "reset-member");
    assert_eq!(resets[0]["actorUsername"], "reset-staff-admin");

    // The member sets their own password: the notice ends, the record stays.
    let access = second["accessToken"].as_str().unwrap();
    let (status, body) = staff_reset_call(
        &app,
        "POST",
        "/auth/change-password",
        Some(access),
        None,
        Some(serde_json::json!({"currentPassword":"staff-chosen","newPassword":"member-own"})),
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::OK, "{body}");
    let after = staff_reset_login(&app, "reset-member", "member-own").await;
    assert!(after["staffPasswordReset"].is_null(), "{after}");
    let (_, listed) = staff_reset_list(&app, &account_token(&state, owner)).await;
    assert_eq!(listed["resets"].as_array().unwrap().len(), 1, "{listed}");

    // The owner resetting an administrator is recorded too, newest first.
    assert_eq!(
        admin_reset_post(
            &app,
            &account_token(&state, owner),
            &account_stepup_token(&state, owner),
            serde_json::json!({"targetUserId":admin,"newPassword":"owner-chosen"})
        )
        .await,
        axum::http::StatusCode::OK
    );
    let (_, listed) = staff_reset_list(&app, &account_token(&state, owner)).await;
    let resets = listed["resets"].as_array().unwrap();
    assert_eq!(resets.len(), 2, "{listed}");
    assert_eq!(resets[0]["targetUserId"].as_u64(), Some(admin));
    assert_eq!(resets[0]["actorUserId"].as_u64(), Some(owner));
    let told = staff_reset_login(&app, "reset-staff-admin", "owner-chosen").await;
    assert!(told["staffPasswordReset"]["at"].as_i64().is_some(), "{told}");
}

#[tokio::test]
async fn self_change_of_password_is_not_announced_as_a_staff_reset() {
    let (_directory, state, _owner) = account_fixture().await;
    state
        .wdb
        .create_user("self-changer", None, &bcrypt::hash("self-old", 4).unwrap())
        .await
        .unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    let login = staff_reset_login(&app, "self-changer", "self-old").await;
    let (status, body) = staff_reset_call(
        &app,
        "POST",
        "/auth/change-password",
        login["accessToken"].as_str(),
        None,
        Some(serde_json::json!({"currentPassword":"self-old","newPassword":"self-new"})),
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::OK, "{body}");
    let after = staff_reset_login(&app, "self-changer", "self-new").await;
    assert!(after["staffPasswordReset"].is_null(), "{after}");
    assert!(!std::path::Path::new(&state.config.data_dir)
        .join("staff-password-resets-v1.json")
        .exists());
}

#[tokio::test]
async fn refused_resets_leave_no_record() {
    let (_directory, state, owner) = account_fixture().await;
    let admin = staff_reset_make_admin(&state, owner, "refused-admin").await;
    let peer = staff_reset_make_admin(&state, owner, "refused-peer-admin").await;
    let member = state
        .wdb
        .create_user("refused-member", None, &bcrypt::hash("member-pw", 4).unwrap())
        .await
        .unwrap();
    let guest = state.wdb.create_user("refused-guest", None, "").await.unwrap();
    let bot = state
        .wdb
        .create_user("refused-bot", None, "bot-random-hash")
        .await
        .unwrap();
    state.bot_registry.create(bot).await.unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    let token = account_token(&state, admin);
    let stepup = account_stepup_token(&state, admin);
    for (body, expected) in [
        (serde_json::json!({"targetUserId":admin,"newPassword":"refused-pw"}), axum::http::StatusCode::FORBIDDEN),
        (serde_json::json!({"targetUserId":owner,"newPassword":"refused-pw"}), axum::http::StatusCode::FORBIDDEN),
        (serde_json::json!({"targetUserId":peer,"newPassword":"refused-pw"}), axum::http::StatusCode::FORBIDDEN),
        (serde_json::json!({"targetUserId":bot,"newPassword":"refused-pw"}), axum::http::StatusCode::FORBIDDEN),
        (serde_json::json!({"targetUserId":guest,"newPassword":"refused-pw"}), axum::http::StatusCode::BAD_REQUEST),
        (serde_json::json!({"targetUserId":member,"newPassword":"refused-pw","temporary":true}), axum::http::StatusCode::BAD_REQUEST),
        (serde_json::json!({"targetUserId":member,"newPassword":"x"}), axum::http::StatusCode::BAD_REQUEST),
        (serde_json::json!({"targetUserId":999_999,"newPassword":"refused-pw"}), axum::http::StatusCode::NOT_FOUND),
    ] {
        assert_eq!(admin_reset_post(&app, &token, &stepup, body.clone()).await, expected, "{body}");
    }
    // No step-up, and a member acting: refused too.
    let (status, _) = staff_reset_call(
        &app,
        "POST",
        "/admin/users/reset-password",
        Some(&token),
        None,
        Some(serde_json::json!({"targetUserId":member,"newPassword":"refused-pw"})),
    )
    .await;
    assert!(status.is_client_error(), "{status}");
    assert_eq!(
        admin_reset_post(
            &app,
            &account_token(&state, member),
            &account_stepup_token(&state, member),
            serde_json::json!({"targetUserId":admin,"newPassword":"refused-pw"})
        )
        .await,
        axum::http::StatusCode::FORBIDDEN
    );
    let (status, listed) = staff_reset_list(&app, &account_token(&state, owner)).await;
    assert_eq!(status, axum::http::StatusCode::OK, "{listed}");
    assert_eq!(listed["resets"], serde_json::json!([]), "{listed}");
    let login = staff_reset_login(&app, "refused-member", "member-pw").await;
    assert!(login["staffPasswordReset"].is_null(), "{login}");
}

#[tokio::test]
async fn only_the_owner_reads_the_reset_record() {
    let (_directory, state, owner) = account_fixture().await;
    let admin = staff_reset_make_admin(&state, owner, "reader-admin").await;
    let member = state
        .wdb
        .create_user("reader-member", None, &bcrypt::hash("member-pw", 4).unwrap())
        .await
        .unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        admin_reset_post(
            &app,
            &account_token(&state, admin),
            &account_stepup_token(&state, admin),
            serde_json::json!({"targetUserId":member,"newPassword":"staff-chosen"})
        )
        .await,
        axum::http::StatusCode::OK
    );
    let (status, body) = staff_reset_list(&app, &account_token(&state, admin)).await;
    assert_eq!(status, axum::http::StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "Only the server owner can see password resets by staff", "{body}");
    assert!(body.get("resets").is_none());
    // The member's older sessions ended with the reset; use a fresh sign-in.
    let signed_in = staff_reset_login(&app, "reader-member", "staff-chosen").await;
    let (status, body) =
        staff_reset_list(&app, signed_in["accessToken"].as_str().unwrap()).await;
    assert_eq!(status, axum::http::StatusCode::FORBIDDEN, "{body}");
    assert!(body.get("resets").is_none());
    let (status, body) =
        staff_reset_call(&app, "GET", "/admin/users/password-resets", None, None, None).await;
    assert!(status.is_client_error(), "{status} {body}");
    assert!(body.get("resets").is_none());
    let (status, body) = staff_reset_list(&app, &account_token(&state, owner)).await;
    assert_eq!(status, axum::http::StatusCode::OK, "{body}");
    assert_eq!(body["resets"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn unrecordable_reset_does_not_change_the_password() {
    let (directory, state, owner) = account_fixture().await;
    let hash = bcrypt::hash("member-pw", 4).unwrap();
    let member = state
        .wdb
        .create_user("unrecorded-member", None, &hash)
        .await
        .unwrap();
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    let record = directory.path().join("staff-password-resets-v1.json");
    // A directory where the file belongs: nothing can be read or written.
    std::fs::create_dir(&record).unwrap();
    let (status, body) = staff_reset_call(
        &app,
        "POST",
        "/admin/users/reset-password",
        Some(&account_token(&state, owner)),
        Some(&account_stepup_token(&state, owner)),
        Some(serde_json::json!({"targetUserId":member,"newPassword":"staff-chosen"})),
    )
    .await;
    assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE, "{body}");
    assert_eq!(
        body["error"],
        "The reset could not be recorded; the password was not changed",
        "{body}"
    );
    assert_eq!(state.wdb.get_user(member).await.unwrap().unwrap().password_hash, hash);
    // Sign-in still works; the unreadable record is logged, not announced.
    let login = staff_reset_login(&app, "unrecorded-member", "member-pw").await;
    assert!(login["staffPasswordReset"].is_null(), "{login}");

    // A damaged file is refused the same way and is not overwritten.
    std::fs::remove_dir(&record).unwrap();
    std::fs::write(&record, b"{\"version\":1,\"entries\":[],\"extra\":true}").unwrap();
    assert_eq!(
        admin_reset_post(
            &app,
            &account_token(&state, owner),
            &account_stepup_token(&state, owner),
            serde_json::json!({"targetUserId":member,"newPassword":"staff-chosen"})
        )
        .await,
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(state.wdb.get_user(member).await.unwrap().unwrap().password_hash, hash);
    assert_eq!(
        std::fs::read(&record).unwrap(),
        b"{\"version\":1,\"entries\":[],\"extra\":true}"
    );
    let (status, _) = staff_reset_list(&app, &account_token(&state, owner)).await;
    assert_eq!(status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
}
