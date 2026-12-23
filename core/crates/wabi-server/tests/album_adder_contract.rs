//! Who put an item in an album is remembered, and may take it out again.
//! Nobody else gains anything by it, and the file itself is left alone. All
//! accounts, rooms and files are made up.
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
};
use private_chat_server::Server;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower::ServiceExt;
use wabi_server::{app_router::build_app_router, upload_registry::UploadKind, upload_uses::upload_in_use_elsewhere};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
    projections::album_items::{encode_key, encode_record, AlbumItemsProjection},
};

/// Anna uploads, Ben adds her picture to the album of the owner.
struct Album {
    server: Server,
    room: String,
    id: String,
}

impl Album {
    async fn start(kind: ChannelKind) -> Self {
        let server = Server::start().await;
        let room = server.state.wdb.create_channel("pictures", kind, server.owner, false).await.unwrap();
        for user in [server.owner, server.admin, server.anna, server.ben, server.outsider, server.guest, server.bot] {
            server.state.wdb.add_channel_member(&room, user, MemberRole::Member).await.unwrap();
        }
        let id = server.state.wdb.create_album("channel", &room, "album", server.owner).await.unwrap();
        for (file, uploader) in [("anna.png", server.anna), ("ben.png", server.ben), ("guest.png", server.guest)] {
            server.state.upload_registry
                .record(file, file, Some(room.clone()), Some(uploader as i64), UploadKind::Attachment, 10)
                .await
                .unwrap();
        }
        Self { server, room, id }
    }

    fn items(&self) -> String {
        format!("/albums/{}/items", self.id)
    }

    async fn add(&self, who: u64, file: &str) -> Value {
        let body = json!({"attachmentUrl": format!("/uploads/{file}"), "attachmentName": file});
        let (status, answer) = self.server.call("POST", &self.items(), who, body).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["item"].clone()
    }

    async fn added(&self, who: u64, file: &str) -> String {
        self.add(who, file).await["id"].as_str().unwrap().to_owned()
    }

    async fn take_out(&self, who: u64, item: &str) -> (StatusCode, Value) {
        self.server.call("DELETE", &format!("{}/{item}", self.items()), who, Value::Null).await
    }

    /// Refused, with nothing written.
    async fn refused(&self, who: u64, item: &str) -> (StatusCode, Value) {
        let seq = || self.server.state.wdb.engine().projection_state().applied_commit_seq();
        let before = seq();
        let answer = self.take_out(who, item).await;
        assert!(answer.0.is_client_error(), "{answer:?}");
        assert_eq!(seq(), before, "a refusal wrote something");
        assert!(self.listed().await.contains(&item.to_owned()));
        answer
    }

    async fn listed(&self) -> Vec<String> {
        self.server.state.wdb.list_items(&self.id).await.unwrap().into_iter().map(|item| item.item_id).collect()
    }
}

#[tokio::test]
async fn an_album_item_records_who_added_it_and_keeps_it_when_removed() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    assert_eq!(server.state.wdb.list_items(&album.id).await.unwrap()[0].added_by_user_id, Some(server.ben));
    // Somebody else takes it out: it still says who added it, not who removed it.
    assert_eq!(album.take_out(server.owner, &item).await.0, StatusCode::NO_CONTENT);
    let again = album.server.after_a_crash().await;
    for state in [&server.state, &again.state] {
        let kept = AlbumItemsProjection::list_items(&state.wdb.engine().projection_state(), &album.id, true).unwrap();
        assert_eq!(kept.len(), 1);
        assert!(kept[0].is_deleted);
        assert_eq!(kept[0].added_by_user_id, Some(server.ben));
    }
}

#[tokio::test]
async fn who_added_somebody_elses_picture_can_take_it_out_again() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let answer = album.add(server.ben, "anna.png").await;
    assert_eq!((&answer["added_by"], &answer["uploaded_by"]), (&json!(server.ben), &json!(server.anna)));
    let item = answer["id"].as_str().unwrap();

    // A third member, a guest and a bot get what they got before.
    for who in [server.outsider, server.guest, server.bot] {
        let (status, body) = album.refused(who, item).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"], "Only the author or a moderator of higher rank can change this content");
    }
    assert_eq!(album.take_out(server.ben, item).await.0, StatusCode::NO_CONTENT);
    assert!(album.listed().await.is_empty());
    assert_eq!(album.take_out(server.ben, item).await.0, StatusCode::NOT_FOUND, "taking it out twice");

    // Who uploaded the file and the album's owner keep their right.
    for who in [server.anna, server.owner] {
        let item = album.added(server.ben, "anna.png").await;
        assert_eq!(album.take_out(who, &item).await.0, StatusCode::NO_CONTENT);
    }
    // Having added one item gives nothing on another.
    let theirs = album.added(server.outsider, "anna.png").await;
    album.added(server.ben, "anna.png").await;
    album.refused(server.ben, &theirs).await;
}

/// Adding does not lift staff over the rank rule, nor lower them under it.
#[tokio::test]
async fn staff_are_still_measured_against_the_uploader() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    server.state.upload_registry
        .record("owner.png", "owner.png", None, Some(server.owner as i64), UploadKind::Attachment, 10).await.unwrap();
    let owners = album.added(server.ben, "owner.png").await;
    album.refused(server.admin, &owners).await;
    let own = album.added(server.admin, "owner.png").await;
    assert_eq!(album.take_out(server.admin, &own).await.0, StatusCode::NO_CONTENT);
    let members = album.added(server.ben, "anna.png").await;
    assert_eq!(album.take_out(server.admin, &members).await.0, StatusCode::NO_CONTENT);
}

/// Stored before the adder was recorded: no `added_by`, and the old rule.
#[tokio::test]
async fn an_older_item_names_nobody_and_keeps_the_old_rule() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let item = album.added(server.ben, "anna.png").await;
    let state = server.state.wdb.engine().projection_state();
    let mut old = AlbumItemsProjection::get_item(&state, &album.id, &item).unwrap().unwrap();
    old.added_by_user_id = None;
    state.insert("album_items", encode_key(&album.id, &item), encode_record(&old), state.applied_commit_seq());

    let (_, listed) = server.get(&album.items(), server.ben).await;
    assert!(listed["items"][0].get("added_by").is_none(), "{listed}");
    assert_eq!(listed["items"][0]["uploaded_by"], server.anna);
    album.refused(server.ben, &item).await;
    assert_eq!(album.take_out(server.anna, &item).await.0, StatusCode::NO_CONTENT);
}

/// Each of these is stopped with the same words on an item they added as on
/// one whose file they uploaded, which was theirs to remove all along.
#[tokio::test]
async fn who_may_not_write_here_may_not_take_out_what_they_added_either() {
    for reason in ["left", "timeout", "channel ban", "server ban", "mute"] {
        let album = Album::start(ChannelKind::Gallery).await;
        let server = &album.server;
        for (who, file) in [(server.ben, "ben.png"), (server.guest, "guest.png")] {
            let added = album.added(who, "anna.png").await;
            let uploaded = album.added(server.owner, file).await;
            let lists = server.state.get_blacklist().await.unwrap();
            match reason {
                "left" => server.state.wdb.remove_channel_member(&album.room, who).await.unwrap(),
                "timeout" => server.restrict(&album.room, who).await,
                "channel ban" => lists.restrict_channel(&album.room, who as i64, "ban", None).await.unwrap(),
                "server ban" => lists.add_user(who as i64, "test", None).await.unwrap(),
                _ => server.state.wdb.mute_user(&album.room, server.owner, who, chrono::Utc::now().timestamp_micros() + 600_000_000).await.unwrap(),
            }
            let refusal = album.refused(who, &added).await;
            assert_eq!(refusal, album.refused(who, &uploaded).await, "{reason}, user {who}");
            assert_ne!(refusal.0, StatusCode::BAD_REQUEST, "{refusal:?}");
        }
    }
}

/// A guest who may write takes out what they added, like anybody.
#[tokio::test]
async fn a_guest_and_a_bot_take_out_only_what_they_added() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let members = album.added(server.ben, "anna.png").await;
    for who in [server.guest, server.bot] {
        let item = album.added(who, "anna.png").await;
        album.refused(who, &members).await;
        assert_eq!(album.take_out(who, &item).await.0, StatusCode::NO_CONTENT);
    }
    // Inside the limits for bots: the add used up this minute's one write.
    let policy = json!({"auth_policy": {"mode": "open", "allowGuest": true}, "bot_surface_limits": {"forumWaitAfter": 10, "writesPerMinutePerRoom": 1}});
    server.state.bot_write_budget.pass_a_minute_for_tests();
    std::fs::write(server.file("admin_policies.json"), policy.to_string()).unwrap();
    let item = album.added(server.bot, "anna.png").await;
    assert_eq!(album.refused(server.bot, &item).await.0, StatusCode::TOO_MANY_REQUESTS);
    server.state.bot_write_budget.pass_a_minute_for_tests();
    assert_eq!(album.take_out(server.bot, &item).await.0, StatusCode::NO_CONTENT);
}

/// In a private chat a bot also needs the switch of the people in it.
#[tokio::test]
async fn a_bot_needs_the_switch_of_a_private_chat_to_take_its_item_out() {
    let server = Server::start().await;
    let dm = server.dm(server.anna, server.bot).await;
    let id = server.state.wdb.create_album("dm", &dm, "album", server.anna).await.unwrap();
    let album = Album { server, room: dm, id };
    let (bot, anna) = (album.server.bot, album.server.anna);
    let switch = format!("/conversation-bot-workspace/{}", album.room);
    let allow = |allowed: bool| album.server.call("PUT", &switch, anna, json!({"allowed": allowed}));
    assert_eq!(allow(true).await.0, StatusCode::OK);
    let item = album.added(bot, "anna.png").await;
    assert_eq!(allow(false).await.0, StatusCode::OK);
    assert_eq!(album.refused(bot, &item).await.0, StatusCode::FORBIDDEN);
    assert_eq!(allow(true).await.0, StatusCode::OK);
    assert_eq!(album.take_out(bot, &item).await.0, StatusCode::NO_CONTENT);
}

/// Exactly these fields, and the adder only where the items themselves are
/// listed, which only somebody in the room can do.
#[tokio::test]
async fn the_adder_is_shown_with_the_item_and_nowhere_else() {
    let album = Album::start(ChannelKind::Gallery).await;
    let server = &album.server;
    let added = album.add(server.ben, "anna.png").await;
    let (_, listed) = server.get(&album.items(), server.outsider).await;
    assert_eq!(listed["items"], json!([added]));
    let mut fields: Vec<_> = added.as_object().unwrap().keys().map(String::as_str).collect();
    fields.sort_unstable();
    assert_eq!(fields, [
        "added_by", "album_id", "attachment_mime", "attachment_name", "attachment_size", "attachment_url",
        "caption", "created_at", "id", "sort_order", "uploaded_by",
    ]);
    let albums = format!("/albums?scopeType=channel&scopeId={}", album.room);
    for path in [albums.clone(), format!("/albums/{}", album.id)] {
        let (status, body) = server.get(&path, server.outsider).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(body.to_string().contains("anna.png") && !body.to_string().contains("added_by"), "{body}");
    }
    server.state.wdb.remove_channel_member(&album.room, server.outsider).await.unwrap();
    for path in [albums, album.items()] {
        let (status, body) = server.get(&path, server.outsider).await;
        assert!(status.is_client_error() && !body.to_string().contains("added_by"), "{status} {body}");
    }
}

/// Taking an item out is not a delete of the file, nor of the message.
#[tokio::test(flavor = "multi_thread")]
async fn taking_an_item_out_leaves_the_file_open_everywhere_else() {
    let album = Album::start(ChannelKind::Text).await;
    let server = &album.server;
    let name = server.upload(&album.room, server.anna, b"made-up picture bytes").await;
    let address = format!("/uploads/{name}");
    let opens = || async {
        let request = Request::get(&address).extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001)))).body(Body::empty()).unwrap();
        build_app_router(server.state.clone()).oneshot(request).await.unwrap().status()
    };
    let message = server.say(&album.room, server.anna, &format!("look at {address}")).await;
    let other = server.state.wdb.create_album("channel", &album.room, "another", server.anna).await.unwrap();
    let kept = server.state.wdb.add_item(&other, &address, "kept", None, None, None, server.anna).await.unwrap();
    let item = album.added(server.ben, &name).await;

    assert_eq!(album.take_out(server.ben, &item).await.0, StatusCode::NO_CONTENT);
    assert_eq!(opens().await, StatusCode::OK);
    let items = server.state.wdb.list_items(&other).await.unwrap();
    assert_eq!(items.iter().map(|item| &item.item_id).collect::<Vec<_>>(), [&kept]);
    let (_, messages) = server.get(&format!("/messages/{}", album.room), server.outsider).await;
    assert!(messages.to_string().contains(&address), "{messages}");

    // Each other place still counts as a use, and the taken-out item does not.
    assert!(upload_in_use_elsewhere(&server.state, &name, &message).await, "the other album");
    server.state.wdb.delete_item(&other, &kept, server.anna).await.unwrap();
    assert!(!upload_in_use_elsewhere(&server.state, &name, &message).await);
    assert!(upload_in_use_elsewhere(&server.state, &name, "").await, "the message");
    // In no album any more, and still nobody closed the file.
    assert_eq!(opens().await, StatusCode::OK);
    assert_eq!(std::fs::read(server.file("uploads").join(&name)).unwrap(), b"made-up picture bytes");
}
