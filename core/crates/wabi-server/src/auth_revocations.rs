//! Canonical revocation deltas and one-time legacy sidecar import.
use crate::state::{AppState, RevocationStore};
use anyhow::{bail, Context};
use std::{collections::HashSet, path::Path};
use wabidb::{
    engine::WabiDbEngine,
    error::Result,
    format::record::RecordKind,
    projections::auth_revocations::{self as projection, Delta, Operation, Value},
    sequencer::types::{CommandCommit, EventToWrite},
};

pub(crate) async fn commit(
    engine: &WabiDbEngine,
    migration: bool,
    operations: Vec<Operation>,
) -> Result<()> {
    commit_with_events(engine, migration, operations, Vec::new()).await
}

/// Credential changes join their existing-format user event and denial delta
/// in one sequenced commit, so crash recovery cannot expose just one half.
pub(crate) async fn commit_with_events(
    engine: &WabiDbEngine,
    migration: bool,
    operations: Vec<Operation>,
    mut events: Vec<EventToWrite>,
) -> Result<()> {
    let payload = serde_json::to_vec(&Delta {
        schema_version: 1,
        migration,
        operations,
    })
    .map_err(|error| wabidb::error::WabiError::Validation {
        command: "auth_revocations".into(),
        reason: error.to_string(),
    })?;
    // The shared decoder enforces payload bounds before touching the stream.
    projection::decode(&payload)?;
    events.push(EventToWrite {
        stream_id: projection::STREAM.into(),
        event_type: projection::EVENT.into(),
        stream_kind: 6,
        record_kind: RecordKind::Event,
        plaintext: payload,
    });
    for event in &events {
        engine.get_or_create_stream_key(&event.stream_id).await?;
    }
    engine
        .run_command(CommandCommit {
            caller_user_id: 0,
            caller_device_id: "authority".into(),
            command_name: "auth_revocations".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events,
        })
        .await?;
    Ok(())
}

/// The sign-everyone-out floor: after every earlier global and per-account
/// cutoff, so every token issued before now is refused.
pub(crate) fn global_floor(store: &RevocationStore) -> Operation {
    global_floor_at(store, unix_now(), None)
}

fn unix_now() -> u64 {
    chrono::Utc::now().timestamp().max(0) as u64
}

/// `global_floor` for a given clock, and after `not_before` too.
fn global_floor_at(store: &RevocationStore, now: u64, not_before: Option<u64>) -> Operation {
    let accounts = store.user_iat_revoked.values().copied().max().unwrap_or(0);
    let latest = now.max(not_before.unwrap_or(0)).max(store.epoch).max(accounts);
    Operation::GlobalFloor {
        epoch: latest.saturating_add(1),
    }
}

/// How far a restore's sign-out goes past a sign-out in the data that already
/// lies ahead of the clock. Each later sign-out of the old server went one second
/// past it, unseen by the backup, and sign-ins got that time: this passes them.
const UNSEEN_SIGN_OUTS_SECONDS: u64 = 86_400;

fn restore_floor(store: &RevocationStore, now: u64, not_before: Option<u64>) -> Operation {
    let accounts = store.user_iat_revoked.values().copied().max().unwrap_or(0);
    let stored = store.epoch.max(accounts);
    let unseen = (stored > now).then(|| stored.saturating_add(UNSEEN_SIGN_OUTS_SECONDS));
    global_floor_at(store, now, not_before.max(unseen))
}

/// The latest plausible time a Lore connect token in the data was made. It can
/// lie ahead of every clock, and a new sign-in key does not end such a token.
fn newest_connect_token(engine: &WabiDbEngine) -> Option<u64> {
    let mut newest = None;
    engine.projection_state().for_each("lore_tokens", |_, bytes| {
        if let Ok(token) = wabidb::projections::lore::decode_token_record(bytes) {
            newest = newest.max(crate::instance_archive::plausible_secs(token.created_at_micros));
        }
    });
    newest
}

/// What the restore sign-out went by, in unix seconds.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RestoreSignOutReport {
    /// Sign-ins made before this moment no longer count.
    floor: u64,
    now: u64,
    marker_time: Option<u64>,
    newest_commit: Option<u64>,
}

/// Clocks of two machines that differ by no more than this are normal.
const CLOCK_DIFFERENCE_SECONDS: u64 = 300;

#[derive(Debug, PartialEq, Eq)]
enum ClockNote {
    Error(String),
    Warning(String),
}

impl RestoreSignOutReport {
    /// What to tell the operator when this server's clock is earlier than the
    /// restore or the data. Never a reason not to start.
    fn clock_note(&self) -> Option<ClockNote> {
        use crate::instance_archive::readable_time;
        let latest = self.marker_time.max(self.newest_commit)?;
        let behind = latest.checked_sub(self.now).filter(|seconds| *seconds > 0)?;
        let floor = readable_time(self.floor);
        if behind <= CLOCK_DIFFERENCE_SECONDS {
            return Some(ClockNote::Warning(format!("this server's clock is {behind} seconds earlier than the restore time or the newest change in the restored data; small differences between machines are normal; every sign-in up to {floor} was ended")));
        }
        let time = |value: Option<u64>| value.map_or_else(|| "not known".into(), readable_time);
        let later = if self.marker_time >= self.newest_commit { "the restore time" } else { "the newest change" };
        Some(ClockNote::Error(format!("this server's clock ({}) is earlier than the restore time ({}) or the newest change in the restored data ({}), of which {later} is the later one; every sign-in up to {floor} was ended. One of the clocks is wrong. If it is this server's, sign-ins the old server made after the backup may still be valid when this server signs with WABI_JWT_KEY or JWT_SECRET from .env: set the clock, then change the key your server uses (WABI_JWT_KEY if it is set, otherwise JWT_SECRET) to a new random value of at least 32 characters, for example the output of `openssl rand -hex 32`, and restart (give helper nodes the same value), or sign everyone out once the clock is right. If the restoring machine's clock was the wrong one, nothing is needed", readable_time(self.now), time(self.marker_time), time(self.newest_commit))))
    }
}

/// The newest change in the data, when a sign-out marker waits in it. Read
/// before the engine opens, so it holds nothing this start itself wrote.
pub(crate) fn newest_change_before_sign_out(data_dir: &str) -> Option<u64> {
    let data = Path::new(data_dir);
    let marker = data.join(crate::instance_archive::RESTORE_SIGN_OUT_MARKER);
    std::fs::symlink_metadata(&marker).ok()?;
    crate::instance_archive::read_newest_recent_commit(data).unwrap_or_else(|error| {
        tracing::warn!("[auth] the time of the newest change in the data could not be read ({error:#}); the sign-out {} asks for goes by the restore time and this clock only", marker.display());
        None
    })
}

/// Owner's answer 42. A plain restore and `rotate-signing-key` leave
/// `RESTORE_SIGN_OUT_MARKER` in the data directory; before this Authority
/// serves anything, it signs every account out with the existing global
/// floor (sign-in tokens, refresh tokens and Lore connect tokens), and only
/// once that is durable removes the marker. The floor lies after this clock,
/// the time in the marker and the newest change in the data, because any one
/// clock can be behind; a clock never refuses or delays the start. Whatever is
/// at that path counts: a symlink or odd file is never skipped, and one that
/// cannot be removed refuses the start rather than being applied again and
/// again or ignored.
pub(crate) async fn apply_restore_sign_out(
    data_dir: &str,
    engine: &WabiDbEngine,
    store: &mut RevocationStore,
    newest_commit: Option<u64>,
) -> anyhow::Result<()> {
    let Some(report) = apply_restore_sign_out_at(data_dir, engine, store, unix_now(), newest_commit).await? else {
        return Ok(());
    };
    match report.clock_note() {
        Some(ClockNote::Error(text)) => tracing::error!("[auth] {text}"),
        Some(ClockNote::Warning(text)) => tracing::warn!("[auth] {text}"),
        None => {}
    }
    tracing::warn!(
        "[auth] {} found in {data_dir}: every account was signed out after a restore or sign-in key rotation; sign-ins made before {} no longer count",
        crate::instance_archive::RESTORE_SIGN_OUT_MARKER,
        crate::instance_archive::readable_time(report.floor)
    );
    Ok(())
}

async fn apply_restore_sign_out_at(
    data_dir: &str,
    engine: &WabiDbEngine,
    store: &mut RevocationStore,
    now: u64,
    newest_commit: Option<u64>,
) -> anyhow::Result<Option<RestoreSignOutReport>> {
    let marker = Path::new(data_dir).join(crate::instance_archive::RESTORE_SIGN_OUT_MARKER);
    match std::fs::symlink_metadata(&marker) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(not_recorded(&marker, error.into())),
    }
    let marker_time = crate::instance_archive::read_sign_out_marker_time(&marker).unwrap_or_else(|error| {
        tracing::warn!("[auth] the restore time in {} could not be read ({error}); signing out up to the data's newest change and this clock only", marker.display());
        None
    });
    let not_before = marker_time.max(newest_commit).max(newest_connect_token(engine));
    let operation = restore_floor(store, now, not_before);
    let Operation::GlobalFloor { epoch: floor } = operation else {
        unreachable!("restore_floor makes a global floor")
    };
    commit(engine, false, vec![operation.clone()])
        .await
        .map_err(|error| not_recorded(&marker, error.into()))?;
    crate::auth_credentials::publish_operation(store, operation);
    std::fs::remove_file(&marker).with_context(|| {
        format!(
            "everyone was signed out, but {} could not be removed; remove it by hand and start again (everyone is already signed out, so removing it by hand is safe)",
            marker.display()
        )
    })?;
    #[cfg(unix)]
    std::fs::File::open(data_dir)
        .and_then(|directory| directory.sync_all())
        .with_context(|| format!("sync {} after removing the sign-out marker", data_dir))?;
    Ok(Some(RestoreSignOutReport { floor, now, marker_time, newest_commit }))
}

fn not_recorded(marker: &Path, cause: anyhow::Error) -> anyhow::Error {
    let marker = marker.display();
    anyhow::anyhow!("could not record the sign-out that {marker} asks for: {cause:#}. Fix the cause (for example free disk space or make the data folder writable) and start again. Do not delete {marker}: without it every sign-in made before the restore stays valid.")
}

pub(crate) fn read(engine: &WabiDbEngine) -> Result<RevocationStore> {
    let state = engine.projection_state();
    let mut result = RevocationStore::default();
    let mut failure = None;
    let mut ready = false;
    state.for_each(
        projection::INDEX,
        |key, bytes| match projection::decode_value(key, bytes) {
            Ok(Value::Global { epoch }) => result.epoch = epoch,
            Ok(Value::User {
                user_id,
                floor,
                exempt_jtis,
            }) => {
                result.user_iat_revoked.insert(user_id, floor);
                if !exempt_jtis.is_empty() {
                    result
                        .user_jti_exemptions
                        .insert(user_id, exempt_jtis.into_iter().collect::<HashSet<_>>());
                }
            }
            Ok(Value::Token { jti, expires_at }) => {
                result.jtis.insert(jti, expires_at);
            }
            Ok(Value::LegacyUser { user_id }) => {
                result.users.insert(user_id);
            }
            Ok(Value::Initialized) => ready = true,
            Err(error) => failure = Some(error),
        },
    );
    if let Some(error) = failure {
        return Err(error);
    }
    if !ready {
        return Err(wabidb::error::WabiError::Validation {
            command: "auth_revocations".into(),
            reason: "canonical revocation migration is incomplete".into(),
        });
    }
    Ok(result)
}

pub(crate) async fn open(data_dir: &str, engine: &WabiDbEngine) -> anyhow::Result<RevocationStore> {
    if engine
        .projection_state()
        .get(projection::INDEX, projection::READY)
        .is_some()
    {
        return Ok(read(engine)?);
    }
    let path = Path::new(data_dir).join("revocations.json");
    let mut legacy = (|| -> anyhow::Result<RevocationStore> { Ok(match std::fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                bail!("legacy revocations path is not a regular file");
            }
            AppState::decode_legacy_revocations_str(
                &std::fs::read_to_string(&path).context("read legacy session revocations")?,
            )
            .context("invalid legacy session revocations; refusing to reset denial state")?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => RevocationStore::default(),
        Err(error) => return Err(error).context("inspect legacy session revocations"),
    }) })().map_err(|error| crate::small_files::stops_the_start("revocations.json", &path, error))?;
    legacy.prune_expired_jtis(chrono::Utc::now().timestamp().max(0) as u64);
    // Migration is bounded per command and idempotent before READY. A crash
    // mid-import cannot publish an Authority with only part of the denials.
    let mut batch = Vec::with_capacity(projection::MAX_OPERATIONS);
    let mut batch_bytes = 0;
    push_import(
        engine,
        &mut batch,
        &mut batch_bytes,
        Operation::GlobalFloor {
            epoch: legacy.epoch,
        },
    )
    .await?;
    for (jti, expires_at) in legacy.jtis {
        push_import(
            engine,
            &mut batch,
            &mut batch_bytes,
            Operation::Token { jti, expires_at },
        )
        .await?;
    }
    for user_id in legacy.users {
        push_import(
            engine,
            &mut batch,
            &mut batch_bytes,
            Operation::LegacyUser { user_id },
        )
        .await?;
    }
    for (user_id, floor) in legacy.user_iat_revoked {
        let mut exempt_jtis: Vec<_> = legacy
            .user_jti_exemptions
            .remove(&user_id)
            .unwrap_or_default()
            .into_iter()
            .collect();
        exempt_jtis.sort();
        push_import(
            engine,
            &mut batch,
            &mut batch_bytes,
            Operation::UserFloor {
                user_id,
                floor,
                exempt_jtis,
                clear_legacy: false,
            },
        )
        .await?;
    }
    push_import(engine, &mut batch, &mut batch_bytes, Operation::Initialize).await?;
    commit(engine, true, batch).await?;
    Ok(read(engine)?)
}

async fn push_import(
    engine: &WabiDbEngine,
    batch: &mut Vec<Operation>,
    bytes: &mut usize,
    operation: Operation,
) -> anyhow::Result<()> {
    let size = serde_json::to_vec(&operation)?.len();
    if batch.len() == projection::MAX_OPERATIONS || *bytes + size > 3 * 1024 * 1024 {
        commit(engine, true, std::mem::take(batch)).await?;
        *bytes = 0;
    }
    batch.push(operation);
    *bytes += size;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn epoch(operation: Operation) -> u64 {
        match operation {
            Operation::GlobalFloor { epoch } => epoch,
            _ => panic!("not a global floor"),
        }
    }

    #[test]
    fn the_floor_lies_after_every_time_it_is_given() {
        let mut store = RevocationStore::default();
        assert_eq!(epoch(global_floor_at(&store, 100, None)), 101);
        assert_eq!(epoch(global_floor_at(&store, 100, Some(50))), 101);
        assert_eq!(epoch(global_floor_at(&store, 100, Some(500))), 501);
        store.epoch = 600;
        assert_eq!(epoch(global_floor_at(&store, 100, Some(500))), 601);
        store.user_iat_revoked.insert(7, 700);
        assert_eq!(epoch(global_floor_at(&store, 100, Some(500))), 701);
        assert_eq!(epoch(global_floor_at(&store, u64::MAX, None)), u64::MAX);
    }

    #[test]
    fn a_token_raised_to_a_sign_out_the_data_does_not_know_is_from_before_the_restore() {
        let mut store = RevocationStore { epoch: 1_000, ..Default::default() };
        let refused = |store: &RevocationStore, iat: i64, made: i64| store.from_before_a_restore(7, iat, made + 900, 900);
        // An ordinary token, and one raised to the sign-out the store knows.
        assert!(!refused(&store, 1_001, 1_001));
        assert!(!refused(&store, 1_000, 500));
        // Raised past it, by whatever clock.
        assert!(refused(&store, 1_001, 500));
        assert!(refused(&store, 90_000, 2_000));
        store.user_iat_revoked.insert(7, 1_001);
        assert!(!refused(&store, 1_001, 500));
    }

    fn report(marker_time: Option<u64>, newest_commit: Option<u64>) -> RestoreSignOutReport {
        RestoreSignOutReport { floor: 1_800_000_401, now: 1_800_000_000, marker_time, newest_commit }
    }

    #[test]
    fn a_clock_that_is_behind_is_said_and_only_a_large_difference_is_an_error() {
        let now = 1_800_000_000;
        for (marker, newest) in [(None, None), (Some(now), None), (Some(now - 5), Some(now))] {
            assert_eq!(report(marker, newest).clock_note(), None);
        }
        assert!(matches!(report(Some(now + 300), None).clock_note(),
            Some(ClockNote::Warning(text)) if text.contains("300 seconds earlier")));
        let Some(ClockNote::Error(text)) = report(Some(now), Some(now + 301)).clock_note() else {
            panic!("301 seconds is an error")
        };
        for words in ["2027-01-15 08:00:00 UTC", "2027-01-15 08:05:01 UTC", "2027-01-15 08:06:41 UTC",
            "the newest change is the later one", "WABI_JWT_KEY if it is set", "32"] {
            assert!(text.contains(words), "{words}: {text}");
        }
        assert!(matches!(report(Some(now + 301), None).clock_note(),
            Some(ClockNote::Error(text)) if text.contains("the restore time is the later one") && text.contains("not known")));
    }

    #[test]
    fn a_start_that_cannot_record_the_sign_out_says_what_to_do() {
        let text = not_recorded(Path::new("data/signed-out-on-restore"), anyhow::anyhow!("disk full")).to_string();
        assert!(text.contains("disk full") && text.contains("Do not delete data/signed-out-on-restore"), "{text}");
    }

    /// The server's clock is an hour behind the data, and nothing else says so.
    #[tokio::test]
    async fn a_clock_behind_the_data_still_ends_the_sign_ins_the_data_knows() {
        let directory = tempfile::tempdir().unwrap();
        let data = directory.path().to_str().unwrap().to_owned();
        let engine = WabiDbEngine::open(
            crate::adapter::WdbAdapter::resolved_config(&directory.path().join("wabidb")).unwrap(),
        )
        .await
        .unwrap();
        let mut store = open(&data, &engine).await.unwrap();
        assert_eq!(newest_change_before_sign_out(&data), None, "no marker, nothing to read");
        let marker = directory.path().join(crate::instance_archive::RESTORE_SIGN_OUT_MARKER);
        std::fs::write(&marker, "").unwrap();
        let newest = newest_change_before_sign_out(&data).expect("the data has a commit");
        assert!(unix_now().abs_diff(newest) < 120);
        let now = newest - 3600;
        let report = apply_restore_sign_out_at(&data, &engine, &mut store, now, Some(newest))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(report, RestoreSignOutReport {
            floor: newest + 1, now, marker_time: None, newest_commit: Some(newest),
        });
        assert!(matches!(report.clock_note(), Some(ClockNote::Error(_))));
        assert_eq!(store.epoch, newest + 1);
        assert_eq!(read(&engine).unwrap().epoch, newest + 1, "the sign-out is in the database");
        assert!(!marker.exists());
        // Applied once: without a marker nothing happens, and a second one can only go up.
        assert_eq!(apply_restore_sign_out_at(&data, &engine, &mut store, now, Some(newest)).await.unwrap(), None);
        std::fs::write(&marker, "restored\n").unwrap();
        let again = apply_restore_sign_out_at(&data, &engine, &mut store, now, None).await.unwrap().unwrap();
        // The sign-out in the data lies ahead of this clock, so sign-outs the
        // backup may not know are passed too.
        assert_eq!(again.floor, newest + 1 + UNSEEN_SIGN_OUTS_SECONDS + 1);
    }
}
