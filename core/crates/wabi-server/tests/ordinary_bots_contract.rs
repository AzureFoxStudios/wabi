//! Ordinary bots (what they hear, and their commands) and addresses that post.
//! A real API router, a real WabiDB, made-up accounts.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request},
};
use member_ai_world::{socket_client::Client, *};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use wabi_server::ai_spaces::SpaceMode;
use wabidb::{
    domain::{ChannelKind, MessageExtras},
    engine::wabi_store::WabiStore,
};

async fn rights(w: &World, bot: u64, room: &str, rights: &str) -> (u16, Value) {
    w.proven(Method::POST, "/bot/ais/rights", json!({"botUserId": bot, "channelId": room, "rights": rights})).await
}

async fn make_bot(w: &World, name: &str, room: &str) -> Bot {
    let (status, made) = w.proven(Method::POST, "/bot/create", json!({"username": name})).await;
    assert_eq!(status, 200, "{made}");
    let bot = Bot { id: made["botUserId"].as_u64().unwrap(), key: format!("Bot {}", made["botToken"].as_str().unwrap()) };
    let (status, answer) = rights(w, bot.id, room, "answer").await;
    assert_eq!(status, 200, "{answer}");
    bot
}

async fn commands(w: &World, bot: &Bot, names: &[&str]) {
    let all: Vec<Value> = names.iter().map(|name| json!({"name": name, "description": format!("{name} something")})).collect();
    let (status, answer) = w.call(Method::PUT, "/bot/commands", &bot.key, json!({"commands": all})).await;
    assert_eq!(status, 200, "{answer}");
}

/// A bot with `/roll` in a room with Hana, and the cursor of its first question.
async fn dice(w: &World) -> (Bot, String, String) {
    let room = chat_room(w, "Dice", &[w.owner, w.hana]).await;
    let bot = make_bot(w, "dice", &room).await;
    commands(w, &bot, &["roll"]).await;
    let cursor = begin(w, &bot).await;
    (bot, room, cursor)
}

async fn inbox(w: &World, bot: &Bot, after: Option<&str>, wait: u64) -> (u16, Value) {
    let after = after.map(|after| format!("&after={after}")).unwrap_or_default();
    w.call(Method::GET, &format!("/bot/inbox?wait={wait}{after}"), &bot.key, Value::Null).await
}

fn cursor_of(answer: &Value) -> String {
    answer["cursor"].as_str().unwrap().to_owned()
}

async fn begin(w: &World, bot: &Bot) -> String {
    let (status, first) = inbox(w, bot, None, 0).await;
    assert_eq!((status, &first["fresh"], &first["events"]), (200, &json!(true), &json!([])), "{first}");
    cursor_of(&first)
}

/// What the bot hears next. It waits for it, as a program does.
async fn hears(w: &World, bot: &Bot, cursor: &mut String) -> Vec<Value> {
    let (status, answer) = inbox(w, bot, Some(cursor), 5).await;
    assert_eq!((status, &answer["fresh"]), (200, &json!(false)), "{answer}");
    *cursor = cursor_of(&answer);
    answer["events"].as_array().unwrap().clone()
}

/// Nothing more comes. What was said before this had time to arrive.
async fn hears_nothing(w: &World, bot: &Bot, cursor: &mut String, why: &str) {
    tokio::time::sleep(Duration::from_millis(150)).await;
    let (status, answer) = inbox(w, bot, Some(cursor), 0).await;
    assert_eq!((status, &answer["events"]), (200, &json!([])), "{why}: {answer}");
    *cursor = cursor_of(&answer);
}

/// As the page sends it.
async fn say(w: &World, who: u64, room: &str, text: &str) -> String {
    let (status, sent) = w.call(Method::POST, "/messages", &w.person(who), json!({"channel_id": room, "content": text})).await;
    assert_eq!(status, 200, "{sent}");
    sent["id"].as_str().unwrap().to_owned()
}

/// Stored without the route, with what only the live connection can send.
async fn stored(w: &World, who: u64, room: &str, text: &str, spoiler: bool, reply_to: Option<&str>) -> String {
    let extras = MessageExtras { reply_to: reply_to.map(str::to_owned), ..Default::default() };
    let (id, _) = w.state.wdb.send_message_with_extras(room, who, text, spoiler, &[], extras, uuid::Uuid::new_v4().to_string()).await.unwrap();
    wabi_server::bot_inbox::heard(&w.state, room, &id).await.unwrap();
    id
}

async fn answer(w: &World, bot: &Bot, room: &str, text: &str, to: &str) -> (u16, Value) {
    w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": text, "replyTo": to})).await
}

async fn answered(w: &World, bot: &Bot, room: &str, text: &str, to: &str) -> String {
    let (status, sent) = answer(w, bot, room, text, to).await;
    assert_eq!(status, 200, "{sent}");
    sent["messageId"].as_str().unwrap().to_owned()
}

fn why(answer: &Value) -> &str {
    answer["error"].as_str().unwrap_or_default()
}

async fn space(w: &World, room: &str, mode: Value) {
    let (status, marked) = w.proven(Method::PUT, &format!("/server-center/ai-spaces/{room}"), json!({"mode": mode})).await;
    assert_eq!(status, 200, "{marked}");
}

async fn texts(w: &World, room: &str) -> Vec<String> {
    w.state.wdb.list_messages_typed(room, 100).await.unwrap().into_iter().map(|message| message.content).collect()
}

/// A question that stays open, as its own task.
fn open_question(w: &World, bot: &Bot, after: &str, wait: u64) -> tokio::task::JoinHandle<(u16, Value)> {
    let request = Request::builder().uri(format!("/bot/inbox?wait={wait}&after={after}")).header("authorization", &bot.key).body(Body::empty()).unwrap();
    let app = w.app.clone();
    tokio::spawn(async move {
        let response = app.oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        (status, serde_json::from_slice(&to_bytes(response.into_body(), 4 << 20).await.unwrap()).unwrap_or_default())
    })
}

#[tokio::test]
async fn a_bot_hears_a_mention_a_command_and_an_answer_to_it_and_nothing_else() {
    let w = world().await;
    let (bot, room, mut cursor) = dice(&w).await;

    say(&w, w.hana, &room, "hello everyone").await;
    say(&w, w.hana, &room, "/roll@coin 2d6").await;
    say(&w, w.hana, &room, "/flip").await;
    say(&w, w.hana, &room, "look at https://x.example/@dice").await;
    hears_nothing(&w, &bot, &mut cursor, "nobody called it").await;

    let called = say(&w, w.hana, &room, "@dice hello").await;
    let heard = hears(&w, &bot, &mut cursor).await;
    assert_eq!(heard, [json!({"kind": "mention", "channelId": room, "messageId": called, "text": "@dice hello", "author": {"id": w.hana, "name": "hana"}})]);

    for (text, rest) in [("/roll 2d6", "2d6"), ("/Roll@Dice  2d6 ", "2d6"), ("/roll", "")] {
        let called = say(&w, w.hana, &room, text).await;
        let heard = hears(&w, &bot, &mut cursor).await;
        assert_eq!((heard.len(), &heard[0]["kind"], &heard[0]["command"], &heard[0]["rest"]), (1, &json!("command"), &json!("roll"), &json!(rest)), "{text}");
        answered(&w, &bot, &room, "8", &called).await;
    }

    // An answer to what it said. Whoever called it a moment ago goes on without calling again.
    let eight = w.state.wdb.list_messages_typed(&room, 100).await.unwrap().into_iter().rfind(|message| message.author_user_id == bot.id).unwrap();
    let again = stored(&w, w.hana, &room, "and 3d6?", false, Some(&eight.message_id)).await;
    let heard = hears(&w, &bot, &mut cursor).await;
    assert_eq!((&heard[0]["kind"], &heard[0]["text"]), (&json!("reply"), &json!("and 3d6?")));
    answered(&w, &bot, &room, "11", &again).await;
    // A command for another bot ends that, as an @ for another one does.
    let coin = make_bot(&w, "coin", &room).await;
    commands(&w, &coin, &["flip"]).await;
    say(&w, w.hana, &room, "/flip").await;
    let later = say(&w, w.hana, &room, "and now?").await;
    assert_eq!(answer(&w, &bot, &room, "me?", &later).await.0, 403);
}

/// A live backup waits for everything that is under way, and everybody else waits for the backup.
#[tokio::test]
async fn an_open_question_holds_up_no_backup() {
    let w = world().await;
    let (bot, _room, cursor) = dice(&w).await;
    let question = open_question(&w, &bot, &cursor, 10);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let still = tokio::time::timeout(Duration::from_secs(2), w.state.instance_operations.quiesce())
        .await.expect("the backup waits for a bot that only listens").unwrap();
    assert!(!question.is_finished());
    drop(still);
    let (status, answer) = question.await.unwrap();
    assert_eq!((status, &answer["events"]), (200, &json!([])), "{answer}");
}

#[tokio::test]
async fn a_pause_ends_the_open_questions_at_once_and_loses_nothing() {
    let w = world().await;
    let (bot, room, mut cursor) = dice(&w).await;
    let question = open_question(&w, &bot, &cursor, 25);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let started = Instant::now();
    let (status, paused) = w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": true})).await;
    assert_eq!((status, &paused["inFlightSettled"]), (200, &json!(true)), "{paused}");
    assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
    let (status, refused) = question.await.unwrap();
    assert_eq!((status, why(&refused)), (403, wabi_server::auth_extractor::BOTS_PAUSED_MESSAGE));
    say(&w, w.hana, &room, "@dice while it was paused").await;
    w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": false})).await;
    assert_eq!(hears(&w, &bot, &mut cursor).await.len(), 1);
}

/// For staff, for a role, or Live: no bot could work there.
#[tokio::test]
async fn a_bot_is_not_put_where_it_cannot_work() {
    let w = world().await;
    let owner = w.person(w.owner);
    let (bot, open, _) = dice(&w).await;
    let [staff, role_room, live] = [chat_room(&w, "Staff", &[w.owner]).await, chat_room(&w, "Bakers", &[w.owner]).await, chat_room(&w, "Now", &[w.owner]).await];
    let gate = async |room: &str, gate: Value| assert_eq!(w.call(Method::PUT, &format!("/server-center/channel-gates/{room}"), &owner, gate).await.0, 200);
    gate(&staff, json!({"minRole": "moderator"})).await;
    let (status, roles) = w.call(Method::PUT, "/server-center/community-roles", &owner, json!({"expectedRevision": 0, "roles": [{"id": "community-baker", "name": "Baker", "selfAssignable": false}]})).await;
    assert_eq!(status, 200, "{roles}");
    gate(&role_room, json!({"roleIds": ["community-baker"]})).await;
    assert_eq!(w.call(Method::PUT, &format!("/channels/{live}/retention"), &owner, json!({"retention": "live"})).await.0, 200);

    for (room, reason) in [(&staff, "a staff channel"), (&role_room, "asks for a role"), (&live, "a Live channel")] {
        for (path, body) in [
            ("/bot/addresses", json!({"username": "alerts", "channelId": room})),
            ("/bot/ais/rights", json!({"botUserId": bot.id, "channelId": room, "rights": "answer"})),
            ("/bot/channel-access", json!({"botUserId": bot.id, "channelId": room, "allow": true})),
        ] {
            let (status, refused) = w.proven(Method::POST, path, body).await;
            assert!(status == 400 && why(&refused).contains(reason), "{path}: {status} {refused}");
        }
    }
    // Nothing is left behind: the name is still free.
    let (path, news) = address(&w, "alerts", &open).await;
    // A channel that became one of these later says so to the owner who tries the address.
    gate(&open, json!({"minRole": "admin"})).await;
    assert_eq!(post_to(&w, &path, json!({"text": "hello"})).await.0, 403);
    let (status, tried) = w.call(Method::POST, "/bot/addresses/try", &owner, json!({"botUserId": news})).await;
    assert!(status == 400 && why(&tried).contains("a staff channel"), "{tried}");
    // And what it has can still be taken away.
    assert_eq!(rights(&w, bot.id, &open, "none").await.0, 200);
    // A channel for every signed-in member is open to it.
    gate(&open, json!({"minRole": "member"})).await;
    assert_eq!(rights(&w, bot.id, &open, "answer").await.0, 200);
    // So is one whose role the owner gave it. Nobody else can give one to a bot of the owner's.
    let (status, given) = w.call(Method::PUT, &format!("/server-center/members/{}/roles", bot.id), &owner, json!({"roleIds": ["community-baker"]})).await;
    assert_eq!(status, 200, "{given}");
    assert_eq!(rights(&w, bot.id, &role_room, "answer").await.0, 200);

    // An AI app and a member's own AI go on as they were.
    let ai = ai_of(&w, w.hana, "nova", &[]).await;
    assert_eq!(grant(&w, &ai, &staff).await.0, 200);
}

/// Its cards, its wiki and its files are kept. An address has nothing but the chat.
#[tokio::test]
async fn a_bot_works_in_a_project_whose_chat_is_live_and_an_address_does_not() {
    let w = world().await;
    let (bot, ..) = dice(&w).await;
    let project = w.room("Garden", ChannelKind::Planning, &[w.owner]).await;
    assert_eq!(w.call(Method::PUT, &format!("/channels/{project}/retention"), &w.person(w.owner), json!({"retention": "live"})).await.0, 200);
    let (status, put_in) = rights(&w, bot.id, &project, "answer").await;
    assert_eq!(status, 200, "{put_in}");
    let card = json!({"operationId": uuid::Uuid::new_v4(), "title": "Water the beans", "status": "todo", "priority": "medium"});
    let (status, card) = w.call(Method::POST, &format!("/projects/{project}/tasks"), &bot.key, card).await;
    assert_eq!(status, 200, "{card}");
    let (status, refused) = w.proven(Method::POST, "/bot/addresses", json!({"username": "alerts", "channelId": project})).await;
    assert!(status == 400 && why(&refused).contains("a Live channel"), "{status} {refused}");
}

/// Who may not open the outer one cannot open the inner one.
#[tokio::test]
async fn a_voice_room_inside_a_staff_voice_room_is_refused_like_it() {
    let w = world().await;
    let owner = w.person(w.owner);
    let (bot, ..) = dice(&w).await;
    let outer = w.room("Bridge", ChannelKind::Voice, &[w.owner]).await;
    let middle = w.room("Stairs", ChannelKind::Voice, &[w.owner]).await;
    let inner = w.room("Booth", ChannelKind::Voice, &[w.owner]).await;
    let notes = chat_room(&w, "Notes", &[w.owner]).await;
    for (room, parent) in [(&middle, &outer), (&inner, &middle), (&notes, &outer)] {
        w.state.wdb.update_channel(room, &json!({"parent_id": parent}), w.owner).await.unwrap();
    }
    let gate = async |gate: Value| assert_eq!(w.call(Method::PUT, &format!("/server-center/channel-gates/{outer}"), &owner, gate).await.0, 200);
    gate(json!({"minRole": "moderator"})).await;
    for room in [&outer, &middle, &inner] {
        let (status, refused) = rights(&w, bot.id, room, "answer").await;
        assert!(status == 400 && why(&refused).contains("a staff channel"), "{status} {refused}");
        let (status, refused) = w.proven(Method::POST, "/bot/addresses", json!({"username": "alerts", "channelId": room})).await;
        assert!(status == 400 && why(&refused).contains("a staff channel"), "{status} {refused}");
    }
    // A chat that only stands in there asks nothing of the voice room, so a bot works in it.
    assert_eq!(rights(&w, bot.id, &notes, "answer").await.0, 200);
    let call = say(&w, w.owner, &notes, "@dice hello").await;
    let (status, sent) = answer(&w, &bot, &notes, "7", &call).await;
    assert_eq!(status, 200, "{sent}");

    // For everybody again. The inner one asks that a bot is in the outer ones too, and an address is in one channel only.
    gate(json!({"minRole": "member"})).await;
    for room in [&inner, &middle, &outer] {
        assert_eq!(rights(&w, bot.id, room, "answer").await.0, 200);
    }
    let call = say(&w, w.owner, &inner, "@dice hello").await;
    let (status, sent) = answer(&w, &bot, &inner, "7", &call).await;
    assert_eq!(status, 200, "{sent}");
    let (status, refused) = w.proven(Method::POST, "/bot/addresses", json!({"username": "alerts", "channelId": inner})).await;
    assert!(status == 400 && why(&refused).contains("inside another"), "{status} {refused}");
    let (path, _) = address(&w, "alerts", &outer).await;
    assert_eq!(post_to(&w, &path, json!({"text": "hello"})).await.0, 200);
}

#[tokio::test]
async fn rules_that_people_accept_do_not_silence_bots_and_addresses() {
    let w = world().await;
    let (bot, room, _) = dice(&w).await;
    let (path, _) = address(&w, "news", &room).await;
    let ai = ai_of(&w, w.hana, "nova", &[&room]).await;
    // The owner has nothing to accept, so the calls themselves stay good.
    let (call, other) = (say(&w, w.owner, &room, "/roll 2d6").await, say(&w, w.hana, &room, "@nova hello").await);
    let rules = json!({"text": "Be kind.", "requireAckBeforePosting": true, "materialChange": true});
    assert_eq!(w.call(Method::PUT, "/server-center/rules", &w.person(w.owner), rules).await.0, 200);
    let (status, sent) = post_to(&w, &path, json!({"text": "hello"})).await;
    assert_eq!(status, 200, "{sent}");
    let (status, sent) = answer(&w, &bot, &room, "7", &call).await;
    assert_eq!(status, 200, "{sent}");
    // Hana has not accepted them, and her own AI does not write in her place.
    let (status, refused) = answer(&w, &ai, &room, "hello", &other).await;
    assert!(status == 403 && why(&refused).contains("rules"), "{refused}");
}

#[tokio::test]
async fn a_name_with_private_chats_from_before_is_not_given_to_a_new_bot() {
    let w = world().await;
    let (bot, room, _) = dice(&w).await;
    let chat = w.room("Private", ChannelKind::GroupDm, &[w.hana, w.milo, bot.id]).await;
    stored(&w, w.hana, &chat, "a secret", false, None).await;
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot.id})).await;
    for (path, body) in [("/bot/create", json!({"username": "dice"})), ("/bot/addresses", json!({"username": "dice", "channelId": room}))] {
        let (status, refused) = w.proven(Method::POST, path, body).await;
        assert_eq!((status, why(&refused)), (400, "This name has private chats from before. Take another one"), "{path}");
    }
    assert!(w.state.bot_registry.switched_off().await.contains(&bot.id), "and nobody got a key");
    // Without them it comes back.
    w.state.wdb.remove_channel_member(&chat, bot.id).await.unwrap();
    assert_eq!(w.proven(Method::POST, "/bot/create", json!({"username": "dice"})).await.0, 200);
}

#[tokio::test]
async fn what_waits_is_checked_again_when_it_is_handed_out() {
    let w = world().await;
    let (bot, room, mut cursor) = dice(&w).await;
    let owner = w.person(w.owner);

    say(&w, w.hana, &room, "@dice in a room it leaves").await;
    assert_eq!(rights(&w, bot.id, &room, "none").await.0, 200);
    hears_nothing(&w, &bot, &mut cursor, "the channel was taken away").await;
    assert_eq!(rights(&w, bot.id, &room, "answer").await.0, 200);

    let gone = say(&w, w.hana, &room, "@dice deleted").await;
    w.state.wdb.delete_message(&gone, w.owner).await.unwrap();
    hears_nothing(&w, &bot, &mut cursor, "deleted").await;

    let edited = say(&w, w.hana, &room, "@dice never mind").await;
    w.state.wdb.edit_message(&edited, w.hana, "never mind").await.unwrap();
    hears_nothing(&w, &bot, &mut cursor, "edited so that it calls nobody").await;

    let changed = say(&w, w.hana, &room, "/roll 2d6").await;
    w.state.wdb.edit_message(&changed, w.hana, "/roll 3d6").await.unwrap();
    let heard = hears(&w, &bot, &mut cursor).await;
    assert_eq!((&heard[0]["rest"], &heard[0]["text"]), (&json!("3d6"), &json!("/roll 3d6")), "the words as they are now");

    say(&w, w.hana, &room, "@dice muted").await;
    w.state.wdb.mute_user(&room, w.owner, w.hana, i64::MAX).await.unwrap();
    hears_nothing(&w, &bot, &mut cursor, "its author is muted").await;
    w.state.wdb.unmute_user(&room, w.owner, w.hana).await.unwrap();

    say(&w, w.hana, &room, "@dice paused").await;
    let pause = async |paused: bool| {
        let (status, answer) = w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": paused})).await;
        assert_eq!(status, 200, "{answer}");
    };
    pause(true).await;
    assert_eq!(inbox(&w, &bot, Some(&cursor), 0).await.0, 403);
    pause(false).await;
    assert_eq!(hears(&w, &bot, &mut cursor).await.len(), 1, "nothing was handed out meanwhile, so it still waits");

    say(&w, w.hana, &room, "@dice before the people are alone").await;
    space(&w, &room, json!("human")).await;
    hears_nothing(&w, &bot, &mut cursor, "a human space").await;
    say(&w, w.hana, &room, "@dice among people").await;
    hears_nothing(&w, &bot, &mut cursor, "said in a human space").await;
    say(&w, w.hana, &room, "@dice hidden later").await;
    space(&w, &room, Value::Null).await;
    hears_nothing(&w, &bot, &mut cursor, "what was said there stays hidden").await;

    // A covered message calls it like any other, as it does an AI.
    stored(&w, w.hana, &room, "@dice covered", true, None).await;
    assert_eq!(hears(&w, &bot, &mut cursor).await.len(), 1);

    let guest = w.guest("visitor", &room).await;
    stored(&w, guest, &room, "@dice from a guest", false, None).await;
    hears_nothing(&w, &bot, &mut cursor, "a guest calls no bot").await;

    // And the bot that is off, or has another key, hears nothing at all.
    let (_, renewed) = w.proven(Method::POST, "/bot/rotate", json!({"botUserId": bot.id})).await;
    assert_eq!(inbox(&w, &bot, Some(&cursor), 0).await.0, 401);
    let bot = Bot { id: bot.id, key: format!("Bot {}", renewed["botToken"].as_str().unwrap()) };
    assert_eq!(inbox(&w, &bot, Some(&cursor), 0).await.0, 200);
    assert_eq!(w.call(Method::POST, "/bot/disable", &owner, json!({"botUserId": bot.id})).await.0, 200);
    assert_eq!(inbox(&w, &bot, Some(&cursor), 0).await.0, 401);
}

#[tokio::test]
async fn nothing_of_a_private_chat_or_a_group_is_heard() {
    let w = world().await;
    let (bot, _, mut cursor) = dice(&w).await;
    let dm = format!("dm-user-{}-user-{}", w.hana.min(bot.id), w.hana.max(bot.id));
    w.state.wdb.create_dm_channel(&dm, "dm", Some(&[format!("user-{}", w.hana), format!("user-{}", bot.id)]), w.hana as i64).await.unwrap();
    let group = w.room("Group", ChannelKind::GroupDm, &[w.hana, bot.id]).await;
    for chat in [&dm, &group] {
        w.join(chat, bot.id).await;
        stored(&w, w.hana, chat, "@dice a secret", false, None).await;
        stored(&w, w.hana, chat, "/roll 2d6", false, None).await;
        hears_nothing(&w, &bot, &mut cursor, chat).await;
        let listed = w.call(Method::GET, &format!("/bot/channel-commands?channelId={chat}"), &w.person(w.hana), Value::Null).await;
        assert!(listed.0 != 200 || listed.1["commands"] == json!([]), "{listed:?}");
    }
}

#[tokio::test]
async fn a_bot_keeps_its_place_after_a_restart_and_two_programs_do_not_share_one() {
    let w = world().await;
    let (bot, room, mut cursor) = dice(&w).await;
    for n in 0..201 {
        stored(&w, w.hana, &room, &format!("@dice {n}"), false, None).await;
    }
    let heard = hears(&w, &bot, &mut cursor).await;
    assert_eq!((heard.len(), &heard[0]["text"], &heard[199]["text"]), (200, &json!("@dice 1"), &json!("@dice 200")), "the last two hundred, in their order");

    // Another start: whether the old number is bigger or smaller than the new ones, it begins now and says so.
    let (big, mark) = (cursor.clone(), cursor.split(':').next().unwrap().to_owned());
    let w = w.restart().await;
    begin(&w, &bot).await;
    for n in 0..5 {
        stored(&w, w.hana, &room, &format!("@dice again {n}"), false, None).await;
    }
    for old in [&big, &format!("{mark}:1"), &format!("{mark}:0")] {
        let (status, answer) = inbox(&w, &bot, Some(old), 0).await;
        assert_eq!((status, &answer["fresh"], &answer["events"]), (200, &json!(true), &json!([])), "{old}: {answer}");
        cursor = cursor_of(&answer);
        stored(&w, w.hana, &room, "@dice now", false, None).await;
        assert_eq!(hears(&w, &bot, &mut cursor).await.len(), 1, "and from there on it hears");
    }

    // The newer question wins, and takes what waits.
    let first = open_question(&w, &bot, &cursor, 20);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let second = open_question(&w, &bot, &cursor, 20);
    let (status, ended) = first.await.unwrap();
    assert_eq!((status, why(&ended)), (409, "Another program is listening with this key"));
    say(&w, w.hana, &room, "@dice for the second").await;
    assert_eq!(second.await.unwrap().1["events"].as_array().unwrap().len(), 1);
}

/// One message after the other, each as soon as the last one arrived: a wake-up that gets lost
/// between the look and the wait holds the next one for the whole wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_hundred_messages_wake_a_waiting_program_each_within_a_second() {
    let w = world().await;
    let (bot, room, cursor) = dice(&w).await;
    let (app, key) = (w.app.clone(), bot.key.clone());
    let (arrived, mut next) = tokio::sync::mpsc::unbounded_channel::<String>();
    let listening = tokio::spawn(async move {
        let mut cursor = cursor;
        loop {
            let request = Request::builder().uri(format!("/bot/inbox?wait=25&after={cursor}")).header("authorization", &key).body(Body::empty()).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let answer: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4 << 20).await.unwrap()).unwrap();
            cursor = cursor_of(&answer);
            for event in answer["events"].as_array().unwrap() {
                let _ = arrived.send(event["messageId"].as_str().unwrap().to_owned());
            }
        }
    });
    let mut slowest = Duration::ZERO;
    for n in 0..200 {
        let id = w.state.wdb.send_message(&room, w.hana, &format!("@dice {n}"), false, &[]).await.unwrap();
        let said = Instant::now();
        wabi_server::bot_inbox::heard(&w.state, &room, &id).await.unwrap();
        let got = tokio::time::timeout(Duration::from_secs(5), next.recv()).await.unwrap_or_else(|_| panic!("message {n} woke nobody"));
        assert_eq!(got.unwrap(), id);
        slowest = slowest.max(said.elapsed());
    }
    listening.abort();
    assert!(slowest < Duration::from_secs(1), "{slowest:?}");
}

#[tokio::test]
async fn an_open_question_ends_with_the_server_and_with_its_key() {
    let w = world().await;
    let (bot, _, cursor) = dice(&w).await;
    let (waiting, started) = (open_question(&w, &bot, &cursor, 25), Instant::now());
    tokio::time::sleep(Duration::from_millis(200)).await;
    let (status, renewed) = w.proven(Method::POST, "/bot/rotate", json!({"botUserId": bot.id})).await;
    assert_eq!(status, 200);
    assert_eq!(waiting.await.unwrap().0, 401, "a key that is no longer good gets no answer");
    // The page waits for the new program, and the end of the old one is not it.
    let key_used = async || w.call(Method::GET, "/bot/ais", &w.person(w.owner), Value::Null).await.1["ais"][0]["keyUsed"].clone();
    assert_eq!(key_used().await, false);
    let bot = Bot { id: bot.id, key: format!("Bot {}", renewed["botToken"].as_str().unwrap()) };
    let cursor = begin(&w, &bot).await;
    assert_eq!(key_used().await, true);
    let waiting = open_question(&w, &bot, &cursor, 25);
    tokio::time::sleep(Duration::from_millis(200)).await;
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot.id})).await;
    assert_eq!(waiting.await.unwrap().0, 401, "nor does one that was taken away");
    assert!(started.elapsed() < Duration::from_secs(8), "and it hears that at once: {:?}", started.elapsed());

    let other = make_bot(&w, "coin", &chat_room(&w, "Coins", &[w.owner]).await).await;
    let cursor = begin(&w, &other).await;
    let (waiting, started) = (open_question(&w, &other, &cursor, 25), Instant::now());
    tokio::time::sleep(Duration::from_millis(200)).await;
    w.state.stop.send(true).unwrap();
    let (status, answer) = waiting.await.unwrap();
    assert_eq!((status, &answer["events"]), (200, &json!([])), "{answer}");
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fifty_bots_that_listen_hold_nobody_up() {
    let w = world().await;
    let room = chat_room(&w, "Full", &[w.owner, w.hana]).await;
    let mut waiting = Vec::new();
    for n in 0..50 {
        let bot = w.bot(&format!("bot-{n}"), &[&room]).await;
        let cursor = begin(&w, &bot).await;
        waiting.push(open_question(&w, &bot, &cursor, 20));
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let started = Instant::now();
    say(&w, w.hana, &room, &(0..50).map(|n| format!("@bot-{n} ")).collect::<String>()).await;
    assert!(started.elapsed() < Duration::from_secs(2), "the message itself: {:?}", started.elapsed());
    for question in waiting {
        let (status, answer) = question.await.unwrap();
        assert_eq!((status, answer["events"].as_array().unwrap().len()), (200, 1), "{answer}");
    }
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
}

/// Each answers what it hears with the command of the other, for as long as it hears anything.
async fn play(w: &World, room: &str, one: &Bot, two: &Bot) -> usize {
    let mut cursors = [begin(w, one).await, begin(w, two).await];
    say(w, w.hana, room, "/roll").await;
    let mut posts = 0;
    for turn in 0..60 {
        let (bot, says) = if turn % 2 == 0 { (one, "/flip") } else { (two, "/roll") };
        tokio::time::sleep(Duration::from_millis(60)).await;
        let (status, heard) = inbox(w, bot, Some(&cursors[turn % 2]), 0).await;
        assert_eq!(status, 200, "{heard}");
        cursors[turn % 2] = cursor_of(&heard);
        for event in heard["events"].as_array().unwrap() {
            assert_eq!(event["kind"], "command");
            if answer(w, bot, room, says, event["messageId"].as_str().unwrap()).await.0 == 200 {
                posts += 1;
            }
        }
    }
    posts
}

#[tokio::test]
async fn two_bots_that_call_each_other_meet_the_limits_of_ais() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana]).await;
    let (one, two) = (make_bot(&w, "dice", &room).await, make_bot(&w, "coin", &room).await);
    commands(&w, &one, &["roll"]).await;
    commands(&w, &two, &["flip"]).await;

    // Not in a room that is not marked for it: the second one is not even asked.
    assert_eq!(play(&w, &room, &one, &two).await, 1);

    wabi_server::ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let posts = play(&w, &room, &one, &two).await;
    assert!((2..=10).contains(&posts), "commands count as calls, up to the limit of 10: {posts}");

    // The same when they may post without being called, which has no limit of its own.
    for bot in [&one, &two] {
        assert_eq!(rights(&w, bot.id, &room, "unasked").await.0, 200);
    }
    let posts = play(&w, &room, &one, &two).await;
    assert!((1..=10).contains(&posts), "{posts}");
    for bot in [&one, &two] {
        assert_eq!(rights(&w, bot.id, &room, "answer").await.0, 200);
    }

    // An answer that calls nobody is no call, and one message gets one answer.
    let called = say(&w, w.hana, &room, "/roll").await;
    let plain = answered(&w, &one, &room, "4", &called).await;
    let (status, refused) = answer(&w, &two, &room, "heads", &plain).await;
    assert_eq!(status, 403, "{refused}");
    assert!(why(&refused).contains("does not @-mention"), "{refused}");
}

#[tokio::test]
async fn the_second_answer_to_an_ais_command_is_refused() {
    let w = world().await;
    let room = chat_room(&w, "Talk", &[w.owner, w.hana]).await;
    wabi_server::ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let (one, two) = (make_bot(&w, "dice", &room).await, make_bot(&w, "coin", &room).await);
    commands(&w, &one, &["roll"]).await;
    commands(&w, &two, &["flip"]).await;
    let called = say(&w, w.hana, &room, "/roll").await;
    let flip = answered(&w, &one, &room, "/flip", &called).await;
    answered(&w, &two, &room, "heads", &flip).await;
    let (status, refused) = answer(&w, &two, &room, "tails", &flip).await;
    assert_eq!((status, why(&refused)), (403, "This bot already answered that message"));
}

#[tokio::test]
async fn commands_have_rules_and_the_menu_shows_what_works_here() {
    let w = world().await;
    let (one, room, _) = dice(&w).await;
    let long = "x".repeat(33);
    for (name, description) in [("help", "x"), ("poll", "x"), ("Ro ll", "x"), ("", "x"), (long.as_str(), "x"), ("roll", ""), ("roll", "d".repeat(101).as_str())] {
        let (status, answer) = w.call(Method::PUT, "/bot/commands", &one.key, json!({"commands": [{"name": name, "description": description}]})).await;
        assert_eq!(status, 400, "{name}: {answer}");
    }
    let many: Vec<Value> = (0..31).map(|n| json!({"name": format!("c{n}"), "description": "x"})).collect();
    assert_eq!(w.call(Method::PUT, "/bot/commands", &one.key, json!({"commands": many})).await.0, 400);
    assert_eq!(w.call(Method::PUT, "/bot/commands", &w.person(w.owner), json!({"commands": []})).await.0, 403);

    let listed = async |who: &str| w.call(Method::GET, &format!("/bot/channel-commands?channelId={room}"), who, Value::Null).await;
    let hana = w.person(w.hana);
    let typed = async || listed(&hana).await.1["commands"].as_array().unwrap().iter().map(|row| row["typed"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(typed().await, ["/roll"]);
    let two = make_bot(&w, "Big Dice", &room).await;
    commands(&w, &two, &["roll", "flip"]).await;
    assert_eq!(typed().await, ["/flip", "/roll@dice", "/roll@bigdice"]);
    let mut cursor = begin(&w, &two).await;
    say(&w, w.hana, &room, "/roll@bigdice 2d6").await;
    assert_eq!(hears(&w, &two, &mut cursor).await[0]["rest"], "2d6", "what the menu types calls it");

    assert_eq!(listed(&w.person(w.milo)).await.0, 403, "not in this room");
    assert_eq!(listed(&one.key).await.0, 403);
    assert_eq!(rights(&w, two.id, &room, "read").await.0, 200);
    assert_eq!(typed().await, ["/roll"], "one that only reads here answers nobody");
    // Nor does one in an announcement channel it was not picked for.
    let news = w.room("Updates", ChannelKind::Announcement, &[w.owner, w.hana]).await;
    let in_news = async || w.call(Method::GET, &format!("/bot/channel-commands?channelId={news}"), &w.person(w.owner), Value::Null).await.1["commands"].as_array().unwrap().len();
    for (given, shown) in [("read", 0), ("answer", 1), ("read", 0)] {
        assert_eq!(rights(&w, one.id, &news, given).await.0, 200);
        assert_eq!(in_news().await, shown, "{given}");
    }
    // Nothing said in a Live channel is kept, so nobody hears it there.
    let keeps = async |label: &str| assert_eq!(w.call(Method::PUT, &format!("/channels/{room}/retention"), &w.person(w.owner), json!({"retention": label})).await.0, 200);
    keeps("live").await;
    assert!(typed().await.is_empty());
    keeps("forever").await;
    assert_eq!(typed().await, ["/roll"]);
    w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": true})).await;
    assert!(typed().await.is_empty());
    w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": false})).await;
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": one.id})).await;
    assert!(typed().await.is_empty());
}

const FIRST: &str = "0031-FE0F-20E3";
const SECOND: &str = "0032-FE0F-20E3";

fn poll_block(question: &str, end: &str) -> String {
    format!("```poll\n{question}\n- Hana\n- Nobody\none answer\nends: {end}\n```")
}

/// As the page votes. `Err`: the code of the refusal.
async fn votes(voter: &mut Client, room: &str, message: &str, sign: &str) -> Result<(), Value> {
    voter.emit("add-emoji-reaction", json!({"channelId": room, "messageId": message, "emojiId": sign})).await;
    let (name, told) = voter.one_of(&["emoji-reaction-added", "reaction-error"]).await;
    if name == "reaction-error" { Err(told["code"].clone()) } else { Ok(()) }
}

/// A message as the history gives it to whoever asks.
async fn read_as(w: &World, who: &str, room: &str, message: &str) -> Value {
    let (status, history) = w.call(Method::GET, &format!("/messages/{room}"), who, Value::Null).await;
    assert_eq!(status, 200, "{history}");
    history["messages"].as_array().unwrap().iter().find(|row| row["id"] == message).unwrap_or_else(|| panic!("{message} is not in {history}")).clone()
}

/// A vote is a number sign under a message. A bot gets it counted, beside the answer it is for.
/// That a bot cannot vote is in `socket_key_kinds_contract.rs`: its key opens no live connection,
/// and nothing else takes a reaction.
#[tokio::test]
async fn a_bot_gets_a_poll_with_its_votes_counted() {
    let w = world().await;
    let (bot, room, mut cursor) = dice(&w).await;
    let text = poll_block("Who throws first, @dice?", "2099-01-04T20:00Z");
    let message = say(&w, w.hana, &room, &text).await;
    let told = |votes: [u64; 2]| json!({
        "question": "Who throws first, @dice?", "severalAnswers": false, "ends": "2099-01-04T20:00:00.000Z", "ended": false,
        "answers": [{"answer": "Hana", "votes": votes[0]}, {"answer": "Nobody", "votes": votes[1]}],
    });
    let event = &hears(&w, &bot, &mut cursor).await[0];
    assert_eq!((&event["kind"], &event["text"], &event["command"]), (&json!("mention"), &json!(text), &Value::Null));
    assert_eq!(event["poll"], told([0, 0]));

    let app = with_sockets(&w);
    let (mut hana, mut owner) = (socket(&w, &app, w.hana).await, socket(&w, &app, w.owner).await);
    for voter in [&mut hana, &mut owner] {
        voter.emit("join-channel", json!(room)).await;
        voter.event("channel-messages").await;
    }
    votes(&mut hana, &room, &message, SECOND).await.unwrap();
    votes(&mut owner, &room, &message, FIRST).await.unwrap();
    // One answer each: an older app can leave two, and then the upper one counts.
    w.state.wdb.add_reaction(&message, w.owner, SECOND).await.unwrap();
    assert_eq!(read_as(&w, &bot.key, &room, &message).await["poll"], told([1, 1]));
    assert_eq!(read_as(&w, &w.person(w.hana), &room, &message).await.get("poll"), None, "the page counts itself");

    // Its own poll, asked when somebody called it.
    let called = say(&w, w.hana, &room, "/roll").await;
    let event = hears(&w, &bot, &mut cursor).await.remove(0);
    assert_eq!((&event["kind"], event.get("poll")), (&json!("command"), None), "no poll in it");
    let own = answered(&w, &bot, &room, &poll_block("Again?", "2099-01-04T20:00Z"), &called).await;
    votes(&mut hana, &room, &own, FIRST).await.unwrap();
    assert_eq!(read_as(&w, &bot.key, &room, &own).await["poll"]["answers"][0], json!({"answer": "Hana", "votes": 1}));
}

/// The page gets a command of its own that a bot has had for months.
#[tokio::test]
async fn a_command_the_page_took_later_is_the_pages() {
    let w = world().await;
    let (bot, room, _) = dice(&w).await;
    let poll = wabi_server::bot_inbox::BotCommand { name: "poll".into(), description: "ask everybody".into() };
    w.state.bot_commands.set(bot.id, vec![poll]).unwrap();
    let mut cursor = begin(&w, &bot).await;
    say(&w, w.hana, &room, "/poll pizza or pasta").await;
    hears_nothing(&w, &bot, &mut cursor, "/poll belongs to the page").await;
    let listed = w.call(Method::GET, &format!("/bot/channel-commands?channelId={room}"), &w.person(w.hana), Value::Null).await.1;
    assert_eq!(listed["commands"], json!([]));
}

#[tokio::test]
async fn a_bot_that_was_removed_can_be_made_again_and_starts_with_nothing() {
    let w = world().await;
    let (bot, room, _) = dice(&w).await;
    say(&w, w.hana, &room, "@dice hello").await;
    // The owner made it a Baker, and it works in the Bakers' channel.
    let (owner, bakers) = (w.person(w.owner), chat_room(&w, "Bakers", &[w.owner]).await);
    for (path, body) in [
        ("/server-center/community-roles".to_owned(), json!({"expectedRevision": 0, "roles": [{"id": "community-baker", "name": "Baker", "selfAssignable": false}]})),
        (format!("/server-center/channel-gates/{bakers}"), json!({"roleIds": ["community-baker"]})),
        (format!("/server-center/members/{}/roles", bot.id), json!({"roleIds": ["community-baker"]})),
    ] {
        let (status, answer) = w.call(Method::PUT, &path, &owner, body).await;
        assert_eq!(status, 200, "{path}: {answer}");
    }
    assert_eq!(rights(&w, bot.id, &bakers, "answer").await.0, 200);
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot.id})).await;
    let (status, again) = w.proven(Method::POST, "/bot/create", json!({"username": "@Dice"})).await;
    assert_eq!((status, &again["botUserId"], &again["username"]), (200, &json!(bot.id), &json!("Dice")), "{again}");
    let again = Bot { id: bot.id, key: format!("Bot {}", again["botToken"].as_str().unwrap()) };
    assert_eq!(inbox(&w, &bot, None, 0).await.0, 401, "the old key stays dead");
    assert_eq!(w.call(Method::GET, "/bot/commands", &again.key, Value::Null).await.1["commands"], json!([]));
    assert_eq!(w.call(Method::GET, "/bot/rooms", &again.key, Value::Null).await.1["rooms"], json!([]));
    let (status, refused) = rights(&w, bot.id, &bakers, "answer").await;
    assert!(status == 400 && why(&refused).contains("asks for a role"), "it is still a Baker: {status} {refused}");

    // Nobody else's name, and nothing that is no name.
    for name in ["hana", "Dice", "", "a\u{200b}b"] {
        assert_eq!(w.proven(Method::POST, "/bot/create", json!({"username": name})).await.0, 400, "{name:?}");
        assert_eq!(w.proven(Method::POST, "/bot/addresses", json!({"username": name, "channelId": room})).await.0, 400, "{name:?}");
    }
    // An address of that name, after the bot is gone again: one right, no key.
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot.id})).await;
    let (address, _) = address(&w, "Dice", &room).await;
    assert_eq!(post_to(&w, &address, json!({"text": "hello"})).await.0, 200);
    assert_eq!(inbox(&w, &again, None, 0).await.0, 401);
}

// ---- Addresses that post

/// The paths of a new address (this router has no `/api` in front), and its bot.
async fn address(w: &World, name: &str, room: &str) -> (String, u64) {
    let (status, made) = w.proven(Method::POST, "/bot/addresses", json!({"username": name, "channelId": room})).await;
    assert_eq!(status, 200, "{made}");
    (path_of(&made), made["botUserId"].as_u64().unwrap())
}

fn path_of(made: &Value) -> String {
    made["address"].as_str().unwrap().trim_start_matches("/api").to_owned()
}

struct Reply {
    status: u16,
    body: Value,
    retry: Option<String>,
}

async fn send(w: &World, path: &str, kind: Option<&str>, headers: &[(&str, &str)], body: impl Into<Body>) -> Reply {
    let mut request = Request::builder().method(Method::POST).uri(path);
    if let Some(kind) = kind {
        request = request.header("content-type", kind);
    }
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = w.app.clone().oneshot(request.body(body.into()).unwrap()).await.unwrap();
    let status = response.status().as_u16();
    let retry = response.headers().get("retry-after").map(|value| value.to_str().unwrap().to_owned());
    let bytes = to_bytes(response.into_body(), 1 << 20).await.unwrap();
    let body = if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes))) };
    Reply { status, body, retry }
}

async fn post_to(w: &World, path: &str, body: Value) -> (u16, Value) {
    let reply = send(w, path, Some("application/json"), &[], body.to_string()).await;
    (reply.status, reply.body)
}

const FORM: &str = "application/x-www-form-urlencoded";

#[tokio::test]
async fn an_address_takes_plain_text_discords_form_and_githubs() {
    let w = world().await;
    let room = chat_room(&w, "News", &[w.owner, w.hana]).await;
    let (path, _) = address(&w, "news", &room).await;
    let github = format!("{path}/github");
    let ok = json!({"ok": true});

    assert_eq!(post_to(&w, &path, json!({"text": "plain"})).await, (200, ok.clone()));
    // What Discord's programs wait for.
    let discord = json!({"content": "discord", "username": "Somebody", "avatar_url": "https://x.example/a.png", "embeds": [{"title": "T", "description": "D", "fields": [{"name": "a", "value": "b"}]}]});
    assert_eq!(post_to(&w, &path, discord).await, (204, Value::Null));
    assert_eq!(post_to(&w, &format!("{path}?wait=true"), json!({"content": "discord waits"})).await, (200, ok.clone()));
    // A file came along, larger than any text may be: the text is taken, the file is not.
    let mut form = b"--b\r\nContent-Disposition: form-data; name=\"files[0]\"; filename=\"a.bin\"\r\n\r\n".to_vec();
    form.extend(vec![b'x'; 300_000]);
    form.extend(b"\r\n--b\r\nContent-Disposition: form-data; name=\"payload_json\"\r\nContent-Type: application/json\r\n\r\n{\"content\":\"with a file -\"}\r\n--b--\r\n");
    assert_eq!(send(&w, &path, Some("multipart/form-data; boundary=b"), &[], form).await.status, 204);
    // curl, with and without JSON.
    for body in ["content=from+curl%21", r#"{"content":"curl calls JSON a form"}"#] {
        assert_eq!(send(&w, &path, Some(FORM), &[], body).await.status, 204, "{body}");
    }
    assert_eq!(send(&w, &path, None, &[], r#"{"text":"no type"}"#).await.status, 200);

    // GitHub sends a form unless somebody changes it.
    let push = json!({"ref": "refs/heads/feature/dice", "commits": [{}, {}], "compare": "https://github.example/c", "sender": {"login": "hana"}, "repository": {"full_name": "club/app"}}).to_string();
    let encoded = format!("payload={}", urlencoding::encode(&push));
    assert_eq!(send(&w, &github, Some(FORM), &[("x-github-event", "push")], encoded).await.status, 200);
    assert_eq!(send(&w, &github, Some("application/json"), &[("x-github-event", "push")], push).await.status, 200);
    let starred = send(&w, &github, Some("application/json"), &[("x-github-event", "star")], "{}").await;
    assert_eq!((starred.status, starred.body), (200, json!({"ok": true, "posted": false})));

    let pushed = "hana pushed 2 commits to feature/dice in club/app\nhttps://github.example/c";
    assert_eq!(texts(&w, &room).await, [
        "plain", "discord\nT\nD\na: b", "discord waits", "with a file -", "from curl!", "curl calls JSON a form", "no type", pushed, pushed,
    ]);
}

#[tokio::test]
async fn whoever_has_no_good_address_learns_nothing() {
    let w = world().await;
    let room = chat_room(&w, "News", &[w.owner, w.hana]).await;
    let (path, bot) = address(&w, "news", &room).await;
    let (renewed, made) = w.proven(Method::POST, "/bot/addresses/renew", json!({"botUserId": bot})).await;
    assert_eq!(renewed, 200, "{made}");
    let fresh = path_of(&made);
    let id = fresh.split('/').nth(2).unwrap();
    let nobody = format!("/hooks/{}/whs_dead", "0".repeat(32));
    let (wrong, unknown) = (json!({"error": "Not found", "type": "NotFound"}), "x".repeat(70_000));
    for dead in [path.clone(), nobody, format!("/hooks/{id}/whs_wrong"), format!("/hooks/{id}/{}", "%FF"), format!("/hooks/{id}/whs_wrong/github")] {
        // Whatever it sends, it is the same: nothing of it was read.
        for body in [r#"{"text":"x"}"#, "no json", "", unknown.as_str()] {
            let reply = send(&w, &dead, Some("application/json"), &[], body.to_owned()).await;
            assert!((reply.status, &reply.body) == (404, &wrong) || dead.ends_with("%FF") && reply.status == 400, "{dead}: {} {}", reply.status, reply.body);
            assert!(reply.retry.is_none());
        }
    }
    assert_eq!(post_to(&w, &fresh, json!({"text": "the new one"})).await.0, 200);
    // What is stored opens nothing, and the secret is in no file.
    let secret = fresh.rsplit('/').next().unwrap();
    for entry in std::fs::read_dir(w.dir.path()).unwrap().flatten().filter(|entry| entry.path().is_file()) {
        assert!(!String::from_utf8_lossy(&std::fs::read(entry.path()).unwrap()).contains(secret), "{:?}", entry.path());
    }

    // Removed: it is dead, also when the file of addresses could not be saved then.
    let file = w.dir.path().join("bot_addresses.json");
    let before = std::fs::read(&file).unwrap();
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot})).await;
    assert_eq!(post_to(&w, &fresh, json!({"text": "gone"})).await.0, 404);
    std::fs::write(&file, before).unwrap();
    let w = w.restart().await;
    assert!(w.state.bot_addresses.is_address(bot), "the old list is back");
    assert_eq!(post_to(&w, &fresh, json!({"text": "gone"})).await, (404, wrong));
    assert_eq!(w.proven(Method::POST, "/bot/addresses/renew", json!({"botUserId": bot})).await.0, 404);
    assert_eq!(texts(&w, &room).await, ["the new one"]);
}

#[tokio::test]
async fn an_address_has_limits_and_says_them_without_names() {
    let w = world().await;
    let room = chat_room(&w, "Secret plans", &[w.owner, w.hana]).await;
    let (path, bot) = address(&w, "news", &room).await;
    let github = format!("{path}/github");
    for nothing in [json!({"text": ""}), json!({"text": "  \n "}), json!({"text": "\u{200b}"}), json!({"content": ""}), json!({"embeds": []}), json!({}), json!([1]), json!({"text": 5})] {
        let (status, answer) = post_to(&w, &path, nothing.clone()).await;
        assert_eq!(status, 400, "{nothing}");
        assert!(why(&answer).contains("There is no text"), "{answer}");
    }
    assert_eq!(why(&send(&w, &path, Some("application/json"), &[], "no json").await.body), "This is no JSON");
    let (status, long) = post_to(&w, &path, json!({"text": "a".repeat(20_001)})).await;
    assert!(status == 400 && why(&long).contains("20,000"), "{long}");
    assert_eq!(send(&w, &path, Some("application/json"), &[], json!({"text": "a".repeat(70_000)}).to_string()).await.status, 413);
    let big = |size: usize| json!({"action": "labeled", "x": "a".repeat(size)}).to_string();
    for (size, status) in [(900_000, 200), (1_100_000, 413)] {
        assert_eq!(send(&w, &github, Some("application/json"), &[("x-github-event", "issues")], big(size)).await.status, status, "{size}");
    }
    assert!(texts(&w, &room).await.is_empty());

    // Thirty a minute, and a new address does not begin again.
    let (path, limited) = address(&w, "much", &room).await;
    for _ in 0..30 {
        assert_eq!(post_to(&w, &path, json!({"text": "n"})).await.0, 200);
    }
    let much = send(&w, &path, Some("application/json"), &[], r#"{"text":"n"}"#).await;
    let seconds: u64 = much.retry.unwrap().parse().unwrap();
    assert_eq!((much.status, &much.body["retry_after"]), (429, &json!(seconds)));
    assert!((1..=60).contains(&seconds));
    let (_, made) = w.proven(Method::POST, "/bot/addresses/renew", json!({"botUserId": limited})).await;
    assert_eq!(post_to(&w, &path_of(&made), json!({"text": "n"})).await.0, 429);

    // What stops bots stops it, and the answer names neither the room nor the filter.
    let rule = json!({"id": "r1", "enabled": true, "name": "No turnips", "pattern": "turnip", "match": "contains", "caseSensitive": false, "action": "delete", "timeoutMinutes": 10, "reason": "Say it kindly"});
    assert_eq!(w.call(Method::PUT, "/server-center/safety", &w.person(w.owner), json!({"enabled": true, "rules": [rule]})).await.0, 200);
    let (path, bot) = (address(&w, "third", &room).await.0, bot);
    // Word for word, so that no name of a room, a person or a filter gets in.
    let not_taken = json!({"error": "This post was not taken. The owner of the server can read why, in the log of this address", "type": "Forbidden"});
    assert_eq!(post_to(&w, &path, json!({"text": "a turnip"})).await, (403, not_taken.clone()));
    w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": true})).await;
    let paused = json!({"error": "Bots are paused on this server. Try again later", "type": "Unavailable"});
    assert_eq!(post_to(&w, &path, json!({"text": "hello"})).await, (503, paused));
    w.proven(Method::POST, "/admin/policies/bots_paused", json!({"paused": false})).await;
    space(&w, &room, json!("human")).await;
    assert_eq!(post_to(&w, &path, json!({"text": "hello"})).await, (403, not_taken));
    assert_eq!(w.call(Method::POST, "/bot/addresses/try", &w.person(w.owner), json!({"botUserId": bot})).await.0, 403);
    space(&w, &room, Value::Null).await;
    let (status, tried) = w.call(Method::POST, "/bot/addresses/try", &w.person(w.owner), json!({"botUserId": bot})).await;
    assert_eq!((status, tried), (200, json!({"ok": true})));
}

#[tokio::test]
async fn an_address_has_one_right_and_calls_nobody() {
    let w = world().await;
    let (dice, room, mut cursor) = dice(&w).await;
    let elsewhere = chat_room(&w, "Elsewhere", &[w.owner, w.hana]).await;
    let (path, bot) = address(&w, "news", &room).await;

    for body in [json!({"botUserId": bot, "channelId": elsewhere, "rights": "unasked"}), json!({"botUserId": bot, "channelId": elsewhere, "rights": "read"})] {
        let (status, refused) = w.proven(Method::POST, "/bot/ais/rights", body).await;
        assert!(status == 409 && why(&refused).contains("one channel"), "{refused}");
    }
    assert_eq!(w.proven(Method::POST, "/bot/channel-access", json!({"botUserId": bot, "channelId": elsewhere, "allow": true})).await.0, 409);
    assert_eq!(w.proven(Method::POST, "/bot/project-access", json!({"botUserId": bot, "channelId": w.project, "allow": true})).await.0, 409);
    assert!(w.proven(Method::POST, "/bot/unprompted", json!({"botUserId": bot, "channelId": elsewhere, "allow": true})).await.0 >= 400);
    assert_eq!(w.proven(Method::POST, "/bot/rotate", json!({"botUserId": bot})).await.0, 409, "nobody gets a key for it");
    // Taken away and given back in its own channel.
    assert_eq!(rights(&w, bot, &room, "none").await.0, 200);
    assert_eq!(post_to(&w, &path, json!({"text": "no"})).await.0, 403);
    assert_eq!(rights(&w, bot, &room, "unasked").await.0, 200);

    // Nobody knows who sends this, so it wakes no bot, whatever it says.
    for text in ["/roll 2d6", "@dice hello", "see https://medium.example/@hana/post and @hana, @everyone"] {
        assert_eq!(post_to(&w, &path, json!({"text": text})).await.0, 200);
    }
    hears_nothing(&w, &dice, &mut cursor, "an address calls no bot").await;
    let said = w.state.wdb.list_messages_typed(&room, 10).await.unwrap();
    assert_eq!(said[1].content, "@\u{200b}dice hello");
    assert_eq!(said[2].content, "see https://medium.example/@hana/post and @\u{200b}hana, @\u{200b}everyone", "a link stays as it is");
    for message in &said {
        let (status, refused) = answer(&w, &dice, &room, "8", &message.message_id).await;
        assert_eq!(status, 403, "{refused}");
    }

    // In an announcement channel it is picked, like an AI, and nowhere without a chat.
    let news = w.room("Updates", ChannelKind::Announcement, &[w.owner, w.hana]).await;
    let (path, _) = address(&w, "updates", &news).await;
    assert_eq!(post_to(&w, &path, json!({"text": "Version 2"})).await.0, 200);
    let wiki = w.room("Pages", ChannelKind::Wiki, &[w.owner]).await;
    let accounts = w.state.wdb.list_users().await.unwrap().len();
    assert_eq!(w.proven(Method::POST, "/bot/addresses", json!({"username": "pages", "channelId": wiki})).await.0, 400);
    assert_eq!(w.state.wdb.list_users().await.unwrap().len(), accounts, "and nothing is left of it");

    let listed = w.call(Method::GET, "/bot/ais", &w.person(w.owner), Value::Null).await.1;
    let row = listed["ais"].as_array().unwrap().iter().find(|row| row["botUserId"] == bot).unwrap();
    assert_eq!((&row["kind"], &row["posts"]), (&json!("address"), &json!({"id": room, "name": "Dice"})));
}

/// It can ask, like everybody who writes. It calls no bot with it, and the end holds for its poll too.
#[tokio::test]
async fn a_poll_from_an_address_is_like_any_other() {
    let w = world().await;
    let (dice, room, mut cursor) = dice(&w).await;
    let (path, _) = address(&w, "news", &room).await;
    for (body, taken) in [
        (json!({"text": "/poll Where do we eat?"}), 200),
        (json!({"content": poll_block("Who throws, @dice?", "2099-01-04T20:00Z")}), 204),
        (json!({"text": poll_block("Who threw?", "2026-01-04T20:00Z")}), 200),
    ] {
        assert_eq!(post_to(&w, &path, body).await.0, taken);
    }
    hears_nothing(&w, &dice, &mut cursor, "an address calls no bot, with a poll neither").await;
    let said = w.state.wdb.list_messages_typed(&room, 10).await.unwrap();
    assert_eq!(said[0].content, "/poll Where do we eat?", "only words");
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    hana.emit("join-channel", json!(room)).await;
    hana.event("channel-messages").await;
    votes(&mut hana, &room, &said[1].message_id, FIRST).await.unwrap();
    assert_eq!(votes(&mut hana, &room, &said[2].message_id, FIRST).await, Err(json!("poll_over")));
    let seen = |at: usize| read_as(&w, &dice.key, &room, &said[at].message_id);
    assert_eq!(seen(0).await.get("poll"), None);
    assert_eq!(seen(1).await["poll"]["answers"], json!([{"answer": "Hana", "votes": 1}, {"answer": "Nobody", "votes": 0}]));
    assert_eq!((&seen(2).await["poll"]["ended"], &seen(2).await["poll"]["answers"][0]["votes"]), (&json!(true), &json!(0)));
}

/// In an AI space bots may call each other. What came through an address is nobody's call, also
/// when the address is gone a moment later; what its account writes as a bot later is.
#[tokio::test]
async fn posts_of_an_address_that_is_gone_still_call_nobody() {
    let w = world().await;
    let (dice, room, mut cursor) = dice(&w).await;
    wabi_server::ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let (path, news) = address(&w, "news", &room).await;
    assert_eq!(post_to(&w, &path, json!({"text": "/roll 2d6"})).await.0, 200);
    let posted = w.state.wdb.list_messages_typed(&room, 10).await.unwrap().pop().unwrap().message_id;
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": news})).await;
    hears_nothing(&w, &dice, &mut cursor, "the address is gone").await;
    wabi_server::bot_inbox::heard(&w.state, &room, &posted).await.unwrap();
    hears_nothing(&w, &dice, &mut cursor, "and its post is heard only now").await;
    assert_eq!(answer(&w, &dice, &room, "8", &posted).await.0, 403);

    let again = make_bot(&w, "news", &room).await;
    assert_eq!(again.id, news);
    assert_eq!(answer(&w, &dice, &room, "8", &posted).await.0, 403);
    let called = say(&w, w.hana, &room, "@news what is new?").await;
    answered(&w, &again, &room, "/roll 2d6", &called).await;
    assert_eq!(hears(&w, &dice, &mut cursor).await.len(), 1, "as a bot it calls others");
}

/// The page draws a preview or a picture for a link, which tells the other side who reads here.
/// Nobody knows who sent this, so its links are marked, also when the address is long gone.
#[tokio::test]
async fn links_of_an_address_are_marked_live_and_later() {
    let w = world().await;
    let (dice, room, _) = dice(&w).await;
    let (path, bot) = address(&w, "news", &room).await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    hana.emit("join-channel", json!(room)).await;
    hana.event("channel-messages").await;
    assert_eq!(post_to(&w, &path, json!({"text": "https://x.example/a.png"})).await.0, 200);
    let live = hana.event("message").await;
    assert_eq!((&live["message"]["text"], &live["message"]["plainLinks"]), (&json!("https://x.example/a.png"), &json!(true)), "{live}");
    let called = say(&w, w.hana, &room, "/roll https://x.example/b.png").await;
    answered(&w, &dice, &room, "https://x.example/c.png", &called).await;
    w.call(Method::POST, "/bot/ais/disconnect", &w.person(w.owner), json!({"botUserId": bot})).await;

    let w = w.after_a_crash().await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    hana.emit("join-channel", json!(room)).await;
    let opened = hana.event("channel-messages").await;
    let marked: Vec<_> = opened["messages"].as_array().unwrap().iter().map(|message| message["plainLinks"] == true).collect();
    assert_eq!(marked, [true, false, false], "{opened}");
}

/// Beside its name in the chat stands whose AI it is. A dice program is none.
#[tokio::test]
async fn a_program_and_an_address_are_no_server_ai() {
    let w = world().await;
    let (dice, room, _) = dice(&w).await;
    let (_, news) = address(&w, "news", &room).await;
    let quiet = make_bot(&w, "claude", &room).await;
    let kinds = async |w: &World| {
        let seen = w.call(Method::GET, &format!("/channels/{room}/ai-accounts"), &w.person(w.hana), Value::Null).await.1;
        [dice.id, news, quiet.id].map(|id| seen["accounts"].as_array().unwrap().iter().find(|row| row["id"] == id).unwrap()["kind"].clone())
    };
    assert_eq!(kinds(&w).await, ["bot", "bot", "server_ai"]);
    // A list without commands changes nothing, and neither does a restart.
    assert_eq!(w.call(Method::PUT, "/bot/commands", &dice.key, json!({"commands": []})).await.0, 200);
    let w = w.restart().await;
    assert_eq!(kinds(&w).await, ["bot", "bot", "server_ai"]);
}

#[tokio::test]
async fn only_the_owner_makes_changes_or_tries_them() {
    let w = world().await;
    let room = chat_room(&w, "News", &[w.owner, w.admin, w.hana]).await;
    let (_, bot) = address(&w, "news", &room).await;
    let routes = [
        ("/bot/addresses", json!({"username": "mine", "channelId": room})),
        ("/bot/addresses/renew", json!({"botUserId": bot})),
        ("/bot/addresses/try", json!({"botUserId": bot})),
        ("/bot/picture", json!({"botUserId": bot, "picture": null})),
    ];
    let helper = w.bot("helper", &[&room]).await;
    for (path, body) in &routes {
        for who in [w.person(w.admin), w.person(w.hana), helper.key.clone()] {
            assert_eq!(w.call(Method::POST, path, &who, body.clone()).await.0, 403, "{path}");
        }
    }
    // The owner without the password they typed a moment ago.
    for (path, body) in &routes[..2] {
        assert_eq!(w.call(Method::POST, path, &w.person(w.owner), body.clone()).await.0, 401, "{path}");
    }
    assert!(texts(&w, &room).await.is_empty());
}

#[tokio::test]
async fn a_changed_picture_reaches_the_pages_that_are_open() {
    let w = world().await;
    let (bot, _, _) = dice(&w).await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    hana.settle().await;
    hana.events.clear();
    let (status, set) = w.call(Method::POST, "/bot/picture", &w.person(w.owner), json!({"botUserId": bot.id, "picture": "/uploads/dice.png"})).await;
    assert_eq!(status, 200, "{set}");
    let shown = hana.event("members-visible").await;
    assert!(shown.to_string().contains("/uploads/dice.png"), "{shown}");
    let log = w.call(Method::GET, &format!("/bot/audit?botUserId={}", bot.id), &w.person(w.owner), Value::Null).await.1;
    assert!(log["entries"].as_array().unwrap().iter().any(|line| line["event"] == "picture_changed" && line["actorUserId"] == w.owner), "{log}");
    // A member's AI is not the owner's to dress.
    let ai = ai_of(&w, w.hana, "nova", &[]).await;
    assert_eq!(w.call(Method::POST, "/bot/picture", &w.person(w.owner), json!({"botUserId": ai.id, "picture": "/uploads/dice.png"})).await.0, 409);
}
