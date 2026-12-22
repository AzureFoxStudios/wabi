//! First-boot onboarding contract:
//! - a fresh server boots with zero required env (root key auto-generated)
//! - exactly one account may be created in the setup window (the owner)
//! - once an owner exists, registration follows the normal auth policy

#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

use wabi_server::api::routes::create_api_router;
use wabi_server::app_router::build_app_router;
use wabi_server::config::{LoreAddonConfig, ServerConfig, ServerRole};
use wabi_server::state::AppState;

fn test_config(data_dir: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: data_dir.to_string_lossy().into_owned(),
        uploads_dir: data_dir.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "test-jwt-secret".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "node-test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: data_dir
            .join("blacklist.txt")
            .to_string_lossy()
            .into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig {
            enabled: false,
            mode: "sidecar".into(),
            server_url: "lore://localhost:10000".into(),
            binary_path: "lore".into(),
            data_dir: "/var/wabi/lore".into(),
            default_blob_max_size_mb: 1024,
            auto_create_repos: true,
            recordings_channel_name: None,
        },
    }
}

async fn fresh_server() -> (tempfile::TempDir, axum::Router) {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = Arc::new(AppState::new(config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state);
    (tmp, app)
}

async fn wait_for_writer_drain(data_dir: &Path) {
    // Stopped-data subprocesses acquire the same persistent inode themselves.
    // Release this test probe before invoking them.
    drop(writer_drain::wait_for_stopped_engine(&data_dir.join("wabidb")).await);
}

fn register_request(username: &str) -> Request<Body> {
    let body = serde_json::json!({ "username": username, "password": "password123" }).to_string();
    let mut request = Request::post("/auth/register")
        .header("content-type", "application/json")
        .body(Body::from(body))
        .unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
    request
}

async fn setup_required(app: &axum::Router) -> bool {
    let response = app
        .clone()
        .oneshot(Request::get("/setup/status").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice::<serde_json::Value>(&bytes)
        .unwrap()
        .get("setupRequired")
        .and_then(|v| v.as_bool())
        .unwrap()
}

#[tokio::test]
async fn fresh_boot_generates_root_key_with_no_env() {
    let (tmp, _app) = fresh_server().await;
    // The engine opened successfully and persisted a root key next to its data
    // with no WABIDB_ROOT_KEY configured (turnkey first boot).
    assert!(
        tmp.path().join("wabidb/root_key").exists(),
        "expected auto-generated root_key at <data_dir>/wabidb/root_key"
    );
}

#[tokio::test]
async fn authority_refuses_existing_uploads_without_registry() {
    let tmp = tempfile::TempDir::new().unwrap();
    let uploads = tmp.path().join("uploads");
    std::fs::create_dir(&uploads).unwrap();
    std::fs::write(uploads.join("old-file.bin"), b"old content").unwrap();

    let error = match AppState::new(test_config(tmp.path())).await {
        Ok(_) => panic!("Authority must refuse upload bytes without revocation history"),
        Err(error) => error,
    };
    assert!(
        error
            .to_string()
            .contains("upload_registry.json is missing"),
        "unexpected startup error: {error}"
    );
    assert_eq!(
        std::fs::read(uploads.join("old-file.bin")).unwrap(),
        b"old content"
    );
}

#[tokio::test]
async fn authority_restores_canonical_upload_revocation_over_stale_registry() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    state
        .upload_registry
        .record(
            "private.bin",
            "private.bin",
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            7,
        )
        .await
        .unwrap();
    state
        .upload_registry
        .revoke_canonical("private.bin", state.wdb.engine(), 1)
        .await
        .unwrap();
    drop(state);

    std::fs::write(
        tmp.path().join("upload_registry.json"),
        br#"{"files":{},"revoked":[]}"#,
    )
    .unwrap();
    let reopened = writer_drain::app_state(&config).await.unwrap();
    assert!(reopened.upload_registry.is_revoked("private.bin").await);
    assert!(
        wabi_server::upload_registry::UploadRegistry::new_persistent(tmp.path())
            .unwrap()
            .is_revoked("private.bin")
            .await
    );
}

#[tokio::test]
async fn authority_rebuilds_stale_upload_metadata_only_from_matching_bytes() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    state
        .upload_registry
        .publish_bytes(
            Path::new(&config.uploads_dir),
            state.wdb.engine(),
            "recover.bin",
            "original.bin",
            None,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            b"right",
        )
        .await
        .unwrap();
    drop(state);
    let registry_path = tmp.path().join("upload_registry.json");
    std::fs::write(&registry_path, br#"{"files":{},"revoked":[]}"#).unwrap();
    let reopened = writer_drain::app_state(&config).await.unwrap();
    assert_eq!(
        reopened
            .upload_registry
            .get("recover.bin")
            .await
            .unwrap()
            .original_name,
        "original.bin"
    );
    drop(reopened);

    std::fs::write(&registry_path, br#"{"files":{},"revoked":[]}"#).unwrap();
    std::fs::write(tmp.path().join("uploads/recover.bin"), b"wrong").unwrap();
    let error = match writer_drain::app_state(&config).await {
        Ok(_) => panic!("Authority must reject restored upload bytes with the wrong digest"),
        Err(error) => error,
    };
    assert!(error.to_string().contains("upload digest differs"));
}

#[tokio::test]
async fn authority_finishes_verified_uploads_staged_at_publication_crash() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    let uploads = Path::new(&config.uploads_dir);
    let direct_name = "interrupted.bin";
    state
        .upload_registry
        .publish_bytes(
            uploads,
            state.wdb.engine(),
            direct_name,
            "direct.bin",
            None,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            b"direct bytes",
        )
        .await
        .unwrap();
    let direct_stage = uploads.join(".tmp").join(format!(
        "registry-{}",
        hex::encode(Sha256::digest(direct_name.as_bytes()))
    ));
    std::fs::rename(uploads.join(direct_name), &direct_stage).unwrap();

    let resumable_id = "550e8400-e29b-41d4-a716-446655440000";
    let resumable_name = format!("{resumable_id}.bin");
    state
        .upload_registry
        .publish_bytes(
            uploads,
            state.wdb.engine(),
            &resumable_name,
            "resumable.bin",
            None,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            b"resumable bytes",
        )
        .await
        .unwrap();
    std::fs::rename(
        uploads.join(&resumable_name),
        uploads.join(".tmp").join(resumable_id),
    )
    .unwrap();
    drop(state);

    let reopened = writer_drain::app_state(&config).await.unwrap();
    assert_eq!(
        std::fs::read(uploads.join(direct_name)).unwrap(),
        b"direct bytes"
    );
    assert_eq!(
        std::fs::read(uploads.join(&resumable_name)).unwrap(),
        b"resumable bytes"
    );
    assert!(!direct_stage.exists());
    assert!(!uploads.join(".tmp").join(resumable_id).exists());
    drop(reopened);
}

#[tokio::test]
async fn authority_refuses_mismatched_staged_upload_after_publication_crash() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    let uploads = Path::new(&config.uploads_dir);
    let filename = "interrupted.bin";
    state
        .upload_registry
        .publish_bytes(
            uploads,
            state.wdb.engine(),
            filename,
            filename,
            None,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            b"right",
        )
        .await
        .unwrap();
    let stage = uploads.join(".tmp").join(format!(
        "registry-{}",
        hex::encode(Sha256::digest(filename.as_bytes()))
    ));
    std::fs::rename(uploads.join(filename), &stage).unwrap();
    std::fs::write(&stage, b"wrong").unwrap();
    drop(state);

    let error = match writer_drain::app_state(&config).await {
        Ok(_) => panic!("Authority must reject changed staged upload bytes"),
        Err(error) => error,
    };
    assert!(error.to_string().contains("staged upload bytes differ"));
    assert!(!uploads.join(filename).exists());
}

#[tokio::test]
async fn authority_does_not_publish_uncommitted_private_upload() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    let filename = "uncommitted.bin";
    let uploads = Path::new(&config.uploads_dir);
    let stage = uploads.join(".tmp").join(format!(
        "registry-{}",
        hex::encode(Sha256::digest(filename.as_bytes()))
    ));
    std::fs::create_dir_all(stage.parent().unwrap()).unwrap();
    std::fs::write(&stage, b"private bytes").unwrap();
    state
        .upload_registry
        .record(
            filename,
            filename,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            13,
        )
        .await
        .unwrap();
    drop(state);

    let reopened = writer_drain::app_state(&config).await.unwrap();
    assert!(stage.exists());
    assert!(!uploads.join(filename).exists());
    drop(reopened);
}

#[tokio::test]
async fn authority_refuses_changed_published_bytes_with_current_registry() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    state
        .upload_registry
        .publish_bytes(
            Path::new(&config.uploads_dir),
            state.wdb.engine(),
            "changed.bin",
            "changed.bin",
            None,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            b"right",
        )
        .await
        .unwrap();
    drop(state);

    std::fs::write(Path::new(&config.uploads_dir).join("changed.bin"), b"wrong").unwrap();
    let error = match writer_drain::app_state(&config).await {
        Ok(_) => panic!("Authority must reject changed canonical bytes with a current registry"),
        Err(error) => error,
    };
    assert!(error.to_string().contains("upload digest differs"));
}

#[tokio::test]
async fn upload_head_and_conditional_get_recheck_revocation() {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = Arc::new(AppState::new(config.clone()).await.unwrap());
    state
        .upload_registry
        .publish_bytes(
            Path::new(&config.uploads_dir),
            state.wdb.engine(),
            "canonical.bin",
            "canonical.bin",
            None,
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            b"regional bytes",
        )
        .await
        .unwrap();
    state
        .upload_registry
        .record(
            "legacy.bin",
            "legacy.bin",
            None,
            Some(1),
            wabi_server::upload_registry::UploadKind::Attachment,
            6,
        )
        .await
        .unwrap();
    std::fs::write(Path::new(&config.uploads_dir).join("legacy.bin"), b"legacy").unwrap();
    let app = build_app_router(state.clone()).layer(axum::Extension(ConnectInfo(
        SocketAddr::from(([127, 0, 0, 1], 42000)),
    )));

    let initial_get = app
        .clone()
        .oneshot(
            Request::get("/uploads/canonical.bin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    if initial_get.status() != StatusCode::OK {
        let status = initial_get.status();
        let body = axum::body::to_bytes(initial_get.into_body(), 4096)
            .await
            .unwrap();
        panic!(
            "upload GET returned {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    assert_eq!(
        axum::body::to_bytes(initial_get.into_body(), 4096)
            .await
            .unwrap(),
        b"regional bytes".as_slice()
    );

    let head = app
        .clone()
        .oneshot(
            Request::head("/uploads/canonical.bin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    if head.status() != StatusCode::OK {
        let status = head.status();
        let body = axum::body::to_bytes(head.into_body(), 4096).await.unwrap();
        panic!(
            "upload HEAD returned {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    assert_eq!(head.headers()["cache-control"], "private, no-cache");
    let etag = head.headers()["etag"].clone();
    assert_eq!(head.headers()["content-length"], "14");
    assert!(axum::body::to_bytes(head.into_body(), 1024)
        .await
        .unwrap()
        .is_empty());
    let unchanged = app
        .clone()
        .oneshot(
            Request::get("/uploads/canonical.bin")
                .header("if-none-match", &etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unchanged.status(), StatusCode::NOT_MODIFIED);
    let legacy = app
        .clone()
        .oneshot(
            Request::head("/uploads/legacy.bin")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(legacy.status(), StatusCode::OK);
    assert_eq!(legacy.headers()["cache-control"], "private, no-store");
    assert!(!legacy.headers().contains_key("etag"));

    state
        .upload_registry
        .revoke_canonical("canonical.bin", state.wdb.engine(), 1)
        .await
        .unwrap();
    for method in ["HEAD", "GET"] {
        let denied = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri("/uploads/canonical.bin")
                    .header("if-none-match", &etag)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::GONE);
    }
}

#[tokio::test]
async fn legacy_roster_imports_once_and_database_wins_over_stale_sidecar() {
    use wabi_server::community_roster::{RosterEntry, RosterRole, RosterUpdate};
    use wabidb::projections::community_roster as projection;

    let tmp = tempfile::TempDir::new().unwrap();
    let sidecar = tmp.path().join("community_roster.json");
    std::fs::write(
        &sidecar,
        serde_json::json!({
            "schemaVersion": 1,
            "version": 1,
            "entries": [{"nodeId":"old","role":"authority","url":"https://old.example"}]
        })
        .to_string(),
    )
    .unwrap();
    let config = test_config(tmp.path());
    let state = AppState::new(config.clone()).await.unwrap();
    assert_eq!(state.community_roster.signed().unwrap().body.version, 1);
    assert!(state
        .wdb
        .engine()
        .projection_state()
        .get(projection::INDEX, projection::KEY)
        .is_some());
    state
        .community_roster
        .update_db(
            RosterUpdate {
                expected_version: 1,
                entries: vec![RosterEntry {
                    node_id: "new".into(),
                    role: RosterRole::Authority,
                    url: "https://new.example".into(),
                }],
            },
            state.wdb.engine(),
            1,
        )
        .await
        .unwrap();
    assert_eq!(state.community_roster.signed().unwrap().body.version, 2);
    assert_eq!(
        state
            .community_roster
            .update_db(
                RosterUpdate {
                    expected_version: 1,
                    entries: vec![RosterEntry {
                        node_id: "other".into(),
                        role: RosterRole::Authority,
                        url: "https://other.example".into(),
                    }],
                },
                state.wdb.engine(),
                1,
            )
            .await
            .unwrap_err(),
        wabi_server::community_roster::RosterError::Conflict
    );
    assert!(std::fs::read_to_string(&sidecar)
        .unwrap()
        .contains("old.example"));
    drop(state);

    let reopened = writer_drain::app_state(&config).await.unwrap();
    let restored = reopened.community_roster.signed().unwrap();
    assert_eq!(restored.body.version, 2);
    assert_eq!(restored.body.entries[0].url, "https://new.example");
    drop(reopened);

    std::fs::write(&sidecar, b"damaged legacy sidecar").unwrap();
    let reopened = writer_drain::app_state(&config).await.unwrap();
    assert_eq!(reopened.community_roster.signed().unwrap().body.version, 2);
}

#[tokio::test]
async fn concurrent_first_registrations_create_exactly_one_owner() {
    let (_tmp, app) = fresh_server().await;
    assert!(
        setup_required(&app).await,
        "fresh server must require setup"
    );

    let (a, b) = tokio::join!(
        app.clone().oneshot(register_request("alice")),
        app.clone().oneshot(register_request("bob")),
    );
    let responses = [a.unwrap(), b.unwrap()];
    let statuses = [responses[0].status(), responses[1].status()];
    let mut bodies = Vec::new();
    for response in responses {
        bodies.push(
            String::from_utf8_lossy(
                &axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap(),
            )
            .into_owned(),
        );
    }
    assert_eq!(
        statuses,
        [StatusCode::OK, StatusCode::CONFLICT],
        "exactly one concurrent first registration may succeed; got {statuses:?}: {bodies:?}"
    );

    assert!(
        !setup_required(&app).await,
        "owner claim must clear the setup window"
    );

    // After the owner exists, the open-by-default policy applies again.
    let later = app
        .clone()
        .oneshot(register_request("carol"))
        .await
        .unwrap();
    assert_eq!(
        later.status(),
        StatusCode::OK,
        "post-setup registration under the default open policy must succeed"
    );
}

#[tokio::test]
async fn new_member_welcome_resumes_and_completes_without_reception_channel() {
    use wabidb::engine::wabi_store::WabiStore;
    let tmp = tempfile::TempDir::new().unwrap();
    let state = Arc::new(AppState::new(test_config(tmp.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    let mut registration = register_request("owner");
    registration
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
    let registered = app.clone().oneshot(registration).await.unwrap();
    let status = registered.status();
    let body = axum::body::to_bytes(registered.into_body(), usize::MAX)
        .await
        .unwrap();
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let account: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let token = account["accessToken"].as_str().unwrap();
    let reception = || {
        Request::get("/server-center/reception")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap()
    };
    let pending = app.clone().oneshot(reception()).await.unwrap();
    assert_eq!(pending.status(), StatusCode::OK);
    let body = axum::body::to_bytes(pending.into_body(), usize::MAX)
        .await
        .unwrap();
    let guide: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(guide["welcomePending"], true);
    assert!(!state
        .wdb
        .list_channels(None)
        .await
        .unwrap()
        .iter()
        .any(|channel| channel.channel_kind == wabidb::domain::ChannelKind::Reception));
    let done = app
        .clone()
        .oneshot(
            Request::post("/server-center/reception/complete")
                .header("authorization", format!("Bearer {token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(done.status(), StatusCode::OK);
    let after = app.clone().oneshot(reception()).await.unwrap();
    let body = axum::body::to_bytes(after.into_body(), usize::MAX)
        .await
        .unwrap();
    let guide: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(guide["welcomePending"], false);
}

#[tokio::test]
async fn bootstrap_channels_preserve_configured_live_default_after_restart() {
    use wabidb::engine::wabi_store::WabiStore;
    let tmp = tempfile::TempDir::new().unwrap();
    let privacy = serde_json::json!({"privacy": {
        "defaultRetention":"live", "privateContentAutomation":false,
        "analyticsMode":"off", "externalProcessing":"none", "reportEvidencePreservation":"none"
    }});
    std::fs::write(tmp.path().join("server_center.json"), privacy.to_string()).unwrap();
    let config = test_config(tmp.path());
    let state = Arc::new(AppState::new(config.clone()).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        app.clone()
            .oneshot(register_request("owner"))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let channels = state.wdb.list_channels(None).await.unwrap();
    assert_eq!(channels.len(), 2);
    for channel in &channels {
        assert_eq!(
            state
                .channel_auto_delete_label
                .read()
                .await
                .get(&channel.channel_id)
                .map(String::as_str),
            Some("live")
        );
        assert_eq!(
            wabi_server::api::retention_policy::label(
                tmp.path().to_str().unwrap(),
                &channel.channel_id
            )
            .unwrap()
            .as_deref(),
            Some("live")
        );
    }
    drop(app);
    drop(state);
    let reopened = writer_drain::app_state(&config).await.unwrap();
    for channel in &channels {
        assert_eq!(
            reopened
                .channel_auto_delete_label
                .read()
                .await
                .get(&channel.channel_id)
                .map(String::as_str),
            Some("live")
        );
    }
}

#[tokio::test]
async fn damaged_bootstrap_defaults_do_not_claim_owner_or_create_account() {
    use wabidb::engine::wabi_store::WabiStore;
    let tmp = tempfile::TempDir::new().unwrap();
    let state = Arc::new(AppState::new(test_config(tmp.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    std::fs::write(tmp.path().join("server_center.json"), b"{broken").unwrap();
    assert_eq!(
        app.clone()
            .oneshot(register_request("owner"))
            .await
            .unwrap()
            .status(),
        StatusCode::INTERNAL_SERVER_ERROR
    );
    assert!(setup_required(&app).await);
    assert!(state
        .wdb
        .get_user_by_username("owner")
        .await
        .unwrap()
        .is_none());
    assert!(state.wdb.list_channels(None).await.unwrap().is_empty());
}

const DESKTOP_BOOTSTRAP_TOKEN: &str = "private-desktop-bootstrap-capability-for-test";

async fn managed_server(data: &Path) -> (Arc<AppState>, axum::Router) {
    let state = Arc::new(
        AppState::new_with_desktop_bootstrap(
            test_config(data),
            Some(DESKTOP_BOOTSTRAP_TOKEN.into()),
        )
        .await
        .unwrap(),
    );
    let app = create_api_router(state.clone()).with_state(state.clone());
    (state, app)
}

async fn reopen_managed_server(data: &Path) -> (Arc<AppState>, axum::Router) {
    let state = Arc::new(
        writer_drain::retry(
            || {
                AppState::new_with_desktop_bootstrap(
                    test_config(data),
                    Some(DESKTOP_BOOTSTRAP_TOKEN.into()),
                )
            },
            writer_drain::is_already_running,
        )
        .await
        .unwrap(),
    );
    let app = create_api_router(state.clone()).with_state(state.clone());
    (state, app)
}

async fn json_response(response: axum::response::Response) -> serde_json::Value {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

fn api_request(path: &str, body: serde_json::Value, bearer: Option<&str>) -> Request<Body> {
    let mut builder = Request::post(path).header("content-type", "application/json");
    if let Some(token) = bearer {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let mut request = builder.body(Body::from(body.to_string())).unwrap();
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
    request
}

async fn managed_owner(app: &axum::Router) -> serde_json::Value {
    let mut request = api_request(
        "/auth/register",
        serde_json::json!({
            "username":"host-owner", "password":"password123", "communityName":"Family community",
        }),
        None,
    );
    request.headers_mut().insert(
        "x-wabi-bootstrap-token",
        DESKTOP_BOOTSTRAP_TOKEN.parse().unwrap(),
    );
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    json_response(response).await
}

#[tokio::test]
async fn admin_upload_revocation_commits_before_success_response() {
    use wabidb::projections::upload_revocations as projection;

    let tmp = tempfile::TempDir::new().unwrap();
    let (state, app) = managed_server(tmp.path()).await;
    let owner = managed_owner(&app).await;
    let token = owner["accessToken"].as_str().unwrap();
    let response = app
        .clone()
        .oneshot(api_request(
            "/admin/uploads/revoke",
            serde_json::json!({"filename":"private.bin"}),
            Some(token),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(state.upload_registry.is_revoked("private.bin").await);
    let event = state
        .wdb
        .engine()
        .projection_state()
        .get(projection::INDEX, b"private.bin")
        .expect("revocation event applied before API acknowledgement");
    assert_eq!(projection::decode(&event).unwrap().filename, "private.bin");
}

#[tokio::test]
async fn desktop_bootstrap_requires_private_capability_and_preserves_owner_after_reopen() {
    use wabidb::engine::wabi_store::WabiStore;
    let dir = tempfile::tempdir().unwrap();
    let (state, app) = managed_server(dir.path()).await;
    let response = app
        .clone()
        .oneshot(register_request("outsider"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(state.wdb.list_users().await.unwrap().is_empty());
    let mut wrong = register_request("outsider");
    wrong
        .headers_mut()
        .insert("x-wabi-bootstrap-token", "wrong-token".parse().unwrap());
    assert_eq!(
        app.clone().oneshot(wrong).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let mut invite_claim = api_request(
        "/auth/register",
        serde_json::json!({
            "username":"outsider", "password":"password123", "inviteToken":"ab".repeat(32),
        }),
        None,
    );
    invite_claim.headers_mut().insert(
        "x-wabi-bootstrap-token",
        DESKTOP_BOOTSTRAP_TOKEN.parse().unwrap(),
    );
    assert_eq!(
        app.clone().oneshot(invite_claim).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let mut guest = api_request("/auth/guest", serde_json::json!({"username":"guest"}), None);
    guest.extensions_mut().insert(axum::extract::ConnectInfo(
        "127.0.0.1:4000".parse::<std::net::SocketAddr>().unwrap(),
    ));
    assert_eq!(
        app.clone().oneshot(guest).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let owner = managed_owner(&app).await;
    assert!(!setup_required(&app).await);
    assert_eq!(
        *state.owner_user_id.read().await,
        owner["user"]["id"].as_i64()
    );
    let policy: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("admin_policies.json")).unwrap())
            .unwrap();
    assert_eq!(
        policy["frontend_app_metadata"]["displayName"],
        "Family community"
    );
    assert_eq!(
        app.clone()
            .oneshot(register_request("uninvited"))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let key = std::fs::read(dir.path().join("wabidb/root_key")).unwrap();
    drop(app);
    drop(state);
    let (reopened, app) = reopen_managed_server(dir.path()).await;
    assert!(!setup_required(&app).await);
    assert_eq!(
        *reopened.owner_user_id.read().await,
        owner["user"]["id"].as_i64()
    );
    assert_eq!(
        std::fs::read(dir.path().join("wabidb/root_key")).unwrap(),
        key
    );
    assert_eq!(reopened.wdb.list_channels(None).await.unwrap().len(), 2);
}

#[tokio::test]
async fn desktop_invites_are_owner_only_one_use_and_revoke_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (state, app) = managed_server(dir.path()).await;
    let create = || api_request("/invites", serde_json::json!({"expiresInHours":24}), None);
    assert_eq!(
        app.clone().oneshot(create()).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let owner = managed_owner(&app).await;
    let owner_token = owner["accessToken"].as_str().unwrap();
    let response = app
        .clone()
        .oneshot(api_request(
            "/invites",
            serde_json::json!({"expiresInHours":24}),
            Some(owner_token),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let grant = json_response(response).await;
    let token = grant["token"].as_str().unwrap();
    let (a, b) = tokio::join!(
        app.clone().oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"alice","password":"password123","inviteToken":token}),
            None
        )),
        app.clone().oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"bob","password":"password123","inviteToken":token}),
            None
        )),
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    let (accepted, rejected) = if a.status() == StatusCode::OK {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(accepted.status(), StatusCode::OK);
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    let member = json_response(accepted).await;
    assert_eq!(
        app.clone()
            .oneshot(api_request(
                "/invites",
                serde_json::json!({"expiresInHours":24}),
                member["accessToken"].as_str()
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let new_grant = json_response(
        app.clone()
            .oneshot(api_request(
                "/invites",
                serde_json::json!({"expiresInHours":1}),
                Some(owner_token),
            ))
            .await
            .unwrap(),
    )
    .await;
    let revoke = Request::delete(format!("/invites/{}", new_grant["id"].as_str().unwrap()))
        .header("authorization", format!("Bearer {owner_token}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        app.clone().oneshot(revoke).await.unwrap().status(),
        StatusCode::OK
    );
    drop(app);
    drop(state);
    let (_state, app) = reopen_managed_server(dir.path()).await;
    for invalid in [token, new_grant["token"].as_str().unwrap()] {
        assert_eq!(app.clone().oneshot(api_request("/auth/register", serde_json::json!({"username":"charlie","password":"password123","inviteToken":invalid}), None)).await.unwrap().status(), StatusCode::FORBIDDEN);
    }
    let persisted = std::fs::read_to_string(dir.path().join("join-invites-v1.json")).unwrap();
    assert!(!persisted.contains(token));
}

#[tokio::test]
async fn non_owner_admin_cannot_list_create_or_revoke_invitations() {
    use wabidb::engine::wabi_store::WabiStore;

    let dir = tempfile::tempdir().unwrap();
    let (state, app) = managed_server(dir.path()).await;
    let owner = managed_owner(&app).await;
    let owner_token = owner["accessToken"].as_str().unwrap();
    let owner_id = owner["user"]["id"].as_i64().unwrap();
    let grant = json_response(
        app.clone()
            .oneshot(api_request(
                "/invites",
                serde_json::json!({"expiresInHours":24}),
                Some(owner_token),
            ))
            .await
            .unwrap(),
    )
    .await;
    let response = app
        .clone()
        .oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"alice","password":"password123","inviteToken":grant["token"]}),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let admin = json_response(response).await;
    let admin_token = admin["accessToken"].as_str().unwrap();
    let admin_id = admin["user"]["id"].as_i64().unwrap();
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &serde_json::json!({
                "userId":admin_id,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner_id,
            }),
        )
        .await
        .unwrap();
    assert!(state.is_admin(admin_id).await);

    let new_grant = json_response(
        app.clone()
            .oneshot(api_request(
                "/invites",
                serde_json::json!({"expiresInHours":1}),
                Some(owner_token),
            ))
            .await
            .unwrap(),
    )
    .await;
    let grant_id = new_grant["id"].as_str().unwrap();
    let get = |bearer: &str| {
        Request::get("/invites")
            .header("authorization", format!("Bearer {bearer}"))
            .body(Body::empty())
            .unwrap()
    };
    let delete = |bearer: &str| {
        Request::delete(format!("/invites/{grant_id}"))
            .header("authorization", format!("Bearer {bearer}"))
            .body(Body::empty())
            .unwrap()
    };
    let owner_listing = || async {
        let response = app.clone().oneshot(get(owner_token)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        json_response(response).await["invites"]
            .as_array()
            .unwrap()
            .clone()
    };
    let before = owner_listing().await;

    // An admin who is not the owner cannot list invitations.
    let response = app.clone().oneshot(get(admin_token)).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        json_response(response).await["error"],
        "Owner access required to manage invitations"
    );

    // ...nor revoke the owner's grant: it stays listed and unrevoked.
    assert_eq!(
        app.clone().oneshot(delete(admin_token)).await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    let listed = owner_listing().await;
    let entry = listed
        .iter()
        .find(|invite| invite["id"] == grant_id)
        .expect("the owner's grant is still listed");
    assert_eq!(entry["revoked"], false);

    // ...nor create one: the owner's listing does not grow.
    assert_eq!(
        app.clone()
            .oneshot(api_request(
                "/invites",
                serde_json::json!({"expiresInHours":24}),
                Some(admin_token),
            ))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(owner_listing().await.len(), before.len());

    // The owner still revokes the same grant.
    assert_eq!(
        app.clone().oneshot(delete(owner_token)).await.unwrap().status(),
        StatusCode::OK
    );
    let listed = owner_listing().await;
    let entry = listed
        .iter()
        .find(|invite| invite["id"] == grant_id)
        .unwrap();
    assert_eq!(entry["revoked"], true);
}

#[tokio::test]
async fn damaged_admission_policy_never_reopens_registration() {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(test_config(dir.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        app.clone()
            .oneshot(register_request("owner"))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    for bytes in [
        "{broken",
        "[]",
        r#"{"auth_policy":{"allowRegister":"false"}}"#,
        r#"{"auth_policy":{"mode":"unknown"}}"#,
    ] {
        std::fs::write(dir.path().join("admin_policies.json"), bytes).unwrap();
        assert_eq!(
            app.clone()
                .oneshot(register_request("outsider"))
                .await
                .unwrap()
                .status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("admin_policies.json")).unwrap(),
            bytes
        );
    }
}

#[tokio::test]
async fn incomplete_existing_database_is_preserved_without_replacement_key() {
    let dir = tempfile::tempdir().unwrap();
    let config = test_config(dir.path());
    let state = AppState::new(config.clone()).await.unwrap();
    drop(state);
    let key_path = dir.path().join("wabidb/root_key");
    let original_key = std::fs::read(&key_path).unwrap();
    std::fs::remove_file(&key_path).unwrap();
    assert!(AppState::new(config.clone()).await.is_err());
    assert!(!key_path.exists());
    std::fs::write(&key_path, &original_key).unwrap();
    let manifest = dir.path().join("wabidb/storage-manifest.json");
    let original_manifest = std::fs::read(&manifest).unwrap();
    std::fs::remove_file(&manifest).unwrap();
    assert!(AppState::new(config.clone()).await.is_err());
    assert!(!manifest.exists());
    assert_eq!(std::fs::read(&key_path).unwrap(), original_key);
    std::fs::write(&manifest, original_manifest).unwrap();
    writer_drain::app_state(&config).await.unwrap();
}

#[tokio::test]
async fn fenced_authority_refuses_to_boot_or_serve_sidecar_routes() {
    let dir = tempfile::tempdir().unwrap();
    let config = test_config(dir.path());
    let state = AppState::new(config.clone()).await.unwrap();
    std::fs::write(dir.path().join("jwt_secret"), config.jwt_secret.as_bytes()).unwrap();
    drop(state);
    wait_for_writer_drain(dir.path()).await;
    let fenced = std::process::Command::new(env!("CARGO_BIN_EXE_wabi-instance-snapshot"))
        .arg("fence-stopped")
        .arg("--data-dir")
        .arg(dir.path())
        .output()
        .unwrap();
    assert!(
        fenced.status.success(),
        "{}",
        String::from_utf8_lossy(&fenced.stderr)
    );
    assert!(dir.path().join("wabidb/writer-fenced-v1").exists());
    let error = match AppState::new(config).await {
        Ok(_) => panic!("fenced Authority unexpectedly booted"),
        Err(error) => error,
    };
    assert!(error.to_string().contains("writer-fenced"), "{error}");
    std::fs::remove_file(dir.path().join("jwt_secret")).unwrap();
    let _ = std::fs::remove_dir_all(dir.path().join("uploads"));
    let logs = tempfile::tempdir().unwrap();
    let process = std::process::Command::new(env!("CARGO_BIN_EXE_wabi-server"))
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("0")
        .arg("--data-dir")
        .arg(dir.path())
        .env("WABI_SERVER_ROLE", "authority")
        .env_remove("WABI_PURGE_ORPHANS")
        .env("WABI_LOG_DIR", logs.path())
        .output()
        .unwrap();
    assert!(!process.status.success());
    assert!(String::from_utf8_lossy(&process.stderr).contains("writer-fenced"));
    assert!(!dir.path().join("jwt_secret").exists());
    assert!(!dir.path().join("uploads").exists());
}

#[tokio::test]
async fn encrypted_stopped_move_preserves_community_id_and_retires_original() {
    use wabi_server::community_roster::{RosterEntry, RosterRole, RosterUpdate};
    use wabidb::engine::wabi_store::WabiStore;

    let root = tempfile::tempdir().unwrap();
    let old_data = root.path().join("old-data");
    let old_uploads = old_data.join("uploads");
    std::fs::create_dir_all(&old_uploads).unwrap();
    let old_config = test_config(&old_data);
    let state = AppState::new(old_config.clone()).await.unwrap();
    let community_id = state.community_roster.community_id().to_string();
    state
        .community_roster
        .update_db(
            RosterUpdate {
                expected_version: 0,
                entries: vec![
                    RosterEntry {
                        node_id: "old".into(),
                        role: RosterRole::Authority,
                        url: "https://old.example".into(),
                    },
                    RosterEntry {
                        node_id: "new".into(),
                        role: RosterRole::Anchor,
                        url: "https://new.example".into(),
                    },
                ],
            },
            state.wdb.engine(),
            0,
        )
        .await
        .unwrap();
    std::fs::write(
        old_data.join("jwt_secret"),
        old_config.jwt_secret.as_bytes(),
    )
    .unwrap();
    drop(state);
    wait_for_writer_drain(&old_data).await;

    let snapshot_binary = env!("CARGO_BIN_EXE_wabi-instance-snapshot");
    let identity = root.path().join("recovery.agekey");
    let keygen = std::process::Command::new(snapshot_binary)
        .arg("keygen")
        .arg("--identity-file")
        .arg(&identity)
        .output()
        .unwrap();
    assert!(
        keygen.status.success(),
        "{}",
        String::from_utf8_lossy(&keygen.stderr)
    );
    let recipient = String::from_utf8(keygen.stdout)
        .unwrap()
        .lines()
        .find_map(|line| line.strip_prefix("Recipient: ").map(str::to_string))
        .unwrap();
    let retired = std::process::Command::new(snapshot_binary)
        .arg("fence-stopped")
        .arg("--data-dir")
        .arg(&old_data)
        .output()
        .unwrap();
    assert!(
        retired.status.success(),
        "{}",
        String::from_utf8_lossy(&retired.stderr)
    );
    let archive = root.path().join("handoff.age");
    let exported = std::process::Command::new(snapshot_binary)
        .arg("export")
        .arg("--data-dir")
        .arg(&old_data)
        .arg("--uploads-dir")
        .arg(&old_uploads)
        .arg("--recipient")
        .arg(&recipient)
        .arg("--output")
        .arg(&archive)
        .output()
        .unwrap();
    assert!(
        exported.status.success(),
        "{}",
        String::from_utf8_lossy(&exported.stderr)
    );
    let restored_root = root.path().join("new-host");
    let restored = std::process::Command::new(snapshot_binary)
        .arg("restore")
        .arg("--input")
        .arg(&archive)
        .arg("--identity-file")
        .arg(&identity)
        .arg("--target-root")
        .arg(&restored_root)
        .arg("--controlled-move")
        .output()
        .unwrap();
    assert!(
        restored.status.success(),
        "{}",
        String::from_utf8_lossy(&restored.stderr)
    );
    assert!(restored_root
        .join("data/wabidb/activation-pending-v1")
        .exists());
    let premature = match AppState::new(test_config(&restored_root.join("data"))).await {
        Ok(_) => panic!("controlled-move restore booted before receipt activation"),
        Err(error) => error,
    };
    assert!(
        premature.to_string().contains("activation-pending"),
        "{premature}"
    );
    let pending_data = restored_root.join("data");
    std::fs::remove_file(pending_data.join("jwt_secret")).unwrap();
    let _ = std::fs::remove_dir_all(pending_data.join("uploads"));
    let logs = tempfile::tempdir().unwrap();
    let process = std::process::Command::new(env!("CARGO_BIN_EXE_wabi-server"))
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("0")
        .arg("--data-dir")
        .arg(&pending_data)
        .env("WABI_SERVER_ROLE", "authority")
        .env("WABI_LOG_DIR", logs.path())
        .output()
        .unwrap();
    assert!(!process.status.success());
    assert!(String::from_utf8_lossy(&process.stderr).contains("activation-pending"));
    assert!(!pending_data.join("jwt_secret").exists());
    assert!(!pending_data.join("uploads").exists());
    std::fs::write(
        pending_data.join("jwt_secret"),
        old_config.jwt_secret.as_bytes(),
    )
    .unwrap();
    std::fs::create_dir_all(pending_data.join("uploads")).unwrap();
    let receipt = root.path().join("fence-receipt.json");
    let fenced = std::process::Command::new(snapshot_binary)
        .arg("fence-stopped")
        .arg("--data-dir")
        .arg(&old_data)
        .arg("--archive")
        .arg(&archive)
        .arg("--receipt")
        .arg(&receipt)
        .output()
        .unwrap();
    assert!(
        fenced.status.success(),
        "{}",
        String::from_utf8_lossy(&fenced.stderr)
    );
    assert!(AppState::new(old_config).await.is_err());
    let activated = std::process::Command::new(snapshot_binary)
        .arg("activate-restored")
        .arg("--target-root")
        .arg(&restored_root)
        .arg("--receipt")
        .arg(&receipt)
        .output()
        .unwrap();
    assert!(
        activated.status.success(),
        "{}",
        String::from_utf8_lossy(&activated.stderr)
    );
    assert!(!restored_root
        .join("data/wabidb/activation-pending-v1")
        .exists());

    let replacement = AppState::new(test_config(&restored_root.join("data")))
        .await
        .unwrap();
    assert_eq!(replacement.community_roster.community_id(), community_id);
    assert_eq!(
        replacement.community_roster.signed().unwrap().body.version,
        1
    );
    assert!(!restored_root.join("data/wabidb/writer-fenced-v1").exists());
    replacement
        .community_roster
        .update_db(
            RosterUpdate {
                expected_version: 1,
                entries: vec![RosterEntry {
                    node_id: "new".into(),
                    role: RosterRole::Authority,
                    url: "https://new.example".into(),
                }],
            },
            replacement.wdb.engine(),
            0,
        )
        .await
        .unwrap();
    assert_eq!(
        replacement.community_roster.signed().unwrap().body.version,
        2
    );
    assert_eq!(replacement.community_roster.community_id(), community_id);
    replacement
        .wdb
        .create_user("after-move", None, "test-hash")
        .await
        .unwrap();

    // A retired site rejoins from the new Authority's complete stopped state,
    // never by removing the fence from its original data tree.
    drop(replacement);
    let new_data = restored_root.join("data");
    wait_for_writer_drain(&new_data).await;
    let reseed_archive = root.path().join("reseed.age");
    let exported = std::process::Command::new(snapshot_binary)
        .arg("export")
        .arg("--data-dir")
        .arg(&new_data)
        .arg("--uploads-dir")
        .arg(new_data.join("uploads"))
        .arg("--recipient")
        .arg(&recipient)
        .arg("--output")
        .arg(&reseed_archive)
        .output()
        .unwrap();
    assert!(
        exported.status.success(),
        "{}",
        String::from_utf8_lossy(&exported.stderr)
    );
    let rejoined_root = root.path().join("old-host-reseeded");
    let restored = std::process::Command::new(snapshot_binary)
        .arg("restore")
        .arg("--input")
        .arg(&reseed_archive)
        .arg("--identity-file")
        .arg(&identity)
        .arg("--target-root")
        .arg(&rejoined_root)
        .arg("--passive-replica")
        .output()
        .unwrap();
    assert!(
        restored.status.success(),
        "{}",
        String::from_utf8_lossy(&restored.stderr)
    );
    let rejoined_data = rejoined_root.join("data");
    assert!(old_data.join("wabidb/writer-fenced-v1").exists());
    assert!(rejoined_data.join("wabidb/writer-fenced-v1").exists());
    assert_eq!(
        std::fs::read(old_data.join("wabidb/root_key")).unwrap(),
        std::fs::read(rejoined_data.join("wabidb/root_key")).unwrap()
    );
    let old_boot = match AppState::new(test_config(&old_data)).await {
        Ok(_) => panic!("retired Authority started from its fenced tree"),
        Err(error) => error,
    };
    assert!(old_boot.to_string().contains("writer-fenced"));
    let rejoined_boot = match AppState::new(test_config(&rejoined_data)).await {
        Ok(_) => panic!("reseeded passive tree started as an Authority"),
        Err(error) => error,
    };
    assert!(rejoined_boot.to_string().contains("writer-fenced"));

    let key_hex = std::fs::read_to_string(rejoined_data.join("wabidb/root_key")).unwrap();
    let key: [u8; 32] = hex::decode(key_hex.trim()).unwrap().try_into().unwrap();
    let passive = wabidb::engine::WabiDbEngine::open(wabidb::engine::WabiDbConfig::new(
        rejoined_data.join("wabidb"),
        wabidb::crypto::bootstrap::BootstrapSource::Provided(key),
    ))
    .await
    .unwrap();
    assert!(passive.durable_writer_fenced());
    let mut after_move_user = false;
    passive.projection_state().for_each("users", |_, value| {
        if let Ok(user) = wabidb::projections::users::decode_record(value) {
            after_move_user |= user.username == "after-move";
        }
    });
    assert!(
        after_move_user,
        "reseeded passive tree lost the new Authority's write"
    );
}

fn request_from(path: &str, body: serde_json::Value, bearer: Option<&str>, last_octet: u8) -> Request<Body> {
    let mut request = api_request(path, body, bearer);
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([10, 9, 8, last_octet], 42001))));
    request
}

async fn identity_server() -> (tempfile::TempDir, Arc<AppState>, axum::Router) {
    let tmp = tempfile::TempDir::new().unwrap();
    let state = Arc::new(AppState::new(test_config(tmp.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    (tmp, state, app)
}

async fn account_names(state: &AppState) -> Vec<(String, Option<String>)> {
    use wabidb::engine::wabi_store::WabiStore;
    let mut names: Vec<_> = state
        .wdb
        .list_users()
        .await
        .unwrap()
        .into_iter()
        .map(|user| (user.username, user.handle))
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn registration_refuses_duplicate_or_malformed_handles() {
    let (_tmp, state, app) = identity_server().await;
    let owner = app.clone().oneshot(register_request("ronin")).await.unwrap();
    assert_eq!(owner.status(), StatusCode::OK);
    let before = account_names(&state).await;

    let long = "a".repeat(10_000);
    let attempts = [
        ("ronin", true),
        ("RONIN", true),
        ("@ronin", true),
        ("hermes-bot", false),
        ("ro\u{202e}nin", false),
        ("has space", false),
        ("line\nbreak", false),
        (long.as_str(), false),
    ];
    for (index, (handle, taken)) in attempts.into_iter().enumerate() {
        let response = app
            .clone()
            .oneshot(request_from(
                "/auth/register",
                serde_json::json!({"username":"ronin-2","password":"password123","handle":handle}),
                None,
                index as u8 + 1,
            ))
            .await
            .unwrap();
        let status = response.status();
        if taken {
            assert!(
                matches!(status, StatusCode::BAD_REQUEST | StatusCode::CONFLICT),
                "a handle equal to another account's handle was accepted: {handle:?} -> {status}"
            );
        } else {
            assert_eq!(status, StatusCode::BAD_REQUEST, "malformed handle {:?} was accepted", handle.chars().take(20).collect::<String>());
        }
    }
    assert_eq!(account_names(&state).await, before, "a refused registration created an account");

    // A well-formed unique handle still works, and is stored lowercased.
    let alice = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"alice","password":"password123","handle":"@Ali"}),
            None,
            40,
        ))
        .await
        .unwrap();
    assert_eq!(alice.status(), StatusCode::OK);
    assert_eq!(json_response(alice).await["user"]["handle"], "ali");

    // A later username equal to that handle is refused.
    let ali = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"Ali","password":"password123"}),
            None,
            41,
        ))
        .await
        .unwrap();
    assert!(
        matches!(ali.status(), StatusCode::BAD_REQUEST | StatusCode::CONFLICT),
        "a username equal to another account's handle was accepted: {}",
        ali.status()
    );
    let names = account_names(&state).await;
    assert_eq!(names.len(), 2, "{names:?}");
    assert_eq!(
        names.iter().filter(|(_, handle)| handle.as_deref() == Some("ronin")).count(),
        1,
        "{names:?}"
    );
}

fn write_auth_policy(dir: &Path, auth_policy: serde_json::Value) {
    std::fs::write(
        dir.join("admin_policies.json"),
        serde_json::to_vec(&serde_json::json!({ "auth_policy": auth_policy })).unwrap(),
    )
    .unwrap();
}

async fn public_auth_policy(app: &axum::Router) -> serde_json::Value {
    let response = app
        .clone()
        .oneshot(Request::get("/public/auth-policy").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    json_response(response).await
}

// Owner's answer to question 1: guests are admitted only when the saved join
// setting says allowGuest true. No saved setting, or one without a true
// allowGuest, refuses guests, and the public policy says so to every client.
#[tokio::test]
async fn guest_login_is_refused_until_the_owner_turns_guest_access_on() {
    let (tmp, state, app) = identity_server().await;
    let before = account_names(&state).await;
    let guest = |octet: u8| {
        request_from("/auth/guest", serde_json::json!({"username":"visitor"}), None, octet)
    };

    // (1) Nothing saved.
    let response = app.clone().oneshot(guest(1)).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(json_response(response).await["error"], "Guest access is disabled on this server");
    assert_eq!(account_names(&state).await, before);
    assert_eq!(public_auth_policy(&app).await["allowGuest"], false);

    // (2) A saved open policy that never mentions allowGuest.
    let open_without_guest = serde_json::json!({
        "mode": "open", "allowRegister": true, "emailVerifyRequired": false,
    });
    write_auth_policy(tmp.path(), open_without_guest.clone());
    let response = app.clone().oneshot(guest(2)).await.unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(json_response(response).await["error"], "Guest access is disabled on this server");
    assert_eq!(account_names(&state).await, before);
    let public = public_auth_policy(&app).await;
    assert_eq!(public["allowGuest"], false);
    assert_eq!(public["mode"], "open");

    // (3) A malformed allowGuest is reported as off to clients.
    let mut malformed = open_without_guest.clone();
    malformed["allowGuest"] = serde_json::json!("yes");
    write_auth_policy(tmp.path(), malformed);
    assert_eq!(public_auth_policy(&app).await["allowGuest"], false);
    let response = app.clone().oneshot(guest(3)).await.unwrap();
    assert_ne!(response.status(), StatusCode::OK);
    assert_eq!(account_names(&state).await, before);

    // (4) Allowed twin: the owner turned guest access on.
    let mut open_with_guest = open_without_guest;
    open_with_guest["allowGuest"] = serde_json::json!(true);
    write_auth_policy(tmp.path(), open_with_guest);
    assert_eq!(public_auth_policy(&app).await["allowGuest"], true);
    let response = app.clone().oneshot(guest(4)).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_response(response).await["user"]["isRegistered"], false);
}

fn allow_guests(dir: &Path) {
    write_auth_policy(
        dir,
        serde_json::json!({
            "mode": "open", "allowGuest": true, "allowRegister": true, "emailVerifyRequired": false,
        }),
    );
}

#[tokio::test]
async fn register_and_guest_apply_username_rules() {
    let (tmp, state, app) = identity_server().await;
    allow_guests(tmp.path());
    assert_eq!(app.clone().oneshot(register_request("ronin")).await.unwrap().status(), StatusCode::OK);
    let before = account_names(&state).await;

    let long = "b".repeat(33);
    let refused = ["ronin\u{200b}", " ronin", "ro\u{202e}nin", "a\nb", "a\tb", "hermes-bot", long.as_str()];
    let mut octet = 0u8;
    for name in refused {
        for path in ["/auth/register", "/auth/guest"] {
            octet += 1;
            let response = app
                .clone()
                .oneshot(request_from(
                    path,
                    serde_json::json!({"username":name,"password":"password123"}),
                    None,
                    octet,
                ))
                .await
                .unwrap();
            let status = response.status();
            assert!(
                matches!(status, StatusCode::BAD_REQUEST | StatusCode::CONFLICT),
                "{path} accepted username {name:?}: {status}"
            );
        }
    }
    assert_eq!(account_names(&state).await, before, "a refused join created an account");

    // Allowed: a server-made guest name, a visible guest name, and a
    // registered name with outer whitespace, stored trimmed.
    octet += 1;
    let generated = app
        .clone()
        .oneshot(request_from("/auth/guest", serde_json::json!({}), None, octet))
        .await
        .unwrap();
    assert_eq!(generated.status(), StatusCode::OK);
    octet += 1;
    let visitor = app
        .clone()
        .oneshot(request_from("/auth/guest", serde_json::json!({"username":"visitor"}), None, octet))
        .await
        .unwrap();
    assert_eq!(visitor.status(), StatusCode::OK);
    octet += 1;
    let trimmed = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"  Bea Two ","password":"password123"}),
            None,
            octet,
        ))
        .await
        .unwrap();
    assert_eq!(trimmed.status(), StatusCode::OK);
    assert_eq!(json_response(trimmed).await["user"]["username"], "Bea Two");
    assert_eq!(account_names(&state).await.len(), 4);
}

#[tokio::test]
async fn profile_rename_refuses_newlines_and_invisible_characters() {
    let (_tmp, state, app) = identity_server().await;
    let owner = app.clone().oneshot(register_request("ronin")).await.unwrap();
    assert_eq!(owner.status(), StatusCode::OK);
    let member = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"member","password":"password123","handle":"memb"}),
            None,
            1,
        ))
        .await
        .unwrap();
    assert_eq!(member.status(), StatusCode::OK);
    let member = json_response(member).await;
    let carol = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"carol","password":"password123","handle":"cee"}),
            None,
            2,
        ))
        .await
        .unwrap();
    assert_eq!(carol.status(), StatusCode::OK);
    let token = member["accessToken"].as_str().unwrap();
    let before = account_names(&state).await;

    let put = |body: serde_json::Value| {
        let mut request = Request::put("/user/settings")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(body.to_string()))
            .unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
        request
    };
    for name in ["a\nb", "a\tb", "ron\u{200b}in", "\u{2066}ronin", &"c".repeat(33)] {
        let response = app.clone().oneshot(put(serde_json::json!({"displayName":name}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "rename to {name:?} was accepted");
    }
    // Another account's handle is not a free display name either.
    let taken_handle = app.clone().oneshot(put(serde_json::json!({"displayName":"Cee"}))).await.unwrap();
    assert!(
        matches!(taken_handle.status(), StatusCode::BAD_REQUEST | StatusCode::CONFLICT),
        "a rename to another account's handle was accepted: {}",
        taken_handle.status()
    );
    assert_eq!(account_names(&state).await, before, "a refused rename changed an account");

    // An account renames itself, including to its own handle.
    for name in ["Ronin Two", "Memb"] {
        let response = app.clone().oneshot(put(serde_json::json!({"displayName":name}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "rename to {name:?} was refused");
    }
    assert!(account_names(&state).await.iter().any(|(name, handle)| name == "Memb" && handle.as_deref() == Some("memb")));
}

#[tokio::test]
async fn profile_rename_refuses_the_hermes_bot_name() {
    let (_tmp, state, app) = identity_server().await;
    let owner = app.clone().oneshot(register_request("ronin")).await.unwrap();
    assert_eq!(owner.status(), StatusCode::OK);
    let member = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"member","password":"password123"}),
            None,
            1,
        ))
        .await
        .unwrap();
    assert_eq!(member.status(), StatusCode::OK);
    let token = json_response(member).await["accessToken"].as_str().unwrap().to_owned();
    let before = account_names(&state).await;
    // No bot account exists in this harness, so only an explicit reservation can refuse it.
    for name in ["hermes-bot", "Hermes-Bot", " HERMES-BOT "] {
        let mut request = Request::put("/user/settings")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(serde_json::json!({"displayName":name}).to_string()))
            .unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "rename to {name:?} was accepted");
    }
    assert_eq!(account_names(&state).await, before, "a refused rename changed an account");
}

#[tokio::test]
async fn invite_survives_registration_refused_for_a_taken_handle() {
    let dir = tempfile::tempdir().unwrap();
    let (state, app) = managed_server(dir.path()).await;
    let owner = managed_owner(&app).await;
    let owner_token = owner["accessToken"].as_str().unwrap();
    let invite = || async {
        let response = app
            .clone()
            .oneshot(api_request("/invites", serde_json::json!({"expiresInHours":24}), Some(owner_token)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        json_response(response).await["token"].as_str().unwrap().to_string()
    };
    let first = invite().await;
    let robert = app
        .clone()
        .oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"robert","handle":"bob","password":"password123","inviteToken":first}),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(robert.status(), StatusCode::OK);
    let second = invite().await;
    // The /join page sends no handle, so the handle defaults to "bob".
    for body in [
        serde_json::json!({"username":"Bob","password":"password123","inviteToken":second}),
        serde_json::json!({"username":"dora","handle":"Robert","password":"password123","inviteToken":second}),
        serde_json::json!({"username":"erin","handle":"BOB","password":"password123","inviteToken":second}),
    ] {
        let clash = app.clone().oneshot(api_request("/auth/register", body.clone(), None)).await.unwrap();
        assert_eq!(clash.status(), StatusCode::BAD_REQUEST, "{body} was not refused");
    }
    // The same invite must still admit a non-conflicting name.
    let retry = app
        .clone()
        .oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"carol","password":"password123","inviteToken":second}),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(retry.status(), StatusCode::OK, "the refused registrations burned the invite");
    drop(state);
}

#[tokio::test]
async fn new_names_refuse_every_invisible_format_character() {
    let (tmp, state, app) = identity_server().await;
    allow_guests(tmp.path());
    assert_eq!(app.clone().oneshot(register_request("ronin")).await.unwrap().status(), StatusCode::OK);
    let before = account_names(&state).await;
    let refused = [
        "ronin\u{206A}", "ronin\u{206F}", "ronin\u{E0020}", "ronin\u{E0001}",
        "ronin\u{FE0F}", "ronin\u{E0100}", "ronin\u{180B}", "ronin\u{FFA0}",
        "ronin\u{1BCA0}", "ron\u{2028}in",
    ];
    let mut octet = 0u8;
    for name in refused {
        for path in ["/auth/register", "/auth/guest"] {
            octet += 1;
            let response = app
                .clone()
                .oneshot(request_from(
                    path,
                    serde_json::json!({"username":name,"password":"password123"}),
                    None,
                    octet,
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path} accepted {name:?}");
        }
    }
    assert_eq!(account_names(&state).await, before, "an invisible-character name created an account");
}

/// Ordinary emoji are built with a style mark (U+FE0F) or a joiner (U+200D).
/// They are visible, so a name may hold them, but the marks alone never make
/// two names different.
#[tokio::test]
async fn new_names_may_hold_ordinary_emoji_but_not_a_hidden_twin() {
    use wabidb::engine::wabi_store::WabiStore;
    let (tmp, state, _) = identity_server().await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    allow_guests(tmp.path());
    let mut octet = 0u8;
    let mut post = |path: &str, name: &str| {
        octet += 1;
        request_from(path, serde_json::json!({"username":name,"password":"password123"}), None, octet)
    };
    let mut token = String::new();
    for (path, name) in [
        ("/auth/register", "Rosa \u{2764}\u{FE0F}"),
        ("/auth/register", "dev \u{1F469}\u{1F3FD}\u{200D}\u{1F4BB}"),
        ("/auth/register", "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308} pride"),
        ("/auth/guest", "tea \u{2615}\u{FE0F}"),
        ("/auth/guest", "team 1\u{FE0F}\u{20E3}"),
        ("/auth/guest", "leah \u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}"),
    ] {
        let response = app.clone().oneshot(post(path, name)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path} refused {name:?}");
        let body = json_response(response).await;
        assert_eq!(body["user"]["username"], name);
        if token.is_empty() {
            token = body["accessToken"].as_str().unwrap().to_string();
        }
    }
    let before = account_names(&state).await;
    for name in [
        // The same picture with or without its hidden mark or joiner.
        "Rosa \u{2764}",
        "rosa \u{2764}\u{FE0F}",
        "dev \u{1F469}\u{1F3FD}\u{1F4BB}",
        // Marks that belong to no emoji.
        "mia\u{FE0F}",
        "mia1\u{FE0F}",
        "mia\u{200D}\u{2615}",
        "\u{2615}\u{200D}mia",
        "\u{2615}\u{FE0F}\u{FE0F}",
        "\u{2615}\u{FE0E}",
        "\u{2615}\u{200D}",
        "m\u{200B}ia \u{2615}\u{FE0F}",
        "mia \u{1F3F4}\u{E0067}\u{E0062}",
        // Characters that are drawn as an empty space, and a second space.
        "\u{2800}",
        "mia\u{2800}",
        "mia\u{1D159}",
        "Rosa  \u{2764}\u{FE0F}",
        // Reads as somebody's handle.
        "@rosa",
        " \u{FF20}rosa",
    ] {
        let response = app.clone().oneshot(post("/auth/register", name)).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "accepted {name:?}");
    }
    assert_eq!(account_names(&state).await, before);

    // Keyboards differ in the marks they type, so sign-in does not need them.
    for (typed, password, expected) in [
        ("Rosa \u{2764}", "password123", StatusCode::OK),
        ("Rosa \u{2764}", "password124", StatusCode::UNAUTHORIZED),
        ("Rosa", "password123", StatusCode::UNAUTHORIZED),
    ] {
        let login = request_from("/auth/login", serde_json::json!({"username":typed,"password":password}), None, 200);
        assert_eq!(app.clone().oneshot(login).await.unwrap().status(), expected, "sign-in as {typed:?}");
    }

    // The permanent handle signs in too, with or without its '@', but never into
    // an account that merely has a handle equal to somebody else's name.
    let hash = state.wdb.get_user_by_username("Rosa \u{2764}\u{FE0F}").await.unwrap().unwrap().password_hash;
    state.wdb.create_user("Hana Handle", Some("hana_h"), &hash).await.unwrap();
    let shared = state.wdb.create_user("Older Account", Some("older_a"), &hash).await.unwrap();
    for (typed, password, expected) in [
        ("hana_h", "password123", StatusCode::OK),
        (" @Hana_H ", "password123", StatusCode::OK),
        ("hana_h", "password124", StatusCode::UNAUTHORIZED),
        ("@nobody", "password123", StatusCode::UNAUTHORIZED),
        ("@", "password123", StatusCode::UNAUTHORIZED),
        ("older_a", "password123", StatusCode::OK),
    ] {
        let login = request_from("/auth/login", serde_json::json!({"username":typed,"password":password}), None, 200);
        assert_eq!(app.clone().oneshot(login).await.unwrap().status(), expected, "sign-in as {typed:?}");
    }
    // Accounts from before the look-alike rule can clash. The name wins.
    {
        use wabidb::projections::users::{decode_record, encode_record};
        let projections = state.wdb.engine().projection_state();
        let mut named = decode_record(&projections.get("users", &shared.to_be_bytes()).unwrap()).unwrap();
        named.user_id = shared + 1000;
        named.username = "older_a".into();
        named.handle = None;
        named.password_hash = bcrypt::hash("named-password", 4).unwrap();
        projections.insert("users", named.user_id.to_be_bytes().to_vec(), encode_record(&named), state.wdb.engine().barrier().current());
    }
    for (typed, password, expected) in [
        ("older_a", "password123", StatusCode::UNAUTHORIZED),
        ("@older_a", "password123", StatusCode::UNAUTHORIZED),
        ("older_a", "named-password", StatusCode::OK),
        ("Older Account", "password123", StatusCode::OK),
    ] {
        let login = request_from("/auth/login", serde_json::json!({"username":typed,"password":password}), None, 200);
        assert_eq!(app.clone().oneshot(login).await.unwrap().status(), expected, "sign-in as {typed:?}, account {shared}");
    }

    // Renames, over REST and over the socket.
    let put = |body: serde_json::Value| {
        let mut request = Request::put("/user/settings")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(body.to_string()))
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42002))));
        request
    };
    let renamed = "Rosa \u{2600}\u{FE0F}";
    let response = app.clone().oneshot(put(serde_json::json!({"displayName":renamed}))).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut socket = SocketClient::connect(&app, &token).await;
    let again = "Rosa \u{2B50}\u{FE0F}";
    socket.emit("update-profile", serde_json::json!({"requestId":"emoji","username":again})).await;
    let (event, payload) = socket.event_one_of(&["profile-update-failed", "profile-updated"]).await;
    assert_eq!(event, "profile-updated", "{payload}");
    assert!(account_names(&state).await.iter().any(|(name, _)| name == again));

    // A name stored before these rules: sent back unchanged it never blocks
    // saving another field, and it still cannot be chosen anew.
    let id = state.wdb.get_user_by_username(again).await.unwrap().unwrap().user_id;
    let old = "ro\u{200B}sa";
    state
        .wdb
        .update_user(id, wabidb::domain::UserUpdate { username: Some(old.into()), ..Default::default() })
        .await
        .unwrap();
    let response = app
        .clone()
        .oneshot(put(serde_json::json!({"displayName":old,"statusMessage":"from rest"})))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    socket.emit("update-profile", serde_json::json!({"requestId":"kept","username":old,"bio":"from socket"})).await;
    let (event, payload) = socket.event_one_of(&["profile-update-failed", "profile-updated"]).await;
    assert_eq!(event, "profile-updated", "{payload}");
    let stored = state.wdb.get_user(id).await.unwrap().unwrap();
    assert_eq!(stored.username, old);
    assert_eq!(stored.bio.as_deref(), Some("from socket"));
    assert_eq!(stored.status_message.as_deref(), Some("from rest"));
    let response = app.clone().oneshot(put(serde_json::json!({"displayName":"ro\u{200B}sa2"}))).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn login_accepts_the_same_padded_name_registration_trimmed() {
    let (_tmp, _state, app) = identity_server().await;
    let registered = app
        .clone()
        .oneshot(request_from(
            "/auth/register",
            serde_json::json!({"username":"alice ","password":"password123"}),
            None,
            1,
        ))
        .await
        .unwrap();
    assert_eq!(registered.status(), StatusCode::OK);
    assert_eq!(json_response(registered).await["user"]["username"], "alice");

    for (octet, typed) in [(2u8, "alice "), (3, "alice"), (4, "  ALICE ")] {
        let login = app
            .clone()
            .oneshot(request_from(
                "/auth/login",
                serde_json::json!({"username": typed, "password":"password123"}),
                None,
                octet,
            ))
            .await
            .unwrap();
        assert_eq!(login.status(), StatusCode::OK, "login as {typed:?} refused");
    }
    let wrong = app
        .clone()
        .oneshot(request_from(
            "/auth/login",
            serde_json::json!({"username":"alice ","password":"wrong-password"}),
            None,
            5,
        ))
        .await
        .unwrap();
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
}

// ---------------------------------------------------------------------------
// Question 9: a new or changed name that only looks like another account's
// username or handle is refused on every path that creates or renames an
// account. Names that look different still pass.
// ---------------------------------------------------------------------------

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

/// Minimal Socket.IO polling client (same protocol as
/// profile_appearance_contract.rs), enough to send `update-profile`.
struct SocketClient {
    app: axum::Router,
    sid: String,
    events: Vec<serde_json::Value>,
}

impl SocketClient {
    async fn transport(app: &axum::Router, method: axum::http::Method, path: &str, body: String) -> String {
        let response = tokio::time::timeout(
            Duration::from_secs(3),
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
        .expect("socket timeout")
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(axum::body::to_bytes(response.into_body(), 1024 * 1024).await.unwrap().to_vec()).unwrap()
    }
    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }
    async fn namespace_answer(&mut self) -> String {
        socket_connect::within_connect_deadline(async {
            for _ in 0..20 {
                let batch = Self::transport(&self.app, axum::http::Method::GET, &self.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut self.events);
                for _ in 0..read.pings {
                    Self::transport(&self.app, axum::http::Method::POST, &self.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    return answer;
                }
            }
            panic!("no namespace answer to the connect packet");
        })
        .await
    }
    async fn connect(app: &axum::Router, token: &str) -> Self {
        let open = Self::transport(app, axum::http::Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let handshake: serde_json::Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client = Self { app: app.clone(), sid: handshake["sid"].as_str().unwrap().into(), events: vec![] };
        Self::transport(app, axum::http::Method::POST, &client.path(), format!("40{}", serde_json::json!({"token":token}))).await;
        let connected = client.namespace_answer().await;
        assert!(connected.starts_with("40"), "{connected}");
        client.emit("join", serde_json::json!("test client")).await;
        client.event_one_of(&["init"]).await;
        client
    }
    async fn emit(&self, event: &str, payload: serde_json::Value) {
        Self::transport(&self.app, axum::http::Method::POST, &self.path(), format!("42{}", serde_json::json!([event, payload]))).await;
    }
    async fn event_one_of(&mut self, names: &[&str]) -> (String, serde_json::Value) {
        for _ in 0..20 {
            if let Some(index) = self.events.iter().position(|event| names.iter().any(|name| event[0] == *name)) {
                let event = self.events.remove(index);
                return (event[0].as_str().unwrap().into(), event[1].clone());
            }
            let batch = Self::transport(&self.app, axum::http::Method::GET, &self.path(), String::new()).await;
            for packet in batch.split('\u{1e}') {
                if let Some(payload) = packet.strip_prefix("42") {
                    self.events.push(serde_json::from_str(payload).unwrap());
                } else if packet == "2" {
                    Self::transport(&self.app, axum::http::Method::POST, &self.path(), "3".into()).await;
                }
            }
        }
        panic!("missing {names:?} event");
    }
}

#[tokio::test]
async fn lookalike_names_are_refused_on_register_guest_and_rename() {
    let (tmp, state, _) = identity_server().await;
    let app = create_api_router(state.clone())
        .with_state(state.clone())
        .layer(wabi_server::socketio::create_socket_layer(state.clone()));
    allow_guests(tmp.path());
    let mut octet = 0u8;
    let mut post = |path: &str, body: serde_json::Value, bearer: Option<&str>| {
        octet += 1;
        request_from(path, body, bearer, octet)
    };
    let refused = |status: StatusCode| matches!(status, StatusCode::BAD_REQUEST | StatusCode::CONFLICT);

    assert_eq!(app.clone().oneshot(register_request("ronin")).await.unwrap().status(), StatusCode::OK);
    let alice = app
        .clone()
        .oneshot(post("/auth/register", serde_json::json!({"username":"alice","password":"password123","handle":"ali"}), None))
        .await
        .unwrap();
    assert_eq!(alice.status(), StatusCode::OK);
    let alice = json_response(alice).await;
    let alice_token = alice["accessToken"].as_str().unwrap().to_string();
    let iris = app
        .clone()
        .oneshot(post("/auth/register", serde_json::json!({"username":"Iris","password":"password123"}), None))
        .await
        .unwrap();
    assert_eq!(iris.status(), StatusCode::OK);
    let before = account_names(&state).await;

    // New accounts whose username or handle only looks like an existing one.
    let attempts = [
        ("/auth/register", serde_json::json!({"username":"r\u{043e}nin","password":"password123"})),
        ("/auth/register", serde_json::json!({"username":"\u{ff52}\u{ff4f}\u{ff4e}\u{ff49}\u{ff4e}","password":"password123"})),
        ("/auth/register", serde_json::json!({"username":"r0nin","password":"password123"})),
        ("/auth/register", serde_json::json!({"username":"lris","password":"password123"})),
        ("/auth/guest", serde_json::json!({"username":"R\u{043e}NIN"})),
        ("/auth/register", serde_json::json!({"username":"bob","handle":"r0nin","password":"password123"})),
        ("/auth/register", serde_json::json!({"username":"\u{0430}li","password":"password123"})),
    ];
    for (path, body) in attempts {
        let response = app.clone().oneshot(post(path, body.clone(), None)).await.unwrap();
        let status = response.status();
        assert!(refused(status), "{path} admitted a look-alike name {body}: {status}");
    }
    assert_eq!(account_names(&state).await, before, "a look-alike join created an account");

    // An existing account renames itself to a look-alike: REST and socket.
    let put = |body: serde_json::Value| {
        let mut request = Request::put("/user/settings")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {alice_token}"))
            .body(Body::from(body.to_string()))
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
        request
    };
    let response = app.clone().oneshot(put(serde_json::json!({"displayName":"r\u{043e}nin"}))).await.unwrap();
    assert!(refused(response.status()), "a look-alike rename was accepted: {}", response.status());

    let mut socket = SocketClient::connect(&app, &alice_token).await;
    socket
        .emit("update-profile", serde_json::json!({"requestId":"lookalike","username":"r\u{043e}nin"}))
        .await;
    let (event, payload) = socket.event_one_of(&["profile-update-failed", "profile-updated"]).await;
    assert_eq!(event, "profile-update-failed", "socket look-alike rename was saved: {payload}");
    assert_eq!(payload["profileRequestId"], "lookalike");
    assert_eq!(
        payload["reason"],
        "That name is already taken or looks too much like another account's name"
    );
    assert_eq!(account_names(&state).await, before, "a refused look-alike rename changed an account");

    // Twins: names that look different still pass.
    for (path, body) in [
        ("/auth/register", serde_json::json!({"username":"ronin2","password":"password123"})),
        ("/auth/register", serde_json::json!({"username":"Bea Two","password":"password123"})),
        ("/auth/register", serde_json::json!({"username":"Irma","password":"password123"})),
        ("/auth/guest", serde_json::json!({"username":"visitor"})),
    ] {
        let response = app.clone().oneshot(post(path, body.clone(), None)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path} refused {body}");
    }
    for name in ["Alice", "ali"] {
        let response = app.clone().oneshot(put(serde_json::json!({"displayName":name}))).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "alice could not rename to {name:?}");
    }
    let names = account_names(&state).await;
    assert!(names.contains(&("ronin".into(), Some("ronin".into()))), "{names:?}");
    assert!(names.contains(&("Iris".into(), Some("iris".into()))), "{names:?}");
    assert!(names.contains(&("ali".into(), Some("ali".into()))), "{names:?}");
    assert_eq!(names.len(), 7, "{names:?}");
}

#[tokio::test]
async fn case_only_rename_into_a_lookalike_is_refused() {
    let (_tmp, state, app) = identity_server().await;
    assert_eq!(app.clone().oneshot(register_request("lena")).await.unwrap().status(), StatusCode::OK);
    let iena = app
        .clone()
        .oneshot(request_from("/auth/register", serde_json::json!({"username":"iena","password":"password123"}), None, 1))
        .await
        .unwrap();
    assert_eq!(iena.status(), StatusCode::OK, "iena does not look like lena");
    let token = json_response(iena).await["accessToken"].as_str().unwrap().to_string();
    let before = account_names(&state).await;
    let put = |name: &str| {
        let mut request = Request::put("/user/settings")
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(serde_json::json!({"displayName":name}).to_string()))
            .unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001))));
        request
    };

    // Capital I is drawn like small l, so "Iena" looks like "lena".
    let response = app.clone().oneshot(put("Iena")).await.unwrap();
    assert!(
        matches!(response.status(), StatusCode::BAD_REQUEST | StatusCode::CONFLICT),
        "a case-only rename into a look-alike was accepted: {}",
        response.status()
    );
    assert_eq!(account_names(&state).await, before, "the refused rename changed an account");

    // A re-save of the exact stored name still passes.
    assert_eq!(app.clone().oneshot(put("iena")).await.unwrap().status(), StatusCode::OK);
    assert_eq!(account_names(&state).await, before);
}

#[tokio::test]
async fn lookalike_clash_does_not_burn_an_invite() {
    let dir = tempfile::tempdir().unwrap();
    let (state, app) = managed_server(dir.path()).await;
    let owner = managed_owner(&app).await;
    let owner_token = owner["accessToken"].as_str().unwrap();
    let invite = || async {
        let response = app
            .clone()
            .oneshot(api_request("/invites", serde_json::json!({"expiresInHours":24}), Some(owner_token)))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        json_response(response).await["token"].as_str().unwrap().to_string()
    };
    let first = invite().await;
    let ronin = app
        .clone()
        .oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"ronin","password":"password123","inviteToken":first}),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(ronin.status(), StatusCode::OK);
    let second = invite().await;
    let clash = app
        .clone()
        .oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"r\u{043e}nin","password":"password123","inviteToken":second}),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(clash.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json_response(clash).await["error"],
        "Username looks too much like another account's name"
    );
    let retry = app
        .clone()
        .oneshot(api_request(
            "/auth/register",
            serde_json::json!({"username":"carol","password":"password123","inviteToken":second}),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(retry.status(), StatusCode::OK, "the refused look-alike registration burned the invite");
    drop(state);
}

#[test]
fn wabidb_service_bot_name_matches_the_server_bot() {
    assert_eq!(
        wabidb::projections::users::SERVICE_BOT_NAME,
        wabi_server::api::bots::HERMES_BOT_USERNAME
    );
}
