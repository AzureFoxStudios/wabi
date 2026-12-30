use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth_extractor::AuthUser;
use crate::bot_surface_limits::{admit_forum_post, admit_write};
use crate::bot_work_log::{self, Target};
use crate::error::AppError;
use crate::forum_votes;
use crate::state::AppState;
use crate::writing_limits::{self, Words};
use wabidb::engine::wabi_store::WabiStore;
use wabidb::projections::forum::ForumProjection;

fn thread_locks() -> &'static crate::call_access::SessionLocks {
    static LOCKS: std::sync::OnceLock<crate::call_access::SessionLocks> =
        std::sync::OnceLock::new();
    LOCKS.get_or_init(Default::default)
}

pub(super) async fn can_moderate(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    author_user_id: u64,
    peer: Option<crate::state::PeerAction>,
) -> Result<bool, AppError> {
    let channel = crate::channel_access::require_access(state, auth.user_id, channel_id).await?;
    Ok(!auth.is_guest
        && auth.user_id > 0
        && !crate::channel_access::is_conversation(channel.channel_kind)
        && (state.is_admin(auth.user_id).await || state.has_role(auth.user_id, "Moderator").await)
        && match peer {
            Some(action) => state.outranks_or_peer(action, auth.user_id, author_user_id as i64).await,
            None => state.outranks(auth.user_id, author_user_id as i64).await,
        })
}

/// The moment before which this room's posts are hidden from the caller
/// (`channel_access::history_cutoff`).
pub(super) async fn hidden_before(state: &AppState, auth: &AuthUser, channel_id: &str) -> Result<Option<i64>, AppError> {
    crate::channel_access::history_cutoff_of(state, auth, channel_id).await
}

/// A post the caller may act on. One hidden from them answers like a missing
/// one, unless an AI account wrote it itself.
pub(super) async fn live_post(
    state: &AppState,
    auth: &AuthUser,
    channel_id: &str,
    thread_id: &str,
    post_id: &str,
) -> Result<wabidb::domain::ForumPost, AppError> {
    let cutoff = hidden_before(state, auth, channel_id).await?;
    state
        .wdb
        .get_forum_post(channel_id, thread_id, post_id)
        .await?
        .filter(|post| !post.is_deleted)
        .filter(|post| (auth.is_bot && post.author_user_id == auth.user_id as u64)
            || !crate::ai_spaces::is_hidden(cutoff, post.created_at_micros))
        .ok_or_else(|| AppError::NotFound("forum post not found".into()))
}

pub fn routes(state: Arc<AppState>) -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route(
            "/{channel_id}/threads",
            axum::routing::get(list_threads).post(create_thread),
        )
        .route(
            "/{channel_id}/threads/{thread_id}/posts",
            axum::routing::get(list_posts).post(create_post),
        )
        .route(
            "/{channel_id}/threads/{thread_id}/posts/{post_id}",
            axum::routing::put(update_post).delete(delete_post),
        )
        .route(
            "/{channel_id}/threads/{thread_id}/posts/{post_id}/vote",
            axum::routing::post(vote_post),
        )
        .route(
            "/{channel_id}/threads/{thread_id}/posts/{post_id}/solution",
            axum::routing::post(mark_solution),
        )
        .route("/{channel_id}/extras", axum::routing::get(super::forum_extras::read))
        .route("/{channel_id}/labels", axum::routing::put(super::forum_extras::set_labels))
        .route(
            "/{channel_id}/threads/{thread_id}/posts/{post_id}/award",
            axum::routing::post(super::forum_extras::give),
        )
        .route("/{channel_id}/awards/{award_id}", axum::routing::delete(super::forum_extras::take_off))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::channel_access::require_channel_with_read_gate,
        ))
        .with_state(state)
}

pub(super) async fn list_threads(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let cutoff = hidden_before(&state, &auth, &channel_id).await?;
    let mut threads = state.wdb.list_forum_threads(&channel_id).await?;
    threads.retain(|thread| !crate::ai_spaces::is_hidden(cutoff, thread.created_at_micros));
    let replies = ForumProjection::replies_by_thread(&state.wdb.engine().projection_state(), &channel_id, |at| {
        !crate::ai_spaces::is_hidden(cutoff, at)
    })?;
    if auth.is_guest {
        let last = threads.iter().filter_map(|thread| replies.get(&thread.thread_id)).map(|replies| replies.last_user_id as i64);
        let authors = threads.iter().map(|thread| thread.author_user_id as i64).chain(last);
        crate::socketio::name_authors_for_guest(&state, auth.user_id, authors).await;
    }
    let mut threads = forum_votes::views(&state, &auth, &channel_id, threads).await?;
    for thread in &mut threads {
        let replies = thread["thread_id"].as_str().and_then(|id| replies.get(id)).cloned().unwrap_or_default();
        thread["reply_count"] = json!(replies.count);
        thread["last_reply_at_micros"] = json!((replies.count > 0).then_some(replies.last_at_micros));
        thread["last_reply_user_id"] = json!((replies.count > 0).then_some(replies.last_user_id));
        thread["has_solution"] = json!(replies.has_solution);
    }
    Ok(Json(json!({ "threads": threads })))
}

/// A post for `writing_limits`.
fn words<'a>(body: &'a str, title: Option<&'a String>, category: Option<&'a String>, tags: &'a [String]) -> Words<'a> {
    let names = [title, category].map(|name| name.map_or("", String::as_str));
    Words { names: names.into_iter().chain(tags.iter().map(String::as_str)).collect(), body }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateThreadPayload {
    body: String,
    title: Option<String>,
    tags: Option<Vec<String>>,
    category: Option<String>,
}

pub(super) async fn create_thread(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<CreateThreadPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Answered("forum_post", "post_id");
    bot_work_log::run(&log_state, &caller, admission, &room, "forum_thread_created", target, async move {
        let channel = crate::channel_access::require_admitted_chat_participation(&state, &auth, &channel_id).await?;
        crate::api::conversation_bots::admit_write(&state, auth.user_id, &channel, "forum_thread").await?;
        let _encryption_policy =
            crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Forum threads and posts").await?;
        let new = words(&payload.body, payload.title.as_ref(), payload.category.as_ref(), payload.tags.as_deref().unwrap_or_default());
        writing_limits::admit(&state, auth.user_id, new, None).await?;
        // AIs start threads one after the other, so that two cannot both take the last turn.
        let _order = if auth.is_bot { Some(thread_locks().lock(&format!("{channel_id}:new-thread")).await) } else { None };
        admit_forum_post(&state, &auth, &channel, None).await?;
        let post_id = state
            .wdb
            .create_forum_thread(
                &channel_id,
                &payload.body,
                auth.user_id as u64,
                payload.title.as_deref(),
                payload.tags.as_deref(),
                payload.category.as_deref(),
            )
            .await?;
        let post = state
            .wdb
            .get_forum_post(&channel_id, &post_id, &post_id)
            .await?
            .ok_or_else(|| {
                AppError::Internal("thread created but not found in projection".into())
            })?;
        crate::socketio::spawn_channel_push(
            state.clone(), channel_id.clone(), auth.user_id, auth.username.clone(),
        );
        Ok(Json(forum_votes::view(&state, &auth, post).await?))
    }).await
}

pub(super) async fn list_posts(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, thread_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let cutoff = hidden_before(&state, &auth, &channel_id).await?;
    let mut posts = state.wdb.list_forum_posts(&channel_id, &thread_id).await?;
    posts.retain(|post| !crate::ai_spaces::is_hidden(cutoff, post.created_at_micros));
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, posts.iter().map(|post| post.author_user_id as i64)).await;
    }
    let posts = forum_votes::views(&state, &auth, &channel_id, posts).await?;
    Ok(Json(json!({ "posts": posts })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreatePostPayload {
    body: String,
    tags: Option<Vec<String>>,
}

pub(super) async fn create_post(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, thread_id)): Path<(String, String)>,
    Json(payload): Json<CreatePostPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Answered("forum_post", "post_id");
    bot_work_log::run(&log_state, &caller, admission, &room, "forum_post_created", target, async move {
        let channel = crate::channel_access::require_admitted_chat_participation(&state, &auth, &channel_id).await?;
        crate::api::conversation_bots::admit_write(&state, auth.user_id, &channel, "forum_post").await?;
        let _encryption_policy =
            crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Forum threads and posts").await?;
        let _thread = thread_locks()
            .lock(&format!("{channel_id}:{thread_id}"))
            .await;
        let cutoff = hidden_before(&state, &auth, &channel_id).await?;
        state
            .wdb
            .get_forum_post(&channel_id, &thread_id, &thread_id)
            .await?
            .filter(|post| !post.is_deleted && post.is_thread_starter)
            .filter(|post| !crate::ai_spaces::is_hidden(cutoff, post.created_at_micros))
            .ok_or_else(|| AppError::NotFound("forum thread not found".into()))?;
        let new = words(&payload.body, None, None, payload.tags.as_deref().unwrap_or_default());
        writing_limits::admit(&state, auth.user_id, new, None).await?;
        admit_forum_post(&state, &auth, &channel, Some(&thread_id)).await?;
        let post_id = state
            .wdb
            .create_forum_post(
                &channel_id,
                &thread_id,
                &payload.body,
                auth.user_id as u64,
                payload.tags.as_deref(),
            )
            .await?;
        let post = state
            .wdb
            .get_forum_post(&channel_id, &thread_id, &post_id)
            .await?
            .ok_or_else(|| {
                AppError::Internal("post created but not found in projection".into())
            })?;
        crate::socketio::spawn_channel_push(
            state.clone(), channel_id.clone(), auth.user_id, auth.username.clone(),
        );
        Ok(Json(forum_votes::view(&state, &auth, post).await?))
    }).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePostPayload {
    body: String,
    title: Option<String>,
    tags: Option<Vec<String>>,
    category: Option<String>,
}

async fn update_post(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, thread_id, post_id)): Path<(String, String, String)>,
    Json(payload): Json<UpdatePostPayload>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("forum_post", post_id.clone());
    bot_work_log::run(&log_state, &caller, admission, &room, "forum_post_edited", target, async move {
        let channel = crate::channel_access::require_admitted_chat_participation(&state, &auth, &channel_id).await?;
        crate::api::conversation_bots::admit_write(&state, auth.user_id, &channel, "forum_edit").await?;
        let _encryption_policy =
            crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Forum threads and posts").await?;
        let _thread = thread_locks()
            .lock(&format!("{channel_id}:{thread_id}"))
            .await;
        let existing = live_post(&state, &auth, &channel_id, &thread_id, &post_id).await?;
        if existing.author_user_id != auth.user_id as u64
            && !can_moderate(&state, &auth, &channel_id, existing.author_user_id, None).await?
        {
            // The existing category organizer updates other members' thread
            // metadata. It must not also replace text under their identity.
            let channel =
                crate::channel_access::require_access(&state, auth.user_id, &channel_id)
                    .await?;
            if crate::channel_access::is_conversation(channel.channel_kind)
                || payload.body != existing.body
                || payload.title.as_deref().is_some_and(|title| title != existing.title)
            {
                return Err(AppError::Forbidden(
                    "Only the author, or staff who outrank the author, can edit this post's text".into(),
                ));
            }
        }
        let new = words(&payload.body, payload.title.as_ref(), payload.category.as_ref(), payload.tags.as_deref().unwrap_or_default());
        let now = words(&existing.body, Some(&existing.title), existing.category.as_ref(), &existing.tags);
        writing_limits::admit(&state, auth.user_id, new, Some(now)).await?;
        // Sorting somebody else's post by tag or category says nothing in the thread.
        let only_sorts = existing.author_user_id != auth.user_id as u64
            && payload.body == existing.body
            && payload.title.as_deref().is_none_or(|title| title == existing.title);
        // Nor does an AI that keeps its newest post there up to date add anything to it.
        let own_newest = auth.is_bot && state.wdb.list_forum_posts(&channel_id, &thread_id).await?.iter()
            .filter(|post| post.author_user_id == auth.user_id as u64)
            .max_by_key(|post| post.created_at_micros)
            .is_some_and(|newest| newest.post_id == post_id);
        if only_sorts || own_newest {
            admit_write(&state, &auth, &channel_id).await?;
        } else {
            admit_forum_post(&state, &auth, &channel, Some(&thread_id)).await?;
        }
        state
            .wdb
            .update_forum_post(
                &channel_id,
                &thread_id,
                &post_id,
                &payload.body,
                auth.user_id as u64,
                payload.title.as_deref(),
                payload.tags.as_deref(),
                payload.category.as_deref(),
            )
            .await?;
        let post = state
            .wdb
            .get_forum_post(&channel_id, &thread_id, &post_id)
            .await?
            .ok_or_else(|| AppError::NotFound("forum post not found".into()))?;
        Ok(Json(forum_votes::view(&state, &auth, post).await?))
    }).await
}

async fn delete_post(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, thread_id, post_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("forum_post", post_id.clone());
    bot_work_log::run(&log_state, &caller, admission, &room, "forum_post_deleted", target, async move {
        crate::api::conversation_bots::require_write(&state, auth.user_id, &channel_id, "forum_delete").await?;
        let _thread = thread_locks()
            .lock(&format!("{channel_id}:{thread_id}"))
            .await;
        let existing = live_post(&state, &auth, &channel_id, &thread_id, &post_id).await?;
        if existing.author_user_id != auth.user_id as u64
            && !can_moderate(
                &state,
                &auth,
                &channel_id,
                existing.author_user_id,
                Some(crate::state::PeerAction::CommunityContent),
            )
            .await?
        {
            return Err(AppError::Forbidden(
                "Only the author, or staff who outrank the author, can delete this post".into(),
            ));
        }
        admit_write(&state, &auth, &channel_id).await?;
        state
            .wdb
            .delete_forum_post(&channel_id, &thread_id, &post_id, auth.user_id as u64)
            .await?;
        Ok(Json(json!({ "deleted": true })))
    }).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VotePayload {
    direction: String,
}

async fn vote_post(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, thread_id, post_id)): Path<(String, String, String)>,
    Json(payload): Json<VotePayload>,
) -> Result<Json<Value>, AppError> {
    // Owner decision (question 6, 2026-12-10): guests cannot vote on forum posts.
    if auth.is_guest {
        return Err(AppError::Forbidden("Guests cannot vote on forum posts".into()));
    }
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("forum_post", post_id.clone());
    bot_work_log::run(&log_state, &caller, admission, &room, "forum_post_voted", target, async move {
        crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "forum_vote").await?;
        let _thread = thread_locks()
            .lock(&format!("{channel_id}:{thread_id}"))
            .await;
        let existing = live_post(&state, &auth, &channel_id, &thread_id, &post_id).await?;
        if !matches!(payload.direction.as_str(), "up" | "down") {
            return Err(AppError::BadRequest(
                "Vote direction must be up or down".into(),
            ));
        }
        admit_write(&state, &auth, &channel_id).await?;
        // The same vote again changes nothing, so nothing is written.
        if forum_votes::vote_of(&state, &existing, auth.user_id as u64)?.as_deref() == Some(payload.direction.as_str()) {
            return Ok(Json(forum_votes::view(&state, &auth, existing).await?));
        }
        state
            .wdb
            .vote_forum_post(
                &channel_id,
                &thread_id,
                &post_id,
                &payload.direction,
                auth.user_id as u64,
            )
            .await?;
        let post = state
            .wdb
            .get_forum_post(&channel_id, &thread_id, &post_id)
            .await?
            .ok_or_else(|| AppError::NotFound("forum post not found".into()))?;
        Ok(Json(forum_votes::view(&state, &auth, post).await?))
    }).await
}

async fn mark_solution(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, thread_id, post_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, AppError> {
    let admission = crate::channel_access::admit_mutation(&state, &auth).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("forum_post", post_id.clone());
    bot_work_log::run(&log_state, &caller, admission, &room, "forum_solution_marked", target, async move {
        crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "forum_solution").await?;
        let _thread = thread_locks()
            .lock(&format!("{channel_id}:{thread_id}"))
            .await;
        let target = live_post(&state, &auth, &channel_id, &thread_id, &post_id).await?;
        let starter = Some(live_post(&state, &auth, &channel_id, &thread_id, &thread_id).await?)
            .filter(|starter| starter.is_thread_starter)
            .ok_or_else(|| AppError::NotFound("forum thread not found".into()))?;
        let caller = auth.user_id as u64;
        if target.author_user_id == caller
            || (starter.author_user_id != caller
                && !can_moderate(&state, &auth, &channel_id, starter.author_user_id, None).await?)
        {
            return Err(AppError::Forbidden(
                "Only the thread's author, or staff who outrank them, can choose its solution, and not on their own reply".into(),
            ));
        }
        admit_write(&state, &auth, &channel_id).await?;
        state
            .wdb
            .mark_forum_solution(&channel_id, &thread_id, &post_id, auth.user_id as u64)
            .await?;
        let post = state
            .wdb
            .get_forum_post(&channel_id, &thread_id, &post_id)
            .await?
            .ok_or_else(|| AppError::NotFound("forum post not found".into()))?;
        Ok(Json(forum_votes::view(&state, &auth, post).await?))
    }).await
}

#[cfg(test)]
mod announcement_bot_tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::{Method, Request, StatusCode};
    use std::time::Duration;
    use tower::ServiceExt;
    use wabidb::domain::{ChannelKind, MemberRole};

    async fn state(path: &std::path::Path) -> Arc<AppState> {
        use crate::config::{LoreAddonConfig, ServerConfig, ServerRole};
        Arc::new(
            AppState::new(ServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                data_dir: path.to_string_lossy().into_owned(),
                uploads_dir: path.join("uploads").to_string_lossy().into_owned(),
                jwt_secret: "forum-announcement-bot-test".into(),
                turn_enabled: false,
                turn_uri: None,
                turn_secret: None,
                node_id: "forum-bot-test".into(),
                is_primary: true,
                server_role: ServerRole::Authority,
                authority_url: None,
                admin_user_ids: vec![],
                blacklist_file: path.join("blacklist").to_string_lossy().into_owned(),
                max_body_size: None,
                mesh_enabled: false,
                mesh_peers: vec![],
                lore: LoreAddonConfig::default(),
            })
            .await
            .unwrap(),
        )
    }

    /// A bot holds its registry credential for the whole forum write. The
    /// answer-14 rank check must not read the registry again under it: a key
    /// rotation queued on the held reader would make that second read wait
    /// for ever (tokio's RwLock lets a queued writer go first), and with it
    /// every later bot sign-in. Covers thread, reply and post edit.
    #[tokio::test]
    async fn a_bot_forum_write_in_an_announcement_channel_is_refused_while_a_rotation_waits() {
        let dir = tempfile::tempdir().unwrap();
        let state = state(dir.path()).await;
        let owner = state.wdb.create_user("owner", None, "hash").await.unwrap();
        let news = state
            .wdb
            .create_channel("news", ChannelKind::Announcement, owner, false)
            .await
            .unwrap();
        let app = crate::api::routes::create_api_router(state.clone()).with_state(state.clone());
        for (name, method, path) in [
            ("thread", Method::POST, format!("/forum/{news}/threads")),
            ("reply", Method::POST, format!("/forum/{news}/threads/t1/posts")),
            ("edit", Method::PUT, format!("/forum/{news}/threads/t1/posts/t1")),
        ] {
            let bot = state.wdb.create_user(&format!("forum-bot-{name}"), None, "").await.unwrap();
            let (bot_token, _) = state.bot_registry.create(bot).await.unwrap();
            state.wdb.add_channel_member(&news, bot, MemberRole::Member).await.unwrap();
            let watermark = state.wdb.engine().projection_state().applied_commit_seq();

            // Park the request after admission. The channel layer reads the
            // role gates before admission and channel access reads them again
            // after it, so hold membership until the layer has run, then hold
            // the gates and let the request admit.
            let membership = state.membership_gate.write().await;
            let request = Request::builder()
                .method(method)
                .uri(path)
                .header("authorization", format!("Bot {bot_token}"))
                .header("content-type", "application/json")
                .body(Body::from(json!({"title": "bot", "body": "bot body"}).to_string()))
                .unwrap();
            let pending = tokio::spawn(app.clone().oneshot(request));
            tokio::time::sleep(Duration::from_millis(200)).await;
            assert!(!pending.is_finished(), "the bot's forum {name} did not wait for admission");
            let gates = state.server_center.write().await;
            drop(membership);
            tokio::time::timeout(Duration::from_secs(5), async {
                while state.membership_gate.try_write().is_ok()
                    || !state.bot_registry.credential_write_blocked()
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the bot's forum request was never admitted");
            let writer_state = state.clone();
            let rotation = tokio::spawn(async move { writer_state.bot_registry.rotate(bot).await });
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let reader = state.bot_registry.authenticate("wbt_queue_probe");
                    tokio::pin!(reader);
                    if futures::poll!(reader.as_mut()).is_pending() {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("the rotation never queued behind the held credential");
            drop(gates);

            let response = tokio::time::timeout(Duration::from_secs(5), pending)
                .await
                .unwrap_or_else(|_| panic!("the bot's forum {name} hung behind a queued rotation"))
                .unwrap()
                .unwrap();
            let status = response.status();
            let body = to_bytes(response.into_body(), 64 * 1024).await.unwrap();
            let body = String::from_utf8_lossy(&body);
            assert_eq!(status, StatusCode::FORBIDDEN, "bot forum {name}: {body}");
            assert!(
                body.contains("Only moderators and above can post in announcement channels"),
                "bot forum {name}: {body}"
            );
            tokio::time::timeout(Duration::from_secs(5), rotation)
                .await
                .expect("the rotation stayed blocked after the request ended")
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(state.wdb.engine().projection_state().applied_commit_seq(), watermark);
        }
    }
}
