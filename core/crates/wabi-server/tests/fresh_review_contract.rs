//! What a fresh review of the server found, each with what it closed.
use axum::{body::{to_bytes, Body}, http::{Request, StatusCode}};
use serde_json::{json, Value};
use std::{sync::Arc, time::{Duration, Instant}};
use tower::ServiceExt;
use wabi_server::{api::push::{woken_recently, PushKind}, conversation_erase};
use wabidb::{domain::{ChannelKind, MemberRole}, engine::{wabi_store::WabiStore, WabiDbEngine}};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

fn user(id: u64) -> String { format!("user-{id}") }

async fn delete(client: &mut Socket, dm: &str) {
    let (event, answer) = client.ask("delete-dm", json!({"channelId": dm}), &["dm-deleted", "dm-error"]).await;
    assert_eq!(event, "dm-deleted", "{answer}");
}

async fn open(client: &mut Socket, other: u64) -> (String, Value) {
    client.ask("create-dm", json!({"targetUserId": user(other)}), &["dm-created", "dm-error"]).await
}

async fn room(s: &Server, name: &str, kind: ChannelKind, people: &[u64]) -> String {
    let room = s.state.wdb.create_channel(name, kind, s.owner, false).await.unwrap();
    for person in people {
        s.state.wdb.add_channel_member(&room, *person, MemberRole::Member).await.unwrap();
    }
    room
}

async fn ban(s: &Server, room: &str, person: u64) {
    s.state.get_blacklist().await.unwrap().restrict_channel(room, person as i64, "banned here", None).await.unwrap();
}

// ── A file of a private chat whose closing is not saved ─────────────────────

/// The database takes no more writes, as after a full disk, while a chat is erased.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_whose_closing_was_not_saved_keeps_its_bytes() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let name = s.upload(&dm, s.ben, b"canary").await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    s.state.wdb.engine().fence_local_writer().await.unwrap();
    // The next start may write again.
    std::fs::remove_file(s.file("wabidb/writer-fenced-v1")).unwrap();
    delete(&mut ben, &dm).await;
    conversation_erase::finish_pending(&s.state).await;
    conversation_erase::finish_pending(&s.state).await;
    assert!(s.file("uploads").join(&name).exists(), "erased, and nothing says that it was closed");

    let again = s.after_a_crash().await;
    conversation_erase::finish_pending(&again.state).await;
    assert!(!again.file("uploads").join(&name).exists());
    assert!(again.state.wdb.get_channel(&dm).await.unwrap().is_none());
    again.after_a_crash().await;
}

/// The same when the database takes writes again without a restart.
#[tokio::test(flavor = "multi_thread")]
async fn a_closing_that_failed_once_is_saved_before_the_bytes_go() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let name = s.upload(&dm, s.ben, b"canary").await;
    let registry = &s.state.upload_registry;
    registry.revoke_canonical(&name, &WabiDbEngine::new_for_tests(), s.ben).await.unwrap_err();
    assert!(registry.is_revoked(&name).await && !registry.is_closed_for_good(&name, s.state.wdb.engine()));
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    delete(&mut ben, &dm).await;
    conversation_erase::finish_pending(&s.state).await;
    assert!(!s.file("uploads").join(&name).exists());
    assert!(registry.is_closed_for_good(&name, s.state.wdb.engine()));
    s.after_a_crash().await;
}

// ── Banned from a private chat ──────────────────────────────────────────────

/// Once somebody deleted a private chat and opened it again, news of it goes to accounts and
/// no longer to the room a banned person was taken out of.
#[tokio::test]
async fn somebody_banned_from_a_reopened_dm_hears_of_no_change_in_it() {
    let s = Server::start().await;
    let dm = s.dm(s.anna, s.ben).await;
    let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
    delete(&mut anna, &dm).await;
    assert_eq!(open(&mut anna, s.ben).await.0, "dm-created");
    let message = s.say(&dm, s.anna, "first").await;
    let edit = |text: &str| json!({"channelId": dm, "messageId": message, "newText": text});
    let answers = ["message-edited", "edit-error"];
    assert_eq!(anna.ask("edit-message", edit("second"), &answers).await.0, "message-edited");
    assert_eq!(ben.heard("message-edited").await.len(), 1);

    ban(&s, &dm, s.ben).await;
    assert_eq!(anna.ask("edit-message", edit("not for him"), &answers).await.0, "message-edited");
    anna.ask("add-emoji-reaction", json!({"channelId": dm, "messageId": message, "emojiId": "1F34C"}), &["emoji-reaction-added", "reaction-error"]).await;
    let heard = ben.drain().await;
    assert!(!json!(heard).to_string().contains(&message), "{heard:?}");

    // Nobody can say who is banned: nobody is told.
    let bans = s.state.blacklist.write().await.take();
    let io = s.state.socket_io().unwrap();
    wabi_server::socketio::emit_to_who_sees(&io, &s.state, &dm, i64::MAX, "message-edited", &edit("third")).await;
    *s.state.blacklist.write().await = bans;
    assert!(anna.heard("message-edited").await.is_empty());
}
