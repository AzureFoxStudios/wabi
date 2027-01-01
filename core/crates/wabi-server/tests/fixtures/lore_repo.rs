//! A project with a stand-in for the Lore program that keeps real versions and branches, with Git in
//! a folder of its own.
#![allow(dead_code)]
#[path = "fake_program.rs"]
mod fake_program;

use super::member_ai_world::*;
use axum::{body::{to_bytes, Body}, http::{Method, Request}};
use serde_json::Value;
use std::{collections::BTreeMap, io::Write, path::PathBuf, sync::Arc};
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// A commit fails while "broken" is there and hangs while "stuck" is.
const PROGRAM: &str = r#"#!/bin/sh
[ "$1" = "--offline" ] && shift 2
export GIT_DIR='{f}/versions' GIT_WORK_TREE="$PWD" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=l GIT_AUTHOR_EMAIL=l@l GIT_COMMITTER_NAME=l GIT_COMMITTER_EMAIL=l@l
[ -d "$GIT_DIR" ] || { git init -q -b main; git config core.quotePath false; git commit -q --allow-empty -m start; }
case "$1" in
 stage)
  if [ "$2" = "--targets" ]; then while IFS= read -r p || [ -n "$p" ]; do git add -A -- ":(literal)$p" 2>/dev/null; done < "$3"
  else git add -A -- ":(literal)$2" 2>/dev/null; fi ;;
 unstage)
  if [ -e '{f}/broken-too' ]; then echo 'no space' >&2; exit 1; fi
  git reset -q ;;
 status)
  echo "On branch $(git branch --show-current) revision 1 -> $(git rev-parse HEAD)"
  echo 'Changes staged for commit:'; git diff --cached --name-status --no-renames | tr '\t' ' ' ;;
 commit)
  if [ -e '{f}/stuck' ]; then : > '{f}/reached'; sleep 30; fi
  if [ -e '{f}/broken' ]; then echo 'no space' >&2; exit 1; fi
  if git diff --cached --quiet; then echo 'Nothing staged for commit' >&2; exit 1; fi
  git commit -q -m "$2"
  printf 'Revision  : 1\nSignature : %s\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\n    fixture\nCommit succeeded\n' "$(git rev-parse HEAD)" ;;
 branch)
  case "$2" in
   list) git branch ;;
   create) git checkout -q -b "$3" ;;
   switch) git checkout -q "$3" ;;
   *) exit 1 ;;
  esac ;;
esac
"#;

pub struct Repo {
    pub w: World,
    pub lore: Arc<wabi_lore::LoreService>,
    pub number: i64,
    pub base: String,
    pub tree: PathBuf,
}

pub async fn repo() -> Repo {
    repo_in(ChannelKind::Lore).await
}

pub async fn repo_in(kind: ChannelKind) -> Repo {
    let w = world().await;
    let room = w.room("Repo", kind, &[w.owner, w.admin, w.hana]).await;
    let number = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let program = w.file("lore-fixture");
    fake_program::install_program(&program, PROGRAM.replace("{f}", &w.dir.path().display().to_string()));
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: program, lore_data_dir: w.file("lore"), ..Default::default() }));
    lore.create_repo(number, w.owner as i64, "repo").await.unwrap();
    w.state.wdb.lore_create_repo(number, "repo", "embedded://repo", w.owner as i64).await.unwrap();
    w.state.set_lore_service(lore.clone()).await;
    let tree = lore.repo_working_tree(number).await.unwrap();
    Repo { w, lore, number, base: format!("/addons/lore/repos/{number}"), tree }
}

pub fn packed(head: Value, files: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("change.json", options).unwrap();
    zip.write_all(head.to_string().as_bytes()).unwrap();
    for (path, words) in files {
        zip.start_file(format!("files/{path}"), options).unwrap();
        zip.write_all(words.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

impl Repo {
    pub async fn raw(&self, method: &str, rest: &str, who: &str, body: Vec<u8>) -> (u16, Vec<u8>) {
        let request = Request::builder().method(method).uri(format!("{}{rest}", self.base)).header("authorization", who)
            .header("content-type", "application/json").body(Body::from(body)).unwrap();
        let answer = tower::ServiceExt::oneshot(self.w.app.clone(), request).await.unwrap();
        (answer.status().as_u16(), to_bytes(answer.into_body(), 1 << 24).await.unwrap().to_vec())
    }

    pub async fn send(&self, who: &str, head: Value, files: &[(&str, &str)]) -> (u16, Value) {
        let (status, body) = self.raw("POST", "/change-sets", who, packed(head, files)).await;
        (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }

    pub async fn get(&self, rest: &str) -> Value {
        self.w.call(Method::GET, &format!("{}{rest}", self.base), &self.w.person(self.w.owner), Value::Null).await.1
    }

    /// Path and words of every file as everybody sees them, without Wabi's own.
    pub fn files(&self) -> BTreeMap<String, String> {
        fn walk(dir: &std::path::Path, prefix: &str, files: &mut BTreeMap<String, String>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
                if entry.path().is_dir() { walk(&entry.path(), &format!("{name}/"), files) }
                else if !name.starts_with(".wabi") && !name.starts_with(".lore") { files.insert(name, std::fs::read_to_string(entry.path()).unwrap()); }
            }
        }
        let mut files = BTreeMap::new();
        walk(&self.tree, "", &mut files);
        files
    }

    /// Path, action, revision and author of each line in the feed.
    pub async fn feed(&self) -> Vec<(String, String, String, u64)> {
        self.get("/changes").await["changes"].as_array().unwrap().iter()
            .map(|line| (line["path"].as_str().unwrap().into(), line["action"].as_str().unwrap().into(), line["revision"].as_str().unwrap().into(), line["authorUserId"].as_u64().unwrap()))
            .collect()
    }

    /// Nothing of a change is left lying beside the projects.
    pub fn tidy(&self) -> bool {
        !self.w.file("lore").join(format!("set-{}.json", self.number)).exists() && !self.w.file("lore").join(format!("set-{}", self.number)).exists()
    }
}

pub fn map(files: &[(&str, &str)]) -> BTreeMap<String, String> {
    files.iter().map(|(path, words)| (path.to_string(), words.to_string())).collect()
}
