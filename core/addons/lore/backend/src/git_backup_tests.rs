use super::*;
use crate::{LoreConfig, LoreRepo, LoreRepoId};
use axum::{body::Body, extract::Request, http::StatusCode, response::Response, Router};
use std::sync::Arc;

const TOKEN: &str = "made-up-token";

/// A real Git server that wants the token, as GitHub does. `answer` says something else instead.
struct GitServer { address: SocketAddr, folder: tempfile::TempDir, task: tokio::task::JoinHandle<()> }

impl Drop for GitServer { fn drop(&mut self) { self.task.abort(); } }

async fn git_server(answer: Option<StatusCode>) -> GitServer {
    let folder = tempfile::tempdir().unwrap();
    outside(folder.path(), &["init", "-q", "--bare", "copy.git"]);
    outside(&folder.path().join("copy.git"), &["config", "http.receivepack", "true"]);
    let root = Arc::new(folder.path().to_owned());
    let app = Router::new().fallback(move |request: Request| {
        let root = root.clone();
        async move {
            let just = |status| Response::builder().status(status).header("location", "http://127.0.0.1:1/elsewhere").body(Body::empty()).unwrap();
            if let Some(status) = answer { return just(status); }
            let (parts, body) = request.into_parts();
            let wanted = format!("Basic {}", base64::Engine::encode(&base64::engine::general_purpose::STANDARD, format!("x-access-token:{TOKEN}")));
            if parts.headers.get("authorization").is_none_or(|said| said != wanted.as_str()) { return just(StatusCode::UNAUTHORIZED); }
            let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
            let header = |name: &str| parts.headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
            let mut command = Command::new("git");
            command.arg("http-backend").env("GIT_PROJECT_ROOT", &*root).env("GIT_HTTP_EXPORT_ALL", "1").env("REMOTE_USER", "somebody")
                .env("REQUEST_METHOD", parts.method.as_str()).env("PATH_INFO", parts.uri.path()).env("QUERY_STRING", parts.uri.query().unwrap_or_default())
                .env("CONTENT_TYPE", header("content-type")).env("CONTENT_LENGTH", body.len().to_string())
                .env("HTTP_CONTENT_ENCODING", header("content-encoding")).env("GIT_PROTOCOL", header("git-protocol"));
            let said = run(command, Some(body.to_vec())).await.unwrap();
            let end = said.windows(4).position(|four| four == b"\r\n\r\n").unwrap();
            let mut response = Response::builder();
            for line in std::str::from_utf8(&said[..end]).unwrap().lines() {
                let (name, value) = line.split_once(": ").unwrap();
                response = if name == "Status" { response.status(value[..3].parse::<u16>().unwrap()) } else { response.header(name, value) };
            }
            response.body(Body::from(said[end + 4..].to_vec())).unwrap()
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    GitServer { address, folder, task: tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }) }
}

impl GitServer {
    fn place(&self) -> Place {
        Place { url: Url::parse(&format!("http://git.invalid:{}/copy.git", self.address.port())).unwrap(), address: self.address }
    }
    fn holds(&self, args: &[&str]) -> Vec<u8> { outside(&self.folder.path().join("copy.git"), args) }
    fn text(&self, args: &[&str]) -> String { String::from_utf8(self.holds(args)).unwrap().trim().to_owned() }
}

fn outside(folder: &Path, args: &[&str]) -> Vec<u8> {
    let output = std::process::Command::new("git").current_dir(folder).args(["-c", "user.name=x", "-c", "user.email=x@localhost"]).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    output.stdout
}

async fn service(data: &Path) -> (LoreService, PathBuf) {
    let service = LoreService::new(LoreConfig { lore_data_dir: data.to_owned(), ..LoreConfig::default() });
    let tree = data.join("7");
    std::fs::create_dir_all(&tree).unwrap();
    service.repos.write().await.insert(7, LoreRepo {
        id: LoreRepoId::new(), channel_id: 7, lore_server_url: String::new(), repo_name: "songs".into(), working_tree: tree.clone(),
        created_by: 1, created_at: chrono::Utc::now(), class: RepoClass::Native, auto_branch_on_upload: false, imported_from: None,
    });
    (service, tree)
}

#[tokio::test]
async fn every_backup_is_one_more_commit_with_the_files_byte_for_byte() {
    let (data, there) = (tempfile::tempdir().unwrap(), git_server(None).await);
    let (lore, tree) = service(data.path()).await;
    // Somebody already keeps other work in that repository.
    let work = tempfile::tempdir().unwrap();
    outside(work.path(), &["init", "-q", "-b", "main"]);
    outside(work.path(), &["commit", "-q", "--allow-empty", "-m", "theirs"]);
    outside(work.path(), &["push", "-q", there.folder.path().join("copy.git").to_str().unwrap(), "main"]);
    let theirs = there.text(&["rev-parse", "main"]);

    std::fs::create_dir_all(tree.join("deep/er")).unwrap();
    std::fs::create_dir_all(tree.join(".lore")).unwrap();
    std::fs::write(tree.join("deep/er/ä song.txt"), b"one\r\ntwo\n$Id$\r\n").unwrap();
    std::fs::write(tree.join(".gitattributes"), "* text=auto eol=lf ident\n").unwrap();
    std::fs::write(tree.join(".gitignore"), "kept.bin\n").unwrap();
    std::fs::write(tree.join("kept.bin"), [0u8, 13, 10, 255]).unwrap();
    std::fs::write(tree.join("away.log"), "x").unwrap();
    std::fs::write(tree.join(".wabiignore"), "*.log\n").unwrap();
    std::fs::write(tree.join(".lore/inner"), "x").unwrap();
    std::fs::write(tree.join(".wabi-repo.json"), "{}").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink("/etc/passwd", tree.join("link")).unwrap();

    let first = lore.git_backup_to(7, there.place(), TOKEN, false).await.unwrap();
    assert!(first.changed);
    assert_eq!(there.text(&["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", BRANCH]), ".gitattributes\n.gitignore\ndeep/er/ä song.txt\nkept.bin");
    assert_eq!(there.holds(&["show", "wabi-backup:deep/er/ä song.txt"]), b"one\r\ntwo\n$Id$\r\n");
    assert_eq!(there.holds(&["show", "wabi-backup:kept.bin"]), [0u8, 13, 10, 255]);

    // Nothing changed: nothing is added, whether or not the other side is asked.
    for look in [false, true] {
        let again = lore.git_backup_to(7, there.place(), TOKEN, look).await.unwrap();
        assert_eq!((again.changed, &again.commit), (false, &first.commit));
    }

    // A file goes, one is changed, and a folder takes the place of a file.
    std::fs::remove_file(tree.join("deep/er/ä song.txt")).unwrap();
    std::fs::write(tree.join(".gitignore"), "other, and longer\n").unwrap();
    std::fs::remove_file(tree.join("kept.bin")).unwrap();
    std::fs::create_dir(tree.join("kept.bin")).unwrap();
    std::fs::write(tree.join("kept.bin/inside"), "x").unwrap();
    let second = lore.git_backup_to(7, there.place(), TOKEN, false).await.unwrap();
    assert_eq!(there.text(&["ls-tree", "-r", "--name-only", BRANCH]), ".gitattributes\n.gitignore\nkept.bin/inside");
    assert_eq!(there.text(&["rev-parse", "wabi-backup^"]), first.commit, "the earlier one is still there");
    assert_eq!(there.text(&["rev-parse", BRANCH]), second.commit);
    assert_eq!(there.text(&["rev-parse", "main"]), theirs, "no other branch is touched");
}

/// After a move to another computer, or a write by somebody else, the backup goes on top.
#[tokio::test]
async fn a_backup_goes_on_from_what_the_branch_holds() {
    let there = git_server(None).await;
    let (one, two) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (lore, tree) = service(one.path()).await;
    std::fs::write(tree.join("a"), "first").unwrap();
    let first = lore.git_backup_to(7, there.place(), TOKEN, false).await.unwrap();
    let (moved, tree) = service(two.path()).await;
    std::fs::write(tree.join("a"), "second").unwrap();
    let second = moved.git_backup_to(7, there.place(), TOKEN, false).await.unwrap();
    assert_eq!(there.text(&["rev-parse", "wabi-backup^"]), first.commit);
    // The first computer has not heard of that one.
    let third = lore.git_backup_to(7, there.place(), TOKEN, true).await.unwrap();
    assert_eq!(there.text(&["rev-parse", "wabi-backup^"]), second.commit);
    assert_eq!((there.text(&["rev-parse", BRANCH]), there.text(&["show", "wabi-backup:a"])), (third.commit, "first".into()));
    assert_eq!(there.text(&["rev-list", "--count", BRANCH]), "3");
}

#[tokio::test]
async fn a_stop_in_the_middle_does_not_block_the_next_backup() {
    let (data, there) = (tempfile::tempdir().unwrap(), git_server(None).await);
    let (lore, tree) = service(data.path()).await;
    std::fs::write(tree.join("a"), "x").unwrap();
    lore.git_backup_to(7, there.place(), TOKEN, false).await.unwrap();
    let git = data.path().join(dir_name(7));
    std::fs::write(git.join("index.lock"), "").unwrap();
    std::fs::write(git.join("refs/heads/wabi-backup.lock"), "").unwrap();
    std::fs::write(tree.join("a"), "changed").unwrap();
    assert!(lore.git_backup_to(7, there.place(), TOKEN, false).await.unwrap().changed);
    lore.forget_git_backup(7).unwrap();
    assert!(!git.exists());
    lore.forget_git_backup(7).unwrap();
}

#[tokio::test]
async fn a_backup_that_is_not_taken_says_why() {
    let data = tempfile::tempdir().unwrap();
    let (lore, tree) = service(data.path()).await;
    std::fs::write(tree.join("a"), "x").unwrap();
    let there = git_server(None).await;
    assert_eq!(lore.git_backup_to(7, there.place(), "wrong", false).await, Err(BackupProblem::SignIn));
    // It says no only when the files come.
    there.holds(&["config", "receive.maxInputSize", "1"]);
    assert_eq!(lore.git_backup_to(7, there.place(), TOKEN, false).await, Err(BackupProblem::Refused));
    for (status, problem) in [(403, BackupProblem::SignIn), (404, BackupProblem::NotFound), (301, BackupProblem::Moved), (503, BackupProblem::Unreachable)] {
        let other = git_server(Some(StatusCode::from_u16(status).unwrap())).await;
        assert_eq!(lore.git_backup_to(7, other.place(), TOKEN, false).await, Err(problem), "{status}");
    }
    let mut nobody = there.place();
    nobody.address = "127.0.0.1:9".parse().unwrap();
    nobody.url.set_port(Some(9)).unwrap();
    assert_eq!(lore.git_backup_to(7, nobody, TOKEN, false).await, Err(BackupProblem::Unreachable));
    assert_eq!(lore.git_backup_to(8, there.place(), TOKEN, false).await, Err(BackupProblem::NoRepo));
    for address in ["http://github.com/a/b", "https://a:b@github.com/a/b", "https://127.0.0.1/a", "file:///etc", "ssh://github.com/a"] {
        assert_eq!(lore.git_backup(7, address, TOKEN, false).await, Err(BackupProblem::Address), "{address}");
    }
}
