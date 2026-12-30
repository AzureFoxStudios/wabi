//! A project bot uses the ordinary wiki API and channel permission boundary.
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
    let now = chrono::Utc::now().timestamp();
    let token = jsonwebtoken::encode(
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

/// A step-up token as POST /api/auth/stepup mints it, issued `age` seconds ago.
fn stepup_aged(state: &AppState, uid: u64, age: i64) -> (String, String, i64) {
    let iat = chrono::Utc::now().timestamp() - age;
    let jti = uuid::Uuid::new_v4().to_string();
    let exp = iat + wabi_server::auth_extractor::STEPUP_TTL_SECONDS;
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest: false,
            exp,
            iat,
            jti: jti.clone(),
            stepup: true,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    (token, jti, exp)
}

fn stepup(state: &AppState, uid: u64) -> String {
    stepup_aged(state, uid, 0).0
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    credential: &str,
    body: Value,
) -> (StatusCode, Value) {
    request_with(app, method, path, credential, None, body).await
}

/// `request` with an optional X-Stepup-Token header.
async fn request_with(
    app: &Router,
    method: Method,
    path: &str,
    credential: &str,
    stepup: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("authorization", credential)
        .header("content-type", "application/json");
    if let Some(stepup) = stepup {
        builder = builder.header("x-stepup-token", stepup);
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}

#[tokio::test]
async fn bot_wiki_access_follows_project_membership_and_token_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let human = state
        .wdb
        .create_user("project-human", None, "test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let bot = state
        .wdb
        .create_user("project-bot", None, "test-hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let credential = format!("Bot {token}");
    let project = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&project, human, MemberRole::Member)
        .await
        .unwrap();
    let pages = format!("/wiki/{project}/pages");
    let app = create_api_router(state.clone()).with_state(state.clone());

    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/channels/{project}/join"),
            &credential,
            json!(null)
        )
        .await
        .0,
        StatusCode::FORBIDDEN,
    );

    assert_eq!(
        request(&app, Method::GET, &pages, &credential, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &pages,
            &credential,
            json!({"title":"Denied", "body":"x"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );

    let grant = json!({"botUserId":bot, "channelId":project, "allow":true});
    assert_eq!(
        request(
            &app,
            Method::POST,
            "/bot/project-access",
            &credential,
            grant.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN,
    );
    assert_eq!(
        request_with(
            &app,
            Method::POST,
            "/bot/project-access",
            &jwt(&state, human),
            Some(&stepup(&state, human)),
            grant
        )
        .await
        .0,
        StatusCode::OK,
    );
    let (status, created) = request(
        &app,
        Method::POST,
        &pages,
        &credential,
        json!({"title":"Experiment", "body":"Bot notes"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["authorUserId"], bot);
    let page_path = format!("{pages}/{}", created["pageId"].as_str().unwrap());
    let original_edit_token = created["updatedAtMicros"].as_i64().unwrap();
    let edit = json!({"expectedUpdatedAtMicros": original_edit_token, "title":"Experiment", "body":"Bot changed the notes"});
    let (status, changed) = request(&app, Method::PUT, &page_path, &credential, edit.clone()).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["body"], "Bot changed the notes");
    assert!(changed["updatedAtMicros"].as_i64().unwrap() > original_edit_token);
    assert_eq!(
        request(&app, Method::PUT, &page_path, &credential, edit)
            .await
            .0,
        StatusCode::CONFLICT
    );
    let (status, removable) = request(
        &app,
        Method::POST,
        &pages,
        &credential,
        json!({"title":"Temporary", "body":"first"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{removable}");
    let removable_path = format!("{pages}/{}", removable["pageId"].as_str().unwrap());
    let old_token = removable["updatedAtMicros"].as_i64().unwrap();
    let (status, revised) = request(
        &app,
        Method::PUT,
        &removable_path,
        &credential,
        json!({"expectedUpdatedAtMicros": old_token, "title":"Temporary", "body":"second"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{revised}");
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("{removable_path}?expectedUpdatedAtMicros={old_token}"),
            &credential,
            json!(null)
        )
        .await
        .0,
        StatusCode::CONFLICT,
    );
    let new_token = revised["updatedAtMicros"].as_i64().unwrap();
    assert_eq!(
        request(
            &app,
            Method::DELETE,
            &format!("{removable_path}?expectedUpdatedAtMicros={new_token}"),
            &credential,
            json!(null)
        )
        .await
        .0,
        StatusCode::OK,
    );
    assert_eq!(
        request(&app, Method::GET, &pages, &credential, json!(null))
            .await
            .0,
        StatusCode::OK
    );

    assert_eq!(
        request(
            &app,
            Method::POST,
            "/bot/project-access",
            &jwt(&state, human),
            json!({"botUserId":bot, "channelId":project, "allow":false})
        )
        .await
        .0,
        StatusCode::OK,
    );
    assert_eq!(
        request(&app, Method::GET, &pages, &credential, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            &pages,
            &credential,
            json!({"title":"Denied again", "body":"x"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );

    state
        .wdb
        .add_channel_member(&project, bot, MemberRole::Member)
        .await
        .unwrap();
    assert!(state.bot_registry.disable(bot).await.unwrap());
    assert_eq!(
        request(&app, Method::GET, &pages, &credential, json!(null))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(state.wdb.list_wiki_pages(&project).await.unwrap().len(), 1);
}

#[tokio::test]
async fn human_and_bot_share_durable_project_cards_without_lost_edits() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let human = state
        .wdb
        .create_user("board-human", None, "test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let outsider = state
        .wdb
        .create_user("board-outsider", None, "test-hash")
        .await
        .unwrap();
    let bot = state
        .wdb
        .create_user("board-bot", None, "test-hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let human_credential = jwt(&state, human);
    let outsider_credential = jwt(&state, outsider);
    let project = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    let other = state
        .wdb
        .create_channel("Other project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    for id in [&project, &other] {
        state
            .wdb
            .add_channel_member(id, human, MemberRole::Member)
            .await
            .unwrap();
    }
    state
        .wdb
        .add_channel_member(&project, bot, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/projects/{project}/tasks");
    let (status, roster) = request(
        &app,
        Method::GET,
        &format!("/projects/{project}/members"),
        &human_credential,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{roster}");
    assert!(roster["members"]
        .as_array()
        .unwrap()
        .iter()
        .any(|member| member["id"] == bot && member["isBot"] == true));
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/projects/{project}/members"),
            &outsider_credential,
            json!(null)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let create = json!({
        "operationId":"b5058b70-0e04-4c06-9420-fc66e788be57",
        "title":"Build shared board", "description":"first experiment",
        "status":"todo", "priority":"high"
    });
    let (status, created) =
        request(&app, Method::POST, &path, &human_credential, create.clone()).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(created["revision"], 1);
    assert_eq!(created["createdByUserId"], human);
    let task_id = created["taskId"].as_str().unwrap();

    let (status, duplicate) = request(&app, Method::POST, &path, &human_credential, create).await;
    assert_eq!(status, StatusCode::OK, "{duplicate}");
    assert_eq!(duplicate["taskId"], task_id);
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &human_credential,
            json!({
                "operationId":"b5058b70-0e04-4c06-9420-fc66e788be57",
                "title":"Different card", "status":"todo", "priority":"high"
            })
        )
        .await
        .0,
        StatusCode::CONFLICT,
    );
    for (operation_id, title, status, assignee) in [
        ("b5058b70-0e04-4c06-9420-fc66e788be58", "", "todo", None),
        (
            "b5058b70-0e04-4c06-9420-fc66e788be59",
            "Invalid",
            "unknown",
            None,
        ),
        (
            "b5058b70-0e04-4c06-9420-fc66e788be5a",
            "Invalid",
            "todo",
            Some(outsider),
        ),
    ] {
        assert_eq!(
            request(
                &app,
                Method::POST,
                &path,
                &human_credential,
                json!({
                    "operationId":operation_id, "title":title, "status":status,
                    "priority":"high", "assigneeUserId":assignee
                })
            )
            .await
            .0,
            StatusCode::BAD_REQUEST,
        );
    }
    assert_eq!(
        request(
            &app,
            Method::POST,
            &path,
            &human_credential,
            json!({
                "operationId":"not-a-uuid", "title":"Invalid", "status":"todo", "priority":"high"
            })
        )
        .await
        .0,
        StatusCode::BAD_REQUEST,
    );
    let (status, listed) = request(&app, Method::GET, &path, &bot_credential, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);

    let task_path = format!("{path}/{task_id}");
    let bot_edit = json!({
        "expectedRevision":1, "title":"Build shared board", "description":"agent started",
        "status":"in_progress", "priority":"high"
    });
    let (status, updated) = request(
        &app,
        Method::PUT,
        &task_path,
        &bot_credential,
        bot_edit.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["revision"], 2);
    assert_eq!(updated["updatedByUserId"], bot);
    assert_eq!(
        request(&app, Method::PUT, &task_path, &human_credential, bot_edit)
            .await
            .0,
        StatusCode::CONFLICT,
    );
    assert_eq!(
        request(&app, Method::GET, &path, &outsider_credential, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN,
    );
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/projects/{other}/tasks/{task_id}"),
            &human_credential,
            json!(null)
        )
        .await
        .0,
        StatusCode::NOT_FOUND,
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            "/bot/project-access",
            &human_credential,
            json!({"botUserId":bot, "channelId":project, "allow":false})
        )
        .await
        .0,
        StatusCode::OK,
    );
    assert_eq!(
        request(&app, Method::GET, &path, &bot_credential, json!(null))
            .await
            .0,
        StatusCode::FORBIDDEN,
    );
    assert_eq!(
        request(&app, Method::PUT, &task_path, &bot_credential, json!({
            "expectedRevision": 2, "title": "Build shared board", "description": "revoked bot edit",
            "status": "done", "priority": "high"
        })).await.0,
        StatusCode::FORBIDDEN,
    );
    let (_, unchanged) = request(
        &app,
        Method::GET,
        &task_path,
        &human_credential,
        json!(null),
    )
    .await;
    assert_eq!(unchanged["revision"], 2);
    assert_eq!(unchanged["status"], "in_progress");
    assert_eq!(
        request_with(
            &app,
            Method::POST,
            "/bot/project-access",
            &human_credential,
            Some(&stepup(&state, human)),
            json!({"botUserId":bot, "channelId":project, "allow":true})
        )
        .await
        .0,
        StatusCode::OK,
    );
    // Start an edit while admission is being changed. The handler must check
    // membership again after the gate opens, before committing a task event.
    let membership = state.membership_gate.write().await;
    let pending_app = app.clone();
    let pending_path = task_path.clone();
    let pending_credential = bot_credential.clone();
    let pending_edit = tokio::spawn(async move {
        request(&pending_app, Method::PUT, &pending_path, &pending_credential, json!({
            "expectedRevision": 2, "title": "Build shared board", "description": "racing bot edit",
            "status": "done", "priority": "high"
        })).await
    });
    tokio::task::yield_now().await;
    state
        .wdb
        .remove_channel_member(&project, bot)
        .await
        .unwrap();
    drop(membership);
    assert_eq!(pending_edit.await.unwrap().0, StatusCode::FORBIDDEN);
    let (_, unchanged) = request(
        &app,
        Method::GET,
        &task_path,
        &human_credential,
        json!(null),
    )
    .await;
    assert_eq!(unchanged["revision"], 2);
    assert_eq!(
        request_with(
            &app,
            Method::POST,
            "/bot/project-access",
            &human_credential,
            Some(&stepup(&state, human)),
            json!({"botUserId":bot, "channelId":project, "allow":true})
        )
        .await
        .0,
        StatusCode::OK,
    );
    let (status, archived) = request(
        &app,
        Method::PUT,
        &task_path,
        &bot_credential,
        json!({
            "expectedRevision":2, "title":"Build shared board", "description":"finished",
            "status":"archived", "priority":"high"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{archived}");
    assert_eq!(archived["isArchived"], true);
    assert_eq!(archived["revision"], 3);

    let config = state.config.clone();
    drop(app);
    drop(state);
    let restarted = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = create_api_router(restarted.clone()).with_state(restarted);
    let (status, saved) = request(
        &app,
        Method::GET,
        &task_path,
        &human_credential,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["revision"], 3);
    assert_eq!(saved["description"], "finished");
}

/// A planning channel owned by `human` holding one unassigned card. Returns
/// the card's id and the card list as the human sees it.
async fn board_with_one_card(
    state: &Arc<AppState>,
    app: &Router,
) -> (u64, String, String, Value) {
    let human = state
        .wdb
        .create_user("board-owner", None, "test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let project = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&project, human, MemberRole::Member)
        .await
        .unwrap();
    let (status, created) = request(
        app,
        Method::POST,
        &format!("/projects/{project}/tasks"),
        &jwt(state, human),
        json!({
            "operationId":"0c9a3f1e-5d7b-4c2a-9e61-7a8b9c0d1e2f",
            "title":"Shared card", "status":"todo", "priority":"medium"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let task_id = created["taskId"].as_str().unwrap().to_string();
    let (status, listed) = request(
        app,
        Method::GET,
        &format!("/projects/{project}/tasks"),
        &jwt(state, human),
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert_eq!(listed["tasks"].as_array().unwrap().len(), 1);
    (human, project, task_id, listed)
}

/// Sends create, update and claim for the board as `credential`; each must be
/// refused with 403.
async fn card_writes_are_refused(
    app: &Router,
    credential: &str,
    project: &str,
    task_id: &str,
    revision: &Value,
) {
    for (method, path, body) in [
        (
            Method::POST,
            format!("/projects/{project}/tasks"),
            json!({
                "operationId":"6f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0",
                "title":"Refused card", "status":"todo", "priority":"medium"
            }),
        ),
        (
            Method::PUT,
            format!("/projects/{project}/tasks/{task_id}"),
            json!({
                "expectedRevision":revision, "title":"Refused edit",
                "status":"done", "priority":"medium"
            }),
        ),
        (
            Method::POST,
            format!("/projects/{project}/tasks/{task_id}/claim"),
            json!({"expectedRevision":revision}),
        ),
    ] {
        let (status, body) = request(app, method.clone(), &path, credential, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {body}");
    }
}

/// The card list is exactly what it was, and the owner can still edit the card
/// at its current revision, so the 403s above are not a broken route.
async fn board_unchanged_and_owner_still_edits(
    app: &Router,
    owner_credential: &str,
    project: &str,
    task_id: &str,
    before: &Value,
) {
    let (status, after) = request(
        app,
        Method::GET,
        &format!("/projects/{project}/tasks"),
        owner_credential,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{after}");
    assert_eq!(&after, before);
    let card = &after["tasks"][0];
    assert_eq!(card["taskId"], task_id);
    assert_eq!(card["title"], "Shared card");
    assert_eq!(card["assigneeUserId"], Value::Null);
    let (status, edited) = request(
        app,
        Method::PUT,
        &format!("/projects/{project}/tasks/{task_id}"),
        owner_credential,
        json!({
            "expectedRevision":card["revision"], "title":"Owner edit",
            "status":"in_progress", "priority":"medium"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    assert_eq!(edited["title"], "Owner edit");
}

#[tokio::test]
async fn outsider_cannot_create_claim_or_update_project_cards() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (human, project, task_id, before) = board_with_one_card(&state, &app).await;
    let outsider = state
        .wdb
        .create_user("board-stranger", None, "test-hash")
        .await
        .unwrap();
    // A non-member is refused twice: by the require_channel route layer and
    // again by require_participation in each handler. This case proves the
    // pair holds, not either check alone; the timed-out member case below
    // isolates the handler check.
    card_writes_are_refused(
        &app,
        &jwt(&state, outsider),
        &project,
        &task_id,
        &before["tasks"][0]["revision"],
    )
    .await;
    board_unchanged_and_owner_still_edits(&app, &jwt(&state, human), &project, &task_id, &before)
        .await;
}

#[tokio::test]
async fn member_timed_out_in_the_project_cannot_create_claim_or_update_cards() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (human, project, task_id, before) = board_with_one_card(&state, &app).await;
    let member = state
        .wdb
        .create_user("board-member", None, "test-hash")
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&project, member, MemberRole::Member)
        .await
        .unwrap();
    let until = chrono::Utc::now().timestamp() as u64 + 3600;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&project, member as i64, "contract timeout", Some(until))
        .await
        .unwrap();
    // The route layer does not look at timeouts; only require_participation
    // in each handler refuses these.
    card_writes_are_refused(
        &app,
        &jwt(&state, member),
        &project,
        &task_id,
        &before["tasks"][0]["revision"],
    )
    .await;
    // A timeout stops writes, not reads.
    let (status, seen) = request(
        &app,
        Method::GET,
        &format!("/projects/{project}/tasks"),
        &jwt(&state, member),
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{seen}");
    board_unchanged_and_owner_still_edits(&app, &jwt(&state, human), &project, &task_id, &before)
        .await;
}

#[tokio::test]
async fn wabi_bot_ping_requires_text_channel_membership_and_is_visible_to_human() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let human = state
        .wdb
        .create_user("ping-human", None, "test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let bot = state
        .wdb
        .create_user("ping-bot", None, "test-hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let text = state
        .wdb
        .create_channel("Agent test", ChannelKind::Text, human, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&text, human, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let ping = json!({"channel_id":text, "content":"WABI_BOT_PING_OK"});

    assert_eq!(
        request(
            &app,
            Method::POST,
            "/bot/send-message",
            &bot_credential,
            ping.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN,
    );
    // A bot cannot join a text channel by itself; the owner grants it.
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/channels/{text}/join"),
            &bot_credential,
            json!(null)
        )
        .await
        .0,
        StatusCode::FORBIDDEN,
    );
    assert_eq!(
        request_with(
            &app,
            Method::POST,
            "/bot/channel-access",
            &jwt(&state, human),
            Some(&stepup(&state, human)),
            json!({"botUserId":bot, "channelId":text, "allow":true})
        )
        .await
        .0,
        StatusCode::OK,
    );
    let (status, human_ping) = request(
        &app,
        Method::POST,
        "/messages",
        &jwt(&state, human),
        json!({"channel_id":text, "content":"@ping-bot ping"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{human_ping}");
    let ping = json!({"channel_id":text, "content":"WABI_BOT_PING_OK", "replyTo":human_ping["id"]});
    let (status, bot_history) = request(
        &app,
        Method::GET,
        &format!("/messages/{text}"),
        &bot_credential,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{bot_history}");
    assert!(bot_history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["content"] == "@ping-bot ping"
            && message["user_id"] == human.to_string()));
    let (status, sent) = request(
        &app,
        Method::POST,
        "/bot/send-message",
        &bot_credential,
        ping,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{sent}");
    assert_eq!(sent["isBot"], true);
    let (status, history) = request(
        &app,
        Method::GET,
        &format!("/messages/{text}"),
        &jwt(&state, human),
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    assert!(history["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["content"] == "WABI_BOT_PING_OK"
            && message["user_id"] == bot.to_string()));
}

#[tokio::test]
async fn wiki_and_cards_recheck_human_and_bot_credentials_after_body_wait() {
    use axum::body::Bytes;
    for is_bot in [false, true] {
        for operation in [
            "wiki_create",
            "wiki_update",
            "card_create",
            "card_update",
            "card_claim",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let state = server(dir.path()).await;
            let user = state
                .wdb
                .create_user("wiki-writer", None, "hash")
                .await
                .unwrap();
            let project = state
                .wdb
                .create_channel("Project", ChannelKind::Planning, user, false)
                .await
                .unwrap();
            state
                .wdb
                .add_channel_member(&project, user, MemberRole::Member)
                .await
                .unwrap();
            let page = state
                .wdb
                .create_wiki_page(&project, "Original", "original", user, "", "", 0)
                .await
                .unwrap();
            let original = state
                .wdb
                .get_wiki_page(&project, &page)
                .await
                .unwrap()
                .unwrap();
            let card = state
                .wdb
                .create_project_task(
                    &project,
                    "task_control",
                    serde_json::from_value(json!({
                        "title":"Original card", "status":"todo", "priority":"medium",
                    }))
                    .unwrap(),
                    user,
                )
                .await
                .unwrap();
            let credential = if is_bot {
                format!("Bot {}", state.bot_registry.create(user).await.unwrap().0)
            } else {
                jwt(&state, user)
            };
            let (method, path, payload) = match operation {
                "wiki_update" => (
                    Method::PUT,
                    format!("/wiki/{project}/pages/{page}"),
                    json!({
                        "expectedUpdatedAtMicros": original.updated_at_micros,
                        "title":"Forged", "body":"revoked writer canary",
                    }),
                ),
                "wiki_create" => (
                    Method::POST,
                    format!("/wiki/{project}/pages"),
                    json!({"title":"Forged", "body":"revoked writer canary"}),
                ),
                "card_create" => (
                    Method::POST,
                    format!("/projects/{project}/tasks"),
                    json!({
                        "operationId":uuid::Uuid::new_v4().to_string(),"title":"Forged", "status":"todo", "priority":"medium",
                    }),
                ),
                "card_update" => (
                    Method::PUT,
                    format!("/projects/{project}/tasks/task_control"),
                    json!({
                        "expectedRevision":card.revision,"title":"Forged", "status":"todo", "priority":"medium",
                    }),
                ),
                "card_claim" => (
                    Method::POST,
                    format!("/projects/{project}/tasks/task_control/claim"),
                    json!({"expectedRevision":card.revision}),
                ),
                _ => unreachable!(),
            };
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let (body_tx, body_rx) = tokio::sync::oneshot::channel::<Value>();
            let stream = futures::stream::once(async move {
                let _ = started_tx.send(());
                Ok::<Bytes, std::io::Error>(Bytes::from(body_rx.await.unwrap().to_string()))
            });
            let app = create_api_router(state.clone()).with_state(state.clone());
            let req = Request::builder()
                .method(method)
                .uri(&path)
                .header("authorization", &credential)
                .header("content-type", "application/json")
                .body(Body::from_stream(stream))
                .unwrap();
            let pending = tokio::spawn(async move { app.oneshot(req).await.unwrap().status() });
            tokio::time::timeout(std::time::Duration::from_secs(2), started_rx)
                .await
                .unwrap()
                .unwrap();
            if is_bot {
                assert!(state.bot_registry.disable(user).await.unwrap());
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
                tokio::time::timeout(std::time::Duration::from_secs(2), pending)
                    .await
                    .unwrap()
                    .unwrap(),
                StatusCode::UNAUTHORIZED,
                "{path} bot={is_bot}"
            );
            assert_eq!(
                state.wdb.engine().projection_state().applied_commit_seq(),
                seq
            );
            let saved_card = state
                .wdb
                .get_project_task(&project, "task_control")
                .unwrap()
                .unwrap();
            assert_eq!(saved_card.title, "Original card");
            assert_eq!(saved_card.revision, card.revision);
            assert_eq!(state.wdb.list_project_tasks(&project).unwrap().len(), 1);
            assert_eq!(state.wdb.list_wiki_pages(&project).await.unwrap().len(), 1);
            assert_eq!(
                state
                    .wdb
                    .get_wiki_page(&project, &page)
                    .await
                    .unwrap()
                    .unwrap()
                    .body,
                "original"
            );
        }
    }
}

#[tokio::test]
async fn wiki_read_and_delete_recheck_credentials_after_membership_gate_wait() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let user = state
        .wdb
        .create_user("wiki-reader", None, "hash")
        .await
        .unwrap();
    let project = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, user, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&project, user, MemberRole::Member)
        .await
        .unwrap();
    let page = state
        .wdb
        .create_wiki_page(&project, "Original", "original", user, "", "", 0)
        .await
        .unwrap();
    let original = state
        .wdb
        .get_wiki_page(&project, &page)
        .await
        .unwrap()
        .unwrap();
    state
        .wdb
        .create_project_task(
            &project,
            "task_control",
            serde_json::from_value(json!({
                "title":"Original card", "status":"todo", "priority":"medium",
            }))
            .unwrap(),
            user,
        )
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (method, path) in [
        (Method::GET, format!("/projects/{project}/tasks")),
        (
            Method::GET,
            format!("/projects/{project}/tasks/task_control"),
        ),
        (Method::GET, format!("/projects/{project}/history")),
        (Method::GET, format!("/projects/{project}/members")),
        (Method::GET, format!("/wiki/{project}/pages")),
        (Method::GET, format!("/wiki/{project}/pages/{page}")),
        (
            Method::GET,
            format!("/wiki/{project}/pages/{page}/revisions"),
        ),
        (
            Method::DELETE,
            format!(
                "/wiki/{project}/pages/{page}?expectedUpdatedAtMicros={}",
                original.updated_at_micros
            ),
        ),
    ] {
        let credential = jwt(&state, user);
        let claims = wabi_server::auth_extractor::decode_token(
            credential.strip_prefix("Bearer ").unwrap(),
            &state.config.jwt_secret,
        )
        .await
        .unwrap();
        let membership = state.membership_gate.write().await;
        let mut response = Box::pin(
            app.clone().oneshot(
                Request::builder()
                    .method(method)
                    .uri(&path)
                    .header("authorization", credential)
                    .body(Body::empty())
                    .unwrap(),
            ),
        );
        assert!(
            futures::poll!(response.as_mut()).is_pending(),
            "{path} bypassed membership admission"
        );
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            state.revoke_token_with_exp(claims.jti, claims.exp),
        )
        .await
        .unwrap()
        .unwrap();
        drop(membership);
        let response = tokio::time::timeout(std::time::Duration::from_secs(2), response)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
    assert_eq!(
        state
            .wdb
            .get_wiki_page(&project, &page)
            .await
            .unwrap()
            .unwrap()
            .body,
        "original"
    );
}

/// Send a bot message (optionally replying to a trigger) and return the status.
async fn bot_send(app: &Router, credential: &str, channel: &str, content: &str) -> StatusCode {
    bot_reply(app, credential, channel, content, None).await
}

async fn bot_reply(app: &Router, credential: &str, channel: &str, content: &str, reply_to: Option<&str>) -> StatusCode {
    request(
        app,
        Method::POST,
        "/bot/send-message",
        credential,
        json!({"channel_id":channel, "content":content, "replyTo":reply_to}),
    )
    .await
    .0
}

/// A person posts in a channel; returns the new message ID.
async fn human_post(app: &Router, credential: &str, channel: &str, content: &str) -> String {
    let (status, body) = request(
        app,
        Method::POST,
        "/messages",
        credential,
        json!({"channel_id":channel, "content":content}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body["id"].as_str().unwrap().to_string()
}

/// The prompt-injection scenario: a bot that reads one channel must not be
/// able to join, read or post in any other channel the owner did not grant.
#[tokio::test]
async fn bot_reaches_only_owner_granted_channels_and_cannot_join_others() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("scope-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("scope-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("scope-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let granted = state.wdb.create_channel("granted", ChannelKind::Text, owner, false).await.unwrap();
    let other = state.wdb.create_channel("other", ChannelKind::Text, owner, false).await.unwrap();
    for channel in [&granted, &other] {
        for user in [owner, member] {
            state.wdb.add_channel_member(channel, user, MemberRole::Member).await.unwrap();
        }
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let grant = |channel: &str, allow: bool| json!({"botUserId":bot, "channelId":channel, "allow":allow});

    // Nobody but the owner can grant, including the bot itself.
    for credential in [&bot_credential, &jwt(&state, member)] {
        assert_eq!(
            request(&app, Method::POST, "/bot/channel-access", credential, grant(&granted, true)).await.0,
            StatusCode::FORBIDDEN,
        );
    }
    assert_eq!(
        request_with(&app, Method::POST, "/bot/channel-access", &owner_credential, Some(&stepup(&state, owner)), grant(&granted, true)).await.0,
        StatusCode::OK,
    );
    let trigger = human_post(&app, &jwt(&state, member), &granted, "@scope-bot hello").await;
    assert_eq!(bot_reply(&app, &bot_credential, &granted, "in scope", Some(&trigger)).await, StatusCode::OK);
    assert_eq!(
        request(&app, Method::GET, &format!("/messages/{granted}"), &bot_credential, json!(null)).await.0,
        StatusCode::OK,
    );

    // Everything outside the grant is refused: joining, reading and posting.
    assert_eq!(
        request(&app, Method::POST, &format!("/channels/{other}/join"), &bot_credential, json!(null)).await.0,
        StatusCode::FORBIDDEN,
    );
    assert_eq!(bot_send(&app, &bot_credential, &other, "injected").await, StatusCode::FORBIDDEN);
    assert_eq!(
        request(&app, Method::GET, &format!("/messages/{other}"), &bot_credential, json!(null)).await.0,
        StatusCode::FORBIDDEN,
    );
    let (_, other_history) =
        request(&app, Method::GET, &format!("/messages/{other}"), &owner_credential, json!(null)).await;
    assert!(!other_history["messages"].as_array().unwrap().iter().any(|m| m["content"] == "injected"));

    // The owner can review the bot's reach.
    let path = format!("/bot/channel-access?botUserId={bot}");
    assert_eq!(request(&app, Method::GET, &path, &jwt(&state, member), json!(null)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(request(&app, Method::GET, &path, &bot_credential, json!(null)).await.0, StatusCode::FORBIDDEN);
    let (status, listed) = request(&app, Method::GET, &path, &owner_credential, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let ids: Vec<&str> = listed["channels"].as_array().unwrap().iter().map(|c| c["channelId"].as_str().unwrap()).collect();
    assert_eq!(ids, vec![granted.as_str()]);

    // Revoking the grant ends reading and posting at once.
    assert_eq!(
        request(&app, Method::POST, "/bot/channel-access", &owner_credential, grant(&granted, false)).await.0,
        StatusCode::OK,
    );
    assert_eq!(bot_send(&app, &bot_credential, &granted, "after revoke").await, StatusCode::FORBIDDEN);
    assert_eq!(
        request(&app, Method::GET, &format!("/messages/{granted}"), &bot_credential, json!(null)).await.0,
        StatusCode::FORBIDDEN,
    );
    let (_, listed) = request(&app, Method::GET, &path, &owner_credential, json!(null)).await;
    assert!(listed["channels"].as_array().unwrap().is_empty(), "{listed}");
}

/// Conversation membership belongs to the people in it, not the owner.
#[tokio::test]
async fn owner_cannot_grant_a_bot_a_dm_or_group() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("dm-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("dm-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for kind in [ChannelKind::Dm, ChannelKind::GroupDm] {
        let conversation = state.wdb.create_channel("private", kind, owner, false).await.unwrap();
        state.wdb.add_channel_member(&conversation, owner, MemberRole::Member).await.unwrap();
        assert_eq!(
            request_with(
                &app,
                Method::POST,
                "/bot/channel-access",
                &jwt(&state, owner),
                Some(&stepup(&state, owner)),
                json!({"botUserId":bot, "channelId":conversation, "allow":true})
            )
            .await
            .0,
            StatusCode::BAD_REQUEST,
        );
        assert!(!state.wdb.list_channel_members(&conversation).await.unwrap().iter().any(|m| m.user_id == bot));
        assert_eq!(bot_send(&app, &format!("Bot {token}"), &conversation, "x").await, StatusCode::FORBIDDEN);
    }
}

/// The members who added a bot to their DM or group chose a trigger-only bot:
/// the owner cannot let it post there unprompted. Clearing stays possible.
#[tokio::test]
async fn owner_cannot_allow_unprompted_bot_posts_in_a_dm_or_group() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("up-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("up-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("up-bot", None, "test-hash").await.unwrap();
    state.bot_registry.create(bot).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_credential = jwt(&state, owner);
    for kind in [ChannelKind::Dm, ChannelKind::GroupDm] {
        let conversation = state.wdb.create_channel("private", kind, member, false).await.unwrap();
        // The members, not the owner, added the bot.
        for user in [member, bot] {
            state.wdb.add_channel_member(&conversation, user, MemberRole::Member).await.unwrap();
        }
        let (status, body) = request(&app, Method::POST, "/bot/unprompted", &owner_credential,
            json!({"botUserId":bot, "channelId":conversation, "allow":true})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert!(!state.bot_policy.allows_unprompted(bot, &conversation).await);
        let (status, body) = request(&app, Method::POST, "/bot/unprompted", &owner_credential,
            json!({"botUserId":bot, "channelId":conversation, "allow":false})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    // An ordinary channel the owner granted still takes the exception.
    let channel = state.wdb.create_channel("summaries", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&channel, bot, MemberRole::Member).await.unwrap();
    let (status, body) = request(&app, Method::POST, "/bot/unprompted", &owner_credential,
        json!({"botUserId":bot, "channelId":channel, "allow":true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.bot_policy.allows_unprompted(bot, &channel).await);
}

/// An unprompted exception stored for a DM or group before the route refused
/// it is ignored when the bot posts; a person's @-mention still works.
#[tokio::test]
async fn stored_unprompted_exception_in_a_dm_or_group_is_not_honoured() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("legacy-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("legacy-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("legacy-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let member_credential = jwt(&state, member);
    let app = create_api_router(state.clone()).with_state(state.clone());
    for kind in [ChannelKind::Dm, ChannelKind::GroupDm] {
        let conversation = state.wdb.create_channel("legacy-private", kind, member, false).await.unwrap();
        for user in [member, bot] {
            state.wdb.add_channel_member(&conversation, user, MemberRole::Member).await.unwrap();
        }
        // Simulates an allow stored by a build that still accepted it.
        state.bot_policy.set_unprompted(bot, &conversation, true).await.unwrap();
        assert_eq!(bot_send(&app, &bot_credential, &conversation, "unprompted").await, StatusCode::FORBIDDEN, "{kind:?}");
        let call = human_post(&app, &member_credential, &conversation, "@legacy-bot hi").await;
        assert_eq!(bot_reply(&app, &bot_credential, &conversation, "reply", Some(&call)).await, StatusCode::OK, "{kind:?}");
    }
    // A stored exception in an ordinary granted channel still works.
    let channel = state.wdb.create_channel("legacy-text", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&channel, bot, MemberRole::Member).await.unwrap();
    state.bot_policy.set_unprompted(bot, &channel, true).await.unwrap();
    assert_eq!(bot_send(&app, &bot_credential, &channel, "summary").await, StatusCode::OK);
}

/// Listing a bot in admin_user_ids must not turn its token into access to
/// every ordinary channel, or into permission to create channels.
#[tokio::test]
async fn a_bot_listed_as_admin_gets_no_extra_channel_reach() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("admin-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    let bot = state.wdb.create_user("admin-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let channel = state.wdb.create_channel("staff-only", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&channel, owner, MemberRole::Member).await.unwrap();

    let mut config = state.config.clone();
    config.admin_user_ids = vec![bot as i64];
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    assert!(!state.is_admin(bot as i64).await, "a bot must never count as an admin");
    let app = create_api_router(state.clone()).with_state(state.clone());
    let credential = format!("Bot {token}");

    assert_eq!(bot_send(&app, &credential, &channel, "as admin").await, StatusCode::FORBIDDEN);
    assert_eq!(
        request(&app, Method::GET, &format!("/messages/{channel}"), &credential, json!(null)).await.0,
        StatusCode::FORBIDDEN,
    );
    assert_eq!(
        request(&app, Method::POST, &format!("/channels/{channel}/join"), &credential, json!(null)).await.0,
        StatusCode::FORBIDDEN,
    );
    let (status, created) = request(
        &app,
        Method::POST,
        "/channels",
        &credential,
        json!({"name":"bot-made", "channel_type":"text"}),
    )
    .await;
    assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{status} {created}");
}

/// The commenter's scenario: a bot granted two channels, called in one,
/// cannot be steered into posting in the other. Every bot post must answer a
/// recent message from a person, in the same channel, that @-mentions it,
/// unless the owner allowed unprompted posts there. The audit log records
/// posts, refusals and owner actions.
#[tokio::test]
async fn bot_posts_only_where_a_person_called_it_and_every_attempt_is_audited() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("trig-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("trig-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("trig-bot", None, "test-hash").await.unwrap();
    let other_bot = state.wdb.create_user("other-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let (other_token, _) = state.bot_registry.create(other_bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let member_credential = jwt(&state, member);
    let called = state.wdb.create_channel("called", ChannelKind::Text, owner, false).await.unwrap();
    let elsewhere = state.wdb.create_channel("elsewhere", ChannelKind::Text, owner, false).await.unwrap();
    for channel in [&called, &elsewhere] {
        for user in [owner, member] {
            state.wdb.add_channel_member(channel, user, MemberRole::Member).await.unwrap();
        }
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    for (bot_id, channel) in [(bot, &called), (bot, &elsewhere), (other_bot, &called), (other_bot, &elsewhere)] {
        assert_eq!(
            request_with(&app, Method::POST, "/bot/channel-access", &owner_credential, Some(&stepup(&state, owner)),
                json!({"botUserId":bot_id, "channelId":channel, "allow":true})).await.0,
            StatusCode::OK,
        );
    }

    let mention = human_post(&app, &member_credential, &called, "@trig-bot please summarize").await;
    let no_mention = human_post(&app, &member_credential, &elsewhere, "just chatting").await;
    let lookalike = human_post(&app, &member_credential, &elsewhere, "@trig-bot2 hi").await;

    // Called in one channel, the bot answers there...
    assert_eq!(bot_reply(&app, &bot_credential, &called, "summary", Some(&mention)).await, StatusCode::OK);
    // ...but cannot use that call, or anything else, to post elsewhere.
    assert_eq!(bot_reply(&app, &bot_credential, &elsewhere, "injected", Some(&mention)).await, StatusCode::FORBIDDEN);
    assert_eq!(bot_reply(&app, &bot_credential, &elsewhere, "injected", None).await, StatusCode::FORBIDDEN);
    assert_eq!(bot_reply(&app, &bot_credential, &elsewhere, "injected", Some(&no_mention)).await, StatusCode::FORBIDDEN);
    assert_eq!(bot_reply(&app, &bot_credential, &elsewhere, "injected", Some(&lookalike)).await, StatusCode::FORBIDDEN);
    assert_eq!(bot_reply(&app, &bot_credential, &elsewhere, "injected", Some("msg_does_not_exist")).await, StatusCode::FORBIDDEN);
    // A bot's own message, or another bot's, never counts as a call.
    let other_bot_call = request(&app, Method::POST, "/bot/send-message", &format!("Bot {other_token}"),
        json!({"channel_id":elsewhere, "content":"@trig-bot go"})).await;
    assert_eq!(other_bot_call.0, StatusCode::FORBIDDEN, "the other bot needs a call too");
    state.bot_policy.set_unprompted(other_bot, &elsewhere, true).await.unwrap();
    let (status, bot_call) = request(&app, Method::POST, "/bot/send-message", &format!("Bot {other_token}"),
        json!({"channel_id":elsewhere, "content":"@trig-bot go"})).await;
    assert_eq!(status, StatusCode::OK, "{bot_call}");
    let bot_call_id = bot_call["messageId"].as_str().unwrap().to_string();
    assert_eq!(bot_reply(&app, &bot_credential, &elsewhere, "injected", Some(&bot_call_id)).await, StatusCode::FORBIDDEN);
    // The human send route is closed to bot tokens, so it cannot bypass the rule.
    assert_eq!(
        request(&app, Method::POST, "/messages", &bot_credential, json!({"channel_id":elsewhere, "content":"bypass"})).await.0,
        StatusCode::FORBIDDEN,
    );
    let (_, history) = request(&app, Method::GET, &format!("/messages/{elsewhere}"), &owner_credential, json!(null)).await;
    assert!(!history["messages"].as_array().unwrap().iter()
        .any(|m| m["content"] == "injected" || m["content"] == "bypass"), "{history}");

    // Only the owner may allow unprompted posts, and only in a granted channel.
    let unprompted = json!({"botUserId":bot, "channelId":elsewhere, "allow":true});
    for credential in [&bot_credential, &member_credential] {
        assert_eq!(request(&app, Method::POST, "/bot/unprompted", credential, unprompted.clone()).await.0, StatusCode::FORBIDDEN);
    }
    let ungranted = state.wdb.create_channel("ungranted", ChannelKind::Text, owner, false).await.unwrap();
    assert_eq!(
        request(&app, Method::POST, "/bot/unprompted", &owner_credential,
            json!({"botUserId":bot, "channelId":ungranted, "allow":true})).await.0,
        StatusCode::BAD_REQUEST,
    );
    assert_eq!(request(&app, Method::POST, "/bot/unprompted", &owner_credential, unprompted).await.0, StatusCode::OK);
    assert_eq!(bot_send(&app, &bot_credential, &elsewhere, "scheduled summary").await, StatusCode::OK);
    let (_, listed) = request(&app, Method::GET, &format!("/bot/channel-access?botUserId={bot}"), &owner_credential, json!(null)).await;
    let flags: Vec<(String, bool)> = listed["channels"].as_array().unwrap().iter()
        .map(|c| (c["channelId"].as_str().unwrap().to_string(), c["unprompted"].as_bool().unwrap())).collect();
    assert!(flags.contains(&(elsewhere.clone(), true)) && flags.contains(&(called.clone(), false)), "{listed}");

    // Revoking the channel also drops the exception: a re-grant starts trigger-only.
    for allow in [false, true] {
        assert_eq!(
            request_with(&app, Method::POST, "/bot/channel-access", &owner_credential, Some(&stepup(&state, owner)),
                json!({"botUserId":bot, "channelId":elsewhere, "allow":allow})).await.0,
            StatusCode::OK,
        );
    }
    assert_eq!(bot_send(&app, &bot_credential, &elsewhere, "after regrant").await, StatusCode::FORBIDDEN);

    // The audit log is owner-only and shows posts, refusals and owner actions.
    let audit_path = format!("/bot/audit?botUserId={bot}");
    for credential in [&bot_credential, &member_credential] {
        assert_eq!(request(&app, Method::GET, &audit_path, credential, json!(null)).await.0, StatusCode::FORBIDDEN);
    }
    let (status, audit) = request(&app, Method::GET, &audit_path, &owner_credential, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{audit}");
    let entries = audit["entries"].as_array().unwrap();
    let count = |event: &str| entries.iter().filter(|e| e["event"] == event).count();
    assert_eq!(count("post"), 2, "{audit}");
    // Six refused replies plus the refusal after the re-grant.
    assert_eq!(count("post_refused"), 7, "{audit}");
    assert_eq!(count("channel_granted"), 3, "{audit}");
    assert_eq!(count("channel_revoked"), 1, "{audit}");
    assert_eq!(count("unprompted_allowed"), 1, "{audit}");
    let first_post = entries.iter().find(|e| e["event"] == "post").unwrap();
    assert_eq!(first_post["channelId"], called.as_str());
    assert_eq!(first_post["replyTo"], mention.as_str());
    assert!(entries.iter().all(|e| e["botUserId"] == bot), "other bots' entries must not leak in");
    let refused_elsewhere = entries.iter()
        .find(|e| e["event"] == "post_refused" && e["replyTo"] == mention.as_str()).unwrap();
    assert_eq!(refused_elsewhere["channelId"], elsewhere.as_str());
    assert!(refused_elsewhere["reason"].as_str().unwrap().contains("not in this channel"), "{refused_elsewhere}");
    let grant = entries.iter().find(|e| e["event"] == "channel_granted").unwrap();
    assert_eq!(grant["actorUserId"], owner as i64);
    let (_, newest) = request(&app, Method::GET, &format!("{audit_path}&limit=1"), &owner_credential, json!(null)).await;
    assert_eq!(newest["entries"].as_array().unwrap().len(), 1);
    assert_eq!(newest["entries"][0]["event"], "post_refused");
}

/// Where the owner allowed unprompted posts a bot needs no call. But an answer
/// must still name a message of that room: the audit log and the people there
/// would otherwise see an answer to something made up, or learn an ID from
/// another room.
#[tokio::test]
async fn an_unprompted_answer_still_names_a_message_of_its_own_room() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("free-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("free-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let open = state.wdb.create_channel("open", ChannelKind::Text, owner, false).await.unwrap();
    let elsewhere = state.wdb.create_channel("elsewhere", ChannelKind::Text, owner, false).await.unwrap();
    for channel in [&open, &elsewhere] {
        for user in [owner, bot] {
            state.wdb.add_channel_member(channel, user, MemberRole::Member).await.unwrap();
        }
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let uncalled = human_post(&app, &owner_credential, &open, "nobody is called here").await;
    let removed = human_post(&app, &owner_credential, &open, "taken back").await;
    state.wdb.delete_message(&removed, owner).await.unwrap();
    let foreign = human_post(&app, &owner_credential, &elsewhere, "@free-bot another room").await;
    assert_eq!(bot_reply(&app, &credential, &open, "too early", Some(&uncalled)).await, StatusCode::FORBIDDEN);
    state.bot_policy.set_unprompted(bot, &open, true).await.unwrap();

    // Without a message, and as an answer nobody called for, it goes through as before.
    assert_eq!(bot_send(&app, &credential, &open, "scheduled summary").await, StatusCode::OK);
    assert_eq!(bot_reply(&app, &credential, &open, "empty names none", Some("")).await, StatusCode::OK);
    assert_eq!(bot_reply(&app, &credential, &open, "uncalled answer", Some(&uncalled)).await, StatusCode::OK);
    let (_, history) = request(&app, Method::GET, &format!("/messages/{open}"), &owner_credential, json!(null)).await;
    let own = history["messages"].as_array().unwrap().iter()
        .find(|m| m["content"] == "scheduled summary").unwrap()["id"].as_str().unwrap().to_string();
    assert_eq!(bot_reply(&app, &credential, &open, "answer to itself", Some(&own)).await, StatusCode::OK);

    // Made up, deleted, or of another room: one refusal, the same as without the exception.
    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    for trigger in ["msg_does_not_exist", &removed, &foreign] {
        let (status, body) = request(&app, Method::POST, "/bot/send-message", &credential,
            json!({"channel_id":open, "content":"answer to nothing", "replyTo":trigger})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{trigger}: {body}");
        assert!(body.to_string().contains("The trigger message is not in this channel"), "{trigger}: {body}");
    }
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq, "a refused answer was stored");
}

/// A revoke holds the membership writer. A bot post and an unprompted
/// allow that arrive during it wait for it, then see the bot removed.
#[tokio::test]
async fn bot_post_and_unprompted_allow_wait_for_a_revoke_in_progress() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("gate-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("gate-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let channel = state.wdb.create_channel("gated", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&channel, owner, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request_with(&app, Method::POST, "/bot/channel-access", &owner_credential, Some(&stepup(&state, owner)),
            json!({"botUserId":bot, "channelId":channel, "allow":true})).await.0,
        StatusCode::OK,
    );
    let mention = human_post(&app, &owner_credential, &channel, "@gate-bot hello").await;

    let revoke = state.membership_gate.clone().write_owned().await;
    let post = {
        let (app, credential, channel, mention) = (app.clone(), bot_credential.clone(), channel.clone(), mention.clone());
        tokio::spawn(async move { bot_reply(&app, &credential, &channel, "late", Some(&mention)).await })
    };
    let allow = {
        let (app, credential, channel) = (app.clone(), owner_credential.clone(), channel.clone());
        tokio::spawn(async move {
            request(&app, Method::POST, "/bot/unprompted", &credential,
                json!({"botUserId":bot, "channelId":channel, "allow":true})).await.0
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!post.is_finished(), "a bot post must wait for the revoke");
    assert!(!allow.is_finished(), "an unprompted allow must wait for the revoke");
    state.wdb.remove_channel_member(&channel, bot).await.unwrap();
    drop(revoke);

    assert_eq!(post.await.unwrap(), StatusCode::FORBIDDEN);
    assert_eq!(allow.await.unwrap(), StatusCode::BAD_REQUEST);
    assert!(!state.bot_policy.allows_unprompted(bot, &channel).await);
}

/// A bot post authenticates before it waits for channel admission. A disable
/// that returns while it waits must stop it: the post rechecks its credential
/// after the wait and holds it until the message is stored.
#[tokio::test]
async fn a_bot_post_admitted_before_disable_does_not_land_after_disable_returns() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("disable-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("disable-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let channel = state.wdb.create_channel("disable", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&channel, owner, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request_with(&app, Method::POST, "/bot/channel-access", &owner_credential, Some(&stepup(&state, owner)),
            json!({"botUserId":bot, "channelId":channel, "allow":true})).await.0,
        StatusCode::OK,
    );
    let mention = human_post(&app, &owner_credential, &channel, "@disable-bot ping").await;
    // The enabled bot answering a person's call still posts.
    assert_eq!(bot_reply(&app, &bot_credential, &channel, "early-post", Some(&mention)).await, StatusCode::OK);

    let blocker = state.membership_gate.clone().write_owned().await;
    let baseline = Arc::strong_count(&state.membership_gate);
    let post = {
        let (app, credential, channel, mention) = (app.clone(), bot_credential.clone(), channel.clone(), mention.clone());
        tokio::spawn(async move {
            request(&app, Method::POST, "/bot/send-message", &credential,
                json!({"channel_id":channel, "content":"late-post", "replyTo":mention})).await
        })
    };
    // read_owned clones the gate before it waits: the post is past its
    // credential extractor and queued for admission.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while Arc::strong_count(&state.membership_gate) <= baseline {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the bot post never reached channel admission");
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), state.bot_registry.disable(bot))
            .await
            .expect("disable must not wait for a post queued on admission")
            .unwrap()
    );
    drop(blocker);

    let (status, body) = post.await.unwrap();
    assert_eq!(status, StatusCode::UNAUTHORIZED, "a disabled bot's queued post landed: {body}");
    let (status, history) =
        request(&app, Method::GET, &format!("/messages/{channel}"), &owner_credential, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{history}");
    let contents: Vec<&str> = history["messages"].as_array().unwrap().iter()
        .filter_map(|message| message["content"].as_str()).collect();
    assert!(contents.contains(&"early-post"), "{history}");
    assert!(!contents.contains(&"late-post"), "a disabled bot's queued post was stored: {history}");
    let (status, audit) =
        request(&app, Method::GET, &format!("/bot/audit?botUserId={bot}"), &owner_credential, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{audit}");
    let entries = audit["entries"].as_array().unwrap();
    assert_eq!(entries.iter().filter(|e| e["event"] == "post").count(), 1, "{audit}");
    assert!(
        entries.iter().any(|e| e["event"] == "post_refused"
            && e["reason"].as_str().is_some_and(|reason| reason.contains("no longer valid"))),
        "{audit}"
    );
}

/// A bot must not pick the name the trigger rule matches on; only its
/// owner names it. A person can still rename themselves.
#[tokio::test]
async fn bot_cannot_rename_itself_to_widen_its_trigger() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("rn-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("rn-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("rn-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let channel = state.wdb.create_channel("rn", ChannelKind::Text, owner, false).await.unwrap();
    for user in [owner, member] {
        state.wdb.add_channel_member(&channel, user, MemberRole::Member).await.unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request_with(&app, Method::POST, "/bot/channel-access", &jwt(&state, owner), Some(&stepup(&state, owner)),
            json!({"botUserId":bot, "channelId":channel, "allow":true})).await.0,
        StatusCode::OK,
    );

    for method in [Method::PUT, Method::POST] {
        let (status, body) =
            request(&app, method, "/user/settings", &bot_credential, json!({"displayName":"everyone"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "a bot renamed itself: {body}");
    }
    assert_eq!(state.wdb.get_user(bot).await.unwrap().unwrap().username, "rn-bot");

    // '@everyone' is not a call to this bot, so it still cannot post.
    let broadcast = human_post(&app, &jwt(&state, member), &channel, "@everyone release is out").await;
    assert_eq!(
        bot_reply(&app, &bot_credential, &channel, "uncalled", Some(&broadcast)).await,
        StatusCode::FORBIDDEN,
    );

    // The bot's other profile fields stay its own to set.
    let (status, body) =
        request(&app, Method::PUT, "/user/settings", &bot_credential, json!({"statusMessage":"idle"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // A person renaming themselves is unchanged.
    let (status, body) =
        request(&app, Method::PUT, "/user/settings", &jwt(&state, member), json!({"displayName":"rn-member-2"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(state.wdb.get_user(member).await.unwrap().unwrap().username, "rn-member-2");
}

/// The owner's review of a bot's channels names its ordinary channels only;
/// the DMs and groups it was added to appear as a count, never by id or name.
#[tokio::test]
async fn bot_channel_list_counts_private_chats_without_naming_them() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("count-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("count-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("count-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let member_credential = jwt(&state, member);
    let granted = state.wdb.create_channel("granted", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&granted, owner, MemberRole::Member).await.unwrap();
    let dm = state.wdb.create_channel("dm-count", ChannelKind::Dm, member, false).await.unwrap();
    let group = state.wdb.create_channel("secret circle", ChannelKind::GroupDm, member, false).await.unwrap();
    for conversation in [&dm, &group] {
        for user in [member, bot] {
            state.wdb.add_channel_member(conversation, user, MemberRole::Member).await.unwrap();
        }
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request_with(&app, Method::POST, "/bot/channel-access", &owner_credential, Some(&stepup(&state, owner)),
            json!({"botUserId":bot, "channelId":granted, "allow":true})).await.0,
        StatusCode::OK,
    );
    assert_eq!(
        request(&app, Method::POST, "/bot/unprompted", &owner_credential,
            json!({"botUserId":bot, "channelId":granted, "allow":true})).await.0,
        StatusCode::OK,
    );

    let path = format!("/bot/channel-access?botUserId={bot}");
    let (status, listed) = request(&app, Method::GET, &path, &owner_credential, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let ids: Vec<&str> = listed["channels"].as_array().unwrap().iter()
        .map(|c| c["channelId"].as_str().unwrap()).collect();
    assert_eq!(ids, vec![granted.as_str()], "{listed}");
    assert_eq!(listed["channels"][0]["unprompted"], json!(true), "{listed}");
    assert_eq!(listed["privateChatCount"], json!(2), "{listed}");
    let serialized = listed.to_string();
    for hidden in ["secret circle", dm.as_str(), group.as_str()] {
        assert!(!serialized.contains(hidden), "{hidden} leaked: {serialized}");
    }

    for credential in [&member_credential, &bot_credential] {
        assert_eq!(request(&app, Method::GET, &path, credential, json!(null)).await.0, StatusCode::FORBIDDEN);
    }
}

/// Question 29 and the rank rule: DM ids are built from the two account ids,
/// so the owner's bot settings must answer a DM that does not exist exactly
/// like one that does. Otherwise they tell the owner who has a DM with whom.
#[tokio::test]
async fn bot_settings_answer_a_missing_dm_like_an_existing_one() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("probe-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let alice = state.wdb.create_user("probe-alice", None, "test-hash").await.unwrap();
    let bob = state.wdb.create_user("probe-bob", None, "test-hash").await.unwrap();
    let carol = state.wdb.create_user("probe-carol", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("probe-bot", None, "test-hash").await.unwrap();
    state.bot_registry.create(bot).await.unwrap();
    let pair = |a: u64, b: u64| {
        let mut ids = [format!("user-{a}"), format!("user-{b}")];
        ids.sort();
        format!("dm-{}", ids.join("-"))
    };
    let existing = pair(alice, bob);
    let members = [format!("user-{alice}"), format!("user-{bob}")];
    state.wdb.create_dm_channel(&existing, "DM", Some(&members), alice as i64).await.unwrap();
    assert!(state.wdb.get_channel(&existing).await.unwrap().is_some());
    let missing = pair(alice, carol);
    assert!(state.wdb.get_channel(&missing).await.unwrap().is_none());
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner_credential = jwt(&state, owner);
    for path in ["/bot/channel-access", "/bot/project-access", "/bot/unprompted"] {
        for allow in [true, false] {
            if path == "/bot/unprompted" && !allow {
                continue; // Clearing reads no channel and is allowed for any id.
            }
            let answer = |channel: String| {
                let app = app.clone();
                let credential = owner_credential.clone();
                // A grant needs the owner's recent step-up (question 11).
                let stepup = stepup(&state, owner);
                async move {
                    request_with(&app, Method::POST, path, &credential, Some(&stepup),
                        json!({"botUserId":bot, "channelId":channel, "allow":allow})).await
                }
            };
            let real = answer(existing.clone()).await;
            let never = answer(missing.clone()).await;
            assert_eq!(real.0, StatusCode::BAD_REQUEST, "{path} allow={allow}: {}", real.1);
            assert_eq!(real, never, "{path} allow={allow} tells the owner whether the DM exists");
        }
    }
    assert!(!state.wdb.list_channel_members(&existing).await.unwrap().iter().any(|m| m.user_id == bot));
    assert!(!state.bot_policy.allows_unprompted(bot, &existing).await);
}

/// Question 11: creating a bot, rotating its key and granting it a channel or
/// Project need the owner's own password step-up from the last two minutes.
/// Removing a grant, disabling a bot and the other bot settings do not.
#[tokio::test]
async fn bot_keys_and_grants_need_the_owner_password_step_up() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("stepup-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("stepup-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("stepup-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let bot_credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let text = state.wdb.create_channel("stepup-text", ChannelKind::Text, owner, false).await.unwrap();
    let project = state.wdb.create_channel("stepup-project", ChannelKind::Planning, owner, false).await.unwrap();
    for channel in [&text, &project] {
        state.wdb.add_channel_member(channel, owner, MemberRole::Member).await.unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());

    let (revoked, revoked_jti, revoked_exp) = stepup_aged(&state, owner, 0);
    state.revoke_token_with_exp(revoked_jti, revoked_exp).await.unwrap();
    let stale = stepup_aged(&state, owner, 121).0;
    let plain_access = owner_credential.trim_start_matches("Bearer ").to_string();
    let others = stepup(&state, member);
    let refused: [(&str, Option<&str>); 5] = [
        ("no step-up", None),
        ("another user's step-up", Some(&others)),
        ("the plain access token", Some(&plain_access)),
        ("a revoked owner step-up", Some(&revoked)),
        ("an owner step-up older than two minutes", Some(&stale)),
    ];
    let bot_is_member = |channel: String| {
        let state = state.clone();
        async move {
            wabi_server::channel_access::is_member(&state, bot as i64, &channel).await.unwrap()
        }
    };
    for (label, header) in refused {
        let (status, body) = request_with(&app, Method::POST, "/bot/create", &owner_credential, header,
            json!({"username":"stepup-made-bot"})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "create with {label}: {body}");
        assert!(state.wdb.get_user_by_username("stepup-made-bot").await.unwrap().is_none(), "create with {label}");

        let (status, body) = request_with(&app, Method::POST, "/bot/rotate", &owner_credential, header,
            json!({"botUserId":bot})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "rotate with {label}: {body}");
        assert_eq!(state.bot_registry.authenticate(&token).await, Some(bot), "rotate with {label}");

        for (path, channel) in [("/bot/channel-access", &text), ("/bot/project-access", &project)] {
            let (status, body) = request_with(&app, Method::POST, path, &owner_credential, header,
                json!({"botUserId":bot, "channelId":channel, "allow":true})).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} with {label}: {body}");
            assert!(!bot_is_member(channel.clone()).await, "{path} with {label}");
        }
    }

    // Non-owners are refused as before, even with their own step-up.
    let member_credential = jwt(&state, member);
    let bot_stepup = stepup(&state, bot);
    for (credential, own) in [(&member_credential, &others), (&bot_credential, &bot_stepup)] {
        let (status, body) = request_with(&app, Method::POST, "/bot/create", credential, Some(own),
            json!({"username":"stepup-made-bot"})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert_eq!(body["error"], json!("Only the server owner can manage bots"), "{body}");
    }
    assert!(state.wdb.get_user_by_username("stepup-made-bot").await.unwrap().is_none());

    // A fresh owner step-up lets each one through.
    for (path, channel) in [("/bot/channel-access", &text), ("/bot/project-access", &project)] {
        let (status, body) = request_with(&app, Method::POST, path, &owner_credential, Some(&stepup(&state, owner)),
            json!({"botUserId":bot, "channelId":channel, "allow":true})).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        assert!(bot_is_member(channel.clone()).await, "{path}");
    }
    // Unprompted posts, removing a grant and disabling need no step-up.
    let (status, body) = request(&app, Method::POST, "/bot/unprompted", &owner_credential,
        json!({"botUserId":bot, "channelId":text, "allow":true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for (path, channel) in [("/bot/channel-access", &text), ("/bot/project-access", &project)] {
        let (status, body) = request(&app, Method::POST, path, &owner_credential,
            json!({"botUserId":bot, "channelId":channel, "allow":false})).await;
        assert_eq!(status, StatusCode::OK, "{path} remove: {body}");
        assert!(!bot_is_member(channel.clone()).await, "{path} remove");
    }
    let (status, body) = request_with(&app, Method::POST, "/bot/rotate", &owner_credential,
        Some(&stepup(&state, owner)), json!({"botUserId":bot})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(state.bot_registry.authenticate(&token).await, None);
    let rotated = body["botToken"].as_str().unwrap().to_string();
    let (status, body) = request_with(&app, Method::POST, "/bot/create", &owner_credential,
        Some(&stepup(&state, owner)), json!({"username":"stepup-made-bot"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state.wdb.get_user_by_username("stepup-made-bot").await.unwrap().is_some());
    let (status, body) = request(&app, Method::POST, "/bot/disable", &owner_credential, json!({"botUserId":bot})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(state.bot_registry.authenticate(&rotated).await, None);
}

#[tokio::test]
async fn a_bot_cannot_delete_a_page_it_did_not_write() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let human = state
        .wdb
        .create_user("project-human", None, "test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let bot = state
        .wdb
        .create_user("project-bot", None, "test-hash")
        .await
        .unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let credential = format!("Bot {token}");
    let project = state
        .wdb
        .create_channel("Project", ChannelKind::Planning, human, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&project, human, MemberRole::Member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request_with(
            &app,
            Method::POST,
            "/bot/project-access",
            &jwt(&state, human),
            Some(&stepup(&state, human)),
            json!({"botUserId":bot, "channelId":project, "allow":true})
        )
        .await
        .0,
        StatusCode::OK,
    );
    let page = state
        .wdb
        .create_wiki_page(&project, "Human notes", "written by a person", human, "", "", 0)
        .await
        .unwrap();
    let stamp = state
        .wdb
        .get_wiki_page(&project, &page)
        .await
        .unwrap()
        .unwrap()
        .updated_at_micros;
    // The bot can read the project's pages, so the refusal is about authorship.
    assert_eq!(
        request(&app, Method::GET, &format!("/wiki/{project}/pages"), &credential, json!(null))
            .await
            .0,
        StatusCode::OK
    );

    let seq = state.wdb.engine().projection_state().applied_commit_seq();
    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("/wiki/{project}/pages/{page}?expectedUpdatedAtMicros={stamp}"),
        &credential,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a bot deleted a person's page: {body}");
    assert!(
        body.to_string().contains("Only the author or a moderator of higher rank"),
        "{body}"
    );
    assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), seq);
    assert!(!state.wdb.get_wiki_page(&project, &page).await.unwrap().unwrap().is_deleted);
}

/// A deleted page keeps its stored record. Nobody reads its text any more
/// though, not by its id and not in its earlier versions: it answers like a
/// page that never existed.
#[tokio::test]
async fn the_text_of_a_deleted_wiki_page_is_not_served() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("gone-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let author = state.wdb.create_user("gone-author", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("gone-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let project = state.wdb.create_channel("Project", ChannelKind::Planning, owner, false).await.unwrap();
    for user in [owner, author, bot] {
        state.wdb.add_channel_member(&project, user, MemberRole::Member).await.unwrap();
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    let by_author = jwt(&state, author);
    let mut pages = Vec::new();
    for title in ["Taken back", "Kept"] {
        let (status, page) = request(&app, Method::POST, &format!("/wiki/{project}/pages"), &by_author,
            json!({"title":title, "body":"SECRET-FIRST"})).await;
        assert_eq!(status, StatusCode::OK, "{page}");
        let id = page["pageId"].as_str().unwrap().to_string();
        let (status, page) = request(&app, Method::PUT, &format!("/wiki/{project}/pages/{id}"), &by_author,
            json!({"title":title, "body":"SECRET-SECOND", "expectedUpdatedAtMicros":page["updatedAtMicros"]})).await;
        assert_eq!(status, StatusCode::OK, "{page}");
        pages.push((id, page["updatedAtMicros"].as_i64().unwrap()));
    }
    let [(gone, stamp), (kept, _)] = &pages[..] else { unreachable!() };
    let path = |page: &str| format!("/wiki/{project}/pages/{page}");
    let (_, history) = request(&app, Method::GET, &format!("{}/revisions", path(gone)), &by_author, json!(null)).await;
    let version = history["revisions"][0]["revisionId"].as_str().unwrap().to_string();
    assert_eq!(history["revisions"][0]["body"], "SECRET-FIRST", "{history}");
    assert_eq!(
        request(&app, Method::DELETE, &format!("{}?expectedUpdatedAtMicros={stamp}", path(gone)), &by_author, json!(null)).await.0,
        StatusCode::OK
    );
    let readers = [jwt(&state, owner), by_author, format!("Bot {token}")];
    let read = |path: String, reader: String| { let app = app.clone(); async move { request(&app, Method::GET, &path, &reader, json!(null)).await } };

    // The same answers when the row of the deleted page is gone too.
    for without_the_row in [false, true] {
        if without_the_row {
            let key = wabidb::projections::wiki::encode_key(&project, gone);
            state.wdb.engine().change_tables(move |tables| {
                assert!(tables.remove("wiki_pages", &key)?);
                Ok(())
            }).await.unwrap();
        } else {
            assert!(state.wdb.get_wiki_page(&project, gone).await.unwrap().unwrap().is_deleted, "the record stays");
        }
        for reader in &readers {
            for (suffix, status) in [
                (String::new(), StatusCode::NOT_FOUND),
                ("/revisions".into(), StatusCode::OK),
                (format!("/revisions/{version}"), StatusCode::NOT_FOUND),
            ] {
                let deleted = read(format!("{}{suffix}", path(gone)), reader.clone()).await;
                assert_eq!(deleted.0, status, "{suffix}: {}", deleted.1);
                assert!(!deleted.1.to_string().contains("SECRET"), "{suffix}: {}", deleted.1);
                assert_eq!(deleted, read(format!("{}{suffix}", path("page_never")), reader.clone()).await, "{suffix}");
            }
            let (_, listed) = read(format!("/wiki/{project}/pages"), reader.clone()).await;
            let ids: Vec<_> = listed["pages"].as_array().unwrap().iter().map(|p| p["pageId"].as_str().unwrap()).collect();
            assert_eq!(ids, [kept.as_str()], "{listed}");

            // A page that is there keeps its text and its history.
            assert_eq!(read(path(kept), reader.clone()).await.1["body"], "SECRET-SECOND");
            let (_, history) = read(format!("{}/revisions", path(kept)), reader.clone()).await;
            let version = history["revisions"][0]["revisionId"].as_str().unwrap();
            assert_eq!(read(format!("{}/revisions/{version}", path(kept)), reader.clone()).await.1["body"], "SECRET-FIRST");
        }
    }
}

/// The refusal above must not read the bot registry a second time while the
/// bot's own credential (a registry reader) is held: with a rotation of any
/// bot queued behind that reader, a second read waits for ever, and every
/// later registry reader (every bot sign-in) waits behind it.
#[tokio::test(flavor = "multi_thread")]
async fn a_bot_refused_a_page_delete_does_not_wait_behind_a_queued_bot_rotation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let human = state.wdb.create_user("lock-human", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(human).await.unwrap();
    *state.owner_user_id.write().await = Some(human as i64);
    let bot = state.wdb.create_user("lock-bot", None, "test-hash").await.unwrap();
    let other = state.wdb.create_user("lock-other-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    state.bot_registry.create(other).await.unwrap();
    let credential = format!("Bot {token}");
    let project = state.wdb.create_channel("Lock project", ChannelKind::Planning, human, false).await.unwrap();
    state.wdb.add_channel_member(&project, human, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request_with(&app, Method::POST, "/bot/project-access", &jwt(&state, human),
            Some(&stepup(&state, human)), json!({"botUserId":bot, "channelId":project, "allow":true})).await.0,
        StatusCode::OK,
    );
    let page = state
        .wdb
        .create_wiki_page(&project, "Human notes", "written by a person", human, "", "", 0)
        .await
        .unwrap();
    let stamp = state.wdb.get_wiki_page(&project, &page).await.unwrap().unwrap().updated_at_micros;

    // Park the delete after its admission, so it holds the bot credential (a
    // registry reader) before the authorship check runs. The blacklist is read
    // before admission (credential extractor) and again after it (admission
    // ban check, channel checks). The lock is fair, so queueing the next write
    // before releasing the held one lets the request through exactly one
    // blacklist read per step, until it waits there holding its credential.
    let mut parked = state.blacklist.write().await;
    let delete = {
        let (app, credential) = (app.clone(), credential.clone());
        let uri = format!("/wiki/{project}/pages/{page}?expectedUpdatedAtMicros={stamp}");
        tokio::spawn(async move { request(&app, Method::DELETE, &uri, &credential, json!(null)).await })
    };
    let mut steps = 0;
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!delete.is_finished(), "the delete finished before it could be parked");
        if state.bot_registry.credential_write_blocked() {
            break;
        }
        steps += 1;
        assert!(steps < 100, "the bot's delete never waited while holding its credential");
        let next = state.blacklist.write();
        tokio::pin!(next);
        assert!(futures::poll!(next.as_mut()).is_pending());
        drop(parked);
        parked = next.await;
    }
    let rotation = {
        let state = state.clone();
        tokio::spawn(async move { state.bot_registry.rotate(other).await })
    };
    // A new reader queues only once the rotation waits behind the held reader.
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
    .expect("the rotation never queued behind the bot's credential");
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!rotation.is_finished(), "the rotation must still wait for the bot's held credential");
    drop(parked);

    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(5), delete)
        .await
        .expect("the bot's delete deadlocked behind the queued rotation")
        .unwrap();
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert!(body.to_string().contains("Only the author or a moderator of higher rank"), "{body}");
    tokio::time::timeout(std::time::Duration::from_secs(5), rotation)
        .await
        .expect("the rotation never finished")
        .unwrap()
        .unwrap()
        .expect("the other bot is rotated");
    assert!(!state.wdb.get_wiki_page(&project, &page).await.unwrap().unwrap().is_deleted);
}

/// Every route a bot reads a room's content through. A room belongs in
/// `GET /bot/rooms` exactly when these open for the bot.
fn content_reads(room: &str) -> [String; 4] {
    [
        format!("/messages/{room}"),
        format!("/projects/{room}/tasks"),
        format!("/wiki/{room}/pages"),
        format!("/forum/{room}/threads"),
    ]
}

/// GET /bot/rooms gives a bot key the community rooms that key can open now,
/// by the decision the content routes use, and says nothing about the DMs and
/// groups the bot is in.
#[tokio::test]
async fn a_bot_key_lists_exactly_the_community_rooms_it_can_open() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("rooms-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let member = state.wdb.create_user("rooms-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("rooms-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let credential = format!("Bot {token}");
    let owner_credential = jwt(&state, owner);
    let app = create_api_router(state.clone()).with_state(state.clone());
    let list = || request(&app, Method::GET, "/bot/rooms", &credential, json!(null));

    // For bot keys only: a person, the owner included, is refused.
    for person in [owner, member] {
        let (status, body) = request(&app, Method::GET, "/bot/rooms", &jwt(&state, person), json!(null)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        assert!(body.get("rooms").is_none(), "{body}");
    }
    assert_eq!(
        request(&app, Method::GET, "/bot/rooms", "Bot wrong", json!(null)).await.0,
        StatusCode::UNAUTHORIZED,
    );

    // The bot is in every room but `closed`. Two of its rooms refuse it all
    // the same: one asks for a role it does not hold, one banned it.
    let mut rooms = std::collections::BTreeMap::new();
    for (name, kind) in [
        ("cards", ChannelKind::Planning),
        ("chat", ChannelKind::Text),
        ("ideas", ChannelKind::Forum),
        ("quiet", ChannelKind::Text),
        ("closed", ChannelKind::Text),
        ("staff", ChannelKind::Text),
        ("banned", ChannelKind::Text),
    ] {
        let id = state.wdb.create_channel(name, kind, owner, false).await.unwrap();
        if name != "closed" {
            state.wdb.add_channel_member(&id, bot, MemberRole::Member).await.unwrap();
        }
        rooms.insert(name, id);
    }
    let (status, body) = request(
        &app,
        Method::PUT,
        &format!("/server-center/channel-gates/{}", rooms["staff"]),
        &owner_credential,
        json!({"minRole": "moderator"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let restrictions = state.get_blacklist().await.unwrap();
    restrictions.restrict_channel(&rooms["banned"], bot as i64, "contract ban", None).await.unwrap();
    // A timeout stops posting, not reading: the room stays listed.
    let until = chrono::Utc::now().timestamp() as u64 + 3600;
    restrictions.restrict_channel(&rooms["quiet"], bot as i64, "contract timeout", Some(until)).await.unwrap();

    let entry = |name: &str, kind: &str| json!({"id":rooms[name], "name":name, "kind":kind});
    let (status, listed) = list().await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let mut expected = vec![
        entry("cards", "planning"),
        entry("chat", "text"),
        entry("ideas", "forum"),
        entry("quiet", "text"),
    ];
    expected.sort_by_key(|room| room["id"].as_str().unwrap().to_owned());
    let mut found = listed["rooms"].as_array().unwrap().clone();
    found.sort_by_key(|room| room["id"].as_str().unwrap().to_owned());
    assert_eq!(found, expected);
    assert_eq!(listed["bot"], json!({"id":bot, "username":"rooms-bot"}));

    // The list and the content routes give one answer for every room.
    for (name, id) in &rooms {
        let shown = found.iter().any(|room| room["id"] == id.as_str());
        for path in content_reads(id) {
            let (status, body) = request(&app, Method::GET, &path, &credential, json!(null)).await;
            // Only a Project room holds cards; elsewhere an admitted bot is told so.
            let expected = match (shown, path.ends_with("/tasks") && *name != "cards") {
                (false, _) => StatusCode::FORBIDDEN,
                (true, true) => StatusCode::BAD_REQUEST,
                (true, false) => StatusCode::OK,
            };
            assert_eq!(status, expected, "{name} {path}: {body}");
        }
    }

    // A DM or group with the bot changes no byte of the answer.
    for kind in [ChannelKind::Dm, ChannelKind::GroupDm] {
        let private = state.wdb.create_channel("private", kind, member, false).await.unwrap();
        for user in [member, bot] {
            state.wdb.add_channel_member(&private, user, MemberRole::Member).await.unwrap();
        }
        assert_eq!(
            request(&app, Method::GET, &format!("/messages/{private}"), &credential, json!(null)).await.0,
            StatusCode::OK,
            "the bot really is in this {kind:?}",
        );
        assert_eq!(list().await, (StatusCode::OK, listed.clone()), "{kind:?}");
    }

    // The owner takes the bot out of a room: it is gone from the next answer.
    assert_eq!(
        request(&app, Method::POST, "/bot/channel-access", &owner_credential,
            json!({"botUserId":bot, "channelId":rooms["chat"], "allow":false})).await.0,
        StatusCode::OK,
    );
    let (_, after) = list().await;
    let ids: Vec<&str> = after["rooms"].as_array().unwrap().iter().map(|room| room["id"].as_str().unwrap()).collect();
    assert_eq!(ids.len(), 3, "{after}");
    assert!(!ids.contains(&rooms["chat"].as_str()), "{after}");

    assert!(state.bot_registry.disable(bot).await.unwrap());
    assert_eq!(list().await.0, StatusCode::UNAUTHORIZED);
}

/// The key is checked again after the wait for the membership gate, so a key
/// the owner replaced meanwhile gets no list. Once it holds the key, the list
/// must not take the bot registry lock again: a rotation queued on the held
/// key would stop both for ever.
#[tokio::test]
async fn the_room_list_rechecks_the_key_after_a_wait_and_never_blocks_a_rotation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("wait-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let bot = state.wdb.create_user("wait-bot", None, "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let room = state.wdb.create_channel("gated", ChannelKind::Text, owner, false).await.unwrap();
    state.wdb.add_channel_member(&room, bot, MemberRole::Member).await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    // A role rule makes the room decision ask whether the account is a bot.
    let (status, body) = request(&app, Method::PUT, &format!("/server-center/channel-gates/{room}"),
        &jwt(&state, owner), json!({"minRole": "member"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let send = |credential: String| {
        let app = app.clone();
        tokio::spawn(async move { request(&app, Method::GET, "/bot/rooms", &credential, json!(null)).await })
    };

    let membership = state.membership_gate.write().await;
    let pending = send(format!("Bot {token}"));
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!pending.is_finished(), "the list did not wait for the membership gate");
    let token = tokio::time::timeout(std::time::Duration::from_secs(5), state.bot_registry.rotate(bot))
        .await
        .expect("the list held its key while it waited for the membership gate")
        .unwrap()
        .unwrap();
    drop(membership);
    let (status, body) = pending.await.unwrap();
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    // Let the list take one blacklist read per step until it waits there while
    // it holds the key, queue a rotation behind that key, then let go. If the list
    // took the registry lock again from here on, it would wait for the rotation,
    // which waits for it.
    let mut parked = state.blacklist.write().await;
    let pending = send(format!("Bot {token}"));
    let mut steps = 0;
    loop {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(!pending.is_finished(), "the list finished before it could be parked");
        if state.bot_registry.credential_write_blocked() {
            break;
        }
        steps += 1;
        assert!(steps < 100, "the list never waited while holding its key");
        let next = state.blacklist.write();
        tokio::pin!(next);
        assert!(futures::poll!(next.as_mut()).is_pending());
        drop(parked);
        parked = next.await;
    }
    let rotation = {
        let state = state.clone();
        tokio::spawn(async move { state.bot_registry.rotate(bot).await })
    };
    // A new reader queues only once the rotation waits behind the held key.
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
    .expect("the rotation never queued behind the held key");
    drop(parked);
    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(5), pending)
        .await
        .expect("the room list hung behind a key rotation")
        .unwrap();
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["rooms"][0]["id"], room.as_str(), "{body}");
    tokio::time::timeout(std::time::Duration::from_secs(5), rotation)
        .await
        .expect("the rotation hung behind the room list")
        .unwrap()
        .unwrap()
        .unwrap();
}

struct AuditFixture {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: String,
    member: String,
    bot: u64,
    bot_key: String,
    owner_id: u64,
    member_id: u64,
    granted: String,
    dm: String,
    group: String,
}

/// An owner, a member and a bot that share one room, one DM and one group.
async fn audit_fixture() -> AuditFixture {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner_id = state.wdb.create_user("log-owner", None, "test-hash").await.unwrap();
    state.wdb.claim_owner(owner_id).await.unwrap();
    *state.owner_user_id.write().await = Some(owner_id as i64);
    let member_id = state.wdb.create_user("log-member", None, "test-hash").await.unwrap();
    let bot = state.wdb.create_user("logbot", Some("logbot"), "test-hash").await.unwrap();
    let (token, _) = state.bot_registry.create(bot).await.unwrap();
    let granted = state.wdb.create_channel("granted", ChannelKind::Text, owner_id, false).await.unwrap();
    let dm = state.wdb.create_channel("dm-log", ChannelKind::Dm, member_id, false).await.unwrap();
    let group = state.wdb.create_channel("secret circle", ChannelKind::GroupDm, member_id, false).await.unwrap();
    for room in [&granted, &dm, &group] {
        for user in [member_id, bot] {
            state.wdb.add_channel_member(room, user, MemberRole::Member).await.unwrap();
        }
    }
    let app = create_api_router(state.clone()).with_state(state.clone());
    AuditFixture { owner: jwt(&state, owner_id), member: jwt(&state, member_id), bot_key: format!("Bot {token}"), dir, state, app, bot, owner_id, member_id, granted, dm, group }
}

impl AuditFixture {
    async fn log(&self) -> Value {
        let (status, log) = request(&self.app, Method::GET, &format!("/bot/audit?botUserId={}", self.bot), &self.owner, json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{log}");
        log
    }
    fn file(&self) -> Vec<u8> {
        std::fs::read(self.dir.path().join("bot_audit.jsonl")).unwrap()
    }
    fn lines(&self) -> Vec<Value> {
        String::from_utf8(self.file()).unwrap().lines().map(|line| serde_json::from_str::<Value>(line).unwrap())
            .filter(|line| line["botUserId"] == json!(self.bot)).collect()
    }
}

fn timeless(entry: &Value) -> Value {
    let mut entry = entry.clone();
    entry.as_object_mut().unwrap().remove("atMicros");
    entry
}

/// The owner is not in the DMs and groups a bot is in. The log they read says
/// that something happened in a private chat and not in which.
#[tokio::test]
async fn bot_audit_says_only_private_chat_unless_ids_are_kept() {
    let s = audit_fixture().await;
    let mut secret = vec![s.dm.clone(), s.group.clone()];
    let mut dm_trigger = String::new();
    for room in [&s.granted, &s.dm, &s.group] {
        // The posts into the DM and group are written directly, as people's
        // clients send encrypted there; the bot's answers use its own route.
        let call = s.state.wdb.send_message(room, s.member_id, "@logbot hello", false, &[]).await.unwrap();
        let _ = bot_reply(&s.app, &s.bot_key, room, "answer", Some(&call)).await;
        if room != &s.granted { secret.push(call.clone()); }
        if room == &s.dm { dm_trigger = call; }
    }
    assert_eq!(bot_reply(&s.app, &s.bot_key, &s.group, "uncalled", None).await, StatusCode::FORBIDDEN);
    assert_eq!(bot_reply(&s.app, &s.bot_key, &s.granted, "crossed", Some(&dm_trigger)).await, StatusCode::FORBIDDEN);
    let bytes = s.file();
    secret.extend(s.lines().iter().filter(|line| [&s.dm, &s.group].contains(&&line["channelId"].as_str().unwrap_or("").to_owned()))
        .filter_map(|line| line["messageId"].as_str().map(str::to_owned)));

    let check_masked = |log: &Value| {
        assert_eq!(log["privateChatIds"], "masked");
        for id in &secret {
            assert!(!log.to_string().contains(id.as_str()), "{id} is named: {log}");
        }
        let entries = log["entries"].as_array().unwrap();
        let private: Vec<&Value> = entries.iter().filter(|entry| entry["privateChat"] == json!(true)).collect();
        assert_eq!(private.len(), 3, "{log}");
        for entry in &private {
            assert!(entry.as_object().unwrap().keys().all(|key| ["atMicros", "botUserId", "event", "actorUserId", "reason", "privateChat"].contains(&key.as_str())), "{entry}");
        }
        assert_eq!(timeless(private[0]), timeless(private[1]), "a DM and a group look the same");
        let ordinary: Vec<&Value> = entries.iter().filter(|entry| entry["channelId"] == json!(s.granted)).collect();
        assert_eq!(ordinary.len(), 2);
        assert!(ordinary[0]["messageId"].is_string() && ordinary[0]["replyTo"].is_string());
        assert_eq!((&ordinary[1]["replyToPrivateChat"], ordinary[1].get("replyTo")), (&json!(true), None));
    };
    check_masked(&s.log().await);

    let settings = s.dir.path().join("admin_policies.json");
    std::fs::write(&settings, r#"{"bot_activity_log":{"keepPrivateChatIds":true}}"#).unwrap();
    let kept = s.log().await;
    assert_eq!(kept["privateChatIds"], "kept");
    assert_eq!(kept["entries"].as_array().unwrap(), &s.lines());

    for odd in ["not json", "[]", r#"{"bot_activity_log":true}"#, r#"{"bot_activity_log":{}}"#,
        r#"{"bot_activity_log":{"keepPrivateChatIds":"true"}}"#, r#"{"bot_activity_log":{"keepPrivateChatIds":1}}"#, r#"{"other":1}"#] {
        std::fs::write(&settings, odd).unwrap();
        assert!(!s.state.bot_log_keeps_private_chat_ids().await, "{odd}");
        check_masked(&s.log().await);
    }
    std::fs::remove_file(&settings).unwrap();
    std::fs::create_dir(&settings).unwrap();
    check_masked(&s.log().await);
    std::fs::remove_dir(&settings).unwrap();
    assert_eq!(s.file(), bytes, "reading changes nothing in the file");
    for credential in [&s.member, &s.bot_key] {
        assert_eq!(request(&s.app, Method::GET, &format!("/bot/audit?botUserId={}", s.bot), credential, json!(null)).await.0, StatusCode::FORBIDDEN);
    }
}

/// The owner can make the log record any id. What comes back must not say
/// whether that chat exists.
#[tokio::test]
async fn bot_audit_gives_no_way_to_check_a_guessed_private_chat() {
    use std::io::Write;
    let s = audit_fixture().await;
    let missing = "dm-user-901-user-902";
    let real = s.state.wdb.create_channel("dm-other", ChannelKind::Dm, s.member_id, false).await.unwrap();
    for id in [real.as_str(), missing] {
        assert_eq!(bot_reply(&s.app, &s.bot_key, id, "let me in", None).await, StatusCode::FORBIDDEN);
    }
    for id in [real.as_str(), missing, s.group.as_str()] {
        let (status, reply) = request(&s.app, Method::POST, "/bot/unprompted", &s.owner, json!({"botUserId":s.bot, "channelId":id, "allow":false})).await;
        assert_eq!(status, StatusCode::OK, "{reply}");
    }
    let mut file = std::fs::OpenOptions::new().append(true).open(s.dir.path().join("bot_audit.jsonl")).unwrap();
    for line in [
        json!({"atMicros":1,"botUserId":s.bot,"event":"workspace_write","channelId":s.group,"boardId":format!("channel:{}", s.group)}),
        json!({"atMicros":2,"botUserId":s.bot,"event":"post_refused","reason":format!("Not a member of {missing}")}),
    ] {
        writeln!(file, "{line}").unwrap();
    }
    let log = s.log().await;
    for id in [real.as_str(), missing, "dm-user-", s.group.as_str()] {
        assert!(!log.to_string().contains(id), "{id}: {log}");
    }
    let of = |event: &str| -> Vec<Value> { log["entries"].as_array().unwrap().iter().filter(|entry| entry["event"] == event).map(timeless).collect() };
    let removed = of("unprompted_removed");
    assert_eq!(removed.len(), 3);
    assert!(removed.iter().all(|entry| entry == &removed[0]), "{removed:?}");
    assert_eq!(of("workspace_write"), [json!({"botUserId":s.bot,"event":"workspace_write","privateChat":true})]);
    assert_eq!(of("post_refused").last().unwrap()["reason"], "Not a member of a private chat");
}

#[tokio::test]
async fn only_the_owner_switches_the_bot_log_between_privacy_and_record() {
    let s = audit_fixture().await;
    let path = "/admin/policies/bot_activity_log";
    let admin_id = s.state.wdb.create_user("log-admin", None, "test-hash").await.unwrap();
    s.state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": admin_id, "workspaceId": "default-workspace", "role": "Admin", "assignedBy": s.owner_id,
    })).await.unwrap();
    let admin = jwt(&s.state, admin_id);
    s.state.bot_policy.record(wabi_server::bot_policy::AuditEvent::new(s.bot, "post").channel(&s.dm)).await;
    let settings = s.dir.path().join("admin_policies.json");
    let (status, read) = request(&s.app, Method::GET, path, &admin, json!(null)).await;
    assert_eq!((status, &read["config"]), (StatusCode::OK, &json!({"keepPrivateChatIds": false})), "{read}");
    assert_eq!(request(&s.app, Method::GET, path, &s.member, json!(null)).await.0, StatusCode::FORBIDDEN);
    for body in [json!({}), json!({"keepPrivateChatIds": true}), json!("garbage")] {
        let (status, reply) = request(&s.app, Method::POST, path, &admin, body.clone()).await;
        assert_eq!((status, reply["error"].as_str()), (StatusCode::FORBIDDEN, Some("Only the server owner can change this setting")), "{body}");
        assert_eq!(request(&s.app, Method::POST, path, &s.member, body).await.0, StatusCode::FORBIDDEN);
    }
    for method in [Method::GET, Method::POST] {
        assert_eq!(request(&s.app, method, path, &s.bot_key, json!({"keepPrivateChatIds": true})).await.0, StatusCode::UNAUTHORIZED);
    }
    for body in [json!({}), json!({"keepPrivateChatIds": "yes"}), json!({"keepPrivateChatIds": true, "x": 1})] {
        assert_eq!(request(&s.app, Method::POST, path, &s.owner, body).await.0, StatusCode::BAD_REQUEST);
    }
    assert!(!settings.exists(), "nothing was written");

    std::fs::write(&settings, r#"{"translator_assist":{"communityTranslatorUrl":"","label":"kept"}}"#).unwrap();
    let (status, reply) = request(&s.app, Method::POST, path, &s.owner, json!({"keepPrivateChatIds": true})).await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    let stored: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    assert_eq!(stored["translator_assist"]["label"], "kept");
    assert_eq!((&stored["bot_activity_log"]["keepPrivateChatIds"], &stored["bot_activity_log"]["changedBy"]), (&json!(true), &json!(s.owner_id)));
    assert!(stored["bot_activity_log"]["changedAt"].is_string());
    let log = s.log().await;
    assert!(log["privateChatIds"] == "kept" && log.to_string().contains(&s.dm), "{log}");
    assert_eq!(request(&s.app, Method::POST, path, &s.owner, json!({"keepPrivateChatIds": false})).await.0, StatusCode::OK);
    assert_eq!(s.log().await["privateChatIds"], "masked");

    std::fs::write(&settings, "not-json").unwrap();
    assert_eq!(request(&s.app, Method::POST, path, &s.owner, json!({"keepPrivateChatIds": true})).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(request(&s.app, Method::GET, path, &s.owner, json!(null)).await.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(std::fs::read(&settings).unwrap(), b"not-json");
    assert_eq!(s.log().await["privateChatIds"], "masked");
}
