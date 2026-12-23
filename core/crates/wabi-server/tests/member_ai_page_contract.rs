//! What the page "My AI" reads: the rooms a member can give their AI, and how it stands.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

async fn rooms(w: &World, who: &str, bot: u64) -> (u16, Value) {
    w.call(Method::GET, &format!("/bot/member-ai/rooms?botUserId={bot}"), who, Value::Null).await
}

/// Name, whether the AI is there, and why it cannot be let in.
fn row(answer: &Value, name: &str) -> Option<(bool, Value)> {
    answer["rooms"].as_array().unwrap().iter().find(|room| room["name"] == name).map(|room| (room["here"].as_bool().unwrap(), room["why"].clone()))
}

async fn place(w: &World, who: u64, bot: &Bot, room: &Value, allow: bool) -> u16 {
    post(w, &w.person(who), "/bot/member-ai/channel-access", None, json!({"botUserId": bot.id, "channelId": room, "allow": allow})).await.0
}

#[tokio::test]
async fn the_rooms_say_why_and_the_server_answers_the_same() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let chat = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let human = chat_room(&w, "People", &[w.hana]).await;
    assert_eq!(w.call(Method::PUT, &format!("/server-center/ai-spaces/{human}"), &w.person(w.owner), json!({"mode": "human"})).await.0, 200);
    chat_room(&w, "Without her", &[w.milo]).await;
    let barred = chat_room(&w, "Barred", &[w.hana]).await;
    let closed = chat_room(&w, "Closed", &[w.hana]).await;
    let secret = chat_room(&w, "Staff only", &[w.moderator]).await;
    let list = w.state.get_blacklist().await.unwrap();
    list.restrict_channel(&barred, hers.id as i64, "test", None).await.unwrap();
    list.restrict_channel(&closed, w.hana as i64, "test", None).await.unwrap();
    assert_eq!(w.call(Method::PUT, &format!("/server-center/channel-gates/{secret}"), &w.person(w.owner), json!({"minRole": "moderator"})).await.0, 200);
    w.room("Folder", ChannelKind::Category, &[w.hana]).await;
    w.state.wdb.create_group("group-x", "Secret group", w.hana, &[w.hana, hers.id]).await.unwrap();
    assert_eq!(place(&w, w.hana, &hers, &json!(chat), true).await, 200);

    let (status, answer) = rooms(&w, &w.person(w.hana), hers.id).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["membersMayPlace"], true);
    assert_eq!(row(&answer, "Chat"), Some((true, Value::Null)));
    assert_eq!(row(&answer, "Garden"), Some((false, Value::Null)));
    assert_eq!(row(&answer, "People"), Some((false, json!("human_space"))));
    assert_eq!(row(&answer, "Without her"), Some((false, json!("not_joined"))));
    assert_eq!(row(&answer, "Barred"), Some((false, json!("ai_barred"))));
    for name in ["Closed", "Staff only", "Folder", "Secret group"] {
        assert_eq!(row(&answer, name), None, "{name}: closed to her, a folder, or a private chat");
    }
    // What the list offers works, and what it does not offer is refused.
    for room in answer["rooms"].as_array().unwrap() {
        let allowed = place(&w, w.hana, &hers, &room["channelId"], true).await;
        assert_eq!(allowed == 200, room["why"].is_null(), "{room}: {allowed}");
    }

    // She left, or it became a human space: the AI can still be taken out.
    w.leave(&chat, w.hana).await;
    let garden = w.project.clone();
    assert_eq!(w.call(Method::PUT, &format!("/server-center/ai-spaces/{garden}"), &w.person(w.owner), json!({"mode": "human"})).await.0, 200);
    let answer = rooms(&w, &w.person(w.hana), hers.id).await.1;
    assert_eq!(row(&answer, "Chat"), Some((true, json!("not_joined"))));
    assert_eq!(row(&answer, "Garden"), Some((true, json!("human_space"))));
    assert_eq!(place(&w, w.hana, &hers, &json!(garden), false).await, 200);

    // The owner's switch is said once, not as the reason of every room.
    assert_eq!(w.call(Method::POST, "/admin/policies/member_ai_placement", &w.person(w.owner), json!({"membersMayPlace": false})).await.0, 200);
    let answer = rooms(&w, &w.person(w.hana), hers.id).await.1;
    assert_eq!((&answer["membersMayPlace"], row(&answer, "Kitchen")), (&json!(false), Some((true, Value::Null))));
    // A timeout in one room stops her in all of them, and so her AI.
    let later = chrono::Utc::now().timestamp() as u64 + 600;
    list.restrict_channel(&barred, w.hana as i64, "test", Some(later)).await.unwrap();
    assert_eq!(row(&rooms(&w, &w.person(w.hana), hers.id).await.1, "Kitchen"), Some((true, json!("no_writing"))));
}

#[tokio::test]
async fn only_its_keeper_reads_the_rooms() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let plain = w.bot("helper", &[]).await;
    for who in [w.milo, w.moderator, w.admin, w.owner] {
        for bot in [hers.id, plain.id, w.milo, 999_999] {
            assert_eq!(rooms(&w, &w.person(who), bot).await.0, 404, "{who} {bot}");
        }
    }
    let guest = w.guest("Guest_x", &w.project).await;
    for who in [w.as_guest(guest), hers.key.clone()] {
        assert_eq!(rooms(&w, &who, hers.id).await.0, 403);
        assert_eq!(w.call(Method::GET, "/bot/member-ai/mine", &who, Value::Null).await.0, 403);
    }
    // An admin's AI does not go where the admin only looks in.
    let als = ai_of(&w, w.admin, "finch", &[]).await;
    chat_room(&w, "Not the admin's", &[w.milo]).await;
    assert_eq!(row(&rooms(&w, &w.person(w.admin), als.id).await.1, "Not the admin's"), Some((false, json!("not_joined"))));

    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    assert_eq!(rooms(&w, &w.person(w.hana), hers.id).await.0, 404, "a retired AI goes nowhere");
    let his = ai_of(&w, w.milo, "wren", &[]).await;
    std::fs::write(w.file(FILE), "{").unwrap();
    assert_eq!(rooms(&w, &w.person(w.milo), his.id).await.0, 503);
}

/// With unreadable marks every room is closed to AIs.
#[tokio::test]
async fn unreadable_marks_offer_no_room() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    std::fs::write(w.file("ai_spaces.json"), "{").unwrap();
    let answer = rooms(&w, &w.person(w.hana), hers.id).await.1;
    assert_eq!(row(&answer, "Garden"), Some((false, json!("marks_unreadable"))));
}

#[tokio::test]
async fn a_member_reads_what_stops_their_ai() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let mine = || async { w.call(Method::GET, "/bot/member-ai/mine", &w.person(w.hana), Value::Null).await.1 };
    let answer = mine().await;
    assert_eq!((&answer["allAisPaused"], &answer["aisMayTalk"], &answer["requests"][0]["switchedOff"]), (&json!(false), &json!(true), &json!(false)), "{answer}");
    let closed_by_owner = || async { w.call(Method::GET, &format!("/bot/member-ai/audit?botUserId={}&limit=1", hers.id), &w.person(w.hana), Value::Null).await.1["wakeSetByOwner"].clone() };
    assert_eq!(closed_by_owner().await, false);

    // The owner closes who may call it, then she opens it again.
    let set = |who: u64, people: bool| {
        let (w, id) = (&w, hers.id);
        async move { post(w, &w.person(who), "/bot/member-ai/wake", None, json!({"botUserId": id, "myOtherAis": true, "people": people, "otherMembersAis": false})).await.0 }
    };
    assert_eq!((set(w.hana, true).await, set(w.owner, false).await), (200, 200));
    assert_eq!(closed_by_owner().await, true);
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200);
    assert_eq!(closed_by_owner().await, true, "also when it is not the last line");
    assert_eq!(set(w.hana, true).await, 200);
    assert_eq!(closed_by_owner().await, false);

    for (key, body) in [("bots_paused", json!({"paused": true})), ("bot_wake", json!({"ownerBotsWakeEachOther": false}))] {
        assert_eq!(w.call(Method::POST, &format!("/admin/policies/{key}"), &w.person(w.owner), body).await.0, 200);
    }
    assert_eq!(w.proven(Method::POST, "/bot/disable", json!({"botUserId": hers.id})).await.0, 200);
    let answer = mine().await;
    assert_eq!((&answer["allAisPaused"], &answer["aisMayTalk"], &answer["requests"][0]["switchedOff"]), (&json!(true), &json!(false), &json!(true)), "{answer}");
}

/// Whether the member accepted the rules is asked once for the whole list, and is said in
/// every room as before; what comes before it still comes before it.
#[tokio::test]
async fn unaccepted_rules_are_said_in_every_room() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    chat_room(&w, "Without her", &[w.milo]).await;
    let rules = json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true});
    let (status, answer) = w.call(Method::PUT, "/server-center/rules", &w.person(w.owner), rules).await;
    assert_eq!(status, 200, "{answer}");
    let why = async |name: &str| row(&rooms(&w, &w.person(w.hana), hers.id).await.1, name).unwrap().1;
    assert_eq!((why("Garden").await, why("Kitchen").await, why("Without her").await), (json!("no_writing"), json!("no_writing"), json!("not_joined")));
    assert_eq!(place(&w, w.hana, &hers, &json!(w.project), true).await, 403);
    let (status, answer) = w.call(Method::POST, "/server-center/rules/ack", &w.person(w.hana), json!({"revision": answer["rules"]["revision"]})).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!((why("Garden").await, why("Without her").await), (Value::Null, json!("not_joined")));
    assert_eq!(place(&w, w.hana, &hers, &json!(w.project), true).await, 200);
}
