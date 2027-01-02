//! What the server does at a bad moment: a damaged small file, the wrong root
//! key, a disk that refuses a save, a database put back without its files, a
//! live backup beside a request that never ends. Made-up accounts only.
//!
//! "Cannot be saved" is a folder in the place of the file: tests may run as
//! root, for whom file permissions stop nothing.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use futures::StreamExt;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use tower::ServiceExt;
use wabi_server::{
    app_router::build_app_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    state::AppState,
};
use wabidb::engine::wabi_store::WabiStore;

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
#[allow(dead_code)]
mod private_chat_server;
use private_chat_server::Server;

const HALF: &str = r#"{"a_secret_of_the_file": "hush"#;

fn config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(), port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "private-chat-contract-only".into(),
        turn_enabled: false, turn_uri: None, turn_secret: None, node_id: "test".into(), is_primary: true,
        server_role: ServerRole::Authority, authority_url: None, admin_user_ids: vec![],
        blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
        max_body_size: None, mesh_enabled: false, mesh_peers: vec![], lore: LoreAddonConfig::default(),
    }
}

/// Start on this folder as it is; the words of a refused start.
async fn start(path: &Path) -> Result<Arc<AppState>, String> {
    match AppState::new(config(path)).await {
        Ok(state) => Ok(Arc::new(state)),
        Err(error) => Err(format!("{error:#}")),
    }
}

fn copy_of(from: &Path) -> tempfile::TempDir {
    fn copy(from: &Path, to: &Path) {
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                std::fs::create_dir_all(&target).unwrap();
                copy(&entry.path(), &target);
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
    }
    let dir = tempfile::tempdir().unwrap();
    copy(from, dir.path());
    dir
}

/// Where an older version had how long the rooms keep their messages, who deleted which
/// direct chat, and what it knows about encryption.
const TIMES: &str = "channel_retention.json";
const DELETED: &str = "conversation_hidden.json";
const ENCRYPTION: &str = "e2ee_state.json";

/// Make this data what such a version left: these things are in files only, and the list of
/// files that were there names them. For a next start on a copy of it. Only messages that
/// are written after this have no end, as they had none then.
async fn left_by_an_older_version(s: &Server, files: &[(&str, &str)]) {
    s.state.wdb.engine().change_tables(|tables| ["keep_times", "server_notes"].iter().try_for_each(|table| tables.clear_table(table))).await.unwrap();
    let list = s.file("seen_files.json");
    let mut names: Value = std::fs::read(&list).map_or(json!({"seen": []}), |bytes| serde_json::from_slice(&bytes).unwrap());
    for (name, text) in files {
        std::fs::write(s.file(name), text).unwrap();
        names["seen"].as_array_mut().unwrap().push(json!(name));
    }
    std::fs::write(list, names.to_string()).unwrap();
}

const NOBODY_DELETED: (&str, &str) = (DELETED, r#"{"channels":{}}"#);
const NO_ENCRYPTION: (&str, &str) = (ENCRYPTION, r#"{"devices":[],"rooms":{}}"#);

/// The same, with these times.
async fn times_in_the_file(s: &Server, text: &str) {
    left_by_an_older_version(s, &[(TIMES, text), NOBODY_DELETED, NO_ENCRYPTION]).await;
}

fn kept(dir: &Path, name: &str) -> Vec<Vec<u8>> {
    std::fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap().to_string_lossy().starts_with(&format!("{name}.damaged-")))
        .map(|path| std::fs::read(path).unwrap()).collect()
}

fn in_the_way(path: &Path) {
    let _ = std::fs::remove_file(path);
    std::fs::create_dir(path).unwrap();
}

/// As the owner who typed their password a moment ago.
async fn confirmed(s: &Server, path: &str, body: Value) -> (StatusCode, Value) {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: s.owner.to_string(), username: "owner".into(), is_guest: false, exp: now + wabi_server::auth_extractor::STEPUP_TTL_SECONDS, iat: now,
        jti: uuid::Uuid::new_v4().to_string(), stepup: true, token_type: "access".into(),
    };
    let key = jsonwebtoken::EncodingKey::from_secret(s.state.config.jwt_secret.as_bytes());
    let proof = jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap();
    let request = Request::post(path)
        .header("authorization", format!("Bearer {}", s.token(s.owner)))
        .header("x-stepup-token", proof)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string())).unwrap();
    let answer = s.app.clone().oneshot(request).await.unwrap();
    let status = answer.status();
    (status, serde_json::from_slice(&to_bytes(answer.into_body(), 1 << 20).await.unwrap()).unwrap_or_default())
}

const AGAIN: &str = "/admin/server-rules/start-again";

#[tokio::test]
async fn a_server_with_another_root_key_does_not_start_and_says_what_to_do() {
    let s = Server::start().await;
    let dir = copy_of(s.dir.path());
    let key = dir.path().join("wabidb/root_key");
    let right = std::fs::read(&key).unwrap();
    std::fs::write(&key, "ab".repeat(32)).unwrap();
    let told = start(dir.path()).await.map(|_| ()).expect_err("it started with another key");
    for part in ["not the key of this data", "wabidb/root_key", "backup"] {
        assert!(told.contains(part), "{part}: {told}");
    }
    assert!(!told.contains("abab"), "a key is never printed");
    std::fs::write(&key, right).unwrap();
    let state = start(dir.path()).await.unwrap();
    assert!(state.wdb.get_user(s.anna).await.unwrap().is_some());
}

/// A copy that broke off has the small files and not the database. Taken for a new server
/// it would belong to whoever signs up first.
#[tokio::test]
async fn a_data_folder_without_its_database_does_not_become_a_new_server() {
    let s = Server::start().await;
    let dir = copy_of(s.dir.path());
    let database = dir.path().join("wabidb");
    std::fs::remove_dir_all(&database).unwrap();
    let told = start(dir.path()).await.err().expect("it does not start");
    assert!(told.contains("there is no database of a server") && told.contains("account(s)"), "{told}");
    assert!(!database.exists());
    // Its folder was made already, or it is where another disk belongs.
    std::fs::create_dir(&database).unwrap();
    assert_eq!(start(dir.path()).await.err(), Some(told));
    assert_eq!(std::fs::read_dir(&database).unwrap().count(), 0, "not even a key was made");
}

#[tokio::test]
async fn a_refused_start_names_the_file_what_it_is_for_and_what_to_do() {
    let s = Server::start().await;
    times_in_the_file(&s, r#"{"channels":{}}"#).await;
    for (name, purpose) in [
        ("bots.json", "bot"), ("server_center.json", "rules"), (TIMES, "keeps its messages"), (DELETED, "private chats"), (ENCRYPTION, "encryption"),
        ("node_registry.json", "helper machines"), ("ai_connections.json", "AI"), ("upload_registry.json", "file"),
        ("blacklist", "banned"),
    ] {
        for damaged in [HALF, r#"["a_secret_of_the_file"]"#] {
            let dir = copy_of(s.dir.path());
            std::fs::write(dir.path().join(name), damaged).unwrap();
            let told = start(dir.path()).await.map(|_| ()).expect_err(name);
            for part in [name, purpose, "backup", "BACKUP_AND_RECOVERY.md"] {
                assert!(told.contains(part), "{name}: {part} is missing in: {told}");
            }
            assert!(!told.contains("a_secret"), "{name}: {told}");
            assert_eq!(std::fs::read(dir.path().join(name)).unwrap(), damaged.as_bytes(), "{name}");
        }
    }
}

/// These two only allow something, so damaged means "not allowed".
#[tokio::test]
async fn a_damaged_switch_for_something_optional_means_off() {
    let s = Server::start().await;
    let dir = copy_of(s.dir.path());
    for name in ["volunteer_boosters.json", "bot_post_policy.json"] {
        std::fs::write(dir.path().join(name), HALF).unwrap();
    }
    let s = s.on(dir).await;
    assert_eq!(s.get("/boosters/status", s.anna).await.1["enabled"], false);
    assert!(!s.state.bot_policy.allows_unprompted(s.bot, "somewhere").await);
    let (_, rules) = s.get("/admin/server-rules", s.admin).await;
    assert_eq!(rules["unreadableFiles"], json!(["bot_post_policy.json", "volunteer_boosters.json"]));
    // The owner sets it again; what was there is kept.
    let (status, answer) = s.call("PUT", "/boosters/policy", s.owner, json!({"enabled": true})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    s.state.bot_policy.set_unprompted(s.bot, "somewhere", true).await.unwrap();
    for name in ["volunteer_boosters.json", "bot_post_policy.json"] {
        assert_eq!(kept(s.dir.path(), name), [HALF.as_bytes()], "{name}");
    }
    assert_eq!(s.get("/admin/server-rules", s.admin).await.1["unreadableFiles"], json!([]));
    let s = s.after_a_crash().await;
    assert_eq!(s.get("/boosters/status", s.anna).await.1["enabled"], true);
    assert!(s.state.bot_policy.allows_unprompted(s.bot, "somewhere").await);
}

// GOOD TEST. Caught: after a merge, the owner was not told about a damaged owner_handover.json.
//   Fixed in 65f383cdb.
#[tokio::test]
async fn every_damaged_file_is_named_to_the_owner_and_admins_without_its_content() {
    let s = Server::start().await;
    let mut names = vec![
        "admin_policies.json", "server_center.json", "ai_spaces.json", "addons.json", "upload_links.json",
        "ai_connections.json", "bot_ai_sponsors.json", "bot_post_policy.json", "bot_requests.json", "bots.json",
        "community_setup.json", "conversation_bot_workspace.json", "conversation_notes.json", "field_sessions_v1.json",
        "file_offer_policy.json", "forum_extras.json", "job_queue.json", "join-invites-v1.json", "lore_backups.json", "lore_roles.json", "node_registry.json", "owner_handover.json", "service_endpoints.json",
        "staff-password-resets-v1.json", "tailcat/keys.json", "upload_closings.json", "upload_registry.json", "voice_listen_only_speakers.json",
        "voice_policies.json", "volunteer_boosters.json", "web_push.json",
    ];
    std::fs::create_dir_all(s.file("tailcat")).unwrap();
    for name in &names {
        std::fs::write(s.file(name), HALF).unwrap();
    }
    std::fs::write(s.file("blacklist"), "nonsense|a_secret_of_the_file").unwrap();
    names.push("blacklist.txt");
    for who in [s.owner, s.admin] {
        let (status, rules) = s.get("/admin/server-rules", who).await;
        assert_eq!(status, StatusCode::OK);
        let named: Vec<&str> = rules["unreadableFiles"].as_array().unwrap().iter().map(|name| name.as_str().unwrap()).collect();
        let silent: Vec<_> = names.iter().filter(|name| !named.contains(name)).collect();
        assert!(silent.is_empty(), "silent: {silent:?}");
        assert_eq!(named.len(), names.len(), "{named:?}");
        assert!(!rules.to_string().contains("a_secret") && !rules.to_string().contains("hush"));
    }
    assert_eq!(s.get("/admin/server-rules", s.anna).await.0, StatusCode::FORBIDDEN);
}

/// The owner starts the damaged settings again: what they were is kept beside
/// them, every rule stands as strictly as while nothing could be read, and
/// from then on the owner can save.
#[tokio::test]
async fn the_owner_starts_damaged_settings_again() {
    let s = Server::start().await;
    let file = json!({"file": "admin_policies.json"});
    assert_eq!(confirmed(&s, AGAIN, file.clone()).await.0, StatusCode::CONFLICT, "a file that reads is left alone");
    let values = |rules: &Value| -> Vec<(String, Value)> {
        rules["rules"].as_array().unwrap().iter().map(|rule| (rule["id"].as_str().unwrap().to_owned(), rule["value"].clone())).collect()
    };
    for damaged in [HALF, "", "[]"] {
        std::fs::write(s.file("admin_policies.json"), damaged).unwrap();
        let before = s.get("/admin/server-rules", s.owner).await.1;
        assert_eq!(before["startAgainFiles"], json!(["admin_policies.json"]));
        for who in [s.admin, s.anna, s.bot, s.guest] {
            let status = s.call("POST", AGAIN, who, file.clone()).await.0;
            assert!([StatusCode::FORBIDDEN, StatusCode::UNAUTHORIZED].contains(&status), "{status}");
        }
        assert_eq!(s.call("POST", AGAIN, s.owner, file.clone()).await.0, StatusCode::UNAUTHORIZED, "the password is asked again");
        assert_eq!(std::fs::read(s.file("admin_policies.json")).unwrap(), damaged.as_bytes());

        let (status, answer) = confirmed(&s, AGAIN, file.clone()).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert!(kept(s.dir.path(), "admin_policies.json").contains(&damaged.as_bytes().to_vec()));
        let after = s.get("/admin/server-rules", s.owner).await.1;
        assert_eq!(after["unreadableFiles"], json!([]));
        for ((id, before), (_, after)) in values(&before).into_iter().zip(values(&after)) {
            let same = match id.as_str() {
                "join_mode" => after == "closed",
                "guest_access" | "payments" => after == "off",
                _ => after == before,
            };
            assert!(same, "{id}: {before} while it could not be read, {after} now");
        }
        assert!(s.state.bots_paused().await);
        let join = json!({"username": "newcomer", "password": "a-long-made-up-password"});
        assert!(!s.call("POST", "/auth/register", s.guest, join).await.0.is_success());
        // Now the owner can open things again.
        let (status, answer) = confirmed(&s, "/admin/policies/bots_paused", json!({"paused": false})).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert!(!s.state.bots_paused().await);
    }
    assert_eq!(confirmed(&s, AGAIN, json!({"file": "bots.json"})).await.0, StatusCode::NOT_FOUND);
}

/// An empty list of banned people says nothing. Nobody but the owner gets in
/// until the owner, or a comment in the file, says that nobody is banned.
#[tokio::test]
async fn an_empty_ban_list_lets_in_the_owner_only() {
    let first = Server::start().await;
    first.state.get_blacklist().await.unwrap().add_user(first.ben as i64, "spam", None).await.unwrap();
    for empty in ["", " \n\n"] {
        let dir = copy_of(first.dir.path());
        std::fs::write(dir.path().join("blacklist"), empty).unwrap();
        let s = first.on(dir).await;
        for (who, expected) in [(s.owner, true), (s.anna, false), (s.ben, false), (s.admin, false), (s.guest, false)] {
            assert_eq!(s.get("/channels", who).await.0.is_success(), expected, "account {who}");
        }
        let bans = s.state.get_blacklist().await.unwrap();
        // A new ban must not make the list look like a known one.
        assert!(bans.add_user(s.outsider as i64, "spam", None).await.is_err());
        assert_eq!(std::fs::read(s.file("blacklist")).unwrap(), empty.as_bytes());
        let rules = s.get("/admin/server-rules", s.owner).await.1;
        assert_eq!((&rules["unreadableFiles"], &rules["startAgainFiles"]), (&json!(["blacklist.txt"]), &json!(["blacklist.txt"])));

        let word = json!({"file": "blacklist.txt"});
        assert_eq!(s.call("POST", AGAIN, s.owner, word.clone()).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(confirmed(&s, AGAIN, word.clone()).await.0, StatusCode::OK);
        assert!(s.get("/channels", s.anna).await.0.is_success());
        assert_eq!(confirmed(&s, AGAIN, word).await.0, StatusCode::CONFLICT);
        let s = s.after_a_crash().await;
        assert!(s.get("/channels", s.anna).await.0.is_success(), "it holds after a restart");
    }
    // The operator's own way to say it, and a list that was put back meanwhile.
    let dir = copy_of(first.dir.path());
    std::fs::write(dir.path().join("blacklist"), "# nobody is banned\n").unwrap();
    let s = first.on(dir).await;
    assert!(s.get("/channels", s.anna).await.0.is_success());
    let dir = copy_of(first.dir.path());
    let whole = std::fs::read(dir.path().join("blacklist")).unwrap();
    std::fs::write(dir.path().join("blacklist"), "").unwrap();
    let s = first.on(dir).await;
    std::fs::write(s.file("blacklist"), whole).unwrap();
    assert_eq!(confirmed(&s, AGAIN, json!({"file": "blacklist.txt"})).await.0, StatusCode::OK);
    assert!(s.get("/channels", s.anna).await.0.is_success());
    assert!(!s.get("/channels", s.ben).await.0.is_success(), "the list that was put back holds");
}

/// On a new server nobody was banned yet, and somebody has to become the owner.
/// An empty file made beforehand, for a container, means nothing there.
#[tokio::test]
async fn an_empty_ban_list_does_not_stop_a_new_server() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("blacklist"), "").unwrap();
    let state = start(dir.path()).await.unwrap();
    let owner = state.wdb.create_user("owner", None, "registered-test-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);
    for user in [owner as i64, owner as i64 + 1] {
        assert!(state.get_blacklist().await.unwrap().is_user_banned(user).await.is_none());
    }
}

/// A server that configured admins run, without an owner, has bans to lose too.
#[tokio::test]
async fn an_empty_ban_list_lets_nobody_in_without_an_owner() {
    let first = tempfile::tempdir().unwrap();
    let state = start(first.path()).await.unwrap();
    let banned = state.wdb.create_user("banned", None, "registered-test-hash").await.unwrap() as i64;
    state.get_blacklist().await.unwrap().add_user(banned, "spam", None).await.unwrap();
    let dir = copy_of(first.path());
    std::fs::write(dir.path().join("blacklist"), "").unwrap();
    let state = start(dir.path()).await.unwrap();
    assert!(state.get_blacklist().await.unwrap().is_user_banned(banned).await.is_some());
}

/// A timed ban whose end time was cut off reads as one that is over.
#[tokio::test]
async fn a_ban_list_cut_off_in_its_last_line_lets_nobody_in() {
    let s = Server::start().await;
    let until = chrono::Utc::now().timestamp() as u64 + 86_400;
    let ben = s.ben as i64;
    s.state.get_blacklist().await.unwrap().add_user(ben, "spam", Some(until)).await.unwrap();
    let whole = std::fs::read(s.file("blacklist")).unwrap();
    for cut in 1..20 {
        let dir = copy_of(s.dir.path());
        std::fs::write(dir.path().join("blacklist"), &whole[..whole.len() - cut]).unwrap();
        if let Ok(state) = start(dir.path()).await {
            assert!(state.get_blacklist().await.unwrap().is_user_banned(ben).await.is_some(), "cut by {cut}");
        }
    }
    // Somebody's own edit without a line break at the end is fine.
    for ends in ["0", "1700000000"] {
        let dir = copy_of(s.dir.path());
        std::fs::write(dir.path().join("blacklist"), format!("user|{ben}|spam|{ends}")).unwrap();
        assert!(start(dir.path()).await.is_ok(), "{ends}");
    }
}

/// Repaired on the disk while the server runs: it still lets in the owner only,
/// and the page says so.
#[tokio::test]
async fn the_page_names_the_ban_list_for_as_long_as_only_the_owner_gets_in() {
    let first = Server::start().await;
    let dir = copy_of(first.dir.path());
    std::fs::write(dir.path().join("blacklist"), "").unwrap();
    let s = first.on(dir).await;
    std::fs::write(s.file("blacklist"), "# nobody is banned\n").unwrap();
    assert!(!s.get("/channels", s.anna).await.0.is_success());
    let rules = s.get("/admin/server-rules", s.owner).await.1;
    assert_eq!((&rules["unreadableFiles"], &rules["startAgainFiles"]), (&json!(["blacklist.txt"]), &json!(["blacklist.txt"])));
    assert_eq!(confirmed(&s, AGAIN, json!({"file": "blacklist.txt"})).await.0, StatusCode::OK);
    assert!(s.get("/channels", s.anna).await.0.is_success());
}

/// A name a member chose for a device does not move everybody's numbers.
#[tokio::test]
async fn a_members_own_words_do_not_move_the_account_numbers() {
    let s = Server::start().await;
    let device = json!({"endpoint": "https://push.example.org/x", "deviceId": "user-90000", "keys": {"auth": "tBHItJI5svbpez7KI4CCXg",
        "p256dh": "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM"}});
    assert_eq!(s.call("POST", "/push/subscribe", s.anna, device).await.0, StatusCode::OK);
    let s = s.after_a_crash().await;
    assert!(s.state.wdb.create_user("next", None, "registered-test-hash").await.unwrap() < 1000);
}

/// A list in the place of the settings reads as "nothing set", which opens closed rooms.
#[tokio::test]
async fn a_list_in_the_place_of_the_community_rules_is_damage() {
    let s = Server::start().await;
    for text in ["[]", r#"{"channelMinRoles":[]}"#, r#"{"safety":[]}"#, "null"] {
        let dir = copy_of(s.dir.path());
        std::fs::write(dir.path().join("server_center.json"), text).unwrap();
        assert!(start(dir.path()).await.is_err(), "{text}");
    }
    std::fs::write(s.file("voice_policies.json"), "[]").unwrap();
    assert_eq!(s.get("/admin/server-rules", s.owner).await.1["unreadableFiles"], json!(["voice_policies.json"]));
}

#[tokio::test]
async fn a_bot_whose_key_is_not_saved_leaves_no_account() {
    let s = Server::start().await;
    let whole = std::fs::read(s.file("bots.json")).unwrap();
    in_the_way(&s.file("bots.json"));
    let bot = json!({"username": "reader"});
    let (status, answer) = confirmed(&s, "/bot/create", bot.clone()).await;
    assert!(status.is_server_error(), "{status} {answer}");
    assert!(s.state.wdb.get_user_by_username("reader").await.unwrap().is_none(), "the name is still taken");
    std::fs::remove_dir(s.file("bots.json")).unwrap();
    std::fs::write(s.file("bots.json"), whole).unwrap();
    let (status, answer) = confirmed(&s, "/bot/create", bot).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
}

#[tokio::test]
async fn a_push_choice_that_is_not_saved_did_not_happen() {
    let s = Server::start().await;
    in_the_way(&s.file("web_push.json"));
    let before = s.get("/push/preferences", s.anna).await.1;
    let (status, _) = s.call("PUT", "/push/preferences", s.anna, json!({"directMessages": false, "calls": false})).await;
    assert!(!status.is_success());
    assert_eq!(s.get("/push/preferences", s.anna).await.1, before);
}

/// The bytes are here: they are kept and can be fetched, and the answer says
/// that a restart may still forget them.
#[tokio::test]
async fn a_file_is_kept_when_the_list_of_files_cannot_be_saved() {
    let s = Server::start().await;
    let store = |bytes: &'static str| {
        let request = Request::post("/blobs/upload?originalName=a.txt").header("authorization", format!("Bearer {}", s.token(s.anna)))
            .body(Body::from(bytes)).unwrap();
        let app = s.app.clone();
        async move {
            let answer = app.oneshot(request).await.unwrap();
            assert_eq!(answer.status(), StatusCode::OK);
            serde_json::from_slice::<Value>(&to_bytes(answer.into_body(), 65536).await.unwrap()).unwrap()
        }
    };
    assert_eq!(store("one").await["notSaved"], Value::Null);
    in_the_way(&s.file("blob_registry.json"));
    let file = store("two").await;
    assert_eq!(file["notSaved"], true);
    let hash = file["hash"].as_str().unwrap();
    assert_eq!(s.get(&format!("/blobs/{hash}"), s.anna).await, (StatusCode::OK, json!("two")));
    std::fs::remove_dir(s.file("blob_registry.json")).unwrap();
    // The next save that works brings both into the list.
    assert_eq!(store("three").await["notSaved"], Value::Null);
    let s = s.after_a_crash().await;
    assert_eq!(s.get(&format!("/blobs/{hash}"), s.anna).await.0, StatusCode::OK);
}

/// A call goes on; its answer says what a restart would forget.
#[tokio::test]
async fn a_call_room_that_cannot_be_saved_says_so() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    in_the_way(&s.file("media_rooms.json"));
    let (status, room) = s.call("POST", "/media/rooms", s.anna, json!({"channelId": dm, "maxParticipants": 2})).await;
    assert_eq!(status, StatusCode::OK, "{room}");
    assert_eq!(room["notSaved"], true, "{room}");
}

/// Both files are written again right after the start, so what was in them is
/// put aside first.
#[tokio::test]
async fn a_damaged_queue_or_push_file_is_kept_aside() {
    let s = Server::start().await;
    for damaged in [&b"{ half"[..], b"[]", b"\xff\xfe\x00", b""] {
        let dir = copy_of(s.dir.path());
        for name in ["job_queue.json", "web_push.json"] {
            std::fs::write(dir.path().join(name), damaged).unwrap();
        }
        let s = s.on(dir).await;
        for name in ["job_queue.json", "web_push.json"] {
            assert_eq!(kept(s.dir.path(), name), [damaged], "{name}");
        }
        let (status, _) = s.call("PUT", "/push/preferences", s.anna, json!({"calls": false})).await;
        assert!(status.is_success());
    }
    // What cannot even be put aside is never written over.
    let dir = copy_of(s.dir.path());
    let _ = std::fs::remove_file(dir.path().join("web_push.json"));
    let s = s.on(dir).await;
    assert!(s.file("web_push.json").is_file(), "a missing file is a first start");
}

/// Only the database is put back from an older copy. Numbers that the newer
/// files beside it name are not given to other people.
#[tokio::test]
async fn an_account_number_that_a_file_names_is_not_given_out_again() {
    let s = Server::start().await;
    let old = copy_of(s.dir.path());
    let banned = s.state.wdb.create_user("banned-later", None, "registered-test-hash").await.unwrap();
    let bot = s.state.wdb.create_user("bot-later", None, "registered-test-hash").await.unwrap();
    s.state.get_blacklist().await.unwrap().add_user(banned as i64, "spam", None).await.unwrap();
    s.state.bot_registry.create(bot).await.unwrap();
    for name in ["blacklist", "bots.json"] {
        std::fs::copy(s.file(name), old.path().join(name)).unwrap();
    }
    let s = s.on(old).await;
    assert!(s.state.wdb.get_user(banned).await.unwrap().is_none());
    for name in ["new-one", "new-two", "new-three"] {
        let id = s.state.wdb.create_user(name, None, "registered-test-hash").await.unwrap();
        assert!(id > bot, "{name} got {id}; the files name accounts up to {bot}");
    }
    let s = s.after_a_crash().await;
    assert!(s.state.wdb.create_user("new-four", None, "registered-test-hash").await.unwrap() > bot);
}

#[tokio::test]
async fn readyz_does_not_tell_strangers_the_words_of_a_storage_error() {
    let s = Server::start().await;
    s.state.wdb.engine().change_tables(|state| state.insert("users", "junk", "junk")).await.unwrap();
    let error = s.state.wdb.list_users().await.expect_err("the row is damaged").to_string();
    let mut request = Request::get("/readyz").body(Body::empty()).unwrap();
    request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001))));
    let answer = build_app_router(s.state.clone()).oneshot(request).await.unwrap();
    assert_eq!(answer.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = String::from_utf8(to_bytes(answer.into_body(), 65536).await.unwrap().to_vec()).unwrap();
    assert!(!body.contains(&error) && !body.contains("reason"), "{body}");
    assert!(body.contains("not_ready"));
}

/// A request of the live connection whose last byte never comes: a live backup
/// does not wait for it, and what does come during the backup waits for its end.
#[tokio::test(flavor = "multi_thread")]
async fn a_backup_does_not_wait_for_an_unfinished_live_request() {
    let s = Server::start().await;
    let app = build_app_router(s.state.clone());
    let send = |method: &str, path: String, body: Body| {
        let mut request = Request::builder().method(method).uri(path).header("content-type", "text/plain;charset=UTF-8").body(body).unwrap();
        request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001))));
        let app = app.clone();
        async move { String::from_utf8(to_bytes(app.oneshot(request).await.unwrap().into_body(), 1 << 20).await.unwrap().to_vec()).unwrap() }
    };
    let open = send("GET", "/socket.io/?EIO=4&transport=polling".into(), Body::empty()).await;
    let sid = serde_json::from_str::<Value>(open.strip_prefix('0').unwrap()).unwrap()["sid"].as_str().unwrap().to_owned();
    let first = format!("40{}\u{1e}42[", json!({"token": s.token(s.anna)}));
    let (bytes, rest) = tokio::sync::mpsc::unbounded_channel::<&'static str>();
    let rest = futures::stream::unfold(rest, |mut rest| async move { Some((Ok::<_, std::io::Error>(rest.recv().await?.to_owned()), rest)) });
    let body = Body::from_stream(futures::stream::once(async move { Ok(first) }).chain(rest));
    let slow = tokio::spawn(send("POST", format!("/socket.io/?EIO=4&transport=polling&sid={sid}"), body));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let backup = tokio::time::timeout(Duration::from_secs(2), s.state.instance_operations.quiesce()).await
        .expect("the backup waits for the request").unwrap();
    bytes.send(r#""typing",{}]"#).unwrap();
    drop(bytes);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!slow.is_finished(), "it went on during the backup");
    drop(backup);
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), slow).await.unwrap().unwrap(), "ok");
}

/// A file that closed something and is gone does not open it again. A server that
/// never had it, and one without the list of what it had, start as ever.
#[tokio::test]
async fn a_missing_file_opens_nothing_that_was_closed() {
    let first = Server::start().await;
    first.state.get_blacklist().await.unwrap().add_user(first.ben as i64, "spam", None).await.unwrap();
    for (name, text) in [("server_center.json", r#"{"channelMinRoles":{"ch_staff":"admin"}}"#), ("ai_spaces.json", "{}"), ("voice_policies.json", "{}")] {
        std::fs::write(first.file(name), text).unwrap();
    }
    // The next start sees them all; a list from then on says so.
    let had = first.after_a_crash().await;
    times_in_the_file(&had, r#"{"channels":{"ch_staff":"1h"}}"#).await;
    for name in ["server_center.json", TIMES, DELETED, ENCRYPTION] {
        let dir = copy_of(had.dir.path());
        std::fs::remove_file(dir.path().join(name)).unwrap();
        let s = had.on(dir).await;
        assert!(s.get("/channels", s.owner).await.0.is_success(), "{name}: the owner is let in");
        assert!(!s.get("/channels", s.anna).await.0.is_success(), "{name}: nobody else is");
        let rules = s.get("/admin/server-rules", s.owner).await.1;
        assert_eq!((&rules["unreadableFiles"], &rules["startAgainFiles"]), (&json!([name]), &json!([name])));
        // It waits over a restart, also when the server wrote a new one meanwhile.
        if name == "server_center.json" {
            let rules = json!({"text": "Be kind", "requireAckBeforePosting": false, "materialChange": false});
            assert_eq!(s.call("PUT", "/server-center/rules", s.owner, rules).await.0, StatusCode::OK);
        }
        let s = s.after_a_crash().await;
        assert!(!s.get("/channels", s.anna).await.0.is_success(), "{name}");
        let word = json!({"file": name});
        assert_eq!(s.call("POST", AGAIN, s.admin, word.clone()).await.0.is_success(), false);
        assert_eq!(s.call("POST", AGAIN, s.owner, word.clone()).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(confirmed(&s, AGAIN, word).await.0, StatusCode::OK);
        assert!(s.get("/channels", s.anna).await.0.is_success());
        assert!(!s.get("/channels", s.ben).await.0.is_success(), "the ban list holds");
        let s = s.after_a_crash().await;
        assert!(s.get("/channels", s.anna).await.0.is_success(), "{name}: said once");
        // Put back while the server was stopped: nothing to ask.
        let dir = copy_of(had.dir.path());
        std::fs::remove_file(dir.path().join(name)).unwrap();
        let s = had.on(dir).await;
        let dir = copy_of(s.dir.path());
        std::fs::copy(had.file(name), dir.path().join(name)).unwrap();
        let s = had.on(dir).await;
        assert!(s.get("/channels", s.anna).await.0.is_success(), "{name}: put back");
        assert_eq!(s.state.wdb.keep_times("ch_staff").unwrap().label(), "1h");
    }
    // These take the strict side of a damaged file.
    for name in ["admin_policies.json", "ai_spaces.json", "voice_policies.json", "blacklist.txt"] {
        let dir = copy_of(had.dir.path());
        std::fs::remove_file(dir.path().join(if name == "blacklist.txt" { "blacklist" } else { name })).unwrap();
        let state = start(dir.path()).await.unwrap();
        assert_eq!(wabi_server::small_files::damaged(&state).await, [name]);
        assert!(state.get_blacklist().await.unwrap().is_user_banned(had.ben as i64).await.is_some());
    }
    // Without the list: as before.
    let dir = copy_of(had.dir.path());
    for name in ["seen_files.json", "server_center.json"] {
        std::fs::remove_file(dir.path().join(name)).unwrap();
    }
    assert!(had.on(dir).await.get("/channels", had.anna).await.0.is_success());
}

/// A server that had `name` with `text` in it, and starts without it.
async fn without(name: &str, text: &str, before: impl AsyncFnOnce(&Server)) -> Server {
    let s = Server::start().await;
    std::fs::write(s.file(name), text).unwrap();
    before(&s).await;
    let s = s.after_a_crash().await;
    let dir = copy_of(s.dir.path());
    std::fs::remove_file(dir.path().join(name)).unwrap();
    s.on(dir).await
}

async fn sign_up(s: &Server, path: &str, body: Value) -> StatusCode {
    let mut request = Request::post(path).header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
    request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 4000))));
    s.app.clone().oneshot(request).await.unwrap().status()
}

/// Until the file is back or the owner has spoken nobody knows how long a room
/// keeps its messages, so none is deleted for its age. A time that the owner gives a
/// room meanwhile counts for all of its messages.
#[tokio::test]
async fn no_message_is_deleted_while_the_list_of_times_is_missing() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("kept", wabidb::domain::ChannelKind::Text, s.owner, false).await.unwrap();
    times_in_the_file(&s, &json!({"channels": {&room: "forever"}}).to_string()).await;
    let before = s.state.wdb.send_message(&room, s.owner, "keep me", false, &[]).await.unwrap();
    let dir = copy_of(s.dir.path());
    std::fs::remove_file(dir.path().join(TIMES)).unwrap();
    let s = s.on(dir).await;
    let message = s.state.wdb.send_message(&room, s.owner, "keep me", false, &[]).await.unwrap();
    let in_two_days = chrono::Utc::now().timestamp_micros() + 2 * 86_400_000_000;
    let sweep = async || wabi_server::api::retention_policy::sweep(&s.state, None, in_two_days, &mut Default::default()).await.unwrap();
    let there = async |id: &str| !s.state.wdb.get_message_typed(id).await.unwrap().unwrap().is_deleted;
    assert_eq!(sweep().await, 0);
    assert!(there(&message).await);
    let saved = s.state.wdb.create_channel("saved", wabidb::domain::ChannelKind::Text, s.owner, false).await.unwrap();
    let old = s.state.wdb.send_message(&saved, s.owner, "keep me", false, &[]).await.unwrap();
    let forever = json!({"retention": "forever"});
    assert_eq!(s.call("PUT", &format!("/channels/{saved}/retention"), s.owner, forever).await.0, StatusCode::OK);
    assert_eq!(confirmed(&s, AGAIN, json!({"file": TIMES})).await.0, StatusCode::OK);
    // Without a word from anybody a room keeps its messages for a day.
    assert_eq!(sweep().await, 2);
    assert!(!there(&message).await && !there(&before).await);
    assert!(there(&old).await);
    assert_eq!(s.call("PUT", &format!("/channels/{room}/retention"), s.owner, json!({"retention": "5s"})).await.0, StatusCode::OK);
}

/// `times_in_the_file` as a version left it that did not have the times in the database,
/// and waited for its lost file: the new file is its own.
async fn times_from_an_older_version_that_waits(s: &Server, text: &str) {
    times_in_the_file(s, text).await;
    std::fs::write(s.file("seen_files.json"), json!({"seen": [TIMES], "waiting": {TIMES: true}}).to_string()).unwrap();
}

/// The owner gave the rooms their times again in an older version, updated the server and
/// then said "Go on without it". What they had said holds, also for the older messages:
/// that the rooms kept them for a day until then nobody had said.
#[tokio::test]
async fn times_given_before_the_update_hold_when_the_server_goes_on() {
    let s = Server::start().await;
    let room = async |name: &str| s.state.wdb.create_channel(name, wabidb::domain::ChannelKind::Text, s.owner, false).await.unwrap();
    let (kept, short, unnamed) = (room("kept").await, room("short").await, room("unnamed").await);
    times_from_an_older_version_that_waits(&s, "{}").await;
    let say = async |s: &Server, room: &str| s.state.wdb.send_message(room, s.owner, "keep me", false, &[]).await.unwrap();
    let old = [say(&s, &kept).await, say(&s, &short).await, say(&s, &unnamed).await];
    let then = chrono::Utc::now().timestamp_micros();
    let times = |label: &str| json!([{"fromMicros": 0, "label": "24h"}, {"fromMicros": then, "label": label}]);
    let file = json!({"channels": {&kept: "forever", &short: "5s"}, "epochs": {&kept: times("forever"), &short: times("5s")}}).to_string();
    std::fs::write(s.file(TIMES), &file).unwrap();
    let s = s.after_a_crash().await;
    let new = say(&s, &kept).await;
    let sweep = async |s: &Server, hours: i64| {
        let at = chrono::Utc::now().timestamp_micros() + hours * 3_600_000_000;
        wabi_server::api::retention_policy::sweep(&s.state, None, at, &mut Default::default()).await.unwrap()
    };
    let there = async |s: &Server, id: &str| !s.state.wdb.get_message_typed(id).await.unwrap().unwrap().is_deleted;
    assert_eq!(sweep(&s, 48).await, 0, "still waiting");
    assert!(!s.get("/channels", s.anna).await.0.is_success());

    // A file that nobody can read is no word of the owner that there were no times.
    std::fs::write(s.file(TIMES), &file[..file.len() / 2]).unwrap();
    let (status, told) = confirmed(&s, AGAIN, json!({"file": TIMES})).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(told["error"].as_str().unwrap().contains("cannot be read"), "{told}");
    assert_eq!(sweep(&s, 48).await, 0);
    assert!(!s.get("/channels", s.anna).await.0.is_success(), "still waiting");

    std::fs::write(s.file(TIMES), &file).unwrap();
    assert_eq!(confirmed(&s, AGAIN, json!({"file": TIMES})).await.0, StatusCode::OK);
    assert!(s.get("/channels", s.anna).await.0.is_success());
    assert_eq!(sweep(&s, 1).await, 0, "a day for what was written before the 5 seconds");
    assert_eq!(sweep(&s, 48).await, 2);
    for (id, stays) in old.iter().zip([true, false, false]).chain([(&new, true)]) {
        assert_eq!(there(&s, id).await, stays);
    }
    let s = s.after_a_crash().await;
    assert!(s.get("/channels", s.anna).await.0.is_success(), "said once");
    assert_eq!(s.state.wdb.keep_times(&kept).unwrap().label(), "forever");
}

/// What the owner puts back while the server runs is read at the next start, and not
/// thrown away when they choose "Go on without it" instead.
#[tokio::test]
async fn a_list_of_times_put_back_while_the_server_runs_is_read_at_the_next_start() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("kept", wabidb::domain::ChannelKind::Text, s.owner, false).await.unwrap();
    let file = json!({"channels": {&room: "forever"}}).to_string();
    times_in_the_file(&s, &file).await;
    std::fs::remove_file(s.file(TIMES)).unwrap();
    let s = s.after_a_crash().await;
    std::fs::write(s.file(TIMES), &file).unwrap();
    let (status, told) = confirmed(&s, AGAIN, json!({"file": TIMES})).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(told["error"].as_str().unwrap().contains("Restart the server"), "{told}");
    let s = s.after_a_crash().await;
    assert!(s.get("/channels", s.anna).await.0.is_success());
    assert_eq!(s.state.wdb.keep_times(&room).unwrap().label(), "forever");
}

/// Once the times are in the database nobody misses the file. A database that does not
/// have them, because somebody went back, still needs it; so does an older version, which
/// has the same list of files.
#[tokio::test]
async fn a_list_of_times_that_was_taken_over_is_only_missed_when_the_database_does_not_have_it() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("kept", wabidb::domain::ChannelKind::Text, s.owner, false).await.unwrap();
    let file = json!({"channels": {&room: "forever"}}).to_string();
    times_in_the_file(&s, &file).await;
    let s = s.after_a_crash().await;
    assert!(s.state.seen_files.was_read(TIMES));
    std::fs::remove_file(s.file(TIMES)).unwrap();
    let s = s.after_a_crash().await;
    assert!(s.get("/channels", s.anna).await.0.is_success());
    assert_eq!(s.state.wdb.keep_times(&room).unwrap().label(), "forever");
    let names: Value = serde_json::from_slice(&std::fs::read(s.file("seen_files.json")).unwrap()).unwrap();
    assert!(names["seen"].as_array().unwrap().contains(&json!(TIMES)), "an older version waits for it: {names}");

    s.state.wdb.engine().change_tables(|tables| tables.clear_table("keep_times")).await.unwrap();
    let s = s.after_a_crash().await;
    assert!(!s.get("/channels", s.anna).await.0.is_success());
    assert_eq!(s.get("/admin/server-rules", s.owner).await.1["startAgainFiles"], json!([TIMES]));
    assert_eq!(confirmed(&s, AGAIN, json!({"file": TIMES})).await.0, StatusCode::OK);
    let s = s.after_a_crash().await;
    assert!(s.get("/channels", s.anna).await.0.is_success(), "said once");

    // The file turns up after that, which is too late: nothing of it is in the database.
    std::fs::write(s.file(TIMES), file).unwrap();
    let s = s.after_a_crash().await;
    assert_ne!(s.state.wdb.keep_times(&room).unwrap().label(), "forever");
    assert!(!s.state.seen_files.was_read(TIMES));
}

/// Two more files went the same way. The versions before do not wait for them, and with such
/// a name in the list they would let nobody in but the owner, with no way to end that.
#[tokio::test]
async fn the_other_files_that_moved_are_waited_for_by_this_version_only() {
    for (name, text) in [NOBODY_DELETED, NO_ENCRYPTION] {
        let s = Server::start().await;
        let older_database = async |s: &Server| s.state.wdb.engine().change_tables(|tables| tables.clear_table("server_notes")).await.unwrap();
        older_database(&s).await;
        std::fs::write(s.file(name), text).unwrap();
        let s = s.after_a_crash().await;
        let list: Value = serde_json::from_slice(&std::fs::read(s.file("seen_files.json")).unwrap()).unwrap();
        assert!(!list["seen"].as_array().unwrap().contains(&json!(name)), "{list}");

        older_database(&s).await;
        std::fs::remove_file(s.file(name)).unwrap();
        let s = s.after_a_crash().await;
        let nobody_comes_in = async |s: &Server| !s.get("/channels", s.anna).await.0.is_success();
        assert!(nobody_comes_in(&s).await, "{name}");
        assert_eq!(s.get("/admin/server-rules", s.owner).await.1["startAgainFiles"], json!([name]));
        let list: Value = serde_json::from_slice(&std::fs::read(s.file("seen_files.json")).unwrap()).unwrap();
        assert_eq!((&list["waiting"], &list["also_waiting"]), (&json!({}), &json!({name: false})), "{list}");

        // The owner wanted to go on, and that could not be saved. There is a new file by now.
        std::fs::write(s.file("seen_files.json"), json!({"also_waiting": {name: true}}).to_string()).unwrap();
        let s = s.after_a_crash().await;
        std::fs::write(s.file(name), &text[..text.len() / 2]).unwrap();
        let (status, told) = confirmed(&s, AGAIN, json!({"file": name})).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(told["error"].as_str().unwrap().contains("cannot be read"), "{told}");
        assert!(nobody_comes_in(&s).await, "{name}: still waiting");
        std::fs::write(s.file(name), text).unwrap();
        assert_eq!(confirmed(&s, AGAIN, json!({"file": name})).await.0, StatusCode::OK, "{name}");
        assert!(!nobody_comes_in(&s).await && !nobody_comes_in(&s.after_a_crash().await).await, "{name}: said once");
    }
}

/// The disk spoiled the newest message of two rooms, so that nobody can read it. The rooms
/// are not empty all the same: older messages are there to load, and who deletes everything
/// has everything deleted.
#[tokio::test]
async fn a_damaged_message_does_not_make_a_room_look_empty() {
    use wabidb::projections::messages::MessagesProjection;
    let s = Server::start().await;
    let hall = s.state.wdb.create_channel("hall", wabidb::domain::ChannelKind::Text, s.owner, false).await.unwrap();
    let dm = s.dm(s.anna, s.ben).await;
    for n in 0..52 {
        s.say(&hall, s.owner, &format!("message {n}")).await;
    }
    s.say(&dm, s.ben, "one").await;
    s.say(&dm, s.anna, "two").await;
    let dir = copy_of(s.dir.path());
    let database = rusqlite::Connection::open(dir.path().join("wabidb/wabi.sqlite3")).unwrap();
    let damage = "UPDATE messages SET rest = 'x' WHERE n IN (SELECT max(n) FROM messages GROUP BY n >> 34)";
    assert_eq!(database.execute(damage, []).unwrap(), 2);
    drop(database);
    let s = s.on(dir).await;

    let mut owner = s.socket(s.owner).await;
    owner.emit("join-channel", json!(hall)).await;
    let (_, seen) = owner.first(&["channel-messages"]).await;
    assert_eq!((seen["messages"].as_array().unwrap().len(), &seen["hasMore"]), (50, &json!(true)));
    let stored = |room: &str| MessagesProjection::last_made(s.state.wdb.engine().projection_state(), room).unwrap();
    assert!(stored(&hall).is_some() && stored(&dm).is_some());
    let (said, answer) = owner.ask("clear-channel-messages", json!({"channelId": hall}), &["channel-messages-cleared", "clear-channel-error"]).await;
    assert_eq!(said, "channel-messages-cleared", "{answer}");
    for person in [s.anna, s.ben] {
        let (said, answer) = s.socket(person).await.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
        assert_eq!(said, "dm-deleted", "{answer}");
    }
    assert_eq!([stored(&hall), stored(&dm)], [None, None]);
}

/// Files that opened only for people who are signed in still do.
#[tokio::test]
async fn a_missing_upload_links_file_opens_no_plain_link() {
    let s = without("upload_links.json", r#"{"plainLinksWork":false}"#, async |s| {
        assert!(s.state.upload_links.policy().plain_links_work, "written behind its back");
    }).await;
    assert!(!s.state.upload_links.policy().plain_links_work);
    assert_eq!(wabi_server::small_files::damaged(&s.state).await, ["upload_links.json"]);
}

/// Raid mode is in the file that is gone. And what the server saves meanwhile is
/// not the old file, also when it stops right after the save.
#[tokio::test]
async fn nobody_joins_while_a_file_is_missing_and_a_save_does_not_end_the_wait() {
    let policy = r#"{"auth_policy":{"mode":"open","allowRegister":true,"allowGuest":true}}"#;
    let s = without("server_center.json", r#"{"channelMinRoles":{"ch_staff":"admin"}}"#, async |s| std::fs::write(s.file("admin_policies.json"), policy).unwrap()).await;
    let new = json!({"username": "carla", "password": "a-long-enough-pass-1"});
    assert_eq!(sign_up(&s, "/auth/register", new.clone()).await, StatusCode::FORBIDDEN);
    assert_eq!(sign_up(&s, "/auth/guest", json!({"username": "visitor"})).await, StatusCode::FORBIDDEN);

    let rules = json!({"text": "Be kind", "requireAckBeforePosting": false, "materialChange": false});
    assert_eq!(s.call("PUT", "/server-center/rules", s.owner, rules).await.0, StatusCode::OK);
    assert!(s.file("server_center.json").exists());
    let s = s.after_a_crash().await;
    assert!(!s.get("/channels", s.anna).await.0.is_success(), "still waiting");
    assert_eq!(confirmed(&s, AGAIN, json!({"file": "server_center.json"})).await.0, StatusCode::OK);
    assert!(s.get("/channels", s.anna).await.0.is_success());
    assert!(sign_up(&s, "/auth/register", new).await.is_success());
}

/// The server has not read it, so it neither goes on without it nor writes over it.
#[tokio::test]
async fn a_file_put_back_while_the_server_runs_is_not_written_over() {
    let old = r#"{"channelMinRoles":{"ch_staff":"admin"}}"#;
    let s = without("server_center.json", old, async |_| {}).await;
    std::fs::write(s.file("server_center.json"), old).unwrap();
    let rules = json!({"text": "Be kind", "requireAckBeforePosting": false, "materialChange": false});
    assert_eq!(s.call("PUT", "/server-center/rules", s.owner, rules).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let (status, told) = confirmed(&s, AGAIN, json!({"file": "server_center.json"})).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(told["error"].as_str().unwrap().contains("Restart the server"), "the owner is told what to do, not only the log: {told}");
    assert_eq!(std::fs::read_to_string(s.file("server_center.json")).unwrap(), old);
    assert!(!s.get("/channels", s.anna).await.0.is_success());
    assert!(s.after_a_crash().await.get("/channels", s.anna).await.0.is_success(), "read at the start");
}

/// The strict file could not be put in the place of the missing one, on a full
/// disk for example. The owner can end that wait too.
#[tokio::test]
async fn the_owner_can_end_every_wait() {
    for name in ["admin_policies.json", "ai_spaces.json", "upload_links.json", "blacklist.txt"] {
        let s = Server::start().await;
        std::fs::write(s.file("seen_files.json"), json!({"seen": [name], "waiting": {name: false}}).to_string()).unwrap();
        // There again, but who wrote it nobody knows.
        std::fs::write(s.file(if name == "blacklist.txt" { "blacklist" } else { name }), if name == "blacklist.txt" { "# new\n" } else { "{}" }).unwrap();
        let s = s.after_a_crash().await;
        assert!(!s.get("/channels", s.anna).await.0.is_success(), "{name}");
        assert_eq!(s.get("/admin/server-rules", s.owner).await.1["startAgainFiles"], json!([name]));
        assert!(!s.state.upload_links.policy().plain_links_work || name != "upload_links.json");
        assert_eq!(confirmed(&s, AGAIN, json!({"file": name})).await.0, StatusCode::OK, "{name}");
        assert!(s.get("/channels", s.anna).await.0.is_success(), "{name}");
        assert!(s.after_a_crash().await.get("/channels", s.anna).await.0.is_success(), "{name}: said once");
    }
    // Not even an empty one was written meanwhile.
    let s = Server::start().await;
    s.state.seen_files.note();
    let s = s.after_a_crash().await;
    std::fs::write(s.file("seen_files.json"), r#"{"waiting":{"admin_policies.json":false}}"#).unwrap();
    let s = s.after_a_crash().await;
    assert_eq!(confirmed(&s, AGAIN, json!({"file": "admin_policies.json"})).await.0, StatusCode::OK);
    assert!(s.get("/channels", s.anna).await.0.is_success());
}

/// While the server waits for a missing file everybody but the owner is held out like
/// somebody banned. The owner who hands it over then is told the true reason.
#[tokio::test]
async fn a_handover_while_a_file_is_missing_says_what_to_see_to() {
    let s = without("server_center.json", r#"{"channelMinRoles":{"ch_staff":"admin"}}"#, async |_| {}).await;
    let (status, told) = confirmed(&s, "/admin/transfer-ownership", json!({"userId": s.anna})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{told}");
    assert!(told["error"].as_str().unwrap().contains("Rules overview"), "{told}");
    assert_eq!(confirmed(&s, AGAIN, json!({"file": "server_center.json"})).await.0, StatusCode::OK);
    let (status, told) = confirmed(&s, "/admin/transfer-ownership", json!({"userId": s.anna})).await;
    assert_eq!(status, StatusCode::OK, "{told}");
}
