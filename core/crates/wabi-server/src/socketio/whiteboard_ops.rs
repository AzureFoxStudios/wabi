// Whiteboard socket handlers — implements the whiteboard wire contract
// (docs/plans/2026-08-08-whiteboard-wire-contract.md).
//
// - whiteboard:join      → load doc, enforce policy, join room wb:<boardId>
// - whiteboard:leave      → leave room
// - whiteboard:snapshot   → the whole board: size + version check, persist, fan out, ack
// - whiteboard:save       → only what changed: put into the stored board, persist, fan out, ack
// - whiteboard:patch      → size + op check, fan out (except sender), ack
// - whiteboard:cursor     → ephemeral fan out (except sender)

use crate::api::whiteboard::{WHITEBOARD_MAX_DOCUMENT_BYTES, WHITEBOARD_MAX_LIVE_PAYLOAD_BYTES};
use crate::api::whiteboard_change;
use std::sync::{Mutex, OnceLock};

// ---------------------------------------------------------------------------
// Server-owned per-board version map
// ---------------------------------------------------------------------------
//
// The server owns version truth: every persisted snapshot bumps the version
// and the new version is communicated back to the sender (via
// `whiteboard:ack`) and to other room members (via the fan-out document).
// Clients echo the version the server last told them. The map is in-memory
// (lost on restart); on a missing entry we fall back to the persisted doc's
// version so post-restart saves still validate correctly.

static WHITEBOARD_VERSIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();

/// Access the server-owned per-board version map. Shared with the REST
/// board-document handler so PUT and socket snapshot agree on the current
/// version.
pub(crate) fn whiteboard_versions() -> &'static Mutex<HashMap<String, u64>> {
    WHITEBOARD_VERSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Remove a board's version entry from the global map. Call when a
/// whiteboard channel is deleted so dead entries don't accumulate
/// forever (the map is insert-only otherwise).
pub(crate) fn remove_board_version(board_id: &str) {
    whiteboard_versions().lock().unwrap().remove(board_id);
    whiteboard_change::touched().forget(board_id);
}

/// Resolve the current version for a board: in-memory map first, then the
/// persisted document, else 0 (fresh board).
async fn current_version(state: &SioState, board_id: &str) -> u64 {
    if let Some(v) = whiteboard_versions().lock().unwrap().get(board_id) {
        return *v;
    }
    match state.app.wdb.get_whiteboard_doc(board_id).await {
        Ok(Some(doc)) => serde_json::from_str::<Value>(&doc)
            .ok()
            .and_then(|d| d.get("version").and_then(|v| v.as_u64()))
            .unwrap_or(0),
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn whiteboard_error(socket: &SocketRef, code: &str, message: &str) {
    let _ = socket.emit("whiteboard:error", &json!({ "code": code, "message": message }));
}

fn whiteboard_board_error(socket: &SocketRef, board_id: &str, code: &str, message: &str) {
    let _ = socket.emit("whiteboard:error", &json!({
        "boardId": board_id,
        "code": code,
        "message": message,
    }));
}

/// Resolve a collaboration board to the channel that owns its access policy.
///
/// Ordinary whiteboards use `channel:<channel-id>`. CAD reviews intentionally
/// use their own persisted document (`cad-review:<channel-id>:<asset-key>`) so
/// annotations can never overwrite the channel whiteboard. The asset key is a
/// short client-derived hash and is validated here only as an opaque room key;
/// channel membership remains the authorization boundary.
fn board_to_channel_id(board_id: &str) -> String {
    crate::api::whiteboard_policy::channel_id(board_id)
}

/// Revoke every collaboration board derived from this channel, including CAD
/// reviews. Callers hold either the membership writer or the owning channel
/// board gate, ordering this sweep against joins and publication.
fn evict_channel_whiteboards(socket: &SocketRef, channel_id: &str) {
    for room in socket.rooms() {
        if room.strip_prefix("wb:").is_some_and(|board_id| board_to_channel_id(board_id) == channel_id) {
            socket.leave(room);
        }
    }
}

/// The boards of a channel that somebody other than `user_id` has open. What
/// is drawn there may not be saved yet.
fn boards_open_for_others(io: &SocketIo, channel_id: &str, user_id: i64) -> std::collections::BTreeSet<String> {
    let mut boards = std::collections::BTreeSet::new();
    for socket in io.sockets() {
        if socket.extensions.get::<SioIdentity>().is_some_and(|identity| identity.user_id == user_id) { continue; }
        for room in socket.rooms() {
            if let Some(board) = room.strip_prefix("wb:").filter(|board| board_to_channel_id(board) == channel_id) {
                boards.insert(board.to_owned());
            }
        }
    }
    let own = [format!("channel:{channel_id}"), channel_id.to_owned()];
    if own.iter().any(|board| boards.contains(board)) {
        boards.extend(own);
    }
    boards
}

/// Whiteboard access check. Routes DM channels to `can_access_dm` like
/// messages.rs/presence.rs do — `can_access_channel` alone only tests
/// regular channel membership lists, so DM/group boards falsely rejected
/// legitimate participants with "No channel membership".
async fn can_open_board(state: &SioState, user_id: i64, board_id: &str) -> bool {
    let channel_id = &board_to_channel_id(board_id);
    if crate::api::whiteboard_policy::closed_by_delete(&state.app, user_id, board_id) {
        return false;
    }
    let channel_kind = state.app.wdb.get_channel_kind(channel_id).await;
    match channel_kind.as_deref() {
        Some("dm") => can_access_dm(state, user_id, channel_id).await,
        _ => can_access_channel(state, user_id, channel_id).await,
    }
}

/// Default document for a board that has never been saved.
fn default_document(board_id: &str) -> Value {
    json!({
        "boardId": board_id,
        "version": 0,
        "elements": [],
        "layers": [],
        "activeLayerId": "layer-default",
        "viewport": { "x": 0, "y": 0, "zoom": 1 },
        "policy": { "access": "open", "writeAccess": "anyone" },
        "meta": { "updatedAt": 0, "updatedBy": 0 },
    })
}

/// Apply the contract's load-time normalizations:
/// - missing `policy` → default `{ access: "open", writeAccess: "anyone" }`
/// - missing `elements`/`layers` → empty arrays
/// - unknown layer `blendMode` → `"source-over"`
fn normalize_document(mut doc: Value, board_id: &str) -> Value {
    if let Some(obj) = doc.as_object_mut() {
        obj.entry("boardId").or_insert_with(|| json!(board_id));
        obj.entry("elements").or_insert_with(|| json!([]));
        obj.entry("layers").or_insert_with(|| json!([]));
        if !obj.contains_key("policy") {
            obj.insert("policy".into(), json!({ "access": "open", "writeAccess": "anyone" }));
        }
        if let Some(layers) = obj.get_mut("layers").and_then(|l| l.as_array_mut()) {
            const KNOWN_BLEND_MODES: [&str; 10] = [
                "source-over", "multiply", "screen", "overlay", "darken",
                "lighten", "soft-light", "hard-light", "difference", "exclusion",
            ];
            for layer in layers {
                if let Some(l) = layer.as_object_mut() {
                    let mode = l.get("blendMode").and_then(|m| m.as_str()).unwrap_or("source-over");
                    if !KNOWN_BLEND_MODES.contains(&mode) {
                        l.insert("blendMode".into(), json!("source-over"));
                    }
                }
            }
        }
    }
    doc
}

fn doc_version(doc: &Value) -> u64 {
    doc.get("version").and_then(|v| v.as_u64()).unwrap_or(0)
}

/// The board as it is handed out, and its version. A change is measured against exactly this.
/// The caller holds the board's gate.
async fn board_as_given(state: &SioState, board_id: &str) -> crate::error::Result<(Value, u64)> {
    let stored = match state.app.wdb.get_whiteboard_doc(board_id).await? {
        Some(raw) => serde_json::from_str::<Value>(&raw).ok(),
        None => None,
    };
    let document = stored.unwrap_or_else(|| default_document(board_id));
    let version = doc_version(&document);
    let document = crate::api::whiteboard_policy::without_foreign_files(whiteboard_change::with_names(normalize_document(document, board_id)));
    Ok((crate::api::whiteboard_policy::without_private_rule(&state.app, board_id, document).await, version))
}

/// The boards whose saves this connection takes as only what changed. The room `wb:<board>` alone says
/// who may still hear of a board; this only says in which form.
#[derive(Clone, Default)]
struct TakesChanges(std::sync::Arc<Mutex<HashSet<String>>>);

fn takes_changes(socket: &SocketRef, board_id: &str) -> bool {
    socket.extensions.get::<TakesChanges>().is_some_and(|boards| boards.0.lock().unwrap().contains(board_id))
}

fn set_takes_changes(socket: &SocketRef, board_id: &str, takes: bool) {
    let boards = match socket.extensions.get::<TakesChanges>() {
        Some(boards) => boards,
        None if !takes => return,
        None => {
            let boards = TakesChanges::default();
            socket.extensions.insert(boards.clone());
            boards
        }
    };
    let mut boards = boards.0.lock().unwrap();
    if takes { boards.insert(board_id.to_owned()); } else { boards.remove(board_id); }
}

/// May this person save or draw here now? Holds what has to stay as it is until the save is done or
/// the change is passed on. None: `refuse` was told why not.
struct Admitted<'a> {
    identity: SocketIdentity,
    _encryption_policy: Option<tokio::sync::RwLockReadGuard<'a, ()>>,
    _board: tokio::sync::RwLockWriteGuard<'a, ()>,
}

async fn admit_drawing<'a>(
    socket: &SocketRef,
    state: &'a SioState,
    board_id: &str,
    refuse: &(dyn Fn(&str, &str) + Send + Sync),
) -> Option<Admitted<'a>> {
    let identity = resolve_identity(socket, state).await?;
    let user_id = identity.user_id;
    if user_id <= 0 {
        refuse("UNAUTHORIZED", "Authentication required");
        return None;
    }
    // Refuse a non-member before it can wait on the channel's publication
    // gate; the check under the gate stays as the recheck.
    if !can_open_board(state, user_id, board_id).await {
        refuse("UNAUTHORIZED", "No channel membership");
        return None;
    }
    let channel = match crate::channel_access::require_contribution(&state.app, user_id, false, &board_to_channel_id(board_id)).await {
        Ok(channel) => channel,
        Err(error) => {
            let (code, message) = match error {
                crate::error::AppError::Forbidden(ref reason) if reason.starts_with("Read and acknowledge") =>
                    ("RULES_REQUIRED", "Read and acknowledge this server's rules before editing"),
                crate::error::AppError::Forbidden(ref reason) if reason.starts_with("Only moderators and above") =>
                    ("ANNOUNCEMENT_STAFF_ONLY", "Only moderators and above can draw in announcement channels"),
                crate::error::AppError::Restricted { .. } =>
                    ("RESTRICTED", "You can watch this board but cannot draw here right now"),
                _ => ("ACCESS_DENIED", "This board is unavailable to your account"),
            };
            refuse(code, message);
            return None;
        }
    };
    // The encryption-policy lock, then the board gate: the order of a message
    // send. The other way round, a save and a send in one DM waited for each
    // other for ever, and every other message on the server with them.
    // Held through persistence (a save) or the relay (patch).
    let encryption_policy =
        match crate::api::e2ee::admit_readable_text(&state.app, &channel, user_id, "Whiteboards").await {
            Ok(guard) => guard,
            Err(error) => {
                refuse("ENCRYPTED_CONVERSATION", &error.to_string());
                return None;
            }
        };
    let board = crate::api::whiteboard_policy::write_gate(&state.app, board_id).write().await;
    // What was true before the wait is asked again.
    if !can_open_board(state, user_id, board_id).await
        || crate::channel_access::require_contribution(&state.app, user_id, false, &board_to_channel_id(board_id)).await.is_err()
    {
        refuse("UNAUTHORIZED", "No channel membership");
        return None;
    }
    Some(Admitted { identity, _encryption_policy: encryption_policy, _board: board })
}

/// The server's own limits: a full disk, and how much one person may write in an hour.
/// Otherwise the code and the words for who wanted to save.
async fn room_for_save(state: &SioState, user_id: i64, board_id: &str, bytes: usize) -> Result<(), (&'static str, &'static str)> {
    crate::api::whiteboard_policy::admit_save(&state.app, user_id, board_id, bytes).await.map_err(|error| match error {
        crate::error::AppError::TooMuch { code, message, .. } => (code, message),
        _ => ("PERSIST_ERROR", "The board could not be saved"),
    })
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async fn on_whiteboard_join(socket: SocketRef, data: Value, state: SioState) {
    let board_id = match data.get("boardId").and_then(|v| v.as_str()) {
        Some(id) => id.trim().to_string(),
        None => {
            whiteboard_error(&socket, "UNAUTHORIZED", "Missing boardId");
            return;
        }
    };
    if board_id.is_empty() {
        whiteboard_error(&socket, "UNAUTHORIZED", "Missing boardId");
        return;
    }

    let Some(identity) = resolve_identity(&socket, &state).await else { return; };
    let user_id = identity.user_id;
    if user_id <= 0 {
        whiteboard_board_error(&socket, &board_id, "UNAUTHORIZED", "Authentication required");
        return;
    }

    // Refuse a non-member before it can wait on the channel's publication
    // gate; the check under the gate stays as the recheck.
    if !can_open_board(&state, user_id, &board_id).await {
        whiteboard_board_error(&socket, &board_id, "UNAUTHORIZED", "No channel membership");
        return;
    }
    let _board = crate::api::whiteboard_policy::write_gate(&state.app, &board_id).write().await;
    if !can_open_board(&state, user_id, &board_id).await {
        whiteboard_board_error(&socket, &board_id, "UNAUTHORIZED", "No channel membership");
        return;
    }

    // Join must not restore a stale version-map entry across a completed save.
    // Load the persisted document, or fall back to a fresh default.
    let (document, version) = match board_as_given(&state, &board_id).await {
        Ok(board) => board,
        Err(e) => {
            warn!("[whiteboard] load failed for {}: {}", board_id, e);
            whiteboard_board_error(&socket, &board_id, "NOT_FOUND", "Failed to load board document");
            return;
        }
    };

    // Policy enforcement.
    let access = document
        .get("policy")
        .and_then(|p| p.get("access"))
        .and_then(|v| v.as_str())
        .unwrap_or("open");
    let write_access = document
        .get("policy")
        .and_then(|p| p.get("writeAccess"))
        .and_then(|v| v.as_str())
        .unwrap_or("anyone");
    let client_class = data.get("clientClass").and_then(|v| v.as_str()).unwrap_or("web");

    if access == "desktop_only" && client_class != "tauri" {
        whiteboard_board_error(&socket, &board_id, "DESKTOP_REQUIRED", "This board is desktop-only");
        return;
    }

    // Told now, so nobody draws something that is then refused.
    let staff_only = match state.app.wdb.get_channel(&board_to_channel_id(&board_id)).await {
        Ok(Some(channel)) => crate::channel_access::require_announcement_poster(&state.app, user_id, channel.channel_kind).await.is_err(),
        _ => false,
    };
    let write = !staff_only
        && !(write_access == "desktop" && client_class != "tauri")
        && crate::api::whiteboard_policy::can_draw(&state.app, user_id, &document).await;

    let room = format!("wb:{}", board_id);
    let changes = data.get("changes") == Some(&json!(true));
    set_takes_changes(&socket, &board_id, changes);
    let _ = socket.join(room);
    whiteboard_versions()
        .lock()
        .unwrap()
        .insert(board_id.clone(), version);

    answered(&socket, std::slice::from_ref(&document));
    let _ = socket.emit("whiteboard:joined", &json!({
        "boardId": board_id,
        "document": document,
        // `flowRuns`: this server passes on who plays a flow map. An app that does not find it
        // here must not send one, because an unknown change is refused like a forbidden one.
        // `changes`: it takes `whiteboard:save`, and tells this app of others' saves as `whiteboard:saved`.
        "capability": { "read": true, "write": write, "flowRuns": true, "changes": changes, "maxBytes": WHITEBOARD_MAX_DOCUMENT_BYTES },
    }));
}

async fn on_whiteboard_leave(socket: SocketRef, data: Value, _state: SioState) {
    let board_id = match data.get("boardId").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => return,
    };
    let room = format!("wb:{}", board_id);
    let _ = socket.leave(room);
    set_takes_changes(&socket, &board_id, false);
    let _ = socket.emit("whiteboard:left", &json!({ "boardId": board_id }));
}

async fn on_whiteboard_snapshot(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let board_id = match data.get("boardId").and_then(|v| v.as_str()) {
        Some(id) => id.trim().to_string(),
        None => return,
    };
    if board_id.is_empty() {
        return;
    }
    let document = data.get("document").cloned().unwrap_or(json!(null));
    if !document.is_object() {
        return;
    }

    // Size check (2MB).
    let raw = serde_json::to_vec(&document).unwrap_or_default();
    if raw.len() > WHITEBOARD_MAX_DOCUMENT_BYTES {
        whiteboard_board_error(&socket, &board_id, "PAYLOAD_TOO_LARGE", "Board document exceeds 2MB limit");
        return;
    }

    let refuse = |code: &str, message: &str| whiteboard_board_error(&socket, &board_id, code, message);
    let Some(admitted) = admit_drawing(&socket, &state, &board_id, &refuse).await else { return };
    let user_id = admitted.identity.user_id;
    if let Err(error) = crate::api::whiteboard_policy::require_write(&state.app, user_id, &board_id, Some(&document)).await {
        whiteboard_board_error(&socket, &board_id, "READ_ONLY", &error.to_string());
        return;
    }

    // Version check against the server-owned map.
    let client_version = doc_version(&document);
    let current = current_version(&state, &board_id).await;
    if client_version != current {
        whiteboard_board_error(
            &socket,
            &board_id,
            "VERSION_CONFLICT",
            &format!("Version mismatch: client {}, server {}", client_version, current),
        );
        return;
    }

    // Bump, persist, update map, fan out to the room except sender, ack sender.
    let new_version = client_version + 1;
    let document = crate::api::whiteboard_policy::without_foreign_files(whiteboard_change::with_names(document));
    let mut doc = crate::api::whiteboard_policy::without_private_rule(&state.app, &board_id, document).await;
    doc["version"] = json!(new_version);

    let serialized = serde_json::to_string(&doc).unwrap_or_default();
    // The names it got make it longer.
    if serialized.len() > WHITEBOARD_MAX_DOCUMENT_BYTES {
        whiteboard_board_error(&socket, &board_id, "PAYLOAD_TOO_LARGE", "Board document exceeds 2MB limit");
        return;
    }
    if let Err((code, message)) = room_for_save(&state, user_id, &board_id, serialized.len()).await {
        whiteboard_board_error(&socket, &board_id, code, message);
        return;
    }
    match state.app.wdb.put_whiteboard_doc(&board_id, &serialized).await {
        Ok(()) => {
            whiteboard_versions()
                .lock()
                .unwrap()
                .insert(board_id.clone(), new_version);
            let room = format!("wb:{}", board_id);
            let _ = io
                .to(room)
                .except(socket.id.clone())
                .emit("whiteboard:snapshot", &json!({
                    "boardId": board_id,
                    "document": doc,
                }))
                .await;
            let _ = socket.emit("whiteboard:ack", &json!({
                "boardId": board_id,
                "patchId": null,
                "version": new_version,
            }));
        }
        Err(e) => {
            warn!("[whiteboard] snapshot persist failed for {}: {}", board_id, e);
            whiteboard_board_error(&socket, &board_id, "NOT_FOUND", "Failed to persist board document");
        }
    }
}

/// Saves only what changed: `{ boardId, saveId, base, change }`. `base` is the version the change was measured
/// against. When others saved other things since, it goes in; when they touched the same thing, nothing of it does,
/// and the app puts its change on top of theirs. Every answer names `saveId`.
async fn on_whiteboard_save(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let Some(board_id) = data.get("boardId").and_then(Value::as_str).map(|id| id.trim().to_string()).filter(|id| !id.is_empty()) else { return };
    let save_id = data.get("saveId").and_then(Value::as_str).filter(|id| id.len() <= 200).unwrap_or_default().to_string();
    let refuse = |code: &str, message: &str| {
        let _ = socket.emit("whiteboard:error", &json!({
            "boardId": board_id, "saveId": save_id, "code": code, "message": message, "maxBytes": WHITEBOARD_MAX_DOCUMENT_BYTES,
        }));
    };
    let (Some(base), Some(change)) = (data.get("base").and_then(Value::as_u64), data.get("change").filter(|change| whiteboard_change::is_change(change))) else {
        return refuse("INVALID_CHANGE", "This change of a board cannot be read");
    };
    if serde_json::to_vec(change).map_or(usize::MAX, |raw| raw.len()) > WHITEBOARD_MAX_DOCUMENT_BYTES {
        return refuse("PAYLOAD_TOO_LARGE", "Board document exceeds 2MB limit");
    }
    let Some(admitted) = admit_drawing(&socket, &state, &board_id, &refuse).await else { return };
    let user_id = admitted.identity.user_id;

    let board = match board_as_given(&state, &board_id).await {
        Ok((board, _)) => board,
        Err(e) => {
            warn!("[whiteboard] load failed for {}: {}", board_id, e);
            return refuse("NOT_FOUND", "Failed to load board document");
        }
    };
    let current = current_version(&state, &board_id).await;
    let clean = crate::api::whiteboard_policy::without_foreign_files(change.clone());
    let differs = clean != *change;
    let next = whiteboard_change::apply(board.clone(), &clean);
    // Without a board to look at, what would be refused anyway is refused for that reason first.
    if let Err(error) = crate::api::whiteboard_policy::require_write(&state.app, user_id, &board_id, Some(next.as_ref().unwrap_or(&board))).await {
        return refuse("READ_ONLY", &error.to_string());
    }
    let keys = whiteboard_change::keys(&clean);
    let conflict = || refuse("VERSION_CONFLICT", &format!("Version mismatch: client {base}, server {current}"));
    let Some(since) = whiteboard_change::touched().since(&board_id, base, current) else { return conflict() };
    let Some(mut next) = next else { return conflict() };
    let both: HashSet<String> = keys.intersection(&since).cloned().collect();
    if whiteboard_change::differ(&both, &board, &next) {
        return conflict();
    }

    let version = current + 1;
    next["version"] = json!(version);
    let serialized = serde_json::to_string(&next).unwrap_or_default();
    if serialized.len() > WHITEBOARD_MAX_DOCUMENT_BYTES {
        return refuse("PAYLOAD_TOO_LARGE", "Board document exceeds 2MB limit");
    }
    if let Err((code, message)) = room_for_save(&state, user_id, &board_id, serialized.len()).await {
        return refuse(code, message);
    }
    if let Err(e) = state.app.wdb.put_whiteboard_doc(&board_id, &serialized).await {
        warn!("[whiteboard] save failed for {}: {}", board_id, e);
        return refuse("NOT_FOUND", "Failed to persist board document");
    }
    whiteboard_versions().lock().unwrap().insert(board_id.clone(), version);
    whiteboard_change::touched().note(&board_id, version, keys);

    // Apps that know it hear only the change, older ones the whole board.
    let room = format!("wb:{}", board_id);
    let mut told = vec![socket.id.to_string()];
    let mut older = false;
    for other in io.to(room.clone()).except(socket.id.clone()).sockets() {
        if !takes_changes(&other, &board_id) {
            older = true;
            continue;
        }
        let _ = other.emit("whiteboard:saved", &json!({ "boardId": board_id, "version": version, "change": clean }));
        told.push(other.id.to_string());
    }
    if older {
        let _ = io.to(room).except(told).emit("whiteboard:snapshot", &json!({ "boardId": board_id, "document": next })).await;
    }
    let mut answer = json!({ "boardId": board_id, "patchId": null, "saveId": save_id, "version": version });
    // What was kept is not quite what was sent. The app asks for the board then.
    if differs { answer["differs"] = json!(true); }
    let _ = socket.emit("whiteboard:ack", &answer);
}

async fn on_whiteboard_patch(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let board_id = match data.get("boardId").and_then(|v| v.as_str()) {
        Some(id) => id.trim().to_string(),
        None => return,
    };
    if board_id.is_empty() {
        return;
    }
    let patch = data.get("patch").cloned().unwrap_or(json!(null));

    // Size check (128KB).
    let raw = serde_json::to_vec(&patch).unwrap_or_default();
    if raw.len() > WHITEBOARD_MAX_LIVE_PAYLOAD_BYTES {
        whiteboard_board_error(&socket, &board_id, "PAYLOAD_TOO_LARGE", "Live payload exceeds 128KB limit");
        return;
    }

    let refuse = |code: &str, message: &str| whiteboard_board_error(&socket, &board_id, code, message);
    let Some(admitted) = admit_drawing(&socket, &state, &board_id, &refuse).await else { return };
    let user_id = admitted.identity.user_id;
    if let Err(error) = crate::api::whiteboard_policy::require_write(&state.app, user_id, &board_id, None).await {
        whiteboard_board_error(&socket, &board_id, "READ_ONLY", &error.to_string());
        return;
    }

    // Full replacement stays local in the client and uses the owner-validated
    // snapshot path. Never broadcast document/policy replacement as a patch.
    if !matches!(patch.get("op").and_then(Value::as_str), Some("create" | "update" | "delete" | "reorder" | "layer:create" | "layer:update" | "layer:delete" | "layer:reorder" | "layer:select" | "flow:run")) {
        whiteboard_board_error(&socket, &board_id, "READ_ONLY", "Invalid live patch operation");
        return;
    }
    let mut patch = crate::api::whiteboard_policy::without_foreign_files(patch);

    // A flow map that somebody plays is passed on and never stored. The name the others
    // see is identity, so it comes from this server and not from the app that sent it.
    if patch.get("op").and_then(Value::as_str) == Some("flow:run") {
        let username = match state.connected_users.read().await.get(&socket.id.to_string()) {
            Some(user) => user.username.clone(),
            None => admitted.identity.username.clone(),
        };
        if let Some(fields) = patch.as_object_mut() {
            fields.insert("by".into(), json!(username));
        }
    }

    let patch_id = patch
        .get("patchId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let room = format!("wb:{}", board_id);
    let _ = io
        .to(room)
        .except(socket.id.clone())
        .emit("whiteboard:patch", &json!({
            "boardId": board_id,
            "patch": patch,
        }))
        .await;

    let version = current_version(&state, &board_id).await;
    let _ = socket.emit("whiteboard:ack", &json!({
        "boardId": board_id,
        "patchId": patch_id,
        "version": version,
    }));
}

async fn on_whiteboard_cursor(socket: SocketRef, data: Value, state: SioState, io: SocketIo) {
    let board_id = match data.get("boardId").and_then(|v| v.as_str()) {
        Some(id) => id.trim().to_string(),
        None => return,
    };
    if board_id.is_empty() {
        return;
    }
    let mut cursor = data.get("cursor").cloned().unwrap_or(json!(null));

    let raw = serde_json::to_vec(&cursor).unwrap_or_default();
    if raw.len() > WHITEBOARD_MAX_LIVE_PAYLOAD_BYTES {
        whiteboard_board_error(&socket, &board_id, "PAYLOAD_TOO_LARGE", "Live payload exceeds 128KB limit");
        return;
    }

    // Refuse a non-member before it can wait on the channel's publication
    // gate; the check under the gate stays as the recheck.
    if require_socket_channel(&socket, &state, &board_to_channel_id(&board_id), "whiteboard:error").await.is_none() { return; }
    let _board = crate::api::whiteboard_policy::write_gate(&state.app, &board_id).write().await;
    let Some(identity) = require_socket_channel(&socket, &state, &board_to_channel_id(&board_id), "whiteboard:error").await else { return; };
    let user_id = identity.user_id;
    // A member who is muted or timed out, who has not acknowledged the rules, or
    // who is below moderator in an Announcement channel, may watch but not relay.
    // Dropped silently: cursors fire on every move.
    if crate::channel_access::require_contribution(&state.app, user_id, false, &board_to_channel_id(&board_id)).await.is_err() {
        return;
    }

    // The label other viewers draw is identity: take it from the server's
    // record of this socket, never from the client's payload.
    let (username, color) = {
        let connected = state.connected_users.read().await;
        match connected.get(&socket.id.to_string()) {
            Some(u) => (u.username.clone(), u.color.clone()),
            None => (identity.username.clone(), "#98D8C8".to_string()),
        }
    };
    if let Some(fields) = cursor.as_object_mut() {
        fields.insert("username".into(), json!(username));
        fields.insert("color".into(), json!(color));
    }

    let room = format!("wb:{}", board_id);
    let _ = io
        .to(room)
        .except(socket.id.clone())
        .emit("whiteboard:cursor", &json!({
            "boardId": board_id,
            "cursor": cursor,
            "userId": format!("user-{}", user_id),
            "username": username,
            "color": color,
        }))
        .await;
}

#[cfg(test)]
mod whiteboard_ops_tests {
    use super::board_to_channel_id;

    #[test]
    fn resolves_channel_and_cad_review_board_ownership() {
        assert_eq!(board_to_channel_id("channel:abc-123"), "abc-123");
        assert_eq!(board_to_channel_id("cad-review:abc-123:1z9x8y7"), "abc-123");
    }

    #[test]
    fn malformed_cad_review_ids_fail_closed() {
        assert_eq!(board_to_channel_id("cad-review:abc-123:"), "cad-review:abc-123:");
        assert_eq!(board_to_channel_id("cad-review:abc-123:bad/key"), "cad-review:abc-123:bad/key");
    }
}
