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
        assert!(state.wdb.workspace_walk("artifact:", |bytes| Ok(Some(bytes.len()))).await.unwrap().is_empty());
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

/// What was presented in a room goes with it. A document that was shared there is still its
/// owner's: it can be changed, and shared anew.
#[tokio::test]
async fn a_deleted_room_takes_its_presentations_and_leaves_the_documents() {
    use wabidb::domain::{ChannelKind, MemberRole};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (presenter, member, channel, session, _) = channel_presentation(&state, &app, "room-goes").await;
    let other = state.wdb.create_channel("room-stays", ChannelKind::Text, presenter, false).await.unwrap();
    state.wdb.add_channel_member(&other, presenter, MemberRole::Owner).await.unwrap();
    let kept = present_in(&state, &app, presenter, &other).await;

    let (owner, other_person) = (jwt(&state, presenter), jwt(&state, member));
    let (id, doc) = (uuid::Uuid::new_v4().to_string(), document());
    let create = json!({"id":id,"kind":"document","format":"markdown","mode":"live","update":encoded(&doc)});
    let (status, created) = request(&app, Method::POST, "/workspace/artifacts", &owner, create).await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let share = |revision: u64| json!({"expectedRevision":revision,"grants":{},"channelId":channel,"channelRole":"editor","mode":"live"});
    let access = format!("/workspace/artifacts/{id}/access");
    let (status, shared) = request(&app, Method::POST, &access, &owner, share(1)).await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    assert_eq!(sync(&app, &id, &other_person, &doc, 1).await.0, StatusCode::OK);

    let admin = state.owner_user_id.read().await.unwrap() as u64;
    let (status, answer) = request(&app, Method::DELETE, &format!("/channels/{channel}"), &jwt(&state, admin), Value::Null).await;
    assert_eq!((status, &answer["stillErasing"]), (StatusCode::OK, &json!(false)), "{answer}");
    assert!(state.wdb.workspace_get(&format!("session:{session}")).unwrap().is_none());
    assert!(state.wdb.workspace_get(&format!("session:{kept}")).unwrap().is_some());

    // Whoever had it only through the room has it no more.
    assert_eq!(sync(&app, &id, &other_person, &doc, 1).await.0, StatusCode::NOT_FOUND);
    let later = fork(&doc);
    later.get_or_insert_text("body").insert(&mut later.transact_mut(), 0, "After the room. ");
    let (status, saved) = sync(&app, &id, &owner, &later, 1).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    // The app sends the room along as it knows it.
    let (status, shared) = request(&app, Method::POST, &access, &owner, share(2)).await;
    assert_eq!((status, &shared["meta"]["channelId"]), (StatusCode::OK, &Value::Null), "{shared}");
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

/// Where only staff may post, a member watches: they are told so, and nobody hands them the slides.
#[tokio::test]
async fn a_member_only_watches_in_an_announcement_room() {
    use wabidb::domain::{ChannelKind, MemberRole};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let owner = state.wdb.create_user("news-owner", None, "hash").await.unwrap();
    let member = state.wdb.create_user("news-member", None, "hash").await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    let (to, tm) = (jwt(&state, owner), jwt(&state, member));
    let (status, value) = request(&app, Method::PUT, "/workspace/capabilities", &to, json!({"sheets":false,"present":true})).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    for (kind, asks) in [(ChannelKind::Announcement, false), (ChannelKind::Text, true)] {
        let channel = state.wdb.create_channel(&format!("room-{asks}"), kind, owner, false).await.unwrap();
        for (user, role) in [(owner, MemberRole::Owner), (member, MemberRole::Member)] {
            state.wdb.add_channel_member(&channel, user, role).await.unwrap();
        }
        let path = format!("/workspace/presentations/{}", present_in(&state, &app, owner, &channel).await);
        let (_, own) = request(&app, Method::GET, &path, &to, Value::Null).await;
        assert_eq!(own["mayAsk"], true, "{own}");
        let (status, seen) = request(&app, Method::GET, &path, &tm, Value::Null).await;
        assert_eq!((status, &seen["mayAsk"]), (StatusCode::OK, &json!(asks)), "{seen}");
        let question = json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"slideId":seen["slideId"],"body":"Why?"});
        let (status, value) = request(&app, Method::POST, &format!("{path}/questions"), &tm, question).await;
        assert_eq!(status == StatusCode::OK, asks, "what the room says is what the server does: {value}");
        let (_, now) = request(&app, Method::GET, &path, &to, Value::Null).await;
        let handoff = json!({"action":"handoff","targetUserId":member,"generation":now["generation"],"sequence":now["sequence"]});
        let (status, value) = request(&app, Method::POST, &path, &to, handoff).await;
        assert_eq!(status, if asks { StatusCode::OK } else { StatusCode::BAD_REQUEST }, "{value}");
    }
}

/// The mouse rests while the slides go on. That is no reason to count the presenter as gone.
#[tokio::test]
async fn a_pointer_on_the_slide_before_keeps_the_presenter() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (presenter, _, _, session, slide) = channel_presentation(&state, &app, "laser").await;
    let (path, token) = (format!("/workspace/presentations/{session}"), jwt(&state, presenter));
    for (slide, x, drawn) in [(uuid::Uuid::new_v4().to_string(), 0.5, false), (slide.clone(), 7.0, false), (slide, 0.5, true)] {
        let beat = json!({"generation":1,"pointer":{"x":x,"y":0.5,"slideId":slide}});
        let (status, value) = request(&app, Method::POST, &format!("{path}/heartbeat"), &token, beat).await;
        assert_eq!(status, StatusCode::OK, "{value}");
        let (_, seen) = request(&app, Method::GET, &path, &token, Value::Null).await;
        assert_eq!((seen["controllerConnected"].as_bool(), !seen["pointer"].is_null()), (Some(true), drawn), "{seen}");
    }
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
    assert!(value["slides"].is_array(), "a page that says nothing gets the slides: {value}");

    // A page that says which slides it has gets the answer without them.
    let known = format!("{path}?edition={}", value["edition"].as_str().unwrap());
    let blank = json!({"action":"blank","generation":value["generation"],"sequence":value["sequence"]});
    let (status, value) = request(&app, Method::POST, &known, &jwt(&state, presenter), blank).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!((&value["blank"], &value["slides"]), (&json!(true), &Value::Null), "{value}");
    // One that has other slides gets these.
    let blank = json!({"action":"blank","generation":value["generation"],"sequence":value["sequence"]});
    let (status, value) = request(&app, Method::POST, &format!("{path}?edition=another"), &jwt(&state, presenter), blank).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert!(value["slides"].is_array(), "{value}");
    let question = json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"slideId":value["slideId"],"body":"How much?"});
    let (status, value) = request(&app, Method::POST, &format!("{path}/questions?edition={}", value["edition"].as_str().unwrap()), &jwt(&state, viewer), question.clone()).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!((value["questions"].as_array().unwrap().len(), &value["slides"]), (1, &Value::Null), "{value}");
    // Slides it doesn't have come along, whatever it says it has.
    let (status, value) = request(&app, Method::POST, &format!("{path}/questions?edition=another"), &jwt(&state, viewer), question).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert!(value["slides"].is_array(), "{value}");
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

/// One edit, as the page sends it: what it brings and deletes, and nothing else.
fn set(doc: &Doc, key: &str, value: &Value) -> String {
    use yrs::Map;
    let value = yrs::Any::from_json(&value.to_string()).unwrap();
    let data = doc.get_or_insert_map("data");
    let mut tx = doc.transact_mut();
    data.insert(&mut tx, key, value);
    STANDARD.encode(tx.encode_update_v1())
}
fn write(doc: &Doc, name: &str, text: &str) -> String {
    let place = doc.get_or_insert_text(name);
    let mut tx = doc.transact_mut();
    place.insert(&mut tx, 0, text);
    STANDARD.encode(tx.encode_update_v1())
}
async fn send(app: &Router, id: &str, token: &str, update: &str) -> (StatusCode, Value) {
    request(app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), token, json!({"vector":"","update":update,"generation":1})).await
}
/// What the server gives somebody who opens the file.
async fn opened(app: &Router, id: &str, token: &str) -> (u64, Doc) {
    let (status, value) = request(app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), token, json!({"vector":""})).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let doc = empty();
    apply(&doc, value["delta"].as_str().unwrap());
    (value["meta"]["sequence"].as_u64().unwrap(), doc)
}
fn book_in(doc: &Doc) -> Value {
    use yrs::types::ToJson;
    serde_json::to_value(doc.get_or_insert_map("data").to_json(&doc.transact())).unwrap()
}
/// A shared spreadsheet with a protected cell: (owner's token, editor's token, id, the file, its content).
async fn sheet_with_a_protected_cell(state: &Arc<AppState>, app: &Router) -> (String, String, String, Doc, Value) {
    let (owner, friend, _, _) = editor_shared_document(state, app).await;
    let (to, tf) = (jwt(state, owner), jwt(state, friend));
    let book: Value = serde_json::from_str(include_str!("fixtures/shared_sheet.json")).unwrap();
    let sheet = document();
    set(&sheet, "schema", &book["schema"]);
    set(&sheet, "sheets", &book["sheets"]);
    let id = uuid::Uuid::new_v4().to_string();
    let (status, made) = request(app, Method::POST, "/workspace/artifacts", &to, json!({"id":id,"kind":"sheets","format":"native","mode":"live","update":encoded(&sheet)})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let access = json!({"expectedRevision":1,"grants":{friend.to_string():"editor"},"channelId":null,"channelRole":"viewer","mode":"live"});
    let (status, shared) = request(app, Method::POST, &format!("/workspace/artifacts/{id}/access"), &to, access).await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    let named = |n: u64| format!("00000000-0000-4000-8000-{n:012}");
    let ranges = json!([{"id":named(9001),"sheetId":named(1),"rows":[named(10)],"columns":[named(16)],"label":"Total"}]);
    let (status, protected) = request(app, Method::POST, &format!("/workspace/artifacts/{id}/protection"), &to, json!({"expectedRevision":shared["meta"]["revision"],"ranges":ranges})).await;
    assert_eq!(status, StatusCode::OK, "{protected}");
    (to, tf, id, sheet, book)
}

/// An edit that builds on something the server never got shows nothing yet. It isn't kept for
/// later: by then nobody would look at it any more.
#[tokio::test]
async fn an_edit_that_builds_on_a_missing_one_is_not_kept() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (to, tf, id, sheet, book) = sheet_with_a_protected_cell(&state, &app).await;
    let named = |n: u64| format!("00000000-0000-4000-8000-{n:012}");
    let mut colored = book["sheets"].clone();
    let rule = named(9002);
    colored[named(1)][format!("cf:{rule}")] = json!({"id":rule,"order":99,"r0":named(10),"r1":named(10),"c0":named(16),"c1":named(16),"op":"notempty","fill":"#ffffff","color":"#ffffff"});

    for (key, theirs) in [("sheets", &colored), ("schema", &json!(2))] {
        let (sequence, _) = opened(&app, &id, &to).await;
        // The owner writes, and that hasn't reached the server. The editor's change stands on it.
        let owners = set(&sheet, key, &book[key]);
        let copy = fork(&sheet);
        let (status, answer) = send(&app, &id, &tf, &set(&copy, key, theirs)).await;
        assert_eq!(status, StatusCode::FAILED_DEPENDENCY, "{key}: {answer}");
        assert_eq!(opened(&app, &id, &to).await.0, sequence, "{key}: it was kept");
        let (status, answer) = send(&app, &id, &to, &owners).await;
        assert_eq!(status, StatusCode::OK, "{key}: {answer}");
        assert_eq!(book_in(&opened(&app, &id, &to).await.1), book, "{key}: it took effect without a look");
        // With everything it builds on, it is looked at like any other.
        let (status, answer) = send(&app, &id, &tf, &encoded(&copy)).await;
        assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::BAD_REQUEST), "{key}: {answer}");
        // And both of them write on.
        for (token, letter) in [(&to, "A"), (&tf, "B")] {
            let (status, answer) = send(&app, &id, token, &write(&sheet, "title", letter)).await;
            assert_eq!(status, StatusCode::OK, "{key}: {answer}");
        }
    }
    // Something deleted that never came is the same.
    let copy = fork(&sheet);
    write(&copy, "title", "Gone");
    let gone = {
        let title = copy.get_or_insert_text("title");
        let mut tx = copy.transact_mut();
        title.remove_range(&mut tx, 0, 4);
        STANDARD.encode(tx.encode_update_v1())
    };
    assert_eq!(send(&app, &id, &tf, &gone).await.0, StatusCode::FAILED_DEPENDENCY);
    // Nor does a new file begin with half an edit.
    let half = json!({"id":uuid::Uuid::new_v4().to_string(),"kind":"document","format":"markdown","mode":"live","update":gone});
    assert_eq!(request(&app, Method::POST, "/workspace/artifacts", &to, half).await.0, StatusCode::FAILED_DEPENDENCY);
}

/// Bytes that are no text are no title, no words, no cell and no name of one.
#[tokio::test]
async fn text_that_is_no_text_is_refused_wherever_it_stands() {
    const HERE: &str = "MARKMARK";
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (to, tf, id, sheet, _) = sheet_with_a_protected_cell(&state, &app).await;
    let (sequence, _) = opened(&app, &id, &to).await;
    let written: [(&str, fn(&Doc) -> String); 6] = [
        ("title", |doc| write(doc, "title", HERE)),
        ("body", |doc| write(doc, "body", HERE)),
        ("cell", |doc| set(doc, "note", &json!(HERE))),
        ("inside a cell", |doc| set(doc, "note", &json!([{"input":HERE}]))),
        ("name inside a cell", |doc| set(doc, "note", &json!({HERE:1}))),
        ("name", |doc| set(doc, HERE, &json!(1))),
    ];
    for (place, change) in written {
        let good = STANDARD.decode(change(&fork(&sheet))).unwrap();
        let at = good.windows(HERE.len()).position(|part| part == HERE.as_bytes()).expect(place);
        // A byte that never stands in text, a letter that isn't finished, and half of a pair.
        for wrong in [&[0xffu8][..], &[0xf0, 0x9f, 0x99], &[0xed, 0xa0, 0x80]] {
            let mut broken = good.clone();
            let end = at + HERE.len();
            broken[end - wrong.len()..end].copy_from_slice(wrong);
            let (status, answer) = send(&app, &id, &tf, &STANDARD.encode(&broken)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{place}: {answer}");
            assert_eq!(answer["error"], "Invalid collaborative update", "{place}: it was read");
            assert_eq!(opened(&app, &id, &to).await.0, sequence, "{place}: it was kept");
        }
    }
    sheet.get_or_insert_text("title").insert(&mut sheet.transact_mut(), 0, "คน 🙂 ");
    let (status, answer) = send(&app, &id, &tf, &encoded(&sheet)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
}

fn number(mut value: u64) -> Vec<u8> {
    let mut bytes = Vec::new();
    while value > 127 {
        bytes.push(value as u8 | 128);
        value >>= 7;
    }
    bytes.push(value as u8);
    bytes
}
/// One value under "note", the way a page writes it, with `value` as its bytes.
fn note(value: &[u8]) -> Vec<u8> {
    [&[1, 1, 9, 0, 0x28, 1, 4][..], b"data", &[4], b"note", &[1], value, &[0]].concat()
}
/// Maps in maps, each a shared one of its own. `gone`: and the outermost deleted again.
fn nested(levels: u64, gone: bool) -> Vec<u8> {
    let mut bytes = [&[1][..], &number(levels), &[9, 0, 0x27, 1, 4], b"data", &[4], b"note", &[1]].concat();
    for level in 1..levels {
        bytes.extend([&[0x27, 0, 9][..], &number(level - 1), &[1, b'a', 1]].concat());
    }
    bytes.extend(if gone { &[1, 9, 1, 0, 1][..] } else { &[0] });
    bytes
}
async fn refused_and_still_there(name: &str, updates: Vec<Vec<u8>>) {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (_, _, _, id) = editor_shared_document(&state, &app).await;
    let owner = jwt(&state, state.owner_user_id.read().await.unwrap() as u64);
    for update in updates {
        let (status, answer) = send(&app, &id, &owner, &STANDARD.encode(update)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}: {answer}");
        assert_eq!(opened(&app, &id, &owner).await.0, 1, "{name}: it was kept");
    }
}

/// A few bytes that announce billions of things get no room for them.
#[tokio::test]
async fn an_edit_announces_no_more_than_it_brings() {
    let many = number(1 << 32);
    let some = number(u32::MAX as u64);
    refused_and_still_there(
        "counts",
        vec![
            note(&[&[118][..], &many].concat()),
            note(&[&[117][..], &many].concat()),
            [&[0, 1, 9][..], &some].concat(),
            some.clone(),
            [&[1][..], &some, &[9, 0]].concat(),
            [&[1, 1, 9, 0, 0x28, 1, 4][..], b"data", &[4], b"note", &number(1 << 30), &[126, 0]].concat(),
        ],
    )
    .await;
}
#[tokio::test]
async fn a_state_announces_no_more_than_it_brings() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (owner, _, _, id) = editor_shared_document(&state, &app).await;
    let vector = STANDARD.encode(number(u32::MAX as u64));
    let (status, answer) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), &jwt(&state, owner), json!({"vector":vector})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
}
/// Things in things in things, deeper than any file of ours.
#[tokio::test]
async fn an_edit_with_endless_boxes_in_boxes_is_refused() {
    refused_and_still_there("values", vec![note(&[[117, 1].repeat(400_000), vec![126]].concat())]).await;
}
#[tokio::test]
async fn an_edit_with_endless_maps_in_maps_is_refused() {
    refused_and_still_there("maps", vec![nested(100_000, false), nested(100_001, false)]).await;
}
#[tokio::test]
async fn endless_maps_in_maps_can_be_deleted_again() {
    // What counts is that the server is there afterwards. The file shows nothing of it.
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (owner, _, _, id) = editor_shared_document(&state, &app).await;
    let token = jwt(&state, owner);
    let (status, answer) = send(&app, &id, &token, &STANDARD.encode(nested(100_000, true))).await;
    assert!(matches!(status, StatusCode::OK | StatusCode::BAD_REQUEST), "{answer}");
    assert_eq!(body(&opened(&app, &id, &token).await.1), "Original คน 🙂");
}

/// A shared document with four people in it: the owner, an editor and two who may only comment.
async fn commented(state: &Arc<AppState>, app: &Router) -> (String, [String; 4]) {
    let mut people = vec![];
    for name in ["comment-owner", "comment-editor", "comment-anna", "comment-ben"] {
        people.push(state.wdb.create_user(name, None, "hash").await.unwrap());
    }
    let tokens = [0, 1, 2, 3].map(|at| jwt(state, people[at]));
    let id = uuid::Uuid::new_v4().to_string();
    let (status, made) = request(app, Method::POST, "/workspace/artifacts", &tokens[0], json!({"id":id,"kind":"document","format":"markdown","mode":"live","update":encoded(&document())})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let grants = json!({people[1].to_string():"editor",people[2].to_string():"commenter",people[3].to_string():"commenter"});
    let (status, shared) = request(app, Method::POST, &format!("/workspace/artifacts/{id}/access"), &tokens[0], json!({"expectedRevision":1,"grants":grants,"channelId":null,"channelRole":"viewer","mode":"live"})).await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    (id, tokens)
}
async fn reviewed(app: &Router, id: &str, token: &str, action: Value) -> (StatusCode, Value) {
    request(app, Method::POST, &format!("/workspace/artifacts/{id}/reviews"), token, action).await
}
async fn comment(app: &Router, id: &str, token: &str, text: &str, parent: Option<&str>) -> String {
    let new = uuid::Uuid::new_v4().to_string();
    let mut action = json!({"action":"add","id":new,"kind":"comment","body":text});
    if let Some(parent) = parent {
        action["parentId"] = json!(parent);
    }
    let (status, answer) = reviewed(app, id, token, action).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    new
}
fn left(answer: &Value) -> Vec<&str> {
    answer["reviews"].as_array().unwrap().iter().map(|review| review["body"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn a_comment_goes_with_its_answers_when_its_writer_or_the_owner_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (id, [owner, editor, anna, ben]) = commented(&state, &app).await;
    let first = comment(&app, &id, &anna, "first", None).await;
    let other = comment(&app, &id, &ben, "other", None).await;
    let own = comment(&app, &id, &anna, "own answer", Some(&first)).await;
    let answer = comment(&app, &id, &ben, "answer", Some(&own)).await;
    let deeper = comment(&app, &id, &editor, "answer to the answer", Some(&answer)).await;

    // Neither an editor nor somebody who comments takes away what another one wrote.
    for token in [&editor, &ben] {
        let (status, refused) = reviewed(&app, &id, token, json!({"action":"delete","id":first,"answers":[own,answer,deeper]})).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    }
    // Answers go only when the person knew of each of them, their own from another device too.
    for known in [json!(null), json!([]), json!([own, answer]), json!([answer, deeper]), json!([own, answer, other])] {
        let (status, refused) = reviewed(&app, &id, &anna, json!({"action":"delete","id":first,"answers":known})).await;
        assert_eq!(status, StatusCode::CONFLICT, "{known}: {refused}");
    }
    let (_, all) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), &anna, json!({"vector":""})).await;
    assert_eq!(left(&all).len(), 5, "{all}");

    let (status, gone) = reviewed(&app, &id, &anna, json!({"action":"delete","id":first,"answers":[own,answer,deeper]})).await;
    assert_eq!(status, StatusCode::OK, "{gone}");
    assert_eq!(left(&gone), ["other"]);
    assert!(gone["meta"]["revision"].as_u64() > all["meta"]["revision"].as_u64(), "the others hear of it");
    assert_eq!(gone["meta"]["sequence"], all["meta"]["sequence"], "the document itself is as it was");
    // The answer to it got lost, and it is asked for again.
    let (status, again) = reviewed(&app, &id, &anna, json!({"action":"delete","id":first})).await;
    assert_eq!((status, left(&again)), (StatusCode::OK, vec!["other"]));
    assert_eq!(again["meta"]["revision"], gone["meta"]["revision"], "nothing was written for it");
    // Whoever still sees it hears that it is gone, and not that the file is.
    for action in [json!({"action":"resolve","id":first}), json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"kind":"comment","body":"Too late","parentId":first})] {
        let (status, gone) = reviewed(&app, &id, &owner, action).await;
        assert_eq!((status, &gone["type"]), (StatusCode::GONE, &json!("Gone")), "{gone}");
    }
    assert_eq!(reviewed(&app, &id, &anna, json!({"action":"delete","id":other,"answers":vec![other.clone(); 501]})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(reviewed(&app, &id, &ben, json!({"action":"delete","id":other,"answers":vec![other.clone(); 501]})).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(again["meta"]["reviewDelete"], true, "the page knows from here that the server can do it");
    // The owner takes away what somebody else wrote.
    let (status, empty) = reviewed(&app, &id, &owner, json!({"action":"delete","id":other})).await;
    assert_eq!((status, left(&empty)), (StatusCode::OK, vec![]), "{empty}");

    // Who may only read by now still takes their own away, and nothing else.
    let (last, kept) = (comment(&app, &id, &ben, "last", None).await, comment(&app, &id, &anna, "kept", None).await);
    let (_, now) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), &owner, json!({"vector":""})).await;
    let mut grants = now["meta"]["grants"].clone();
    for role in grants.as_object_mut().unwrap().values_mut() {
        *role = json!("viewer");
    }
    let (status, shared) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/access"), &owner, json!({"expectedRevision":now["meta"]["accessRevision"],"grants":grants,"channelId":null,"channelRole":"viewer","mode":"live"})).await;
    assert_eq!(status, StatusCode::OK, "{shared}");
    for refused in [json!({"action":"delete","id":kept}), json!({"action":"resolve","id":last}), json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"kind":"comment","body":"Too late"})] {
        assert_eq!(reviewed(&app, &id, &ben, refused).await.0, StatusCode::FORBIDDEN);
    }
    let (status, rest) = reviewed(&app, &id, &ben, json!({"action":"delete","id":last})).await;
    assert_eq!((status, left(&rest)), (StatusCode::OK, vec!["kept"]), "{rest}");
}

/// Somebody is muted in the room a file is shared in, or only staff write there. Their own words they can still take away.
#[tokio::test]
async fn who_cannot_write_in_the_room_still_deletes_their_own_comment() {
    use wabidb::domain::{ChannelKind, MemberRole};
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let boss = state.wdb.create_user("room-boss", None, "hash").await.unwrap();
    let anna = state.wdb.create_user("room-anna", None, "hash").await.unwrap();
    let ben = state.wdb.create_user("room-ben", None, "hash").await.unwrap();
    *state.owner_user_id.write().await = Some(boss as i64);
    let [tb, ta, tn] = [boss, anna, ben].map(|user| jwt(&state, user));
    for kind in [ChannelKind::Text, ChannelKind::Announcement] {
        let room = state.wdb.create_channel(&format!("room-{kind:?}").to_lowercase(), kind, boss, false).await.unwrap();
        for (user, role) in [(boss, MemberRole::Owner), (anna, MemberRole::Member), (ben, MemberRole::Member)] {
            state.wdb.add_channel_member(&room, user, role).await.unwrap();
        }
        // The file is Anna's. She shares it with Ben, both write, and then the room goes along with it.
        let id = uuid::Uuid::new_v4().to_string();
        let (status, made) = request(&app, Method::POST, "/workspace/artifacts", &ta, json!({"id":id,"kind":"document","format":"markdown","mode":"live","update":encoded(&document())})).await;
        assert_eq!(status, StatusCode::OK, "{made}");
        let share = |revision: u64, channel: Value| json!({"expectedRevision":revision,"grants":{ben.to_string():"commenter",boss.to_string():"editor"},"channelId":channel,"channelRole":"viewer","mode":"live"});
        let path = format!("/workspace/artifacts/{id}/access");
        assert_eq!(request(&app, Method::POST, &path, &ta, share(1, Value::Null)).await.0, StatusCode::OK);
        let hers = comment(&app, &id, &ta, "hers", None).await;
        let his = comment(&app, &id, &tn, "his", None).await;
        let other = comment(&app, &id, &tb, "the boss's", None).await;
        if kind == ChannelKind::Text {
            assert_eq!(request(&app, Method::POST, &path, &ta, share(2, json!(room))).await.0, StatusCode::OK);
            for user in [anna, ben] {
                state.wdb.mute_user(&room, boss, user, i64::MAX).await.unwrap();
            }
        } else {
            in_room(&state, &id, &room).await;
        }
        for (token, own) in [(&tn, &his), (&ta, &hers)] {
            assert_eq!(reviewed(&app, &id, token, json!({"action":"resolve","id":own})).await.0, StatusCode::FORBIDDEN);
            // Also the owner of the file takes away only their own while they can't write there.
            assert_eq!(reviewed(&app, &id, token, json!({"action":"delete","id":other})).await.0, StatusCode::FORBIDDEN);
            let (status, gone) = reviewed(&app, &id, token, json!({"action":"delete","id":own})).await;
            assert_eq!(status, StatusCode::OK, "{gone}");
        }
        let (status, rest) = reviewed(&app, &id, &tb, json!({"action":"resolve","id":other})).await;
        assert_eq!((status, left(&rest)), (StatusCode::OK, vec!["the boss's"]), "{rest}");
    }
}
/// As if the file had been shared there by somebody who may: a member can't put it into an Announcement room.
async fn in_room(state: &Arc<AppState>, id: &str, room: &str) {
    let row = state.wdb.workspace_get(&format!("artifact:{id}")).unwrap().unwrap();
    let mut value = row.value.clone();
    value["channelId"] = json!(room);
    let owner = value["ownerUserId"].as_u64().unwrap();
    state.wdb.workspace_put(owner, &row.key, row.revision, owner, value).await.unwrap();
}

#[tokio::test]
async fn comments_that_are_dealt_with_make_room_for_new_ones() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (id, [owner, _, anna, _]) = commented(&state, &app).await;
    let talk = comment(&app, &id, &anna, "talk", None).await;
    comment(&app, &id, &anna, "answer", Some(&talk)).await;
    for at in 2..200 {
        comment(&app, &id, &anna, &format!("open {at}"), None).await;
    }
    let add = || json!({"action":"add","id":uuid::Uuid::new_v4().to_string(),"kind":"comment","body":"one more"});
    assert_eq!(reviewed(&app, &id, &anna, add()).await.0, StatusCode::BAD_REQUEST, "200 are open");
    // A talk that is dealt with counts no more, with its answers.
    assert_eq!(reviewed(&app, &id, &owner, json!({"action":"resolve","id":talk})).await.0, StatusCode::OK);
    for _ in 0..2 {
        let (status, answer) = reviewed(&app, &id, &anna, add()).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
    assert_eq!(reviewed(&app, &id, &anna, add()).await.0, StatusCode::BAD_REQUEST, "200 are open again");
    // So does one that is deleted.
    let (_, all) = request(&app, Method::POST, &format!("/workspace/artifacts/{id}/sync"), &anna, json!({"vector":""})).await;
    assert_eq!(left(&all).len(), 202);
    assert_eq!(reviewed(&app, &id, &anna, json!({"action":"delete","id":all["reviews"][5]["id"]})).await.0, StatusCode::OK);
    assert_eq!(reviewed(&app, &id, &anna, add()).await.0, StatusCode::OK);
}
