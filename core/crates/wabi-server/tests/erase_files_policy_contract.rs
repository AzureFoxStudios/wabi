//! The owner's `erase_deleted_message_files` setting: off on a new server and
//! after an update, the owner's alone, and a fresh password to turn it on. What
//! it does is in `message_file_erase_contract.rs`. All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::http::StatusCode;
use serde_json::{json, Value};

const SETTING: &str = "/admin/policies/erase_deleted_message_files";

#[tokio::test]
async fn it_is_off_until_the_owner_turns_it_on_with_a_fresh_password() {
    let s = Server::start().await;
    let file = s.dir.path().join("admin_policies.json");
    let stored = || -> Value {
        std::fs::read(&file).ok().map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap()["erase_deleted_message_files"].clone()).unwrap_or_default()
    };
    let (owner, admin) = (s.bearer(s.owner), s.bearer(s.admin));
    assert_eq!(s.state.deleted_message_files_are_erased().await, Some(false));
    // As a server from before the setting leaves its file.
    std::fs::write(&file, r#"{"bot_blob_downloads":{"botsMayDownload":true}}"#).unwrap();
    assert_eq!(s.state.deleted_message_files_are_erased().await, Some(false));
    let (_, seen) = s.get(SETTING, &admin).await;
    assert_eq!(seen["config"], json!({"eraseFromDisk": false}), "admins read it");

    let on = json!({"eraseFromDisk": true});
    let fresh = s.stepup(0);
    for credential in [&admin, &s.bearer(s.member), &s.bot_key] {
        for body in [&on, &json!({"eraseFromDisk": false})] {
            let (status, _) = s.call_stepped_up("POST", SETTING, credential, Some(&fresh), body.clone()).await;
            assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{status}");
        }
    }
    let stale = s.stepup(130);
    for stepup in [None, Some(stale.as_str())] {
        assert_eq!(s.call_stepped_up("POST", SETTING, &owner, stepup, on.clone()).await.0, StatusCode::UNAUTHORIZED);
    }
    for wrong in [json!({"eraseFromDisk": "true"}), json!({}), json!({"eraseFromDisk": true, "extra": 1})] {
        assert_eq!(s.call_stepped_up("POST", SETTING, &owner, Some(&fresh), wrong).await.0, StatusCode::BAD_REQUEST);
    }
    assert_eq!(stored(), Value::Null);
    assert_eq!(s.state.deleted_message_files_are_erased().await, Some(false));

    assert_eq!(s.call_stepped_up("POST", SETTING, &owner, Some(&fresh), on.clone()).await.0, StatusCode::OK);
    assert_eq!((&stored()["eraseFromDisk"], &stored()["changedBy"]), (&json!(true), &json!(s.owner)));
    assert_eq!(s.state.deleted_message_files_are_erased().await, Some(true));
    assert_eq!(s.call("POST", SETTING, &owner, json!({"eraseFromDisk": false})).await.0, StatusCode::OK, "off needs no password");
    assert_eq!(s.state.deleted_message_files_are_erased().await, Some(false));

    for damaged in ["{broken", "[]", r#"{"erase_deleted_message_files":{}}"#, r#"{"erase_deleted_message_files":{"eraseFromDisk":1}}"#] {
        std::fs::write(&file, damaged).unwrap();
        assert_eq!(s.state.deleted_message_files_are_erased().await, None, "{damaged}");
    }
}
