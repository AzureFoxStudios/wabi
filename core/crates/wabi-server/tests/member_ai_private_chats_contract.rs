//! Only its keeper brings a member's AI into a DM or a group, and it reads there
//! only while its keeper is in it.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use member_ai_world::{socket_client::Client, *};
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

async fn dm(client: &mut Client, with: u64) -> (String, Value) {
    client.emit("create-dm", json!({"targetUserId": format!("user-{with}")})).await;
    client.one_of(&["dm-created", "dm-error"]).await
}

async fn group(client: &mut Client, name: &str, body: Value) -> (String, Value) {
    let mut body = body;
    body["requestId"] = json!(uuid::Uuid::new_v4().to_string());
    client.emit(name, body).await;
    client.one_of(&["group-operation-result"]).await
}

fn refused(answer: &(String, Value)) {
    assert!(answer.1.to_string().contains("Only this AI's keeper"), "{answer:?}");
}

#[tokio::test]
async fn only_the_keeper_opens_a_private_chat_with_it() {
    let w = world().await;
    let app = with_sockets(&w);
    let (hers, plain) = (ai_of(&w, w.hana, "robin", &[]).await, w.bot("helper", &[]).await);
    let (mut hana, mut milo, mut owner) = (socket(&w, &app, w.hana).await, socket(&w, &app, w.milo).await, socket(&w, &app, w.owner).await);
    for other in [&mut milo, &mut owner] {
        refused(&dm(other, hers.id).await);
    }
    let rooms = w.state.wdb.list_channels(Some(hers.id)).await.unwrap();
    assert!(rooms.is_empty(), "{rooms:?}");
    assert_eq!(dm(&mut hana, hers.id).await.0, "dm-created");
    assert_eq!(dm(&mut milo, plain.id).await.0, "dm-created", "the owner's bots as before");
    let own = w.state.wdb.list_channels(Some(hers.id)).await.unwrap()[0].channel_id.clone();
    assert_eq!(reads(&w, &hers.key, &own).await, 200);
}

#[tokio::test]
async fn only_the_keeper_adds_it_to_a_group_and_it_leaves_with_them() {
    let w = world().await;
    let app = with_sockets(&w);
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let (mut hana, mut milo) = (socket(&w, &app, w.hana).await, socket(&w, &app, w.milo).await);
    let id = |who: u64| json!(format!("user-{who}"));
    let made = group(&mut milo, "create-group", json!({"groupName": "With it", "userIds": [id(w.hana), id(hers.id)]})).await;
    refused(&made);
    // Only a group's owner adds people. Milo cannot add it to his, Hana can to hers.
    let (_, his) = group(&mut milo, "create-group", json!({"groupName": "His", "userIds": [id(w.hana), id(w.admin)]})).await;
    let (_, made) = group(&mut hana, "create-group", json!({"groupName": "Hers", "userIds": [id(w.milo), id(w.admin)]})).await;
    let (his, room) = (his["channelId"].as_str().unwrap().to_owned(), made["channelId"].as_str().unwrap().to_owned());
    let revision = |room: &str| {
        let state = w.state.wdb.engine().projection_state();
        wabidb::projections::channel_members::ChannelMembersProjection::revision(&state, room).unwrap().to_string()
    };
    let add = |room: &str| json!({"channelId": room, "userId": id(hers.id), "expectedRevision": revision(room)});
    let state = &w.state;
    let inside = |who: u64, room: String| async move { wabi_server::channel_access::is_member(state, who as i64, &room).await.unwrap() };
    refused(&group(&mut milo, "add-group-member", add(&his)).await);
    assert!(!inside(hers.id, his.clone()).await);
    let added = group(&mut hana, "add-group-member", add(&room)).await;
    assert!(inside(hers.id, room.clone()).await, "{added:?}");
    assert_eq!(reads(&w, &hers.key, &room).await, 200);

    // Its keeper leaves: it stays in the list and opens nothing.
    group(&mut hana, "leave-group", json!({"channelId": room, "expectedRevision": revision(&room)})).await;
    assert!(!inside(w.hana, room.clone()).await);
    assert_eq!(reads(&w, &hers.key, &room).await, 403);
}

/// The AI came before the others, but a group is handed on to a person, and ends with the last one.
#[tokio::test]
async fn a_group_whose_keeper_leaves_is_not_handed_to_the_ai() {
    let w = world().await;
    let app = with_sockets(&w);
    let hers = ai_of(&w, w.hana, "robin", &[]).await;
    let late = w.state.wdb.create_user("zoe", None, "x").await.unwrap();
    let mut hana = socket(&w, &app, w.hana).await;
    let id = |who: u64| json!(format!("user-{who}"));
    let (_, made) = group(&mut hana, "create-group", json!({"groupName": "Hers", "userIds": [id(hers.id)]})).await;
    let room = made["channelId"].clone();
    let (_, made) = group(&mut hana, "add-group-member", json!({"channelId": room, "userId": id(late), "expectedRevision": made["membershipRevision"]})).await;
    assert_eq!(made["ok"], true, "{made}");
    group(&mut hana, "leave-group", json!({"channelId": room, "expectedRevision": made["membershipRevision"]})).await;
    let id = room.as_str().unwrap();
    let left = w.state.wdb.get_channel(id).await.unwrap().unwrap();
    assert_eq!(left.owner_user_id, late);

    let mut zoe = socket(&w, &app, late).await;
    let revision = wabidb::projections::channel_members::ChannelMembersProjection::revision(w.state.wdb.engine().projection_state(), id).unwrap();
    let (_, ended) = group(&mut zoe, "leave-group", json!({"channelId": id, "expectedRevision": revision.to_string()})).await;
    assert_eq!((&ended["ok"], &ended["channel"]), (&json!(true), &Value::Null), "{ended}");
    assert!(w.state.wdb.get_channel(id).await.unwrap().is_none() && w.state.wdb.list_channel_members(id).await.unwrap().is_empty());
    assert!(w.state.wdb.list_channels(Some(hers.id)).await.unwrap().is_empty());
}
