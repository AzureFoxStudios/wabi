//! `reference_desk_visibility`: may people who are not signed in read the
//! Reference Desk? Yes while nothing is saved. No when the owner or an admin
//! switched it off, and no when the setting or its file cannot be read.
//! Everybody signed in, guests included, always gets it. All text is made up.
use axum::{
    body::{to_bytes, Body},
    http::{header, HeaderMap, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const DESK: &str = "/public/frontend-app-metadata";
const SETTING: &str = "/admin/policies/reference_desk_visibility";

struct Server {
    dir: tempfile::TempDir,
    app: Router,
    owner: String,
    admin: String,
    member: String,
    guest: String,
    bot: String,
}

impl Server {
    /// A server whose desk is filled in.
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let state = Arc::new(AppState::new(ServerConfig {
            host: "127.0.0.1".into(),
            port: 0,
            data_dir: path.to_string_lossy().into_owned(),
            uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "reference-desk-contract-only".into(),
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
        }).await.unwrap());
        let mut ids = Vec::new();
        for (name, hash) in [("owner", "h"), ("admin", "h"), ("member", "h"), ("guest", ""), ("bot", "h")] {
            ids.push(state.wdb.create_user(name, None, hash).await.unwrap());
        }
        state.wdb.claim_owner(ids[0]).await.unwrap();
        *state.owner_user_id.write().await = Some(ids[0] as i64);
        let role = json!({"userId": ids[1], "workspaceId": "default-workspace", "role": "Admin", "assignedBy": ids[0]});
        state.wdb.ingest_event("rbac", "assign_role", &role).await.unwrap();
        let (key, _) = state.bot_registry.create(ids[4]).await.unwrap();
        let room = state.wdb.create_channel("lobby", ChannelKind::Text, ids[0], false).await.unwrap();
        let server = Self {
            owner: bearer(&state, ids[0], false),
            admin: bearer(&state, ids[1], false),
            member: bearer(&state, ids[2], false),
            guest: bearer(&state, ids[3], true),
            bot: format!("Bot {key}"),
            app: create_api_router(state.clone()).with_state(state.clone()),
            dir,
        };
        let (status, _, body) = server.call("POST", "/admin/policies/frontend_app_metadata", Some(&server.owner), json!({
            "revision": 0, "displayName": "Desk Town", "tagline": "A made-up town", "launchPageFallbackEnabled": true,
            "deskWelcomeText": "Welcome in", "deskHelpText": "Ask at the desk", "deskHelpUrl": "https://example.org/help",
            "deskHelpLabel": "Help", "deskStartingRoomId": room, "deskFocusedWelcome": true,
            "deskStillUrl": "/uploads/still.png", "deskBackgroundUrl": "/uploads/moving.webp",
            "deskPosterBlocks": [{"id": "b1", "kind": "text", "text": "Poster text", "x": 0, "y": 0, "width": 50}],
        })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        server
    }

    async fn call(&self, method: &str, path: &str, authorization: Option<&str>, body: Value) -> (StatusCode, HeaderMap, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
        if let Some(authorization) = authorization {
            request = request.header("authorization", authorization);
        }
        let body = if body.is_null() { Body::empty() } else { Body::from(body.to_string()) };
        let response = self.app.clone().oneshot(request.body(body).unwrap()).await.unwrap();
        let (status, headers) = (response.status(), response.headers().clone());
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        (status, headers, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    /// Whether this caller gets the desk: all of it, or no trace of it. The
    /// name of the community is always there.
    async fn desk(&self, who: Option<&str>) -> bool {
        let (status, headers, body) = self.call("GET", DESK, who, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(headers[header::CACHE_CONTROL].to_str().unwrap().contains("no-store"));
        assert_eq!(headers[header::VARY], "authorization");
        let desk = body.as_object().unwrap().keys().filter(|key| key.to_lowercase().starts_with("desk")).count();
        assert!(desk == 0 || desk == 9, "part of the desk: {body}");
        if desk > 0 {
            assert_eq!((&body["deskWelcomeText"], &body["deskPosterBlocks"][0]["text"]), (&json!("Welcome in"), &json!("Poster text")));
        }
        if self.file_reads() {
            assert_eq!(body["displayName"], "Desk Town");
        }
        desk > 0
    }

    fn file(&self) -> PathBuf {
        self.dir.path().join("admin_policies.json")
    }

    fn saved(&self) -> Option<Value> {
        serde_json::from_slice(&std::fs::read(self.file()).ok()?).ok()
    }

    fn file_reads(&self) -> bool {
        self.saved().is_some_and(|saved| saved.is_object())
    }

    async fn save(&self, who: &str, body: Value) -> StatusCode {
        self.call("POST", SETTING, Some(who), body).await.0
    }
}

fn bearer(state: &AppState, uid: u64, is_guest: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: uid.to_string(),
        username: format!("user-{uid}"),
        is_guest,
        exp: now + 3600,
        iat: now - 5,
        jti: uuid::Uuid::new_v4().to_string(),
        stepup: false,
        token_type: "access".into(),
    };
    let key = jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes());
    format!("Bearer {}", jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap())
}

#[tokio::test]
async fn visitors_read_the_desk_until_it_is_switched_off_and_people_signed_in_always_do() {
    let s = Server::start().await;
    assert!(s.desk(None).await, "nothing saved: shown, as before");
    let (_, _, setting) = s.call("GET", SETTING, Some(&s.admin), Value::Null).await;
    assert_eq!(setting["config"], json!({"beforeSignIn": true}));

    assert_eq!(s.save(&s.admin, json!({"beforeSignIn": false})).await, StatusCode::OK);
    assert!(!s.desk(None).await);
    // A sign-in that does not hold is a visitor's.
    for wrong in ["Bearer nonsense", "Bearer ", "Bot nonsense", "Basic b3duZXI6eA=="] {
        assert!(!s.desk(Some(wrong)).await, "{wrong}");
    }
    for who in [&s.owner, &s.admin, &s.member, &s.guest, &s.bot] {
        assert!(s.desk(Some(who)).await);
    }
    // The other two things a visitor can ask for carry none of it either.
    for path in ["/public/launch-page", "/public/auth-policy"] {
        let text = s.call("GET", path, None, Value::Null).await.2.to_string();
        assert!(!text.contains("Welcome in") && !text.contains("Ask at the desk") && !text.contains("Poster text"), "{path}");
    }
    let brand = wabi_server::api::public::build_boot_brand_json(&s.saved().unwrap()["frontend_app_metadata"]).unwrap();
    assert!(!brand.contains("desk") && !brand.contains("Welcome in"), "{brand}");

    assert_eq!(s.save(&s.owner, json!({"beforeSignIn": true})).await, StatusCode::OK);
    assert!(s.desk(None).await);
    let saved = s.saved().unwrap();
    assert!(saved["reference_desk_visibility"]["changedBy"].is_i64() || saved["reference_desk_visibility"]["changedBy"].is_u64());
    assert_eq!(saved["frontend_app_metadata"]["displayName"], "Desk Town", "the desk itself is untouched");
}

#[tokio::test]
async fn only_the_owner_and_admins_switch_it_and_only_with_a_plain_yes_or_no() {
    let s = Server::start().await;
    let before = std::fs::read(s.file()).unwrap();
    for who in [&s.member, &s.guest] {
        assert_eq!(s.save(who, json!({"beforeSignIn": false})).await, StatusCode::FORBIDDEN);
    }
    assert_eq!(s.save(&s.bot, json!({"beforeSignIn": false})).await, StatusCode::UNAUTHORIZED);
    for body in [json!({}), json!({"beforeSignIn": "no"}), json!({"beforeSignIn": null}), json!({"beforeSignIn": false, "x": 1})] {
        assert_eq!(s.save(&s.owner, body.clone()).await, StatusCode::BAD_REQUEST, "{body}");
    }
    assert_eq!(std::fs::read(s.file()).unwrap(), before);
}

#[tokio::test]
async fn a_setting_that_cannot_be_read_hides_the_desk_from_visitors() {
    let s = Server::start().await;
    let full = s.saved().unwrap();
    for (value, shown) in [
        (json!({"beforeSignIn": true}), true),
        (json!({"beforeSignIn": false}), false),
        (json!({"beforeSignIn": "true"}), false),
        (json!({"beforeSignIn": 1}), false),
        (json!({}), false),
        (json!("on"), false),
        (json!(true), false),
        (json!(null), false),
    ] {
        let mut file = full.clone();
        file["reference_desk_visibility"] = value.clone();
        std::fs::write(s.file(), file.to_string()).unwrap();
        assert_eq!(s.desk(None).await, shown, "{value}");
        assert!(s.desk(Some(&s.guest)).await, "{value}");
    }
    for text in ["not json", "", "[]"] {
        std::fs::write(s.file(), text).unwrap();
        assert!(!s.desk(None).await, "{text:?}");
    }
}
