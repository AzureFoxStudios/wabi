//! Shared Documents and optional office artifacts. Server-owned ACLs and
//! protected ranges never live in the editor-controlled CRDT.
use super::workspace_crdt as crdt;
use crate::{auth_extractor::AuthUser, call_access::SessionLocks, channel_access, error::AppError, state::AppState};
use axum::{
    extract::{Path, State},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, OnceLock},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, MutexGuard};
use wabidb::{
    engine::wabi_store::WabiStore,
    projections::workspace::{decode, WorkspaceDelta, WorkspaceRecord, MAX_BYTES},
};
#[path = "workspace_sheets.rs"]
pub(super) mod sheet_rules;
use self::sheet_rules::ProtectedRange;
#[path = "workspace_conversion.rs"]
pub(super) mod conversion;

type Result<T> = std::result::Result<T, AppError>;
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub(super) enum Role {
    Viewer,
    Commenter,
    Editor,
    Owner,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Review {
    pub id: String,
    pub author_user_id: u64,
    pub author_name: String,
    pub kind: String,
    pub body: String,
    pub anchor: Option<String>,
    pub proposal: Option<String>,
    pub base_hash: Option<String>,
    pub state: String,
    pub created_at: u64,
    #[serde(default)]
    pub parent_id: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Artifact {
    pub id: String,
    pub owner_user_id: u64,
    pub kind: String,
    pub format: String,
    pub title: String,
    pub mode: String,
    pub generation: u64,
    pub access_revision: u64,
    pub sequence: u64,
    pub grants: BTreeMap<u64, Role>,
    pub channel_id: Option<String>,
    pub channel_role: Role,
    pub checkpoint: String,
    pub updates: Vec<String>,
    pub reviews: Vec<Review>,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub protected_ranges: Vec<ProtectedRange>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Capabilities {
    pub sheets: bool,
    pub present: bool,
}
/// All suggested wordings of one document together, in bytes. They lie in its own record, and one record
/// of the store takes 16 MiB: without a limit, enough of them would leave no room for the document itself.
const MAX_SUGGESTED: usize = 8 * 1024 * 1024;
/// So many comments of one file can be open at once. What is dealt with doesn't count.
const MAX_OPEN_REVIEWS: usize = 200;
/// So many are kept with one file altogether. Each answer of the server brings all of them, also over a weak line.
const MAX_REVIEWS: usize = 500;
/// One comment, and the place it is about, in bytes.
const MAX_REVIEW: usize = 32768;
const MAX_ANCHOR: usize = 4096;
pub(super) struct Runtime {
    pub instance: String,
    budget: Mutex<BTreeMap<i64, (Instant, u32)>>,
    pub presentations: Mutex<BTreeMap<String, super::workspace_present::Presence>>,
}
#[derive(Clone)]
pub(super) struct WorkspaceState {
    pub app: Arc<AppState>,
    pub runtime: Arc<Runtime>,
}
pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(super) fn bad(text: &str) -> AppError {
    AppError::BadRequest(text.into())
}
pub(super) fn missing() -> AppError {
    AppError::NotFound("Workspace not found or access denied".into())
}
pub(super) fn valid_id(id: &str) -> Result<()> {
    uuid::Uuid::parse_str(id)
        .map(|_| ())
        .map_err(|_| bad("Invalid workspace ID"))
}
fn key(id: &str) -> String {
    format!("artifact:{id}")
}
pub(super) fn deserialize<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value)
        .map_err(|_| AppError::Internal("Stored workspace is damaged; original retained".into()))
}
pub(super) fn serialize<T: Serialize>(value: &T) -> Result<Value> {
    serde_json::to_value(value).map_err(|error| AppError::Internal(error.to_string()))
}

pub fn routes(app: Arc<AppState>) -> Router<Arc<AppState>> {
    let state = WorkspaceState {
        app,
        runtime: Arc::new(Runtime {
            instance: uuid::Uuid::new_v4().to_string(),
            budget: Mutex::new(BTreeMap::new()),
            presentations: Mutex::new(BTreeMap::new()),
        }),
    };
    Router::new()
        .route("/capabilities", get(capabilities).put(set_capabilities))
        .route("/artifacts", get(list_artifacts).post(create_artifact))
        .route("/artifacts/{id}/sync", axum::routing::post(sync_artifact))
        .route("/artifacts/{id}/access", axum::routing::post(set_access))
        .route(
            "/artifacts/{id}/protection",
            axum::routing::post(set_protection),
        )
        .route("/artifacts/{id}/reviews", axum::routing::post(review))
        .merge(super::workspace_present::routes())
        .merge(conversion::routes())
        .with_state(state)
}
impl axum::extract::FromRef<WorkspaceState> for Arc<AppState> {
    fn from_ref(state: &WorkspaceState) -> Self {
        state.app.clone()
    }
}
/// A turn to read and change one document, one presentation or the settings.
pub(super) struct Turn {
    _account: MutexGuard<'static, ()>,
    _thing: MutexGuard<'static, ()>,
}

/// Wait for the turn at `thing`. Before `admit_mutation`, never after it: whoever waits here
/// holds up no ban and no sign-out, and is checked once their turn has come (`registered`).
///
/// A big document keeps a processor busy for a while, so each account has one turn at a time.
/// The account comes first. Its locks are not those of the things: with one set for both, two
/// that happen to share a lock would wait for themselves.
pub(super) async fn turn(state: &WorkspaceState, auth: &AuthUser, thing: &str) -> Result<Turn> {
    static ACCOUNTS: OnceLock<SessionLocks> = OnceLock::new();
    static THINGS: OnceLock<SessionLocks> = OnceLock::new();
    admit(state, auth).await?;
    Ok(Turn {
        _account: ACCOUNTS.get_or_init(Default::default).lock(&auth.user_id.to_string()).await,
        _thing: THINGS.get_or_init(Default::default).lock(thing).await,
    })
}
pub(super) async fn admit(state: &WorkspaceState, auth: &AuthUser) -> Result<()> {
    registered(state, auth).await?;
    let mut budget = state.runtime.budget.lock().await;
    budget.retain(|_, (start, _)| start.elapsed().as_secs() < 60);
    if budget.len() >= 4096 && !budget.contains_key(&auth.user_id) {
        return Err(AppError::TooManyRequests("Workspace is busy".into()));
    }
    let entry = budget.entry(auth.user_id).or_insert((Instant::now(), 0));
    if entry.1 >= 600 {
        return Err(AppError::TooManyRequests(
            "Workspace request budget exceeded".into(),
        ));
    }
    entry.1 += 1;
    Ok(())
}
pub(super) async fn registered(state: &WorkspaceState, auth: &AuthUser) -> Result<()> {
    if auth.user_id <= 0 || auth.is_guest || auth.is_bot {
        return Err(AppError::Forbidden(
            "A registered account is required to share work".into(),
        ));
    }
    let user = state
        .app
        .wdb
        .get_user(auth.user_id as u64)
        .await?
        .ok_or_else(missing)?;
    if !user.is_active || user.password_hash.is_empty() {
        return Err(missing());
    }
    Ok(())
}
pub(super) fn caps(state: &WorkspaceState) -> Result<Capabilities> {
    stored_caps(&state.app)
}
/// Which optional office tools the server shares: (sheets, present).
pub(crate) fn office_tools(app: &AppState) -> Result<(bool, bool)> {
    stored_caps(app).map(|caps| (caps.sheets, caps.present))
}
fn stored_caps(app: &AppState) -> Result<Capabilities> {
    app
        .wdb
        .workspace_get("settings")?
        .map(|row| deserialize(row.value))
        .transpose()
        .map(|value| value.unwrap_or_default())
}
pub(super) fn require_cap(state: &WorkspaceState, kind: &str) -> Result<()> {
    let capabilities = caps(state)?;
    if kind == "document"
        || (kind == "sheets" && capabilities.sheets)
        || (kind == "present" && capabilities.present)
    {
        Ok(())
    } else {
        Err(AppError::Forbidden(
            "This optional workspace is disabled on the server; local work is retained".into(),
        ))
    }
}
pub(super) fn artifact(state: &WorkspaceState, id: &str) -> Result<(WorkspaceRecord, Artifact)> {
    valid_id(id)?;
    let row = state.app.wdb.workspace_get(&key(id))?.ok_or_else(missing)?;
    let artifact = deserialize(row.value.clone())?;
    Ok((row, artifact))
}
/// Whether the room a document is shared in opens it for `user`. A document
/// made before they deleted that DM is not: when it was shared is not stored.
pub(super) async fn reaches_through(state: &WorkspaceState, artifact: &Artifact, user: i64, channel: &str) -> bool {
    let made = i64::try_from(artifact.created_at).unwrap_or(0).saturating_mul(1000);
    channel_access::require_access(&state.app, user, channel).await.is_ok()
        && matches!(channel_access::made_before_delete(&state.app, user, channel, made).await, Ok(false))
}

/// A DM was erased. What its people shared there stays with its owner, and is
/// no longer shared with a new chat of the same two.
pub(crate) async fn unlink_channel(app: &AppState, channel: &str) -> Result<()> {
    let name = channel.to_owned();
    // Most documents do not name the room, and those are not even parsed.
    let linked = app.wdb.workspace_walk("artifact:", move |bytes| {
        if !std::str::from_utf8(bytes).is_ok_and(|text| text.contains(&name)) {
            return Ok(None);
        }
        let row = decode(bytes)?;
        // A damaged document cannot be opened by anybody.
        let Ok(artifact) = deserialize::<Artifact>(row.value.clone()) else { return Ok(None) };
        Ok((artifact.channel_id.as_deref() == Some(name.as_str())).then_some(row.key))
    }).await?;
    for key in linked {
        let Some(row) = app.wdb.workspace_get(&key)? else { continue };
        let mut artifact: Artifact = deserialize(row.value)?;
        artifact.channel_id = None;
        artifact.access_revision += 1;
        app.wdb.workspace_put(artifact.owner_user_id, &row.key, row.revision, artifact.owner_user_id, serialize(&artifact)?).await?;
    }
    Ok(())
}
/// One walk through the documents or presentations of everybody at a time. Like `turn`, wait for
/// it before `admit_mutation`.
async fn walk<T: Send + 'static>(
    state: &WorkspaceState, prefix: &str, mut look: impl FnMut(&[u8]) -> Result<Option<T>> + Send + 'static,
) -> Result<Vec<T>> {
    static ONE: Mutex<()> = Mutex::const_new(());
    let one = ONE.lock().await;
    state.app.wdb.workspace_walk(prefix, move |bytes| {
        // Kept until the walk is over, also when nobody waits for its answer any more.
        let _one = &one;
        look(bytes)
    }).await
}
/// How many documents (`artifact:`) or presentations (`session:`) this account has.
pub(super) async fn owned(state: &WorkspaceState, prefix: &str, account: i64) -> Result<usize> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Owner { owner_user_id: u64 }
    let mine = walk(state, prefix, move |bytes| {
        let row: Owner = serde_json::from_slice(bytes).map_err(|_| AppError::Internal("Stored workspace is damaged; original retained".into()))?;
        Ok((row.owner_user_id == account as u64).then_some(()))
    }).await?;
    Ok(mine.len())
}
pub(super) async fn role(state: &WorkspaceState, artifact: &Artifact, user: i64) -> Option<Role> {
    if user as u64 == artifact.owner_user_id {
        return Some(Role::Owner);
    }
    let direct = artifact.grants.get(&(user as u64)).copied();
    let channel = if let Some(id) = &artifact.channel_id {
        reaches_through(state, artifact, user, id)
            .await
            .then_some(artifact.channel_role)
    } else {
        None
    };
    direct.max(channel)
}
// Direct grants remain meaningful for private artifacts. Publishing into a
// channel also uses the current participation and server-rules contract.
pub(super) async fn require_edit_participation(
    state: &WorkspaceState,
    artifact: &Artifact,
    auth: &AuthUser,
) -> Result<()> {
    if let Some(channel) = &artifact.channel_id {
        if state.app.wdb.get_channel(channel).await?.is_none() {
            // Somebody deleted the room. The document is still its owner's, and that of the
            // people they gave it to by name.
            return Ok(());
        }
        channel_access::require_contribution(&state.app, auth.user_id, auth.is_bot, channel).await?;
    }
    Ok(())
}
pub(super) fn meta(row: &WorkspaceRecord, artifact: &Artifact, role: Role) -> Value {
    json!({"id":artifact.id,"kind":artifact.kind,"format":artifact.format,"title":artifact.title,"mode":artifact.mode,"generation":artifact.generation,"accessRevision":artifact.access_revision,"sequence":artifact.sequence,"revision":row.revision,"ownerUserId":artifact.owner_user_id,"role":role,"grants":if role==Role::Owner{Some(&artifact.grants)}else{None},"channelId":artifact.channel_id,"channelRole":artifact.channel_role,"updatedAt":artifact.updated_at,"protectedRanges":artifact.protected_ranges,"reviewDelete":true})
}
/// What a file takes when it is stored whole, roughly.
fn stored_bytes(artifact: &Artifact) -> usize {
    let reviews = artifact.reviews.iter().map(|review| {
        500 + review.body.len() + [&review.anchor, &review.proposal].into_iter().flatten().map(String::len).sum::<usize>()
    });
    1_000 + artifact.checkpoint.len() + artifact.updates.iter().map(String::len).sum::<usize>() + reviews.sum::<usize>()
}
pub(super) async fn save(
    state: &WorkspaceState,
    row: &WorkspaceRecord,
    artifact: &Artifact,
    user: u64,
) -> Result<WorkspaceRecord> {
    crate::writing_limits::admit_whole_document(&state.app, user as i64, stored_bytes(artifact)).await?;
    store(state, row, artifact, user).await
}
/// `save` for less than there was: fewer people or rights, more locked cells, a comment that is done.
async fn save_less(state: &WorkspaceState, row: &WorkspaceRecord, artifact: &Artifact, user: u64) -> Result<WorkspaceRecord> {
    crate::writing_limits::admit_taking_back(&state.app, user as i64, stored_bytes(artifact)).await?;
    store(state, row, artifact, user).await
}
async fn store(state: &WorkspaceState, row: &WorkspaceRecord, artifact: &Artifact, user: u64) -> Result<WorkspaceRecord> {
    state
        .app
        .wdb
        .workspace_put(
            user,
            &row.key,
            row.revision,
            artifact.owner_user_id,
            serialize(artifact)?,
        )
        .await
}
fn what_it_can_do(on: &Capabilities, admin: bool) -> Json<Value> {
    Json(json!({"documents":true,"sheets":on.sheets,"present":on.present,"officeConversion":on.present&&conversion::configured(),"sheetRules":sheet_rules::RULES,"textCounts":"characters","admin":admin}))
}
async fn capabilities(State(state): State<WorkspaceState>, auth: AuthUser) -> Result<Json<Value>> {
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization.run(&operation_state, async move {
    admit(&state,&auth).await?;let capabilities=caps(&state)?;
    Ok(what_it_can_do(&capabilities,state.app.is_admin(auth.user_id).await))

    }).await
}
async fn set_capabilities(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
    Json(capabilities): Json<Capabilities>,
) -> Result<Json<Value>> {
    let turn = turn(&state, &auth, "settings").await?;
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization.run(&operation_state, async move {
    let _turn=turn;registered(&state,&auth).await?;if !state.app.is_admin(auth.user_id).await{return Err(AppError::Forbidden("Server administrator required".into()));}
    let old=state.app.wdb.workspace_get("settings")?;
    state.app.wdb.workspace_put(auth.user_id as u64,"settings",old.as_ref().map_or(0,|row|row.revision),old.as_ref().map_or(auth.user_id as u64,|row|row.owner_user_id),serialize(&capabilities)?).await?;
    Ok(what_it_can_do(&capabilities,true))

    }).await
}
async fn list_artifacts(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
) -> Result<Json<Value>> {
    static LISTS: OnceLock<SessionLocks> = OnceLock::new();
    admit(&state, &auth).await?;
    // One list of an account at a time, so that nobody has the whole line for themselves.
    let _list = LISTS.get_or_init(Default::default).lock(&auth.user_id.to_string()).await;
    // Without the texts, which the list does not show.
    let rows = walk(&state, "artifact:", |bytes| {
        let mut row = decode(bytes)?;
        let mut artifact: Artifact = deserialize(row.value.take())?;
        artifact.checkpoint = String::new();
        artifact.updates = Vec::new();
        artifact.reviews = Vec::new();
        Ok(Some((row, artifact)))
    }).await?;
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization
        .run(&operation_state, async move {
            registered(&state, &auth).await?;
            let mut result = Vec::new();
            for (row, artifact) in rows {
                if let Some(rights) = role(&state, &artifact, auth.user_id).await {
                    result.push(meta(&row, &artifact, rights));
                }
            }
            result.sort_by_key(|value| std::cmp::Reverse(value["updatedAt"].as_u64().unwrap_or(0)));
            Ok(Json(json!({"artifacts":result})))
        })
        .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    id: String,
    kind: String,
    format: String,
    mode: String,
    update: String,
}
async fn create_artifact(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
    Json(payload): Json<Create>,
) -> Result<Json<Value>> {
    let turn = turn(&state, &auth, &payload.id).await?;
    // The same document sent again needs no count.
    let owned = if state.app.wdb.workspace_get(&key(&payload.id))?.is_some() { 0 } else { owned(&state, "artifact:", auth.user_id).await? };
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization.run(&operation_state, async move {
    let _turn=turn;registered(&state,&auth).await?;valid_id(&payload.id)?;
    if !["snapshot","live"].contains(&payload.mode.as_str())||!["text","markdown","html","code","native"].contains(&payload.format.as_str()){return Err(bad("Unsupported document format or mode"));}
    require_cap(&state,&payload.kind)?;
    if let Some(row)=state.app.wdb.workspace_get(&key(&payload.id))?{
        let artifact:Artifact=deserialize(row.value.clone())?;if artifact.owner_user_id!=auth.user_id as u64{return Err(missing());}
        if artifact.kind!=payload.kind||artifact.format!=payload.format{return Err(bad("Workspace identity already has a different content type"));}
        let copy=artifact.clone();let result=tokio::task::spawn_blocking(move||crdt::merge(&copy,None,"",false)).await.map_err(|_|bad("Invalid document update"))??;
        return Ok(Json(json!({"meta":meta(&row,&artifact,Role::Owner),"delta":result.delta,"reviews":artifact.reviews,"accepted":false})));
    }
    if owned>=1000{return Err(bad("Account workspace limit reached"));}
    let mut artifact=Artifact{id:payload.id,owner_user_id:auth.user_id as u64,kind:payload.kind,format:payload.format,title:String::new(),mode:payload.mode,generation:1,access_revision:1,sequence:1,grants:BTreeMap::new(),channel_id:None,channel_role:Role::Viewer,checkpoint:String::new(),updates:vec![],reviews:vec![],created_at:now(),updated_at:now(),protected_ranges:vec![]};
    let copy=artifact.clone();let result=tokio::task::spawn_blocking(move||crdt::merge(&copy,Some(&payload.update),"",false)).await.map_err(|_|bad("Invalid document update"))??;
    artifact.checkpoint=result.snapshot.clone();artifact.title=result.title;
    crate::writing_limits::admit_document(&state.app,auth.user_id,artifact.checkpoint.len()).await?;
    let row=state.app.wdb.workspace_put(auth.user_id as u64,&key(&artifact.id),0,artifact.owner_user_id,serialize(&artifact)?).await?;
    Ok(Json(json!({"meta":meta(&row,&artifact,Role::Owner),"delta":result.snapshot,"reviews":[],"accepted":true})))

    }).await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sync {
    #[serde(default)]
    vector: String,
    update: Option<String>,
    generation: Option<u64>,
    #[serde(default)]
    publish: bool,
    base_sequence: Option<u64>,
    /// The page wants to know what the server has, to send everything it lacks.
    #[serde(default)]
    state: bool,
}
/// Nothing leaves a file without a word, not even what nobody could ever see.
fn tell_lost(artifact: &Artifact, bytes: usize) {
    if bytes > 0 {
        tracing::warn!(id = %artifact.id, sequence = artifact.sequence, bytes, "left out of a shared file: changes stored earlier that never showed and that its rules don't allow or nobody can read");
    }
}
/// Whether an edit can be stored behind the ones before it. Otherwise the file is written anew, and what was
/// replaced in it makes room: the store takes a file only up to a size, with everything that goes with it.
fn fits_behind(artifact: &Artifact, update: &str) -> bool {
    /// Title, rights and the like.
    const REST: usize = 512 * 1024;
    let updates = artifact.updates.iter().map(String::len).sum::<usize>() + update.len();
    let others = || serde_json::to_vec(&(&artifact.reviews, &artifact.protected_ranges)).map_or(MAX_BYTES, |others| others.len());
    artifact.updates.len() < 31 && updates < 12 * 1024 * 1024 && artifact.checkpoint.len() + updates + others() < MAX_BYTES - REST
}
async fn sync_artifact(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(payload): Json<Sync>,
) -> Result<Json<Value>> {
    let turn = turn(&state, &auth, &id).await?;
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization.run(&operation_state, async move {
    let _turn=turn;registered(&state,&auth).await?;
    let (mut row,mut artifact)=artifact(&state,&id)?;let rights=role(&state,&artifact,auth.user_id).await.ok_or_else(missing)?;
    if payload.update.is_some(){
        require_edit_participation(&state,&artifact,&auth).await?;
        require_cap(&state,&artifact.kind)?;if rights<Role::Editor{return Err(AppError::Forbidden("Editing is not permitted".into()));}
        if payload.generation!=Some(artifact.generation){return Err(AppError::Conflict("Editing mode changed; keep the pending work as a private copy".into()));}
        if artifact.mode=="snapshot"&&(rights!=Role::Owner||!payload.publish||payload.base_sequence!=Some(artifact.sequence)){return Err(AppError::Conflict("Publishing requires the current snapshot revision".into()));}
    }
    let copy=artifact.clone();let change=payload.update.clone();let vector=payload.vector;
    let result=tokio::task::spawn_blocking(move||crdt::merge(&copy,change.as_deref(),&vector,rights!=Role::Owner)).await.map_err(|_|bad("Invalid document update"))??;
    if result.changed&&payload.update.is_some(){
        artifact.sequence=artifact.sequence.checked_add(1).ok_or_else(||bad("Sequence exhausted"))?;artifact.updated_at=now();artifact.title=result.title;
        let update=payload.update.unwrap();
        if !result.anew&&fits_behind(&artifact,&update){
            crate::writing_limits::admit_document(&state.app,auth.user_id,update.len()).await?;
            row=state.app.wdb.workspace_append(auth.user_id as u64,WorkspaceDelta{key:row.key.clone(),expected_revision:row.revision,update:update.clone(),title:artifact.title.clone(),sequence:artifact.sequence,updated_at:artifact.updated_at}).await?;artifact.updates.push(update);
        }else{artifact.checkpoint=result.snapshot;artifact.updates.clear();row=save(&state,&row,&artifact,auth.user_id as u64).await?;tell_lost(&artifact,result.lost);}
    }
    let mut answer=json!({"meta":meta(&row,&artifact,rights),"delta":result.delta,"reviews":artifact.reviews,"accepted":true});
    if payload.state{answer["state"]=json!(result.state);}
    Ok(Json(answer))

    }).await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Access {
    expected_revision: u64,
    grants: BTreeMap<u64, Role>,
    channel_id: Option<String>,
    channel_role: Role,
    mode: String,
}
async fn set_access(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(mut payload): Json<Access>,
) -> Result<Json<Value>> {
    let turn = turn(&state, &auth, &id).await?;
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization.run(&operation_state, async move {
    let _turn=turn;registered(&state,&auth).await?;
    let(row,mut artifact)=artifact(&state,&id)?;if artifact.owner_user_id!=auth.user_id as u64{return Err(missing());}require_cap(&state,&artifact.kind)?;
    if payload.expected_revision!=artifact.access_revision{return Err(AppError::Conflict("Sharing changed elsewhere. Reload the access list before saving".into()));}
    if payload.grants.len()>100||payload.grants.values().any(|role|*role==Role::Owner)||payload.channel_role==Role::Owner||!["live","snapshot"].contains(&payload.mode.as_str()){return Err(bad("Invalid sharing options"));}
    for user in payload.grants.keys(){if !state.app.wdb.get_user(*user).await?.is_some_and(|recipient|recipient.is_active&&!recipient.password_hash.is_empty()){return Err(bad("Recipient must be a registered account"));}}
    // It was shared in a room that somebody deleted since: so in none.
    if payload.channel_id.is_some()&&payload.channel_id==artifact.channel_id&&state.app.wdb.get_channel(payload.channel_id.as_deref().unwrap_or_default()).await?.is_none(){payload.channel_id=None;}
    if let Some(channel)=&payload.channel_id{channel_access::require_contribution(&state.app,auth.user_id,auth.is_bot,channel).await?;let target=channel_access::require_access(&state.app,auth.user_id,channel).await?;if channel_access::is_conversation(target.channel_kind){return Err(bad("Plaintext artifacts cannot be attached to encrypted/private conversations; use explicit account sharing"));}}
    let less=payload.mode==artifact.mode&&payload.grants.iter().all(|(user,role)|artifact.grants.get(user).is_some_and(|before|role<=before))
        &&(payload.channel_id.is_none()||payload.channel_id==artifact.channel_id&&payload.channel_role<=artifact.channel_role);
    if artifact.mode!=payload.mode{artifact.generation+=1;}artifact.mode=payload.mode;artifact.access_revision+=1;artifact.grants=payload.grants;artifact.channel_id=payload.channel_id;artifact.channel_role=payload.channel_role;artifact.updated_at=now();
    let row=if less{save_less(&state,&row,&artifact,auth.user_id as u64).await?}else{save(&state,&row,&artifact,auth.user_id as u64).await?};Ok(Json(json!({"meta":meta(&row,&artifact,Role::Owner)})))

    }).await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Protection {
    expected_revision: u64,
    ranges: Vec<ProtectedRange>,
}
async fn set_protection(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(payload): Json<Protection>,
) -> Result<Json<Value>> {
    let turn = turn(&state, &auth, &id).await?;
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization
        .run(&operation_state, async move {
            let _turn = turn;
            registered(&state, &auth).await?;
            let (row, mut artifact) = artifact(&state, &id)?;
            if artifact.owner_user_id != auth.user_id as u64 {
                return Err(missing());
            }
            require_cap(&state, "sheets")?;
            require_edit_participation(&state, &artifact, &auth).await?;
            if artifact.kind != "sheets" {
                return Err(bad("Only spreadsheets have protected cell ranges"));
            }
            if payload.expected_revision != row.revision {
                return Err(AppError::Conflict(
                    "Spreadsheet changed. Refresh protection before saving".into(),
                ));
            }
            let copy = artifact.clone();
            let ranges = payload.ranges;
            let more_locked = artifact.protected_ranges.iter().all(|range| ranges.contains(range));
            artifact.protected_ranges = tokio::task::spawn_blocking(move || {
                let document = crdt::load(&copy)?;
                sheet_rules::validate_ranges(&crdt::data(&document)?, &ranges)?;
                Ok::<_, AppError>(ranges)
            })
            .await
            .map_err(|_| bad("Invalid protection request"))??;
            artifact.updated_at = now();
            let row = if more_locked {
                save_less(&state, &row, &artifact, auth.user_id as u64).await?
            } else {
                save(&state, &row, &artifact, auth.user_id as u64).await?
            };
            Ok(Json(json!({"meta":meta(&row,&artifact,Role::Owner)})))
        })
        .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewAction {
    action: String,
    id: String,
    kind: Option<String>,
    body: Option<String>,
    anchor: Option<String>,
    proposal: Option<String>,
    base_sequence: Option<u64>,
    parent_id: Option<String>,
    /// Only for `delete`: the answers that the person knows go with it.
    answers: Option<Vec<String>>,
}
/// Everything under one comment: its answers, and the answers to those.
fn under<'a>(reviews: &'a [Review], id: &'a str) -> BTreeSet<&'a str> {
    let mut found = BTreeSet::from([id]);
    // An answer always stands behind what it answers.
    for review in reviews {
        if review.parent_id.as_deref().is_some_and(|parent| found.contains(parent)) {
            found.insert(&review.id);
        }
    }
    found.remove(id);
    found
}
/// How many are still to be dealt with. The answers to one that is dealt with are so too.
fn still_open(reviews: &[Review]) -> usize {
    let mut open = BTreeSet::new();
    for review in reviews {
        if review.state == "open" && review.parent_id.as_deref().is_none_or(|parent| open.contains(parent)) {
            open.insert(review.id.as_str());
        }
    }
    open.len()
}
/// Whether one more comment of this length fits. All of them together take no more than 200 of the longest.
fn takes_one_more(reviews: &[Review], length: usize) -> bool {
    let kept: usize = reviews.iter().map(|review| review.body.len() + review.anchor.as_ref().map_or(0, String::len)).sum();
    reviews.len() < MAX_REVIEWS && still_open(reviews) < MAX_OPEN_REVIEWS && kept + length <= 200 * (MAX_REVIEW + MAX_ANCHOR)
}
async fn review(
    State(state): State<WorkspaceState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(payload): Json<ReviewAction>,
) -> Result<Json<Value>> {
    let turn = turn(&state, &auth, &id).await?;
    let authorization = crate::channel_access::admit_mutation(&state.app, &auth).await?;
    let operation_state = state.app.clone();
    authorization
        .run(&operation_state, async move {
            let _turn = turn;
            registered(&state, &auth).await?;
            valid_id(&payload.id)?;
            let (row, mut artifact) = artifact(&state, &id)?;
            let rights = role(&state, &artifact, auth.user_id)
                .await
                .ok_or_else(missing)?;
            require_cap(&state, &artifact.kind)?;
            // Taking your own words away is not writing: somebody who can't write here right now, or only reads by now, still may.
            let takes_own = payload.action == "delete"
                && artifact
                    .reviews
                    .iter()
                    .find(|review| review.id == payload.id)
                    .is_none_or(|review| review.author_user_id == auth.user_id as u64);
            if !takes_own {
                require_edit_participation(&state, &artifact, &auth).await?;
                if rights < Role::Commenter {
                    return Err(AppError::Forbidden("Comment permission required".into()));
                }
            }
            let mut lost = 0;
            let done = ["resolve", "reject", "delete"].contains(&payload.action.as_str());
            if payload.action == "add" {
                if let Some(previous) = artifact
                    .reviews
                    .iter()
                    .find(|review| review.id == payload.id)
                {
                    if previous.author_user_id != auth.user_id as u64 {
                        return Err(bad("Review ID already exists"));
                    }
                    return Ok(Json(
                        json!({"meta":meta(&row,&artifact,rights),"reviews":artifact.reviews}),
                    ));
                }
                let kind = payload.kind.unwrap_or_else(|| "comment".into());
                let body = payload.body.unwrap_or_default();
                let anchor = payload.anchor.as_ref().map_or(0, String::len);
                if !takes_one_more(&artifact.reviews, body.len() + anchor)
                    || !["comment", "suggestion"].contains(&kind.as_str())
                    || body.len() > MAX_REVIEW
                    || anchor > MAX_ANCHOR
                {
                    return Err(bad("Review exceeds supported limits"));
                }
                if kind == "comment" && (body.trim().is_empty() || payload.proposal.is_some()) {
                    return Err(bad(
                        "A comment needs text and cannot carry a proposed replacement",
                    ));
                }
                let (parent_id, anchor) = if let Some(parent) = payload.parent_id {
                    valid_id(&parent)?;
                    let original = artifact
                        .reviews
                        .iter()
                        .find(|review| review.id == parent)
                        .ok_or(AppError::Gone("Reply target was not found"))?;
                    if kind != "comment" {
                        return Err(bad("Suggestions must be separate review entries"));
                    }
                    (Some(parent), original.anchor.clone())
                } else {
                    (None, payload.anchor)
                };
                let base_hash = if kind == "suggestion" {
                    let proposal = payload.proposal.as_deref().unwrap_or_default();
                    if crdt::longer_than(proposal, crdt::MAX_TEXT) {
                        return Err(bad("Suggested wording is limited to 1,048,576 characters"));
                    }
                    let kept: usize = artifact.reviews.iter().filter_map(|review| review.proposal.as_ref()).map(String::len).sum();
                    if kept + proposal.len() > MAX_SUGGESTED {
                        return Err(bad("This document holds as many suggested wordings as fit. Write a comment instead, or change a private copy"));
                    }
                    if artifact.kind != "document"
                        || payload.base_sequence != Some(artifact.sequence)
                        || payload.proposal.is_none()
                    {
                        return Err(AppError::Conflict(
                            "Suggestion needs the current document revision".into(),
                        ));
                    }
                    let copy = artifact.clone();
                    Some(
                        tokio::task::spawn_blocking(move || crdt::body_hash(&copy))
                            .await
                            .map_err(|_| bad("Invalid document"))??,
                    )
                } else {
                    None
                };
                let bytes = [Some(&body), anchor.as_ref(), payload.proposal.as_ref()].into_iter().flatten().map(String::len).sum();
                crate::writing_limits::admit_document(&state.app, auth.user_id, bytes).await?;
                artifact.reviews.push(Review {
                    id: payload.id,
                    author_user_id: auth.user_id as u64,
                    author_name: auth.username.clone(),
                    kind,
                    body,
                    anchor,
                    proposal: payload.proposal,
                    base_hash,
                    state: "open".into(),
                    created_at: now(),
                    parent_id,
                });
            } else if payload.action == "delete" {
                let Some(gone) = artifact.reviews.iter().find(|review| review.id == payload.id) else {
                    // It is gone already: somebody was faster, or the answer got lost on the way.
                    return Ok(Json(
                        json!({"meta":meta(&row,&artifact,rights),"reviews":artifact.reviews}),
                    ));
                };
                if rights != Role::Owner && gone.author_user_id != auth.user_id as u64 {
                    return Err(AppError::Forbidden(
                        "Only the author or the owner of the file may delete this review".into(),
                    ));
                }
                let answers = under(&artifact.reviews, &payload.id);
                let known = payload.answers.unwrap_or_default();
                if known.len() > MAX_REVIEWS {
                    return Err(bad("Review exceeds supported limits"));
                }
                // Also when it is their own, written on another device: nothing goes that this one didn't show.
                let known: BTreeSet<&str> = known.iter().map(String::as_str).collect();
                if !answers.is_subset(&known) {
                    return Err(AppError::Conflict("This review has more answers by now".into()));
                }
                let mut gone: BTreeSet<String> = answers.into_iter().map(Into::into).collect();
                gone.insert(payload.id);
                artifact.reviews.retain(|review| !gone.contains(&review.id));
            } else {
                let index = artifact
                    .reviews
                    .iter()
                    .position(|review| review.id == payload.id)
                    .ok_or(AppError::Gone("This review was deleted"))?;
                if rights < Role::Editor
                    && artifact.reviews[index].author_user_id != auth.user_id as u64
                {
                    return Err(AppError::Forbidden(
                        "Only the author or an editor may change this review".into(),
                    ));
                }
                match payload.action.as_str() {
                    "accept" => {
                        if rights < Role::Editor
                            || artifact.mode != "live"
                            || artifact.reviews[index].kind != "suggestion"
                            || artifact.reviews[index].state != "open"
                        {
                            return Err(bad("This suggestion cannot be applied"));
                        }
                        let copy = artifact.clone();
                        let suggestion = artifact.reviews[index].clone();
                        (artifact.checkpoint, lost) = tokio::task::spawn_blocking(move || {
                            crdt::replace_body(
                                &copy,
                                suggestion.base_hash.as_deref().unwrap_or(""),
                                suggestion.proposal.as_deref().unwrap_or(""),
                            )
                        })
                        .await
                        .map_err(|_| bad("Invalid proposal"))??;
                        artifact.updates.clear();
                        artifact.sequence += 1;
                        artifact.reviews[index].state = "accepted".into();
                    }
                    "resolve" => artifact.reviews[index].state = "resolved".into(),
                    "reopen" => artifact.reviews[index].state = "open".into(),
                    "reject" => artifact.reviews[index].state = "rejected".into(),
                    _ => return Err(bad("Unknown review action")),
                }
            }
            artifact.updated_at = now();
            let row = if done {
                save_less(&state, &row, &artifact, auth.user_id as u64).await?
            } else {
                save(&state, &row, &artifact, auth.user_id as u64).await?
            };
            tell_lost(&artifact, lost);
            Ok(Json(
                json!({"meta":meta(&row,&artifact,rights),"reviews":artifact.reviews}),
            ))
        })
        .await
}

#[cfg(test)]
mod review_tests {
    use super::*;

    fn review(id: usize, parent: Option<usize>, state: &str, body: &str) -> Review {
        Review {
            id: id.to_string(),
            author_user_id: 1,
            author_name: "Somebody".into(),
            kind: "comment".into(),
            body: body.into(),
            anchor: None,
            proposal: None,
            base_hash: None,
            state: state.into(),
            created_at: 0,
            parent_id: parent.map(|parent| parent.to_string()),
        }
    }

    #[test]
    fn what_is_dealt_with_counts_no_more_and_neither_do_its_answers() {
        let reviews = [
            review(1, None, "open", ""),
            review(2, None, "resolved", ""),
            review(3, Some(2), "open", ""),
            review(4, Some(3), "open", ""),
            review(5, Some(1), "open", ""),
            review(6, Some(1), "resolved", ""),
            review(7, None, "accepted", ""),
            review(8, None, "rejected", ""),
        ];
        assert_eq!(still_open(&reviews), 2);
        assert_eq!(under(&reviews, "2"), BTreeSet::from(["3", "4"]));
        assert!(under(&reviews, "4").is_empty());
    }

    #[test]
    fn a_file_keeps_only_so_many_comments_however_they_stand() {
        let mut reviews: Vec<_> = (0..MAX_REVIEWS - 1).map(|id| review(id, None, "resolved", "")).collect();
        assert!(takes_one_more(&reviews, 10));
        reviews.push(review(MAX_REVIEWS, None, "resolved", ""));
        assert!(!takes_one_more(&reviews, 10));
        // Nor more text than 200 of the longest.
        let long = "A".repeat(MAX_REVIEW + MAX_ANCHOR);
        let reviews: Vec<_> = (0..199).map(|id| review(id, None, "resolved", &long)).collect();
        assert!(takes_one_more(&reviews, long.len()));
        assert!(!takes_one_more(&reviews, long.len() + 1));
    }
}

#[cfg(test)]
mod integration_security_tests {
    use super::*;
    use crate::{
        auth_extractor::JwtClaims,
        config::{LoreAddonConfig, ServerConfig, ServerRole},
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact};

    /// These tests each have their own server, but the turns of accounts and documents and the wait for a
    /// write belong to the whole program. Side by side they would wait for each other.
    static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    type Office = (tempfile::TempDir, tokio::sync::MutexGuard<'static, ()>);

    async fn office() -> (Office, Arc<AppState>, WorkspaceState) {
        let alone = ONE_AT_A_TIME.lock().await;
        let directory = tempfile::tempdir().unwrap();
        let app = Arc::new(
            AppState::new(ServerConfig {
                host: "127.0.0.1".into(),
                port: 0,
                data_dir: directory.path().to_string_lossy().into_owned(),
                uploads_dir: directory
                    .path()
                    .join("uploads")
                    .to_string_lossy()
                    .into_owned(),
                jwt_secret: "office-cancellation-fixture".into(),
                turn_enabled: false,
                turn_uri: None,
                turn_secret: None,
                node_id: "test".into(),
                is_primary: true,
                server_role: ServerRole::Authority,
                authority_url: None,
                admin_user_ids: vec![],
                blacklist_file: directory
                    .path()
                    .join("blacklist")
                    .to_string_lossy()
                    .into_owned(),
                max_body_size: None,
                mesh_enabled: false,
                mesh_peers: vec![],
                lore: LoreAddonConfig::default(),
            })
            .await
            .unwrap(),
        );
        let state = WorkspaceState {
            app: app.clone(),
            runtime: Arc::new(Runtime {
                instance: uuid::Uuid::new_v4().to_string(),
                budget: Mutex::new(BTreeMap::new()),
                presentations: Mutex::new(BTreeMap::new()),
            }),
        };
        ((directory, alone), app, state)
    }

    async fn account(app: &AppState, name: &str) -> AuthUser {
        let uid = app.wdb.create_user(name, None, "hash").await.unwrap();
        let now = chrono::Utc::now().timestamp();
        AuthUser::from_claims(JwtClaims {
            sub: uid.to_string(),
            username: name.into(),
            is_guest: false,
            exp: now + 3600,
            iat: now,
            jti: uuid::Uuid::new_v4().to_string(),
            stepup: false,
            token_type: "access".into(),
        })
        .unwrap()
    }

    fn written(title: &str, body: &str) -> String {
        let doc = Doc::new();
        doc.get_or_insert_text("title").insert(&mut doc.transact_mut(), 0, title);
        doc.get_or_insert_text("body").insert(&mut doc.transact_mut(), 0, body);
        let update = doc.transact().encode_state_as_update_v1(&StateVector::default());
        STANDARD.encode(update)
    }

    fn document(id: &str, title: &str, body: &str) -> Create {
        Create {
            id: id.into(),
            kind: "document".into(),
            format: "markdown".into(),
            mode: "live".into(),
            update: written(title, body),
        }
    }

    fn saved(app: &AppState, id: &str) -> Artifact {
        deserialize(app.wdb.workspace_get(&key(id)).unwrap().unwrap().value).unwrap()
    }

    fn save_of(state: &WorkspaceState, auth: &AuthUser, id: &str) -> tokio::task::JoinHandle<Result<Json<Value>>> {
        let update = Sync { vector: String::new(), update: Some(written("", "more ")), generation: Some(1), publish: false, base_sequence: None, state: false };
        tokio::spawn(sync_artifact(State(state.clone()), auth.clone(), Path(id.into()), Json(update)))
    }

    /// Text that was replaced lies in the file until it is written anew.
    #[tokio::test]
    async fn a_large_file_is_written_anew_before_the_store_refuses_it() {
        let (_directory, app, state) = office().await;
        let (owner, id) = (account(&app, "large-owner").await, DOCUMENTS[0]);
        let page = Doc::new();
        let body = page.get_or_insert_text("body");
        page.get_or_insert_text("title").insert(&mut page.transact_mut(), 0, "Plan");
        // Four million bytes each time, as the store keeps it.
        let replace = |letter: &str| {
            let mut turn = page.transact_mut();
            let length = body.len(&turn);
            body.remove_range(&mut turn, 0, length);
            body.insert(&mut turn, 0, &letter.repeat(1_000_000));
            STANDARD.encode(turn.encode_update_v1())
        };
        replace("ก");
        let first = STANDARD.encode(page.transact().encode_state_as_update_v1(&StateVector::default()));
        let _ = create_artifact(State(state.clone()), owner.clone(), Json(Create { update: first, ..document(id, "", "") })).await.unwrap();
        // Suggested wordings lie in the same record: fourteen million.
        let (row, mut file) = artifact(&state, id).unwrap();
        file.reviews.push(Review { id: "one".into(), author_user_id: 1, author_name: "Somebody".into(), kind: "suggestion".into(), body: String::new(), anchor: None, proposal: Some("
".repeat(7_000_000)), base_hash: None, state: "open".into(), created_at: 0, parent_id: None });
        save(&state, &row, &file, owner.user_id as u64).await.unwrap();
        for (letter, behind) in [("ข", 1), ("ค", 0), ("ง", 1)] {
            let update = Sync { vector: String::new(), update: Some(replace(letter)), generation: Some(1), publish: false, base_sequence: None, state: false };
            let _ = sync_artifact(State(state.clone()), owner.clone(), Path(id.into()), Json(update)).await.unwrap();
            let file = saved(&app, id);
            assert_eq!((file.updates.len(), file.reviews.len()), (behind, 1));
            let doc = crdt::load(&file).unwrap();
            let shown = doc.get_or_insert_text("body");
            assert!(shown.get_string(&doc.transact()) == letter.repeat(1_000_000));
        }
        // Protected cells count too: a hundred ranges of a thousand rows are as large as another text.
        let mut sheet = saved(&app, id);
        sheet.reviews.clear();
        sheet.checkpoint = "A".repeat(MAX_BYTES - 1024 * 1024 - sheet.updates[0].len());
        assert!(fits_behind(&sheet, "more"));
        let rows: Vec<String> = (0..1000).map(|row| format!("{row:036}")).collect();
        sheet.protected_ranges = (0..100).map(|one| ProtectedRange { id: one.to_string(), sheet_id: "one".into(), rows: rows.clone(), columns: vec!["a".into()], label: String::new() }).collect();
        assert!(!fits_behind(&sheet, "more"));
    }

    const SOON: std::time::Duration = std::time::Duration::from_secs(5);
    /// Two documents and accounts that share no lock by chance.
    const DOCUMENTS: [&str; 2] = ["7a1f0c52-0000-4000-8000-000000000001", "7a1f0c52-0000-4000-8000-000000000002"];

    #[tokio::test]
    async fn a_save_that_waits_for_its_document_holds_up_no_ban_and_no_sign_out() {
        let (_directory, app, state) = office().await;
        let (owner, other) = (account(&app, "waiting-owner").await, account(&app, "somebody-else").await);
        let _ = create_artifact(State(state.clone()), owner.clone(), Json(document(DOCUMENTS[0], "Plan", "Words"))).await.unwrap();
        let pause = turn(&state, &other, DOCUMENTS[0]).await.unwrap();
        let waiting = save_of(&state, &owner, DOCUMENTS[0]);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!waiting.is_finished());
        drop(tokio::time::timeout(SOON, app.membership_gate.write()).await.expect("a ban waits for the document"));
        // Signed out while it waited: it comes to its turn and writes nothing.
        tokio::time::timeout(SOON, app.revoke_token_with_exp(owner.jti.clone(), owner.exp)).await.expect("a sign-out waits for the document").unwrap();
        drop(pause);
        let refused = tokio::time::timeout(SOON, waiting).await.unwrap().unwrap();
        assert!(matches!(refused, Err(AppError::Unauthorized(_))), "{refused:?}");
        assert_eq!(saved(&app, DOCUMENTS[0]).sequence, 1);
    }

    #[tokio::test]
    async fn a_document_waits_for_nobody_elses_and_an_account_saves_one_at_a_time() {
        let (_directory, app, state) = office().await;
        let (owner, other) = (account(&app, "first-owner").await, account(&app, "second-owner").await);
        let _ = create_artifact(State(state.clone()), owner.clone(), Json(document(DOCUMENTS[0], "One", "Words"))).await.unwrap();
        let _ = create_artifact(State(state.clone()), other.clone(), Json(document(DOCUMENTS[1], "Two", "Words"))).await.unwrap();
        let pause = turn(&state, &owner, DOCUMENTS[0]).await.unwrap();
        let saved_at_once = tokio::time::timeout(SOON, save_of(&state, &other, DOCUMENTS[1])).await.expect("one document waits for another");
        assert!(saved_at_once.unwrap().is_ok());
        assert_eq!(saved(&app, DOCUMENTS[1]).sequence, 2);
        // The other document is free now, but the account is not.
        let share = Access { expected_revision: 1, grants: BTreeMap::from([(owner.user_id as u64, Role::Editor)]), channel_id: None, channel_role: Role::Viewer, mode: "live".into() };
        assert!(set_access(State(state.clone()), other.clone(), Path(DOCUMENTS[1].into()), Json(share)).await.is_ok());
        let second = save_of(&state, &owner, DOCUMENTS[1]);
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!second.is_finished());
        drop(pause);
        assert!(tokio::time::timeout(SOON, second).await.unwrap().unwrap().is_ok());
        assert_eq!(saved(&app, DOCUMENTS[1]).sequence, 3);
    }

    #[tokio::test]
    async fn workspace_cancelled_request_retains_admission_until_artifact_commit() {
        let (_directory, app, state) = office().await;
        let auth = account(&app, "cancelled-office-owner").await;
        let (revoke_jti, revoke_exp) = (auth.jti.clone(), auth.exp);
        // The document's turn has come, the request is admitted, and only the write waits.
        let pause = crate::adapter::workspace::WRITES.lock().await;
        let id = uuid::Uuid::new_v4().to_string();
        let key = key(&id);
        let payload = document(&id, "Retained work", "Committed after disconnect");
        let pending = tokio::spawn(create_artifact(State(state), auth, Json(payload)));
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while app.revocations.try_write().is_ok() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        pending.abort();
        let _ = pending.await;
        assert!(
            app.membership_gate.try_write().is_err(),
            "disconnect released membership before actual completion"
        );
        assert!(
            app.revocations.try_write().is_err(),
            "disconnect released original credentials before actual completion"
        );
        let revoke_state = app.clone();
        let revoked = tokio::spawn(async move {
            revoke_state
                .revoke_token_with_exp(revoke_jti, revoke_exp)
                .await
                .unwrap();
        });
        drop(pause);
        tokio::time::timeout(std::time::Duration::from_secs(5), revoked)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            app.wdb.workspace_get(&key).unwrap().unwrap().value["title"],
            "Retained work"
        );
        assert!(
            app.membership_gate.try_write().is_ok(),
            "completed operation leaked membership"
        );
    }
}
