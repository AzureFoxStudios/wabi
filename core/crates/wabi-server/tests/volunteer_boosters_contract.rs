use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};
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
            jwt_secret: "helper-admin-auth-contract-only".into(),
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

async fn seed(state: &AppState) -> (u64, u64) {
    let owner = state
        .wdb
        .create_user("owner", None, "registered-test-hash")
        .await
        .unwrap();
    let member = state
        .wdb
        .create_user("member", None, "registered-test-hash")
        .await
        .unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    (owner, member)
}

fn claims(uid: u64) -> JwtClaims {
    let now = chrono::Utc::now().timestamp();
    JwtClaims {
        sub: uid.to_string(),
        username: format!("user-{uid}"),
        is_guest: false,
        exp: now + 3600,
        iat: now,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    }
}

fn sign(state: &AppState, payload: &Value) -> String {
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        payload,
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<Value>,
    headers: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(token) = bearer {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let response = app
        .clone()
        .oneshot(
            req.body(Body::from(
                body.map(|value| value.to_string()).unwrap_or_default(),
            ))
            .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({"body": String::from_utf8_lossy(&bytes)}));
    (status, value)
}

#[tokio::test]
async fn voluntary_sessions_authorization_identity_stop_and_fallback_contract() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, source) = seed(&state).await;
    let recipient = state
        .wdb
        .create_user("recipient", None, "registered")
        .await
        .unwrap();
    let stranger = state
        .wdb
        .create_user("stranger", None, "registered")
        .await
        .unwrap();
    let auth = |id| sign(&state, &serde_json::to_value(claims(id)).unwrap());
    let owner_token = auth(owner);
    let source_token = auth(source);
    let recipient_token = auth(recipient);
    let stranger_token = auth(stranger);
    let app = create_api_router(state.clone()).with_state(state.clone());
    macro_rules! call {
        ($method:expr,$path:expr,$token:expr,$body:expr) => {
            request(&app, $method, $path, $token, $body, &[])
        };
    }
    assert_eq!(
        call!("GET", "/admin/network-health", Some(&source_token), None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    let health = call!("GET", "/admin/network-health", Some(&owner_token), None).await;
    assert_eq!(health.0, StatusCode::OK);
    assert!(health.1["processCpuPercent"].is_null());
    assert_eq!(
        call!("GET", "/boosters/status", None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        call!("GET", "/boosters/status", Some(&source_token), None)
            .await
            .1["enabled"],
        false
    );
    let start = json!({"consent":true,"name":"Voluntary laptop","uploadKiBPerSecond":512,"cacheMiB":8,"sessionMiB":8});
    assert_eq!(
        call!(
            "POST",
            "/boosters/sessions",
            Some(&source_token),
            Some(start.clone())
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "PUT",
            "/boosters/policy",
            Some(&source_token),
            Some(json!({"enabled":true}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "PUT",
            "/boosters/policy",
            Some(&owner_token),
            Some(json!({"enabled":true}))
        )
        .await
        .0,
        StatusCode::OK
    );
    let mut no_consent = start.clone();
    no_consent["consent"] = json!(false);
    assert_eq!(
        call!(
            "POST",
            "/boosters/sessions",
            Some(&source_token),
            Some(no_consent)
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let mut excessive_rate = start.clone();
    excessive_rate["uploadKiBPerSecond"] = json!(8193);
    assert_eq!(
        call!(
            "POST",
            "/boosters/sessions",
            Some(&source_token),
            Some(excessive_rate)
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    let mut guest_claims = claims(source);
    guest_claims.is_guest = true;
    let guest_token = sign(&state, &serde_json::to_value(guest_claims).unwrap());
    assert_eq!(
        call!(
            "POST",
            "/boosters/sessions",
            Some(&guest_token),
            Some(start.clone())
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let created = call!(
        "POST",
        "/boosters/sessions",
        Some(&source_token),
        Some(start)
    )
    .await;
    assert_eq!(created.0, StatusCode::OK);
    let id = created.1["id"].as_str().unwrap();
    let channel = state
        .wdb
        .create_channel("files", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [source, recipient] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    tokio::fs::create_dir_all(&state.config.uploads_dir)
        .await
        .unwrap();
    tokio::fs::write(
        std::path::Path::new(&state.config.uploads_dir).join("fixture.bin"),
        b"original bytes",
    )
    .await
    .unwrap();
    state
        .upload_registry
        .record(
            "fixture.bin",
            "fixture.bin",
            Some(channel.clone()),
            Some(source as i64),
            wabi_server::upload_registry::UploadKind::Attachment,
            14,
        )
        .await.unwrap();
    let query = json!({"path":"/uploads/fixture.bin"});
    assert_eq!(
        call!(
            "POST",
            "/boosters/file",
            Some(&stranger_token),
            Some(query.clone())
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let descriptor = call!(
        "POST",
        "/boosters/file",
        Some(&source_token),
        Some(query.clone())
    )
    .await;
    assert_eq!(descriptor.0, StatusCode::OK);
    let file = descriptor.1["file"].clone();
    let heartbeat = format!("/boosters/sessions/{id}/heartbeat");
    assert_eq!(
        call!(
            "POST",
            &heartbeat,
            Some(&stranger_token),
            Some(json!({"files":[file.clone()],"sentBytes":0}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "POST",
            &heartbeat,
            Some(&source_token),
            Some(json!({"files":[file.clone()],"sentBytes":0}))
        )
        .await
        .0,
        StatusCode::OK
    );
    for invalid_inventory in [
        json!({"files":vec![file.clone(); 17],"sentBytes":0}),
        json!({"files":[file.clone(),file.clone()],"sentBytes":0}),
        json!({"files":[file.clone()],"sentBytes":8*1048576+1}),
    ] {
        assert_eq!(
            call!(
                "POST",
                &heartbeat,
                Some(&source_token),
                Some(invalid_inventory)
            )
            .await
            .0,
            StatusCode::BAD_REQUEST
        );
    }
    let available = call!(
        "POST",
        "/boosters/file",
        Some(&recipient_token),
        Some(query.clone())
    )
    .await;
    assert_eq!(available.1["candidates"][0], id);
    let offer = json!({"source":id,"path":"/uploads/fixture.bin","offer":"fixture-sdp"});
    let ticket = call!(
        "POST",
        "/boosters/tickets",
        Some(&recipient_token),
        Some(offer)
    )
    .await;
    assert_eq!(ticket.0, StatusCode::OK);
    let ticket_id = ticket.1["id"].as_str().unwrap();
    let ticket_path = format!("/boosters/tickets/{ticket_id}");
    assert_eq!(
        call!("GET", &ticket_path, Some(&stranger_token), None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "POST",
            &format!("{ticket_path}/answer"),
            Some(&recipient_token),
            Some(json!({"answer":"x"}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "POST",
            &format!("{ticket_path}/answer"),
            Some(&source_token),
            Some(json!({"answer":"fixture-answer"}))
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call!(
            "POST",
            &format!("{ticket_path}/receipt"),
            Some(&recipient_token),
            Some(json!({"hash":"wrong"}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    for _ in 0..2 {
        assert_eq!(
            call!(
                "POST",
                &format!("{ticket_path}/receipt"),
                Some(&recipient_token),
                Some(json!({"hash":file["hash"]}))
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    assert_eq!(
        call!("GET", "/boosters/admin", Some(&owner_token), None)
            .await
            .1["completedTransfers"],
        1
    );
    let stop = format!("/boosters/sessions/{id}");
    assert_eq!(
        call!("DELETE", &stop, Some(&stranger_token), None).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!("DELETE", &stop, Some(&source_token), None).await.0,
        StatusCode::OK
    );
    assert_eq!(
        call!("GET", &ticket_path, Some(&recipient_token), None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "POST",
            "/boosters/file",
            Some(&recipient_token),
            Some(query.clone())
        )
        .await
        .1["candidates"],
        json!([])
    );
    state
        .upload_registry
        .revoke_canonical("fixture.bin", state.wdb.engine(), 0)
        .await
        .unwrap();
    assert_eq!(
        call!(
            "POST",
            "/boosters/file",
            Some(&recipient_token),
            Some(query)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let dm = state
        .wdb
        .create_channel("private", ChannelKind::Dm, source, false)
        .await
        .unwrap();
    state
        .wdb
        .add_channel_member(&dm, source, MemberRole::Member)
        .await
        .unwrap();
    tokio::fs::write(
        std::path::Path::new(&state.config.uploads_dir).join("private.bin"),
        b"private",
    )
    .await
    .unwrap();
    state
        .upload_registry
        .record(
            "private.bin",
            "private.bin",
            Some(dm),
            Some(source as i64),
            wabi_server::upload_registry::UploadKind::Attachment,
            7,
        )
        .await.unwrap();
    assert_eq!(
        call!(
            "POST",
            "/boosters/file",
            Some(&source_token),
            Some(json!({"path":"/uploads/private.bin"}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!(
            "PUT",
            "/boosters/policy",
            Some(&owner_token),
            Some(json!({"enabled":false}))
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call!("GET", "/boosters/admin", Some(&owner_token), None)
            .await
            .1["sessions"],
        json!([])
    );
}

#[tokio::test]
async fn booster_offers_admin_tickets_and_receipts_refuse_the_wrong_principal() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, source) = seed(&state).await;
    let recipient = state
        .wdb
        .create_user("recipient", None, "registered")
        .await
        .unwrap();
    let stranger = state
        .wdb
        .create_user("stranger", None, "registered")
        .await
        .unwrap();
    let auth = |id| sign(&state, &serde_json::to_value(claims(id)).unwrap());
    let owner_token = auth(owner);
    let source_token = auth(source);
    let recipient_token = auth(recipient);
    let stranger_token = auth(stranger);
    let app = create_api_router(state.clone()).with_state(state.clone());
    macro_rules! call {
        ($method:expr,$path:expr,$token:expr,$body:expr) => {
            request(&app, $method, $path, $token, $body, &[])
        };
    }
    assert_eq!(
        call!(
            "PUT",
            "/boosters/policy",
            Some(&owner_token),
            Some(json!({"enabled":true}))
        )
        .await
        .0,
        StatusCode::OK
    );
    let start = json!({"consent":true,"name":"Voluntary laptop","uploadKiBPerSecond":512,"cacheMiB":8,"sessionMiB":8});
    let created = call!(
        "POST",
        "/boosters/sessions",
        Some(&source_token),
        Some(start)
    )
    .await;
    assert_eq!(created.0, StatusCode::OK);
    let id = created.1["id"].as_str().unwrap();
    let channel = state
        .wdb
        .create_channel("files", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for uid in [source, recipient] {
        state
            .wdb
            .add_channel_member(&channel, uid, MemberRole::Member)
            .await
            .unwrap();
    }
    tokio::fs::create_dir_all(&state.config.uploads_dir)
        .await
        .unwrap();
    tokio::fs::write(
        std::path::Path::new(&state.config.uploads_dir).join("fixture.bin"),
        b"original bytes",
    )
    .await
    .unwrap();
    state
        .upload_registry
        .record(
            "fixture.bin",
            "fixture.bin",
            Some(channel.clone()),
            Some(source as i64),
            wabi_server::upload_registry::UploadKind::Attachment,
            14,
        )
        .await.unwrap();
    let query = json!({"path":"/uploads/fixture.bin"});
    let descriptor = call!("POST", "/boosters/file", Some(&source_token), Some(query)).await;
    assert_eq!(descriptor.0, StatusCode::OK);
    let file = descriptor.1["file"].clone();
    assert_eq!(
        call!(
            "POST",
            &format!("/boosters/sessions/{id}/heartbeat"),
            Some(&source_token),
            Some(json!({"files":[file.clone()],"sentBytes":0}))
        )
        .await
        .0,
        StatusCode::OK
    );
    let ticket = call!(
        "POST",
        "/boosters/tickets",
        Some(&recipient_token),
        Some(json!({"source":id,"path":"/uploads/fixture.bin","offer":"fixture-sdp"}))
    )
    .await;
    assert_eq!(ticket.0, StatusCode::OK);
    let ticket_id = ticket.1["id"].as_str().unwrap();
    let offers_path = format!("/boosters/sessions/{id}/offers");

    // Only the session's owner reads the offers made to it.
    let peek = call!("GET", &offers_path, Some(&stranger_token), None).await;
    assert_eq!(peek.0, StatusCode::FORBIDDEN);
    assert!(!peek.1.to_string().contains("fixture-sdp"));
    let mine = call!("GET", &offers_path, Some(&source_token), None).await;
    assert_eq!(mine.0, StatusCode::OK);
    assert_eq!(mine.1["offers"][0]["offer"], "fixture-sdp");

    // Only an admin reads the booster admin view.
    assert_eq!(
        call!("GET", "/boosters/admin", Some(&source_token), None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call!("GET", "/boosters/admin", Some(&owner_token), None)
            .await
            .0,
        StatusCode::OK
    );

    // A caller who cannot read the file cannot open a ticket for it.
    assert_eq!(
        call!(
            "POST",
            "/boosters/tickets",
            Some(&stranger_token),
            Some(json!({"source":id,"path":"/uploads/fixture.bin","offer":"stranger-sdp"}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );

    // A guest session, even on the recipient's account, cannot open one either.
    let mut guest_claims = claims(recipient);
    guest_claims.is_guest = true;
    let guest_token = sign(&state, &serde_json::to_value(guest_claims).unwrap());
    assert_eq!(
        call!(
            "POST",
            "/boosters/tickets",
            Some(&guest_token),
            Some(json!({"source":id,"path":"/uploads/fixture.bin","offer":"guest-sdp"}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let offers = call!("GET", &offers_path, Some(&source_token), None).await;
    assert_eq!(offers.0, StatusCode::OK);
    assert_eq!(offers.1["offers"].as_array().unwrap().len(), 1);
    assert!(!offers.1.to_string().contains("stranger-sdp"));
    assert!(!offers.1.to_string().contains("guest-sdp"));

    // The source cannot confirm its own transfer; only the recipient can.
    let ticket_path = format!("/boosters/tickets/{ticket_id}");
    assert_eq!(
        call!(
            "POST",
            &format!("{ticket_path}/answer"),
            Some(&source_token),
            Some(json!({"answer":"fixture-answer"}))
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        call!(
            "POST",
            &format!("{ticket_path}/receipt"),
            Some(&source_token),
            Some(json!({"hash":file["hash"]}))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let counters = call!("GET", "/boosters/admin", Some(&owner_token), None).await;
    assert_eq!(counters.1["completedTransfers"], 0);
    assert_eq!(counters.1["recipientConfirmedBytes"], 0);
    assert_eq!(
        call!(
            "POST",
            &format!("{ticket_path}/receipt"),
            Some(&recipient_token),
            Some(json!({"hash":file["hash"]}))
        )
        .await
        .0,
        StatusCode::OK
    );
    let counters = call!("GET", "/boosters/admin", Some(&owner_token), None).await;
    assert_eq!(counters.1["completedTransfers"], 1);
    assert_eq!(counters.1["recipientConfirmedBytes"], 14);
}

async fn make_admin(state: &AppState, uid: u64, by: u64) {
    state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": uid, "workspaceId": "default-workspace",
                "role": "Admin", "assignedBy": by,
            }),
        )
        .await
        .unwrap();
}

async fn admin_session_ids(app: &Router, token: &str) -> Vec<String> {
    let (status, body) = request(app, "GET", "/boosters/admin", Some(token), None, &[]).await;
    assert_eq!(status, StatusCode::OK);
    body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap().to_string())
        .collect()
}

#[tokio::test]
async fn admins_stop_only_booster_sessions_of_lower_rank() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member) = seed(&state).await;
    let admin_a = state.wdb.create_user("admin-a", None, "registered").await.unwrap();
    let admin_b = state.wdb.create_user("admin-b", None, "registered").await.unwrap();
    make_admin(&state, admin_a, owner).await;
    make_admin(&state, admin_b, owner).await;
    let auth = |id| sign(&state, &serde_json::to_value(claims(id)).unwrap());
    let (owner_t, a_t, b_t, member_t) = (auth(owner), auth(admin_a), auth(admin_b), auth(member));
    let app = create_api_router(state.clone()).with_state(state.clone());
    let enable = request(&app, "PUT", "/boosters/policy", Some(&owner_t), Some(json!({"enabled":true})), &[]).await;
    assert_eq!(enable.0, StatusCode::OK);
    let start = json!({"consent":true,"name":"Laptop","uploadKiBPerSecond":512,"cacheMiB":8,"sessionMiB":8});
    let mut ids = Vec::new();
    for token in [&owner_t, &b_t, &member_t, &b_t] {
        let (status, body) = request(&app, "POST", "/boosters/sessions", Some(token), Some(start.clone()), &[]).await;
        assert_eq!(status, StatusCode::OK);
        ids.push(body["id"].as_str().unwrap().to_string());
    }
    let (owner_s, b_s, member_s, b_s2) = (&ids[0], &ids[1], &ids[2], &ids[3]);
    let del = |token: String, id: String| {
        let app = app.clone();
        async move {
            request(&app, "DELETE", &format!("/boosters/sessions/{id}"), Some(&token), None, &[])
                .await
                .0
        }
    };
    // A non-owner admin cannot stop the owner's or a peer admin's session.
    assert_eq!(del(a_t.clone(), owner_s.clone()).await, StatusCode::FORBIDDEN);
    assert_eq!(del(a_t.clone(), b_s.clone()).await, StatusCode::FORBIDDEN);
    let left = admin_session_ids(&app, &owner_t).await;
    assert!(left.contains(owner_s), "refused stop must leave the owner's session");
    assert!(left.contains(b_s), "refused stop must leave the peer admin's session");
    assert_eq!(left.len(), 4);
    // A higher rank stops a lower one, an account stops its own, the owner stops anyone.
    assert_eq!(del(a_t.clone(), member_s.clone()).await, StatusCode::OK);
    assert_eq!(del(b_t.clone(), b_s.clone()).await, StatusCode::OK);
    assert_eq!(del(owner_t.clone(), b_s2.clone()).await, StatusCode::OK);
    assert_eq!(admin_session_ids(&app, &owner_t).await, vec![owner_s.clone()]);
}

#[tokio::test]
async fn turning_boosting_off_over_higher_ranks_is_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member) = seed(&state).await;
    let admin_a = state.wdb.create_user("admin-a", None, "registered").await.unwrap();
    let admin_b = state.wdb.create_user("admin-b", None, "registered").await.unwrap();
    make_admin(&state, admin_a, owner).await;
    make_admin(&state, admin_b, owner).await;
    let auth = |id| sign(&state, &serde_json::to_value(claims(id)).unwrap());
    let (owner_t, a_t, b_t, member_t) = (auth(owner), auth(admin_a), auth(admin_b), auth(member));
    let app = create_api_router(state.clone()).with_state(state.clone());
    let policy = |token: String, enabled: bool| {
        let app = app.clone();
        async move {
            request(&app, "PUT", "/boosters/policy", Some(&token), Some(json!({"enabled":enabled})), &[])
                .await
                .0
        }
    };
    let start = json!({"consent":true,"name":"Laptop","uploadKiBPerSecond":512,"cacheMiB":8,"sessionMiB":8});
    let boost = |token: String| {
        let (app, start) = (app.clone(), start.clone());
        async move {
            let (status, body) = request(&app, "POST", "/boosters/sessions", Some(&token), Some(start), &[]).await;
            assert_eq!(status, StatusCode::OK);
            body["id"].as_str().unwrap().to_string()
        }
    };
    assert_eq!(policy(a_t.clone(), true).await, StatusCode::OK);
    let owner_s = boost(owner_t.clone()).await;
    // A non-owner admin cannot switch boosting off over the owner's session.
    assert_eq!(policy(a_t.clone(), false).await, StatusCode::FORBIDDEN);
    assert_eq!(admin_session_ids(&app, &owner_t).await, vec![owner_s.clone()]);
    let status = request(&app, "GET", "/boosters/status", Some(&member_t), None, &[]).await;
    assert_eq!(status.1["enabled"], true, "refused request must not change the policy");
    let saved: Value = serde_json::from_slice(&tokio::fs::read(dir.path().join("volunteer_boosters.json")).await.unwrap()).unwrap();
    assert_eq!(saved["enabled"], true, "refused request must not write the policy file");
    // With only a lower rank boosting, an admin may turn it off.
    assert_eq!(
        request(&app, "DELETE", &format!("/boosters/sessions/{owner_s}"), Some(&owner_t), None, &[]).await.0,
        StatusCode::OK
    );
    boost(member_t.clone()).await;
    assert_eq!(policy(a_t.clone(), false).await, StatusCode::OK);
    assert!(admin_session_ids(&app, &owner_t).await.is_empty());
    // A non-owner admin cannot switch boosting off over a peer admin's session.
    assert_eq!(policy(a_t.clone(), true).await, StatusCode::OK);
    let b_s = boost(b_t.clone()).await;
    assert_eq!(policy(a_t.clone(), false).await, StatusCode::FORBIDDEN);
    assert_eq!(admin_session_ids(&app, &owner_t).await, vec![b_s.clone()]);
    let status = request(&app, "GET", "/boosters/status", Some(&member_t), None, &[]).await;
    assert_eq!(status.1["enabled"], true, "refused request must not change the policy");
    let saved: Value = serde_json::from_slice(&tokio::fs::read(dir.path().join("volunteer_boosters.json")).await.unwrap()).unwrap();
    assert_eq!(saved["enabled"], true, "refused request must not write the policy file");
    // The owner may turn it off while a peer admin boosts.
    assert_eq!(policy(owner_t.clone(), false).await, StatusCode::OK);
    assert!(admin_session_ids(&app, &owner_t).await.is_empty());
    // An admin's own session never blocks it from turning boosting off.
    assert_eq!(policy(a_t.clone(), true).await, StatusCode::OK);
    boost(a_t.clone()).await;
    assert_eq!(policy(a_t.clone(), false).await, StatusCode::OK);
    assert!(admin_session_ids(&app, &owner_t).await.is_empty());
}

#[tokio::test]
async fn booster_file_lookup_refuses_inaccessible_and_unknown_uploads_alike() {
    let dir = tempfile::tempdir().unwrap();
    let state = server(dir.path()).await;
    let (owner, member) = seed(&state).await;
    let auth = |id| sign(&state, &serde_json::to_value(claims(id)).unwrap());
    let owner_token = auth(owner);
    let member_token = auth(member);
    let app = create_api_router(state.clone()).with_state(state.clone());
    assert_eq!(
        request(
            &app,
            "PUT",
            "/boosters/policy",
            Some(&owner_token),
            Some(json!({"enabled":true})),
            &[]
        )
        .await
        .0,
        StatusCode::OK
    );
    let open = state
        .wdb
        .create_channel("open-files", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    let banned = state
        .wdb
        .create_channel("banned-files", ChannelKind::Text, owner, false)
        .await
        .unwrap();
    for channel in [&open, &banned] {
        state
            .wdb
            .add_channel_member(channel, member, MemberRole::Member)
            .await
            .unwrap();
    }
    state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&banned, member as i64, "contract", None)
        .await
        .unwrap();
    let uploads = std::path::Path::new(&state.config.uploads_dir);
    tokio::fs::create_dir_all(uploads).await.unwrap();
    for (name, channel) in [
        ("readable.bin", Some(open.clone())),
        ("orphan.bin", Some("ch_does_not_exist".to_string())),
        ("banned.bin", Some(banned.clone())),
    ] {
        tokio::fs::write(uploads.join(name), b"fixture").await.unwrap();
        state
            .upload_registry
            .record(
                name,
                name,
                channel,
                Some(owner as i64),
                wabi_server::upload_registry::UploadKind::Attachment,
                7,
            )
            .await
            .unwrap();
    }
    let lookup = |name: &str| {
        request(
            &app,
            "POST",
            "/boosters/file",
            Some(&member_token),
            Some(json!({ "path": format!("/uploads/{name}") })),
            &[],
        )
    };
    // The allowed case still works: a member of an open channel gets the file identity.
    let readable = lookup("readable.bin").await;
    assert_eq!(readable.0, StatusCode::OK, "{}", readable.1);
    assert_eq!(readable.1["file"]["size"], 7);
    let unknown = lookup("never-uploaded.bin").await;
    assert_eq!(unknown.0, StatusCode::FORBIDDEN);
    for name in ["orphan.bin", "banned.bin"] {
        let refused = lookup(name).await;
        assert_eq!(
            refused, unknown,
            "{name} must be refused exactly like an unknown upload"
        );
    }
    // Nothing was recorded for the refused lookups.
    let admin = request(&app, "GET", "/boosters/admin", Some(&owner_token), None, &[]).await;
    assert_eq!(admin.0, StatusCode::OK);
    assert_eq!(admin.1["completedTransfers"], 0);
    assert_eq!(admin.1["sessions"], json!([]));
}
