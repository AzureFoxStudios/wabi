//! A Lore change that was cut off in the middle belongs to the person who made it. The Lore
//! program here is a stand-in that keeps a list of changed and staged files and puts all of them
//! into the next commit, as version control does; the real program was not tried.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;
#[path = "fixtures/stopped_server.rs"]
mod stopped_server;

use axum::{body::Body, http::{Method, Request}};
use member_ai_world::*;
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};
use stopped_server::Running;
use wabidb::domain::ChannelKind;

/// Writes each commit with its files into "commits". A commit waits and then fails while
/// "stuck" is there, and fails at once while "broken" is.
fn install(program: &Path, folder: &Path) {
    let f = folder.display();
    fake_program::install_program(program, format!("#!/bin/sh
if [ \"$1\" = \"--offline\" ]; then shift 2; fi
case \"$1\" in
 stage) if [ -e \"$2\" ]; then cmp -s \"$2\" \"{f}/kept/$2\" || echo \"$2\" >> '{f}/staged'; elif [ -e \"{f}/kept/$2\" ]; then echo \"$2\" >> '{f}/staged'; fi ;;
 status) sort -u '{f}/staged' 2>/dev/null | sed 's/^/M /' ;;
 commit)
  if [ -e '{f}/stuck' ]; then : > '{f}/reached'; sleep 3; exit 1; fi
  if [ -e '{f}/broken' ]; then echo 'no space' >&2; exit 1; fi
  if [ ! -s '{f}/staged' ]; then echo 'nothing to commit' >&2; exit 1; fi
  mkdir -p '{f}/kept'
  for name in $(cat '{f}/staged'); do if [ -e \"$name\" ]; then cp \"$name\" \"{f}/kept/$name\"; else rm -f \"{f}/kept/$name\"; fi; done
  echo \"$2: $(sort -u '{f}/staged' | tr '\\n' ' ')\" >> '{f}/commits'; : > '{f}/staged'
  printf 'Revision  : 1\\nSignature : %032d\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' \"$(wc -l < '{f}/commits')\" ;;
 branch) [ \"$2\" = list ] && echo '* main'; exit 0 ;;
esac
exit 0
"));
}

fn commits(folder: &Path) -> Vec<String> {
    std::fs::read_to_string(folder.join("commits")).unwrap_or_default().lines().map(|line| line.trim().to_owned()).collect()
}

/// The server is ended by force between the staging of a file and its commit.
#[tokio::test]
async fn a_change_that_a_kill_cut_off_does_not_go_into_the_next_persons() {
    let dir = tempfile::tempdir().unwrap();
    let (program, lore, folder) = (dir.path().join("lore-stand-in"), dir.path().join("lore"), dir.path().to_owned());
    install(&program, &folder);
    let settings: [(&str, &Path); 4] = [("WABI_LORE_ENABLED", Path::new("true")), ("WABI_LORE_MODE", Path::new("embedded")),
        ("WABI_LORE_BINARY_PATH", &program), ("WABI_LORE_DATA_DIR", &lore)];
    let mut s = Running::start_with(dir, &settings).await;
    let token = s.register().await["accessToken"].as_str().unwrap().to_owned();
    let http = reqwest::Client::new();
    let made: Value = http.post(s.url("/api/channels")).bearer_auth(&token).json(&json!({"name": "files", "channel_type": "lore"})).send().await.unwrap().json().await.unwrap();
    let base = format!("/api/addons/lore/repos/{}", i64::from_str_radix(made["id"].as_str().unwrap().strip_prefix("ch_").unwrap(), 16).unwrap());
    let put = |s: &Running, name: &str| {
        let request = http.put(s.url(&format!("{base}/files/{name}?message=for-{name}"))).bearer_auth(&token).body("words");
        tokio::spawn(async move { request.send().await.map(|answer| answer.status().as_u16()).ok() })
    };
    assert_eq!(put(&s, "first.txt").await.unwrap(), Some(200));
    std::fs::write(folder.join("stuck"), "").unwrap();
    let cut_off = put(&s, "cut-off.txt");
    while !folder.join("reached").exists() { tokio::time::sleep(Duration::from_millis(10)).await; }
    s.kill();
    assert_eq!(cut_off.await.unwrap(), None);
    std::fs::remove_file(folder.join("stuck")).unwrap();

    let dir = std::mem::replace(&mut s.dir, tempfile::tempdir().unwrap());
    let s = Running::start_with(dir, &settings).await;
    assert_eq!(put(&s, "next.txt").await.unwrap(), Some(200));
    assert_eq!(commits(&folder), ["for-first.txt: first.txt", "for-cut-off.txt: cut-off.txt", "for-next.txt: next.txt"]);
    let told: Value = http.get(s.url(&format!("{base}/changes"))).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
    let paths: Vec<&str> = told["changes"].as_array().unwrap().iter().map(|change| change["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["first.txt", "cut-off.txt", "next.txt"], "{told}");
    // Once is enough.
    assert_eq!(put(&s, "last.txt").await.unwrap(), Some(200));
    assert_eq!(commits(&folder).len(), 4);
}

/// The same without a kill: the program refuses the commit once, for example on a full disk.
#[tokio::test]
async fn a_change_whose_commit_failed_does_not_go_into_the_next_persons() {
    let w = Arc::new(world().await);
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin]).await;
    let number = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let (program, folder) = (w.file("lore-fixture"), w.dir.path().to_owned());
    install(&program, &folder);
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: program, lore_data_dir: w.file("lore"), ..Default::default() }));
    lore.create_repo(number, w.owner as i64, "repo").await.unwrap();
    wabidb::engine::wabi_store::WabiStore::lore_create_repo(&*w.state.wdb, number, "repo", "embedded://repo", w.owner as i64).await.unwrap();
    w.state.set_lore_service(lore.clone()).await;
    let base = format!("/addons/lore/repos/{number}");
    let send = async |who: u64, method: &str, rest: &str, body: &'static str| {
        let request = Request::builder().method(method).uri(format!("{base}{rest}")).header("authorization", w.person(who)).header("content-type", "application/json").body(Body::from(body)).unwrap();
        tower::ServiceExt::oneshot(w.app.clone(), request).await.unwrap().status().as_u16()
    };
    let broken = w.file("broken");
    let changes = async || {
        let (_, told) = w.call(Method::GET, &format!("{base}/changes"), &w.person(w.owner), Value::Null).await;
        told["changes"].as_array().unwrap().iter().map(|change| (change["path"].as_str().unwrap().to_owned(), change["action"].as_str().unwrap().to_owned(), change["authorUserId"].as_u64().unwrap())).collect::<Vec<_>>()
    };
    std::fs::write(&broken, "").unwrap();
    assert!(send(w.admin, "PUT", "/files/mine.txt?message=of-the-admin", "words").await >= 500);
    assert!(send(w.owner, "PUT", "/files/yours.txt?message=of-the-owner", "words").await >= 500, "still broken");
    std::fs::remove_file(&broken).unwrap();
    assert_eq!(send(w.owner, "POST", "/snapshot", r#"{"message":"a-snapshot"}"#).await / 100, 5, "nothing of the owner's is left to seal");
    assert_eq!(commits(&folder), ["of-the-admin: mine.txt yours.txt"]);
    let told = changes().await;
    assert!(told.contains(&("mine.txt".into(), "upload".into(), w.admin)), "{told:?}");
    assert!(told.contains(&("yours.txt".into(), "upload".into(), w.owner)), "{told:?}");

    // A deleted file the same way.
    std::fs::write(&broken, "").unwrap();
    assert!(send(w.admin, "DELETE", "/files/mine.txt", r#"{"message":"admin-deletes"}"#).await >= 500);
    std::fs::remove_file(&broken).unwrap();
    assert_eq!(send(w.owner, "PUT", "/files/next.txt?message=next", "words").await, 200);
    assert_eq!(commits(&folder)[1..], ["admin-deletes: mine.txt", "next: next.txt"]);
    assert!(changes().await.contains(&("mine.txt".into(), "delete".into(), w.admin)));

    // An upload that had to be reviewed first is not finished on the project's own branch.
    lore.set_auto_branch_on_upload(number, true).await.unwrap();
    std::fs::write(&broken, "").unwrap();
    assert!(send(w.admin, "PUT", "/files/for-review.txt?message=for-review", "words").await >= 500);
    std::fs::remove_file(&broken).unwrap();
    let before = commits(&folder);
    assert_eq!(send(w.owner, "POST", "/branches", r#"{"name":"side"}"#).await, 200);
    assert_eq!(commits(&folder), before, "it passed the review by");
    lore.set_auto_branch_on_upload(number, false).await.unwrap();

    // One that failed before its file arrived is nobody's change, although a file is there.
    let never = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Upload, "next.txt", "never", w.admin as i64, Some("another content"));
    lore.begin_change(number, never, None).await.unwrap();
    assert!(lore.finish_changes(number).await.is_empty());
    // One that is in the project and was not written down is, once.
    let mut there = wabi_lore::UnfinishedChange::new(wabi_lore::ChangeKind::Upload, "late.txt", "late", w.admin as i64, Some("abc"));
    there.revision = Some("a-revision".into());
    lore.begin_change(number, there, None).await.unwrap();
    for name in ["side-2", "side-3"] {
        assert_eq!(send(w.owner, "POST", "/branches", if name == "side-2" { r#"{"name":"side-2"}"# } else { r#"{"name":"side-3"}"# }).await, 200);
    }
    assert_eq!(changes().await.iter().filter(|change| change.0 == "late.txt").count(), 1);
}
