//! Record of password resets done by staff (owner's answer to question 10).
//!
//! Every staff reset of another account's password is written here before the
//! password changes: who reset whom, and when. The member is told at each
//! password sign-in until they set a password of their own; only the owner
//! can list the record. Wabi has no email on purpose, so the staff reset stays
//! the recovery path; this record makes it visible instead of silent.
//!
//! This is a sidecar file beside the settings files, not a WabiDB record. A
//! file that cannot be read or is damaged refuses the reset (nothing changes)
//! and is never overwritten. Whoever runs the machine can read and edit this
//! file like any other on the server.
//!
//! A crash between `record` and the password write leaves an entry for a reset
//! that never happened; the member is then told of a reset that did not land
//! until they set their own password.
use crate::{
    api::payments::{json_error, is_admin_user},
    error::{AppError, Result},
    state::AppState,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use wabidb::engine::wabi_store::WabiStore;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
};

pub(crate) const FILE_NAME: &str = "staff-password-resets-v1.json";
/// Oldest entries beyond this are dropped when a new one is recorded.
const KEEP: usize = 1000;

static RECORD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Entry {
    id: String,
    target_user_id: i64,
    actor_user_id: i64,
    at_ms: i64,
    notice_open: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    version: u32,
    entries: Vec<Entry>,
}

fn path(data: &str) -> PathBuf {
    Path::new(data).join(FILE_NAME)
}

fn load(data: &str) -> Result<Registry> {
    match fs::read(path(data)) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Registry {
            version: 1,
            entries: vec![],
        }),
        Err(e) => Err(AppError::Internal(format!(
            "Cannot read the staff password reset record: {e}"
        ))),
        Ok(bytes) => {
            let registry: Registry = serde_json::from_slice(&bytes).map_err(|_| {
                AppError::Internal("The staff password reset record is damaged".into())
            })?;
            if registry.version != 1 {
                return Err(AppError::Internal(
                    "Unsupported staff password reset record version".into(),
                ));
            }
            Ok(registry)
        }
    }
}

fn save(data: &str, registry: &Registry) -> Result<()> {
    let temporary =
        Path::new(data).join(format!(".staff-password-resets-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temporary)?;
        file.write_all(&serde_json::to_vec(registry)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path(data))?;
        #[cfg(unix)]
        {
            fs::File::open(data)?.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|e| {
        AppError::Internal(format!("Cannot write the staff password reset record: {e}"))
    })
}

/// Records a staff reset with its notice open. Returns the entry id.
pub(crate) async fn record(data: &str, target: i64, actor: i64) -> Result<String> {
    let _guard = RECORD.lock().await;
    let mut registry = load(data)?;
    let id = uuid::Uuid::new_v4().to_string();
    registry.entries.push(Entry {
        id: id.clone(),
        target_user_id: target,
        actor_user_id: actor,
        at_ms: chrono::Utc::now().timestamp_millis(),
        notice_open: true,
    });
    let excess = registry.entries.len().saturating_sub(KEEP);
    registry.entries.drain(..excess);
    save(data, &registry)?;
    Ok(id)
}

/// Removes an entry whose reset did not happen after all.
pub(crate) async fn remove(data: &str, id: &str) -> Result<()> {
    let _guard = RECORD.lock().await;
    let mut registry = load(data)?;
    let before = registry.entries.len();
    registry.entries.retain(|entry| entry.id != id);
    if registry.entries.len() == before {
        return Ok(());
    }
    save(data, &registry)
}

/// When staff last reset this account's password, while the member has not
/// set their own since.
pub(crate) async fn open_notice(data: &str, user: i64) -> Result<Option<i64>> {
    let _guard = RECORD.lock().await;
    Ok(load(data)?
        .entries
        .iter()
        .filter(|entry| entry.target_user_id == user && entry.notice_open)
        .map(|entry| entry.at_ms)
        .max())
}

/// The member set their own password: close the notices of resets recorded
/// up to `until_ms`. The entries themselves stay.
pub(crate) async fn close_notices(data: &str, user: i64, until_ms: i64) -> Result<()> {
    let _guard = RECORD.lock().await;
    let mut registry = load(data)?;
    let mut changed = false;
    for entry in &mut registry.entries {
        if entry.target_user_id == user && entry.notice_open && entry.at_ms <= until_ms {
            entry.notice_open = false;
            changed = true;
        }
    }
    if !changed {
        return Ok(());
    }
    save(data, &registry)
}

/// GET /api/admin/users/password-resets — the owner's list, newest first.
pub(crate) async fn list(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let auth = match crate::api::payments::authenticate_account(&headers, &state).await {
        Ok(auth) => auth,
        Err(response) => return response,
    };
    if auth.is_guest || !is_admin_user(auth.user_id, &state).await {
        return json_error(StatusCode::FORBIDDEN, "Admin access required");
    }
    if !state.is_owner(auth.user_id).await {
        return json_error(
            StatusCode::FORBIDDEN,
            "Only the server owner can see password resets by staff",
        );
    }
    let entries = {
        let _guard = RECORD.lock().await;
        match load(&state.config.data_dir) {
            Ok(registry) => registry.entries,
            Err(error) => {
                tracing::error!("{error}");
                return json_error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "The record of password resets by staff cannot be read",
                );
            }
        }
    };
    let mut names = std::collections::HashMap::<i64, Option<String>>::new();
    let mut resets = Vec::with_capacity(entries.len());
    for entry in entries.iter().rev() {
        for user in [entry.target_user_id, entry.actor_user_id] {
            if !names.contains_key(&user) {
                let name = match state.wdb.get_user(user as u64).await {
                    Ok(Some(row)) => Some(row.username),
                    _ => None,
                };
                names.insert(user, name);
            }
        }
        resets.push(json!({
            "id": entry.id,
            "targetUserId": entry.target_user_id,
            "targetUsername": names[&entry.target_user_id],
            "actorUserId": entry.actor_user_id,
            "actorUsername": names[&entry.actor_user_id],
            "atMs": entry.at_ms,
            "noticeOpen": entry.notice_open,
        }));
    }
    Json(json!({ "resets": resets })).into_response()
}
