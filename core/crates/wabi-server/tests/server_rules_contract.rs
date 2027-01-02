//! GET /admin/server-rules, the list behind Admin › Rules overview: who may
//! read it, that every value is the one the server enforces, what it says
//! when a settings file cannot be read, and that nothing private is in it.
//! All accounts, files and addresses are fixtures.
//!
//! The committed example `fixtures/server_rules_fresh.json` is the owner's
//! answer on a fresh server; the app's tests read it too. After adding a row:
//! `UPDATE_SERVER_RULES_EXAMPLE=1 cargo test -p wabi-server --test server_rules_contract example`.
use axum::{
    body::{to_bytes, Body},
    extract::ConnectInfo,
    http::{Request, StatusCode},
    Router,
};
use serde_json::{json, Map, Value};
use std::{net::SocketAddr, path::Path, sync::atomic::{AtomicU16, Ordering}, sync::Arc};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

const RULES: &str = "/admin/server-rules";
const EXAMPLE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/server_rules_fresh.json");
const BOOTSTRAP: &str = "private-desktop-bootstrap-capability-for-test";

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "server-rules-contract-only".into(),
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
    }
}

struct Server {
    dir: tempfile::TempDir,
    state: Arc<AppState>,
    app: Router,
    owner: String,
    owner_id: u64,
    admin: String,
    /// An admin only by the server configuration.
    configured: String,
    moderator: String,
    member: String,
    guest: String,
    bot_key: String,
}

impl Server {
    async fn start() -> Self {
        Self::open(None).await
    }

    async fn open(desktop: Option<String>) -> Self {
        Self::open_in(tempfile::tempdir().unwrap(), desktop).await
    }

    async fn open_in(dir: tempfile::TempDir, desktop: Option<String>) -> Self {
        let mut state = AppState::new_with_desktop_bootstrap(config(dir.path()), desktop).await.unwrap();
        let mut ids = Vec::new();
        for name in ["owner", "admin", "configured", "moderator", "member"] {
            ids.push(state.wdb.create_user(name, None, "registered-test-hash").await.unwrap());
        }
        state.config.admin_user_ids = vec![ids[2] as i64];
        state.wdb.claim_owner(ids[0]).await.unwrap();
        *state.owner_user_id.write().await = Some(ids[0] as i64);
        for (id, role) in [(ids[1], "Admin"), (ids[3], "Moderator")] {
            let event = json!({"userId": id, "workspaceId": "default-workspace", "role": role, "assignedBy": ids[0]});
            state.wdb.ingest_event("rbac", "assign_role", &event).await.unwrap();
        }
        let guest = state.wdb.create_user("guest", None, "").await.unwrap();
        let bot = state.wdb.create_user("helper-bot", None, "dummy-bot-hash").await.unwrap();
        let (key, _) = state.bot_registry.create(bot).await.unwrap();
        let state = Arc::new(state);
        let app = create_api_router(state.clone()).with_state(state.clone());
        Server {
            owner: bearer(&state, ids[0], false),
            owner_id: ids[0],
            admin: bearer(&state, ids[1], false),
            configured: bearer(&state, ids[2], false),
            moderator: bearer(&state, ids[3], false),
            member: bearer(&state, ids[4], false),
            guest: bearer(&state, guest, true),
            bot_key: key,
            dir,
            state,
            app,
        }
    }

    async fn call(&self, method: &str, path: &str, authorization: Option<&str>, body: Value) -> (StatusCode, Value) {
        self.call_with(method, path, authorization, None, body).await
    }

    async fn call_with(
        &self,
        method: &str,
        path: &str,
        authorization: Option<&str>,
        stepup: Option<&str>,
        body: Value,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
        if let Some(authorization) = authorization {
            request = request.header("authorization", authorization);
        }
        if let Some(stepup) = stepup {
            request = request.header("x-stepup-token", stepup);
        }
        let body = if body.is_null() { Body::empty() } else { Body::from(body.to_string()) };
        let mut request = request.body(body).unwrap();
        // Every call comes from an address of its own, so no limit per address
        // is ever the reason for a refusal.
        static NEXT: AtomicU16 = AtomicU16::new(1);
        let n = NEXT.fetch_add(1, Ordering::Relaxed).to_be_bytes();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([10, 9, n[0], n[1]], 42001))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
        let text = String::from_utf8_lossy(&bytes);
        assert!(!text.contains("rate limit"), "a limit per address got in the way: {text}");
        (status, serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(text)))
    }

    /// The owner's list, by rule id.
    async fn rules(&self) -> Map<String, Value> {
        by_id(&self.list(&self.owner).await)
    }

    async fn list(&self, who: &str) -> Value {
        let (status, body) = self.call("GET", RULES, Some(who), Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    async fn save(&self, method: &str, path: &str, who: &str, body: Value) -> Value {
        let (status, answer) = self.call_with(method, path, Some(who), Some(&self.stepup()), body.clone()).await;
        assert!(status.is_success(), "{method} {path} {body}: {status} {answer}");
        answer
    }

    fn stepup(&self) -> String {
        sign(&self.state, self.owner_id, false, true)
    }

    async fn policy(&self, key: &str, body: Value) {
        self.save("POST", &format!("/admin/policies/{key}"), &self.owner, body).await;
    }

    fn file(&self, name: &str) -> std::path::PathBuf {
        self.dir.path().join(name)
    }

    /// Put `text` at the settings file's place, whatever was there.
    fn write(&self, name: &str, text: &str) {
        let path = self.file(name);
        let _ = std::fs::remove_dir(&path);
        std::fs::write(path, text).unwrap();
    }

    async fn can_register(&self) -> bool {
        static NEXT: AtomicU16 = AtomicU16::new(1);
        let name = format!("newcomer{}", NEXT.fetch_add(1, Ordering::Relaxed));
        let (status, _) = self
            .call("POST", "/auth/register", None, json!({"username": name, "password": "Local-fixture-only-3200!"}))
            .await;
        status.is_success()
    }

    async fn guest_can_enter(&self) -> bool {
        let (status, _) = self.call("POST", "/auth/guest", None, json!({})).await;
        status.is_success()
    }
}

fn sign(state: &AppState, uid: u64, is_guest: bool, stepup: bool) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: format!("user-{uid}"),
            is_guest,
            exp: now + 3600,
            iat: now - 5,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn bearer(state: &AppState, uid: u64, is_guest: bool) -> String {
    format!("Bearer {}", sign(state, uid, is_guest, false))
}

fn by_id(list: &Value) -> Map<String, Value> {
    list["rules"].as_array().unwrap().iter().map(|row| (row["id"].as_str().unwrap().to_owned(), row.clone())).collect()
}

/// (state, value) of one row.
fn at<'a>(rules: &'a Map<String, Value>, id: &str) -> (&'a str, &'a Value) {
    let row = rules.get(id).unwrap_or_else(|| panic!("no row {id}"));
    (row["state"].as_str().unwrap(), &row["value"])
}

fn blocked(rules: &Map<String, Value>, id: &str) -> Vec<String> {
    rules[id]["blockedBy"].as_array().into_iter().flatten().map(|code| code.as_str().unwrap().to_owned()).collect()
}

#[track_caller]
fn assert_rows(rules: &Map<String, Value>, state: &str, expected: &[(&str, Value)]) {
    for (id, value) in expected {
        assert_eq!(at(rules, id), (state, value), "{id}");
    }
}

// ── Who may read it ─────────────────────────────────────────────────────────

#[tokio::test]
async fn only_the_owner_and_admins_read_the_rules() {
    let s = Server::start().await;
    let bot_as_bot = format!("Bot {}", s.bot_key);
    let bot_as_person = format!("Bearer {}", s.bot_key);
    // What an AI app signed in by the owner holds.
    let connection = "a".repeat(32);
    let bot = s.state.wdb.create_user("ai-app", None, "dummy-bot-hash").await.unwrap();
    s.state.bot_registry.create(bot).await.unwrap();
    s.state.ai_connections.insert(serde_json::from_value(json!({
        "id": connection, "app": "other", "channelId": "*", "botUserId": bot, "botKey": "fixture",
        "origin": "https://wabi.example.org", "createdBy": s.owner_id, "createdAt": 1,
    })).unwrap()).await.unwrap();
    let ai = s.state.ai_connections.open(wabi_server::ai_connections::Approval {
        connection_id: connection, user_id: s.owner_id as i64, client: "fixture".into(),
        redirect_uri: "https://app.example.org/back".into(), challenge: "x".into(), approved_at: 1,
    }).await.unwrap();
    let ai_access = format!("Bearer {}", ai.access);

    for (who, authorization, expected) in [
        ("signed out", None, StatusCode::UNAUTHORIZED),
        ("bot", Some(bot_as_bot.as_str()), StatusCode::UNAUTHORIZED),
        ("bot key as a person's sign-in", Some(bot_as_person.as_str()), StatusCode::UNAUTHORIZED),
        ("AI connection of the owner", Some(ai_access.as_str()), StatusCode::UNAUTHORIZED),
        ("guest", Some(s.guest.as_str()), StatusCode::FORBIDDEN),
        ("member", Some(s.member.as_str()), StatusCode::FORBIDDEN),
        ("moderator", Some(s.moderator.as_str()), StatusCode::FORBIDDEN),
        ("admin", Some(s.admin.as_str()), StatusCode::OK),
        ("configured admin", Some(s.configured.as_str()), StatusCode::OK),
        ("owner", Some(s.owner.as_str()), StatusCode::OK),
    ] {
        let (status, body) = s.call("GET", RULES, authorization, Value::Null).await;
        assert_eq!(status, expected, "{who}: {body}");
        assert_eq!(body.get("rules").is_some(), status == StatusCode::OK, "{who}");
    }
    assert!(!s.file("admin_policies.json").exists(), "reading the rules wrote a settings file");
    assert!(!s.file("server_center.json").exists());
}

// ── A fresh server ──────────────────────────────────────────────────────────

/// Three rows say "not in this build" depending on how the server was built.
fn without_build_notes(mut list: Value) -> Value {
    for row in list["rules"].as_array_mut().unwrap() {
        if ["addon_lore", "lore_default_access", "lore_guest_file_changes"].contains(&row["id"].as_str().unwrap()) {
            row.as_object_mut().unwrap().remove("blockedBy");
        }
    }
    list
}

#[tokio::test]
async fn a_fresh_server_matches_the_committed_example() {
    let s = Server::start().await;
    let mut list = s.list(&s.owner).await;
    chrono::DateTime::parse_from_rfc3339(list["observedAt"].as_str().unwrap()).unwrap();
    list.as_object_mut().unwrap().remove("observedAt");
    let built = if cfg!(feature = "wabi-lore") { vec![] } else { vec!["not_in_this_build".to_owned()] };
    for id in ["addon_lore", "lore_default_access", "lore_guest_file_changes"] {
        assert_eq!(blocked(&by_id(&list), id), built, "{id}");
    }
    let list = without_build_notes(list);
    if std::env::var_os("UPDATE_SERVER_RULES_EXAMPLE").is_some() {
        std::fs::write(EXAMPLE, format!("{}\n", serde_json::to_string_pretty(&list).unwrap())).unwrap();
    }
    let example: Value = serde_json::from_slice(&std::fs::read(EXAMPLE).unwrap()).unwrap();
    assert_eq!(list, example, "the answer changed; see the top of this file");

    assert_eq!(list["unreadableFiles"], json!([]));
    let word = |value: &Value| value.as_str().is_some_and(|text| {
        !text.is_empty() && text.len() <= 48 && text.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    });
    let rows = list["rules"].as_array().unwrap();
    let mut seen = std::collections::HashSet::new();
    for row in rows {
        let id = row["id"].as_str().unwrap();
        assert!(seen.insert(id), "{id} is there twice");
        assert!(word(&row["id"]) && word(&row["group"]), "{id}");
        assert_eq!((&row["state"], &row["value"]), (&json!("ok"), &row["default"]), "{id} does not show its default");
        let values = row["values"].as_array().unwrap();
        assert!(values.iter().all(word), "{id}");
        if row["value"].is_number() {
            let range = row["range"].as_array().unwrap();
            assert!(range[0].as_u64() <= row["value"].as_u64() && row["value"].as_u64() <= range[1].as_u64(), "{id}");
        } else {
            assert!(values.contains(&row["value"]), "{id}");
        }
        assert!(["owner", "owner_admins"].contains(&row["whoMayChange"].as_str().unwrap()), "{id}");
        for key in row.as_object().unwrap().keys() {
            let known = ["id", "group", "state", "value", "default", "values", "range", "whoMayChange", "youMayChange", "home", "count", "until", "blockedBy"];
            assert!(known.contains(&key.as_str()), "{id} carries {key}");
        }
        for code in row["blockedBy"].as_array().into_iter().flatten() {
            assert!(list["blockedByCodes"].as_array().unwrap().contains(code), "{id}: {code}");
        }
    }
    for item in list["elsewhere"].as_array().unwrap() {
        assert!(word(&item["id"]) && word(&item["reason"]), "{item}");
        assert!(!seen.contains(item["id"].as_str().unwrap()), "{item} is also a row");
    }

    // The same list for an admin, apart from what they may change.
    let admin = by_id(&s.list(&s.admin).await);
    for row in rows {
        let id = row["id"].as_str().unwrap();
        assert_eq!(row["youMayChange"], true, "{id}: the owner may change every rule");
        assert_eq!(admin[id]["youMayChange"], json!(row["whoMayChange"] == "owner_admins"), "{id}");
    }
}

/// An empty JSON object in either file is the same as no file.
#[tokio::test]
async fn an_empty_settings_object_shows_the_defaults() {
    let s = Server::start().await;
    let fresh = s.rules().await;
    s.write("admin_policies.json", "{}");
    s.write("server_center.json", "{}");
    assert_eq!(s.rules().await, fresh);
}

// ── Joining: the row and the real route agree ───────────────────────────────

const RAID: &str = "/server-center/raid-mode";

fn join(mode: &str, register: bool, guest: bool) -> Value {
    json!({"mode": mode, "allowRegister": register, "allowGuest": guest, "emailVerifyRequired": false})
}

#[tokio::test]
async fn the_join_rows_agree_with_the_sign_up_and_guest_routes() {
    let s = Server::start().await;
    assert!(s.can_register().await && !s.guest_can_enter().await);
    for (mode, register, value) in [("open", true, "open"), ("invite", true, "invite"), ("open", false, "closed"), ("closed", true, "closed")] {
        for guest in [true, false] {
            for raid in [false, true] {
                s.policy("auth_policy", join(mode, register, guest)).await;
                s.save("PUT", RAID, &s.owner, json!({"minutes": if raid { 60 } else { 0 }})).await;
                let rules = s.rules().await;
                let case = format!("{mode} register={register} guest={guest} raid={raid}");
                assert_eq!(at(&rules, "join_mode"), ("ok", &json!(value)), "{case}");
                assert_eq!(at(&rules, "guest_access"), ("ok", &json!(if guest { "on" } else { "off" })), "{case}");
                assert_eq!(at(&rules, "raid_mode"), ("ok", &json!(if raid { "on" } else { "off" })), "{case}");
                assert!(value != "closed" || blocked(&rules, "join_mode").is_empty(), "{case}: an invitation does not help");
                let open = value == "open" && blocked(&rules, "join_mode").is_empty();
                assert_eq!(open, s.can_register().await, "{case}: {}", rules["join_mode"]);
                let guests = guest && blocked(&rules, "guest_access").is_empty();
                assert_eq!(guests, s.guest_can_enter().await, "{case}: {}", rules["guest_access"]);
            }
        }
    }
}

#[tokio::test]
async fn the_join_rows_agree_on_a_desktop_hosted_server() {
    let s = Server::open(Some(BOOTSTRAP.into())).await;
    s.policy("auth_policy", join("open", true, true)).await;
    let rules = s.rules().await;
    assert_rows(&rules, "ok", &[("join_mode", json!("open")), ("guest_access", json!("on"))]);
    assert_eq!(blocked(&rules, "join_mode"), ["desktop_host"]);
    assert_eq!(blocked(&rules, "guest_access"), ["desktop_host"]);
    assert!(!s.can_register().await && !s.guest_can_enter().await);
}

#[tokio::test]
async fn a_hand_edited_email_check_is_shown_as_refusing() {
    let s = Server::start().await;
    let saved = json!({"mode": "open", "allowRegister": true, "allowGuest": true, "emailVerifyRequired": true});
    s.write("admin_policies.json", &json!({"auth_policy": saved}).to_string());
    let rules = s.rules().await;
    assert_rows(&rules, "malformed", &[("join_mode", json!("refusing")), ("guest_access", json!("refusing"))]);
    assert!(!s.can_register().await && !s.guest_can_enter().await);
    let (status, _) = s.call("POST", "/admin/policies/auth_policy", Some(&s.owner), saved).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

// ── Settings in admin_policies.json ─────────────────────────────────────────

/// Every rule kept in `admin_policies.json` apart from joining and payments:
/// the row, the setting, a body that changes it, what the row then says, and
/// what it says when the file or the value cannot be read.
fn policy_rules() -> Vec<(&'static str, &'static str, Value, Value, Value)> {
    let limits = json!({"chainDepth": 3, "floorPosts": 4, "roomPostsPerMinute": 5, "serverPostsPerMinute": 6});
    let surface = json!({"forumWaitAfter": 7, "writesPerMinutePerRoom": 8});
    vec![
        ("staff_peer_actions", "staff_peer_actions", json!({"adminsOnAdmins": true}), json!("on"), json!("off")),
        ("report_handling", "report_handling", json!({"moderatorsHandle": false}), json!("admins_only"), json!("admins_only")),
        ("guest_access_opening", "guest_access_opening", json!({"adminsMayOpen": true}), json!("owner_admins"), json!("owner_only")),
        ("channel_deletion", "channel_deletion", json!({"adminsMayDelete": true}), json!("owner_admins"), json!("owner_only")),
        ("call_helper_machines", "call_helper_machines", json!({"adminsMayAdd": false}), json!("owner_only"), json!("owner_only")),
        ("look_alike_names", "account_names", json!({"refuseLookAlikes": false}), json!("off"), json!("on")),
        ("word_filters_for_admins", "safety_rules_for_admins", json!({"mode": "full"}), json!("full"), json!("block")),
        ("ai_space_marking", "ai_space_marking", json!({"adminsMayMark": false}), json!("owner_only"), json!("owner_only")),
        ("desk_before_sign_in", "reference_desk_visibility", json!({"beforeSignIn": false}), json!("signed_in_only"), json!("signed_in_only")),
        ("guest_profile_images", "guest_profile_images", json!({"guestImagesAllowed": false}), json!("off"), json!("off")),
        ("guest_default_media", "guest_default_media", json!({"avatarUrl": "/uploads/secret-guest-face.png", "bannerUrl": ""}), json!("picture"), json!("none")),
        ("bots_paused", "bots_paused", json!({"paused": true}), json!("paused"), json!("paused")),
        ("bot_blob_downloads", "bot_blob_downloads", json!({"botsMayDownload": false}), json!("off"), json!("off")),
        ("erase_deleted_message_files", "erase_deleted_message_files", json!({"eraseFromDisk": true}), json!("on"), json!("off")),
        ("upload_share", "upload_share", json!({"percent": 20}), json!(20), json!(50)),
        ("bot_activity_log", "bot_activity_log", json!({"keepPrivateChatIds": true}), json!("shown"), json!("masked")),
        ("bot_wake", "bot_wake", json!({"ownerBotsWakeEachOther": false}), json!("off"), json!("off")),
        ("member_ais_call_server_ais", "bot_wake", json!({"memberAisWakeOwnerBots": true}), json!("on"), json!("off")),
        ("member_ai_placement", "member_ai_placement", json!({"membersMayPlace": false}), json!("off"), json!("off")),
        ("ai_chain_depth", "ai_conversation_limits", limits.clone(), json!(3), json!(1)),
        ("ai_floor_posts", "ai_conversation_limits", limits.clone(), json!(4), json!(1)),
        ("ai_room_posts", "ai_conversation_limits", limits.clone(), json!(5), json!(1)),
        ("ai_server_posts", "ai_conversation_limits", limits, json!(6), json!(1)),
        ("ai_forum_wait", "bot_surface_limits", surface.clone(), json!(7), json!(1)),
        ("ai_room_writes", "bot_surface_limits", surface, json!(8), json!(1)),
    ]
}

#[tokio::test]
async fn each_saved_setting_shows_and_only_its_own_row_changes() {
    for (id, key, body, value, _) in policy_rules() {
        let s = Server::start().await;
        let fresh = s.rules().await;
        s.policy(key, body).await;
        let list = s.list(&s.owner).await;
        assert!(!list.to_string().contains("secret-guest-face"), "an address is on the page");
        let rules = by_id(&list);
        assert_eq!(at(&rules, id), ("ok", &value), "{key}");
        for (other, row) in &rules {
            let same_setting = policy_rules().iter().any(|(id, k, ..)| *id == other.as_str() && *k == key);
            assert!(same_setting || *row == fresh[other], "saving {key} changed {other}");
        }
    }
}

/// The label "who may change it" is what the save route really does.
#[tokio::test]
async fn who_may_change_a_policy_rule_is_true() {
    let s = Server::start().await;
    let rules = s.rules().await;
    for (id, key, body, ..) in policy_rules() {
        let (status, answer) = s.call("POST", &format!("/admin/policies/{key}"), Some(&s.admin), body).await;
        let expected = if rules[id]["whoMayChange"] == "owner" { StatusCode::FORBIDDEN } else { StatusCode::OK };
        assert_eq!(status, expected, "{id}: {answer}");
    }
    let (status, _) = s.call("POST", "/admin/policies/auth_policy", Some(&s.admin), join("invite", true, false)).await;
    assert_eq!((status, &rules["join_mode"]["whoMayChange"]), (StatusCode::OK, &json!("owner_admins")));
}

#[tokio::test]
async fn a_settings_file_that_cannot_be_read_is_said_and_the_strict_side_shown() {
    let s = Server::start().await;
    let fresh = s.rules().await;
    let path = s.file("admin_policies.json");
    let ids: Vec<_> = policy_rules().into_iter().map(|(id, _, _, _, strict)| (id, strict)).collect();
    for text in [Some("not json"), Some(""), Some("[]"), Some("null"), None] {
        match text {
            Some(text) => s.write("admin_policies.json", text),
            None => {
                let _ = std::fs::remove_file(&path);
                std::fs::create_dir(&path).unwrap();
            }
        }
        // Every reader of the page still gets it, the owner above all.
        for who in [&s.owner, &s.admin] {
            let list = s.list(who).await;
            assert_eq!(list["unreadableFiles"], json!(["admin_policies.json"]), "{text:?}");
            let rules = by_id(&list);
            assert_rows(&rules, "unreadable", &ids);
            assert_rows(&rules, "unreadable", &[("join_mode", json!("refusing")), ("guest_access", json!("refusing"))]);
            for id in ["word_filters", "raid_mode", "volunteer_boosting", "addon_steam", "office_tools", "ai_spaces_default"] {
                assert_eq!(rules[id], by_id(&s.list(who).await)[id]);
                assert_eq!(at(&rules, id), ("ok", &fresh[id]["value"]), "{id} is not in that file");
            }
        }
        if let Some(text) = text {
            assert_eq!(std::fs::read(&path).unwrap(), text.as_bytes(), "the file was written over");
        }
        // The server does what the page says.
        assert!(!s.can_register().await && !s.guest_can_enter().await);
        assert!(!s.state.admin_peer_actions_granted().await && s.state.bots_paused().await);
        assert!(!s.state.admins_may_add_call_helpers().await && !s.state.admins_may_mark_ai_spaces().await);
    }
}

/// One setting of the wrong kind: that row says so, every other row is as it was.
#[tokio::test]
async fn one_value_of_the_wrong_kind_concerns_its_own_row() {
    let s = Server::start().await;
    let fresh = s.rules().await;
    let mut cases = Vec::new();
    for (id, key, body, _, strict) in policy_rules() {
        let field = body.as_object().unwrap().keys().next().unwrap().clone();
        for wrong in [json!(true), json!("on"), json!([]), json!(null), json!({field.as_str(): 7.5}), json!({field.as_str(): {}})] {
            cases.push((id, key, wrong, strict.clone()));
        }
        if key != "guest_default_media" {
            cases.push((id, key, json!({}), strict.clone()));
        }
    }
    for wrong in [json!(true), json!({"mode": "wide-open"}), json!({"allowGuest": "yes", "allowRegister": 1})] {
        cases.push(("join_mode", "auth_policy", wrong.clone(), json!("refusing")));
        cases.push(("guest_access", "auth_policy", wrong, json!("refusing")));
    }
    for (id, key, wrong, strict) in cases {
        s.write("admin_policies.json", &json!({key: wrong}).to_string());
        let list = s.list(&s.owner).await;
        assert_eq!(list["unreadableFiles"], json!([]));
        let rules = by_id(&list);
        assert_eq!(at(&rules, id), ("malformed", &strict), "{key}: {wrong}");
        for (other, row) in &rules {
            let shared = other == id || (key == "auth_policy" && ["join_mode", "guest_access"].contains(&other.as_str()))
                || policy_rules().iter().any(|(id, k, ..)| *id == other.as_str() && *k == key);
            assert!(shared || *row == fresh[other], "{key}: {wrong} changed {other}");
        }
    }
}

// ── Settings in server_center.json ──────────────────────────────────────────

fn privacy(retention: &str, automation: bool, analytics: &str, external: &str, days: Option<u32>) -> Value {
    json!({"defaultRetention": retention, "privateContentAutomation": automation, "analyticsMode": analytics,
        "externalProcessing": external, "reportEvidencePreservation": "explicit_report", "reportEvidenceDays": days})
}

fn filter(name: &str, pattern: &str, enabled: bool) -> Value {
    json!({"id": "", "enabled": enabled, "name": name, "pattern": pattern, "match": "contains",
        "caseSensitive": false, "action": "delete", "timeoutMinutes": null, "reason": null})
}

#[tokio::test]
async fn the_server_center_rows_follow_saves_and_name_no_filter() {
    let s = Server::start().await;
    let fresh = s.rules().await;
    // An admin saves each of them: the label "owner and admins" is true.
    for id in ["default_retention", "private_chat_word_filters", "report_snapshot_days", "analytics", "external_processing", "word_filters", "rules_acknowledgement", "raid_mode"] {
        assert_eq!(fresh[id]["whoMayChange"], "owner_admins", "{id}");
    }
    s.save("PUT", "/server-center/privacy", &s.admin, privacy("7d", true, "local_aggregate", "declared_integrations", Some(30))).await;
    s.save("PUT", "/server-center/safety", &s.admin, json!({"enabled": true, "defaultFlagChannelId": null,
        "rules": [filter("hidden-name-one", "hidden-word-one", true), filter("hidden-name-two", "hidden-word-two", false)]})).await;
    s.save("PUT", "/server-center/rules", &s.admin, json!({"text": "hidden rules text", "requireAckBeforePosting": true, "materialChange": true})).await;
    s.save("PUT", RAID, &s.admin, json!({"minutes": 30})).await;
    let list = s.list(&s.owner).await;
    assert!(!list.to_string().contains("hidden"), "a filter or the rules text is on the page");
    let rules = by_id(&list);
    assert_rows(&rules, "ok", &[
        ("default_retention", json!("7d")), ("private_chat_word_filters", json!("on")), ("report_snapshot_days", json!("30")),
        ("analytics", json!("local_aggregate")), ("external_processing", json!("declared_integrations")),
        ("word_filters", json!("on")), ("rules_acknowledgement", json!("on")), ("raid_mode", json!("on")),
    ]);
    assert_eq!(rules["word_filters"]["count"], 1);
    let until = chrono::DateTime::parse_from_rfc3339(rules["raid_mode"]["until"].as_str().unwrap()).unwrap();
    assert!(until > chrono::Utc::now());
    let data = s.state.config.data_dir.as_str();
    assert!(wabi_server::api::server_center::raid_mode_active(data).unwrap());
    assert_eq!(wabi_server::api::server_center::privacy_default_retention(data).unwrap(), "7d");

    // Filters switched off check nothing, in private chats either.
    assert!(blocked(&rules, "private_chat_word_filters").is_empty());
    s.save("PUT", "/server-center/safety", &s.admin, json!({"enabled": false, "defaultFlagChannelId": null, "rules": [filter("a", "word", true)]})).await;
    assert!(wabi_server::api::server_center::evaluate_safety_rules(&s.state, "word", true).await.unwrap().is_none());
    assert_eq!(blocked(&s.rules().await, "private_chat_word_filters"), ["word_filters_off"]);

    // Raid mode that has run out is off, also before anybody ends it.
    let mut saved: Value = serde_json::from_slice(&std::fs::read(s.file("server_center.json")).unwrap()).unwrap();
    saved["raidMode"]["until"] = json!("2020-01-01T00:00:00Z");
    saved["communityRules"]["text"] = json!("  ");
    s.write("server_center.json", &saved.to_string());
    let rules = s.rules().await;
    assert_rows(&rules, "ok", &[("raid_mode", json!("off")), ("rules_acknowledgement", json!("on_without_rules_text"))]);
    assert_eq!(rules["raid_mode"].get("until"), None);
    assert!(s.can_register().await);
}

#[tokio::test]
async fn a_broken_server_center_file_is_reported() {
    let s = Server::start().await;
    s.policy("auth_policy", join("open", true, true)).await;
    s.save("PUT", "/server-center/privacy", &s.owner, privacy("7d", false, "off", "none", Some(7))).await;
    for text in ["not json", "", "null", r#"{"raidMode":{"until":"soon"}}"#, r#"{"privacy":{"defaultRetention":7}}"#] {
        s.write("server_center.json", text);
        let list = s.list(&s.owner).await;
        assert_eq!(list["unreadableFiles"], json!(["server_center.json"]), "{text}");
        let rules = by_id(&list);
        assert_rows(&rules, "unreadable", &[
            // Asked by a check of its own, which can still read some of these files.
            ("default_retention", json!(wabi_server::api::server_center::privacy_default_retention(&s.state.config.data_dir).unwrap_or("refusing".into()))),
            ("private_chat_word_filters", json!("refusing")),
            ("word_filters", json!("refusing")), ("rules_acknowledgement", json!("refusing")), ("raid_mode", json!("refusing")),
            // The server goes by what it remembers here.
            ("report_snapshot_days", json!("7")),
            ("analytics", Value::Null), ("external_processing", Value::Null),
        ]);
        assert_rows(&rules, "ok", &[("join_mode", json!("open")), ("guest_access", json!("on")), ("staff_peer_actions", json!("off"))]);
        for id in ["join_mode", "guest_access"] {
            assert_eq!(blocked(&rules, id), ["server_center_unreadable"], "{id}");
        }
        assert_eq!(std::fs::read(s.file("server_center.json")).unwrap(), text.as_bytes());
        // The server does what the page says.
        assert!(!s.can_register().await && !s.guest_can_enter().await);
        assert!(wabi_server::api::server_center::evaluate_safety_rules(&s.state, "hello", true).await.is_err());
        assert!(wabi_server::api::server_center::rules_required_for_post(&s.state, 1).await.is_err());
    }
    // An empty list is damage too: read as "nothing saved" it would open closed rooms.
    s.write("server_center.json", "[]");
    let list = s.list(&s.owner).await;
    assert_eq!((&list["unreadableFiles"], at(&by_id(&list), "raid_mode")), (&json!(["server_center.json"]), ("unreadable", &json!("refusing"))));
    assert!(!s.can_register().await);
    // A length only a hand edit can give works in the server, so the row says so.
    s.write("server_center.json", &json!({"privacy": privacy("48h", false, "off", "none", None)}).to_string());
    assert_eq!(at(&s.rules().await, "default_retention"), ("ok", &json!("other")));
    s.write("server_center.json", &json!({"privacy": privacy("a while", false, "a lot", "none", None)}).to_string());
    let rules = s.rules().await;
    assert_rows(&rules, "malformed", &[("default_retention", json!("refusing")), ("analytics", Value::Null)]);
}

// ── Features ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn the_feature_rows_follow_saves_and_reading_imports_nothing() {
    let s = Server::start().await;
    s.write("admin_policies.json", &json!({"payments_access": {"enabled": false, "allowGuest": false, "allowedRoleNames": ["member"]}}).to_string());
    assert_eq!(at(&s.rules().await, "payments"), ("ok", &json!("off")), "the older value counts");
    assert_eq!(s.state.wdb.get_payment_policy("payments_access").await.unwrap(), None, "reading copied it");

    s.save("PUT", "/boosters/policy", &s.admin, json!({"enabled": true})).await;
    for (sheets, present, value) in [(true, false, "sheets"), (false, true, "present"), (true, true, "both"), (false, false, "off")] {
        s.save("PUT", "/workspace/capabilities", &s.admin, json!({"sheets": sheets, "present": present})).await;
        assert_eq!(at(&s.rules().await, "office_tools"), ("ok", &json!(value)));
    }
    assert_eq!(at(&s.rules().await, "volunteer_boosting"), ("ok", &json!("on")));
}

/// One damaged value is not a damaged file, and saving repairs it.
#[tokio::test]
async fn a_damaged_payments_value_says_so() {
    let s = Server::start().await;
    s.write("admin_policies.json", r#"{"payments_access":{"enabled":"yes"}}"#);
    assert_eq!(at(&s.rules().await, "payments"), ("malformed", &json!("refusing")));
    s.policy("payments_access", json!({"enabled": true})).await;
    assert_eq!(at(&s.rules().await, "payments"), ("ok", &json!("on")));
    s.write("admin_policies.json", "not json");
    assert_eq!(at(&s.rules().await, "payments"), ("ok", &json!("on")), "saved in the database by now");
    let s = Server::start().await;
    s.write("admin_policies.json", "not json");
    assert_eq!(at(&s.rules().await, "payments"), ("unreadable", &json!("refusing")));
}

/// The payments row against the route that answers "may I".
#[tokio::test]
async fn the_payments_row_agrees_with_who_may_pay() {
    let s = Server::start().await;
    for (enabled, guests, roles, value) in [
        (true, false, json!(["owner", "admin", "mod", "member"]), "on"),
        (true, true, json!(["owner", "admin", "mod", "member"]), "on"), // no role lets a guest in
        (true, true, json!(["member", "guest"]), "on_with_guests"),
        (true, false, json!(["member", "guest"]), "on"),
        (true, false, json!(["owner", "admin"]), "on_restricted"),
        (true, true, json!(["admin", "guest"]), "on_restricted_with_guests"),
        (true, true, json!(["guest"]), "on_restricted_with_guests"),
        (true, true, json!([]), "off"),
        (true, false, json!(["guest", "vip"]), "off"),
        (false, true, json!(["member", "guest"]), "off"),
    ] {
        s.policy("payments_access", json!({"enabled": enabled, "allowGuest": guests, "allowedRoleNames": roles})).await;
        assert_eq!(at(&s.rules().await, "payments"), ("ok", &json!(value)), "{enabled} {guests} {roles}");
        let mut may = Vec::new();
        for who in [&s.owner, &s.member, &s.guest] {
            let (status, body) = s.call("GET", "/payments/access", Some(who), Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            may.push(body["actor"]["canCreate"].as_bool().unwrap_or_else(|| panic!("{body}")));
        }
        let expected = match value {
            "on" => [true, true, false],
            "on_with_guests" => [true, true, true],
            "on_restricted" => [true, false, false],
            "on_restricted_with_guests" => [roles != json!(["guest"]), false, true],
            _ => [false, false, false],
        };
        assert_eq!(may, expected, "{value} {roles}");
    }
}

// ── Add-ons, Lore, AI spaces ────────────────────────────────────────────────

#[tokio::test]
async fn the_addon_rows_follow_the_switch_route() {
    let s = Server::start().await;
    let served = |list: &Value, id: &str| list["addons"].as_array().unwrap().iter()
        .find(|addon| addon["id"] == id).map(|addon| addon["enabled"].as_bool().unwrap());
    for (addon, id) in [("steam", "addon_steam"), ("project-workers", "addon_project_workers"), ("game-sync", "addon_game_sync"), ("game-search", "addon_game_search")] {
        for on in [true, false] {
            s.save("POST", &format!("/addons/{addon}/switch"), &s.admin, json!({"enabled": on})).await;
            assert_eq!(at(&s.rules().await, id), ("ok", &json!(if on { "on" } else { "off" })), "{addon}");
            let (_, list) = s.call("GET", "/addons", Some(&s.member), Value::Null).await;
            assert_eq!(served(&list, addon).unwrap_or(false), on, "{addon}");
        }
        let (status, _) = s.call("POST", &format!("/addons/{addon}/switch"), Some(&s.member), json!({"enabled": true})).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let _ = s.call("POST", "/addons/tailcat/switch", Some(&s.admin), json!({"enabled": true})).await;
    let on = s.state.tailcat.status().await.enabled;
    assert_eq!(at(&s.rules().await, "addon_tailcat"), ("ok", &json!(if on { "on" } else { "off" })));
}

/// Who may change these two is pinned by the socket test
/// `non_admin_cannot_list_or_change_lore_roles_or_the_default_policy`.
#[tokio::test]
async fn the_lore_rows_follow_the_store() {
    let s = Server::start().await;
    for policy in ["open", "view"] {
        s.state.lore_roles.set_default_policy(policy).unwrap();
        assert_eq!(at(&s.rules().await, "lore_default_access"), ("ok", &json!(policy)));
    }
    for allowed in [true, false] {
        s.state.lore_roles.set_guest_file_changes(allowed).unwrap();
        assert_eq!(at(&s.rules().await, "lore_guest_file_changes"), ("ok", &json!(if allowed { "on" } else { "off" })));
    }
}

#[tokio::test]
async fn the_ai_space_row_follows_the_owner_and_a_broken_file_is_said() {
    let s = Server::start().await;
    let default = "/server-center/ai-spaces-default";
    let (status, _) = s.call("PUT", default, Some(&s.admin), json!({"mode": "human"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(s.rules().await["ai_spaces_default"]["whoMayChange"], "owner");
    s.save("PUT", default, &s.owner, json!({"mode": "human"})).await;
    assert_eq!(at(&s.rules().await, "ai_spaces_default"), ("ok", &json!("human")));
    s.save("PUT", default, &s.owner, json!({"mode": "ai"})).await;
    s.write("ai_spaces.json", "not json");
    let list = s.list(&s.owner).await;
    assert_eq!(list["unreadableFiles"], json!(["ai_spaces.json"]));
    assert_eq!(at(&by_id(&list), "ai_spaces_default"), ("unreadable", &json!("human")));
}

// ── Nothing private ─────────────────────────────────────────────────────────

/// Fill the server with things that must never be on the page.
#[tokio::test]
async fn no_name_address_key_or_chat_is_in_the_answer() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("hidden-room-name", wabidb::domain::ChannelKind::Text, s.owner_id, true).await.unwrap();
    s.policy("frontend_app_metadata", json!({"revision": 0, "displayName": "hidden-town", "deskWelcomeText": "hidden welcome",
        "deskHelpUrl": "https://hidden.example.org", "launchPageFallbackEnabled": true, "deskStartingRoomId": room})).await;
    s.policy("translator_assist", json!({"communityTranslatorUrl": "https://hidden.example.org/t", "label": "hidden"})).await;
    s.policy("guest_default_media", json!({"avatarUrl": "https://hidden.example.org/a.png", "bannerUrl": "/uploads/hidden.png"})).await;
    s.save("POST", "/nodes/pairing-tokens", &s.owner, json!({"label": "hidden-machine", "capabilities": ["media_relay"]})).await;
    s.save("PUT", &format!("/server-center/channel-gates/{room}"), &s.owner, json!({"minRole": "admin"})).await;
    let text = s.list(&s.owner).await.to_string();
    for needle in ["hidden", "http", "example.org", "uploads", &room, &s.bot_key, "helper-bot", "server-rules-contract-only", s.dir.path().to_str().unwrap()] {
        assert!(!text.contains(needle), "the answer holds {needle}");
    }
    assert_eq!(at(&s.rules().await, "guest_default_media"), ("ok", &json!("both")));
}

/// How files open: two rows, each with its own state, read from the function
/// that decides at `/uploads`.
#[tokio::test]
async fn the_file_link_rows_say_what_the_server_does() {
    let s = Server::start().await;
    let rules = s.rules().await;
    assert_rows(&rules, "ok", &[("plain_upload_links", json!("on")), ("upload_link_lifetime", json!(12))]);
    assert_eq!((&rules["upload_link_lifetime"]["range"], &rules["upload_link_lifetime"]["default"]), (&json!([1, 168]), &json!(12)));
    for id in ["plain_upload_links", "upload_link_lifetime"] {
        assert_eq!((&rules[id]["home"], &rules[id]["whoMayChange"]), (&json!("admin:storage"), &json!("owner")));
        assert_eq!(by_id(&s.list(&s.admin).await)[id]["youMayChange"], false);
    }
    s.policy("upload_links", json!({"plainLinksWork": false, "linkHours": 1})).await;
    assert_rows(&s.rules().await, "ok", &[("plain_upload_links", json!("off")), ("upload_link_lifetime", json!(1))]);

    for (saved, plain, hours) in [
        (r#"{"linkHours":"x"}"#, ("ok", json!("on")), ("malformed", json!(1))),
        (r#"{"plainLinksWork":"yes"}"#, ("malformed", json!("off")), ("ok", json!(12))),
        ("{not json", ("unreadable", json!("off")), ("unreadable", json!(1))),
    ] {
        // The file is read when the server starts.
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("upload_links.json"), saved).unwrap();
        let s = Server::open_in(dir, None).await;
        let list = s.list(&s.owner).await;
        let rules = by_id(&list);
        assert_eq!((at(&rules, "plain_upload_links"), at(&rules, "upload_link_lifetime")), ((plain.0, &plain.1), (hours.0, &hours.1)), "{saved}");
        assert_eq!(list["unreadableFiles"], if plain.0 == "unreadable" { json!(["upload_links.json"]) } else { json!([]) });
    }
}

/// What an admin can save although nothing obeys it: the server says so when it is read and
/// when it is saved, and the page lists the same settings. When one of them is built, this
/// fails, and `ELSEWHERE` and the texts of its screen have to change with it.
#[tokio::test]
async fn a_setting_without_an_effect_says_so() {
    let s = Server::start().await;
    let smallest = json!({"perRoleBytes": {"new": 1, "trusted": 1, "moderator": 1, "admin": 1, "owner": 1}, "globalUploadCapBytes": 1, "globalDownloadCapBytes": 1});
    for (key, value) in [
        ("upload_limits", smallest.clone()),
        ("download_limits", smallest),
        ("community_node_access", json!({"mode": "whitelist_only", "allowedUsers": []})),
        ("community_node_announcements", json!({"enabled": true, "channelId": "1", "onlineTemplate": "on", "offlineTemplate": "off"})),
        ("runtime_tuning", json!({"threadPoolSize": 1, "heavyProfilingEnabled": true, "heavyProfilingSampleRate": 1.0})),
    ] {
        let path = format!("/admin/policies/{key}");
        let (status, saved) = s.call("POST", &path, Some(&s.admin), value.clone()).await;
        assert_eq!((status, &saved["takesEffect"], &saved["config"]), (StatusCode::OK, &json!(false), &value), "{key} {saved}");
        let (_, read) = s.call("GET", &path, Some(&s.admin), json!(null)).await;
        assert_eq!((&read["takesEffect"], &read["config"]), (&json!(false), &value), "{key} {read}");
    }
    let (_, other) = s.call("GET", "/admin/policies/auth_policy", Some(&s.admin), json!(null)).await;
    assert!(other.get("takesEffect").is_none(), "{other}");
    // Limits of one byte for everybody, and a larger file is taken.
    let file = json!({"fileName": "a.txt", "fileSize": 1000, "mimeType": "text/plain", "channelId": ""});
    assert_eq!(s.call("POST", "/upload/resumable/init", Some(&s.admin), file).await.0, StatusCode::OK);
}
