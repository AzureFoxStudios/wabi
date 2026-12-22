//! Who may mark a room a human space or an AI space, what is recorded, and
//! what happens while the marks cannot be read. All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::http::StatusCode;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const SWITCH: &str = "/admin/policies/ai_space_marking";
const CHANGES: &str = "/server-center/ai-spaces-changes";
const DEFAULT: &str = "/server-center/ai-spaces-default";
const RESET: &str = "/server-center/ai-spaces/reset";

fn path(room: &str) -> String {
    format!("/server-center/ai-spaces/{room}")
}

#[tokio::test]
async fn admins_may_mark_switch_is_owner_only() {
    let s = Server::start().await;
    let (owner, admin) = (s.bearer(s.owner), s.bearer(s.admin));
    assert!(s.state.admins_may_mark_ai_spaces().await, "on while nothing is saved");
    let (status, body) = s.get(SWITCH, &admin).await;
    assert_eq!((status, &body["config"]), (StatusCode::OK, &json!({"adminsMayMark": true})));

    for credential in [&admin, &s.bearer(s.member), &s.bot_key] {
        let (status, _) = s.call("POST", SWITCH, credential, json!({"adminsMayMark": false})).await;
        assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{status}");
    }
    assert!(!s.dir.path().join("admin_policies.json").exists());
    for bad in [json!({}), json!({"adminsMayMark": "no"}), json!({"adminsMayMark": false, "changedBy": 1})] {
        assert_eq!(s.call("POST", SWITCH, &owner, bad).await.0, StatusCode::BAD_REQUEST);
    }
    let (status, body) = s.call("POST", SWITCH, &owner, json!({"adminsMayMark": false})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["config"]["changedBy"], json!(s.owner));
    assert!(!s.state.admins_may_mark_ai_spaces().await);

    let file = s.dir.path().join("admin_policies.json");
    for (text, expected) in [
        ("{broken", false),
        ("[]", false),
        (r#"{"ai_space_marking": true}"#, false),
        (r#"{"ai_space_marking": {}}"#, false),
        (r#"{"ai_space_marking": {"adminsMayMark": "true"}}"#, false),
        (r#"{"ai_space_marking": {"adminsMayMark": true}}"#, true),
        (r#"{"other": 1}"#, true),
    ] {
        std::fs::write(&file, text).unwrap();
        assert_eq!(s.state.admins_may_mark_ai_spaces().await, expected, "{text}");
    }
}

#[tokio::test]
async fn an_admin_marks_a_room_and_marks_it_back_until_the_owner_says_no() {
    let s = Server::start().await;
    let room = s.room("general", ChannelKind::Text).await;
    let admin = s.bearer(s.admin);
    for mode in ["human", "ai"] {
        let (status, body) = s.call("PUT", &path(&room), &admin, json!({"mode": mode})).await;
        assert_eq!((status, &body["effective"]), (StatusCode::OK, &json!(mode)), "{body}");
        let (_, seen) = s.get(&path(&room), &s.bearer(s.member)).await;
        assert_eq!((&seen["effective"], &seen["mode"]), (&json!(mode), &json!(mode)));
        assert_eq!((&seen["follows"], &seen["followsRoom"]), (&json!("ai"), &json!(false)));
        assert_eq!(seen["bots"], json!([{"userId": s.bot, "username": "helper-bot"}]));
    }
    s.call("POST", SWITCH, &s.bearer(s.owner), json!({"adminsMayMark": false})).await;
    let (status, _) = s.call("PUT", &path(&room), &admin, json!({"mode": "human"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(s.mark(&room, json!("human")).await["effective"], "human", "the owner always may");
    assert_eq!(s.mark(&room, json!(null)).await["effective"], "ai");
}

#[tokio::test]
async fn everyone_else_is_refused_and_the_body_must_say_what_it_wants() {
    let s = Server::start().await;
    let room = s.room("general", ChannelKind::Text).await;
    for credential in [s.bearer(s.moderator), s.bearer(s.member), s.bot_key.clone()] {
        for (method, target, body) in [
            ("PUT", path(&room), json!({"mode": "human"})),
            ("PUT", DEFAULT.into(), json!({"mode": "human"})),
            ("POST", RESET.into(), json!(null)),
            ("GET", CHANGES.into(), json!(null)),
            ("GET", "/server-center/ai-spaces".into(), json!(null)),
        ] {
            let (status, _) = s.call(method, &target, &credential, body).await;
            assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{method} {target}: {status}");
        }
    }
    let admin = s.bearer(s.admin);
    assert_eq!(s.call("PUT", DEFAULT, &admin, json!({"mode": "human"})).await.0, StatusCode::FORBIDDEN);
    assert_eq!(s.call("POST", RESET, &admin, json!(null)).await.0, StatusCode::FORBIDDEN);
    for bad in [json!({}), json!({"mode": "robots"}), json!({"mode": "ai", "since": 0})] {
        let (status, _) = s.call("PUT", &path(&room), &s.bearer(s.owner), bad.clone()).await;
        assert!(status.is_client_error(), "{bad}: {status}");
    }
    assert!(!s.dir.path().join("ai_spaces.json").exists(), "nothing was written");
}

#[tokio::test]
async fn private_chats_folders_and_the_welcome_room_are_never_marked() {
    let s = Server::start().await;
    let owner = s.bearer(s.owner);
    let mut answers = Vec::new();
    for kind in [ChannelKind::Dm, ChannelKind::GroupDm, ChannelKind::Category, ChannelKind::Reception] {
        let room = s.room("not-a-room", kind).await;
        answers.push(s.call("PUT", &path(&room), &owner, json!({"mode": "human"})).await);
    }
    answers.push(s.call("PUT", &path("dm-998-999"), &owner, json!({"mode": "human"})).await);
    for answer in &answers {
        assert_eq!(answer.0, StatusCode::BAD_REQUEST);
        assert_eq!(answer.1, answers[0].1, "a missing DM answers like an existing one");
    }
    let (status, _) = s.call("PUT", &path("ch_missing"), &owner, json!({"mode": "human"})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn every_change_names_who_made_it_for_the_owner_and_admins() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("no bot here", ChannelKind::Text, s.owner, false).await.unwrap();
    let (status, body) = s.call("PUT", &path(&room), &s.bearer(s.admin), json!({"mode": "human"})).await;
    assert_eq!((status, &body["changedBots"]), (StatusCode::OK, &json!([])));
    s.call("PUT", DEFAULT, &s.bearer(s.owner), json!({"mode": "human"})).await;
    for reader in [s.owner, s.admin] {
        let (status, body) = s.get(CHANGES, &s.bearer(reader)).await;
        assert_eq!(status, StatusCode::OK);
        let changes = body["changes"].as_array().unwrap();
        assert_eq!(changes.len(), 2);
        assert_eq!((&changes[0]["target"], &changes[0]["actor"]), (&json!("*default*"), &json!(s.owner)));
        assert_eq!((&changes[1]["target"], &changes[1]["actor"]), (&json!(room), &json!(s.admin)));
        assert_eq!(changes[1]["mode"], "human");
    }
}

#[tokio::test]
async fn a_bot_in_the_room_is_listed_and_gets_one_log_line_with_the_actor() {
    let s = Server::start().await;
    let room = s.room("general", ChannelKind::Text).await;
    let (_, body) = s.call("PUT", &path(&room), &s.bearer(s.admin), json!({"mode": "human"})).await;
    assert_eq!(body["changedBots"], json!([{"userId": s.bot, "username": "helper-bot"}]));
    // The same mark again changes nothing, so it logs nothing.
    let (_, body) = s.call("PUT", &path(&room), &s.bearer(s.admin), json!({"mode": "human"})).await;
    assert_eq!(body["changedBots"], json!([]));
    let (_, log) = s.get(&format!("/bot/audit?botUserId={}", s.bot), &s.bearer(s.owner)).await;
    let lines: Vec<&Value> = log["entries"].as_array().unwrap().iter()
        .filter(|entry| entry["event"].as_str().unwrap().starts_with("ai_space")).collect();
    assert_eq!(lines.len(), 1, "{log}");
    assert_eq!((&lines[0]["event"], &lines[0]["channelId"]), (&json!("ai_space_closed"), &json!(room)));
    assert_eq!(lines[0]["actorUserId"], json!(s.admin));
}

#[tokio::test]
async fn the_server_wide_choice_moves_only_rooms_without_their_own_mark() {
    let s = Server::start().await;
    let plain = s.room("plain", ChannelKind::Forum).await;
    let kept = s.room("kept", ChannelKind::Text).await;
    s.mark(&kept, json!("ai")).await;
    let (status, body) = s.call("PUT", DEFAULT, &s.bearer(s.owner), json!({"mode": "human"})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["changedBots"], json!([{"userId": s.bot, "username": "helper-bot"}]));
    let (_, list) = s.get("/server-center/ai-spaces", &s.bearer(s.admin)).await;
    assert_eq!(list["default"], "human");
    assert_eq!(list["rooms"][&plain], json!({"mode": null, "effective": "human", "followsServer": true}));
    assert_eq!(list["rooms"][&kept], json!({"mode": "ai", "effective": "ai", "followsServer": false}));
}

#[tokio::test]
async fn an_unreadable_file_is_never_written_over_and_only_the_owner_resets_it() {
    let s = Server::start().await;
    let room = s.room("general", ChannelKind::Text).await;
    let owner = s.bearer(s.owner);
    s.mark(&room, json!("ai")).await;
    assert_eq!(s.call("POST", RESET, &owner, json!(null)).await.0, StatusCode::CONFLICT, "it reads correctly");

    let file = s.dir.path().join("ai_spaces.json");
    std::fs::write(&file, "{broken").unwrap();
    for (target, body) in [(path(&room), json!({"mode": "human"})), (DEFAULT.into(), json!({"mode": "human"}))] {
        assert_eq!(s.call("PUT", &target, &owner, body).await.0, StatusCode::SERVICE_UNAVAILABLE);
    }
    assert_eq!(std::fs::read(&file).unwrap(), b"{broken");
    let (status, seen) = s.get(&path(&room), &s.bearer(s.member)).await;
    assert_eq!((status, &seen["effective"], &seen["unreadable"]), (StatusCode::OK, &json!("human"), &json!(true)));
    let (_, list) = s.get("/server-center/ai-spaces", &s.bearer(s.admin)).await;
    assert_eq!(list["unreadable"], true);

    assert_eq!(s.call("POST", RESET, &owner, json!(null)).await.0, StatusCode::OK);
    let kept = std::fs::read_dir(s.dir.path()).unwrap().map(|entry| entry.unwrap())
        .find(|entry| entry.file_name().to_string_lossy().starts_with("ai_spaces.json.bad-"))
        .expect("the bad file is kept under another name");
    assert_eq!(std::fs::read(kept.path()).unwrap(), b"{broken");
    let (_, body) = s.get(CHANGES, &owner).await;
    assert_eq!((&body["changes"][0]["target"], &body["changes"][0]["actor"]), (&json!("*reset*"), &json!(s.owner)));
    assert_eq!(s.mark(&room, json!("human")).await["effective"], "human");
}
