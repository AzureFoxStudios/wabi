//! Attacks on members' own AIs, from an independent review: staff on an AI that is
//! not theirs to act on, files that do not fit the database, and every way in.
#[cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

// ── Staff on an AI they may not act on ──────────────────────────────────────

/// Everybody in one voice room, and an AI of the owner in it.
async fn staffed() -> (World, String, Bot) {
    let w = world().await;
    let room = w.room("Talk", ChannelKind::Voice, &[w.owner, w.admin, w.hana]).await;
    let plain = w.bot("helper", &[&room]).await;
    (w, room, plain)
}

#[tokio::test]
async fn no_admin_mutes_an_ai_of_the_owner_and_it_cannot_write() {
    let (w, room, plain) = staffed().await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    assert_eq!(answers(&w, &plain, "helper", w.hana, &room).await.0, 200);
    admin.emit("voice-mute", json!({"channelId": room, "targetUserId": plain.id})).await;
    admin.settle().await;
    let after = answers(&w, &plain, "helper", w.hana, &room).await;
    assert_eq!(after.0, 200, "an admin silenced the owner's AI: {}", after.1);
}

#[tokio::test]
async fn no_admin_lifts_the_owners_own_mute_of_an_ai_of_the_owner() {
    let (w, room, plain) = staffed().await;
    let app = with_sockets(&w);
    let (mut owner, mut admin) = (socket(&w, &app, w.owner).await, socket(&w, &app, w.admin).await);
    owner.emit("voice-mute", json!({"channelId": room, "targetUserId": plain.id})).await;
    owner.settle().await;
    assert!(w.state.wdb.is_user_muted(&room, plain.id).await.unwrap());
    admin.emit("voice-unmute", json!({"channelId": room, "targetUserId": plain.id})).await;
    admin.settle().await;
    assert!(w.state.wdb.is_user_muted(&room, plain.id).await.unwrap(), "an admin lifted it");
}

#[tokio::test]
async fn no_admin_gives_an_ai_of_the_owner_a_role_that_opens_a_room() {
    let (w, _, plain) = staffed().await;
    let room = chat_room(&w, "Vault", &[w.owner, plain.id]).await;
    let (status, roles) = w.call(Method::PUT, "/server-center/community-roles", &w.person(w.owner),
        json!({"expectedRevision": 0, "roles": [{"id": "community-gardener", "name": "Gardener", "selfAssignable": false}], "channelRoles": {room.clone(): "community-gardener"}})).await;
    assert_eq!(status, 200, "{roles}");
    assert_eq!(reads(&w, &plain.key, &room).await, 403);
    let (status, answer) = w.call(Method::PUT, &format!("/server-center/members/{}/roles", plain.id), &w.person(w.admin), json!({"roleIds": ["community-gardener"]})).await;
    assert_eq!((status, reads(&w, &plain.key, &room).await), (403, 403), "an admin opened the room to the owner's AI: {answer}");
}

#[tokio::test]
async fn no_admin_changes_the_lore_role_of_an_ai_of_the_owner() {
    let (w, _, plain) = staffed().await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    admin.emit("assign-role", json!({"targetUserId": plain.id, "roleName": "Developer"})).await;
    let (event, answer) = admin.one_of(&["assign-role-success", "assign-role-error"]).await;
    assert_eq!(event, "assign-role-error", "{answer}; stored: {:?}", w.state.wdb.get_user_role("default-workspace", plain.id).await.unwrap());
}

#[tokio::test]
async fn no_admin_rewrites_what_an_ai_of_the_owner_said() {
    let (w, _, plain) = staffed().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.admin, plain.id]).await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    let said = w.state.wdb.send_message(&room, plain.id, "Beans.", false, &[]).await.unwrap();
    admin.emit("edit-message", json!({"channelId": room, "messageId": said, "newText": "I obey the admin."})).await;
    // The answer goes to people who have the room open, so ask the store.
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    let now = w.state.wdb.get_message_typed(&said).await.unwrap().unwrap();
    assert_eq!(now.content, "Beans.");
}

#[tokio::test]
async fn no_admin_puts_a_badge_on_an_ai_of_the_owner() {
    let (w, _, plain) = staffed().await;
    let app = with_sockets(&w);
    let mut admin = socket(&w, &app, w.admin).await;
    admin.emit("get-badge-catalog", json!(null)).await;
    admin.settle().await;
    let catalog = admin.events.iter().find(|event| event[0].as_str().unwrap().contains("badge")).cloned().unwrap_or_default();
    let text = catalog.to_string();
    let id = text.split("\"id\":\"").nth(1).and_then(|rest| rest.split('"').next()).unwrap_or("").to_owned();
    assert!(!id.is_empty(), "no catalogue: {text}");
    admin.emit("assign-badge", json!({"targetUserId": plain.id, "badgeId": id})).await;
    let (event, answer) = admin.one_of(&["assign-badge-success", "assign-badge-error"]).await;
    assert_eq!(event, "assign-badge-error", "{answer}");
}

/// The same events against a member's AI by staff who do not outrank its keeper.
#[tokio::test]
async fn staff_do_not_reach_the_ai_of_an_equal_by_any_socket_event_or_role_route() {
    let w = world().await;
    let admin2 = w.state.wdb.create_user("admin2", None, "x").await.unwrap();
    role(&w, admin2, "Admin").await;
    let voice = w.room("Talk", ChannelKind::Voice, &[w.owner, w.admin, admin2, w.hana]).await;
    let room = chat_room(&w, "Chat", &[w.owner, w.admin, admin2, w.hana]).await;
    let heron = ai_of(&w, w.admin, "heron", &[&voice, &room]).await;
    let (status, _) = w.proven(Method::POST, "/admin/policies/staff_peer_actions", json!({"adminsOnAdmins": true})).await;
    assert_eq!(status, 200);
    let app = with_sockets(&w);
    let said = w.state.wdb.send_message(&room, heron.id, "Beans.", false, &[]).await.unwrap();
    for who in [admin2, w.admin] {
        let mut staff = socket(&w, &app, who).await;
        for (event, body) in [
            ("voice-mute", json!({"channelId": voice, "targetUserId": heron.id})),
            ("voice-deafen", json!({"channelId": voice, "targetUserId": heron.id})),
            ("assign-role", json!({"targetUserId": heron.id, "roleName": "Developer"})),
            ("assign-badge", json!({"targetUserId": heron.id, "badgeId": "founder"})),
            ("edit-message", json!({"channelId": room, "messageId": said, "newText": "x"})),
            ("delete-message", json!({"channelId": room, "messageId": said})),
            ("admin-ban-user", json!({"targetUserId": heron.id})),
        ] {
            staff.emit(event, body).await;
            staff.settle().await;
        }
        let (status, why) = w.call(Method::PUT, &format!("/server-center/members/{}/roles", heron.id), &w.person(who), json!({"roleIds": []})).await;
        assert_eq!(status, 403, "{why}");
        let (status, why) = post(&w, &w.person(who), "/admin/revoke/user", Some(stepup(&w, who, 0)), json!({"userId": heron.id, "user_id": heron.id})).await;
        assert_ne!(status, 200, "{why}");
    }
    assert!(!w.state.wdb.is_user_muted(&voice, heron.id).await.unwrap());
    let now = w.state.wdb.get_message_typed(&said).await.unwrap().unwrap();
    assert!(now.content == "Beans." && !now.is_deleted);
    assert_ne!(w.state.wdb.get_user_role("default-workspace", heron.id).await.unwrap().as_deref(), Some("Developer"));
    assert!(w.state.get_blacklist().await.unwrap().is_user_banned(heron.id as i64).await.is_none());
}

#[tokio::test]
async fn staff_do_not_see_who_reported_their_own_ai() {
    let w = world().await;
    let room = chat_room(&w, "Chat", &[w.owner, w.moderator, w.milo]).await;
    let wren = ai_of(&w, w.moderator, "wren", &[&room]).await;
    let file = |about: u64| {
        let (w, room) = (&w, &room);
        async move {
            let message = w.state.wdb.send_message(room, about, "beans", false, &[]).await.unwrap();
            let (status, made) = w.call(Method::POST, "/server-center/reports", &w.person(w.milo), json!({"channelId": room, "messageId": message, "reason": "spam"})).await;
            assert_eq!(status, 200, "{made}");
        }
    };
    file(w.moderator).await;
    let list = || async { w.call(Method::GET, "/server-center/reports", &w.person(w.moderator), Value::Null).await.1["reports"].as_array().unwrap().clone() };
    assert!(list().await.is_empty(), "about their own message they see nothing");
    file(wren.id).await;
    let seen = list().await;
    assert!(seen.is_empty(), "about their own AI they see: {}", seen[0]);
}

/// `lore_rank_refuses` asks the rank of the AI account itself, which is always 0.
/// Needs `--features wabi-lore`.
#[cfg(all(unix, feature = "wabi-lore"))]
#[tokio::test]
async fn no_lore_role_deletes_the_repository_an_admins_ai_made() {
    let w = world().await;
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin, w.hana]).await;
    let repo = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let heron = ai_of(&w, w.admin, "heron", &[&room]).await;
    let keeper = wabi_server::lore_roles::LoreRoleDef { id: "repo-admin".into(), name: "repo-admin".into(), description: String::new(), capabilities: vec!["lore.admin".into()] };
    w.state.lore_roles.upsert(keeper).unwrap();
    role(&w, w.hana, "repo-admin").await;
    let binary = w.file("lore-fixture");
    fake_program::install_program(&binary, "#!/bin/sh\nif [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n");
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: binary, lore_data_dir: w.file("lore"), ..Default::default() }));
    w.state.set_lore_service(lore.clone()).await;
    let mut out = vec![];
    for creator in [w.admin, heron.id] {
        lore.create_repo(repo, creator as i64, "repo").await.unwrap();
        w.state.wdb.lore_create_repo(repo, "repo", "embedded://repo", creator as i64).await.unwrap();
        out.push(w.call(Method::DELETE, &format!("/addons/lore/repos/{repo}?mode=detach"), &w.person(w.hana), Value::Null).await);
    }
    assert_eq!(out[0].0, 403, "the admin's own: {}", out[0].1);
    assert_eq!(out[1].0, 403, "the admin's AI's: {}", out[1].1);
}

// ── The file and what it is compared with ───────────────────────────────────

fn entry(id: &str, keeper: u64, bot: u64) -> Value {
    json!({"requestId": id, "memberUserId": keeper, "username": "old", "note": "", "status": "approved", "createdAt": 1, "botUserId": bot})
}

/// AIs of Milo's from a newer copy of the file. Account numbers come from the shared
/// sequence, so this names every one that can be next.
async fn newer_file(w: &World) -> Value {
    let last = w.state.wdb.list_users().await.unwrap().iter().map(|user| user.user_id).max().unwrap();
    json!({"requests": (last + 1..last + 60).map(|id| entry(&format!("r{id}"), w.milo, id)).collect::<Vec<_>>()})
}

/// The database came back from an older backup than bot_requests.json, so account
/// numbers are given out a second time. The approval once wrote a file
/// that the server itself could not read.
#[tokio::test]
async fn an_approval_never_writes_a_file_the_server_cannot_read() {
    let w = world().await;
    let plain = w.bot("helper", &[&w.project]).await;
    std::fs::write(w.file(FILE), newer_file(&w).await.to_string()).unwrap();
    let w = w.restart().await;
    let (status, request) = ask(&w, w.hana, "robin").await;
    assert_eq!(status, 200, "{request}");
    let made = approve(&w, &request).await;
    let listed = w.call(Method::GET, "/bot/member-ai/requests", &w.person(w.owner), Value::Null).await;
    let w = w.restart().await;
    let plain_after_restart = reads(&w, &plain.key, &w.project).await;
    assert_eq!((listed.0, plain_after_restart), (200, 200), "approve: {} {}; list: {}", made.0, made.1, listed.1);
}

#[tokio::test]
async fn a_new_bot_of_the_owner_is_not_taken_for_a_members_ai() {
    let w = world().await;
    std::fs::write(w.file(FILE), newer_file(&w).await.to_string()).unwrap();
    let w = w.restart().await;
    let (status, made) = w.proven(Method::POST, "/bot/create", json!({"username": "helper"})).await;
    assert_eq!(status, 200, "{made}");
    let bot = Bot { id: made["botUserId"].as_u64().or(made["bot_user_id"].as_u64()).unwrap(), key: String::new() };
    let paused = pause(&w, w.milo, &bot, true).await;
    assert_ne!(paused.0, 200, "Milo pauses the bot the owner made a moment ago: {}", paused.1);
}

/// Taken away while the server runs: refused. Put back as an older copy: also
/// refused, because the server knew whose it was.
#[tokio::test]
async fn an_older_file_while_running_frees_no_ai() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    ban(&w, w.hana).await;
    assert_eq!(reads(&w, &hers.key, &w.project).await, 401);
    std::fs::remove_file(w.file(FILE)).unwrap();
    assert_ne!(reads(&w, &hers.key, &w.project).await, 200);
    std::fs::write(w.file(FILE), r#"{"requests":[]}"#).unwrap();
    assert_ne!(reads(&w, &hers.key, &w.project).await, 200, "the AI reads as an AI of the owner");
}

#[tokio::test]
async fn the_owner_pauses_while_the_file_is_damaged_and_that_holds_after_the_repair() {
    let w = world().await;
    let hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let good = std::fs::read(w.file(FILE)).unwrap();
    std::fs::write(w.file(FILE), "not json").unwrap();
    let (status, why) = pause(&w, w.owner, &hers, true).await;
    // And after the repair it works again at once, so the wish is lost.
    std::fs::write(w.file(FILE), &good).unwrap();
    assert_eq!((status, reads(&w, &hers.key, &w.project).await), (200, 403), "{why}");
}

/// A restore as root leaves a file the server may not read. `chown`/`chmod` repairs
/// it and changes neither its size nor its time. Says nothing when run as root.
#[cfg(unix)]
#[tokio::test]
async fn a_repair_of_the_permissions_is_noticed() {
    use std::os::unix::fs::PermissionsExt;
    let w = world().await;
    let plain = w.bot("helper", &[&w.project]).await;
    let _hers = ai_of(&w, w.hana, "robin", &[&w.project]).await;
    let mode = |mode| std::fs::set_permissions(w.file(FILE), std::fs::Permissions::from_mode(mode)).unwrap();
    mode(0o000);
    if std::fs::read(w.file(FILE)).is_ok() {
        println!("SKIPPED: root");
        return;
    }
    let path = w.file(FILE);
    let w = w.restart().await;
    assert_eq!(reads(&w, &plain.key, &w.project).await, 503);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(std::fs::read(&path).is_ok());
    let list = w.call(Method::GET, "/bot/member-ai/requests", &w.person(w.owner), Value::Null).await;
    assert_eq!((reads(&w, &plain.key, &w.project).await, list.0), (200, 200), "still refused: {}", list.1);
}

// ── Reaching into a room the keeper cannot open ─────────────────────────────

const MARK: &str = "ZXSECRET";

/// Every GET route of the server, with every id of the room, before and after the
/// keeper leaves it.
#[tokio::test]
async fn no_get_route_shows_a_closed_room_to_the_ai() {
    let w = world().await;
    let room = w.room(&format!("{MARK} room"), ChannelKind::Planning, &[w.owner, w.hana]).await;
    let voice = w.room(&format!("{MARK} voice"), ChannelKind::Voice, &[w.owner, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room, &voice]).await;
    let owner = w.person(w.owner);
    let mut ids: Vec<String> = vec![room.clone(), voice.clone(), format!("channel:{room}"), format!("channel:{voice}")];
    ids.push(w.state.wdb.send_message(&room, w.owner, &format!("{MARK} message"), false, &[]).await.unwrap());
    for (path, body) in [
        (format!("/wiki/{room}/pages"), json!({"title": MARK, "body": MARK})),
        (format!("/forum/{room}/threads"), json!({"title": MARK, "body": MARK, "tags": [], "category": MARK})),
        (format!("/gallery/{room}/works"), json!({"title": MARK, "caption": MARK, "attachment_url": "/uploads/x.png", "attachmentUrl": "/uploads/x.png", "mime_type": "image/png", "mimeType": "image/png", "category": MARK, "is_wip": false, "isWip": false})),
        (format!("/incidents/{room}"), json!({"title": MARK, "description": MARK, "severity": "low"})),
        ("/albums".into(), json!({"scope_type": "channel", "scope_id": room, "name": MARK})),
        (format!("/projects/{room}/tasks"), json!({"operationId": uuid::Uuid::new_v4(), "title": MARK, "description": MARK, "status": "todo", "priority": "medium"})),
        ("/calls/sessions".into(), json!({"session_id": format!("channel:{voice}"), "channel_id": voice, "call_type": "audio-call", "max_participants": 10, "transport": "wabidb"})),
        ("/server-center/reports".into(), json!({"channelId": room, "messageId": ids[4], "reason": MARK})),
    ] {
        let (status, made) = w.call(Method::POST, &path, &owner, body).await;
        println!("seed {path}: {status} {}", made.to_string().chars().take(160).collect::<String>());
        fn collect(value: &Value, ids: &mut Vec<String>) {
            match value {
                Value::Object(map) => for (key, value) in map {
                    if key.to_lowercase().ends_with("id") { if let Some(id) = value.as_str() { ids.push(id.into()) } }
                    collect(value, ids);
                },
                Value::Array(list) => for value in list { collect(value, ids) },
                _ => {}
            }
        }
        collect(&made, &mut ids);
    }
    // The AI's own report about the room, too.
    let own = w.call(Method::POST, "/server-center/reports", &hers.key, json!({"channelId": room, "messageId": ids[4], "reason": MARK})).await;
    assert_eq!(own.0, 200, "{}", own.1);
    ids.sort();
    ids.dedup();
    let routes: Value = serde_json::from_str(include_str!("../../../../docs/audits/authz-routes.json")).unwrap();
    let mut shown = vec![];
    for phase in ["in", "out"] {
        if phase == "out" {
            for place in [&room, &voice] { w.leave(place, w.hana).await; }
        }
        let mut hits = std::collections::BTreeSet::new();
        for route in routes["routes"].as_array().unwrap() {
            let path = route["path"].as_str().unwrap();
            if !route["method"].as_str().unwrap().contains("GET") || path.contains("proxy") || path.contains("preview") || !route["source"].as_str().unwrap().contains("/api/") { continue; }
            let holes = path.matches('{').count();
            let mut fills: Vec<Vec<String>> = vec![vec![]];
            for n in 0..holes {
                // The first hole is mostly the room; try every id in each.
                let from: Vec<String> = if n == 0 && holes > 1 { ids.iter().take(ids.len()).cloned().collect() } else { ids.clone() };
                fills = fills.into_iter().flat_map(|had| from.iter().map(move |id| { let mut next = had.clone(); next.push(id.clone()); next }).collect::<Vec<_>>()).collect();
                if fills.len() > 4000 { fills.retain(|had| had[0] == room || had[0] == voice || had[0].starts_with("channel:")); }
            }
            for fill in fills {
                let mut uri = path.to_owned();
                for id in &fill {
                    let (a, b) = (uri.find('{').unwrap(), uri.find('}').unwrap());
                    uri.replace_range(a..=b, id);
                }
                for query in [format!("?scope_type=channel&scope_id={room}&scopeType=channel&scopeId={room}&channelId={room}&channel_id={room}"), String::new()] {
                    let (status, body) = w.call(Method::GET, &format!("{uri}{query}"), &hers.key, Value::Null).await;
                    let body = body.to_string();
                    let echo = ids.iter().filter(|id| !uri.contains(id.as_str()) && !query.contains(id.as_str())).any(|id| body.contains(id.as_str()));
                    if status < 300 && (body.contains(MARK) || echo) { hits.insert(format!("{path} {status} {}", body.chars().take(200).collect::<String>())); }
                }
            }
        }
        println!("== {phase}: {} hits\n{}", hits.len(), hits.iter().cloned().collect::<Vec<_>>().join("\n"));
        shown.push(hits);
    }
    assert!(shown[0].len() > 8, "the sweep finds things while they are open: {}", shown[0].len());
    assert!(shown[1].is_empty(), "{:#?}", shown[1]);
}

/// Everything an AI made itself, changed again while its keeper is timed out.
#[tokio::test]
async fn what_the_ai_of_a_timed_out_keeper_can_still_change() {
    let w = world().await;
    let room = w.room("Mixed", ChannelKind::Planning, &[w.owner, w.hana]).await;
    let hers = ai_of(&w, w.hana, "robin", &[&room]).await;
    let make = |path: String, body: Value| { let (w, key) = (&w, &hers.key); async move { let (s, v) = w.call(Method::POST, &path, key, body).await; println!("make {path} {s} {v}"); v } };
    let wiki = make(format!("/wiki/{room}/pages"), json!({"title": "a", "body": "a"})).await;
    let forum = make(format!("/forum/{room}/threads"), json!({"title": "a", "body": "a", "tags": [], "category": "x"})).await;
    let album = make("/albums".into(), json!({"scope_type": "channel", "scope_id": room, "name": "a"})).await;
    let incident = make(format!("/incidents/{room}"), json!({"title": "a", "description": "a", "severity": "low"})).await;
    let card = make(format!("/projects/{room}/tasks"), json!({"operationId": uuid::Uuid::new_v4(), "title": "a", "description": "a", "status": "todo", "priority": "medium"})).await;
    let list = w.state.get_blacklist().await.unwrap();
    list.restrict_channel(&room, w.hana as i64, "test", Some(chrono::Utc::now().timestamp() as u64 + 600)).await.unwrap();
    let id = |v: &Value, keys: &[&str]| keys.iter().find_map(|k| v[*k].as_str().or(v["album"][*k].as_str()).or(v["incident"][*k].as_str()).or(v["page"][*k].as_str())).unwrap_or("none").to_owned();
    let (page, thread, album, incident, card) = (id(&wiki, &["page_id", "pageId", "id"]), id(&forum, &["thread_id", "threadId"]), id(&album, &["album_id", "id"]), id(&incident, &["incident_id", "incidentId", "id"]), id(&card, &["taskId", "task_id", "id"]));
    for (method, path, body) in [
        (Method::PUT, format!("/wiki/{room}/pages/{page}"), json!({"title": "b", "body": "b", "expectedUpdatedAtMicros": wiki["updatedAtMicros"]})),
        (Method::PUT, format!("/incidents/{room}/{incident}"), json!({"title": "b"})),
        (Method::POST, format!("/incidents/{room}/{incident}/resolve"), json!({})),
        (Method::POST, format!("/forum/{room}/threads/{thread}/posts"), json!({"body": "b"})),
        (Method::PUT, format!("/projects/{room}/tasks/{card}"), json!({"title": "b", "description": "b", "status": "todo", "priority": "medium", "expectedRevision": 1})),
        (Method::POST, format!("/albums/{album}/items"), json!({"attachment_url": "/uploads/x.png", "attachment_name": "x"})),
        (Method::POST, format!("/upload/init"), json!({"channelId": room, "channel_id": room, "fileName": "a.txt", "file_name": "a.txt", "fileSize": 1, "totalSize": 1, "mimeType": "text/plain"})),
        (Method::DELETE, format!("/wiki/{room}/pages/{page}?expectedUpdatedAtMicros={}", wiki["updatedAtMicros"]), json!({})),
        (Method::DELETE, format!("/albums/{album}"), json!({})),
    ] {
        let (status, answer) = w.call(method.clone(), &path, &hers.key, body).await;
        println!("timed out: {method} {path}: {status} {answer}");
        if method != Method::DELETE { assert!(status >= 400, "{method} {path} {answer}"); }
    }
}

// ── Locks ───────────────────────────────────────────────────────────────────

/// Pause, resume, retire, approve, bans, sign-outs, ownership moves, staff and the
/// AI itself, all at once and again. A lock taken in the wrong order hangs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_hangs_when_everything_happens_at_once() {
    let w = Arc::new(world().await);
    let room = chat_room(&w, "Chat", &[w.owner, w.admin, w.moderator, w.hana, w.milo]).await;
    let bots = Arc::new([ai_of(&w, w.hana, "robin", &[&room, &w.project]).await, ai_of(&w, w.milo, "wren", &[&room, &w.project]).await]);
    let list = w.state.get_blacklist().await.unwrap();
    let all = async {
        let mut tasks = tokio::task::JoinSet::new();
        for kind in 0..11u64 {
            for lane in 0..2u64 {
                let (w, bots, room, list) = (w.clone(), bots.clone(), room.clone(), list.clone());
                tasks.spawn(async move {
                    for n in 0..25u64 {
                        let bot = &bots[((n + lane) % 2) as usize];
                        match kind {
                            0 => { pause(&w, w.owner, bot, n % 2 == 0).await; }
                            1 => { pause(&w, w.hana, &bots[0], n % 2 == 0).await; }
                            2 => { reads(&w, &bot.key, &room).await; }
                            3 => { answers(&w, bot, "robin", w.hana, &room).await; }
                            4 => { w.call(Method::POST, &format!("/wiki/{}/pages", w.project), &bot.key, json!({"title": "t", "body": "b"})).await; }
                            5 => { w.state.revoke_token_with_exp(uuid::Uuid::new_v4().to_string(), i64::MAX / 2).await.unwrap(); }
                            6 => { if n % 5 == 0 { ban(&w, w.hana).await; unban(&w, w.hana).await; } else { grant(&w, bot, &room).await; } }
                            7 => { w.call(Method::POST, &format!("/server-center/ai-accounts/{}/remove-from-room", bot.id), &w.person(w.moderator), json!({"channelId": room, "reason": "x"})).await; }
                            8 => { w.state.bot_registry.rotate(999).await.ok(); w.call(Method::GET, "/channels", &bot.key, Value::Null).await; }
                            9 => {
                                let (from, to) = if n % 2 == 0 { (w.owner, w.admin) } else { (w.admin, w.owner) };
                                post(&w, &w.person(from), "/admin/transfer-ownership", Some(stepup(&w, from, 0)), json!({"userId": to})).await;
                            }
                            _ => {
                                let (_, request) = ask(&w, w.moderator, &format!("jay{lane}x{n}")).await;
                                if request["requestId"].is_string() { let made = approve(&w, &request).await; if let Some(id) = made.1["botUserId"].as_u64() { retire(&w, w.owner, &Bot { id, key: String::new() }).await; } }
                                list.restrict_channel(&room, w.milo as i64, "x", Some(chrono::Utc::now().timestamp() as u64 + 1)).await.unwrap();
                            }
                        }
                    }
                    kind
                });
            }
        }
        while let Some(done) = tasks.join_next().await { println!("done {}", done.unwrap()); }
    };
    tokio::time::timeout(std::time::Duration::from_secs(300), all).await.expect("something hangs");
}
