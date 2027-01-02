//! A fake disk for power-cut tests: it remembers only what was fsynced.
//!
//! When WabiDB writes to a file, the operating system keeps the bytes in its
//! own memory and copies them to the disk later. `fsync` means "do not return
//! until this is on the disk". If only WabiDB dies, the operating system still
//! has the bytes. If the power goes, they are lost. A test that ends a process
//! cannot notice a missing fsync.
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
//! The disk can also fail ([`FakeDisk::fail`]): then fsync says so and saves
//! nothing.
//!
//! Limits: a real disk may also keep some of what no fsync was asked to save;
//! this one loses all of it. The data folder's own name is taken as
//! saved. Linux only, because it reads `/proc/self/fd`.

use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap};
use std::ffi::{c_int, c_long, c_ulong, OsString};
use std::fs::File;
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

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
    broken: bool,
}

static RECORDINGS: Mutex<Vec<Recording>> = Mutex::new(Vec::new());

fn recordings() -> MutexGuard<'static, Vec<Recording>> {
    RECORDINGS.lock().unwrap_or_else(PoisonError::into_inner)
}

unsafe extern "C" {
    fn syscall(number: c_long, ...) -> c_long;
    fn __errno_location() -> *mut c_int;
    fn getrlimit(what: c_int, limit: *mut Limit) -> c_int;
    fn setrlimit(what: c_int, limit: *const Limit) -> c_int;
}

/// How many of something a program may have now, and how many it may ask for.
#[repr(C)]
struct Limit {
    now: c_ulong,
    most: c_ulong,
}

/// `RLIMIT_NOFILE` of the kinds of computer that `FDATASYNC` knows.
const OPEN_FILES: c_int = 7;

/// All the fake disks together keep more files open than the 1,024 that many systems
/// give a program at first.
fn allow_many_open_files() {
    let mut limit = Limit { now: 0, most: 0 };
    // SAFETY: both only use the struct, which has the form of the C library's.
    unsafe {
        if getrlimit(OPEN_FILES, &mut limit) == 0 {
            limit.now = limit.now.max(limit.most.min(65_536));
            setrlimit(OPEN_FILES, &limit);
        }
    }
}

/// The number of the system call `fdatasync`, which the two functions below
/// stand in front of.
#[cfg(target_arch = "x86_64")]
const FDATASYNC: c_long = 75;
#[cfg(not(target_arch = "x86_64"))]
const FDATASYNC: c_long = 83;

const EIO: c_int = 5;

/// Every fsync of this test program arrives here instead of in the C library.
#[unsafe(no_mangle)]
pub extern "C" fn fsync(fd: c_int) -> c_int {
    saved(fd)
}

/// The same without the times of the file. SQLite uses this one if it was built
/// so (`HAVE_FDATASYNC`).
#[unsafe(no_mangle)]
pub extern "C" fn fdatasync(fd: c_int) -> c_int {
    saved(fd)
}

fn saved(fd: c_int) -> c_int {
    match on_a_fake_disk(fd) {
        Some(true) => 0,
        // SAFETY: the C library's place for this thread's error number.
        Some(false) => unsafe {
            *__errno_location() = EIO;
            -1
        },
        // SAFETY: the caller's descriptor is passed on unchanged.
        None => unsafe { syscall(FDATASYNC, fd) as c_int },
    }
}

/// `None`: the file is not on a fake disk. Otherwise whether it was saved.
fn on_a_fake_disk(fd: c_int) -> Option<bool> {
    let link = PathBuf::from(format!("/proc/self/fd/{fd}"));
    let path = std::fs::read_link(&link).unwrap_or_default();
    let mut disks = recordings();
    let disk = disks.iter_mut().find(|disk| path.starts_with(&disk.root))?;
    if disk.broken {
        return Some(false);
    }
    // What cannot be read counts as never saved: then a test fails, rather
    // than pass by mistake.
    let _ = disk.note(&link, path);
    Some(true)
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
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(allow_many_open_files);
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().canonicalize().unwrap();
        recordings().push(Recording {
            root: root.clone(),
            fsyncs: Vec::new(),
            open: HashMap::new(),
            broken: false,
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

    /// From now on the disk saves nothing, and says so.
    pub(crate) fn fail(&self) {
        recordings().iter_mut().find(|disk| disk.root == self.root).unwrap().broken = true;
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
                }
            }
        });
        left.save_everything();
        left
    }

    /// Whatever is on the disk now was there from the start.
    pub(crate) fn save_everything(&self) {
        let mut folders = vec![self.root.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    folders.push(path);
                } else {
                    File::open(path).unwrap().sync_all().unwrap();
                }
            }
            File::open(folder).unwrap().sync_all().unwrap();
        }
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
