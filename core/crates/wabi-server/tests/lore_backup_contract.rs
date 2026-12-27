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
        for (method, path, body) in [(Method::GET, path.clone(), Value::Null), (Method::PUT, path.clone(), good.clone()), (Method::DELETE, path.clone(), Value::Null), (Method::POST, format!("{path}/run"), Value::Null)] {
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
