//! Building a community from a blueprint (`crate::community_setup`).
//!
//! GET  /api/server-center/community-setup          — what is being built, what was built
//! POST /api/server-center/community-setup/preview  — check a blueprint and show what it would make
//! POST /api/server-center/community-setup/apply    — build exactly what a preview showed
//! POST /api/server-center/community-setup/resume   — go on after an interruption
//! POST /api/server-center/community-setup/abandon  — take back what was not opened yet
//!
//! The owner only, in person: never a bot or an AI connection. A preview gives
//! a `digest` of the blueprint and of the rooms and roles it was compared with;
//! `apply` takes that digest and refuses when either has changed.
//!
//! A set-up only adds. The order is: journal, roles, rooms (closed to
//! everybody), all gates in one save, then the rooms are opened one by one. At
//! every point where it can stop, a room is closed or has its gate.

use axum::{extract::State, http::StatusCode, response::{IntoResponse, Response}, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, HashMap}, sync::Arc};
use wabidb::{domain::{Channel, MemberRole}, engine::wabi_store::WabiStore};

use super::server_center::{self, AccessNow, CommunityRole, Gate};
use crate::{
    auth_extractor::AuthUser,
    community_setup::{self as setup, Access, Blueprint, Finished, Plan, Remark, Run, Step},
    error::{AppError, Result},
    sidecar_store::SidecarError,
    state::AppState,
};

pub fn routes() -> Router<Arc<AppState>> {
    use axum::routing::{get, post};
    Router::new()
        .route("/", get(status))
        .route("/preview", post(preview))
        .route("/apply", post(apply))
        .route("/resume", post(resume))
        .route("/abandon", post(abandon))
}

async fn require_owner(state: &AppState, auth: &AuthUser) -> Result<()> {
    if auth.is_guest || auth.is_bot || !state.is_owner(auth.user_id).await {
        return Err(AppError::Forbidden("Only the server owner can set up the community".into()));
    }
    Ok(())
}

fn journal_error(error: SidecarError) -> AppError {
    tracing::error!(%error, "the community set-up journal");
    AppError::ServiceUnavailable(match error {
        SidecarError::Unreadable(_) => format!("{} cannot be read. Repair it or put a backup back, then restart the server", setup::FILE),
        SidecarError::NotSaved(_) => "The set-up could not be noted, so nothing more was made".into(),
    })
}

fn refused(problems: Vec<Remark>) -> Response {
    (StatusCode::UNPROCESSABLE_ENTITY, Json(json!({
        "error": problems.first().map_or("The blueprint cannot be built", |problem| problem.message.as_str()),
        "problems": problems,
    }))).into_response()
}

#[derive(Deserialize)]
struct PreviewInput { blueprint: Value }

#[derive(Deserialize)]
struct ApplyInput { blueprint: Value, digest: String }

struct Compared { plan: Plan, digest: String, now: AccessNow, retention: String }

/// The plan for this blueprint on this server as it is now.
async fn compare(state: &AppState, blueprint: &Blueprint) -> Result<std::result::Result<Compared, Vec<Remark>>> {
    let now = server_center::access_now(state).await;
    let mut channels: Vec<Channel> = state.wdb.list_channels(None).await?.into_iter()
        .filter(|channel| !crate::channel_access::is_conversation(channel.channel_kind)).collect();
    channels.sort_by(|a, b| a.channel_id.cmp(&b.channel_id));
    let gated: std::collections::BTreeSet<&String> = now.min_roles.keys().chain(now.listed_roles.keys()).collect();
    let existing = setup::Existing {
        roles: now.roles.iter().map(|role| (role.id.clone(), role.name.clone())).collect(),
        max_roles: server_center::MAX_LISTED_ROLES,
        gated_rooms: gated.len(),
        max_gated_rooms: server_center::MAX_ROLE_ROOMS,
        channels,
    };
    let plan = match setup::check(blueprint, &existing) { Ok(plan) => plan, Err(problems) => return Ok(Err(problems)) };
    // How long the new rooms keep messages is part of what the owner is shown.
    let retention = server_center::privacy_default_retention(&state.config.data_dir)?;
    let seen = json!({
        "blueprint": blueprint, "retention": retention,
        "channels": existing.channels.iter().map(|c| json!([c.channel_id, c.name, c.channel_kind as u8, c.parent_id, c.position])).collect::<Vec<_>>(),
        "roles": existing.roles, "revision": now.revision, "waiting": now.wait_for_role, "minRoles": now.min_roles, "listedRoles": now.listed_roles,
    });
    let digest = hex::encode(Sha256::digest(serde_json::to_vec(&seen).map_err(anyhow::Error::from)?));
    Ok(Ok(Compared { plan, digest, now, retention }))
}

fn run_json(run: &Run) -> Value {
    json!({ "id": run.id, "name": run.blueprint.name, "step": run.step, "startedAt": run.started_at,
        "rooms": run.blueprint.rooms.len(), "roles": run.blueprint.roles.len() })
}

async fn status(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let journal = state.community_setups.journal().map_err(journal_error)?;
    let closed = state.wdb.list_channels(None).await?.iter().filter(|channel| setup::is_unfinished(channel)).count();
    Ok(Json(json!({
        "closedRooms": closed,
        "running": journal.running.as_ref().map(run_json),
        // Somebody is at work on it right now; otherwise it was interrupted.
        "working": state.community_setups.working.try_lock().is_err(),
        "finished": journal.finished,
    })))
}

async fn preview(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<PreviewInput>) -> Result<Response> {
    require_owner(&state, &auth).await?;
    let blueprint = match setup::read(&input.blueprint) { Ok(blueprint) => blueprint, Err(problems) => return Ok(refused(problems)) };
    let compared = match compare(&state, &blueprint).await? { Ok(compared) => compared, Err(problems) => return Ok(refused(problems)) };
    let journal = state.community_setups.journal().map_err(journal_error)?;
    let mut answer = compared.plan.as_json();
    answer["digest"] = json!(compared.digest);
    answer["name"] = json!(blueprint.name.trim());
    answer["retention"] = json!(compared.retention);
    answer["newMembersWait"] = json!(blueprint.new_members_wait || compared.now.wait_for_role);
    let rooms = state.wdb.list_channels(None).await?.into_iter().filter(|channel| !crate::channel_access::is_conversation(channel.channel_kind)).count();
    answer["kept"] = json!({ "rooms": rooms, "roles": compared.now.roles.len() });
    answer["running"] = json!(journal.running.as_ref().map(run_json));
    Ok(Json(answer).into_response())
}

/// Run the rest aside: a caller who hangs up does not stop a set-up half-way.
async fn aside<Fut>(state: &AppState, work: Fut) -> Result<Response>
where Fut: std::future::Future<Output = Result<Response>> + Send + 'static {
    state.instance_operations.spawn(work).await
        .map_err(|_| AppError::Internal("The community set-up stopped".into()))?
}

fn at_work() -> AppError { AppError::Conflict("A set-up is being built right now".into()) }

fn done_json(done: &Finished) -> Response {
    Json(json!({ "ok": true, "finished": done })).into_response()
}

async fn apply(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<ApplyInput>) -> Result<Response> {
    require_owner(&state, &auth).await?;
    let blueprint = match setup::read(&input.blueprint) { Ok(blueprint) => blueprint, Err(problems) => return Ok(refused(problems)) };
    let working = state.community_setups.working.clone().try_lock_owned().map_err(|_| at_work())?;
    let (making, actor) = (state.clone(), auth.user_id);
    aside(&state, async move {
        let (state, _working) = (making, working);
        let journal = state.community_setups.journal().map_err(journal_error)?;
        // Pressed twice, or the first answer got lost.
        if let Some(done) = journal.finished.iter().find(|done| done.digest == input.digest) { return Ok(done_json(done)); }
        if journal.running.is_some() {
            return Err(AppError::Conflict("An earlier set-up is not finished. Go on with it or take it back first".into()));
        }
        let compared = match compare(&state, &blueprint).await? { Ok(compared) => compared, Err(problems) => return Ok(refused(problems)) };
        if compared.digest != input.digest {
            return Err(AppError::Conflict("The blueprint or this server changed since the preview. Look at a new preview first".into()));
        }
        let run = Run {
            id: uuid::Uuid::new_v4().simple().to_string(),
            digest: compared.digest,
            started_by: actor,
            started_at: chrono::Utc::now().to_rfc3339(),
            role_ids: compared.plan.roles.iter().map(|role| (role.key.clone(), format!("community-{}", uuid::Uuid::new_v4()))).collect(),
            positions: compared.plan.rooms.iter().map(|room| (room.key.clone(), room.position)).collect(),
            room_ids: BTreeMap::new(),
            turns_waiting_on: blueprint.new_members_wait && !compared.now.wait_for_role,
            step: Step::Roles,
            blueprint,
        };
        state.community_setups.save_run(Some(&run)).map_err(journal_error)?;
        build(&state, run, Some(compared.now.revision)).await
    }).await
}

async fn resume(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Response> {
    require_owner(&state, &auth).await?;
    let working = state.community_setups.working.clone().try_lock_owned().map_err(|_| at_work())?;
    let (making, actor) = (state.clone(), auth.user_id);
    aside(&state, async move {
        let (state, _working) = (making, working);
        let journal = state.community_setups.journal().map_err(journal_error)?;
        let Some(mut run) = journal.running.clone() else { return Err(AppError::NotFound("No set-up is waiting to go on".into())) };
        // The server may have another owner by now, who goes on with it as their own.
        run.started_by = actor;
        build(&state, run, None).await
    }).await
}

/// What the plan says, worked out again from the blueprint alone. It was checked
/// against the server when it began; the server's own rooms no longer matter.
fn plan_of(run: &Run) -> Result<Plan> {
    let alone = setup::Existing { max_roles: usize::MAX, max_gated_rooms: usize::MAX, ..Default::default() };
    let mut plan = setup::check(&run.blueprint, &alone)
        .map_err(|_| AppError::Internal("The set-up that was begun does not fit this version of Wabi. Take it back and start again".into()))?;
    for room in &mut plan.rooms {
        if let Some(position) = run.positions.get(&room.key) { room.position = *position; }
    }
    Ok(plan)
}

/// Every step finds what it did already, so it can be run again from any point.
async fn build(state: &Arc<AppState>, mut run: Run, unchanged_roles: Option<u64>) -> Result<Response> {
    let setups = &state.community_setups;
    let plan = plan_of(&run)?;
    // Told before anything is made, as for a single new room.
    let retention = server_center::privacy_default_retention(&state.config.data_dir)?;
    super::retention_policy::all(&state.config.data_dir)?;
    let role_id = |key: &str| run_role(&run.role_ids, key);

    if run.step == Step::Roles {
        let mut roles = Vec::with_capacity(plan.roles.len());
        for role in &plan.roles {
            roles.push(CommunityRole { id: role_id(&role.key)?, name: role.name.clone(), description: role.description.clone(),
                self_assignable: role.self_assignable, hidden: role.hidden });
        }
        step_reached()?;
        if let Err(error) = server_center::add_setup_roles(state, roles, run.turns_waiting_on, unchanged_roles).await {
            // Nothing was made yet, so there is nothing to go on with.
            if unchanged_roles.is_some() && matches!(error, AppError::Conflict(_)) { setups.save_run(None).map_err(journal_error)?; }
            return Err(error);
        }
        step_reached()?;
        run.step = Step::Rooms;
        setups.save_run(Some(&run)).map_err(journal_error)?;
    }

    if run.step == Step::Rooms {
        // What an interrupted run made is known by its marker.
        let mut made: HashMap<String, String> = state.wdb.list_channels(None).await?.into_iter()
            .filter_map(|channel| channel.description.map(|marker| (marker, channel.channel_id))).collect();
        run.room_ids.clear();
        for room in &plan.rooms {
            let marker = setup::marker(&run.id, &room.key);
            let id = match made.remove(&marker) {
                Some(id) => id,
                None => {
                    still_owner(state, &run).await?;
                    // Deleting a room waits for this, so the folder is still there.
                    let _membership = state.membership_gate.clone().read_owned().await;
                    let parent = room.parent.as_ref().map(|key| run.room_ids.get(key).cloned()
                        .ok_or_else(|| AppError::Internal("A folder of the set-up is missing".into()))).transpose()?;
                    let mut channel = Channel::new("", room.name.as_str(), run.started_by as u64);
                    channel.channel_kind = room.kind.channel_kind();
                    channel.parent_id = parent;
                    channel.position = room.position;
                    // Closes it from its first moment on (`channel_access`).
                    channel.description = Some(marker);
                    step_reached()?;
                    state.wdb.create_room(channel).await?
                }
            };
            run.room_ids.insert(room.key.clone(), id);
        }
        step_reached()?;
        run.step = Step::Gates;
        setups.save_run(Some(&run)).map_err(journal_error)?;
    }

    let gate_of = |room: &setup::PlannedRoom| -> Result<Gate> {
        Ok(Gate {
            room: run.room_ids.get(&room.key).cloned().ok_or_else(|| AppError::Internal("A room of the set-up is missing".into()))?,
            min_role: room.access.min_role(),
            listed_roles: match &room.access { Access::Role { roles } => roles.iter().map(|role| role_id(role)).collect::<Result<Vec<_>>>()?, _ => Vec::new() },
        })
    };
    if run.step == Step::Gates {
        let gates = plan.rooms.iter().map(gate_of).collect::<Result<Vec<_>>>()?;
        step_reached()?;
        server_center::save_setup_gates(state, &gates).await?;
        step_reached()?;
        run.step = Step::Opening;
        setups.save_run(Some(&run)).map_err(journal_error)?;
    }

    for room in &plan.rooms {
        let gate = gate_of(room)?;
        let id = gate.room.clone();
        // Opened before an interruption, or deleted by the owner since: leave it.
        match state.wdb.get_channel(&id).await? {
            Some(channel) if channel.description.as_deref() == Some(setup::marker(&run.id, &room.key).as_str()) => {}
            _ => continue,
        }
        still_owner(state, &run).await?;
        super::channels::apply_channel_retention(state, &id, &retention).await?;
        if !crate::channel_access::is_member(state, run.started_by, &id).await? {
            state.wdb.add_channel_member(&id, run.started_by as u64, MemberRole::Owner).await?;
        }
        step_reached()?;
        let (wdb, words, actor, room_id) = (state.wdb.clone(), room.description.clone(), run.started_by as u64, id);
        server_center::open_setup_room(state, gate, || async move {
            wdb.update_channel(&room_id, &json!({ "description": words }), actor).await
        }).await?;
    }
    step_reached()?;

    let done = Finished {
        id: run.id.clone(), name: run.blueprint.name.trim().to_owned(), digest: run.digest.clone(), started_by: run.started_by,
        finished_at: chrono::Utc::now().to_rfc3339(), rooms: plan.rooms.len(), roles: plan.roles.len(),
    };
    setups.finish(done.clone()).map_err(journal_error)?;
    // One message instead of one for each room: every app asks for its own list,
    // where the gates apply. It names nothing.
    announce(state).await;
    Ok(done_json(&done))
}

fn run_role(ids: &BTreeMap<String, String>, key: &str) -> Result<String> {
    ids.get(key).cloned().ok_or_else(|| AppError::Internal("A role of the set-up is missing".into()))
}

async fn still_owner(state: &AppState, run: &Run) -> Result<()> {
    if state.is_owner(run.started_by).await { return Ok(()); }
    Err(AppError::Conflict("The server has another owner now, who can go on with this set-up or take it back".into()))
}

async fn announce(state: &AppState) {
    let Some(io) = state.socket_io() else { return };
    let revision = server_center::access_now(state).await.revision;
    let _ = io.broadcast().emit("channel-access-policy-updated", &json!({ "communityRolesRevision": revision })).await;
}

/// Rooms that were opened stay: people may have written in them.
async fn abandon(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Response> {
    require_owner(&state, &auth).await?;
    let working = state.community_setups.working.clone().try_lock_owned().map_err(|_| at_work())?;
    let (making, actor) = (state.clone(), auth.user_id);
    aside(&state, async move {
        let (state, _working) = (making, working);
        let journal = state.community_setups.journal().map_err(journal_error)?;
        let run = journal.running.clone();
        let mut removed = Vec::new();
        {
            let _membership = state.membership_gate.clone().write_owned().await;
            for channel in state.wdb.list_channels(None).await? {
                // One set-up runs at a time, so each of these is its own, or is from one
                // whose journal was lost with an older backup.
                if setup::is_unfinished(&channel) {
                    state.wdb.delete_channel(&channel.channel_id, actor as u64).await?;
                    removed.push(channel.channel_id);
                }
            }
        }
        if run.is_none() && removed.is_empty() { return Err(AppError::NotFound("No set-up is waiting".into())); }
        let roles: Vec<String> = run.iter().flat_map(|run| run.role_ids.values().cloned()).collect();
        let left = run.iter().flat_map(|run| run.room_ids.values()).filter(|id| !removed.contains(id)).count();
        let stop_waiting = left == 0 && run.iter().any(|run| run.turns_waiting_on);
        server_center::drop_setup_access(&state, &removed, &roles, stop_waiting).await?;
        state.community_setups.save_run(None).map_err(journal_error)?;
        announce(&state).await;
        Ok(Json(json!({ "ok": true, "removed": removed.len(), "left": left })).into_response())
    }).await
}

/// Nothing outside of tests. There it can end a set-up at this very point, the
/// way a power cut would: with an error that nobody handles.
#[cfg(not(test))]
fn step_reached() -> Result<()> { Ok(()) }
#[cfg(test)]
fn step_reached() -> Result<()> { tests::step_reached() }

#[cfg(test)]
#[path = "community_setup_tests.rs"]
mod tests;
