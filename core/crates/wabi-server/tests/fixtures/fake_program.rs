//! Installs a stand-in program (a `lore` or `tailcat` script) that a test then runs.
//!
//! Writing the script with `std::fs::write` and running it straight away fails now and then
//! with "Text file busy (os error 26)": while this process holds the new file open for
//! writing, another test thread can start a child process. The child gets a copy of that
//! open handle and keeps it until its own exec, and Linux refuses to run a file that anything
//! still holds open for writing. Retrying cannot tell that apart from a real fault, so the
//! helper removes the cause instead: the script is written under another name and copied into
//! place by a child process, so this process never holds the program open for writing and no
//! sibling fork can inherit such a handle. The same approach is used by the Lore addon's own
//! unit tests (`core/addons/lore/backend/src/lib.rs`, `install_fixture_cli`).

use std::{
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

/// Writes `script` to `path` as an executable (mode 0700) without this process ever opening
/// `path` for writing.
pub fn install_program(path: &Path, script: impl AsRef<[u8]>) {
    let mut source = path.as_os_str().to_owned();
    source.push(".script");
    let source = PathBuf::from(source);
    std::fs::write(&source, script).unwrap();
    let status = std::process::Command::new("cp").arg(&source).arg(path).status().unwrap();
    assert!(status.success(), "copying {} into place failed: {status}", source.display());
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
}
