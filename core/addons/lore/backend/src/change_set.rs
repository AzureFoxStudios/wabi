//! Several files as one change: what is new, what is different and what goes, in one revision,
//! on the project's own branch or on a review branch. All of it is in, or none.
//!
//! `stage_file` and `commit_staged` can seal several files too, but readers see each file as soon
//! as it is staged, a removed file cannot wait with them, and they know no other branch.
//!
//! Before anything is touched, the old files are linked into `set-<channel>/` beside the
//! projects and `set-<channel>.json` says what is about to happen. When a step fails, the old
//! files go back at once. When the server is ended by force in between, that happens when it
//! starts again, or else before the next change (`settle_set`). A set that was committed and not
//! written down any more is given to the server for that (`unrecorded_set`). The note holds
//! paths, words and account numbers, no content.

use super::*;
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;

/// Review branches start with this; the page lists them as waiting for a review.
pub const REVIEW_PREFIX: &str = "uploads/";

pub struct SetFile {
    pub path: String,
    /// Where the bytes lie. They are copied.
    pub source: PathBuf,
    /// SHA-256 of all of it.
    pub sha256: String,
}

pub struct ChangeSet {
    pub files: Vec<SetFile>,
    pub removals: Vec<String>,
    /// The etag a path must still have where the change goes; empty: it must not exist.
    pub expected: BTreeMap<String, String>,
    pub message: String,
    pub author_id: i64,
    /// `None` is the branch the project is on. A review branch is made when it isn't there.
    pub branch: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RecordedSet {
    /// Path and SHA-256 of what was sent.
    pub files: BTreeMap<String, String>,
    pub removals: Vec<String>,
    pub message: String,
    pub author_id: i64,
    pub branch: Option<String>,
    /// The revision it became. Empty until then.
    #[serde(default)]
    pub revision: String,
    /// Paths that weren't there before.
    new: BTreeSet<String>,
    /// The newest revision before.
    before: String,
}

#[derive(Debug)]
pub struct ChangeSetResult {
    pub revision: String,
    /// The project holds all of it already: there is no new revision.
    pub unchanged: bool,
}

fn note_name(channel_id: i64) -> String {
    format!("set-{channel_id}.json")
}

fn list_name(channel_id: i64) -> String {
    format!("set-{channel_id}.paths")
}

fn kept_name(channel_id: i64) -> String {
    format!("set-{channel_id}")
}

/// Only names under [`REVIEW_PREFIX`], so nobody writes to a working branch this way.
pub fn is_review_branch(name: &str) -> bool {
    name.strip_prefix(REVIEW_PREFIX).is_some_and(|rest| {
        (1..=80).contains(&rest.len())
            && rest.starts_with(|c: char| c.is_ascii_alphanumeric())
            && rest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    })
}

/// The newest revision, out of `On branch main revision 17 -> 78b3…`.
fn newest_revision(status: &str) -> String {
    status
        .lines()
        .find_map(|line| line.strip_prefix("On branch ")?.split_once(" -> "))
        .map(|(_, hash)| hash.trim().to_owned())
        .unwrap_or_default()
}

fn absent(error: &std::io::Error) -> bool {
    matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory)
}

fn untracked(status: &str) -> BTreeSet<String> {
    status.lines().skip_while(|line| line.trim_end() != "Untracked files:").skip(1)
        .map_while(waiting::changed_path).map(|(_, path)| path.to_owned()).collect()
}

fn there(root: &RepoDir, path: &str) -> std::io::Result<Option<std::fs::File>> {
    match root.open_file(path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if absent(&error) || root.is_folder(path) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Disk work for thousands of files, off the threads that answer requests.
async fn on_disk<T: Send + 'static>(work: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> anyhow::Result<T> {
    tokio::task::spawn_blocking(work).await?
}

impl LoreService {
    fn set_note(&self, channel_id: i64) -> anyhow::Result<Option<RecordedSet>> {
        Ok(match there(&RepoDir::open(&self.config.lore_data_dir)?, &note_name(channel_id))? {
            Some(file) => Some(serde_json::from_reader(std::io::BufReader::new(file))?),
            None => None,
        })
    }

    fn save_set_note(&self, channel_id: i64, note: &RecordedSet) -> anyhow::Result<()> {
        RepoDir::open(&self.config.lore_data_dir)?.write_from(&note_name(channel_id), serde_json::to_vec(note)?.as_slice())?;
        Ok(())
    }

    fn forget_kept(&self, channel_id: i64) -> anyhow::Result<()> {
        match RepoDir::open(&self.config.lore_data_dir)?.remove_child_tree(OsStr::new(&kept_name(channel_id))) {
            Err(error) if !absent(&error) => Err(error.into()),
            _ => Ok(()),
        }
    }

    /// The set is written down, or undone, or its project is deleted.
    pub fn end_set(&self, channel_id: i64) -> anyhow::Result<()> {
        // The note goes last: without it nobody would clear away the rest.
        self.forget_kept(channel_id)?;
        match RepoDir::open(&self.config.lore_data_dir)?.remove_file(&list_name(channel_id)) {
            Err(error) if !absent(&error) => return Err(error.into()),
            _ => {}
        }
        match RepoDir::open(&self.config.lore_data_dir)?.remove_file(&note_name(channel_id)) {
            Err(error) if !absent(&error) => Err(error.into()),
            _ => Ok(()),
        }
    }

    pub(super) async fn status_text(&self, repo: &LoreRepo) -> anyhow::Result<String> {
        let status = run_lore(&self.config.lore_binary_path, &repo.working_tree, &["status"], self.config.mode).await?;
        Ok(String::from_utf8_lossy(&status.stdout).into_owned())
    }

    /// Under the I/O gate, before any other change. A set that was cut off is undone.
    pub(super) async fn settle_set(&self, repo: &LoreRepo) -> anyhow::Result<Option<RecordedSet>> {
        let Some(mut note) = self.set_note(repo.channel_id)? else { return Ok(None) };
        if note.revision.is_empty() {
            let newest = newest_revision(&self.status_text(repo).await?);
            if newest == note.before {
                self.undo_set(repo, &note).await?;
                warn!(channel_id = repo.channel_id, author = note.author_id, "a Lore change of several files was cut off and is undone; it has to be sent again");
                return Ok(None);
            }
            note.revision = newest;
            self.save_set_note(repo.channel_id, &note)?;
            self.keep_revision(repo, &note).await;
        }
        Ok(Some(note))
    }

    /// A set that is in the project and was not written down. Call `end_set` afterwards.
    pub async fn unrecorded_set(&self, channel_id: i64) -> anyhow::Result<Option<RecordedSet>> {
        let Some(repo) = self.get_repo(channel_id).await.filter(|repo| !repo.read_only()) else { return Ok(None) };
        let _io = self.io_gate.lock().await;
        self.settle_set(&repo).await
    }

    async fn undo_set(&self, repo: &LoreRepo, note: &RecordedSet) -> anyhow::Result<()> {
        if !waiting::staged_files(&self.status_text(repo).await?).is_empty() {
            run_lore(&self.config.lore_binary_path, &repo.working_tree, &["unstage", "."], self.config.mode).await?;
        }
        let (tree, data, kept, undone) = (repo.working_tree.clone(), self.config.lore_data_dir.clone(), kept_name(repo.channel_id), note.clone());
        on_disk(move || {
            let root = RepoDir::open(&tree)?;
            let folders: BTreeMap<_, _> = note_paths(&undone).map(|path| (std::path::Path::new(path).parent(), path)).collect();
            folders.values().for_each(|path| root.clear_leftovers(path));
            for path in &undone.new {
                match root.remove_file(path) {
                    Err(error) if !absent(&error) && !root.is_folder(path) => return Err(error.into()),
                    _ => root.remove_empty_parents(path),
                }
            }
            // The note is written after the old files were kept. One is missing only when an
            // undo before this one was cut off while clearing up: then it is back already.
            let kept = match RepoDir::open(&data)?.child(OsStr::new(&kept), false) {
                Err(error) if absent(&error) => return Ok(()),
                kept => kept?,
            };
            for path in undone.files.keys().chain(&undone.removals).filter(|path| !undone.new.contains(*path)) {
                match kept.open_file(path) {
                    Err(error) if absent(&error) => {}
                    old => root.write_from(path, old?)?,
                }
            }
            Ok(())
        })
        .await?;
        for path in note_paths(note) {
            self.etag_cache.forget_file(repo.channel_id, path);
        }
        self.end_set(repo.channel_id)
    }

    /// The files of the new revision, for reading them by its name later.
    async fn keep_revision(&self, repo: &LoreRepo, note: &RecordedSet) {
        for path in note.files.keys() {
            cache_revision_content(&self.config.lore_data_dir, repo.channel_id, &note.revision, path, &repo.working_tree, None).await;
            tokio::task::yield_now().await;
        }
        note_cached_revision(&self.config.lore_data_dir, repo.channel_id, &note.revision);
        prune_revcache(&self.config.lore_data_dir, repo.channel_id, self.revcache_keep(), &note.revision);
    }

    /// Make the change. The caller writes it down and then calls `end_set`.
    pub async fn change_set(&self, channel_id: i64, set: ChangeSet) -> anyhow::Result<ChangeSetResult> {
        sanitize_commit_message(&set.message)?;
        let _io = self.io_gate.lock().await;
        let mut paths = BTreeSet::new();
        for path in set.files.iter().map(|file| &file.path).chain(&set.removals) {
            self.resolve_writable_target(channel_id, path).await.map_err(|error| match LoreError::find(&error) {
                Some(LoreError::PathIgnored) => LoreError::CannotRecord(format!("{path} is ignored by .wabiignore")).into(),
                _ => error,
            })?;
            anyhow::ensure!(paths.insert(path.as_str()), "{path} is in the change twice");
        }
        for path in set.expected.keys() {
            sanitize_repo_path(path)?;
        }
        let repo = self.get_repo(channel_id).await.ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        self.ensure_writable(&repo)?;
        anyhow::ensure!(self.settle_set(&repo).await?.is_none(), "the change before this one is not written down yet; try again");
        let Some(branch) = &set.branch else {
            self.set_aside_all(&repo).await?;
            let made = self.make_set(&repo, &set).await;
            self.put_back_after(&repo).await;
            return made;
        };
        anyhow::ensure!(is_review_branch(branch), "a review branch is called {REVIEW_PREFIX} and a name of letters, digits, - _ .");
        self.put_back(&repo).await?;
        // Coming back to its own branch would replace what waits in those files.
        if waiting::staged_files(&self.status_text(&repo).await?).iter().any(|file| paths.contains(file.as_str())) {
            return Err(LoreError::WaitsToBePublished.into());
        }
        self.on_another_branch(&repo, async {
            let run = |args: Vec<&str>| {
                let args: Vec<String> = args.into_iter().map(str::to_owned).collect();
                let (binary, tree, mode) = (&self.config.lore_binary_path, &repo.working_tree, self.config.mode);
                async move { run_lore(binary, tree, &args.iter().map(String::as_str).collect::<Vec<_>>(), mode).await }
            };
            let listed = run(vec!["branch", "list"]).await?;
            let known = String::from_utf8_lossy(&listed.stdout).lines().any(|line| line.trim_start_matches('*').trim() == branch);
            if !known {
                run(vec!["branch", "create", branch]).await?;
            }
            run(vec!["branch", "switch", branch]).await?;
            self.make_set(&repo, &set).await
        })
        .await
    }

    async fn make_set(&self, repo: &LoreRepo, set: &ChangeSet) -> anyhow::Result<ChangeSetResult> {
        let channel_id = repo.channel_id;
        let root = RepoDir::open(&repo.working_tree)?;
        let mut stale = Vec::new();
        for (path, wanted) in &set.expected {
            let now = match there(&root, path)? {
                Some(file) => Some(file_etag_open(file).await?),
                None => None,
            };
            if now.as_deref().unwrap_or("") != wanted {
                stale.push(path.clone());
            }
        }
        if !stale.is_empty() {
            return Err(LoreError::Stale(stale).into());
        }

        let before = newest_revision(&self.status_text(repo).await?);
        let mut note = RecordedSet {
            files: set.files.iter().map(|file| (file.path.clone(), file.sha256.clone())).collect(),
            removals: set.removals.clone(),
            message: set.message.clone(),
            author_id: set.author_id,
            branch: set.branch.clone(),
            revision: String::new(),
            new: BTreeSet::new(),
            before,
        };
        self.forget_kept(channel_id)?;
        let (tree, data, kept) = (repo.working_tree.clone(), self.config.lore_data_dir.clone(), kept_name(channel_id));
        let paths: Vec<String> = note_paths(&note).cloned().collect();
        note.new = on_disk(move || {
            let (root, kept) = (RepoDir::open(&tree)?, RepoDir::open(&data)?.child(OsStr::new(&kept), true)?);
            let mut new = BTreeSet::new();
            for path in paths {
                match there(&root, &path)? {
                    None => { new.insert(path); }
                    // A file is always replaced by another one here, so the link keeps the old bytes.
                    Some(old) => if kept.link_from(&root, &path).is_err() { kept.write_from(&path, old)?; },
                }
            }
            Ok(new)
        })
        .await?;
        self.save_set_note(channel_id, &note)?;

        let committed = self.commit_set(repo, set).await;
        for path in note_paths(&note) {
            self.etag_cache.forget_file(channel_id, path);
        }
        match committed {
            Ok(Some(revision)) => {
                note.revision = revision;
                self.save_set_note(channel_id, &note)?;
                self.keep_revision(repo, &note).await;
                self.push_repo(repo).await?;
                info!(channel_id, revision = %note.revision, files = note.files.len(), removed = note.removals.len(), branch = ?note.branch, "Committed a Lore change of several files");
                Ok(ChangeSetResult { revision: note.revision, unchanged: false })
            }
            Ok(None) => {
                self.end_set(channel_id)?;
                Ok(ChangeSetResult { revision: note.before, unchanged: true })
            }
            Err(error) => {
                // It may have been committed all the same, for example when the answer was lost.
                match self.settle_set(repo).await {
                    Ok(Some(note)) => Ok(ChangeSetResult { revision: note.revision, unchanged: false }),
                    Ok(None) => Err(error),
                    Err(undo) => {
                        warn!(channel_id, %undo, "a Lore change of several files could not be undone yet; that is tried again before the next change");
                        Err(error)
                    }
                }
            }
        }
    }

    /// `None`: there was nothing to commit.
    async fn commit_set(&self, repo: &LoreRepo, set: &ChangeSet) -> anyhow::Result<Option<String>> {
        let message = sanitize_commit_message(&set.message)?;
        let tree = repo.working_tree.clone();
        let removals = set.removals.clone();
        let files: Vec<(String, PathBuf)> = set.files.iter().map(|file| (file.path.clone(), file.source.clone())).collect();
        let list = std::path::absolute(self.config.lore_data_dir.join(list_name(repo.channel_id)))?;
        let list_too = list.clone();
        on_disk(move || {
            let root = RepoDir::open(&tree)?;
            // First what goes: a folder may take the place of a file, or the other way round.
            for path in &removals {
                match root.remove_file(path) {
                    Err(error) if !absent(&error) => return Err(error.into()),
                    _ => root.remove_empty_parents(path),
                }
            }
            for (path, source) in &files {
                root.write_from(path, std::fs::File::open(source)?)?;
            }
            let paths: Vec<&str> = files.iter().map(|(path, _)| path.as_str()).chain(removals.iter().map(String::as_str)).collect();
            std::fs::write(list_too, paths.join("\n"))?;
            Ok(())
        })
        .await?;
        let run = |args: Vec<String>| async move {
            run_lore(&self.config.lore_binary_path, &repo.working_tree, &args.iter().map(String::as_str).collect::<Vec<_>>(), self.config.mode).await
        };
        run(vec!["stage".into(), "--targets".into(), list.to_string_lossy().into_owned()]).await.map_err(|error| match format!("{error:#}").split_once("Invalid path ") {
            Some((_, path)) => LoreError::CannotRecord(format!("Lore doesn't know {}", path.lines().next().unwrap_or_default())).into(),
            None => error,
        })?;
        // Staging says nothing about a file it left out because Lore keeps a folder of that name.
        let status = run(vec!["status".into(), "--scan".into()]).await?;
        let left_out = untracked(&String::from_utf8_lossy(&status.stdout));
        if let Some(file) = set.files.iter().find(|file| left_out.contains(&file.path)) {
            return Err(LoreError::CannotRecord(format!("{} is a folder in this project, and Lore can't put a file in its place", file.path)).into());
        }
        match run(vec!["commit".into(), message]).await {
            Err(error) if waiting::nothing_changed(&error) => Ok(None),
            Err(error) => Err(error),
            Ok(output) => {
                let revision = parse_revision_from_output(&String::from_utf8_lossy(&output.stdout));
                anyhow::ensure!(!revision.hash.is_empty(), "lore commit reported no revision signature");
                Ok(Some(revision.hash))
            }
        }
    }
}

fn note_paths(note: &RecordedSet) -> impl Iterator<Item = &String> {
    note.files.keys().chain(&note.removals)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_review_branch_is_only_a_plain_name_in_its_place() {
        for good in ["uploads/one-file", "uploads/a.b_C-9"] {
            assert!(is_review_branch(good), "{good}");
        }
        for bad in ["main", "uploads/", "uploads/../main", "uploads/-f", "uploads/a/b", "uploads/a b", "feature/x", "uploads/ä"] {
            assert!(!is_review_branch(bad), "{bad}");
        }
    }

    #[test]
    fn the_newest_revision_is_read_from_the_status() {
        assert_eq!(newest_revision("Repository 01a0\nOn branch main revision 17 -> 78b3ca\nUntracked files:\nA x -> y\n"), "78b3ca");
        assert_eq!(newest_revision(""), "");
    }
}
