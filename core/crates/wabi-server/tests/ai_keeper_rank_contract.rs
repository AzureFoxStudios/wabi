//! Staff act on an AI only when they outrank its keeper. The server owner keeps the
//! AIs the owner made, and is never refused.
//!
//! Which rooms an AI is in is set directly here; on a server that is the owner's
//! grant route.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::channel_access::is_member;
use wabidb::engine::wabi_store::WabiStore;

struct Ranked {
    w: World,
    room: String,
    /// A second admin and a second moderator.
    admin2: u64,
    mod2: u64,
    /// Of a member, a moderator, an admin; and one the owner made.
    members: Bot,
    mods: Bot,
    admins: Bot,
    plain: Bot,
}

async fn ranked() -> Ranked {
    let w = world().await;
    let mut more = vec![];
    for (name, given) in [("admin2", "Admin"), ("mod2", "Moderator")] {
        let id = w.state.wdb.create_user(name, None, "x").await.unwrap();
        role(&w, id, given).await;
        more.push(id);
    }
    let room = chat_room(&w, "Chat", &[w.owner, w.admin, w.moderator, w.hana, w.milo, more[0], more[1]]).await;
    let members = ai_of(&w, w.hana, "robin", &[&room]).await;
    let mods = ai_of(&w, w.moderator, "wren", &[&room]).await;
    let admins = ai_of(&w, w.admin, "heron", &[&room]).await;
    let plain = w.bot("helper", &[&room]).await;
    Ranked { w, room, admin2: more[0], mod2: more[1], members, mods, admins, plain }
}

impl Ranked {
    async fn report(&self, about: u64) -> String {
        let message = self.w.state.wdb.send_message(&self.room, about, "beans", false, &[]).await.unwrap();
        let body = json!({"channelId": self.room, "messageId": message, "reason": "spam"});
        let (status, made) = self.w.call(Method::POST, "/server-center/reports", &self.w.person(self.w.milo), body).await;
        assert_eq!(status, 200, "{made}");
        made["report"]["id"].as_str().unwrap().to_owned()
    }

    async fn act(&self, who: u64, about: u64, kind: &str) -> (u16, Value) {
        let report = self.report(about).await;
        let body = json!({"kind": kind, "reason": "spam", "minutes": 5});
        self.w.call(Method::POST, &format!("/server-center/reports/{report}/action"), &self.w.person(who), body).await
    }

    async fn timed_out(&self, who: u64) -> bool {
        self.w.state.get_blacklist().await.unwrap().is_channel_timed_out(&self.room, who as i64).await.is_some()
    }

    async fn resolve(&self, who: u64, about: u64) -> (u16, Value) {
        let report = self.report(about).await;
        self.w.call(Method::PUT, &format!("/server-center/reports/{report}/status"), &self.w.person(who), json!({"status": "resolved"})).await
    }

    async fn take_out(&self, who: u64, bot: u64, room: &str) -> (u16, Value) {
        let path = format!("/server-center/ai-accounts/{bot}/remove-from-room");
        self.w.call(Method::POST, &path, &self.w.person(who), json!({"channelId": room, "reason": "too loud"})).await
    }
}

#[tokio::test]
async fn report_actions_follow_the_keepers_rank() {
    let r = ranked().await;
    let w = &r.w;
    let refused = [
        (w.moderator, &r.admins), (r.mod2, &r.mods), (r.mod2, &r.admins),
        (w.moderator, &r.plain), (w.admin, &r.plain), (w.moderator, &r.mods), (w.admin, &r.admins),
    ];
    for peers in [false, true] {
        if peers {
            let on = json!({"adminsOnAdmins": true});
            assert_eq!(w.proven(Method::POST, "/admin/policies/staff_peer_actions", on).await.0, 200);
        }
        // Another admin's AI: only with the owner's switch, and even then not from the server.
        for kind in ["channel_timeout", "lift_channel_timeout", "channel_ban", "lift_channel_ban"] {
            let (status, why) = r.act(r.admin2, r.admins.id, kind).await;
            assert_eq!(status, if peers { 200 } else { 403 }, "{kind}: {why}");
        }
        for (who, bot) in refused.into_iter().chain([(r.admin2, &r.admins)]) {
            let only = if who == r.admin2 { &["server_ban", "lift_server_ban"][..] } else { &["channel_timeout", "channel_ban", "server_ban", "lift_channel_timeout"] };
            for kind in only.iter().copied() {
                let (status, why) = r.act(who, bot.id, kind).await;
                assert_eq!(status, 403, "{who} {kind} on {}: {why}", bot.id);
            }
            assert!(!r.timed_out(bot.id).await);
        }
        assert!(w.state.get_blacklist().await.unwrap().is_user_banned(r.admins.id as i64).await.is_none());
    }
    let own = r.act(w.moderator, r.mods.id, "channel_timeout").await.1;
    assert!(own.to_string().contains("your own AI"), "{own}");
    for (who, bot) in [(w.moderator, &r.members), (r.mod2, &r.members), (w.admin, &r.mods), (w.owner, &r.admins), (w.owner, &r.plain)] {
        let (status, answer) = r.act(who, bot.id, "channel_timeout").await;
        assert_eq!(status, 200, "{answer}");
        assert!(r.timed_out(bot.id).await);
        assert!(!r.timed_out(w.hana).await, "the AI, not its keeper");
    }
    // The same for its timeouts from the profile.
    let timeouts = |who: u64, bot: u64| w.call(Method::GET, Box::leak(format!("/server-center/members/{bot}/timeouts").into_boxed_str()), Box::leak(w.person(who).into_boxed_str()), Value::Null);
    let lift = |who: u64, bot: u64| w.call(Method::POST, Box::leak(format!("/server-center/members/{bot}/timeouts/lift").into_boxed_str()), Box::leak(w.person(who).into_boxed_str()), json!({}));
    for (who, bot, may) in [(r.mod2, &r.admins, 403), (w.moderator, &r.mods, 403), (w.moderator, &r.members, 200), (w.owner, &r.plain, 200)] {
        assert_eq!((timeouts(who, bot.id).await.0, lift(who, bot.id).await.0), (may, may));
    }
    // Staff see that an AI of the owner is timed out, and end only what a word filter did.
    assert_eq!(r.act(w.owner, r.plain.id, "channel_timeout").await.0, 200);
    assert_eq!((timeouts(w.moderator, r.plain.id).await.0, lift(w.moderator, r.plain.id).await.0), (200, 403));
    // People as before.
    assert_eq!(r.act(w.moderator, w.hana, "channel_timeout").await.0, 200);
    assert_eq!(r.act(w.moderator, r.mod2, "channel_timeout").await.0, 403);
}

#[tokio::test]
async fn reports_about_an_ai_are_handled_by_somebody_above_its_keeper() {
    let r = ranked().await;
    let w = &r.w;
    assert_eq!(r.resolve(w.moderator, r.admins.id).await.0, 403);
    let (status, why) = r.resolve(w.admin, r.admins.id).await;
    assert!(status == 403 && why.to_string().contains("handled by someone else"), "{why}");
    assert_eq!(r.resolve(w.moderator, r.plain.id).await.0, 403);
    assert_eq!(r.resolve(w.moderator, r.members.id).await.0, 200);
    assert_eq!(r.resolve(w.owner, r.plain.id).await.0, 200);

    // Anybody on staff may still say something; it does not take the case.
    let report = r.report(r.admins.id).await;
    let comment = |who: u64| w.call(Method::POST, Box::leak(format!("/server-center/reports/{report}/comment").into_boxed_str()), Box::leak(w.person(who).into_boxed_str()), json!({"body": "Seen."}));
    assert_eq!(comment(w.moderator).await.0, 200);
    assert_eq!(comment(w.admin).await.0, 403);
    let (_, list) = w.call(Method::GET, "/server-center/reports", &w.person(w.owner), Value::Null).await;
    let stored = list["reports"].as_array().unwrap().iter().find(|row| row["id"] == json!(report)).unwrap();
    assert_eq!((stored["status"].as_str(), stored["staffComments"].as_array().map(Vec::len)), (Some("open"), Some(1)), "{stored}");
}

/// The rank is that of now, not of the day the AI was approved.
#[tokio::test]
async fn the_rank_follows_the_keeper() {
    let r = ranked().await;
    let w = &r.w;
    assert_eq!(r.act(r.mod2, r.mods.id, "channel_timeout").await.0, 403);
    role(w, w.moderator, "Member").await;
    assert_eq!(r.act(r.mod2, r.mods.id, "channel_timeout").await.0, 200);
    role(w, w.hana, "Admin").await;
    assert_eq!(r.act(w.admin, r.members.id, "channel_timeout").await.0, 403);
    // Its keeper becomes the owner: only they, and the old owner is nobody special.
    *w.state.owner_user_id.write().await = Some(w.hana as i64);
    assert_eq!(r.act(w.admin, r.members.id, "channel_timeout").await.0, 403);
    assert_eq!(r.act(w.hana, r.members.id, "channel_timeout").await.0, 200);
    assert_eq!(r.act(w.hana, r.plain.id, "channel_timeout").await.0, 200);
}

/// Deleting what an AI wrote: a member's AI counts like its keeper, an AI of the
/// owner stays removable for moderators as it was.
#[tokio::test]
async fn what_an_ai_wrote_is_removed_by_whoever_could_before() {
    let r = ranked().await;
    let (state, w) = (&r.w.state, &r.w);
    for (who, bot, may) in [
        (w.moderator, &r.plain, true), (w.moderator, &r.members, true), (w.moderator, &r.admins, false),
        (r.mod2, &r.mods, false), (r.admin2, &r.admins, false), (w.admin, &r.mods, true), (w.owner, &r.admins, true),
        (w.hana, &r.members, false),
    ] {
        assert_eq!(state.outranks(who as i64, bot.id as i64).await, may, "{who} {}", bot.id);
    }
}

#[tokio::test]
async fn unreadable_records_leave_only_the_owner() {
    let r = ranked().await;
    std::fs::write(r.w.file(FILE), "not json").unwrap();
    let (status, why) = r.act(r.w.moderator, r.members.id, "channel_timeout").await;
    assert!(status == 503 && why.to_string().contains("Nothing was changed"), "{why}");
    assert!(!r.timed_out(r.members.id).await);
    assert_eq!(r.take_out(r.w.moderator, r.members.id, &r.room).await.0, 503);
    assert_eq!(r.resolve(r.w.admin, r.members.id).await.0, 503);
    assert_eq!(r.act(r.w.owner, r.members.id, "channel_timeout").await.0, 200);
    assert!(r.timed_out(r.members.id).await);
}

#[tokio::test]
async fn socket_ban_follows_keeper_rank() {
    let r = ranked().await;
    let w = &r.w;
    let app = with_sockets(w);
    // Server bans stay the owner's with the switch on, as for an admin.
    admins_on_admins(w, true).await;
    let (mut admin, mut admin2, mut owner) = (socket(w, &app, w.admin).await, socket(w, &app, r.admin2).await, socket(w, &app, w.owner).await);
    let banned = |bot: u64| async move { w.state.get_blacklist().await.unwrap().is_user_banned(bot as i64).await.is_some() };
    macro_rules! ban {
        ($who:expr, $bot:expr) => {{
            $who.emit("admin-ban-user", json!({"targetUserId": $bot.id, "reason": "test"})).await;
            $who.one_of(&["admin-ban-success", "admin-ban-error"]).await
        }};
    }
    macro_rules! unban {
        ($who:expr, $bot:expr) => {{
            $who.emit("admin-unban-user", json!({"targetUserId": $bot.id})).await;
            $who.one_of(&["admin-unban-success", "admin-unban-error"]).await
        }};
    }
    for bot in [&r.admins, &r.plain] {
        let (event, why) = ban!(admin2, bot);
        assert!(event == "admin-ban-error" && why.to_string().contains("above this AI's keeper"), "{why}");
        assert!(!banned(bot.id).await);
    }
    let (event, why) = ban!(admin, r.admins);
    assert!(event == "admin-ban-error" && why.to_string().contains("your own AI"), "{why}");
    assert_eq!(ban!(admin, r.members).0, "admin-ban-success");
    assert_eq!(reads(w, &r.members.key, &r.room).await, 401);
    for bot in [&r.plain, &r.admins] {
        assert_eq!(ban!(owner, bot).0, "admin-ban-success");
        assert_eq!(unban!(admin2, bot).0, "admin-unban-error");
        assert!(banned(bot.id).await);
        assert_eq!(unban!(owner, bot).0, "admin-unban-success");
    }
}

#[tokio::test]
async fn staff_remove_ai_from_room() {
    let r = ranked().await;
    let w = &r.w;
    for (who, bot) in [(w.moderator, &r.admins), (r.mod2, &r.mods), (w.moderator, &r.plain), (w.admin, &r.plain), (w.moderator, &r.mods), (w.hana, &r.members), (w.milo, &r.members)] {
        assert_eq!(r.take_out(who, bot.id, &r.room).await.0, 403, "{who} {}", bot.id);
        assert!(is_member(&w.state, bot.id as i64, &r.room).await.unwrap());
    }
    assert_eq!(r.take_out(w.moderator, w.milo, &r.room).await.0, 404, "a person");
    for private in ["dm-user-1-user-2", "group-nothing"] {
        assert_eq!(r.take_out(w.owner, r.members.id, private).await.0, 400);
    }
    assert_eq!(r.take_out(w.moderator, r.members.id, "ch_nothing").await.0, 404);
    // A room this moderator is not in.
    let closed = chat_room(w, "Cellar", &[w.hana]).await;
    w.join(&closed, r.members.id).await;
    assert_eq!(r.take_out(w.moderator, r.members.id, &closed).await.0, 403);

    assert_eq!(r.take_out(w.moderator, r.members.id, &r.room).await, (200, json!({"removed": true})));
    assert_eq!(reads(w, &r.members.key, &r.room).await, 403);
    assert_eq!(r.take_out(w.moderator, r.members.id, &r.room).await, (200, json!({"removed": false})));
    let log = w.log(r.members.id).await;
    let lines: Vec<_> = log.iter().filter(|line| line["event"] == "channel_revoked").collect();
    assert_eq!(lines.len(), 1);
    assert_eq!((lines[0]["actorUserId"].as_u64(), lines[0]["reason"].as_str()), (Some(w.moderator), Some("too loud")));
    assert_eq!(r.take_out(w.owner, r.plain.id, &r.room).await, (200, json!({"removed": true})));
}

async fn admins_on_admins(w: &World, on: bool) {
    assert_eq!(w.proven(Method::POST, "/admin/policies/staff_peer_actions", json!({"adminsOnAdmins": on})).await.0, 200);
}

/// While the owner's "Admins can act on other admins" is on, an admin also acts on
/// another admin's AI: time it out, ban it from a channel, take it out of a room. Not on what the owner placed, not on
/// the case, not on their own AI, and moderators gain nothing.
#[tokio::test]
async fn admins_act_on_each_others_ais_only_while_the_owner_lets_them() {
    let r = &ranked().await;
    let w = &r.w;
    let timeouts = |who: u64| async move { w.call(Method::GET, &format!("/server-center/members/{}/timeouts", r.admins.id), &w.person(who), Value::Null).await };
    let lift = |who: u64| async move { w.call(Method::POST, &format!("/server-center/members/{}/timeouts/lift", r.admins.id), &w.person(who), json!({})).await };
    let offered = |who: u64| async move {
        let (status, list) = w.call(Method::GET, &format!("/channels/{}/ai-accounts", r.room), &w.person(who), Value::Null).await;
        assert_eq!(status, 200, "{list}");
        list["accounts"].as_array().unwrap().iter().filter(|row| row["canRemove"] == true).filter_map(|row| row["id"].as_u64()).collect::<Vec<_>>()
    };
    let rank = |action: wabi_server::state::PeerAction, who: u64, bot: u64| w.state.outranks_or_peer(action, who as i64, bot as i64);
    use wabi_server::state::PeerAction::*;

    assert_eq!((timeouts(r.admin2).await.0, lift(r.admin2).await.0, r.take_out(r.admin2, r.admins.id, &r.room).await.0), (403, 403, 403));
    assert!(!offered(r.admin2).await.contains(&r.admins.id));

    admins_on_admins(w, true).await;
    let all = offered(r.admin2).await;
    assert!([r.admins.id, r.mods.id, r.members.id].iter().all(|bot| all.contains(bot)) && !all.contains(&r.plain.id), "{all:?}");
    assert!(!offered(w.admin).await.contains(&r.admins.id), "their own");
    assert!(!offered(r.mod2).await.contains(&r.mods.id), "a moderator");

    // What the owner placed stays the owner's to lift or replace.
    assert_eq!(r.act(w.owner, r.admins.id, "channel_timeout").await.0, 200);
    let (status, seen) = timeouts(r.admin2).await;
    assert_eq!((status, seen["canLift"].as_bool()), (200, Some(false)), "{seen}");
    assert_eq!((lift(r.admin2).await.0, r.act(r.admin2, r.admins.id, "channel_timeout").await.0), (403, 403));
    assert_eq!(lift(w.owner).await.0, 200);
    assert_eq!(r.act(r.admin2, r.admins.id, "channel_timeout").await.0, 200);
    assert_eq!(lift(w.admin).await.0, 403, "its keeper");
    assert_eq!(lift(r.admin2).await.0, 200);

    // The case itself stays with a higher rank, as for a report about that admin.
    assert_eq!(r.resolve(r.admin2, r.admins.id).await.0, 403);

    for (action, who, bot, may) in [
        (ChannelRestriction, r.admin2, &r.admins, true), (RemoveAiFromRoom, r.admin2, &r.admins, true),
        // Only those two: not its posts, and not in voice.
        (CommunityContent, r.admin2, &r.admins, false), (VoiceModeration, r.admin2, &r.admins, false),
        (CommunityContent, w.admin, &r.admins, false), (RemoveAiFromRoom, w.admin, &r.admins, false),
        (RemoveAiFromRoom, r.mod2, &r.mods, false), (ChannelRestriction, w.moderator, &r.admins, false),
    ] {
        assert_eq!(rank(action, who, bot.id).await, may, "{action:?} {who} {}", bot.id);
    }
    assert_eq!(r.take_out(w.admin, r.admins.id, &r.room).await.0, 403);
    assert_eq!(r.take_out(r.admin2, r.plain.id, &r.room).await.0, 403);
    assert_eq!(r.take_out(r.admin2, r.admins.id, &r.room).await, (200, json!({"removed": true})));

    // Unreadable, or its keeper became the owner: the switch reaches nobody.
    *w.state.owner_user_id.write().await = Some(w.admin as i64);
    assert_eq!(r.act(r.admin2, r.admins.id, "channel_timeout").await.0, 403);
    *w.state.owner_user_id.write().await = Some(w.owner as i64);
    std::fs::write(w.file(FILE), "not json").unwrap();
    assert_eq!(r.act(r.admin2, r.admins.id, "channel_timeout").await.0, 503);
}
