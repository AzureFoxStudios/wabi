//! A repository made by a member's AI is guarded by its keeper's rank.
#![cfg(all(unix, feature = "wabi-lore"))]
#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::Value;
use std::sync::Arc;
use wabidb::{domain::ChannelKind, engine::wabi_store::WabiStore};

/// The AI account itself has no rank, so its own would protect nothing.
#[tokio::test]
async fn no_lore_role_deletes_the_repository_an_admins_ai_made() {
    let w = world().await;
    let room = w.room("Repo", ChannelKind::Lore, &[w.owner, w.admin, w.hana]).await;
    let repo = i64::from_str_radix(room.strip_prefix("ch_").unwrap(), 16).unwrap();
    let heron = ai_of(&w, w.admin, "heron", &[&room]).await;
    let keeper = wabi_server::lore_roles::LoreRoleDef { id: "repo-admin".into(), name: "repo-admin".into(), description: String::new(), capabilities: vec!["lore.admin".into()] };
    w.state.lore_roles.upsert(keeper).unwrap();
    role(&w, w.hana, "repo-admin").await;
    let binary = w.file("lore-fixture");
    fake_program::install_program(&binary, "#!/bin/sh\nif [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\ncase \"$1\" in\n commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n *) exit 0 ;;\nesac\n");
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig { enabled: true, lore_binary_path: binary, lore_data_dir: w.file("lore"), ..Default::default() }));
    w.state.set_lore_service(lore.clone()).await;
    let mut out = vec![];
    for creator in [w.admin, heron.id] {
        lore.create_repo(repo, creator as i64, "repo").await.unwrap();
        w.state.wdb.lore_create_repo(repo, "repo", "embedded://repo", creator as i64).await.unwrap();
        out.push(w.call(Method::DELETE, &format!("/addons/lore/repos/{repo}?mode=detach"), &w.person(w.hana), Value::Null).await);
    }
    assert_eq!(out[0].0, 403, "the admin's own: {}", out[0].1);
    assert_eq!(out[1].0, 403, "the admin's AI's: {}", out[1].1);
}
