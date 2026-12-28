use axum::extract::{Path, Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::auth_extractor::AuthUser;
use crate::bot_surface_limits::admit_write;
use crate::bot_work_log::{self, Target};
use crate::error::AppError;
use crate::state::AppState;
use crate::writing_limits::{self, Words};
use wabidb::engine::wabi_store::WabiStore;

pub fn routes(state: Arc<AppState>) -> axum::Router<Arc<AppState>> {
    axum::Router::new()
        .route("/{channel_id}/explore", axum::routing::get(explore))
        .route(
            "/{channel_id}/pages",
            axum::routing::get(list_pages_with_names).post(create_page),
        )
        .route(
            "/{channel_id}/pages/{page_id}",
            axum::routing::get(open_page)
                .put(update_page)
                .delete(delete_page),
        )
        .route(
            "/{channel_id}/pages/{page_id}/revisions",
            axum::routing::get(list_revisions),
        )
        .route(
            "/{channel_id}/pages/{page_id}/revisions/{revision_id}",
            axum::routing::get(get_revision),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            crate::channel_access::require_channel_with_read_gate,
        ))
        .with_state(state)
}

async fn explore(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path(channel_id): Path<String>,
    Query(args): Query<super::wiki_lookup::Lookup>,
) -> Result<Json<Value>, AppError> {
    super::wiki_lookup::lookup(&state, auth.user_id, &channel_id, args).await.map(Json)
}

/// `list_pages` for the app: a guest is also sent the authors' names.
async fn list_pages_with_names(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    if auth.is_guest {
        let pages = state.wdb.list_wiki_pages(&channel_id).await?;
        crate::socketio::name_authors_for_guest(&state, auth.user_id, pages.iter().map(|page| page.author_user_id as i64)).await;
    }
    let cutoff = crate::channel_access::dm_cutoff_of(&state, auth.user_id, &channel_id).await?;
    if cutoff.is_none() {
        return list_pages(State(state), Path(channel_id)).await;
    }
    let mut pages = state.wdb.list_wiki_pages(&channel_id).await?;
    pages.retain(|page| !crate::ai_spaces::is_hidden(cutoff, page.created_at_micros));
    Ok(Json(json!({ "pages": pages })))
}

/// A page from before this person deleted the DM is not there for them.
async fn require_page_there(state: &AppState, user_id: i64, channel_id: &str, page_id: &str) -> Result<(), AppError> {
    if let Some(page) = state.wdb.get_wiki_page(channel_id, page_id).await? {
        if crate::channel_access::made_before_delete(state, user_id, channel_id, page.created_at_micros).await? {
            return Err(AppError::NotFound("wiki page not found".into()));
        }
    }
    Ok(())
}

/// `get_page` for the app.
async fn open_page(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, page_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    require_page_there(&state, auth.user_id, &channel_id, &page_id).await?;
    get_page(State(state), Path((channel_id, page_id))).await
}

pub(super) async fn list_pages(
    State(state): State<Arc<AppState>>,
    Path(channel_id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let pages = state.wdb.list_wiki_pages(&channel_id).await?;
    Ok(Json(json!({ "pages": pages })))
}

/// The page, unless it was deleted. A deleted page keeps its stored record,
/// but its text and its earlier versions are not served: every read answers as
/// if the page never existed.
async fn readable_page(
    state: &AppState,
    channel_id: &str,
    page_id: &str,
) -> Result<Option<wabidb::domain::WikiPage>, AppError> {
    let page = state.wdb.get_wiki_page(channel_id, page_id).await?;
    Ok(page.filter(|page| !page.is_deleted))
}

pub(super) async fn get_page(
    State(state): State<Arc<AppState>>,
    Path((channel_id, page_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    let page = readable_page(&state, &channel_id, &page_id)
        .await?
        .ok_or_else(|| AppError::NotFound("wiki page not found".into()))?;
    Ok(Json(json!(page)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreatePagePayload {
    title: String,
    body: String,
    #[serde(default)]
    parent_page_id: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    order_index: Option<i64>,
}

pub(super) async fn create_page(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path(channel_id): Path<String>,
    Json(payload): Json<CreatePagePayload>,
) -> Result<Json<Value>, AppError> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "wiki_create").await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Answered("wiki_page", "pageId");
    bot_work_log::run(&log_state, &caller, authorization, &room, "wiki_page_created", target, async move {
        let _encryption_policy =
            crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Wiki pages").await?;
        let names = [Some(&payload.title), payload.slug.as_ref(), payload.parent_page_id.as_ref()];
        let words = Words { names: names.into_iter().flatten().map(String::as_str).collect(), body: &payload.body };
        writing_limits::admit(&state, auth.user_id, words, None).await?;
        admit_write(&state, &auth, &channel_id).await?;
        if let Some(parent) = payload.parent_page_id.as_deref().filter(|id| !id.is_empty()) {
            require_page_there(&state, auth.user_id, &channel_id, parent).await?;
            if readable_page(&state, &channel_id, parent).await?.is_none() {
                return Err(AppError::NotFound("wiki page not found".into()));
            }
        }
        let page_id = state
            .wdb
            .create_wiki_page(
                &channel_id,
                &payload.title,
                &payload.body,
                auth.user_id as u64,
                payload.parent_page_id.as_deref().unwrap_or(""),
                payload.slug.as_deref().unwrap_or(""),
                payload.order_index.unwrap_or(0),
            )
            .await?;
        let page = state
            .wdb
            .get_wiki_page(&channel_id, &page_id)
            .await?
            .ok_or_else(|| {
                AppError::Internal("page created but not found in projection".into())
            })?;
        Ok(Json(json!(page)))
    }).await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdatePagePayload {
    expected_updated_at_micros: i64,
    title: String,
    body: String,
    #[serde(default)]
    parent_page_id: Option<String>,
    #[serde(default)]
    slug: Option<String>,
    #[serde(default)]
    order_index: Option<i64>,
}

/// An admin that reaches the channel only through the staff bypass changes
/// another account's page only when it strictly outranks that page's author.
pub(crate) async fn require_bypass_rank(
    state: &AppState,
    user_id: i64,
    channel: &wabidb::domain::Channel,
    page_id: &str,
) -> Result<(), AppError> {
    if !crate::channel_access::reached_only_by_staff_bypass(state, user_id, channel).await? {
        return Ok(());
    }
    let page = state
        .wdb
        .get_wiki_page(&channel.channel_id, page_id)
        .await?
        .ok_or_else(|| AppError::NotFound("wiki page not found".into()))?;
    let author = page.author_user_id as i64;
    if author != user_id && !state.outranks(user_id, author).await {
        return Err(AppError::Forbidden(
            "Join this channel to change pages written by members of your rank or above".into(),
        ));
    }
    Ok(())
}

pub(super) async fn update_page(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, page_id)): Path<(String, String)>,
    Json(payload): Json<UpdatePagePayload>,
) -> Result<Json<Value>, AppError> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let channel = crate::api::conversation_bots::require_contribution_write(&state, auth.user_id, auth.is_bot, &channel_id, "wiki_edit").await?;
    require_page_there(&state, auth.user_id, &channel_id, &page_id).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("wiki_page", page_id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, "wiki_page_edited", target, async move {
        let _encryption_policy =
            crate::api::e2ee::admit_readable_text(&state, &channel, auth.user_id, "Wiki pages").await?;
        require_bypass_rank(&state, auth.user_id, &channel, &page_id).await?;
        let now = state.wdb.get_wiki_page(&channel_id, &page_id).await?;
        if let Some(parent) = payload.parent_page_id.as_deref().filter(|id| !id.is_empty()
            && now.as_ref().is_some_and(|page| *id != page.parent_page_id)) {
            require_page_there(&state, auth.user_id, &channel_id, parent).await?;
        }
        let now = now.as_ref().map(|page| Words { names: vec![&page.title, &page.slug, &page.parent_page_id], body: &page.body });
        let names = [Some(&payload.title), payload.slug.as_ref(), payload.parent_page_id.as_ref()];
        let words = Words { names: names.into_iter().flatten().map(String::as_str).collect(), body: &payload.body };
        writing_limits::admit(&state, auth.user_id, words, now).await?;
        admit_write(&state, &auth, &channel_id).await?;
        state
            .wdb
            .update_wiki_page_checked(
                &channel_id,
                &page_id,
                payload.expected_updated_at_micros,
                &payload.title,
                &payload.body,
                auth.user_id as u64,
                payload.parent_page_id.as_deref(),
                payload.slug.as_deref(),
                payload.order_index,
            )
            .await
            .map_err(|error| match error {
                crate::adapter::wiki_checks::WikiWriteError::Storage(error) => {
                    AppError::Wdb(error)
                }
                crate::adapter::wiki_checks::WikiWriteError::NotFound => {
                    AppError::NotFound("wiki page not found".into())
                }
                crate::adapter::wiki_checks::WikiWriteError::InvalidParent => {
                    AppError::BadRequest("Choose a parent outside this page’s own branch.".into())
                }
                crate::adapter::wiki_checks::WikiWriteError::Conflict => {
                    AppError::Conflict("Wiki page changed; reload before editing".into())
                }
            })?;
        let page = state
            .wdb
            .get_wiki_page(&channel_id, &page_id)
            .await?
            .ok_or_else(|| AppError::NotFound("wiki page not found".into()))?;
        Ok(Json(json!(page)))
    }).await
}

const PAGE_OF_OTHERS: &str = "Somebody else wrote on this page too. An AI account cannot delete it; a person does that.";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeletePageQuery {
    expected_updated_at_micros: i64,
}

async fn delete_page(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    Path((channel_id, page_id)): Path<(String, String)>,
    Query(query): Query<DeletePageQuery>,
) -> Result<Json<Value>, AppError> {
    let authorization = crate::channel_access::admit_mutation(&state, &auth).await?;
    let channel = crate::api::conversation_bots::require_write(&state, auth.user_id, &channel_id, "wiki_delete").await?;
    require_page_there(&state, auth.user_id, &channel_id, &page_id).await?;
    let (log_state, caller, room) = (state.clone(), auth.clone(), channel_id.clone());
    let target = Target::Known("wiki_page", page_id.clone());
    bot_work_log::run(&log_state, &caller, authorization, &room, "wiki_page_deleted", target, async move {
        require_bypass_rank(&state, auth.user_id, &channel, &page_id).await?;
        // Only the author, or server staff who strictly outrank the author
        // outside a DM or group, delete a page; editing stays open. Wiki
        // pages are a strict site, so the admins-on-admins switch does not
        // reach this check. An edit never changes the author, so reading it
        // before the wiki write lock is safe.
        let page = state
            .wdb
            .get_wiki_page(&channel_id, &page_id)
            .await?
            .filter(|page| !page.is_deleted)
            .ok_or_else(|| AppError::NotFound("wiki page not found".into()))?;
        crate::api::gallery::require_author_or_moderator(
            &state,
            &auth,
            &channel_id,
            page.author_user_id,
            None,
        )
        .await?;
        // Nobody can bring a deleted page back, so an AI deletes only what nobody else
        // wrote on. A later edit by somebody else is caught by the time stamp below.
        if auth.is_bot
            && state.wdb.list_wiki_revisions(&channel_id, &page_id).await?.iter().any(|revision| revision.editor_user_id != auth.user_id as u64)
        {
            return Err(AppError::Forbidden(PAGE_OF_OTHERS.into()));
        }
        admit_write(&state, &auth, &channel_id).await?;
        state
            .wdb
            .delete_wiki_page_checked(
                &channel_id,
                &page_id,
                query.expected_updated_at_micros,
                auth.user_id as u64,
            )
            .await
            .map_err(|error| match error {
                crate::adapter::wiki_checks::WikiWriteError::Storage(error) => {
                    AppError::Wdb(error)
                }
                crate::adapter::wiki_checks::WikiWriteError::NotFound => {
                    AppError::NotFound("wiki page not found".into())
                }
                crate::adapter::wiki_checks::WikiWriteError::InvalidParent => {
                    AppError::BadRequest("Choose a parent outside this page’s own branch.".into())
                }
                crate::adapter::wiki_checks::WikiWriteError::Conflict => {
                    AppError::Conflict("Wiki page changed; reload before deleting".into())
                }
            })?;
        Ok(Json(json!({ "deleted": true })))
    }).await
}

async fn list_revisions(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, page_id)): Path<(String, String)>,
) -> Result<Json<Value>, AppError> {
    require_page_there(&state, auth.user_id, &channel_id, &page_id).await?;
    let revisions = match readable_page(&state, &channel_id, &page_id).await? {
        Some(_) => state.wdb.list_wiki_revisions(&channel_id, &page_id).await?,
        None => Vec::new(),
    };
    if auth.is_guest {
        crate::socketio::name_authors_for_guest(&state, auth.user_id, revisions.iter().map(|revision| revision.editor_user_id as i64)).await;
    }
    Ok(Json(json!({ "revisions": revisions })))
}

async fn get_revision(
    State(state): State<Arc<AppState>>,
    axum::Extension(auth): axum::Extension<AuthUser>,
    Path((channel_id, page_id, revision_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, AppError> {
    require_page_there(&state, auth.user_id, &channel_id, &page_id).await?;
    let revision = match readable_page(&state, &channel_id, &page_id).await? {
        Some(_) => state.wdb.get_wiki_revision(&channel_id, &page_id, &revision_id).await?,
        None => None,
    }
    .ok_or_else(|| AppError::NotFound("wiki revision not found".into()))?;
    Ok(Json(json!(revision)))
}
