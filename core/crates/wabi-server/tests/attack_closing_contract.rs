//! Ways around repairs of the authorization audit that were still open when a
//! second reader looked. Each test says what should hold and fails while it does not.
//! Made-up accounts on throwaway servers.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;
#[cfg(all(feature = "wabi-lore", unix))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;

use std::{net::SocketAddr, sync::Arc, time::Duration};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Method, Request},
};
use futures::{SinkExt, StreamExt};
use member_ai_world::*;
use serde_json::{json, Value};
use tower::ServiceExt;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// execution-proxy#2: a name counts as "bound" also when only an external mirror
/// carries it. So a Developer mirrors anything under the name of a detached
/// project and then links that name: its history is cloned without Lore admin rights.
#[cfg(all(feature = "wabi-lore", unix))]
#[tokio::test]
async fn a_mirror_with_the_name_of_a_detached_project_does_not_open_it() {
    let w = world().await;
    let secret = w.room("secret", ChannelKind::Lore, &[w.owner]).await;
    let one = w.room("one", ChannelKind::Lore, &[w.owner, w.milo]).await;
    let two = w.room("two", ChannelKind::Lore, &[w.owner, w.milo]).await;
    let number = |room: &str| i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    role(&w, w.milo, "Developer").await;

    let (log, binary) = (w.dir.path().join("lore.log"), w.dir.path().join("lore-program"));
    fake_program::install_program(
        &binary,
        format!("#!/bin/sh\necho \"$*\" >> '{}'\ncase \"$1\" in clone) mkdir -p \"$3\" ;; esac\nexit 0\n", log.display()),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        mode: wabi_lore::LoreMode::Sidecar,
        lore_binary_path: binary,
        lore_data_dir: w.dir.path().join("lore"),
        ..Default::default()
    }));
    lore.create_repo(number(&secret), w.owner as i64, "secret").await.unwrap();
    w.state.set_lore_service(lore.clone()).await;
    let detach = format!("/addons/lore/repos/{}?mode=detach", number(&secret));
    assert_eq!(w.call(Method::DELETE, &detach, &w.person(w.owner), Value::Null).await.0, 200);

    let link = format!("/addons/lore/repos/{}/link", number(&two));
    let (status, answer) = w.call(Method::POST, &link, &w.person(w.milo), json!({"repoName": "secret"})).await;
    assert_eq!(status, 403, "the plain way is closed: {answer}");
    let mirror = format!("/addons/lore/repos/{}/external", number(&one));
    let (status, answer) = w
        .call(Method::POST, &mirror, &w.person(w.milo), json!({"name": "secret", "upstream_url": "https://example.invalid/x.git"}))
        .await;
    println!("mirror: {status} {answer}");
    let (status, answer) = w.call(Method::POST, &link, &w.person(w.milo), json!({"repoName": "secret"})).await;
    let ran = std::fs::read_to_string(&log).unwrap_or_default();
    assert!(status == 403 && !ran.contains("clone"), "a Developer cloned the detached project: {status} {answer}\n{ran}");
}

/// gap-socketio-outside-rate-limit#1: the limit on new connections looks for the
/// text `sid=`; the library ignores a `sid` it cannot read and opens a connection.
#[tokio::test]
async fn a_made_up_sid_opens_no_connection_past_the_limit() {
    let w = world().await;
    let app = wabi_server::app_router::build_app_router(w.state.clone());
    let opened = |path: &'static str| {
        let app = app.clone();
        async move {
            let mut opened = 0;
            for _ in 0..600 {
                let mut request = Request::builder().uri(path).body(Body::empty()).unwrap();
                request.extensions_mut().insert(ConnectInfo("192.0.2.7:1".parse::<SocketAddr>().unwrap()));
                let response = app.clone().oneshot(request).await.unwrap();
                if response.status() == 200 {
                    let body = axum::body::to_bytes(response.into_body(), 65536).await.unwrap();
                    opened += usize::from(body.starts_with(b"0{\"sid\""));
                }
            }
            opened
        }
    };
    let honest = opened("/socket.io/?EIO=4&transport=polling").await;
    assert!(honest < 400, "no limit at all: {honest}");
    // The last two are no `sid` to the library, so it opens a connection for them.
    for sneaky in ["&sid=x", "&sid=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "&SID=x", "&s%69d=x"] {
        let path = format!("/socket.io/?EIO=4&transport=polling{sneaky}");
        let more = opened(path.leak()).await;
        assert!(more < 200, "{more} of 600 connections were opened with {sneaky} after the limit was used up");
    }
}

/// gap-socketio-outside-rate-limit#1: sound has a limit of its own for each connection.
/// It is asked before anything else, also for somebody who is in no call.
#[tokio::test(flavor = "multi_thread")]
async fn sound_events_of_somebody_in_no_call_are_limited_too() {
    let w = world().await;
    let room = chat_room(&w, "lobby", &[w.owner, w.hana]).await;
    let private = w.room("private", ChannelKind::Voice, &[w.owner]).await;
    w.open_to_guests().await;
    let app = with_sockets(&w);
    let guest = w.guest("visitor", &room).await;
    let loud = socket_client::Client::connect(&app, &w.as_guest(guest)).await;
    // Whatever gets past the limit waits here, so that it can be counted.
    let gate = w.state.membership_gate.clone().write_owned().await;
    let tasks = || tokio::runtime::Handle::current().metrics().num_alive_tasks();
    let sound = json!({"channelId": room, "sessionId": format!("channel:{private}"), "seq": 1, "data": "x"});
    let before = tasks();
    for _ in 0..100 {
        loud.emit("wabidb-media", sound.clone()).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let hundred = tasks() - before;
    assert!(hundred >= 100, "a few sounds do not wait at the gate: {hundred}");
    let began = std::time::Instant::now();
    for _ in 0..8000 {
        loud.emit("wabidb-media", sound.clone()).await;
    }
    // 1600 at once and 800 more in a second (`call_security.rs`).
    let allowed = 1600 + (800.0 * (began.elapsed().as_secs_f64() + 1.0)) as usize;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let waiting = (tasks() - before) * 100 / hundred;
    drop(gate);
    assert!(allowed < 8000, "this machine is too slow to tell");
    assert!(waiting <= allowed, "{waiting} of 8100 sounds got past the limit of {allowed}");
}

/// The call list of REST hides who was put out of the room (`participants_now`); the
/// live `/ws` connection reads the stored list itself and still shows them.
#[tokio::test]
async fn the_live_call_list_shows_nobody_who_was_put_out_either() {
    use tokio_tungstenite::tungstenite::Message;
    let w = world().await;
    let room = w.room("talk", ChannelKind::Voice, &[w.owner, w.hana]).await;
    let id = format!("channel:{room}");
    let call = json!({"session_id": id, "channel_id": room, "call_type": "audio-call", "transport": "wabidb", "max_participants": 5});
    assert_eq!(w.call(Method::POST, "/calls/sessions", &w.person(w.owner), call).await.0, 200);
    for who in [w.owner, w.hana] {
        w.state.wdb.join_call_session(id.clone(), who, format!("user-{who}"), false).await.unwrap();
    }
    w.state.get_blacklist().await.unwrap().restrict_channel(&room, w.hana as i64, "test", None).await.unwrap();
    let present = |answer: &Value| -> Vec<u64> {
        answer["participants"].as_array().unwrap().iter().filter(|one| one["left_at_micros"].is_null()).map(|one| one["user_id"].as_u64().unwrap()).collect()
    };
    let (_, rest) = w.call(Method::GET, &format!("/calls/sessions/{id}/participants"), &w.person(w.owner), Value::Null).await;
    assert_eq!(present(&rest), [w.owner]);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/ws", listener.local_addr().unwrap());
    let app = wabi_server::app_router::build_app_router(w.state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await.unwrap();
    });
    let (mut ws, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
    let bearer = w.person(w.owner);
    for message in [
        json!({"type": "authenticate", "token": bearer.strip_prefix("Bearer ").unwrap()}),
        json!({"type": "subscribe_call", "session_id": id}),
    ] {
        ws.send(Message::Text(message.to_string().into())).await.unwrap();
    }
    let snapshot = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Message::Text(text) = ws.next().await.unwrap().unwrap() {
                let event: Value = serde_json::from_str(&text).unwrap();
                if event["type"] == "call_snapshot" {
                    break event;
                }
            }
        }
    })
    .await
    .unwrap();
    server.abort();
    assert_eq!(present(&snapshot), [w.owner], "somebody banned from the room is shown as present");
}

/// gap-name-canonicalisation#4: a rename over REST does not reach the open live
/// connection. It goes on under the old name, also when somebody else has it now.
#[tokio::test]
async fn a_rename_over_rest_changes_the_name_on_the_open_connection() {
    let w = world().await;
    let room = w.room("drawings", ChannelKind::Whiteboard, &[w.owner, w.hana, w.milo]).await;
    let board = format!("channel:{room}");
    let app = with_sockets(&w);
    let (milo, mut hana) = (socket(&w, &app, w.milo).await, socket(&w, &app, w.hana).await);
    hana.emit("whiteboard:join", json!({"boardId": board})).await;
    hana.event("whiteboard:joined").await;
    let (status, answer) = w.call(Method::PUT, "/user/settings", &w.person(w.milo), json!({"displayName": "zed"})).await;
    assert_eq!(status, 200, "{answer}");
    let (status, answer) = w.call(Method::PUT, "/user/settings", &w.person(w.admin), json!({"displayName": "milo"})).await;
    assert_eq!(status, 200, "somebody else takes the free name: {answer}");
    milo.emit("whiteboard:cursor", json!({"boardId": board, "cursor": {"x": 1, "y": 2}})).await;
    let seen = hana.event("whiteboard:cursor").await;
    assert_eq!(seen["username"], "zed", "shown under a name that belongs to somebody else: {seen}");
}
