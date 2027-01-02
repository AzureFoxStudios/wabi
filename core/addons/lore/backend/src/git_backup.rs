//! A project's files, kept a second time in a Git repository elsewhere.
//!
//! Every backup is one more commit on the branch `wabi-backup` of that repository,
//! on top of whatever the branch holds. Nothing there is ever overwritten, and no
//! other branch is touched. What was sent before stays in a bare repository beside
//! the project, so only what changed is read, packed and sent.

use crate::confined_fs::RepoDir;
use crate::git_remote::{approved_address, bridge_command, isolated_command, validate_url, GitBridge};
use crate::{COPIES, LoreImportError, LoreRepo, LoreService, RepoClass};
use anyhow::{Context, Result};
use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use url::Url;

pub const BRANCH: &str = "wabi-backup";
const REF: &str = "refs/heads/wabi-backup";
const TIME: Duration = Duration::from_secs(30 * 60);
/// GitHub refuses a whole push when one file in it is larger.
const GITHUB_FILE_LIMIT: u64 = 100 * 1024 * 1024;
/// How many names of files that were left out are given back.
const NAMED: usize = 20;
/// How many versions of the backup are offered.
const VERSIONS: &str = "200";

/// Why a backup was not made. The codes are the page's; it has the words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackupProblem {
    /// The address is not a public https address.
    Address,
    /// The token was not accepted, or may not write there.
    SignIn,
    /// No such repository, or the token does not reach it.
    NotFound,
    /// The repository has another address now.
    Moved,
    /// No answer, or none that was understood.
    Unreachable,
    /// It answered and did not take the backup.
    Refused,
    /// A read-only copy of a repository elsewhere is not backed up from here.
    ReadOnlyCopy,
    NoRepo,
    /// The project holds no files and the backup does: that is somebody who wants them
    /// back, or an accident. Neither is written over the backup.
    Empty,
    /// Files are brought back into an empty project only.
    NotEmpty,
    /// The backup has no such version.
    NoVersion,
    /// Something here went wrong; the log says what.
    Here,
}

impl BackupProblem {
    pub fn code(self) -> &'static str {
        match self {
            Self::Address => "address",
            Self::SignIn => "sign_in",
            Self::NotFound => "not_found",
            Self::Moved => "moved",
            Self::Unreachable => "unreachable",
            Self::Refused => "refused",
            Self::ReadOnlyCopy => "read_only_copy",
            Self::NoRepo => "no_repo",
            Self::Empty => "empty",
            Self::NotEmpty => "not_empty",
            Self::NoVersion => "no_version",
            Self::Here => "here",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupMade {
    pub commit: String,
    /// False when the backup already held exactly these files.
    pub changed: bool,
    pub files: usize,
    /// Too large for the place the backup goes to.
    pub left_out: usize,
    pub left_out_names: Vec<String>,
}

/// One version of the backup. `at` is in seconds since 1970.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct BackupVersion {
    pub commit: String,
    pub at: i64,
}

pub fn check_address(address: &str) -> std::result::Result<(), BackupProblem> {
    validate_url(address).map(|_| ()).map_err(|_| BackupProblem::Address)
}

pub(crate) fn dir_name(channel_id: i64) -> String {
    format!(".wabi-backup-{channel_id}")
}

/// Where the backup goes, with an address that was looked up and approved.
struct Place {
    url: Url,
    address: SocketAddr,
}

struct Files {
    tree: PathBuf,
    names: Vec<String>,
    too_large: Vec<String>,
}

impl LoreService {
    /// `look` asks the other side also when nothing changed here since the last backup.
    pub async fn git_backup(&self, channel_id: i64, address: &str, token: &str, look: bool) -> std::result::Result<BackupMade, BackupProblem> {
        let url = validate_url(address).map_err(|_| BackupProblem::Address)?;
        let address = approved_address(&url).await.map_err(|error| {
            tracing::warn!(channel_id, %error, "Lore backup: the address was not found or is not public");
            BackupProblem::Unreachable
        })?;
        self.git_backup_to(channel_id, Place { url, address }, token, look).await
    }

    async fn git_backup_to(&self, channel_id: i64, place: Place, token: &str, look: bool) -> std::result::Result<BackupMade, BackupProblem> {
        let here = |error: anyhow::Error| {
            tracing::warn!(channel_id, %error, "Lore backup failed on this server");
            BackupProblem::Here
        };
        // Git works in other folders, so its own must have a whole address.
        let git = self.backup_git(channel_id).map_err(here)?;
        let (tree, files) = {
            // Nothing in the project changes while it is read.
            let _io = self.io_gate.lock().await;
            let repo = self.get_repo(channel_id).await.ok_or(BackupProblem::NoRepo)?;
            if matches!(repo.class, RepoClass::Mirror { .. }) {
                return Err(BackupProblem::ReadOnlyCopy);
            }
            let filter = self.get_ignore_filter(channel_id, &repo.working_tree);
            let github = place.url.host_str().is_some_and(|host| host.eq_ignore_ascii_case("github.com"));
            let tree = std::path::absolute(&repo.working_tree).map_err(|error| here(error.into()))?;
            let files = tokio::task::spawn_blocking(move || list(tree, &filter, github)).await
                .map_err(anyhow::Error::from).and_then(|files| files).map_err(here)?;
            (git.take(&files).await.map_err(here)?, files)
        };
        let made = |commit: String, changed: bool| BackupMade {
            commit, changed,
            files: files.names.len(),
            left_out: files.too_large.len(),
            left_out_names: files.too_large.iter().take(NAMED).cloned().collect(),
        };
        let last = git.ask(&["rev-parse", "--verify", "--quiet", REF]).await.ok();
        if let Some(last) = last.filter(|_| !look) {
            if git.tree_of(&last).await.map_err(here)? == tree {
                return Ok(made(last, false));
            }
        }

        let bridge = GitBridge::start_signed_in(place.url, place.address, token, TIME).await.map_err(here)?;
        let there = |error: anyhow::Error, bridge: &GitBridge| {
            let status = bridge.refused_with();
            tracing::warn!(channel_id, status, %error, "Lore backup was not taken");
            match status {
                401 | 403 => BackupProblem::SignIn,
                404 | 410 => BackupProblem::NotFound,
                300..=399 => BackupProblem::Moved,
                400..=499 => BackupProblem::Refused,
                0 => BackupProblem::Refused,
                _ => BackupProblem::Unreachable,
            }
        };
        let listed = git.remote(&["ls-remote", "--refs", "--", &bridge.url, REF]).await.map_err(|error| there(error, &bridge))?;
        let parent = match listed.split_once('\t') {
            None if listed.is_empty() => None,
            Some((hash, REF)) if is_hash(hash) => Some(hash.to_owned()),
            _ => return Err(BackupProblem::Unreachable),
        };
        if let Some(parent) = &parent {
            if git.ask(&["cat-file", "-e", &format!("{parent}^{{commit}}")]).await.is_err() {
                // This server never saw it, for example after a move to another computer.
                git.remote(&["fetch", "--quiet", "--no-tags", "--", &bridge.url, REF]).await.map_err(|error| there(error, &bridge))?;
            }
            if git.tree_of(parent).await.map_err(here)? == tree {
                git.ask(&["update-ref", REF, parent]).await.map_err(here)?;
                return Ok(made(parent.clone(), false));
            }
            if files.names.is_empty() && files.too_large.is_empty() {
                git.ask(&["update-ref", REF, parent]).await.map_err(here)?;
                return Err(BackupProblem::Empty);
            }
        }
        let message = format!("Backup from Wabi, {}", chrono::Utc::now().format("%Y-%m-%d %H:%M UTC"));
        let mut commit = vec!["commit-tree", &tree, "-m", &message];
        if let Some(parent) = &parent { commit.extend(["-p", parent]); }
        let commit = git.ask(&commit).await.map_err(here)?;
        // Without force: when somebody wrote there just now, the next backup goes on top of that.
        git.remote(&["push", "--quiet", "--", &bridge.url, &format!("{commit}:{REF}")]).await.map_err(|error| there(error, &bridge))?;
        git.ask(&["update-ref", REF, &commit]).await.map_err(here)?;
        if let Err(error) = git.ask(&["gc", "--auto", "--quiet"]).await {
            tracing::warn!(channel_id, %error, "Lore backup: tidying up its copy failed");
        }
        Ok(made(commit, true))
    }

    /// Git works in other folders, so its own must have a whole address.
    fn backup_git(&self, channel_id: i64) -> Result<Git> {
        Ok(Git { dir: std::path::absolute(self.config.lore_data_dir.join(dir_name(channel_id)))? })
    }

    /// The versions of the backup that this server knows since its last look there, newest first.
    pub async fn git_backup_versions(&self, channel_id: i64) -> Vec<BackupVersion> {
        let Ok(git) = self.backup_git(channel_id) else { return vec![] };
        if !git.dir.is_dir() { return vec![]; }
        let said = git.ask(&["log", "--first-parent", "-n", VERSIONS, "--format=%H %ct", REF, "--"]).await.unwrap_or_default();
        said.lines().filter_map(|line| {
            let (commit, at) = line.split_once(' ')?;
            Some(BackupVersion { commit: commit.to_owned(), at: at.parse().ok()? })
        }).collect()
    }

    /// Makes one version of the backup the files of this project, which must be empty.
    /// The files come out byte for byte as they went in. It reads what the last look at
    /// the other side brought here, so it needs no token.
    pub async fn git_restore(&self, channel_id: i64, created_by: i64, address: &str, commit: &str) -> std::result::Result<LoreRepo, BackupProblem> {
        let here = |error: anyhow::Error| {
            tracing::warn!(channel_id, %error, "a Lore backup could not be brought back");
            BackupProblem::Here
        };
        let repo = self.get_repo(channel_id).await.ok_or(BackupProblem::NoRepo)?;
        let git = self.backup_git(channel_id).map_err(here)?;
        if !is_hash(commit) || !git.dir.is_dir() || git.ask(&["merge-base", "--is-ancestor", commit, REF]).await.is_err() {
            return Err(BackupProblem::NoVersion);
        }
        // Beside the projects: a large one does not fit into a temporary folder in memory.
        let folder = std::path::absolute(self.config.lore_data_dir.join(format!(".wabi-restore-{channel_id}"))).map_err(|error| here(error.into()))?;
        // A stop in the middle leaves it behind.
        match std::fs::remove_dir_all(&folder) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(here(error.into())),
            _ => {}
        }
        self.import_files(channel_id, created_by, &repo.repo_name, address, &folder, |_| async { Ok(()) }, COPIES - 1, async {
            crate::git_remote::while_there_is_room(git.give(commit, &folder), &folder, self.room_check.get()).await.map_err(LoreImportError::from)
        }).await.map_err(|error| match error {
            LoreImportError::RepoExists | LoreImportError::TreeExists => BackupProblem::NotEmpty,
            error => here(anyhow::anyhow!("{error}")),
        })
    }
}

fn is_hash(hash: &str) -> bool {
    matches!(hash.len(), 40 | 64) && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn list(tree: PathBuf, filter: &crate::ignore::LazyRepoFilter, github: bool) -> Result<Files> {
    let all = RepoDir::open(&tree)?.content_files()?;
    let mut names: Vec<String> = filter.allowed(all.iter().map(String::as_str)).into_iter().map(str::to_owned).collect();
    let mut too_large = vec![];
    if github {
        names.retain(|name| {
            let fits = std::fs::symlink_metadata(tree.join(name)).map_or(true, |found| found.len() <= GITHUB_FILE_LIMIT);
            if !fits { too_large.push(name.clone()); }
            fits
        });
    }
    Ok(Files { tree, names, too_large })
}

/// The bare repository beside the project. Only one backup at a time uses it.
struct Git {
    dir: PathBuf,
}

impl Git {
    fn command(&self, mut command: Command) -> Command {
        for setting in [
            // Every file goes in byte for byte, whatever the project itself says about Git.
            "core.autocrlf=false", "core.safecrlf=false", "core.fileMode=false", "core.ignoreCase=false", "core.trustctime=false",
            // Large files are passed through, not held in memory.
            "core.bigFileThreshold=16m", "core.looseCompression=1", "pack.windowMemory=64m", "pack.threads=1",
            "gc.autoDetach=false", "http.lowSpeedTime=600",
        ] {
            command.arg("-c").arg(setting);
        }
        command
            .arg("--git-dir").arg(&self.dir)
            .env("GIT_AUTHOR_NAME", "Wabi").env("GIT_AUTHOR_EMAIL", "wabi@localhost")
            .env("GIT_COMMITTER_NAME", "Wabi").env("GIT_COMMITTER_EMAIL", "wabi@localhost")
            .env("LC_ALL", "C");
        command
    }

    async fn ask(&self, args: &[&str]) -> Result<String> {
        let mut command = self.command(isolated_command(&self.dir));
        command.args(args);
        Ok(String::from_utf8(run(command, None).await?)?.trim().to_owned())
    }

    async fn remote(&self, args: &[&str]) -> Result<String> {
        let mut command = self.command(bridge_command(&self.dir));
        command.args(args);
        Ok(String::from_utf8(run(command, None).await?)?.trim().to_owned())
    }

    /// Writes the files of one version into an empty folder. The `info/attributes` that
    /// `take` wrote counts here too, before any `.gitattributes` among the files.
    async fn give(&self, commit: &str, folder: &Path) -> Result<()> {
        let list = self.dir.join("restore-index");
        let work = |args: &[&str]| {
            let mut command = self.command(isolated_command(folder));
            command.args(["-c", "core.symlinks=false"]).arg("--work-tree").arg(folder).env("GIT_INDEX_FILE", &list).args(args);
            command
        };
        // Also before: a restore that was stopped leaves them, and Git refuses to begin beside its lock.
        let clear = || for left in ["restore-index", "restore-index.lock"] { let _ = std::fs::remove_file(self.dir.join(left)); };
        clear();
        let written = async {
            run(work(&["read-tree", "--reset", commit]), None).await?;
            run(work(&["checkout-index", "--all", "--quiet"]), None).await
        }.await;
        clear();
        written.map(|_| ())
    }

    async fn tree_of(&self, commit: &str) -> Result<String> {
        self.ask(&["rev-parse", "--verify", &format!("{commit}^{{tree}}")]).await
    }

    /// Takes in what changed in these files, and gives the id of all of them together.
    async fn take(&self, files: &Files) -> Result<String> {
        std::fs::create_dir_all(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700))?;
        }
        // A stop in the middle leaves these behind, and nobody else holds them.
        for left in ["index.lock", "refs/heads/wabi-backup.lock"] {
            match std::fs::remove_file(self.dir.join(left)) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
                _ => {}
            }
        }
        self.ask(&["init", "--quiet", "--bare", "--template="]).await?;
        std::fs::create_dir_all(self.dir.join("info"))?;
        std::fs::write(self.dir.join("info/attributes"), "* -text -eol -filter -ident -working-tree-encoding\n")?;

        let index = |args: &[&str]| {
            let mut command = self.command(isolated_command(&files.tree));
            command.arg("--work-tree").arg(&files.tree).args(args);
            command
        };
        let known = run(index(&["ls-files", "-z"]), None).await?;
        let names: BTreeSet<&[u8]> = files.names.iter().map(|name| name.as_bytes()).collect();
        let gone: Vec<&[u8]> = known.split(|byte| *byte == 0).filter(|name| !name.is_empty() && !names.contains(name)).collect();
        let lines = |names: &mut dyn Iterator<Item = &[u8]>| names.flat_map(|name| name.iter().copied().chain([0])).collect::<Vec<u8>>();
        if !gone.is_empty() {
            run(index(&["update-index", "--force-remove", "-z", "--stdin"]), Some(lines(&mut gone.into_iter()))).await?;
        }
        if !names.is_empty() {
            run(index(&["update-index", "--add", "--replace", "-z", "--stdin"]), Some(lines(&mut names.into_iter()))).await?;
        }
        self.ask(&["write-tree"]).await
    }
}

/// What the command said, or what it complained about. The token is never among its
/// arguments: only the bridge has it.
async fn run(mut command: Command, input: Option<Vec<u8>>) -> Result<Vec<u8>> {
    command.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|error| crate::spawn_error("git", Path::new("git"), error)).context("Start Git")?;
    let stdin = child.stdin.take();
    let (written, output) = tokio::time::timeout(TIME, async {
        let write = async {
            if let (Some(mut stdin), Some(input)) = (stdin, input) { stdin.write_all(&input).await?; }
            Ok::<_, std::io::Error>(())
        };
        tokio::join!(write, child.wait_with_output())
    }).await.context("Git took too long")?;
    let output = output?;
    if !output.status.success() {
        let said: String = String::from_utf8_lossy(&output.stderr).chars().take(600).collect();
        anyhow::bail!("Git: {}", said.trim());
    }
    written?;
    Ok(output.stdout)
}

impl LoreService {
    pub(crate) fn forget_git_backup(&self, channel_id: i64) -> std::io::Result<()> {
        match RepoDir::open(&self.config.lore_data_dir)?.remove_child_tree(OsStr::new(&dir_name(channel_id))) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
#[path = "git_backup_tests.rs"]
mod tests;
