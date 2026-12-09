//! Payments Phase 1 contract (roadmap 2026-08-18):
//! - intents are persisted as events (created → confirmed/rejected), NOT JSONL
//! - intents survive a full engine restart (replay from the stream log)
//! - request creators can record manual receipt; other members cannot
//! - account links upsert/delete against the projection
//! - policy rows (payments_access) persist

#[path = "fixtures/writer_drain.rs"]
mod writer_drain;

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use serde_json::Value;
use tower::ServiceExt;

use wabi_server::api::routes::create_api_router;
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
        blacklist_file: data_dir.join("blacklist.txt").to_string_lossy().into_owned(),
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

fn register_request(username: &str) -> Request<Body> {
    let body = serde_json::json!({ "username": username, "password": "password123" }).to_string();
    // Real listeners attach the peer address; oneshot fixtures must do so explicitly.
    Request::post("/auth/register")
        .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 42001))))
        .header("content-type", "application/json")
        // oneshot bypasses the live server's connection-info injection.
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3210))))
        .body(Body::from(body))
        .unwrap()
}

async fn register_response(app: &axum::Router, username: &str) -> Value {
    let response = app
        .clone()
        .oneshot(register_request(username))
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    let text = String::from_utf8_lossy(&bytes).to_string();
    assert_eq!(status, StatusCode::OK, "register {username}: {text}");
    serde_json::from_str(&text).unwrap()
}

async fn register(app: &axum::Router, username: &str) -> String {
    register_response(app, username).await["token"].as_str().unwrap().to_string()
}

fn authed(method: &str, path: &str, token: &str, body: Option<Value>) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if !token.is_empty() {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    builder
        .body(Body::from(body.map(|v| v.to_string()).unwrap_or_default()))
        .unwrap()
}

async fn body_json(response: axum::response::Response) -> Value {
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn actor_user_id(app: &axum::Router, token: &str) -> i64 {
    // Bootstrap seeding can consume IDs before the first registration. Use
    // the real authenticated actor rather than assuming registration order.
    let response = app
        .clone()
        .oneshot(authed("GET", "/payments/access", token, None))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    body_json(response).await["actor"]["userId"].as_i64().unwrap()
}

fn promptpay_create() -> Value {
    serde_json::json!({
        "provider": "promptpay",
        "amountMinor": 20000,
        "currency": "THB",
        "promptpayProxyId": "0812345678",
        "note": "poster commission"
    })
}

#[tokio::test]
async fn intent_created_listed_confirmed_and_persisted() {
    let (tmp, app) = fresh_server().await;
    let owner_registration = register_response(&app, "alice").await; // first registrant = owner/admin
    let owner = owner_registration["token"].as_str().unwrap().to_string();
    let owner_id = owner_registration["user"]["id"].as_i64().unwrap();
    let member = register(&app, "bob").await;
    let other_member = register(&app, "charlie").await;
    let owner_id = actor_user_id(&app, &owner).await;

    // Non-admin can create an intent…
    let create = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &member, Some(promptpay_create())))
        .await
        .unwrap();
    assert_eq!(create.status(), StatusCode::OK, "non-admin create must succeed");
    let created: Value = body_json(create).await;
    assert_eq!(created["success"], true);
    let intent_id = created["intent"]["id"].as_str().unwrap().to_string();
    assert!(intent_id.starts_with("pi_"), "id: {intent_id}");
    assert_eq!(created["intent"]["status"], "pending");
    assert_eq!(created["intent"]["amountMinor"], 20000);
    assert!(created["intent"]["promptpayQrPayload"].is_string());

    // Another member cannot record receipt on somebody else's request.
    let member_confirm = app
        .clone()
        .oneshot(authed(
            "POST",
            &format!("/payments/intents/{intent_id}/confirm"),
            &other_member,
            Some(serde_json::json!({ "referenceNote": "nope" })),
        ))
        .await
        .unwrap();
    assert_eq!(member_confirm.status(), StatusCode::FORBIDDEN);

    // Owner lists both own + all intents (admin view); member sees own only.
    let owner_list = app
        .clone()
        .oneshot(authed("GET", "/payments/intents", &owner, None))
        .await
        .unwrap();
    let owner_list: Value = body_json(owner_list).await;
    assert_eq!(owner_list["intents"].as_array().unwrap().len(), 1);

    let member_list = app
        .clone()
        .oneshot(authed("GET", "/payments/intents", &member, None))
        .await
        .unwrap();
    let member_list: Value = body_json(member_list).await;
    assert_eq!(member_list["intents"].as_array().unwrap().len(), 1);

    // Owner confirms (manual bank-statement check), then re-confirm is 409.
    let confirm = app
        .clone()
        .oneshot(authed(
            "POST",
            &format!("/payments/intents/{intent_id}/confirm"),
            &owner,
            Some(serde_json::json!({ "actualAmountMinor": 20000, "referenceNote": "seen on statement" })),
        ))
        .await
        .unwrap();
    assert_eq!(confirm.status(), StatusCode::OK);
    let confirmed: Value = body_json(confirm).await;
    assert_eq!(confirmed["intent"]["status"], "completed");
    assert_eq!(confirmed["intent"]["confirmedBy"], owner_id);

    let re_confirm = app
        .clone()
        .oneshot(authed(
            "POST",
            &format!("/payments/intents/{intent_id}/confirm"),
            &owner,
            Some(serde_json::json!({})),
        ))
        .await
        .unwrap();
    assert_eq!(re_confirm.status(), StatusCode::CONFLICT, "re-confirm must conflict");

    // Drop the server entirely and reopen on the same data dir: the intent
    // must replay from the stream log into the projection (no JSONL).
    drop(app);
    let config = test_config(tmp.path());
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state);
    let list_after_restart = app
        .clone()
        .oneshot(authed("GET", "/payments/intents", &owner, None))
        .await
        .unwrap();
    let list_after_restart: Value = body_json(list_after_restart).await;
    let intents = list_after_restart["intents"].as_array().unwrap();
    assert_eq!(intents.len(), 1, "intent must survive restart via event replay");
    assert_eq!(intents[0]["id"], intent_id);
    assert_eq!(intents[0]["status"], "completed");
}

#[tokio::test]
async fn reject_flow_and_unknown_intent() {
    let (_tmp, app) = fresh_server().await;
    let _ = &_tmp; // keep the temp data dir alive for the engine
    let owner = register(&app, "alice").await;

    let create = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &owner, Some(promptpay_create())))
        .await
        .unwrap();
    let created: Value = body_json(create).await;
    let intent_id = created["intent"]["id"].as_str().unwrap().to_string();

    let reject = app
        .clone()
        .oneshot(authed(
            "POST",
            &format!("/payments/intents/{intent_id}/reject"),
            &owner,
            Some(serde_json::json!({ "referenceNote": "never arrived" })),
        ))
        .await
        .unwrap();
    assert_eq!(reject.status(), StatusCode::OK);
    let rejected: Value = body_json(reject).await;
    assert_eq!(rejected["intent"]["status"], "rejected");

    let unknown = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/intents/pi_does_not_exist/confirm",
            &owner,
            Some(serde_json::json!({})),
        ))
        .await
        .unwrap();
    assert_eq!(unknown.status(), StatusCode::NOT_FOUND);

    let bad_amount = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/intents",
            &owner,
            Some(serde_json::json!({ "amountMinor": 0, "promptpayProxyId": "0812345678" })),
        ))
        .await
        .unwrap();
    assert_eq!(bad_amount.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn receiving_member_records_receipt_without_payer_authority_or_amount_changes() {
    let (tmp, app) = fresh_server().await;
    let _owner = register(&app, "operator").await;
    let receiver = register(&app, "seller").await;
    let payer = register(&app, "buyer").await;
    let create = app.clone().oneshot(authed("POST", "/payments/intents", &receiver, Some(promptpay_create()))).await.unwrap();
    assert_eq!(create.status(), StatusCode::OK);
    let original = body_json(create).await["intent"].clone();
    let id = original["id"].as_str().unwrap();
    let confirm_path = format!("/payments/intents/{id}/confirm");
    let reject_path = format!("/payments/intents/{id}/reject");
    for path in [&confirm_path, &reject_path] {
        let forbidden = app.clone().oneshot(authed("POST", path, &payer, Some(serde_json::json!({})))).await.unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN, "payer cannot claim receipt or close the seller's request");
        let unauthenticated = app.clone().oneshot(authed("POST", path, "", Some(serde_json::json!({})))).await.unwrap();
        assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
    }
    let buyer_history = body_json(app.clone().oneshot(authed("GET", "/payments/intents", &payer, None)).await.unwrap()).await;
    assert!(buyer_history["intents"].as_array().unwrap().is_empty(), "sharing instructions does not grant access to private request history");
    for amount in [0, -1, 19999, 20001] {
        let invalid = app.clone().oneshot(authed("POST", &confirm_path, &receiver, Some(serde_json::json!({ "actualAmountMinor": amount })))).await.unwrap();
        assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    }
    let confirmed = app.clone().oneshot(authed("POST", &confirm_path, &receiver, Some(serde_json::json!({ "actualAmountMinor": 20000, "referenceNote": "I checked my own bank" })))).await.unwrap();
    assert_eq!(confirmed.status(), StatusCode::OK, "receiving member does not need operator privileges");
    let receipt = body_json(confirmed).await["intent"].clone();
    assert_eq!(receipt["status"], "completed");
    assert_eq!(receipt["confirmedBy"], original["userId"]);
    assert_eq!(receipt["amountMinor"], original["amountMinor"]);
    assert_eq!(receipt["promptpayQrPayload"], original["promptpayQrPayload"]);
    assert!(receipt["updatedAt"].as_i64().unwrap() >= original["createdAt"].as_i64().unwrap());
    assert!(receipt["updatedAt"].as_i64().unwrap() < original["createdAt"].as_i64().unwrap() + 60_000, "timestamps remain milliseconds");
    let closed = app.clone().oneshot(authed("POST", &reject_path, &receiver, Some(serde_json::json!({})))).await.unwrap();
    assert_eq!(closed.status(), StatusCode::CONFLICT, "a manual receipt cannot be rewritten as a rejection");
    let id = id.to_owned();
    drop(app);
    let state = Arc::new(writer_drain::app_state(&test_config(tmp.path())).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state);
    let replayed = body_json(app.clone().oneshot(authed("GET", "/payments/intents", &receiver, None)).await.unwrap()).await;
    assert_eq!(replayed["intents"][0]["id"], id);
    assert_eq!(replayed["intents"][0], receipt, "manual receipt and original instructions survive replay");
}

#[tokio::test]
async fn concurrent_manual_finalizations_accept_only_one_outcome() {
    let (_tmp, app) = fresh_server().await;
    let _owner = register(&app, "operator").await;
    let receiver = register(&app, "seller").await;
    let create = body_json(app.clone().oneshot(authed("POST", "/payments/intents", &receiver, Some(promptpay_create()))).await.unwrap()).await;
    let id = create["intent"]["id"].as_str().unwrap();
    let confirm = app.clone().oneshot(authed("POST", &format!("/payments/intents/{id}/confirm"), &receiver, Some(serde_json::json!({}))));
    let reject = app.clone().oneshot(authed("POST", &format!("/payments/intents/{id}/reject"), &receiver, Some(serde_json::json!({}))));
    let (confirm, reject) = tokio::join!(confirm, reject);
    let statuses = [confirm.unwrap().status(), reject.unwrap().status()];
    assert_eq!(statuses.iter().filter(|s| **s == StatusCode::OK).count(), 1);
    assert_eq!(statuses.iter().filter(|s| **s == StatusCode::CONFLICT).count(), 1);
}

#[tokio::test]
async fn account_links_upsert_list_delete_and_scope() {
    let (_tmp, app) = fresh_server().await;
    let _ = &_tmp; // keep the temp data dir alive for the engine
    let alice = register(&app, "alice").await;
    let bob = register(&app, "bob").await;

    let link_payload = serde_json::json!({
        "pluginId": "promptpay",
        "providerAccountRef": "0812345678",
        "displayLabel": "PromptPay main"
    });
    let create = app
        .clone()
        .oneshot(authed("POST", "/payments/account-links", &alice, Some(link_payload)))
        .await
        .unwrap();
    assert_eq!(create.status(), StatusCode::OK);
    let created: Value = body_json(create).await;
    assert_eq!(created["link"]["pluginId"], "promptpay");
    assert_eq!(created["link"]["providerAccountRef"], "0812345678");

    // Upsert overwrites the same plugin row.
    let update = serde_json::json!({
        "pluginId": "promptpay",
        "providerAccountRef": "0999999999"
    });
    let updated = app
        .clone()
        .oneshot(authed("POST", "/payments/account-links", &alice, Some(update)))
        .await
        .unwrap();
    assert_eq!(updated.status(), StatusCode::OK);

    // Each user sees only their own links.
    let alice_links: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/account-links", &alice, None))
            .await
            .unwrap(),
    )
    .await;
    let bob_links: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/account-links", &bob, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(alice_links["links"].as_array().unwrap().len(), 1);
    assert_eq!(
        alice_links["links"][0]["providerAccountRef"],
        "0999999999",
        "upsert must overwrite, not duplicate"
    );
    assert!(bob_links["links"].as_array().unwrap().is_empty());

    // Delete removes it.
    let deleted = app
        .clone()
        .oneshot(authed(
            "DELETE",
            "/payments/account-links/promptpay",
            &alice,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(deleted.status(), StatusCode::OK);
    let after: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/account-links", &alice, None))
            .await
            .unwrap(),
    )
    .await;
    assert!(after["links"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn payment_access_policy_persists() {
    let (tmp, app) = fresh_server().await;
    let owner = register(&app, "alice").await;

    // Default policy before any save (WS-3: default is enabled — the policy
    // is an admin kill-switch/restrictor, matching pre-enforcement behavior).
    let before: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/access", &owner, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(before["policy"]["enabled"], true);

    // Owner saves a policy; a non-admin cannot.
    let member = register(&app, "bob").await;
    let forbidden = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/access",
            &member,
            Some(serde_json::json!({ "policy": { "enabled": true } })),
        ))
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let saved = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/access",
            &owner,
            Some(serde_json::json!({ "policy": { "enabled": true } })),
        ))
        .await
        .unwrap();
    assert_eq!(saved.status(), StatusCode::OK);

    // Restart: policy row must survive (event-sourced projection).
    drop(app);
    let config = test_config(tmp.path());
    let state = Arc::new(writer_drain::app_state(&config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state);
    let after: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/access", &owner, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(after["policy"]["enabled"], true, "policy must survive restart");
}

#[tokio::test]
async fn payment_access_policy_enforced_in_create_intent() {
    let (_tmp, app) = fresh_server().await;
    let _ = &_tmp; // keep the temp data dir alive for the engine
    let owner = register(&app, "alice").await;
    let member = register(&app, "bob").await;

    // Default policy (enabled): a member can create, and /access says so.
    let create_ok = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &member, Some(promptpay_create())))
        .await
        .unwrap();
    assert_eq!(create_ok.status(), StatusCode::OK, "default policy must allow members");
    let access: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/access", &member, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(access["actor"]["canCreate"], true, "actor must be server-computed");
    assert_eq!(access["actor"]["roles"].as_array().unwrap().contains(&serde_json::json!("member")), true);
    // Registration order does NOT guarantee small sequential ids (first-boot
    // seeding consumes some) — read the member's real id from the actor.
    let member_id = access["actor"]["userId"].as_i64().unwrap();

    // Kill-switch: owner disables payments → member create is 403.
    let disable = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/access",
            &owner,
            Some(serde_json::json!({ "policy": { "enabled": false } })),
        ))
        .await
        .unwrap();
    assert_eq!(disable.status(), StatusCode::OK);
    let create_disabled = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &member, Some(promptpay_create())))
        .await
        .unwrap();
    assert_eq!(create_disabled.status(), StatusCode::FORBIDDEN, "disabled policy must 403");
    let disabled_json: Value = body_json(create_disabled).await;
    assert_eq!(disabled_json["error"], "Payments are disabled on this server.");

    // Role restriction: enabled but members not allowed.
    let restrict = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/access",
            &owner,
            Some(serde_json::json!({ "policy": { "enabled": true, "allowedRoleNames": ["admin"] } })),
        ))
        .await
        .unwrap();
    assert_eq!(restrict.status(), StatusCode::OK);
    let create_role = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &member, Some(promptpay_create())))
        .await
        .unwrap();
    assert_eq!(create_role.status(), StatusCode::FORBIDDEN, "role gate must 403");

    // Restore the default role list → creation works again.
    let restore = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/access",
            &owner,
            Some(serde_json::json!({ "policy": { "enabled": true, "allowedRoleNames": ["owner", "admin", "mod", "member"] } })),
        ))
        .await
        .unwrap();
    assert_eq!(restore.status(), StatusCode::OK);

    // User blocks: block the member → 403 with the blocked reason.
    let block = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/user-blocks",
            &owner,
            Some(serde_json::json!({ "userId": member_id, "reason": "abuse" })),
        ))
        .await
        .unwrap();
    assert_eq!(block.status(), StatusCode::OK);
    let create_blocked = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &member, Some(promptpay_create())))
        .await
        .unwrap();
    assert_eq!(create_blocked.status(), StatusCode::FORBIDDEN, "blocked user must 403");
    let blocked_json: Value = body_json(create_blocked).await;
    assert_eq!(blocked_json["error"], "You are blocked from creating payments on this server.");
    let blocked_access: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/access", &member, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(blocked_access["actor"]["blocked"], true);
    assert_eq!(blocked_access["actor"]["canCreate"], false);

    // Clearing the block restores creation.
    let clear = app
        .clone()
        .oneshot(authed(
            "DELETE",
            &format!("/payments/user-blocks/{member_id}"),
            &owner,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(clear.status(), StatusCode::OK);
    let create_unblocked = app
        .clone()
        .oneshot(authed("POST", "/payments/intents", &member, Some(promptpay_create())))
        .await
        .unwrap();
    assert_eq!(create_unblocked.status(), StatusCode::OK, "cleared block must restore creation");
}

#[tokio::test]
async fn payment_user_blocks_admin_only() {
    let (_tmp, app) = fresh_server().await;
    let _ = &_tmp; // keep the temp data dir alive for the engine
    let owner = register(&app, "alice").await;
    let member = register(&app, "bob").await;
    let member_id = actor_user_id(&app, &member).await;

    // Non-admin cannot block.
    let forbidden = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/user-blocks",
            &member,
            Some(serde_json::json!({ "userId": member_id, "reason": "spam" })),
        ))
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let blocked = app
        .clone()
        .oneshot(authed(
            "POST",
            "/payments/user-blocks",
            &owner,
            Some(serde_json::json!({ "userId": member_id, "reason": "spam" })),
        ))
        .await
        .unwrap();
    assert_eq!(blocked.status(), StatusCode::OK);
    let blocked_json: Value = body_json(blocked).await;
    assert_eq!(blocked_json["block"]["userId"], member_id);

    let list: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/user-blocks", &owner, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(list["blocks"].as_array().unwrap().len(), 1);

    let cleared = app
        .clone()
        .oneshot(authed(
            "DELETE",
            &format!("/payments/user-blocks/{member_id}"),
            &owner,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(cleared.status(), StatusCode::OK);
    let after: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/user-blocks", &owner, None))
            .await
            .unwrap(),
    )
    .await;
    assert!(after["blocks"].as_array().unwrap().is_empty());
}

async fn fresh_server_with_state() -> (tempfile::TempDir, Arc<AppState>, axum::Router) {
    let tmp = tempfile::TempDir::new().unwrap();
    let config = test_config(tmp.path());
    let state = Arc::new(AppState::new(config).await.unwrap());
    let app = create_api_router(state.clone()).with_state(state.clone());
    (tmp, state, app)
}

async fn make_admin(state: &AppState, user_id: i64) {
    use wabidb::engine::wabi_store::WabiStore;
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &serde_json::json!({
                "userId": user_id, "workspaceId": "default-workspace", "role": "Admin",
            }),
        )
        .await
        .unwrap();
}

async fn blocked_user_ids(app: &axum::Router, owner: &str) -> Vec<i64> {
    let list: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/user-blocks", owner, None))
            .await
            .unwrap(),
    )
    .await;
    let mut ids: Vec<i64> = list["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| block["userId"].as_i64().unwrap())
        .collect();
    ids.sort();
    ids
}

async fn send(app: &axum::Router, method: &str, path: &str, token: &str, body: Option<Value>) -> StatusCode {
    app.clone()
        .oneshot(authed(method, path, token, body))
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn payment_blocks_on_the_owner_or_a_peer_admin_need_the_owner() {
    let (_tmp, state, app) = fresh_server_with_state().await;
    let owner = register(&app, "alice").await;
    let admin_a = register(&app, "admina").await;
    let admin_b = register(&app, "adminb").await;
    let member = register(&app, "bob").await;
    let owner_id = actor_user_id(&app, &owner).await;
    let a_id = actor_user_id(&app, &admin_a).await;
    let b_id = actor_user_id(&app, &admin_b).await;
    let member_id = actor_user_id(&app, &member).await;
    make_admin(&state, a_id).await;
    make_admin(&state, b_id).await;

    for (path, target) in [
        ("/payments/user-blocks", owner_id),
        ("/payments/user-blocks", b_id),
        ("/admin/payments/blocks", owner_id),
        ("/admin/payments/blocks", b_id),
    ] {
        assert_eq!(
            send(&app, "POST", path, &admin_a, Some(serde_json::json!({ "userId": target, "reason": "x" }))).await,
            StatusCode::FORBIDDEN,
            "a non-owner admin must not block {target} through {path}"
        );
    }
    assert!(blocked_user_ids(&app, &owner).await.is_empty(), "a refused block wrote nothing");
    assert_eq!(
        send(&app, "POST", "/payments/intents", &owner, Some(promptpay_create())).await,
        StatusCode::OK,
        "the owner is not blocked"
    );

    assert_eq!(
        send(&app, "POST", "/payments/user-blocks", &admin_a, Some(serde_json::json!({ "userId": member_id }))).await,
        StatusCode::OK,
        "an admin blocks a member"
    );
    assert_eq!(
        send(&app, "POST", "/admin/payments/blocks", &owner, Some(serde_json::json!({ "userId": b_id }))).await,
        StatusCode::OK,
        "the owner blocks an admin"
    );
    let mut expected = vec![member_id, b_id];
    expected.sort();
    assert_eq!(blocked_user_ids(&app, &owner).await, expected);
}

#[tokio::test]
async fn lifting_a_payment_block_needs_higher_rank_or_your_own_block() {
    let (_tmp, state, app) = fresh_server_with_state().await;
    let owner = register(&app, "alice").await;
    let admin_b = register(&app, "adminb").await;
    let admin_c = register(&app, "adminc").await;
    let b_id = actor_user_id(&app, &admin_b).await;
    let c_id = actor_user_id(&app, &admin_c).await;
    make_admin(&state, b_id).await;
    make_admin(&state, c_id).await;

    assert_eq!(
        send(&app, "POST", "/payments/user-blocks", &owner, Some(serde_json::json!({ "userId": b_id }))).await,
        StatusCode::OK
    );
    assert_eq!(
        send(&app, "DELETE", &format!("/payments/user-blocks/{b_id}"), &admin_b, None).await,
        StatusCode::FORBIDDEN,
        "an admin cannot lift a block the owner placed on it"
    );
    assert_eq!(
        send(&app, "DELETE", &format!("/admin/payments/blocks/{b_id}"), &admin_b, None).await,
        StatusCode::FORBIDDEN,
        "nor through the admin alias"
    );
    for path in [
        format!("/payments/user-blocks/{b_id}"),
        format!("/admin/payments/blocks/{b_id}"),
    ] {
        assert_eq!(
            send(&app, "DELETE", &path, &admin_c, None).await,
            StatusCode::FORBIDDEN,
            "a peer admin cannot lift the block through {path}"
        );
    }
    assert_eq!(blocked_user_ids(&app, &owner).await, vec![b_id], "the block remains");

    assert_eq!(
        send(&app, "DELETE", &format!("/payments/user-blocks/{b_id}"), &owner, None).await,
        StatusCode::OK,
        "the owner lifts it"
    );
    assert!(blocked_user_ids(&app, &owner).await.is_empty());

    assert_eq!(
        send(&app, "POST", "/payments/user-blocks", &admin_b, Some(serde_json::json!({ "userId": b_id }))).await,
        StatusCode::OK,
        "an admin blocks itself"
    );
    assert_eq!(
        send(&app, "DELETE", &format!("/admin/payments/blocks/{b_id}"), &admin_b, None).await,
        StatusCode::OK,
        "and lifts its own block"
    );
    assert!(blocked_user_ids(&app, &owner).await.is_empty());
}

#[tokio::test]
async fn an_admin_cannot_overwrite_a_block_the_owner_placed_on_it() {
    let (_tmp, state, app) = fresh_server_with_state().await;
    let owner = register(&app, "alice").await;
    let admin_b = register(&app, "adminb").await;
    let b_id = actor_user_id(&app, &admin_b).await;
    make_admin(&state, b_id).await;

    assert_eq!(
        send(&app, "POST", "/payments/user-blocks", &owner, Some(serde_json::json!({ "userId": b_id }))).await,
        StatusCode::OK
    );
    for (path, body) in [
        ("/payments/user-blocks", serde_json::json!({ "userId": b_id })),
        ("/admin/payments/blocks", serde_json::json!({ "userId": b_id })),
        ("/payments/user-blocks", serde_json::json!({ "userId": b_id, "expiresAt": 1 })),
        ("/admin/payments/blocks", serde_json::json!({ "userId": b_id, "expiresAt": 1 })),
    ] {
        assert_eq!(
            send(&app, "POST", path, &admin_b, Some(body)).await,
            StatusCode::FORBIDDEN,
            "a blocked admin cannot re-block itself through {path}"
        );
    }
    assert_eq!(
        send(&app, "DELETE", &format!("/admin/payments/blocks/{b_id}"), &admin_b, None).await,
        StatusCode::FORBIDDEN,
        "and still cannot lift the owner's block afterwards"
    );
    assert_eq!(blocked_user_ids(&app, &owner).await, vec![b_id], "the owner's block remains");
    let access: Value = body_json(
        app.clone()
            .oneshot(authed("GET", "/payments/access", &admin_b, None))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(access["actor"]["blocked"], true, "the admin is still blocked");
    assert_eq!(access["actor"]["reasonCode"], "blocked");
}

#[tokio::test]
async fn admins_close_or_confirm_requests_only_of_lower_rank() {
    use wabidb::engine::wabi_store::WabiStore;
    let (_tmp, state, app) = fresh_server_with_state().await;
    let owner = register(&app, "alice").await;
    let admin = register(&app, "adminb").await;
    let peer = register(&app, "adminc").await;
    let member = register(&app, "bob").await;
    let admin_id = actor_user_id(&app, &admin).await;
    let peer_id = actor_user_id(&app, &peer).await;
    make_admin(&state, admin_id).await;
    make_admin(&state, peer_id).await;

    async fn create(app: &axum::Router, token: &str) -> String {
        let response = app
            .clone()
            .oneshot(authed("POST", "/payments/intents", token, Some(promptpay_create())))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        body_json(response).await["intent"]["id"].as_str().unwrap().to_string()
    }

    for creator in [&owner, &peer] {
        let id = create(&app, creator).await;
        for action in ["reject", "confirm"] {
            assert_eq!(
                send(
                    &app,
                    "POST",
                    &format!("/payments/intents/{id}/{action}"),
                    &admin,
                    Some(serde_json::json!({})),
                )
                .await,
                StatusCode::FORBIDDEN,
                "a non-owner admin must not {action} an equal or higher rank's request"
            );
        }
        let intent = state.wdb.get_payment_intent(&id).await.unwrap().unwrap();
        assert_eq!(intent.status, "pending", "a refused close wrote nothing");
    }

    let member_request = create(&app, &member).await;
    assert_eq!(
        send(
            &app,
            "POST",
            &format!("/payments/intents/{member_request}/reject"),
            &admin,
            Some(serde_json::json!({})),
        )
        .await,
        StatusCode::OK,
        "an admin closes a member's request"
    );
    let peer_request = create(&app, &peer).await;
    assert_eq!(
        send(
            &app,
            "POST",
            &format!("/payments/intents/{peer_request}/confirm"),
            &owner,
            Some(serde_json::json!({})),
        )
        .await,
        StatusCode::OK,
        "the owner confirms an admin's request"
    );
    let own_request = create(&app, &admin).await;
    assert_eq!(
        send(
            &app,
            "POST",
            &format!("/payments/intents/{own_request}/reject"),
            &admin,
            Some(serde_json::json!({})),
        )
        .await,
        StatusCode::OK,
        "an admin closes its own request"
    );
}
