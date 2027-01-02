// WDB-compat shim: this file calls `state.app.wdb.X(...)` for
// methods the WDB doesn't have equivalents for yet
// (is_user_muted, get_channel_retention, mute_user, etc.).
// The compat WdbClient in `db/` returns no-op defaults for all
// of these. When WDB has the corresponding engine methods, this
// file can be migrated to use `state.app.wdb.X(...)` instead.
// The compat shim itself is a temporary layer and will be removed
// once the last socketio file is migrated.
//
// Inline socket handlers extracted from wiring.rs

use wabidb::domain::MemberRole;

/// The emoji list as clients get it: without who uploaded each. No app shows
/// it, and a guest is not told about people outside its rooms.
pub(crate) fn emote_list(emotes: &[wabidb::domain::Emote]) -> Value {
    let mut list = json!(emotes);
    for emote in list.as_array_mut().into_iter().flatten().filter_map(Value::as_object_mut) {
        emote.remove("created_by_user_id");
    }
    list
}

#[allow(dead_code)]
pub async fn handle_get_emojis(socket: SocketRef, state: &SioState) {
    if resolve_identity(&socket, state).await.is_none() { return; }
    match state.app.wdb.get_emotes().await {
        Ok(emotes) => {
            let _ = socket.emit("emojis-list", &emote_list(&emotes));
        }
        Err(e) => {
            warn!("[sio] get-emojis failed: {}", e);
            let _ = socket.emit("emojis-list", &json!([]));
        }
    }
}

/// Delete a custom emoji by name. Admin-only: emotes are server-wide assets.
/// Payload may be a plain string name or `{ name: ... }`.
#[allow(dead_code)]
pub async fn handle_delete_emoji(
    socket: SocketRef,
    data: Value,
    state: &SioState,
    io: &SocketIo,
) {
    let name = data
        .as_str()
        .map(|s| s.to_string())
        .or_else(|| data.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    if name.is_empty() {
        let _ = socket.emit("delete-emoji-error", &json!({ "error": "Missing emoji name" }));
        return;
    }

    let Some(identity) = resolve_identity(&socket, state).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(caller_id).await {
        warn!("[sio] delete-emoji: user {} not authorized", caller_id);
        let _ = socket.emit("delete-emoji-error", &json!({ "error": "Only admins can delete emojis" }));
        return;
    }

    // An emote belongs to its uploader: an admin deletes its own and those
    // uploaded by a lower rank. An unknown uploader is the owner's alone.
    let emotes = match state.app.wdb.get_emotes().await {
        Ok(emotes) => emotes,
        Err(e) => {
            warn!("[sio] delete-emoji: could not read emotes: {}", e);
            let _ = socket.emit("delete-emoji-error", &json!({ "error": "Emoji could not be checked" }));
            return;
        }
    };
    if let Some(emote) = emotes.iter().find(|emote| emote.name == name) {
        let creator = emote.created_by_user_id as i64;
        let allowed = creator == caller_id
            || if creator == 0 {
                state.app.is_owner(caller_id).await
            } else {
                state.app.outranks(caller_id, creator).await
            };
        if !allowed {
            warn!("[sio] delete-emoji: user {} may not delete emoji uploaded by {}", caller_id, creator);
            let _ = socket.emit("delete-emoji-error", &json!({ "error": "You can only delete emoji uploaded by members of lower rank" }));
            return;
        }
    }

    if let Err(e) = state.app.wdb.delete_emote(&name).await {
        warn!("[sio] delete-emoji failed: {}", e);
        let _ = socket.emit("delete-emoji-error", &json!({ "error": "Failed to delete emoji" }));
        return;
    }

    let emotes = state.app.wdb.get_emotes().await.unwrap_or_default();
    drop(io.emit("emojis-list", &emote_list(&emotes)).await);
    let _ = socket.emit("delete-emoji-success", &json!({ "name": name }));
}

#[allow(dead_code)]
pub async fn handle_get_role_definitions(socket: SocketRef, _io: &SocketIo, state: &SioState) {
    if resolve_identity(&socket, state).await.is_none() { return; }
    let full = manages_lore_roles(state, &socket).await;
    let _ = socket.emit("role-definitions-updated", &role_catalog_for(state, full));
}

/// Who is shown the Lore role settings: the owner, configured admins and
/// holders of the Admin role, as on GitHub. Never a guest, and never a bot
/// (`is_admin`).
async fn manages_lore_roles(state: &SioState, device: &SocketRef) -> bool {
    if device.extensions.get::<GuestViewer>().is_some() { return false; }
    let Some(user_id) = device.extensions.get::<SioIdentity>().filter(|identity| !identity.is_guest).map(|identity| identity.user_id) else { return false };
    state.app.is_admin(user_id).await
}

/// The catalogue as one device may see it. Without `full` it has the names and
/// colours that badges need, and neither what a role may do in Lore nor the
/// default policy.
fn role_catalog_for(state: &SioState, full: bool) -> Value {
    let mut catalog = server_role_catalog(&state.app.lore_roles);
    if !full {
        if let Some(catalog) = catalog.as_object_mut() { catalog.remove("defaultPolicy"); }
        for role in catalog["roles"].as_array_mut().into_iter().flatten().filter_map(Value::as_object_mut) {
            role.remove("capabilities");
        }
    }
    catalog
}

/// Server RBAC catalog for the moderation menu, built FROM this server's own
/// LoreRoleStore (single source of truth shared with the admin role editor).
/// Send it through `role_catalog_for`: only those who manage the Lore roles get
/// `capabilities` and `defaultPolicy`. Shape kept
/// stable: `{ roles: [{roleName, displayName, priority, description, color,
/// isHoisted, capabilities?}], canRename: false }`, plus `defaultPolicy` for
/// the editor. `mod`/`guest` are NOT lore roles — they stay listed for the
/// moderation menu with no capabilities array. Custom (unknown-id) roles ride
/// at member-level priority.
fn server_role_catalog(store: &crate::lore_roles::LoreRoleStore) -> Value {
    let defs: std::collections::HashMap<String, crate::lore_roles::LoreRoleDef> =
        store.list_roles().into_iter().map(|d| (d.id.clone(), d)).collect();
    catalog_from_defs(&defs, &store.default_policy())
}

fn lore_catalog_priority(id: &str) -> i64 {
    match id {
        "owner" => 400,
        "admin" => 300,
        "developer" => 260,
        "mod" => 200,
        "artist" => 120,
        "member" => 100,
        "guest" => 0,
        _ => 100,
    }
}

fn catalog_from_defs(
    defs: &std::collections::HashMap<String, crate::lore_roles::LoreRoleDef>,
    default_policy: &str,
) -> Value {
    const MOD_DESCRIPTION: &str =
        "Moderates conversations using the server's moderation controls.";
    const GUEST_DESCRIPTION: &str =
        "An unregistered visitor. Guest access follows server policies and is not an assignable member role.";

    let mut roles: Vec<Value> = Vec::new();
    // Fixed moderation-menu order; store-backed entries resolve by id.
    for id in ["owner", "admin", "developer", "mod", "artist", "member"] {
        if id == "mod" {
            roles.push(json!({
                "roleName": "mod", "displayName": "Moderator",
                "priority": lore_catalog_priority("mod"),
                "description": MOD_DESCRIPTION, "color": null, "isHoisted": false,
            }));
            continue;
        }
        match defs.get(id) {
            Some(def) => roles.push(json!({
                "roleName": def.id, "displayName": def.name,
                "priority": lore_catalog_priority(&def.id),
                "description": def.description, "color": null, "isHoisted": false,
                "capabilities": def.capabilities,
            })),
            None => continue,
        }
    }
    // Custom roles (anything outside the fixed set), sorted by id.
    let mut custom: Vec<&crate::lore_roles::LoreRoleDef> = defs
        .values()
        .filter(|d| !["owner", "admin", "developer", "artist", "member"].contains(&d.id.as_str()))
        .collect();
    custom.sort_by(|a, b| a.id.cmp(&b.id));
    for def in custom {
        roles.push(json!({
            "roleName": def.id, "displayName": def.name,
            "priority": lore_catalog_priority(&def.id),
            "description": def.description, "color": null, "isHoisted": false,
            "capabilities": def.capabilities,
        }));
    }
    roles.push(json!({
        "roleName": "guest", "displayName": "Guest", "priority": lore_catalog_priority("guest"),
        "description": GUEST_DESCRIPTION, "color": null, "isHoisted": false,
    }));
    json!({ "roles": roles, "canRename": false, "defaultPolicy": default_policy })
}

/// Shared admin gate for the lore-roles CRUD surface. Mirrors
/// `handle_assign_role`: `resolve_identity` + `!is_guest` +
/// `state.app.is_admin`. Emits `lore-roles-error` on denial.
async fn require_lore_roles_admin(
    socket: &SocketRef,
    state: &SioState,
    request_id: &Value,
) -> Option<i64> {
    match resolve_identity(socket, state).await {
        Some(identity)
            if !identity.is_guest && state.app.is_admin(identity.user_id).await =>
        {
            Some(identity.user_id)
        }
        Some(identity) => {
            warn!("[sio] lore-roles: user {} not authorized", identity.user_id);
            let _ = socket.emit(
                "lore-roles-error",
                &json!({ "requestId": request_id, "error": "Only admins can manage Lore roles" }),
            );
            None
        }
        None => None,
    }
}

/// After a saved change of the Lore roles. Those who manage them get the new
/// settings; other registered accounts get `lore-roles-changed {}`; a guest
/// gets nothing, except the catalogue when a name in it changed (`before` is
/// the catalogue without settings as it was).
async fn publish_lore_roles(state: &SioState, io: &SocketIo, before: &Value) {
    let settings = state.app.lore_roles.snapshot();
    let (full, public) = (role_catalog_for(state, true), role_catalog_for(state, false));
    let mut managers: HashMap<i64, bool> = HashMap::new();
    for device in io.sockets() {
        let Some((user_id, guest)) = device.extensions.get::<SioIdentity>().map(|identity| (identity.user_id, identity.is_guest)) else { continue };
        if guest || device.extensions.get::<GuestViewer>().is_some() {
            if public != *before { let _ = device.emit("role-definitions-updated", &public); }
            continue;
        }
        let manages = match managers.get(&user_id) {
            Some(manages) => *manages,
            None => {
                let manages = manages_lore_roles(state, &device).await;
                managers.insert(user_id, manages);
                manages
            }
        };
        if manages {
            let _ = device.emit("lore-roles-updated", &settings);
            let _ = device.emit("role-definitions-updated", &full);
        } else {
            let _ = device.emit("lore-roles-changed", &json!({}));
            let _ = device.emit("role-definitions-updated", &public);
        }
    }
}

#[allow(dead_code)]
pub async fn handle_lore_roles_list(socket: SocketRef, data: Value, state: &SioState, _io: &SocketIo) {
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    if require_lore_roles_admin(&socket, state, &request_id).await.is_none() {
        return;
    }
    let _ = socket.emit("lore-roles-updated", &state.app.lore_roles.snapshot());
}

#[allow(dead_code)]
pub async fn handle_lore_roles_upsert(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let before = role_catalog_for(state, false);
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    if require_lore_roles_admin(&socket, state, &request_id).await.is_none() {
        return;
    }
    let raw_id = data
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let name = data
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    // The store additionally refuses any capability reduction below ALL for
    // the admin id, and fully locks the owner id.
    let id = if raw_id.is_empty() {
        crate::lore_roles::slugify_name(&name)
    } else {
        raw_id
    };
    let description: String = data
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(280)
        .collect();
    let capabilities: Vec<String> = data
        .get("capabilities")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|c| c.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let def = crate::lore_roles::LoreRoleDef { id, name, description, capabilities };
    match state.app.lore_roles.upsert(def) {
        Ok(_) => publish_lore_roles(state, io, &before).await,
        Err(error) => {
            let _ = socket.emit("lore-roles-error", &json!({ "requestId": request_id, "error": error }));
        }
    }
}

#[allow(dead_code)]
pub async fn handle_lore_roles_delete(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let before = role_catalog_for(state, false);
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    if require_lore_roles_admin(&socket, state, &request_id).await.is_none() {
        return;
    }
    let id = data
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if id.is_empty() {
        let _ = socket.emit("lore-roles-error", &json!({ "requestId": request_id, "error": "Missing role id" }));
        return;
    }
    match state.app.lore_roles.delete(&id) {
        Ok(()) => publish_lore_roles(state, io, &before).await,
        Err(error) => {
            let _ = socket.emit("lore-roles-error", &json!({ "requestId": request_id, "error": error }));
        }
    }
}

#[allow(dead_code)]
pub async fn handle_lore_roles_set_default(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let before = role_catalog_for(state, false);
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    if require_lore_roles_admin(&socket, state, &request_id).await.is_none() {
        return;
    }
    let policy = data.get("policy").and_then(|v| v.as_str()).unwrap_or("");
    match state.app.lore_roles.set_default_policy(policy) {
        Ok(_) => publish_lore_roles(state, io, &before).await,
        Err(error) => {
            let _ = socket.emit("lore-roles-error", &json!({ "requestId": request_id, "error": error }));
        }
    }
}

/// "Guests may change files" (owner's answer 5).
#[allow(dead_code)]
pub async fn handle_lore_roles_set_guest_files(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let before = role_catalog_for(state, false);
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    if require_lore_roles_admin(&socket, state, &request_id).await.is_none() {
        return;
    }
    let outcome = match data.get("allowed").and_then(Value::as_bool) {
        Some(allowed) => state.app.lore_roles.set_guest_file_changes(allowed).map(|_| ()),
        None => Err("allowed must be true or false".to_string()),
    };
    match outcome {
        Ok(()) => publish_lore_roles(state, io, &before).await,
        Err(error) => {
            let _ = socket.emit("lore-roles-error", &json!({ "requestId": request_id, "error": error }));
        }
    }
}

fn parse_server_role(value: &str) -> Option<(MemberRole, &'static str)> {
    match value.trim().to_ascii_lowercase().as_str() {
        "owner" => Some((MemberRole::Owner, "Owner")),
        "admin" => Some((MemberRole::Admin, "Admin")),
        "mod" | "moderator" => Some((MemberRole::Moderator, "Moderator")),
        // Artist/Developer are workspace (RBAC-event) role strings, not
        // channel-scoped MemberRole variants, so they ride on
        // MemberRole::Member while the stored payload role ("Artist" /
        // "Developer") carries the real tier for the Lore gates.
        "developer" => Some((MemberRole::Member, "Developer")),
        "artist" => Some((MemberRole::Member, "Artist")),
        "member" => Some((MemberRole::Member, "Member")),
        _ => None,
    }
}

/// The rooms whose access can depend on this person's roles, and which of them
/// the person sees. Made before the membership gate; `seen.confirmed` under it.
async fn rooms_before_role_change(state: &SioState, io: &SocketIo, data: &Value) -> RoomsSeen {
    let target = data.get("targetUserId").and_then(Value::as_i64).unwrap_or(0);
    let rooms = crate::api::server_center::role_bound_rooms(&state.app).await;
    rooms_seen(&state.app, io, Some(target), rooms).await
}

/// After a server role was given or taken: close what the person may no longer
/// open. They are told only about rooms they saw.
async fn close_rooms_after_role_change(state: &SioState, io: &SocketIo, user_id: i64, seen: &RoomsSeen) {
    for channel_id in crate::api::server_center::gated_channel_ids(&state.app).await {
        if !matches!(crate::channel_access::channel_role_allows(&state.app, user_id, &channel_id).await, Ok(true)) {
            evict_channel_user_seen(io, &state.app, &channel_id, user_id, seen).await;
        }
    }
    crate::api::server_center::evict_inherited_voice_policy(io, &state.app, Some(user_id), seen).await;
    leave_rooms_without_access(io, &state.app, user_id).await;
    refresh_unsure(io, seen);
    emit_staff_action(io, user_id, "channel-access-policy-updated", &json!({ "roleChangedUserId": user_id }));
}

/// Every room that moving these voice rooms can close, and who sees them now.
async fn rooms_before_relink(state: &SioState, io: &SocketIo, moved: impl IntoIterator<Item = String>) -> (Vec<String>, Option<RoomsSeen>) {
    let mut rooms = breakout_ids(&state.app).await;
    rooms.extend(moved);
    let seen = rooms_seen(&state.app, io, None, rooms.clone()).await;
    (rooms, Some(seen))
}

async fn publish_server_role(user_id: i64, state: &SioState, io: &SocketIo) {
    let role = effective_user_role(state, Some(user_id), true).await;
    emit_staff_action(io, user_id, "user-role-updated", &json!({
        "dbUserId": user_id, "highestRole": role, "roles": [role],
    }));
}

#[allow(dead_code)]
pub async fn handle_assign_role(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo, seen: RoomsSeen) {
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    let target_user_id = data.get("targetUserId").and_then(|v| v.as_i64()).unwrap_or(0);
    let role_input = data.get("roleName").and_then(|v| v.as_str()).unwrap_or("");

    let Some((role, role_name)) = parse_server_role(role_input).filter(|_| target_user_id > 0) else {
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Choose a valid member role" }));
        return;
    };

    let Some(identity) = resolve_identity(&socket, state).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(caller_id).await {
        warn!("[sio] assign-role: user {} not authorized", caller_id);
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Only admins can assign roles" }));
        return;
    }

    if !matches!(state.app.wdb.get_user(target_user_id as u64).await,
        Ok(Some(user)) if !user.password_hash.is_empty() && user.is_active) {
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Roles can only be assigned to active registered members" }));
        return;
    }
    // Bots are never staff (see `AppState::is_admin`); only Member and the
    // Lore tiers, which ride on MemberRole::Member, may be stored for one.
    if role != MemberRole::Member && state.app.is_bot_user(target_user_id as u64).await {
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Bots cannot hold moderator or admin roles" }));
        return;
    }

    // The server owner is protected: cannot be demoted or reassigned by
    // anyone (including other admins). Only the owner may grant the Owner
    // role, and only to themselves or another user.
    let target_is_owner = state.app.is_owner(target_user_id).await;
    if target_is_owner && role != MemberRole::Owner {
        warn!("[sio] assign-role: refusing to demote server owner {}", target_user_id);
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "The server owner's role cannot be changed" }));
        return;
    }
    if role == MemberRole::Owner {
        // Ownership transfer is handled by a dedicated endpoint (Phase 2);
        // this path may only reaffirm the current owner, never mint a
        // second owner that the `is_owner` check wouldn't recognize.
        if !state.app.is_owner(caller_id).await || target_user_id != caller_id {
            warn!("[sio] assign-role: illegal Owner assignment by {}", caller_id);
            let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Ownership transfer is not permitted here" }));
            return;
        }
    }

    if state.app.config.admin_user_ids.contains(&target_user_id) && role != MemberRole::Admin {
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id,
            "error": "This member is a configured administrator. Change the server configuration to remove administrator access." }));
        return;
    }

    // Changing another account's role is a staff power on that account: the
    // caller must strictly outrank it, and may grant only roles below its own
    // rank, so only the owner makes an administrator. While the owner's
    // staff_peer_actions switch is on, an admin may also demote a different
    // admin (to Moderator or Member only, by the grant ceiling below); the
    // event records that admin as the one who did it.
    if target_user_id != caller_id {
        if let Some(refusal) = crate::member_ai::staff_refusal(&state.app, caller_id, target_user_id).await {
            let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": refusal.text() }));
            return;
        }
        if !state.app.outranks_or_peer(crate::state::PeerAction::DemoteAdmin, caller_id, target_user_id).await {
            warn!("[sio] assign-role: user {} does not outrank {}", caller_id, target_user_id);
            let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id,
                "error": "Only the server owner can change another administrator's role" }));
            return;
        }
        // Lifting a server ban on an admin stays with the owner. Without this a
        // demotion through the switch made them a member whom any admin unbans.
        if !state.app.outranks(caller_id, target_user_id).await {
            let banned = match state.app.get_blacklist().await {
                Some(blacklist) => blacklist.is_user_banned(target_user_id).await.is_some(),
                None => true,
            };
            if banned {
                let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id,
                    "error": "Only the server owner can change the role of an administrator who is banned" }));
                return;
            }
        }
        let role_rank = match role {
            MemberRole::Owner => 3,
            MemberRole::Admin => 2,
            MemberRole::Moderator => 1,
            _ => 0,
        };
        if role_rank >= state.app.staff_rank(caller_id).await.unwrap_or(0) {
            warn!("[sio] assign-role: user {} may not grant {}", caller_id, role_name);
            let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id,
                "error": "Only the server owner can make an administrator" }));
            return;
        }
    }

    // Making an administrator asks for the password again (question 11): the
    // caller's own step-up token, minted in the last two minutes and not
    // revoked. It is checked under the revocation reader this event's
    // identity already holds until the handler returns, so a sign-out that
    // revokes the step-up either lands first (and refuses here) or waits for
    // this one grant to be written. A second reader is never taken: a queued
    // writer would block it for good. Other roles are unchanged.
    if role == MemberRole::Admin {
        let proof = match data.get("stepupToken").and_then(|v| v.as_str()) {
            Some(token) => crate::auth_extractor::decode_token(token, &state.app.config.jwt_secret).await.ok()
                .filter(|claims| crate::auth_extractor::validate_stepup_claims(claims, caller_id).is_ok()),
            None => None,
        };
        let now = chrono::Utc::now().timestamp();
        let fresh = match (proof, identity.revocations()) {
            (Some(claims), Some(revocations)) =>
                !revocations.is_revoked(&claims.jti, caller_id, claims.iat)
                    && now - crate::auth_extractor::stepup_made_at(claims.iat, claims.exp) <= 120,
            _ => false,
        };
        if !fresh {
            warn!("[sio] assign-role: user {} made no recent step-up to grant Admin", caller_id);
            let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id,
                "error": "Re-enter your password to make an administrator", "stepupRequired": true }));
            return;
        }
    }

    let seen = confirm_seen(seen, &state.app, io, &[]).await;
    // One authoritative RBAC event. A second write to an empty channel's
    // membership is unrelated to server roles and can fail independently.
    if let Err(e) = state.app.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": target_user_id,
        "workspaceId": "default-workspace",
        "role": role_name,
        "assignedBy": caller_id,
    })).await {
        warn!("[sio] assign-role: failed to assign role: {}", e);
        let _ = socket.emit("assign-role-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Failed to assign role" }));
        return;
    }

    publish_server_role(target_user_id, state, io).await;
    drop(socket.emit("assign-role-success", &json!({ "requestId": request_id, "targetUserId": target_user_id, "role": role_name })));
    close_rooms_after_role_change(state, io, target_user_id, &seen).await;
}

/// Admin ban surface backed by the durable file-backed blacklist manager.
/// Mirrors `handle_assign_role`: same identity resolution, admin gate, and
/// active-registered-member target validation, plus ban-specific protections
/// (no self-ban, owner is unbannable, non-owner admins cannot ban admins).
#[allow(dead_code)]
pub async fn handle_admin_ban_user(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    let target_user_id = data.get("targetUserId").and_then(|v| v.as_i64()).unwrap_or(0);
    let reason: String = data.get("reason").and_then(|v| v.as_str()).unwrap_or("").trim().chars().take(200).collect();
    let reason = if reason.is_empty() { "Banned by administrator".to_string() } else { reason };

    if target_user_id <= 0 {
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Choose a valid member to ban" }));
        return;
    }

    // Dispatch already holds membership WRITE. This callback publishes a
    // credential denial, so validate and retain its caller under that writer
    // instead of joining the ordinary retained-reader callback scope.
    let mut revocations = state.app.revocations.clone().write_owned().await;
    let Some(identity) = resolve_identity_under(&socket, state, &revocations).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(caller_id).await {
        warn!("[sio] admin-ban-user: user {} not authorized", caller_id);
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Only admins can ban users" }));
        return;
    }

    if !matches!(state.app.wdb.get_user(target_user_id as u64).await,
        Ok(Some(user)) if !user.password_hash.is_empty() && user.is_active) {
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Bans can only be applied to active registered members" }));
        return;
    }

    if target_user_id == caller_id {
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "You cannot ban yourself" }));
        return;
    }

    if state.app.is_owner(target_user_id).await {
        warn!("[sio] admin-ban-user: refusing to ban server owner {}", target_user_id);
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "The server owner cannot be banned" }));
        return;
    }

    if let Some(refusal) = crate::member_ai::staff_refusal(&state.app, caller_id, target_user_id).await {
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": refusal.text() }));
        return;
    }

    // Strict rank, as `handle_assign_role`: a non-owner admin may not ban
    // another admin, or an account whose stored role does not decode (an
    // unknown rank fails closed); the owner may ban anyone else including
    // admins.
    if !state.app.is_owner(caller_id).await && !state.app.outranks(caller_id, target_user_id).await {
        warn!("[sio] admin-ban-user: non-owner admin {} tried to ban admin {}", caller_id, target_user_id);
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Only the server owner can ban another administrator" }));
        return;
    }

    let Some(blacklist) = state.app.get_blacklist().await else {
        warn!("[sio] admin-ban-user: blacklist manager unavailable");
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Ban enforcement is currently unavailable" }));
        return;
    };
    if let Err(error) = blacklist.add_user(target_user_id, &reason, None).await {
        warn!("[sio] could not persist ban for user {}: {}", target_user_id, error);
        drop(revocations);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Ban could not be saved" }));
        return;
    }
    // Before the sign-out below, which may fail while the ban stays.
    crate::api::tailcat::refresh_private_access(&state.app.tailcat);
    state.app.bot_sponsors.end_shares_of(target_user_id);

    let operation = wabidb::projections::auth_revocations::Operation::UserFloor {
        user_id: target_user_id,
        floor: revocations.next_user_floor(target_user_id, chrono::Utc::now().timestamp()),
        exempt_jtis: vec![],
        clear_legacy: true,
    };
    let committed = crate::auth_revocations::commit(
        state.app.wdb.engine(), false, vec![operation.clone()],
    ).await;
    // Also when that failed: the ban itself is saved, and the account is cut off below.
    state.app.livekit_removals().credentials_changed(&operation);
    if let Err(error) = committed {
        warn!("[sio] could not durably revoke banned user sessions: {}", error);
        drop(revocations);
        crate::socketio::evict_server_user(&io, target_user_id);
        let _ = socket.emit("admin-ban-error", &json!({ "requestId": request_id,
            "targetUserId": target_user_id, "error": "Session revocation could not be saved" }));
        return;
    }
    crate::auth_credentials::publish_operation(&mut revocations, operation);
    drop(revocations);
    disconnect_revoked_sockets(io, &state.app.config.jwt_secret, &state.app.revocations).await;

    // Reuse the established revoked-session mechanism (`auth-revoked` +
    // disconnect, cf. `resolve_identity` in shared.rs): evict every live
    // socket authenticated as the banned user so the ban takes effect
    // immediately instead of on their next request.
    for device in io.sockets() {
        if device.extensions.get::<SioIdentity>().is_some_and(|id| id.user_id == target_user_id) {
            let _ = device.emit("auth-revoked", &json!({ "reason": "You have been banned from this server" }));
            cut_off(device);
        }
    }

    let _ = socket.emit("admin-ban-success", &json!({ "requestId": request_id, "targetUserId": target_user_id, "reason": reason }));
    // Every registered account keeps its ban mirror in sync, and guests are
    // told nothing; the staff reason and acting account stay in the
    // requester's own ack above.
    emit_staff_action(io, target_user_id, "user-banned", &json!({ "targetUserId": target_user_id }));
}

/// Admin unban surface: removes the target from the durable blacklist.
/// Same gate and target validation as the ban path. Lifting a ban is a staff
/// power on the banned account and needs strictly higher rank: an admin may
/// lift a ban on a lower rank, and only the owner lifts one on an admin.
#[allow(dead_code)]
pub async fn handle_admin_unban_user(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let request_id = data.get("requestId").cloned().unwrap_or(Value::Null);
    let target_user_id = data.get("targetUserId").and_then(|v| v.as_i64()).unwrap_or(0);

    if target_user_id <= 0 {
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Choose a valid member to unban" }));
        return;
    }

    let Some(identity) = resolve_identity(&socket, state).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(caller_id).await {
        warn!("[sio] admin-unban-user: user {} not authorized", caller_id);
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Only admins can unban users" }));
        return;
    }

    if !matches!(state.app.wdb.get_user(target_user_id as u64).await,
        Ok(Some(user)) if !user.password_hash.is_empty() && user.is_active) {
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Unbans can only be applied to active registered members" }));
        return;
    }

    if let Some(refusal) = crate::member_ai::staff_refusal(&state.app, caller_id, target_user_id).await {
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": refusal.text() }));
        return;
    }

    // Lifting a server ban on an admin stays with the owner whatever the
    // owner's staff_peer_actions switch says; the strict check below already
    // refuses it, and this inline guard keeps it so if that check changes.
    if !state.app.is_owner(caller_id).await && state.app.is_admin(target_user_id).await {
        warn!("[sio] admin-unban-user: non-owner {} tried to unban admin {}", caller_id, target_user_id);
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Only the server owner can lift a ban on an administrator" }));
        return;
    }

    if !state.app.outranks(caller_id, target_user_id).await {
        warn!("[sio] admin-unban-user: user {} does not outrank {}", caller_id, target_user_id);
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Only the server owner can lift a ban on an administrator" }));
        return;
    }

    let Some(blacklist) = state.app.get_blacklist().await else {
        warn!("[sio] admin-unban-user: blacklist manager unavailable");
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Ban enforcement is currently unavailable" }));
        return;
    };
    if let Err(error) = blacklist.remove_user(target_user_id).await {
        warn!("[sio] could not persist unban for user {}: {}", target_user_id, error);
        let _ = socket.emit("admin-unban-error", &json!({ "requestId": request_id, "targetUserId": target_user_id, "error": "Unban could not be saved" }));
        return;
    }
    crate::api::tailcat::refresh_private_access(&state.app.tailcat);

    let _ = socket.emit("admin-unban-success", &json!({ "requestId": request_id, "targetUserId": target_user_id }));
    emit_staff_action(io, target_user_id, "user-unbanned", &json!({ "targetUserId": target_user_id }));
}

pub async fn handle_toggle_reception(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let Some(identity) = resolve_identity(&socket, state).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest || !state.app.is_owner(caller_id).await {
        warn!("[sio] toggle-reception: user {} not authorized", caller_id);
        let _ = socket.emit("toggle-reception-error", &json!({ "error": "Only the server owner can manage Reception" }));
        return;
    }

    let enabled = data.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let _ = io.emit("toggle-reception-success", &json!({ "enabled": enabled })).await;
}

#[allow(dead_code)]
pub async fn handle_remove_role(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo, seen: RoomsSeen) {
    let target_user_id = data.get("targetUserId").and_then(|v| v.as_i64()).unwrap_or(0);
    let role_input = data.get("roleName").and_then(|v| v.as_str()).unwrap_or("");
    let Some((_, role_name)) = parse_server_role(role_input).filter(|_| target_user_id > 0) else {
        let _ = socket.emit("remove-role-error", &json!({ "targetUserId": target_user_id, "error": "Choose a valid member role" }));
        return;
    };

    let Some(identity) = resolve_identity(&socket, state).await else { return; };
    let caller_id = identity.user_id;
    if identity.is_guest || !state.app.is_admin(caller_id).await {
        warn!("[sio] remove-role: user {} not authorized", caller_id);
        let _ = socket.emit("remove-role-error", &json!({ "error": "Only admins can remove roles" }));
        return;
    }

    // The server owner's role can never be removed.
    if state.app.is_owner(target_user_id).await {
        warn!("[sio] remove-role: refusing to remove role from owner {}", target_user_id);
        let _ = socket.emit("remove-role-error", &json!({ "error": "The server owner's role cannot be changed" }));
        return;
    }

    if state.app.config.admin_user_ids.contains(&target_user_id) {
        let _ = socket.emit("remove-role-error", &json!({ "targetUserId": target_user_id,
            "error": "This member is a configured administrator. Change the server configuration to remove administrator access." }));
        return;
    }

    if let Some(refusal) = crate::member_ai::staff_refusal(&state.app, caller_id, target_user_id).await {
        let _ = socket.emit("remove-role-error", &json!({ "targetUserId": target_user_id, "error": refusal.text() }));
        return;
    }
    // Same hierarchy as `handle_admin_ban_user`: a non-owner admin may not
    // strip another administrator's role.
    if !state.app.is_owner(caller_id).await && !state.app.outranks(caller_id, target_user_id).await {
        warn!("[sio] remove-role: non-owner admin {} tried to change admin {}", caller_id, target_user_id);
        let _ = socket.emit("remove-role-error", &json!({ "targetUserId": target_user_id,
            "error": "Only the server owner can change another administrator's role" }));
        return;
    }

    if !matches!(state.app.wdb.get_user(target_user_id as u64).await,
        Ok(Some(user)) if !user.password_hash.is_empty() && user.is_active) {
        let _ = socket.emit("remove-role-error", &json!({ "error": "Choose an active registered member" }));
        return;
    }

    let seen = confirm_seen(seen, &state.app, io, &[]).await;
    if let Err(e) = state.app.wdb.ingest_event("rbac", "remove_role", &json!({
        "userId": target_user_id,
        "workspaceId": "default-workspace",
        "role": role_name,
    })).await {
        warn!("[sio] remove-role: failed: {}", e);
        let _ = socket.emit("remove-role-error", &json!({ "error": "Failed to remove role" }));
        return;
    }

    publish_server_role(target_user_id, state, io).await;
    let _ = socket.emit("remove-role-success", &json!({ "targetUserId": target_user_id, "role": "Member" }));
    close_rooms_after_role_change(state, io, target_user_id, &seen).await;
}

#[allow(dead_code)]
pub async fn handle_update_channel_settings(socket: SocketRef, data: Value, state: &SioState, io: &SocketIo) {
    let channel_id = match data.get("channelId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    // Frontend emits { channelId, settings: { name, description, autoDeleteAfter, ... } }
    // Accept flat fields too for older clients.
    let settings = data.get("settings").cloned().unwrap_or_else(|| data.clone());

    // Moving a Voice room changes who may access it and its breakouts when
    // either parent is Voice: hold the admission writer across the write and
    // the evictions. Every other settings change keeps the shared reader.
    // Membership precedes credentials, so the lock is chosen from store reads
    // and the handshake account before require_socket_channel takes this
    // event's revocations reader; a non-admin never queues the writer.
    let relink = settings.get("parentId").is_some_and(|p| p.is_string() || p.is_null())
        && matches!(state.app.wdb.get_channel(&channel_id).await,
            Ok(Some(c)) if c.channel_kind == wabidb::domain::ChannelKind::Voice);
    let writer_wanted = relink && match socket.extensions.get::<SioIdentity>() {
        Some(handshake) if !handshake.is_guest => state.app.is_admin(handshake.user_id).await,
        _ => false,
    };
    // Who sees the rooms until now, worked out before anybody has to wait.
    // A move can also close a room to AI accounts, whatever its kind.
    let moves = settings.get("parentId").is_some_and(|parent| parent.is_string() || parent.is_null());
    // The writer below always comes with a note: without one nobody would be
    // put out of a room that the move closed.
    let admin = writer_wanted || match socket.extensions.get::<SioIdentity>().filter(|handshake| !handshake.is_guest).map(|handshake| handshake.user_id) {
        Some(user_id) if moves => state.app.is_admin(user_id).await,
        _ => false,
    };
    let (rooms, seen) = if admin { rooms_before_relink(state, io, [channel_id.clone()]).await } else { (vec![], None) };
    let (_shared_membership, relink_membership) = if writer_wanted {
        (None, Some(state.app.membership_gate.write().await))
    } else {
        (Some(state.app.membership_gate.clone().read_owned().await), None)
    };
    let seen = match seen { Some(seen) => Some(confirm_seen(seen, &state.app, io, &rooms).await), None => None };

    let Some(identity) = require_socket_channel(&socket, state, &channel_id, "channel-settings-error").await else { return; };
    let caller_id = identity.user_id;
    if matches!(state.app.wdb.get_channel_kind(&channel_id).await.as_deref(), Some("group" | "dm")) {
        let _ = socket.emit("channel-settings-error", &json!({"channelId":channel_id,"error":"Use the conversation settings flow"}));
        return;
    }
    if identity.is_guest || !state.app.is_admin(caller_id).await {
        warn!("[sio] update-channel-settings: user {} not authorized", caller_id);
        return;
    }

    // Ordinary channels have no persisted/enforced minimum-role gate. Reject
    // the entire legacy request before retention or other settings can change.
    if data.get("minRole").is_some() || settings.get("minRole").is_some() {
        let _ = socket.emit("channel-settings-error", &json!({
            "code": "unsupported",
            "error": "Minimum-role channel restrictions are not available. No channel settings were changed.",
            "channelId": channel_id,
        }));
        return;
    }

    if relink && relink_membership.is_none() {
        warn!("[sio] update-channel-settings: user {} not authorized to relink", caller_id);
        return;
    }
    let new_parent = settings.get("parentId").and_then(Value::as_str);
    if relink && !matches!(state.app.wdb.get_channel(&channel_id).await, Ok(Some(c)) if c.parent_id.as_deref() == new_parent) {
        if let Some(error) = unlink_refusal(state, caller_id, &channel_id).await {
            let _ = socket.emit("channel-settings-error", &json!({ "channelId": channel_id, "error": error }));
            return;
        }
    }
    // Held from the loop check until the parent is written (see
    // channel_tree_lock); only a request that carries parentId takes it.
    let tree = match settings.get("parentId") {
        Some(_) => Some(state.app.channel_tree_lock.lock().await),
        None => None,
    };
    if let Some(parent) = settings.get("parentId").and_then(|v| v.as_str()) {
        if parent_change_creates_cycle(state, &[(channel_id.as_str(), Some(parent))]).await {
            let _ = socket.emit("channel-settings-error", &json!({
                "channelId": channel_id,
                "error": "A channel cannot be placed inside itself or one of its own subchannels",
            }));
            return;
        }
    }
    let mut ai_spaces = None;
    if let Some(parent) = settings.get("parentId").filter(|parent| parent.is_string() || parent.is_null()) {
        match crate::ai_spaces::before_moves(&state.app, &[(channel_id.as_str(), parent.as_str())], caller_id).await {
            Ok(before) => ai_spaces = before,
            Err(refusal) => {
                let _ = socket.emit("channel-settings-error", &json!({
                    "channelId": channel_id,
                    "error": refusal.message(),
                }));
                return;
            }
        }
    }

    if settings.get("description").and_then(|v| v.as_str()).is_some_and(crate::community_setup::is_marker) {
        let _ = socket.emit("channel-settings-error", &json!({ "channelId": channel_id, "error": "Choose another description" }));
        return;
    }
    let mut row = serde_json::Map::new();
    row.insert("channel_id".to_string(), json!(channel_id.clone()));
    if let Some(name) = settings.get("name").and_then(|v| v.as_str()) {
        row.insert("name".to_string(), json!(name));
    }
    if let Some(desc) = settings.get("description").and_then(|v| v.as_str()) {
        row.insert("description".to_string(), json!(desc));
    }
    if let Some(force_spoiler) = settings.get("forceSpoiler").and_then(|v| v.as_bool()) {
        row.insert("force_spoiler".to_string(), json!(force_spoiler));
    }
    if let Some(pos) = settings.get("position").and_then(|v| v.as_i64()) {
        row.insert("position".to_string(), json!(pos as i32));
    }
    if let Some(parent) = settings.get("parentId").and_then(|v| v.as_str()) {
        row.insert("parent_id".to_string(), json!(parent));
    }
    if settings.get("parentId").and_then(|v| v.as_null()).is_some() {
        row.insert("parent_id".to_string(), json!(serde_json::Value::Null));
    }

    // REST and realtime settings share exact persistence and validation.
    let mut auto_delete_after: Option<String> = None;
    if let Some(value) = settings.get("autoDeleteAfter") {
        let requested = if value.is_null() { "forever" } else if let Some(label) = value.as_str() {
            label
        } else {
            let _ = socket.emit("channel-settings-error", &json!({"channelId":channel_id,"error":"Invalid retention policy"}));
            return;
        };
        match crate::api::channels::apply_channel_retention(&state.app, &channel_id, requested).await {
            Ok(label) => {
                if label == "live" {
                    if let Some(ttl) = settings.get("liveTtlMs").and_then(|v| v.as_u64()) {
                        state.app.live_channel_ttl_ms.write().await.insert(channel_id.clone(), ttl);
                    }
                    if let Some(cap) = settings.get("liveCap").and_then(|v| v.as_u64()) {
                        state.app.live_channel_cap.write().await.insert(channel_id.clone(), cap);
                    }
                }
                auto_delete_after = if label == "forever" { None } else { Some(label) };
            }
            Err(error) => {
                let _ = socket.emit("channel-settings-error", &json!({"channelId":channel_id,"error":error.to_string()}));
                return;
            }
        }
    }

    if let Err(e) = state.app.wdb.ingest_event("channel", "update_settings", &json!({ "row": row.clone() })).await {
        warn!("[sio] update-channel-settings failed: {}", e);
        let _ = socket.emit("channel-settings-error", &json!({ "channelId": channel_id, "error": "Failed to update settings" }));
        return;
    }

    // Mirror the patch into the `channels` projection so flags like
    // `force_spoiler` persist and survive reload. Only fields that were
    // actually present in the request are included.
    let mut patch = serde_json::Map::new();
    patch.insert("channel_id".to_string(), json!(channel_id.clone()));
    if let Some(name) = settings.get("name").and_then(|v| v.as_str()) {
        patch.insert("name".to_string(), json!(name));
    }
    if let Some(desc) = settings.get("description").and_then(|v| v.as_str()) {
        patch.insert("description".to_string(), json!(desc));
    }
    if let Some(force) = settings.get("forceSpoiler").and_then(|v| v.as_bool()) {
        patch.insert("force_spoiler".to_string(), json!(force));
    }
    if let Some(pos) = settings.get("position").and_then(|v| v.as_i64()) {
        patch.insert("position".to_string(), json!(pos as i32));
    }
    if let Some(parent) = settings.get("parentId").and_then(|v| v.as_str()) {
        patch.insert("parent_id".to_string(), json!(parent));
    }
    if settings.get("parentId").and_then(|v| v.as_null()).is_some() {
        patch.insert("parent_id".to_string(), json!(serde_json::Value::Null));
    }
    if let Err(e) = state.app.wdb.ingest_event("channel", "update", &json!({ "row": patch })).await {
        warn!("[sio] update-channel settings projection merge failed: {}", e);
    }
    drop(tree);
    if let (true, Some(seen)) = (relink_membership.is_some(), &seen) {
        crate::socketio::evict_channel_disallowed(io, &state.app, &channel_id, seen).await;
        crate::api::server_center::evict_inherited_voice_policy(io, &state.app, None, seen).await;
        refresh_voice_after_relink(state, io, &channel_id).await;
        refresh_unsure(io, seen);
    }
    drop(relink_membership);
    crate::ai_spaces::after_moves(&state.app, ai_spaces, caller_id, seen.as_ref()).await;
    if let (true, Some(seen)) = (relink, &seen) { emit_rooms_gained(io, &state.app, seen, &rooms).await; }

    let mut payload = json!({
        "channelId": channel_id,
        "id": channel_id,
    });
    for key in ["name", "description", "forceSpoiler"] {
        if let Some(value) = settings.get(key) { payload[key] = value.clone(); }
    }
    if settings.get("autoDeleteAfter").is_some() { payload["autoDeleteAfter"] = json!(auto_delete_after); }
    let _ = socket.emit("channel-settings-updated", &payload);
    emit_to_channel_viewers(io, &state.app, &[channel_id.as_str()], None, "channel-updated", &payload).await;
}

#[allow(dead_code)]
pub async fn handle_set_role_display_name(socket: SocketRef, _data: Value, _state: &SioState, _io: &SocketIo) {
    // Kept only so old clients receive an honest response. Renaming was never
    // persisted; the old shim instead changed the caller's channel membership.
    let _ = socket.emit("set-role-display-name-error", &json!({
        "error": "Built-in role names are fixed; renaming is not supported", "code": "unsupported",
    }));
}
