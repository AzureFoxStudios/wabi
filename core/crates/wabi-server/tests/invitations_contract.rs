//! The owner's list of invitations, through the whole app: where each link went,
//! who joined with it, more time and places, taking it back, and the question a
//! friend's page asks before anybody types. Also the way back to an older version.
#[path = "fixtures/ai_space_server.rs"]
#[allow(dead_code)]
mod server;

use axum::{body::Body, extract::ConnectInfo, http::{Request, StatusCode}};
use serde::Deserialize;
use serde_json::{json, Value};
use server::Server;
use std::{net::SocketAddr, path::PathBuf};
use wabidb::engine::wabi_store::WabiStore;

const PASSWORD: &str = "Local-fixture-only-3200!";

/// A stranger's request: no credential, but an address.
async fn stranger(s: &Server, path: &str, body: Value) -> (StatusCode, Value) {
    let peer: SocketAddr = "192.0.2.77:4000".parse().unwrap();
    let request = Request::post(path).extension(ConnectInfo(peer)).header("content-type", "application/json");
    let (status, bytes) = s.raw(request.body(Body::from(body.to_string())).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}
async fn join(s: &Server, token: &str, name: &str) -> StatusCode {
    // Sign-ups of one address are counted; this is not about that.
    s.state.registration_rate_limiter.write().await.clear();
    stranger(s, "/auth/register", json!({"username": name, "password": PASSWORD, "inviteToken": token})).await.0
}
async fn look(s: &Server, token: &str) -> Value {
    let (status, said) = stranger(s, "/invites/look", json!({"token": token})).await;
    assert_eq!(status, StatusCode::OK, "{said}");
    said
}
async fn make(s: &Server, wanted: Value) -> (String, String) {
    let (status, made) = s.call("POST", "/invites", &s.bearer(s.owner), wanted).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    (made["id"].as_str().unwrap().into(), made["token"].as_str().unwrap().into())
}
async fn list(s: &Server) -> Value {
    let (status, list) = s.get("/invites", &s.bearer(s.owner)).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    list
}
async fn row(s: &Server, id: &str) -> Value {
    list(s).await["invites"].as_array().unwrap().iter().find(|one| one["id"] == id).cloned().unwrap_or_default()
}
async fn change(s: &Server, id: &str, wanted: Value) -> StatusCode {
    s.call("PATCH", &format!("/invites/{id}"), &s.bearer(s.owner), wanted).await.0
}
fn file(s: &Server, name: &str) -> PathBuf { s.dir.path().join(name) }
/// Turns the clock for one link: its end is so many seconds ago.
fn ran_out(s: &Server, id: &str, ago: i64) -> i64 {
    let path = file(s, "join-invites-v1.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let end = chrono::Utc::now().timestamp() - ago;
    saved["grants"].as_array_mut().unwrap().iter_mut().find(|one| one["id"] == id).unwrap()["expiresAt"] = json!(end);
    std::fs::write(path, saved.to_string()).unwrap();
    end
}

#[tokio::test]
async fn the_owner_sees_where_a_link_went_and_who_came_with_it() {
    let s = Server::start().await;
    let (mia, token) = make(&s, json!({"for": "  Mia\n from school ", "expiresInHours": 168})).await;
    let (class, class_token) = make(&s, json!({"expiresInHours": 24, "uses": 25})).await;
    let fresh = row(&s, &mia).await;
    assert_eq!((&fresh["state"], &fresh["for"], &fresh["opened"], &fresh["used"], &fresh["uses"], &fresh["copy"]),
        (&json!("waiting"), &json!("Mia from school"), &json!(0), &json!(0), &json!(1), &json!("ready")), "{fresh}");
    assert!(fresh["madeAt"].as_i64().unwrap() > 0 && fresh.get("lastOpenedAt").is_none());

    for _ in 0..2 { assert_eq!(look(&s, &token).await, json!({"state": "waiting"})); }
    assert_eq!(join(&s, &token, "mia").await, StatusCode::OK);
    assert_eq!(join(&s, &token, "somebody-else").await, StatusCode::FORBIDDEN);
    for name in ["ben", "cleo"] { assert_eq!(join(&s, &class_token, name).await, StatusCode::OK); }

    let used = row(&s, &mia).await;
    let account = s.state.wdb.get_user_by_username("mia").await.unwrap().unwrap().user_id;
    assert_eq!((&used["state"], &used["used"], &used["opened"]), (&json!("used"), &json!(1), &json!(2)), "{used}");
    assert!(used["lastOpenedAt"].as_i64().unwrap() > 0);
    assert_eq!((&used["joined"][0]["userId"], &used["joined"][0]["name"]), (&json!(account), &json!("mia")));
    let open = row(&s, &class).await;
    assert_eq!((&open["state"], &open["used"]), (&json!("waiting"), &json!(2)));
    assert_eq!(open["joined"].as_array().unwrap().iter().map(|one| one["name"].as_str().unwrap()).collect::<Vec<_>>(), ["ben", "cleo"]);

    // Somebody who deleted their account leaves a place without a name.
    s.state.wdb.delete_user(account).await.unwrap();
    assert_eq!(row(&s, &mia).await["joined"][0]["name"], Value::Null);
    // It says nothing about where they came from.
    let notes = std::fs::read_to_string(file(&s, "join-invites-notes.json")).unwrap();
    assert!(!notes.contains("192.0.2") && !notes.contains(&token) && !notes.contains(&class_token));
}

#[tokio::test]
async fn a_friend_hears_what_is_wrong_with_the_link_and_a_stranger_hears_nothing() {
    let s = Server::start().await;
    let (used, used_token) = make(&s, json!({"expiresInHours": 24})).await;
    let (old, old_token) = make(&s, json!({"expiresInHours": 24})).await;
    let (back, back_token) = make(&s, json!({"expiresInHours": 24})).await;
    assert_eq!(join(&s, &used_token, "mia").await, StatusCode::OK);
    let end = ran_out(&s, &old, 7200);
    assert_eq!(s.call("DELETE", &format!("/invites/{back}"), &s.bearer(s.owner), json!(null)).await.0, StatusCode::OK);
    assert_eq!(look(&s, &used_token).await, json!({"state": "used"}));
    assert_eq!(look(&s, &old_token).await, json!({"state": "ran_out", "ranOutAt": end}));
    assert_eq!(look(&s, &back_token).await, json!({"state": "taken_back"}));
    for wrong in ["ab".repeat(32), "short".into(), String::new(), used, "é".repeat(32), old_token.to_uppercase()] {
        assert_eq!(look(&s, &wrong).await, json!({"state": "unknown"}), "{wrong}");
    }
    assert_eq!(stranger(&s, "/invites/look", json!({"token": null})).await.0, StatusCode::UNPROCESSABLE_ENTITY);

    // A good link where nobody may join at all.
    let (good, good_token) = make(&s, json!({"expiresInHours": 24})).await;
    std::fs::write(file(&s, "admin_policies.json"), r#"{"auth_policy":{"mode":"closed"}}"#).unwrap();
    assert_eq!(look(&s, &good_token).await, json!({"state": "closed"}));
    assert_eq!(list(&s).await["joiningClosed"], true);
    assert_eq!(look(&s, &back_token).await, json!({"state": "taken_back"}));
    assert_eq!(row(&s, &good).await["state"], "waiting");

    // Asking again and again from one place ends.
    let mut refused = false;
    for _ in 0..400 {
        refused = stranger(&s, "/invites/look", json!({"token": good_token})).await.0 == StatusCode::TOO_MANY_REQUESTS;
        if refused { break; }
    }
    assert!(refused);
}

#[tokio::test]
async fn the_same_link_works_again_with_more_time_or_places_and_never_after_it_was_taken_back() {
    let s = Server::start().await;
    let owner = s.bearer(s.owner);
    let (one, token) = make(&s, json!({"expiresInHours": 1})).await;
    assert_eq!(join(&s, &token, "first").await, StatusCode::OK);
    // More time alone brings no place.
    assert_eq!(change(&s, &one, json!({"expiresInHours": 720})).await, StatusCode::OK);
    assert_eq!(row(&s, &one).await["state"], "used");
    assert_eq!(change(&s, &one, json!({"places": 2, "for": "The band"})).await, StatusCode::OK);
    let again = row(&s, &one).await;
    assert_eq!((&again["state"], &again["used"], &again["uses"], &again["for"]), (&json!("waiting"), &json!(1), &json!(3), &json!("The band")), "{again}");
    assert_eq!(s.call("POST", &format!("/invites/{one}/link"), &owner, json!(null)).await.1["token"], token);
    for (name, status) in [("second", StatusCode::OK), ("third", StatusCode::OK), ("fourth", StatusCode::FORBIDDEN)] {
        assert_eq!(join(&s, &token, name).await, status, "{name}");
    }
    assert_eq!(row(&s, &one).await["joined"].as_array().unwrap().len(), 3);

    ran_out(&s, &one, 60);
    assert_eq!(change(&s, &one, json!({"noLimit": true})).await, StatusCode::OK);
    assert_eq!(row(&s, &one).await["state"], "ran_out");
    assert_eq!(join(&s, &token, "fifth").await, StatusCode::FORBIDDEN);
    assert_eq!(s.call("POST", &format!("/invites/{one}/link"), &owner, json!(null)).await.0, StatusCode::CONFLICT);
    assert_eq!(change(&s, &one, json!({"forever": true})).await, StatusCode::OK);
    let endless = row(&s, &one).await;
    assert_eq!((&endless["state"], &endless["forever"], &endless["noLimit"], &endless["used"]), (&json!("waiting"), &json!(true), &json!(true), &json!(3)), "{endless}");
    assert_eq!(join(&s, &token, "fifth").await, StatusCode::OK);
    // And back to an end and a limit.
    assert_eq!(change(&s, &one, json!({"expiresInHours": 1, "places": 1})).await, StatusCode::OK);
    let small = row(&s, &one).await;
    assert_eq!((&small["forever"], &small["noLimit"], &small["used"], &small["uses"]), (&json!(false), &json!(false), &json!(4), &json!(5)));

    // It cannot leave the list while it lets somebody in, and "taken back" is final.
    let remove = format!("/invites/{one}/remove");
    assert_eq!(s.call("POST", &remove, &owner, json!(null)).await.0, StatusCode::CONFLICT);
    assert_eq!(s.call("DELETE", &format!("/invites/{one}"), &owner, json!(null)).await.0, StatusCode::OK);
    for wanted in [json!({"forever": true}), json!({"places": 5}), json!({"noRole": true})] {
        assert_eq!(change(&s, &one, wanted).await, StatusCode::CONFLICT);
    }
    assert_eq!(change(&s, &one, json!({"for": "Nobody"})).await, StatusCode::OK);
    assert_eq!((row(&s, &one).await["state"].as_str(), join(&s, &token, "sixth").await), (Some("taken_back"), StatusCode::FORBIDDEN));
    assert_eq!(s.call("POST", &remove, &owner, json!(null)).await.0, StatusCode::OK);
    assert!(row(&s, &one).await.is_null());
    assert_eq!(look(&s, &token).await, json!({"state": "unknown"}));
    assert!(!std::fs::read_to_string(file(&s, "join-invites-notes.json")).unwrap().contains(&one));
}

#[tokio::test]
async fn values_nobody_thought_of_are_refused_and_change_nothing() {
    let s = Server::start().await;
    let owner = s.bearer(s.owner);
    for wanted in [
        json!({}), json!({"uses": 5}), json!({"expiresInHours": 0}), json!({"expiresInHours": 8761}), json!({"expiresInHours": 1, "forever": true}),
        json!({"expiresInHours": 1, "uses": 0}), json!({"expiresInHours": 1, "uses": 501}), json!({"forever": true, "for": "x".repeat(81)}),
        json!({"forever": true, "roleId": "not-a-role"}), json!({"forever": true, "for": "a\u{0}b"}),
    ] {
        let (status, said) = s.call("POST", "/invites", &owner, wanted.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{wanted} {said}");
    }
    assert!(list(&s).await["invites"].as_array().unwrap().is_empty());
    let (id, _) = make(&s, json!({"forever": true, "for": "x".repeat(80)})).await;
    let before = row(&s, &id).await;
    for wanted in [json!({"places": 0}), json!({"places": 501}), json!({"places": 1, "noLimit": true}), json!({"expiresInHours": 0}), json!({"expiresInHours": 5, "forever": true}), json!({"places": 5, "for": "x".repeat(81)})] {
        assert_eq!(change(&s, &id, wanted.clone()).await, StatusCode::BAD_REQUEST, "{wanted}");
    }
    assert_eq!(change(&s, "no-such-link", json!({"forever": true})).await, StatusCode::BAD_REQUEST);
    assert_eq!(change(&s, &id, json!({})).await, StatusCode::OK);
    assert_eq!(row(&s, &id).await, before);
    // Nobody but the owner.
    for who in [s.admin, s.moderator, s.member] {
        for (method, path, body) in [("GET", "/invites".to_string(), json!(null)), ("PATCH", format!("/invites/{id}"), json!({"forever": true})),
            ("POST", format!("/invites/{id}/link"), json!(null)), ("POST", format!("/invites/{id}/remove"), json!(null)), ("DELETE", format!("/invites/{id}"), json!(null))] {
            assert_eq!(s.call(method, &path, &s.bearer(who), body).await.0, StatusCode::FORBIDDEN, "{method} {path}");
        }
    }
    assert_eq!(row(&s, &id).await, before);
}

/// The answer got lost on the way, and the page asks again with its own number.
#[tokio::test]
async fn a_wish_that_is_sent_twice_makes_one_link() {
    let s = Server::start().await;
    let wish = json!({"expiresInHours": 24, "uses": 5, "for": "Mia", "once": "0123456789abcdef0123456789abcdef"});
    let first = make(&s, wish.clone()).await;
    assert_eq!(make(&s, wish.clone()).await, first);
    assert_eq!(list(&s).await["invites"].as_array().unwrap().len(), 1);
    assert!((chrono::Utc::now().timestamp() - list(&s).await["now"].as_i64().unwrap()).abs() < 5);
    let mut other = wish.clone();
    other["once"] = json!("another-number-of-the-page");
    assert_ne!(make(&s, other).await.0, first.0);
    // Taken back is final: the same wish makes a new link, also once the old one has left the list.
    let owner = s.bearer(s.owner);
    assert_eq!(s.call("DELETE", &format!("/invites/{}", first.0), &owner, json!(null)).await.0, StatusCode::OK);
    let second = make(&s, wish.clone()).await;
    assert_ne!(second, first);
    for (method, path) in [("DELETE", format!("/invites/{}", second.0)), ("POST", format!("/invites/{}/remove", second.0)), ("POST", format!("/invites/{}/remove", first.0))] {
        assert_eq!(s.call(method, &path, &owner, json!(null)).await.0, StatusCode::OK, "{method} {path}");
    }
    let third = make(&s, wish).await;
    assert!(third != first && third != second);
    assert_eq!(look(&s, &first.1).await, json!({"state": "unknown"}));
    for number in ["", "short", &"x".repeat(65), "with spaces in between"] {
        assert_eq!(s.call("POST", "/invites", &owner, json!({"expiresInHours": 1, "once": number})).await.0, StatusCode::BAD_REQUEST, "{number}");
    }
}

/// The list as the version before this one reads it, word for word.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OlderRegistry { version: u32, grants: Vec<OlderGrant> }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code)]
struct OlderGrant {
    id: String, digest: String, created_by: i64, expires_at: i64, consumed: bool, revoked: bool,
    #[serde(default = "one")] uses: u32,
    #[serde(default)] used: u32,
    #[serde(default)] role_id: Option<String>,
}
fn one() -> u32 { 1 }

#[tokio::test]
async fn the_file_reads_the_same_for_the_version_before_and_a_link_it_wrote_stands_in_the_list() {
    let s = Server::start().await;
    let (endless, _) = make(&s, json!({"forever": true, "noLimit": true, "for": "Website"})).await;
    let (single, token) = make(&s, json!({"expiresInHours": 24})).await;
    let (again, again_token) = make(&s, json!({"expiresInHours": 24})).await;
    assert_eq!(join(&s, &token, "mia").await, StatusCode::OK);
    assert_eq!(join(&s, &again_token, "ben").await, StatusCode::OK);
    assert_eq!(change(&s, &again, json!({"places": 1})).await, StatusCode::OK);
    let path = file(&s, "join-invites-v1.json");
    let older: OlderRegistry = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let now = chrono::Utc::now().timestamp();
    let open = |id: &str| older.grants.iter().any(|one| one.id == id && !one.consumed && !one.revoked && now < one.expires_at && one.used < one.uses);
    assert_eq!((older.version, open(&endless), open(&single), open(&again)), (1, true, false, true));

    // What the older version wrote: a link for one, and no notes about it.
    let secret = "ab".repeat(32);
    let digest = { use sha2::Digest; hex::encode(sha2::Sha256::digest(secret.as_bytes())) };
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["grants"].as_array_mut().unwrap().push(json!({"id": "from-before", "digest": digest, "createdBy": s.owner, "expiresAt": now + 600, "consumed": false, "revoked": false}));
    std::fs::write(&path, saved.to_string()).unwrap();
    let old = row(&s, "from-before").await;
    assert_eq!((&old["state"], &old["copy"]), (&json!("waiting"), &json!("older")), "{old}");
    assert!(old.get("madeAt").is_none() && old.get("joined").is_none() && old.get("opened").is_none(), "{old}");
    assert_eq!(s.call("POST", "/invites/from-before/link", &s.bearer(s.owner), json!(null)).await.0, StatusCode::CONFLICT);
    assert_eq!(join(&s, &secret, "cleo").await, StatusCode::OK);
    let old = row(&s, "from-before").await;
    assert_eq!((&old["state"], &old["joined"][0]["name"]), (&json!("used"), &json!("cleo")));
}

#[tokio::test]
async fn broken_notes_keep_nobody_out_and_the_list_says_what_it_lacks() {
    let s = Server::start().await;
    let (id, token) = make(&s, json!({"expiresInHours": 24, "uses": 5, "for": "Mia"})).await;
    std::fs::write(file(&s, "join-invites-notes.json"), "broken").unwrap();
    // As after a restart: the file is read when the server starts.
    let Server { dir, state, app, owner, admin, moderator, member, bot, bot_key } = s;
    drop((app, state));
    let state = server::open_state(dir.path()).await;
    let app = wabi_server::api::routes::create_api_router(state.clone()).with_state(state.clone());
    let s = Server { dir, state, app, owner, admin, moderator, member, bot, bot_key };
    assert_eq!(look(&s, &token).await, json!({"state": "waiting"}));
    assert_eq!(join(&s, &token, "mia").await, StatusCode::OK);
    let all = list(&s).await;
    assert_eq!(all["notesUnreadable"], true);
    assert_eq!((&all["invites"][0]["state"], &all["invites"][0]["used"], &all["invites"][0]["copy"]), (&json!("waiting"), &json!(1), &json!("ready")), "{all}");
    assert!(all["invites"][0].get("joined").is_none() && all["invites"][0].get("for").is_none());
    assert_eq!(s.call("POST", &format!("/invites/{id}/link"), &s.bearer(s.owner), json!(null)).await.1["token"], token);
    // The next link starts the notes again.
    let (next, _) = make(&s, json!({"expiresInHours": 24, "for": "Ben"})).await;
    assert_eq!((list(&s).await["notesUnreadable"].clone(), row(&s, &next).await["for"].clone()), (json!(false), json!("Ben")));
}

#[tokio::test]
async fn a_role_that_is_gone_stops_its_link_until_it_goes_on_without_one() {
    let s = Server::start().await;
    let owner = s.bearer(s.owner);
    let roles = |revision: u64, roles: Value| json!({"expectedRevision": revision, "roles": roles, "channelRoles": {}});
    let (status, body) = s.call("PUT", "/server-center/community-roles", &owner, roles(0, json!([{"id": "community-band", "name": "Band"}]))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (id, token) = make(&s, json!({"expiresInHours": 24, "roleId": "community-band"})).await;
    assert_eq!(row(&s, &id).await["roleGone"], false);
    let (_, now) = s.get("/server-center/community-roles", &owner).await;
    let (status, body) = s.call("PUT", "/server-center/community-roles", &owner, roles(now["revision"].as_u64().unwrap(), json!([]))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(row(&s, &id).await["roleGone"], true);
    assert_eq!(look(&s, &token).await, json!({"state": "unknown"}));
    assert_eq!(join(&s, &token, "mia").await, StatusCode::FORBIDDEN);
    assert_eq!(change(&s, &id, json!({"noRole": true})).await, StatusCode::OK);
    assert_eq!(look(&s, &token).await, json!({"state": "waiting"}));
    assert_eq!(join(&s, &token, "mia").await, StatusCode::OK);
}
