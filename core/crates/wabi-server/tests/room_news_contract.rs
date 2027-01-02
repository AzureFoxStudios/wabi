//! Who hears that a room was deleted, moved, closed or opened, or that
//! somebody's role changed: only accounts that could see the room.
//! Every test compares the complete payloads each account receives.
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use axum::http::StatusCode;
use room_news_server::{is_news, Client, Listeners, Server, EVERYBODY, STAFF};
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

fn revoked(room: &str) -> Value {
    json!(["channel-access-revoked", {"channelId": room}])
}
fn policy(room: &str) -> Value {
    json!(["channel-access-policy-updated", {"channelId": room}])
}
fn bare() -> Value {
    json!(["channel-access-policy-updated", {}])
}
fn role_changed(user: u64) -> Value {
    json!(["channel-access-policy-updated", {"roleChangedUserId": user}])
}
fn deleted(first: &str, rooms: &[&str]) -> Value {
    json!(["channel-deleted", {"channelId": first, "channelIds": rooms}])
}
fn reordered(entries: Vec<Value>) -> Value {
    json!(["channels-reordered", {"channels": entries}])
}
fn entry(room: &str, position: i64, parent: Value) -> Value {
    json!({"id": room, "position": position, "parentId": parent})
}

/// One open room, one for staff, one behind a role and one human space.
struct Rooms {
    open: String,
    staff: String,
    locked: String,
    human: String,
}

async fn four_rooms(s: &Server) -> Rooms {
    let rooms = Rooms {
        open: s.room("open", ChannelKind::Text).await,
        staff: s.room("staff", ChannelKind::Text).await,
        locked: s.room("locked", ChannelKind::Text).await,
        human: s.room("human", ChannelKind::Text).await,
    };
    s.gate(&rooms.staff, json!("moderator")).await;
    s.save_roles(json!({ rooms.locked.as_str(): s.kiwi })).await;
    s.human(&rooms.human).await;
    rooms
}

/// A voice room with a breakout. The member and the guest were let into the
/// voice room, the holder never entered it.
async fn voice_with_breakout(s: &Server) -> (String, String) {
    let voice = s.state.wdb.create_channel("talk", ChannelKind::Voice, s.owner, false).await.unwrap();
    let breakout = s.state.wdb.create_channel("talk 1", ChannelKind::Voice, s.owner, false).await.unwrap();
    s.put_in(&breakout, &voice).await;
    for user in [s.member, s.guest] {
        s.join(&voice, user).await;
        s.join(&breakout, user).await;
    }
    (voice, breakout)
}

#[tokio::test]
async fn deleted_room_ids_reach_only_accounts_that_could_see_them() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut all = s.listen().await;
    let delete = |room: &str| format!("/channels/{room}");

    s.ok(s.owner, "DELETE", &delete(&r.staff), json!(null)).await;
    all.heard_exactly("staff room", &[(&STAFF, vec![deleted(&r.staff, &[&r.staff])])]).await;
    s.ok(s.owner, "DELETE", &delete(&r.locked), json!(null)).await;
    all.heard_exactly("role room", &[(&["owner", "admin", "moderator", "holder"], vec![deleted(&r.locked, &[&r.locked])])]).await;
    s.ok(s.owner, "DELETE", &delete(&r.human), json!(null)).await;
    all.heard_exactly("human space", &[(&EVERYBODY, vec![deleted(&r.human, &[&r.human])])]).await;
    s.ok(s.owner, "DELETE", &delete(&r.open), json!(null)).await;
    all.heard_exactly("open room", &[(&EVERYBODY, vec![deleted(&r.open, &[&r.open])])]).await;
}

#[tokio::test]
async fn a_deleted_folder_names_each_person_only_the_rooms_they_saw_in_it() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let folder = s.state.wdb.create_channel("folder", ChannelKind::Category, s.owner, false).await.unwrap();
    for room in [&r.staff, &r.locked, &r.human, &r.open] {
        s.put_in(room, &folder).await;
    }
    let mut all = s.listen().await;
    let answer = s.ok(s.owner, "DELETE", &format!("/channels/{folder}"), json!(null)).await;
    let order: Vec<&str> = answer["deletedIds"].as_array().unwrap().iter().map(|id| id.as_str().unwrap()).collect();
    assert_eq!(order.len(), 5, "the answer to the owner still names every room");
    let without = |hidden: &[&String]| {
        let seen: Vec<&str> = order.iter().copied().filter(|id| !hidden.iter().any(|room| *room == id)).collect();
        vec![deleted(&folder, &seen)]
    };
    all.heard_exactly("folder", &[
        (&STAFF, without(&[])),
        (&["holder"], without(&[&r.staff])),
        (&["member", "guest"], without(&[&r.staff, &r.locked])),
    ]).await;
}

#[tokio::test]
async fn a_deleted_voice_room_names_its_breakouts_only_to_people_who_were_let_in() {
    let s = Server::start().await;
    let (voice, breakout) = voice_with_breakout(&s).await;
    let mut all = s.listen().await;
    s.ok(s.owner, "DELETE", &format!("/channels/{voice}"), json!(null)).await;
    all.heard_exactly("voice room", &[
        (&["owner", "admin", "member", "guest"], vec![deleted(&voice, &[&voice, &breakout])]),
        (&["moderator", "holder"], vec![deleted(&voice, &[&voice])]),
    ]).await;
}

#[tokio::test]
async fn rooms_kept_from_a_deleted_folder_move_out_before_it_is_gone() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let folder = s.state.wdb.create_channel("folder", ChannelKind::Category, s.owner, false).await.unwrap();
    for room in [&r.staff, &r.open] {
        s.put_in(room, &folder).await;
    }
    let member = s.connect(s.member).await;
    let admin = s.connect(s.admin).await;
    s.ok(s.owner, "DELETE", &format!("/channels/{folder}?preserve_children=true"), json!(null)).await;
    let place = |room: String| {
        let s = &s;
        async move { s.state.wdb.get_channel(&room).await.unwrap().unwrap().position as i64 }
    };
    let open = entry(&r.open, place(r.open.clone()).await, json!(null));
    let staff = entry(&r.staff, place(r.staff.clone()).await, json!(null));
    let heard = |mut client: Client| async move {
        client.settle().await;
        client.events.into_iter().filter(is_news).collect::<Vec<_>>()
    };
    // In this order: an app drops what is still inside a folder that goes.
    assert_eq!(heard(member).await, [reordered(vec![open.clone()]), deleted(&folder, &[&folder])]);
    let heard = heard(admin).await;
    assert_eq!(heard.len(), 2, "{heard:?}");
    let moved = heard[0][1]["channels"].as_array().unwrap();
    assert!(moved.len() == 2 && moved.contains(&open) && moved.contains(&staff), "{heard:?}");
    assert_eq!(heard[1], deleted(&folder, &[&folder]));
}

#[tokio::test]
async fn a_reorder_names_each_person_only_the_rooms_they_see() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let (voice, breakout) = voice_with_breakout(&s).await;
    let folder = s.state.wdb.create_channel("folder", ChannelKind::Category, s.owner, false).await.unwrap();
    let mut all = s.listen().await;
    let full = vec![
        entry(&r.open, 10, json!(folder)),
        entry(&r.staff, 11, json!(folder)),
        entry(&r.locked, 12, json!(null)),
        entry(&r.human, 13, json!(null)),
        entry(&voice, 14, json!(null)),
        entry(&breakout, 15, json!(voice)),
    ];
    // An admin moves them. The mover gets its own batch back. A moderator who is not
    // in the voice room is not shown its breakout, so a batch with it is refused as one with
    // a room that is not there.
    all.of("moderator").emit("reorder-channels", json!({"channels": full})).await;
    let refused = all.of("moderator").event("reorder-channels-error").await;
    all.of("moderator").emit("reorder-channels", json!({"channels": [entry("ch_ffff", 1, json!(null))]})).await;
    assert_eq!(refused, all.of("moderator").event("reorder-channels-error").await);
    all.of("admin").emit("reorder-channels", json!({"channels": full})).await;
    let echo = all.of("admin").event("channels-reordered").await;
    assert_eq!(echo, json!({"channels": full}));
    let only = |picked: &[usize]| vec![reordered(picked.iter().map(|at| full[*at].clone()).collect())];
    all.heard_exactly("reorder", &[
        (&["owner"], only(&[0, 1, 2, 3, 4, 5])),
        (&["moderator"], only(&[0, 1, 2, 3, 4])),
        (&["holder"], only(&[0, 2, 3, 4])),
        (&["member", "guest"], only(&[0, 3, 4, 5])),
    ]).await;

    // Only a hidden room moved: nobody else is told that something did.
    let again = vec![entry(&r.open, 10, json!(folder)), entry(&r.staff, 99, json!(folder))];
    all.of("admin").emit("reorder-channels", json!({"channels": again})).await;
    all.of("admin").event("channels-reordered").await;
    all.heard_exactly("staff room moved", &[(&["owner", "moderator"], vec![reordered(again)])]).await;
}

#[tokio::test]
async fn a_room_gate_is_news_only_for_people_who_had_or_get_the_room() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut all = s.listen().await;
    let below = ["holder", "member", "guest"];

    // Staff room to admins only: the moderator loses it, nobody below hears.
    s.gate(&r.staff, json!("admin")).await;
    all.heard_exactly("staff to admin", &[
        (&["owner", "admin"], vec![policy(&r.staff)]),
        (&["moderator"], vec![revoked(&r.staff), policy(&r.staff)]),
    ]).await;
    // Saved again as it was: still nothing for people without it.
    s.gate(&r.staff, json!("admin")).await;
    all.heard_exactly("same gate", &[(&["owner", "admin"], vec![policy(&r.staff)])]).await;
    // Opened to everybody.
    s.gate(&r.staff, json!(null)).await;
    all.heard_exactly("opened", &[(&EVERYBODY, vec![policy(&r.staff)])]).await;
    // The open room closes.
    s.gate(&r.open, json!("moderator")).await;
    all.heard_exactly("closed", &[
        (&STAFF, vec![policy(&r.open)]),
        (&below, vec![revoked(&r.open), policy(&r.open)]),
    ]).await;
    // A human space closes: the AI accounts did not know it.
    s.gate(&r.human, json!("moderator")).await;
    all.heard_exactly("human space closed", &[
        (&STAFF, vec![policy(&r.human)]),
        (&["holder", "member", "guest"], vec![revoked(&r.human), policy(&r.human)]),
    ]).await;
}

#[tokio::test]
async fn a_gate_on_a_voice_room_names_breakouts_only_to_people_who_had_them() {
    let s = Server::start().await;
    let (voice, breakout) = voice_with_breakout(&s).await;
    let hidden = s.state.wdb.create_channel("quiet", ChannelKind::Voice, s.owner, false).await.unwrap();
    let below = s.state.wdb.create_channel("quiet 1", ChannelKind::Voice, s.owner, false).await.unwrap();
    s.put_in(&below, &hidden).await;
    for user in [s.moderator, s.member] {
        s.join(&hidden, user).await;
        s.join(&below, user).await;
    }
    s.gate(&hidden, json!("moderator")).await;
    let mut all = s.listen().await;

    s.gate(&voice, json!("moderator")).await;
    all.heard_exactly("voice room closed", &[
        (&STAFF, vec![policy(&voice)]),
        (&["member", "guest"], vec![revoked(&voice), revoked(&breakout), policy(&voice)]),
        (&["holder"], vec![revoked(&voice), policy(&voice)]),
    ]).await;
    s.gate(&hidden, json!("admin")).await;
    all.heard_exactly("staff voice room to admins", &[
        (&["owner", "admin"], vec![policy(&hidden)]),
        (&["moderator"], vec![revoked(&hidden), revoked(&below), policy(&hidden)]),
    ]).await;

    // Saving the roles checks every breakout again. Nobody lost anything.
    let revision = s.save_roles(json!({})).await["revision"].clone();
    all.heard_exactly("roles saved", &[
        (&EVERYBODY, vec![json!(["channel-access-policy-updated", {"communityRolesRevision": revision}])]),
    ]).await;
}

#[tokio::test]
async fn a_role_on_a_room_is_news_only_for_people_who_had_it() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut all = s.listen().await;
    let revision = s.save_roles(json!({ r.locked.as_str(): s.kiwi, r.open.as_str(): s.kiwi })).await["revision"].clone();
    let saved = json!(["channel-access-policy-updated", {"communityRolesRevision": revision}]);
    all.heard_exactly("open room needs a role", &[
        (&EVERYBODY, vec![saved]),
        (&["member", "guest"], vec![revoked(&r.open)]),
    ]).await;
}

#[tokio::test]
async fn a_voice_room_moved_under_another_is_revoked_only_from_people_who_had_it() {
    let s = Server::start().await;
    let (voice, _) = voice_with_breakout(&s).await;
    let loose = s.room("loose", ChannelKind::Voice).await;
    let staff = s.room("staff voice", ChannelKind::Voice).await;
    s.gate(&staff, json!("moderator")).await;
    let position = s.state.wdb.get_channel(&loose).await.unwrap().unwrap().position as i64;
    let mut all = s.listen().await;

    // By reorder: only people let into `talk` still reach it.
    let batch = vec![entry(&loose, position, json!(voice)), entry(&staff, 7, json!(null))];
    all.of("owner").emit("reorder-channels", json!({"channels": batch})).await;
    all.of("owner").event("channels-reordered").await;
    all.heard_exactly("moved under talk", &[
        (&["admin"], vec![reordered(batch.clone())]),
        (&["moderator"], vec![revoked(&loose), reordered(vec![batch[1].clone()])]),
        (&["member", "guest"], vec![reordered(vec![batch[0].clone()])]),
        (&["holder"], vec![revoked(&loose)]),
    ]).await;

    // By the room's settings: out again, then under the staff room.
    let settings = |parent: Value| json!({"channelId": loose, "settings": {"parentId": parent}});
    all.of("owner").emit("update-channel-settings", settings(json!(null))).await;
    all.of("owner").event("channel-settings-updated").await;
    let updated = json!(["channel-updated", {"channelId": loose, "id": loose}]);
    // Whoever could not see it so far is also told to load the list again.
    all.heard_exactly("moved out", &[
        (&EVERYBODY, vec![updated.clone()]), (&["moderator", "holder"], vec![policy(&loose)]),
    ]).await;
    all.of("owner").emit("update-channel-settings", settings(json!(staff))).await;
    all.of("owner").event("channel-settings-updated").await;
    all.heard_exactly("moved under the staff room", &[
        (&["owner", "admin"], vec![updated]),
        // No member of the staff room, so its breakouts are closed to them.
        (&["moderator", "holder", "member", "guest"], vec![revoked(&loose)]),
    ]).await;
}

#[tokio::test]
async fn a_role_change_names_only_rooms_the_person_could_see() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let admins = s.room("admins", ChannelKind::Text).await;
    s.gate(&admins, json!("admin")).await;
    let voice = s.room("role voice", ChannelKind::Voice).await;
    let breakout = s.room("role voice 1", ChannelKind::Voice).await;
    s.put_in(&breakout, &voice).await;
    s.save_roles(json!({ r.locked.as_str(): s.kiwi, voice.as_str(): s.kiwi })).await;
    let mut all = s.listen().await;
    let named = role_changed(s.member);
    let registered: [&str; 5] = ["owner", "admin", "moderator", "holder", "member"];

    // A pick on the Welcome board opens nothing and names nothing hidden.
    s.ok(s.member, "PUT", "/server-center/reception/roles", json!({"roleIds": [s.banana], "expectedRoleIds": []})).await;
    all.heard_exactly("welcome pick", &[(&EVERYBODY, vec![named.clone()])]).await;
    // Staff give the role, then take it: now the person had the rooms.
    let roles = format!("/server-center/members/{}/roles", s.member);
    s.ok(s.owner, "PUT", &roles, json!({"roleIds": [s.banana, s.kiwi]})).await;
    all.heard_exactly("role given", &[(&registered, vec![named.clone()])]).await;
    s.ok(s.owner, "PUT", &roles, json!({"roleIds": [s.banana]})).await;
    all.heard_exactly("role taken", &[
        (&registered, vec![named.clone()]),
        (&["member"], vec![revoked(&r.locked), revoked(&voice), revoked(&breakout)]),
    ]).await;

    // A server role, over the socket.
    let role = |name: &str| json!({"requestId": "r", "targetUserId": s.member, "roleName": name});
    all.of("owner").emit("assign-role", role("moderator")).await;
    all.of("owner").event("assign-role-success").await;
    all.heard_exactly("made moderator", &[(&registered, vec![named.clone()])]).await;
    all.of("owner").emit("remove-role", role("moderator")).await;
    all.of("owner").event("remove-role-success").await;
    all.heard_exactly("moderator taken", &[
        (&registered, vec![named]),
        (&["member"], vec![revoked(&r.staff), revoked(&r.locked), revoked(&voice), revoked(&breakout)]),
    ]).await;
    assert!(!s.list_of(s.member).await.contains(&admins));
}

#[tokio::test]
async fn channel_ban_names_only_breakouts_the_person_could_open() {
    let s = Server::start().await;
    let mut chain = Vec::new();
    for name in ["main", "main 1", "main 1a"] {
        chain.push(s.state.wdb.create_channel(name, ChannelKind::Voice, s.owner, false).await.unwrap());
    }
    let [main, first, second] = &chain[..] else { unreachable!() };
    s.put_in(first, main).await;
    s.put_in(second, first).await;
    // The member entered the main room only. The holder was copied into the
    // breakouts and then left the main room.
    s.join(main, s.member).await;
    for room in [first, second] {
        s.join(room, s.holder).await;
    }
    let mut all = s.listen().await;
    let io = s.state.socket_io().unwrap();
    let bans = s.state.get_blacklist().await.unwrap();
    for user in [s.member, s.holder] {
        bans.restrict_channel(main, user as i64, "ban", None).await.unwrap();
        wabi_server::socketio::evict_channel_user(&io, &s.state, main, user as i64).await;
    }
    all.heard_exactly("ban", &[(&["member"], vec![revoked(main), revoked(first)]), (&["holder"], vec![revoked(main)])]).await;
    for (user, room) in [(s.member, first), (s.holder, second)] {
        assert!(wabi_server::channel_access::require_access(&s.state, user as i64, room).await.is_err());
    }
}

#[tokio::test]
async fn reaction_role_change_in_a_locked_room_reaches_only_its_viewers() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut all = s.listen().await;
    let audiences: [(&String, &[&'static str]); 3] = [(&r.staff, &STAFF), (&r.human, &EVERYBODY), (&r.open, &EVERYBODY)];
    for (room, hearers) in audiences {
        let message = s.state.wdb.send_message(room, s.owner, "Pick one", false, &[]).await.unwrap();
        s.ok(s.owner, "PUT", &format!("/server-center/reaction-roles/{message}"),
            json!({"channelId": room, "rules": [{"emojiId": "1F34C", "roleId": s.banana}]})).await;
        let told = json!(["channel-access-policy-updated", {"reactionRolesMessageId": message}]);
        all.heard_exactly(room, &[(hearers, vec![told])]).await;
    }
}

#[tokio::test]
async fn a_new_human_space_is_news_for_everyone_who_saw_the_room() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut all = s.listen().await;
    let told = |room: &str, mode: &str| json!(["ai-space-updated", {"channelId": room, "effective": mode}]);
    s.human(&r.open).await;
    // The AI accounts lose it, so they are told as well.
    all.heard_exactly("closed to AI", &[(&EVERYBODY, vec![told(&r.open, "human")])]).await;
    s.human(&r.staff).await;
    all.heard_exactly("staff room", &[(&STAFF, vec![told(&r.staff, "human")])]).await;
    s.ok(s.owner, "PUT", &format!("/server-center/ai-spaces/{}", r.open), json!({"mode": "ai"})).await;
    all.heard_exactly("open to AI", &[(&EVERYBODY, vec![told(&r.open, "ai")])]).await;

    // And nothing said in it reaches an AI account any more.
    s.human(&r.open).await;
    all.news().await;
    all.of("member").emit("message", json!({"channelId": r.open, "text": "only us", "clientMessageId": "m"})).await;
    all.of("member").event("message-accepted").await;
    for bot in [s.bot, s.ai] {
        s.turned_away(bot).await;
        assert!(!s.list_of(bot).await.contains(&r.open), "a human space is in the list of an AI account");
    }
}

#[tokio::test]
async fn breakouts_open_and_close_only_for_people_in_the_voice_room() {
    let s = Server::start().await;
    let voice = s.state.wdb.create_channel("talk", ChannelKind::Voice, s.owner, false).await.unwrap();
    for user in [s.moderator, s.member, s.guest] {
        s.join(&voice, user).await;
    }
    let mut all = s.listen().await;
    all.of("moderator").emit("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 2})).await;
    let created = all.of("moderator").event("breakout-rooms-created").await;
    assert_eq!(created["rooms"].as_array().unwrap().len(), 2);
    let inside: [&str; 4] = ["owner", "admin", "member", "guest"];
    all.heard_exactly("breakouts opened", &[(&inside, vec![json!(["breakout-rooms-created", created])])]).await;

    // Whoever joins the voice room later learns of them then.
    s.join(&voice, s.holder).await;
    all.of("holder").emit("voice-channel-join", json!({"channelId": voice})).await;
    all.of("holder").event("voice-channel-admitted").await;
    all.heard_exactly("joined later", &[(&["holder"], vec![json!(["breakout-rooms-created", created])])]).await;

    all.of("moderator").emit("close-breakout-rooms", json!({"parentChannelId": voice})).await;
    let closed = all.of("moderator").event("breakout-rooms-closed").await;
    assert_eq!(closed["rooms"].as_array().unwrap().len(), 2);
    let had: [&str; 5] = ["owner", "admin", "holder", "member", "guest"];
    all.heard_exactly("breakouts closed", &[(&had, vec![json!(["breakout-rooms-closed", closed])])]).await;
}

/// When it cannot be told what one person saw, that person asks for the room
/// list again and no room is named. Nobody else notices.
#[tokio::test]
async fn a_check_that_fails_ends_in_a_bare_refresh() {
    use wabidb::projections::channel_members::{encode_key, insert_raw_for_tests};
    let s = Server::start().await;
    let (voice, breakout) = voice_with_breakout(&s).await;
    let mut all = s.listen().await;
    let key = encode_key(&voice, s.member);
    s.state.wdb.engine().change_tables(move |state| insert_raw_for_tests(state, &key, b"damaged")).await.unwrap();

    s.gate(&voice, json!("member")).await;
    all.heard_exactly("gate", &[
        (&["owner", "admin", "moderator", "holder"], vec![policy(&voice)]),
        (&["guest"], vec![revoked(&voice), revoked(&breakout), policy(&voice)]),
        (&["member"], vec![bare()]),
    ]).await;
    let batch = vec![entry(&voice, 40, json!(null)), entry(&breakout, 41, json!(voice))];
    all.of("owner").emit("reorder-channels", json!({"channels": batch})).await;
    all.of("owner").event("channels-reordered").await;
    all.heard_exactly("reorder", &[
        (&["admin"], vec![reordered(batch.clone())]),
        (&["moderator", "holder"], vec![reordered(vec![batch[0].clone()])]),
        (&["member"], vec![bare()]),
    ]).await;
    s.ok(s.owner, "DELETE", &format!("/channels/{voice}"), json!(null)).await;
    all.heard_exactly("delete", &[
        (&["owner", "admin"], vec![deleted(&voice, &[&voice, &breakout])]),
        (&["moderator", "holder"], vec![deleted(&voice, &[&voice])]),
        (&["member"], vec![bare()]),
    ]).await;
}

/// Who sees the room is noted before the change waits for its turn. Whoever got
/// the room in the meantime has it on the screen and must be told that it is gone.
#[tokio::test]
async fn a_right_gained_while_the_change_waits_still_counts() {
    let s = std::sync::Arc::new(Server::start().await);
    let r = four_rooms(&s).await;
    let mut all = s.listen().await;
    let busy = s.state.membership_gate.clone().read_owned().await;
    let change = tokio::spawn({
        let (s, staff) = (s.clone(), r.staff.clone());
        async move { s.gate(&staff, json!("admin")).await }
    });
    // A waiting writer keeps new readers out: the note is made by then.
    while s.state.membership_gate.try_read().is_ok() {
        tokio::task::yield_now().await;
    }
    let role = json!({"userId": s.member, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": s.owner});
    s.state.wdb.ingest_event("rbac", "assign_role", &role).await.unwrap();
    assert!(s.list_of(s.member).await.contains(&r.staff));
    drop(busy);
    change.await.unwrap();
    all.heard_exactly("gate", &[
        (&["owner", "admin"], vec![policy(&r.staff)]),
        (&["moderator", "member"], vec![revoked(&r.staff), policy(&r.staff)]),
    ]).await;
}

/// Rooms and roles change while people write, join and sign in and a bot
/// works. Nothing waits for something that waits for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn changes_messages_and_sign_ins_do_not_block_each_other() {
    let s = std::sync::Arc::new(Server::start().await);
    let r = std::sync::Arc::new(four_rooms(&s).await);
    let (voice, _) = voice_with_breakout(&s).await;
    let mut tasks = tokio::task::JoinSet::new();
    macro_rules! at_once { ($count:expr, |$s:ident, $r:ident, $voice:ident, $at:ident| $body:expr) => {{
        let ($s, $r, $voice) = (s.clone(), r.clone(), voice.clone());
        tasks.spawn(async move { for $at in 0..$count { $body; } });
    }}; }
    at_once!(12, |s, r, voice, at| s.gate(&voice, if at % 2 == 0 { json!("moderator") } else { json!(null) }).await);
    at_once!(12, |s, r, _v, at| s.gate(&r.staff, if at % 2 == 0 { json!("admin") } else { json!("moderator") }).await);
    at_once!(12, |s, r, _v, at| s.save_roles(if at % 2 == 0 { json!({}) } else { json!({ r.locked.as_str(): s.kiwi }) }).await);
    at_once!(12, |s, _r, _v, at| s.ok(s.owner, "PUT", &format!("/server-center/members/{}/roles", s.member),
        json!({"roleIds": if at % 2 == 0 { vec![&s.kiwi] } else { vec![] }})).await);
    at_once!(12, |s, r, _v, at| s.ok(s.owner, "PUT", &format!("/server-center/ai-spaces/{}", r.open),
        json!({"mode": if at % 2 == 0 { "human" } else { "ai" }})).await);
    at_once!(8, |s, _r, _v, at| {
        let room = s.room(&format!("short {at}"), ChannelKind::Text).await;
        s.ok(s.owner, "DELETE", &format!("/channels/{room}"), json!(null)).await
    });
    at_once!(8, |s, r, _v, _at| {
        let mut client = s.connect(s.guest).await;
        client.emit("message", json!({"channelId": r.human, "text": "hello", "clientMessageId": "m"})).await;
        client.settle().await
    });
    at_once!(20, |s, _r, _v, at| {
        let mut client = s.connect(s.owner).await;
        let name = if at % 2 == 0 { "assign-role" } else { "remove-role" };
        client.emit(name, json!({"requestId": "r", "targetUserId": s.holder, "roleName": "moderator"})).await;
        client.event(if at % 2 == 0 { "assign-role-success" } else { "remove-role-success" }).await
    });
    let bot = s.state.bot_registry.rotate(s.bot).await.unwrap().unwrap();
    at_once!(30, |s, _r, _v, _at| { assert_eq!(s.call_with(&format!("Bot {bot}"), "GET", "/channels", json!(null)).await.0, StatusCode::OK); });
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        while let Some(done) = tasks.join_next().await { done.unwrap(); }
    }).await.expect("something waits for ever");
}

/// Two devices of one person hear the same.
#[tokio::test]
async fn every_device_of_a_person_is_told() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut phone = s.connect(s.member).await;
    let mut laptop = s.connect(s.member).await;
    s.gate(&r.open, json!("moderator")).await;
    for device in [&mut phone, &mut laptop] {
        device.settle().await;
        let heard: Vec<Value> = std::mem::take(&mut device.events).into_iter().filter(is_news).collect();
        assert_eq!(heard, [revoked(&r.open), policy(&r.open)]);
    }
}

async fn heard_about(client: &mut Client, event: &str, key: &str, user: u64) {
    loop {
        if client.event(event).await[key] == json!(user) {
            return;
        }
    }
}

#[tokio::test]
async fn staff_actions_on_named_members_reach_registered_accounts_not_guests() {
    let s = Server::start().await;
    let second = s.state.wdb.create_user("guest-two", None, "").await.unwrap();
    let voice = s.room("talk", ChannelKind::Voice).await;
    s.join(&voice, second).await;
    let target = s.holder;
    let mut staff = s.connect(s.owner).await;
    let mut member = s.connect(s.member).await;
    let mut guest = s.connect(s.guest).await;
    let mut muted = s.connect(second).await;
    for client in [&mut staff, &mut member, &mut guest, &mut muted] {
        client.emit("voice-channel-join", json!({"channelId": voice})).await;
        client.event("voice-channel-admitted").await;
    }

    staff.emit("assign-role", json!({"requestId": "a", "targetUserId": target, "roleName": "moderator"})).await;
    heard_about(&mut member, "user-role-updated", "dbUserId", target).await;
    heard_about(&mut member, "channel-access-policy-updated", "roleChangedUserId", target).await;
    staff.emit("remove-role", json!({"targetUserId": target, "roleName": "moderator"})).await;
    heard_about(&mut member, "user-role-updated", "dbUserId", target).await;
    heard_about(&mut member, "channel-access-policy-updated", "roleChangedUserId", target).await;
    s.ok(s.owner, "PUT", &format!("/server-center/members/{target}/roles"), json!({"roleIds": []})).await;
    heard_about(&mut member, "channel-access-policy-updated", "roleChangedUserId", target).await;
    staff.emit("admin-ban-user", json!({"requestId": "b", "targetUserId": target, "reason": "spam"})).await;
    staff.event("admin-ban-success").await;
    heard_about(&mut member, "user-banned", "targetUserId", target).await;
    staff.emit("admin-unban-user", json!({"requestId": "c", "targetUserId": target})).await;
    staff.event("admin-unban-success").await;
    heard_about(&mut member, "user-unbanned", "targetUserId", target).await;

    for (command, event) in [("voice-mute", "voice-user-muted"), ("voice-unmute", "voice-user-unmuted"),
        ("voice-deafen", "voice-user-deafened"), ("voice-undeafen", "voice-user-undeafened")] {
        guest.settle().await;
        guest.events.retain(|event| event[0] != "voice-channel-state");
        staff.emit(command, json!({"channelId": voice, "targetUserId": second})).await;
        heard_about(&mut member, event, "dbUserId", second).await;
        // The guest it happened to is told, and the other guest in the room
        // still sees the list of people change.
        heard_about(&mut muted, event, "dbUserId", second).await;
        guest.event("voice-channel-state").await;
    }

    // Many round trips have passed since the last staff action, so whatever
    // was sent to this guest has arrived.
    guest.settle().await;
    for event in &guest.events {
        let name = event[0].as_str().unwrap();
        assert!(!["user-banned", "user-unbanned", "user-role-updated", "voice-user-muted", "voice-user-unmuted",
            "voice-user-deafened", "voice-user-undeafened"].contains(&name), "a guest heard {event}");
        assert_ne!(event[1]["roleChangedUserId"], json!(target), "a guest heard {event}");
    }
    // What somebody picks for themselves follows the shared-room rule.
    s.ok(s.member, "PUT", "/server-center/reception/roles", json!({"roleIds": [s.banana], "expectedRoleIds": []})).await;
    heard_about(&mut guest, "channel-access-policy-updated", "roleChangedUserId", s.member).await;
}

/// A guest given a mute by a case, and a refused delete, tell nobody anything.
#[tokio::test]
async fn a_refused_change_tells_nobody() {
    let s = Server::start().await;
    let r = four_rooms(&s).await;
    let mut all: Listeners = s.listen().await;
    for user in [s.moderator, s.member, s.guest, s.bot] {
        let (status, _) = s.call(user, "DELETE", &format!("/channels/{}", r.staff), json!(null)).await;
        assert_ne!(status, StatusCode::OK);
        let (status, _) = s.call(user, "PUT", &format!("/server-center/channel-gates/{}", r.staff), json!({"minRole": null})).await;
        assert_ne!(status, StatusCode::OK);
    }
    all.heard_exactly("refused", &[]).await;
}
