//! What the owner sets for one AI in the table of AIs (`api/ai_list.rs`), for AIs with a
//! key of their own and AIs of members. Connected ones are in `ai_connections_contract.rs`.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::channel_access::READ_ONLY_TEXT;
use wabidb::domain::ChannelKind;

async fn rights(w: &World, bot: &Bot, room: &str, rights: &str) -> (u16, Value) {
    w.proven(Method::POST, "/bot/ais/rights", json!({"botUserId": bot.id, "channelId": room, "rights": rights})).await
}

async fn without_password(w: &World, bot: &Bot, room: &str, rights: &str) -> u16 {
    post(w, &w.person(w.owner), "/bot/ais/rights", None, json!({"botUserId": bot.id, "channelId": room, "rights": rights})).await.0
}

/// What the owner's list of rooms says about this one.
async fn listed(w: &World, bot: &Bot, room: &str) -> Value {
    let (status, answer) = w.call(Method::GET, &format!("/bot/channel-access?botUserId={}", bot.id), &w.person(w.owner), Value::Null).await;
    assert_eq!(status, 200, "{answer}");
    answer["channels"].as_array().unwrap().iter().find(|row| row["channelId"] == room).map_or(json!("none"), |row| row["rights"].clone())
}

async fn ais(w: &World) -> Vec<Value> {
    let (status, answer) = w.call(Method::GET, "/bot/ais", &w.person(w.owner), Value::Null).await;
    assert_eq!(status, 200, "{answer}");
    answer["ais"].as_array().unwrap().clone()
}

async fn unasked(w: &World, bot: &Bot, room: &str) -> (u16, Value) {
    w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "Good morning."})).await
}

/// Reads, writes in the wiki, answers when called, posts without being called.
async fn can(w: &World, bot: &Bot, name: &str, room: &str) -> [bool; 4] {
    let page = w.call(Method::POST, &format!("/wiki/{room}/pages"), &bot.key, json!({"title": "Seeds", "body": "Beans."})).await.0 == 200;
    [reads(w, &bot.key, room).await == 200, page, answers(w, bot, name, w.owner, room).await.0 == 200, unasked(w, bot, room).await.0 == 200]
}

#[tokio::test]
async fn each_step_gives_what_it_says_and_only_more_needs_the_password() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.hana]).await;
    let bot = w.bot("helper", &[]).await;
    let steps = [("none", [false; 4]), ("read", [true, false, false, false]), ("answer", [true, true, true, false]), ("unasked", [true; 4])];
    // From every step to every other.
    for (from, _) in steps {
        for (to, able) in steps {
            assert_eq!(rights(&w, &bot, &room, from).await.0, 200, "{from}");
            let place = |step: &str| steps.iter().position(|(name, _)| *name == step).unwrap();
            let more = place(to) > place(from);
            assert_eq!(without_password(&w, &bot, &room, to).await, if more { 401 } else { 200 }, "{from} to {to}");
            assert_eq!(listed(&w, &bot, &room).await, if more { from } else { to }, "{from} to {to}");
            let (status, answer) = rights(&w, &bot, &room, to).await;
            assert_eq!((status, &answer["rights"]), (200, &json!(to)), "{from} to {to}: {answer}");
            assert_eq!(can(&w, &bot, "helper", &room).await, able, "{from} to {to}");
        }
    }
    // It survives a restart, and nobody else is touched.
    rights(&w, &bot, &room, "read").await;
    let w = w.restart().await;
    assert_eq!(listed(&w, &bot, &room).await, "read");
    assert!(answers(&w, &bot, "helper", w.owner, &room).await.1.to_string().contains(READ_ONLY_TEXT));
    assert!(wabi_server::channel_access::require_participation(&w.state, w.hana as i64, &room).await.is_ok());
}

#[tokio::test]
async fn what_the_owner_cannot_give_is_refused_and_changes_nothing() {
    let w = world().await;
    let bot = w.bot("helper", &[]).await;
    let voice = w.room("Table", ChannelKind::Voice, &[w.owner]).await;
    let group = w.room("Us", ChannelKind::GroupDm, &[w.owner, w.hana, bot.id]).await;
    // Staff mute in voice rooms; the owner's word on an AI is not mixed with theirs.
    assert_eq!(rights(&w, &bot, &voice, "answer").await.0, 200);
    assert_eq!(rights(&w, &bot, &voice, "read").await.0, 400);
    assert_eq!(listed(&w, &bot, &voice).await, "answer");
    // Private chats are not the owner's, whether there is one or not.
    for room in [group.as_str(), "dm-1-2"] {
        for step in ["none", "read", "answer", "unasked"] {
            assert_eq!(rights(&w, &bot, room, step).await.0, 400, "{room} {step}");
        }
    }
    assert!(wabi_server::channel_access::is_member(&w.state, bot.id as i64, &group).await.unwrap());
    let room = chat_room(&w, "Chat", &[w.owner]).await;
    for (path, body) in [
        ("/bot/ais/rights", json!({"botUserId": w.hana, "channelId": room, "rights": "read"})),
        ("/bot/ais/disconnect", json!({"botUserId": w.hana})),
        ("/bot/ais/name", json!({"botUserId": w.hana, "name": "Somebody"})),
    ] {
        assert_eq!(w.proven(Method::POST, path, body.clone()).await.0, 404, "a person is no AI: {path}");
        for who in [w.admin, w.hana] {
            assert_eq!(post(&w, &w.person(who), path, None, body.clone()).await.0, 403, "{path}");
        }
        assert_eq!(w.call(Method::POST, path, &bot.key, body).await.0, 403, "{path}");
    }
    assert_eq!(w.call(Method::GET, "/bot/ais", &w.person(w.admin), Value::Null).await.0, 403);
    // A human space takes no AI, at any step.
    assert_eq!(w.proven(Method::PUT, &format!("/server-center/ai-spaces/{room}"), json!({"mode": "human"})).await.0, 200);
    for step in ["read", "answer", "unasked"] {
        assert_eq!(rights(&w, &bot, &room, step).await.0, 400, "{step}");
    }
}

/// The settings promise that the first name goes on calling it, before the owner renames it.
#[tokio::test]
async fn every_kind_of_ai_answers_to_its_new_name_and_its_first() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.hana]).await;
    // Made the way the app does: `World::bot` leaves out the first @name.
    let (status, made) = w.proven(Method::POST, "/bot/create", json!({"username": "Helper"})).await;
    assert_eq!(status, 200, "{made}");
    let own = Bot { id: made["botUserId"].as_u64().unwrap(), key: format!("Bot {}", made["botToken"].as_str().unwrap()) };
    w.join(&room, own.id).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    open_to_people(&w, w.hana, &hers).await;
    for (bot, first, new) in [(&own, "helper", "Scout"), (&hers, "robin", "Wren")] {
        assert_eq!(post(&w, &w.person(w.owner), "/bot/ais/name", None, json!({"botUserId": bot.id, "name": new})).await.0, 200);
        for name in [first, new] {
            assert_eq!(answers(&w, bot, name, w.owner, &room).await.0, 200, "@{name}");
        }
        let row = ais(&w).await.into_iter().find(|row| row["botUserId"] == bot.id).unwrap();
        assert_eq!((&row["name"], &row["firstName"]), (&json!(new), &json!(first)));
    }
}

/// Its keeper could write there through it. Reading is no problem.
#[tokio::test]
async fn a_members_ai_never_gets_to_post_announcements() {
    let w = world().await;
    let news = w.room("News", ChannelKind::Announcement, &[w.owner, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    assert_eq!(rights(&w, &hers, &news, "read").await.0, 200);
    for step in ["answer", "unasked"] {
        assert_eq!(rights(&w, &hers, &news, step).await.0, 400, "{step}");
    }
    assert_eq!(listed(&w, &hers, &news).await, "read");
    let own = w.bot("helper", &[]).await;
    assert_eq!(rights(&w, &own, &news, "answer").await.0, 200);
    assert_eq!(unasked(&w, &own, &news).await.0, 200);
    assert_eq!(rights(&w, &own, &news, "read").await.0, 200);
    assert_eq!(unasked(&w, &own, &news).await.0, 403);
}

/// A member lets their own AI in and out of rooms. That does not lift what the owner set.
#[tokio::test]
async fn a_member_cannot_undo_read_only_for_their_own_ai() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    open_to_people(&w, w.hana, &hers).await;
    let hers = &hers;
    let place = async |allow: bool| post(&w, &w.person(w.hana), "/bot/member-ai/channel-access", None, json!({"botUserId": hers.id, "channelId": room, "allow": allow})).await;
    assert_eq!(rights(&w, hers, &room, "read").await.0, 200);
    for allow in [false, true] {
        assert_eq!(place(allow).await.0, 200);
    }
    assert_eq!(listed(&w, hers, &room).await, "read");
    assert_eq!(can(&w, hers, "robin", &room).await, [true, false, false, false]);
    // The owner lets it in as every AI: then it may write.
    assert_eq!(place(false).await.0, 200);
    assert_eq!(grant(&w, hers, &room).await.0, 200);
    assert_eq!(listed(&w, hers, &room).await, "answer");
}

#[tokio::test]
async fn the_table_has_every_kind_of_ai_and_ends_each_the_right_way() {
    let w = world().await;
    let (helper, hers) = (w.bot("helper", &[&w.project]).await, ai_of(&w, w.hana, "robin", &[&w.project]).await);
    // The account servers made for themselves until December 2026 is no AI anybody connected.
    let hermes = w.bot("hermes-bot", &[]).await;
    let row = |rows: &[Value], bot: &Bot| rows.iter().find(|row| row["botUserId"] == bot.id).cloned();
    let rows = ais(&w).await;
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert_eq!((&row(&rows, &helper).unwrap()["kind"], &row(&rows, &hers).unwrap()["kind"]), (&json!("key"), &json!("member")));
    assert_eq!(row(&rows, &hers).unwrap()["keeper"], json!({"id": w.hana, "name": "hana", "pausedByKeeper": false, "pausedByOwner": false, "inGoodStanding": true}));
    assert_eq!(row(&rows, &helper).unwrap()["lastUsedAt"], Value::Null);
    reads(&w, &helper.key, &w.project).await;
    assert!(row(&ais(&w).await, &helper).unwrap()["lastUsedAt"].is_i64());
    // Somebody took its key into use: now it is one.
    w.state.bot_registry.rotate(hermes.id).await.unwrap();
    assert!(row(&ais(&w).await, &hermes).is_some());
    assert_eq!(post(&w, &w.person(w.owner), "/bot/ais/name", None, json!({"botUserId": hermes.id, "name": "Mail"})).await.0, 400);

    // A member's AI is renamed as well, and both see it. Ending it is a retirement.
    let owner = w.person(w.owner);
    assert_eq!(post(&w, &owner, "/bot/ais/name", None, json!({"botUserId": hers.id, "name": "Wren"})).await.0, 200);
    for (who, path) in [(w.owner, "/bot/member-ai/requests"), (w.hana, "/bot/member-ai/mine")] {
        assert_eq!(w.call(Method::GET, path, &w.person(who), Value::Null).await.1["requests"][0]["username"], "Wren", "{path}");
    }
    let (status, answer) = post(&w, &owner, "/bot/ais/disconnect", None, json!({"botUserId": hers.id})).await;
    assert_eq!(status, 409, "{answer}");
    assert!(row(&ais(&w).await, &hers).is_some());
    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    assert_eq!(post(&w, &owner, "/bot/ais/disconnect", None, json!({"botUserId": helper.id})).await.0, 200);
    assert_eq!(reads(&w, &helper.key, &w.project).await, 401);
    let rows = ais(&w).await;
    assert!(row(&rows, &hers).is_none() && row(&rows, &helper).is_none(), "{rows:?}");
}

/// A new server has no such account, and still the owner makes no bot with its name.
#[tokio::test]
async fn no_new_bot_gets_the_name_servers_once_gave_their_own() {
    let w = world().await;
    let accounts = async || w.call(Method::GET, "/users", &w.person(w.owner), Value::Null).await.1.as_array().unwrap().len();
    let before = accounts().await;
    for name in ["hermes-bot", " Hermes-Bot ", "\u{ff48}ermes-bot", "hermes-b0t"] {
        let (status, answer) = w.proven(Method::POST, "/bot/create", json!({"username": name})).await;
        assert_eq!((status, &answer["error"]), (400, &json!("Username already taken")));
    }
    assert_eq!(accounts().await, before);
}

/// Switched off is gone from the table, also a member's. It cannot be switched on again, so its
/// member asks for another one, and that one is there.
#[tokio::test]
async fn an_ai_that_is_off_is_not_in_the_table_and_the_next_one_is() {
    let w = world().await;
    let (own, hers) = (w.bot("helper", &[]).await, ai_of(&w, w.hana, "robin", &[]).await);
    for bot in [&own, &hers] {
        assert_eq!(post(&w, &w.person(w.owner), "/bot/disable", None, json!({"botUserId": bot.id})).await.0, 200);
    }
    assert!(ais(&w).await.is_empty());
    let next = ai_of(&w, w.hana, "wren", &[]).await;
    assert_eq!(ais(&w).await.iter().map(|row| &row["botUserId"]).collect::<Vec<_>>(), [&json!(next.id)]);
}

/// Nobody can be left thinking that an AI is still there, in a window that is open or in
/// one that opens later.
#[tokio::test]
async fn people_see_an_ai_go_and_a_new_name_at_once() {
    let w = world().await;
    let bot = w.bot("helper", &[&w.project]).await;
    let app = with_sockets(&w);
    let named = |init: &Value, name: &str| init["serverMembers"].as_array().expect("members").iter().any(|user| user["username"] == name);
    let open = async |who: u64| {
        let (mut client, _) = socket_client::Client::knock(&app, &w.person(who)).await;
        client.emit("join", json!("ignored")).await;
        let init = client.event("init").await;
        (client, init)
    };
    let (mut hana, init) = open(w.hana).await;
    assert!(named(&init, "helper"));
    let owner = w.person(w.owner);
    let accounts = async |channel: &str| w.call(Method::GET, &format!("/server-center/ai-spaces/{channel}"), &w.person(w.hana), Value::Null).await.1["bots"].clone();
    assert_eq!(accounts(&w.project).await, json!([{"userId": bot.id, "username": "helper"}]));
    assert_eq!(post(&w, &owner, "/bot/ais/name", None, json!({"botUserId": bot.id, "name": "Scout"})).await.0, 200);
    hana.settle().await;
    assert!(hana.events.iter().any(|event| event[0] == "user-renamed" && event[1] == json!({"dbUserId": bot.id, "username": "Scout"})), "{:?}", hana.events);
    assert_eq!(post(&w, &owner, "/bot/ais/disconnect", None, json!({"botUserId": bot.id})).await.0, 200);
    hana.settle().await;
    assert!(hana.events.iter().any(|event| event[0] == "user-deleted" && event[1] == json!({"dbUserId": bot.id})), "{:?}", hana.events);
    // It is in no list of people, and its old messages still say that a bot wrote them.
    let (_, late) = open(w.milo).await;
    let left = late["serverMembers"].as_array().expect("members").iter().find(|user| user["dbUserId"] == json!(bot.id)).expect("the name for its messages");
    assert_eq!((&left["nameOnly"], &left["isBot"], &left["status"]), (&json!(true), &json!(true), &json!("offline")));
    assert!(late["serverMembers"].as_array().expect("members").iter().filter(|user| user["nameOnly"] == json!(true)).count() == 1);
    // Switched on again, it is back in the window that was open all the time.
    assert_eq!(w.proven(Method::POST, "/bot/rotate", json!({"botUserId": bot.id})).await.0, 200);
    hana.settle().await;
    let back = hana.events.iter().find(|event| event[0] == "members-visible").expect("the AI is back");
    assert_eq!((&back[1]["members"][0]["dbUserId"], &back[1]["members"][0]["nameOnly"]), (&json!(bot.id), &Value::Null));
    assert_eq!(accounts(&w.project).await, json!([]));
}
