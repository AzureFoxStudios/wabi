//! What the review of 23 December 2026 left open
//! (docs/plans/2026-12-23-whole-branch-review.md, "Open" and "Suspected").
//! Made-up accounts on throwaway servers.
#![recursion_limit = "256"]
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

// ── Handing over a server ───────────────────────────────────────────────────

async fn invitation(w: &World, who: u64) -> Value {
    let (status, made) = w.call(Method::POST, "/invites", &w.person(who), json!({"expiresInHours": 24})).await;
    assert_eq!(status, 200, "{made}");
    made["token"].clone()
}

async fn register(w: &World, name: &str, invite: &Value) -> (u16, Value) {
    let body = json!({"username": name, "password": "Local-fixture-only-3200!", "inviteToken": invite});
    let from = axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001)));
    call(w.app.clone().layer(axum::Extension(from)), Method::POST, "/auth/register", "", None, body).await
}

async fn helper_code(w: &World, who: u64, power: &str) -> Value {
    let (status, made) = w.call(Method::POST, "/nodes/pairing-tokens", &w.person(who), json!({"label": "x", "capabilities": [power], "ttlSeconds": 900})).await;
    assert_eq!(status, 200, "{made}");
    made["token"].clone()
}

async fn join_with(w: &World, code: &Value) -> (u16, Value) {
    w.call(Method::POST, "/nodes/join", "", json!({"token": code, "displayName": "box", "publicKey": "k", "reachability": "outbound_only"})).await
}

async fn hand_over(w: &World, from: u64, to: u64) {
    let (status, answer) = post(w, &w.person(from), "/admin/transfer-ownership", Some(stepup(w, from, 0)), json!({"userId": to})).await;
    assert_eq!(status, 200, "{answer}");
}

async fn invite_only(w: &World) {
    let policy = json!({"mode": "invite", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false});
    assert_eq!(w.proven(Method::POST, "/admin/policies/auth_policy", policy).await.0, 200);
}

#[tokio::test]
async fn invitations_and_helper_codes_end_with_the_handover() {
    let w = world().await;
    invite_only(&w).await;
    let (used, kept) = (invitation(&w, w.owner).await, invitation(&w, w.owner).await);
    assert_eq!(register(&w, "came_before", &used).await.0, 200);
    let machine = helper_code(&w, w.owner, "blob_cache").await;
    let (status, inside) = join_with(&w, &machine).await;
    assert_eq!(status, 200);
    let mut codes = vec![];
    for power in ["media_relay", "blob_cache", "cpu_worker", "anchor"] {
        codes.push(helper_code(&w, w.owner, power).await);
    }
    let admins = helper_code(&w, w.admin, "blob_cache").await;
    // The former owner stays an admin.
    role(&w, w.owner, "Admin").await;
    hand_over(&w, w.owner, w.hana).await;

    assert_eq!(register(&w, "came_after", &kept).await.0, 403, "an invitation of the former owner still lets people in");
    for code in &codes {
        let (status, answer) = join_with(&w, code).await;
        assert_ne!(status, 200, "a code of the former owner still lets a machine in: {answer}");
    }
    assert_eq!(join_with(&w, &admins).await.0, 200, "another admin's code goes on");
    // Who and what is in stays in.
    let beat = axum::http::Request::builder().method("POST").uri(format!("/nodes/{}/heartbeat", inside["node"]["nodeId"].as_str().unwrap()))
        .header("x-wabi-node-secret", inside["nodeSecret"].as_str().unwrap()).header("content-type", "application/json").body(axum::body::Body::from("{}")).unwrap();
    assert_eq!(tower::ServiceExt::oneshot(w.app.clone(), beat).await.unwrap().status(), 200);
    assert!(w.state.wdb.get_user_by_username("came_before").await.unwrap().unwrap().is_active);
    // An admin may make such codes, so this one makes a new one.
    let bearer = later(&w, w.owner).await;
    let (status, made) = w.call(Method::POST, "/nodes/pairing-tokens", &bearer, json!({"label": "x", "capabilities": ["blob_cache"], "ttlSeconds": 900})).await;
    assert_eq!(status, 200, "{made}");
    assert_eq!(join_with(&w, &made["token"]).await.0, 200);
    let fresh = invitation(&w, w.hana).await;
    // Back again: what ended does not come back to life.
    hand_over(&w, w.hana, w.owner).await;
    assert_eq!(register(&w, "came_back", &kept).await.0, 403);
    assert_eq!(register(&w, "came_back", &fresh).await.0, 403);
    for code in &codes {
        assert_ne!(join_with(&w, code).await.0, 200);
    }
}

/// A sign-in made after the handover ended this person's earlier ones.
async fn later(w: &World, id: u64) -> String {
    tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
    w.person(id)
}

/// The other two ways to another owner: the operator's command and a recovery code.
#[tokio::test]
async fn they_end_with_an_operator_reset_and_a_recovery_too() {
    for recovery in [false, true] {
        let w = world().await;
        invite_only(&w).await;
        // Hana owned the server once and kept a recovery code through an operator's reset.
        assert!(w.state.set_owner_durably(w.hana as i64, None).await.unwrap());
        let codes = w.state.generate_recovery_codes(w.hana as i64, 1).await.unwrap();
        assert!(w.state.set_owner_durably(w.owner as i64, None).await.unwrap());
        let bot = w.bot("greeter", &[]).await;
        let kept = invitation(&w, w.owner).await;
        let code = helper_code(&w, w.owner, "blob_cache").await;
        role(&w, w.owner, "Admin").await;
        if recovery {
            assert!(w.state.recover_owner_with_code(&codes[0], w.hana as i64).await.unwrap());
        } else {
            assert!(w.state.set_owner_durably(w.hana as i64, None).await.unwrap());
        }
        assert_eq!(register(&w, "came_after", &kept).await.0, 403, "recovery: {recovery}");
        assert_ne!(join_with(&w, &code).await.0, 200, "recovery: {recovery}");
        let hana = later(&w, w.hana).await;
        assert_eq!(keys_to_renew(&w, &hana).await, [bot.id], "recovery: {recovery}");
    }
}

async fn keys_to_renew(w: &World, who: &str) -> Vec<u64> {
    let (status, answer) = w.call(Method::GET, "/bot/keys-after-handover", who, Value::Null).await;
    assert_eq!(status, 200, "{answer}");
    answer["bots"].as_array().unwrap().iter().map(|bot| bot["botUserId"].as_u64().unwrap()).collect()
}

#[tokio::test]
async fn an_open_app_learns_at_once_who_the_owner_is() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut hana = socket(&w, &app, w.hana).await;
    let mut milo = socket(&w, &app, w.milo).await;
    hand_over(&w, w.owner, w.hana).await;
    for client in [&mut hana, &mut milo] {
        let told = [client.one_of(&["user-role-updated"]).await.1, client.one_of(&["user-role-updated"]).await.1];
        assert_eq!(told.map(|event| (event["dbUserId"].as_u64().unwrap(), event["highestRole"].as_str().unwrap().to_owned())),
            [(w.owner, "member".to_owned()), (w.hana, "owner".to_owned())]);
    }
}

#[tokio::test]
async fn the_new_owner_is_told_which_bot_keys_the_former_owner_may_still_have() {
    let w = world().await;
    let (first, second, off) = (w.bot("greeter", &[]).await, w.bot("weather", &[]).await, w.bot("sleeper", &[]).await);
    w.state.bot_registry.disable(off.id).await.unwrap();
    ai_of(&w, w.milo, "milos_helper", &[]).await;
    ai_of(&w, w.owner, "owners_helper", &[]).await;
    assert!(keys_to_renew(&w, &w.person(w.owner)).await.is_empty(), "nothing was handed over");
    hand_over(&w, w.owner, w.hana).await;
    let hana = w.person(w.hana);
    // The bots go on, with the key the former owner may have.
    assert_eq!(w.call(Method::GET, "/bot/rooms", &first.key, Value::Null).await.0, 200);
    let mut waiting = keys_to_renew(&w, &hana).await;
    waiting.sort();
    assert_eq!(waiting, [first.id, second.id], "a bot that is off and the AIs of members are not in it");
    for other in [w.admin, w.owner, w.milo] {
        let bearer = if other == w.owner { later(&w, other).await } else { w.person(other) };
        assert_eq!(w.call(Method::GET, "/bot/keys-after-handover", &bearer, Value::Null).await.0, 403);
        assert_eq!(w.call(Method::POST, "/bot/keys-after-handover/known", &bearer, json!({})).await.0, 403);
    }
    let (status, made) = post(&w, &hana, "/bot/rotate", Some(stepup(&w, w.hana, 0)), json!({"botUserId": first.id})).await;
    assert_eq!(status, 200);
    assert!(made["botToken"].is_string());
    assert_eq!(w.call(Method::GET, "/bot/rooms", &first.key, Value::Null).await.0, 401, "the old key");
    assert_eq!(keys_to_renew(&w, &hana).await, [second.id]);
    let hana_id = w.hana;
    let mut w = w.restart().await;
    *w.state.owner_user_id.write().await = Some(hana_id as i64);
    w.owner = hana_id;
    assert_eq!(keys_to_renew(&w, &hana).await, [second.id], "a restart forgets nothing");
    assert_eq!(w.call(Method::POST, "/bot/keys-after-handover/known", &hana, json!({})).await.0, 200);
    assert!(keys_to_renew(&w, &hana).await.is_empty());
    assert_eq!(w.call(Method::GET, "/bot/rooms", &second.key, Value::Null).await.0, 200, "\"I know\" switches nothing off");
    // The next handover asks again.
    hand_over(&w, w.owner, w.milo).await;
    assert_eq!(keys_to_renew(&w, &w.person(w.milo)).await.len(), 2);
}

/// Which keys are old does not hang on the clock: one made while it was days ahead is
/// told, and one made after the handover while it is behind is not.
#[tokio::test]
async fn a_wrong_clock_hides_no_old_bot_key_and_no_note_holds_a_key() {
    let mut w = world().await;
    let (ahead, right) = (w.bot("greeter", &[]).await, w.bot("weather", &[]).await);
    let file = |w: &World, name: &str| w.dir.path().join(name);
    let read = |w: &World, name: &str| -> Value { serde_json::from_slice(&std::fs::read(file(w, name)).unwrap()).unwrap() };
    let mut bots = read(&w, "bots.json");
    let three_days = 3 * 86_400_000_000_i64;
    let made = bots["bots"][ahead.id.to_string()]["createdAtMicros"].as_i64().unwrap();
    bots["bots"][ahead.id.to_string()]["createdAtMicros"] = json!(made + three_days);
    std::fs::write(file(&w, "bots.json"), bots.to_string()).unwrap();
    let hana_id = w.hana;
    w = w.restart().await;
    hand_over(&w, w.owner, hana_id).await;
    let hana = w.person(hana_id);
    let sorted = |mut ids: Vec<u64>| { ids.sort(); ids };
    assert_eq!(sorted(keys_to_renew(&w, &hana).await), [ahead.id, right.id], "the key made while the clock was ahead");
    assert_eq!(w.call(Method::GET, "/bot/rooms", &ahead.key, Value::Null).await.0, 200, "and it works");

    // Only the file of keys knows anything about a key.
    let note = std::fs::read_to_string(file(&w, "owner_handover.json")).unwrap();
    for bot in [&ahead, &right] {
        let hash = bots["bots"][bot.id.to_string()]["tokenHash"].as_str().unwrap();
        assert!(!note.contains(hash) && !note.contains(bot.key.trim_start_matches("Bot ")));
    }

    // Renewed: gone from the list, also when the clock is far behind by then, and
    // a bot made since is not in it.
    w.state.bot_registry.rotate(ahead.id).await.unwrap().unwrap();
    w.state.bot_registry.disable(right.id).await.unwrap();
    w.state.bot_registry.rotate(right.id).await.unwrap().unwrap();
    w.owner = hana_id;
    let since = w.bot("newcomer", &[]).await;
    let mut bots = read(&w, "bots.json");
    for id in [ahead.id, right.id] { bots["bots"][id.to_string()]["rotatedAtMicros"] = json!(5); }
    bots["bots"][since.id.to_string()]["createdAtMicros"] = json!(5);
    std::fs::write(file(&w, "bots.json"), bots.to_string()).unwrap();
    w = w.restart().await;
    *w.state.owner_user_id.write().await = Some(hana_id as i64);
    assert!(keys_to_renew(&w, &hana).await.is_empty(), "every key is new");

    // A note from before this list was kept still compares times.
    let mut old = read(&w, "owner_handover.json");
    old.as_object_mut().unwrap().remove("keys").expect("the note lists the keys");
    std::fs::write(file(&w, "owner_handover.json"), old.to_string()).unwrap();
    w = w.restart().await;
    *w.state.owner_user_id.write().await = Some(hana_id as i64);
    assert_eq!(keys_to_renew(&w, &hana).await.len(), 3);
}

// ── A room that is hidden from the start ────────────────────────────────────

async fn new_room(w: &World, who: u64, name: &str, more: Value) -> (u16, Value) {
    let mut body = json!({"name": name});
    body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    w.call(Method::POST, "/channels", &w.person(who), body).await
}

async fn listed(w: &World, who: &str) -> String {
    let (status, answer) = w.call(Method::GET, "/channels", who, Value::Null).await;
    assert_eq!(status, 200, "{answer}");
    answer.to_string()
}

/// Somebody who may not see a new room never hears of it: not by the live message,
/// and not when they ask for the list again and again while it is made.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_made_for_staff_is_never_shown_to_anybody_else() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut milo = socket(&w, &app, w.milo).await;
    let mut moderator = socket(&w, &app, w.moderator).await;
    let bot = w.bot("reader", &[]).await;
    let done = std::sync::atomic::AtomicBool::new(false);
    let watching = async {
        let (person, mut asked) = (w.person(w.milo), 0);
        while !done.load(std::sync::atomic::Ordering::Relaxed) {
            let list = listed(&w, &person).await;
            assert!(!list.contains("secret-plans"), "after {asked} questions: {list}");
            assert!(!listed(&w, &bot.key).await.contains("secret-plans"));
            asked += 1;
        }
        assert!(asked > 20, "{asked}");
    };
    let making = async {
        for turn in 0..40 {
            let role = if turn % 2 == 0 { "moderator" } else { "admin" };
            let (status, made) = new_room(&w, w.admin, &format!("secret-plans-{turn}"), json!({"min_role": role})).await;
            assert_eq!(status, 200, "{made}");
            assert_eq!(made["min_role"], role);
        }
        done.store(true, std::sync::atomic::Ordering::Relaxed);
    };
    tokio::join!(watching, making);
    assert!(listed(&w, &w.person(w.moderator)).await.contains("secret-plans-38"));
    assert!(!listed(&w, &w.person(w.moderator)).await.contains("secret-plans-39"), "a room for admins");
    // The moderator is told of one, and the member first hears of the open room after them.
    let (status, open) = new_room(&w, w.admin, "open-talk", json!({})).await;
    assert_eq!(status, 200, "{open}");
    assert_eq!(milo.one_of(&["channel-created"]).await.1["channelId"], open["id"], "the member heard of a staff room");
    assert_ne!(moderator.one_of(&["channel-created"]).await.1["channelId"], open["id"]);
}

#[tokio::test]
async fn the_role_of_a_new_room_is_checked_like_a_later_change() {
    let w = world().await;
    for (more, status) in [
        (json!({"min_role": "owner"}), 400), (json!({"min_role": 7}), 422),
        (json!({"min_role": "admin", "channel_type": "reception"}), 400),
        (json!({"ai_space": "human", "channel_type": "category"}), 400), (json!({"ai_space": "nobody"}), 422),
        (json!({"min_role": ""}), 200), (json!({"min_role": null, "ai_space": null}), 200), (json!({"min_role": "member"}), 200),
    ] {
        let (got, answer) = new_room(&w, w.admin, "a room", more.clone()).await;
        assert_eq!(got, status, "{more}: {answer}");
    }
    for who in [w.moderator, w.hana] {
        assert_eq!(new_room(&w, who, "a room", json!({"min_role": "moderator"})).await.0, 401);
    }
    // A folder can be closed too: then its name is not told either.
    assert_eq!(new_room(&w, w.admin, "staff-folder", json!({"min_role": "moderator", "channel_type": "category"})).await.0, 200);
    assert!(listed(&w, &w.person(w.moderator)).await.contains("staff-folder"));
    assert!(!listed(&w, &w.person(w.hana)).await.contains("staff-folder"));
    // The later change finds and lifts it.
    let (_, made) = new_room(&w, w.admin, "later-open", json!({"min_role": "moderator"})).await;
    let path = format!("/server-center/channel-gates/{}", made["id"].as_str().unwrap());
    let (_, gates) = w.call(Method::GET, "/server-center/channel-gates", &w.person(w.admin), Value::Null).await;
    assert_eq!(gates["minRoles"][made["id"].as_str().unwrap()], "moderator");
    assert_eq!(w.call(Method::PUT, &path, &w.person(w.admin), json!({"minRole": null})).await.0, 200);
    assert!(listed(&w, &w.person(w.milo)).await.contains("later-open"));
}

#[tokio::test]
async fn a_new_room_can_be_a_human_space_from_the_start() {
    let w = world().await;
    let bot = w.bot("reader", &[]).await;
    let (status, made) = new_room(&w, w.owner, "people-only", json!({"ai_space": "human"})).await;
    assert_eq!(status, 200, "{made}");
    assert!(!listed(&w, &bot.key).await.contains("people-only"));
    assert!(listed(&w, &w.person(w.milo)).await.contains("people-only"));
    let (_, marks) = w.call(Method::GET, "/server-center/ai-spaces-changes", &w.person(w.owner), Value::Null).await;
    assert!(marks.to_string().contains(made["id"].as_str().unwrap()), "{marks}");
    // As for the later change: admins only while the owner lets them.
    assert_eq!(new_room(&w, w.admin, "admins-too", json!({"ai_space": "human"})).await.0, 200);
    assert_eq!(w.call(Method::POST, "/admin/policies/ai_space_marking", &w.person(w.owner), json!({"adminsMayMark": false})).await.0, 200);
    assert_eq!(new_room(&w, w.admin, "admins-not", json!({"ai_space": "human"})).await.0, 403);
    assert!(!listed(&w, &w.person(w.owner)).await.contains("admins-not"));
}

/// Nothing is left when a choice cannot be saved: an open room nobody asked for would be worse.
#[tokio::test]
async fn a_room_whose_choices_cannot_be_saved_is_not_made() {
    let w = world().await;
    std::fs::write(w.dir.path().join("ai_spaces.json"), "damaged").unwrap();
    let before = w.state.wdb.list_channels(None).await.unwrap().len();
    let (status, answer) = new_room(&w, w.owner, "half-made", json!({"min_role": "moderator", "ai_space": "human"})).await;
    assert_eq!(status, 503, "{answer}");
    assert_eq!(w.state.wdb.list_channels(None).await.unwrap().iter().filter(|room| room.is_active).count(), before);
    assert!(!listed(&w, &w.person(w.owner)).await.contains("half-made"));
    let (_, gates) = w.call(Method::GET, "/server-center/channel-gates", &w.person(w.admin), Value::Null).await;
    assert_eq!(gates["minRoles"], json!({}));
}

// ── A hidden room answers like one that is not there ────────────────────────

const NAMES_OF_A_ROOM: &[&str] = &["channelId", "channel_id", "roomId", "room_id", "channel", "room", "projectId", "parentChannelId", "parent_id", "boardId", "board_id", "scope"];

fn a_guess(field: &str) -> Value {
    let lower = field.to_ascii_lowercase();
    match () {
        _ if lower.contains("operation") || lower.ends_with("runid") || lower.contains("requestid") || lower.contains("workerid") => json!("9b2d4a52-3f0e-4c50-8a3c-6b8c7c1c2f11"),
        _ if lower.contains("mode") => json!("work"),
        _ if lower.contains("retention") => json!("24h"),
        _ if lower.contains("userid") || lower.contains("user_id") || lower.contains("size") || lower.contains("max") || lower.contains("position") => json!(3),
        _ if lower.contains("type") => json!("text"),
        _ if lower.ends_with("ids") || lower.ends_with('s') => json!([]),
        _ if lower.starts_with("is") || lower.contains("consent") || lower.contains("enabled") => json!(true),
        _ => json!("x"),
    }
}

/// An answer without the number of the room, and without times and ids that are new each time.
fn plain(text: &str, room: &str, number: i64) -> String {
    let text = text.replace(room, "ROOM");
    let (mut out, mut run) = (String::new(), String::new());
    for next in text.chars().chain(['\0']) {
        if next.is_ascii_hexdigit() || (next == '-' && !run.is_empty()) || (run.len() >= 10 && run.contains('-') && "T:.Z".contains(next)) { run.push(next); continue; }
        let digits = run.chars().filter(char::is_ascii_digit).count();
        // Not the 64 in "i64".
        if run == number.to_string() && !out.ends_with(char::is_alphabetic) { out += "NUMBER" } else if run.len() >= 10 && digits >= 5 { out += "NEW" } else { out += &run }
        run.clear();
        if next != '\0' { out.push(next); }
    }
    out
}

/// Send a request that names `room` everywhere a room can be named, and learn from the
/// refusals which fields the route wants.
async fn asks_about(w: &World, method: &str, path: &str, who: &str, room: &str) -> (u16, String) {
    let hex = room.trim_start_matches("ch_");
    let number = i64::from_str_radix(hex, 16).unwrap();
    let lore = path.starts_with("/addons/lore/");
    let mut filled = String::new();
    let mut rest = path;
    while let Some((before, after)) = rest.split_once('{') {
        let (name, after) = after.split_once('}').unwrap();
        filled += before;
        let about_a_room = ["id", "channel", "room", "board", "scope", "project"].iter().any(|word| name.to_ascii_lowercase().contains(word));
        filled += &if !about_a_room { "x".to_owned() } else if lore { number.to_string() } else { room.to_owned() };
        rest = after;
    }
    filled += rest;
    let named = if lore { json!(number) } else { json!(room) };
    let query: Vec<String> = NAMES_OF_A_ROOM.iter().map(|name| format!("{name}={}", if lore { number.to_string() } else { room.to_owned() })).collect();
    let mut body = serde_json::Map::new();
    for name in NAMES_OF_A_ROOM { body.insert((*name).into(), named.clone()); }
    let mut said = (0, String::new());
    // First with all the names in the address, then without: some routes take no unknown ones.
    for turn in 0..60 {
        let address = if turn == 0 && method == "GET" { format!("{filled}?{}", query.join("&")) } else if method == "GET" && turn <= query.len() { format!("{filled}?{}", query[turn - 1]) } else { format!("{filled}?{}", query[0]) };
        let mut request = axum::http::Request::builder().method(method).uri(&address).header("authorization", who);
        let content = if method == "GET" { axum::body::Body::empty() } else {
            request = request.header("content-type", "application/json");
            axum::body::Body::from(Value::Object(body.clone()).to_string())
        };
        let from = axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001)));
        let app = w.app.clone().layer(axum::Extension(from));
        let answer = tokio::time::timeout(std::time::Duration::from_secs(10), tower::ServiceExt::oneshot(app, request.body(content).unwrap())).await
            .unwrap_or_else(|_| panic!("{method} {address}: no answer")).unwrap();
        let status = answer.status().as_u16();
        let bytes = axum::body::to_bytes(answer.into_body(), 4 * 1024 * 1024).await.unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        said = (status, text.clone());
        if method == "GET" {
            if status == 400 && turn < query.len() { continue; }
            break;
        }
        if status != 422 && status != 400 { break; }
        let field = |after: &str| text.split_once(after).and_then(|(_, rest)| rest.split_once('`')).map(|(field, _)| field.to_owned());
        if let Some(missing) = field("missing field `") { body.insert(missing.clone(), a_guess(&missing)); }
        else if let Some(unknown) = field("unknown field `") { body.remove(&unknown); }
        else if text.contains("duplicate field `") { let twice = field("duplicate field `").unwrap(); body.remove(&twice); let camel = twice.split('_').enumerate().map(|(i, part)| if i == 0 { part.to_owned() } else { part[..1].to_uppercase() + &part[1..] }).collect::<String>(); body.remove(&camel); body.insert(twice, named.clone()); }
        else if text.contains("unknown variant `") {
            // "kind: unknown variant `x`, expected one of `a`, `b`"
            let Some(name) = text.split(": unknown variant").next().and_then(|before| before.rsplit([' ', '.']).next()).map(str::to_owned) else { break };
            let Some(known) = text.split_once("expected ").and_then(|(_, rest)| rest.split('`').nth(1)).map(str::to_owned) else { break };
            if !body.contains_key(&name) || body[&name] == json!(known) { break; }
            body.insert(name, json!(known));
        } else if text.contains("invalid type") {
            // "channelId: invalid type: string "x", expected i64 at line …"
            let Some(name) = text.split(": invalid type").next().and_then(|before| before.rsplit([' ', '"', '.']).next()).map(str::to_owned) else { break };
            let value = if text.contains("expected i64") || text.contains("expected u64") || text.contains("expected u32") || text.contains("expected i32") || text.contains("expected f64") { if body.get(&name) == Some(&json!(room)) { json!(number) } else { json!(3) } }
                else if text.contains("expected a sequence") { json!([]) } else if text.contains("expected a boolean") { json!(true) } else if text.contains("expected a map") || text.contains("expected struct") { json!({}) } else { json!("x") };
            if body.get(&name) == Some(&value) || !body.contains_key(&name) { break; }
            body.insert(name, value);
        } else { break; }
    }
    said
}

async fn role_to_open(w: &World, room: &str, role: &str) {
    let (status, answer) = w.call(Method::PUT, &format!("/server-center/channel-gates/{room}"), &w.person(w.owner), json!({"minRole": role})).await;
    assert_eq!(status, 200, "{answer}");
}

/// Every route of the server, asked by a member, a guest and a bot about hidden rooms of every
/// kind and about rooms that are not there: nothing in the answers tells them apart.
#[tokio::test(flavor = "multi_thread")]
async fn no_route_tells_a_hidden_room_from_one_that_is_not_there() {
    use wabidb::domain::ChannelKind::*;
    let w = world().await;
    let open = chat_room(&w, "open", &[w.owner, w.milo]).await;
    let guest = w.as_guest(w.guest("visitor", &open).await);
    let bot = w.bot("reader", &[&open]).await;
    let mut rooms = vec![];
    for kind in [Text, Voice, Announcement, Whiteboard, Wiki, Forum, Incident, Gallery, Lore, Planning] {
        let room = w.room(&format!("{kind:?}"), kind, &[w.owner]).await;
        role_to_open(&w, &room, "moderator").await;
        rooms.push((format!("{kind:?}"), room));
        let room = w.room(&format!("{kind:?}2"), kind, &[w.owner]).await;
        role_to_open(&w, &room, "admin").await;
        rooms.push((format!("{kind:?} for admins"), room));
    }
    let routes: Value = serde_json::from_str(include_str!("../../../../docs/audits/authz-routes.json")).unwrap();
    let routes: std::sync::Arc<Vec<(String, String)>> = std::sync::Arc::new(routes["routes"].as_array().unwrap().iter()
        .map(|route| (route["method"].as_str().unwrap().to_owned(), route["path"].as_str().unwrap().to_owned()))
        // Signing in and out: about nobody's room, and it would end the sign-in this uses.
        .filter(|(_, path)| !path.starts_with("/auth/")).collect());
    let people = [("member", w.person(w.milo)), ("guest", guest), ("bot", bot.key.clone()), ("moderator", w.person(w.moderator))];
    let (w, rooms) = (std::sync::Arc::new(w), std::sync::Arc::new(rooms));
    let mut asking = vec![];
    for (name, who) in people {
        let (w, rooms, routes) = (w.clone(), rooms.clone(), routes.clone());
        asking.push(tokio::spawn(async move {
            let mut told = std::collections::BTreeMap::<String, Vec<String>>::new();
            for (method, path) in routes.iter() {
                // The first one may change something that the next ones meet.
                asks_about(&w, method, path, &who, "ch_fe").await;
                let missing = asks_about(&w, method, path, &who, "ch_fe").await;
                for (kind, room) in rooms.iter().filter(|(kind, _)| (name == "moderator") == kind.ends_with("for admins")) {
                    let hidden = asks_about(&w, method, path, &who, room).await;
                    let number = |room: &str| i64::from_str_radix(&room[3..], 16).unwrap();
                    // Word for word the same, or the same but for the number and the time.
                    if hidden != missing && (hidden.0, plain(&hidden.1, room, number(room))) != (missing.0, plain(&missing.1, "ch_fe", number("ch_fe"))) {
                        let short = |answer: &(u16, String)| format!("{} {}", answer.0, answer.1.chars().take(150).collect::<String>());
                        told.entry(format!("{method} {path} ({name}): {} / {}", short(&hidden), short(&missing))).or_default().push(kind.clone());
                    }
                }
            }
            told
        }));
    }
    assert!(routes.len() > 400 && rooms.iter().all(|(_, room)| room.len() == "ch_fe".len()));
    for told in asking {
        let told = told.await.unwrap();
        assert!(told.is_empty(), "{} tell:\n{}", told.len(), told.iter().map(|(what, kinds)| format!("{what} {kinds:?}")).collect::<Vec<_>>().join("\n"));
    }
}

/// Everything this event is answered with, about `room`, within `time`. What is still on its way
/// from the question before gets the same time first, so that it does not count here.
async fn event_about(client: &mut socket_client::Client, name: &str, room: &str, time: std::time::Duration) -> std::collections::BTreeSet<String> {
    client.settle().await;
    tokio::time::sleep(time).await;
    client.settle().await;
    client.events.clear();
    let mut body = json!({
        "messageId": "msg_1", "message_id": "msg_1", "targetUserId": "user-3", "toChannelId": room, "fromChannelId": room, "sessionId": format!("ch:{room}"), "session_id": format!("ch:{room}"),
        "text": "words", "content": "words", "name": "x", "emoji": "👍", "emojiId": "👍", "limit": 20, "roomCount": 2, "autoAssign": false, "requestId": "9b2d4a52-3f0e-4c50-8a3c-6b8c7c1c2f11",
        "clientMessageId": "c1", "muted": true, "deafened": true, "mode": "open", "enabled": true, "channelIds": [room], "duration": 60, "reason": "x", "gameId": "g", "threadId": "t", "position": 1,
        "channels": [{"id": room, "position": 1, "parentId": null}], "updates": {"name": "x"}, "settings": {"name": "x"}, "call_type": "voice-call", "transport": "wabidb", "offer": {"sdp": "x"}, "timestamp": 1,
        "autoDeleteAfter": "24h", "strokes": [], "stroke": {}, "element": {}, "elements": [], "cursor": {"x": 1, "y": 1}, "roomName": "x", "kind": "voice", "type": "text", "before": 99_999_999, "after": 0, "around": "msg_1",
    });
    for field in NAMES_OF_A_ROOM { body[*field] = json!(room); }
    body["boardId"] = json!(format!("whiteboard:{room}"));
    client.emit(name, body).await;
    client.settle().await;
    tokio::time::sleep(time).await;
    client.settle().await;
    let number = i64::from_str_radix(room.trim_start_matches("ch_"), 16).unwrap();
    // How other people are doing is about no room.
    client.events.iter().filter(|event| !["user-updated", "profile-updated", "user-joined", "user-left"].iter().any(|name| event[0] == *name)).map(|event| plain(&event.to_string(), room, number)).collect()
}

/// The same for every event of the live connection.
#[tokio::test(flavor = "multi_thread")]
async fn no_live_event_tells_a_hidden_room_from_one_that_is_not_there() {
    use wabidb::domain::ChannelKind::*;
    const PARTS: usize = 8;
    let times = [3, 50, 300, 1000].map(std::time::Duration::from_millis);
    let w = std::sync::Arc::new(world().await);
    let open = chat_room(&w, "open", &[w.owner, w.milo]).await;
    w.open_to_guests().await;
    let mut people = vec![];
    // Each connection asks a part, from an account of its own: the server slows down an account
    // that sends many events, and waiting for that took most of this test.
    for part in 0..PARTS {
        let member = w.state.wdb.create_user(&format!("member{part}"), None, "x").await.unwrap();
        w.join(&open, member).await;
        let moderator = w.state.wdb.create_user(&format!("moderator{part}"), None, "x").await.unwrap();
        let given = json!({"userId": moderator, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": w.owner});
        w.state.wdb.ingest_event("rbac", "assign_role", &given).await.unwrap();
        people.push(("member", part, w.person(member)));
        people.push(("guest", part, w.as_guest(w.guest(&format!("visitor{part}"), &open).await)));
        people.push(("moderator", part, w.person(moderator)));
    }
    let mut rooms = vec![];
    for kind in [Text, Voice, Whiteboard, Wiki, Forum, Gallery, Lore, Planning] {
        let room = w.room(&format!("{kind:?}"), kind, &[w.owner]).await;
        role_to_open(&w, &room, "admin").await;
        rooms.push(room);
    }
    let names: Vec<&str> = include_str!("../src/socketio/wiring.rs").split("socket.on(").skip(1)
        .filter_map(|rest| rest.split('"').nth(1)).filter(|name| !["join", "disconnect", "get-role-definitions"].contains(name)).collect();
    assert!(names.len() > 90, "{}", names.len());
    let app = with_sockets(&w);
    let (names, rooms) = (std::sync::Arc::new(names), std::sync::Arc::new(rooms));
    let mut asking = vec![];
    for (who, part, bearer) in people {
        let mut client = socket_client::Client::connect(&app, &bearer).await;
        {
            let (names, rooms) = (names.clone(), rooms.clone());
            asking.push(tokio::spawn(async move {
                let mut told = vec![];
                for name in names.iter().skip(part).step_by(PARTS) {
                    let missing = event_about(&mut client, name, "ch_fe", times[0]).await;
                    for room in rooms.iter() {
                        let mut same = false;
                        let (mut hidden, mut missing) = (Default::default(), missing.clone());
                        // Something else may have been said at the same moment, and on a
                        // busy machine an answer can take longer.
                        for (turn, time) in times.into_iter().enumerate() {
                            if turn > 0 { missing = event_about(&mut client, name, "ch_fe", time).await; }
                            hidden = event_about(&mut client, name, room, time).await;
                            same = hidden == missing;
                            if same { break; }
                        }
                        if !same { told.push(format!("{name} ({who}) {room}: {hidden:?} / {missing:?}")); }
                    }
                }
                told
            }));
        }
    }
    let mut told = vec![];
    for asked in asking { told.extend(asked.await.unwrap()); }
    assert!(told.is_empty(), "{} tell:\n{}", told.len(), told.join("\n"));
}

/// Who was in a room is told honestly that they are out, and a room that opens with a role
/// people pick for themselves is one they are meant to know.
#[tokio::test]
async fn the_honest_answers_about_a_room_stay() {
    let w = world().await;
    let room = chat_room(&w, "moved-up", &[w.owner, w.milo]).await;
    role_to_open(&w, &room, "moderator").await;
    let about = |who: String, room: String| {
        let w = &w;
        async move {
            let mut said = vec![];
            for (method, path) in [(Method::GET, format!("/channels/{room}")), (Method::POST, format!("/channels/{room}/join")), (Method::GET, format!("/messages/{room}"))] {
                let (status, answer) = w.call(method, &path, &who, json!({})).await;
                said.push((status, answer["error"].as_str().unwrap_or_default().to_owned()));
            }
            said
        }
    };
    for (status, text) in about(w.person(w.milo), room.clone()).await {
        assert_eq!((status, text.contains("requires a role")), (403, true), "{text}");
    }
    for (status, _) in about(w.person(w.hana), room.clone()).await { assert_eq!(status, 404); }
    let banned = chat_room(&w, "banned-from", &[w.owner, w.milo]).await;
    w.state.get_blacklist().await.unwrap().restrict_channel(&banned, w.milo as i64, "test", None).await.unwrap();
    for (status, text) in about(w.person(w.milo), banned).await {
        assert_eq!((status, text.contains("Banned from this channel")), (403, true), "{text}");
    }

    let (gallery, given) = (chat_room(&w, "painters", &[w.owner]).await, chat_room(&w, "chosen", &[w.owner]).await);
    let (_, now) = w.call(Method::GET, "/server-center/community-roles", &w.person(w.owner), Value::Null).await;
    let roles = json!({"expectedRevision": now["revision"], "channelRoles": {&gallery: "community-painter", &given: "community-chosen"},
        "roles": [{"id": "community-painter", "name": "Painter", "selfAssignable": true}, {"id": "community-chosen", "name": "Chosen", "selfAssignable": false}]});
    let (status, answer) = w.call(Method::PUT, "/server-center/community-roles", &w.person(w.owner), roles).await;
    assert_eq!(status, 200, "{answer} {now}");
    for (status, _) in about(w.person(w.milo), gallery.clone()).await { assert_eq!(status, 403, "a role to pick"); }
    for (status, _) in about(w.person(w.milo), given).await { assert_eq!(status, 404, "a role that staff give"); }
    let visitor = w.as_guest(w.guest("visitor", &room).await);
    for (status, _) in about(visitor, gallery.clone()).await { assert_eq!(status, 404, "a guest picks no role"); }
}

/// Something inside a hidden room, asked for by its own number.
#[tokio::test]
async fn what_is_in_a_hidden_room_is_not_there_either() {
    use wabidb::domain::ChannelKind::*;
    let w = world().await;
    let (boss, milo) = (w.person(w.owner), w.person(w.milo));
    for (kind, make, body, look) in [
        (Wiki, "/wiki/ROOM/pages", json!({"title": "T", "body": "c"}), "/wiki/ROOM/pages/ID"),
        (Gallery, "/gallery/ROOM/works", json!({"title": "T", "caption": "", "attachmentUrl": "/uploads/a.png", "mimeType": "image/png", "category": "art", "isWip": false}), "/gallery/ROOM/works/ID"),
        (Incident, "/incidents/ROOM", json!({"title": "T", "description": "d", "severity": "low"}), "/incidents/ROOM/ID"),
        (Forum, "/forum/ROOM/threads", json!({"title": "T", "body": "c"}), "/forum/ROOM/threads/ID/posts"),
        (Planning, "/projects/ROOM/tasks", json!({"title": "T", "description": "", "status": "todo", "priority": "low", "operationId": "9b2d4a52-3f0e-4c50-8a3c-6b8c7c1c2f11"}), "/projects/ROOM/tasks/ID"),
    ] {
        let room = w.room(&format!("{kind:?}"), kind, &[w.owner]).await;
        let (status, made) = w.call(Method::POST, &make.replace("ROOM", &room), &boss, body).await;
        assert_eq!(status, 200, "{kind:?}: {made}");
        role_to_open(&w, &room, "moderator").await;
        let id = ["id", "pageId", "threadId", "thread_id", "workId", "taskId"].iter().find_map(|name| made[*name].as_str().or(made["page"][*name].as_str()).or(made["thread"][*name].as_str()).or(made["task"][*name].as_str()).or(made["work"][*name].as_str())).unwrap_or("none").to_owned();
        for method in [Method::GET, Method::DELETE, Method::PATCH] {
            let there = w.call(method.clone(), &look.replace("ROOM", &room).replace("ID", &id), &milo, json!({})).await;
            let gone = w.call(method.clone(), &look.replace("ROOM", "ch_fe").replace("ID", "nothing"), &milo, json!({})).await;
            assert_eq!(there.0, gone.0, "{method} {look}: {} / {}", there.1, gone.1);
        }
    }
    // By the number of a message alone, and by the number of a call.
    let room = chat_room(&w, "staff-talk", &[w.owner]).await;
    let message = w.state.wdb.send_message(&room, w.owner, "secret words", false, &[]).await.unwrap();
    role_to_open(&w, &room, "moderator").await;
    let app = with_sockets(&w);
    let mut client = socket(&w, &app, w.milo).await;
    let reports = |room: String, message: String| { let (w, milo) = (&w, &milo); async move { w.call(Method::POST, "/server-center/reports", milo, json!({"channelId": room, "messageId": message, "reason": "spam"})).await } };
    assert_eq!(reports(room.clone(), message.clone()).await, reports("ch_fe".into(), "msg_fe".into()).await);
    for name in ["add-emoji-reaction", "edit-message", "delete-message", "toggle-pin-message", "mark-messages-as-read"] {
        let mut answers = vec![];
        for (room, message) in [(room.as_str(), message.as_str()), ("ch_fe", "msg_fe")] {
            client.settle().await;
            client.events.clear();
            client.emit(name, json!({"channelId": room, "messageId": message, "emojiId": "👍", "newText": "x", "messageIds": [message]})).await;
            client.settle().await;
            client.settle().await;
            answers.push(client.events.iter().map(|event| event.to_string().replace(room, "ROOM").replace(message, "MESSAGE")).collect::<Vec<_>>());
        }
        assert_eq!(answers[0], answers[1], "{name}");
    }
}

// ── Private chats ───────────────────────────────────────────────────────────

async fn private_chat(w: &World, one: u64, other: u64) -> String {
    let mut names = [format!("user-{one}"), format!("user-{other}")];
    names.sort();
    let dm = format!("dm-{}", names.join("-"));
    w.state.wdb.create_dm_channel(&dm, "a DM", Some(&names), one as i64).await.unwrap();
    dm
}

/// A word filter that flags, switched on for private chats too, tells staff that it matched, not
/// which two people talk. A report by one of the two names the chat, as before.
#[tokio::test]
async fn a_flag_in_a_private_chat_does_not_tell_staff_who_talks_with_whom() {
    let w = world().await;
    let dm = private_chat(&w, w.hana, w.milo).await;
    let own = private_chat(&w, w.hana, w.moderator).await;
    let room = chat_room(&w, "open", &[w.owner, w.hana]).await;
    let rule: wabi_server::api::server_center::SafetyRule = serde_json::from_value(json!({
        "id": "r1", "name": "words", "enabled": true, "pattern": "flagged", "match": "contains", "caseSensitive": false, "action": "flag", "timeoutMinutes": null, "reason": null,
    })).unwrap();
    for chat in [&dm, &own, &room] {
        let message = w.state.wdb.send_message(chat, w.hana, "flagged words", false, &[]).await.unwrap();
        wabi_server::api::server_center::record_safety_flag(&w.state, chat, &message, w.hana as i64, "hana", &rule).await.unwrap();
    }
    let theirs = w.state.wdb.send_message(&dm, w.hana, "rude words", false, &[]).await.unwrap();
    let (status, answer) = w.call(Method::POST, "/server-center/reports", &w.person(w.milo), json!({"channelId": dm, "messageId": theirs, "reason": "spam"})).await;
    assert_eq!(status, 200, "{answer}");
    for who in [w.moderator, w.admin, w.owner] {
        let (status, answer) = w.call(Method::GET, "/server-center/reports", &w.person(who), Value::Null).await;
        assert_eq!(status, 200, "{answer}");
        let reports = answer["reports"].as_array().unwrap();
        assert_eq!(reports.len(), 4);
        for report in reports {
            let (named, flag) = (report["channelId"].as_str().unwrap(), report["source"] == "safety_flag");
            assert!(!named.is_empty());
            if !flag { assert_eq!(named, dm, "a participant's report stays as it is"); continue; }
            assert_ne!(named, dm, "{who} is told who talks with whom: {report}");
            if named == room { continue; }
            // The moderator's own chat is no secret to them. The start of the number still says that it is private.
            assert!(named == own && who == w.moderator || named == "dm-hidden", "{report}");
            let path = format!("/server-center/reports/{}/status", report["id"].as_str().unwrap());
            let (status, answer) = w.call(Method::PUT, &path, &w.person(who), json!({"status": "reviewing"})).await;
            assert_eq!(status, 200, "{answer}");
            assert!(!answer.to_string().contains(&dm), "{answer}");
        }
    }
}

/// Whether two others have a private chat is not even looked up for somebody else, so the time an
/// answer takes says nothing. Each question is asked very often, there and not there by turns.
#[tokio::test]
async fn the_time_of_an_answer_does_not_tell_who_has_a_private_chat() {
    let w = world().await;
    let there = private_chat(&w, w.hana, w.moderator).await;
    // As many digits, and nobody has it.
    let not_there = there.replace(&format!("user-{}", w.hana), &format!("user-{}", w.admin));
    assert_eq!(there.len(), not_there.len());
    let mut took = [vec![], vec![]];
    for turn in 0..6000 {
        let (chat, side) = if turn % 2 == 0 { (&there, 0) } else { (&not_there, 1) };
        let started = std::time::Instant::now();
        let refused = wabi_server::channel_access::require_access(&w.state, w.milo as i64, chat).await;
        took[side].push(started.elapsed().as_nanos() as f64);
        assert!(matches!(refused, Err(wabi_server::error::AppError::Forbidden(_))));
    }
    let [there_took, not_there_took] = took.map(|mut times| { times.sort_by(f64::total_cmp); times[times.len() / 2] });
    println!("there {there_took} ns, not there {not_there_took} ns");
    assert!(there_took < not_there_took * 1.5 && not_there_took < there_took * 1.5, "there {there_took} ns, not there {not_there_took} ns");
}

// ── One person holding up everybody ─────────────────────────────────────────

/// A presentation is converted by a program elsewhere, which may take half a minute. Bans and
/// everything else about who is in a room go on meanwhile, and somebody who was banned while it
/// ran gets nothing of it.
#[tokio::test(flavor = "multi_thread")]
async fn a_conversion_holds_nobody_up_and_gives_a_banned_person_nothing() {
    use base64::Engine;
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let w = std::sync::Arc::new(world().await);
    let converter = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    // Only this test reads these.
    std::env::set_var("WABI_OFFICE_CONVERTER_ENABLED", "1");
    std::env::set_var("WABI_OFFICE_CONVERTER_URL", format!("http://{}", converter.local_addr().unwrap()));
    assert_eq!(w.call(Method::PUT, "/workspace/capabilities", &w.person(w.owner), json!({"sheets": false, "present": true})).await.0, 200);
    let mut file = zip::ZipWriter::new(std::io::Cursor::new(vec![]));
    for name in ["[Content_Types].xml", "ppt/presentation.xml"] {
        file.start_file(name, zip::write::SimpleFileOptions::default()).unwrap();
        file.write_all(b"slides").unwrap();
    }
    let data = base64::engine::general_purpose::STANDARD.encode(file.finish().unwrap().into_inner());
    for banned in [false, true] {
        let (asking, body) = (w.clone(), json!({"extension": "pptx", "data": data, "consent": true}));
        let asked = tokio::spawn(async move { asking.call(Method::POST, "/workspace/conversion", &asking.person(asking.milo), body).await });
        let (mut program, _) = tokio::time::timeout(std::time::Duration::from_secs(5), converter.accept()).await.expect("nobody asked the program").unwrap();
        let mut read = vec![0; 65536];
        let _ = program.read(&mut read).await.unwrap();
        // The program works; meanwhile somebody is banned.
        let started = std::time::Instant::now();
        drop(tokio::time::timeout(std::time::Duration::from_secs(3), w.state.membership_gate.write()).await.expect("everybody waits for the program"));
        tokio::time::timeout(std::time::Duration::from_secs(3), w.state.revoke_user(w.hana as i64)).await.expect("nobody can be signed out while the program works").unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(1), "{:?}", started.elapsed());
        if banned { ban(&w, w.milo).await; }
        program.write_all(b"HTTP/1.1 200 OK\r\ncontent-type: application/pdf\r\ncontent-length: 8\r\nconnection: close\r\n\r\n%PDF-1.7").await.unwrap();
        let (status, answer) = tokio::time::timeout(std::time::Duration::from_secs(5), asked).await.unwrap().unwrap();
        if banned {
            assert_ne!(status, 200, "{answer}");
            assert!(answer["pdf"].is_null());
        } else {
            assert_eq!(status, 200, "{answer}");
            assert!(answer["pdf"].is_string());
        }
    }
}

/// Behind a proxy that the server was not told of, everybody has the proxy's address, and a line
/// in the block list for one of them shuts everybody out. Not the owner: they get to the sign-in,
/// their signed-in requests go through, and while they are there the address is plainly not one
/// person's. What the proxy says about the visitor is not believed.
#[tokio::test]
async fn blocking_an_address_never_keeps_the_owner_out() {
    let w = world().await;
    std::fs::write(w.dir.path().join("blacklist"), "ip|127.0.0.1|a troublemaker|0\nip|203.0.113.9|another|0\n").unwrap();
    w.state.get_blacklist().await.unwrap().load_from_file().await.unwrap();
    let app = wabi_server::app_router::build_app_router(w.state.clone());
    let ask = |method: &'static str, path: &'static str, who: Option<String>, from: [u8; 4], says: Option<&'static str>, body: &'static str| {
        let app = app.clone();
        async move {
            let mut request = axum::http::Request::builder().method(method).uri(path).header("content-type", "application/json");
            if let Some(who) = who { request = request.header("authorization", who); }
            if let Some(says) = says { request = request.header("x-forwarded-for", says); }
            let mut request = request.body(axum::body::Body::from(body)).unwrap();
            request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::from((from, 40000))));
            tower::ServiceExt::oneshot(app, request).await.unwrap().status().as_u16()
        }
    };
    let (proxy, troublemaker, elsewhere) = ([127, 0, 0, 1], [203, 0, 113, 9], [198, 51, 100, 7]);
    let sign_in = r#"{"username":"owner","password":"not the password"}"#;
    for from in [proxy, troublemaker] {
        for says in [None, Some("198.51.100.20")] {
            assert_eq!(ask("GET", "/api/channels", Some(w.person(w.hana)), from, says, "").await, 403, "a member at a blocked address");
            assert_eq!(ask("GET", "/api/channels", None, from, says, "").await, 403);
            assert_eq!(ask("POST", "/api/auth/register", None, from, says, "{}").await, 403);
            assert_eq!(ask("GET", "/uploads/a.png", None, from, says, "").await, 403);
            assert_eq!(ask("GET", "/socket.io/?EIO=4&transport=polling", None, from, says, "").await, 403);
            // The way to the sign-in is open.
            assert_eq!(ask("POST", "/api/auth/login", None, from, says, sign_in).await, 401);
            assert_eq!(ask("POST", "/api/auth/recover", None, from, says, r#"{"code":"x","userId":5}"#).await, 401);
            assert_ne!(ask("GET", "/", None, from, says, "").await, 403);
        }
    }
    let spent = w.person(w.owner);
    w.state.revoke_user(w.owner as i64).await.unwrap();
    assert_eq!(ask("GET", "/api/channels", Some(spent), proxy, None, "").await, 403, "a sign-in that ended opens nothing");
    let owner = later(&w, w.owner).await;
    assert_eq!(ask("GET", "/api/channels", Some(owner.clone()), proxy, None, "").await, 200, "the owner is shut out");
    // The live connection shows no sign-in in its address, so it goes by the address now.
    assert_eq!(ask("GET", "/socket.io/?EIO=4&transport=polling", None, proxy, None, "").await, 200);
    assert_eq!(ask("GET", "/api/channels", Some(w.person(w.hana)), proxy, None, "").await, 200, "everybody has this address");
    assert_eq!(ask("GET", "/api/channels", Some(w.person(w.hana)), troublemaker, None, "").await, 403, "the other block holds");
    assert_eq!(ask("GET", "/api/channels", Some(w.person(w.hana)), elsewhere, None, "").await, 200);
}

// ── Assistant work and the bot switch ───────────────────────────────────────

/// Assistant work is begun by a program that has the bot's key. Nobody is ever given the key of a
/// member's own AI or of a connected AI app, so a request to one would wait for ever.
#[tokio::test]
async fn assistant_work_is_refused_for_an_ai_that_can_never_begin_it() {
    let w = world().await;
    let (_, request) = ask(&w, w.hana, "heron").await;
    let (status, made) = approve(&w, &request).await;
    assert_eq!(status, 200, "{made}");
    let heron = Bot { id: made["botUserId"].as_u64().unwrap(), key: String::new() };
    w.join(&w.project, heron.id).await;
    let (status, answer) = w.ask(w.hana, &heron, &w.project, json!({})).await;
    assert_eq!(status, 409, "{answer}");
    let text = answer["error"].as_str().unwrap();
    assert!(text.contains("program") && text.contains("Nothing was sent"), "{text}");
    // To somebody it does not work for it says what it said before, and nothing about its keys.
    let (status, answer) = w.ask(w.milo, &heron, &w.project, json!({})).await;
    assert_eq!(status, 403, "{answer}");

    // The app that the owner connected.
    let (status, made) = w.proven(Method::POST, "/ai-connections/server", json!({"app": "codex", "origin": "https://chat.example"})).await;
    assert_eq!(status, 200, "{made}");
    let app = Bot { id: made["connection"]["botUserId"].as_u64().or(made["botUserId"].as_u64()).unwrap_or_else(|| panic!("{made}")), key: String::new() };
    w.join(&w.project, app.id).await;
    assert_eq!(w.ask(w.hana, &app, &w.project, json!({})).await.0, 409);

    // A bot of the server, whose key the owner put into a program, goes on; also a connected one that got a new key.
    let bot = w.bot("worker", &[&w.project]).await;
    w.asked(w.hana, &bot, json!({})).await;
    w.state.bot_registry.rotate(app.id).await.unwrap().unwrap();
    w.asked(w.hana, &app, json!({"prompt": "another one"})).await;
    let runs = w.state.wdb.project_runs(&w.project).unwrap();
    assert_eq!(runs.len(), 2, "a refused request leaves nothing behind");
}

/// With the bot switch of a private chat off, a bot puts no file under the name of the chat either.
#[tokio::test]
async fn a_bot_labels_no_stored_file_with_a_private_chat_while_the_switch_is_off() {
    let w = world().await;
    let bot = w.bot("reader", &[]).await;
    let dm = private_chat(&w, w.hana, bot.id).await;
    let store = |who: String, room: String, words: &'static str| {
        let app = w.app.clone();
        async move {
            let request = axum::http::Request::builder().method("POST").uri(format!("/blobs/upload?channelId={room}")).header("authorization", who)
                .header("content-type", "application/octet-stream").body(axum::body::Body::from(words)).unwrap();
            let answer = tower::ServiceExt::oneshot(app, request).await.unwrap();
            let status = answer.status().as_u16();
            (status, String::from_utf8_lossy(&axum::body::to_bytes(answer.into_body(), 65536).await.unwrap()).into_owned())
        }
    };
    let (status, answer) = store(bot.key.clone(), dm.clone(), "from the bot").await;
    assert_eq!(status, 403, "{answer}");
    assert_eq!(store(w.person(w.hana), dm.clone(), "from a person").await.0, 200, "people are not asked");
    // A file that is there already gets no label either.
    assert_eq!(store(bot.key.clone(), dm.clone(), "from a person").await.0, 403);
    let switch = |allowed: bool| { let (w, dm) = (&w, &dm); async move { w.call(Method::PUT, &format!("/conversation-bot-workspace/{dm}"), &w.person(w.hana), json!({"allowed": allowed})).await.0 } };
    assert_eq!(switch(true).await, 200);
    let (status, answer) = store(bot.key.clone(), dm.clone(), "from the bot, allowed").await;
    assert_ne!((status, answer.contains("only when its members turn it on")), (403, true), "{answer}");
}

/// The same picture put away in a private chat, in a room for staff and by somebody else: the
/// file store answers each person about their own upload only.
#[tokio::test]
async fn the_file_store_does_not_say_which_hidden_room_or_private_chat_a_file_is_in() {
    let w = world().await;
    let dm = private_chat(&w, w.owner, w.hana).await;
    let staff = w.room("staff", wabidb::domain::ChannelKind::Text, &[w.owner]).await;
    role_to_open(&w, &staff, "admin").await;
    let send = |who: String, room: String, name: &'static str, bytes: String| {
        let app = w.app.clone();
        async move {
            let room = if room.is_empty() { room } else { format!("&channelId={room}") };
            let request = axum::http::Request::builder().method("POST").uri(format!("/blobs/upload?originalName={name}{room}")).header("authorization", who)
                .body(axum::body::Body::from(bytes)).unwrap();
            let answer = tower::ServiceExt::oneshot(app, request).await.unwrap();
            assert_eq!(answer.status(), 200);
            serde_json::from_slice::<Value>(&axum::body::to_bytes(answer.into_body(), 1 << 20).await.unwrap()).unwrap()
        }
    };
    let owner = w.owner.to_string();
    for room in [&dm, &staff] {
        let put = send(w.person(w.owner), room.clone(), "layoffs.txt", format!("bytes for {room}")).await;
        let hash = put["hash"].as_str().unwrap().to_owned();
        assert_eq!(put["meta"]["channelId"], json!(room));
        for asker in [w.milo, w.moderator] {
            let (status, meta) = w.call(Method::GET, &format!("/blobs/{hash}/meta"), &w.person(asker), Value::Null).await;
            assert_eq!(status, 200);
            for secret in [room.as_str(), "layoffs"] { assert!(!meta.to_string().contains(secret), "{asker}: {meta}"); }
            assert_ne!(meta["uploadedBy"], json!(owner), "{meta}");
            let request = axum::http::Request::builder().uri(format!("/blobs/{hash}")).header("authorization", w.person(asker)).body(axum::body::Body::empty()).unwrap();
            let answer = tower::ServiceExt::oneshot(w.app.clone(), request).await.unwrap();
            assert_eq!(answer.status(), 200, "who has the hash gets the file, as before");
            assert!(!format!("{:?}", answer.headers()).contains("layoffs"));
        }
        let same = send(w.person(w.milo), String::new(), "mine.txt", format!("bytes for {room}")).await;
        assert_eq!((&same["hash"], &same["meta"]["originalName"], &same["meta"]["uploadedBy"], &same["meta"]["channelId"]),
            (&json!(hash), &json!("mine.txt"), &json!(w.milo.to_string()), &Value::Null), "{same}");
        let (_, later) = w.call(Method::GET, &format!("/blobs/{hash}/meta"), &w.person(w.milo), Value::Null).await;
        assert_eq!(later["originalName"], "mine.txt", "{later}");
        let (_, own) = w.call(Method::GET, &format!("/blobs/{hash}/meta"), &w.person(w.owner), Value::Null).await;
        assert_eq!((&own["channelId"], &own["originalName"]), (&json!(room), &json!("layoffs.txt")));
    }
    // A room that is gone is not named either, and everybody keeps the name of their own file.
    let put = send(w.person(w.owner), staff.clone(), "layoffs.txt", "later bytes".into()).await;
    let about = format!("/blobs/{}/meta", put["hash"].as_str().unwrap());
    w.state.wdb.delete_channel(&staff, w.owner).await.unwrap();
    let (_, theirs) = w.call(Method::GET, &about, &w.person(w.milo), Value::Null).await;
    assert!(!theirs.to_string().contains("layoffs") && theirs["channelId"].is_null() && theirs["uploadedBy"].is_null(), "{theirs}");
    let (_, own) = w.call(Method::GET, &about, &w.person(w.owner), Value::Null).await;
    assert_eq!((&own["originalName"], &own["uploadedBy"]), (&json!("layoffs.txt"), &json!(owner)), "{own}");
}

/// A room can stand inside one that a moderator may not see. A guess about which one is
/// answered like a guess at a room that is not there.
#[tokio::test]
async fn moving_rooms_confirms_no_guess_about_a_hidden_parent() {
    use wabidb::domain::ChannelKind::{Text, Voice};
    let w = world().await;
    let hidden = w.room("cellar", Voice, &[w.owner]).await;
    role_to_open(&w, &hidden, "admin").await;
    let open = w.room("porch", Text, &[w.owner, w.moderator]).await;
    w.state.wdb.update_channel(&open, &json!({"parent_id": hidden}), w.owner).await.unwrap();
    let app = with_sockets(&w);
    let mut moderator = socket(&w, &app, w.moderator).await;
    for guess in [hidden.as_str(), "ch_fe"] {
        moderator.emit("reorder-channels", json!({"channels": [{"id": open, "position": 4, "parentId": guess}]})).await;
        assert_eq!(moderator.one_of(&["channels-reordered", "reorder-channels-error"]).await.0, "reorder-channels-error", "{guess}");
    }
    moderator.emit("reorder-channels", json!({"channels": [{"id": open, "position": 4, "parentId": null}]})).await;
    let (name, told) = moderator.one_of(&["channels-reordered", "reorder-channels-error"]).await;
    assert_eq!((name.as_str(), &told["channels"][0]["parentId"]), ("channels-reordered", &Value::Null), "as their list shows it");
    assert_eq!(w.state.wdb.get_channel(&open).await.unwrap().unwrap().parent_id, Some(hidden));
}

/// A server that listens on both kinds of addresses sees 203.0.113.9 as ::ffff:203.0.113.9.
#[tokio::test]
async fn a_blocked_address_is_blocked_in_both_spellings() {
    let w = world().await;
    std::fs::write(w.dir.path().join("blacklist"), "ip|203.0.113.9|a|0\nip|::ffff:203.0.113.10|b|0\n").unwrap();
    w.state.get_blacklist().await.unwrap().load_from_file().await.unwrap();
    let app = wabi_server::app_router::build_app_router(w.state.clone());
    for (seen, answer) in [("203.0.113.9", 403), ("::ffff:203.0.113.9", 403), ("203.0.113.10", 403), ("::ffff:203.0.113.10", 403), ("::ffff:203.0.113.11", 200)] {
        let mut request = axum::http::Request::builder().uri("/api/channels").header("authorization", w.person(w.milo)).body(axum::body::Body::empty()).unwrap();
        request.extensions_mut().insert(axum::extract::ConnectInfo(std::net::SocketAddr::new(seen.parse().unwrap(), 5000)));
        assert_eq!(tower::ServiceExt::oneshot(app.clone(), request).await.unwrap().status(), answer, "{seen}");
    }
}

/// It was thrown away without a word: the form offered it and the room came without.
#[tokio::test]
async fn a_new_room_keeps_its_description() {
    let w = world().await;
    let (status, made) = new_room(&w, w.admin, "garden", json!({"description": "  What grows where  "})).await;
    assert_eq!(status, 200, "{made}");
    assert_eq!(made["description"], "What grows where");
    let (_, list) = w.call(Method::GET, "/channels", &w.person(w.milo), Value::Null).await;
    let room = list["channels"].as_array().unwrap().iter().find(|room| room["id"] == made["id"]).unwrap();
    assert_eq!((&room["description"], &room["position"]), (&made["description"], &made["position"]));

    for empty in [json!({}), json!({"description": null}), json!({"description": "  "})] {
        assert_eq!(new_room(&w, w.admin, "plain", empty).await.1["description"], Value::Null);
    }
}
