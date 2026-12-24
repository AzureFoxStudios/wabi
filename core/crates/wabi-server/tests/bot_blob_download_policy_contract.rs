//! The owner's `bot_blob_downloads` setting: whether a bot's key may fetch a
//! file or its details by fingerprint. People, guests and blob-cache helper
//! machines are never affected. All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::{body::Body, http::{Request, StatusCode}};
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

const SETTING: &str = "/admin/policies/bot_blob_downloads";

struct Blob { hash: String, helper: (String, String) }

async fn blob(s: &Server) -> Blob {
    let meta = s.state.blob_registry
        .store_blob(b"plans", "plans.pdf".into(), "application/pdf".into(), Some(s.member.to_string()), None, None, None)
        .await.unwrap();
    let pairing = s.state.node_registry
        .create_pairing_token("cache".into(), vec![wabi_server::nodes::NodeCapability::BlobCache], std::time::Duration::from_secs(60))
        .await.unwrap();
    let joined = s.state.node_registry.join_with_token(wabi_server::nodes::JoinNodeRequest {
        token: pairing.token, display_name: "cache".into(), public_key: "cache-key".into(),
        reachability: wabi_server::nodes::NodeReachability::OutboundOnly, endpoint: None,
    }).await.unwrap();
    Blob { hash: meta.hash, helper: (joined.node.node_id, joined.node_secret) }
}

async fn fetch(s: &Server, method: &str, path: &str, headers: &[(&str, &str)]) -> (StatusCode, Vec<u8>) {
    let mut request = Request::builder().method(method).uri(path);
    for (name, value) in headers { request = request.header(*name, *value); }
    s.raw(request.body(Body::empty()).unwrap()).await
}

/// The bot's answers for a stored and an absent file, bytes and details.
async fn bot_answers(s: &Server, hash: &str) -> Vec<(StatusCode, Vec<u8>)> {
    let mut answers = Vec::new();
    for path in [format!("/blobs/{hash}"), format!("/blobs/{hash}/meta"), "/blobs/absent".into(), "/blobs/absent/meta".into()] {
        answers.push(fetch(s, "GET", &path, &[("authorization", &s.bot_key)]).await);
    }
    answers
}

async fn others_still_read(s: &Server, blob: &Blob) {
    let bytes = format!("/blobs/{}", blob.hash);
    for user in [s.member, s.owner] {
        assert_eq!(fetch(s, "GET", &bytes, &[("authorization", &s.bearer(user))]).await, (StatusCode::OK, b"plans".to_vec()));
    }
    let guest = s.state.wdb.create_user(&format!("guest-{}", uuid::Uuid::new_v4().simple()), None, "").await.unwrap();
    assert_eq!(fetch(s, "GET", &bytes, &[("authorization", &s.guest_bearer(guest))]).await, (StatusCode::OK, b"plans".to_vec()));
    let helper = [("x-wabi-node-id", blob.helper.0.as_str()), ("x-wabi-node-secret", blob.helper.1.as_str())];
    assert_eq!(fetch(s, "GET", &bytes, &helper).await, (StatusCode::OK, b"plans".to_vec()));
    assert_eq!(fetch(s, "GET", &bytes, &[]).await.0, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn bots_are_refused_on_both_routes_when_the_owner_turned_downloads_off() {
    let s = Server::start().await;
    let blob = blob(&s).await;
    std::fs::write(s.dir.path().join("admin_policies.json"), r#"{"bot_blob_downloads":{"botsMayDownload":false}}"#).unwrap();
    let answers = bot_answers(&s, &blob.hash).await;
    for answer in &answers {
        assert_eq!(answer, &(StatusCode::FORBIDDEN, b"bot downloads are off on this server".to_vec()));
    }
    let head = fetch(&s, "HEAD", &format!("/blobs/{}", blob.hash), &[("authorization", &s.bot_key)]).await;
    assert_eq!(head.0, StatusCode::FORBIDDEN);
    // A bot that also holds a helper's headers is still a bot.
    let both = [("authorization", s.bot_key.as_str()), ("x-wabi-node-id", &blob.helper.0), ("x-wabi-node-secret", &blob.helper.1)];
    assert_eq!(fetch(&s, "GET", &format!("/blobs/{}", blob.hash), &both).await.0, StatusCode::FORBIDDEN);
    others_still_read(&s, &blob).await;
}

#[tokio::test]
async fn bots_keep_downloads_when_nothing_is_saved() {
    let s = Server::start().await;
    let blob = blob(&s).await;
    for file in [None, Some(r#"{"other": 1}"#)] {
        if let Some(text) = file { std::fs::write(s.dir.path().join("admin_policies.json"), text).unwrap(); }
        let answers = bot_answers(&s, &blob.hash).await;
        assert_eq!((answers[0].0, answers[1].0), (StatusCode::OK, StatusCode::OK));
        assert_eq!(answers[2].0, StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn an_unreadable_or_malformed_setting_refuses_bots_only() {
    let s = Server::start().await;
    let blob = blob(&s).await;
    let file = s.dir.path().join("admin_policies.json");
    for text in [
        "{broken", "[]", r#"{"bot_blob_downloads":true}"#, r#"{"bot_blob_downloads":{}}"#,
        r#"{"bot_blob_downloads":{"botsMayDownload":"true"}}"#,
    ] {
        std::fs::write(&file, text).unwrap();
        for answer in bot_answers(&s, &blob.hash).await { assert_eq!(answer.0, StatusCode::FORBIDDEN, "{text}"); }
        others_still_read(&s, &blob).await;
    }
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    for answer in bot_answers(&s, &blob.hash).await { assert_eq!(answer.0, StatusCode::FORBIDDEN); }
}

#[tokio::test]
async fn only_the_owner_changes_it_and_turning_it_on_needs_a_fresh_password() {
    let s = Server::start().await;
    let file = s.dir.path().join("admin_policies.json");
    let stored = || -> Value {
        serde_json::from_slice::<Value>(&std::fs::read(&file).unwrap()).unwrap()["bot_blob_downloads"].clone()
    };
    let (owner, admin) = (s.bearer(s.owner), s.bearer(s.admin));
    let (_, seen) = s.get(SETTING, &admin).await;
    assert_eq!(seen["config"], json!({"botsMayDownload": true}));
    for credential in [&admin, &s.bearer(s.member), &s.bot_key] {
        let (status, _) = s.call("POST", SETTING, credential, json!({"botsMayDownload": false})).await;
        assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{status}");
    }
    let on = json!({"botsMayDownload": true});
    // Also while nothing is saved, although bots may already download then.
    assert_eq!(s.call("POST", SETTING, &owner, on.clone()).await.0, StatusCode::UNAUTHORIZED);
    assert!(!file.exists());
    let fresh = s.stepup(0);
    assert_eq!(s.call_stepped_up("POST", SETTING, &owner, Some(&fresh), on.clone()).await.0, StatusCode::OK);
    assert_eq!(stored()["changedBy"], json!(s.owner));
    assert_eq!(s.call("POST", SETTING, &owner, json!({"botsMayDownload": false})).await.0, StatusCode::OK);
    assert!(stored()["changedAt"].is_string());
    let stale = s.stepup(130);
    for stepup in [None, Some(stale.as_str())] {
        assert_eq!(s.call_stepped_up("POST", SETTING, &owner, stepup, on.clone()).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(stored()["botsMayDownload"], false);
    }
    assert_eq!(s.call_stepped_up("POST", SETTING, &owner, Some(&fresh), on).await.0, StatusCode::OK);
    let (status, _) = s.call("POST", SETTING, &owner, json!({"botsMayDownload": false, "extra": 1})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}
