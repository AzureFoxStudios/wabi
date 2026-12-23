//! What broke where two parts met, found on 23 December 2026 by attacking the
//! whole branch at once (docs/plans/2026-12-23-whole-branch-review.md).
//! Made-up accounts on throwaway servers.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::sync::Arc;

use axum::{body::{to_bytes, Body}, http::{Method, Request}};
use member_ai_world::*;
use serde_json::{json, Value};
use wabi_server::ai_spaces::{self, SpaceMode};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// A request whose body arrives in two halves; `between` happens before the second.
async fn in_halves(w: &World, method: &str, path: &str, who: &str, body: &str, between: impl std::future::Future<Output = ()>) -> (u16, Value) {
    let (first, second) = body.split_at(body.len() / 2);
    let (first, second) = (first.to_owned(), second.to_owned());
    let (asked, go) = (Arc::new(tokio::sync::Notify::new()), Arc::new(tokio::sync::Notify::new()));
    let (asks, goes) = (asked.clone(), go.clone());
    let halves = futures::stream::unfold(0, move |step| {
        let (first, second, asks, goes) = (first.clone(), second.clone(), asks.clone(), goes.clone());
        async move {
            match step {
                0 => Some((Ok::<_, std::io::Error>(first), 1)),
                1 => { asks.notify_one(); goes.notified().await; Some((Ok(second), 2)) }
                _ => None,
            }
        }
    });
    let request = Request::builder().method(method).uri(path).header("authorization", who).header("content-type", "application/json")
        .body(Body::from_stream(halves)).unwrap();
    let app = w.app.clone();
    let answer = async {
        let response = tower::ServiceExt::oneshot(app, request).await.unwrap();
        let status = response.status().as_u16();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    };
    let stop = async { asked.notified().await; between.await; go.notify_one(); };
    tokio::time::timeout(std::time::Duration::from_secs(20), async { tokio::join!(answer, stop).0 }).await.expect("no answer")
}

async fn begun_upload(w: &World, who: &str, room: &str) -> Value {
    let (status, begun) = w.call(Method::POST, "/upload/resumable/init", who, json!({"fileName": "a.txt", "fileSize": 8, "mimeType": "text/plain", "channelId": room})).await;
    assert_eq!(status, 200, "{begun}");
    begun
}

async fn chunk(w: &World, begun: &Value, offset: usize, bytes: &'static str) -> u16 {
    let request = Request::builder().method("PUT").uri(format!("/upload/resumable/chunk?uploadId={}&offset={offset}", begun["uploadId"].as_str().unwrap()))
        .header("x-upload-token", begun["uploadToken"].as_str().unwrap()).body(Body::from(bytes)).unwrap();
    tower::ServiceExt::oneshot(w.app.clone(), request).await.unwrap().status().as_u16()
}

/// Settings, a shared note, an upload, a label on a stored file: each asked who it is
/// before the body came, and not again.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_begun_before_a_ban_or_a_new_key_does_not_end_after_it() {
    let w = world().await;
    let room = chat_room(&w, "slow", &[w.owner, w.milo]).await;
    let bot = w.bot("slowbot", &[&room]).await;
    let mut names = [format!("user-{}", w.milo), format!("user-{}", w.hana)];
    names.sort();
    let dm = format!("dm-{}", names.join("-"));
    w.state.wdb.create_dm_channel(&dm, "a DM", Some(&names), w.milo as i64).await.unwrap();
    let init = json!({"fileName": "a.txt", "fileSize": 4, "mimeType": "text/plain", "channelId": room});
    let writes = [
        ("PUT", "/user/settings".to_owned(), json!({"status_message": "after the stop"})),
        ("POST", format!("/conversation-notes/{dm}"), json!({"content": json!({"title": "t", "text": "after the stop"}).to_string()})),
        ("POST", "/upload/resumable/init".to_owned(), init),
        ("POST", format!("/blobs/upload?channelId={room}"), json!("some bytes")),
        ("POST", "/upload/links".to_owned(), json!({"names": ["a.png"]})),
        ("PUT", format!("/channels/{room}/retention"), json!({"retention": "24h"})),
        ("PATCH", format!("/channels/{room}"), json!({"name": "renamed"})),
    ];
    let milo = w.person(w.milo);
    for (method, path, body) in &writes {
        // Only an admin may change a room.
        let who = if path.starts_with("/channels/") { w.admin } else { w.milo };
        let bearer = w.person(who);
        let (status, answer) = in_halves(&w, method, path, &bearer, &body.to_string(), async {}).await;
        assert_eq!(status, 200, "without a stop, {method} {path}: {answer}");
        let (status, answer) = in_halves(&w, method, path, &bearer, &body.to_string(), ban(&w, who)).await;
        assert_eq!(status, 401, "banned half way, {method} {path}: {answer}");
        unban(&w, who).await;
    }
    // Signing out everywhere ends the links too: a new one made for the old sign-in would live for hours.
    let (status, answer) = in_halves(&w, "POST", "/upload/links", &milo, r#"{"names": ["a.png"]}"#, async {
        w.state.revoke_user(w.milo as i64).await.unwrap();
    }).await;
    assert_eq!(status, 401, "signed out half way: {answer}");
    let (method, path, body) = &writes[2];
    let mut key = bot.key.clone();
    assert_eq!(in_halves(&w, method, path, &key, &body.to_string(), async {}).await.0, 200);
    let (status, answer) = in_halves(&w, method, path, &key.clone(), &body.to_string(), async {
        key = format!("Bot {}", w.state.bot_registry.rotate(bot.id).await.unwrap().unwrap());
    }).await;
    assert_eq!(status, 401, "new key half way: {answer}");
    assert_eq!(in_halves(&w, method, path, &key, &body.to_string(), async {}).await.0, 200, "the new key works");
}

#[tokio::test]
async fn a_banned_person_sends_no_more_parts_of_an_upload() {
    let w = world().await;
    let room = chat_room(&w, "parts", &[w.owner, w.milo]).await;
    let begun = begun_upload(&w, &w.person(w.milo), &room).await;
    assert_eq!(chunk(&w, &begun, 0, "abcd").await, 200);
    // A sign-in that merely ends does not stop an upload in the middle (answer 46).
    w.state.revoke_user(w.milo as i64).await.unwrap();
    assert_eq!(chunk(&w, &begun, 4, "ef").await, 200);
    ban(&w, w.milo).await;
    assert_ne!(chunk(&w, &begun, 6, "gh").await, 200, "a banned person goes on filling the disk");
}

#[tokio::test]
async fn a_deleted_message_cannot_be_read_back_by_reporting_it() {
    let w = world().await;
    let room = chat_room(&w, "reports", &[w.owner, w.hana, w.milo]).await;
    let bot = w.bot("reader", &[&room]).await;
    let say = |text: &'static str| w.state.wdb.send_message(&room, w.hana, text, false, &[]);
    let report = |who: String, message: String| {
        let (w, room) = (&w, &room);
        async move { w.call(Method::POST, "/server-center/reports", &who, json!({"channelId": room, "messageId": message, "reason": "spam"})).await }
    };
    let there = say("still here").await.unwrap();
    assert_eq!(report(w.person(w.milo), there).await.0, 200);
    let gone = say("words she took back").await.unwrap();
    w.state.wdb.delete_message(&gone, w.hana).await.unwrap();
    for who in [w.person(w.milo), bot.key.clone(), w.person(w.owner)] {
        let (status, answer) = report(who, gone.clone()).await;
        assert_eq!(status, 404, "{answer}");
        assert!(!answer.to_string().contains("took back"), "{answer}");
    }
}

/// The owner is never locked out of their own server.
#[tokio::test]
async fn no_ban_keeps_the_owner_out_and_ownership_goes_to_nobody_banned() {
    let w = world().await;
    let me = |who: u64| { let w = &w; async move { w.call(Method::GET, "/user/me", &w.person(who), Value::Null).await.0 } };
    // From before they were the owner, or written into the file.
    ban(&w, w.owner).await;
    assert_eq!(me(w.owner).await, 200, "the owner is banned from their own server");
    ban(&w, w.hana).await;
    assert_eq!(me(w.hana).await, 401);
    let (status, answer) = w.proven(Method::POST, "/admin/transfer-ownership", json!({"userId": w.hana})).await;
    assert_eq!(status, 400, "{answer}");
    assert_eq!(*w.state.owner_user_id.read().await, Some(w.owner as i64));
    unban(&w, w.hana).await;
    // The former owner's line counts again once they are not the owner.
    let (status, answer) = w.proven(Method::POST, "/admin/transfer-ownership", json!({"userId": w.hana})).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!((me(w.hana).await, me(w.owner).await), (200, 401));
}

/// Codes outlive the operator's reset, on purpose. They are no way back for somebody
/// the new owner banned.
#[tokio::test]
async fn a_banned_former_owner_does_not_take_the_server_back_with_an_old_code() {
    let w = world().await;
    let codes = w.state.generate_recovery_codes(w.owner as i64, 2).await.unwrap();
    assert!(w.state.set_owner_durably(w.hana as i64, None).await.unwrap());
    let recover = |code: String| {
        let w = &w;
        async move { post(w, "", "/auth/recover", None, json!({"code": code, "userId": w.owner})).await }
    };
    ban(&w, w.owner).await;
    let banned = recover(codes[0].clone()).await;
    assert_eq!((banned.0, *w.state.owner_user_id.read().await), (401, Some(w.hana as i64)));
    assert_eq!(banned, recover("a-wrong-code".into()).await, "the answer tells nothing");
    unban(&w, w.owner).await;
    let (status, answer) = recover(codes[0].clone()).await;
    assert_eq!((status, *w.state.owner_user_id.read().await), (200, Some(w.owner as i64)), "{answer}");
}

/// "Lifting a server ban on an admin stays with the owner", whatever the switch says.
#[tokio::test]
async fn an_admin_does_not_undo_the_owners_ban_of_another_admin_by_way_of_a_demotion() {
    let w = world().await;
    role(&w, w.milo, "Admin").await;
    let (status, answer) = w.proven(Method::POST, "/admin/policies/staff_peer_actions", json!({"adminsOnAdmins": true})).await;
    assert_eq!(status, 200, "{answer}");
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    let demote = json!({"requestId": "r", "targetUserId": w.milo, "roleName": "member"});
    ban(&w, w.milo).await;
    admin.emit("assign-role", demote.clone()).await;
    let (event, answer) = admin.one_of(&["assign-role-success", "assign-role-error"]).await;
    assert_eq!(event, "assign-role-error", "{answer}");
    admin.emit("admin-unban-user", json!({"requestId": "u", "targetUserId": w.milo})).await;
    assert_eq!(admin.one_of(&["admin-unban-success", "admin-unban-error"]).await.0, "admin-unban-error");
    // Without the ban the switch works as before.
    unban(&w, w.milo).await;
    admin.emit("assign-role", demote).await;
    assert_eq!(admin.one_of(&["assign-role-success", "assign-role-error"]).await.0, "assign-role-success");
}

#[tokio::test]
async fn a_pairing_code_is_worth_what_its_maker_is_worth_now() {
    let w = world().await;
    let code = |who: u64| {
        let w = &w;
        async move {
            let (status, made) = w.call(Method::POST, "/nodes/pairing-tokens", &w.person(who), json!({"label": "x", "capabilities": ["blob_cache"], "ttlSeconds": 900})).await;
            assert_eq!(status, 200, "{made}");
            made["token"].clone()
        }
    };
    let join = |token: Value| {
        let w = &w;
        async move { w.call(Method::POST, "/nodes/join", "", json!({"token": token, "displayName": "box", "publicKey": "k", "reachability": "outbound_only"})).await }
    };
    let (good, late, owners) = (code(w.admin).await, code(w.admin).await, code(w.owner).await);
    assert_eq!(join(good).await.0, 200);
    ban(&w, w.admin).await;
    let (status, answer) = join(late).await;
    assert_eq!(status, 403, "{answer}");
    assert_eq!(join(owners).await.0, 200);
}

#[tokio::test]
async fn an_invitation_of_somebody_who_was_banned_lets_nobody_in() {
    let w = world().await;
    let invite = || async {
        let (status, made) = w.call(Method::POST, "/invites", &w.person(w.owner), json!({"expiresInHours": 24})).await;
        assert_eq!(status, 200, "{made}");
        made["token"].clone()
    };
    let (first, second) = (invite().await, invite().await);
    let policy = json!({"mode": "invite", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false});
    assert_eq!(w.proven(Method::POST, "/admin/policies/auth_policy", policy).await.0, 200);
    let register = |name: &'static str, token: Value| {
        let w = &w;
        async move {
            let body = json!({"username": name, "password": "Local-fixture-only-3200!", "inviteToken": token});
            let from = axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001)));
            call(w.app.clone().layer(axum::Extension(from)), Method::POST, "/auth/register", "", None, body).await
        }
    };
    assert_eq!(w.proven(Method::POST, "/admin/transfer-ownership", json!({"userId": w.hana})).await.0, 200);
    // Since the handover ends them, not even before the ban.
    let (status, answer) = register("fresh_one", first).await;
    assert_eq!(status, 403, "{answer}");
    ban(&w, w.owner).await;
    let (status, answer) = register("fresh_two", second).await;
    assert_eq!(status, 403, "{answer}");
}

#[tokio::test]
async fn a_keeper_who_became_the_owner_ends_the_former_owners_pause() {
    let w = world().await;
    let ai = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    assert_eq!(pause(&w, w.owner, &ai, true).await.0, 200);
    // Not the keeper's to lift.
    assert_eq!(pause(&w, w.hana, &ai, false).await.1["pausedByOwner"], true);
    assert_eq!(w.proven(Method::POST, "/admin/transfer-ownership", json!({"userId": w.hana})).await.0, 200);
    let (status, answer) = pause(&w, w.hana, &ai, false).await;
    assert_eq!((status, &answer["pausedByOwner"], &answer["pausedByKeeper"]), (200, &json!(false), &json!(false)), "{answer}");
    assert_eq!(reads(&w, &ai.key, &w.project).await, 200);
}

/// The account of a shared invite writes for whoever pressed Allow. A mark on it does
/// not make that person the one who pays for another bot.
#[tokio::test]
async fn a_marked_invite_does_not_open_a_members_paid_bot_to_others() {
    let w = world().await;
    let room = chat_room(&w, "den", &[w.owner, w.hana, w.milo]).await;
    ai_spaces::update(&w.state.config.data_dir, |marks| marks.with_room_mark(&room, &[], Some(SpaceMode::Ai), w.owner as i64, 1)).unwrap();
    let paid = w.bot("goldbot", &[&room]).await;
    let other = w.bot("silverbot", &[&room]).await;
    let (status, made) = w.proven(Method::POST, "/ai-connections/server", json!({"app": "codex", "origin": "https://chat.example.org"})).await;
    assert_eq!(status, 200, "{made}");
    let mut listed = w.state.ai_connections.reaching(&wabi_server::ai_connections::Reach::WholeServer).await;
    let id = listed.remove(0).0.bot_user_id;
    w.join(&room, id).await;
    let shared = Bot { id, key: format!("Bot {}", w.state.bot_registry.rotate(id).await.unwrap().unwrap()) };
    for bot in [&paid, &other, &shared] { assert_eq!(w.mark(bot, Some(w.hana)).await.0, 200); }
    for (caller, expected) in [(&other, 200), (&shared, 403)] {
        let name = w.state.wdb.get_user(caller.id).await.unwrap().unwrap().username;
        let start = w.state.wdb.send_message(&room, w.hana, &format!("@{name} ask"), false, &[]).await.unwrap();
        let say = |key: String, body: Value| { let w = &w; async move { w.call(Method::POST, "/bot/send-message", &key, body).await } };
        let (status, sent) = say(caller.key.clone(), json!({"channel_id": room, "content": "@goldbot do the work", "replyTo": start})).await;
        assert_eq!(status, 200, "{sent}");
        let (status, answer) = say(paid.key.clone(), json!({"channel_id": room, "content": "Done.", "replyTo": sent["messageId"]})).await;
        assert_eq!(status, expected, "called by {name}: {answer}");
    }
}

/// `reorder-channels` took the id of any room, also of one the moderator is not shown.
#[tokio::test]
async fn a_moderator_does_not_move_a_room_they_are_not_shown() {
    let w = world().await;
    let folder = w.room("folder", ChannelKind::Category, &[]).await;
    let hidden = w.room("staff only", ChannelKind::Text, &[]).await;
    let open = w.room("open", ChannelKind::Text, &[w.moderator]).await;
    let (status, answer) = w.call(Method::PUT, &format!("/server-center/channel-gates/{hidden}"), &w.person(w.owner), json!({"minRole": "admin"})).await;
    assert_eq!(status, 200, "{answer}");
    let app = with_sockets(&w);
    let mut moderator = socket(&w, &app, w.moderator).await;
    let mut owner = socket(&w, &app, w.owner).await;
    let answers = ["channels-reordered", "reorder-channels-error"];
    owner.emit("reorder-channels", json!({"channels": [{"id": hidden, "position": 3, "parentId": folder}]})).await;
    assert_eq!(owner.one_of(&answers).await.0, "channels-reordered");
    for batch in [json!([{"id": hidden, "position": 77}]), json!([{"id": open, "position": 1, "parentId": hidden}])] {
        moderator.emit("reorder-channels", json!({"channels": batch})).await;
        let (event, answer) = moderator.one_of(&answers).await;
        assert_eq!(event, "reorder-channels-error", "{answer}");
    }
    let stored = w.state.wdb.get_channel(&hidden).await.unwrap().unwrap();
    assert_eq!((stored.position, stored.parent_id.as_deref()), (3, Some(folder.as_str())));
    moderator.emit("reorder-channels", json!({"channels": [{"id": open, "position": 9, "parentId": folder}]})).await;
    let (event, answer) = moderator.one_of(&answers).await;
    assert_eq!(event, "channels-reordered", "{answer}");
}

/// A room inside a voice room one is not shown looks as if it stood alone, also when
/// the voice room is marked for AIs.
#[tokio::test]
async fn a_mark_does_not_give_away_a_hidden_voice_room() {
    let w = world().await;
    let voice = w.room("back room", ChannelKind::Voice, &[]).await;
    let room = w.room("inside", ChannelKind::Text, &[w.hana]).await;
    let owner = w.person(w.owner);
    let app = with_sockets(&w);
    let mut socket = socket(&w, &app, w.owner).await;
    socket.emit("reorder-channels", json!({"channels": [{"id": room, "position": 1, "parentId": voice}]})).await;
    assert_eq!(socket.one_of(&["channels-reordered", "reorder-channels-error"]).await.0, "channels-reordered");
    assert_eq!(w.call(Method::PUT, &format!("/server-center/ai-spaces/{voice}"), &owner, json!({"mode": "ai"})).await.0, 200);
    let told = |who: u64| {
        let (w, room) = (&w, &room);
        async move {
            let space = w.call(Method::GET, &format!("/server-center/ai-spaces/{room}"), &w.person(who), Value::Null).await.1;
            let list = w.call(Method::GET, &format!("/channels/{room}/ai-accounts"), &w.person(who), Value::Null).await.1;
            let states = w.call(Method::GET, "/channels/ai-states", &w.person(who), Value::Null).await.1;
            let row = states["rooms"].as_array().unwrap().iter().find(|row| row["channelId"] == *room).unwrap()["source"].clone();
            (space["followsRoom"].clone(), list["source"].clone(), row)
        }
    };
    let follows = (json!(true), json!("voice_room"), json!("voice_room"));
    assert_eq!(told(w.hana).await, follows, "the voice room is open");
    assert_eq!(w.call(Method::PUT, &format!("/server-center/channel-gates/{voice}"), &owner, json!({"minRole": "admin"})).await.0, 200);
    assert_eq!(told(w.hana).await, (json!(false), json!("room"), json!("room")));
    assert_eq!(told(w.owner).await, follows);
}

/// A word filter that also reads private chats can shut somebody out of their own DM.
/// "Channel restrictions are for community channels" was the answer to whoever tried to
/// end that, the owner included.
#[tokio::test]
async fn a_word_filters_ban_in_a_private_chat_can_be_taken_back() {
    let w = world().await;
    let mut names = [format!("user-{}", w.milo), format!("user-{}", w.hana)];
    names.sort();
    let dm = format!("dm-{}", names.join("-"));
    w.state.wdb.create_dm_channel(&dm, "a DM", Some(&names), w.milo as i64).await.unwrap();
    let (owner, hana) = (w.person(w.owner), w.person(w.hana));
    let privacy = json!({"defaultRetention": "forever", "privateContentAutomation": true, "analyticsMode": "off",
        "externalProcessing": "none", "reportEvidencePreservation": "explicit_report"});
    assert_eq!(w.call(Method::PUT, "/server-center/privacy", &owner, privacy).await.0, 200);
    let rule = json!({"id": "b", "enabled": true, "name": "b", "pattern": "banword", "match": "contains", "caseSensitive": false, "action": "ban"});
    assert_eq!(w.call(Method::PUT, "/server-center/safety", &owner, json!({"enabled": true, "rules": [rule]})).await.0, 200);
    let earlier = w.state.wdb.send_message(&dm, w.hana, "hello", false, &[]).await.unwrap();
    assert_eq!(w.call(Method::POST, "/messages", &hana, json!({"channel_id": dm, "content": "banword"})).await.0, 403);
    assert_eq!(reads(&w, &hana, &dm).await, 403, "shut out");
    let (status, filed) = w.call(Method::POST, "/server-center/reports", &w.person(w.milo), json!({"channelId": dm, "messageId": earlier, "reason": "other"})).await;
    assert_eq!(status, 200, "{filed}");
    let action = format!("/server-center/reports/{}/action", filed["report"]["id"].as_str().unwrap());
    // Giving one there stays refused.
    assert_eq!(w.call(Method::POST, &action, &owner, json!({"kind": "channel_ban", "reason": "x"})).await.0, 400);
    let (status, answer) = w.call(Method::POST, &action, &owner, json!({"kind": "lift_channel_ban", "reason": "a mistake"})).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(reads(&w, &hana, &dm).await, 200);
}

/// A lore role change that could not be saved must not hold until the next restart.
#[tokio::test]
async fn a_lore_role_change_that_was_not_saved_does_not_hold() {
    let dir = tempfile::tempdir().unwrap();
    let store = wabi_server::lore_roles::LoreRoleStore::load(dir.path().join("lore_roles.json"));
    let before = store.snapshot();
    // A folder in the file's place: nothing can be saved over it.
    let file = dir.path().join("lore_roles.json");
    std::fs::remove_file(&file).unwrap();
    std::fs::create_dir(&file).unwrap();
    let role = serde_json::from_value(json!({"id": "painters", "name": "Painters", "description": "", "capabilities": ["stage"]})).unwrap();
    assert!(store.set_default_policy("open").is_err());
    assert!(store.upsert(role).is_err());
    assert_eq!(store.snapshot(), before);
    // A damaged file is replaced only with a copy of it kept.
    std::fs::remove_dir(&file).unwrap();
    std::fs::write(&file, "{ cut off").unwrap();
    let store = wabi_server::lore_roles::LoreRoleStore::load(file.clone());
    store.set_default_policy("open").unwrap();
    let kept: Vec<_> = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().path())
        .filter(|path| path.to_string_lossy().contains(".damaged-")).collect();
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(std::fs::read_to_string(&kept[0]).unwrap(), "{ cut off");
}
