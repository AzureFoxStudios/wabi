//! Whose paid AI a bot is, and that nobody else spends it.
#[path = "fixtures/guardrail_world.rs"]
mod guardrail_world;

use axum::http::Method;
use guardrail_world::{call, world, Bot, World};
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const FILE: &str = "bot_ai_sponsors.json";
const NOT_SHARED: &str = "has not shared it with this Project";

async fn sponsors(w: &World, who: u64) -> (u16, Vec<Value>) {
    let (status, answer) = w.call(Method::GET, "/bot/sponsors", &w.person(who), json!({})).await;
    (status, answer["sponsors"].as_array().cloned().unwrap_or_default())
}

async fn usable(w: &World, who: &str, bot: &Bot) -> Value {
    let (status, answer) = w.call(Method::GET, &format!("/projects/{}/members", w.project), who, json!({})).await;
    assert_eq!(status, 200, "{answer}");
    answer["members"].as_array().unwrap().iter().find(|row| row["id"] == bot.id).unwrap()["usableByYou"].clone()
}

async fn ban(w: &World, who: u64) {
    w.state.get_blacklist().await.unwrap().add_user(who as i64, "test", None).await.unwrap();
}

#[tokio::test]
async fn sponsor_mark_is_owner_set_and_sponsor_shared() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    let guest = w.guest("Guest_x", &w.project).await;
    assert_eq!(w.mark(&bot, Some(w.hana)).await.0, 200);
    assert_eq!(sponsors(&w, w.hana).await.1[0]["botUserId"], bot.id);
    assert_eq!(sponsors(&w, w.owner).await.1[0]["sponsorName"], "hana");
    for other in [w.milo, w.admin, w.moderator] {
        assert_eq!(sponsors(&w, other).await, (200, vec![]), "{other}");
    }
    assert_eq!(w.call(Method::GET, "/bot/sponsors", &w.as_guest(guest), json!({})).await.0, 403);
    assert_eq!(w.call(Method::GET, "/bot/sponsors", &bot.key, json!({})).await.0, 403);

    let before = std::fs::read(w.file(FILE)).unwrap();
    for who in [w.person(w.admin), w.person(w.moderator), w.person(w.milo), w.person(w.hana), bot.key.clone()] {
        for sponsor in [json!(w.milo), json!(null)] {
            let body = json!({"botUserId": bot.id, "sponsorUserId": sponsor});
            assert_eq!(w.call(Method::POST, "/bot/sponsor", &who, body).await.0, 403);
        }
    }
    // Nor can a mark be lost by a request that forgets who pays.
    let forgotten = w.call(Method::POST, "/bot/sponsor", &w.person(w.owner), json!({"botUserId": bot.id})).await;
    assert!((400..500).contains(&forgotten.0), "{forgotten:?}");
    for nobody in [bot.id, guest, 999_999] {
        assert_eq!(w.mark(&bot, Some(nobody)).await.0, 400, "{nobody}");
    }
    let person = Bot { id: w.milo, key: String::new() };
    assert_eq!(w.mark(&person, Some(w.hana)).await.0, 404, "a person is not a bot");

    // Only Hana shares it, and only with a Project she is in.
    let chat = w.room("Chat", ChannelKind::Text, &[w.hana]).await;
    let foreign = w.room("Cellar", ChannelKind::Planning, &[w.milo]).await;
    for who in [w.owner, w.admin, w.milo] {
        assert_eq!(w.share(who, &bot, &w.project, true).await.0, 403, "{who}");
    }
    assert_eq!(w.share(w.hana, &bot, &chat, true).await.0, 400);
    assert_eq!(w.share(w.hana, &bot, &foreign, true).await.0, 403);
    assert_eq!(w.share(w.hana, &bot, "dm-user-1-user-2", true).await.0, 403);
    assert_eq!(std::fs::read(w.file(FILE)).unwrap(), before, "a refusal writes nothing");
    assert_eq!(w.share(w.hana, &bot, &w.project, true).await.0, 200);
    assert_eq!(sponsors(&w, w.hana).await.1[0]["sharedProjectIds"], json!([w.project]));
    assert_eq!(w.share(w.admin, &bot, &w.project, false).await.0, 403);
    assert_eq!(w.share(w.owner, &bot, &w.project, false).await.0, 200, "the owner may take it back");
    assert_eq!(w.share(w.owner, &bot, &w.project, true).await.0, 403, "but not share it");
    assert_eq!(w.share(w.hana, &bot, &w.project, true).await.0, 200);

    // An admin who only sees a Project because they are an admin is not in it.
    let other = w.bot("admins", &[&foreign]).await;
    assert_eq!(w.mark(&other, Some(w.admin)).await.0, 200);
    assert_eq!(w.share(w.admin, &other, &foreign, true).await.0, 403);
    assert_eq!(w.share(w.admin, &other, &w.project, true).await.0, 200);
    let unmarked = w.bot("unmarked", &[&w.project]).await;
    assert_eq!(w.share(w.owner, &unmarked, &w.project, true).await.0, 404);

    // The same member again keeps the shares, another one starts without.
    assert_eq!(w.mark(&bot, Some(w.hana)).await.0, 200);
    assert_eq!(sponsors(&w, w.hana).await.1[0]["sharedProjectIds"], json!([w.project]));
    assert_eq!(w.mark(&bot, Some(w.milo)).await.0, 200);
    assert_eq!(sponsors(&w, w.milo).await.1[0]["sharedProjectIds"], json!([]));
    assert!(wabi_server::small_files::FILES.iter().any(|file| file.name == FILE), "damaged in silence");
    let events: Vec<_> = w.log(bot.id).await.iter().map(|line| line["event"].as_str().unwrap().to_owned()).collect();
    assert_eq!(events, ["sponsor_set", "sponsor_shared", "sponsor_unshared", "sponsor_shared", "sponsor_set"]);
}

/// Two members, two marked bots, one of the server and every way to start work.
#[tokio::test]
async fn sponsored_bots_work_only_for_their_sponsor_or_shared_projects() {
    let w = world().await;
    let (hers, his, open) = (w.bot("hers", &[&w.project, &w.other]).await, w.bot("his", &[&w.project]).await, w.bot("open", &[&w.project]).await);
    let (c_hers, c_his, c_open) = (w.computer(&hers, &w.project).await, w.computer(&his, &w.project).await, w.computer(&open, &w.project).await);
    // Without a file everything is as it was.
    assert_eq!(w.ask(w.milo, &hers, &w.project, json!({})).await.0, 200);
    assert_eq!(usable(&w, &w.person(w.milo), &hers).await, true);
    w.mark(&hers, Some(w.hana)).await;
    w.mark(&his, Some(w.milo)).await;

    let runs = || w.state.wdb.project_runs(&w.project).unwrap().len();
    let count = runs();
    for who in [w.milo, w.moderator, w.admin, w.owner] {
        let (status, why) = w.ask(who, &hers, &w.project, json!({})).await;
        assert_eq!(status, 403, "{who}");
        assert!(why.to_string().contains(NOT_SHARED), "{why}");
        assert!(!why.to_string().to_lowercase().contains("hana"), "the member is not named: {why}");
    }
    assert_eq!(w.ask(w.hana, &his, &w.project, json!({})).await.0, 403);
    // Neither as a backup, for anybody but whom it belongs to.
    let backed = |first: &str, backup: &str| json!({"workerId": first, "recoveryPolicy": {"automatic": true, "backupWorkerIds": [backup], "maxRecoveries": 1}});
    assert_eq!(w.ask(w.milo, &open, &w.project, backed(&c_open, &c_hers)).await.0, 403);
    assert_eq!(w.ask(w.hana, &hers, &w.project, backed(&c_hers, &c_his)).await.0, 403);
    assert_eq!(runs(), count, "a refused request leaves nothing behind");

    // Sharing with one Project opens it there and nowhere else.
    assert_eq!(w.share(w.hana, &hers, &w.other, true).await.0, 200);
    assert_eq!(w.ask(w.milo, &hers, &w.project, json!({})).await.0, 403);
    assert_eq!(w.ask(w.owner, &hers, &w.other, json!({})).await.0, 200);
    assert_eq!(w.share(w.hana, &hers, &w.project, true).await.0, 200);
    let his_ask = w.asked(w.milo, &hers, json!({})).await;
    let her_ask = w.asked(w.hana, &hers, json!({})).await;
    assert_eq!(w.share(w.hana, &hers, &w.project, false).await.0, 200);
    let (status, why) = w.claim(&hers, &his_ask, None).await;
    assert_eq!(status, 409, "{why}");
    let stopped = w.stored(&his_ask);
    assert_eq!((stopped["status"].as_str(), stopped["workerId"].is_null()), (Some("paused"), true));
    assert!(stopped["checkpoint"].as_str().unwrap().starts_with("Waiting: the member"), "{stopped}");
    // Whoever resumes it: the work is Milo's.
    for who in [w.milo, w.hana, w.owner] {
        assert_eq!(w.control(who, &his_ask, "resume", None).await.0, 403, "{who}");
    }
    assert_eq!(w.stored(&his_ask), stopped);
    // Taking hers over to his bot is not possible either, for herself or the owner.
    assert_eq!(w.control(w.hana, &her_ask, "pause", None).await.0, 200);
    for who in [w.hana, w.owner] {
        assert_eq!(w.control(who, &her_ask, "resume", Some(&c_his)).await.0, 403, "{who}");
    }
    assert_eq!(w.control(w.milo, &his_ask, "resume", Some(&c_his)).await.0, 200, "his own bot for his own request");
    assert_eq!(w.control(w.milo, &his_ask, "cancel", None).await.0, 200);
    assert_eq!(w.control(w.milo, &her_ask, "resume", None).await.0, 403, "nobody else starts her paid AI again");
    assert_eq!(w.control(w.hana, &her_ask, "resume", None).await.0, 200);
    assert_eq!(w.claim(&hers, &her_ask, None).await.0, 200);
    assert_eq!(w.control(w.owner, &her_ask, "takeover", None).await.0, 200, "stopping work is always possible");

    // What the screen is told, without saying whose it is.
    for (who, may) in [(w.person(w.hana), true), (w.person(w.milo), false), (w.person(w.owner), false), (w.as_guest(w.guest("Guest_y", &w.project).await), false)] {
        assert_eq!(usable(&w, &who, &hers).await, may);
    }
    assert_eq!(usable(&w, &w.person(w.hana), &open).await, true);
    let members = w.call(Method::GET, &format!("/projects/{}/members", w.project), &w.person(w.milo), json!({})).await.1;
    for row in members["members"].as_array().unwrap() {
        assert_eq!(row.get("usableByYou").is_some(), row["isBot"] == true);
        assert!(row["id"] == w.hana || !row.to_string().contains(&format!(":{}", w.hana)), "{row}");
    }
}

/// A recovery on a bot that may not be used is refused and not counted.
#[tokio::test]
async fn a_refused_recovery_does_not_use_one_up() {
    let w = world().await;
    let (open, paid) = (w.bot("open", &[&w.project]).await, w.bot("paid", &[&w.project]).await);
    let (first, backup) = (w.computer(&open, &w.project).await, w.computer(&paid, &w.project).await);
    w.mark(&paid, Some(w.milo)).await;
    w.share(w.milo, &paid, &w.project, true).await;
    let run = w.asked(w.hana, &open, json!({"workerId": first, "recoveryPolicy": {"automatic": true, "backupWorkerIds": [backup], "maxRecoveries": 1}})).await;
    assert_eq!(w.claim(&open, &run, Some(&first)).await.0, 200);
    w.lose_contact(&run).await;
    w.share(w.milo, &paid, &w.project, false).await;
    assert_eq!(w.claim(&paid, &run, Some(&backup)).await.0, 409);
    let stopped = w.stored(&run);
    assert_eq!((&stopped["status"], &stopped["recoveryCount"]), (&json!("running"), &json!(0)), "left as it is for another backup");
    w.share(w.milo, &paid, &w.project, true).await;
    assert_eq!(w.control(w.hana, &run, "resume", None).await.0, 200);
    let id = first.clone();
    let mut computer = w.state.wdb.project_worker(&w.project, &id).unwrap().unwrap();
    computer.last_seen_micros = chrono::Utc::now().timestamp_micros();
    w.state.wdb.save_project_worker(&computer, open.id).await.unwrap();
    assert_eq!(w.claim(&open, &run, Some(&first)).await.0, 200);
    w.lose_contact(&run).await;
    assert_eq!(w.claim(&paid, &run, Some(&backup)).await.0, 200);
    assert_eq!(w.stored(&run)["recoveryCount"], 1);
}

/// The member leaves, is banned, loses the room or takes the bot back while the
/// bot works for somebody else.
#[tokio::test]
async fn a_run_stops_when_the_member_who_pays_is_gone() {
    for reason in ["leaves", "banned", "banned here", "switched off", "takes it back", "owner takes it back", "marked for another"] {
        let w = world().await;
        let bot = w.bot("paid", &[&w.project]).await;
        w.mark(&bot, Some(w.hana)).await;
        assert_eq!(w.share(w.hana, &bot, &w.project, true).await.0, 200);
        let run = w.asked(w.milo, &bot, json!({})).await;
        assert_eq!(w.claim(&bot, &run, None).await.0, 200);
        assert_eq!(w.step(&bot, &run, "list_cards", json!({})).await.0, 200);
        let bans = w.state.get_blacklist().await.unwrap();
        match reason {
            "leaves" => w.leave(&w.project, w.hana).await,
            "banned" => ban(&w, w.hana).await,
            "banned here" => bans.restrict_channel(&w.project, w.hana as i64, "test", None).await.unwrap(),
            "switched off" => w.state.wdb.delete_user(w.hana).await.unwrap(),
            "takes it back" => assert_eq!(w.share(w.hana, &bot, &w.project, false).await.0, 200),
            "owner takes it back" => assert_eq!(w.share(w.owner, &bot, &w.project, false).await.0, 200),
            _ => assert_eq!(w.mark(&bot, Some(w.admin)).await.0, 200),
        }
        // The next edit is refused and nothing of it is written.
        let card = json!({"title": "Late", "status": "todo", "priority": "medium"});
        let (status, why) = w.step(&bot, &run, "create_card", card.clone()).await;
        assert_eq!(status, 409, "{reason}: {why}");
        let stopped = w.stored(&run);
        assert_eq!((stopped["status"].as_str(), stopped["steps"].as_array().unwrap().len()), (Some("paused"), 1), "{reason}");
        assert!(w.state.wdb.list_project_tasks(&w.project).unwrap().is_empty(), "{reason}");
        assert_eq!(w.control(w.milo, &run, "resume", None).await.0, 403, "{reason}");
        assert_eq!(w.ask(w.milo, &bot, &w.project, json!({})).await.0, 403, "{reason}");
        assert_eq!(usable(&w, &w.person(w.milo), &bot).await, false, "{reason}");
        // The member coming back does not bring a share back that ended.
        match reason {
            "leaves" => w.join(&w.project, w.hana).await,
            "banned" => {
                // The two ways to ban from the server say so to the marks.
                w.state.bot_sponsors.end_shares_of(w.hana as i64);
                bans.remove_user(w.hana as i64).await.unwrap();
            }
            _ => continue,
        }
        assert_eq!(w.ask(w.milo, &bot, &w.project, json!({})).await.0, 403, "{reason}, then back");
        assert_eq!(w.ask(w.hana, &bot, &w.project, json!({})).await.0, 200, "{reason}, then back: her own request");
        assert_eq!(w.share(w.hana, &bot, &w.project, true).await.0, 200, "{reason}, then back");
        assert_eq!(w.control(w.milo, &run, "resume", None).await.0, 200, "{reason}, then back and shared");
    }
}

/// A worker program reads its list before each call to its AI. It has to see
/// there that the run is over, not after the call was paid for.
#[tokio::test]
async fn a_worker_sees_that_a_run_is_over_before_its_next_ai_call() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    w.share(w.hana, &bot, &w.project, true).await;
    let (hers, his) = (w.asked(w.hana, &bot, json!({})).await, w.asked(w.milo, &bot, json!({})).await);
    assert_eq!(w.claim(&bot, &his, None).await.0, 200);
    w.leave(&w.project, w.hana).await;
    let path = format!("/projects/{}/runs", w.project);
    let status_of = |list: &Value, run: &Value| list["runs"].as_array().unwrap().iter().find(|r| r["runId"] == run["runId"]).unwrap()["status"].clone();
    // A person looking changes nothing.
    let seen = w.call(Method::GET, &path, &w.person(w.owner), json!({})).await.1;
    assert_eq!(status_of(&seen, &his), "running");
    let seen = w.call(Method::GET, &path, &bot.key, json!({})).await.1;
    assert_eq!(status_of(&seen, &his), "paused");
    assert_eq!(status_of(&seen, &hers), "queued", "it waits, and is asked about when it is claimed");
    // Finishing is not spending: a run that only ends may end.
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    w.share(w.hana, &bot, &w.project, true).await;
    let run = w.asked(w.milo, &bot, json!({})).await;
    w.claim(&bot, &run, None).await;
    w.share(w.hana, &bot, &w.project, false).await;
    assert_eq!(w.step(&bot, &run, "complete", json!({"reply": "Done"})).await.1["status"], "completed");
}

/// Somebody who was banned does not go on spending the AI of a member.
#[tokio::test]
async fn a_banned_member_no_longer_spends_a_shared_bot() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    w.share(w.hana, &bot, &w.project, true).await;
    let run = w.asked(w.milo, &bot, json!({})).await;
    ban(&w, w.milo).await;
    assert_eq!(w.claim(&bot, &run, None).await.0, 403);
    assert_eq!(w.stored(&run)["status"], "paused");
}

/// Many starts at the moment the share is taken back: whatever was let in, none
/// is claimed after the answer.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_starts_after_a_share_was_taken_back() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    w.share(w.hana, &bot, &w.project, true).await;
    let who = w.person(w.milo);
    let starts: Vec<_> = (0..24).map(|_| {
        let body = json!({"operationId": uuid::Uuid::new_v4(), "botUserId": bot.id, "mode": "work", "prompt": "Quick", "providerConsent": true});
        let (app, path, who) = (w.app.clone(), format!("/projects/{}/runs", w.project), who.clone());
        tokio::spawn(async move { call(app, Method::POST, &path, &who, None, body).await })
    }).collect();
    tokio::task::yield_now().await;
    assert_eq!(w.share(w.hana, &bot, &w.project, false).await.0, 200);
    let stored = w.state.wdb.project_runs(&w.project).unwrap().len();
    let mut let_in = 0;
    for start in starts {
        let (status, answer) = start.await.unwrap();
        assert!([200, 403].contains(&status), "{status} {answer}");
        if status == 200 {
            let_in += 1;
            assert_eq!(w.claim(&bot, &answer, None).await.0, 409);
        }
    }
    assert_eq!(let_in, stored, "a request was stored after the share was gone");
    assert_eq!(w.state.wdb.project_runs(&w.project).unwrap().len(), stored);
}

#[tokio::test]
async fn an_unreadable_file_starts_nothing_and_the_owner_repairs_it() {
    let w = world().await;
    let (paid, open) = (w.bot("paid", &[&w.project]).await, w.bot("open", &[&w.project]).await);
    w.mark(&paid, Some(w.hana)).await;
    w.share(w.hana, &paid, &w.project, true).await;
    let (queued, going, resting) = (w.asked(w.milo, &open, json!({})).await, w.asked(w.milo, &paid, json!({})).await, w.asked(w.milo, &open, json!({})).await);
    assert_eq!(w.claim(&paid, &going, None).await.0, 200);
    assert_eq!(w.control(w.milo, &resting, "pause", None).await.0, 200);
    // Damaged while the server runs: what is known holds, and nothing is written over.
    std::fs::write(w.file(FILE), "not json").unwrap();
    assert_eq!(w.mark(&open, Some(w.milo)).await.0, 503);
    assert_eq!(w.share(w.hana, &paid, &w.project, false).await.0, 503);
    assert_eq!(w.ask(w.moderator, &paid, &w.project, json!({})).await.0, 200);

    let w = w.restart().await;
    for bot in [&paid, &open] {
        for who in [w.hana, w.milo, w.owner] {
            let (status, why) = w.ask(who, bot, &w.project, json!({})).await;
            assert_eq!(status, 503);
            assert!(why.to_string().contains("owner can repair"), "{why}");
        }
        assert_eq!(usable(&w, &w.person(w.hana), bot).await, false);
    }
    let before = w.stored(&queued);
    assert_eq!(w.claim(&open, &queued, None).await.0, 503);
    assert_eq!(w.stored(&queued), before);
    assert_eq!(w.control(w.milo, &resting, "resume", None).await.0, 503);
    assert_eq!(w.step(&paid, &going, "list_cards", json!({})).await.0, 503);
    assert_eq!(w.call(Method::GET, &format!("/projects/{}/runs", w.project), &paid.key, json!({})).await.0, 200, "its program is told, not cut off");
    assert_eq!(w.stored(&going)["status"], "paused");
    for (who, status) in [(w.owner, 503), (w.hana, 503)] {
        assert_eq!(sponsors(&w, who).await.0, status);
    }
    assert_eq!(w.mark(&paid, None).await.0, 503);
    assert_eq!(std::fs::read(w.file(FILE)).unwrap(), b"not json");

    // Only the owner repairs it, and no member's bot is opened by that.
    for who in [w.admin, w.hana] {
        assert_eq!(w.call(Method::POST, "/bot/sponsors/reset", &w.person(who), json!({})).await.0, 403);
    }
    assert_eq!(w.call(Method::POST, "/bot/sponsors/reset", &w.person(w.owner), json!({})).await.0, 200);
    for bot in [&paid, &open] {
        assert_eq!(w.ask(w.milo, bot, &w.project, json!({})).await.0, 403);
        assert_eq!(w.ask(w.owner, bot, &w.project, json!({})).await.0, 200);
    }
    assert_eq!(w.call(Method::POST, "/bot/sponsors/reset", &w.person(w.owner), json!({})).await.0, 409);
    assert!(std::fs::read_dir(w.dir.path()).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().starts_with("bot_ai_sponsors.json.bad-")));
    w.mark(&open, None).await;
    assert_eq!(w.ask(w.milo, &open, &w.project, json!({})).await.0, 200);
}

#[tokio::test]
async fn marks_and_shares_survive_a_restart() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    let w = w.restart().await;
    assert_eq!(w.ask(w.milo, &bot, &w.project, json!({})).await.0, 403);
    assert_eq!(w.share(w.hana, &bot, &w.project, true).await.0, 200);
    let w = w.restart().await;
    assert_eq!(w.ask(w.milo, &bot, &w.project, json!({})).await.0, 200);
}

/// The owner makes a new key for the bot while it works and while marks change:
/// nothing hangs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_key_change_in_the_middle_never_hangs() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    let mut key = bot.key.clone();
    for round in 0..15 {
        w.share(w.hana, &bot, &w.project, true).await;
        let now = Bot { id: bot.id, key: key.clone() };
        let run = w.asked(w.milo, &now, json!({})).await;
        let state = w.state.clone();
        let rotation = tokio::spawn(async move { state.bot_registry.rotate(bot.id).await.unwrap().unwrap() });
        let path = format!("/projects/{}/runs", w.project);
        let who = w.person(w.milo);
        let person = w.person(w.owner);
        let all = async {
            tokio::join!(
                w.claim(&now, &run, None),
                w.call(Method::GET, &path, &now.key, json!({})),
                w.call(Method::GET, &path, &who, json!({})),
                w.share(w.hana, &now, &w.project, false),
                w.call(Method::GET, "/bot/sponsors", &person, json!({})),
            )
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), all).await.unwrap_or_else(|_| panic!("round {round} hung"));
        key = format!("Bot {}", tokio::time::timeout(std::time::Duration::from_secs(20), rotation).await.expect("the key change hung").unwrap());
        w.control(w.milo, &run, "cancel", None).await;
    }
}

async fn seen_by(w: &World, bot: &Bot, run: &Value) -> Value {
    let (status, list) = w.call(Method::GET, &format!("/projects/{}/runs", w.project), &bot.key, json!({})).await;
    assert_eq!(status, 200, "{list}");
    list["runs"].as_array().unwrap().iter().find(|row| row["runId"] == run["runId"]).unwrap().clone()
}

/// The member asked the server's own bot. Staff may send that request to another
/// bot, but not to the member's own paid one, which the member never chose.
#[tokio::test]
async fn staff_do_not_send_a_members_request_on_to_that_members_paid_bot() {
    let w = world().await;
    let (hers, open) = (w.bot("hers", &[&w.project]).await, w.bot("open", &[&w.project]).await);
    let computer = w.computer(&hers, &w.project).await;
    w.mark(&hers, Some(w.hana)).await;
    let run = w.asked(w.hana, &open, json!({})).await;
    assert_eq!(w.control(w.hana, &run, "pause", None).await.0, 200);
    for staff in [w.moderator, w.admin, w.owner] {
        assert_eq!(w.control(staff, &run, "resume", Some(&computer)).await.0, 403);
    }
    assert_eq!(w.stored(&run)["status"], "paused");
    assert_eq!(w.control(w.hana, &run, "resume", Some(&computer)).await.0, 200);
}

/// She paused her own request on her own bot. Nobody else starts it again.
#[tokio::test]
async fn only_the_member_starts_their_own_paused_request_again() {
    let w = world().await;
    let hers = w.bot("hers", &[&w.project]).await;
    w.mark(&hers, Some(w.hana)).await;
    let run = w.asked(w.hana, &hers, json!({"mode": "chat"})).await;
    assert_eq!(w.claim(&hers, &run, None).await.0, 200);
    assert_eq!(w.control(w.hana, &run, "pause", None).await.0, 200);
    for other in [w.milo, w.moderator, w.owner] {
        let (status, answer) = w.control(other, &run, "resume", None).await;
        assert_eq!(status, 403, "{answer}");
        assert!(answer["error"].as_str().unwrap().contains(NOT_SHARED));
    }
    w.share(w.hana, &hers, &w.project, true).await;
    assert_eq!(w.control(w.milo, &run, "resume", None).await.0, 200, "shared, so everybody here may");
    assert_eq!(w.control(w.milo, &run, "pause", None).await.0, 200);
    w.share(w.hana, &hers, &w.project, false).await;
    assert_eq!(w.control(w.hana, &run, "resume", None).await.0, 200);
}

/// Whoever asked is gone: the run stops before the next AI call, on every bot,
/// and does not hold up the other requests of the Project.
#[tokio::test]
async fn a_request_stops_when_the_person_who_asked_is_gone() {
    for marked in [false, true] {
        for how in ["leaves", "banned here", "banned", "switched off"] {
            for begun in [false, true] {
                let w = world().await;
                let bot = w.bot("bot", &[&w.project]).await;
                if marked {
                    w.mark(&bot, Some(w.hana)).await;
                    w.share(w.hana, &bot, &w.project, true).await;
                }
                let run = w.asked(w.milo, &bot, json!({})).await;
                if begun {
                    assert_eq!(w.claim(&bot, &run, None).await.0, 200);
                }
                let bans = w.state.get_blacklist().await.unwrap();
                match how {
                    "leaves" => w.leave(&w.project, w.milo).await,
                    "banned here" => bans.restrict_channel(&w.project, w.milo as i64, "x", None).await.unwrap(),
                    "banned" => bans.add_user(w.milo as i64, "x", None).await.unwrap(),
                    _ => w.state.wdb.delete_user(w.milo).await.unwrap(),
                }
                let case = format!("marked={marked} {how} begun={begun}");
                if begun {
                    let late = json!({"title": "Late", "status": "todo", "priority": "low"});
                    // Either way of asking stops it: the step, or the list before the next AI call.
                    if how == "banned" {
                        assert_eq!(w.step(&bot, &run, "create_card", late).await.0, 403, "{case}");
                    }
                    let seen = seen_by(&w, &bot, &run).await;
                    assert_eq!(seen["status"], "paused", "{case}");
                    assert!(seen["checkpoint"].as_str().unwrap().starts_with("Waiting: the person who asked"), "{case}: {seen}");
                } else {
                    assert_eq!(w.claim(&bot, &run, None).await.0, 403, "{case}");
                }
                // A ban from one room can run out: a request nobody began waits for that.
                let waits = how == "banned here" && !begun;
                assert_eq!(w.stored(&run)["status"], if waits { "queued" } else { "paused" }, "{case}");
                assert!(w.state.wdb.list_project_tasks(&w.project).unwrap().is_empty(), "{case}");
                assert_eq!(w.control(w.hana, &run, "resume", None).await.0, 403, "{case}");
                // The next request is not held up.
                let next = w.asked(w.hana, &bot, json!({})).await;
                assert_eq!(w.claim(&bot, &next, None).await.0, 200, "{case}");
            }
        }
    }
}

/// A timeout is over by itself, so the request waits; the ones behind it do not. A
/// program takes the first request of the list that it may begin.
#[tokio::test]
async fn a_request_of_somebody_timed_out_does_not_hold_up_the_others() {
    let w = world().await;
    let (bot, backup) = (w.bot("bot", &[&w.project]).await, w.bot("backup", &[&w.project]).await);
    let first = |list: Value, status: &str| list["runs"].as_array().unwrap().iter().find(|run| run["status"] == status).unwrap()["runId"].clone();
    let list = |key: String| { let w = &w; async move { w.call(Method::GET, &format!("/projects/{}/runs", w.project), &key, Value::Null).await.1 } };
    let earlier = w.asked(w.milo, &bot, json!({})).await;
    let later = w.asked(w.hana, &bot, json!({})).await;
    assert_eq!(first(list(bot.key.clone()).await, "queued"), earlier["runId"]);
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    let bans = w.state.get_blacklist().await.unwrap();
    bans.restrict_channel(&w.project, w.milo as i64, "timeout", Some(until)).await.unwrap();
    assert_eq!(first(list(bot.key.clone()).await, "queued"), later["runId"]);
    assert_eq!(first(list(w.person(w.owner)).await, "queued"), earlier["runId"], "people see them in order");
    assert_eq!(w.claim(&bot, &later, None).await.0, 200);
    assert_eq!(w.step(&bot, &later, "complete", json!({"reply": "Done"})).await.0, 200);
    assert_eq!(w.stored(&earlier)["status"], "queued", "it waits");
    bans.remove_channel_restriction(&w.project, w.milo as i64, true).await.unwrap();
    assert_eq!(w.claim(&bot, &earlier, None).await.0, 200);
    assert_eq!(w.step(&bot, &earlier, "complete", json!({"reply": "Done"})).await.0, 200);

    // The same for a run whose computer is lost and that a backup would take over.
    let (at, spare) = (w.computer(&bot, &w.project).await, w.computer(&backup, &w.project).await);
    let policy = json!({"workerId": at, "recoveryPolicy": {"automatic": true, "backupWorkerIds": [spare], "maxRecoveries": 1}});
    let lost = w.asked(w.milo, &bot, policy).await;
    assert_eq!(w.claim(&bot, &lost, Some(&at)).await.0, 200);
    w.lose_contact(&lost).await;
    let next = w.asked(w.hana, &backup, json!({})).await;
    bans.restrict_channel(&w.project, w.milo as i64, "timeout", Some(until)).await.unwrap();
    assert_eq!(list(backup.key.clone()).await["runs"][0]["runId"], next["runId"]);
}

/// One chosen backup lost its share. The other one still recovers the run.
#[tokio::test]
async fn a_backup_without_a_share_leaves_the_run_to_the_other_backup() {
    let w = world().await;
    let (first, paid, other) = (w.bot("a", &[&w.project]).await, w.bot("paid", &[&w.project]).await, w.bot("b", &[&w.project]).await);
    let (at_first, at_paid, at_other) = (w.computer(&first, &w.project).await, w.computer(&paid, &w.project).await, w.computer(&other, &w.project).await);
    w.mark(&paid, Some(w.hana)).await;
    w.share(w.hana, &paid, &w.project, true).await;
    let run = w.asked(w.milo, &first, json!({"workerId": at_first, "recoveryPolicy": {"automatic": true, "backupWorkerIds": [at_paid, at_other], "maxRecoveries": 1}})).await;
    assert_eq!(w.claim(&first, &run, Some(&at_first)).await.0, 200);
    w.share(w.hana, &paid, &w.project, false).await;
    w.lose_contact(&run).await;
    assert_eq!(w.claim(&paid, &run, Some(&at_paid)).await.0, 409);
    let (status, taken) = w.claim(&other, &run, Some(&at_other)).await;
    assert_eq!((status, &taken["recoveryCount"]), (200, &json!(1)), "{taken}");
}

/// The bot log has a line for what changed, not for what was asked.
#[tokio::test]
async fn sharing_the_same_again_or_a_made_up_room_is_no_line_in_the_log() {
    let w = world().await;
    let bot = w.bot("paid", &[&w.project]).await;
    w.mark(&bot, Some(w.hana)).await;
    for _ in 0..3 {
        assert_eq!(w.share(w.hana, &bot, "made-up", false).await.0, 200);
        assert_eq!(w.share(w.hana, &bot, &w.project, true).await.0, 200);
    }
    assert_eq!(w.share(w.owner, &bot, &w.project, false).await.0, 200);
    let events: Vec<_> = w.log(bot.id).await.iter().map(|line| line["event"].clone()).collect();
    assert_eq!(events, ["sponsor_set", "sponsor_shared", "sponsor_unshared"]);
}
