//! Changes that began and did not come to their end.
//!
//! An upload writes the file, stages it and commits it. When the server is ended by force in
//! between, or the commit fails, the file stays in the project and in the list of what goes
//! into the next commit: the next person's commit would take it along under their name, and
//! nobody would ever be told whose it was.
//!
//! So a change is noted before it touches the project, and struck off when it is written
//! down (`begin_change`, `end_change`). Before the next change `finish_changes` brings what
//! is still noted to its end under the name of the person who made it. A file that never
//! arrived in the project is only struck off.
//!
//! Whoever calls these lets one change after the other in (`turn_to_change` in the server), so
//! the note itself needs no lock.
//!
//! The note is `unfinished-<channel>.json` beside the projects. It holds paths, messages and
//! account numbers, no content.

use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Upload,
    Delete,
    /// Only a visit to another branch: there is nothing to bring to its end but the way back.
    Visit,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnfinishedChange {
    pub id: String,
    pub kind: ChangeKind,
    pub path: String,
    pub message: String,
    pub author_id: i64,
    /// SHA-256 of what is uploaded, where it is known.
    #[serde(default)]
    pub sha256: Option<String>,
    /// The branch to go back to, for a change that is made on another one.
    #[serde(default)]
    pub back_to: Option<String>,
    /// It is in the project with this revision, and only has to be written down.
    #[serde(default)]
    pub revision: Option<String>,
}

impl UnfinishedChange {
    pub fn new(kind: ChangeKind, path: &str, message: &str, author_id: i64, sha256: Option<&str>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            kind,
            path: path.into(),
            message: message.into(),
            author_id,
            sha256: sha256.map(str::to_owned),
            back_to: None,
            revision: None,
        }
    }
}

fn file_name(channel_id: i64) -> String {
    format!("unfinished-{channel_id}.json")
}

/// SHA-256 of the whole content, as the server gives it for an upload. Reads the disk.
pub fn sha256_of(mut file: std::fs::File) -> std::io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let (mut hasher, mut part) = (Sha256::new(), vec![0u8; 64 * 1024]);
    loop {
        match file.read(&mut part)? {
            0 => return Ok(hex::encode(hasher.finalize())),
            count => hasher.update(&part[..count]),
        }
    }
}

/// Whether the file has this content.
async fn holds(file: std::fs::File, sha256: String) -> bool {
    tokio::task::spawn_blocking(move || sha256_of(file).is_ok_and(|found| found == sha256)).await.unwrap_or(false)
}

impl LoreService {
    fn unfinished(&self, channel_id: i64) -> Vec<UnfinishedChange> {
        let read = RepoDir::open(&self.config.lore_data_dir).and_then(|dir| dir.open_file(&file_name(channel_id)));
        match read {
            Ok(file) => serde_json::from_reader(std::io::BufReader::new(file)).unwrap_or_else(|error| {
                warn!(channel_id, %error, "the list of unfinished Lore changes cannot be read and begins anew");
                Vec::new()
            }),
            Err(error) => {
                if error.kind() != std::io::ErrorKind::NotFound {
                    warn!(channel_id, %error, "the list of unfinished Lore changes cannot be opened");
                }
                Vec::new()
            }
        }
    }

    fn save_unfinished(&self, channel_id: i64, changes: &[UnfinishedChange]) -> anyhow::Result<()> {
        let dir = RepoDir::open(&self.config.lore_data_dir)?;
        if changes.is_empty() {
            return match dir.remove_file(&file_name(channel_id)) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
                _ => Ok(()),
            };
        }
        dir.write_from(&file_name(channel_id), serde_json::to_vec_pretty(changes)?.as_slice())?;
        Ok(())
    }

    /// Note a change before it touches the project. `branch`: where it goes, when that may be
    /// another branch than the current one. The caller lets one change after the other in.
    pub async fn begin_change(&self, channel_id: i64, mut change: UnfinishedChange, branch: Option<&str>) -> anyhow::Result<()> {
        let repo = self.get_repo(channel_id).await.ok_or_else(|| anyhow::anyhow!("No Lore repo for channel {channel_id}"))?;
        let goes_for_review = repo.auto_branch_on_upload && change.kind == ChangeKind::Upload;
        if branch.is_some() || goes_for_review {
            let _io = self.io_gate.lock().await;
            let current = self.current_branch_name(&repo).await?;
            if goes_for_review || branch != Some(current.as_str()) {
                change.back_to = Some(current);
            }
        }
        let mut changes = self.unfinished(channel_id);
        changes.push(change);
        self.save_unfinished(channel_id, &changes)
    }

    /// The change is in the project, with this revision. When it then cannot be written down,
    /// that is made up for later without looking at the project again.
    pub async fn change_is_in(&self, channel_id: i64, id: &str, revision: &str) {
        let mut changes = self.unfinished(channel_id);
        changes.iter_mut().filter(|change| change.id == id).for_each(|change| change.revision = Some(revision.into()));
        if let Err(error) = self.save_unfinished(channel_id, &changes) {
            warn!(channel_id, %error, "the revision of a Lore change could not be noted");
        }
    }

    /// The change is in the project and written down.
    pub async fn end_change(&self, channel_id: i64, id: &str) {
        let mut changes = self.unfinished(channel_id);
        changes.retain(|change| change.id != id);
        if let Err(error) = self.save_unfinished(channel_id, &changes) {
            warn!(channel_id, %error, "a finished Lore change could not be struck off; it is looked at again before the next one");
        }
    }

    pub(super) fn forget_changes(&self, channel_id: i64) {
        self.forget_waiting(channel_id);
        if let Err(error) = self.save_unfinished(channel_id, &[]) {
            warn!(channel_id, %error, "the list of unfinished changes of a deleted Lore project stays");
        }
    }

    /// Bring to its end what was begun before. Each answer is now in the project, with its
    /// revision (empty when it had been committed already); write it down and call
    /// `end_change`. What the program still refuses stays noted and stops nobody.
    pub async fn finish_changes(&self, channel_id: i64) -> Vec<(UnfinishedChange, String)> {
        let mut changes = self.unfinished(channel_id);
        let Some(repo) = self.get_repo(channel_id).await.filter(|repo| !repo.read_only()) else { return Vec::new() };
        let _io = self.io_gate.lock().await;
        if let Err(error) = self.settle_set(&repo).await {
            warn!(channel_id, %error, "a Lore change of several files cannot be settled yet; what else is unfinished waits for it");
            return Vec::new();
        }
        if changes.is_empty() {
            self.put_back_after(&repo).await;
            return Vec::new();
        }
        let paths: Vec<&str> = changes.iter().map(|change| change.path.as_str()).collect();
        if let Err(error) = self.set_aside_again(&repo, &paths).await {
            warn!(channel_id, %error, "files that wait to be published could not be set aside; unfinished Lore changes stay noted");
            return Vec::new();
        }
        let mut away = false;
        let mut done = Vec::new();
        let mut never_arrived = Vec::new();
        for change in &changes {
            if let Some(revision) = &change.revision {
                done.push((change.clone(), revision.clone()));
                continue;
            }
            if let Some(home) = &change.back_to {
                // It was meant for another branch, for example for a review. When the project is
                // already back on its own one, finishing it here would pass the review by.
                match self.current_branch_name(&repo).await {
                    Ok(current) if current == *home => {
                        if change.kind != ChangeKind::Visit { warn!(channel_id, path = %change.path, author = change.author_id, "a Lore change for another branch was cut off and is given up; it has to be sent again"); }
                        never_arrived.push(change.id.clone());
                        continue;
                    }
                    Ok(_) => {}
                    Err(error) => {
                        warn!(channel_id, %error, "the branch of a Lore project cannot be told");
                        away = true;
                        break;
                    }
                }
            }
            let file = RepoDir::open(&repo.working_tree).and_then(|root| root.open_file(&change.path));
            let arrived = match (change.kind, file) {
                (ChangeKind::Visit, _) => false,
                (ChangeKind::Delete, file) => file.is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound),
                (ChangeKind::Upload, Err(_)) => false,
                (ChangeKind::Upload, Ok(file)) => match change.sha256.clone() {
                    Some(sha256) => holds(file, sha256).await,
                    None => true,
                },
            };
            let revision = if arrived { self.commit_unfinished(&repo, change).await } else { Ok(None) };
            if let Some(branch) = &change.back_to {
                if let Err(error) = self.go_back_to(&repo, branch).await {
                    warn!(channel_id, %error, "could not leave the branch of an unfinished Lore change");
                    away = true;
                    break;
                }
            }
            match revision {
                Ok(Some(revision)) => done.push((change.clone(), revision)),
                Ok(None) => never_arrived.push(change.id.clone()),
                Err(error) => {
                    warn!(channel_id, path = %change.path, %error, "an unfinished Lore change cannot be finished yet");
                }
            }
        }
        if !away {
            self.put_back_after(&repo).await;
        }
        if !never_arrived.is_empty() {
            changes.retain(|change| !never_arrived.contains(&change.id));
            if let Err(error) = self.save_unfinished(channel_id, &changes) {
                warn!(channel_id, %error, "a Lore change that never arrived could not be struck off");
            }
        }
        done
    }

    async fn commit_unfinished(&self, repo: &LoreRepo, change: &UnfinishedChange) -> anyhow::Result<Option<String>> {
        let run = |args: Vec<String>| async move {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            run_lore(&self.config.lore_binary_path, &repo.working_tree, &args, self.config.mode).await
        };
        let message = sanitize_commit_message(&change.message)?;
        sanitize_repo_path(&change.path)?;
        let committed = async {
            run(vec!["stage".into(), change.path.clone()]).await?;
            let output = run(vec!["commit".into(), message]).await?;
            self.push_repo(repo).await?;
            let revision = parse_revision_from_output(&String::from_utf8_lossy(&output.stdout));
            anyhow::ensure!(!revision.hash.is_empty(), "nothing was committed");
            anyhow::Ok(revision.hash)
        }
        .await;
        let revision = match committed {
            Ok(revision) => revision,
            Err(error) => {
                // Nothing to commit: it had come that far already.
                let listed = run(vec!["status".into(), "--scan".into()]).await?;
                let waits = String::from_utf8_lossy(&listed.stdout).lines().filter_map(parse_status_line).any(|(_, path)| path == change.path);
                return if waits { Err(error) } else { Ok(Some(String::new())) };
            }
        };
        if change.kind == ChangeKind::Upload {
            cache_revision_content(&self.config.lore_data_dir, repo.channel_id, &revision, &change.path, &repo.working_tree, None).await;
            note_cached_revision(&self.config.lore_data_dir, repo.channel_id, &revision);
            prune_revcache(&self.config.lore_data_dir, repo.channel_id, self.revcache_keep(), &revision);
        }
        self.etag_cache.forget_file(repo.channel_id, &change.path);
        info!(channel_id = repo.channel_id, path = %change.path, author = change.author_id, %revision, "Finished a Lore change that was cut off");
        Ok(Some(revision))
    }

    /// Under the I/O gate: `work` may leave the branch the project is on. Afterwards the project
    /// is back on it, also after a failure and, by the note, after a stop in the middle.
    pub(super) async fn on_another_branch<T>(&self, repo: &LoreRepo, work: impl std::future::Future<Output = anyhow::Result<T>>) -> anyhow::Result<T> {
        let home = self.current_branch_name(repo).await?;
        self.set_aside(repo, None, true).await?;
        let mut visit = UnfinishedChange::new(ChangeKind::Visit, "", "", 0, None);
        visit.back_to = Some(home.clone());
        let id = visit.id.clone();
        let mut changes = self.unfinished(repo.channel_id);
        changes.push(visit);
        let done = match self.save_unfinished(repo.channel_id, &changes) {
            Ok(()) => work.await,
            Err(error) => Err(error),
        };
        if let Err(error) = self.go_back_to(repo, &home).await {
            // The note stays: the next change begins with the way back.
            done?;
            return Err(error);
        }
        self.end_change(repo.channel_id, &id).await;
        self.put_back_after(repo).await;
        done
    }

    async fn go_back_to(&self, repo: &LoreRepo, branch: &str) -> anyhow::Result<()> {
        if self.current_branch_name(repo).await? != branch {
            // Only here can it be told whether a change of several files was committed.
            self.settle_set(repo).await?;
            run_lore(&self.config.lore_binary_path, &repo.working_tree, &["branch", "switch", branch], self.config.mode).await?;
        }
        Ok(())
    }
}
