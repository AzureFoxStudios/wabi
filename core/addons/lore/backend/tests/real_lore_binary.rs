//! Checks against the REAL `lore` program. Never run in CI.
//!
//! Every other Lore test in this repository runs against a shell stand-in
//! that prints fixed answers and keeps no branches or commits. These checks
//! drive `LoreService` against the real program, in a temporary directory, to
//! answer questions the stand-in cannot. See
//! `docs/testing/LORE_REAL_BINARY_CHECKS.md` for what each one is for.
//!
//! They were written without access to the real program and had not been run
//! against it when they were added. A failure is a finding to investigate,
//! not something to weaken until it passes.
//!
//! Run:
//!
//! ```text
//! WABI_LORE_REAL_BINARY=/path/to/lore \
//!   cargo test -p wabi-lore --test real_lore_binary -- --ignored --nocapture --test-threads=1
//! ```
//!
//! Lines starting with `OBSERVED` are the answers. Nothing here touches a
//! real Wabi data directory.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use wabi_lore::{LoreConfig, LoreError, LoreRepoSeed, LoreService};

const CHANNEL: i64 = 4242;
const AUTHOR: i64 = 7;

fn real_binary() -> PathBuf {
    let path = std::env::var_os("WABI_LORE_REAL_BINARY").expect(
        "set WABI_LORE_REAL_BINARY to the real lore program; these checks do not run against a stand-in",
    );
    let path = PathBuf::from(path);
    assert!(path.exists(), "WABI_LORE_REAL_BINARY does not exist: {}", path.display());
    path
}

fn config(data_dir: &Path) -> LoreConfig {
    LoreConfig {
        enabled: true,
        lore_binary_path: real_binary(),
        lore_data_dir: data_dir.to_path_buf(),
        ..Default::default()
    }
}

struct Repo {
    dir: tempfile::TempDir,
    service: Arc<LoreService>,
    tree: PathBuf,
}

impl Repo {
    /// A new repository holding `a.txt` = "v1", committed directly.
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let service = Arc::new(LoreService::new(config(&dir.path().join("lore"))));
        service
            .create_repo(CHANNEL, AUTHOR, "real-binary-check")
            .await
            .expect("create_repo against the real lore program");
        let tree = service.repo_working_tree(CHANNEL).await.unwrap();
        let repo = Self { dir, service, tree };
        repo.upload("a.txt", b"v1", "first file")
            .await
            .expect("first direct upload");
        repo
    }

    fn source(&self, bytes: &[u8]) -> PathBuf {
        let path = self.dir.path().join(format!("src-{}", uuid::Uuid::new_v4().simple()));
        std::fs::write(&path, bytes).unwrap();
        path
    }

    async fn upload(
        &self,
        repo_path: &str,
        bytes: &[u8],
        message: &str,
    ) -> anyhow::Result<wabi_lore::LoreUploadResult> {
        let source = self.source(bytes);
        self.service
            .upload_file(CHANNEL, source.to_str().unwrap(), repo_path, message, AUTHOR)
            .await
    }

    async fn promote(
        &self,
        repo_path: &str,
        bytes: &[u8],
        branch: &str,
        review_branch: Option<&str>,
    ) -> anyhow::Result<wabi_lore::LoreUploadResult> {
        let source = self.source(bytes);
        self.service
            .promote_file(
                CHANNEL,
                source.to_str().unwrap(),
                repo_path,
                "promote check",
                AUTHOR,
                branch,
                review_branch,
            )
            .await
    }

    fn read(&self, repo_path: &str) -> Option<Vec<u8>> {
        std::fs::read(self.tree.join(repo_path)).ok()
    }

    async fn branches(&self) -> Vec<String> {
        self.service
            .list_branches(CHANNEL)
            .await
            .expect("list_branches")
            .into_iter()
            .map(|b| if b.is_current { format!("*{}", b.name) } else { b.name })
            .collect()
    }

    async fn current_branch(&self) -> String {
        self.service
            .list_branches(CHANNEL)
            .await
            .expect("list_branches")
            .into_iter()
            .find(|b| b.is_current)
            .map(|b| b.name)
            .expect("the real program must report a current branch")
    }

    async fn status(&self) -> String {
        match self.service.status(CHANNEL).await {
            Ok(text) => text,
            Err(error) => format!("status failed: {error}"),
        }
    }
}

/// Q3. What does a new repository call its first branch? The promote handler
/// and `set_binding` default to the literal `main`.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn q3_first_branch_name_and_direct_promote_to_main() {
    let repo = Repo::new().await;
    let first = repo.current_branch().await;
    println!("OBSERVED q3: first branch of a new repository is {first:?}");
    println!("OBSERVED q3: branch list {:?}", repo.branches().await);

    // What the handler does when no branch is given: a direct promote to "main".
    let result = repo.promote("direct.txt", b"direct", "main", None).await;
    match &result {
        Ok(done) => println!(
            "OBSERVED q3: direct promote to \"main\" succeeded (pending_review={}, branch now {:?})",
            done.pending_review,
            repo.current_branch().await
        ),
        Err(error) => println!("OBSERVED q3: direct promote to \"main\" FAILED: {error:#}"),
    }
    assert_eq!(
        first, "main",
        "the default branch literal in api/lore.rs is \"main\"; a different first branch makes a default promote fail"
    );
    result.expect("a direct promote to the default branch must work");
    assert_eq!(repo.read("direct.txt").as_deref(), Some(&b"direct"[..]));
    assert_eq!(repo.current_branch().await, first);
}

/// Q1. An upload that goes to a review branch must leave the mainline's files
/// and branch exactly as they were. This is what Task 4.1 and Task 4.8b rely
/// on for members without `lore.commit`.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn q1_review_branch_upload_leaves_the_mainline_untouched() {
    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;

    // Change an existing file on a review branch.
    let changed = repo
        .promote("a.txt", b"v2 for review", "", Some("uploads/check-change"))
        .await
        .expect("review-branch promote of an existing file");
    println!(
        "OBSERVED q1: changed file: pending_review={} review_branch={:?} revision={}",
        changed.pending_review, changed.review_branch, changed.revision.hash
    );
    println!("OBSERVED q1: branches after {:?}", repo.branches().await);
    println!(
        "OBSERVED q1: mainline a.txt is {:?}",
        repo.read("a.txt").map(|b| String::from_utf8_lossy(&b).into_owned())
    );
    assert!(changed.pending_review);
    assert_eq!(changed.review_branch.as_deref(), Some("uploads/check-change"));
    assert_eq!(repo.current_branch().await, mainline, "working tree left on the review branch");
    assert_eq!(
        repo.read("a.txt").as_deref(),
        Some(&b"v1"[..]),
        "the review upload changed the mainline's working tree"
    );

    // Add a new file on a review branch.
    repo.promote("new.txt", b"new for review", "", Some("uploads/check-new"))
        .await
        .expect("review-branch promote of a new file");
    println!("OBSERVED q1: mainline has new.txt: {}", repo.read("new.txt").is_some());
    println!("OBSERVED q1: status after both\n{}", repo.status().await);
    assert_eq!(repo.current_branch().await, mainline);
    assert!(
        repo.read("new.txt").is_none(),
        "a file uploaded for review is present in the mainline's working tree"
    );

    // A later direct commit on the mainline must not carry the review bytes.
    repo.upload("b.txt", b"direct", "direct after reviews")
        .await
        .expect("direct upload after review uploads");
    assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v1"[..]));
    assert!(repo.read("new.txt").is_none());
    assert_eq!(repo.current_branch().await, mainline);
}

/// Approving a review branch puts its bytes on the mainline. Never checked
/// against the real program before.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn approving_a_review_branch_lands_its_bytes_on_the_mainline() {
    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;
    repo.promote("a.txt", b"v2 approved", "", Some("uploads/check-approve"))
        .await
        .expect("review-branch promote");
    assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v1"[..]));

    let approved = repo.service.approve_review_branch(CHANNEL, "uploads/check-approve").await;
    match &approved {
        Ok(revision) => println!("OBSERVED approve: merged as revision {}", revision.hash),
        Err(error) => println!("OBSERVED approve: FAILED: {error:#}"),
    }
    println!("OBSERVED approve: branches after {:?}", repo.branches().await);
    approved.expect("approve_review_branch");
    assert_eq!(repo.current_branch().await, mainline);
    assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v2 approved"[..]));
}

/// Q2. Does a staged, uncommitted file follow a branch switch? If it does, a
/// promote that fails after staging leaves that file on the mainline, and a
/// retry reports a collision. Observation only: the right behaviour is not
/// decided yet.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn q2_observe_a_staged_file_across_a_branch_switch() {
    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;

    repo.service
        .create_branch(CHANNEL, "probe-staged", None)
        .await
        .expect("create_branch");
    repo.service
        .switch_branch(CHANNEL, "probe-staged")
        .await
        .expect("switch to the probe branch");
    let source = repo.source(b"staged, never committed");
    let staged = repo
        .service
        .stage_file(CHANNEL, source.to_str().unwrap(), "staged.txt")
        .await;
    println!("OBSERVED q2: stage on the probe branch: {:?}", staged.as_ref().map(|f| &f.path).map_err(|e| e.to_string()));
    println!("OBSERVED q2: status on the probe branch\n{}", repo.status().await);

    let back = repo.service.switch_branch(CHANNEL, &mainline).await;
    println!("OBSERVED q2: switch back to {mainline:?}: {:?}", back.as_ref().map_err(|e| e.to_string()));
    println!("OBSERVED q2: current branch {:?}", repo.current_branch().await);
    println!(
        "OBSERVED q2: staged.txt present in the tree after switching back: {}",
        repo.read("staged.txt").is_some()
    );
    println!("OBSERVED q2: status after switching back\n{}", repo.status().await);

    // The retry: the same path uploaded directly on the mainline.
    let retry = repo.upload("staged.txt", b"retry", "retry after a failed promote").await;
    println!(
        "OBSERVED q2: direct upload of the same path afterwards: {:?}",
        retry.as_ref().map(|r| r.revision.hash.clone()).map_err(|e| format!("{e:#}"))
    );

    // What a direct commit of another file does with the leftover.
    let other = repo.upload("other.txt", b"other", "unrelated direct commit").await;
    println!(
        "OBSERVED q2: unrelated direct upload afterwards: {:?}",
        other.as_ref().map(|r| r.revision.hash.clone()).map_err(|e| format!("{e:#}"))
    );
    println!("OBSERVED q2: final status\n{}", repo.status().await);
}

/// Q5. If the server stops while the tree is on a review branch, nothing puts
/// it back at startup. Where does the next direct upload land? Observation
/// only: this is a known gap, and the check shows how the real program
/// behaves in it.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn q5_observe_a_restart_while_on_a_review_branch() {
    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;
    repo.service
        .create_branch(CHANNEL, "uploads/left-behind", None)
        .await
        .expect("create_branch");
    repo.service
        .switch_branch(CHANNEL, "uploads/left-behind")
        .await
        .expect("switch_branch");

    // "Restart": a new service over the same data directory.
    let restarted = LoreService::new(config(&repo.dir.path().join("lore")));
    restarted
        .load_existing_repos(vec![LoreRepoSeed {
            channel_id: CHANNEL,
            repo_name: "real-binary-check".into(),
            lore_server_url: String::new(),
            created_by: AUTHOR,
            created_at_micros: 0,
        }])
        .await;
    let current = restarted
        .list_branches(CHANNEL)
        .await
        .map(|all| all.into_iter().find(|b| b.is_current).map(|b| b.name));
    println!("OBSERVED q5: current branch after restart: {:?}", current.map_err(|e| format!("{e:#}")));

    let source = repo.source(b"uploaded after restart");
    let upload = restarted
        .upload_file(CHANNEL, source.to_str().unwrap(), "after-restart.txt", "direct upload", AUTHOR)
        .await;
    println!(
        "OBSERVED q5: direct upload after restart: {:?}",
        upload.as_ref().map(|r| (r.pending_review, r.revision.hash.clone())).map_err(|e| format!("{e:#}"))
    );
    let back = restarted.switch_branch(CHANNEL, &mainline).await;
    println!("OBSERVED q5: switch back to {mainline:?}: {:?}", back.map_err(|e| format!("{e:#}")));
    println!(
        "OBSERVED q5: after-restart.txt is on the mainline: {} (false means the upload landed on the left-behind branch)",
        repo.read("after-restart.txt").is_some()
    );
}

/// Q6. Someone with `lore.commit` has staged a batch on the mainline and not
/// sealed it yet. A member without `lore.commit` then uploads, which goes to a
/// review branch. Does the real program sweep the staged file into the review
/// commit, refuse the branch switch, or keep the two apart? Observation only.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn q6_observe_a_review_upload_during_a_staged_batch() {
    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;
    let source = repo.source(b"batch file, staged and not sealed");
    repo.service
        .stage_file(CHANNEL, source.to_str().unwrap(), "batch-a.txt")
        .await
        .expect("stage_file on the mainline");
    println!("OBSERVED q6: status with the batch staged\n{}", repo.status().await);

    let review = repo.promote("b.txt", b"for review", "", Some("uploads/check-batch")).await;
    println!(
        "OBSERVED q6: review upload during the batch: {:?}",
        review.as_ref().map(|r| (r.pending_review, r.revision.hash.clone())).map_err(|e| format!("{e:#}"))
    );
    println!("OBSERVED q6: current branch afterwards {:?} (mainline is {mainline:?})", repo.current_branch().await);
    println!(
        "OBSERVED q6: in the tree afterwards: batch-a.txt={} b.txt={}",
        repo.read("batch-a.txt").is_some(),
        repo.read("b.txt").is_some()
    );
    println!("OBSERVED q6: status afterwards\n{}", repo.status().await);

    // Seal the batch the way POST /snapshot does, and see what it holds.
    let sealed = repo.service.commit_staged(CHANNEL, "seal the batch", AUTHOR).await;
    println!(
        "OBSERVED q6: sealing the batch afterwards: {:?}",
        sealed.as_ref().map(|r| r.hash.clone()).map_err(|e| format!("{e:#}"))
    );
    println!(
        "OBSERVED q6: after sealing: batch-a.txt={} b.txt={} (b.txt on the mainline would mean the review bytes leaked)",
        repo.read("batch-a.txt").is_some(),
        repo.read("b.txt").is_some()
    );
}

/// Q7. When the lore program changes a working-tree file on a branch switch,
/// does it write the file in place or replace it? Range downloads (Task 4.3)
/// read from an open handle after the service's gate is released. With a
/// program that replaces files the handle keeps the old bytes; with one that
/// writes in place a reader can see the other branch's bytes. Observation
/// only.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn q7_observe_how_a_branch_switch_changes_an_open_file() {
    use std::io::{Read, Seek, SeekFrom};

    fn identity(path: &Path) -> String {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            match std::fs::metadata(path) {
                Ok(meta) => format!("inode {} size {}", meta.ino(), meta.len()),
                Err(error) => format!("unreadable: {error}"),
            }
        }
        #[cfg(not(unix))]
        {
            match std::fs::metadata(path) {
                Ok(meta) => format!("size {} modified {:?}", meta.len(), meta.modified().ok()),
                Err(error) => format!("unreadable: {error}"),
            }
        }
    }
    fn read_all(handle: &mut std::fs::File) -> String {
        let mut bytes = Vec::new();
        match handle.seek(SeekFrom::Start(0)).and_then(|_| handle.read_to_end(&mut bytes)) {
            Ok(_) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(error) => format!("read failed: {error}"),
        }
    }

    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;
    repo.promote(
        "a.txt",
        b"v2 on the review branch, and longer than v1",
        "",
        Some("uploads/check-inplace"),
    )
    .await
    .expect("review-branch promote");
    assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v1"[..]));

    let path = repo.tree.join("a.txt");
    let mut handle = std::fs::File::open(&path).expect("open a.txt on the mainline");
    println!("OBSERVED q7: before the switch: path is {}, handle reads {:?}", identity(&path), read_all(&mut handle));

    repo.service
        .switch_branch(CHANNEL, "uploads/check-inplace")
        .await
        .expect("switch to the review branch");
    println!(
        "OBSERVED q7: on the review branch: path is {}, path reads {:?}",
        identity(&path),
        repo.read("a.txt").map(|b| String::from_utf8_lossy(&b).into_owned())
    );
    println!(
        "OBSERVED q7: the handle opened BEFORE the switch now reads {:?} (still \"v1\" means the program replaced the file; anything else means it wrote in place)",
        read_all(&mut handle)
    );

    repo.service
        .switch_branch(CHANNEL, &mainline)
        .await
        .expect("switch back");
    println!(
        "OBSERVED q7: back on the mainline: path is {}, the old handle reads {:?}",
        identity(&path),
        read_all(&mut handle)
    );
}

/// Basic operations the stand-in only pretends to do: delete, a second
/// revision of one path, and the health check.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn basic_direct_operations_work() {
    let repo = Repo::new().await;
    let health = repo.service.health_check().await;
    println!("OBSERVED basic: health_check: {:?}", health.as_ref().map_err(|e| format!("{e:#}")));

    let first = repo.upload("notes/n.txt", b"one", "one").await.expect("upload one");
    let second = repo.upload("notes/n.txt", b"two", "two").await.expect("upload two");
    println!(
        "OBSERVED basic: revisions {} then {} (numbers {} and {})",
        first.revision.hash, second.revision.hash, first.revision.revision_number, second.revision.revision_number
    );
    assert_ne!(first.revision.hash, second.revision.hash);
    assert_eq!(repo.read("notes/n.txt").as_deref(), Some(&b"two"[..]));

    // The same bytes again: does the real program refuse an empty commit?
    let same = repo.upload("notes/n.txt", b"two", "same bytes").await;
    println!(
        "OBSERVED basic: uploading identical bytes again: {:?}",
        same.as_ref().map(|r| r.revision.hash.clone()).map_err(|e| format!("{e:#}"))
    );

    repo.service
        .delete_file(CHANNEL, "notes/n.txt", "delete check")
        .await
        .expect("delete_file");
    assert!(repo.read("notes/n.txt").is_none(), "deleted file is still in the working tree");
    println!("OBSERVED basic: status at the end\n{}", repo.status().await);
}

/// What waits to be published stays that, whatever others do meanwhile (`src/waiting.rs`).
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn files_that_wait_are_not_taken_along_and_stop_nobody() {
    let repo = Repo::new().await;
    let mainline = repo.current_branch().await;
    for (name, held) in [("batch one.txt", &b"1"[..]), ("folder/ö two.txt", b"2"), ("a.txt", b"v2, waits")] {
        let source = repo.source(held);
        repo.service.stage_file(CHANNEL, source.to_str().unwrap(), name).await.unwrap();
    }
    let waits = || async {
        let status = repo.status().await;
        let staged = status.split("Changes staged for commit:").nth(1).unwrap_or_else(|| panic!("{status}")).to_owned();
        for name in ["batch one.txt", "folder/ö two.txt", "a.txt"] { assert!(staged.contains(name), "{name} still waits: {status}"); }
        assert_eq!(repo.current_branch().await, mainline);
        assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v2, waits"[..]));
    };

    // Somebody changes another file, sends one for review, deletes one and makes a branch.
    repo.upload("other.txt", b"mine", "only mine").await.unwrap();
    waits().await;
    let review = repo.promote("b.txt", b"for review", "", Some("uploads/check-batch")).await.unwrap();
    assert!(review.pending_review && repo.read("b.txt").is_none());
    waits().await;
    repo.service.delete_file(CHANNEL, "other.txt", "away").await.unwrap();
    waits().await;
    repo.service.create_branch(CHANNEL, "feature", None).await.unwrap();
    waits().await;
    repo.service.approve_review_branch(CHANNEL, "uploads/check-batch").await.unwrap();
    assert_eq!(repo.read("b.txt").as_deref(), Some(&b"for review"[..]));
    waits().await;

    // The file that waits itself cannot go for review: coming back would replace it.
    let refused = repo.promote("a.txt", b"v3", "", Some("uploads/check-same")).await.unwrap_err();
    assert!(matches!(wabi_lore::LoreError::find(&refused), Some(wabi_lore::LoreError::WaitsToBePublished)), "{refused:#}");
    assert!(!repo.branches().await.iter().any(|name| name.contains("check-same")));
    waits().await;

    let sealed = repo.service.commit_staged(CHANNEL, "the batch", AUTHOR).await.unwrap();
    assert!(!sealed.hash.is_empty());
    assert!(!repo.status().await.contains("staged for commit"));
}

#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn the_same_bytes_again_are_no_error_and_no_revision() {
    let repo = Repo::new().await;
    let first = repo.upload("a.txt", b"v2", "second").await.unwrap();
    let again = repo.upload("a.txt", b"v2", "again").await.unwrap();
    assert_eq!((again.unchanged, &again.revision.hash), (true, &first.revision.hash));
    let review = repo.promote("a.txt", b"v2", "", Some("uploads/same")).await.unwrap();
    assert!(review.unchanged && !review.pending_review);
    assert_eq!(repo.branches().await, ["Local branches:", "*main"]);
    repo.service.set_auto_branch_on_upload(CHANNEL, true).await.unwrap();
    let review = repo.upload("a.txt", b"v2", "again").await.unwrap();
    assert!(review.unchanged && !review.pending_review && review.review_branch.is_none());
    assert_eq!(repo.branches().await, ["Local branches:", "*main"]);
}

/// The server is ended by force at each step of an upload that goes for review, while other
/// files wait. The next start brings the project back to its own branch and loses nothing.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn a_stop_during_a_review_upload_leaves_the_project_on_its_own_branch() {
    for step in 0..4 {
        let repo = Repo::new().await;
        let source = repo.source(b"batch");
        repo.service.stage_file(CHANNEL, source.to_str().unwrap(), "batch file.txt").await.unwrap();
        repo.service.set_auto_branch_on_upload(CHANNEL, true).await.unwrap();
        let sha256 = wabi_lore::etag_for_bytes(b"for review");
        let change = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Upload, "my file.txt", "review", AUTHOR, Some(&sha256));
        repo.service.begin_change(CHANNEL, change, None).await.unwrap();
        // By hand what the upload does until the stop.
        let lore = |args: &[&str]| {
            let done = std::process::Command::new(real_binary()).current_dir(&repo.tree).args(["--offline", "--local"]).args(args).output().unwrap();
            assert!(done.status.success(), "{args:?} {}", String::from_utf8_lossy(&done.stderr));
        };
        std::fs::write(repo.dir.path().join("lore").join(format!("waiting-{CHANNEL}.txt")), "batch file.txt").unwrap();
        lore(&["unstage", "."]);
        lore(&["branch", "create", "uploads/cut-off"]);
        if step > 0 { std::fs::write(repo.tree.join("my file.txt"), "for review").unwrap(); }
        if step > 1 { lore(&["stage", "my file.txt"]); }
        if step > 2 { lore(&["commit", "review"]); }

        let restarted = LoreService::new(config(&repo.dir.path().join("lore")));
        restarted.load_existing_repos(vec![LoreRepoSeed {
            channel_id: CHANNEL, repo_name: "real-binary-check".into(), lore_server_url: String::new(), created_by: AUTHOR, created_at_micros: 0,
        }]).await;
        let finished = restarted.finish_changes(CHANNEL).await;
        assert_eq!(finished.len(), usize::from(step > 0), "step {step}");
        assert_eq!(repo.current_branch().await, "main", "step {step}");
        assert!(repo.read("my file.txt").is_none(), "step {step}: it waits for review and is not in the project");
        let status = repo.status().await;
        assert!(status.contains("Changes staged for commit:") && status.contains("batch file.txt"), "step {step}: {status}");
        if step > 0 {
            restarted.approve_review_branch(CHANNEL, "uploads/cut-off").await.unwrap();
            assert_eq!(repo.read("my file.txt").as_deref(), Some(&b"for review"[..]), "step {step}");
        }
    }
}

/// The same for a stop while a branch is made.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn a_new_branch_leaves_the_project_where_it_is() {
    let repo = Repo::new().await;
    repo.service.create_branch(CHANNEL, "feature", None).await.unwrap();
    assert_eq!(repo.branches().await, ["Local branches:", "*main", "feature"]);
    assert!(repo.service.create_branch(CHANNEL, "feature", None).await.is_err());
    assert_eq!(repo.current_branch().await, "main");
    repo.upload("c.txt", b"on main", "c").await.unwrap();
    repo.promote("d.txt", b"on feature", "feature", None).await.unwrap();
    assert!(repo.read("c.txt").is_some() && repo.read("d.txt").is_none());
}

/// Until 28 December 2026 this answered nothing, whatever had changed.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn a_difference_shows_the_lines_that_changed() {
    let repo = Repo::new().await;
    let revision = |uploaded: anyhow::Result<wabi_lore::LoreUploadResult>| uploaded.unwrap().revision.hash;
    let first = revision(repo.upload("beds/north bed.md", b"Tomatoes.\nHerbs.\n", "one").await);
    let other = revision(repo.upload("b.txt", b"other", "two").await);
    let last = revision(repo.upload("beds/north bed.md", b"Beans.\nHerbs.\n", "three").await);
    let diff = |from: String, to: String| { let service = repo.service.clone(); async move { service.file_diff(CHANNEL, "beds/north bed.md", &from, &to).await } };
    let changed = diff(first.clone(), last.clone()).await.unwrap();
    assert!(changed.contains("@@") && changed.contains("\n-Tomatoes.\n") && changed.contains("\n+Beans.\n") && changed.contains("\n Herbs."), "{changed}");
    assert_eq!(diff(first, other).await.unwrap().trim(), "");
    assert!(diff("0".repeat(63) + "1", last).await.is_err(), "an unknown revision is not \"no differences\"");
}

fn set(repo: &Repo, files: &[(&str, &[u8])], removals: &[&str], branch: Option<&str>) -> wabi_lore::ChangeSet {
    wabi_lore::ChangeSet {
        files: files.iter().map(|(path, bytes)| wabi_lore::SetFile { path: path.to_string(), source: repo.source(bytes), sha256: wabi_lore::etag_for_bytes(bytes) }).collect(),
        removals: removals.iter().map(|path| path.to_string()).collect(),
        expected: Default::default(),
        message: "several files".into(),
        author_id: AUTHOR,
        branch: branch.map(str::to_owned),
    }
}

/// Several files as one change: the program stages a list with new, changed and removed files,
/// a review branch leaves the mainline alone, and a refused change leaves no trace.
#[tokio::test]
#[ignore = "needs the real lore program: set WABI_LORE_REAL_BINARY"]
async fn several_files_as_one_change() {
    let repo = Repo::new().await;
    let make = async |files: &[(&str, &[u8])], removals: &[&str], branch: Option<&str>| {
        let made = repo.service.change_set(CHANNEL, set(&repo, files, removals, branch)).await;
        if made.is_ok() { repo.service.end_set(CHANNEL).unwrap(); }
        made
    };
    make(&[("dir/b.txt", b"b1"), ("ö n.txt", b"n1")], &[], None).await.expect("new files");
    let before = repo.service.file_history(CHANNEL, "").await.unwrap().len();
    let made = make(&[("a.txt", b"v2"), ("new/deep/c.txt", b"c1")], &["dir/b.txt"], None).await.expect("new, changed, removed");
    assert_eq!(repo.service.file_history(CHANNEL, "").await.unwrap().len(), before + 1);
    println!("OBSERVED sets: status after a change\n{}", repo.status().await);
    assert!(!made.unchanged);
    for (files, removals) in [(&[("a.txt", b"v9".as_slice())][..], &["never.txt"][..]), (&[("a.txt", b"v9".as_slice()), ("new", b"a file now".as_slice())][..], &["new/deep/c.txt"][..])] {
        let refused = make(files, removals, None).await.expect_err("a path nobody knows; a file where a folder is");
        assert!(matches!(LoreError::find(&refused), Some(LoreError::CannotRecord(_))), "{refused:#}");
        assert_eq!((repo.read("a.txt").as_deref(), repo.read("new/deep/c.txt").as_deref()), (Some(&b"v2"[..]), Some(&b"c1"[..])));
    }
    println!("OBSERVED sets: status after two refused changes\n{}", repo.status().await);
    assert!(make(&[("a.txt", b"v2")], &[], None).await.unwrap().unchanged);
    println!("OBSERVED sets: a file where a folder was emptied before: {:?}\n{}", make(&[("dir", b"a file now")], &[], None).await, repo.status().await);

    for (round, words) in [b"v3", b"v4"].into_iter().enumerate() {
        // An empty file in a folder of its own: `lore reset` stumbled over one on 30 December.
        make(&[("a.txt", words), ("only-there.txt", words), ("only/there/empty.txt", b"")], &["ö n.txt"][round..], Some("uploads/an-idea")).await.expect("for review");
        assert_eq!(repo.current_branch().await, "main");
        assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v2"[..]));
        assert_eq!(repo.read("ö n.txt").as_deref(), Some(&b"n1"[..]));
        assert_eq!(repo.read("only-there.txt"), None);
    }
    println!("OBSERVED sets: status after a review change\n{}", repo.status().await);
    let direct = repo.upload("beside.txt", b"x", "another change").await.expect("a change afterwards");
    assert!(!direct.pending_review);

    repo.service.reject_review_branch(CHANNEL, "uploads/an-idea").await.expect("put the branch away");
    println!("OBSERVED sets: the name of a branch that was put away, again: {:?}", make(&[("a.txt", b"v5")], &[], Some("uploads/an-idea")).await.map(|made| made.revision).map_err(|error| format!("{error:#}")));
    assert_eq!(repo.current_branch().await, "main");
    assert_eq!(repo.read("a.txt").as_deref(), Some(&b"v2"[..]));
}
