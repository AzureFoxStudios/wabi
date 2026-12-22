//! Owner's answer 47: only the owner deletes a community channel, unless the
//! owner turns on "Admins may delete channels". Anything missing, unreadable
//! or malformed means only the owner, and never stops the owner.
#[path = "fixtures/owner_settings_server.rs"]
mod fixture;

use axum::http::{Method, StatusCode};
use fixture::Server;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const PATH: &str = "/admin/policies/channel_deletion";
const REFUSAL: &str = "Only the server owner can delete channels on this server";

impl Server {
    async fn room(&self, kind: ChannelKind) -> String {
        self.state.wdb.create_channel("room", kind, self.owner, false).await.unwrap()
    }
    async fn exists(&self, id: &str) -> bool {
        self.state.wdb.get_channel(id).await.unwrap().is_some()
    }
    async fn delete(&self, uid: u64, id: &str) -> (StatusCode, Value) {
        self.as_user(uid, Method::DELETE, &format!("/channels/{id}"), json!(null)).await
    }
    async fn switch(&self, uid: u64, body: Value) -> (StatusCode, Value) {
        self.as_user(uid, Method::POST, PATH, body).await
    }
}

#[tokio::test]
async fn an_admin_cannot_delete_a_channel_while_the_switch_is_unset() {
    let s = Server::new().await;
    let room = s.room(ChannelKind::Text).await;
    for admin in [s.admin, s.config_admin] {
        let (status, body) = s.delete(admin, &room).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "an admin deleted a channel: {body}");
        assert_eq!(body["error"], REFUSAL);
    }
    for other in [s.moderator, s.member] {
        let (status, _) = s.delete(other, &room).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    assert!(s.exists(&room).await);
    let (status, body) = s.delete(s.owner, &room).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!s.exists(&room).await);
}

#[tokio::test]
async fn a_missing_corrupt_or_malformed_policy_file_keeps_deletion_owner_only() {
    let s = Server::new().await;
    for file in [
        None,
        Some("not json"),
        Some("[]"),
        Some(r#"{"channel_deletion":true}"#),
        Some(r#"{"channel_deletion":{}}"#),
        Some(r#"{"channel_deletion":{"adminsMayDelete":"yes"}}"#),
        Some(r#"{"channel_deletion":{"adminsMayDelete":1}}"#),
        Some(r#"{"channel_deletion":{"adminsMayDelete":false}}"#),
    ] {
        match file {
            Some(text) => std::fs::write(s.policies(), text).unwrap(),
            None => assert!(!s.policies().exists()),
        }
        let room = s.room(ChannelKind::Text).await;
        let (status, body) = s.delete(s.admin, &room).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{file:?}: {body}");
        assert!(s.exists(&room).await);
        let (status, body) = s.delete(s.owner, &room).await;
        assert_eq!(status, StatusCode::OK, "{file:?} stopped the owner: {body}");
        assert!(!s.exists(&room).await);
    }
    // A folder in its place cannot be read at all.
    std::fs::remove_file(s.policies()).unwrap();
    std::fs::create_dir(s.policies()).unwrap();
    let room = s.room(ChannelKind::Text).await;
    assert_eq!(s.delete(s.admin, &room).await.0, StatusCode::FORBIDDEN);
    assert_eq!(s.delete(s.owner, &room).await.0, StatusCode::OK);
}

#[tokio::test]
async fn only_the_owner_turns_the_switch_and_no_password_is_asked() {
    let s = Server::new().await;
    for body in [json!({"adminsMayDelete": true}), json!({"adminsMayDelete": false}), json!("garbage")] {
        for uid in [s.admin, s.config_admin, s.moderator, s.member] {
            let (status, reply) = s.switch(uid, body.clone()).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}: {reply}");
        }
    }
    assert!(!s.policies().exists(), "a refused change wrote the file");
    let (status, body) = s.as_user(s.admin, Method::GET, PATH, json!(null)).await;
    assert_eq!((status, &body["config"]["adminsMayDelete"]), (StatusCode::OK, &json!(false)), "{body}");
    for body in [json!({"adminsMayDelete": true, "extra": 1}), json!({"adminsMayDelete": "true"}), json!({})] {
        let (status, reply) = s.switch(s.owner, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {reply}");
    }

    let (status, body) = s.switch(s.owner, json!({"adminsMayDelete": true})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let stored: Value = serde_json::from_slice(&std::fs::read(s.policies()).unwrap()).unwrap();
    assert_eq!(stored["channel_deletion"]["changedBy"], json!(s.owner));
    let room = s.room(ChannelKind::Text).await;
    let (status, body) = s.delete(s.admin, &room).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for other in [s.moderator, s.member] {
        let room = s.room(ChannelKind::Text).await;
        assert_eq!(s.delete(other, &room).await.0, StatusCode::UNAUTHORIZED);
        assert!(s.exists(&room).await);
    }

    let (status, body) = s.switch(s.owner, json!({"adminsMayDelete": false})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let room = s.room(ChannelKind::Text).await;
    assert_eq!(s.delete(s.admin, &room).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn a_folder_and_a_voice_room_with_breakouts_follow_the_same_rule() {
    let s = Server::new().await;
    let folder = s.room(ChannelKind::Category).await;
    let child = s.room(ChannelKind::Text).await;
    s.state.wdb.update_channel(&child, &json!({"parent_id": folder}), s.owner).await.unwrap();
    let voice = s.room(ChannelKind::Voice).await;
    let breakout = s.room(ChannelKind::Voice).await;
    s.state.wdb.update_channel(&breakout, &json!({"parent_id": voice}), s.owner).await.unwrap();
    for path in [folder.clone(), format!("{folder}?preserve_children=true"), voice.clone(), format!("{voice}?preserve_children=true")] {
        let (status, body) = s.delete(s.admin, &path).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(REFUSAL)), "{path}: {body}");
    }
    for (id, parent) in [(&folder, None), (&child, Some(&folder)), (&voice, None), (&breakout, Some(&voice))] {
        let row = s.state.wdb.get_channel(id).await.unwrap().expect("a refused delete removed a room");
        assert_eq!(row.parent_id.as_ref(), parent, "a refused delete moved a room");
    }
    // The owner keeps the children, and an admin may once the switch is on.
    let (status, body) = s.delete(s.owner, &format!("{folder}?preserve_children=true")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(s.exists(&child).await);
    s.switch(s.owner, json!({"adminsMayDelete": true})).await;
    let (status, body) = s.delete(s.admin, &format!("{voice}?preserve_children=true")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "breakouts still cannot be kept: {body}");
    let (status, body) = s.delete(s.admin, &voice).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!s.exists(&breakout).await);
}

/// Once the owner has the answer "off", no delete by an admin happens any
/// more: one that was let in before has finished, one after is refused.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_admin_delete_lands_after_the_owner_was_told_it_is_off() {
    let s = std::sync::Arc::new(Server::new().await);
    for round in 0..6 {
        assert_eq!(s.switch(s.owner, json!({"adminsMayDelete": true})).await.0, StatusCode::OK);
        let mut rooms = vec![];
        for _ in 0..8 {
            rooms.push(s.room(ChannelKind::Text).await);
        }
        let deletes: Vec<_> = rooms
            .iter()
            .cloned()
            .map(|room| {
                let s = s.clone();
                tokio::spawn(async move { s.delete(s.admin, &room).await.0 })
            })
            .collect();
        tokio::time::sleep(std::time::Duration::from_millis(round * 3)).await;
        assert_eq!(s.switch(s.owner, json!({"adminsMayDelete": false})).await.0, StatusCode::OK);
        let mut left = vec![];
        for room in &rooms {
            left.push(s.exists(room).await);
        }
        for ((room, delete), was_left) in rooms.iter().zip(deletes).zip(left) {
            let status = delete.await.unwrap();
            assert_eq!(s.exists(room).await, was_left, "a room went after the owner was told it is off ({status})");
        }
    }
}

/// The order itself, without luck: a delete that was let in still holds the
/// room lock, so the owner's "off" waits for it.
#[tokio::test]
async fn switching_off_waits_for_a_delete_that_was_let_in() {
    let s = std::sync::Arc::new(Server::new().await);
    s.switch(s.owner, json!({"adminsMayDelete": true})).await;
    let running = s.state.membership_gate.clone().write_owned().await;
    let off = {
        let s = s.clone();
        tokio::spawn(async move { s.switch(s.owner, json!({"adminsMayDelete": false})).await.0 })
    };
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!off.is_finished(), "the owner was told \"off\" while a delete was still running");
    drop(running);
    let status = tokio::time::timeout(std::time::Duration::from_secs(5), off).await.unwrap().unwrap();
    assert_eq!(status, StatusCode::OK);
}

#[path = "fixtures/polling_socket.rs"]
mod polling_socket;

/// Breakout rooms are closed by staff, which deletes them. A channel placed
/// under one of them would lose its parent and with it every reader, so that
/// close is refused until the channel is out.
#[tokio::test]
async fn closing_breakouts_never_strands_another_channel() {
    let s = Server::new().await;
    let (main, target) = (s.room(ChannelKind::Voice).await, s.room(ChannelKind::Voice).await);
    for room in [&main, &target] {
        for user in [s.owner, s.admin, s.member] {
            s.state.wdb.add_channel_member(room, user, wabidb::domain::MemberRole::Member).await.unwrap();
        }
    }
    let token = s.bearer(s.admin).replace("Bearer ", "");
    let mut admin = polling_socket::Client::connect(&s.app, &token).await;
    admin.emit("create-breakout-rooms", json!({"parentChannelId": main, "roomCount": 1})).await;
    let made = admin.event("breakout-rooms-created").await;
    let breakout = made["rooms"][0]["id"].as_str().unwrap().to_owned();
    admin.emit("update-channel-settings", json!({"channelId": target, "settings": {"parentId": breakout}})).await;
    for _ in 0..50 {
        if s.state.wdb.get_channel(&target).await.unwrap().unwrap().parent_id.as_ref() == Some(&breakout) { break; }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(s.state.wdb.get_channel(&target).await.unwrap().unwrap().parent_id, Some(breakout.clone()));

    admin.emit("close-breakout-rooms", json!({"parentChannelId": main})).await;
    let error = admin.event("breakout-rooms-error").await;
    assert!(error["error"].as_str().unwrap().contains("Move it out first"), "{error}");
    assert!(s.exists(&breakout).await);
    assert!(wabi_server::channel_access::require_access(&s.state, s.owner as i64, &target).await.is_ok());

    s.state.wdb.update_channel(&target, &json!({"parent_id": null}), s.owner).await.unwrap();
    admin.emit("close-breakout-rooms", json!({"parentChannelId": main})).await;
    admin.event("breakout-rooms-closed").await;
    assert!(!s.exists(&breakout).await);
    assert!(wabi_server::channel_access::require_access(&s.state, s.member as i64, &target).await.is_ok());
}
