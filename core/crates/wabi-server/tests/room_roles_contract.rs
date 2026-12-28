//! A room can ask for several listed roles; holding one of them opens it.
//! Made-up accounts on throwaway servers.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};

const PAINTER: &str = "community-painter";
const BAKER: &str = "community-baker";

fn role_list(ids: &[&str]) -> Value {
    ids.iter().map(|id| json!({"id": id, "name": id, "selfAssignable": false})).collect()
}

async fn saved_roles(w: &World) -> Value {
    let (status, now) = w.call(Method::GET, "/server-center/community-roles", &w.person(w.owner), Value::Null).await;
    assert_eq!(status, 200, "{now}");
    now
}

/// Save the role list. `rooms` is what older role editors send along.
async fn save_roles(w: &World, roles: Value, rooms: Option<Value>) -> (u16, Value) {
    let mut body = json!({"expectedRevision": saved_roles(w).await["revision"], "roles": roles});
    if let Some(rooms) = rooms { body["channelRoles"] = rooms; }
    w.call(Method::PUT, "/server-center/community-roles", &w.person(w.owner), body).await
}

async fn give(w: &World, who: u64, roles: &[&str]) {
    let (status, answer) = w.call(Method::PUT, &format!("/server-center/members/{who}/roles"), &w.person(w.owner), json!({"roleIds": roles})).await;
    assert_eq!(status, 200, "{answer}");
}

async fn make(w: &World, name: &str, more: Value) -> (u16, Value) {
    let mut body = json!({"name": name, "channel_type": "text"});
    body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    w.call(Method::POST, "/channels", &w.person(w.admin), body).await
}

async fn sees(w: &World, who: u64, room: &str) -> bool {
    let (status, rooms) = w.call(Method::GET, "/channels", &w.person(who), Value::Null).await;
    assert_eq!(status, 200, "{rooms}");
    rooms["channels"].as_array().unwrap().iter().any(|each| each["id"] == room)
}

async fn joins(w: &World, who: u64, room: &str) -> u16 {
    w.call(Method::POST, &format!("/channels/{room}/join"), &w.person(who), json!({})).await.0
}

async fn gate(w: &World, room: &str, body: Value) -> (u16, Value) {
    w.call(Method::PUT, &format!("/server-center/channel-gates/{room}"), &w.person(w.admin), body).await
}

async fn roles_of(w: &World, room: &str) -> Value {
    let (_, gates) = w.call(Method::GET, "/server-center/channel-gates", &w.person(w.admin), Value::Null).await;
    gates["roleIds"][room].clone()
}

#[tokio::test]
async fn any_one_of_the_roles_opens_the_room_from_its_first_moment() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    give(&w, w.milo, &[BAKER]).await;
    let (status, made) = make(&w, "studio", json!({"role_ids": [PAINTER, BAKER]})).await;
    assert_eq!((status, &made["role_ids"]), (200, &json!([PAINTER, BAKER])), "{made}");
    let room = made["id"].as_str().unwrap();
    assert!(sees(&w, w.milo, room).await, "the second role opens it");
    assert_eq!(joins(&w, w.milo, room).await, 200);
    assert!(sees(&w, w.moderator, room).await, "staff open it without a role");
    assert!(!sees(&w, w.hana, room).await, "somebody without a role");
    assert_eq!(joins(&w, w.hana, room).await, 404);
    // The first role alone, then none.
    give(&w, w.hana, &[PAINTER]).await;
    assert_eq!(joins(&w, w.hana, room).await, 200);
    give(&w, w.hana, &[]).await;
    assert!(!sees(&w, w.hana, room).await, "the role was taken away");
}

#[tokio::test]
async fn roles_that_cannot_open_a_room_make_no_room() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    for (more, status) in [
        (json!({"role_ids": ["community-nobody"]}), 400), (json!({"role_ids": [PAINTER, PAINTER]}), 400),
        (json!({"role_ids": [PAINTER], "min_role": "moderator"}), 400), (json!({"role_ids": ["community-nobody"], "channel_type": "category"}), 400),
        (json!({"role_ids": PAINTER}), 422), (json!({"role_ids": []}), 200),
    ] {
        let (got, answer) = make(&w, "refused", more.clone()).await;
        assert_eq!(got, status, "{more}: {answer}");
    }
    let (_, rooms) = w.call(Method::GET, "/channels", &w.person(w.owner), Value::Null).await;
    assert_eq!(rooms["channels"].as_array().unwrap().iter().filter(|room| room["name"] == "refused").count(), 1, "only the one without a role");
}

#[tokio::test]
async fn a_room_in_a_folder_takes_over_every_role_of_the_folder() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    give(&w, w.milo, &[BAKER]).await;
    let (status, folder) = make(&w, "workshop", json!({"role_ids": [PAINTER, BAKER], "channel_type": "category"})).await;
    assert_eq!((status, &folder["role_ids"]), (200, &json!([PAINTER, BAKER])), "{folder}");
    let inside = async |name: &str, more: Value| {
        let mut body = json!({"parent_id": folder["id"]});
        body.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        let (status, made) = make(&w, name, body).await;
        assert_eq!(status, 200, "{made}");
        made["id"].as_str().unwrap().to_owned()
    };
    let room = inside("tools", json!({})).await;
    assert_eq!(roles_of(&w, &room).await, json!([PAINTER, BAKER]));
    assert!(sees(&w, w.milo, &room).await, "the second role of the folder opens it too");
    assert!(!sees(&w, w.hana, &room).await && !sees(&w, w.hana, folder["id"].as_str().unwrap()).await);
    assert_eq!(joins(&w, w.hana, &room).await, 404);
    // A choice of its own holds.
    assert_eq!(roles_of(&w, &inside("ovens", json!({"role_ids": [BAKER]})).await).await, json!([BAKER]));
    assert!(sees(&w, w.hana, &inside("open day", json!({"folder_access": false})).await).await);
}

#[tokio::test]
async fn who_can_open_a_room_is_changed_on_the_room() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    give(&w, w.milo, &[BAKER]).await;
    give(&w, w.hana, &[PAINTER]).await;
    let (_, made) = make(&w, "studio", json!({"role_ids": [PAINTER, BAKER]})).await;
    let room = made["id"].as_str().unwrap();
    assert_eq!((joins(&w, w.milo, room).await, joins(&w, w.hana, room).await), (200, 200));

    let before = saved_roles(&w).await["revision"].as_u64().unwrap();
    let (status, answer) = gate(&w, room, json!({"minRole": null, "roleIds": [PAINTER]})).await;
    assert_eq!((status, &answer["roleIds"]), (200, &json!([PAINTER])), "{answer}");
    assert!(!sees(&w, w.milo, room).await && sees(&w, w.hana, room).await);
    assert!(saved_roles(&w).await["revision"].as_u64().unwrap() > before, "an older role editor would send the old rooms back");
    // Older apps do not name the roles: they stay, and cannot be mixed with a staff rank.
    assert_eq!(gate(&w, room, json!({"minRole": null})).await.1["roleIds"], json!([PAINTER]));
    assert_eq!(gate(&w, room, json!({"minRole": "admin"})).await.0, 400);
    for bad in [json!(["community-nobody"]), json!([BAKER, BAKER])] {
        assert_eq!(gate(&w, room, json!({"minRole": null, "roleIds": bad})).await.0, 400);
    }
    assert_eq!(gate(&w, room, json!({"minRole": "moderator", "roleIds": [BAKER]})).await.0, 400);
    assert_eq!(roles_of(&w, room).await, json!([PAINTER]), "a refused change changes nothing");
    // From a role to a rank in one step: never open in between.
    assert_eq!(gate(&w, room, json!({"minRole": "admin", "roleIds": []})).await.0, 200);
    assert!(!sees(&w, w.hana, room).await && !sees(&w, w.moderator, room).await);
    for who in [w.moderator, w.hana] {
        let (status, _) = w.call(Method::PUT, &format!("/server-center/channel-gates/{room}"), &w.person(who), json!({"minRole": null, "roleIds": []})).await;
        assert!(status == 401 || status == 403, "{status}");
    }
}

#[tokio::test]
async fn removing_a_role_never_opens_a_room_to_everybody() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    give(&w, w.milo, &[BAKER]).await;
    let (_, made) = make(&w, "studio", json!({"role_ids": [PAINTER, BAKER]})).await;
    let room = made["id"].as_str().unwrap();

    assert_eq!(save_roles(&w, role_list(&[BAKER]), None).await.0, 200);
    assert_eq!(roles_of(&w, room).await, json!([BAKER]));
    assert!(sees(&w, w.milo, room).await && !sees(&w, w.hana, room).await);
    let (status, answer) = save_roles(&w, role_list(&[]), None).await;
    assert_eq!(status, 400, "{answer}");
    assert!(answer["error"].as_str().unwrap().contains("#studio"), "{answer}");
    assert!(!sees(&w, w.hana, room).await);
    // Once the room is gone the role can go.
    assert_eq!(w.call(Method::DELETE, &format!("/channels/{room}"), &w.person(w.owner), json!({})).await.0, 200);
    assert_eq!(save_roles(&w, role_list(&[]), None).await.0, 200);
    assert_eq!(saved_roles(&w).await["roomRoles"], json!({}));
}

/// Role editors from before send one role per room along with the list.
#[tokio::test]
async fn an_older_role_editor_does_not_thin_out_or_open_a_room() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    let (_, made) = make(&w, "studio", json!({"role_ids": [PAINTER, BAKER]})).await;
    let room = made["id"].as_str().unwrap();
    let now = saved_roles(&w).await;
    assert_eq!((&now["channelRoles"][room], &now["roomRoles"][room]), (&json!(PAINTER), &json!([PAINTER, BAKER])));

    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), Some(json!({room: PAINTER}))).await.0, 200);
    assert_eq!(roles_of(&w, room).await, json!([PAINTER, BAKER]), "it was not touched there");
    // It drops the rooms of a role that is removed.
    assert_eq!(save_roles(&w, role_list(&[BAKER]), Some(json!({}))).await.0, 200);
    assert_eq!(roles_of(&w, room).await, json!([BAKER]));
    // Another role chosen there is the one role; none chosen is none.
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), Some(json!({room: PAINTER}))).await.0, 200);
    assert_eq!(roles_of(&w, room).await, json!([PAINTER]));
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), Some(json!({}))).await.0, 200);
    assert_eq!(roles_of(&w, room).await, Value::Null);
}

/// The version before this one knows `channelCommunityRoles` alone and passes over the rest: it
/// lets in the holders of the first role, never everybody.
#[tokio::test]
async fn the_first_role_is_where_an_older_version_looks() {
    let w = world().await;
    assert_eq!(save_roles(&w, role_list(&[PAINTER, BAKER]), None).await.0, 200);
    let (_, made) = make(&w, "studio", json!({"role_ids": [PAINTER, BAKER]})).await;
    let (_, single) = make(&w, "kitchen", json!({"role_ids": [BAKER]})).await;
    let (room, kitchen) = (made["id"].as_str().unwrap(), single["id"].as_str().unwrap());
    let file: Value = serde_json::from_slice(&std::fs::read(w.dir.path().join("server_center.json")).unwrap()).unwrap();
    assert_eq!(file["channelCommunityRoles"], json!({room: PAINTER, kitchen: BAKER}));
    assert_eq!(file["channelExtraRoles"], json!({room: [BAKER]}));
}

/// Welcome names a room to somebody who can pick one of its roles, and says which they are.
#[tokio::test]
async fn welcome_lists_a_room_under_each_role_that_opens_it() {
    let w = world().await;
    let roles = json!([{"id": PAINTER, "name": "Painter", "selfAssignable": false}, {"id": BAKER, "name": "Baker", "selfAssignable": true}]);
    assert_eq!(save_roles(&w, roles, None).await.0, 200);
    let (_, made) = make(&w, "studio", json!({"role_ids": [PAINTER, BAKER]})).await;
    let (_, hidden) = make(&w, "back-room", json!({"role_ids": [PAINTER]})).await;
    let (_, welcome) = w.call(Method::GET, "/server-center/reception", &w.person(w.milo), Value::Null).await;
    let rooms = welcome["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 1, "{welcome}");
    assert_eq!((&rooms[0]["id"], &rooms[0]["roleIds"]), (&made["id"], &json!([PAINTER, BAKER])));
    // Closed, but a room to know of; the other is not there.
    assert_eq!(joins(&w, w.milo, made["id"].as_str().unwrap()).await, 403);
    assert_eq!(joins(&w, w.milo, hidden["id"].as_str().unwrap()).await, 404);
}
