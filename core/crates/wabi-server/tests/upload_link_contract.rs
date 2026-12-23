//! Signed file links and the owner's settings for them. All accounts, rooms
//! and files are made up.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::http::StatusCode;
use private_chat_server::Server;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const SIGNED: &str = "?lk=1&le=1&lu=2&lsi=x&li=3&ls=ab";

async fn room(server: &Server) -> String {
    let id = server.state.wdb.create_channel("room", ChannelKind::Text, server.owner, false).await.unwrap();
    for user in [server.anna, server.ben] {
        server.state.wdb.add_channel_member(&id, user, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    id
}

/// The secret part of a link never gets into anything that is stored or sent
/// on, whatever an app hands in.
#[tokio::test(flavor = "multi_thread")]
async fn a_signed_address_is_never_stored_or_sent_on() {
    let server = Server::start().await;
    let room = room(&server).await;
    let mut anna = server.socket(server.anna).await;
    let mut ben = server.socket(server.ben).await;
    ben.emit("join-channel", json!(room)).await;
    ben.drain().await;
    for (address, stored) in [
        (format!("/uploads/a.png{SIGNED}"), "/uploads/a.png"),
        ("/uploads/a.png?lk=0".into(), "/uploads/a.png"),
        ("/uploads/a.png?v=2".into(), "/uploads/a.png?v=2"),
    ] {
        for files in [
            json!({"fileUrl": address, "fileName": "a.png", "fileSize": 3}),
            json!({"files": [{"fileUrl": address, "fileName": "a.png", "fileSize": 3}]}),
        ] {
            let mut message = files.clone();
            message["channelId"] = json!(room);
            message["type"] = json!("file");
            message["clientMessageId"] = json!("client-1");
            let (event, answer) = anna.ask("message", message, &["message-accepted", "message-error"]).await;
            assert_eq!(event, "message-accepted", "{answer}");
            assert_eq!(answer["clientMessageId"], "client-1");
            let id = answer["messageId"].as_str().unwrap();
            let saved = server.state.wdb.get_message_typed(id).await.unwrap().unwrap();
            assert_eq!(saved.files[0].file_url, stored);
            let (_, heard) = ben.first(&["message"]).await;
            assert_eq!(heard["message"]["clientMessageId"], "client-1");
            let shown = heard["message"]["fileUrl"].as_str().or(heard["message"]["files"][0]["fileUrl"].as_str());
            assert_eq!(shown, Some(stored), "{heard}");
        }
    }
    let signed = format!("/uploads/p.png{SIGNED}");

    let album = server.state.wdb.create_album("channel", &room, "album", server.anna).await.unwrap();
    let (status, made) = server.call("POST", &format!("/albums/{album}/items"), server.anna,
        json!({"attachment_url": signed, "attachment_name": "p.png", "attachment_size": 1})).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(made["item"]["attachment_url"], "/uploads/p.png");

    let (_, answer) = anna.ask("update-profile", json!({"profilePicture": signed, "bannerUrl": signed, "overlayUrl": signed}),
        &["profile-updated", "profile-update-failed"]).await;
    assert_eq!(server.state.wdb.get_user(server.anna).await.unwrap().unwrap().profile_picture.as_deref(), Some("/uploads/p.png"), "{answer}");
    let layout = server.state.wdb.get_user_layout(server.anna).await.unwrap().unwrap().layout_json;
    assert!(layout.contains("/uploads/p.png") && !layout.contains("lk="), "{layout}");

    let pictures = json!({"displayName": "Test", "iconUrl": signed, "bannerUrl": signed, "deskBackgroundUrl": signed,
        "deskStillUrl": "/uploads/s.png?lk=0", "launchPageFallbackEnabled": true});
    let (status, saved) = server.call("POST", "/admin/policies/frontend_app_metadata", server.owner, pictures).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let kept: Value = serde_json::from_slice(&std::fs::read(server.file("admin_policies.json")).unwrap()).unwrap();
    let kept = &kept["frontend_app_metadata"];
    assert_eq!([&kept["iconUrl"], &kept["bannerUrl"], &kept["deskBackgroundUrl"], &kept["deskStillUrl"]],
        [&json!("/uploads/p.png"), &json!("/uploads/p.png"), &json!("/uploads/p.png"), &json!("/uploads/s.png")]);
}
