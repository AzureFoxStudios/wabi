//! Some events end with a step that waits for the membership gate. A ban holds
//! that gate and then asks for the sign-ins. An event that still held its own
//! check of the sign-in would stop the ban, and with it the whole server, for
//! good. Made-up accounts on throwaway servers.
use axum::http::StatusCode;
use serde_json::json;
use std::time::Duration;
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
use private_chat_server::Server;

/// Somebody waits for the gate as a writer, and the test holds a reader. Is the
/// store of sign-ins free for a sign-out meanwhile?
async fn a_sign_out_goes_through(s: &Server) -> bool {
    tokio::time::timeout(Duration::from_secs(10), async {
        while s.state.membership_gate.try_read().is_ok() { tokio::time::sleep(Duration::from_micros(200)).await; }
    }).await.expect("the last step never asked for the gate");
    tokio::time::timeout(Duration::from_secs(3), s.state.revocations.write()).await.is_ok()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_role_picked_by_reaction_does_not_hold_up_a_sign_out() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("roles", ChannelKind::Text, s.owner, false).await.unwrap();
    s.state.wdb.add_channel_member(&room, s.anna, MemberRole::Member).await.unwrap();
    let message = s.state.wdb.send_message(&room, s.owner, "pick a role", false, &[]).await.unwrap();
    let roles = json!({"expectedRevision": 0, "roles": [{"id": "community-reader", "name": "Reader", "selfAssignable": true}], "channelRoles": {}});
    let (status, body) = s.call("PUT", "/server-center/community-roles", s.owner, roles).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let rules = json!({"channelId": room, "rules": [{"emojiId": "1F34C", "roleId": "community-reader"}]});
    let (status, body) = s.call("PUT", &format!("/server-center/reaction-roles/{message}"), s.owner, rules).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let mut anna = s.socket(s.anna).await;
    for event in ["add-emoji-reaction", "remove-emoji-reaction"] {
        let reader = s.state.membership_gate.clone().read_owned().await;
        anna.emit(event, json!({"channelId": room, "messageId": message, "emojiId": "1F34C"})).await;
        let free = a_sign_out_goes_through(&s).await;
        drop(reader);
        assert!(free, "{event} kept its sign-in check while it waited for the membership gate");
        let (_, answer) = anna.first(&["reaction-role-changed"]).await;
        assert!(answer["error"].is_null(), "{event}: {answer}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn erasing_a_big_chat_does_not_hold_up_a_sign_out() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.bot).await;
    for n in 0..400 { s.state.wdb.create_wiki_page(&dm, &format!("p{n}"), "b", s.anna, "", "", 0).await.unwrap(); }
    let mut anna = s.socket(s.anna).await;
    let (event, answer) = anna.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(event, "dm-deleted", "{answer}");
    let reader = s.state.membership_gate.clone().read_owned().await;
    assert!(s.state.wdb.get_channel(&dm).await.unwrap().is_some(), "the erase was over too soon to tell");
    let free = a_sign_out_goes_through(&s).await;
    drop(reader);
    assert!(free, "the erase kept the sign-in check of the person who deleted the chat");
    tokio::time::timeout(Duration::from_secs(30), async {
        while s.state.wdb.get_channel(&dm).await.unwrap().is_some() { tokio::time::sleep(Duration::from_millis(5)).await; }
    }).await.expect("the chat was never erased");
}
