//! Files that wait to be published together.
//!
//! A folder that is sent in one go is staged file by file, and one commit takes all of it
//! later (`stage_file`, `commit_staged`). Meanwhile somebody else changes one file, or sends
//! one for review. The program puts everything that is staged into the next commit, whoever
//! staged it, and moves to no other branch while something is staged.
//!
//! So the waiting files are set aside for the length of such a change and staged again after
//! it. Only the mark is taken off; the files stay where they are. Which ones they are is
//! written to `waiting-<channel>.txt` beside the projects first, one path in a line, so a stop
//! in the middle loses nothing: `finish_changes` stages them again.

use super::*;

fn file_name(channel_id: i64) -> String {
    format!("waiting-{channel_id}.txt")
}

/// The files that the next commit would take, out of what `lore status` says.
pub(super) fn staged_files(status: &str) -> Vec<String> {
    status
        .lines()
        .skip_while(|line| line.trim_end() != "Changes staged for commit:")
        .skip(1)
        .map_while(changed_path)
        .filter(|(_, path)| !path.ends_with('/'))
        .map(|(_, path)| path.to_owned())
        .collect()
}

/// `M some file.txt`: a letter, a space and the path, which may hold spaces itself. A folder
/// ends in `/`.
pub(super) fn changed_path(line: &str) -> Option<(&str, &str)> {
    let (mark, path) = line.trim_end().split_once(' ')?;
    (matches!(mark, "A" | "M" | "D" | "R") && !path.is_empty()).then_some((mark, path))
}

impl LoreService {
    async fn lore(&self, repo: &LoreRepo, args: &[&str]) -> anyhow::Result<std::process::Output> {
        run_lore(&self.config.lore_binary_path, &repo.working_tree, args, self.config.mode).await
    }

    fn waiting(&self, channel_id: i64) -> anyhow::Result<Vec<String>> {
        use std::io::Read;
        let mut list = String::new();
        match RepoDir::open(&self.config.lore_data_dir)?.open_file(&file_name(channel_id)) {
            Ok(mut file) => { file.read_to_string(&mut list)?; }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        Ok(list.lines().filter(|line| !line.is_empty()).map(str::to_owned).collect())
    }

    /// Under the I/O gate. Sets aside what waits, apart from `path`: that file is about to be
    /// changed and goes with the change. When the change goes to another branch, coming back
    /// would replace what waits in that file, so then it is refused.
    pub(super) async fn set_aside(&self, repo: &LoreRepo, path: Option<&str>, other_branch: bool) -> anyhow::Result<()> {
        // Left over from a change that was cut off.
        self.settle_set(repo).await?;
        self.put_back(repo).await?;
        let status = self.lore(repo, &["status"]).await?;
        let files = staged_files(&String::from_utf8_lossy(&status.stdout));
        if other_branch && files.iter().any(|file| Some(file.as_str()) == path) {
            return Err(LoreError::WaitsToBePublished.into());
        }
        self.set_these_aside(repo, files, path.as_slice()).await
    }

    /// As `set_aside`, for a change of several files on the branch the project is on. Files of that
    /// change that wait are kept too: they still wait if it doesn't go in, and if it does, staging
    /// them again finds nothing new.
    pub(super) async fn set_aside_all(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        self.put_back(repo).await?;
        let status = self.lore(repo, &["status"]).await?;
        self.set_these_aside(repo, staged_files(&String::from_utf8_lossy(&status.stdout)), &[]).await
    }

    /// Before changes that were cut off are finished, which are on whatever branch.
    pub(super) async fn set_aside_again(&self, repo: &LoreRepo, changed: &[&str]) -> anyhow::Result<()> {
        if !self.waiting(repo.channel_id)?.is_empty() {
            // Cut off after the list was written, and perhaps before the marks were taken off.
            return self.lore(repo, &["unstage", "."]).await.map(|_| ());
        }
        let status = self.lore(repo, &["status"]).await?;
        self.set_these_aside(repo, staged_files(&String::from_utf8_lossy(&status.stdout)), changed).await
    }

    async fn set_these_aside(&self, repo: &LoreRepo, mut files: Vec<String>, changed: &[&str]) -> anyhow::Result<()> {
        files.retain(|file| !changed.contains(&file.as_str()));
        if files.is_empty() { return Ok(()); }
        RepoDir::open(&self.config.lore_data_dir)?.write_from(&file_name(repo.channel_id), files.join("\n").as_bytes())?;
        if let Err(error) = self.lore(repo, &["unstage", "."]).await {
            let _ = self.put_back(repo).await;
            return Err(error);
        }
        Ok(())
    }

    /// Under the I/O gate, on the branch where they were staged.
    pub(super) async fn put_back(&self, repo: &LoreRepo) -> anyhow::Result<()> {
        let files = self.waiting(repo.channel_id)?;
        if files.is_empty() { return Ok(()); }
        let list = std::path::absolute(self.config.lore_data_dir.join(file_name(repo.channel_id)))?;
        if self.lore(repo, &["stage", "--targets", &list.to_string_lossy()]).await.is_err() {
            // One path that is no more stops them all.
            for file in &files {
                let tracked_or_there = RepoDir::open(&repo.working_tree)?.open_file(file).is_ok();
                if let Err(error) = self.lore(repo, &["stage", file]).await {
                    if tracked_or_there { return Err(error); }
                    warn!(channel_id = repo.channel_id, path = %file, "a file that waited to be published is gone");
                }
            }
        }
        RepoDir::open(&self.config.lore_data_dir)?.remove_file(&file_name(repo.channel_id))?;
        Ok(())
    }

    /// After a change, whether it went well or not. What fails here is made up for before the
    /// next change.
    pub(super) async fn put_back_after(&self, repo: &LoreRepo) {
        if let Err(error) = self.put_back(repo).await {
            warn!(channel_id = repo.channel_id, %error, "files that wait to be published could not be staged again yet");
        }
    }

    pub(super) fn forget_waiting(&self, channel_id: i64) {
        if let Err(error) = self.end_set(channel_id) {
            warn!(channel_id, %error, "the note of an unfinished change of a deleted Lore project stays");
        }
        let gone = RepoDir::open(&self.config.lore_data_dir).and_then(|dir| dir.remove_file(&file_name(channel_id)));
        if let Err(error) = gone {
            if error.kind() != std::io::ErrorKind::NotFound {
                warn!(channel_id, %error, "the list of waiting files of a deleted Lore project stays");
            }
        }
    }
}

/// The program found nothing to commit: the file is there already with these bytes.
pub(super) fn nothing_changed(error: &anyhow::Error) -> bool {
    error.to_string().contains("Nothing staged for commit")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_waits_is_read_from_the_program_s_own_words() {
        // From lore 0.8.6.
        let status = "Repository 01a2baca46247b708e94205c0dee9355\nOn branch main revision 1 -> 6d93\nChanges staged for commit:\nM a \nD gone \nA new/ \nA new/x/ö n.txt \nChanges not staged for commit:\nM other\nUntracked files:\nA more\n";
        assert_eq!(staged_files(status), ["a", "gone", "new/x/ö n.txt"]);
        assert!(staged_files("On branch main\nUntracked files:\nA more\n").is_empty());
    }
}
