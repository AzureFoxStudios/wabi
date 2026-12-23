//! `guardrail_world` with what the tests of members' own AIs add to it.
#![allow(dead_code)]
#[path = "guardrail_world.rs"]
pub mod guardrail_world;
#[path = "socket_client.rs"]
pub mod socket_client;

use axum::{http::Method, Router};
pub use guardrail_world::{call, world, Bot, World};
use serde_json::{json, Value};
use socket_client::Client;
use wabi_server::{api::routes::create_api_router, auth_extractor::JwtClaims};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

pub const FILE: &str = "bot_requests.json";

/// A password confirmation of this person, made so many seconds ago.
pub fn stepup(w: &World, id: u64, seconds_ago: i64) -> String {
    stepup_with_id(w, id, seconds_ago, &uuid::Uuid::new_v4().to_string())
}

pub fn stepup_with_id(w: &World, id: u64, seconds_ago: i64, jti: &str) -> String {
    let made = chrono::Utc::now().timestamp() - seconds_ago;
    let claims = JwtClaims {
        sub: id.to_string(), username: format!("user-{id}"), is_guest: false, exp: made + 600, iat: made,
        jti: jti.into(), stepup: true, token_type: "access".into(),
    };
    let key = jsonwebtoken::EncodingKey::from_secret(w.state.config.jwt_secret.as_bytes());
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &key).unwrap()
}

pub async fn post(w: &World, who: &str, path: &str, proof: Option<String>, body: Value) -> (u16, Value) {
    call(w.app.clone(), Method::POST, path, who, proof, body).await
}

pub async fn ask(w: &World, who: u64, name: &str) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/request", None, json!({"username": name, "note": "for my cards"})).await
}

pub async fn approve(w: &World, request: &Value) -> (u16, Value) {
    w.proven(Method::POST, "/bot/member-ai/approve", json!({"requestId": request["requestId"]})).await
}

/// An approved AI of `keeper` in these rooms, with a key that only a test can have.
pub async fn ai_of(w: &World, keeper: u64, name: &str, rooms: &[&str]) -> Bot {
    let (status, request) = ask(w, keeper, name).await;
    assert_eq!(status, 200, "{request}");
    let (status, made) = approve(w, &request).await;
    assert_eq!(status, 200, "{made}");
    let id = made["botUserId"].as_u64().unwrap();
    for room in rooms {
        w.join(room, id).await;
    }
    let key = w.state.bot_registry.rotate(id).await.unwrap().unwrap();
    Bot { id, key: format!("Bot {key}") }
}

pub async fn pause(w: &World, who: u64, bot: &Bot, paused: bool) -> (u16, Value) {
    let proof = (!paused).then(|| stepup(w, who, 0));
    post(w, &w.person(who), "/bot/member-ai/pause", proof, json!({"botUserId": bot.id, "paused": paused})).await
}

pub async fn retire(w: &World, who: u64, bot: &Bot) -> (u16, Value) {
    post(w, &w.person(who), "/bot/member-ai/retire", None, json!({"botUserId": bot.id})).await
}

pub async fn grant(w: &World, bot: &Bot, room: &str) -> (u16, Value) {
    w.proven(Method::POST, "/bot/channel-access", json!({"botUserId": bot.id, "channelId": room, "allow": true})).await
}

/// What the bot gets when it reads the room.
pub async fn reads(w: &World, who: &str, room: &str) -> u16 {
    w.call(Method::GET, &format!("/messages/{room}"), who, Value::Null).await.0
}

/// The bot answers a fresh message in which `caller` names it.
pub async fn answers(w: &World, bot: &Bot, name: &str, caller: u64, room: &str) -> (u16, Value) {
    let message = w.state.wdb.send_message(room, caller, &format!("@{name} hello"), false, &[]).await.unwrap();
    w.call(Method::POST, "/bot/send-message", &bot.key, json!({"channel_id": room, "content": "Hello.", "replyTo": message})).await
}

/// The keeper lets everybody in its rooms call their AI. At first nobody else may.
pub async fn open_to_people(w: &World, keeper: u64, bot: &Bot) {
    let body = json!({"botUserId": bot.id, "myOtherAis": true, "people": true, "otherMembersAis": false});
    assert_eq!(post(w, &w.person(keeper), "/bot/member-ai/wake", None, body).await.0, 200);
}

pub async fn chat_room(w: &World, name: &str, people: &[u64]) -> String {
    w.room(name, ChannelKind::Text, people).await
}

pub async fn role(w: &World, who: u64, role: &str) {
    let given = json!({"userId": who, "workspaceId": "default-workspace", "role": role, "assignedBy": w.owner});
    w.state.wdb.ingest_event("rbac", "assign_role", &given).await.unwrap();
}

pub async fn ban(w: &World, who: u64) {
    w.state.get_blacklist().await.unwrap().add_user(who as i64, "test", None).await.unwrap();
}

pub async fn unban(w: &World, who: u64) {
    w.state.get_blacklist().await.unwrap().remove_user(who as i64).await.unwrap();
}

/// Sockets need the layer the running server has.
pub fn with_sockets(w: &World) -> Router {
    create_api_router(w.state.clone()).with_state(w.state.clone()).layer(wabi_server::socketio::create_socket_layer(w.state.clone()))
}

pub async fn socket(w: &World, app: &Router, who: u64) -> Client {
    Client::connect(app, &w.person(who)).await
}
