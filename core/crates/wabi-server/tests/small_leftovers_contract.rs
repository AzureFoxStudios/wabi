//! The small repairs of `docs/audits/2026-12-24-small-leftovers.md`, each with what it closed.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::{net::SocketAddr, sync::Arc, time::Duration};

use axum::{body::Body, extract::ConnectInfo, http::{Method, Request}};
use member_ai_world::{guardrail_world::config, socket_client::Client, *};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    nodes::{JoinNodeRequest, NodeCapability, NodeReachability},
    state::AppState,
};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// identity-fields#2: a sign-in made before a rename carries the old name, which
/// somebody else may have taken since.
#[tokio::test]
async fn what_somebody_writes_after_a_rename_goes_under_their_name_of_today() {
    let w = world().await;
    let room = chat_room(&w, "lounge", &[w.owner, w.hana, w.milo]).await;
    let app = with_sockets(&w);
    let old = Client::connect(&app, &w.person(w.hana)).await;
    let mut reader = Client::connect(&app, &w.person(w.owner)).await;
    for client in [&old, &reader] {
        client.emit("join-channel", json!(room)).await;
    }
    let before = w.person(w.hana);
    let rename = async |who: &str, name: &str| w.call(Method::PUT, "/user/settings", who, json!({"displayName": name})).await;
    assert_eq!(rename(&before, "hana-the-second").await.0, 200);
    assert_eq!(rename(&w.person(w.milo), "hana").await.0, 200, "the name is free again");

    old.emit("typing", json!({"channelId": room})).await;
    assert_eq!(reader.event("typing").await["usernames"], json!(["hana-the-second"]));
    old.emit("message", json!({"channelId": room, "text": "over the old connection", "type": "text", "clientMessageId": "c1"})).await;
    let shown = reader.event("message").await;
    assert_eq!(shown["message"]["user"], "hana-the-second", "{shown}");

    old.emit("call-initiate", json!({"targetUserId": format!("user-{}", w.owner), "requestId": "c"})).await;
    let ring = reader.event("call-incoming").await;
    assert!(ring.to_string().contains("hana-the-second"), "{ring}");

    // And with the old token over HTTP: what staff read about who reported it.
    let message = w.state.wdb.send_message(&room, w.owner, "hello", false, &[]).await.unwrap();
    let report = json!({"channelId": room, "messageId": message, "reason": "other"});
    let (status, made) = w.call(Method::POST, "/server-center/reports", &before, report).await;
    assert_eq!(status, 200, "{made}");
    let (_, list) = w.call(Method::GET, "/server-center/reports", &w.person(w.owner), Value::Null).await;
    assert_eq!(list["reports"][0]["reporterUsername"], "hana-the-second", "{list}");
}

/// guest-reach#8: an account number the operator wrote down before anybody had it.
#[tokio::test]
async fn a_guest_who_gets_a_configured_admins_number_is_no_admin() {
    let dir = tempfile::tempdir().unwrap();
    // Find out which numbers the next accounts get, then start again with them configured.
    let (guest, person) = {
        let probe = tempfile::tempdir().unwrap();
        let state = AppState::new(config(probe.path())).await.unwrap();
        (state.wdb.create_user("visitor", None, "").await.unwrap(), state.wdb.create_user("person", None, "hash").await.unwrap())
    };
    let mut settings = config(dir.path());
    settings.admin_user_ids = vec![guest as i64, person as i64];
    let state = Arc::new(AppState::new(settings).await.unwrap());
    assert_eq!(state.wdb.create_user("visitor", None, "").await.unwrap(), guest);
    assert_eq!(state.wdb.create_user("person", None, "hash").await.unwrap(), person);
    assert!(!state.is_admin(guest as i64).await);
    assert_eq!(state.staff_rank(guest as i64).await, Some(0));
    assert!(state.is_admin(person as i64).await, "a registered account still is");
    assert_eq!(state.staff_rank(person as i64).await, Some(2));
}

/// unauthenticated#4: with a bad invitation nobody learns which names are taken.
#[tokio::test]
async fn a_bad_invitation_does_not_tell_which_names_exist() {
    let w = world().await;
    let invite_only = json!({"mode": "invite", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false});
    assert_eq!(w.proven(Method::POST, "/admin/policies/auth_policy", invite_only).await.0, 200);
    let register = async |name: &str, token: &str| {
        let body = json!({"username": name, "password": "password123", "inviteToken": token});
        let request = Request::post("/auth/register").header("content-type", "application/json")
            .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 42001)))).body(Body::from(body.to_string())).unwrap();
        let response = w.app.clone().oneshot(request).await.unwrap();
        let status = response.status().as_u16();
        (status, String::from_utf8(axum::body::to_bytes(response.into_body(), 65536).await.unwrap().to_vec()).unwrap())
    };
    for bad in ["zz", &"0".repeat(64)] {
        assert_eq!(register("hana", bad).await, register("nobody-has-this", bad).await, "{bad}");
    }
    // With a good one the taken name is said, and it does not cost the invitation.
    let (_, made) = w.proven(Method::POST, "/invites", json!({"expiresInHours": 1})).await;
    let good = made["token"].as_str().unwrap();
    let (_, why) = register("hana", good).await;
    assert!(why.contains("already taken"), "{why} {made}");
    assert_eq!(register("nobody-has-this", good).await.0, 200);
}

/// media#1: nobody in a timeout makes a call room, and none is made for any number of people.
#[tokio::test]
async fn nobody_in_a_timeout_makes_a_call_room_and_none_is_endless() {
    let w = world().await;
    let voice = w.room("voice", ChannelKind::Voice, &[w.hana, w.milo]).await;
    let make = async |who: u64, room: &str, most: u64| w.call(Method::POST, "/media/rooms", &w.person(who), json!({"channelId": room, "maxParticipants": most})).await;
    let until = chrono::Utc::now().timestamp() as u64 + 600;
    w.state.get_blacklist().await.unwrap().restrict_channel(&voice, w.milo as i64, "timeout", Some(until)).await.unwrap();
    assert_eq!(make(w.milo, &voice, 5).await.0, 403);
    assert!(w.state.media_registry.list_rooms().await.is_empty());
    let (status, made) = make(w.hana, &voice, u32::MAX as u64).await;
    assert_eq!((status, &made["room"]["maxParticipants"]), (200, &json!(1000)), "{made}");
}

async fn relay(w: &World, name: &str) -> String {
    let token = w.state.node_registry.create_pairing_token(name.into(), vec![NodeCapability::MediaRelay], Duration::from_secs(300)).await.unwrap().token;
    let node = w.state.node_registry.join_with_token(JoinNodeRequest {
        token, display_name: name.into(), public_key: "k".into(), reachability: NodeReachability::OutboundOnly, endpoint: None,
    }).await.unwrap();
    node.node.node_id
}

/// nodes#1: a revoked helper keeps no call room. That an advertisement on its way
/// is taken out again is tested in `src/api/nodes.rs`.
#[tokio::test]
async fn a_revoked_helper_keeps_no_room() {
    let w = world().await;
    let voice = w.room("voice", ChannelKind::Voice, &[w.hana]).await;
    let other = w.room("other", ChannelKind::Voice, &[w.hana]).await;
    let (bad, good) = (relay(&w, "bad").await, relay(&w, "good").await);
    let rooms = &w.state.media_registry;
    let (one, two) = (rooms.create_room(voice, 5).await.unwrap().room_id, rooms.create_room(other, 5).await.unwrap().room_id);
    for (room, node) in [(&one, &bad), (&two, &good)] {
        rooms.assign_room(room, node, Some("wss://relay.invalid".into())).await.unwrap();
    }
    assert_eq!(w.call(Method::POST, &format!("/nodes/{bad}/revoke"), &w.person(w.owner), json!({})).await.0, 200);
    let (freed, kept) = (rooms.get_room(&one).await.unwrap(), rooms.get_room(&two).await.unwrap());
    assert_eq!((freed.assigned_node_id, freed.sfu_endpoint, json!(freed.status)), (None, None, json!("pending")));
    assert_eq!(kept.assigned_node_id, Some(good), "another helper's room stays");
    // A room that landed on the revoked helper all the same is given back when it is asked for.
    rooms.assign_room(&one, &bad, None).await.unwrap();
    let body = json!({"channelId": freed.channel_id, "maxParticipants": 5});
    let (status, asked) = w.call(Method::POST, "/media/rooms", &w.person(w.hana), body).await;
    assert_eq!(status, 200, "{asked}");
    assert_ne!(asked["room"]["assignedNodeId"], json!(bad), "{asked}");
}

/// payments-2#1: the log names who lifted the block, not the person it was on.
#[tokio::test]
async fn lifting_a_payment_block_is_recorded_under_the_admin() {
    let w = world().await;
    for path in ["/payments/user-blocks", "/admin/payments/blocks"] {
        let admin = w.person(w.admin);
        assert_eq!(w.call(Method::POST, path, &admin, json!({"userId": w.hana})).await.0, 200, "{path}");
        assert_eq!(w.call(Method::DELETE, &format!("{path}/{}", w.hana), &admin, Value::Null).await.0, 200, "{path}");
        let seq = w.state.wdb.engine().projection_state().applied_commit_seq();
        let index = w.state.wdb.engine().data_dir().join("global/commit-index");
        let last = wabidb::commit_index::batcher::read_all_entries(&index).unwrap().into_iter().find(|entry| entry.commit_seq == seq).unwrap();
        assert_eq!(last.caller_user_id, w.admin, "{path}");
    }
}

/// policy-bypass#6: what is said in a breakout of a Live room is not kept either.
#[tokio::test]
async fn breakout_rooms_keep_chat_as_long_as_their_voice_room() {
    let w = world().await;
    let app = with_sockets(&w);
    let mut admin = Client::connect(&app, &w.person(w.admin)).await;
    for kept in ["live", "7d", "forever"] {
        let voice = w.room(&format!("voice-{kept}"), ChannelKind::Voice, &[w.admin, w.hana]).await;
        assert_eq!(w.call(Method::PUT, &format!("/channels/{voice}/retention"), &w.person(w.admin), json!({"retention": kept})).await.0, 200);
        admin.emit("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 2})).await;
        let made = admin.event("breakout-rooms-created").await;
        for room in made["rooms"].as_array().unwrap() {
            let room = room["id"].as_str().unwrap();
            let (_, said) = w.call(Method::GET, &format!("/channels/{room}/retention"), &w.person(w.hana), Value::Null).await;
            assert_eq!(said["epochs"].as_array().unwrap().last().unwrap()["label"], kept, "{said}");
            let (status, _) = w.call(Method::POST, "/messages", &w.person(w.hana), json!({"channel_id": room, "content": "between us"})).await;
            assert_eq!(status, 200);
            assert_eq!(w.state.wdb.list_messages(room, 10).await.unwrap().is_empty(), kept == "live", "{kept}");
        }
        // A later change reaches the open ones, and closing leaves no rule behind.
        assert_eq!(w.call(Method::PUT, &format!("/channels/{voice}/retention"), &w.person(w.admin), json!({"retention": "1h"})).await.0, 200);
        let rules = || std::fs::read_to_string(w.file("channel_retention.json")).unwrap();
        for room in made["rooms"].as_array().unwrap() {
            let room = room["id"].as_str().unwrap();
            let (_, said) = w.call(Method::GET, &format!("/channels/{room}/retention"), &w.person(w.hana), Value::Null).await;
            assert_eq!(said["epochs"].as_array().unwrap().last().unwrap()["label"], "1h", "{said}");
            assert!(rules().contains(&format!("\"{room}\"")));
        }
        admin.emit("close-breakout-rooms", json!({"parentChannelId": voice})).await;
        admin.event("breakout-rooms-closed").await;
        for room in made["rooms"].as_array().unwrap() {
            assert!(!rules().contains(&format!("\"{}\"", room["id"].as_str().unwrap())), "{}", rules());
        }
    }
}

/// A voice room from before exact rules keeps chat for a day, whatever new rooms do.
#[tokio::test]
async fn breakouts_of_an_old_voice_room_keep_what_it_keeps() {
    let w = world().await;
    let policy = json!({"analyticsMode": "off", "defaultRetention": "forever", "externalProcessing": "none", "privateContentAutomation": false, "reportEvidencePreservation": "explicit_report"});
    assert_eq!(w.proven(Method::PUT, "/server-center/privacy", policy).await.0, 200);
    let app = with_sockets(&w);
    let mut admin = Client::connect(&app, &w.person(w.admin)).await;
    let voice = w.room("old", ChannelKind::Voice, &[w.admin]).await;
    admin.emit("create-breakout-rooms", json!({"parentChannelId": voice, "roomCount": 1})).await;
    let made = admin.event("breakout-rooms-created").await;
    let room = made["rooms"][0]["id"].as_str().unwrap();
    let (_, said) = w.call(Method::GET, &format!("/channels/{room}/retention"), &w.person(w.admin), Value::Null).await;
    assert_eq!(said["epochs"].as_array().unwrap().last().unwrap()["label"], "24h", "{said}");
}

/// Which direct calls run is kept per process, by account number, and these numbers are the
/// same in every throwaway server: the two tests below would end each other's calls.
static ONE_CALL_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// sio-media-reactions-signaling-1#1: after a direct call the other side's device
/// hears nothing more, also when somebody joins the media room again.
#[tokio::test]
async fn an_ended_direct_call_leaves_no_device_in_its_media_room() {
    let _alone = ONE_CALL_AT_A_TIME.lock().await;
    let w = world().await;
    let app = with_sockets(&w);
    let (mut hana, mut milo) = (Client::connect(&app, &w.person(w.hana)).await, Client::connect(&app, &w.person(w.milo)).await);
    let (a, b) = (format!("user-{}", w.hana), format!("user-{}", w.milo));
    let mut pair = [a.clone(), b.clone()];
    pair.sort();
    let session = format!("dm:{}:{}", pair[0], pair[1]);
    let join = json!({"sessionId": session, "requestId": "r"});
    let sound = |n: u64| json!({"sessionId": session, "kind": "audio", "seq": n, "data": "AAAA"});

    hana.emit("call-initiate", json!({"targetUserId": b, "requestId": "c"})).await;
    hana.event("call-ringing").await;
    milo.event("call-incoming").await;
    milo.emit("call-answer", json!({"callerId": a})).await;
    hana.event("call-accepted").await;
    for client in [&mut hana, &mut milo] {
        client.emit("join-wabidb-call", join.clone()).await;
        client.settle().await;
    }
    hana.emit("wabidb-media", sound(5)).await;
    assert_eq!(milo.event("wabidb-media").await["seq"], 5, "during the call it arrives");

    hana.emit("call-end", json!({"participants": [b]})).await;
    milo.event("call-ended").await;
    hana.emit("join-wabidb-call", join.clone()).await;
    hana.settle().await;
    hana.emit("wabidb-media", sound(6)).await;
    hana.settle().await;
    assert!(!milo.saw("wabidb-media").await, "{:?}", milo.events);

    // Taking a call back ends it as well.
    milo.emit("join-wabidb-call", join.clone()).await;
    milo.settle().await;
    hana.emit("call-initiate", json!({"targetUserId": b, "requestId": "c2"})).await;
    hana.event("call-ringing").await;
    hana.emit("call-cancel", json!({"targetUserId": b})).await;
    milo.event("call-cancelled").await;
    hana.emit("join-wabidb-call", join).await;
    hana.settle().await;
    hana.emit("wabidb-media", sound(7)).await;
    hana.settle().await;
    assert!(!milo.saw("wabidb-media").await, "{:?}", milo.events);
}

/// Somebody on a call presses "call" on their other device. The app at the other end
/// answers "busy" by itself, and the call that runs goes on.
#[tokio::test]
async fn a_second_device_that_hears_busy_does_not_end_the_running_call() {
    let _alone = ONE_CALL_AT_A_TIME.lock().await;
    let w = world().await;
    let app = with_sockets(&w);
    let (mut hana, mut phone) = (Client::connect(&app, &w.person(w.hana)).await, Client::connect(&app, &w.person(w.hana)).await);
    let mut milo = Client::connect(&app, &w.person(w.milo)).await;
    let (a, b) = (format!("user-{}", w.hana), format!("user-{}", w.milo));
    let mut pair = [a.clone(), b.clone()];
    pair.sort();
    let session = format!("dm:{}:{}", pair[0], pair[1]);
    hana.emit("call-initiate", json!({"targetUserId": b, "requestId": "c"})).await;
    milo.event("call-incoming").await;
    milo.emit("call-answer", json!({"callerId": a})).await;
    hana.event("call-accepted").await;
    for client in [&mut hana, &mut milo] {
        client.emit("join-wabidb-call", json!({"sessionId": session, "requestId": "r"})).await;
        client.settle().await;
    }
    phone.emit("call-initiate", json!({"targetUserId": b, "requestId": "p"})).await;
    milo.event("call-incoming").await;
    milo.emit("call-reject", json!({"callerId": a, "reason": "busy"})).await;
    assert_eq!(phone.event("call-rejected").await["reason"], "busy");
    hana.settle().await;
    assert!(!hana.saw("call-rejected").await, "the device in the call would hang up");
    for (n, from_hana) in [(5, true), (6, false)] {
        let (from, to) = if from_hana { (&mut hana, &mut milo) } else { (&mut milo, &mut hana) };
        from.emit("wabidb-media", json!({"sessionId": session, "kind": "audio", "seq": n, "data": "AAAA"})).await;
        to.settle().await;
        assert!(to.saw("wabidb-media").await, "the call went silent");
    }
    // A real "no" to the call still ends it.
    milo.emit("call-reject", json!({"callerId": a})).await;
    hana.event("call-rejected").await;
}

/// bot-reach#5: pictures a bot adds to the whole server's emoji count like its other files.
#[tokio::test]
async fn emoji_from_a_bot_count_for_its_write_limit() {
    let w = world().await;
    w.limits(100, 2).await;
    let bot = w.bot("drawer", &[]).await;
    let add = async |who: &str, name: &str| {
        let mut body = format!("--B\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n{name}\r\n--B\r\nContent-Disposition: form-data; name=\"file\"; filename=\"e.png\"\r\nContent-Type: image/png\r\n\r\n").into_bytes();
        body.extend_from_slice(b"\x89PNG\r\n\x1a\n0000000000000000\r\n--B--\r\n");
        let request = Request::post("/emoji/upload").header("authorization", who).header("content-type", "multipart/form-data; boundary=B").body(Body::from(body)).unwrap();
        w.app.clone().oneshot(request).await.unwrap().status().as_u16()
    };
    let mut answers = vec![];
    for name in ["one", "two", "three"] {
        answers.push(add(&bot.key, name).await);
    }
    assert_eq!(answers, [200, 200, 429]);
    assert_eq!(w.state.wdb.get_emotes().await.unwrap().len(), 2);
    for name in ["four", "five", "six"] {
        assert_eq!(add(&w.person(w.hana), name).await, 200, "a person is not held to it");
    }
}

/// node-secrets#2: something on the local network that calls itself a helper is
/// not listed as one. Where the machine has no multicast this passes either way.
#[tokio::test(flavor = "multi_thread")]
async fn only_paired_helpers_are_listed_on_the_local_network() {
    let w = world().await;
    let _stranger = wabi_server::mdns::register_wabi_helper("127.0.0.1:4555".parse().unwrap(), "stranger", &[NodeCapability::MediaRelay]);
    tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    let (status, list) = w.call(Method::GET, "/lan/discover", &w.person(w.hana), Value::Null).await;
    assert_eq!((status, &list["count"]), (200, &json!(0)), "{list}");
}

