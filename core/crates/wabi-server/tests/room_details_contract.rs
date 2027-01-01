//! Small things about rooms: a parent that is hidden is not named, a room that was
//! just joined takes a drawing at once, and a Live room keeps what its setting says.
#[path = "fixtures/room_news_server.rs"]
mod room_news_server;

use axum::http::StatusCode;
use room_news_server::Server;
use serde_json::{json, Value};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore, projections::audit::AuditProjection};

/// What an account is told about where a room stands: the list, the room itself and
/// the first live state.
async fn told(s: &Server, user: u64, room: &str) -> [Value; 3] {
    let list = s.ok(user, "GET", "/channels", json!(null)).await;
    let here = |rooms: &Value| rooms["channels"].as_array().unwrap().iter().find(|row| row["id"] == json!(room)).unwrap().clone();
    let alone = s.ok(user, "GET", &format!("/channels/{room}"), json!(null)).await;
    let init = s.connect_with_init(user).await.1;
    [here(&list)["parent_id"].clone(), alone["parent_id"].clone(), here(&init)["parentId"].clone()]
}

#[tokio::test]
async fn a_hidden_parent_is_not_named_and_sorting_does_not_move_its_rooms() {
    let s = Server::start().await;
    let folder = s.state.wdb.create_channel("secret", ChannelKind::Voice, s.owner, false).await.unwrap();
    let open = s.state.wdb.create_channel("open", ChannelKind::Category, s.owner, false).await.unwrap();
    let inside = s.room("inside", ChannelKind::Text).await;
    let loose = s.room("loose", ChannelKind::Text).await;
    s.put_in(&inside, &folder).await;
    for user in [s.member, s.moderator, s.owner] {
        assert_eq!(told(&s, user, &inside).await, [json!(folder), json!(folder), json!(folder)], "an open parent is named");
    }
    s.gate(&folder, json!("admin")).await;
    for user in [s.member, s.guest, s.moderator] {
        assert_eq!(told(&s, user, &inside).await, [json!(null), json!(null), json!(null)], "a hidden parent is named to {user}");
    }
    for user in [s.owner, s.admin] {
        assert_eq!(told(&s, user, &inside).await, [json!(folder), json!(folder), json!(folder)]);
    }

    // A moderator sorts the rooms as its app shows them. The hidden folder keeps its room, and is not named in the answer.
    let mut moderator = s.connect(s.moderator).await;
    let mut owner = s.connect(s.owner).await;
    let sorted = |parent: Value| json!({"channels": [{"id": loose, "position": 0, "parentId": null}, {"id": inside, "position": 1, "parentId": parent}]});
    let stands_in = || async { s.state.wdb.get_channel(&inside).await.unwrap().unwrap().parent_id };
    moderator.emit("reorder-channels", sorted(json!(null))).await;
    let answer = moderator.event("channels-reordered").await;
    assert!(!answer.to_string().contains(&folder), "{answer}");
    assert_eq!(stands_in().await, Some(folder.clone()));
    assert_eq!(owner.event("channels-reordered").await["channels"][1]["parentId"], json!(folder));
    // Left out is the same as null; into a folder it sees is a real move, and out again too.
    moderator.emit("reorder-channels", json!({"channels": [{"id": inside, "position": 3}]})).await;
    moderator.event("channels-reordered").await;
    assert_eq!(stands_in().await, Some(folder));
    moderator.emit("reorder-channels", sorted(json!(open))).await;
    moderator.event("channels-reordered").await;
    assert_eq!(stands_in().await, Some(open));
    moderator.emit("reorder-channels", sorted(json!(null))).await;
    moderator.event("channels-reordered").await;
    assert_eq!(stands_in().await, None);
}

/// The rules of a voice room are refused until it is joined. Both room lists say which
/// ones are, so that no app has to ask in vain.
#[tokio::test]
async fn the_room_lists_say_which_voice_rooms_are_joined() {
    let s = Server::start().await;
    let voice = s.state.wdb.create_channel("talk", ChannelKind::Voice, s.owner, false).await.unwrap();
    let text = s.room("words", ChannelKind::Text).await;
    let joined = |room: String| {
        let s = &s;
        async move {
            let list = s.ok(s.member, "GET", "/channels", json!(null)).await;
            let init = s.connect_with_init(s.member).await.1;
            [list, init].map(|rooms| rooms["channels"].as_array().unwrap().iter().find(|row| row["id"] == json!(room)).unwrap().get("joined").cloned())
        }
    };
    let rules = format!("/voice-policy/{voice}");
    assert_eq!(joined(voice.clone()).await, [Some(json!(false)), Some(json!(false))]);
    assert_eq!(s.call(s.member, "GET", &rules, json!(null)).await.0, StatusCode::FORBIDDEN);
    s.ok(s.member, "POST", &format!("/channels/{voice}/join"), json!(null)).await;
    assert_eq!(joined(voice.clone()).await, [Some(json!(true)), Some(json!(true))]);
    s.ok(s.member, "GET", &rules, json!(null)).await;
    assert_eq!(joined(text).await, [None, None], "said of voice rooms only");
}

/// Before the join a board is refused; right after it, it opens and takes a drawing.
#[tokio::test]
async fn a_board_opens_as_soon_as_the_join_was_answered() {
    let s = Server::start().await;
    let room = s.state.wdb.create_channel("board", ChannelKind::Whiteboard, s.owner, false).await.unwrap();
    let board = format!("channel:{room}");
    let mut client = s.connect(s.member).await;
    client.emit("whiteboard:join", json!({"boardId": board})).await;
    let refused = client.event("whiteboard:error").await;
    assert_eq!(refused["message"], "No channel membership");
    for _ in 0..20 {
        assert_eq!(s.call(s.member, "POST", &format!("/channels/{room}/join"), json!(null)).await.0, StatusCode::OK);
        client.emit("whiteboard:join", json!({"boardId": board})).await;
        let (name, answer) = client.one_of(&["whiteboard:joined", "whiteboard:error"]).await;
        assert_eq!(name, "whiteboard:joined", "{answer}");
        client.emit("whiteboard:snapshot", json!({"boardId": board, "document": answer["document"]})).await;
        let (name, answer) = client.one_of(&["whiteboard:ack", "whiteboard:snapshot", "whiteboard:error"]).await;
        assert_ne!(name, "whiteboard:error", "{answer}");
        s.state.wdb.remove_channel_member(&room, s.member).await.unwrap();
        client.settle().await;
        client.events.clear();
    }
}

/// "Messages kept live: 1" keeps the newest one, whichever way it was sent, and
/// also after the clean-up that runs every few seconds.
#[tokio::test]
async fn a_live_room_that_keeps_one_message_keeps_the_newest() {
    let s = Server::start().await;
    let room = s.room("live", ChannelKind::Text).await;
    let mut owner = s.connect(s.owner).await;
    owner.emit("update-channel-settings", json!({"channelId": room, "settings": {"autoDeleteAfter": "live", "liveCap": 1}})).await;
    owner.event("channel-settings-updated").await;
    let mut member = s.connect(s.member).await;
    for n in 0..5 {
        let text = format!("message {n}");
        if n % 2 == 0 {
            member.emit("message", json!({"channelId": room, "text": text, "clientMessageId": text})).await;
            member.event("message-accepted").await;
        } else {
            s.ok(s.member, "POST", "/messages", json!({"channel_id": room, "content": text})).await;
        }
        let now = chrono::Utc::now().timestamp_millis();
        let gone = wabi_server::state::reap_live_channel_buffer(s.state.session_messages.write().await.get_mut(&room).unwrap(), 600_000, 1, now);
        assert!(gone.is_empty(), "{gone:?}");
        let mut newcomer = s.connect(s.holder).await;
        newcomer.emit("join-channel", json!(room)).await;
        let kept = newcomer.event("live-buffer-snapshot").await;
        let texts: Vec<_> = kept["messages"].as_array().unwrap().iter().map(|message| message["text"].clone()).collect();
        assert_eq!(texts, [json!(text)]);
    }
}

/// A new name says nothing about the folder. Only a parent that was sent moves a room.
#[tokio::test]
async fn a_renamed_room_stays_in_its_folder_and_a_side_room_with_its_voice_room() {
    let s = Server::start().await;
    let mut owner = s.connect(s.owner).await;
    for kind in [ChannelKind::Category, ChannelKind::Voice] {
        let folder = s.state.wdb.create_channel("folder", kind, s.owner, false).await.unwrap();
        let room = s.state.wdb.create_channel("room", ChannelKind::Voice, s.owner, false).await.unwrap();
        s.put_in(&room, &folder).await;
        for settings in [json!({"name": "renamed"}), json!({"description": "about"}), json!({"forceSpoiler": true}), json!({"position": 4})] {
            owner.emit("update-channel-settings", json!({"channelId": room, "settings": settings})).await;
            owner.event("channel-settings-updated").await;
            let now = s.state.wdb.get_channel(&room).await.unwrap().unwrap();
            assert_eq!(now.parent_id.as_ref(), Some(&folder), "{settings}");
        }
        let now = s.state.wdb.get_channel(&room).await.unwrap().unwrap();
        assert_eq!((now.name.as_str(), now.description.as_deref(), now.force_spoiler, now.position), ("renamed", Some("about"), true, 4));
        owner.emit("update-channel-settings", json!({"channelId": room, "settings": {"parentId": null}})).await;
        owner.event("channel-settings-updated").await;
        assert_eq!(s.state.wdb.get_channel(&room).await.unwrap().unwrap().parent_id, None);
    }
}

/// The address of a file carries a key for the person who reads it. A description is read
/// by everybody, so it is kept and sent on without that key. And the list of what staff
/// did says who changed what, but not what they wrote: that goes with the room.
#[tokio::test]
async fn a_description_is_kept_without_keys_and_the_staff_list_without_its_words() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    let (mut owner, mut member) = (s.connect(s.owner).await, s.connect(s.member).await);
    let key = format!("lk=1&le=5&lu=7&lsi=ab&li=1&ls={}", "0c".repeat(32));
    let settings = json!({"description": format!("Start at /uploads/map.png?{key}"), "forceSpoiler": true});
    owner.emit("update-channel-settings", json!({"channelId": room, "settings": settings})).await;
    let plain = json!("Start at /uploads/map.png");
    for (client, event) in [(&mut owner, "channel-settings-updated"), (&mut member, "channel-updated")] {
        let told = client.event(event).await;
        assert_eq!((&told["description"], &told["forceSpoiler"]), (&plain, &json!(true)), "{told}");
    }
    let kept = s.state.wdb.get_channel(&room).await.unwrap().unwrap();
    assert_eq!((json!(kept.description), kept.force_spoiler), (plain, true));

    let line = AuditProjection::recent(s.state.wdb.engine().projection_state(), 1).unwrap().remove(0);
    assert_eq!(line.event_type, "channel_settings_updated");
    assert_eq!(line.payload, json!({"channel_id": room, "changed": ["description", "force_spoiler"], "assigned_by": s.owner}));
}

/// The settings form sends every field. The list of what staff did names what changed, has no
/// line for a save that changed nothing, and says nothing about private chats.
#[tokio::test]
async fn the_staff_list_names_what_changed_and_nothing_else() {
    let s = Server::start().await;
    let room = s.room("room", ChannelKind::Text).await;
    let lines = || {
        let entries = AuditProjection::recent(s.state.wdb.engine().projection_state(), 50).unwrap();
        let about_settings = entries.iter().rev().filter(|line| line.event_type == "channel_settings_updated");
        about_settings.map(|line| json!([line.payload["assigned_by"], line.payload["changed"]])).collect::<Vec<_>>()
    };
    let mut owner = s.connect(s.owner).await;
    for (description, kept) in [("", "24h"), ("Maps", "24h"), ("Maps", "24h"), ("Maps", "7d"), ("Old maps", "24h")] {
        let form = json!({"name": "room", "description": description, "forceSpoiler": false, "autoDeleteAfter": kept});
        owner.emit("update-channel-settings", json!({"channelId": room, "settings": form})).await;
        let saved = owner.event("channel-settings-updated").await;
        assert_eq!((&saved["description"], &saved["autoDeleteAfter"]), (&json!(description), &json!(kept)), "{saved}");
    }
    let mut expected = vec![
        json!([s.owner, ["description"]]), json!([s.owner, ["auto_delete"]]),
        json!([s.owner, ["auto_delete"]]), json!([s.owner, ["description"]]),
    ];
    assert_eq!(lines(), expected);

    // The same over the web address. A private chat's choice is not for admins to read.
    let (address, time) = (format!("/channels/{room}"), format!("/channels/{room}/retention"));
    for _ in 0..2 {
        s.ok(s.admin, "PATCH", &address, json!({"name": "map room", "description": "Old maps"})).await;
        s.ok(s.admin, "PUT", &time, json!({"retention": "forever"})).await;
    }
    s.state.wdb.create_group("group-crew", "Crew", s.member, &[s.member, s.holder]).await.unwrap();
    s.ok(s.member, "PUT", "/channels/group-crew/retention", json!({"retention": "7d"})).await;
    expected.extend([json!([s.admin, ["name"]]), json!([s.admin, ["auto_delete"]])]);
    assert_eq!(lines(), expected);
}
