//! Rooms, messages with files, and what the file's address answers. Used beside
//! `private_chat_server`, by the tests about files of deleted things.
#![allow(dead_code)]
use axum::{body::Body, extract::ConnectInfo, http::{Request, StatusCode}};
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower::ServiceExt;
use wabi_server::app_router::build_app_router;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

use crate::private_chat_server::Server;

pub const BYTES: &[u8] = b"made-up picture bytes";

/// What a person's app would get for the file's address.
pub async fn opens(server: &Server, name: &str) -> StatusCode {
    let request = Request::get(format!("/uploads/{name}"))
        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 3001))))
        .body(Body::empty())
        .unwrap();
    build_app_router(server.state.clone()).oneshot(request).await.unwrap().status()
}

pub fn on_disk(server: &Server, name: &str) -> bool {
    server.file("uploads").join(name).exists()
}

pub async fn community_room(server: &Server, name: &str) -> String {
    let id = server.state.wdb.create_channel(name, ChannelKind::Text, server.owner, false).await.unwrap();
    for user in [server.anna, server.ben, server.outsider] {
        server.state.wdb.add_channel_member(&id, user, wabidb::domain::MemberRole::Member).await.unwrap();
    }
    id
}

/// Send as the app does; the id the server gave the message.
pub async fn send_files(server: &Server, user: u64, room: &str, names: &[&str]) -> String {
    let files: Vec<Value> = names.iter()
        .map(|name| json!({"fileUrl": format!("/uploads/{name}"), "fileName": "a.txt", "fileSize": BYTES.len()}))
        .collect();
    let mut socket = server.socket(user).await;
    let message = json!({"type": "file", "text": "", "files": files, "channelId": room, "clientMessageId": uuid::Uuid::new_v4().to_string()});
    let (event, answer) = socket.ask("message", message, &["message-accepted", "message-error"]).await;
    assert_eq!(event, "message-accepted", "{answer}");
    answer["messageId"].as_str().unwrap().to_owned()
}

/// Upload a file and post it; the file's name and the message's id.
pub async fn post(server: &Server, user: u64, room: &str) -> (String, String) {
    let name = server.upload(room, user, BYTES).await;
    let message = send_files(server, user, room, &[&name]).await;
    (name, message)
}

pub async fn delete(server: &Server, user: u64, room: &str, message: &str) -> (String, Value) {
    server.socket(user).await
        .ask("delete-message", json!({"channelId": room, "messageId": message}), &["message-deleted", "delete-error"]).await
}

pub async fn deleted(server: &Server, user: u64, room: &str, message: &str) {
    let (event, answer) = delete(server, user, room, message).await;
    assert_eq!(event, "message-deleted", "{answer}");
}

pub async fn role(server: &Server, user: u64, role: &str) {
    let row = json!({"userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": server.owner});
    server.state.wdb.ingest_event("rbac", "assign_role", &row).await.unwrap();
}

/// Change one setting in the file, and leave the others as they are.
pub fn setting(server: &Server, key: &str, value: Value) {
    let path = server.file("admin_policies.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved[key] = value;
    std::fs::write(path, saved.to_string()).unwrap();
}

pub fn erase_rule(server: &Server, on: bool) {
    setting(server, "erase_deleted_message_files", json!({"eraseFromDisk": on}));
}

/// The lines of the log of erased files.
pub fn erase_log(server: &Server) -> Vec<Value> {
    std::fs::read_to_string(server.file("erased_message_files.jsonl")).unwrap_or_default()
        .lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

pub fn noted(server: &Server) -> Value {
    serde_json::from_slice(&std::fs::read(server.file("upload_closings.json")).unwrap()).unwrap()
}
