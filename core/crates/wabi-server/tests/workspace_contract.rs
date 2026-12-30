//! Real REST handlers, independent authenticated accounts, and durable WabiDB records.
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;
use yrs::{
    updates::decoder::Decode, Doc, GetString, Options, ReadTxn, StateVector, Text, Transact, Update,
};
#[path = "fixtures/writer_drain.rs"]
mod writer_drain;
async fn server(path: &Path) -> Arc<AppState> {
    Arc::new(
        AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "workspace-contract-test-only".into(),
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
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if !token.is_empty() {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 20 * 1024 * 1024)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))),
    )
}
fn empty() -> Doc {
    let mut options = Options::default();
    options.offset_kind = yrs::OffsetKind::Utf16;
    let doc = Doc::with_options(options);
    doc.get_or_insert_text("title");
    doc.get_or_insert_text("body");
    doc.get_or_insert_map("data");
    doc
}
fn encoded(doc: &Doc) -> String {
    STANDARD.encode(
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default()),
    )
}
fn apply(doc: &Doc, value: &str) {
    let bytes = STANDARD.decode(value).unwrap();
    let update = Update::decode_v1(&bytes).unwrap();
    doc.transact_mut().apply_update(update).unwrap();
}
fn fork(doc: &Doc) -> Doc {
    let next = empty();
    apply(&next, &encoded(doc));
    next
}
fn body(doc: &Doc) -> String {
    doc.get_or_insert_text("body").get_string(&doc.transact())
}
fn document() -> Doc {
    let doc = empty();
    let title = doc.get_or_insert_text("title");
    let body = doc.get_or_insert_text("body");
    {
        let mut tx = doc.transact_mut();
        title.insert(&mut tx, 0, "Shared lesson");
        body.insert(&mut tx, 0, "Original คน 🙂");
    }
    doc
}
async fn sync(
    app: &Router,
    id: &str,
    token: &str,
    doc: &Doc,
    generation: u64,
) -> (StatusCode, Value) {
    request(
        app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/sync"),
        token,
        json!({"vector":"","update":encoded(doc),"generation":generation}),
    )
    .await
}

#[tokio::test]
async fn workspace_http_acl_independent_writers_reviews_and_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let a = state
        .wdb
        .create_user("workspace-a", None, "hash")
        .await
        .unwrap();
    let b = state
        .wdb
        .create_user("workspace-b", None, "hash")
        .await
        .unwrap();
    let c = state
        .wdb
        .create_user("workspace-commenter", None, "hash")
        .await
        .unwrap();
    let outsider = state
        .wdb
        .create_user("workspace-outsider", None, "hash")
        .await
        .unwrap();
    let ta = jwt(&state, a);
    let tb = jwt(&state, b);
    let tc = jwt(&state, c);
    let to = jwt(&state, outsider);
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request(&app, Method::GET, "/workspace/artifacts", "", Value::Null)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    let id = uuid::Uuid::new_v4().to_string();
    let base = document();
    let (status,created)=request(&app,Method::POST,"/workspace/artifacts",&ta,json!({"id":id,"kind":"document","format":"markdown","mode":"live","update":encoded(&base)})).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    assert_eq!(
        request(
            &app,
            Method::POST,
            &format!("/workspace/artifacts/{id}/sync"),
            &tb,
            json!({"vector":""})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let (_, list) = request(&app, Method::GET, "/workspace/artifacts", &to, Value::Null).await;
    assert_eq!(list["artifacts"], json!([]));
    let mut grants = serde_json::Map::new();
    grants.insert(b.to_string(), json!("editor"));
    grants.insert(c.to_string(), json!("commenter"));
    let (status,shared)=request(&app,Method::POST,&format!("/workspace/artifacts/{id}/access"),&ta,json!({"expectedRevision":1,"grants":grants,"channelId":null,"channelRole":"viewer","mode":"live"})).await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    let aa = fork(&base);
    let bb = fork(&base);
    {
        let text = aa.get_or_insert_text("body");
        text.insert(&mut aa.transact_mut(), 0, "A: ");
    }
    {
        let text = bb.get_or_insert_text("body");
        let mut tx = bb.transact_mut();
        let len = text.len(&tx);
        text.insert(&mut tx, len, " :B");
    }
    let (status, ar) = sync(&app, &id, &ta, &aa, 1).await;
    assert_eq!(status, StatusCode::OK, "{ar}");
    let (status, br) = sync(&app, &id, &tb, &bb, 1).await;
    assert_eq!(status, StatusCode::OK, "{br}");
    apply(&aa, br["delta"].as_str().unwrap());
    apply(&bb, br["delta"].as_str().unwrap());
    assert_eq!(body(&aa), body(&bb));
    assert!(body(&aa).contains("A: "));
    assert!(body(&aa).contains(" :B"));
    assert!(body(&aa).contains("คน 🙂"));
    let (_, again) = sync(&app, &id, &ta, &aa, 1).await;
    assert_eq!(again["meta"]["sequence"], br["meta"]["sequence"]);
    assert_eq!(sync(&app, &id, &tc, &aa, 1).await.0, StatusCode::FORBIDDEN);
    let review_id = uuid::Uuid::new_v4().to_string();
    let (status,review)=request(&app,Method::POST,&format!("/workspace/artifacts/{id}/reviews"),&tc,json!({"action":"add","id":review_id,"kind":"suggestion","body":"Try this wording","proposal":"Proposed replacement","baseSequence":again["meta"]["sequence"]})).await;
    assert_eq!(status, StatusCode::OK, "{review}");
    assert_eq!(review["reviews"][0]["authorUserId"], c);
    assert_eq!(request(&app,Method::POST,&format!("/workspace/artifacts/{id}/reviews"),&tc,json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"kind":"comment","body":"Forged","authorUserId":a})).await.0,StatusCode::UNPROCESSABLE_ENTITY);
    {
        let text = aa.get_or_insert_text("body");
        text.insert(&mut aa.transact_mut(), 0, "Newer work. ");
    }
    let (status, latest) = sync(&app, &id, &ta, &aa, 1).await;
    assert_eq!(status, StatusCode::OK, "{latest}");
    let (status, rejected) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/reviews"),
        &ta,
        json!({"action":"accept","id":review_id}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "{rejected}");
    let (status,revoked)=request(&app,Method::POST,&format!("/workspace/artifacts/{id}/access"),&ta,json!({"expectedRevision":2,"grants":{},"channelId":null,"channelRole":"viewer","mode":"live"})).await;
    assert_eq!(status, StatusCode::OK, "{revoked}");
    assert_eq!(sync(&app, &id, &tb, &bb, 1).await.0, StatusCode::NOT_FOUND);
    let (status, owner) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/sync"),
        &ta,
        json!({"vector":""}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let verified = empty();
    apply(&verified, owner["delta"].as_str().unwrap());
    assert!(body(&verified).starts_with("Newer work. "));
    assert!(!body(&verified).contains("Proposed replacement"));
}

#[tokio::test]
async fn workspace_crash_writer() {
    let Ok(path) = std::env::var("WABI_WORKSPACE_REPLAY_TEST") else {
        return;
    };
    let store = wabi_server::adapter::WdbAdapter::open(Path::new(&path))
        .await
        .unwrap();
    let uid = store
        .create_user("workspace-replay", None, "hash")
        .await
        .unwrap();
    store.workspace_put(uid,"artifact:crash-record",0,uid,json!({"title":"Durable private lesson","checkpoint":encoded(&document()),"updates":[],"sequence":1})).await.unwrap();
    std::process::exit(0);
}
#[tokio::test]
async fn workspace_acknowledged_record_survives_process_exit_without_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let result = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "workspace_crash_writer", "--nocapture"])
        .env("WABI_WORKSPACE_REPLAY_TEST", dir.path())
        .status()
        .unwrap();
    assert!(result.success());
    let store = wabi_server::adapter::WdbAdapter::open(dir.path())
        .await
        .unwrap();
    let user = store
        .get_user_by_username("workspace-replay")
        .await
        .unwrap()
        .unwrap();
    let record = store
        .workspace_get("artifact:crash-record")
        .unwrap()
        .unwrap();
    assert_eq!(record.owner_user_id, user.user_id);
    assert_eq!(record.revision, 1);
    let doc = empty();
    apply(&doc, record.value["checkpoint"].as_str().unwrap());
    assert_eq!(body(&doc), "Original คน 🙂");
}

#[tokio::test]
async fn workspace_rechecks_original_credentials_after_membership_wait() {
    for write in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = server(dir.path()).await;
        let uid = state
            .wdb
            .create_user("queued-office-account", None, "hash")
            .await
            .unwrap();
        let token = jwt(&state, uid);
        let claims = wabi_server::auth_extractor::decode_token(&token, &state.config.jwt_secret)
            .await
            .unwrap();
        let membership = state.membership_gate.clone().write_owned().await;
        let app = create_api_router(state.clone()).with_state(state.clone());
        let owners = Arc::strong_count(&state.membership_gate);
        let body = if write {
            json!({"id":uuid::Uuid::new_v4().to_string(),"kind":"document","format":"markdown","mode":"live","update":encoded(&document())})
        } else {
            Value::Null
        };
        let pending = tokio::spawn(async move {
            request(
                &app,
                if write { Method::POST } else { Method::GET },
                "/workspace/artifacts",
                &token,
                body,
            )
            .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while Arc::strong_count(&state.membership_gate) <= owners {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        state
            .revoke_token_with_exp(claims.jti, claims.exp)
            .await
            .unwrap();
        drop(membership);
        let (status, value) = pending.await.unwrap();
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{value}");
        assert!(state.wdb.workspace_list("artifact:").unwrap().is_empty());
    }
}

#[tokio::test]
async fn workspace_channel_edits_require_membership_even_with_a_direct_grant() {
    use wabidb::domain::{ChannelKind, MemberRole};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state
        .wdb
        .create_user("office-channel-owner", None, "hash")
        .await
        .unwrap();
    let editor = state
        .wdb
        .create_user("office-channel-editor", None, "hash")
        .await
        .unwrap();
    let channel = state
        .wdb
        .create_channel("office-room", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    // Adapter creation persists the channel; the caller must join explicitly.
    // Artifact ownership alone does not grant access to its shared channel.
    state
        .wdb
        .add_channel_member(&channel, owner, MemberRole::Owner)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&channel, editor, MemberRole::Member)
        .await
        .unwrap();
    let owner_token = jwt(&state, owner);
    let editor_token = jwt(&state, editor);
    let app = create_api_router(state.clone()).with_state(state.clone());
    let id = uuid::Uuid::new_v4().to_string();
    let doc = document();
    let (status, value) = request(
        &app,
        Method::POST,
        "/workspace/artifacts",
        &owner_token,
        json!({"id":id,"kind":"document","format":"markdown","mode":"live","update":encoded(&doc)}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let mut grants = serde_json::Map::new();
    grants.insert(editor.to_string(), json!("editor"));
    let(status,value)=request(&app,Method::POST,&format!("/workspace/artifacts/{id}/access"),&owner_token,json!({"expectedRevision":1,"grants":grants,"channelId":channel,"channelRole":"editor","mode":"live"})).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    doc.get_or_insert_text("body")
        .insert(&mut doc.transact_mut(), 0, "Before removal: ");
    assert_eq!(
        sync(&app, &id, &editor_token, &doc, 1).await.0,
        StatusCode::OK
    );
    state
        .wdb
        .remove_channel_member(&channel, editor)
        .await
        .unwrap();
    let (status, value) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/sync"),
        &editor_token,
        json!({"vector":""}),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "an explicit direct grant still allows a read: {value}"
    );
    doc.get_or_insert_text("body")
        .insert(&mut doc.transact_mut(), 0, "After removal: ");
    assert_eq!(
        sync(&app, &id, &editor_token, &doc, 1).await.0,
        StatusCode::FORBIDDEN
    );
    let (_, stored) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/sync"),
        &owner_token,
        json!({"vector":""}),
    )
    .await;
    let retained = empty();
    apply(&retained, stored["delta"].as_str().unwrap());
    assert!(!body(&retained).contains("After removal"));
}

#[tokio::test]
async fn optional_workspace_inventory_keeps_sharing_separate_from_compilation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("workspace-inventory", None, "hash").await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (status, before) = request(&app, Method::GET, "/addons", &jwt(&state, owner), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    for id in ["sheets", "present"] {
        let addon = before["addons"].as_array().unwrap().iter().find(|a| a["id"] == id).unwrap();
        assert_eq!(addon["compiled"], true);
        assert_eq!(addon["enabled"], false);
        assert_eq!(addon["backendRuntime"], "rust");
        assert_eq!(addon["runtimeSwitch"], false);
        assert_eq!(addon["runtimeEnv"], Value::Null);
    }
    state.wdb.workspace_put(owner, "settings", 0, owner, json!({"sheets":true,"present":false})).await.unwrap();
    let (status, after) = request(&app, Method::GET, "/addons", &jwt(&state, owner), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let addons = after["addons"].as_array().unwrap();
    assert_eq!(addons.iter().find(|a| a["id"] == "sheets").unwrap()["enabled"], true);
    assert_eq!(addons.iter().find(|a| a["id"] == "present").unwrap()["enabled"], false);
}

/// The place registry is read only from signed-in views (composer mentions,
/// message list, map workspace). A caller with no credential is refused; a
/// member still gets the registry.
#[tokio::test]
async fn place_registry_is_read_only_with_an_account_credential() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state.wdb.create_user("place-reader", None, "hash").await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (status, _) = request(&app, Method::GET, "/places", "", Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "GET /places must refuse a caller with no credential");
    let (status, body) = request(&app, Method::GET, "/places", &jwt(&state, member), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["places"], json!([]));
}

/// Owner answer 39: the add-on inventory is read only from inside the signed-in
/// app. A caller with no credential gets 401 for the list, for a configured
/// add-on and for an unknown id alike; a member and a guest still read it.
#[tokio::test]
async fn addon_inventory_is_read_only_with_an_account_credential() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let member = state.wdb.create_user("addon-reader", None, "hash").await.unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    for path in ["/addons", "/addons/sheets", "/addons/does-not-exist"] {
        let (status, body) = request(&app, Method::GET, path, "", Value::Null).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "GET {path} must refuse a caller with no credential: {body}");
        assert!(!body.to_string().contains("sheets"), "GET {path} leaked the inventory: {body}");
    }
    let token = jwt(&state, member);
    let (status, body) = request(&app, Method::GET, "/addons", &token, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["addons"].as_array().unwrap().iter().any(|a| a["id"] == "sheets"), "{body}");
    let (status, body) = request(&app, Method::GET, "/addons/sheets", &token, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["id"], "sheets");
    let now = chrono::Utc::now().timestamp();
    let guest = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: member.to_string(),
            username: format!("user-{member}"),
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
    let (status, body) = request(&app, Method::GET, "/addons", &guest, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "a guest is signed in and still reads the list: {body}");
}

/// Starts a presentation by `presenter` in a fresh text channel shared with
/// `member`, with the present capability enabled by a separate server owner.
async fn channel_presentation(
    state: &Arc<AppState>,
    app: &Router,
    names: &str,
) -> (u64, u64, String, String, String) {
    use wabidb::domain::{ChannelKind, MemberRole};
    let admin = state
        .wdb
        .create_user(&format!("{names}-admin"), None, "hash")
        .await
        .unwrap();
    let presenter = state
        .wdb
        .create_user(&format!("{names}-presenter"), None, "hash")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user(&format!("{names}-member"), None, "hash")
        .await
        .unwrap();
    *state.owner_user_id.write().await = Some(admin as i64);
    let (status, value) = request(
        app,
        Method::PUT,
        "/workspace/capabilities",
        &jwt(state, admin),
        json!({"sheets":false,"present":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let channel = state
        .wdb
        .create_channel(&format!("{names}-room"), ChannelKind::Text, presenter, false)
        .await
        .unwrap();
    for (user, role) in [(presenter, MemberRole::Owner), (member, MemberRole::Member)] {
        state
            .wdb
            .add_channel_member(&channel, user, role)
            .await
            .unwrap();
    }
    let slide = uuid::Uuid::new_v4().to_string();
    let deck = document();
    {
        use yrs::Map;
        let data = deck.get_or_insert_map("data");
        let mut tx = deck.transact_mut();
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        let slides = json!({slide.clone():{"title":"Agenda","body":"Visible slide","position":0}});
        data.insert(
            &mut tx,
            "slides",
            yrs::Any::from_json(&slides.to_string()).unwrap(),
        );
    }
    let deck_id = uuid::Uuid::new_v4().to_string();
    let presenter_token = jwt(state, presenter);
    let (status, created) = request(
        app,
        Method::POST,
        "/workspace/artifacts",
        &presenter_token,
        json!({"id":deck_id,"kind":"present","format":"native","mode":"live","update":encoded(&deck)}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let session = uuid::Uuid::new_v4().to_string();
    let (status, started) = request(
        app,
        Method::POST,
        "/workspace/presentations",
        &presenter_token,
        json!({"id":session,"artifactId":deck_id,"channelId":channel,"sourceSequence":created["meta"]["sequence"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    (presenter, member, channel, session, slide)
}

/// After the presenter loses the channel, a member's new question must not
/// reach them through the presentation read or a re-POST of its start.
async fn assert_presenter_cannot_read_new_questions(
    state: &Arc<AppState>,
    app: &Router,
    presenter: u64,
    member: u64,
    session_slide: (&str, &str),
) {
    let (session, slide) = session_slide;
    let (status, value) = request(
        app,
        Method::POST,
        &format!("/workspace/presentations/{session}/questions"),
        &jwt(state, member),
        json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"slideId":slide,"body":"after removal"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let before = state
        .wdb
        .workspace_get(&format!("session:{session}"))
        .unwrap()
        .unwrap();
    let presenter_token = jwt(state, presenter);
    let (status, value) = request(
        app,
        Method::GET,
        &format!("/workspace/presentations/{session}"),
        &presenter_token,
        Value::Null,
    )
    .await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::NOT_FOUND,
        "presenter outside the channel read the presentation: {status} {value}"
    );
    assert!(!value.to_string().contains("after removal"), "{value}");
    let (status, value) = request(
        app,
        Method::POST,
        "/workspace/presentations",
        &presenter_token,
        json!({"id":session,"artifactId":uuid::Uuid::new_v4().to_string(),"channelId":null,"sourceSequence":1}),
    )
    .await;
    assert_ne!(status, StatusCode::OK, "{value}");
    assert!(!value.to_string().contains("after removal"), "{value}");
    assert_eq!(
        state
            .wdb
            .workspace_get(&format!("session:{session}"))
            .unwrap()
            .unwrap(),
        before,
        "a refused presenter request must not rewrite the session"
    );
}

#[tokio::test]
async fn presentation_owner_removed_from_channel_cannot_read_new_questions() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (presenter, member, channel, session, slide) =
        channel_presentation(&state, &app, "present-removed").await;
    let (status, value) = request(
        &app,
        Method::GET,
        &format!("/workspace/presentations/{session}"),
        &jwt(&state, presenter),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "a member presenter reads their session: {value}");
    state
        .wdb
        .remove_channel_member(&channel, presenter)
        .await
        .unwrap();
    assert_presenter_cannot_read_new_questions(&state, &app, presenter, member, (&session, &slide))
        .await;

    // A presentation with no channel stays readable by its owner alone.
    let deck = document();
    {
        use yrs::Map;
        let data = deck.get_or_insert_map("data");
        let mut tx = deck.transact_mut();
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        let slides = json!({uuid::Uuid::new_v4().to_string():{"title":"Solo","body":"Private","position":0}});
        data.insert(
            &mut tx,
            "slides",
            yrs::Any::from_json(&slides.to_string()).unwrap(),
        );
    }
    let deck_id = uuid::Uuid::new_v4().to_string();
    let token = jwt(&state, presenter);
    let (status, created) = request(
        &app,
        Method::POST,
        "/workspace/artifacts",
        &token,
        json!({"id":deck_id,"kind":"present","format":"native","mode":"live","update":encoded(&deck)}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let solo = uuid::Uuid::new_v4().to_string();
    let (status, value) = request(
        &app,
        Method::POST,
        "/workspace/presentations",
        &token,
        json!({"id":solo,"artifactId":deck_id,"channelId":null,"sourceSequence":created["meta"]["sequence"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let (status, value) = request(
        &app,
        Method::GET,
        &format!("/workspace/presentations/{solo}"),
        &token,
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "an owner reads a session with no channel: {value}");
    assert_eq!(value["artifactId"], deck_id);
    assert_eq!(
        request(
            &app,
            Method::GET,
            &format!("/workspace/presentations/{solo}"),
            &jwt(&state, member),
            Value::Null,
        )
        .await
        .0,
        StatusCode::NOT_FOUND,
        "a session with no channel is not readable by an account without a deck role"
    );
}

#[tokio::test]
async fn presentation_owner_banned_from_channel_cannot_read_new_questions() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (presenter, member, channel, session, slide) =
        channel_presentation(&state, &app, "present-banned").await;
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&channel, presenter as i64, "ban", None)
        .await
        .unwrap();
    assert_presenter_cannot_read_new_questions(&state, &app, presenter, member, (&session, &slide))
        .await;
}

/// Starts a one-slide presentation by `presenter` in `channel`.
async fn present_in(state: &Arc<AppState>, app: &Router, presenter: u64, channel: &str) -> String {
    let deck = document();
    {
        use yrs::Map;
        let data = deck.get_or_insert_map("data");
        let mut tx = deck.transact_mut();
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        let slides = json!({uuid::Uuid::new_v4().to_string():{"title":"Agenda","body":"Visible","position":0}});
        data.insert(
            &mut tx,
            "slides",
            yrs::Any::from_json(&slides.to_string()).unwrap(),
        );
    }
    let deck_id = uuid::Uuid::new_v4().to_string();
    let token = jwt(state, presenter);
    let (status, created) = request(
        app,
        Method::POST,
        "/workspace/artifacts",
        &token,
        json!({"id":deck_id,"kind":"present","format":"native","mode":"live","update":encoded(&deck)}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let session = uuid::Uuid::new_v4().to_string();
    let (status, started) = request(
        app,
        Method::POST,
        "/workspace/presentations",
        &token,
        json!({"id":session,"artifactId":deck_id,"channelId":channel,"sourceSequence":created["meta"]["sequence"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    session
}

/// `actor` asks to end `session`; returns the status, the body, and whether
/// the stored session was left byte-for-byte as it was.
async fn end_presentation(
    state: &Arc<AppState>,
    app: &Router,
    actor: u64,
    session: &str,
) -> (StatusCode, Value, bool) {
    let key = format!("session:{session}");
    let before = state.wdb.workspace_get(&key).unwrap().unwrap();
    let (status, value) = request(
        app,
        Method::POST,
        &format!("/workspace/presentations/{session}"),
        &jwt(state, actor),
        json!({"action":"end","generation":before.value["controllerGeneration"],"sequence":before.value["sequence"]}),
    )
    .await;
    let after = state.wdb.workspace_get(&key).unwrap().unwrap();
    (status, value, after == before)
}

#[tokio::test]
async fn admins_end_only_presentations_of_lower_rank() {
    use wabidb::domain::{ChannelKind, MemberRole};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let mut users = Vec::new();
    for name in ["rank-owner", "rank-admin-a", "rank-admin-b", "rank-member"] {
        users.push(state.wdb.create_user(name, None, "hash").await.unwrap());
    }
    let (owner, admin_a, admin_b, member) = (users[0], users[1], users[2], users[3]);
    *state.owner_user_id.write().await = Some(owner as i64);
    for admin in [admin_a, admin_b] {
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({"userId":admin,"workspaceId":"default-workspace","role":"Admin","assignedBy":owner}),
            )
            .await
            .unwrap();
    }
    assert!(state.is_admin(admin_a as i64).await && state.is_admin(admin_b as i64).await);
    let (status, value) = request(
        &app,
        Method::PUT,
        "/workspace/capabilities",
        &jwt(&state, owner),
        json!({"sheets":false,"present":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let channel = state
        .wdb
        .create_channel("rank-room", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for (user, role) in [
        (owner, MemberRole::Owner),
        (admin_a, MemberRole::Member),
        (admin_b, MemberRole::Member),
        (member, MemberRole::Member),
    ] {
        state.wdb.add_channel_member(&channel, user, role).await.unwrap();
    }

    // A non-owner admin cannot end the owner's presentation.
    let owners = present_in(&state, &app, owner, &channel).await;
    let (status, value, unchanged) = end_presentation(&state, &app, admin_a, &owners).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin ended the owner's presentation: {value}");
    assert!(unchanged, "a refused end must not rewrite the session");
    let (status, value) = request(
        &app,
        Method::GET,
        &format!("/workspace/presentations/{owners}"),
        &jwt(&state, member),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["ended"], false, "the owner's presentation is still live");

    // Nor a peer admin's.
    let peers = present_in(&state, &app, admin_b, &channel).await;
    let (status, value, unchanged) = end_presentation(&state, &app, admin_a, &peers).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin ended a peer admin's presentation: {value}");
    assert!(unchanged, "a refused end must not rewrite the session");

    // An admin still ends a member's presentation.
    let members = present_in(&state, &app, member, &channel).await;
    let (status, value, _) = end_presentation(&state, &app, admin_a, &members).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["ended"], true, "{value}");

    // The owner ends an admin's presentation.
    let admins = present_in(&state, &app, admin_a, &channel).await;
    let (status, value, _) = end_presentation(&state, &app, owner, &admins).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["ended"], true, "{value}");

    // A peer admin still ends their own presentation.
    let (status, value, _) = end_presentation(&state, &app, admin_b, &peers).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["ended"], true, "{value}");

    // A member's session handed off to the owner or a peer admin: an admin may
    // not end the live presenting of an account it does not outrank.
    let handed = present_in(&state, &app, member, &channel).await;
    for target in [owner, admin_b] {
        let key = format!("session:{handed}");
        let before = state.wdb.workspace_get(&key).unwrap().unwrap();
        let (status, value) = request(
            &app,
            Method::POST,
            &format!("/workspace/presentations/{handed}"),
            &jwt(&state, before.value["controller"].as_u64().unwrap()),
            json!({"action":"handoff","targetUserId":target,
                   "generation":before.value["controllerGeneration"],
                   "sequence":before.value["sequence"]}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let (status, value, unchanged) = end_presentation(&state, &app, admin_a, &handed).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "an admin ended a presentation {target} is giving: {value}"
        );
        assert!(unchanged, "a refused end must not rewrite the session");
    }
    // The session's creator can still end it.
    let (status, value, _) = end_presentation(&state, &app, member, &handed).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["ended"], true, "{value}");

    // Server rank gives no power inside a group conversation, even over a
    // member. Such a session cannot be started there today, so a stored one
    // is rebound to stand in for an older record.
    let group = state
        .wdb
        .create_channel("rank-group", ChannelKind::GroupDm, member, false)
        .await
        .unwrap();
    for (user, role) in [(member, MemberRole::Owner), (admin_a, MemberRole::Member)] {
        state.wdb.add_channel_member(&group, user, role).await.unwrap();
    }
    let in_group = present_in(&state, &app, member, &channel).await;
    let key = format!("session:{in_group}");
    let row = state.wdb.workspace_get(&key).unwrap().unwrap();
    let mut rebound = row.value.clone();
    rebound["channelId"] = json!(group);
    state
        .wdb
        .workspace_put(member, &key, row.revision, member, rebound)
        .await
        .unwrap();
    let (status, value, unchanged) = end_presentation(&state, &app, admin_a, &in_group).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin ended a presentation in a group: {value}");
    assert!(unchanged, "a refused end must not rewrite the session");
    let (status, value, _) = end_presentation(&state, &app, member, &in_group).await;
    assert_eq!(status, StatusCode::OK, "the presenter ends their own: {value}");
}

/// The server owner `a` enables sheets and presentations, creates a document
/// and grants `b` "editor" on it directly. Returns (a, b, outsider, id).
async fn editor_shared_document(state: &Arc<AppState>, app: &Router) -> (u64, u64, u64, String) {
    let mut users = Vec::new();
    for name in ["acl-owner", "acl-editor", "acl-outsider"] {
        users.push(state.wdb.create_user(name, None, "hash").await.unwrap());
    }
    let (a, b, outsider) = (users[0], users[1], users[2]);
    *state.owner_user_id.write().await = Some(a as i64);
    let ta = jwt(state, a);
    let (status, value) = request(
        app,
        Method::PUT,
        "/workspace/capabilities",
        &ta,
        json!({"sheets":true,"present":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let id = uuid::Uuid::new_v4().to_string();
    let (status, created) = request(
        app,
        Method::POST,
        "/workspace/artifacts",
        &ta,
        json!({"id":id,"kind":"document","format":"markdown","mode":"live","update":encoded(&document())}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let (status, shared) = request(
        app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/access"),
        &ta,
        json!({"expectedRevision":1,"grants":{b.to_string():"editor"},"channelId":null,"channelRole":"viewer","mode":"live"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    (a, b, outsider, id)
}

/// The artifact's metadata as its owner lists it.
async fn owner_meta(app: &Router, owner_token: &str, id: &str) -> Value {
    let (status, list) =
        request(app, Method::GET, "/workspace/artifacts", owner_token, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    list["artifacts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|meta| meta["id"] == id)
        .cloned()
        .unwrap()
}

#[tokio::test]
async fn editor_grantee_cannot_change_sharing() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (a, b, outsider, id) = editor_shared_document(&state, &app).await;
    let ta = jwt(&state, a);
    let before = state.wdb.workspace_get(&format!("artifact:{id}")).unwrap().unwrap();
    let meta = owner_meta(&app, &ta, &id).await;
    assert_eq!(meta["accessRevision"], 2);
    let widened = json!({"expectedRevision":2,
        "grants":{b.to_string():"editor",outsider.to_string():"editor"},
        "channelId":null,"channelRole":"viewer","mode":"live"});
    let (status, value) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/access"),
        &jwt(&state, b),
        widened.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "an editor grantee changed sharing: {value}");
    assert_eq!(
        state.wdb.workspace_get(&format!("artifact:{id}")).unwrap().unwrap(),
        before,
        "a refused sharing change must not rewrite the artifact"
    );
    let meta = owner_meta(&app, &ta, &id).await;
    assert_eq!(meta["accessRevision"], 2);
    assert_eq!(meta["grants"], json!({b.to_string():"editor"}));
    let (_, list) =
        request(&app, Method::GET, "/workspace/artifacts", &jwt(&state, outsider), Value::Null).await;
    assert_eq!(list["artifacts"], json!([]), "the outsider gained no access");

    // The owner's same request is accepted.
    let (status, value) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/access"),
        &ta,
        widened,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["meta"]["accessRevision"], 3);
}

#[tokio::test]
async fn editor_grantee_cannot_change_protected_ranges() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (a, b, _, id) = editor_shared_document(&state, &app).await;
    let before = state.wdb.workspace_get(&format!("artifact:{id}")).unwrap().unwrap();
    let protection = json!({"expectedRevision":before.revision,"ranges":[]});
    let (status, value) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/protection"),
        &jwt(&state, b),
        protection.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "an editor grantee changed protection: {value}");
    assert_eq!(
        state.wdb.workspace_get(&format!("artifact:{id}")).unwrap().unwrap(),
        before,
        "a refused protection change must not rewrite the artifact"
    );

    // The owner's same request gets past the owner check and is refused only
    // because a document has no cell ranges.
    let (status, value) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/protection"),
        &jwt(&state, a),
        protection,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
    assert_eq!(value["error"], "Only spreadsheets have protected cell ranges", "{value}");
}

/// The page and the server have to agree on what goes into a spreadsheet: one
/// refused thing holds up everything typed after it, for good.
#[tokio::test]
async fn shared_spreadsheet_takes_what_the_app_stores_and_keeps_colors_off_protected_cells() {
    fn put(doc: &Doc, book: &Value) {
        use yrs::Map;
        let data = doc.get_or_insert_map("data");
        let mut tx = doc.transact_mut();
        for key in ["schema", "sheets"] {
            let value = yrs::Any::from_json(&book[key].to_string()).unwrap();
            data.insert(&mut tx, key, value);
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (owner, friend, _, _) = editor_shared_document(&state, &app).await;
    let (to, tf) = (jwt(&state, owner), jwt(&state, friend));
    let (status, value) =
        request(&app, Method::GET, "/workspace/capabilities", &tf, Value::Null).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(
        value["sheetRules"],
        json!(["functions", "underline", "color", "colorRules", "times", "whole", "charts", "merges", "codes"]),
        "the page leaves out of a shared spreadsheet what is not named here"
    );

    // Written by the app's own code (sharedSheet.test.ts).
    let mut book: Value =
        serde_json::from_str(include_str!("fixtures/shared_sheet.json")).unwrap();
    let sheet = document();
    put(&sheet, &book);
    let id = uuid::Uuid::new_v4().to_string();
    let (status, created) = request(
        &app,
        Method::POST,
        "/workspace/artifacts",
        &to,
        json!({"id":id,"kind":"sheets","format":"native","mode":"live","update":encoded(&sheet)}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let (status, shared) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/access"),
        &to,
        json!({"expectedRevision":1,"grants":{friend.to_string():"editor"},"channelId":null,"channelRole":"viewer","mode":"live"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{shared}");

    let named = |n: u64| format!("00000000-0000-4000-8000-{n:012}");
    let (first, row, column, beside) = (named(1), named(10), named(16), named(17));
    let (status, protected) = request(
        &app,
        Method::POST,
        &format!("/workspace/artifacts/{id}/protection"),
        &to,
        json!({"expectedRevision":shared["meta"]["revision"],"ranges":[{"id":named(9001),"sheetId":first,"rows":[row],"columns":[column],"label":"Total"}]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{protected}");
    let rule = named(9002);
    for (column, expected) in [(column, StatusCode::FORBIDDEN), (beside, StatusCode::OK)] {
        book["sheets"][&first][format!("cf:{rule}")] = json!({"id":rule,"order":99,"r0":row,"r1":row,"c0":column,"c1":column,"op":"notempty","fill":"#ffffff","color":"#ffffff"});
        let theirs = fork(&sheet);
        put(&theirs, &book);
        let (status, value) = sync(&app, &id, &tf, &theirs, 1).await;
        assert_eq!(status, expected, "{value}");
    }
}

/// The server owner enables presentations, creates a one-slide deck, grants
/// `viewer` "viewer" on it directly, and starts a presentation with no
/// channel. Returns (presenter, viewer, deck id, deck sequence, session).
async fn shared_presentation(state: &Arc<AppState>, app: &Router) -> (u64, u64, String, Value, String) {
    let presenter = state.wdb.create_user("deck-presenter", None, "hash").await.unwrap();
    let viewer = state.wdb.create_user("deck-viewer", None, "hash").await.unwrap();
    *state.owner_user_id.write().await = Some(presenter as i64);
    let token = jwt(state, presenter);
    let (status, value) = request(
        app,
        Method::PUT,
        "/workspace/capabilities",
        &token,
        json!({"sheets":false,"present":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let deck = document();
    {
        use yrs::Map;
        let data = deck.get_or_insert_map("data");
        let mut tx = deck.transact_mut();
        data.insert(&mut tx, "schema", yrs::Any::from_json("1").unwrap());
        let slides = json!({uuid::Uuid::new_v4().to_string():{"title":"Agenda","body":"Visible","position":0}});
        data.insert(
            &mut tx,
            "slides",
            yrs::Any::from_json(&slides.to_string()).unwrap(),
        );
    }
    let deck_id = uuid::Uuid::new_v4().to_string();
    let (status, created) = request(
        app,
        Method::POST,
        "/workspace/artifacts",
        &token,
        json!({"id":deck_id,"kind":"present","format":"native","mode":"live","update":encoded(&deck)}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let (status, shared) = request(
        app,
        Method::POST,
        &format!("/workspace/artifacts/{deck_id}/access"),
        &token,
        json!({"expectedRevision":1,"grants":{viewer.to_string():"viewer"},"channelId":null,"channelRole":"viewer","mode":"live"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    let sequence = shared["meta"]["sequence"].clone();
    let session = uuid::Uuid::new_v4().to_string();
    let (status, started) = request(
        app,
        Method::POST,
        "/workspace/presentations",
        &token,
        json!({"id":session,"artifactId":deck_id,"channelId":null,"sourceSequence":sequence}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    (presenter, viewer, deck_id, sequence, session)
}

#[tokio::test]
async fn viewer_cannot_control_slides() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (presenter, viewer, _, _, session) = shared_presentation(&state, &app).await;
    assert!(!state.is_admin(viewer as i64).await);
    let path = format!("/workspace/presentations/{session}");
    let (status, current) = request(&app, Method::GET, &path, &jwt(&state, viewer), Value::Null).await;
    assert_eq!(status, StatusCode::OK, "the viewer reads the presentation: {current}");
    assert_eq!(current["canControl"], false);
    let key = format!("session:{session}");
    let before = state.wdb.workspace_get(&key).unwrap().unwrap();
    let control = json!({"action":"slide","slideId":current["slideId"],
        "generation":current["generation"],"sequence":current["sequence"]});
    let (status, value) = request(&app, Method::POST, &path, &jwt(&state, viewer), control.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a viewer controlled slides: {value}");
    assert_eq!(value["error"], "Only the current presenter can control slides", "{value}");
    assert_eq!(
        state.wdb.workspace_get(&key).unwrap().unwrap(),
        before,
        "a refused control must not rewrite the session"
    );
    let (_, after) = request(&app, Method::GET, &path, &jwt(&state, presenter), Value::Null).await;
    assert_eq!(after["sequence"], current["sequence"]);
    assert_eq!(after["slideId"], current["slideId"]);

    // The presenter's same control is accepted.
    let (status, value) = request(&app, Method::POST, &path, &jwt(&state, presenter), control).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_ne!(value["sequence"], current["sequence"], "{value}");
}

#[tokio::test]
async fn guest_cannot_start_a_presentation() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (presenter, _, deck_id, sequence, _) = shared_presentation(&state, &app).await;
    // A guest session of the deck owner's own account: only the session kind
    // differs from the owner's accepted start below.
    let now = chrono::Utc::now().timestamp();
    let guest_token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: presenter.to_string(),
            username: format!("user-{presenter}"),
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
    let session = uuid::Uuid::new_v4().to_string();
    let start = json!({"id":session,"artifactId":deck_id,"channelId":null,"sourceSequence":sequence});
    let (status, value) =
        request(&app, Method::POST, "/workspace/presentations", &guest_token, start.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a guest started a presentation: {value}");
    assert_eq!(value["error"], "A registered account is required to share work", "{value}");
    assert!(
        state.wdb.workspace_get(&format!("session:{session}")).unwrap().is_none(),
        "a refused start must not store a session"
    );

    // The same account's registered session starts it.
    let (status, value) =
        request(&app, Method::POST, "/workspace/presentations", &jwt(&state, presenter), start).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(value["artifactId"], deck_id);
}

/// A Thai letter takes three bytes, an emoji four. A person counts letters, so the limit does too.
#[tokio::test]
async fn text_limits_count_characters_in_every_script() {
    const TITLE: usize = 2000;
    const SLIDE: usize = 16_000;
    const DOCUMENT: usize = 1024 * 1024;
    // What may be written, not what one request may carry: a long text reaches a server in pieces, here in one.
    let big = || axum::extract::DefaultBodyLimit::max(17 * 1024 * 1024);
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let owner = state.wdb.create_user("letters-owner", None, "hash").await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let token = jwt(&state, owner);
    let app = create_api_router(state.clone()).with_state(state.clone()).layer(big());
    let (status, on) = request(&app, Method::PUT, "/workspace/capabilities", &token, json!({"sheets":false,"present":true})).await;
    assert_eq!(status, StatusCode::OK, "{on}");
    assert_eq!(on["textCounts"], "characters");
    let create = |kind: &'static str, doc: &Doc| {
        let (id, update, app, token) = (uuid::Uuid::new_v4().to_string(), encoded(doc), app.clone(), token.clone());
        async move {
            let (status, made) = request(&app, Method::POST, "/workspace/artifacts", &token, json!({"id":id,"kind":kind,"format":"native","mode":"live","update":update})).await;
            (id, status, made)
        }
    };
    let written = |text: &str| {
        let doc = empty();
        doc.get_or_insert_text("title").insert(&mut doc.transact_mut(), 0, "ยาว");
        doc.get_or_insert_text("body").insert(&mut doc.transact_mut(), 0, text);
        doc
    };
    let deck = |title: &str, body: &str| {
        use yrs::Map;
        let doc = document();
        let slides = json!({uuid::Uuid::new_v4().to_string():{"title":title,"body":body,"position":0}});
        let data = doc.get_or_insert_map("data");
        data.insert(&mut doc.transact_mut(), "schema", yrs::Any::from_json("1").unwrap());
        data.insert(&mut doc.transact_mut(), "slides", yrs::Any::from_json(&slides.to_string()).unwrap());
        doc
    };
    let mut kept = Vec::new();
    for letter in ["ก", "🙂", "я", "a"] {
        let (id, status, made) = create("document", &written(&letter.repeat(DOCUMENT))).await;
        assert_eq!(status, StatusCode::OK, "{letter}: {made}");
        kept.push((id, letter));
        assert_eq!(create("document", &written(&letter.repeat(DOCUMENT + 1))).await.1, StatusCode::BAD_REQUEST, "{letter}");
        let (_, status, made) = create("present", &deck(&letter.repeat(TITLE), &letter.repeat(SLIDE))).await;
        assert_eq!(status, StatusCode::OK, "{letter}: {made}");
        let (_, status, refused) = create("present", &deck("Our plan", &letter.repeat(SLIDE + 1))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{letter}");
        assert!(refused["error"].as_str().unwrap().contains("Our plan"), "the slide has its name: {refused}");
        assert_eq!(create("present", &deck(&letter.repeat(TITLE + 1), "")).await.1, StatusCode::BAD_REQUEST, "{letter}");
    }

    // A suggested wording has the limit of the document, and all of them together have one in bytes.
    let (id, _, made) = create("document", &written("short")).await;
    let sequence = made["meta"]["sequence"].clone();
    let suggest = |proposal: String| {
        let (app, token, path, sequence) = (app.clone(), token.clone(), format!("/workspace/artifacts/{id}/reviews"), sequence.clone());
        async move { request(&app, Method::POST, &path, &token, json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"kind":"suggestion","body":"","proposal":proposal,"baseSequence":sequence})).await }
    };
    assert_eq!(suggest("ก".repeat(DOCUMENT + 1)).await.0, StatusCode::BAD_REQUEST);
    for _ in 0..2 {
        let (status, answer) = suggest("ก".repeat(DOCUMENT)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    let (status, full) = suggest("ก".repeat(DOCUMENT)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(full["error"].as_str().unwrap().contains("as many suggested wordings as fit"), "{full}");
    assert_eq!(suggest("Shorter".into()).await.0, StatusCode::OK);
    // The document itself still takes changes.
    let more = written("short");
    more.get_or_insert_text("body").insert(&mut more.transact_mut(), 0, "Still open. ");
    let (status, answer) = sync(&app, &id, &token, &more, 1).await;
    assert_eq!(status, StatusCode::OK, "{answer}");

    // All of it is there after a restart.
    let config = state.config.clone();
    drop(app);
    drop(state);
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone()).layer(big());
    for (id, letter) in kept {
        let (status, found) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), &token, json!({"vector":""})).await;
        assert_eq!(status, StatusCode::OK);
        let doc = empty();
        apply(&doc, found["delta"].as_str().unwrap());
        assert!(body(&doc) == letter.repeat(DOCUMENT), "{letter}");
    }
    let (status, reviewed) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), &token, json!({"vector":""})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reviewed["reviews"].as_array().unwrap().len(), 3);
}
