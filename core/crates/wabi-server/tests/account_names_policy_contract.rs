//! Owner's answer 9: a new name that looks like another account's is refused,
//! and only the owner may relax that to exact copies. Relaxed never reaches
//! the owner's own name or the service bot's.
#[path = "fixtures/owner_settings_server.rs"]
mod fixture;

use axum::http::{Method, StatusCode};
use fixture::Server;
use serde_json::{json, Value};
use wabi_server::api::bots::HERMES_BOT_USERNAME;
use wabidb::engine::wabi_store::WabiStore;

const PATH: &str = "/admin/policies/account_names";

impl Server {
    async fn relaxed() -> Self {
        let s = Self::new().await;
        s.switch(false).await;
        s
    }
    async fn switch(&self, refuse: bool) {
        let (status, body) = self.as_user(self.owner, Method::POST, PATH, json!({"refuseLookAlikes": refuse})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    async fn register(&self, name: &str) -> (StatusCode, Value) {
        self.call(Method::POST, "/auth/register", None, json!({"username": name, "password": "password123"})).await
    }
    async fn rename(&self, uid: u64, name: &str) -> (StatusCode, Value) {
        self.as_user(uid, Method::PUT, "/user/settings", json!({"displayName": name})).await
    }
    async fn refuses(&self, name: &str) {
        let count = self.state.wdb.list_users().await.unwrap().len();
        let (status, body) = self.register(name).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name:?} was given out: {body}");
        assert_eq!(self.state.wdb.list_users().await.unwrap().len(), count);
    }
    async fn accepts(&self, name: &str) {
        let (status, body) = self.register(name).await;
        assert_eq!(status, StatusCode::OK, "{name:?} was refused: {body}");
    }
}

#[tokio::test]
async fn account_names_is_owner_only_and_strict_by_default() {
    let s = Server::new().await;
    s.refuses("al\u{0456}ce").await;
    for body in [json!({"refuseLookAlikes": false}), json!("garbage")] {
        for uid in [s.admin, s.config_admin, s.moderator, s.member] {
            let (status, reply) = s.as_user(uid, Method::POST, PATH, body.clone()).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}: {reply}");
        }
    }
    assert!(!s.policies().exists());
    let (status, body) = s.as_user(s.admin, Method::GET, PATH, json!(null)).await;
    assert_eq!((status, &body["config"]["refuseLookAlikes"]), (StatusCode::OK, &json!(true)), "{body}");
    for body in [json!({"refuseLookAlikes": false, "extra": 1}), json!({"refuseLookAlikes": "false"}), json!({})] {
        let (status, reply) = s.as_user(s.owner, Method::POST, PATH, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {reply}");
    }
    s.refuses("al\u{0456}ce").await;

    s.switch(false).await;
    s.accepts("al\u{0456}ce").await;
    for copy in ["ALICE", " alice ", "\u{ff41}\u{ff4c}\u{ff49}\u{ff43}\u{ff45}"] {
        s.refuses(copy).await;
    }
    s.switch(true).await;
    s.refuses("a1ice").await;
}

#[tokio::test]
async fn a_damaged_setting_is_strict_and_is_never_overwritten() {
    let s = Server::relaxed().await;
    for text in [
        "{not json", "[]", "{}", r#"{"account_names":false}"#, r#"{"account_names":{}}"#,
        r#"{"account_names":{"refuseLookAlikes":"false"}}"#, r#"{"account_names":{"refuseLookAlikes":0}}"#,
        r#"{"account_names":{"refuseLookAlikes":null}}"#,
    ] {
        // The running server had it relaxed a moment ago.
        std::fs::write(s.policies(), r#"{"account_names":{"refuseLookAlikes":false}}"#).unwrap();
        assert_eq!(s.rename(s.member, "Alice").await.0, StatusCode::OK);
        assert!(!s.state.wdb.lookalike_names_refused(), "the relaxed setting was not read");
        std::fs::write(s.policies(), text).unwrap();
        let (status, body) = s.rename(s.member, "m0derat0r").await;
        assert!(status.is_client_error(), "{text}: a look-alike rename passed: {body}");
        assert_eq!(s.rename(s.member, "alice").await.0, StatusCode::OK, "{text}: an ordinary rename stopped");
    }
    std::fs::write(s.policies(), "{not json").unwrap();
    for (method, body) in [(Method::GET, json!(null)), (Method::POST, json!({"refuseLookAlikes": false}))] {
        let (status, _) = s.as_user(s.owner, method, PATH, body).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }
    assert_eq!(std::fs::read_to_string(s.policies()).unwrap(), "{not json");
}

/// "Relaxed" is for names of ordinary accounts. The owner's own name and the
/// service bot's stay closed to anything that reads like them, and the answer
/// is the one an exact copy gets, so it does not point at the owner.
#[tokio::test]
async fn relaxed_never_gives_out_the_owners_or_the_service_bots_name() {
    let s = Server::relaxed().await;
    // Only servers from before December 2026 have the bot's account. Its name is as closed without it.
    for bot_exists in [false, true] {
        if bot_exists {
            let bot = s.state.wdb.create_user(HERMES_BOT_USERNAME, Some(HERMES_BOT_USERNAME), "no password").await.unwrap();
            s.state.bot_registry.create(bot).await.unwrap();
        }
        for name in [
            "r0nin", "RONlN", "RON1N", "Ron1n", "roni\u{0307}n", "Ro\u{0274}in", "R\u{043e}NIN", "RON\u{0406}N", "\u{ff32}onin", "ronin",
            "hermes-b0t", "herm\u{0435}s-bot", "Hermes-Bot", "hermes\u{2010}bot", "\u{ff48}ermes-bot",
        ] {
            s.refuses(name).await;
            let (status, body) = s.rename(s.member, name).await;
            assert!(status.is_client_error(), "{name:?} was given to a member: {body}");
            let (status, body) = s.register(name).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert_eq!(body["error"], "Username already taken", "{name:?} says which rule it met");
        }
    }
    // Guests and the owner's own bots meet the same rule.
    std::fs::write(s.policies(), r#"{"account_names":{"refuseLookAlikes":false},"auth_policy":{"mode":"open","allowGuest":true}}"#).unwrap();
    let (status, body) = s.call(Method::POST, "/auth/guest", None, json!({"username": "r0nin"})).await;
    assert!(status.is_client_error(), "{body}");
    let (status, body) = s.call(Method::POST, "/auth/guest", None, json!({"username": "a1ice"})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // The owner may rename themselves within their own look, and is then
    // protected under the new name.
    assert_eq!(s.rename(s.owner, "R0nin").await.0, StatusCode::OK);
    assert_eq!(s.rename(s.owner, "Captain").await.0, StatusCode::OK);
    s.refuses("C\u{0430}ptain").await;
    s.refuses("Capta\u{0456}n").await;
}

#[tokio::test]
async fn emoji_combined_letters_other_alphabets_and_blanks() {
    for relaxed in [false, true] {
        let s = Server::new().await;
        if relaxed {
            s.switch(false).await;
        }
        // Exact copies once what is not drawn is set aside, in both modes.
        for (first, copy) in [
            ("Star \u{2B50}", "Star  \u{2B50}"),
            ("Heart \u{2764}\u{FE0F}", "Heart \u{2764}"),
            ("Jos\u{00E9}", "Jose\u{0301}"),
            ("two words", "two  words"),
            ("wide", "\u{ff57}ide"),
        ] {
            s.accepts(first).await;
            s.refuses(copy).await;
            s.refuses(first).await;
        }
        // Blank or hidden characters are refused before any comparison.
        for hidden in ["alice\u{2D7F}", "alice\u{16FE4}", "alice\u{1D17B}", "alice\u{1107F}", "al\u{200B}ice", "\u{3164}", "alice\u{2800}", "   ", "al\u{202E}ice"] {
            s.refuses(hidden).await;
        }
        // Another alphabet, or another picture that is drawn the same.
        for (first, twin) in [
            ("pavel", "\u{0440}avel"),
            ("Kids \u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F466}", "Kids \u{1F469}\u{200D}\u{1F469}\u{200D}\u{1F466}"),
        ] {
            s.accepts(first).await;
            if relaxed { s.accepts(twin).await } else { s.refuses(twin).await }
        }
        // Names in other scripts, and an emoji, are ordinary names.
        for fine in ["\u{0418}\u{0432}\u{0430}\u{043D}", "\u{0E2A}\u{0E21}\u{0E0A}\u{0E32}\u{0E22}", "\u{1F44B}\u{1F3FD} hi"] {
            s.accepts(fine).await;
        }
    }
}

/// An old pair of look-alikes keeps signing in, keeps its names and saves its
/// profile, whichever way the setting stands. The owner alone sees the pair.
#[tokio::test]
async fn existing_lookalikes_stay_and_only_the_owner_lists_them() {
    let s = Server::relaxed().await;
    s.accepts("bob").await;
    s.accepts("b0b").await;
    s.switch(true).await;
    let by_name = |name: &'static str| {
        let state = s.state.clone();
        async move { state.wdb.get_user_by_username(name).await.unwrap().unwrap().user_id }
    };
    let (bob, twin) = (by_name("bob").await, by_name("b0b").await);
    for (uid, name) in [(bob, "bob"), (twin, "b0b")] {
        let (status, body) = s.call(Method::POST, "/auth/login", None, json!({"username": name, "password": "password123"})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(s.rename(uid, name).await.0, StatusCode::OK);
        let (status, body) = s.as_user(uid, Method::PUT, "/user/settings", json!({"bio": "hello"})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let path = "/admin/users/name-clashes";
    let (status, body) = s.as_user(s.owner, Method::GET, path, json!(null)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let groups = body["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 1, "{body}");
    let ids: Vec<_> = groups[0]["accounts"].as_array().unwrap().iter().map(|a| a["userId"].as_u64().unwrap()).collect();
    assert_eq!(ids, [bob, twin]);
    assert_eq!(groups[0]["accounts"][1]["username"], "b0b");
    let bot = s.state.wdb.create_user("list-bot", None, "hash").await.unwrap();
    let (key, _) = s.state.bot_registry.create(bot).await.unwrap();
    let mut credentials: Vec<_> = [s.admin, s.config_admin, s.moderator, s.member].map(|uid| s.bearer(uid)).to_vec();
    credentials.push(format!("Bot {key}"));
    for credential in credentials {
        let (status, body) = s.call(Method::GET, path, Some(&credential), json!(null)).await;
        assert!(matches!(status, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED), "{status} {body}");
        assert!(!body.to_string().contains("b0b"), "{body}");
    }
    assert_eq!(s.call(Method::GET, path, None, json!(null)).await.0, StatusCode::UNAUTHORIZED);
}

/// A new caller of the two writes that give a name must read the setting
/// first; a look-alike would otherwise pass on an answer from before.
#[test]
fn every_name_write_reads_the_setting_first() {
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    // How often the setting is read: by itself, and in `refuse_taken_names_but`, which reads it first.
    for (file, writes, itself, in_refusal) in [
        ("api/auth.rs", 2, 2, 0), ("api/ai_connect.rs", 1, 1, 0), ("api/user.rs", 1, 1, 0), ("socketio/presence.rs", 1, 1, 0),
        // One new account and two renames.
        ("api/ai_list.rs", 3, 1, 2),
        // Only the picture of a bot, no name.
        ("api/bots.rs", 1, 0, 0),
    ] {
        let text = std::fs::read_to_string(src.join(file)).unwrap();
        let text = text.split("#[cfg(test)]").next().unwrap();
        let found = text.matches(".create_user(").count() + text.matches(".update_user(").count();
        assert_eq!(found, writes, "{file}: a name write was added or moved; give it a sync_name_rule and count it here");
        assert_eq!(text.matches("sync_name_rule()").count(), itself, "{file}");
        assert_eq!(text.matches("super::auth::refuse_taken_names_but(").count(), in_refusal, "{file}");
    }
}
