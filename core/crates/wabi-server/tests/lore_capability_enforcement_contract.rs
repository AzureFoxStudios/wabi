//! Lore capabilities that a role can grant must actually be enforced:
//! `lore.lock` gates lock/unlock, `lore.approve` gates review approve/reject,
//! `lore.admin` gates repo delete / PATCH, and a direct promote requires
//! `lore.commit` whatever the request or the binding asks for.
//! Real API router + real WabiDB; the Lore CLI is a protocol fixture.
#![cfg(all(feature = "wabi-lore", unix))]

#[path = "fixtures/fake_program.rs"]
mod fake_program;
#[path = "fixtures/saved_notes.rs"]
mod saved_notes;

use std::{path::{Path, PathBuf}, sync::Arc};

use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
};
use serde_json::{json, Value};
use tower::ServiceExt;
use wabi_server::{
    api::routes::create_api_router,
    auth_extractor::JwtClaims,
    config::{LoreAddonConfig, ServerConfig, ServerRole},
    lore_roles::LoreRoleDef,
    state::AppState,
};
use wabidb::{
    domain::{ChannelKind, MemberRole},
    engine::wabi_store::WabiStore,
    projections::messages::FileAttachmentRecord,
};

fn server_config(path: &Path) -> ServerConfig {
    ServerConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: path.to_string_lossy().into_owned(),
        uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
        jwt_secret: "lore-capability-enforcement-test-only".into(),
        turn_enabled: false,
        turn_uri: None,
        turn_secret: None,
        node_id: "test".into(),
        is_primary: true,
        server_role: ServerRole::Authority,
        authority_url: None,
        admin_user_ids: vec![],
        blacklist_file: path.join("blacklist.txt").to_string_lossy().into_owned(),
        max_body_size: None,
        mesh_enabled: false,
        mesh_peers: vec![],
        lore: LoreAddonConfig::default(),
    }
}

fn jwt(state: &AppState, uid: u64, username: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: uid.to_string(),
            username: username.into(),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(state.config.jwt_secret.as_bytes()),
    )
    .unwrap()
}

fn numeric(channel: &str) -> i64 {
    i64::from_str_radix(channel.strip_prefix("ch_").unwrap(), 16).unwrap()
}

struct Fixture {
    _dir: tempfile::TempDir,
    app: axum::Router,
    state: Arc<AppState>,
    repo: i64,
    message_id: String,
    commit_log: PathBuf,
    tokens: std::collections::HashMap<&'static str, String>,
}

/// Role slug -> capabilities. Each user is named after its role.
const ROLES: [(&str, &[&str]); 7] = [
    // lore.stage only: no lock, no commit, no approve, no admin.
    ("stager", &["lore.stage"]),
    // stage + lock, but nothing else.
    ("locker", &["lore.stage", "lore.lock"]),
    // stage + commit (the old "edit" gate), but no lock/approve/admin.
    ("committer", &["lore.stage", "lore.commit"]),
    // everything except lore.admin.
    ("almost-admin", &["lore.stage", "lore.commit", "lore.approve", "lore.lock", "lore.manage-binding"]),
    // the other half of the old "edit" gate, alone.
    ("binder", &["lore.manage-binding"]),
    // may land other people's work: commit + approve.
    ("approver", &["lore.stage", "lore.commit", "lore.approve"]),
    // lore.admin and nothing else.
    ("repo-admin", &["lore.admin"]),
];

async fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let state = Arc::new(AppState::new(server_config(dir.path())).await.unwrap());

    let owner = state.wdb.create_user("owner", None, "test-registered-hash").await.unwrap();
    state.wdb.claim_owner(owner).await.unwrap();
    *state.owner_user_id.write().await = Some(owner as i64);

    let chat = state.wdb.create_channel("chat", ChannelKind::Text, owner, false).await.unwrap();
    let lore_channel =
        state.wdb.create_channel("repo", ChannelKind::Lore, owner, false).await.unwrap();
    state.wdb.add_channel_member(&chat, owner, MemberRole::Member).await.unwrap();
    state.wdb.add_channel_member(&lore_channel, owner, MemberRole::Member).await.unwrap();

    let mut users = Vec::new();
    for (slug, caps) in ROLES {
        state
            .lore_roles
            .upsert(LoreRoleDef {
                id: slug.into(),
                name: slug.into(),
                description: String::new(),
                capabilities: caps.iter().map(|c| c.to_string()).collect(),
            })
            .unwrap();
        let uid = state.wdb.create_user(slug, None, "test-registered-hash").await.unwrap();
        state
            .wdb
            .ingest_event(
                "rbac",
                "assign_role",
                &json!({
                    "userId": uid,
                    "workspaceId": "default-workspace",
                    "role": slug,
                    "assignedBy": owner,
                }),
            )
            .await
            .unwrap();
        for channel in [&chat, &lore_channel] {
            state.wdb.add_channel_member(channel, uid, MemberRole::Member).await.unwrap();
        }
        users.push((slug, uid));
    }
    // A member with no Lore role at all, and the server owner.
    let nobody = state.wdb.create_user("nobody", None, "test-registered-hash").await.unwrap();
    for channel in [&chat, &lore_channel] {
        state.wdb.add_channel_member(channel, nobody, MemberRole::Member).await.unwrap();
    }
    users.push(("nobody", nobody));
    users.push(("owner", owner));
    let tokens = users.iter().map(|(slug, uid)| (*slug, jwt(&state, *uid, slug))).collect();

    std::fs::create_dir_all(dir.path().join("uploads")).unwrap();
    std::fs::write(dir.path().join("uploads/art.png"), b"png-bytes").unwrap();
    let message_id = state
        .wdb
        .send_message(
            &chat,
            owner,
            "look",
            false,
            &[FileAttachmentRecord {
                file_url: "/uploads/art.png".into(),
                file_name: "art.png".into(),
                file_size: 9,
            }],
        )
        .await
        .unwrap();

    let commit_log = dir.path().join("commits.log");
    let binary = dir.path().join("lore-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\n\
             echo \"$*\" >> '{log}'\n\
             case \"$1\" in\n\
               commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n\
               branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n\
               *) exit 0 ;;\n\
             esac\n",
            log = commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        lore_binary_path: binary,
        lore_data_dir: dir.path().join("lore"),
        ..Default::default()
    }));
    let repo = numeric(&lore_channel);
    lore.create_repo(repo, owner as i64, "repo").await.unwrap();
    state.set_lore_service(lore).await;
    state.wdb.lore_create_repo(repo, "repo", "embedded://repo", owner as i64).await.unwrap();
    let _ = std::fs::remove_file(&commit_log);

    let app = create_api_router(state.clone()).with_state(state.clone());
    Fixture { _dir: dir, app, state, repo, message_id, commit_log, tokens }
}

async fn call(
    f: &Fixture,
    who: &str,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {}", f.tokens[who]));
    let body = match body {
        Some(v) => {
            builder = builder.header("content-type", "application/json");
            Body::from(v.to_string())
        }
        None => Body::empty(),
    };
    let response = f.app.clone().oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    let body =
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)));
    (status, body)
}

#[tokio::test]
async fn lock_and_unlock_require_lore_lock() {
    let f = fixture().await;
    let uri = format!("/addons/lore/repos/{}/lock/a.bin", f.repo);

    let (status, body) = call(&f, "stager", Method::POST, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "lore.stage alone must not lock: {body}");
    let (status, body) = call(&f, "stager", Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "lore.stage alone must not unlock: {body}");

    // The capability itself is sufficient.
    let (status, body) = call(&f, "locker", Method::POST, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "lore.lock must allow locking: {body}");
}

#[tokio::test]
async fn review_approve_and_reject_require_lore_approve() {
    let f = fixture().await;
    for action in ["approve", "reject"] {
        let uri = format!("/addons/lore/repos/{}/review/chat-u1/{action}", f.repo);
        let (status, body) = call(&f, "committer", Method::POST, &uri, None).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "lore.commit without lore.approve must not {action}: {body}"
        );
    }
}

#[tokio::test]
async fn repo_delete_and_patch_require_lore_admin() {
    let f = fixture().await;
    let uri = format!("/addons/lore/repos/{}", f.repo);

    let (status, body) = call(&f, "almost-admin", Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "repo delete without lore.admin: {body}");
    let (status, body) = call(
        &f,
        "almost-admin",
        Method::PATCH,
        &uri,
        Some(json!({ "auto_branch_on_upload": true })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "repo PATCH without lore.admin: {body}");
    assert!(
        f.state.lore_service.read().await.as_ref().unwrap().get_repo(f.repo).await.is_some(),
        "refused delete must leave the repo in place"
    );
}

#[tokio::test]
async fn stage_only_user_cannot_force_a_direct_commit() {
    let f = fixture().await;
    // A binding whose mode is "stage" must not be overridable either.
    let (status, body) = call(
        &f,
        "stager",
        Method::POST,
        "/addons/lore/promote/from-message",
        Some(json!({
            "message_id": f.message_id,
            "file_url": "/uploads/art.png",
            "repo_channel_id": f.repo,
            "path": "assets",
            "mode": "direct",
        })),
    )
    .await;
    // Staged or refused are both acceptable; a mainline commit is not.
    if status == StatusCode::OK {
        assert_eq!(body["mode"], "stage", "must be downgraded to stage: {body}");
        assert_eq!(body["pending_review"], true, "{body}");
        assert!(
            body["branch"].as_str().unwrap_or_default().starts_with("chat/"),
            "must land on a review branch, not the mainline: {body}"
        );
    } else {
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}; cli log: {:?}", std::fs::read_to_string(&f.commit_log));
        assert!(!f.commit_log.exists() || !std::fs::read_to_string(&f.commit_log).unwrap().contains("commit"));
    }
}

/// Merging a branch lands it on the mainline, which is what approving a
/// review branch does. The merge route must not be a way around lore.approve.
#[tokio::test]
async fn merging_a_branch_requires_lore_approve() {
    let f = fixture().await;
    let uri = format!("/addons/lore/repos/{}/branches/chat-u1/merge", f.repo);
    for who in ["binder", "committer"] {
        let (status, body) = call(&f, who, Method::POST, &uri, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} merged without lore.approve: {body}");
    }
    assert!(
        !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("merge"),
        "a refused merge reached the CLI"
    );
    let (status, body) = call(&f, "approver", Method::POST, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "lore.commit + lore.approve must merge: {body}");
}

/// POST /repos on a channel that already has a repo renames it, takes it
/// over and can turn review on. That is repo administration, so it needs
/// lore.admin, the same as PATCH.
#[tokio::test]
async fn recreating_an_existing_repo_requires_lore_admin() {
    let f = fixture().await;
    let body = json!({ "channelId": f.repo, "repoName": "renamed", "autoBranchOnUpload": true });
    for who in ["committer", "binder", "almost-admin"] {
        let (status, reply) =
            call(&f, who, Method::POST, "/addons/lore/repos", Some(body.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} re-created an existing repo: {reply}");
    }
    let repo =
        f.state.lore_service.read().await.as_ref().unwrap().get_repo(f.repo).await.unwrap();
    assert_eq!(repo.repo_name, "repo", "a refused request renamed the repo");
    assert!(!repo.auto_branch_on_upload, "a refused request turned review on");

    let (status, reply) = call(&f, "owner", Method::POST, "/addons/lore/repos", Some(body)).await;
    assert_eq!(status, StatusCode::OK, "the owner may: {reply}");
}

/// The "open" default policy gives a member with no role the working
/// capabilities. It must not hand out lore.admin: before these gates existed,
/// other users' connect tokens were for server admins only.
#[tokio::test]
async fn open_policy_does_not_hand_out_lore_admin() {
    let f = fixture().await;
    f.state.lore_roles.set_default_policy("open").unwrap();
    let tokens_uri = format!("/addons/lore/repos/{}/connect-tokens", f.repo);

    let (status, minted) =
        call(&f, "stager", Method::POST, &tokens_uri, Some(json!({ "scopes": "read" }))).await;
    assert_eq!(status, StatusCode::OK, "{minted}");

    // Open policy still lets a roleless member work: locking needs lore.lock.
    let lock = format!("/addons/lore/repos/{}/lock/assets/a.txt", f.repo);
    let (status, body) = call(&f, "nobody", Method::POST, &lock, None).await;
    assert_eq!(status, StatusCode::OK, "open policy should grant lore.lock: {body}");

    let (status, listed) = call(&f, "nobody", Method::GET, &tokens_uri, None).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert_eq!(listed["tokens"].as_array().unwrap().len(), 0, "saw another user's token: {listed}");

    let (status, listed) = call(&f, "repo-admin", Method::GET, &tokens_uri, None).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let all = listed["tokens"].as_array().unwrap();
    assert_eq!(all.len(), 1, "lore.admin lists other users' tokens: {listed}");
    let hash = all[0]["tokenHash"].as_str().unwrap().to_string();

    let (status, body) =
        call(&f, "nobody", Method::DELETE, &format!("{tokens_uri}/{hash}"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "revoked another user's token: {body}");

    let repo_uri = format!("/addons/lore/repos/{}", f.repo);
    let (status, body) = call(&f, "nobody", Method::DELETE, &repo_uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "open policy deleted the repo: {body}");

    let (status, body) =
        call(&f, "repo-admin", Method::DELETE, &format!("{tokens_uri}/{hash}"), None).await;
    assert_eq!(status, StatusCode::OK, "lore.admin revokes other users' tokens: {body}");
}

/// The gates deny without the capability; these show they allow with it.
#[tokio::test]
async fn holders_of_the_new_capabilities_are_allowed() {
    let f = fixture().await;
    let approve = format!("/addons/lore/repos/{}/review/chat-u1/approve", f.repo);
    let (status, body) = call(&f, "approver", Method::POST, &approve, None).await;
    assert_ne!(status, StatusCode::FORBIDDEN, "lore.approve must pass the approve gate: {body}");

    let repo_uri = format!("/addons/lore/repos/{}", f.repo);
    let patch = Some(json!({ "auto_branch_on_upload": true }));
    let (status, body) = call(&f, "repo-admin", Method::PATCH, &repo_uri, patch.clone()).await;
    assert_eq!(status, StatusCode::OK, "lore.admin must PATCH: {body}");
    let (status, body) = call(&f, "owner", Method::PATCH, &repo_uri, patch).await;
    assert_eq!(status, StatusCode::OK, "the owner must PATCH: {body}");
}

/// Linking clones a repo by name from the shared Lore server. A name that is
/// already bound to another channel must not reach a caller who cannot
/// access that channel; a channel they can access still links.
#[tokio::test]
async fn linking_another_channels_repo_requires_membership_of_that_channel() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let secret =
        f.state.wdb.create_channel("secret", ChannelKind::Lore, owner, false).await.unwrap();
    f.state.wdb.add_channel_member(&secret, owner, MemberRole::Member).await.unwrap();

    // The fixture's service is Embedded, which refuses every link. Use a
    // Sidecar one whose CLI makes the clone target exist.
    let dir = f.commit_log.parent().unwrap().to_path_buf();
    let binary = dir.join("lore-sidecar-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             echo \"$*\" >> '{log}'\n\
             case \"$1\" in\n\
               clone) mkdir -p \"$3\" ;;\n\
               branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n\
               *) exit 0 ;;\n\
             esac\n",
            log = f.commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        mode: wabi_lore::LoreMode::Sidecar,
        lore_binary_path: binary,
        lore_data_dir: dir.join("lore-sidecar"),
        ..Default::default()
    }));
    lore.create_repo(numeric(&secret), owner as i64, "secret").await.unwrap();
    lore.create_repo(f.repo, owner as i64, "repo").await.unwrap();
    f.state.set_lore_service(lore.clone()).await;
    let _ = std::fs::remove_file(&f.commit_log);

    // committer holds lore.commit and is a member of `chat` and `repo`, not
    // of `secret`.
    let chat = f
        .state
        .wdb
        .list_channels(None)
        .await
        .unwrap()
        .into_iter()
        .find(|c| c.name == "chat")
        .unwrap();
    let chat_id = numeric(&chat.channel_id);
    let uri = format!("/addons/lore/repos/{chat_id}/link");
    let (status, body) =
        call(&f, "committer", Method::POST, &uri, Some(json!({ "repoName": "secret" }))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "linked a foreign channel's repo: {body}");
    assert!(
        !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("clone"),
        "a refused link still cloned"
    );
    assert!(lore.get_repo(chat_id).await.is_none(), "a refused link bound the repo");

    // The repo of a channel the committer is a member of still links.
    let (status, body) =
        call(&f, "committer", Method::POST, &uri, Some(json!({ "repoName": "repo" }))).await;
    assert_eq!(status, StatusCode::OK, "a member may link their channel's repo: {body}");
    assert_eq!(lore.get_repo(chat_id).await.unwrap().repo_name, "repo");
}

/// Refusing a name bound to a channel the caller cannot access must not
/// confirm that such a channel holds a repo under that name. The answer has
/// to match what the same caller gets for a name nobody has bound: the
/// lore.admin refusal for a committer, the failed clone for a lore.admin.
#[tokio::test]
async fn linking_another_channels_repo_answers_like_a_missing_repo() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let secret =
        f.state.wdb.create_channel("secret", ChannelKind::Lore, owner, false).await.unwrap();
    f.state.wdb.add_channel_member(&secret, owner, MemberRole::Member).await.unwrap();

    // As `sidecar_lore`, except that cloning a name the Lore server does not
    // hold fails.
    let dir = f.commit_log.parent().unwrap().to_path_buf();
    let binary = dir.join("lore-sidecar-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             echo \"$*\" >> '{log}'\n\
             case \"$1\" in\n\
               clone) case \"$2\" in */nope) exit 1 ;; *) mkdir -p \"$3\" ;; esac ;;\n\
               branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n\
               *) exit 0 ;;\n\
             esac\n",
            log = f.commit_log.display()
        ),
    );
    let lore = Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        mode: wabi_lore::LoreMode::Sidecar,
        lore_binary_path: binary,
        lore_data_dir: dir.join("lore-sidecar"),
        ..Default::default()
    }));
    lore.create_repo(numeric(&secret), owner as i64, "secret").await.unwrap();
    f.state.set_lore_service(lore.clone()).await;
    // repo-admin may also edit Lore here, so an unbound name reaches the
    // clone. Neither it nor committer is a member of `secret`.
    f.state
        .lore_roles
        .upsert(LoreRoleDef {
            id: "repo-admin".into(),
            name: "repo-admin".into(),
            description: String::new(),
            capabilities: vec!["lore.commit".into(), "lore.admin".into()],
        })
        .unwrap();
    let _ = std::fs::remove_file(&f.commit_log);

    let chat_id = chat_id(&f).await;
    let uri = format!("/addons/lore/repos/{chat_id}/link");
    for who in ["committer", "repo-admin"] {
        let (bound_status, bound_body) =
            call(&f, who, Method::POST, &uri, Some(json!({ "repoName": "secret" }))).await;
        let (missing_status, missing_body) =
            call(&f, who, Method::POST, &uri, Some(json!({ "repoName": "nope" }))).await;
        assert!(lore.get_repo(chat_id).await.is_none(), "{who}: a refused link bound a repo");
        assert!(
            !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("/secret"),
            "{who}: a refused link still cloned the foreign repo"
        );
        assert!(
            bound_status.is_client_error() || bound_status.is_server_error(),
            "{who} linked a foreign channel's repo: {bound_status} {bound_body}"
        );
        assert_eq!(
            bound_status, missing_status,
            "{who}: a name bound to an inaccessible channel must answer like a missing repo: \
             {bound_body} vs {missing_body}"
        );
        assert_eq!(bound_body, missing_body, "{who}: the body must not reveal the binding");
        assert!(
            !bound_body.to_string().contains("channel"),
            "{who}: the refusal mentions another channel: {bound_body}"
        );
    }
}

/// A Sidecar LoreService whose CLI logs argv to `f.commit_log` and makes the
/// clone target exist, as in
/// `linking_another_channels_repo_requires_membership_of_that_channel`.
fn sidecar_lore(f: &Fixture) -> Arc<wabi_lore::LoreService> {
    let dir = f.commit_log.parent().unwrap().to_path_buf();
    let binary = dir.join("lore-sidecar-fixture");
    fake_program::install_program(
        &binary,
        format!(
            "#!/bin/sh\n\
             echo \"$*\" >> '{log}'\n\
             case \"$1\" in\n\
               clone) mkdir -p \"$3\" ;;\n\
               branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n\
               *) exit 0 ;;\n\
             esac\n",
            log = f.commit_log.display()
        ),
    );
    Arc::new(wabi_lore::LoreService::new(wabi_lore::LoreConfig {
        enabled: true,
        mode: wabi_lore::LoreMode::Sidecar,
        lore_binary_path: binary,
        lore_data_dir: dir.join("lore-sidecar"),
        ..Default::default()
    }))
}

async fn chat_id(f: &Fixture) -> i64 {
    let chat = f
        .state
        .wdb
        .list_channels(None)
        .await
        .unwrap()
        .into_iter()
        .find(|c| c.name == "chat")
        .unwrap();
    numeric(&chat.channel_id)
}

/// The repo name goes into the clone URL. Another spelling of a foreign
/// channel's repo name must not slip past the membership check.
#[tokio::test]
async fn linking_another_channels_repo_by_an_equivalent_spelling_is_refused() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let secret =
        f.state.wdb.create_channel("secret", ChannelKind::Lore, owner, false).await.unwrap();
    f.state.wdb.add_channel_member(&secret, owner, MemberRole::Member).await.unwrap();
    let lore = sidecar_lore(&f);
    lore.create_repo(numeric(&secret), owner as i64, "secret").await.unwrap();
    f.state.set_lore_service(lore.clone()).await;
    let _ = std::fs::remove_file(&f.commit_log);

    let chat_id = chat_id(&f).await;
    let uri = format!("/addons/lore/repos/{chat_id}/link");
    for name in ["x/../secret", "secret/", "./secret", " secret", "Secret", "%73ecret", "..", ""] {
        let (status, body) =
            call(&f, "committer", Method::POST, &uri, Some(json!({ "repoName": name }))).await;
        assert!(
            matches!(status, StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN),
            "{name:?} linked a foreign channel's repo: {status} {body}"
        );
        assert!(
            !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("clone"),
            "{name:?} still reached `lore clone`"
        );
        assert!(lore.get_repo(chat_id).await.is_none(), "{name:?} bound the repo");
    }
}

/// A channel deletion leaves its Lore binding behind. The owner can still
/// re-link that repo elsewhere; a plain committer cannot pick up its history.
#[tokio::test]
async fn owner_can_relink_the_repo_of_a_deleted_channel() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let old =
        f.state.wdb.create_channel("old-art", ChannelKind::Lore, owner, false).await.unwrap();
    f.state.wdb.add_channel_member(&old, owner, MemberRole::Member).await.unwrap();
    let lore = sidecar_lore(&f);
    lore.create_repo(numeric(&old), owner as i64, "old-art").await.unwrap();
    f.state.set_lore_service(lore.clone()).await;
    f.state.wdb.delete_channel(&old, owner).await.unwrap();

    let chat_id = chat_id(&f).await;
    let uri = format!("/addons/lore/repos/{chat_id}/link");
    let (status, body) =
        call(&f, "committer", Method::POST, &uri, Some(json!({ "repoName": "old-art" }))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a committer took a deleted channel's repo: {body}");
    assert!(lore.get_repo(chat_id).await.is_none());

    let (status, body) =
        call(&f, "owner", Method::POST, &uri, Some(json!({ "repoName": "old-art" }))).await;
    assert_eq!(status, StatusCode::OK, "owner could not relink a deleted channel's repo: {body}");
    assert_eq!(lore.get_repo(chat_id).await.unwrap().repo_name, "old-art");
}

/// Nobody is a member of a deleted room any more. Its project can still be deleted, by the
/// owner, with every byte of it.
#[tokio::test]
async fn the_owner_can_delete_the_project_of_a_deleted_room() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let lore = f.state.lore_service.read().await.as_ref().unwrap().clone();
    let tree = f.commit_log.parent().unwrap().join("lore").join(f.repo.to_string());
    assert!(tree.is_dir());
    f.state.wdb.delete_channel(&format!("ch_{:x}", f.repo), owner).await.unwrap();

    let uri = format!("/addons/lore/repos/{}", f.repo);
    for who in ["committer", "almost-admin"] {
        let (status, body) = call(&f, who, Method::DELETE, &uri, None).await;
        assert!(status.is_client_error(), "{who} deleted it: {body}");
        assert!(tree.is_dir(), "{who}");
    }
    let (status, body) = call(&f, "owner", Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(!tree.exists());
    assert!(lore.get_repo(f.repo).await.is_none());
    assert!(f.state.wdb.lore_get_repo(f.repo).await.unwrap().is_none());

    let (status, body) = call(&f, "owner", Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
}

/// A detached repo keeps its history on the Lore server, and nothing records
/// which channel it belonged to. A committer must not re-link it from another
/// channel; that needs lore.admin.
#[tokio::test]
async fn linking_a_detached_repo_of_another_channel_is_refused() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let secret =
        f.state.wdb.create_channel("secret", ChannelKind::Lore, owner, false).await.unwrap();
    f.state.wdb.add_channel_member(&secret, owner, MemberRole::Member).await.unwrap();
    let lore = sidecar_lore(&f);
    lore.create_repo(numeric(&secret), owner as i64, "secret").await.unwrap();
    f.state.set_lore_service(lore.clone()).await;

    let del = format!("/addons/lore/repos/{}?mode=detach", numeric(&secret));
    let (status, body) = call(&f, "owner", Method::DELETE, &del, None).await;
    assert_eq!(status, StatusCode::OK, "owner must detach: {body}");
    let _ = std::fs::remove_file(&f.commit_log);

    let chat_id = chat_id(&f).await;
    let uri = format!("/addons/lore/repos/{chat_id}/link");
    let (status, body) =
        call(&f, "committer", Method::POST, &uri, Some(json!({ "repoName": "secret" }))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "re-linked a detached foreign repo: {body}");
    assert!(!std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("clone"));
    assert!(lore.get_repo(chat_id).await.is_none());
}

fn refusal_names_lore_admin(body: &Value) -> bool {
    body.to_string().contains("lore.admin")
}

/// Owner's answer 35: bringing back a detached project whose files were kept
/// needs lore.admin, whether by re-creating it, linking a name onto it or
/// registering a mirror over it. A project on a fresh channel still needs
/// only commit rights.
#[tokio::test]
async fn recreating_a_detached_repo_needs_lore_admin() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let service = || async { f.state.lore_service.read().await.as_ref().unwrap().clone() };

    // Part 1: the Embedded fixture, POST /repos and POST /repos/{id}/external.
    let del = format!("/addons/lore/repos/{}?mode=detach", f.repo);
    let (status, body) = call(&f, "owner", Method::DELETE, &del, None).await;
    assert_eq!(status, StatusCode::OK, "owner must detach: {body}");
    let state_file = f.commit_log.parent().unwrap().join("lore").join(f.repo.to_string()).join(".wabi-repo.json");
    let kept = std::fs::read(&state_file).expect("detach keeps .wabi-repo.json");

    let assert_untouched = |who: &str, what: &str| {
        let f = &f;
        let kept = kept.clone();
        let state_file = state_file.clone();
        let label = format!("{who} {what}");
        async move {
            assert!(service().await.get_repo(f.repo).await.is_none(), "{label}: repo came back");
            assert!(
                f.state.wdb.lore_get_repo(f.repo).await.unwrap().is_none(),
                "{label}: a binding was recorded"
            );
            assert_eq!(std::fs::read(&state_file).unwrap(), kept, "{label}: kept files changed");
        }
    };

    let create = json!({ "channelId": f.repo, "repoName": "repo" });
    for who in ["committer", "almost-admin"] {
        let (status, body) =
            call(&f, who, Method::POST, "/addons/lore/repos", Some(create.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} re-created a detached repo: {body}");
        assert!(refusal_names_lore_admin(&body), "{who}: {body}");
        assert_untouched(who, "POST /repos").await;
    }

    let mirror = json!({ "name": "m", "upstream_url": "https://example.invalid/x.git" });
    let uri = format!("/addons/lore/repos/{}/external", f.repo);
    let (status, body) = call(&f, "committer", Method::POST, &uri, Some(mirror.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "committer mirrored over a detached repo: {body}");
    assert!(refusal_names_lore_admin(&body), "{body}");
    assert_untouched("committer", "POST /external").await;

    // Allowed: the owner brings it back, adopting the kept tree.
    let (status, body) = call(&f, "owner", Method::POST, "/addons/lore/repos", Some(create)).await;
    assert_eq!(status, StatusCode::OK, "the owner may bring it back: {body}");
    let back = service().await.get_repo(f.repo).await.expect("adopted");
    assert!(matches!(back.class, wabi_lore::RepoClass::Native), "{:?}", back.class);

    // Allowed: a fresh Lore channel still needs only commit rights.
    let committer = f.state.wdb.get_user_by_username("committer").await.unwrap().unwrap().user_id;
    let fresh = f.state.wdb.create_channel("fresh", ChannelKind::Lore, owner, false).await.unwrap();
    let fresh2 = f.state.wdb.create_channel("fresh2", ChannelKind::Lore, owner, false).await.unwrap();
    for ch in [&fresh, &fresh2] {
        f.state.wdb.add_channel_member(ch, owner, MemberRole::Member).await.unwrap();
        f.state.wdb.add_channel_member(ch, committer, MemberRole::Member).await.unwrap();
    }
    let (status, body) = call(
        &f,
        "committer",
        Method::POST,
        "/addons/lore/repos",
        Some(json!({ "channelId": numeric(&fresh), "repoName": "fresh" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "a committer may create on a fresh channel: {body}");
    let uri = format!("/addons/lore/repos/{}/external", numeric(&fresh2));
    let (status, body) = call(&f, "committer", Method::POST, &uri, Some(mirror)).await;
    assert!(
        status != StatusCode::FORBIDDEN && status != StatusCode::UNPROCESSABLE_ENTITY,
        "a mirror on a fresh channel is not a lore.admin matter: {status} {body}"
    );
    assert!(!refusal_names_lore_admin(&body), "{body}");

    // Part 2: a Sidecar service, POST /repos/{id}/link onto a detached channel.
    let sidecar = sidecar_lore(&f);
    let chat_id = chat_id(&f).await;
    sidecar.create_repo(f.repo, owner as i64, "repo").await.unwrap();
    sidecar.create_repo(chat_id, owner as i64, "chat").await.unwrap();
    f.state.set_lore_service(sidecar.clone()).await;
    let del = format!("/addons/lore/repos/{chat_id}?mode=detach");
    let (status, body) = call(&f, "owner", Method::DELETE, &del, None).await;
    assert_eq!(status, StatusCode::OK, "owner must detach chat: {body}");
    let _ = std::fs::remove_file(&f.commit_log);

    let uri = format!("/addons/lore/repos/{chat_id}/link");
    let link = json!({ "repoName": "repo" });
    let (status, body) = call(&f, "committer", Method::POST, &uri, Some(link.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "committer linked onto kept files: {body}");
    assert!(refusal_names_lore_admin(&body), "{body}");
    assert!(
        !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("clone"),
        "a refused link still cloned"
    );
    assert!(sidecar.get_repo(chat_id).await.is_none(), "a refused link bound the repo");

    let (status, body) = call(&f, "owner", Method::POST, &uri, Some(link)).await;
    assert_eq!(status, StatusCode::OK, "the owner may link onto kept files: {body}");
}

/// Owner's answer 35: importing from git over a channel's existing (empty)
/// repo adopts it and makes the caller its creator, so it needs lore.admin,
/// the same as re-creating it. The refusal comes before any clone.
#[tokio::test]
async fn importing_over_an_existing_repo_needs_lore_admin() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let user_id = |name: &'static str| {
        let f = &f;
        async move { f.state.wdb.get_user_by_username(name).await.unwrap().unwrap().user_id }
    };
    let committer = user_id("committer").await;
    let almost_admin = user_id("almost-admin").await;
    let channel = f.state.wdb.create_channel("plain", ChannelKind::Lore, owner, false).await.unwrap();
    for uid in [owner, committer, almost_admin] {
        f.state.wdb.add_channel_member(&channel, uid, MemberRole::Member).await.unwrap();
    }
    let p = numeric(&channel);

    let (status, body) = call(
        &f,
        "committer",
        Method::POST,
        "/addons/lore/repos",
        Some(json!({ "channelId": p, "repoName": "plain" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "a committer creates a project: {body}");

    let unchanged = |who: &'static str| {
        let f = &f;
        async move {
            let lore = f.state.lore_service.read().await.as_ref().unwrap().clone();
            let repo = lore.get_repo(p).await.unwrap_or_else(|| panic!("{who}: repo removed"));
            assert_eq!(repo.created_by, committer as i64, "{who} took the project over");
            assert_eq!(repo.repo_name, "plain", "{who} renamed the project");
            let record = f.state.wdb.lore_get_repo(p).await.unwrap().expect("binding kept");
            assert_eq!(record.created_by, committer as i64, "{who} rewrote the binding");
            assert_eq!(record.repo_name, "plain", "{who} renamed the binding");
        }
    };

    let import = json!({
        "channel_id": p,
        "upstream_url": "https://example.invalid/x.git",
        "name": "x",
    });
    for who in ["almost-admin", "committer"] {
        let (status, body) =
            call(&f, who, Method::POST, "/addons/lore/repos/import", Some(import.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} imported over an existing repo: {body}");
        assert!(refusal_names_lore_admin(&body), "{who}: {body}");
        unchanged(who).await;
    }

    // Allowed: the owner holds lore.admin and outranks the committer. The
    // clone itself may fail offline.
    let (status, body) =
        call(&f, "owner", Method::POST, "/addons/lore/repos/import", Some(import)).await;
    assert_ne!(status, StatusCode::FORBIDDEN, "the owner may import over the project: {body}");
}

/// Owner's answer 35: linking a repo name over a channel's existing project
/// replaces it and makes the caller its creator, the same takeover as
/// re-creating or importing over it, so it needs lore.admin. The refusal
/// comes before any clone, and it holds even for the project's own creator.
#[tokio::test]
async fn linking_over_an_existing_repo_needs_lore_admin() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let committer = f.state.wdb.get_user_by_username("committer").await.unwrap().unwrap().user_id;
    let sidecar = sidecar_lore(&f);
    sidecar.create_repo(f.repo, committer as i64, "repo").await.unwrap();
    f.state.set_lore_service(sidecar.clone()).await;
    // A plain member's project: the binding names the committer too, so the
    // rank rule (which protects staff creators only) does not refuse.
    f.state.wdb.lore_create_repo(f.repo, "repo", "sidecar://repo", committer as i64).await.unwrap();
    assert_eq!(
        f.state.wdb.lore_get_repo(f.repo).await.unwrap().unwrap().created_by,
        committer as i64
    );
    let _ = std::fs::remove_file(&f.commit_log);

    let uri = format!("/addons/lore/repos/{}/link", f.repo);
    let link = json!({ "repoName": "repo" });
    for who in ["almost-admin", "committer"] {
        let (status, body) = call(&f, who, Method::POST, &uri, Some(link.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} linked over an existing repo: {body}");
        assert!(refusal_names_lore_admin(&body), "{who}: {body}");
        assert_eq!(
            sidecar.get_repo(f.repo).await.expect("repo kept").created_by,
            committer as i64,
            "{who} took the project over"
        );
        assert_eq!(
            f.state.wdb.lore_get_repo(f.repo).await.unwrap().expect("binding kept").created_by,
            committer as i64,
            "{who} rewrote the binding"
        );
        assert!(
            !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("clone"),
            "{who}: a refused link still cloned"
        );
    }

    // Allowed: the owner holds lore.admin and outranks the committer.
    let (status, body) = call(&f, "owner", Method::POST, &uri, Some(link)).await;
    assert_eq!(status, StatusCode::OK, "the owner may link over the project: {body}");
    assert_eq!(sidecar.get_repo(f.repo).await.unwrap().created_by, owner as i64);
}

async fn time_out(f: &Fixture, channel: &str, username: &str) {
    let uid = f.state.wdb.get_user_by_username(username).await.unwrap().unwrap().user_id;
    let expires = (chrono::Utc::now().timestamp() + 3600) as u64;
    f.state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(channel, uid as i64, "contract timeout", Some(expires))
        .await
        .unwrap();
}

/// Timeouts stop write paths everywhere (channel_access::require_participation).
/// A member timed out in the repo channel cannot change the repo through any
/// Lore write, and can still read it.
#[tokio::test]
async fn a_member_timed_out_in_the_repo_channel_cannot_write_but_can_still_read() {
    let f = fixture().await;
    let base = format!("/addons/lore/repos/{}", f.repo);
    let file = format!("{base}/files/notes.txt");

    // Control: before the timeout the member may write.
    let (status, body) = call(&f, "almost-admin", Method::PUT, &file, Some(json!("v1"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let cli_before = std::fs::read_to_string(&f.commit_log).unwrap_or_default();

    time_out(&f, &format!("ch_{:x}", f.repo), "almost-admin").await;

    let lock = format!("{base}/lock/a.bin");
    let writes = [
        (Method::PUT, file.clone(), Some(json!("v2"))),
        (Method::DELETE, file.clone(), Some(json!({}))),
        (Method::POST, lock.clone(), None),
        (Method::DELETE, lock.clone(), None),
        (Method::POST, format!("{base}/branches"), Some(json!({ "name": "f" }))),
        (Method::POST, format!("{base}/branches/chat-u1/merge"), None),
        (Method::POST, format!("{base}/review/chat-u1/approve"), None),
        (Method::POST, format!("{base}/review/chat-u1/reject"), None),
    ];
    for (method, uri, body) in writes {
        let (status, reply) = call(&f, "almost-admin", method.clone(), &uri, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "timed-out {method} {uri}: {reply}");
    }
    assert_eq!(
        std::fs::read_to_string(&f.commit_log).unwrap_or_default(),
        cli_before,
        "a refused write by a timed-out member reached the Lore CLI"
    );

    // Reads stay open during a timeout.
    for uri in [format!("{base}/files"), file.clone(), format!("{base}/branches")] {
        let (status, reply) = call(&f, "almost-admin", Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "timed-out member must still read {uri}: {reply}");
    }
}

/// A promote commits to the repo and posts a chat announcement as the caller
/// in the origin channel. A timeout in either channel refuses it.
#[tokio::test]
async fn a_member_timed_out_in_either_channel_cannot_promote() {
    let f = fixture().await;
    let chat = f
        .state
        .wdb
        .list_channels(None)
        .await
        .unwrap()
        .into_iter()
        .find(|c| c.name == "chat")
        .unwrap()
        .channel_id;
    let promote = |path: &str| {
        Some(json!({
            "message_id": f.message_id,
            "file_url": "/uploads/art.png",
            "repo_channel_id": f.repo,
            "path": path,
            "mode": "direct",
        }))
    };
    let messages_before = f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len();

    time_out(&f, &chat, "almost-admin").await;
    time_out(&f, &format!("ch_{:x}", f.repo), "approver").await;
    for who in ["almost-admin", "approver"] {
        let (status, body) =
            call(&f, who, Method::POST, "/addons/lore/promote/from-message", promote(who)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "timed-out {who} promoted: {body}");
    }
    assert!(!f.commit_log.exists(), "a refused promote reached the Lore CLI");
    assert_eq!(
        f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len(),
        messages_before,
        "a refused promote posted an announcement"
    );
    assert!(f.state.wdb.lore_promotes_for_message(&f.message_id).await.unwrap().is_empty());

    // A member timed out nowhere still promotes.
    let (status, body) =
        call(&f, "committer", Method::POST, "/addons/lore/promote/from-message", promote("ok")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

async fn chat_channel(f: &Fixture) -> String {
    f.state
        .wdb
        .list_channels(None)
        .await
        .unwrap()
        .into_iter()
        .find(|c| c.name == "chat")
        .unwrap()
        .channel_id
}

fn promote_body(f: &Fixture, path: &str) -> Value {
    json!({
        "message_id": f.message_id,
        "file_url": "/uploads/art.png",
        "repo_channel_id": f.repo,
        "path": path,
        "mode": "direct",
    })
}

/// A voice mute in the origin channel stops a promote, which would otherwise
/// publish a chat announcement there as the muted member.
#[tokio::test]
async fn a_muted_member_cannot_promote_into_the_muted_channel() {
    let f = fixture().await;
    let chat = chat_channel(&f).await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let muted =
        f.state.wdb.get_user_by_username("almost-admin").await.unwrap().unwrap().user_id;
    let messages_before = f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len();

    f.state.wdb.mute_user(&chat, owner, muted, i64::MAX).await.unwrap();
    let (status, body) = call(
        &f,
        "almost-admin",
        Method::POST,
        "/addons/lore/promote/from-message",
        Some(promote_body(&f, "muted")),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a muted member promoted: {body}");
    assert!(body.to_string().contains("muted"), "{body}");
    assert!(!f.commit_log.exists(), "a refused promote reached the Lore CLI");
    assert_eq!(
        f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len(),
        messages_before,
        "a refused promote posted an announcement"
    );
    assert!(f.state.wdb.lore_promotes_for_message(&f.message_id).await.unwrap().is_empty());

    // A member muted nowhere still promotes and announces it.
    let (status, body) = call(
        &f,
        "committer",
        Method::POST,
        "/addons/lore/promote/from-message",
        Some(promote_body(&f, "ok")),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["chat_announcement_posted"], json!(true), "{body}");
    assert_eq!(
        f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len(),
        messages_before + 1
    );
}

/// Answer 14: a promote posts a chat announcement as the caller, so in an
/// Announcement origin channel only a moderator or above may promote.
#[tokio::test]
async fn a_member_cannot_promote_from_an_announcement_channel() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let committer =
        f.state.wdb.get_user_by_username("committer").await.unwrap().unwrap().user_id;
    let news =
        f.state.wdb.create_channel("news", ChannelKind::Announcement, owner, false).await.unwrap();
    for user in [owner, committer] {
        f.state.wdb.add_channel_member(&news, user, MemberRole::Member).await.unwrap();
    }
    let message_id = f
        .state
        .wdb
        .send_message(
            &news,
            owner,
            "release art",
            false,
            &[FileAttachmentRecord {
                file_url: "/uploads/art.png".into(),
                file_name: "art.png".into(),
                file_size: 9,
            }],
        )
        .await
        .unwrap();
    let promote = |path: &str| {
        Some(json!({
            "message_id": message_id,
            "file_url": "/uploads/art.png",
            "repo_channel_id": f.repo,
            "path": path,
            "mode": "direct",
        }))
    };
    let messages_before = f.state.wdb.list_messages_typed(&news, 50).await.unwrap().len();

    let (status, body) =
        call(&f, "committer", Method::POST, "/addons/lore/promote/from-message", promote("member")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a member promoted from an announcement channel: {body}");
    assert!(
        body.to_string().contains("Only moderators and above can post in announcement channels"),
        "{body}"
    );
    assert!(!f.commit_log.exists(), "a refused promote reached the Lore CLI");
    assert!(f.state.wdb.lore_promotes_for_message(&message_id).await.unwrap().is_empty());
    assert_eq!(f.state.wdb.list_messages_typed(&news, 50).await.unwrap().len(), messages_before);

    // The same account as a moderator promotes. The staff role replaces the
    // Lore role slug, so the Moderator role gets the committer's Lore bundle.
    f.state
        .lore_roles
        .upsert(LoreRoleDef {
            id: "moderator".into(),
            name: "moderator".into(),
            description: String::new(),
            capabilities: vec!["lore.stage".into(), "lore.commit".into()],
        })
        .unwrap();
    f.state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": committer, "workspaceId": "default-workspace",
                    "role": "Moderator", "assignedBy": owner}),
        )
        .await
        .unwrap();
    let (status, body) =
        call(&f, "committer", Method::POST, "/addons/lore/promote/from-message", promote("moderator")).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["chat_announcement_posted"], json!(true), "{body}");
}

/// Answer 14: in a repository bound to an Announcement channel a Lore role
/// alone adds, changes and removes nothing. It only lets go of a lock.
#[tokio::test]
async fn a_member_cannot_add_to_a_lore_repo_bound_to_an_announcement_channel() {
    let f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let news =
        f.state.wdb.create_channel("news", ChannelKind::Announcement, owner, false).await.unwrap();
    for who in ["owner", "locker", "almost-admin", "repo-admin"] {
        let user = f.state.wdb.get_user_by_username(who).await.unwrap().unwrap().user_id;
        f.state.wdb.add_channel_member(&news, user, MemberRole::Member).await.unwrap();
    }
    let repo = numeric(&news);
    let lore = f.state.lore_service.read().await.clone().unwrap();
    lore.create_repo(repo, owner as i64, "news").await.unwrap();
    f.state.wdb.lore_create_repo(repo, "news", "embedded://news", owner as i64).await.unwrap();
    let _ = std::fs::remove_file(&f.commit_log);
    let lock = |file: &str| format!("/addons/lore/repos/{repo}/lock/{file}");

    let adds: Vec<(&str, Method, String, Option<Value>)> = vec![
        ("locker", Method::POST, lock("a.bin"), None),
        ("almost-admin", Method::POST, lock("a.bin"), None),
        ("almost-admin", Method::POST, format!("/addons/lore/repos/{repo}/branches"), Some(json!({"name": "b1"}))),
        ("almost-admin", Method::POST, format!("/addons/lore/repos/{repo}/branches/b1/merge"), Some(json!({"target": "main"}))),
        ("almost-admin", Method::POST, format!("/addons/lore/repos/{repo}/review/chat-u1/approve"), None),
        ("almost-admin", Method::POST, format!("/addons/lore/repos/{repo}/review/chat-u1/reject"), None),
        ("locker", Method::DELETE, format!("/addons/lore/repos/{repo}/files/rules.txt"), Some(json!({"message": "words of a member"}))),
        ("almost-admin", Method::DELETE, format!("/addons/lore/binding/{repo}"), None),
        ("repo-admin", Method::DELETE, format!("/addons/lore/repos/{repo}"), None),
        ("repo-admin", Method::PATCH, format!("/addons/lore/repos/{repo}"), Some(json!({"auto_branch_on_upload": true}))),
        ("almost-admin", Method::POST, "/addons/lore/promote/from-message".into(), Some(json!({
            "message_id": f.message_id, "file_url": "/uploads/art.png", "repo_channel_id": repo, "path": "p", "mode": "direct",
        }))),
    ];
    for (who, method, uri, body) in adds {
        let (status, answer) = call(&f, who, method, &uri, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{who} {uri}: {answer}");
        assert!(answer.to_string().contains("Only moderators and above"), "{who} {uri}: {answer}");
    }
    assert!(!f.commit_log.exists(), "a refused write reached the Lore CLI");

    // The owner locks; the member with the Lore right still unlocks and reads.
    let (status, body) = call(&f, "owner", Method::POST, &lock("a.bin"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for (who, method, uri) in [
        ("locker", Method::DELETE, lock("a.bin")),
        ("locker", Method::GET, format!("/addons/lore/repos/{repo}")),
    ] {
        let (_, answer) = call(&f, who, method, &uri, None).await;
        assert!(!answer.to_string().contains("Only moderators and above"), "{who} {uri}: {answer}");
    }

    // The same lock, by the same account as a moderator (a staff role replaces
    // the Lore role slug, so the Moderator role gets the lock right).
    f.state
        .lore_roles
        .upsert(LoreRoleDef {
            id: "moderator".into(),
            name: "moderator".into(),
            description: String::new(),
            capabilities: vec!["lore.lock".into()],
        })
        .unwrap();
    let locker = f.state.wdb.get_user_by_username("locker").await.unwrap().unwrap().user_id;
    f.state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({"userId": locker, "workspaceId": "default-workspace", "role": "Moderator", "assignedBy": owner}),
        )
        .await
        .unwrap();
    let (status, body) = call(&f, "locker", Method::POST, &lock("b.bin"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

/// The origin check runs before the promote waits on the Lore CLI. A ban that
/// lands while the commit is in flight must still keep the announcement out of
/// the channel: the commit stands, the chat post does not happen.
#[tokio::test]
async fn a_promote_in_flight_when_the_author_is_banned_posts_no_announcement() {
    let f = fixture().await;
    let chat = chat_channel(&f).await;
    let dir = f.commit_log.parent().unwrap().to_path_buf();
    let release = dir.join("release-commit");
    // Same protocol fixture, but `commit` waits for the test to release it.
    fake_program::install_program(
        &dir.join("lore-fixture"),
        format!(
            "#!/bin/sh\n\
             if [ \"$1\" = \"--offline\" ] && [ \"$2\" = \"--local\" ]; then shift 2; fi\n\
             echo \"$*\" >> '{log}'\n\
             case \"$1\" in\n\
               commit) while [ ! -f '{release}' ]; do sleep 0.05; done\n\
                 printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;\n\
               branch) [ \"$2\" = list ] && echo '* main' ; exit 0 ;;\n\
               *) exit 0 ;;\n\
             esac\n",
            log = f.commit_log.display(),
            release = release.display()
        ),
    );
    let messages_before = f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len();

    let request = Request::builder()
        .method(Method::POST)
        .uri("/addons/lore/promote/from-message")
        .header("authorization", format!("Bearer {}", f.tokens["almost-admin"]))
        .header("content-type", "application/json")
        .body(Body::from(promote_body(&f, "banned").to_string()))
        .unwrap();
    let app = f.app.clone();
    let promote = tokio::spawn(async move {
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        (status, serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null))
    });

    let started = tokio::time::Instant::now();
    while !std::fs::read_to_string(&f.commit_log).unwrap_or_default().contains("commit") {
        assert!(started.elapsed() < std::time::Duration::from_secs(30), "commit never started");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let uid = f.state.wdb.get_user_by_username("almost-admin").await.unwrap().unwrap().user_id;
    f.state
        .get_blacklist()
        .await
        .unwrap()
        .restrict_channel(&chat, uid as i64, "contract ban", None)
        .await
        .unwrap();
    std::fs::write(&release, b"").unwrap();

    let (status, body) = promote.await.unwrap();
    assert_eq!(status, StatusCode::OK, "the commit landed before the ban: {body}");
    assert_eq!(body["chat_announcement_posted"], json!(false), "{body}");
    let messages = f.state.wdb.list_messages_typed(&chat, 50).await.unwrap();
    assert_eq!(
        messages.len(),
        messages_before,
        "a banned member's promote announced in the channel: {:?}",
        messages.iter().map(|m| (m.author_user_id, &m.content)).collect::<Vec<_>>()
    );

    // A member neither banned nor muted still announces its promote.
    let (status, body) = call(
        &f,
        "committer",
        Method::POST,
        "/addons/lore/promote/from-message",
        Some(promote_body(&f, "ok")),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["chat_announcement_posted"], json!(true), "{body}");
    assert_eq!(
        f.state.wdb.list_messages_typed(&chat, 50).await.unwrap().len(),
        messages_before + 1
    );
}

/// Deleting, detaching or re-creating (taking over) a repo acts on the
/// account that created it. lore.admin is not enough when that account holds
/// a staff rank the caller does not strictly outrank; nobody acts on the
/// owner's repo. The owner acts on anyone's, and a creator on its own.
#[tokio::test]
async fn deleting_or_taking_over_a_repo_needs_to_outrank_its_creator() {
    let mut f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let admin = f.state.wdb.create_user("admin", None, "test-registered-hash").await.unwrap();
    f.state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": admin,
                "workspaceId": "default-workspace",
                "role": "Admin",
                "assignedBy": owner,
            }),
        )
        .await
        .unwrap();
    let repo_channel = format!("ch_{:x}", f.repo);
    f.state.wdb.add_channel_member(&repo_channel, admin, MemberRole::Member).await.unwrap();
    f.tokens.insert("admin", jwt(&f.state, admin, "admin"));

    async fn lore(f: &Fixture) -> Arc<wabi_lore::LoreService> {
        f.state.lore_service.read().await.as_ref().unwrap().clone()
    }
    async fn unchanged(f: &Fixture, owner: u64, what: &str) {
        let repo = lore(f).await.get_repo(f.repo).await;
        let repo = repo.unwrap_or_else(|| panic!("a refused {what} removed the repo"));
        assert_eq!(repo.repo_name, "repo", "a refused {what} renamed the repo");
        assert_eq!(repo.created_by, owner as i64, "a refused {what} took the repo over");
        assert!(!repo.auto_branch_on_upload, "a refused {what} turned review on");
        let record = f.state.wdb.lore_get_repo(f.repo).await.unwrap();
        let record = record.unwrap_or_else(|| panic!("a refused {what} dropped the binding"));
        assert_eq!(record.created_by, owner as i64, "a refused {what} rewrote the binding");
    }

    // A non-owner admin holds lore.admin but cannot act on the owner's repo.
    let uri = format!("/addons/lore/repos/{}", f.repo);
    for mode in ["delete", "detach"] {
        let (status, body) =
            call(&f, "admin", Method::DELETE, &format!("{uri}?mode={mode}"), None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "an admin could {mode} the owner's repo: {body}");
        unchanged(&f, owner, mode).await;
    }
    let takeover = json!({ "channelId": f.repo, "repoName": "renamed", "autoBranchOnUpload": true });
    let (status, body) =
        call(&f, "admin", Method::POST, "/addons/lore/repos", Some(takeover)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin took over the owner's repo: {body}");
    unchanged(&f, owner, "re-create").await;
    // Importing over the owner's empty repo adopts it and resets created_by:
    // the same takeover. The refusal comes before any clone, so an
    // unreachable URL is fine (without the rank check this is not a 403).
    let import = json!({
        "channel_id": f.repo,
        "upstream_url": "https://example.invalid/owner/project.git",
        "name": "imported",
    });
    let (status, body) =
        call(&f, "admin", Method::POST, "/addons/lore/repos/import", Some(import)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin imported over the owner's repo: {body}");
    unchanged(&f, owner, "import").await;

    // The admin's own repo: the owner may delete it, the admin may detach its own.
    let theirs =
        f.state.wdb.create_channel("theirs", ChannelKind::Lore, owner, false).await.unwrap();
    for uid in [owner, admin] {
        f.state.wdb.add_channel_member(&theirs, uid, MemberRole::Member).await.unwrap();
    }
    let theirs = numeric(&theirs);
    let create = json!({ "channelId": theirs, "repoName": "theirs" });
    let (status, body) =
        call(&f, "admin", Method::POST, "/addons/lore/repos", Some(create.clone())).await;
    assert_eq!(status, StatusCode::OK, "an admin creates a repo: {body}");
    let (status, body) =
        call(&f, "owner", Method::DELETE, &format!("/addons/lore/repos/{theirs}?mode=delete"), None)
            .await;
    assert_eq!(status, StatusCode::OK, "the owner deletes an admin's repo: {body}");
    assert!(lore(&f).await.get_repo(theirs).await.is_none());
    let (status, body) = call(&f, "admin", Method::POST, "/addons/lore/repos", Some(create)).await;
    assert_eq!(status, StatusCode::OK, "an admin creates a repo again: {body}");
    // The owner outranks the admin, so the rank check lets it import over
    // the admin's repo (the clone itself may fail offline).
    let import = json!({
        "channel_id": theirs,
        "upstream_url": "https://example.invalid/x.git",
        "name": "t",
    });
    let (status, body) =
        call(&f, "owner", Method::POST, "/addons/lore/repos/import", Some(import)).await;
    assert_ne!(status, StatusCode::FORBIDDEN, "the owner may import over an admin's repo: {body}");
    let (status, body) =
        call(&f, "admin", Method::DELETE, &format!("/addons/lore/repos/{theirs}?mode=detach"), None)
            .await;
    assert_eq!(status, StatusCode::OK, "an admin detaches its own repo: {body}");
    assert!(lore(&f).await.get_repo(theirs).await.is_none());

    // Re-linking over the owner's repo is the same takeover.
    let sidecar = sidecar_lore(&f);
    sidecar.create_repo(f.repo, owner as i64, "repo").await.unwrap();
    f.state.set_lore_service(sidecar.clone()).await;
    let (status, body) = call(
        &f,
        "admin",
        Method::POST,
        &format!("/addons/lore/repos/{}/link", f.repo),
        Some(json!({ "repoName": "repo" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an admin re-linked over the owner's repo: {body}");
    assert_eq!(sidecar.get_repo(f.repo).await.unwrap().created_by, owner as i64);
}

/// The rank check also holds when WabiDB lost the binding but the Lore
/// service still holds the owner's repo (a failed `lore_create_repo` write).
#[tokio::test]
async fn deleting_a_repo_missing_its_binding_still_needs_to_outrank_its_creator() {
    let mut f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let admin = f.state.wdb.create_user("admin", None, "test-registered-hash").await.unwrap();
    f.state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": admin,
                "workspaceId": "default-workspace",
                "role": "Admin",
                "assignedBy": owner,
            }),
        )
        .await
        .unwrap();
    let repo_channel = format!("ch_{:x}", f.repo);
    f.state.wdb.add_channel_member(&repo_channel, admin, MemberRole::Member).await.unwrap();
    f.tokens.insert("admin", jwt(&f.state, admin, "admin"));

    // Drop only the WabiDB binding; the Lore service still holds the owner's repo.
    f.state.wdb.lore_delete_repo(f.repo, owner as i64).await.unwrap();
    assert!(f.state.wdb.lore_get_repo(f.repo).await.unwrap().is_none());
    let lore = f.state.lore_service.read().await.as_ref().unwrap().clone();
    assert_eq!(lore.get_repo(f.repo).await.unwrap().created_by, owner as i64);

    for mode in ["delete", "detach"] {
        let uri = format!("/addons/lore/repos/{}?mode={mode}", f.repo);
        let (status, body) = call(&f, "admin", Method::DELETE, &uri, None).await;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "an admin could {mode} the owner's unbound repo: {body}"
        );
        assert!(lore.get_repo(f.repo).await.is_some(), "a refused {mode} removed the repo");
    }
}

/// A channel's Lore binding belongs to that channel. An account that holds
/// lore.manage-binding and can see the target repo, but is not in the chat,
/// can neither read nor change the chat's binding.
#[tokio::test]
async fn outsider_cannot_read_or_change_a_channels_lore_binding() {
    let mut f = fixture().await;
    let owner = f.state.owner_user_id.read().await.unwrap() as u64;
    let outsider = f.state.wdb.create_user("outsider", None, "test-registered-hash").await.unwrap();
    f.state
        .wdb
        .ingest_event(
            "rbac",
            "assign_role",
            &json!({
                "userId": outsider,
                "workspaceId": "default-workspace",
                "role": "binder",
                "assignedBy": owner,
            }),
        )
        .await
        .unwrap();
    let repo_channel = format!("ch_{:x}", f.repo);
    f.state.wdb.add_channel_member(&repo_channel, outsider, MemberRole::Member).await.unwrap();
    f.tokens.insert("outsider", jwt(&f.state, outsider, "outsider"));

    let uri = format!("/addons/lore/binding/{}", chat_id(&f).await);
    let binding = |path: &str| Some(json!({ "repo_channel_id": f.repo, "path": path, "mode": "stage" }));
    let (status, body) = call(&f, "binder", Method::PUT, &uri, binding("/art")).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (status, body) = call(&f, "outsider", Method::GET, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an outsider read the chat's binding: {body}");
    let (status, body) = call(&f, "outsider", Method::PUT, &uri, binding("/forged")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an outsider rewrote the chat's binding: {body}");
    let (status, body) = call(&f, "outsider", Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "an outsider removed the chat's binding: {body}");

    let (status, body) = call(&f, "binder", Method::GET, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["binding"]["path"], "/art", "a refused request changed the binding: {body}");
}

/// Changing a binding is a write in the chat, so a timeout there stops it.
/// Reading it stays open, as for every other Lore read.
#[tokio::test]
async fn member_timed_out_in_the_chat_cannot_change_its_binding_but_can_read_it() {
    let f = fixture().await;
    let uri = format!("/addons/lore/binding/{}", chat_id(&f).await);
    let binding = |path: &str| Some(json!({ "repo_channel_id": f.repo, "path": path, "mode": "stage" }));
    let (status, body) = call(&f, "binder", Method::PUT, &uri, binding("/art")).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    time_out(&f, &chat_channel(&f).await, "binder").await;

    let (status, body) = call(&f, "binder", Method::PUT, &uri, binding("/timed")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a timed-out member rewrote the binding: {body}");
    let (status, body) = call(&f, "binder", Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a timed-out member removed the binding: {body}");

    let (status, body) = call(&f, "binder", Method::GET, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "a timed-out member must still read the binding: {body}");
    assert_eq!(body["binding"]["path"], "/art", "a refused request changed the binding: {body}");
}

/// Promote state names the repo, path and revision a chat attachment landed
/// on. Only members of the chat the message was posted in may read it.
#[tokio::test]
async fn promote_state_is_hidden_from_non_members_of_the_channel() {
    let mut f = fixture().await;
    let (status, body) = call(
        &f,
        "committer",
        Method::POST,
        "/addons/lore/promote/from-message",
        Some(promote_body(&f, "assets")),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let stranger = f.state.wdb.create_user("stranger", None, "test-registered-hash").await.unwrap();
    f.tokens.insert("stranger", jwt(&f.state, stranger, "stranger"));
    let uri = format!("/addons/lore/promotes/{}", f.message_id);

    let (status, body) = call(&f, "stranger", Method::GET, &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "a stranger read the promote state: {body}");
    assert!(body.get("promotes").is_none(), "a refusal carried promote state: {body}");

    let (status, body) = call(&f, "committer", Method::GET, &uri, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(
        !body["promotes"].as_array().map(Vec::is_empty).unwrap_or(true),
        "a member must see the promote: {body}"
    );
}

/// A guest who is in both rooms, with Lore open to everybody.
async fn with_guest(f: &mut Fixture) -> u64 {
    let guest = f.state.wdb.create_user("Guest_visitor", None, "").await.unwrap();
    for channel in f.state.wdb.list_channels(None).await.unwrap() {
        f.state.wdb.add_channel_member(&channel.channel_id, guest, MemberRole::Member).await.unwrap();
    }
    let now = chrono::Utc::now().timestamp();
    let token = jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &JwtClaims {
            sub: guest.to_string(), username: "Guest_visitor".into(), is_guest: true, exp: now + 3600, iat: now,
            jti: uuid::Uuid::new_v4().to_string(), stepup: false, token_type: "access".into(),
        },
        &jsonwebtoken::EncodingKey::from_secret(f.state.config.jwt_secret.as_bytes()),
    )
    .unwrap();
    f.tokens.insert("guest", token);
    f.state.lore_roles.set_default_policy("open").unwrap();
    guest
}

async fn give_role(f: &Fixture, user: u64, role: &str) {
    f.state.wdb.ingest_event("rbac", "assign_role", &json!({
        "userId": user, "workspaceId": "default-workspace", "role": role, "assignedBy": 1,
    })).await.unwrap();
}

fn commits(f: &Fixture) -> String {
    std::fs::read_to_string(&f.commit_log).unwrap_or_default()
}

const GUEST_REFUSED: &str = "Guests cannot change Lore files";

/// Owner's answer 5: off unless an admin turned "Guests may change files" on.
#[tokio::test]
async fn guests_cannot_change_lore_files_unless_the_setting_allows_it() {
    let mut f = fixture().await;
    let guest = with_guest(&mut f).await;
    let base = format!("/addons/lore/repos/{}/files/assets", f.repo);
    let writes = |f: &Fixture| vec![
        (Method::PUT, format!("{base}/g.txt"), Some(json!("bytes"))),
        (Method::DELETE, format!("{base}/a.txt"), Some(json!({"message": "gone"}))),
        (Method::POST, "/addons/lore/recordings?filename=r.webm".to_string(), Some(json!("bytes"))),
        (Method::POST, "/addons/lore/promote/from-message".to_string(), Some(promote_body(f, "assets/art.png"))),
    ];
    for role in [None, Some("artist")] {
        if let Some(role) = role { give_role(&f, guest, role).await; }
        for (method, uri, body) in writes(&f) {
            let before = commits(&f);
            let (status, body) = call(&f, "guest", method, &uri, body).await;
            assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(GUEST_REFUSED)), "{uri} {body}");
            assert_eq!(commits(&f), before, "{uri} changed the repo");
        }
    }
    assert_eq!(call(&f, "guest", Method::GET, "/addons/lore/guest-access", None).await.1, json!({"guestFileChanges": false}));
    // A member without any role still may, because Lore is open.
    let (status, body) = call(&f, "nobody", Method::PUT, &format!("{base}/m.txt"), Some(json!("bytes"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    f.state.lore_roles.set_guest_file_changes(true).unwrap();
    let (status, body) = call(&f, "guest", Method::PUT, &format!("{base}/g.txt"), Some(json!("bytes"))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(call(&f, "guest", Method::GET, "/addons/lore/guest-access", None).await.1, json!({"guestFileChanges": true}));
}

#[tokio::test]
async fn guests_cannot_snapshot_merge_or_review_lore_while_guest_files_are_off() {
    let mut f = fixture().await;
    let guest = with_guest(&mut f).await;
    let base = format!("/addons/lore/repos/{}", f.repo);
    let snapshot = (Method::POST, format!("{base}/snapshot"), Some(json!({"message": "m"})));
    give_role(&f, guest, "admin").await;
    for (method, uri, body) in [
        snapshot.clone(),
        (Method::POST, format!("{base}/branches/chat-u1/merge"), None),
        (Method::POST, format!("{base}/review/chat-u1/approve"), None),
        (Method::POST, format!("{base}/review/chat-u1/reject"), None),
        (Method::POST, "/addons/lore/repos/import".to_string(), Some(json!({"channel_id": f.repo, "name": "repo", "upstream_url": "https://example.invalid/a.git"}))),
        (Method::DELETE, base.clone(), None),
    ] {
        let before = commits(&f);
        let (status, body) = call(&f, "guest", method, &uri, body).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::FORBIDDEN, Some(GUEST_REFUSED)), "{uri} {body}");
        assert_eq!(commits(&f), before, "{uri} changed the repo");
    }
    assert!(f.state.wdb.lore_get_repo(f.repo).await.unwrap().is_some(), "the repo is still there");
    let (status, body) = call(&f, "nobody", snapshot.0.clone(), &snapshot.1, snapshot.2.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    f.state.lore_roles.set_guest_file_changes(true).unwrap();
    let (status, body) = call(&f, "guest", snapshot.0, &snapshot.1, snapshot.2).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}


/// With "Guests may change files" off a guest still fills a repo-less room with files
/// of its choosing (an outside repo as mirror). Uses with_guest() and GUEST_REFUSED of that file.
#[tokio::test]
async fn guests_cannot_put_an_outside_repo_into_a_room_while_guest_files_are_off() {
    let mut f = fixture().await;
    with_guest(&mut f).await;
    let empty = f.state.wdb.create_channel("empty", ChannelKind::Lore, 1, false).await.unwrap();
    let guest = f.state.wdb.list_users().await.unwrap().into_iter().find(|user| user.password_hash.is_empty()).unwrap().user_id;
    f.state.wdb.add_channel_member(&empty, guest, MemberRole::Member).await.unwrap();
    for (uri, body) in [
        (format!("/addons/lore/repos/{}/external", numeric(&empty)), json!({"name": "planted", "upstream_url": "https://github.com/octocat/Hello-World"})),
        (format!("/addons/lore/repos/{}/link", numeric(&empty)), json!({"repoName": "repo"})),
    ] {
        let (status, answer) = call(&f, "guest", Method::POST, &uri, Some(body)).await;
        assert_eq!((status, answer["error"].as_str()), (StatusCode::FORBIDDEN, Some(GUEST_REFUSED)), "{uri} {answer}");
    }
    assert!(f.state.wdb.lore_get_repo(numeric(&empty)).await.unwrap().is_none(), "no repo was attached");
}

/// The switch covers what stands around the files as well: an empty repo or branch,
/// a file lock, a repo's settings, and which repo a chat room sends its files to.
#[tokio::test]
async fn guests_cannot_make_repos_branches_locks_or_links_while_guest_files_are_off() {
    let mut f = fixture().await;
    let guest = with_guest(&mut f).await;
    give_role(&f, guest, "admin").await;
    let empty = f.state.wdb.create_channel("empty", ChannelKind::Lore, 1, false).await.unwrap();
    f.state.wdb.add_channel_member(&empty, guest, MemberRole::Member).await.unwrap();
    let base = format!("/addons/lore/repos/{}", f.repo);
    let binding = format!("/addons/lore/binding/{}", chat_id(&f).await);
    let before = f.state.wdb.lore_get_binding(chat_id(&f).await).await.unwrap().is_some();
    let writes = [
        (Method::POST, "/addons/lore/repos".to_string(), Some(json!({"channelId": numeric(&empty), "repoName": "planted"}))),
        (Method::POST, format!("{base}/branches"), Some(json!({"name": "guest-branch"}))),
        (Method::POST, format!("{base}/lock/assets/a.txt"), None),
        (Method::DELETE, format!("{base}/lock/assets/a.txt"), None),
        (Method::PATCH, base.clone(), Some(json!({"auto_branch_on_upload": false}))),
        (Method::PUT, binding.clone(), Some(json!({"repo_channel_id": f.repo, "path": "/", "mode": "direct"}))),
        (Method::DELETE, binding, None),
    ];
    let mut through = vec![];
    for (method, uri, body) in writes.clone() {
        let (status, body) = call(&f, "guest", method.clone(), &uri, body).await;
        if (status, body["error"].as_str()) != (StatusCode::FORBIDDEN, Some(GUEST_REFUSED)) {
            through.push(format!("{method} {uri}: {status} {body}"));
        }
    }
    assert!(through.is_empty(), "a guest got past the switch:\n{}", through.join("\n"));
    assert!(f.state.wdb.lore_get_repo(numeric(&empty)).await.unwrap().is_none(), "no repo was made");
    assert_eq!(f.state.wdb.lore_get_binding(chat_id(&f).await).await.unwrap().is_some(), before, "the link of the room stays");

    // Where the switch is on, the guest's role decides as for everybody else.
    f.state.lore_roles.set_guest_file_changes(true).unwrap();
    for (method, uri, body) in writes {
        let (status, body) = call(&f, "guest", method.clone(), &uri, body).await;
        assert_eq!(status, StatusCode::OK, "{method} {uri}: {body}");
    }
}

/// Chats made before September 2026 have an id Lore can name. What Lore keeps the
/// server can read, so such a chat takes nothing in while it is encrypted or
/// waiting for it, and nothing of a bot its people did not let write (bot-reach#8).
#[tokio::test]
async fn a_private_chat_that_waits_for_encryption_takes_no_lore_files() {
    let f = fixture().await;
    let user = |name: &'static str| async { f.state.wdb.get_user_by_username(name).await.unwrap().unwrap().user_id };
    let (one, two) = (user("nobody").await, user("committer").await);
    let bot = f.state.wdb.create_user("helper", None, "x").await.unwrap();
    let (key, _) = f.state.bot_registry.create(bot).await.unwrap();
    let make = |state: Arc<AppState>| async move {
        let chat = state.wdb.create_channel("old group", ChannelKind::GroupDm, one, false).await.unwrap();
        for id in [one, two, bot] {
            state.wdb.add_channel_member(&chat, id, MemberRole::Member).await.unwrap();
        }
        chat
    };
    let ask = |who: String, method: Method, uri: String, body: Value| {
        let app = f.app.clone();
        async move {
            let request = Request::builder().method(method).uri(uri).header("authorization", who).header("content-type", "application/json")
                .body(Body::from(body.to_string())).unwrap();
            let answer = app.oneshot(request).await.unwrap();
            let status = answer.status();
            (status, String::from_utf8_lossy(&to_bytes(answer.into_body(), 1 << 20).await.unwrap()).into_owned())
        }
    };
    let person = format!("Bearer {}", f.tokens["committer"]);
    let writes = |chat: &str| {
        let id = numeric(chat);
        [
            (Method::POST, "/addons/lore/repos".to_string(), json!({"channelId": id, "repoName": format!("old-{id}")})),
            (Method::PUT, format!("/addons/lore/repos/{id}/files/notes.txt"), json!("what nobody should store")),
        ]
    };
    let (open, waits) = (make(f.state.clone()).await, make(f.state.clone()).await);
    saved_notes::waits_for_encryption(&f.state, &waits).await;
    for (method, uri, body) in writes(&open) {
        let (status, answer) = ask(format!("Bot {key}"), method.clone(), uri.clone(), body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "a bot, {method} {uri}: {answer}");
        let (status, answer) = ask(person.clone(), method.clone(), uri.clone(), body).await;
        assert_eq!(status, StatusCode::OK, "an older chat goes on, {method} {uri}: {answer}");
    }
    for (method, uri, body) in writes(&waits) {
        for who in [person.clone(), format!("Bot {key}")] {
            let (status, answer) = ask(who, method.clone(), uri.clone(), body.clone()).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}: {answer}");
            assert!(answer.contains("encrypt") || answer.contains("bot") || answer.contains("Bot"), "refused for another reason: {answer}");
        }
    }
}

/// Each person's own Lore rights, as the app asks for them: exactly what the routes
/// then allow, also after the roles, the default or the guest switch changed, and
/// not a word about roles, rooms, repositories or the default.
#[tokio::test]
async fn my_access_says_exactly_what_the_routes_enforce_for_the_caller() {
    let mut f = fixture().await;
    let guest = with_guest(&mut f).await;
    f.state.lore_roles.set_default_policy("view").unwrap();
    let mine = async |f: &Fixture, who: &str| {
        let (status, body) = call(f, who, Method::GET, "/addons/lore/my-access", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body.as_object().unwrap().len(), 1, "{body}");
        body["capabilities"].as_array().unwrap().iter().map(|cap| cap.as_str().unwrap().to_owned()).collect::<Vec<_>>()
    };
    let base = format!("/addons/lore/repos/{}", f.repo);
    let chat = chat_id(&f).await;
    let agree = async |f: &Fixture, who: &str| {
        let mine = mine(f, who).await;
        let has = |cap: &str| mine.iter().any(|held| held == cap);
        let edit = has("lore.commit") || has("lore.manage-binding");
        for (may, method, uri, body) in [
            (has("lore.stage"), Method::PUT, format!("{base}/files/assets/{who}.txt"), Some(json!("bytes"))),
            (has("lore.lock"), Method::POST, format!("{base}/lock/assets/{who}.txt"), None),
            (has("lore.lock"), Method::DELETE, format!("{base}/lock/assets/{who}.txt"), None),
            (edit, Method::POST, format!("{base}/branches"), Some(json!({"name": "side"}))),
            (edit, Method::POST, format!("{base}/snapshot"), Some(json!({"message": "side"}))),
            (has("lore.approve"), Method::POST, format!("{base}/review/uploads-x/approve"), None),
            (has("lore.approve"), Method::POST, format!("{base}/review/uploads-x/reject"), None),
            (has("lore.manage-binding"), Method::DELETE, format!("/addons/lore/binding/{chat}"), None),
            (has("lore.admin"), Method::PATCH, base.clone(), Some(json!({"auto_branch_on_upload": false}))),
        ] {
            let (status, answer) = call(f, who, method.clone(), &uri, body).await;
            assert_eq!(status != StatusCode::FORBIDDEN, may, "{who} has {mine:?}, but {method} {uri}: {status} {answer}");
        }
        mine
    };

    for (role, caps) in ROLES {
        assert_eq!(agree(&f, role).await, caps, "{role}");
    }
    assert_eq!(agree(&f, "owner").await.len(), 6);
    assert_eq!(agree(&f, "nobody").await, Vec::<String>::new());
    give_role(&f, guest, "almost-admin").await;
    assert_eq!(agree(&f, "guest").await, Vec::<String>::new(), "guests may not change files here");

    // It follows every change of the settings at once.
    f.state.lore_roles.set_guest_file_changes(true).unwrap();
    assert_eq!(agree(&f, "guest").await.len(), 5);
    f.state.lore_roles.set_default_policy("open").unwrap();
    assert_eq!(agree(&f, "nobody").await.len(), 5, "everything but lore.admin");
    f.state.lore_roles.upsert(LoreRoleDef { id: "stager".into(), name: "stager".into(), description: String::new(), capabilities: vec!["lore.lock".into()] }).unwrap();
    assert_eq!(agree(&f, "stager").await, ["lore.lock"]);

    // Somebody who is not signed in is told nothing.
    let request = Request::builder().uri("/addons/lore/my-access").body(Body::empty()).unwrap();
    assert_eq!(f.app.clone().oneshot(request).await.unwrap().status(), StatusCode::UNAUTHORIZED);
}
