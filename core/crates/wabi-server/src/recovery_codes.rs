//! Canonical recovery-code issuance, consumption and legacy import.
use crate::{adapter::WdbAdapter, instance_operations::InstanceOperations, state::RevocationStore};
use anyhow::{bail, Context};
use serde::de::{MapAccess, Visitor};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    path::Path,
    sync::Arc,
};
use tokio::sync::RwLock;
use wabidb::{
    engine::{wabi_store::WabiStore, WabiDbEngine},
    error::{Result, WabiError},
    format::record::RecordKind,
    projections::recovery_codes::{self as projection, Delta, Operation, Value},
    sequencer::types::{CommandCommit, EventToWrite},
};

type Codes = Arc<RwLock<HashMap<String, i64>>>;
pub(crate) fn hash_code(code: &str) -> String {
    hex::encode(Sha256::digest(code.as_bytes()))
}
fn validation(reason: &str) -> WabiError {
    WabiError::Validation {
        command: "recovery_codes".into(),
        reason: reason.into(),
    }
}
fn join_error(error: tokio::task::JoinError) -> WabiError {
    WabiError::InternalInvariantViolated {
        invariant: format!(
            "recovery publication task failed; inspect canonical account state: {error}"
        ),
    }
}
pub(crate) async fn commit(
    engine: &WabiDbEngine,
    migration: bool,
    operations: Vec<Operation>,
) -> Result<()> {
    commit_with_password(engine, migration, operations, None).await
}
/// A recovery and the new password that came with the code are one command: a
/// failed write changes neither.
async fn commit_with_password(
    engine: &WabiDbEngine,
    migration: bool,
    operations: Vec<Operation>,
    password: Option<EventToWrite>,
) -> Result<()> {
    let payload = serde_json::to_vec(&Delta {
        schema_version: 1,
        migration,
        operations,
    })
    .map_err(|_| validation("recovery delta encoding failed"))?;
    projection::decode(&payload)?;
    let mut events: Vec<_> = password.into_iter().collect();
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
            command_name: "recovery_codes".into(),
            idempotency_key: None,
            room_owner_precondition: None,
            essential: true,
            response_tx: tokio::sync::oneshot::channel().0,
            events,
        })
        .await?;
    Ok(())
}
fn read(engine: &WabiDbEngine) -> Result<HashMap<String, i64>> {
    let mut codes = HashMap::new();
    let mut ready = false;
    let mut failure = None;
    engine
        .projection_state()
        .for_each(
            projection::INDEX,
            |key, bytes| match projection::decode_value(key, bytes) {
                Ok(Value::Code {
                    digest,
                    user_id,
                    consumed: false,
                }) => {
                    codes.insert(digest, user_id);
                }
                Ok(Value::Code { consumed: true, .. }) => {}
                Ok(Value::Initialized) => ready = true,
                Err(error) => failure = Some(error),
            },
        );
    if let Some(error) = failure {
        return Err(error);
    }
    if !ready {
        return Err(validation(
            "canonical recovery-code migration is incomplete",
        ));
    }
    Ok(codes)
}

struct LegacyCodes(BTreeMap<String, i64>);
impl<'de> serde::Deserialize<'de> for LegacyCodes {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct CodeVisitor;
        impl<'de> Visitor<'de> for CodeVisitor {
            type Value = LegacyCodes;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a map of unique recovery digests to positive account IDs")
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Self::Value, A::Error> {
                let mut codes = BTreeMap::new();
                while let Some((digest, user_id)) = map.next_entry::<String, i64>()? {
                    if !projection::valid_digest(&digest)
                        || user_id <= 0
                        || codes.insert(digest, user_id).is_some()
                    {
                        return Err(serde::de::Error::custom(
                            "invalid or duplicate legacy recovery digest",
                        ));
                    }
                }
                Ok(LegacyCodes(codes))
            }
        }
        deserializer.deserialize_map(CodeVisitor)
    }
}
pub(crate) async fn open(
    data_dir: &str,
    engine: &WabiDbEngine,
) -> anyhow::Result<HashMap<String, i64>> {
    if engine
        .projection_state()
        .get(projection::INDEX, projection::READY)
        .is_some()
    {
        return Ok(read(engine)?);
    }
    let path = Path::new(data_dir).join("recovery_codes.json");
    let legacy = (|| -> anyhow::Result<BTreeMap<_, _>> { Ok(match std::fs::symlink_metadata(&path) {
        Ok(metadata) => {
            if !metadata.is_file()
                || metadata.file_type().is_symlink()
                || metadata.len() > 64 * 1024 * 1024
            {
                bail!("legacy recovery codes path is not a bounded regular file");
            }
            serde_json::from_slice::<LegacyCodes>(
                &std::fs::read(&path).context("read legacy recovery codes")?,
            )
            .context("invalid legacy recovery codes; refusing to reset account recovery state")?
            .0
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(error) => return Err(error).context("inspect legacy recovery codes"),
    }) })().map_err(|error| crate::small_files::stops_the_start("recovery_codes.json", &path, error))?;
    let mut batch = Vec::with_capacity(projection::MAX_OPERATIONS);
    for (digest, user_id) in legacy {
        if batch.len() == projection::MAX_OPERATIONS {
            commit(engine, true, std::mem::take(&mut batch)).await?;
        }
        batch.push(Operation::Issue { digest, user_id });
    }
    if batch.len() == projection::MAX_OPERATIONS {
        commit(engine, true, std::mem::take(&mut batch)).await?;
    }
    batch.push(Operation::Initialize);
    commit(engine, true, batch).await?;
    Ok(read(engine)?)
}

/// New codes end every older one, also those an earlier owner still holds: who
/// loses the sheet makes new codes, and the lost sheet is worth nothing. Both
/// halves are one command, so a failed write leaves the old codes working.
///
/// `signed_in` are the tokens (id and time) the request came with. They are looked at
/// again behind the codes: a request that waited there while the owner changed the
/// password or used a code makes none, and the answer is an empty list.
///
/// An owned worker covers durability and auth-view publication even if the
/// HTTP request disappears. Plaintext is returned only after that boundary.
pub(crate) async fn issue(
    codes: Codes,
    wdb: Arc<WdbAdapter>,
    user_id: i64,
    count: usize,
    operations: InstanceOperations,
    signed_in: Option<(Arc<RwLock<RevocationStore>>, Vec<(String, i64)>)>,
) -> Result<Vec<String>> {
    if !(1..=32).contains(&count) || user_id <= 0 {
        return Err(validation("invalid recovery-code issue count or account"));
    }
    operations
        .spawn(async move {
            let mut guard = codes.write_owned().await;
            // Held until the codes are saved; the order of a transfer and of a recovery.
            let _revocations = match signed_in {
                None => None,
                Some((store, tokens)) => {
                    let store = store.read_owned().await;
                    if tokens.iter().any(|(jti, iat)| store.is_revoked(jti, user_id, *iat)) {
                        return Ok(vec![]);
                    }
                    Some(store)
                }
            };
            let plaintext: Vec<_> = (0..count)
                .map(|_| uuid::Uuid::new_v4().simple().to_string())
                .collect();
            let digests: Vec<_> = plaintext.iter().map(|code| hash_code(code)).collect();
            let mut ending: Vec<_> = guard
                .iter()
                .map(|(digest, user_id)| Operation::Consume {
                    digest: digest.clone(),
                    user_id: *user_id,
                })
                .collect();
            // Only an import from an old version can hold more than one command takes.
            // The part that does not fit ends after the new codes are safe.
            let later = ending.split_off(ending.len().min(projection::MAX_OPERATIONS - count));
            let now = ending
                .into_iter()
                .chain(digests.iter().map(|digest| Operation::Issue {
                    digest: digest.clone(),
                    user_id,
                }))
                .collect();
            commit(wdb.engine(), false, now).await?;
            let mut left = later.as_slice();
            guard.clear();
            while !left.is_empty() {
                let (batch, rest) = left.split_at(left.len().min(projection::MAX_OPERATIONS));
                if let Err(error) = commit(wdb.engine(), false, batch.to_vec()).await {
                    // Still valid in the log, so still valid here; the next set ends them.
                    tracing::error!(%error, "not every old recovery code could be ended");
                    guard.extend(left.iter().filter_map(|operation| match operation {
                        Operation::Consume { digest, user_id } => Some((digest.clone(), *user_id)),
                        _ => None,
                    }));
                    break;
                }
                left = rest;
            }
            for digest in digests {
                guard.insert(digest, user_id);
            }
            Ok(plaintext)
        })
        .await
        .map_err(join_error)?
}
pub(crate) async fn consume(
    codes: Codes,
    wdb: Arc<WdbAdapter>,
    digest: String,
    user_id: i64,
    operations: InstanceOperations,
) -> Result<bool> {
    operations
        .spawn(async move {
            let mut guard = codes.write_owned().await;
            if guard.get(&digest) != Some(&user_id) {
                return Ok(false);
            }
            commit(
                wdb.engine(),
                false,
                vec![Operation::Consume {
                    digest: digest.clone(),
                    user_id,
                }],
            )
            .await?;
            guard.remove(&digest);
            Ok(true)
        })
        .await
        .map_err(join_error)?
}
pub(crate) async fn recover(
    codes: Codes,
    revocations: Arc<RwLock<RevocationStore>>,
    owner: Arc<RwLock<Option<i64>>>,
    wdb: Arc<WdbAdapter>,
    digest: String,
    user_id: i64,
    removals: crate::api::livekit_removal::LivekitRemovals,
    operations: InstanceOperations,
    io: Option<socketioxide::SocketIo>,
    secret: String,
    tailcat: Arc<wabi_tailcat::TailcatManager>,
    handover: Arc<crate::owner_handover::OwnerHandover>,
    new_password_hash: Option<String>,
) -> Result<bool> {
    operations
        .spawn(async move {
            // A wrong code never takes the write lock, so a flood of them does
            // not queue in front of the right one.
            if codes.read().await.get(&digest) != Some(&user_id) {
                return Ok(false);
            }
            let _saves = handover.no_rule_is_saved_or_go_on().await;
            // Fixed lock order: invitations -> codes -> revocations -> owner. No other code path
            // acquires this set in reverse. Auth cannot observe partial publication.
            let grants = crate::api::invites::GRANTS.lock().await;
            let mut codes = codes.write_owned().await;
            if codes.get(&digest) != Some(&user_id) {
                return Ok(false);
            }
            let revocation_state = revocations.clone();
            let mut revocations = revocations.write_owned().await;
            let mut owner = owner.write_owned().await;
            let base = (chrono::Utc::now().timestamp().max(0) as u64)
                .max(revocations.epoch)
                .max(
                    revocations
                        .user_iat_revoked
                        .values()
                        .copied()
                        .max()
                        .unwrap_or(0),
                );
            let epoch = base
                .checked_add(1)
                .ok_or_else(|| validation("recovery revocation floor exhausted"))?;
            // A former owner's code gives back the server, as it always did. It does not also
            // open the account: a reset at the server machine may have been made because
            // somebody else had it.
            if new_password_hash.is_some() && *owner != Some(user_id) {
                return Ok(false);
            }
            // Every writer of a password holds the revocations lock taken above.
            let password = match new_password_hash {
                None => None,
                Some(hash) => {
                    let Some(account) = wdb
                        .get_user(user_id as u64)
                        .await?
                        .filter(|user| user.is_active && !user.password_hash.is_empty())
                    else {
                        return Ok(false);
                    };
                    Some(crate::auth_credentials::password_event(account, hash))
                }
            };
            let before = match owner.filter(|former| *former != user_id) {
                Some(former) => handover.begin_anyway(&grants, former, user_id).await,
                None => None,
            };
            let saved = commit_with_password(
                wdb.engine(),
                false,
                vec![Operation::Recover {
                    digest: digest.clone(),
                    user_id,
                    epoch,
                }],
                password,
            )
            .await;
            if let Err(error) = saved {
                if let Some(before) = before {
                    handover.undo(before);
                }
                return Err(error);
            }
            codes.remove(&digest);
            removals.credentials_changed(&wabidb::projections::auth_revocations::Operation::GlobalFloor { epoch });
            revocations.epoch = epoch;
            *owner = Some(user_id);
            crate::api::tailcat::refresh_private_access(&tailcat);
            drop(owner);
            drop(revocations);
            drop(codes);
            drop(grants);
            if let Some(io) = io {
                crate::socketio::disconnect_revoked_sockets(&io, &secret, &revocation_state).await;
            }
            Ok(true)
        })
        .await
        .map_err(join_error)?
}
