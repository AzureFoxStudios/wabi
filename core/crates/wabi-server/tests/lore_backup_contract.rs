//! Who sets up a project's Git backup, and what the server says about it. How the files
//! get there is tested in `wabi_lore::git_backup`, against a real Git server.
//! Made-up accounts and tokens on throwaway servers.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use std::sync::Arc;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

const TOKEN: &str = "made-up-backup-token";

async fn project(w: &World) -> i64 {
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin, w.hana]).await;
    let repo = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let binary = w.file("lore-fixture");
    fake_program::install_program(&binary, "#!/bin/sh\nif [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n");
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: binary, lore_data_dir: w.file("lore"), ..Default::default() }));
    w.state.set_lore_service(lore.clone()).await;
    lore.create_repo(repo, w.owner as i64, "repo").await.unwrap();
    w.state.wdb.lore_create_repo(repo, "repo", "embedded://repo", w.owner as i64).await.unwrap();
    repo
}

fn at(address: &str) -> Value { json!({"address": address, "token": TOKEN, "automatic": true}) }

#[tokio::test]
async fn only_the_owner_sets_it_up_and_the_token_is_never_given_out() {
    let w = world().await;
    let path = format!("/addons/lore/repos/{}/backup", project(&w).await);
    let good = at("https://git.invalid/owner/copy.git");
    for person in [w.admin, w.hana] {
        for (method, path, body) in [(Method::GET, path.clone(), Value::Null), (Method::PUT, path.clone(), good.clone()), (Method::DELETE, path.clone(), Value::Null), (Method::POST, format!("{path}/run"), Value::Null), (Method::GET, format!("{path}/versions"), Value::Null), (Method::POST, format!("{path}/restore"), json!({"commit": "a"}))] {
            assert_eq!(w.call(method.clone(), &path, &w.person(person), body).await.0, 403, "{method} {path}");
        }
    }
    let owner = w.person(w.owner);
    assert_eq!(w.call(Method::GET, &path, &owner, Value::Null).await.1["backup"], Value::Null);
    assert_eq!(w.call(Method::POST, &format!("{path}/run"), &owner, Value::Null).await.0, 404);
    for bad in [at("http://git.invalid/a"), at("https://x:y@git.invalid/a"), at("https://127.0.0.1/a"), at("file:///etc"), json!({"address": "https://git.invalid/a", "automatic": true}), json!({"address": "https://git.invalid/a", "token": "two words", "automatic": true})] {
        assert_eq!(w.call(Method::PUT, &path, &owner, bad.clone()).await.0, 400, "{bad}");
    }
    let (status, said) = w.call(Method::PUT, &path, &owner, good).await;
    assert_eq!((status, &said["backup"]["address"], &said["backup"]["automatic"]), (200, &json!("https://git.invalid/owner/copy.git"), &json!(true)));
    let shown = w.call(Method::GET, &path, &owner, Value::Null).await.1;
    assert!(!said.to_string().contains(TOKEN) && !shown.to_string().contains(TOKEN), "{shown}");

    // The rest can change without typing the token again, the address cannot.
    assert_eq!(w.call(Method::PUT, &path, &owner, json!({"address": "https://git.invalid/owner/copy.git", "automatic": false})).await.0, 200);
    assert_eq!(w.call(Method::PUT, &path, &owner, json!({"address": "https://elsewhere.invalid/copy.git", "automatic": false})).await.0, 400);
    // Another owner starts with nothing set up, and nothing goes out in the name of the old one.
    *w.state.owner_user_id.write().await = Some(w.admin as i64);
    let admin = w.person(w.admin);
    assert_eq!(w.call(Method::GET, &path, &admin, Value::Null).await.1["backup"], Value::Null);
    assert_eq!(w.call(Method::POST, &format!("{path}/run"), &admin, Value::Null).await.0, 404);
    assert_eq!(w.call(Method::POST, &format!("{path}/restore"), &admin, json!({"commit": "a"})).await.0, 404);
    assert_eq!(w.call(Method::PUT, &path, &admin, json!({"address": "https://git.invalid/owner/copy.git", "automatic": true})).await.0, 400);
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(w.file("lore_backups.json")).unwrap().permissions().mode() & 0o777, 0o600);
}

#[tokio::test]
async fn it_is_still_set_up_after_a_restart_says_what_went_wrong_and_goes_with_the_project() {
    let w = world().await;
    let repo = project(&w).await;
    let path = format!("/addons/lore/repos/{repo}/backup");
    assert_eq!(w.call(Method::PUT, &path, &w.person(w.owner), at("https://git.invalid/copy.git")).await.0, 200);
    let lore = w.state.lore_service.read().await.clone().unwrap();
    let w = w.after_a_crash().await;
    w.state.set_lore_service(lore).await;
    let owner = w.person(w.owner);
    let (status, said) = w.call(Method::POST, &format!("{path}/run"), &owner, Value::Null).await;
    assert_eq!((status, &said["backup"]["running"]), (200, &json!(true)), "{said}");
    // `.invalid` never has an address (RFC 6761).
    let mut shown = Value::Null;
    for _ in 0..200 {
        shown = w.call(Method::GET, &path, &owner, Value::Null).await.1["backup"].clone();
        if shown["problem"] != Value::Null && shown["running"] == false { break; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!((&shown["problem"], &shown["madeAt"], &shown["running"]), (&json!("unreachable"), &Value::Null, &json!(false)), "{shown}");
    assert_eq!(w.call(Method::DELETE, &format!("/addons/lore/repos/{repo}?mode=detach"), &owner, Value::Null).await.0, 200);
    assert!(!std::fs::read_to_string(w.file("lore_backups.json")).unwrap().contains(TOKEN));
}

/// Nobody can reach the settings of a deleted room's project any more. So its backup ends with
/// the room, also when an older version deleted it, and the token is in no file.
#[tokio::test]
async fn it_ends_with_the_room_of_the_project() {
    for by_an_older_version in [false, true] {
        let w = world().await;
        let (repo, owner) = (project(&w).await, w.person(w.owner));
        let path = format!("/addons/lore/repos/{repo}/backup");
        assert_eq!(w.call(Method::PUT, &path, &owner, at("https://git.invalid/copy.git")).await.0, 200);
        let kept = || std::fs::read_to_string(w.file("lore_backups.json")).unwrap();
        assert!(kept().contains(TOKEN));
        let room = format!("ch_{repo:x}");
        if by_an_older_version {
            w.state.wdb.delete_channel(&room, w.owner).await.unwrap();
            assert!(kept().contains(TOKEN));
            wabi_server::api::lore_backup::make_what_is_due(&w.state).await;
        } else {
            let (status, answer) = w.call(Method::DELETE, &format!("/channels/{room}"), &owner, Value::Null).await;
            assert_eq!(status, 200, "{answer}");
        }
        assert!(!kept().contains(TOKEN), "{by_an_older_version}");
    }
}

/// Finding the versions and writing them out is tested in `wabi_lore::git_backup`; here the
/// copy that a look at the other side leaves on this server is made by hand.
#[tokio::test]
async fn the_owner_brings_a_version_back_into_an_empty_project_only() {
    let w = world().await;
    let repo = project(&w).await;
    let owner = w.person(w.owner);
    let path = format!("/addons/lore/repos/{repo}/backup");
    assert_eq!(w.call(Method::PUT, &path, &owner, at("https://git.invalid/owner/copy.git")).await.0, 200);
    let git = |args: &[&str]| {
        let done = std::process::Command::new("git").arg("--git-dir").arg(w.file(&format!("lore/.wabi-backup-{repo}"))).arg("--work-tree").arg(w.file("theirs"))
            .args(["-c", "user.name=x", "-c", "user.email=x@localhost"]).args(args).current_dir(w.file("theirs")).output().unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
        String::from_utf8(done.stdout).unwrap().trim().to_owned()
    };
    std::fs::create_dir(w.file("theirs")).unwrap();
    std::fs::write(w.file("theirs/song.txt"), "la la\n").unwrap();
    git(&["init", "-q"]);
    git(&["checkout", "-q", "-b", "wabi-backup"]);
    git(&["add", "song.txt"]);
    git(&["commit", "-q", "-m", "one"]);
    let commit = git(&["rev-parse", "HEAD"]);
    git(&["config", "core.bare", "true"]);

    let (status, said) = w.call(Method::GET, &format!("{path}/versions"), &owner, Value::Null).await;
    assert_eq!((status, &said["versions"][0]["commit"], said["versions"].as_array().unwrap().len()), (200, &json!(commit), 1), "{said}");
    let bring = || async {
        assert_eq!(w.call(Method::POST, &format!("{path}/restore"), &owner, json!({"commit": commit})).await.0, 200);
        for _ in 0..400 {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let shown = w.call(Method::GET, &path, &owner, Value::Null).await.1["backup"].clone();
            if shown["running"] == false && shown["problem"] != Value::Null { return shown; }
        }
        panic!("it never ended");
    };
    let shown = bring().await;
    // The files are there; the look at `.invalid` right after it finds nobody.
    assert!(shown["restoredAt"].is_i64() && shown["problem"] == "unreachable", "{shown}");
    assert_eq!(std::fs::read_to_string(w.file(&format!("lore/{repo}/song.txt"))).unwrap(), "la la\n");
    assert_eq!(w.call(Method::GET, &format!("/addons/lore/repos/{repo}/files/song.txt"), &owner, Value::Null).await.0, 200);

    std::fs::write(w.file(&format!("lore/{repo}/song.txt")), "newer\n").unwrap();
    for _ in 0..100 {
        if bring().await["problem"] == "not_empty" { break; }
    }
    assert_eq!(std::fs::read_to_string(w.file(&format!("lore/{repo}/song.txt"))).unwrap(), "newer\n");

    // One place holds one project.
    let other = w.room("Other", ChannelKind::Lore, &[w.owner]).await;
    let other = i64::from_str_radix(other.strip_prefix("ch_").unwrap(), 16).unwrap();
    w.state.lore_service.read().await.clone().unwrap().create_repo(other, w.owner as i64, "other").await.unwrap();
    for same in ["https://git.invalid/owner/copy.git", "https://GIT.invalid/owner/copy/"] {
        assert_eq!(w.call(Method::PUT, &format!("/addons/lore/repos/{other}/backup"), &owner, at(same)).await.0, 409, "{same}");
    }
}
