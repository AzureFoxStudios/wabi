//! How long an answer with messages is: it ends at a number of bytes, and the rest can be asked for.
use axum::{body::{to_bytes, Body}, extract::ConnectInfo, http::{Request, StatusCode}};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore, projections::messages::FileAttachmentRecord};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::Server;

/// Two pages, and a message that no page is without.
const PAGE: usize = 2 * 1024 * 1024 + 100_000;

async fn room_with(s: &Server, many: usize, files: usize) -> (String, Vec<String>) {
    let hall = s.state.wdb.create_channel("hall", ChannelKind::Text, s.owner, false).await.unwrap();
    for person in [s.anna, s.ben] {
        s.state.wdb.add_channel_member(&hall, person, MemberRole::Member).await.unwrap();
    }
    let files: Vec<_> = (0..files).map(|n| FileAttachmentRecord { file_url: format!("https://example.com/{}", "a".repeat(1_000)), file_name: format!("{n}.png"), file_size: 5 }).collect();
    let mut ids = Vec::new();
    for n in 0..many {
        ids.push(s.state.wdb.send_message(&hall, s.anna, &format!("message {n}"), false, &files).await.unwrap());
    }
    (hall, ids)
}

fn ids(messages: &Value) -> Vec<String> {
    messages.as_array().unwrap().iter().map(|message| message["id"].as_str().or(message["message_id"].as_str()).unwrap().to_owned()).collect()
}

#[tokio::test]
async fn a_page_ends_at_a_number_of_bytes_and_the_rest_comes_with_the_next_ones() {
    let s = Server::start().await;
    // Half a megabyte each.
    let (hall, all) = room_with(&s, 11, 450).await;
    let mut ben = s.socket(s.ben).await;
    let (_, opened) = ben.ask("join-channel", json!(hall), &["channel-messages"]).await;
    assert!(opened["messages"].to_string().len() <= PAGE);
    assert_eq!(opened["hasMore"], true);
    let mut seen = ids(&opened["messages"]);
    assert!(seen.len() > 1 && all.ends_with(&seen), "the newest ones");
    for _ in 0..20 {
        let ask = json!({"channelId": hall, "beforeMessageId": seen[0], "limit": 50, "requestId": "one"});
        let (_, page) = ben.ask("load-history", ask, &["history-loaded", "history-error"]).await;
        assert!(page["messages"].to_string().len() <= PAGE);
        let mut older = ids(&page["messages"]);
        older.append(&mut seen);
        seen = older;
        if page["hasMore"] == false {
            break;
        }
    }
    assert_eq!(seen, all, "each one once and in order");

    let (_, around) = ben.ask("load-history", json!({"channelId": hall, "aroundMessageId": all[5], "limit": 50}), &["history-loaded", "history-error"]).await;
    assert!(ids(&around["messages"]).contains(&all[5]));
    assert_eq!((&around["hasMore"], &around["hasNewer"]), (&json!(true), &json!(true)));

    // The same over the web, forwards.
    let mut read = vec![all[0].clone()];
    for _ in 0..20 {
        let (status, page) = s.get(&format!("/messages/{hall}?after={}", read.last().unwrap()), s.ben).await;
        assert_eq!(status, StatusCode::OK, "{page}");
        assert!(page["messages"].to_string().len() <= PAGE);
        read.extend(ids(&page["messages"]));
        if page["has_more"].as_bool().or(page["hasMore"].as_bool()) == Some(false) {
            break;
        }
    }
    assert_eq!(read, all);
    let (_, latest) = s.get(&format!("/messages/{hall}"), s.ben).await;
    assert!(all.ends_with(&ids(&latest["messages"])));
}

#[tokio::test]
async fn usual_messages_fill_a_page_as_ever() {
    let s = Server::start().await;
    let (hall, all) = room_with(&s, 120, 0).await;
    let mut ben = s.socket(s.ben).await;
    let (_, opened) = ben.ask("join-channel", json!(hall), &["channel-messages"]).await;
    assert_eq!((ids(&opened["messages"]), &opened["hasMore"]), (all[70..].to_vec(), &json!(true)));
    let (_, page) = ben.ask("load-history", json!({"channelId": hall, "beforeMessageId": all[70], "limit": 100}), &["history-loaded"]).await;
    assert_eq!((ids(&page["messages"]), &page["hasMore"]), (all[..70].to_vec(), &json!(false)));
    let (_, latest) = s.get(&format!("/messages/{hall}"), s.ben).await;
    assert_eq!(ids(&latest["messages"]), all[20..]);
}

#[tokio::test]
async fn the_newest_pins_come_first_when_they_are_very_large() {
    let s = Server::start().await;
    let (hall, all) = room_with(&s, 12, 450).await;
    for id in &all {
        s.state.wdb.toggle_message_pin(id, s.owner).await.unwrap();
    }
    let mut ben = s.socket(s.ben).await;
    let (_, pins) = ben.ask("load-pins", json!({"channelId": hall}), &["pins-loaded", "pins-error"]).await;
    let pins = ids(&pins["messages"]);
    assert!(pins.len() > 3 && pins.len() < 12 && all.ends_with(&pins), "{}", pins.len());
}

/// Every browser asks for packed answers, and only the whole server packs them: so this one goes
/// through all of it.
#[tokio::test]
async fn a_large_answer_arrives_whole_when_it_is_packed() {
    let s = Server::start().await;
    let (hall, _) = room_with(&s, 3, 100).await;
    let server = wabi_server::app_router::build_app_router(s.state.clone());
    let mut lengths = Vec::new();
    for packing in ["identity", "gzip"] {
        let mut ask = Request::get(format!("/api/messages/{hall}"))
            .header("authorization", format!("Bearer {}", s.token(s.ben)))
            .header("accept-encoding", packing)
            .body(Body::empty())
            .unwrap();
        ask.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 1))));
        let answer = server.clone().oneshot(ask).await.unwrap();
        assert_eq!(answer.status(), StatusCode::OK);
        let packed = answer.headers().get("content-encoding").is_some();
        assert_eq!(packed, packing == "gzip");
        let bytes = to_bytes(answer.into_body(), PAGE).await.unwrap();
        // The last four bytes of a gzip file say how long it was before.
        lengths.push(if packed { u32::from_le_bytes(*bytes.last_chunk().unwrap()) as usize } else { bytes.len() });
    }
    assert!(lengths[0] > 250_000, "{}", lengths[0]);
    assert_eq!(lengths[0], lengths[1]);
}
