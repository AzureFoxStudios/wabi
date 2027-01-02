//! The owner's open window hears of every change in the table of AIs (`api/ai_list.rs`), and
//! nobody else does. One test only: the signal is one for the process (`ai_news.rs`), so another
//! test beside it would make this one pass.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use std::time::Duration;
use wabi_server::ai_connections::{now, Approval};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const NEWS: &str = "ai-list-changed";
const ORIGIN: &str = "https://wabi.example";

/// How often this window was told, after everything that already happened was sent.
async fn told(window: &mut socket_client::Client) -> usize {
    tokio::time::sleep(Duration::from_millis(1_300)).await;
    window.settle().await;
    let news = window.events.iter().filter(|event| event[0] == NEWS).count();
    window.events.clear();
    news
}

async fn ok(what: &str, answer: impl std::future::Future<Output = (u16, Value)>) -> Value {
    let (status, answer) = answer.await;
    assert_eq!(status, 200, "{what}: {answer}");
    answer
}

#[tokio::test]
async fn the_owners_window_hears_of_every_change_and_nobody_elses_does() {
    let w = world().await;
    let own = w.bot("helper", &[&w.project]).await;
    let news_room = w.room("news", ChannelKind::Announcement, &[w.hana]).await;
    let app = with_sockets(&w);
    let (mut owner, mut hana) = (socket(&w, &app, w.owner).await, socket(&w, &app, w.hana).await);
    let (as_owner, as_hana) = (w.person(w.owner), w.person(w.hana));
    told(&mut owner).await;
    told(&mut hana).await;

    // Looking at the table is no news, or it would never end. Nor is a message.
    ok("the table", w.call(Method::GET, "/bot/ais", &as_owner, Value::Null)).await;
    w.state.wdb.send_message(&w.project, w.hana, "Beans are up", false, &[]).await.unwrap();
    assert_eq!(told(&mut owner).await, 0, "nothing changed");

    macro_rules! news {
        ($what:literal, $act:expr) => {{
            let answer = $act;
            assert!(told(&mut owner).await > 0, "the owner was not told: {}", $what);
            answer
        }};
    }
    let request = news!("a member asks", ok("ask", ask(&w, w.hana, "robin")).await);
    let made = news!("an approval", ok("approve", approve(&w, &request)).await);
    let hers = Bot { id: made["botUserId"].as_u64().unwrap(), key: String::new() };
    let address = news!("an address", ok("connect", post(&w, &as_hana, "/bot/member-ai/connect", None, json!({"botUserId": hers.id, "app": "claude", "origin": ORIGIN}))).await);
    let id = address["id"].as_str().unwrap().to_owned();
    let tokens = news!("an app signs in", w.state.ai_connections.open(Approval {
        connection_id: id.clone(), user_id: w.hana as i64, client: "Claude".into(), redirect_uri: String::new(), challenge: String::new(), approved_at: now(),
    }).await.unwrap());
    news!("the first use", w.state.member_ai_use.note(hers.id, "its key"));
    news!("an app signs out", w.state.ai_connections.close(&id, &tokens.access).await.unwrap());
    news!("its member pauses it", ok("pause", pause(&w, w.hana, &hers, true)).await);
    news!("their computer", ok("computer", post(&w, &as_hana, "/bot/member-ai/computer", None, json!({"origin": ORIGIN}))).await);

    let rights = async |room: &str, rights: &str| w.proven(Method::POST, "/bot/ais/rights", json!({"botUserId": own.id, "channelId": room, "rights": rights})).await;
    news!("read only", ok("read", rights(&w.project, "read")).await);
    news!("more again", ok("answer", rights(&w.project, "answer")).await);
    news!("into a room", ok("let in", rights(&news_room, "read")).await);
    news!("picked for announcements", ok("pick", rights(&news_room, "answer")).await);
    news!("out of a room", ok("out", rights(&news_room, "none")).await);
    news!("another name", ok("rename", post(&w, &as_owner, "/bot/ais/name", None, json!({"botUserId": own.id, "name": "Scout"}))).await);
    news!("its member is banned", ban(&w, w.hana).await);
    news!("the ban is lifted", unban(&w, w.hana).await);
    news!("retired", ok("retire", retire(&w, w.owner, &hers)).await);
    news!("disconnected", ok("disconnect", post(&w, &as_owner, "/bot/ais/disconnect", None, json!({"botUserId": own.id}))).await);

    // The ban may have ended the window of the first member, so another one listens as well.
    let mut milo = socket(&w, &app, w.milo).await;
    told(&mut milo).await;
    ok("ask", ask(&w, w.hana, "wren")).await;
    assert_eq!((told(&mut milo).await, told(&mut owner).await > 0), (0, true));
    assert!(hana.events.iter().all(|event| event[0] != NEWS), "{:?}", hana.events);
}
