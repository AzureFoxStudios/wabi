//! The two tools with which an AI connected to the whole server reads and changes
//! which rooms send notifications to the member it works for.
//!
//! Whose settings follows from the session alone: no tool takes a person. It names
//! only rooms open to both of them, so it tells the AI of no other room, and every
//! room it does not name stays as it is.

use super::{ai_connect::Member, ai_tools, channels, push};
use crate::{
    error::{AppError, Result},
    state::AppState,
};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Arc};

pub(super) const TOOLS: &str = include_str!("../../assets/ai_connect/notifications.json");

const NOTHING: &str = "Name at least one room in turnOn or turnOff.";
const BOTH: &str = "A room cannot be in turnOn and in turnOff.";
const NO_DEVICE: &str = "No phone or browser of this person is set up for notifications yet, so nothing arrives. They can switch it on in Wabi, in Settings, under Notifications.";

pub(super) fn is_mine(name: &str) -> bool {
    matches!(name, "read_my_person_notifications" | "change_my_person_notifications")
}

/// `rooms` are those open to the AI and to the member, as `bots::rooms_shared_with` gives them.
pub(super) async fn run(state: Arc<AppState>, member: Member, rooms: Vec<Value>, name: &str, args: &Value) -> Result<Value> {
    let mut out = if name == "read_my_person_notifications" {
        let on = state.push_store.push_channels_for(member.id).await;
        let rows = rooms.iter().map(|room| {
            let mut row = line(room);
            row["notifications"] = json!(room["id"].as_str().is_some_and(|id| on.contains(id)));
            row
        }).collect();
        ai_tools::slice(rows, args)
    } else {
        change(&state, member, &rooms, args).await?
    };
    if state.push_store.list_for_user(member.id).await.is_empty() {
        out["note"] = json!(NO_DEVICE);
    }
    out["contentTrust"] = json!(ai_tools::ROOM_TRUST);
    Ok(out)
}

async fn change(state: &Arc<AppState>, member: Member, rooms: &[Value], args: &Value) -> Result<Value> {
    let asked = |key: &str| -> BTreeSet<String> {
        args[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
    };
    let (mut on, off) = (asked("turnOn"), asked("turnOff"));
    if on.is_empty() && off.is_empty() {
        return Err(AppError::BadRequest(NOTHING.into()));
    }
    if !on.is_disjoint(&off) {
        return Err(AppError::BadRequest(BOTH.into()));
    }
    let room = |id: &String| rooms.iter().find(|room| room["id"] == **id);
    // One wrong id refuses it all, before anything is changed.
    if on.union(&off).any(|id| room(id).is_none()) {
        return Err(AppError::BadRequest(ai_tools::ROOM_NOT_OPEN.into()));
    }
    let before = state.push_store.push_channels_for(member.id).await;
    let mut could_not = Vec::new();
    for id in &on {
        // Notifications reach members of a room only.
        if let Err(error) = channels::join_room(state, member.id, false, id).await {
            let mut row = line(room(id).unwrap_or(&Value::Null));
            row["why"] = json!(ai_tools::words(error));
            could_not.push((id.clone(), row));
        }
    }
    on.retain(|id| !could_not.iter().any(|(closed, _)| closed == id));
    // The joining took time, in which the sign-in may have ended.
    member.require_allowed(state).await?;
    let after = push::change_channels(state, member.id, &on, &off).await?;
    let rows = |ids: Vec<&String>| ids.into_iter().filter_map(room).map(line).collect::<Vec<_>>();
    let changed = |id: &&String| before.contains(*id) != after.contains(*id);
    Ok(json!({
        "turnedOn": rows(on.iter().filter(changed).collect()),
        "turnedOff": rows(off.iter().filter(changed).collect()),
        "alreadySo": rows(on.union(&off).filter(|id| !changed(id)).collect()),
        "couldNot": could_not.into_iter().map(|(_, row)| row).collect::<Vec<_>>(),
    }))
}

fn line(room: &Value) -> Value {
    json!({"roomId": room["id"], "name": ai_tools::room_name(room), "kind": room["kind"]})
}
