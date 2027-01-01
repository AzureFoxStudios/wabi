//! GF06: gallery feedback on album-derived items vs real gallery works.
//!
//! The gallery list shows media-album items with derived ids
//! `album-{albumId}-item-{itemId}`, while the feedback routes historically
//! required an existing GalleryWork by that id (always 404 for album items).
//! These tests pin the safe resolution: an album-derived id must resolve
//! against the actual album ownership/channel without weakening channel
//! authorization and without manufacturing GalleryWork records on view.
//! Real gallery-work feedback keeps working. Uses the existing local
//! contract-test conventions (real router + real WabiDB, no live data).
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
            jwt_secret: "gallery-feedback-test-only".into(),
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

async fn users(state: &AppState) -> (u64, u64) {
    let mut ids = Vec::new();
    for name in ["member", "outsider"] {
        ids.push(
            state
                .wdb
                .create_user(name, None, "registered-test-hash")
                .await
                .unwrap(),
        );
    }
    (ids[0], ids[1])
}

async fn gallery_channel(state: &AppState, member: u64) -> String {
    let id = state
        .wdb
        .create_channel("gallery", ChannelKind::Gallery, member, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&id, member, MemberRole::Member)
        .await
        .unwrap();
    id
}

async fn album_item(state: &AppState, channel: &str, member: u64) -> (String, String, String) {
    let album = state
        .wdb
        .create_album("channel", channel, "Gallery", member)
        .await
        .unwrap();
    let item = state
        .wdb
        .add_item(&album, "/uploads/pic.png", "pic.png", None, None, Some("image/png"), member)
        .await
        .unwrap();
    let derived = format!("album-{album}-item-{item}");
    (album, item, derived)
}

#[tokio::test]
async fn a_gallery_item_says_who_submitted_it() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (member, _other) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    let (album, _item, _derived) = album_item(&state, &channel, member).await;
    let token = jwt(&state, member);

    // No upload record for the file (older data): nobody is named, rather than a wrong name.
    let (status, body) = request(&app, Method::GET, &format!("/albums/{album}/items"), &token, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["items"][0].get("uploaded_by").is_none(), "{body}");

    // The file's upload record names its uploader, and the item carries that.
    state
        .upload_registry
        .record("pic.png", "pic.png", Some(channel.clone()), Some(member as i64), wabi_server::upload_registry::UploadKind::Attachment, 10)
        .await
        .unwrap();
    let (status, body) = request(&app, Method::GET, &format!("/albums/{album}/items"), &token, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["items"][0]["uploaded_by"], json!(member), "{body}");
}

fn feedback_payload(comment: &str) -> Value {
    json!({"comment": comment, "xPercent": 12.5, "yPercent": 40.0})
}

#[tokio::test]
async fn album_item_feedback_round_trip_for_channel_member() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    let (_album, _item, derived) = album_item(&state, &channel, member).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);
    let path = format!("/gallery/{channel}/works/{derived}/feedback");

    let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["feedback"].as_array().unwrap().len(), 0);

    let (status, body) = request(&app, Method::POST, &path, &token, feedback_payload("Nice light")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let feedback_id = body["feedbackId"].as_str().unwrap().to_string();
    assert!(!feedback_id.is_empty());

    let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let items = body["feedback"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["comment"], "Nice light");

    // Resolving an album item must not manufacture a GalleryWork on view.
    assert!(state.wdb.list_gallery_works(&channel).await.unwrap().is_empty());

    let (status, body) = request(
        &app,
        Method::DELETE,
        &format!("{path}/{feedback_id}"),
        &token,
        json!(null),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["feedback"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn real_gallery_work_feedback_still_supported() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    let work = state
        .wdb
        .upload_gallery_work(
            &channel,
            "Sunset",
            "canary",
            "/uploads/sunset.png",
            "image/png",
            "",
            false,
            member,
        )
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);
    let path = format!("/gallery/{channel}/works/{work}/feedback");
    // The address of a file with the key of whoever copied it: the key is nobody else's business.
    let key = format!("lk=1&le=5&lu=7&lsi=ab&li=1&ls={}", "0c".repeat(32));
    let comment = feedback_payload(&format!("Like /uploads/other.png?{key}"));
    let (status, body) = request(&app, Method::POST, &path, &token, comment).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = request(&app, Method::GET, &path, &token, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["feedback"].as_array().unwrap().len(), 1);
    assert_eq!(body["feedback"][0]["comment"], "Like /uploads/other.png");
}

/// Whoever kept the address of a removed work finds nothing there, its author included.
#[tokio::test]
async fn a_removed_work_is_gone_at_its_own_address_too() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, other) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    state.wdb.add_channel_member(&channel, other, MemberRole::Member).await.unwrap();
    let work = state
        .wdb
        .upload_gallery_work(&channel, "Wrong one", "", "/uploads/wrong.png", "image/png", "", false, member)
        .await
        .unwrap();
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/gallery/{channel}/works/{work}");
    for person in [member, other] {
        let (status, body) = request(&app, Method::GET, &path, &jwt(&state, person), json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["title"], "Wrong one", "{body}");
    }

    let (status, body) = request(&app, Method::DELETE, &path, &jwt(&state, member), json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for person in [member, other] {
        let token = jwt(&state, person);
        for (method, payload) in [
            (Method::GET, json!(null)),
            (Method::PUT, json!({"title": "Back", "caption": "", "category": "", "isWip": false})),
            (Method::DELETE, json!(null)),
        ] {
            let (status, body) = request(&app, method.clone(), &path, &token, payload).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method}: {body}");
        }
    }
}

#[tokio::test]
async fn feedback_denied_without_membership_and_leaves_no_residue() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, outsider) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    let (_album, _item, derived) = album_item(&state, &channel, member).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let path = format!("/gallery/{channel}/works/{derived}/feedback");
    let stranger = jwt(&state, outsider);

    for (method, target, payload) in [
        (Method::GET, path.clone(), json!(null)),
        (Method::POST, path.clone(), feedback_payload("stolen")),
        (Method::DELETE, format!("{path}/feedback_missing"), json!(null)),
    ] {
        let (status, body) = request(&app, method.clone(), &target, &stranger, payload.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{target}: {body}");
        let (status, _) = request(&app, method, &target, "", payload).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{target}");
    }
    assert!(state.wdb.list_gallery_feedback(&channel, &derived).await.unwrap().is_empty());

    // A removed member loses feedback access too.
    state.wdb.remove_channel_member(&channel, member).await.unwrap();
    let (status, body) = request(&app, Method::GET, &path, &jwt(&state, member), json!(null)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
}

#[tokio::test]
async fn feedback_missing_or_foreign_resources_are_not_found() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    let other = gallery_channel(&state, member).await;
    let (album, item, derived) = album_item(&state, &channel, member).await;
    let (_foreign_album, _foreign_item, foreign_derived) = album_item(&state, &other, member).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);

    // An album id from another channel cannot alias into this channel's path.
    for target in [
        format!("/gallery/{channel}/works/work_missing/feedback"),
        format!("/gallery/{channel}/works/album-alb_missing-item-item_missing/feedback"),
        format!("/gallery/{channel}/works/album-{album}-item-item_missing/feedback"),
        format!("/gallery/{channel}/works/{foreign_derived}/feedback"),
        format!("/gallery/{channel}/works/album--item-/feedback"),
        format!("/gallery/{channel}/works/album-{album}-item-/feedback"),
    ] {
        let (status, body) = request(&app, Method::GET, &target, &token, json!(null)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{target}: {body}");
        let (status, body) =
            request(&app, Method::POST, &target, &token, feedback_payload("ghost")).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{target}: {body}");
        let (status, body) = request(
            &app,
            Method::DELETE,
            &format!("{target}/feedback_missing"),
            &token,
            json!(null),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{target}: {body}");
    }

    // A deleted album item closes its feedback surface.
    state.wdb.delete_item(&album, &item, member).await.unwrap();
    let target = format!("/gallery/{channel}/works/{derived}/feedback");
    let (status, body) = request(&app, Method::GET, &target, &token, json!(null)).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, body) = request(&app, Method::POST, &target, &token, feedback_payload("ghost")).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert!(state.wdb.list_gallery_feedback(&channel, &derived).await.unwrap().is_empty());
}

#[tokio::test]
async fn an_item_address_from_elsewhere_cannot_borrow_a_members_name() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let (victim, attacker) = users(&state).await;
    let channel = gallery_channel(&state, victim).await;
    state.wdb.add_channel_member(&channel, attacker, MemberRole::Member).await.unwrap();
    let album = state.wdb.create_album("channel", &channel, "Gallery", victim).await.unwrap();
    state
        .upload_registry
        .record("victim.png", "victim.png", None, Some(victim as i64),
            wabi_server::upload_registry::UploadKind::Profile, 10)
        .await
        .unwrap();
    let token = jwt(&state, attacker);
    let items = format!("/albums/{album}/items");
    for url in [
        "https://attacker.example/uploads/victim.png",
        "//attacker.example/uploads/victim.png",
        "/elsewhere/uploads/victim.png",
    ] {
        let (status, body) = request(&app, Method::POST, &items, &token,
            json!({"attachmentUrl": url, "attachmentName": "x.png", "attachmentMime": "image/png",
                   "caption": "not the victim's words"})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body["item"].get("uploaded_by").is_none(), "{url} named the file's uploader: {body}");
    }
    let (status, body) = request(&app, Method::GET, &items, &token, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["items"].as_array().unwrap().iter().all(|item| item.get("uploaded_by").is_none()), "{body}");

    // This server's own upload path still names the file's uploader.
    let (status, body) = request(&app, Method::POST, &items, &jwt(&state, victim),
        json!({"attachmentUrl": "/uploads/victim.png", "attachmentName": "v.png"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["item"]["uploaded_by"], json!(victim), "{body}");
}

/// Once a work is deleted it stays deleted, also when somebody saves an edit of it
/// at the same moment.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_at_the_same_moment_does_not_bring_a_deleted_work_back() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (member, _) = users(&state).await;
    let channel = gallery_channel(&state, member).await;
    let app = create_api_router(state.clone()).with_state(state.clone());
    let token = jwt(&state, member);
    for turn in 0..60 {
        let work = state.wdb.upload_gallery_work(&channel, "one", "", "/uploads/x.png", "image/png", "art", false, member).await.unwrap();
        let path = format!("/gallery/{channel}/works/{work}");
        let edit = json!({"title": "two", "caption": "", "category": "art", "isWip": false});
        let (_, (status, answer)) = tokio::join!(
            request(&app, Method::PUT, &path, &token, edit),
            request(&app, Method::DELETE, &path, &token, json!(null)),
        );
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert!(state.wdb.list_gallery_works(&channel).await.unwrap().is_empty(), "turn {turn}: it is back");
    }
}
