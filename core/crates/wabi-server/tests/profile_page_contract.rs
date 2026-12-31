//! Profile pages: who may write one, who may read one, and what neither a page nor the way to it gives away.
//! All data is made up.
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;
#[path = "fixtures/socket_client.rs"]
mod socket_client;

use ai_space_server::Server;
use axum::{http::StatusCode, Router};
use serde_json::{json, Value};
use socket_client::Client;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

fn live(s: &Server) -> Router {
    s.app.clone().layer(wabi_server::socketio::create_socket_layer(s.state.clone()))
}

fn page(rev: &str, headline: &str) -> Value {
    json!({ "v": 1, "rev": rev, "look": "krathong", "frame": "tape", "pronouns": "they/them", "headline": headline,
        "stickers": ["🌿"], "blocks": [{ "type": "about", "text": "Private to nobody here" }, { "type": "games", "side": true }] })
}

async fn save(client: &mut Client, wanted: Value) -> (String, Value) {
    client.emit("update-profile", json!({ "requestId": "page", "profilePage": wanted })).await;
    client.one_of(&["profile-updated", "profile-update-failed"]).await
}

fn path(id: u64) -> String {
    format!("/user/profile/{id}/page")
}

#[tokio::test]
async fn a_page_is_read_one_at_a_time_and_the_list_only_carries_its_look() {
    let s = Server::start().await;
    let app = live(&s);
    // What the same record holds and nobody else may read.
    let secret = json!({ "layout": { "panels": ["secret-panel"] }, "theme": { "theme_id": "light" },
        "profile_media": { "banner_url": "/uploads/banner.png" } });
    s.state.wdb.upsert_user_layout(s.member, &secret.to_string()).await.unwrap();
    let mut member = Client::connect(&app, &s.bearer(s.member)).await;
    let mut admin = Client::connect(&app, &s.bearer(s.admin)).await;

    let (_, body) = s.call("GET", &path(s.member), &s.bearer(s.admin), Value::Null).await;
    assert_eq!(body, json!({ "page": null }), "nobody has one until they make one");

    let (answer, saved) = save(&mut member, page("", "First")).await;
    assert_eq!(answer, "profile-updated", "{saved}");
    let hint = &saved["profilePage"];
    assert_eq!((&hint["look"], &hint["frame"], &hint["pronouns"]), (&json!("krathong"), &json!("tape"), &json!("they/them")));
    assert_eq!(hint.as_object().unwrap().len(), 4, "{hint}");
    let told = loop {
        let told = admin.event("user-updated").await;
        if told["dbUserId"] == json!(s.member) { break told; }
    };
    assert_eq!(told["profilePage"], *hint);
    assert_eq!(told["bannerUrl"], "/uploads/banner.png", "the banner beside it stays");
    let mut late = Client::connect(&app, &s.bearer(s.moderator)).await;
    late.emit("join", json!("again")).await;
    let init = late.event("init").await;
    let row = init["users"].as_array().unwrap().iter().find(|user| user["dbUserId"] == json!(s.member)).unwrap();
    assert_eq!(row["profilePage"], *hint, "and in the list somebody gets who comes later");

    let (status, body) = s.call("GET", &path(s.member), &s.bearer(s.admin), Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body.as_object().unwrap().keys().collect::<Vec<_>>(), ["page"]);
    assert_eq!(body["page"]["blocks"][0]["text"], "Private to nobody here");
    assert!(!body.to_string().contains("secret-panel") && !body.to_string().contains("theme_id"), "{body}");

    // A second tab that still has the version before this one.
    let (answer, refused) = save(&mut member, page("", "Second")).await;
    assert_eq!(answer, "profile-update-failed", "{refused}");
    assert!(refused["reason"].as_str().unwrap().contains("changed somewhere else"));
    let (answer, _) = save(&mut member, page(hint["rev"].as_str().unwrap(), "Second")).await;
    assert_eq!(answer, "profile-updated");

    // The layout record is written by every window; the page in it is not theirs to change.
    let forged = json!({ "layout": {}, "profile_media": { "page": { "v": 1, "rev": "x", "headline": "Forged" } } });
    let (status, _) = s.call("PUT", "/user/layout", &s.bearer(s.member), json!({ "layoutJson": forged.to_string() })).await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = s.call("GET", &path(s.member), &s.bearer(s.member), Value::Null).await;
    assert_eq!(body["page"]["headline"], "Second");
    let (_, media) = s.call("POST", "/user/profile-media", &s.bearer(s.member), json!({ "banner_url": null })).await;
    assert_eq!(media["page"]["headline"], "Second", "changing the banner keeps it");

    let (answer, cleared) = save(&mut member, Value::Null).await;
    assert_eq!((answer.as_str(), &cleared["profilePage"]), ("profile-updated", &Value::Null));
}

#[tokio::test]
async fn a_refused_page_changes_nothing_else_of_the_profile() {
    let s = Server::start().await;
    let mut member = Client::connect(&live(&s), &s.bearer(s.member)).await;
    let mut wanted = page("", "x");
    wanted["blocks"] = json!([{ "type": "pictures", "pictures": [{ "url": "https://tracker.example/pixel.png" }] }]);
    member.emit("update-profile", json!({ "bio": "changed", "profilePage": wanted })).await;
    let (answer, refused) = member.one_of(&["profile-updated", "profile-update-failed"]).await;
    assert_eq!(answer, "profile-update-failed");
    assert!(refused["reason"].as_str().unwrap().contains("uploaded to this server"), "{refused}");
    let user = s.state.wdb.get_user(s.member).await.unwrap().unwrap();
    assert_ne!(user.bio.as_deref(), Some("changed"));
}

#[tokio::test]
async fn guests_have_no_page_and_read_only_those_of_people_they_share_a_room_with() {
    let s = Server::start().await;
    // A new server takes no guests, and its first sweep would sign this one out.
    let open = json!({ "auth_policy": { "mode": "open", "allowGuest": true } });
    std::fs::write(s.dir.path().join("admin_policies.json"), open.to_string()).unwrap();
    let app = live(&s);
    let guest = s.state.wdb.create_user("Guest_visitor", None, "").await.unwrap();
    let room = s.room("lobby", ChannelKind::Text).await;
    s.state.wdb.add_channel_member(&room, guest, wabidb::domain::MemberRole::Member).await.unwrap();
    let mut own = Client::connect(&app, &s.guest_bearer(guest)).await;
    let (answer, refused) = save(&mut own, page("", "Hi")).await;
    assert_eq!(answer, "profile-update-failed", "{refused}");
    assert!(s.state.wdb.get_user_layout(guest).await.unwrap().is_none());

    for (id, status) in [(s.member, StatusCode::OK), (s.admin, StatusCode::NOT_FOUND), (999_999, StatusCode::NOT_FOUND)] {
        assert_eq!(s.call("GET", &path(id), &s.guest_bearer(guest), Value::Null).await.0, status, "{id}");
    }
}

#[tokio::test]
async fn staff_take_a_page_down_only_from_somebody_they_outrank() {
    let s = Server::start().await;
    let app = live(&s);
    for id in [s.member, s.admin] {
        let mut client = Client::connect(&app, &s.bearer(id)).await;
        assert_eq!(save(&mut client, page("", "Mine")).await.0, "profile-updated");
    }
    for (actor, target, status) in [
        (s.member, s.admin, StatusCode::FORBIDDEN),
        (s.moderator, s.admin, StatusCode::FORBIDDEN),
        (s.moderator, s.member, StatusCode::OK),
        (s.admin, s.admin, StatusCode::OK),
    ] {
        assert_eq!(s.call("DELETE", &path(target), &s.bearer(actor), Value::Null).await.0, status, "{actor} {target}");
        let (_, body) = s.call("GET", &path(target), &s.bearer(s.owner), Value::Null).await;
        assert_eq!(body["page"].is_null(), status == StatusCode::OK);
    }
}
