//! Encrypted stopped-instance export and inactive live-checkpoint restore.
//! Controlled moves require an operator-fenced old writer and matching state;
//! this tool cannot elect a writer after an unreachable-host failure.

use age::{secrecy::ExposeSecret, Decryptor, Encryptor};
use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

mod live;
mod restore_limits;
pub mod signed_source;
pub(crate) mod source_context;
mod verify;
pub(crate) use live::{export_frozen, FrozenExport};
pub use live::{LiveArchiveReceipt, LiveCheckpointMetadata, LiveExportLimits};
pub use restore_limits::RestoreLimits;
pub use verify::{verify_inactive_live, InactiveVerificationReceipt, VerifyLimits};

const MAGIC: &[u8] = b"WABI-INSTANCE-SNAPSHOT-V1\n";
const MAX_ENTRIES: u64 = 10_000_000;
const MAX_PATH_BYTES: usize = 4096;
const WRITER_FENCE_MARKER: &str = "writer-fenced-v1";
const ACTIVATION_PENDING_MARKER: &str = "activation-pending-v1";
/// Owner's answer 42: a file in the data directory, written by a plain restore
/// and by `rotate-signing-key`. Anyone may read it (mode 0644): it holds no
/// secret, and the server often runs as another user than the tool. The next Authority start signs every
/// account out (the existing global revocation floor) before it serves, then
/// removes it, so the sign-out holds even when the server takes its key from
/// `WABI_JWT_KEY` or `JWT_SECRET` instead of `data/jwt_secret`.
pub const RESTORE_SIGN_OUT_MARKER: &str = "signed-out-on-restore";
/// The marker's line with the time it was written. The sign-out covers every
/// sign-in up to that time, also when the server's own clock is behind. A
/// marker without it (empty, or from an earlier build) is as good as before.
/// The desktop app writes the same (`src-tauri/src/hosting/archive.rs`).
pub const RESTORE_SIGN_OUT_TIME_PREFIX: &str = "not-before-unix-seconds: ";
const SIGN_OUT_MARKER_LINE: &str = "sign everyone out at the next start\n";
/// 2020 to 2100. A time outside comes from a clock that is plainly wrong; it is
/// ignored, because a sign-out time that far ahead would stop every sign-in.
const PLAUSIBLE_TIMES: std::ops::RangeInclusive<u64> = 1_577_836_800..=4_102_444_800;
/// The way out that needs no clock. The server takes WABI_JWT_KEY before
/// JWT_SECRET and refuses a shorter key (`secrets.rs`).
const NEW_KEY_ADVICE: &str = "If your server takes its sign-in key from .env, change the key your server uses (WABI_JWT_KEY if it is set, otherwise JWT_SECRET) to a new random value of at least 32 characters, for example the output of `openssl rand -hex 32`, before the first start: that ends every earlier sign-in whatever the clocks say. Give any helper nodes the same new value.";
const MOVE_PROOF_CONTEXT: &[u8] = b"wabi/controlled-move/fence-receipt/v1\0";

#[derive(Parser)]
#[command(about = "Encrypted stopped-instance backup and inactive live-checkpoint restore")]
struct Args {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Write a private age identity file and print its public recipient.
    Keygen {
        #[arg(long)]
        identity_file: PathBuf,
    },
    /// Export a stopped Authority while holding its advisory writer lock.
    Export {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        uploads_dir: PathBuf,
        #[arg(long)]
        recipient: String,
        #[arg(long)]
        output: PathBuf,
        /// Take a database along that is damaged. Only to save what is left of it.
        #[arg(long)]
        even_if_damaged: bool,
    },
    /// Decrypt into a new directory; live V2 checkpoints always stay inactive and fenced.
    Restore {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        identity_file: PathBuf,
        #[arg(long)]
        target_root: PathBuf,
        /// Keep the restored Authority inactive until the controlled fence receipt is checked.
        #[arg(long, conflicts_with = "inactive")]
        controlled_move: bool,
        /// Only for looking at a backup: a server refuses to start on the copy.
        /// From a stopped server's backup it leaves the sign-in key out. A live
        /// backup keeps the key: keep that copy as safe as the server itself.
        #[arg(long)]
        inactive: bool,
        /// Maximum cumulative extracted file bytes (default 4 GiB).
        #[arg(long, default_value_t = 4 * 1024 * 1024 * 1024)]
        max_bytes: u64,
        #[arg(long, default_value_t = 100_000)]
        max_entries: u64,
        #[arg(long, default_value_t = 16 * 1024 * 1024)]
        max_path_bytes: u64,
        #[arg(long, default_value_t = 300)]
        timeout_seconds: u64,
        /// Ciphertext digest from a separately authenticated source receipt.
        #[arg(long)]
        expected_sha256: Option<String>,
    },
    /// Check a stopped live restore, its database and its uploads, without activating it.
    VerifyInactive {
        #[arg(long)]
        target_root: PathBuf,
        /// Receipt object obtained through the trusted source's authenticated channel.
        #[arg(long)]
        source_receipt: PathBuf,
        /// Original encrypted live archive whose digest is in the trusted receipt.
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        identity_file: PathBuf,
        #[arg(long, default_value_t = 10_000)]
        max_entries: u64,
        #[arg(long, default_value_t = 64 * 1024 * 1024)]
        max_bytes: u64,
        #[arg(long, default_value_t = 60)]
        timeout_seconds: u64,
    },
    /// Durably retire a stopped Authority data tree after exporting its replacement.
    FenceStopped {
        #[arg(long)]
        data_dir: PathBuf,
        /// Encrypted archive made before fencing (requires --receipt).
        #[arg(long, requires = "receipt")]
        archive: Option<PathBuf>,
        /// Private receipt tied to --archive (requires --archive).
        #[arg(long, requires = "archive")]
        receipt: Option<PathBuf>,
    },
    /// Allow a controlled-move restore to start after verifying the old-host fence receipt.
    ActivateRestored {
        #[arg(long)]
        target_root: PathBuf,
        #[arg(long)]
        receipt: PathBuf,
    },
    /// Write a new sign-in key into a stopped data directory (for example one
    /// restored by copying files), so every earlier sign-in stops working.
    RotateSigningKey {
        #[arg(long)]
        data_dir: PathBuf,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FenceReceipt {
    schema_version: u8,
    archive_sha256: String,
    proof: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    archive_path: String,
    source_path: PathBuf,
    is_dir: bool,
    size: u64,
    modified: Option<SystemTime>,
}

pub fn run_cli() -> Result<()> {
    match Args::parse().command {
        Command::Keygen { identity_file } => keygen(&identity_file),
        Command::Export {
            data_dir,
            uploads_dir,
            recipient,
            output,
            even_if_damaged,
        } => export(&data_dir, &uploads_dir, &recipient, &output, even_if_damaged),
        Command::Restore {
            input,
            identity_file,
            target_root,
            controlled_move,
            inactive,
            max_bytes,
            max_entries,
            max_path_bytes,
            timeout_seconds,
            expected_sha256,
        } => restore_bounded(
            &input,
            &identity_file,
            &target_root,
            controlled_move,
            inactive,
            RestoreLimits {
                max_plaintext_bytes: max_bytes,
                max_entries,
                max_path_bytes,
                timeout: std::time::Duration::from_secs(timeout_seconds),
            },
            expected_sha256.as_deref(),
        ),
        Command::VerifyInactive {
            target_root,
            source_receipt,
            input,
            identity_file,
            max_entries,
            max_bytes,
            timeout_seconds,
        } => {
            let result = verify::read_source_receipt(&source_receipt).and_then(|source| {
                verify_inactive_live(
                    &target_root,
                    &source,
                    &input,
                    &identity_file,
                    VerifyLimits {
                        max_entries,
                        max_file_bytes: max_bytes,
                        timeout: std::time::Duration::from_secs(timeout_seconds),
                    },
                )
            });
            // Public diagnostics must never render raw engine/serde errors:
            // private metadata includes configuration and signing secrets.
            match result {
                Ok(receipt) => {
                    println!("{}", serde_json::to_string(&receipt)?);
                    Ok(())
                }
                Err(_) => {
                    println!("{{\"schemaVersion\":2,\"result\":\"REFUSED\",\"reason\":\"inactive_core_verification_failed\",\"fullInstanceReady\":false}}");
                    bail!("inactive core verification refused; preserve guards and review the protected source/restore")
                }
            }
        }
        Command::FenceStopped {
            data_dir,
            archive,
            receipt,
        } => match (archive, receipt) {
            (Some(archive), Some(receipt)) => {
                fence_stopped_with_receipt(&data_dir, &archive, &receipt)
            }
            (None, None) => fence_stopped(&data_dir),
            _ => unreachable!("clap requires archive and receipt together"),
        },
        Command::ActivateRestored {
            target_root,
            receipt,
        } => activate_restored(&target_root, &receipt),
        Command::RotateSigningKey { data_dir } => {
            let path = rotate_signing_key(&data_dir)?;
            if let Some(warning) = env_key_warning(
                std::env::var_os("WABI_JWT_KEY").as_deref(),
                std::env::var_os("JWT_SECRET").as_deref(),
            ) {
                println!("{warning}");
            }
            println!("A new sign-in key was written to {}; every sign-in made before is invalid, and the next start signs everyone out (Lore connect tokens too, also when the key comes from WABI_JWT_KEY or JWT_SECRET). Bans, password and role changes, revoked bot keys, revoked invites and used recovery codes are as they were in the copy; repeat them.", path.display());
            print_sign_out_advice(&canonical_directory(&data_dir)?);
            Ok(())
        }
    }
}

/// Replace the sign-in key of a stopped, unfenced Authority data directory.
/// A fenced old Authority keeps its key: a controlled move takes it along.
fn rotate_signing_key(data: &Path) -> Result<PathBuf> {
    rotate_signing_key_with(data, replace_signing_key)
}

fn rotate_signing_key_with(
    data: &Path,
    replace_key: impl FnOnce(&Path) -> Result<()>,
) -> Result<PathBuf> {
    let data = canonical_directory(data)?;
    let stopped = ensure_stopped(&data)?;
    ensure_persisted_keys(&data)?;
    match fs::symlink_metadata(data.join("wabidb").join(WRITER_FENCE_MARKER)) {
        Ok(_) => bail!(
            "this Authority is writer-fenced; a fenced old Authority keeps its sign-in key for the move, so it is not replaced"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    stopped.verify()?;
    write_sign_out_marker(&data)?;
    replace_key(&data).context("the sign-out marker was already written, so the next start still signs everyone out; run this command again to replace the key")?;
    stopped.verify()?;
    Ok(data.join("jwt_secret"))
}

fn archive_sha256(path: &Path) -> Result<[u8; 32]> {
    let mut file =
        File::open(path).with_context(|| format!("open encrypted archive {}", path.display()))?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hash.finalize().into())
}

fn move_proof(root_key: &[u8], archive_hash: &[u8; 32]) -> Result<String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(root_key)?;
    mac.update(MOVE_PROOF_CONTEXT);
    mac.update(archive_hash);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

fn fence_stopped_with_receipt(data: &Path, archive: &Path, receipt_path: &Path) -> Result<()> {
    if fs::symlink_metadata(receipt_path).is_ok() {
        bail!("fence receipt already exists: {}", receipt_path.display());
    }
    let archive_hash = archive_sha256(archive)?;
    let data = canonical_directory(data)?;
    let _stopped = ensure_stopped(&data)?;
    let marker = data.join("wabidb").join(WRITER_FENCE_MARKER);
    let metadata = fs::symlink_metadata(&marker)
        .context("fence the stopped Authority before exporting a controlled-move archive")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        bail!("old Authority writer fence is not a regular file");
    }
    if fs::read(&marker)? != b"fenced\n" {
        bail!("old Authority writer fence has unexpected contents");
    }
    let root_key = fs::read(data.join("wabidb/root_key"))?;
    let receipt = FenceReceipt {
        schema_version: 1,
        archive_sha256: hex::encode(archive_hash),
        proof: move_proof(&root_key, &archive_hash)?,
    };
    let mut file = private_new_file(receipt_path)?;
    file.write_all(&serde_json::to_vec_pretty(&receipt)?)?;
    file.sync_all()?;
    sync_parent(receipt_path)?;
    println!("Fence receipt: {}", receipt_path.display());
    Ok(())
}

fn activate_restored(target_root: &Path, receipt_path: &Path) -> Result<()> {
    let root = canonical_directory(target_root)?;
    let data = canonical_directory(&root.join("data"))?;
    let stopped = ensure_stopped(&data)?;
    ensure_persisted_keys(&data)?;
    refuse_live_activation(&data)?;
    let marker = data.join("wabidb").join(ACTIVATION_PENDING_MARKER);
    match fs::symlink_metadata(data.join("wabidb").join(WRITER_FENCE_MARKER)) {
        Ok(_) => bail!("restored Authority is itself writer-fenced; it cannot be activated"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let metadata =
        fs::symlink_metadata(&marker).context("controlled-move activation marker is missing")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        bail!("activation marker is not a regular file");
    }
    let expected_hash = fs::read_to_string(&marker)?;
    let hash: [u8; 32] = hex::decode(expected_hash.trim())?
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid activation archive hash"))?;
    let receipt: FenceReceipt = serde_json::from_slice(&fs::read(receipt_path)?)?;
    if receipt.schema_version != 1 || receipt.archive_sha256 != hex::encode(hash) {
        bail!("fence receipt does not match this restored archive");
    }
    let root_key = fs::read(data.join("wabidb/root_key"))?;
    let actual = hex::decode(&receipt.proof)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&root_key)?;
    mac.update(MOVE_PROOF_CONTEXT);
    mac.update(&hash);
    mac.verify_slice(&actual)
        .map_err(|_| anyhow::anyhow!("fence receipt proof is invalid"))?;
    stopped.verify()?;
    fs::remove_file(&marker)?;
    sync_parent(&marker)?;
    println!("Controlled-move restore activated: {}", data.display());
    println!("Keep the old Authority fenced; this receipt does not provide automatic failover.");
    Ok(())
}

fn require_writer_fence(data: &Path) -> Result<()> {
    let marker = data.join("wabidb").join(WRITER_FENCE_MARKER);
    let metadata = fs::symlink_metadata(&marker).context("writer fence marker is missing")?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || fs::read(&marker)? != b"fenced\n"
    {
        bail!("writer fence marker is invalid: {}", marker.display());
    }
    Ok(())
}

fn fence_stopped(data: &Path) -> Result<()> {
    let data = canonical_directory(data)?;
    let stopped = ensure_stopped(&data)?;
    ensure_persisted_keys(&data)?;
    let marker = data.join("wabidb").join(WRITER_FENCE_MARKER);
    match fs::symlink_metadata(&marker) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
        Ok(_) => bail!(
            "writer fence marker is not a regular file: {}",
            marker.display()
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut file = private_new_file(&marker)?;
            file.write_all(b"fenced\n")?;
            file.sync_all()?;
            sync_parent(&marker)?;
        }
        Err(error) => return Err(error.into()),
    }
    // Hold exclusion through publication: a concurrent server cannot start
    // writing before the durable fence marker is visible.
    stopped.verify().context("writer fence exists, but the process lock changed; keep the host stopped and inspect its process and locks")?;
    println!("Stopped Authority fenced: {}", data.display());
    println!("This data tree must not serve requests again. Keep the marker in place.");
    Ok(())
}

fn keygen(path: &Path) -> Result<()> {
    let identity = age::x25519::Identity::generate();
    let mut file = private_new_file(path)?;
    let result = (|| -> Result<()> {
        file.write_all(identity.to_string().expose_secret().as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        sync_parent(path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result?;
    println!("Recipient: {}", identity.to_public());
    println!("Private identity written to {}", path.display());
    Ok(())
}

fn export(
    data: &Path,
    uploads: &Path,
    recipient_text: &str,
    output: &Path,
    even_if_damaged: bool,
) -> Result<()> {
    let data = canonical_directory(data)?;
    let uploads = canonical_directory(uploads)?;
    if data == uploads || data.starts_with(&uploads) {
        bail!("uploads must be a separate directory or a child of the data directory");
    }
    let output_parent = output
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let output_parent = canonical_directory(output_parent)?;
    let output = output_parent.join(output.file_name().context("output needs a file name")?);
    if output.starts_with(&data) || output.starts_with(&uploads) {
        bail!("snapshot output must be outside the Authority data and uploads trees");
    }
    if output.exists() {
        bail!("snapshot output already exists: {}", output.display());
    }
    let stopped = ensure_stopped(&data)?;
    ensure_persisted_keys(&data)?;
    if !even_if_damaged {
        ensure_sound_database(&data)?;
    }
    let uploads_inside_data = uploads.starts_with(&data);
    let embedded_uploads = if uploads_inside_data {
        uploads
            .strip_prefix(&data)?
            .to_str()
            .context("uploads path is not UTF-8")?
            .replace('\\', "/")
    } else {
        String::new()
    };
    let entries = collect_instance(&data, &uploads, uploads_inside_data)?;
    if entries.len() as u64 > MAX_ENTRIES {
        bail!("snapshot has too many entries");
    }
    let recipient = recipient_text
        .parse::<age::x25519::Recipient>()
        .map_err(|error| anyhow::anyhow!("invalid age recipient: {error}"))?;
    let temporary = output_parent.join(format!(".wabi-snapshot-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut output_file = private_new_file(&temporary)?;
        {
            let encryptor =
                Encryptor::with_recipients(std::iter::once(&recipient as &dyn age::Recipient))?;
            let mut writer = encryptor.wrap_output(&mut output_file)?;
            writer.write_all(MAGIC)?;
            write_string(&mut writer, &embedded_uploads)?;
            writer.write_all(&(entries.len() as u64).to_le_bytes())?;
            for entry in &entries {
                writer.write_all(&[if entry.is_dir { 0 } else { 1 }])?;
                write_string(&mut writer, &entry.archive_path)?;
                if !entry.is_dir {
                    writer.write_all(&entry.size.to_le_bytes())?;
                    copy_file_checked(entry, &mut writer)?;
                }
            }
            writer.finish()?;
        }
        output_file.sync_all()?;
        stopped.verify()?;
        let after = collect_instance(&data, &uploads, uploads_inside_data)?;
        if after != entries {
            bail!("source files changed while snapshotting; export was discarded");
        }
        fs::hard_link(&temporary, &output)
            .with_context(|| format!("publish {}", output.display()))?;
        sync_parent(&output)?;
        Ok(())
    })();
    let _ = fs::remove_file(&temporary);
    result?;
    println!(
        "Encrypted stopped snapshot: {} ({} entries)",
        output.display(),
        entries.len()
    );
    match crate::upload_registry::UploadRegistry::lost_in(&data) {
        Ok(0) => {}
        Ok(lost) => println!("{lost} uploaded file(s) were missing when the server last looked. They are not in it either; Admin › Storage names them"),
        Err(error) => println!("upload_registry.json cannot be read, and a server does not start with it: {error}"),
    }
    Ok(())
}

fn restore(
    input: &Path,
    identity_path: &Path,
    target_root: &Path,
    controlled_move: bool,
    inactive: bool,
) -> Result<()> {
    restore_bounded(
        input,
        identity_path,
        target_root,
        controlled_move,
        inactive,
        RestoreLimits::default(),
        None,
    )
}

fn restore_bounded(
    input: &Path,
    identity_path: &Path,
    target_root: &Path,
    controlled_move: bool,
    inactive: bool,
    limits: RestoreLimits,
    expected_sha256: Option<&str>,
) -> Result<()> {
    let mut budget = restore_limits::RestoreBudget::new(limits)?;
    budget.validate_input(input, identity_path, expected_sha256)?;
    if controlled_move && inactive {
        bail!("a controlled move cannot be an inactive copy");
    }
    let target_parent = target_root
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let target_parent = canonical_directory(target_parent)?;
    let target = target_parent.join(
        target_root
            .file_name()
            .context("target root needs a name")?,
    );
    if fs::symlink_metadata(&target).is_ok() {
        bail!("restore target already exists: {}", target.display());
    }
    let identity_text = fs::read_to_string(identity_path).context("read private identity file")?;
    let identity = identity_text
        .trim()
        .parse::<age::x25519::Identity>()
        .map_err(|error| anyhow::anyhow!("invalid age identity: {error}"))?;
    let stage = target_parent.join(format!(".wabi-restore-{}", uuid::Uuid::new_v4()));
    let expected_archive_hash = if controlled_move {
        Some(budget.hash(input)?)
    } else {
        None
    };
    private_new_dir(&stage)?;
    let mut cleanup = restore_limits::RestoreDirectory::new(stage.clone(), target.clone());
    let mut restored_live = false;
    let result = (|| -> Result<String> {
        let encrypted = budget.reader(File::open(input)?);
        let decryptor = Decryptor::new(encrypted)?;
        if decryptor.is_scrypt() {
            bail!("passphrase snapshots are unsupported");
        }
        let mut reader =
            budget.reader(decryptor.decrypt(std::iter::once(&identity as &dyn age::Identity))?);
        let mut magic = vec![0u8; MAGIC.len()];
        reader.read_exact(&mut magic)?;
        let live_metadata = if magic == live::LIVE_MAGIC {
            if controlled_move {
                bail!("live checkpoint cannot use stopped controlled-move activation");
            }
            Some(live::read_metadata(&mut reader)?)
        } else if magic == MAGIC {
            None
        } else {
            bail!("unsupported Wabi instance snapshot format");
        };
        let mut inventory = live::Inventory::default();
        let embedded_uploads = read_string(&mut reader)?;
        budget.path(&embedded_uploads)?;
        if !embedded_uploads.is_empty() {
            validate_relative(&format!("data/{embedded_uploads}"), true)?;
        }
        let mut count_bytes = [0u8; 8];
        reader.read_exact(&mut count_bytes)?;
        let count = u64::from_le_bytes(count_bytes);
        if count > MAX_ENTRIES || count > budget.max_entries() {
            bail!("snapshot entry count exceeds limit");
        }
        let mut seen = HashSet::new();
        for _ in 0..count {
            let mut kind = [0u8; 1];
            reader.read_exact(&mut kind)?;
            if kind[0] > 1 {
                bail!("invalid snapshot entry type");
            }
            let name = read_string(&mut reader)?;
            budget.path(&name)?;
            let path = validate_relative(&name, embedded_uploads.is_empty())?;
            if !seen.insert(name.clone()) {
                bail!("duplicate snapshot path");
            }
            let destination = stage.join(path);
            if kind[0] == 0 {
                private_new_dir(&destination)?;
                inventory.entry(&name, true, 0, &[0u8; 32]);
            } else {
                let mut size_bytes = [0u8; 8];
                reader.read_exact(&mut size_bytes)?;
                let size = u64::from_le_bytes(size_bytes);
                budget.file(size)?;
                let mut file = private_new_file(&destination)?;
                let mut hash = Sha256::new();
                copy_exact_hashed(&mut reader, &mut file, size, &mut hash)?;
                let mut expected = [0u8; 32];
                reader.read_exact(&mut expected)?;
                let actual: [u8; 32] = hash.finalize().into();
                if actual != expected {
                    bail!("snapshot file hash mismatch: {}", destination.display());
                }
                file.sync_all()?;
                inventory.entry(&name, false, size, &actual);
            }
        }
        if live_metadata.is_some() {
            inventory.verify_footer(&mut reader)?;
        }
        let mut trailing = [0u8; 1];
        if reader.read(&mut trailing)? != 0 {
            bail!("snapshot has trailing data");
        }
        ensure_persisted_keys(&stage.join("data"))?;
        if live_metadata.is_none() && inactive {
            // A copy to look at never holds the sign-in key.
            fs::remove_file(stage.join("data/jwt_secret"))?;
        }
        if embedded_uploads.is_empty() && !stage.join("uploads").is_dir() {
            bail!("snapshot omitted its external uploads tree");
        }
        if let Some(metadata) = &live_metadata {
            live::seal_inactive_restore(&stage, metadata)?;
            restored_live = true;
        }
        if let Some(expected) = expected_archive_hash {
            if budget.hash(input)? != expected {
                bail!("encrypted archive changed during restore");
            }
            let old_fence = stage.join("data/wabidb").join(WRITER_FENCE_MARKER);
            let metadata = fs::symlink_metadata(&old_fence).context(
                "controlled-move archive was made before the old Authority was writer-fenced",
            )?;
            if !metadata.is_file() || metadata.file_type().is_symlink() {
                bail!("controlled-move archive has no regular writer fence");
            }
            if fs::read(&old_fence)? != b"fenced\n" {
                bail!("controlled-move archive has an invalid writer fence");
            }
            fs::remove_file(&old_fence)?;
            let marker = stage.join("data/wabidb").join(ACTIVATION_PENDING_MARKER);
            let mut file = private_new_file(&marker)?;
            file.write_all(hex::encode(expected).as_bytes())?;
            file.write_all(b"\n")?;
            file.sync_all()?;
        }
        if inactive {
            let wabidb = stage.join("data/wabidb");
            if fs::symlink_metadata(wabidb.join(ACTIVATION_PENDING_MARKER)).is_ok() {
                bail!("a pending controlled move cannot be an inactive copy");
            }
            let marker = wabidb.join(WRITER_FENCE_MARKER);
            match fs::symlink_metadata(&marker) {
                Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
                Ok(_) => bail!("writer fence marker is not a regular file"),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    let mut file = private_new_file(&marker)?;
                    file.write_all(b"fenced\n")?;
                    file.sync_all()?;
                }
                Err(error) => return Err(error.into()),
            }
        }
        if live_metadata.is_none() && !controlled_move && !inactive {
            // Restoring an older stopped backup signs everyone out, even when
            // the server takes its key from the environment (the marker).
            write_sign_out_marker_in_stage(&stage.join("data"))?;
            replace_signing_key(&stage.join("data"))?;
        }
        sync_tree_directories(&stage)?;
        budget.check()?;
        if let Some(expected) = expected_sha256 {
            if hex::encode(budget.hash(input)?) != expected.to_ascii_lowercase() {
                bail!("encrypted archive changed from trusted source receipt during restore");
            }
        }
        if fs::symlink_metadata(&target).is_ok() {
            bail!("restore target appeared while extracting");
        }
        fs::rename(&stage, &target)?;
        cleanup.published = true;
        sync_parent(&target)?;
        budget.check()?;
        cleanup.complete = true;
        Ok(embedded_uploads)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    let embedded_uploads = result?;
    let uploads_path = if embedded_uploads.is_empty() {
        target.join("uploads")
    } else {
        target.join("data").join(embedded_uploads)
    };
    println!("Restored data: {}", target.join("data").display());
    println!("Restored uploads: {}", uploads_path.display());
    if restored_live {
        println!("Live checkpoint restored inactive and writer-fenced. External state and promotion remain unverified; the stopped-move commands cannot activate it.");
    } else if controlled_move {
        println!("Controlled-move restore is inactive until activate-restored verifies an old-host fence receipt.");
    } else if inactive {
        println!("This copy is only for looking at the backup: it holds no sign-in key (data/jwt_secret) and a server refuses to start on it. Restore again without --inactive to run a server from the backup.");
    } else {
        println!("Restore is isolated; promotion and writer fencing are separate operator steps.");
        if let Some(warning) = env_key_warning(
            std::env::var_os("WABI_JWT_KEY").as_deref(),
            std::env::var_os("JWT_SECRET").as_deref(),
        ) {
            println!("{warning}");
        }
        println!("A new sign-in key was written to data/jwt_secret, and the first start of this copy signs everyone out (sign-ins and Lore connect tokens made before it stop working, also when the key comes from WABI_JWT_KEY or JWT_SECRET); people sign in again. Bans, password and role changes, bot keys revoked, invites revoked and recovery codes used after the backup are not in it; repeat them. Bot keys revoked since work again.");
        print_sign_out_advice(&target.join("data"));
    }
    Ok(())
}

/// Decrypt into a new private, inactive directory. V2 live checkpoints are
/// always fenced; V1 stopped archives ask for it here.
pub fn restore_inactive(input: &Path, identity_file: &Path, target_root: &Path) -> Result<()> {
    restore(input, identity_file, target_root, false, true)
}

/// Resource-bounded inactive extraction. A digest authenticates the source only
/// when the caller obtained that digest over its trusted control channel.
pub fn restore_inactive_with_limits(
    input: &Path,
    identity_file: &Path,
    target_root: &Path,
    limits: RestoreLimits,
    expected_sha256: Option<&str>,
) -> Result<()> {
    restore_bounded(
        input,
        identity_file,
        target_root,
        false,
        true,
        limits,
        expected_sha256,
    )
}

/// Replace `data/jwt_secret` with a new random signing key (64 hex chars,
/// mode 0600), so every sign-in made with the old key stops working. The new
/// file is owned by the user running this; it does not inherit the old owner.
pub(crate) fn replace_signing_key(data: &Path) -> Result<()> {
    replace_signing_key_with(data, |file, bytes| file.write_all(bytes))
}

fn replace_signing_key_with(
    data: &Path,
    write: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
) -> Result<()> {
    use rand::RngCore;
    let mut key = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut key);
    let path = data.join("jwt_secret");
    // Write the complete key to a private file beside it and rename it over
    // the old one, so the tree always holds the old key or the whole new one.
    let temporary = data.join(format!(".jwt_secret-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut file = private_new_file(&temporary)?;
        write(&mut file, hex::encode(key).as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, &path)?;
        sync_parent(&path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// The latest plausible time a sign-out marker names, or `None` when it names
/// none (an empty file, the one line of earlier builds, anything else).
pub fn parse_sign_out_marker_time(bytes: &[u8]) -> Option<u64> {
    String::from_utf8_lossy(bytes)
        .lines()
        .filter_map(|line| line.trim_end().strip_prefix(RESTORE_SIGN_OUT_TIME_PREFIX))
        .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .filter_map(|text| text.parse::<u64>().ok())
        .filter(|time| PLAUSIBLE_TIMES.contains(time))
        .max()
}

/// The time in the marker at this path. Anything but a regular file names none
/// and is not opened: a link or a pipe must not decide or hold up a start.
pub(crate) fn read_sign_out_marker_time(marker: &Path) -> std::io::Result<Option<u64>> {
    if !fs::symlink_metadata(marker)?.is_file() {
        return Ok(None);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(marker)?;
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(4096).read_to_end(&mut bytes)?;
    Ok(parse_sign_out_marker_time(&bytes))
}

/// A stored time in unix seconds, unless a plainly wrong clock wrote it.
pub(crate) fn plausible_secs(micros: i64) -> Option<u64> {
    u64::try_from(micros / 1_000_000)
        .ok()
        .filter(|time| PLAUSIBLE_TIMES.contains(time))
}

/// The time of the newest changes in a data directory that no server uses, in unix
/// seconds. Reads only; it takes no lock and never touches the lock file.
pub fn read_newest_recent_commit(data: &Path) -> Result<Option<u64>> {
    Ok(wabidb::inspect::latest_change_time(&data.join("wabidb"))?.and_then(plausible_secs))
}

/// A unix time as a person reads it.
pub(crate) fn readable_time(seconds: u64) -> String {
    i64::try_from(seconds)
        .ok()
        .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0))
        .map_or_else(
            || format!("unix time {seconds}"),
            |time| time.format("%Y-%m-%d %H:%M:%S UTC").to_string(),
        )
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

/// Leave `RESTORE_SIGN_OUT_MARKER` (mode 0644) in a data directory, so the next
/// Authority start signs everyone out whatever key source it uses, up to the
/// time written in it. A marker from an earlier run that has not been applied
/// yet is rewritten with the later of the two times.
pub(crate) fn write_sign_out_marker(data: &Path) -> Result<()> {
    write_sign_out_marker_at(data, unix_now())
}

fn write_sign_out_marker_at(data: &Path, now: u64) -> Result<()> {
    let marker = data.join(RESTORE_SIGN_OUT_MARKER);
    let earlier = match fs::symlink_metadata(&marker) {
        Ok(metadata) if metadata.is_file() => read_sign_out_marker_time(&marker).unwrap_or(None),
        Ok(_) => bail!(
            "{} is not a regular file; move it aside and run again",
            marker.display()
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let own = PLAUSIBLE_TIMES.contains(&now).then_some(now);
    if own.is_none() {
        println!("WARNING: this machine's clock ({}) looks wrong, so the sign-out marker holds no time of its own. Set the clock right before the server's first start.", readable_time(now));
    }
    let mut text = String::from(SIGN_OUT_MARKER_LINE);
    if let Some(time) = own.max(earlier) {
        text.push_str(&format!("{RESTORE_SIGN_OUT_TIME_PREFIX}{time}\n"));
    }
    // Written beside it and renamed, so the marker is never there half-written.
    let temporary = data.join(format!(".{RESTORE_SIGN_OUT_MARKER}-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let mut file = private_new_file(&temporary)?;
        file.write_all(text.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o644))?;
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, &marker)?;
        sync_parent(&marker)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// `write_sign_out_marker` for a restore's private stage. An archive can carry a
/// folder or a link under the marker's name; it is replaced there, or that
/// backup could never be restored. Never call this on a live data directory.
fn write_sign_out_marker_in_stage(stage_data: &Path) -> Result<()> {
    let marker = stage_data.join(RESTORE_SIGN_OUT_MARKER);
    match fs::symlink_metadata(&marker) {
        Ok(metadata) if metadata.is_dir() => fs::remove_dir_all(&marker)?,
        Ok(metadata) if !metadata.is_file() => fs::remove_file(&marker)?,
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    write_sign_out_marker(stage_data)
}

/// The warning for a tool whose clock is behind the data it works on: the
/// marker's time is then too early.
fn tool_clock_warning(tool_now: u64, newest_commit: Option<u64>) -> Option<String> {
    let newest = newest_commit.filter(|newest| tool_now < *newest)?;
    Some(format!("WARNING: this machine's clock ({}) is earlier than the newest change in the data ({}). Set the clock right before the server's first start, or sign-ins made after the backup may stay valid.", readable_time(tool_now), readable_time(newest)))
}

/// What a restore and `rotate-signing-key` always say about clocks and keys.
fn print_sign_out_advice(data: &Path) {
    match read_newest_recent_commit(data) {
        Ok(newest) => {
            if let Some(warning) = tool_clock_warning(unix_now(), newest) {
                println!("{warning}");
            }
        }
        Err(error) => println!("Could not compare this machine's clock with the newest change in the data ({error:#}); check the clock before the server's first start."),
    }
    println!("{NEW_KEY_ADVICE}");
}

/// The warning printed when the restoring process can see a signing key in
/// its environment: the server prefers it over `data/jwt_secret`.
fn env_key_warning(
    wabi: Option<&std::ffi::OsStr>,
    legacy: Option<&std::ffi::OsStr>,
) -> Option<String> {
    let name = if wabi.is_some_and(|value| !value.is_empty()) {
        "WABI_JWT_KEY"
    } else if legacy.is_some_and(|value| !value.is_empty()) {
        "JWT_SECRET"
    } else {
        return None;
    };
    Some(format!("WARNING: {name} is set in this environment; the server keeps signing with it instead of data/jwt_secret. Everyone is still signed out at the next start, but whoever has that key can make new sign-ins; set a new value if it may have leaked"))
}

fn refuse_live_activation(data: &Path) -> Result<()> {
    match fs::symlink_metadata(data.join("wabidb").join(live::LIVE_MARKER)) {
        Ok(_) => bail!("live checkpoint cannot use stopped-move activation"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn canonical_directory(path: &Path) -> Result<PathBuf> {
    if fs::symlink_metadata(path)?.file_type().is_symlink() {
        bail!("symlink directory is not accepted: {}", path.display());
    }
    let canonical = fs::canonicalize(path)?;
    if !canonical.is_dir() {
        bail!("not a directory: {}", path.display());
    }
    Ok(canonical)
}

struct StoppedAuthority {
    data: PathBuf,
    lock: File,
}

impl StoppedAuthority {
    fn verify(&self) -> Result<()> {
        refuse_legacy_authority_lock(&self.data)?;
        let path = self.data.join("wabidb/.lock");
        let current = fs::symlink_metadata(&path)?;
        if !current.is_file() || current.file_type().is_symlink() {
            bail!("Authority process lock is no longer a regular file");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let held = self.lock.metadata()?;
            if (held.dev(), held.ino()) != (current.dev(), current.ino()) {
                bail!("Authority process lock inode changed during the stopped operation");
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if self.lock.metadata()?.creation_time() != current.creation_time() {
                bail!("Authority process lock changed during the stopped operation");
            }
        }
        Ok(())
    }
}

fn refuse_legacy_authority_lock(data: &Path) -> Result<()> {
    // Older binaries used a PID file outside WabiDB and did not participate
    // in advisory locking. Never infer their inactivity from a successful OS
    // lock; the operator must stop those binaries and resolve this file.
    let path = data.join(".lock");
    match fs::symlink_metadata(&path) {
        Ok(_) => bail!(
            "legacy Authority lock exists at {}; stop all old server processes and resolve the legacy lock before continuing",
            path.display()
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn ensure_stopped(data: &Path) -> Result<StoppedAuthority> {
    use fs4::fs_std::FileExt;

    refuse_legacy_authority_lock(data)?;
    let path = data.join("wabidb/.lock");
    match fs::symlink_metadata(&path) {
        Ok(metadata) if !metadata.is_file() || metadata.file_type().is_symlink() => {
            bail!(
                "Authority process lock is not a regular file: {}",
                path.display()
            );
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)?;
    if !FileExt::try_lock_exclusive(&lock)? {
        bail!("Authority is running; stop the server before accessing its data");
    }
    let stopped = StoppedAuthority {
        data: data.to_owned(),
        lock,
    };
    stopped.verify()?;
    Ok(stopped)
}

fn ensure_persisted_keys(data: &Path) -> Result<()> {
    let is_there = |name: &str| data.join(name).is_file();
    let missing = |name: &str| -> Result<()> {
        bail!("required persisted state is missing: {}; this tool does not bundle external secret overrides", data.join(name).display())
    };
    for name in ["jwt_secret", "wabidb/root_key"] {
        if !is_there(name) {
            return missing(name);
        }
    }
    let folder = data.join("wabidb");
    if let Some(gone) = wabidb::inspect::database_gone(&folder) {
        bail!("this would not be a good backup: {gone}");
    }
    // The manifest is what versions from before the database had.
    if !wabidb::inspect::has_database(&folder) && !is_there("wabidb/storage-manifest.json") {
        return missing("wabidb/wabi.sqlite3");
    }
    Ok(())
}

/// A backup of a damaged database looks like any other until somebody needs it.
/// The files of an older version are not looked at here: the first start with them
/// compares everything.
fn ensure_sound_database(data: &Path) -> Result<()> {
    let folder = data.join("wabidb");
    if !wabidb::inspect::has_database(&folder) {
        return Ok(());
    }
    let wrong = match wabidb::inspect::problems_at_rest(&folder) {
        Ok(found) => found.into_iter().next(),
        Err(error) => Some(error.to_string()),
    };
    match wrong {
        None => Ok(()),
        Some(wrong) => bail!(
            "the database is damaged ({wrong}), so this would not be a good backup. Keep the ones you have. \
             To save what is left all the same, add --even-if-damaged"
        ),
    }
}

/// What a backup of a stopped server leaves out besides the locks: copies, a move
/// that was cut off, SQLite's index of its log, and the files from which the
/// database was made. The server deletes those ten days of use after the move, and
/// with them what was deleted since; a backup would keep it.
const NOT_IN_A_BACKUP: [&str; 4] = [
    "data/wabidb/before-sqlite",
    "data/wabidb/copies",
    "data/wabidb/wabi.sqlite3.new",
    "data/wabidb/wabi.sqlite3-shm",
];

fn collect_instance(data: &Path, uploads: &Path, embedded: bool) -> Result<Vec<Entry>> {
    let mut entries = Vec::new();
    collect_tree(data, "data", &mut entries)?;
    if !embedded {
        collect_tree(uploads, "uploads", &mut entries)?;
    }
    entries.sort_by(|a, b| a.archive_path.cmp(&b.archive_path));
    Ok(entries)
}

fn collect_tree(path: &Path, archive_path: &str, entries: &mut Vec<Entry>) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() {
        bail!("snapshot source contains a symlink: {}", path.display());
    }
    let is_dir = metadata.is_dir();
    if !is_dir && !metadata.is_file() {
        bail!(
            "snapshot source contains a special file: {}",
            path.display()
        );
    }
    if metadata.is_file()
        && matches!(
            archive_path,
            "data/.lock"
                | "data/wabidb/.lock"
                | "data/.wabi-secret-publication.lock"
                | "data/wabidb/.wabi-secret-publication.lock"
        )
    {
        // Process coordination inodes carry no community state. Their
        // diagnostic PID differs between otherwise identical copies.
        return Ok(());
    }
    if NOT_IN_A_BACKUP.contains(&archive_path) {
        return Ok(());
    }
    entries.push(Entry {
        archive_path: archive_path.to_string(),
        source_path: path.to_path_buf(),
        is_dir,
        size: if is_dir { 0 } else { metadata.len() },
        modified: metadata.modified().ok(),
    });
    if is_dir {
        let mut children = fs::read_dir(path)?.collect::<std::io::Result<Vec<_>>>()?;
        children.sort_by_key(|entry| entry.file_name());
        for child in children {
            let name = child
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("snapshot path is not UTF-8"))?;
            let child_archive = format!("{archive_path}/{name}");
            validate_relative(&child_archive, true)?;
            collect_tree(&child.path(), &child_archive, entries)?;
        }
    }
    Ok(())
}

fn copy_file_checked<W: Write>(entry: &Entry, writer: &mut W) -> Result<()> {
    let before = fs::metadata(&entry.source_path)?;
    if before.len() != entry.size || before.modified().ok() != entry.modified {
        bail!(
            "snapshot source changed before reading: {}",
            entry.source_path.display()
        );
    }
    // One bad spot on the disk is enough, and then the host has to know which file it is.
    let unreadable = |error: std::io::Error| {
        std::io::Error::new(error.kind(), format!("{} cannot be read: {error}", entry.source_path.display()))
    };
    let mut source = NamedReader { file: File::open(&entry.source_path).map_err(unreadable)?, unreadable };
    let mut hash = Sha256::new();
    copy_exact_hashed(&mut source, writer, entry.size, &mut hash)?;
    writer.write_all(&hash.finalize())?;
    let after = fs::metadata(&entry.source_path)?;
    if after.len() != entry.size || after.modified().ok() != entry.modified {
        bail!(
            "snapshot source changed during reading: {}",
            entry.source_path.display()
        );
    }
    Ok(())
}

/// A file whose errors say which one it is.
struct NamedReader<F> {
    file: File,
    unreadable: F,
}

impl<F: Fn(std::io::Error) -> std::io::Error> Read for NamedReader<F> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.file.read(buffer).map_err(&self.unreadable)
    }
}

fn copy_exact_hashed<R: Read, W: Write>(
    source: &mut R,
    target: &mut W,
    mut remaining: u64,
    hash: &mut Sha256,
) -> Result<()> {
    let mut buffer = [0u8; 64 * 1024];
    while remaining > 0 {
        let limit = usize::try_from(remaining.min(buffer.len() as u64))?;
        let read = source.read(&mut buffer[..limit])?;
        if read == 0 {
            bail!("snapshot file ended early");
        }
        hash.update(&buffer[..read]);
        target.write_all(&buffer[..read])?;
        remaining -= read as u64;
    }
    Ok(())
}

fn validate_relative(name: &str, allow_external_uploads: bool) -> Result<PathBuf> {
    if name.len() > MAX_PATH_BYTES
        || name.is_empty()
        || name.contains('\\')
        || name.contains('\0')
        || (cfg!(windows) && name.contains(':'))
    {
        bail!("invalid snapshot path");
    }
    let segments: Vec<_> = name.split('/').collect();
    if segments.first() != Some(&"data")
        && !(allow_external_uploads && segments.first() == Some(&"uploads"))
    {
        bail!("snapshot path is outside data/uploads roots");
    }
    if segments
        .iter()
        .any(|segment| segment.is_empty() || *segment == "." || *segment == "..")
    {
        bail!("snapshot path contains an unsafe component");
    }
    let mut path = PathBuf::new();
    for segment in segments {
        path.push(segment);
    }
    Ok(path)
}

fn write_string<W: Write>(writer: &mut W, value: &str) -> Result<()> {
    if value.len() > MAX_PATH_BYTES {
        bail!("snapshot path exceeds limit");
    }
    writer.write_all(&(value.len() as u16).to_le_bytes())?;
    writer.write_all(value.as_bytes())?;
    Ok(())
}

fn read_string<R: Read>(reader: &mut R) -> Result<String> {
    let mut length = [0u8; 2];
    reader.read_exact(&mut length)?;
    let length = u16::from_le_bytes(length) as usize;
    if length > MAX_PATH_BYTES {
        bail!("snapshot path exceeds limit");
    }
    let mut bytes = vec![0u8; length];
    reader.read_exact(&mut bytes)?;
    Ok(String::from_utf8(bytes)?)
}

fn private_new_file(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

fn private_new_dir(path: &Path) -> Result<()> {
    fs::create_dir(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn sync_parent(path: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(path.parent().context("path has no parent")?)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn sync_tree_directories(path: &Path) -> Result<()> {
    for child in fs::read_dir(path)? {
        let child = child?.path();
        if child.is_dir() {
            sync_tree_directories(&child)?;
        }
    }
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each of these takes the engine lock's flock through ensure_stopped, and
    // only run_cli calls them outside tests. These wrappers shadow the glob
    // import, so every test call holds the fork gate shared for that one call:
    // no sibling test's child is between clone and exec (see fork_gate).
    pub(super) fn export(data: &Path, uploads: &Path, recipient: &str, output: &Path) -> Result<()> {
        let _fork_gate = crate::fork_gate::acquire();
        super::export(data, uploads, recipient, output, false)
    }
    pub(super) fn fence_stopped(data: &Path) -> Result<()> {
        let _fork_gate = crate::fork_gate::acquire();
        super::fence_stopped(data)
    }
    pub(super) fn fence_stopped_with_receipt(data: &Path, archive: &Path, receipt: &Path) -> Result<()> {
        let _fork_gate = crate::fork_gate::acquire();
        super::fence_stopped_with_receipt(data, archive, receipt)
    }
    pub(super) fn activate_restored(target: &Path, receipt: &Path) -> Result<()> {
        let _fork_gate = crate::fork_gate::acquire();
        super::activate_restored(target, receipt)
    }
    fn ensure_stopped(data: &Path) -> Result<StoppedAuthority> {
        let _fork_gate = crate::fork_gate::acquire();
        super::ensure_stopped(data)
    }
    fn rotate_signing_key(data: &Path) -> Result<PathBuf> {
        let _fork_gate = crate::fork_gate::acquire();
        super::rotate_signing_key(data)
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf, String, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("source-data");
        let uploads = temp.path().join("source-uploads");
        fs::create_dir_all(data.join("wabidb")).unwrap();
        fs::create_dir(&uploads).unwrap();
        fs::write(data.join("jwt_secret"), b"fixture-jwt-secret").unwrap();
        fs::write(data.join("wabidb/root_key"), b"fixture-root-key").unwrap();
        fs::write(data.join("wabidb/storage-manifest.json"), b"{}").unwrap();
        #[cfg(unix)]
        {
            let stream = data.join("wabidb/streams/channel/channels:ch_8/events");
            fs::create_dir_all(&stream).unwrap();
            fs::write(stream.join("00000001.wseg"), b"stream bytes").unwrap();
        }
        fs::write(data.join("conversation_notes.json"), b"fixture notes").unwrap();
        fs::write(uploads.join("file.txt"), b"uploaded bytes").unwrap();
        let identity = age::x25519::Identity::generate();
        let identity_file = temp.path().join("identity.txt");
        fs::write(&identity_file, identity.to_string().expose_secret()).unwrap();
        (
            temp,
            data,
            uploads,
            identity.to_public().to_string(),
            identity_file,
        )
    }

    /// One bad spot on the disk is enough, and then the host has to know which file it is.
    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_is_named() {
        use std::os::unix::fs::PermissionsExt;
        let (temp, data, uploads, recipient, _) = fixture();
        let file = uploads.join("file.txt");
        fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
        if File::open(&file).is_ok() {
            return; // root may read everything
        }
        let refused = format!("{:#}", export(&data, &uploads, &recipient, &temp.path().join("backup.age")).unwrap_err());
        assert!(refused.contains(&format!("{} cannot be read", file.display())), "{refused}");
    }

    #[test]
    fn export_restore_roundtrip_preserves_complete_roots() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        let target = temp.path().join("restored");
        export(&data, &uploads, &recipient, &archive).unwrap();
        assert!(!fs::read(&archive)
            .unwrap()
            .windows(b"fixture notes".len())
            .any(|bytes| bytes == b"fixture notes"));
        restore(&archive, &identity, &target, false, false).unwrap();
        assert_eq!(
            fs::read(target.join("data/conversation_notes.json")).unwrap(),
            b"fixture notes"
        );
        assert_eq!(
            fs::read(target.join("uploads/file.txt")).unwrap(),
            b"uploaded bytes"
        );
        assert!(restore(&archive, &identity, &target, false, false).is_err());
    }

    #[test]
    fn bounded_restore_refuses_entry_path_and_plaintext_budgets_and_cleans_staging() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        export(&data, &uploads, &recipient, &archive).unwrap();
        for limits in [
            RestoreLimits {
                max_entries: 1,
                ..RestoreLimits::default()
            },
            RestoreLimits {
                max_path_bytes: 1,
                ..RestoreLimits::default()
            },
            RestoreLimits {
                max_plaintext_bytes: 1,
                ..RestoreLimits::default()
            },
        ] {
            let target = temp.path().join("denied");
            assert!(
                restore_inactive_with_limits(&archive, &identity, &target, limits, None).is_err()
            );
            assert!(!target.exists());
            assert!(fs::read_dir(temp.path()).unwrap().all(|entry| {
                !entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".wabi-restore-")
            }));
        }
    }

    #[test]
    fn bounded_restore_binds_trusted_ciphertext_digest_before_extracting() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        export(&data, &uploads, &recipient, &archive).unwrap();
        let target = temp.path().join("restored");
        assert!(restore_inactive_with_limits(
            &archive,
            &identity,
            &target,
            RestoreLimits::default(),
            Some(&"0".repeat(64))
        )
        .is_err());
        assert!(!target.exists());
        let digest = hex::encode(archive_sha256(&archive).unwrap());
        restore_inactive_with_limits(
            &archive,
            &identity,
            &target,
            RestoreLimits::default(),
            Some(&digest),
        )
        .unwrap();
        assert!(target.join("data/wabidb/writer-fenced-v1").exists());
    }

    #[test]
    fn bounded_restore_rejects_invalid_limits_and_oversized_ciphertext_before_staging() {
        let (temp, _, _, _, identity) = fixture();
        let archive = temp.path().join("oversized.age");
        File::create(&archive)
            .unwrap()
            .set_len(4 * 1024 * 1024)
            .unwrap();
        let target = temp.path().join("denied");
        let limits = RestoreLimits {
            max_plaintext_bytes: 1,
            max_entries: 1,
            max_path_bytes: 1,
            timeout: std::time::Duration::from_secs(1),
        };
        assert!(
            restore_inactive_with_limits(&archive, &identity, &target, limits.clone(), None)
                .unwrap_err()
                .to_string()
                .contains("ciphertext byte budget")
        );
        assert!(restore_inactive_with_limits(
            &archive,
            &identity,
            &target,
            RestoreLimits {
                timeout: std::time::Duration::ZERO,
                ..limits
            },
            None
        )
        .is_err());
        assert!(!target.exists());
    }

    #[test]
    fn inactive_restore_is_fenced_before_publication() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("inactive.age");
        let target = temp.path().join("inactive-copy");
        export(&data, &uploads, &recipient, &archive).unwrap();
        restore(&archive, &identity, &target, false, true).unwrap();
        assert_eq!(
            fs::read(target.join("data/wabidb/writer-fenced-v1")).unwrap(),
            b"fenced\n"
        );
        assert!(!target.join("data/wabidb/activation-pending-v1").exists());
        assert!(restore(
            &archive,
            &identity,
            &temp.path().join("invalid"),
            true,
            true
        )
        .is_err());
    }

    #[test]
    fn export_refuses_an_owned_advisory_lock_and_accepts_it_after_release() {
        use fs4::fs_std::FileExt;

        let (temp, data, uploads, recipient, _) = fixture();
        let archive = temp.path().join("snapshot.age");
        let path = data.join("wabidb/.lock");
        let held = {
            let _fork_gate = crate::fork_gate::acquire();
            let held = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&path)
                .unwrap();
            assert!(FileExt::try_lock_exclusive(&held).unwrap());
            held
        };
        assert!(export(&data, &uploads, &recipient, &archive).is_err());
        assert!(!archive.exists());
        drop(held);
        assert!(path.exists());
        export(&data, &uploads, &recipient, &archive).unwrap();
        assert!(archive.exists());
    }

    #[test]
    fn stopped_guard_prevents_server_start_throughout_the_operation() {
        use fs4::fs_std::FileExt;

        let (_temp, data, _uploads, _recipient, _) = fixture();
        let stopped = ensure_stopped(&data).unwrap();
        let path = data.join("wabidb/.lock");
        let contender = {
            let _fork_gate = crate::fork_gate::acquire();
            OpenOptions::new()
                .read(true)
                .write(true)
                .open(&path)
                .unwrap()
        };
        assert!(!FileExt::try_lock_exclusive(&contender).unwrap());
        stopped.verify().unwrap();
        drop(stopped);
        let _fork_gate = crate::fork_gate::acquire();
        assert!(FileExt::try_lock_exclusive(&contender).unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn stopped_guard_refuses_a_replaced_lock_inode() {
        let (_temp, data, _uploads, _recipient, _) = fixture();
        let stopped = ensure_stopped(&data).unwrap();
        let path = data.join("wabidb/.lock");
        fs::remove_file(&path).unwrap();
        fs::write(&path, b"replacement").unwrap();
        assert!(stopped.verify().is_err());
    }

    #[test]
    fn stopped_fence_requires_no_locks_and_survives_repeated_calls() {
        let (_temp, data, _uploads, _recipient, _identity) = fixture();
        let marker = data.join("wabidb/writer-fenced-v1");
        fs::write(data.join(".lock"), b"active or stale").unwrap();
        assert!(fence_stopped(&data).is_err());
        assert!(!marker.exists());
        fs::remove_file(data.join(".lock")).unwrap();
        fence_stopped(&data).unwrap();
        assert_eq!(fs::read(&marker).unwrap(), b"fenced\n");
        fence_stopped(&data).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(marker).unwrap().permissions().mode() & 0o077,
                0
            );
        }
    }

    #[test]
    fn controlled_move_needs_matching_fenced_archive_receipt() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("move.age");
        let other_archive = temp.path().join("other.age");
        let unfenced_archive = temp.path().join("unfenced.age");
        let target = temp.path().join("replacement");
        let receipt = temp.path().join("fence-receipt.json");
        export(&data, &uploads, &recipient, &unfenced_archive).unwrap();
        assert!(restore(&unfenced_archive, &identity, &target, true, false).is_err());
        assert!(!target.exists());
        assert!(fence_stopped_with_receipt(&data, &unfenced_archive, &receipt).is_err());
        assert!(!receipt.exists());
        fence_stopped(&data).unwrap();
        export(&data, &uploads, &recipient, &archive).unwrap();
        export(&data, &uploads, &recipient, &other_archive).unwrap();
        restore(&archive, &identity, &target, true, false).unwrap();
        assert!(target.join("data/wabidb/activation-pending-v1").exists());
        assert!(!target.join("data/wabidb/writer-fenced-v1").exists());
        assert!(activate_restored(&target, &receipt).is_err());
        assert!(target.join("data/wabidb/activation-pending-v1").exists());
        fence_stopped_with_receipt(&data, &other_archive, &receipt).unwrap();
        assert!(activate_restored(&target, &receipt).is_err());
        assert!(target.join("data/wabidb/activation-pending-v1").exists());
        let matching_receipt = temp.path().join("matching-receipt.json");
        fence_stopped_with_receipt(&data, &archive, &matching_receipt).unwrap();
        let mut altered: FenceReceipt =
            serde_json::from_slice(&fs::read(&matching_receipt).unwrap()).unwrap();
        let mut proof_bytes = hex::decode(&altered.proof).unwrap();
        proof_bytes[0] ^= 1;
        altered.proof = hex::encode(proof_bytes);
        let bad_receipt = temp.path().join("bad-receipt.json");
        fs::write(&bad_receipt, serde_json::to_vec(&altered).unwrap()).unwrap();
        assert!(activate_restored(&target, &bad_receipt).is_err());
        assert!(target.join("data/wabidb/activation-pending-v1").exists());
        activate_restored(&target, &matching_receipt).unwrap();
        assert!(!target.join("data/wabidb/activation-pending-v1").exists());
        assert!(data.join("wabidb/writer-fenced-v1").exists());
    }

    #[test]
    fn corrupt_archive_never_publishes_a_restore() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        let target = temp.path().join("restored");
        export(&data, &uploads, &recipient, &archive).unwrap();
        let mut bytes = fs::read(&archive).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 1;
        fs::write(&archive, bytes).unwrap();
        assert!(restore(&archive, &identity, &target, false, false).is_err());
        assert!(!target.exists());
    }

    #[test]
    fn default_nested_uploads_are_included_once() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let nested = data.join("uploads");
        fs::rename(uploads, &nested).unwrap();
        let archive = temp.path().join("snapshot.age");
        let target = temp.path().join("restored");
        export(&data, &nested, &recipient, &archive).unwrap();
        restore(&archive, &identity, &target, false, false).unwrap();
        assert_eq!(
            fs::read(target.join("data/uploads/file.txt")).unwrap(),
            b"uploaded bytes"
        );
        assert!(!target.join("uploads").exists());
    }

    #[test]
    fn archive_paths_cannot_escape_or_switch_roots() {
        for path in [
            "data/../escape",
            "data//escape",
            "data/./escape",
            "data\\escape",
            "/data/escape",
            "other/escape",
            "data/escape\0hidden",
        ] {
            assert!(validate_relative(path, true).is_err(), "accepted {path:?}");
        }
        assert!(validate_relative("uploads/file", false).is_err());
        #[cfg(unix)]
        assert_eq!(
            validate_relative("data/wabidb/channels:ch_8", true).unwrap(),
            PathBuf::from("data/wabidb/channels:ch_8")
        );
    }

    #[cfg(unix)]
    #[test]
    fn export_refuses_symlinks_in_the_source_tree() {
        use std::os::unix::fs::symlink;

        let (temp, data, uploads, recipient, _) = fixture();
        symlink(data.join("jwt_secret"), data.join("extra-secret-link")).unwrap();
        let archive = temp.path().join("snapshot.age");
        assert!(export(&data, &uploads, &recipient, &archive).is_err());
        assert!(!archive.exists());
    }

    #[test]
    fn wrong_identity_never_publishes_a_restore() {
        let (temp, data, uploads, recipient, _) = fixture();
        let archive = temp.path().join("snapshot.age");
        export(&data, &uploads, &recipient, &archive).unwrap();
        let unrelated = age::x25519::Identity::generate();
        let identity = temp.path().join("wrong-identity.txt");
        fs::write(&identity, unrelated.to_string().expose_secret()).unwrap();
        let target = temp.path().join("restored");
        assert!(restore(&archive, &identity, &target, false, false).is_err());
        assert!(!target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn restore_refuses_an_existing_dangling_symlink_target() {
        use std::os::unix::fs::symlink;

        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        export(&data, &uploads, &recipient, &archive).unwrap();
        let target = temp.path().join("restored");
        symlink(temp.path().join("absent"), &target).unwrap();
        assert!(restore(&archive, &identity, &target, false, false).is_err());
        assert!(fs::symlink_metadata(&target)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    fn assert_new_signing_key(target: &Path) {
        let key = fs::read_to_string(target.join("data/jwt_secret")).unwrap();
        assert_ne!(key.as_bytes(), b"fixture-jwt-secret");
        assert_eq!(key.len(), 64);
        assert!(key.bytes().all(|byte| byte.is_ascii_hexdigit()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(target.join("data/jwt_secret"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    /// Owner's answer 42 must not depend on where the server takes its key:
    /// the plain restore and rotate-signing-key leave a readable marker that
    /// makes the next Authority start sign everyone out.
    fn assert_sign_out_marker(data: &Path) {
        let marker = data.join(RESTORE_SIGN_OUT_MARKER);
        let metadata = fs::symlink_metadata(&marker)
            .unwrap_or_else(|error| panic!("no sign-out marker at {}: {error}", marker.display()));
        assert!(metadata.is_file() && !metadata.file_type().is_symlink());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // The server may run as another user than the tool.
            assert_eq!(metadata.permissions().mode() & 0o777, 0o644);
        }
        let text = fs::read_to_string(&marker).unwrap();
        let time = parse_sign_out_marker_time(text.as_bytes()).expect("the marker holds a time");
        assert_eq!(text, format!("{SIGN_OUT_MARKER_LINE}{RESTORE_SIGN_OUT_TIME_PREFIX}{time}\n"));
        assert!(fs::read_dir(data).unwrap().all(|entry| {
            !entry.unwrap().file_name().to_string_lossy().starts_with(".signed-out-on-restore")
        }));
    }

    fn assert_no_sign_out_marker(data: &Path) {
        assert!(fs::symlink_metadata(data.join(RESTORE_SIGN_OUT_MARKER)).is_err());
    }

    #[test]
    fn plain_restore_and_key_rotation_leave_the_sign_out_marker() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        let target = temp.path().join("restored");
        export(&data, &uploads, &recipient, &archive).unwrap();
        restore(&archive, &identity, &target, false, false).unwrap();
        assert_sign_out_marker(&target.join("data"));
        // The source tree is not touched until someone rotates its key.
        assert_no_sign_out_marker(&data);
        rotate_signing_key(&data).unwrap();
        assert_sign_out_marker(&data);
        // A second rotation before the server started keeps one marker.
        rotate_signing_key(&data).unwrap();
        assert_sign_out_marker(&data);
    }

    #[test]
    fn a_marker_time_is_read_only_when_it_is_plausible() {
        let line = |value: &str| format!("{SIGN_OUT_MARKER_LINE}{RESTORE_SIGN_OUT_TIME_PREFIX}{value}\n");
        for none in [
            String::new(), SIGN_OUT_MARKER_LINE.into(), "restored\n".into(), "\u{0}\u{1}garbage".into(),
            line(""), line("0"), line("1577836799"), line("4102444801"), line("18446744073709551616"),
            line("99999999999999999999"), line("+1800000000"), line("-1800000000"), line("1800000000.5"),
            line("18000 00000"), "not-before-unix-seconds:1800000000\n".into(),
        ] {
            assert_eq!(parse_sign_out_marker_time(none.as_bytes()), None, "{none:?}");
        }
        assert_eq!(parse_sign_out_marker_time(line("1800000000").as_bytes()), Some(1_800_000_000));
        assert_eq!(parse_sign_out_marker_time(line("1800000000\r").as_bytes()), Some(1_800_000_000));
        let two = line("1800000001") + &line("1800000000") + &line("9999999999");
        assert_eq!(parse_sign_out_marker_time(two.as_bytes()), Some(1_800_000_001));
        assert_eq!(parse_sign_out_marker_time(&[&[0xff, b'\n'][..], line("1800000000").as_bytes()].concat()), Some(1_800_000_000));
    }

    #[test]
    fn a_folder_without_data_has_no_newest_change() {
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(read_newest_recent_commit(temp.path()).unwrap(), None);
    }

    /// An older version that was started there by mistake left its manifest.
    #[test]
    fn a_stopped_backup_needs_the_database_that_the_folder_had() {
        let (temp, data, uploads, recipient, _) = fixture();
        let folder = data.join("wabidb");
        let _ = fs::remove_dir_all(folder.join("streams"));
        let archive = temp.path().join("snapshot.age");
        fs::write(folder.join("projections"), "The data is in wabi.sqlite3").unwrap();
        let error = export(&data, &uploads, &recipient, &archive).unwrap_err().to_string();
        assert!(error.contains("not be a good backup") && error.contains("missing or empty"), "{error}");
        assert!(!archive.exists());
    }

    /// The server deletes these files some days after the move, and SQLite makes the
    /// others again. The log beside the database has to come along: a server
    /// that was killed has its last changes in it.
    #[test]
    fn a_stopped_backup_leaves_out_what_does_not_belong_to_the_data() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let folder = data.join("wabidb");
        fs::remove_file(folder.join("storage-manifest.json")).unwrap();
        let archive = temp.path().join("snapshot.age");
        let error = export(&data, &uploads, &recipient, &archive).unwrap_err().to_string();
        assert!(error.contains("wabi.sqlite3"), "{error}");
        for name in ["wabi.sqlite3", "wabi.sqlite3-wal", "wabi.sqlite3-shm", "wabi.sqlite3.new"] {
            fs::write(folder.join(name), name).unwrap();
        }
        for name in ["before-sqlite/projections", "copies"] {
            fs::create_dir_all(folder.join(name)).unwrap();
            fs::write(folder.join(name).join("file"), "text that somebody deleted since").unwrap();
        }
        let target = temp.path().join("restored");
        let error = export(&data, &uploads, &recipient, &archive).unwrap_err().to_string();
        assert!(error.contains("damaged") && error.contains("--even-if-damaged"), "{error}");
        assert!(!archive.exists());
        {
            let _fork_gate = crate::fork_gate::acquire();
            super::export(&data, &uploads, &recipient, &archive, true).unwrap();
        }
        restore(&archive, &identity, &target, false, true).unwrap();
        let mut names: Vec<_> = fs::read_dir(target.join("data/wabidb"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name != "streams")
            .collect();
        names.sort();
        assert_eq!(names, ["root_key", "wabi.sqlite3", "wabi.sqlite3-wal", WRITER_FENCE_MARKER]);
    }

    #[tokio::test]
    async fn a_stopped_backup_looks_at_the_database_first() {
        let (temp, data, uploads, recipient, _) = fixture();
        let folder = data.join("wabidb");
        let key = fs::read(folder.join("root_key")).unwrap();
        fs::remove_dir_all(&folder).unwrap();
        let mut config = wabidb::engine::WabiDbConfig::new(folder.clone(), [7; 32]);
        config.allow_init = true;
        {
            let _fork_gate = crate::fork_gate::acquire();
            drop(wabidb::engine::WabiDbEngine::open(config).await.unwrap());
        }
        fs::write(folder.join("root_key"), key).unwrap();
        export(&data, &uploads, &recipient, &temp.path().join("good.age")).unwrap();
        let database = folder.join("wabi.sqlite3");
        let mut bytes = fs::read(&database).unwrap();
        let last_page = bytes.len() - 4096;
        bytes[last_page..].fill(0xA5);
        fs::write(&database, bytes).unwrap();
        let archive = temp.path().join("damaged.age");
        let error = export(&data, &uploads, &recipient, &archive).unwrap_err().to_string();
        assert!(error.contains("damaged") && !archive.exists(), "{error}");
        // Somebody looked for it with `sqlite3`.
        fs::write(&database, "").unwrap();
        let error = export(&data, &uploads, &recipient, &archive).unwrap_err().to_string();
        assert!(error.contains("missing") && !archive.exists(), "{error}");
    }

    #[test]
    fn a_restore_replaces_a_folder_or_link_under_the_markers_name() {
        for kind in ["folder", "file"] {
            let (temp, data, uploads, recipient, identity) = fixture();
            let marker = data.join(RESTORE_SIGN_OUT_MARKER);
            if kind == "folder" {
                fs::create_dir(&marker).unwrap();
                fs::write(marker.join("x"), "x").unwrap();
            } else {
                fs::write(&marker, format!("{SIGN_OUT_MARKER_LINE}clock-behind-starts: 2\n")).unwrap();
            }
            let archive = temp.path().join("snapshot.age");
            let target = temp.path().join("restored");
            export(&data, &uploads, &recipient, &archive).unwrap();
            let before = unix_now();
            restore(&archive, &identity, &target, false, false).unwrap();
            assert_sign_out_marker(&target.join("data"));
            let time = read_sign_out_marker_time(&target.join("data").join(RESTORE_SIGN_OUT_MARKER)).unwrap().unwrap();
            assert!((before..=unix_now()).contains(&time), "{kind}");
        }
        #[cfg(unix)]
        {
            let stage = tempfile::tempdir().unwrap();
            let elsewhere = stage.path().join("elsewhere");
            fs::write(&elsewhere, "keep").unwrap();
            let data = stage.path().join("data");
            fs::create_dir(&data).unwrap();
            std::os::unix::fs::symlink(&elsewhere, data.join(RESTORE_SIGN_OUT_MARKER)).unwrap();
            write_sign_out_marker_in_stage(&data).unwrap();
            assert_sign_out_marker(&data);
            assert_eq!(fs::read_to_string(&elsewhere).unwrap(), "keep");
        }
    }

    #[test]
    fn a_marker_that_waits_keeps_the_later_time_and_loses_other_lines() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join(RESTORE_SIGN_OUT_MARKER);
        let time = |now| {
            write_sign_out_marker_at(temp.path(), now).unwrap();
            read_sign_out_marker_time(&marker).unwrap()
        };
        fs::write(&marker, format!("{SIGN_OUT_MARKER_LINE}{RESTORE_SIGN_OUT_TIME_PREFIX}1800000000\njunk\n")).unwrap();
        assert_eq!(time(1_700_000_000), Some(1_800_000_000));
        assert_sign_out_marker(temp.path());
        assert_eq!(time(1_800_000_500), Some(1_800_000_500));
        // A clock that is plainly wrong writes no time of its own.
        assert_eq!(time(5), Some(1_800_000_500));
        fs::remove_file(&marker).unwrap();
        assert_eq!(time(5), None);
        assert_eq!(fs::read_to_string(&marker).unwrap(), SIGN_OUT_MARKER_LINE);
    }

    #[test]
    fn rotation_says_what_still_happens_when_a_part_fails() {
        let (_temp, data, _uploads, _recipient, _) = fixture();
        let marker = data.join(RESTORE_SIGN_OUT_MARKER);
        let failed = {
            let _fork_gate = crate::fork_gate::acquire();
            rotate_signing_key_with(&data, |_| bail!("injected key failure")).unwrap_err()
        };
        let failed = format!("{failed:#}");
        assert!(failed.contains("still signs everyone out") && failed.contains("injected key failure"), "{failed}");
        assert_sign_out_marker(&data);
        assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"fixture-jwt-secret");
        // On a live folder nothing of the operator's is ever removed.
        fs::remove_file(&marker).unwrap();
        fs::create_dir(&marker).unwrap();
        fs::write(marker.join("x"), "x").unwrap();
        let refused = rotate_signing_key(&data).unwrap_err();
        assert!(refused.to_string().contains("move it aside"), "{refused:#}");
        assert_eq!(fs::read(marker.join("x")).unwrap(), b"x");
        assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"fixture-jwt-secret");
    }

    #[test]
    fn the_tool_warns_about_its_own_clock_and_names_the_key_to_change() {
        let warning = tool_clock_warning(1_800_000_000, Some(1_800_003_600)).unwrap();
        assert!(warning.contains("2027-01-15 08:00:00 UTC") && warning.contains("2027-01-15 09:00:00 UTC"), "{warning}");
        assert!(tool_clock_warning(1_800_000_000, Some(1_800_000_000)).is_none());
        assert!(tool_clock_warning(1_800_000_000, None).is_none());
        for words in ["WABI_JWT_KEY if it is set", "JWT_SECRET", "32", "before the first start"] {
            assert!(NEW_KEY_ADVICE.contains(words), "{words}");
        }
    }

    #[test]
    fn plain_restore_writes_a_new_signing_key() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("snapshot.age");
        let target = temp.path().join("restored");
        export(&data, &uploads, &recipient, &archive).unwrap();
        restore(&archive, &identity, &target, false, false).unwrap();
        assert_new_signing_key(&target);
        assert_eq!(
            fs::read(target.join("data/wabidb/root_key")).unwrap(),
            b"fixture-root-key"
        );
        assert_eq!(
            fs::read(target.join("data/conversation_notes.json")).unwrap(),
            b"fixture notes"
        );
        // The source tree and the archive keep the old key.
        assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"fixture-jwt-secret");
        let second = temp.path().join("restored-again");
        restore(&archive, &identity, &second, false, false).unwrap();
        assert_new_signing_key(&second);
        assert_ne!(
            fs::read(target.join("data/jwt_secret")).unwrap(),
            fs::read(second.join("data/jwt_secret")).unwrap()
        );
    }

    #[test]
    fn controlled_move_restore_keeps_the_archive_signing_key() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("move.age");
        let target = temp.path().join("moved");
        fence_stopped(&data).unwrap();
        export(&data, &uploads, &recipient, &archive).unwrap();
        restore(&archive, &identity, &target, true, false).unwrap();
        assert_eq!(
            fs::read(target.join("data/jwt_secret")).unwrap(),
            b"fixture-jwt-secret"
        );
        assert_no_sign_out_marker(&target.join("data"));
    }

    #[test]
    fn inactive_restore_holds_no_signing_key() {
        let (temp, data, uploads, recipient, identity) = fixture();
        let archive = temp.path().join("inactive.age");
        let target = temp.path().join("inactive-copy");
        export(&data, &uploads, &recipient, &archive).unwrap();
        restore(&archive, &identity, &target, false, true).unwrap();
        assert!(fs::symlink_metadata(target.join("data/jwt_secret")).is_err());
        assert_no_sign_out_marker(&target.join("data"));
        assert_eq!(
            fs::read(target.join("data/wabidb/writer-fenced-v1")).unwrap(),
            b"fenced\n"
        );
    }

    #[test]
    fn rotate_signing_key_replaces_only_the_key() {
        let (temp, data, _uploads, _recipient, _) = fixture();
        let written = rotate_signing_key(&data).unwrap();
        assert_eq!(written, fs::canonicalize(&data).unwrap().join("jwt_secret"));
        // The fixture's data dir is <temp>/source-data; assert_new_signing_key
        // reads <root>/data/jwt_secret, so give it a root whose data is ours.
        let root = temp.path().join("rotated-root");
        fs::create_dir(&root).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&data, root.join("data")).unwrap();
        #[cfg(not(unix))]
        {
            fs::create_dir(root.join("data")).unwrap();
            fs::copy(&written, root.join("data/jwt_secret")).unwrap();
        }
        assert_new_signing_key(&root);
        assert_eq!(
            fs::read(data.join("wabidb/root_key")).unwrap(),
            b"fixture-root-key"
        );
        assert_eq!(
            fs::read(data.join("conversation_notes.json")).unwrap(),
            b"fixture notes"
        );
        assert!(!data.join("wabidb/writer-fenced-v1").exists());
    }

    #[test]
    fn rotate_signing_key_refuses_a_live_writer() {
        use fs4::fs_std::FileExt;

        let (_temp, data, _uploads, _recipient, _) = fixture();
        let path = data.join("wabidb/.lock");
        let held = {
            let _fork_gate = crate::fork_gate::acquire();
            let held = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&path)
                .unwrap();
            assert!(FileExt::try_lock_exclusive(&held).unwrap());
            held
        };
        let refused = rotate_signing_key(&data).unwrap_err();
        assert!(refused.to_string().contains("Authority is running"), "{refused:#}");
        assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"fixture-jwt-secret");
        drop(held);
    }

    #[test]
    fn rotate_signing_key_refuses_a_fenced_tree() {
        let (_temp, data, _uploads, _recipient, _) = fixture();
        fence_stopped(&data).unwrap();
        let refused = rotate_signing_key(&data).unwrap_err();
        assert!(refused.to_string().contains("writer-fenced"), "{refused:#}");
        assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"fixture-jwt-secret");
    }

    #[test]
    fn a_failed_key_write_leaves_the_old_key_in_place() {
        let (_temp, data, _uploads, _recipient, _) = fixture();
        let failed = replace_signing_key_with(&data, |file, bytes| {
            file.write_all(&bytes[..3])?;
            Err(std::io::Error::other("injected write failure"))
        })
        .unwrap_err();
        assert!(failed.to_string().contains("injected write failure"), "{failed:#}");
        assert_eq!(fs::read(data.join("jwt_secret")).unwrap(), b"fixture-jwt-secret");
        let leftovers: Vec<_> = fs::read_dir(&data)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains("jwt_secret") && name != "jwt_secret")
            .collect();
        assert!(leftovers.is_empty(), "temporary key files left: {leftovers:?}");
    }

    #[test]
    fn rotate_signing_key_refuses_a_tree_without_its_keys() {
        let (_temp, data, _uploads, _recipient, _) = fixture();
        fs::remove_file(data.join("jwt_secret")).unwrap();
        assert!(rotate_signing_key(&data).is_err());
        assert!(!data.join("jwt_secret").exists());
    }

    #[test]
    fn env_key_warning_names_the_variable_that_is_set() {
        use std::ffi::OsStr;
        let wabi = env_key_warning(Some(OsStr::new("x")), None).unwrap();
        assert!(wabi.starts_with("WARNING: WABI_JWT_KEY is set"), "{wabi}");
        let legacy = env_key_warning(None, Some(OsStr::new("y"))).unwrap();
        assert!(legacy.starts_with("WARNING: JWT_SECRET is set"), "{legacy}");
        assert!(env_key_warning(None, None).is_none());
        assert!(env_key_warning(Some(OsStr::new("")), None).is_none());
        assert!(env_key_warning(Some(OsStr::new("")), Some(OsStr::new(""))).is_none());
    }
}
