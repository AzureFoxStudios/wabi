//! `.wabiignore` filtering for Lore repos.
//!
//! Since Lore 0.8.6 has no ignore support (EpicGames/lore#118 is open),
//! we filter at the Wabi layer using the `ignore` crate (ripgrep's) for
//! correct gitignore semantics — negation, directory-only patterns,
//! root-anchored vs anywhere, last-match-wins.
//!
//! This is accident prevention, not a security boundary. Direct `lore` CLI
//! bypasses it; that's acceptable (members are trusted).

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use crate::confined_fs::{InternalFile, RepoDir};

/// Thread-safe lazy-loaded filter for a repo.
///
/// Loads `.wabiignore` from the working tree root on first use,
/// caches the built matcher, and re-checks mtime on subsequent
/// calls to pick up edits.
#[derive(Debug, Clone)]
pub struct LazyRepoFilter {
    working_tree: PathBuf,
    cache: Arc<RwLock<Option<(Arc<Gitignore>, u64)>>>,
}

/// The patterns of one repo as they are now. Checking many paths takes one of
/// these: [`LazyRepoFilter::is_ignored`] looks at the ignore file every time.
pub struct RepoFilter(Arc<Gitignore>);

impl RepoFilter {
    pub fn is_ignored(&self, rel_path: &str) -> bool {
        self.0.matched_path_or_any_parents(Path::new(rel_path), false).is_ignore()
    }

    /// Everything below this directory is ignored, so nobody has to look
    /// inside. Not certain, and then false, when a pattern brings files back
    /// (`!keep.txt`): it may name one further down.
    pub fn hides_directory(&self, rel_path: &str) -> bool {
        self.0.num_whitelists() == 0 && self.0.matched(Path::new(rel_path), true).is_ignore()
    }
}

impl LazyRepoFilter {
    pub fn new(working_tree: PathBuf) -> Self {
        Self {
            working_tree,
            cache: Arc::new(RwLock::new(None)),
        }
    }

    /// The patterns as the ignore file has them now.
    pub fn now(&self) -> RepoFilter {
        RepoFilter(self.load().0)
    }

    /// Check if a relative path is ignored.
    pub fn is_ignored(&self, rel_path: &str) -> bool {
        self.now().is_ignored(rel_path)
    }

    /// Filter a list of paths, returning only allowed ones.
    pub fn allowed<'a>(&self, paths: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
        let filter = self.now();
        paths.into_iter().filter(|path| !filter.is_ignored(path)).collect()
    }

    /// Load or rebuild the matcher, checking mtime for staleness.
    fn load(&self) -> (Arc<Gitignore>, u64) {
        {
            let cache = self.cache.read().unwrap();
            if let Some((ref matcher, cached_mtime)) = *cache {
                if let Ok(metadata) = RepoDir::open(&self.working_tree)
                    .and_then(|root| root.open_internal(InternalFile::WabiIgnore))
                    .and_then(|file| file.metadata()) {
                    if let Ok(modified) = metadata.modified() {
                        if let Ok(duration) =
                            modified.duration_since(std::time::SystemTime::UNIX_EPOCH)
                        {
                            let current_mtime = duration.as_secs();
                            if current_mtime != cached_mtime {
                                // File changed — drop read lock and rebuild
                                drop(cache);
                                return self.rebuild();
                            }
                        }
                    }
                }
                return (matcher.clone(), cached_mtime);
            }
        }
        self.rebuild()
    }

    fn rebuild(&self) -> (Arc<Gitignore>, u64) {
        let wabiignore = self.working_tree.join(".wabiignore");
        let (matcher, mtime) = if wabiignore.exists() {
            Self::build_from_file(&wabiignore)
        } else {
            Self::build_from_defaults()
        };
        let matcher = Arc::new(matcher);
        let mut cache = self.cache.write().unwrap();
        *cache = Some((matcher.clone(), mtime));
        (matcher, mtime)
    }

    fn build_from_file(path: &Path) -> (Gitignore, u64) {
        let mut builder = GitignoreBuilder::new(path.parent().unwrap_or_else(|| Path::new("")));
        let opened = path.parent().and_then(|parent| RepoDir::open(parent).ok())
            .and_then(|root| root.open_internal(InternalFile::WabiIgnore).ok());
        let mtime = opened.as_ref().and_then(|file| file.metadata().ok())
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_secs()).unwrap_or(0);
        if let Some(mut opened) = opened {
            use std::io::Read;
            let mut contents = String::new();
            if opened.read_to_string(&mut contents).is_err() { return Self::build_from_defaults(); }
            for line in contents.lines() {
                let trimmed = line.trim();
                if !trimmed.is_empty() && !trimmed.starts_with('#') {
                    builder.add_line(None, trimmed).ok();
                }
            }
        }
        let matcher = builder.build().unwrap_or_else(|_| {
            // Fallback: empty matcher (ignores nothing)
            GitignoreBuilder::new(Path::new(""))
                .build()
                .expect("empty builder should build")
        });
        (matcher, mtime)
    }

    fn build_from_defaults() -> (Gitignore, u64) {
        let mut builder = GitignoreBuilder::new(Path::new(""));
        for pattern in Self::default_patterns() {
            builder.add_line(None, pattern).ok();
        }
        let matcher = builder.build().unwrap_or_else(|_| {
            GitignoreBuilder::new(Path::new(""))
                .build()
                .expect("empty builder should build")
        });
        (matcher, 0)
    }

    /// Default ignore patterns — applied when no `.wabiignore` exists.
    pub fn default_patterns() -> Vec<&'static str> {
        vec![
            "node_modules/",
            "target/",
            "build/",
            "dist/",
            ".env",
            "*.key",
            "*.pem",
            ".DS_Store",
            ".lore/",
            "Intermediate/",
            "Saved/",
            "DerivedDataCache/",
            "Binaries/",
        ]
    }

    /// Generate the default ignore file content.
    pub fn default_ignore_content() -> String {
        Self::default_patterns().join("\n") + "\n"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn defaults_when_no_wabiignore() {
        let dir = TempDir::new().unwrap();
        let filter = LazyRepoFilter::new(dir.path().to_path_buf());
        assert!(filter.is_ignored("node_modules/index.js"));
        assert!(filter.is_ignored("target/debug/main"));
        assert!(filter.is_ignored(".env"));
        assert!(!filter.is_ignored("src/main.rs"));
        assert!(!filter.is_ignored("Cargo.toml"));
    }

    #[test]
    fn loads_custom_wabiignore() {
        let dir = TempDir::new().unwrap();
        let ignore_file = dir.path().join(".wabiignore");
        fs::write(&ignore_file, "*.log\n!important.log\nbuild/\n").unwrap();
        let filter = LazyRepoFilter::new(dir.path().to_path_buf());
        assert!(filter.is_ignored("app.log"));
        assert!(!filter.is_ignored("important.log"));
        assert!(filter.is_ignored("build/output.js"));
        assert!(!filter.is_ignored("src/main.rs"));
    }

    #[test]
    fn allowed_filters_list() {
        let dir = TempDir::new().unwrap();
        let filter = LazyRepoFilter::new(dir.path().to_path_buf());
        let paths = vec!["src/main.rs", "node_modules/index.js", "Cargo.toml", ".env"];
        let allowed = filter.allowed(paths);
        assert_eq!(allowed, vec!["src/main.rs", "Cargo.toml"]);
    }

    #[test]
    fn a_folder_is_skipped_only_when_nothing_in_it_can_come_back() {
        let dir = TempDir::new().unwrap();
        let filter = LazyRepoFilter::new(dir.path().to_path_buf()).now();
        assert!(filter.hides_directory("node_modules"));
        assert!(filter.hides_directory("app/target"));
        assert!(!filter.hides_directory("src"));

        fs::write(dir.path().join(".wabiignore"), "logs/\n/old\n").unwrap();
        let filter = LazyRepoFilter::new(dir.path().to_path_buf()).now();
        assert!(filter.hides_directory("logs"));
        assert!(filter.hides_directory("old"));
        assert!(!filter.hides_directory("src/old"));

        fs::write(dir.path().join(".wabiignore"), "logs/\n!logs/keep.txt\n").unwrap();
        let filter = LazyRepoFilter::new(dir.path().to_path_buf()).now();
        assert!(!filter.hides_directory("logs"), "keep.txt would never be looked at");
    }

    #[test]
    fn default_patterns_include_common_footguns() {
        let patterns = LazyRepoFilter::default_patterns();
        assert!(patterns.contains(&"node_modules/"));
        assert!(patterns.contains(&"target/"));
        assert!(patterns.contains(&".env"));
        assert!(patterns.contains(&"*.key"));
    }
}
