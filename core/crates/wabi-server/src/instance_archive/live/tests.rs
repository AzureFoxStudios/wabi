use super::*;
// Gated wrappers: these take the engine lock's flock (see fork_gate).
use super::super::tests::activate_restored;

struct Fixture {
    temp: tempfile::TempDir,
    data: PathBuf,
    uploads: PathBuf,
    recipient: age::x25519::Recipient,
    identity: age::x25519::Identity,
    identity_path: PathBuf,
    root: [u8; 32],
    database: PathBuf,
    content: wabidb::store::ProjectionContentFingerprint,
}

/// A database with two emotes in a file of its own.
fn make_database(folder: &Path, root_key: [u8; 32], target: &Path) {
    use wabidb::command::{CommandCommit, EventToWrite};
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    runtime.block_on(async {
        let mut config = wabidb::engine::WabiDbConfig::new(folder.to_owned(), root_key);
        config.allow_init = true;
        let engine = std::sync::Arc::new(wabidb::engine::WabiDbEngine::open(config).await.unwrap());
        for name in ["one", "two"] {
            let emote = wabidb::domain::Emote {
                emote_id: name.into(),
                name: name.into(),
                image_url: format!("/uploads/{name}.png"),
                created_at_micros: 1_730_000_000_000_000,
                created_by_user_id: 1,
                display_name: String::new(),
                artist: String::new(),
                category: "custom".into(),
                kind: "emoji".into(),
            };
            engine
                .run_command(CommandCommit {
                    caller_user_id: 1,
                    command_name: "test".into(),
                    idempotency_key: None,
                    room_owner_precondition: None,
                    events: vec![EventToWrite {
                        stream_id: "emotes".into(),
                        event_type: "emote_upserted".into(),
                        payload: wabidb::projections::emotes::encode_record(&emote),
                    }],
                    essential: true,
                })
                .await
                .unwrap();
        }
        engine.copy_to(target.to_owned()).await.unwrap();
    });
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().join("source/data");
        let uploads = temp.path().join("source/uploads");
        fs::create_dir_all(data.join("wabidb")).unwrap();
        fs::create_dir_all(&uploads).unwrap();
        // The database of a running server; the archive takes a copy of it.
        fs::write(data.join("wabidb/wabi.sqlite3"), b"in use").unwrap();
        let root = [0x27; 32];
        let database = temp.path().join("copy.sqlite3");
        make_database(&temp.path().join("engine"), root, &database);
        let content = wabidb::inspect::fingerprint(&database).unwrap();
        fs::write(uploads.join("test.bin"), b"test-payload-archiveonly").unwrap();
        let identity = age::x25519::Identity::generate();
        let identity_path = temp.path().join("identity.txt");
        fs::write(&identity_path, identity.to_string().expose_secret()).unwrap();
        let recipient = identity.to_public();
        Self {
            temp,
            data,
            uploads,
            recipient,
            identity,
            identity_path,
            root,
            database,
            content,
        }
    }

    fn metadata(&self) -> LiveCheckpointMetadata {
        LiveCheckpointMetadata::of_a_new_backup(
            1,
            self.content.watermark,
            &self.content.blake3,
            wabidb::fingerprint::root_key_name(&self.root),
            "archive-unit-fixture".into(),
            serde_json::json!({
                "node_id": "archive-unit-fixture",
                "server_role": "authority",
                "jwt_secret": "fixture-active-key"
            }),
        )
    }

    fn export(&self, name: &str, metadata: LiveCheckpointMetadata) -> Result<LiveArchiveReceipt> {
        self.export_while(name, metadata, false, &|| Ok(Vec::new()))
    }

    fn export_while(
        &self,
        name: &str,
        metadata: LiveCheckpointMetadata,
        went_on: bool,
        gone: &dyn Fn() -> Result<Vec<(String, Lost)>>,
    ) -> Result<LiveArchiveReceipt> {
        export_frozen(
            FrozenExport {
                data: &self.data,
                uploads: &self.uploads,
                database: &self.database,
                jwt_secret: "fixture-active-key",
                root_key: &self.root,
                metadata,
                went_on: &Arc::new(AtomicBool::new(went_on)),
                gone,
            },
            &self.recipient.to_string(),
            &self.temp.path().join(name),
            limits(),
        )
    }

    fn decrypt(&self, path: &Path) -> Vec<u8> {
        let decryptor = Decryptor::new(File::open(path).unwrap()).unwrap();
        let mut reader = decryptor
            .decrypt(std::iter::once(&self.identity as &dyn age::Identity))
            .unwrap();
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).unwrap();
        bytes
    }

    fn encrypt(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let output = self.temp.path().join(name);
        let encryptor =
            Encryptor::with_recipients(std::iter::once(&self.recipient as &dyn age::Recipient))
                .unwrap();
        let mut writer = encryptor
            .wrap_output(File::create(&output).unwrap())
            .unwrap();
        writer.write_all(bytes).unwrap();
        writer.finish().unwrap();
        output
    }

    fn no_restore_temps(&self) {
        assert!(!fs::read_dir(self.temp.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".wabi-restore-")));
    }

    fn refuse_restore(&self, archive: &Path) -> String {
        let target = self.temp.path().join("refused-restore");
        let error = restore(archive, &self.identity_path, &target, false, false).unwrap_err();
        assert!(!target.exists());
        self.no_restore_temps();
        error.to_string()
    }
}

fn limits() -> LiveExportLimits {
    LiveExportLimits {
        max_entries: 1_000,
        max_plaintext_bytes: 1024 * 1024,
        max_inventory_path_bytes: 64 * 1024,
        copy_timeout: Duration::from_secs(10),
    }
}

fn rewrite_header(bytes: &[u8], change: impl FnOnce(&mut LiveCheckpointMetadata)) -> Vec<u8> {
    let mut remaining = &bytes[LIVE_MAGIC.len()..];
    let mut header = read_metadata(&mut remaining).unwrap();
    change(&mut header);
    let header = serde_json::to_vec(&header).unwrap();
    let mut rewritten = LIVE_MAGIC.to_vec();
    rewritten.extend_from_slice(&(header.len() as u32).to_le_bytes());
    rewritten.extend_from_slice(&header);
    rewritten.extend_from_slice(remaining);
    rewritten
}

#[test]
fn live_restore_is_always_fenced_and_cannot_use_stopped_activation() {
    let fixture = Fixture::new();
    let receipt = fixture.export("archive.age", fixture.metadata()).unwrap();
    let archive = fixture.temp.path().join("archive.age");
    let target = fixture.temp.path().join("inactive");
    restore(&archive, &fixture.identity_path, &target, false, false).unwrap();
    assert!(target.join("data/wabidb").join(LIVE_MARKER).is_file());
    assert_eq!(
        fs::read(target.join("data/wabidb").join(WRITER_FENCE_MARKER)).unwrap(),
        b"fenced\n"
    );
    assert!(!receipt.full_instance_ready);
    assert_eq!(
        receipt.encrypted_archive_sha256,
        hex::encode(Sha256::digest(fs::read(&archive).unwrap()))
    );
    let unused_receipt = fixture.temp.path().join("missing-receipt");
    let refused = activate_restored(&target, &unused_receipt).unwrap_err();
    assert!(refused.to_string().contains("live checkpoint"));
    fs::remove_file(target.join("data/wabidb").join(WRITER_FENCE_MARKER)).unwrap();
    assert!(refuse_live_activation(&target.join("data")).is_err());
    let blocked = fixture.temp.path().join("controlled");
    assert!(
        restore(&archive, &fixture.identity_path, &blocked, true, false)
            .unwrap_err()
            .to_string()
            .contains("stopped controlled-move")
    );
    assert!(!blocked.exists());
    fixture.no_restore_temps();
}

/// Question 42 (adjudication record, choices subsection): a live restore
/// stays inactive and fenced, so it keeps the checkpoint's sign-in key, which
/// `seal_inactive_restore` and `verify_inactive_live` check against the
/// metadata. The sign-out belongs to a future activation or promotion, which
/// must call `replace_signing_key` before the server starts; none exists yet.
#[test]
fn live_restore_keeps_the_checkpoint_signing_key_and_stays_fenced() {
    let fixture = Fixture::new();
    fixture.export("archive.age", fixture.metadata()).unwrap();
    let archive = fixture.temp.path().join("archive.age");
    let target = fixture.temp.path().join("inactive");
    restore(&archive, &fixture.identity_path, &target, false, false).unwrap();
    let data = target.join("data");
    assert_eq!(
        fs::read_to_string(data.join("jwt_secret")).unwrap(),
        "fixture-active-key"
    );
    assert!(data.join("wabidb").join(LIVE_MARKER).is_file());
    assert!(data.join("wabidb").join(WRITER_FENCE_MARKER).is_file());
    assert!(fs::symlink_metadata(data.join(super::super::RESTORE_SIGN_OUT_MARKER)).is_err());
    assert!(super::super::rotate_signing_key(&data).is_err());
    assert!(fs::symlink_metadata(data.join(super::super::RESTORE_SIGN_OUT_MARKER)).is_err());
    assert_eq!(
        fs::read_to_string(data.join("jwt_secret")).unwrap(),
        "fixture-active-key"
    );
    fixture.no_restore_temps();
}

#[test]
fn export_refuses_metadata_for_different_active_keys_before_creating_output() {
    let fixture = Fixture::new();
    let mut metadata = fixture.metadata();
    metadata.server_config["jwt_secret"] = "different-key".into();
    assert!(fixture
        .export("wrong-jwt.age", metadata)
        .unwrap_err()
        .to_string()
        .contains("active keys"));
    let mut metadata = fixture.metadata();
    metadata.bootstrap_fingerprint = "11".repeat(32);
    assert!(fixture
        .export("wrong-root.age", metadata)
        .unwrap_err()
        .to_string()
        .contains("active keys"));
    assert!(!fixture.temp.path().join("wrong-jwt.age").exists());
    assert!(!fixture.temp.path().join("wrong-root.age").exists());
}

#[test]
fn restore_refuses_authenticated_position_content_and_key_header_mismatches() {
    let fixture = Fixture::new();
    fixture.export("original.age", fixture.metadata()).unwrap();
    let original = fixture.decrypt(&fixture.temp.path().join("original.age"));
    for mismatch in ["position", "content", "root", "jwt"] {
        let rewritten = rewrite_header(&original, |metadata| match mismatch {
            "position" => metadata.applied_commit_seq = 1,
            "content" => metadata.content_fingerprint = "22".repeat(32),
            "root" => metadata.bootstrap_fingerprint = "22".repeat(32),
            "jwt" => metadata.server_config["jwt_secret"] = "different".into(),
            _ => unreachable!(),
        });
        let archive = fixture.encrypt(&format!("{mismatch}.age"), &rewritten);
        let error = fixture.refuse_restore(&archive);
        assert!(
            error.contains("disagrees") || error.contains("disagree"),
            "{error}"
        );
    }
}

#[test]
fn restore_refuses_authenticated_readiness_claims_and_oversized_header() {
    let fixture = Fixture::new();
    fixture.export("original.age", fixture.metadata()).unwrap();
    let original = fixture.decrypt(&fixture.temp.path().join("original.age"));
    for external in [false, true] {
        let bytes = rewrite_header(&original, |metadata| {
            if external {
                metadata.external_state_verified = true;
            } else {
                metadata.full_instance_ready = true;
            }
        });
        let archive = fixture.encrypt(&format!("readiness-{external}.age"), &bytes);
        assert!(fixture
            .refuse_restore(&archive)
            .contains("unsupported readiness"));
    }
    let mut bytes = LIVE_MAGIC.to_vec();
    bytes.extend_from_slice(&((MAX_HEADER_BYTES + 1) as u32).to_le_bytes());
    let archive = fixture.encrypt("large-header.age", &bytes);
    assert!(fixture
        .refuse_restore(&archive)
        .contains("header exceeds limit"));
}

#[test]
fn restore_refuses_authenticated_bad_file_digest_footer_and_trailing_bytes() {
    let fixture = Fixture::new();
    fixture.export("original.age", fixture.metadata()).unwrap();
    let original = fixture.decrypt(&fixture.temp.path().join("original.age"));
    let mut bytes = original.clone();
    let payload = b"test-payload-archiveonly";
    let position = bytes
        .windows(payload.len())
        .position(|w| w == payload)
        .unwrap();
    bytes[position] ^= 1;
    let archive = fixture.encrypt("bad-file.age", &bytes);
    assert!(fixture
        .refuse_restore(&archive)
        .contains("file hash mismatch"));
    let mut bytes = original.clone();
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    let archive = fixture.encrypt("bad-footer.age", &bytes);
    assert!(fixture
        .refuse_restore(&archive)
        .contains("inventory footer mismatch"));
    let mut bytes = original;
    bytes.push(0);
    let archive = fixture.encrypt("trailing.age", &bytes);
    assert!(fixture.refuse_restore(&archive).contains("trailing data"));
}

#[test]
fn ciphertext_corruption_truncation_and_wrong_identity_leave_no_restore() {
    let fixture = Fixture::new();
    fixture.export("original.age", fixture.metadata()).unwrap();
    let original_path = fixture.temp.path().join("original.age");
    let original = fs::read(&original_path).unwrap();
    let mut bytes = original.clone();
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    let corrupt = fixture.temp.path().join("corrupt.age");
    fs::write(&corrupt, bytes).unwrap();
    fixture.refuse_restore(&corrupt);
    let truncated = fixture.temp.path().join("truncated.age");
    fs::write(&truncated, &original[..original.len() - 8]).unwrap();
    fixture.refuse_restore(&truncated);
    let other = age::x25519::Identity::generate();
    let wrong_key = fixture.temp.path().join("wrong-identity");
    fs::write(&wrong_key, other.to_string().expose_secret()).unwrap();
    let target = fixture.temp.path().join("wrong-key-restore");
    assert!(restore(&original_path, &wrong_key, &target, false, false).is_err());
    assert!(!target.exists());
    fixture.no_restore_temps();
}

#[test]
fn authenticated_unsafe_duplicate_and_invalid_kind_entries_are_refused() {
    let fixture = Fixture::new();
    for case in ["unsafe", "duplicate", "kind"] {
        let header = serde_json::to_vec(&fixture.metadata()).unwrap();
        let mut bytes = LIVE_MAGIC.to_vec();
        bytes.extend_from_slice(&(header.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&header);
        write_string(&mut bytes, "").unwrap();
        bytes.extend_from_slice(&(if case == "duplicate" { 2u64 } else { 1u64 }).to_le_bytes());
        bytes.push(if case == "kind" { 2 } else { 0 });
        write_string(
            &mut bytes,
            if case == "unsafe" {
                "data/../escape"
            } else {
                "data"
            },
        )
        .unwrap();
        if case == "duplicate" {
            bytes.push(0);
            write_string(&mut bytes, "data").unwrap();
        }
        let archive = fixture.encrypt(&format!("{case}.age"), &bytes);
        let error = fixture.refuse_restore(&archive);
        assert!(
            error.contains("path") || error.contains("entry type"),
            "{error}"
        );
    }
}

#[test]
fn inventory_footer_binds_path_type_content_size_and_totals() {
    let mut inventory = Inventory::default();
    inventory.entry("data", true, 0, &[0; 32]);
    inventory.entry("data/file", false, 7, &[3; 32]);
    let footer = inventory.footer();
    inventory.verify_footer(&mut &footer[..]).unwrap();
    for offset in [
        0,
        FOOTER_MAGIC.len(),
        FOOTER_MAGIC.len() + 8,
        FOOTER_MAGIC.len() + 16,
        footer.len() - 1,
    ] {
        let mut changed = footer.clone();
        changed[offset] ^= 1;
        assert!(inventory.verify_footer(&mut &changed[..]).is_err());
    }
    for (name, directory, size, digest) in [
        ("data/other", false, 7, [3; 32]),
        ("data/file", true, 7, [3; 32]),
        ("data/file", false, 8, [3; 32]),
        ("data/file", false, 7, [4; 32]),
    ] {
        let mut changed = Inventory::default();
        changed.entry("data", true, 0, &[0; 32]);
        changed.entry(name, directory, size, &digest);
        assert!(changed.verify_footer(&mut &footer[..]).is_err());
    }
    assert!(inventory
        .verify_footer(&mut &footer[..footer.len() - 1])
        .is_err());
}

#[test]
fn file_revalidation_detects_changed_bytes_even_with_original_size_and_mtime() {
    let fixture = Fixture::new();
    let budget = Budget::new(limits()).unwrap();
    let entries = collect(&fixture.data, &fixture.uploads, None, false, &budget).unwrap();
    let entry = entries
        .iter()
        .find(|entry| entry.archive_path == "uploads/test.bin")
        .unwrap();
    let original = file_digest(entry, None, &budget).unwrap();
    fs::write(&entry.source_path, vec![b'X'; entry.size as usize]).unwrap();
    File::options()
        .write(true)
        .open(&entry.source_path)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(entry.modified.unwrap()))
        .unwrap();
    assert_ne!(file_digest(entry, None, &budget).unwrap(), original);
}

/// An uploaded file that cannot be read does not keep the rest from being saved. In its place
/// there are as many zeros, which the fingerprint gives away. Anything else has to be read.
#[cfg(unix)]
#[test]
fn an_upload_that_cannot_be_read_is_named_and_everything_else_is_saved() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let (file, settings) = (fixture.uploads.join("test.bin"), fixture.data.join("settings.json"));
    fs::write(fixture.uploads.join("other.bin"), b"fine").unwrap();
    fs::write(&settings, b"{}").unwrap();
    let close = |path: &Path| fs::set_permissions(path, fs::Permissions::from_mode(0o000)).unwrap();
    close(&file);
    if File::open(&file).is_ok() {
        return; // root may read everything
    }
    let receipt = fixture.export("with-zeros.age", fixture.metadata()).unwrap();
    assert_eq!(receipt.without, [("test.bin".to_owned(), Lost::Unreadable)]);
    assert!(!serde_json::to_string(&receipt).unwrap().contains("without"), "older versions read receipts strictly");
    let target = fixture.temp.path().join("back");
    restore_inactive(&fixture.temp.path().join("with-zeros.age"), &fixture.identity_path, &target).unwrap();
    assert_eq!(fs::read(target.join("uploads/test.bin")).unwrap(), vec![0; b"test-payload-archiveonly".len()]);
    assert_eq!(fs::read(target.join("uploads/other.bin")).unwrap(), b"fine");

    close(&settings);
    let refused = format!("{:#}", fixture.export("without-settings.age", fixture.metadata()).unwrap_err());
    assert!(refused.contains("data/settings.json cannot be read"), "{refused}");
}

#[test]
fn inventory_limits_refuse_before_unbounded_queue_growth() {
    let fixture = Fixture::new();
    for name in 0..100 {
        fs::write(fixture.uploads.join(format!("item-{name}")), b"x").unwrap();
    }
    for constraint in ["entries", "paths", "bytes"] {
        let mut bounded = limits();
        match constraint {
            "entries" => bounded.max_entries = 10,
            "paths" => bounded.max_inventory_path_bytes = 80,
            "bytes" => bounded.max_plaintext_bytes = 1,
            _ => unreachable!(),
        }
        let budget = Budget::new(bounded).unwrap();
        assert!(collect(&fixture.data, &fixture.uploads, None, false, &budget)
            .unwrap_err()
            .to_string()
            .contains("budget exceeded"));
    }
}

#[test]
fn invalid_and_elapsed_limits_refuse() {
    for constraint in [
        "zero-time",
        "overflow-time",
        "entries-small",
        "entries-large",
        "zero-bytes",
        "zero-paths",
    ] {
        let mut value = limits();
        match constraint {
            "zero-time" => value.copy_timeout = Duration::ZERO,
            "overflow-time" => value.copy_timeout = Duration::MAX,
            "entries-small" => value.max_entries = 3,
            "entries-large" => value.max_entries = MAX_ENTRIES + 1,
            "zero-bytes" => value.max_plaintext_bytes = 0,
            "zero-paths" => value.max_inventory_path_bytes = 0,
            _ => unreachable!(),
        }
        assert!(Budget::new(value).is_err());
    }
    let mut budget = Budget::new(limits()).unwrap();
    budget.deadline = Instant::now();
    assert!(budget.check().is_err());
}

/// The server went on before everything was copied, so the files and the database
/// need not belong together. Or most of the uploads went away meanwhile. Or one was
/// put back at the very end, and is neither in the archive nor gone.
#[test]
fn a_backup_that_would_not_be_whole_is_not_made() {
    let fixture = Fixture::new();
    let too_late = fixture.export_while("too-late.age", fixture.metadata(), true, &|| Ok(Vec::new())).unwrap_err();
    assert!(too_late.to_string().contains("deadline elapsed"), "{too_late}");
    let without_uploads = fixture.export_while("without.age", fixture.metadata(), false, &|| bail!("most are gone")).unwrap_err();
    assert_eq!(without_uploads.to_string(), "most are gone");
    let put_back = || Ok(fs::write(fixture.uploads.join("late.bin"), b"back").map(|()| Vec::new())?);
    let without_it = fixture.export_while("without-it.age", fixture.metadata(), false, &put_back).unwrap_err();
    assert!(without_it.to_string().contains("inventory changed"), "{without_it}");
    let left = fs::read_dir(fixture.temp.path()).unwrap().map(|entry| entry.unwrap().file_name());
    assert!(left.into_iter().all(|name| !name.to_string_lossy().contains(".age") && !name.to_string_lossy().contains(".tmp")));
}

#[test]
fn output_guard_discards_owned_partial_and_unaccepted_published_ciphertext_on_panic() {
    let temp = tempfile::tempdir().unwrap();
    for published in [false, true] {
        let temporary = temp.path().join("partial.tmp");
        let output = temp.path().join("unaccepted.age");
        fs::write(&temporary, b"ciphertext").unwrap();
        if published {
            fs::hard_link(&temporary, &output).unwrap();
        }
        let guard = PrivateOutput {
            temporary: temporary.clone(),
            output: output.clone(),
            created: true,
            published,
            complete: false,
        };
        let result = std::panic::catch_unwind(move || {
            let _owned = guard;
            panic!("fixture injected failure");
        });
        assert!(result.is_err());
        assert!(!temporary.exists());
        assert!(!output.exists());
    }
}

#[test]
fn output_guard_keeps_accepted_output_and_does_not_remove_unowned_existing_files() {
    let temp = tempfile::tempdir().unwrap();
    let temporary = temp.path().join("temporary");
    let output = temp.path().join("archive");
    fs::write(&temporary, b"ciphertext").unwrap();
    fs::hard_link(&temporary, &output).unwrap();
    drop(PrivateOutput {
        temporary: temporary.clone(),
        output: output.clone(),
        created: true,
        published: true,
        complete: true,
    });
    assert!(!temporary.exists());
    assert_eq!(fs::read(&output).unwrap(), b"ciphertext");
    fs::write(&temporary, b"another-attempt").unwrap();
    drop(PrivateOutput {
        temporary: temporary.clone(),
        output: output.clone(),
        created: false,
        published: false,
        complete: false,
    });
    assert_eq!(fs::read(temporary).unwrap(), b"another-attempt");
    assert_eq!(fs::read(output).unwrap(), b"ciphertext");
}

#[cfg(unix)]
#[test]
fn unknown_symlinks_and_non_utf8_names_refuse_without_output() {
    use std::{
        ffi::OsString,
        os::unix::{ffi::OsStringExt, fs::symlink},
    };
    let fixture = Fixture::new();
    let link = fixture.data.join("unknown-link");
    symlink(fixture.uploads.join("test.bin"), &link).unwrap();
    assert!(fixture.export("symlink.age", fixture.metadata()).is_err());
    assert!(!fixture.temp.path().join("symlink.age").exists());
    fs::remove_file(link).unwrap();
    fs::write(
        fixture.data.join(OsString::from_vec(vec![0xFF])),
        b"unsupported",
    )
    .unwrap();
    assert!(fixture.export("name.age", fixture.metadata()).is_err());
    assert!(!fixture.temp.path().join("name.age").exists());
}

#[test]
fn exporter_refuses_existing_output_without_replacing_it() {
    let fixture = Fixture::new();
    let output = fixture.temp.path().join("existing.age");
    fs::write(&output, b"keep existing").unwrap();
    assert!(fixture.export("existing.age", fixture.metadata()).is_err());
    assert_eq!(fs::read(output).unwrap(), b"keep existing");
}

/// The running server has its database open, with SQLite's files beside it. The
/// archive has the copy under the name of the database, and none of the rest.
#[test]
fn the_copy_goes_into_the_archive_as_the_database() {
    let fixture = Fixture::new();
    let folder = fixture.data.join("wabidb");
    for name in ["wabi.sqlite3-wal", "wabi.sqlite3-shm", "wabi.sqlite3.new"] {
        fs::write(folder.join(name), b"working-file").unwrap();
    }
    for name in ["copies", "before-sqlite/streams"] {
        fs::create_dir_all(folder.join(name)).unwrap();
        fs::write(folder.join(name).join("file"), b"working-file").unwrap();
    }
    fixture.export("archive.age", fixture.metadata()).unwrap();
    let archive = fixture.temp.path().join("archive.age");
    let plaintext = fixture.decrypt(&archive);
    for text in ["working-file", "in use"] {
        assert!(!plaintext.windows(text.len()).any(|window| window == text.as_bytes()), "{text}");
    }
    let target = fixture.temp.path().join("restored");
    restore(&archive, &fixture.identity_path, &target, false, false).unwrap();
    let mut names: Vec<_> = fs::read_dir(target.join("data/wabidb"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, [LIVE_MARKER, "root_key", "wabi.sqlite3", WRITER_FENCE_MARKER]);
    let restored = target.join("data/wabidb/wabi.sqlite3");
    assert_eq!(fs::read(&restored).unwrap(), fs::read(&fixture.database).unwrap());
    assert_eq!(wabidb::inspect::fingerprint(&restored).unwrap(), fixture.content);
}

#[test]
fn a_folder_without_a_database_is_not_backed_up() {
    let fixture = Fixture::new();
    fs::remove_file(fixture.data.join("wabidb/wabi.sqlite3")).unwrap();
    let error = fixture.export("nothing.age", fixture.metadata()).unwrap_err().to_string();
    assert!(error.contains("there is no database"), "{error}");
    assert!(!fixture.temp.path().join("nothing.age").exists());
}

#[test]
fn a_damaged_database_is_not_restored() {
    let fixture = Fixture::new();
    let mut bytes = fs::read(&fixture.database).unwrap();
    let last = bytes.len() - 4096;
    bytes[last..].fill(0xa5);
    fs::write(&fixture.database, bytes).unwrap();
    fixture.export("damaged.age", fixture.metadata()).unwrap();
    fixture.refuse_restore(&fixture.temp.path().join("damaged.age"));
}

/// A live backup from before the database, with the files of a real older
/// server: `stopped` and `cut_off` in the engine's test folders.
struct Older {
    fixture: Fixture,
    metadata: LiveCheckpointMetadata,
    source: PathBuf,
}

impl Older {
    fn new(kind: &str) -> Self {
        let mut fixture = Fixture::new();
        fixture.root = [0x42; 32];
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../wabidb/tests/fixtures/before_sqlite")
            .join(kind);
        let mut metadata = fixture.metadata();
        metadata.schema_version = WITH_A_LOG;
        metadata.applied_commit_seq = wabidb::inspect::newest_change(&source).unwrap();
        // Those versions had a number for their log here.
        metadata.content_fingerprint = "77".repeat(32);
        metadata.excluded_runtime_paths =
            OLDER_RUNTIME_PATHS[1].iter().map(|path| (*path).to_owned()).collect();
        Self { fixture, metadata, source }
    }

    /// As those versions wrote it: they left out the older SQLite file.
    fn archive(&self, name: &str, metadata: &LiveCheckpointMetadata) -> (PathBuf, LiveArchiveReceipt) {
        let data = self.fixture.temp.path().join(format!("{name}-data"));
        fs::create_dir_all(&data).unwrap();
        copy_folder(&self.source, &data.join("wabidb"));
        for name in ["read-model.sqlite3", "read-model.sqlite3-wal", "read-model.sqlite3-shm"] {
            let _ = fs::remove_file(data.join("wabidb/projections").join(name));
        }
        let budget = Budget::new(limits()).unwrap();
        let entries = collect(&data, &self.fixture.uploads, None, false, &budget).unwrap();
        let header = serde_json::to_vec(metadata).unwrap();
        let mut bytes = LIVE_MAGIC.to_vec();
        bytes.extend_from_slice(&(header.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&header);
        write_string(&mut bytes, "").unwrap();
        bytes.extend_from_slice(&(entries.len() as u64 + 2).to_le_bytes());
        let mut inventory = Inventory::default();
        let keys = [
            ("data/jwt_secret", b"fixture-active-key".to_vec()),
            ("data/wabidb/root_key", format!("{}\n", hex::encode(self.fixture.root)).into_bytes()),
        ];
        let files = entries.iter().map(|entry| {
            let content = (!entry.is_dir).then(|| fs::read(&entry.source_path).unwrap());
            (entry.archive_path.as_str(), content)
        });
        for (path, content) in files.chain(keys.into_iter().map(|(path, content)| (path, Some(content)))) {
            bytes.push(u8::from(content.is_some()));
            write_string(&mut bytes, path).unwrap();
            let Some(content) = content else {
                inventory.entry(path, true, 0, &[0; 32]);
                continue;
            };
            let digest: [u8; 32] = Sha256::digest(&content).into();
            bytes.extend_from_slice(&(content.len() as u64).to_le_bytes());
            bytes.extend_from_slice(&content);
            bytes.extend_from_slice(&digest);
            inventory.entry(path, false, content.len() as u64, &digest);
        }
        bytes.extend_from_slice(&inventory.footer());
        let archive = self.fixture.encrypt(name, &bytes);
        let encrypted = fs::read(&archive).unwrap();
        let receipt = LiveArchiveReceipt {
            schema_version: 1,
            applied_commit_seq: metadata.applied_commit_seq,
            content_fingerprint: metadata.content_fingerprint.clone(),
            file_count: inventory.files,
            directory_count: inventory.directories,
            plaintext_file_bytes: inventory.bytes,
            ciphertext_bytes: encrypted.len() as u64,
            inventory_sha256: hex::encode(inventory.hash.finalize()),
            encrypted_archive_sha256: hex::encode(Sha256::digest(encrypted)),
            full_instance_ready: false,
            without: Vec::new(),
        };
        (archive, receipt)
    }
}

fn copy_folder(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_folder(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), &target).unwrap();
        }
    }
}

/// The restored copy holds what the older version wrote, and the first start on
/// it (which an operator has to allow by hand) moves it into a database.
#[test]
fn a_live_backup_of_an_older_version_is_restored_and_moves() {
    for kind in ["stopped", "cut_off"] {
        let older = Older::new(kind);
        let (archive, _) = older.archive("older.age", &older.metadata);
        let target = older.fixture.temp.path().join("restored");
        restore(&archive, &older.fixture.identity_path, &target, false, false).unwrap();
        let folder = target.join("data/wabidb");
        assert!(folder.join(LIVE_MARKER).is_file() && folder.join(WRITER_FENCE_MARKER).is_file());
        assert!(folder.join("global/commit-index/00000000.widx").is_file());

        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let config = wabidb::engine::WabiDbConfig::new(folder.clone(), older.fixture.root);
            let engine = wabidb::engine::WabiDbEngine::open(config).await.unwrap();
            assert_eq!(engine.applied_commit_seq(), older.metadata.applied_commit_seq, "{kind}");
            assert!(engine.local_writer_fenced().await, "the move takes no marker away");
        });
        assert!(folder.join("wabi.sqlite3").is_file(), "{kind}");
    }
}

#[test]
fn a_live_backup_of_an_older_version_with_another_position_is_refused() {
    let older = Older::new("stopped");
    let mut metadata = older.metadata.clone();
    metadata.applied_commit_seq += 1;
    let (archive, _) = older.archive("position.age", &metadata);
    assert!(older.fixture.refuse_restore(&archive).contains("position disagrees"));
}

/// A power cut can leave changes that the index of the log does not name. Those versions
/// counted the last one it names, and the database goes on after all of them.
#[test]
fn a_restored_backup_of_an_older_version_is_checked_with_the_number_it_was_made_with() {
    for after_a_power_cut in [false, true] {
        let mut older = Older::new("cut_off");
        if after_a_power_cut {
            let source = older.fixture.temp.path().join("after-a-power-cut");
            copy_folder(&older.source, &source);
            fs::remove_file(source.join("global/commit-index/00000003.widx")).unwrap();
            let named = wabidb::inspect::newest_change(&source).unwrap();
            assert!(named < older.metadata.applied_commit_seq);
            older.metadata.applied_commit_seq = named;
            older.source = source;
        }
        older.metadata.server_config = serde_json::json!({
            "host": "127.0.0.1",
            "port": 3001,
            "data_dir": "/srv/wabi/data",
            "uploads_dir": "/srv/wabi/uploads",
            "blacklist_file": "/srv/wabi/data/blacklist.txt",
            "jwt_secret": "fixture-active-key",
            "turn_enabled": false,
            "node_id": "archive-unit-fixture",
            "is_primary": true,
            "server_role": "authority",
            "admin_user_ids": [],
            "mesh_peers": []
        });
        let (archive, receipt) = older.archive("older.age", &older.metadata);
        let identity = &older.fixture.identity_path;
        let target = older.fixture.temp.path().join("restored");
        restore(&archive, identity, &target, false, false).unwrap();
        let check = || {
            let _fork_gate = crate::fork_gate::acquire();
            verify_inactive_live(&target, &receipt, &archive, identity, VerifyLimits::default())
        };
        let checked = check().unwrap();
        assert!(checked.made_from_a_log && checked.source_receipt_matched);
        assert_eq!(checked.database.watermark > receipt.applied_commit_seq, after_a_power_cut);
        // It makes the database somewhere else, and leaves nothing behind.
        assert!(!target.join("data/wabidb/wabi.sqlite3").exists());
        let beside = fs::read_dir(older.fixture.temp.path()).unwrap();
        assert!(!beside.flatten().any(|entry| entry.file_name().to_string_lossy().starts_with(".wabi-verify-")));

        // A folder that lost a change after it was restored is another one.
        fs::remove_file(target.join("data/wabidb/global/commit-index/00000002.widx")).unwrap();
        assert!(check().is_err());
    }
}

#[test]
fn only_the_known_lists_of_what_was_left_out_are_read() {
    let older = Older::new("stopped");
    let fixture = &older.fixture;
    validate_metadata(&fixture.metadata()).unwrap();
    for paths in OLDER_RUNTIME_PATHS {
        let paths: Vec<_> = paths.iter().map(|path| (*path).to_owned()).collect();
        let mut metadata = older.metadata.clone();
        metadata.excluded_runtime_paths = paths.clone();
        validate_metadata(&metadata).unwrap();
        metadata.excluded_runtime_paths.push("data/arbitrary-secret".into());
        assert!(validate_metadata(&metadata).is_err());
        // Each kind has its own lists.
        let mut metadata = fixture.metadata();
        metadata.excluded_runtime_paths = paths;
        assert!(validate_metadata(&metadata).is_err());
    }
    let mut metadata = fixture.metadata();
    metadata.schema_version = 3;
    assert!(validate_metadata(&metadata).is_err());
    assert!(fixture.export("older.age", older.metadata.clone()).is_err(), "nobody writes a new one of that kind");
    assert!(!fixture.temp.path().join("older.age").exists());
}
