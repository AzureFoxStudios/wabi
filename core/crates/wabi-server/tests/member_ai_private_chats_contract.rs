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
    let (_, made) = group(&mut milo, "create-group", json!({"groupName": "Us", "userIds": [id(w.hana), id(w.admin)]})).await;
    let room = made["channelId"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
    let revision = || {
        let state = w.state.wdb.engine().projection_state();
        wabidb::projections::channel_members::ChannelMembersProjection::revision(&state, &room).unwrap()
    };
    let add = |target: u64, revision: u64| json!({"channelId": room, "userId": id(target), "expectedRevision": revision.to_string()});
    refused(&group(&mut milo, "add-group-member", add(hers.id, revision())).await);
    assert!(!wabi_server::channel_access::is_member(&w.state, hers.id as i64, &room).await.unwrap());
    let added = group(&mut hana, "add-group-member", add(hers.id, revision())).await;
    assert!(wabi_server::channel_access::is_member(&w.state, hers.id as i64, &room).await.unwrap(), "{added:?}");
    assert_eq!(reads(&w, &hers.key, &room).await, 200);

    // Its keeper leaves: it stays in the list and opens nothing.
    group(&mut hana, "leave-group", json!({"channelId": room, "expectedRevision": revision().to_string()})).await;
    assert!(!wabi_server::channel_access::is_member(&w.state, w.hana as i64, &room).await.unwrap());
    assert_eq!(reads(&w, &hers.key, &room).await, 403);
}
