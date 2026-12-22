//! A room open to AI accounts can point at a Lore repository in a human space.
//! An AI account is not shown that pointer; people are. All data is made up.
#![cfg(feature = "wabi-lore")]
#[path = "fixtures/ai_space_server.rs"]
mod ai_space_server;

use ai_space_server::Server;
use axum::http::StatusCode;
use serde_json::json;
use wabidb::{
    domain::ChannelKind,
    engine::wabi_store::WabiStore,
    projections::lore::{LoreBindingRecord, LorePromoteRecord},
};

fn number(id: &str) -> i64 {
    i64::from_str_radix(id.strip_prefix("ch_").unwrap(), 16).unwrap()
}

#[tokio::test]
async fn pointers_into_a_human_space_repository_are_left_out_for_ai_accounts() {
    let s = Server::start().await;
    let chat = s.room("chat", ChannelKind::Text).await;
    let repo = s.room("secret assets", ChannelKind::Lore).await;
    let (chat_id, repo_id) = (number(&chat), number(&repo));
    s.state.wdb.lore_set_binding(&LoreBindingRecord {
        channel_id: chat_id, repo_channel_id: repo_id, path: "/secret".into(), branch: "main".into(), mode: "direct".into(),
        allowed_types: vec![], auto_stage: false, updated_by: s.owner as i64, updated_at_micros: 1,
    }).await.unwrap();
    let message = s.state.wdb.send_message(&chat, s.member, "see this", false, &[]).await.unwrap();
    s.state.wdb.lore_record_promote(&LorePromoteRecord {
        message_id: message.clone(), channel_id: chat_id, repo_channel_id: repo_id, file_url: "/uploads/a.png".into(),
        file_name: "a.png".into(), path: "/secret/a.png".into(), branch: "main".into(), mode: "direct".into(),
        revision_hash: "abc".into(), pending_review: false, review_branch: None, promoted_by: s.member as i64, timestamp_micros: 1,
    }).await.unwrap();
    let member = s.bearer(s.member);
    let paths = [format!("/addons/lore/binding/{chat_id}"), format!("/addons/lore/promotes/{message}")];
    let shown = |credential: String| {
        let (s, paths) = (&s, &paths);
        async move {
            let mut shown = Vec::new();
            for path in paths {
                let (status, body) = s.get(path, &credential).await;
                assert_eq!(status, StatusCode::OK, "{path}: {body}");
                shown.push(body.to_string().contains("/secret"));
            }
            shown
        }
    };
    assert_eq!(shown(s.bot_key.clone()).await, [true, true]);
    s.mark(&repo, json!("human")).await;
    assert_eq!(shown(s.bot_key.clone()).await, [false, false]);
    assert_eq!(shown(member.clone()).await, [true, true]);
    s.mark(&repo, json!("ai")).await;
    assert_eq!(shown(s.bot_key.clone()).await, [true, true]);
    // What was attached while the chat was closed stays hidden afterwards.
    s.mark(&chat, json!("human")).await;
    s.mark(&chat, json!("ai")).await;
    assert_eq!(shown(s.bot_key.clone()).await, [true, false]);
    assert_eq!(shown(member).await, [true, true]);
}
