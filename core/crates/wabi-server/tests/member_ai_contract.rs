//! A member asks for an AI of their own, the owner approves it once, the keeper
//! or the owner pauses it, and the owner retires it.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::member_ai;
use wabidb::engine::wabi_store::WabiStore;

async fn mine(w: &World, who: u64) -> Vec<Value> {
    let (status, answer) = w.call(Method::GET, "/bot/member-ai/mine", &w.person(who), Value::Null).await;
    assert_eq!(status, 200, "{answer}");
    answer["requests"].as_array().unwrap().clone()
}

async fn events(w: &World, bot: u64) -> Vec<(String, Value)> {
    w.log(bot).await.iter().map(|line| (line["event"].as_str().unwrap().to_owned(), line["actorUserId"].clone())).collect()
}

fn says(answer: &(u16, Value), status: u16, words: &str) {
    assert_eq!(answer.0, status, "{}", answer.1);
    assert!(answer.1.to_string().contains(words), "{words:?} is not in {}", answer.1);
}

#[tokio::test]
async fn request_refused_to_guests_bots_and_bad_names() {
    let w = world().await;
    let body = json!({"username": "robin"});
    let guest = w.guest("Guest_x", &w.project).await;
    let bot = w.bot("helper", &[&w.project]).await;
    let path = "/bot/member-ai/request";
    // Also a guest whose sign-in says otherwise, and a bot with a person's token.
    for who in [w.as_guest(guest), w.person(guest), bot.key.clone()] {
        assert_eq!(w.call(Method::POST, path, &who, body.clone()).await.0, 403);
        assert_eq!(w.call(Method::GET, "/bot/member-ai/mine", &who, Value::Null).await.0, 403);
    }
    assert_eq!(w.call(Method::POST, path, &w.person(bot.id), body.clone()).await.0, 401);
    ban(&w, w.milo).await;
    assert_eq!(w.call(Method::POST, path, &w.person(w.milo), body.clone()).await.0, 401);

    for (name, words) in [
        ("ro\u{200B}bin", "hidden character"),
        ("hermes-bot", "already taken"),
        ("HANA", "already taken"),
        ("", "1-32"),
        ("h\u{0430}na", "looks too much like"),
        ("helper", "already taken"),
    ] {
        says(&ask(&w, w.hana, name).await, 400, words);
    }
    let long = json!({"username": "robin", "note": "x".repeat(281)});
    assert_eq!(w.call(Method::POST, path, &w.person(w.hana), long).await.0, 400);
    assert!(!w.file(FILE).exists(), "a refusal writes nothing");

    let (status, made) = ask(&w, w.hana, "robin").await;
    assert_eq!((status, made["status"].as_str()), (200, Some("open")), "{made}");
    says(&ask(&w, w.hana, "wren").await, 409, "already have a request waiting");
    let own = mine(&w, w.hana).await;
    assert_eq!((own.len(), own[0]["username"].as_str()), (1, Some("robin")));
    assert!(mine(&w, w.owner).await.is_empty(), "only one's own");
    assert_eq!(ask(&w, w.admin, "robin").await.0, 200, "a waiting name is not taken yet");
    assert!(wabi_server::instance_sidecars::NAMES.contains(&FILE));
}

/// Twenty at once leave one request, and two approvals at once one account.
#[tokio::test]
async fn asking_or_approving_at_the_same_moment_gives_one() {
    let w = world().await;
    let asked = futures::future::join_all((0..20).map(|n| {
        let w = &w;
        async move { ask(w, w.hana, &format!("robin{n}")).await }
    })).await;
    let made: Vec<_> = asked.iter().filter(|(status, _)| *status == 200).collect();
    assert_eq!(made.len(), 1);
    let before = w.state.wdb.list_users().await.unwrap().len();
    let (one, two) = tokio::join!(approve(&w, &made[0].1), approve(&w, &made[0].1));
    let mut both = [one.0, two.0];
    both.sort();
    assert_eq!(both, [200, 409], "{one:?} {two:?}");
    assert_eq!(w.state.wdb.list_users().await.unwrap().len(), before + 1);
    assert_eq!(w.state.bot_registry.ids().len(), 1);
}

#[tokio::test]
async fn only_owner_lists_and_denies() {
    let w = world().await;
    let (_, first) = ask(&w, w.hana, "ren\u{e9}").await;
    let which = json!({"requestId": first["requestId"]});
    let bot = w.bot("helper", &[]).await;
    for who in [w.person(w.admin), w.person(w.moderator), w.person(w.hana), bot.key.clone()] {
        assert_eq!(w.call(Method::GET, "/bot/member-ai/requests", &who, Value::Null).await.0, 403);
        for path in ["deny", "approve", "retire"] {
            let body = if path == "retire" { json!({"botUserId": bot.id}) } else { which.clone() };
            assert_eq!(w.call(Method::POST, &format!("/bot/member-ai/{path}"), &who, body).await.0, 403, "{path}");
        }
    }
    let (_, seen) = w.call(Method::GET, "/bot/member-ai/requests", &w.person(w.owner), Value::Null).await;
    let row = &seen["requests"][0];
    assert_eq!((row["keptByMember"].as_u64(), row["memberName"].as_str(), &row["nonAsciiCodepoints"]), (Some(0), Some("hana"), &json!(["U+00E9"])));
    let deny = || w.call(Method::POST, "/bot/member-ai/deny", &w.owner_token(), which.clone());
    assert_eq!(deny().await.0, 200);
    assert_eq!(deny().await.0, 409);
    assert_eq!(approve(&w, &first).await.0, 409, "a refused request is not approved later");
    assert_eq!(mine(&w, w.hana).await[0]["status"], "denied");
    assert_eq!(w.call(Method::POST, "/bot/member-ai/deny", &w.owner_token(), json!({"requestId": "nothing"})).await.0, 404);
    assert_eq!(ask(&w, w.hana, "wren").await.0, 200, "they may ask again");
}

trait Owner {
    fn owner_token(&self) -> &'static str;
}

impl Owner for World {
    fn owner_token(&self) -> &'static str {
        Box::leak(self.person(self.owner).into_boxed_str())
    }
}

#[tokio::test]
async fn approve_needs_owner_and_fresh_password() {
    let w = world().await;
    let (_, request) = ask(&w, w.hana, "Robin").await;
    let body = json!({"requestId": request["requestId"]});
    let path = "/bot/member-ai/approve";
    let admin = post(&w, &w.person(w.admin), path, Some(stepup(&w, w.admin, 0)), body.clone()).await;
    assert_eq!(admin.0, 403);
    for proof in [None, Some(stepup(&w, w.owner, 130)), Some(stepup(&w, w.hana, 0))] {
        assert_eq!(post(&w, w.owner_token(), path, proof, body.clone()).await.0, 401);
    }
    assert_eq!(w.state.bot_registry.ids().len(), 0);
    let (status, made) = approve(&w, &request).await;
    assert_eq!(status, 200, "{made}");
    let bot = made["botUserId"].as_u64().unwrap();
    assert_eq!(made, json!({"requestId": request["requestId"], "botUserId": bot, "username": "Robin"}), "no key is in the answer");
    assert!(w.state.bot_registry.is_bot(bot).await);
    let own = &mine(&w, w.hana).await[0];
    assert_eq!((own["status"].as_str(), own["botUserId"].as_u64()), (Some("approved"), Some(bot)));
    assert_eq!(events(&w, bot).await, [("member_ai_approved".to_owned(), json!(w.owner))]);
    assert_eq!(approve(&w, &request).await.0, 409);
    assert!(!std::fs::read_to_string(w.file(FILE)).unwrap().contains("wbt_"));
}

#[tokio::test]
async fn approve_refused_for_whoever_cannot_keep_an_ai_any_more() {
    let w = world().await;
    let (_, request) = ask(&w, w.hana, "robin").await;
    ban(&w, w.hana).await;
    says(&approve(&w, &request).await, 409, "can no longer keep an AI");
    assert!(w.state.wdb.get_user_by_username("robin").await.unwrap().is_none());
    unban(&w, w.hana).await;
    w.state.wdb.delete_user(w.hana).await.unwrap();
    says(&approve(&w, &request).await, 409, "can no longer keep an AI");

    // The ban and the approval at the same moment: whichever is first, no AI works.
    for round in 0..8 {
        let (_, request) = ask(&w, w.milo, &format!("wren{round}")).await;
        let (made, ()) = tokio::join!(approve(&w, &request), ban(&w, w.milo));
        assert!(matches!(made.0, 200 | 409), "{made:?}");
        if made.0 == 200 {
            let key = w.state.bot_registry.rotate(made.1["botUserId"].as_u64().unwrap()).await.unwrap().unwrap();
            assert_eq!(reads(&w, &format!("Bot {key}"), &w.project).await, 401);
        }
        unban(&w, w.milo).await;
        if made.0 == 409 {
            let _ = w.call(Method::POST, "/bot/member-ai/deny", w.owner_token(), json!({"requestId": request["requestId"]})).await;
        }
    }
}

#[tokio::test]
async fn approve_name_taken_meanwhile() {
    let w = world().await;
    let (_, request) = ask(&w, w.hana, "robin").await;
    w.state.wdb.create_user("robin", None, "x").await.unwrap();
    says(&approve(&w, &request).await, 400, "already taken");
    assert_eq!(mine(&w, w.hana).await[0]["status"], "open");
    assert!(w.state.bot_registry.ids().is_empty());
}

#[tokio::test]
async fn unreadable_file_answers_503_and_is_kept() {
    let w = world().await;
    let bot = w.bot("helper", &[&w.project]).await;
    let keepers_ai = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    std::fs::write(w.file(FILE), "not json").unwrap();
    let w = w.restart().await;
    let owner = w.person(w.owner);
    for (method, path, who) in [
        (Method::POST, "request", w.person(w.milo)),
        (Method::GET, "mine", w.person(w.milo)),
        (Method::GET, "requests", owner.clone()),
        (Method::POST, "deny", owner.clone()),
        (Method::POST, "approve", owner.clone()),
        (Method::POST, "pause", w.person(w.hana)),
    ] {
        let body = match path {
            "request" => json!({"username": "wren"}),
            "pause" => json!({"botUserId": keepers_ai.id, "paused": true}),
            _ => json!({"requestId": "x"}),
        };
        let proof = (path == "approve").then(|| stepup(&w, w.owner, 0));
        says(&call(w.app.clone(), method, &format!("/bot/member-ai/{path}"), &who, proof, body).await, 503, "bot_requests.json");
    }
    // Whose each bot is cannot be told: none works. People do.
    for bot in [&bot, &keepers_ai] {
        let refused = w.call(Method::GET, &format!("/messages/{}", w.project), &bot.key, Value::Null).await;
        says(&refused, 503, "bot_requests.json");
        // Also where a visitor would be let in.
        assert_eq!(w.call(Method::GET, "/blobs/nothing", &bot.key, Value::Null).await.0, 503);
        assert_eq!(w.proven(Method::POST, "/bot/rotate", json!({"botUserId": bot.id})).await.0, 503);
        assert_eq!(grant(&w, bot, &w.other).await.0, 503);
    }
    assert_eq!(reads(&w, &w.person(w.milo), &w.project).await, 200);
    // The owner is not locked out: one AI goes off for good, the other as ever.
    let (status, gone) = retire(&w, w.owner, &keepers_ai).await;
    assert_eq!((status, &gone["switchedOff"], &gone["retired"]), (200, &json!(true), &json!(false)), "{gone}");
    assert!(!w.state.wdb.list_channels(Some(keepers_ai.id)).await.unwrap().iter().any(|room| room.channel_id == w.project));
    assert_eq!(w.call(Method::POST, "/bot/disable", &owner, json!({"botUserId": bot.id})).await.0, 200);
    assert_eq!(std::fs::read_to_string(w.file(FILE)).unwrap(), "not json");
}

/// A damaged or lost file stops the AIs of members at the next request, and only
/// those; a repaired one is noticed without a restart.
#[tokio::test]
async fn damage_while_running_stops_only_the_ais_of_members() {
    let w = world().await;
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[&w.project]).await, w.bot("helper", &[&w.project]).await);
    let good = std::fs::read(w.file(FILE)).unwrap();
    for broken in [Some("not json"), None] {
        match broken {
            Some(text) => std::fs::write(w.file(FILE), text).unwrap(),
            None => std::fs::remove_file(w.file(FILE)).unwrap(),
        }
        assert_eq!(reads(&w, &hers.key, &w.project).await, 503, "{broken:?}");
        assert_eq!(reads(&w, &plain.key, &w.project).await, 200);
        assert_eq!(pause(&w, w.hana, &hers, true).await.0, 503);
        assert_eq!(ask(&w, w.milo, "wren").await.0, 503);
        assert_eq!(std::fs::read_to_string(w.file(FILE)).ok().as_deref(), broken, "nothing is written over it");
        std::fs::write(w.file(FILE), &good).unwrap();
        assert_eq!(reads(&w, &hers.key, &w.project).await, 200);
    }
}

#[tokio::test]
async fn member_ai_sponsor_is_its_keeper() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    for member in [Some(w.milo), None, Some(w.hana)] {
        says(&w.mark(&hers, member).await, 409, "belongs to a member");
    }
    assert!(!w.file("bot_ai_sponsors.json").exists());
    let sponsors = |who: u64| w.call(Method::GET, "/bot/sponsors", Box::leak(w.person(who).into_boxed_str()), Value::Null);
    for who in [w.hana, w.owner] {
        assert_eq!(sponsors(who).await.1["sponsors"][0]["sponsorUserId"], w.hana);
    }
    assert_eq!(sponsors(w.milo).await.1["sponsors"], json!([]));

    // Only the keeper's requests, and only what the keeper shared.
    let used = |who: u64| w.ask(who, &hers, &w.project, json!({}));
    assert_eq!((used(w.hana).await.0, used(w.milo).await.0, used(w.owner).await.0), (200, 403, 403));
    assert_eq!(w.share(w.owner, &hers, &w.project, true).await.0, 403);
    assert_eq!(w.share(w.hana, &hers, &w.project, true).await.0, 200);
    assert_eq!((used(w.milo).await.0, used(w.owner).await.0), (200, 200));
    assert_eq!(sponsors(w.hana).await.1["sponsors"][0]["sharedProjectIds"], json!([w.project]));
    assert_eq!(w.share(w.owner, &hers, &w.project, false).await.0, 200, "the owner may take it back");
    assert_eq!(used(w.milo).await.0, 403);

    // A line that names somebody else gives them nothing, and is replaced.
    let line = json!({"bots": {hers.id.to_string(): {"sponsorUserId": w.milo, "sharedProjects": {}, "changedBy": 1, "changedAt": 1}}});
    std::fs::write(w.file("bot_ai_sponsors.json"), line.to_string()).unwrap();
    let w = w.restart().await;
    let used = |who: u64| w.ask(who, &hers, &w.project, json!({}));
    assert_eq!((used(w.milo).await.0, used(w.hana).await.0), (403, 200));
    assert_eq!(w.share(w.milo, &hers, &w.project, true).await.0, 403);
    assert_eq!(w.share(w.hana, &hers, &w.project, true).await.0, 200);
    assert_eq!(used(w.milo).await.0, 200);

    assert_eq!(retire(&w, w.owner, &hers).await.0, 200);
    w.join(&w.project, hers.id).await;
    let open = json!({"botUserId": hers.id, "channelId": w.project, "shared": true});
    assert!(w.call(Method::POST, "/bot/sponsor/share", &w.person(w.hana), open).await.0 >= 400);
    assert_eq!(used(w.hana).await.0, 403, "a retired AI works for nobody");
    let payer = wabi_server::bot_sponsor::payer_of(&w.state, hers.id).unwrap();
    assert_eq!(payer, wabi_server::bot_sponsor::Payer::Retired);
}

#[tokio::test]
async fn no_assistant_work_starts_while_it_is_not_known_whose_ai_a_bot_is() {
    let w = world().await;
    let bot = w.bot("helper", &[&w.project]).await;
    assert_eq!(w.ask(w.milo, &bot, &w.project, json!({})).await.0, 200);
    std::fs::write(w.file(FILE), "{").unwrap();
    let w = w.restart().await;
    says(&w.ask(w.milo, &bot, &w.project, json!({})).await, 503, "bot_requests.json");
}

#[tokio::test]
async fn retire_switches_off_and_removes_from_rooms() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project, &room]).await;
    let mut people = [w.hana, hers.id].map(|id| format!("user-{id}"));
    people.sort();
    let private = format!("dm-{}", people.join("-"));
    let private = private.as_str();
    w.state.wdb.create_dm_channel(private, "Us", Some(&people), w.hana as i64).await.unwrap();
    assert!(wabi_server::channel_access::is_member(&w.state, hers.id as i64, private).await.unwrap());
    assert_eq!(w.call(Method::POST, "/bot/unprompted", w.owner_token(), json!({"botUserId": hers.id, "channelId": room, "allow": true})).await.0, 200);
    for who in [w.admin, w.hana] {
        assert_eq!(retire(&w, who, &hers).await.0, 403);
    }
    let plain = w.bot("helper", &[&room]).await;
    assert_eq!(retire(&w, w.owner, &plain).await.0, 404, "an AI of the owner is switched off, not retired");
    assert_eq!(reads(&w, &plain.key, &room).await, 200);

    let (status, answer) = retire(&w, w.owner, &hers).await;
    assert_eq!((status, &answer["retired"], &answer["roomsLeft"]), (200, &json!(true), &json!(2)), "{answer}");
    assert_eq!(reads(&w, &hers.key, &room).await, 401);
    for (place, inside) in [(room.as_str(), false), (w.project.as_str(), false), (private, true)] {
        assert_eq!(wabi_server::channel_access::is_member(&w.state, hers.id as i64, place).await.unwrap(), inside, "{place}");
    }
    assert!(w.state.bot_policy.unprompted_channels(hers.id).await.is_empty());
    assert_eq!(mine(&w, w.hana).await[0]["status"], "retired");
    assert_eq!(retire(&w, w.owner, &hers).await.0, 409);
    assert!(events(&w, hers.id).await.contains(&("member_ai_retired".into(), json!(w.owner))));

    // It does not come back through the owner's other routes.
    says(&w.proven(Method::POST, "/bot/rotate", json!({"botUserId": hers.id})).await, 409, "belongs to a member");
    says(&grant(&w, &hers, &room).await, 409, "retired");
    assert_eq!(w.proven(Method::POST, "/bot/rotate", json!({"botUserId": plain.id})).await.0, 200, "the owner's own are as before");
    // Nor with a key from an older bots.json.
    let key = w.state.bot_registry.rotate(hers.id).await.unwrap().unwrap();
    says(&w.call(Method::GET, &format!("/messages/{room}"), &format!("Bot {key}"), Value::Null).await, 403, member_ai::RETIRED);
    assert_eq!(pause(&w, w.hana, &hers, false).await.0, 404);
}

#[tokio::test]
async fn nobody_gets_a_key_for_a_working_member_ai() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    says(&w.proven(Method::POST, "/bot/rotate", json!({"botUserId": hers.id})).await, 409, "nobody gets a key");
    assert_eq!(reads(&w, &hers.key, &w.project).await, 200, "and nothing changed");
}

#[tokio::test]
async fn keeper_pause_refuses_the_key() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.milo]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    for who in [w.milo, w.moderator, w.admin] {
        for bot in [&hers, &plain, &Bot { id: 999_999, key: String::new() }] {
            says(&pause(&w, who, bot, true).await, 404, "No such AI of yours");
            says(&pause(&w, who, bot, false).await, 404, "No such AI of yours");
        }
    }
    assert_eq!(pause(&w, w.owner, &plain, true).await.0, 404, "the owner's own bots have the switch they had");
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200);
    says(&answers(&w, &hers, "robin", w.hana, &room).await, 403, member_ai::PAUSED_BY_KEEPER);
    assert_eq!(w.call(Method::GET, "/blobs/nothing", &hers.key, Value::Null).await.0, 403, "not taken for a visitor");
    assert_eq!(answers(&w, &plain, "helper", w.milo, &room).await.0, 200);

    let resume = |proof| post(&w, Box::leak(w.person(w.hana).into_boxed_str()), "/bot/member-ai/pause", proof, json!({"botUserId": hers.id, "paused": false}));
    says(&resume(None).await, 401, "Confirm your password again");
    for proof in [stepup(&w, w.hana, 130), stepup(&w, w.owner, 0), w.person(w.hana).replace("Bearer ", "")] {
        assert_eq!(resume(Some(proof)).await.0, 401);
    }
    w.state.revoke_token_with_exp("signed-out".into(), chrono::Utc::now().timestamp() + 600).await.unwrap();
    assert_eq!(resume(Some(stepup_with_id(&w, w.hana, 0, "signed-out"))).await.0, 401);
    assert_eq!(reads(&w, &hers.key, &room).await, 403);
    assert_eq!(resume(Some(stepup(&w, w.hana, 0))).await.0, 200);
    assert_eq!(answers(&w, &hers, "robin", w.hana, &room).await.0, 200);
    let log = events(&w, hers.id).await;
    assert!(log.contains(&("member_ai_paused".into(), json!(w.hana))) && log.contains(&("member_ai_resumed".into(), json!(w.hana))));
}

/// The owner's pause and the keeper's are two, and neither lifts the other.
#[tokio::test]
async fn the_owner_pauses_any_members_ai_and_its_keeper_cannot_lift_that() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let works = || reads(&w, &hers.key, &w.project);
    assert_eq!(pause(&w, w.owner, &hers, true).await.1["by"], "owner");
    assert_eq!(pause(&w, w.hana, &hers, false).await.0, 200);
    assert_eq!(works().await, 403);
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 200);
    assert_eq!(pause(&w, w.owner, &hers, false).await.0, 200);
    assert_eq!(works().await, 403, "the keeper's own pause stays");
    assert_eq!(pause(&w, w.hana, &hers, false).await.0, 200);
    assert_eq!(works().await, 200);
    // The switch for all bots is above both.
    assert_eq!(w.call(Method::POST, "/admin/policies/bots_paused", w.owner_token(), json!({"paused": true})).await.0, 200);
    assert_eq!(works().await, 403);
}

#[tokio::test]
async fn two_devices_pausing_and_resuming_at_once_leave_one_clear_answer() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let all = futures::future::join_all((0..12).map(|n| pause(&w, w.hana, &hers, n % 2 == 0))).await;
    assert!(all.iter().all(|(status, _)| *status == 200), "{all:?}");
    let paused = mine(&w, w.hana).await[0]["pausedByKeeper"].as_bool().unwrap();
    assert_eq!(reads(&w, &hers.key, &w.project).await, if paused { 403 } else { 200 });
    let w = w.restart().await;
    assert_eq!(mine(&w, w.hana).await[0]["pausedByKeeper"], paused, "the file says the same");
}

/// Whoever keeps it may be anybody the server knows, and stays judged as they are.
#[tokio::test]
async fn the_owner_may_keep_an_ai_and_ownership_may_move_to_a_keeper() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.hana, w.owner]).await;
    let (hers, his) = (ai_of(&w, w.hana, "robin", &[&room]).await, ai_of(&w, w.owner, "wren", &[&room]).await);
    assert_eq!((reads(&w, &hers.key, &room).await, reads(&w, &his.key, &room).await), (200, 200));
    *w.state.owner_user_id.write().await = Some(w.hana as i64);
    // The new owner keeps theirs; the old owner's AI is that of a member now.
    assert_eq!((reads(&w, &hers.key, &room).await, reads(&w, &his.key, &room).await), (200, 200));
    assert_eq!(pause(&w, w.hana, &hers, true).await.1["by"], "keeper");
    assert_eq!(pause(&w, w.hana, &his, true).await.1["by"], "owner");
    assert_eq!(pause(&w, w.owner, &his, true).await.1["by"], "keeper");
    assert_eq!(pause(&w, w.owner, &hers, true).await.0, 404);
    assert_eq!(retire(&w, w.owner, &hers).await.0, 403);
    assert_eq!(retire(&w, w.hana, &his).await.0, 200);
}

/// A backup from before the approval: the AI is an ordinary bot of the owner that
/// nobody has a key for. Nothing else breaks.
#[tokio::test]
async fn an_older_backup_that_does_not_know_the_ai() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    std::fs::remove_file(w.file(FILE)).unwrap();
    let w = w.restart().await;
    assert!(mine(&w, w.hana).await.is_empty());
    assert_eq!(pause(&w, w.hana, &hers, true).await.0, 404);
    assert_eq!(w.call(Method::POST, "/bot/disable", w.owner_token(), json!({"botUserId": hers.id})).await.0, 200);
    assert_eq!(reads(&w, &hers.key, &w.project).await, 401);
    assert_eq!(ask(&w, w.hana, "wren").await.0, 200);
}

async fn withdraw(w: &World, who: u64, request: &Value) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/withdraw", None, json!({"requestId": request["requestId"]})).await
}

#[tokio::test]
async fn a_member_takes_their_open_request_back() {
    let w = world().await;
    let (_, request) = ask(&w, w.hana, "robin").await;
    let nobody = json!({"requestId": "none"});
    // Somebody else's gets the answer of none, also for the owner.
    let none = withdraw(&w, w.milo, &nobody).await;
    assert_eq!(none.0, 404);
    for who in [w.milo, w.owner] {
        assert_eq!(withdraw(&w, who, &request).await, none);
    }
    let guest = w.guest("Guest_x", &w.project).await;
    assert_eq!(post(&w, &w.as_guest(guest), "/bot/member-ai/withdraw", None, request_id(&request)).await.0, 403);
    assert_eq!(mine(&w, w.hana).await.len(), 1);

    assert_eq!(withdraw(&w, w.hana, &request).await.0, 200);
    assert!(mine(&w, w.hana).await.is_empty());
    says(&approve(&w, &request).await, 404, "No such request");
    assert_eq!(withdraw(&w, w.hana, &request).await.0, 404, "only once");
    // They can ask again at once, and an answered one cannot be taken back.
    for (name, yes) in [("robin", true), ("wren", false)] {
        let (status, again) = ask(&w, w.hana, name).await;
        assert_eq!(status, 200, "{again}");
        let answered = if yes { approve(&w, &again).await } else { deny(&w, &again, None).await };
        assert_eq!(answered.0, 200, "{}", answered.1);
        says(&withdraw(&w, w.hana, &again).await, 409, "already answered");
    }
}

fn request_id(request: &Value) -> Value {
    json!({"requestId": request["requestId"]})
}

async fn deny(w: &World, request: &Value, reason: Option<&str>) -> (u16, Value) {
    let mut body = request_id(request);
    if let Some(reason) = reason {
        body["reason"] = json!(reason);
    }
    post(w, &w.person(w.owner), "/bot/member-ai/deny", None, body).await
}

/// Approving and taking back at the same moment: one of them wins, and nobody gets an AI
/// for a request that is gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn taking_back_and_approving_at_once_leave_one_answer() {
    let w = world().await;
    for n in 0..6 {
        let (_, request) = ask(&w, w.hana, &format!("robin{n}")).await;
        let (taken, approved) = tokio::join!(withdraw(&w, w.hana, &request), approve(&w, &request));
        assert_eq!([taken.0, approved.0].iter().filter(|status| **status == 200).count(), 1, "{taken:?} {approved:?}");
        let still = mine(&w, w.hana).await.iter().any(|row| row["requestId"] == request["requestId"]);
        assert_eq!(still, approved.0 == 200);
    }
}

#[tokio::test]
async fn a_reason_for_a_no_reaches_the_member_and_only_them() {
    let w = world().await;
    let (_, first) = ask(&w, w.hana, "robin").await;
    says(&deny(&w, &first, Some(&"x".repeat(281))).await, 400, "at most 280");
    says(&deny(&w, &first, Some("a\u{7}b")).await, 400, "control characters");
    assert_eq!(mine(&w, w.hana).await[0]["status"], "open", "nothing was decided");
    assert_eq!(deny(&w, &first, Some("  Not this month.\nAsk in May.  ")).await.0, 200);
    let (_, second) = ask(&w, w.hana, "wren").await;
    // An app from before this sends no reason. An empty one is none.
    assert_eq!(deny(&w, &second, None).await.0, 200);
    let (_, third) = ask(&w, w.hana, "wren").await;
    assert_eq!(deny(&w, &third, Some(" ")).await.0, 200);
    let reasons = async |w: &World| -> Vec<Value> { mine(w, w.hana).await.iter().map(|row| row["reason"].clone()).collect() };
    let said = vec![json!("Not this month.\nAsk in May."), Value::Null, Value::Null];
    assert_eq!(reasons(&w).await, said);
    assert!(mine(&w, w.milo).await.is_empty());
    let (_, all) = w.call(Method::GET, "/bot/member-ai/requests", &w.person(w.owner), Value::Null).await;
    assert_eq!(all["requests"].as_array().unwrap().len(), 3, "the reason is not a request: {all}");
    assert_eq!(all["requests"][0]["reason"], said[0]);

    // It outlives a restart and every other change of the list.
    let w = w.restart().await;
    assert_eq!(reasons(&w).await, said);
    ai_of(&w, w.milo, "owl", &[]).await;
    assert_eq!(reasons(&w).await, said);

    // What an older server reads: only fields it knows, and lines it accepts.
    let text = std::fs::read_to_string(w.file(FILE)).unwrap();
    let known = ["requestId", "memberUserId", "username", "note", "status", "createdAt", "decidedBy", "decidedAt", "botUserId", "pausedByKeeper", "pausedByOwner", "retiredAt", "wake"];
    let stored: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(stored.as_object().unwrap().len(), 1);
    let lines = stored["requests"].as_array().unwrap();
    assert_eq!(lines.len(), 5);
    for line in lines {
        assert!(line.as_object().unwrap().keys().all(|key| known.contains(&key.as_str())), "{line}");
    }
    assert_eq!((&lines[1]["status"], &lines[1]["note"]), (&json!("denied"), &said[0]));
    if let Ok(copy) = std::env::var("COPY_BOT_REQUESTS_TO") {
        std::fs::write(copy, &text).unwrap();
    }
    // A line for a request that is not there is dropped, and stops no bot.
    let orphan = text.replacen(&format!("answer:{}", first["requestId"].as_str().unwrap()), "answer:nothing", 1);
    assert_ne!(orphan, text);
    std::fs::write(w.file(FILE), orphan).unwrap();
    let w = w.restart().await;
    assert_eq!(reasons(&w).await, vec![Value::Null; 3]);
}
