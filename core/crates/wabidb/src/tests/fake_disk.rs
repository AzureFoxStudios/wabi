//! A fake disk for power-cut tests: it remembers only what was fsynced.
//!
//! When WabiDB writes to a file, the operating system keeps the bytes in its
//! own memory and copies them to the disk later. `fsync` means "do not return
//! until this is on the disk". If only WabiDB dies, the operating system still
//! has the bytes. If the power goes, they are lost. The crash tests in
//! `power_loss.rs` end a process, so they cannot notice a missing fsync.
//!
//! This disk follows two rules:
//!
//! 1. fsync of a file saves the bytes in it, but not the file's name.
//! 2. fsync of a folder saves the names in it, but not what they lead to.
//!
//! So what is saved changes only when there is an fsync, and a test that cuts
//! the power after each fsync in turn has tried every moment between them.
//! [`FakeDisk::after_power_cut_during`] cuts it in the middle of one: then any
//! part of what that fsync was saving can be there or not.
//!
//! The code under test works on real files and knows nothing of this. This
//! file defines the C function `fsync`, and the linker uses it for the whole
//! test program, the standard library and SQLite included. For a file on a
//! fake disk it notes what was saved; any other file gets its real fsync.
//! [`FakeDisk::after_power_cut`] then builds a disk with only what was saved.
//!
//! Limits: a real disk may also keep some of what no fsync was asked to save;
//! this one loses all of it. The data folder's own name is taken as
//! saved. `File::sync_data` is not seen (WabiDB and its SQLite do not use it).
//! Linux only, because it reads `/proc/self/fd`.

use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap};
use std::ffi::{c_int, OsString};
use std::fs::File;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::engine::{WabiDbConfig, WabiDbEngine};
use crate::error::Result;
use crate::format::record::RecordKind;
use crate::projections::messages::{encode_record, MessageRecord, MessagesProjection};
use crate::sequencer::types::{CommandCommit, EventToWrite};

/// The number the file system gives a file or a folder. It stays the same when
/// the name changes, so it shows which file a renamed name leads to.
type Inode = u64;
type Names = BTreeMap<OsString, Inode>;

enum Saved {
    Bytes(Vec<u8>),
    Names(Names),
}

struct Fsync {
    path: PathBuf,
    inode: Inode,
    saved: Saved,
}

struct Recording {
    root: PathBuf,
    fsyncs: Vec<Fsync>,
    /// Every file seen is kept open. Otherwise the number of a deleted file
    /// could be given to a new one, and the two would be mixed up.
    open: HashMap<Inode, File>,
}

static RECORDINGS: Mutex<Vec<Recording>> = Mutex::new(Vec::new());

fn recordings() -> MutexGuard<'static, Vec<Recording>> {
    RECORDINGS.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Every fsync of this test program arrives here instead of in the C library.
#[unsafe(no_mangle)]
pub extern "C" fn fsync(fd: c_int) -> c_int {
    unsafe extern "C" {
        /// The real thing: what fsync does, minus the timestamps.
        fn fdatasync(fd: c_int) -> c_int;
    }
    if noted_on_a_fake_disk(fd) {
        return 0;
    }
    // SAFETY: the caller's descriptor is passed on unchanged.
    unsafe { fdatasync(fd) }
}

fn noted_on_a_fake_disk(fd: c_int) -> bool {
    let link = PathBuf::from(format!("/proc/self/fd/{fd}"));
    let path = std::fs::read_link(&link).unwrap_or_default();
    let mut disks = recordings();
    let Some(disk) = disks.iter_mut().find(|disk| path.starts_with(&disk.root)) else {
        return false;
    };
    // What cannot be read counts as never saved: then a test fails, rather
    // than pass by mistake.
    let _ = disk.note(&link, path);
    true
}

impl Recording {
    /// Note what an fsync of the file or folder that `link` leads to saves.
    fn note(&mut self, link: &Path, path: PathBuf) -> Option<()> {
        let inode = self.keep_open(link)?;
        let metadata = std::fs::metadata(link).ok()?;
        let saved = if metadata.is_dir() {
            let mut names = Names::new();
            for entry in std::fs::read_dir(link).ok()? {
                let name = entry.ok()?.file_name();
                if let Some(inode) = self.keep_open(&path.join(&name)) {
                    names.insert(name, inode);
                }
            }
            Saved::Names(names)
        } else {
            let mut bytes = vec![0; metadata.len() as usize];
            self.open[&inode].read_exact_at(&mut bytes, 0).ok()?;
            Saved::Bytes(bytes)
        };
        self.fsyncs.push(Fsync { path, inode, saved });
        Some(())
    }

    fn keep_open(&mut self, path: &Path) -> Option<Inode> {
        let inode = std::fs::metadata(path).ok()?.ino();
        if let Entry::Vacant(place) = self.open.entry(inode) {
            place.insert(File::open(path).ok()?);
        }
        Some(inode)
    }
}

/// A disk writes this many bytes, or a multiple of it, as a whole.
const SECTOR: usize = 512;

/// A temporary folder that stands for a disk.
pub(crate) struct FakeDisk {
    root: PathBuf,
    _folder: tempfile::TempDir,
}

impl FakeDisk {
    pub(crate) fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        recordings().push(Recording {
            root: root.clone(),
            fsyncs: Vec::new(),
            open: HashMap::new(),
        });
        Self {
            root,
            _folder: folder,
        }
    }

    pub(crate) fn path(&self) -> &Path {
        &self.root
    }

    fn recorded<T>(&self, read: impl FnOnce(&Recording) -> T) -> T {
        let disks = recordings();
        read(disks.iter().find(|disk| disk.root == self.root).unwrap())
    }

    /// How many fsyncs there have been so far.
    pub(crate) fn fsyncs(&self) -> usize {
        self.recorded(|disk| disk.fsyncs.len())
    }

    /// The moment right after fsync number `n`, for a test's failure message.
    pub(crate) fn moment(&self, n: usize) -> String {
        let Some(index) = n.checked_sub(1) else {
            return "power cut before the first fsync".into();
        };
        self.recorded(|disk| {
            let path = disk.fsyncs[index].path.strip_prefix(&disk.root).unwrap();
            format!("power cut after fsync {n} (of ./{})", path.display())
        })
    }

    /// A new disk with what is left if the power goes right after fsync
    /// number `n`.
    pub(crate) fn after_power_cut(&self, n: usize) -> FakeDisk {
        let left = FakeDisk::new();
        let mut paths = vec![left.root.clone()];
        self.recorded(|disk| {
            let mut files: HashMap<Inode, &[u8]> = HashMap::new();
            let mut folders: HashMap<Inode, Names> = HashMap::new();
            for fsync in &disk.fsyncs[..n] {
                match &fsync.saved {
                    Saved::Bytes(bytes) => drop(files.insert(fsync.inode, bytes)),
                    Saved::Names(names) => drop(folders.insert(fsync.inode, names.clone())),
                }
            }
            let root = std::fs::metadata(&disk.root).unwrap().ino();
            let mut to_fill = vec![(root, left.root.clone())];
            while let Some((folder, path)) = to_fill.pop() {
                for (name, inode) in folders.get(&folder).into_iter().flatten() {
                    let path = path.join(name);
                    if disk.open[inode].metadata().unwrap().is_dir() {
                        std::fs::create_dir(&path).unwrap();
                        to_fill.push((*inode, path.clone()));
                    } else {
                        // A saved name whose bytes never were is an empty file.
                        let bytes = files.get(inode).copied().unwrap_or_default();
                        std::fs::write(&path, bytes).unwrap();
                    }
                    paths.push(path);
                }
            }
        });
        // All of this is on the new disk from the start.
        for path in paths {
            File::open(path).unwrap().sync_all().unwrap();
        }
        left
    }

    /// How many sectors fsync number `n` changed. None if it was of a folder,
    /// or of a file whose name was not saved yet: then nothing leads to it.
    pub(crate) fn sectors_changed(&self, n: usize) -> usize {
        self.half_done(n, |_| true).map_or(0, |half| half.changed)
    }

    /// A new disk with what is left if the power goes during fsync number `n`,
    /// when of the sectors it changed only those that `arrived` were written.
    /// The others are as they were, or zeros where the file has grown.
    pub(crate) fn after_power_cut_during(
        &self,
        n: usize,
        arrived: impl Fn(usize) -> bool,
    ) -> FakeDisk {
        let half = self.half_done(n, arrived).expect("sectors changed");
        std::fs::write(&half.file, half.bytes).unwrap();
        File::open(half.file).unwrap().sync_all().unwrap();
        half.disk
    }

    fn half_done(&self, n: usize, arrived: impl Fn(usize) -> bool) -> Option<HalfDone> {
        let (path, new) = self.recorded(|disk| {
            let fsync = &disk.fsyncs[n - 1];
            let path = fsync.path.strip_prefix(&disk.root).unwrap().to_path_buf();
            match &fsync.saved {
                Saved::Bytes(bytes) => Some((path, bytes.clone())),
                Saved::Names(_) => None,
            }
        })?;
        let disk = self.after_power_cut(n - 1);
        let file = disk.path().join(path);
        let mut bytes = std::fs::read(&file).ok()?;
        bytes.resize(new.len(), 0);
        let mut changed = 0;
        for (old, new) in bytes.chunks_mut(SECTOR).zip(new.chunks(SECTOR)) {
            if old != new {
                if arrived(changed) {
                    old.copy_from_slice(new);
                }
                changed += 1;
            }
        }
        Some(HalfDone {
            disk,
            file,
            bytes,
            changed,
        })
    }
}

/// The disk before an fsync, and what one file on it holds halfway through.
struct HalfDone {
    disk: FakeDisk,
    file: PathBuf,
    bytes: Vec<u8>,
    changed: usize,
}

impl Drop for FakeDisk {
    fn drop(&mut self) {
        recordings().retain(|disk| disk.root != self.root);
    }
}

/// The two rules, on plain files.
#[test]
fn only_what_was_fsynced_survives() {
    let disk = FakeDisk::new();
    let folder = File::open(disk.path()).unwrap();
    let note = disk.path().join("note");
    let left = |name: &str| {
        let left = disk.after_power_cut(disk.fsyncs());
        std::fs::read_to_string(left.path().join(name)).ok()
    };

    std::fs::write(&note, "old").unwrap();
    assert_eq!(left("note"), None, "nothing was fsynced");
    File::open(&note).unwrap().sync_all().unwrap();
    assert_eq!(
        left("note"),
        None,
        "the bytes are saved, but no name leads to them"
    );
    folder.sync_all().unwrap();
    assert_eq!(left("note").unwrap(), "old", "bytes and name are saved");

    std::fs::write(&note, "new").unwrap();
    std::fs::rename(&note, disk.path().join("renamed")).unwrap();
    assert_eq!(left("note").unwrap(), "old", "neither change was fsynced");
    assert_eq!(left("renamed"), None);
    folder.sync_all().unwrap();
    assert_eq!(left("note"), None);
    assert_eq!(
        left("renamed").unwrap(),
        "old",
        "the new name is saved, the new bytes are not"
    );
}

/// The power goes while a file grows from one sector to three.
#[test]
fn an_unfinished_fsync_saves_any_part_of_the_file() {
    let disk = FakeDisk::new();
    let note = disk.path().join("note");
    std::fs::write(&note, [1; SECTOR]).unwrap();
    File::open(&note).unwrap().sync_all().unwrap();
    File::open(disk.path()).unwrap().sync_all().unwrap();
    assert_eq!(disk.sectors_changed(1), 0, "no name leads to the file yet");

    let new = [[1; SECTOR], [2; SECTOR], [3; SECTOR]].concat();
    std::fs::write(&note, &new).unwrap();
    File::open(&note).unwrap().sync_all().unwrap();
    assert_eq!(disk.sectors_changed(3), 2);
    let left = disk.after_power_cut_during(3, |sector| sector == 1);
    assert_eq!(
        std::fs::read(left.path().join("note")).unwrap(),
        [[1; SECTOR], [0; SECTOR], [3; SECTOR]].concat()
    );
}

// ---------------------------------------------------------------------------
// WabiDB on the fake disk
// ---------------------------------------------------------------------------

/// Every message goes to both channels in one commit, so that a commit is only
/// safe when both channels' files are.
const CHANNELS: [&str; 2] = ["ch_a", "ch_b"];

async fn open(data_dir: &Path) -> Result<WabiDbEngine> {
    let engine = WabiDbEngine::open(WabiDbConfig {
        data_dir: data_dir.into(),
        bootstrap_source: crate::crypto::bootstrap::BootstrapSource::Provided([7; 32]),
        bootstrap_salt: None,
        allow_init: true,
        replication_config: None,
        sync_transport: None,
        test_boot_wallclock_override: None,
        accept_unmatched_root_key: false,
        numbers_in_use: Vec::new(),
    })
    .await?;
    for channel in CHANNELS {
        engine.get_or_create_stream_key(channel).await?;
    }
    Ok(engine)
}

/// Returns once WabiDB has confirmed the message.
async fn send(engine: &WabiDbEngine, n: usize) -> Result<()> {
    let event = |channel: &str| EventToWrite {
        stream_id: channel.into(),
        event_type: "message_created".into(),
        stream_kind: 1,
        record_kind: RecordKind::Event,
        plaintext: encode_record(&MessageRecord {
            message_id: format!("{channel}-{n}"),
            channel_id: channel.into(),
            author_user_id: 1,
            author_device_id: "test".into(),
            created_at_micros: n as i64,
            encrypted_body_ref: format!("message {n}"),
            idempotency_key: None,
            edit_history: vec![],
            edited_at_micros: None,
            is_deleted: false,
            is_spoiler: false,
            files: vec![],
            extras: Default::default(),
        }),
    };
    let command = CommandCommit {
        room_owner_precondition: None,
        caller_user_id: 1,
        caller_device_id: "test".into(),
        command_name: "send".into(),
        idempotency_key: None,
        events: CHANNELS.map(event).into(),
        essential: true,
        response_tx: tokio::sync::oneshot::channel().0,
    };
    engine.run_command(command).await.map(|_| ())
}

fn has(engine: &WabiDbEngine, n: usize) -> bool {
    CHANNELS.iter().all(|channel| {
        MessagesProjection::get_message(
            engine.projection_state(),
            channel,
            &format!("{channel}-{n}"),
        )
        .unwrap()
        .is_some_and(|message| message.encrypted_body_ref == format!("message {n}"))
    })
}

/// Start WabiDB on what a power cut left. It must start, still have every
/// message that was confirmed by then, and accept a new one.
async fn check(left: FakeDisk, moment: &str, confirmed: impl Iterator<Item = usize>) {
    let engine = match open(left.path()).await {
        Ok(engine) => engine,
        Err(error) => panic!("{moment}: WabiDB does not start: {error}"),
    };
    for n in confirmed {
        assert!(
            has(&engine, n),
            "{moment}: message {n} was confirmed, but it is gone"
        );
    }
    if let Err(error) = send(&engine, 999).await {
        panic!("{moment}: WabiDB accepts no new message: {error}");
    }
    engine.close_for_tests().await.unwrap();
}

/// Run WabiDB twice, with a checkpoint in the middle of each run. Then go back
/// and cut the power after every fsync there was.
#[tokio::test]
async fn confirmed_messages_survive_a_power_cut_between_any_two_fsyncs() {
    let disk = FakeDisk::new();
    // For each message, how many fsyncs had finished when it was confirmed.
    let mut confirmed: Vec<usize> = Vec::new();
    for _run in 0..2 {
        let engine = open(disk.path()).await.unwrap();
        for sent in 1..=4 {
            send(&engine, confirmed.len()).await.unwrap();
            confirmed.push(disk.fsyncs());
            if sent == 2 {
                engine
                    .projection_state()
                    .save_snapshot(disk.path())
                    .unwrap();
            }
        }
        engine.close_for_tests().await.unwrap();
    }

    for cut in 0..=disk.fsyncs() {
        let by_then = (0..confirmed.len()).filter(|n| confirmed[*n] <= cut);
        check(disk.after_power_cut(cut), &disk.moment(cut), by_then).await;
    }
}

/// Send messages many at once, so that one fsync saves several commits, and one
/// at a time. Then go back and cut the power during every fsync there
/// was, each time with other parts of it saved.
#[tokio::test]
async fn confirmed_messages_survive_a_power_cut_during_any_fsync() {
    let disk = Arc::new(FakeDisk::new());
    let engine = Arc::new(open(disk.path()).await.unwrap());
    // Each message, and how many fsyncs had finished when it was confirmed.
    let mut confirmed: Vec<(usize, usize)> = Vec::new();
    for burst in [12, 1, 1, 12] {
        let mut sending = tokio::task::JoinSet::new();
        for n in confirmed.len()..confirmed.len() + burst {
            let (disk, engine) = (disk.clone(), engine.clone());
            sending.spawn(async move {
                send(&engine, n).await.unwrap();
                (n, disk.fsyncs())
            });
        }
        confirmed.extend(sending.join_all().await);
    }
    let engine = Arc::into_inner(engine).unwrap();
    engine.close_for_tests().await.unwrap();

    for n in 1..=disk.fsyncs() {
        let sectors = disk.sectors_changed(n);
        // Every combination of the first four sectors; the others follow them.
        // All of them saved is a finished fsync, which the test above covers.
        for saved in 0..(1_usize << sectors.min(4)).saturating_sub(1) {
            let left = disk.after_power_cut_during(n, |sector| saved >> (sector % 4) & 1 == 1);
            let moment =
                format!("{}, sectors {saved:b}", disk.moment(n)).replace("after", "during");
            let by_then = confirmed.iter().filter(|(_, at)| *at < n).map(|(m, _)| *m);
            check(left, &moment, by_then).await;
        }
    }
}
