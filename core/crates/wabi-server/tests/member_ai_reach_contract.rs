//! A member's AI reaches no further than its keeper, asked at every request.
//!
//! Rooms are given to an AI by the owner's grant route (POST /api/bot/channel-access)
//! or directly in the store: an AI cannot join by itself.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use wabi_server::member_ai::{KEEPER_CANNOT_WRITE, KEEPER_NOT_HERE};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

async fn room_names(w: &World, who: &str) -> Vec<String> {
    let (status, list) = w.call(Method::GET, "/channels", who, Value::Null).await;
    assert_eq!(status, 200, "{list}");
    list["channels"].as_array().unwrap().iter().map(|room| room["name"].as_str().unwrap().to_owned()).collect()
}

async fn page(w: &World, who: &str, room: &str) -> u16 {
    w.call(Method::POST, &format!("/wiki/{room}/pages"), who, json!({"title": "Seeds", "body": "Beans."})).await.0
}

/// Reading, writing in the wiki and answering in chat, for the member's AI and for
/// an AI of the owner in the same room.
async fn can(w: &World, hers: &Bot, plain: &Bot, room: &str) -> [[bool; 3]; 2] {
    let mut out = [[false; 3]; 2];
    for (bot, name, row) in [(hers, "robin", 0), (plain, "helper", 1)] {
        out[row] = [
            reads(w, &bot.key, room).await == 200,
            page(w, &bot.key, room).await == 200,
            answers(w, bot, name, w.owner, room).await.0 == 200,
        ];
    }
    out
}

const ALL: [bool; 3] = [true; 3];
const NONE: [bool; 3] = [false; 3];
const READS: [bool; 3] = [true, false, false];

#[tokio::test]
async fn member_ai_goes_only_where_its_keeper_is_and_may_write() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.owner]).await;
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[]).await, w.bot("helper", &[]).await);
    open_to_people(&w, w.hana, &hers).await;
    for bot in [&hers, &plain] {
        assert_eq!(grant(&w, bot, &room).await.0, 200);
    }
    assert_eq!(can(&w, &hers, &plain, &room).await, [ALL, ALL]);
    let list = w.state.get_blacklist().await.unwrap();
    let keeper = w.hana as i64;

    // Banned from the room.
    list.restrict_channel(&room, keeper, "test", None).await.unwrap();
    assert_eq!(can(&w, &hers, &plain, &room).await, [NONE, ALL]);
    assert!(!room_names(&w, &hers.key).await.contains(&"Chat".to_owned()));
    assert_eq!(w.call(Method::GET, &format!("/channels/{room}"), &hers.key, Value::Null).await.0, 404);
    let (status, own) = w.call(Method::GET, "/bot/rooms", &hers.key, Value::Null).await;
    assert_eq!((status, &own["rooms"]), (200, &json!([])));
    list.remove_channel_restriction(&room, keeper, false).await.unwrap();
    assert!(room_names(&w, &hers.key).await.contains(&"Chat".to_owned()));

    // Not in it any more. The AI stays in the list and comes back with its keeper.
    w.leave(&room, w.hana).await;
    assert_eq!(can(&w, &hers, &plain, &room).await, [NONE, ALL]);
    let (_, why) = w.call(Method::GET, &format!("/messages/{room}"), &hers.key, Value::Null).await;
    assert!(why.to_string().contains(KEEPER_NOT_HERE), "{why}");
    w.join(&room, w.hana).await;

    // Timed out, here or in another community room, and muted.
    let elsewhere = chat_room(&w, "Lounge", &[w.hana]).await;
    let soon = chrono::Utc::now().timestamp() as u64 + 600;
    for place in [&room, &elsewhere] {
        list.restrict_channel(place, keeper, "test", Some(soon)).await.unwrap();
        assert_eq!(can(&w, &hers, &plain, &room).await, [READS, ALL]);
        list.remove_channel_restriction(place, keeper, true).await.unwrap();
    }
    w.state.wdb.mute_user(&room, w.owner, w.hana, i64::MAX).await.unwrap();
    assert_eq!(can(&w, &hers, &plain, &room).await, [READS, ALL]);
    let (_, why) = answers(&w, &hers, "robin", w.owner, &room).await;
    assert!(why.to_string().contains(KEEPER_CANNOT_WRITE), "the AI is not told which: {why}");
    w.state.wdb.unmute_user(&room, w.owner, w.hana).await.unwrap();
    assert_eq!(can(&w, &hers, &plain, &room).await, [ALL, ALL]);
}

#[tokio::test]
async fn a_role_the_keeper_lacks_or_loses_closes_the_room_to_the_ai() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.moderator, w.owner]).await;
    let (hers, mods) = (ai_of(&w, w.hana, "robin", &[&room]).await, ai_of(&w, w.moderator, "wren", &[&room]).await);
    let gate = |minimum: &'static str| w.call(Method::PUT, Box::leak(format!("/server-center/channel-gates/{room}").into_boxed_str()), Box::leak(w.person(w.owner).into_boxed_str()), json!({"minRole": minimum}));
    assert_eq!(gate("member").await.0, 200);
    assert_eq!((reads(&w, &hers.key, &room).await, reads(&w, &mods.key, &room).await), (200, 200));
    // The keeper's rank opens nothing: the AI account itself is no moderator.
    assert_eq!(gate("moderator").await.0, 200);
    assert_eq!(reads(&w, &w.person(w.moderator), &room).await, 200);
    assert_eq!((reads(&w, &hers.key, &room).await, reads(&w, &mods.key, &room).await), (403, 403));
    assert_eq!(gate("member").await.0, 200);

    // A community role the AI account has and its keeper loses.
    let owner = w.person(w.owner);
    let (status, roles) = w.call(Method::PUT, "/server-center/community-roles", &owner,
        json!({"expectedRevision": 0, "roles": [{"id": "community-gardener", "name": "Gardener", "selfAssignable": false}], "channelRoles": {room.clone(): "community-gardener"}})).await;
    assert_eq!(status, 200, "{roles}");
    let give = |who: u64, ids: Value| w.call(Method::PUT, Box::leak(format!("/server-center/members/{who}/roles").into_boxed_str()), Box::leak(w.person(w.owner).into_boxed_str()), json!({"roleIds": ids}));
    assert_eq!(give(hers.id, json!(["community-gardener"])).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &room).await, 403, "only the AI has the role");
    assert_eq!(give(w.hana, json!(["community-gardener"])).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &room).await, 200);
    assert_eq!(give(w.hana, json!([])).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &room).await, 403);
}

/// An admin opens every community room without being in it. Their AI does not.
#[tokio::test]
async fn being_staff_is_not_being_in_the_room() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let theirs = ai_of(&w, w.admin, "robin", &[&room]).await;
    assert_eq!(reads(&w, &w.person(w.admin), &room).await, 200);
    assert_eq!(reads(&w, &theirs.key, &room).await, 403);
    w.join(&room, w.admin).await;
    assert_eq!(reads(&w, &theirs.key, &room).await, 200);
    // Demoted, the keeper is a member like others, and the AI goes on.
    role(&w, w.admin, "Member").await;
    assert_eq!(reads(&w, &theirs.key, &room).await, 200);
}

#[tokio::test]
async fn keeper_ban_switches_off_the_ai() {
    let w = world().await;
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[&w.project]).await, w.bot("helper", &[&w.project]).await);
    // A bot the owner made and marked as paid for by Hana is not hers.
    assert_eq!(w.mark(&plain, Some(w.hana)).await.0, 200);
    let both = || async { (reads(&w, &hers.key, &w.project).await, reads(&w, &plain.key, &w.project).await) };
    assert_eq!(both().await, (200, 200));
    ban(&w, w.hana).await;
    assert_eq!(both().await, (401, 200));
    // Nor may other people use it for Project work meanwhile.
    assert_ne!(w.ask(w.owner, &hers, &w.project, json!({})).await.0, 200);
    unban(&w, w.hana).await;
    assert_eq!(both().await, (200, 200));
    w.state.wdb.delete_user(w.hana).await.unwrap();
    assert_eq!(both().await, (401, 200));
}

/// Staff pick only the server's own AIs for an Announcement channel: through a member's
/// AI its keeper would write there. Not even a list changed by hand lets one post.
#[tokio::test]
async fn a_members_own_ai_is_never_picked_for_announcements() {
    let w = world().await;
    let news = w.room("News", ChannelKind::Announcement, &[w.owner, w.hana]).await;
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[&news]).await, w.bot("helper", &[&news]).await);
    let path = format!("/server-center/announcement-ais/{news}");
    let owner = w.person(w.owner);
    let (status, list) = w.call(Method::GET, &path, &owner, Value::Null).await;
    assert_eq!((status, &list["ais"]), (200, &json!([{"id": plain.id, "name": "helper", "allowed": false}])), "{list}");
    assert_eq!(w.call(Method::PUT, &path, &owner, json!({"add": [hers.id]})).await.0, 400);
    assert_eq!(w.call(Method::PUT, &path, &owner, json!({"add": [plain.id]})).await.0, 200);
    let post = async |bot: &Bot| w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": news, "content": "News"})).await;
    assert_eq!(post(&plain).await.0, 200);

    let file = std::path::Path::new(&w.state.config.data_dir).join("server_center.json");
    let mut stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    // As the server writes it for the AI that may be picked.
    let fingerprint = |bot: &Bot| Sha256::digest(bot.key.strip_prefix("Bot ").unwrap()).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    assert_eq!(stored["announcementAis"][&news], json!([{"botUserId": plain.id, "key": fingerprint(&plain)}]));
    let key = fingerprint(&hers);
    stored["announcementAis"][&news].as_array_mut().unwrap().push(json!({"botUserId": hers.id, "key": key}));
    std::fs::write(&file, serde_json::to_vec(&stored).unwrap()).unwrap();
    let (status, why) = post(&hers).await;
    assert!(status == 403 && why.to_string().contains("announcement"), "{why}");
    assert_eq!(post(&plain).await.0, 200, "the file is read as it is now");
}

/// Everything another AI obeys, the AI of the owner themselves obeys too.
#[tokio::test]
async fn the_keepers_rank_lifts_no_rule_for_ais() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.hana]).await;
    let news = w.room("News", ChannelKind::Announcement, &[w.owner, w.hana]).await;
    let theirs = ai_of(&w, w.owner, "robin", &[&room, &news]).await;
    open_to_people(&w, w.owner, &theirs).await;
    assert_eq!(answers(&w, &theirs, "robin", w.hana, &room).await.0, 200);
    let (status, why) = answers(&w, &theirs, "robin", w.hana, &news).await;
    assert!(status == 403 && why.to_string().contains("announcement"), "{why}");

    let owner = w.person(w.owner);
    let rule = json!({"id": "no-spoons", "enabled": true, "name": "Spoons", "pattern": "Hello.", "match": "contains", "caseSensitive": false, "action": "delete"});
    let (status, saved) = w.call(Method::PUT, "/server-center/safety", &owner, json!({"enabled": true, "rules": [rule], "defaultFlagChannelId": null})).await;
    assert_eq!(status, 200, "{saved}");
    let (status, why) = answers(&w, &theirs, "robin", w.hana, &room).await;
    assert!(status == 403 && why.to_string().contains("safety rule"), "{why}");

    let (status, marked) = w.call(Method::PUT, &format!("/server-center/ai-spaces/{room}"), &owner, json!({"mode": "human"})).await;
    assert_eq!(status, 200, "{marked}");
    let (status, why) = w.call(Method::GET, &format!("/messages/{room}"), &theirs.key, Value::Null).await;
    assert!(status == 403 && why.to_string().contains("human space"), "{why}");
}

#[tokio::test]
async fn the_ai_waits_until_its_keeper_has_accepted_the_rules() {
    let w = world().await;
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[&w.project]).await, w.bot("helper", &[&w.project]).await);
    let rules = json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true});
    let (status, rules) = w.call(Method::PUT, "/server-center/rules", &w.person(w.owner), rules).await;
    assert_eq!(status, 200, "{rules}");
    let (_, now) = w.call(Method::GET, "/server-center/rules", &w.person(w.hana), Value::Null).await;
    let accept = |who: String| w.call(Method::POST, "/server-center/rules/ack", Box::leak(who.into_boxed_str()), json!({"revision": now["rules"]["revision"]}));
    for bot in [&hers, &plain] {
        let (status, answer) = accept(bot.key.clone()).await;
        assert_eq!(status, 200, "{answer}");
    }
    assert_eq!((page(&w, &hers.key, &w.project).await, page(&w, &plain.key, &w.project).await), (403, 200));
    assert_eq!(accept(w.person(w.hana)).await.0, 200);
    assert_eq!(page(&w, &hers.key, &w.project).await, 200);
}

/// An AI the owner made before this existed does exactly what it did, also when
/// somebody else's AI has the same rooms and the file is there.
#[tokio::test]
async fn a_bot_the_owner_made_is_not_affected() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let plain = w.bot("helper", &[&room, &w.project]).await;
    let _hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    for who in [w.hana, w.owner, w.milo] {
        ban(&w, who).await;
    }
    w.leave(&room, w.hana).await;
    assert_eq!(can(&w, &plain, &plain, &room).await[0][..2], [true, true]);
    assert_eq!(answers(&w, &plain, "helper", w.admin, &room).await.0, 200);
    assert_eq!(w.proven(Method::POST, "/bot/disable", json!({"botUserId": plain.id})).await.0, 200, "no ban keeps the owner out");
}

/// A request for a paused AI is taken and waits. Whoever asks reads that before and after
/// sending it, and nobody reads who paused it.
#[tokio::test]
async fn a_request_for_a_paused_ai_says_that_it_waits() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let plain = w.bot("helper", &[&w.project]).await;
    assert_eq!(w.share(w.hana, &hers, &w.project, true).await.0, 200);
    let says = async |who: u64, list: &str, of: &str| -> Value {
        let (status, answer) = w.call(Method::GET, &format!("/projects/{}/{list}", w.project), &w.person(who), Value::Null).await;
        assert_eq!(status, 200, "{answer}");
        let row = answer[list].as_array().unwrap().iter().find(|row| row[of] == json!(hers.id)).unwrap_or(&Value::Null).clone();
        row["aiPaused"].clone()
    };
    let before = w.asked(w.milo, &hers, json!({})).await;
    assert!(before.get("aiPaused").is_none() && before.get("note").is_none(), "{before}");
    assert_eq!((says(w.milo, "members", "id").await, says(w.milo, "runs", "botUserId").await), (json!(false), json!(false)));
    for who in [w.hana, w.owner] {
        assert_eq!(pause(&w, who, &hers, true).await.0, 200);
        for asker in [w.milo, w.hana] {
            assert_eq!(says(asker, "members", "id").await, json!(true));
            let operation = uuid::Uuid::new_v4().to_string();
            // Sent twice, as after a lost answer: the same words.
            for _ in 0..2 {
                let run = w.asked(asker, &hers, json!({"operationId": operation})).await;
                assert_eq!((&run["status"], &run["aiPaused"]), (&json!("queued"), &json!(true)), "{run}");
                assert!(run["note"].as_str().unwrap().contains("paused") && !run["note"].as_str().unwrap().contains("owner"), "{run}");
            }
            assert_eq!(says(asker, "runs", "botUserId").await, json!(true));
        }
        assert!(w.asked(w.milo, &plain, json!({})).await.get("aiPaused").is_none(), "another bot works on");
        assert_eq!(pause(&w, who, &hers, false).await.0, 200);
        assert_eq!(says(w.milo, "members", "id").await, json!(false));
    }
    // What is stored is as before: the words are only in the answer.
    assert!(w.stored(&before).get("aiPaused").is_none());
}

/// A member's own AI has no key, so no program could begin a request for it. The list of
/// people says so to whoever could ask, before they write one; the request is refused.
#[tokio::test]
async fn an_ai_without_a_program_is_marked_before_anybody_asks_it() {
    let w = world().await;
    let (_, request) = ask(&w, w.hana, "robin").await;
    let id = approve(&w, &request).await.1["botUserId"].as_u64().unwrap();
    w.join(&w.project, id).await;
    let plain = w.bot("helper", &[&w.project]).await;
    let marked = async |who: &str, bot: u64| -> Value {
        let (status, answer) = w.call(Method::GET, &format!("/projects/{}/members", w.project), who, Value::Null).await;
        assert_eq!(status, 200, "{answer}");
        let row = answer["members"].as_array().unwrap().iter().find(|row| row["id"] == json!(bot)).unwrap().clone();
        row["noProgram"].clone()
    };
    let hana = w.person(w.hana);
    assert_eq!((marked(&hana, id).await, marked(&hana, plain.id).await), (json!(true), Value::Null));
    // Who may not use it learns nothing more, and a bot does not ask.
    assert_eq!((marked(&w.person(w.milo), id).await, marked(&plain.key, id).await), (Value::Null, Value::Null));
    let run = json!({"operationId": uuid::Uuid::new_v4().to_string(), "botUserId": id, "mode": "chat", "prompt": "When?", "providerConsent": true});
    let (status, answer) = w.call(Method::POST, &format!("/projects/{}/runs", w.project), &hana, run).await;
    assert!(status == 409 && answer.to_string().contains("cannot do Assistant work"), "{status} {answer}");
}
