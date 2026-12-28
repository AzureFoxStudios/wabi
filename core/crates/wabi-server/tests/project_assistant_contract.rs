//! A project bot uses the ordinary wiki API and channel permission boundary.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use std::{path::Path, sync::Arc};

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

fn jwt(state: &AppState, uid: u64) -> String {
    token(state, uid, false)
}

fn guest_jwt(state: &AppState, uid: u64) -> String {
    token(state, uid, true)
}

fn token(state: &AppState, uid: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    format!("Bearer {token}")
}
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
            jwt_secret: "project-wiki-bot-test-only".into(),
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

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    credential: &str,
    body: Value,
) -> (StatusCode, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", credential)
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

async fn fixture() -> (
    tempfile::TempDir,
    Arc<AppState>,
    Router,
    String,
    String,
    u64,
    u64,
    String,
) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    state
        .set_addon_enabled("project-workers", true)
        .await
        .unwrap();
    let human = state.wdb.create_user("human", None, "hash").await.unwrap();
    let bot = state.wdb.create_user("worker", None, "hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let channel = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    for uid in [human, bot] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let h = jwt(&state, human);
    (
        dir,
        state,
        app,
        h,
        format!("Bot {token}"),
        human,
        bot,
        channel,
    )
}
async fn start(app: &Router, channel: &str, human: &str, bot: u64, mode: &str) -> Value {
    let (s,r) = request(app, Method::POST, &format!("/projects/{channel}/runs"), human, json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":mode,"prompt":"A bounded test","providerConsent":true})).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    r
}

async fn enroll(app: &Router, channel: &str, bot: &str, id: &str) -> Value {
    let (status, worker)=request(app,Method::POST,&format!("/projects/{channel}/workers"),bot,json!({"workerId":id,"name":"Test computer","harness":"api_worker","provider":"test","model":"test"})).await;
    assert_eq!(status, StatusCode::OK, "{worker}");
    worker
}

#[tokio::test]
async fn worker_addon_is_opt_in_and_its_kill_switch_stops_registered_writes() {
    let (_dir, state, app, h, b, _human, bot, channel) = fixture().await;
    state
        .set_addon_enabled("project-workers", false)
        .await
        .unwrap();
    let (s, inventory) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/workers"),
        &h,
        json!({}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(inventory["enabled"], false);
    assert!(inventory["workers"].as_array().unwrap().is_empty());
    let id = uuid::Uuid::new_v4().to_string();
    let registration = json!({"workerId":id,"name":"Computer","harness":"api_worker","provider":"test","model":"test"});
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/workers"),
            &b,
            registration.clone()
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    state
        .set_addon_enabled("project-workers", true)
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/workers"),
            &h,
            registration
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    enroll(&app, &channel, &b, &id).await;
    let (_,r)=request(&app,Method::POST,&format!("/projects/{channel}/runs"),&h,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"chat","prompt":"Kill switch","providerConsent":true,"workerId":id})).await;
    let (_, r) = request(
        &app,
        Method::POST,
        &format!(
            "/projects/{channel}/runs/{}/claim",
            r["runId"].as_str().unwrap()
        ),
        &b,
        json!({"expectedRevision":r["revision"],"workerId":id,"provider":"test","model":"test"}),
    )
    .await;
    state
        .set_addon_enabled("project-workers", false)
        .await
        .unwrap();
    let mut complete = action(&r, "complete", json!({"reply":"Must not be accepted"}));
    complete["workerId"] = json!(id);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!(
                "/projects/{channel}/runs/{}/step",
                r["runId"].as_str().unwrap()
            ),
            &b,
            complete
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        state
            .wdb
            .project_run(&channel, r["runId"].as_str().unwrap())
            .unwrap()
            .unwrap()
            .status,
        "running"
    );
}

#[tokio::test]
async fn ordinary_members_cannot_remove_computers_and_bot_revocation_stops_contact() {
    let (_dir, state, app, h, b, _human, bot, channel) = fixture().await;
    let id = uuid::Uuid::new_v4().to_string();
    enroll(&app, &channel, &b, &id).await;
    let member = state.wdb.create_user("member", None, "hash").await.unwrap();
    state
        .wdb
        .add_channel_member(&channel, member, MemberRole::Member)
        .await
        .unwrap();
    let credential = jwt(&state, member);
    let (s, roster) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/workers"),
        &credential,
        json!({}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(roster["workers"][0]["canRemove"], false);
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/projects/{channel}/workers/{id}"),
            &credential,
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/workers/{id}/heartbeat"),
            &h,
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    state
        .wdb
        .remove_channel_member(&channel, bot)
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/workers/{id}/heartbeat"),
            &b,
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (_, roster) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/workers"),
        &h,
        json!({}),
    )
    .await;
    assert!(roster["workers"].as_array().unwrap().is_empty());
}

/// A disposable real Authority for the parameterized two-computer harness.
/// No model is called and no production account/data is used. Never run this
/// fixture against a live store or expose its loopback listener publicly.
#[tokio::test]
#[ignore = "requires the external two-computer recovery harness"]
async fn two_computer_recovery_fixture() {
    let output = std::path::PathBuf::from(
        std::env::var("WABI_RECOVERY_FIXTURE_DIR").expect("fixture output directory"),
    );
    std::fs::create_dir_all(&output).unwrap();
    let (_dir, state, app, h, b, _human, bot, channel) = fixture().await;
    let a = uuid::Uuid::new_v4().to_string();
    let backup = uuid::Uuid::new_v4().to_string();
    for (id, name) in [
        (&a, "Primary test computer"),
        (&backup, "Backup test computer"),
    ] {
        let (s,r)=request(&app,Method::POST,&format!("/projects/{channel}/workers"),&b,json!({"workerId":id,"name":name,"harness":"api_worker","provider":"127.0.0.1","model":"fixture-no-model"})).await;
        assert_eq!(s, StatusCode::OK, "{r}");
    }
    let (s,run)=request(&app,Method::POST,&format!("/projects/{channel}/runs"),&h,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Create exactly one disposable card, then continue from the saved step after interruption.","providerConsent":true,"workerId":a,"recoveryPolicy":{"automatic":true,"backupWorkerIds":[backup],"maxRecoveries":1}})).await;
    assert_eq!(s, StatusCode::OK, "{run}");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let serve_app = Router::new().nest("/api", app.clone());
    let http = tokio::spawn(async move {
        axum::serve(listener, serve_app).await.unwrap();
    });
    let config = json!({"wabi":format!("http://127.0.0.1:{port}"),"channel":channel,"botToken":b.strip_prefix("Bot ").unwrap(),"provider":"http://127.0.0.1:2","apiKey":"fixture-no-provider-key","model":"fixture-no-model","primaryId":a,"backupId":backup});
    let config_path = output.join("connection.json");
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&config_path)
            .unwrap();
        file.write_all(config.to_string().as_bytes()).unwrap();
    }
    #[cfg(not(unix))]
    std::fs::write(&config_path, config.to_string()).unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(420);
    loop {
        let current = state
            .wdb
            .project_run(&channel, run["runId"].as_str().unwrap())
            .unwrap()
            .unwrap();
        if current.status == "completed" {
            assert_eq!(current.worker_id.as_deref(), Some(backup.as_str()));
            assert_eq!(current.recovery_count, 1);
            assert_eq!(current.steps.len(), 2);
            assert_eq!(state.wdb.list_project_tasks(&channel).unwrap().len(), 1);
            // Also expose the current token for A's actual returning write probe.
            std::fs::write(output.join("completed.json"),json!({"runId":current.run_id,"revision":current.revision,"attempt":current.attempt,"steps":current.steps.len(),"recoveryCount":current.recovery_count}).to_string()).unwrap();
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "two-computer fixture timed out"
        );
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    while !output.join("returning-worker-rejected").exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "returning worker did not probe stale write rejection"
        );
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    assert_eq!(state.wdb.list_project_tasks(&channel).unwrap().len(), 1);
    http.abort();
    std::fs::remove_file(config_path).unwrap();
}

#[tokio::test]
async fn registered_workers_recover_expired_attempts_only_with_explicit_policy() {
    let (dir, state, app, h, b, human, bot, channel) = fixture().await;
    let a = uuid::Uuid::new_v4().to_string();
    let backup = uuid::Uuid::new_v4().to_string();
    enroll(&app, &channel, &b, &a).await;
    enroll(&app, &channel, &b, &backup).await;
    let (s,r)=request(&app,Method::POST,&format!("/projects/{channel}/runs"),&h,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Disposable recovery","providerConsent":true,"workerId":a,"recoveryPolicy":{"automatic":true,"backupWorkerIds":[backup],"maxRecoveries":1}})).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    let claim = format!(
        "/projects/{channel}/runs/{}/claim",
        r["runId"].as_str().unwrap()
    );
    let (s, started) = request(
        &app,
        Method::POST,
        &claim,
        &b,
        json!({"expectedRevision":r["revision"],"provider":"test","model":"test","workerId":a}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{started}");
    // A backup cannot take a live attempt, even with the same bot credential.
    assert_eq!(request(&app,Method::POST,&claim,&b,json!({"expectedRevision":started["revision"],"provider":"test","model":"test","workerId":backup})).await.0,StatusCode::CONFLICT);
    let step = format!(
        "/projects/{channel}/runs/{}/step",
        r["runId"].as_str().unwrap()
    );
    let mut create = action(
        &started,
        "create_card",
        json!({"title":"Saved before interruption","status":"todo","priority":"medium"}),
    );
    create["workerId"] = json!(a);
    let (s, saved) = request(&app, Method::POST, &step, &b, create).await;
    assert_eq!(s, StatusCode::OK, "{saved}");
    let mut expired = state
        .wdb
        .project_run(&channel, r["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    expired.lease_until_micros = 1;
    state.wdb.save_project_run(&expired, human).await.unwrap();
    // Lease expiry alone is insufficient while the computer still reports contact.
    assert_eq!(request(&app,Method::POST,&claim,&b,json!({"expectedRevision":expired.revision,"provider":"test","model":"test","workerId":backup})).await.0,StatusCode::CONFLICT);
    let mut missing = state.wdb.project_worker(&channel, &a).unwrap().unwrap();
    missing.last_seen_micros = 1;
    state
        .wdb
        .save_project_worker(&missing, human)
        .await
        .unwrap();
    let (s,recovered)=request(&app,Method::POST,&claim,&b,json!({"expectedRevision":expired.revision,"provider":"test","model":"test","workerId":backup})).await;
    assert_eq!(s, StatusCode::OK, "{recovered}");
    assert_eq!(recovered["recoveryCount"], 1);
    assert_eq!(recovered["workerId"], backup);
    assert_eq!(recovered["steps"].as_array().unwrap().len(), 1);
    // Returning A cannot write with either an old attempt or B's observed revision.
    let mut stale = action(
        &recovered,
        "create_card",
        json!({"title":"Must not exist","status":"todo","priority":"medium"}),
    );
    stale["workerId"] = json!(a);
    assert_eq!(
        request(&app, Method::POST, &step, &b, stale).await.0,
        StatusCode::CONFLICT
    );
    let mut complete = action(
        &recovered,
        "complete",
        json!({"reply":"Resumed saved work"}),
    );
    complete["workerId"] = json!(backup);
    assert_eq!(
        request(&app, Method::POST, &step, &b, complete).await.0,
        StatusCode::OK
    );
    assert_eq!(state.wdb.list_project_tasks(&channel).unwrap().len(), 1);
    let config = state.config.clone();
    drop(app);
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let recovered = state
        .wdb
        .project_run(&channel, r["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(recovered.status, "completed");
    assert_eq!(recovered.recovery_count, 1);
    assert_eq!(state.wdb.project_workers(&channel).unwrap().len(), 2);
}

#[tokio::test]
async fn manual_transfer_and_removed_registration_are_fenced() {
    let (_dir, state, app, h, b, human, bot, channel) = fixture().await;
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let a = uuid::Uuid::new_v4().to_string();
    let backup = uuid::Uuid::new_v4().to_string();
    enroll(&app, &channel, &b, &a).await;
    enroll(&app, &channel, &b, &backup).await;
    let (_,r)=request(&app,Method::POST,&format!("/projects/{channel}/runs"),&h,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"chat","prompt":"Manual recovery","providerConsent":true,"workerId":a})).await;
    let claim = format!(
        "/projects/{channel}/runs/{}/claim",
        r["runId"].as_str().unwrap()
    );
    let (_, r) = request(
        &app,
        Method::POST,
        &claim,
        &b,
        json!({"expectedRevision":r["revision"],"provider":"test","model":"test","workerId":a}),
    )
    .await;
    let mut expired = state
        .wdb
        .project_run(&channel, r["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    expired.lease_until_micros = 1;
    state.wdb.save_project_run(&expired, human).await.unwrap();
    assert_eq!(request(&app,Method::POST,&claim,&b,json!({"expectedRevision":r["revision"],"provider":"test","model":"test","workerId":backup})).await.0,StatusCode::CONFLICT);
    let (s, resumed) = request(
        &app,
        Method::POST,
        &format!(
            "/projects/{channel}/runs/{}/control",
            r["runId"].as_str().unwrap()
        ),
        &h,
        json!({"expectedRevision":r["revision"],"action":"resume","workerId":backup}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{resumed}");
    let (s,r)=request(&app,Method::POST,&claim,&b,json!({"expectedRevision":resumed["revision"],"provider":"test","model":"test","workerId":backup})).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("/projects/{channel}/workers/{backup}"),
            &h,
            json!({})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/workers/{backup}/heartbeat"),
            &b,
            json!({})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let mut complete = action(&r, "complete", json!({"reply":"Must be refused"}));
    complete["workerId"] = json!(backup);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!(
                "/projects/{channel}/runs/{}/step",
                r["runId"].as_str().unwrap()
            ),
            &b,
            complete
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
}

/// Owner's question 32: only the member who asked, or staff who strictly outrank
/// them, sends a request on to another bot. Everybody else keeps it where it is.
#[tokio::test]
async fn only_the_requester_or_higher_staff_moves_a_run_to_another_bot() {
    let w = guardrail_world::world().await;
    let (one, two) = (w.bot("one", &[&w.project]).await, w.bot("two", &[&w.project]).await);
    let (here, also_here, there) = (w.computer(&one, &w.project).await, w.computer(&one, &w.project).await, w.computer(&two, &w.project).await);
    let run = w.asked(w.hana, &one, json!({})).await;
    assert_eq!(w.control(w.milo, &run, "pause", None).await.0, 200);
    let before = w.stored(&run);
    let (status, why) = w.control(w.milo, &run, "resume", Some(&there)).await;
    assert_eq!((status, w.stored(&run)), (403, before), "{why}");
    assert!(why.to_string().contains("Only the person who asked"), "{why}");
    // On the bot it uses now, anybody may.
    assert_eq!(w.control(w.milo, &run, "resume", None).await.1["botUserId"], one.id);
    assert_eq!(w.control(w.milo, &run, "pause", None).await.0, 200);
    assert_eq!(w.control(w.milo, &run, "resume", Some(&also_here)).await.1["botUserId"], one.id);
    assert_eq!(w.control(w.milo, &run, "pause", None).await.0, 200);
    assert_eq!(w.control(w.moderator, &run, "resume", Some(&there)).await.1["botUserId"], two.id);
    // Rank is strict, also while admins may act on other admins.
    std::fs::write(w.file("admin_policies.json"), r#"{"staff_peer_actions":{"adminsOnAdmins":true}}"#).unwrap();
    let admin2 = w.state.wdb.create_user("admin2", None, "x").await.unwrap();
    let given = json!({"userId": admin2, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": w.owner});
    w.state.wdb.ingest_event("rbac", "assign_role", &given).await.unwrap();
    w.join(&w.project, admin2).await;
    for (asked, tries) in [(w.admin, w.moderator), (w.admin, admin2), (w.owner, w.admin)] {
        let run = w.asked(asked, &one, json!({})).await;
        assert_eq!(w.control(tries, &run, "pause", None).await.0, 200);
        assert_eq!(w.control(tries, &run, "resume", Some(&there)).await.0, 403, "{tries} for {asked}");
        assert_eq!(w.stored(&run)["botUserId"], one.id);
    }
    // A backup the requester chose is theirs to use, not everybody's.
    let policy = json!({"workerId": here, "recoveryPolicy": {"automatic": true, "backupWorkerIds": [there], "maxRecoveries": 1}});
    let backed = w.asked(w.hana, &one, policy).await;
    assert_eq!(w.control(w.milo, &backed, "pause", None).await.0, 200);
    assert_eq!(w.control(w.milo, &backed, "resume", Some(&there)).await.0, 403);
    assert_eq!(w.control(w.hana, &backed, "resume", Some(&there)).await.0, 200);

    let own = w.asked(w.milo, &one, json!({})).await;
    let shown = |list: &Value, run: &Value| list["runs"].as_array().unwrap().iter().find(|r| r["runId"] == run["runId"]).unwrap()["viewerMayMove"].clone();
    let path = format!("/projects/{}/runs", w.project);
    let list = w.call(Method::GET, &path, &w.person(w.milo), json!({})).await.1;
    assert_eq!((shown(&list, &run), shown(&list, &own)), (json!(false), json!(true)));
    let list = w.call(Method::GET, &path, &w.person(w.moderator), json!({})).await.1;
    assert_eq!(shown(&list, &run), json!(true));
    let list = w.call(Method::GET, &path, &one.key, json!({})).await.1;
    assert_eq!(shown(&list, &own), Value::Null, "a worker program gets the list it always got");
}

#[tokio::test]
async fn independent_backup_services_require_the_pinned_model_safe_checkpoint_and_remaining_budget()
{
    let (_dir, state, app, h, b, human, bot, channel) = fixture().await;
    let backup_bot = state
        .wdb
        .create_user("backup-service", None, "hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(backup_bot).await.unwrap();
    let backup_auth = format!("Bot {token}");
    state
        .wdb
        .add_channel_member(&channel, backup_bot, MemberRole::Member)
        .await
        .unwrap();
    let a = uuid::Uuid::new_v4().to_string();
    let backup = uuid::Uuid::new_v4().to_string();
    let third = uuid::Uuid::new_v4().to_string();
    enroll(&app, &channel, &b, &a).await;
    enroll(&app, &channel, &backup_auth, &backup).await;
    enroll(&app, &channel, &backup_auth, &third).await;
    let (_,r)=request(&app,Method::POST,&format!("/projects/{channel}/runs"),&h,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"workerId":a,"mode":"work","prompt":"Independent backup service","providerConsent":true,"recoveryPolicy":{"automatic":true,"backupWorkerIds":[backup,third],"maxRecoveries":1}})).await;
    let claim = format!(
        "/projects/{channel}/runs/{}/claim",
        r["runId"].as_str().unwrap()
    );
    let (_, r) = request(
        &app,
        Method::POST,
        &claim,
        &b,
        json!({"expectedRevision":r["revision"],"workerId":a,"provider":"test","model":"test"}),
    )
    .await;
    let (_, visible) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/runs"),
        &backup_auth,
        json!({}),
    )
    .await;
    assert_eq!(visible["runs"][0]["runId"], r["runId"]);
    let mut stored = state
        .wdb
        .project_run(&channel, r["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    stored.lease_until_micros = 1;
    let mut missing = state.wdb.project_worker(&channel, &a).unwrap().unwrap();
    missing.last_seen_micros = 1;
    state
        .wdb
        .save_project_worker(&missing, human)
        .await
        .unwrap();
    stored.pending = Some(wabidb::projections::project_runs::RunStep {
        operation_id: uuid::Uuid::new_v4().to_string(),
        tool: "create_card".into(),
        arguments: json!({"title":"Uncertain"}),
        result: Value::Null,
    });
    state.wdb.save_project_run(&stored, human).await.unwrap();
    let payload = json!({"expectedRevision":stored.revision,"workerId":backup,"provider":"test","model":"test"});
    assert_eq!(
        request(&app, Method::POST, &claim, &backup_auth, payload.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    stored.pending = None;
    state.wdb.save_project_run(&stored, human).await.unwrap();
    let mut wrong_model = payload.clone();
    wrong_model["model"] = json!("different-model");
    assert_eq!(
        request(&app, Method::POST, &claim, &backup_auth, wrong_model)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let (s, recovered) = request(&app, Method::POST, &claim, &backup_auth, payload.clone()).await;
    assert_eq!(s, StatusCode::OK, "{recovered}");
    assert_eq!(recovered["botUserId"], backup_bot);
    assert_eq!(
        request(&app, Method::POST, &claim, &backup_auth, payload)
            .await
            .0,
        StatusCode::CONFLICT
    );
    let original = state
        .wdb
        .project_run(&channel, r["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    let mut exhausted = original.clone();
    exhausted.lease_until_micros = 1;
    state.wdb.save_project_run(&exhausted, human).await.unwrap();
    let mut missing = state
        .wdb
        .project_worker(&channel, &backup)
        .unwrap()
        .unwrap();
    missing.last_seen_micros = 1;
    state
        .wdb
        .save_project_worker(&missing, human)
        .await
        .unwrap();
    assert_eq!(request(&app,Method::POST,&claim,&backup_auth,json!({"expectedRevision":exhausted.revision,"workerId":third,"provider":"test","model":"test"})).await.0,StatusCode::CONFLICT);
    state.wdb.save_project_run(&original, human).await.unwrap();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/workers/{backup}/heartbeat"),
            &backup_auth,
            json!({})
        )
        .await
        .0,
        StatusCode::OK
    );
    let mut complete = action(
        &recovered,
        "complete",
        json!({"reply":"Recovered by the explicitly allowed service"}),
    );
    complete["workerId"] = json!(backup);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!(
                "/projects/{channel}/runs/{}/step",
                r["runId"].as_str().unwrap()
            ),
            &backup_auth,
            complete
        )
        .await
        .0,
        StatusCode::OK
    );
}
async fn claim_run(app: &Router, channel: &str, bot: &str, r: &Value) -> Value {
    let (s, r) = request(
        app,
        Method::POST,
        &format!(
            "/projects/{channel}/runs/{}/claim",
            r["runId"].as_str().unwrap()
        ),
        bot,
        json!({"expectedRevision":r["revision"],"provider":"test","model":"test-model"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    r
}
fn action(r: &Value, tool: &str, args: Value) -> Value {
    json!({"expectedRevision":r["revision"],"attempt":r["attempt"],"operationId":uuid::Uuid::new_v4(),"tool":tool,"arguments":args})
}
#[tokio::test]
async fn human_estimates_are_hidden_protected_preserved_and_replayed() {
    let (dir, state, app, h, b, _, _, channel) = fixture().await;
    let tasks = format!("/projects/{channel}/tasks");
    let fields = json!({"title":"Estimate test","description":"Context","status":"todo","priority":"medium","humanEstimateMinutes":150,"notes":"Decision trail","checklist":[{"id":"step-one","title":"Verify","done":false}]});
    let mut create = fields.clone();
    create["operationId"] = json!(uuid::Uuid::new_v4());
    let (s, card) = request(&app, Method::POST, &tasks, &h, create).await;
    assert_eq!(s, StatusCode::OK, "{card}");
    let path = format!("{tasks}/{}", card["taskId"].as_str().unwrap());
    let (s, read) = request(&app, Method::GET, &path, &b, Value::Null).await;
    assert_eq!(s, StatusCode::OK);
    assert!(read.get("humanEstimateMinutes").is_none());
    let (_, list) = request(&app, Method::GET, &tasks, &b, Value::Null).await;
    assert!(list["tasks"][0].get("humanEstimateMinutes").is_none());
    let mut update = fields.clone();
    update["expectedRevision"] = json!(1);
    update["humanEstimateMinutes"] = Value::Null;
    assert_eq!(
        request(&app, Method::PUT, &path, &b, update.clone())
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    update
        .as_object_mut()
        .unwrap()
        .remove("humanEstimateMinutes");
    update["status"] = json!("done");
    let (s, updated) = request(&app, Method::PUT, &path, &b, update).await;
    assert_eq!(s, StatusCode::OK, "{updated}");
    assert!(updated.get("humanEstimateMinutes").is_none());
    let (_, human) = request(&app, Method::GET, &path, &h, Value::Null).await;
    assert_eq!(human["humanEstimateMinutes"], 150);
    assert_eq!(human["notes"], "Decision trail");
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/projects/{channel}/history"),
            &b,
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (_, history) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/history"),
        &h,
        Value::Null,
    )
    .await;
    assert_eq!(history["history"].as_array().unwrap().len(), 2);
    let config = state.config.clone();
    drop(app);
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state);
    let (_, saved) = request(&app, Method::GET, &path, &h, Value::Null).await;
    assert_eq!(saved["humanEstimateMinutes"], 150);
    assert_eq!(saved["checklist"][0]["id"], "step-one");
    let mut clear = fields;
    clear["humanEstimateMinutes"] = Value::Null;
    clear["expectedRevision"] = json!(2);
    let (s, cleared) = request(&app, Method::PUT, &path, &h, clear).await;
    assert_eq!(s, StatusCode::OK, "{cleared}");
    assert!(cleared["humanEstimateMinutes"].is_null());
}
#[tokio::test]
async fn worker_can_research_and_finish_a_unicode_page_in_bounded_reads() {
    let (_dir, _state, app, h, b, _, bot, channel) = fixture().await;
    let body = "🌱".repeat(6001) + " water";
    let (status, page) = request(&app, Method::POST, &format!("/wiki/{channel}/pages"),
        &h, json!({"title":"Garden", "body":body})).await;
    assert_eq!(status, StatusCode::OK);
    let run = start(&app, &channel, &h, bot, "work").await;
    let run = claim_run(&app, &channel, &b, &run).await;
    let path = format!("/projects/{channel}/runs/{}/step", run["runId"].as_str().unwrap());
    let step = action(&run, "list_pages", json!({"query":"garden water"}));
    let (_, run) = request(&app, Method::POST, &path, &b, step).await;
    assert_eq!(run["steps"][0]["result"]["items"][0]["pageId"], page["pageId"]);
    let step = action(&run, "read_page", json!({"pageId":page["pageId"]}));
    let (_, run) = request(&app, Method::POST, &path, &b, step).await;
    let first = &run["steps"][1]["result"];
    assert_eq!(first["nextOffset"], 12000);
    assert_eq!(first["body"].as_str().unwrap().len(), 24_000);
    let step = action(&run, "read_page", json!({"pageId":page["pageId"], "offset":first["nextOffset"]}));
    let (_, run) = request(&app, Method::POST, &path, &b, step).await;
    let last = &run["steps"][2]["result"];
    assert_eq!(last["body"], "🌱 water");
    assert!(last["nextOffset"].is_null());
}

#[tokio::test]
async fn worker_tools_are_scoped_idempotent_fenced_and_survive_restart() {
    let (dir, state, app, h, b, human, bot, channel) = fixture().await;
    let r = start(&app, &channel, &h, bot, "work").await;
    let r = claim_run(&app, &channel, &b, &r).await;
    let path = format!(
        "/projects/{channel}/runs/{}/step",
        r["runId"].as_str().unwrap()
    );
    let pending = start(&app, &channel, &h, bot, "chat").await;
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!(
                "/projects/{channel}/runs/{}/claim",
                pending["runId"].as_str().unwrap()
            ),
            &b,
            json!({"expectedRevision":1,"provider":"test","model":"test"})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "terminal", json!({}))
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "create_card", json!({"humanEstimateMinutes":1}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let step = action(
        &r,
        "create_card",
        json!({"title":"Worker card","description":"Bounded","status":"todo","priority":"medium"}),
    );
    let (s, r) = request(&app, Method::POST, &path, &b, step.clone()).await;
    assert_eq!(s, StatusCode::OK, "{r}");
    assert_eq!(r["steps"].as_array().unwrap().len(), 1);
    let (s, retry) = request(&app, Method::POST, &path, &b, step).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(retry["revision"], r["revision"]);
    let (s, r) = request(
        &app,
        Method::POST,
        &path,
        &b,
        action(
            &r,
            "create_page",
            json!({"title":"Worker notes","body":"A persisted checkpoint"}),
        ),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{r}");
    let cp = format!(
        "/projects/{channel}/runs/{}/control",
        r["runId"].as_str().unwrap()
    );
    let (s, paused) = request(
        &app,
        Method::POST,
        &cp,
        &h,
        json!({"expectedRevision":r["revision"],"action":"pause"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(
                &r,
                "create_card",
                json!({"title":"Must not exist","status":"todo","priority":"medium"})
            )
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let (_, resumed) = request(
        &app,
        Method::POST,
        &cp,
        &h,
        json!({"expectedRevision":paused["revision"],"action":"resume"}),
    )
    .await;
    let r = claim_run(&app, &channel, &b, &resumed).await;
    let (s, taken) = request(
        &app,
        Method::POST,
        &cp,
        &h,
        json!({"expectedRevision":r["revision"],"action":"takeover"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(taken["status"], "taken_over");
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "complete", json!({"reply":"Too late"}))
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let (_, cards) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/tasks"),
        &h,
        Value::Null,
    )
    .await;
    assert_eq!(cards["tasks"].as_array().unwrap().len(), 1);
    let (_, pages) = request(
        &app,
        Method::GET,
        &format!("/wiki/{channel}/pages"),
        &h,
        Value::Null,
    )
    .await;
    assert_eq!(pages["pages"].as_array().unwrap().len(), 1);
    let config = state.config.clone();
    drop(app);
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let saved = state
        .wdb
        .project_run(&channel, taken["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(saved.status, "taken_over");
    assert_eq!(saved.steps.len(), 2);
    assert!(saved.pending.is_none());
    assert_eq!(saved.created_by_user_id, human);
}
#[tokio::test]
async fn chat_refuses_tools_and_revocation_stops_work() {
    let (_dir, state, app, h, b, human, bot, channel) = fixture().await;
    let r = start(&app, &channel, &h, bot, "chat").await;
    let r = claim_run(&app, &channel, &b, &r).await;
    let path = format!(
        "/projects/{channel}/runs/{}/step",
        r["runId"].as_str().unwrap()
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "list_cards", json!({}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (s, done) = request(
        &app,
        Method::POST,
        &path,
        &b,
        action(&r, "complete", json!({"reply":"An ordinary answer"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(done["status"], "completed");
    let r = start(&app, &channel, &h, bot, "work").await;
    let r = claim_run(&app, &channel, &b, &r).await;
    let path = format!(
        "/projects/{channel}/runs/{}/step",
        r["runId"].as_str().unwrap()
    );
    state
        .wdb
        .remove_channel_member(&channel, human)
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "list_cards", json!({}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    state
        .wdb
        .add_channel_member(&channel, human, MemberRole::Member)
        .await
        .unwrap();
    state
        .wdb
        .remove_channel_member(&channel, bot)
        .await
        .unwrap();
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "list_cards", json!({}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
}
#[tokio::test]
async fn pending_checkpoint_requires_review_after_restart() {
    let (dir, state, app, h, b, _, bot, channel) = fixture().await;
    let r = start(&app, &channel, &h, bot, "work").await;
    let r = claim_run(&app, &channel, &b, &r).await;
    let mut run = state
        .wdb
        .project_run(&channel, r["runId"].as_str().unwrap())
        .unwrap()
        .unwrap();
    run.pending = Some(wabidb::projections::project_runs::RunStep {
        operation_id: uuid::Uuid::new_v4().to_string(),
        tool: "create_page".into(),
        arguments: json!({"title":"Unknown outcome","body":"Review before retry"}),
        result: Value::Null,
    });
    run.revision += 1;
    state.wdb.save_project_run(&run, bot).await.unwrap();
    let config = state.config.clone();
    drop(app);
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    let cp = format!("/projects/{channel}/runs/{}/control", run.run_id);
    let (s, paused) = request(
        &app,
        Method::POST,
        &cp,
        &h,
        json!({"expectedRevision":run.revision,"action":"pause"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(paused["pending"]["tool"], "create_page");
    assert_eq!(
        request(
            &app,
            Method::POST,
            &cp,
            &h,
            json!({"expectedRevision":paused["revision"],"action":"resume"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let (s, taken) = request(
        &app,
        Method::POST,
        &cp,
        &h,
        json!({"expectedRevision":paused["revision"],"action":"takeover"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(taken["pending"]["tool"], "create_page");
}
#[tokio::test]
async fn claim_assigns_the_authenticated_actor_and_preserves_card_details() {
    let (_dir, state, app, h, b, human, bot, channel) = fixture().await;
    let tasks = format!("/projects/{channel}/tasks");
    let (s,card)=request(&app,Method::POST,&tasks,&h,json!({"operationId":uuid::Uuid::new_v4(),"title":"Claim me","status":"todo","priority":"medium","humanEstimateMinutes":90,"notes":"Keep this","checklist":[{"id":"one","title":"First","done":false}]})).await;
    assert_eq!(s, StatusCode::OK);
    let path = format!("{tasks}/{}/claim", card["taskId"].as_str().unwrap());
    let (s, claimed) = request(&app, Method::POST, &path, &h, json!({"expectedRevision":1})).await;
    assert_eq!(s, StatusCode::OK, "{claimed}");
    assert_eq!(claimed["assigneeUserId"], human);
    assert_eq!(claimed["status"], "in_progress");
    assert_eq!(claimed["humanEstimateMinutes"], 90);
    assert_eq!(claimed["notes"], "Keep this");
    assert_eq!(claimed["checklist"].as_array().unwrap().len(), 1);
    assert_eq!(
        request(&app, Method::POST, &path, &b, json!({"expectedRevision":1}))
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        request(&app, Method::POST, &path, &b, json!({"expectedRevision":2}))
            .await
            .0,
        StatusCode::CONFLICT
    );
    let task_path = format!("{tasks}/{}", card["taskId"].as_str().unwrap());
    // A bot does not take a card from the person who holds it; that person can hand it over.
    let hand_over=json!({"expectedRevision":2,"title":"Claim me","description":"","status":"in_progress","priority":"medium","assigneeUserId":bot});
    assert_eq!(request(&app,Method::PUT,&task_path,&b,hand_over.clone()).await.0, StatusCode::FORBIDDEN);
    let (s,_)=request(&app,Method::PUT,&task_path,&h,hand_over).await;
    assert_eq!(s, StatusCode::OK);
    let (s,reassigned)=request(&app,Method::PUT,&task_path,&b,json!({"expectedRevision":3,"title":"Claim me","description":"","status":"in_progress","priority":"medium","assigneeUserId":bot})).await;
    assert_eq!(s, StatusCode::OK, "{reassigned}");
    assert!(reassigned.get("humanEstimateMinutes").is_none());
    let (_, saved) = request(&app, Method::GET, &task_path, &h, Value::Null).await;
    assert_eq!(saved["humanEstimateMinutes"], 90);
    assert_eq!(saved["assigneeUserId"], bot);
    state
        .wdb
        .remove_channel_member(&channel, bot)
        .await
        .unwrap();
    assert_eq!(
        request(&app, Method::POST, &path, &b, json!({"expectedRevision":4}))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
}
#[tokio::test]
async fn step_budget_and_consent_are_enforced_by_the_server() {
    let (_dir, _state, app, h, b, _, bot, channel) = fixture().await;
    assert_eq!(request(&app,Method::POST,&format!("/projects/{channel}/runs"),&h,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Test","providerConsent":false})).await.0,StatusCode::BAD_REQUEST);
    assert_eq!(request(&app,Method::POST,&format!("/projects/{channel}/runs"),&b,json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Test","providerConsent":true})).await.0,StatusCode::FORBIDDEN);
    let r = start(&app, &channel, &h, bot, "work").await;
    let mut r = claim_run(&app, &channel, &b, &r).await;
    let path = format!(
        "/projects/{channel}/runs/{}/step",
        r["runId"].as_str().unwrap()
    );
    for _ in 0..12 {
        let (s, next) = request(
            &app,
            Method::POST,
            &path,
            &b,
            action(&r, "list_cards", json!({})),
        )
        .await;
        assert_eq!(s, StatusCode::OK, "{next}");
        r = next;
    }
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &b,
            action(
                &r,
                "create_card",
                json!({"title":"Over budget","status":"todo","priority":"medium"})
            )
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (s, r) = request(
        &app,
        Method::POST,
        &path,
        &b,
        action(&r, "complete", json!({"reply":"Completed the bounded run"})),
    )
    .await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(r["status"], "completed");
}

/// An account outside the project is refused twice: by the router's
/// `require_channel` layer and again by `admission()` in project_runs.rs.
/// This test fails only if both are removed.
#[tokio::test]
async fn non_member_cannot_list_start_control_or_see_project_workers() {
    let (_dir, state, app, h, b, _, bot, channel) = fixture().await;
    enroll(&app, &channel, &b, &uuid::Uuid::new_v4().to_string()).await;
    let r = start(&app, &channel, &h, bot, "work").await;
    let id = r["runId"].as_str().unwrap();
    let outsider = state.wdb.create_user("outsider", None, "hash").await.unwrap();
    let o = jwt(&state, outsider);
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (method, path, body) in [
        (Method::GET, format!("/projects/{channel}/runs"), json!({})),
        (
            Method::POST,
            format!("/projects/{channel}/runs"),
            json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Outsider run","providerConsent":true}),
        ),
        (
            Method::POST,
            format!("/projects/{channel}/runs/{id}/control"),
            json!({"expectedRevision":r["revision"],"action":"pause"}),
        ),
        (Method::GET, format!("/projects/{channel}/workers"), json!({})),
    ] {
        let (s, body) = request(&app, method.clone(), &path, &o, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{method} {path}: {body}");
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused outsider request wrote something"
    );
    let runs = state.wdb.project_runs(&channel).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, "queued");
    assert_eq!(runs[0].revision, r["revision"].as_u64().unwrap());
    // A member reads the same project.
    let (s, listed) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/runs"),
        &h,
        json!({}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{listed}");
    assert_eq!(listed["runs"][0]["runId"], r["runId"]);
}

/// Question 4 (owner, 2026-12-10): only registered human members may request
/// assistant work or pause, cancel, take over or resume a run. A guest who is a
/// channel member still sees the list of runs.
#[tokio::test]
async fn guests_cannot_request_or_control_assistant_runs() {
    let (_dir, state, app, h, _b, _human, bot, channel) = fixture().await;
    let visitor = state.wdb.create_user("visitor", None, "").await.unwrap();
    state
        .wdb
        .add_channel_member(&channel, visitor, MemberRole::Member)
        .await
        .unwrap();
    let g = guest_jwt(&state, visitor);
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    // (1) A guest cannot request work.
    let (s, body) = request(&app, Method::POST, &format!("/projects/{channel}/runs"), &g, json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Guest run","providerConsent":true})).await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        body["error"],
        "Guests cannot request assistant work; register an account first",
        "{body}"
    );
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused guest request wrote something"
    );
    assert!(state.wdb.project_runs(&channel).unwrap().is_empty());
    // (2) A member's run cannot be controlled by a guest.
    let r = start(&app, &channel, &h, bot, "work").await;
    let id = r["runId"].as_str().unwrap();
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for action in ["pause", "cancel", "takeover", "resume"] {
        let (s, body) = request(
            &app,
            Method::POST,
            &format!("/projects/{channel}/runs/{id}/control"),
            &g,
            json!({"expectedRevision":r["revision"],"action":action}),
        )
        .await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{action}: {body}");
        assert_eq!(
            body["error"],
            "Guests cannot control assistant work; register an account first",
            "{action}: {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused guest control wrote something"
    );
    let run = state.wdb.project_run(&channel, id).unwrap().unwrap();
    assert_eq!(run.status, "queued");
    assert_eq!(run.revision, r["revision"].as_u64().unwrap());
    // (3) The guest still sees the list.
    let (s, listed) = request(
        &app,
        Method::GET,
        &format!("/projects/{channel}/runs"),
        &g,
        json!({}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{listed}");
    assert_eq!(listed["runs"][0]["runId"], r["runId"]);
    // (4) The member who started it can still cancel it.
    let (s, cancelled) = request(
        &app,
        Method::POST,
        &format!("/projects/{channel}/runs/{id}/control"),
        &h,
        json!({"expectedRevision":r["revision"],"action":"cancel"}),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{cancelled}");
    assert_eq!(cancelled["status"], "cancelled");
}

/// A timed-out member passes the router's `require_channel` layer, which does
/// not look at timeouts; only `admission()` in project_runs.rs (and the claim
/// handler's check on the run's creator) refuses these.
#[tokio::test]
async fn member_timed_out_in_the_project_cannot_start_control_or_claim_runs() {
    let (_dir, state, app, h, b, human, bot, channel) = fixture().await;
    enroll(&app, &channel, &b, &uuid::Uuid::new_v4().to_string()).await;
    let r = start(&app, &channel, &h, bot, "work").await;
    let id = r["runId"].as_str().unwrap();
    let until = chrono::Utc::now().timestamp() as u64 + 3600;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, human as i64, "contract timeout", Some(until))
        .await
        .unwrap();
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for (path, credential, body) in [
        (
            format!("/projects/{channel}/runs"),
            &h,
            json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Timed out","providerConsent":true}),
        ),
        (
            format!("/projects/{channel}/runs/{id}/control"),
            &h,
            json!({"expectedRevision":r["revision"],"action":"pause"}),
        ),
        (
            format!("/projects/{channel}/runs/{id}/claim"),
            &b,
            json!({"expectedRevision":r["revision"],"provider":"p","model":"m"}),
        ),
    ] {
        let (s, body) = request(&app, Method::POST, &path, credential, body).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{path}: {body}");
        if credential == &b {
            // The bot is refused because of the member, and is not told why.
            assert!(body.to_string().contains("An account this request needs"), "{path}: {body}");
            assert!(!body.to_string().contains("timed out"), "{path} told about a member's timeout: {body}");
            continue;
        }
        assert!(
            body.to_string().contains("timed out"),
            "{path} was refused for another reason: {body}"
        );
    }
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a timed-out member's run request wrote something"
    );
    let runs = state.wdb.project_runs(&channel).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, "queued");
    assert_eq!(runs[0].revision, r["revision"].as_u64().unwrap());
}

async fn second_bot(state: &AppState, channel: &str) -> String {
    let other = state
        .wdb
        .create_user("second-service", None, "hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(other).await.unwrap();
    state
        .wdb
        .add_channel_member(channel, other, MemberRole::Member)
        .await
        .unwrap();
    format!("Bot {token}")
}

#[tokio::test]
async fn second_granted_bot_cannot_claim_another_bots_run() {
    let (_dir, state, app, h, b, _, bot, channel) = fixture().await;
    let other = second_bot(&state, &channel).await;
    let worker = uuid::Uuid::new_v4().to_string();
    enroll(&app, &channel, &other, &worker).await;
    let r = start(&app, &channel, &h, bot, "work").await;
    let id = r["runId"].as_str().unwrap();
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (s, body) = request(
        &app,
        Method::POST,
        &format!("/projects/{channel}/runs/{id}/claim"),
        &other,
        json!({"expectedRevision":r["revision"],"workerId":worker,"provider":"test","model":"test"}),
    )
    .await;
    assert_eq!(s, StatusCode::CONFLICT, "{body}");
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused claim wrote something"
    );
    let stored = state.wdb.project_run(&channel, id).unwrap().unwrap();
    assert_eq!(stored.bot_user_id, bot);
    assert_eq!(stored.status, "queued");
    assert_eq!(stored.revision, r["revision"].as_u64().unwrap());
    // The assigned bot claims the same run.
    let claimed = claim_run(&app, &channel, &b, &r).await;
    assert_eq!(claimed["status"], "running");
    assert_eq!(claimed["botUserId"], bot);
}

#[tokio::test]
async fn second_granted_bot_cannot_step_another_bots_run() {
    let (_dir, state, app, h, b, _, bot, channel) = fixture().await;
    let other = second_bot(&state, &channel).await;
    let r = start(&app, &channel, &h, bot, "work").await;
    let r = claim_run(&app, &channel, &b, &r).await;
    let id = r["runId"].as_str().unwrap();
    let path = format!("/projects/{channel}/runs/{id}/step");
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (s, body) = request(
        &app,
        Method::POST,
        &path,
        &other,
        action(&r, "list_cards", json!({})),
    )
    .await;
    assert_eq!(s, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(
        state.wdb.engine().projection_state().applied_commit_seq(),
        seq,
        "a refused step wrote something"
    );
    let stored = state.wdb.project_run(&channel, id).unwrap().unwrap();
    assert_eq!(stored.revision, r["revision"].as_u64().unwrap());
    assert!(stored.steps.is_empty());
    // The assigned bot advances the same run with the same step.
    let (s, next) = request(
        &app,
        Method::POST,
        &path,
        &b,
        action(&r, "list_cards", json!({})),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{next}");
    assert_eq!(next["steps"].as_array().unwrap().len(), 1);
}

async fn assistant_security_snapshot(state: &AppState, channel: &str) -> Value {
    json!({
        "runs": state.wdb.project_runs(channel).unwrap(),
        "workers": state.wdb.project_workers(channel).unwrap(),
        "cards": state.wdb.list_project_tasks(channel).unwrap(),
        "pages": state.wdb.list_wiki_pages(channel).await.unwrap(),
    })
}

#[tokio::test]
async fn assistant_mutations_recheck_original_credentials_after_complete_body() {
    use axum::body::Bytes;
    for kind in ["register", "create", "claim", "control", "step"] {
        let (_dir, state, app, h, b, _human, bot, channel) = fixture().await;
        let run = start(&app, &channel, &h, bot, "work").await;
        let run = if kind == "step" {
            claim_run(&app, &channel, &b, &run).await
        } else {
            run
        };
        let id = run["runId"].as_str().unwrap();
        let (credential, path, payload) = match kind {
            "register" => (
                b,
                format!("/projects/{channel}/workers"),
                json!({"workerId":uuid::Uuid::new_v4(),"name":"Revoked computer","harness":"api_worker","provider":"test","model":"test"}),
            ),
            "create" => (
                h,
                format!("/projects/{channel}/runs"),
                json!({"operationId":uuid::Uuid::new_v4(),"botUserId":bot,"mode":"work","prompt":"Revoked request","providerConsent":true}),
            ),
            "claim" => (
                b,
                format!("/projects/{channel}/runs/{id}/claim"),
                json!({"expectedRevision":run["revision"],"provider":"test","model":"test-model"}),
            ),
            "control" => (
                h,
                format!("/projects/{channel}/runs/{id}/control"),
                json!({"expectedRevision":run["revision"],"action":"pause"}),
            ),
            "step" => (
                b,
                format!("/projects/{channel}/runs/{id}/step"),
                action(
                    &run,
                    "create_page",
                    json!({"title":"Revoked worker canary","body":"Must never be published"}),
                ),
            ),
            _ => unreachable!(),
        };
        let original = assistant_security_snapshot(&state, &channel).await;
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (body_tx, body_rx) = tokio::sync::oneshot::channel::<Value>();
        let stream = futures::stream::once(async move {
            let _ = started_tx.send(());
            Ok::<Bytes, std::io::Error>(Bytes::from(body_rx.await.unwrap().to_string()))
        });
        let req = Request::builder()
            .method(Method::POST)
            .uri(&path)
            .header("authorization", &credential)
            .header("content-type", "application/json")
            .body(Body::from_stream(stream))
            .unwrap();
        let caller = tokio::spawn(async move { app.oneshot(req).await.unwrap().status() });
        tokio::time::timeout(std::time::Duration::from_secs(5), started_rx)
            .await
            .unwrap()
            .unwrap();
        if credential.starts_with("Bot ") {
            assert!(state.bot_registry.disable(bot).await.unwrap());
        } else {
            let claims = wabi_server::auth_extractor::decode_token(
                credential.strip_prefix("Bearer ").unwrap(),
                &state.config.jwt_secret,
            )
            .await
            .unwrap();
            state
                .revoke_token_with_exp(claims.jti, claims.exp)
                .await
                .unwrap();
        }
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        body_tx.send(payload).unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), caller)
                .await
                .unwrap()
                .unwrap(),
            StatusCode::UNAUTHORIZED,
            "stale {kind} credential was admitted",
        );
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
        assert_eq!(
            assistant_security_snapshot(&state, &channel).await,
            original
        );
    }
}

#[tokio::test]
async fn assistant_inventory_and_bodyless_mutations_recheck_after_membership_wait() {
    for (kind, is_bot) in [
        ("workers", false),
        ("workers", true),
        ("runs", false),
        ("runs", true),
        ("heartbeat", true),
        ("remove", true),
    ] {
        let (_dir, state, app, h, b, _human, bot, channel) = fixture().await;
        let worker = uuid::Uuid::new_v4().to_string();
        enroll(&app, &channel, &b, &worker).await;
        start(&app, &channel, &h, bot, "work").await;
        let credential = if is_bot { b } else { h };
        let (method, path) = match kind {
            "workers" => (Method::GET, format!("/projects/{channel}/workers")),
            "runs" => (Method::GET, format!("/projects/{channel}/runs")),
            "heartbeat" => (
                Method::POST,
                format!("/projects/{channel}/workers/{worker}/heartbeat"),
            ),
            "remove" => (
                Method::DELETE,
                format!("/projects/{channel}/workers/{worker}"),
            ),
            _ => unreachable!(),
        };
        let original = assistant_security_snapshot(&state, &channel).await;
        let membership = state.membership_gate.write().await;
        let references = Arc::strong_count(&state.membership_gate);
        let req = Request::builder()
            .method(method)
            .uri(&path)
            .header("authorization", &credential)
            .body(Body::empty())
            .unwrap();
        let caller = tokio::spawn(async move { app.oneshot(req).await.unwrap().status() });
        // The owned reader is now waiting at admission, after extraction of
        // the original credential, rather than merely a spawned HTTP future.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while Arc::strong_count(&state.membership_gate) <= references {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        if is_bot {
            assert!(state.bot_registry.disable(bot).await.unwrap());
        } else {
            let claims = wabi_server::auth_extractor::decode_token(
                credential.strip_prefix("Bearer ").unwrap(),
                &state.config.jwt_secret,
            )
            .await
            .unwrap();
            state
                .revoke_token_with_exp(claims.jti, claims.exp)
                .await
                .unwrap();
        }
        let seq = state.wdb.engine().projection_state().applied_commit_seq();
        drop(membership);
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), caller)
                .await
                .unwrap()
                .unwrap(),
            StatusCode::UNAUTHORIZED,
            "{kind} bot={is_bot} bypassed current credentials",
        );
        assert_eq!(
            state.wdb.engine().projection_state().applied_commit_seq(),
            seq
        );
        assert_eq!(
            assistant_security_snapshot(&state, &channel).await,
            original
        );
    }
}

#[tokio::test]
async fn cancelled_worker_step_retains_admission_through_tool_and_checkpoint() {
    let (_dir, state, app, h, b, _human, bot, channel) = fixture().await;
    let run = start(&app, &channel, &h, bot, "work").await;
    let run = claim_run(&app, &channel, &b, &run).await;
    let run_id = run["runId"].as_str().unwrap().to_string();
    let path = format!("/projects/{channel}/runs/{run_id}/step");
    let step = action(
        &run,
        "create_page",
        json!({"title":"Owned completion","body":"Published before rotation"}),
    );
    let writer = state.wdb.project_run_gate().lock().await;
    let caller = tokio::spawn(async move { request(&app, Method::POST, &path, &b, step).await });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while state.membership_gate.try_write().is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let rotation_state = state.clone();
    let mut rotation = tokio::spawn(async move { rotation_state.bot_registry.rotate(bot).await });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let reader = state.bot_registry.authenticate("wbt_queue_probe");
            tokio::pin!(reader);
            if futures::poll!(reader.as_mut()).is_pending() {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(
        !rotation.is_finished(),
        "rotation overtook the admitted tool"
    );
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    assert!(state.membership_gate.try_write().is_err());
    assert!(state
        .wdb
        .list_wiki_pages(&channel)
        .await
        .unwrap()
        .is_empty());
    drop(writer);
    tokio::time::timeout(std::time::Duration::from_secs(5), &mut rotation)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .unwrap();
    let saved = state.wdb.project_run(&channel, &run_id).unwrap().unwrap();
    assert!(saved.pending.is_none());
    assert_eq!(saved.steps.len(), 1);
    assert_eq!(saved.steps[0].tool, "create_page");
    assert_eq!(saved.revision, run["revision"].as_u64().unwrap() + 2);
    let pages = state.wdb.list_wiki_pages(&channel).await.unwrap();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0].body, "Published before rotation");
    assert!(state.membership_gate.try_write().is_ok());
}
