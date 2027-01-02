//! The server's AIs as the owner sees them, in one table (Server Center › AI and bots), and what
//! the owner changes there: what an AI may do in a room, its name, and that it is gone.
//!
//! - GET  /api/bot/ais             every AI that is not disconnected or switched off
//! - POST /api/bot/ais/rights      {botUserId, channelId, rights}, see `Rights`
//! - POST /api/bot/ais/name        {botUserId, name}
//! - POST /api/bot/ais/disconnect  {botUserId}; a member's AI is retired instead
//!
//! `ai_news.rs` tells the owner's window when the first one reads differently.
//!
//! Nothing here is stored in a place of its own. That an AI may only read in a room is a
//! mute, the record that already stops every write path and that an older server knows.
//! Nobody can mute anybody in these rooms by hand (staff mute in voice rooms, where this
//! right is not offered), so there the mute of an AI always means what the owner chose.
//! In an Announcement channel only staff write anyway, and an AI that staff picked. There
//! the pick is the right, the same one that the settings of that channel show.
//! A member may take their own AI out of a room and let it in again; the mute stays, so
//! that does not undo the owner's choice.
//!
//! A disconnected AI keeps its account, because its messages stay. It leaves its rooms
//! and is in no list of people. Its name waits for it: `api/ai_connect.rs` gives the
//! same account a new key when an AI of that name is connected again.

use axum::{extract::State, http::HeaderMap, Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use wabidb::{
    domain::{Channel, ChannelKind, MemberRole, User, UserUpdate},
    engine::wabi_store::WabiStore,
};

use super::bots::{refuse_human_space, require_owner, take_out, HERMES_BOT_USERNAME};
use crate::{
    ai_connections::{Connection, Reach, Session, ACCESS_SECONDS},
    auth_extractor::{AuthUser, STEPUP_HEADER},
    bot_policy::AuditEvent,
    channel_access::{is_conversation, is_member},
    error::{AppError, Result},
    state::AppState,
};

pub(super) fn routes() -> Router<Arc<AppState>> {
    Router::new()
        .route("/", axum::routing::get(list))
        .route("/rights", axum::routing::post(set_rights))
        .route("/name", axum::routing::post(rename))
        .route("/disconnect", axum::routing::post(disconnect_ai))
}

/// What an AI may do in one room, least first. An Announcement channel has the first
/// three, and `Answer` there means that it posts when its person tells it to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Rights {
    /// Not in the room.
    None,
    /// Read all of it, write nothing.
    Read,
    /// Also write where members may, and in chat when a person calls it.
    Answer,
    /// Also post in chat without being called.
    Unasked,
}

/// Staff mute people in voice rooms, and that is not the owner's word on an AI.
fn can_be_read_only(kind: ChannelKind) -> bool {
    kind != ChannelKind::Voice && !is_conversation(kind)
}

fn list_unread(error: anyhow::Error) -> AppError {
    AppError::Internal(format!("announcement AI list: {error}"))
}

pub(crate) async fn rights_in(state: &AppState, bot: u64, channel: &Channel) -> Result<Rights> {
    let room = channel.channel_id.as_str();
    Ok(if !is_member(state, bot as i64, room).await? {
        Rights::None
    } else if channel.channel_kind == ChannelKind::Announcement {
        let key = state.bot_registry.fingerprint(bot).await.unwrap_or_default();
        match super::server_center::posts_announcements(state, bot, &key, room).await.map_err(list_unread)? {
            true => Rights::Answer,
            false => Rights::Read,
        }
    } else if can_be_read_only(channel.channel_kind) && state.wdb.is_user_muted(room, bot).await? {
        Rights::Read
    } else if state.bot_policy.allows_unprompted(bot, room).await {
        Rights::Unasked
    } else {
        Rights::Answer
    })
}

/// Give an AI exactly these rights in a community room. What is taken away comes first,
/// so a failure on the way leaves it with less and never with more. Call it under the
/// writer of the membership gate.
pub(super) async fn give_rights(state: &Arc<AppState>, actor: i64, bot: u64, channel: &Channel, rights: Rights) -> Result<()> {
    let room = channel.channel_id.as_str();
    if rights == Rights::None {
        take_out(state, bot, room).await?;
        return Ok(());
    }
    let announcements = channel.channel_kind == ChannelKind::Announcement;
    if announcements && rights == Rights::Read {
        super::server_center::forget_announcement_ai(state, bot, room).await.map_err(list_unread)?;
    }
    let muted = can_be_read_only(channel.channel_kind) && state.wdb.is_user_muted(room, bot).await?;
    if rights == Rights::Read && !announcements && !muted {
        state.wdb.mute_user(room, actor as u64, bot, i64::MAX).await?;
        crate::ai_news::changed();
    }
    let unprompted = |allow| async move {
        state.bot_policy.set_unprompted(bot, room, allow).await.map_err(|error| AppError::Internal(format!("bot post policy: {error}")))
    };
    let was = state.bot_policy.allows_unprompted(bot, room).await;
    if was && rights < Rights::Unasked {
        unprompted(false).await?;
    }
    if muted && rights > Rights::Read {
        state.wdb.unmute_user(room, actor as u64, bot).await?;
        crate::ai_news::changed();
    }
    if !is_member(state, bot as i64, room).await? {
        state.wdb.add_channel_member(room, bot, MemberRole::Member).await?;
        crate::socketio::announce_new_shared_members(state, room, bot as i64);
    }
    if announcements && rights > Rights::Read {
        super::server_center::pick_announcement_ai(state, bot, room).await.map_err(list_unread)?;
    }
    if !was && rights == Rights::Unasked {
        unprompted(true).await?;
    }
    Ok(())
}

/// What cannot be given in this room, whoever asks.
fn refuse_impossible(state: &AppState, bot: u64, kind: ChannelKind, rights: Rights) -> Result<()> {
    match (kind, rights) {
        (ChannelKind::Announcement, Rights::Unasked) => Err(AppError::BadRequest("In an announcement channel an AI posts when its person tells it to; there is no more to give".into())),
        // Its keeper could write there through it.
        (ChannelKind::Announcement, Rights::Answer) if !matches!(state.member_ais.of(bot), Ok(None)) => Err(AppError::BadRequest("A member's own AI cannot post in an announcement channel".into())),
        (_, Rights::Read) if !can_be_read_only(kind) => Err(AppError::BadRequest("An AI cannot be set to read only in a voice room; take it out instead".into())),
        _ => Ok(()),
    }
}

/// The lines of the bot log for a change of rights.
fn log_lines(kind: ChannelKind, before: Rights, after: Rights) -> Vec<&'static str> {
    if kind == ChannelKind::Announcement {
        let mut lines = match (before == Rights::None, after == Rights::None) {
            (true, false) => vec!["channel_granted"],
            (false, true) => return vec!["channel_revoked"],
            _ => vec![],
        };
        match (before > Rights::Read, after > Rights::Read) {
            (false, true) => lines.push("announcements_allowed"),
            (true, false) => lines.push("announcements_removed"),
            _ => {}
        }
        return lines;
    }
    let (mut lines, before) = match (before, after) {
        (Rights::None, Rights::None) => return vec![],
        (_, Rights::None) => return vec!["channel_revoked"],
        (Rights::None, _) => (vec!["channel_granted"], Rights::Answer),
        _ => (vec![], before),
    };
    match (before == Rights::Read, after == Rights::Read) {
        (false, true) => lines.push("read_only_set"),
        (true, false) => lines.push("read_only_lifted"),
        _ => {}
    }
    match (before == Rights::Unasked, after == Rights::Unasked) {
        (false, true) => lines.push("unprompted_allowed"),
        (true, false) => lines.push("unprompted_removed"),
        _ => {}
    }
    lines
}

/// Take a bot out of every community room. Private chats belong to the people in them.
/// Call it under the writer of the membership gate.
pub(super) async fn leave_every_room(state: &Arc<AppState>, bot: u64) -> Result<Vec<String>> {
    let mut rooms = Vec::new();
    for channel in state.wdb.list_channels(Some(bot)).await? {
        if !is_conversation(channel.channel_kind) && take_out(state, bot, &channel.channel_id).await? {
            rooms.push(channel.channel_id);
        }
    }
    Ok(rooms)
}

/// Every open window drops the account from its lists of people.
pub(super) async fn tell_gone(state: &AppState, bot: u64) {
    if let Some(io) = state.socket_io() {
        crate::socketio::emit_about_account(state, &io, bot as i64, "user-deleted", &json!({ "dbUserId": bot })).await;
    }
}

/// The account servers made for themselves until December 2026, while nobody uses it.
async fn is_idle_service_bot(state: &AppState, user: &User) -> bool {
    user.username.eq_ignore_ascii_case(HERMES_BOT_USERNAME) && state.bot_registry.first_key(user.user_id).await.is_some()
}

async fn list(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    state.member_ais.refresh();
    let mut connections: HashMap<u64, Vec<(Connection, Vec<Session>)>> = HashMap::new();
    for entry in state.ai_connections.all().await {
        connections.entry(entry.0.bot_user_id).or_default().push(entry);
    }
    let off = state.bot_registry.switched_off_now();
    let mut ais = vec![];
    for bot in state.bot_registry.ids() {
        // One that is off is gone, also a member's: it works no more, and its member asks for
        // another one.
        if off.contains(&bot) {
            continue;
        }
        let Some(user) = state.wdb.get_user(bot).await? else { continue };
        if is_idle_service_bot(&state, &user).await {
            continue;
        }
        // A connection opens nothing once its bot has another key.
        let key = state.bot_registry.fingerprint(bot).await;
        let own: Vec<_> = connections.remove(&bot).unwrap_or_default().into_iter()
            .filter(|(connection, _)| Some(&connection.bot_key) == key.as_ref()).collect();
        ais.push(row(&state, &user, own).await?);
    }
    Ok(Json(json!({ "ais": ais })))
}

async fn row(state: &AppState, user: &User, connections: Vec<(Connection, Vec<Session>)>) -> Result<Value> {
    let bot = user.user_id;
    let name_of = |id: u64| async move { Ok::<_, AppError>(state.wdb.get_user(id).await?.map(|user| user.username)) };
    let reach = connections.first().map(|(connection, _)| connection.reach.clone());
    let own = match state.member_ais.of(bot) {
        Ok(own) => own,
        // Its address says that much while `bot_requests.json` cannot be read.
        Err(_) => None,
    };
    let kind = match (&own, &reach) {
        (Some(_), _) | (_, Some(Reach::OwnAi)) => "member",
        (_, Some(Reach::Project(_))) => "project",
        (_, Some(Reach::WholeServer)) => "server",
        _ if state.bot_addresses.is_address(bot) => "address",
        _ => "key",
    };
    let project = match &reach {
        Some(Reach::Project(id)) => state.wdb.get_channel(id).await?.map(|channel| json!({ "id": channel.channel_id, "name": channel.name })),
        _ => None,
    };
    let keeper = match &own {
        Some(ai) => json!({
            "id": ai.keeper, "name": name_of(ai.keeper).await?,
            "pausedByKeeper": ai.paused_by_keeper, "pausedByOwner": ai.paused_by_owner,
            // Banned, switched off or gone: then it does nothing either.
            "inGoodStanding": crate::bot_sponsor::is_member_in_good_standing(state, ai.keeper).await?,
        }),
        None => Value::Null,
    };
    let (mut people, mut used) = (vec![], state.member_ai_use.last(bot).map(|micros| micros / 1_000_000));
    for session in connections.iter().flat_map(|(_, sessions)| sessions) {
        // An app renews its sign-in when it is used, and that outlives a restart.
        used = used.max(Some(session.access_expires - ACCESS_SECONDS));
        people.push(json!({ "name": name_of(session.user_id as u64).await?, "app": session.client, "since": session.approved_at }));
    }
    let (mut rooms, mut read_only) = (0, 0);
    for channel in state.wdb.list_channels(Some(bot)).await? {
        if !is_conversation(channel.channel_kind) {
            rooms += 1;
            read_only += usize::from(rights_in(state, bot, &channel).await? == Rights::Read);
        }
    }
    Ok(json!({
        "botUserId": bot,
        "name": user.username,
        // The name it was made with goes on calling it after it was renamed.
        "firstName": user.handle.as_ref().filter(|handle| !handle.eq_ignore_ascii_case(&user.username)),
        "kind": kind,
        "computer": own.is_some_and(|ai| ai.computer),
        "project": project,
        "keeper": keeper,
        // An address posts in this one channel and nowhere else.
        "posts": match state.bot_addresses.of_bot(bot) {
            Ok(Some(address)) => state.wdb.get_channel(&address.channel_id).await?.map(|channel| json!({ "id": channel.channel_id, "name": channel.name })),
            _ => None,
        },
        "connections": connections.iter().map(|(connection, _)| super::ai_connect::view(connection)).collect::<Vec<_>>(),
        "people": people,
        // Seconds. Null: nobody knows, as for a key that was not used since the server started.
        "lastUsedAt": used,
        // Which key this is about (microseconds), and whether anything has used it, or the
        // address, since the server started.
        "keyMadeAt": state.bot_registry.key_made_at(bot).await,
        "keyUsed": state.bot_registry.fingerprint(bot).await.is_some_and(|key| state.member_ai_use.was_with(bot, &key)),
        "rooms": rooms,
        "readOnlyRooms": read_only,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetRights {
    bot_user_id: u64,
    channel_id: String,
    rights: Rights,
}

/// Giving more needs the owner's password, taking away does not: the rule of
/// `POST /api/bot/channel-access`, for all four steps.
async fn set_rights(State(state): State<Arc<AppState>>, auth: AuthUser, headers: HeaderMap, Json(input): Json<SetRights>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let proof = headers.get(STEPUP_HEADER).and_then(|value| value.to_str().ok()).map(str::to_owned);
    let (actor, bot, proven) = (auth.user_id, input.bot_user_id, proof.is_some());
    let room = input.channel_id.clone();
    // No write of the AI is between its check and its commit while this changes.
    let membership = state.membership_gate.clone().write_owned().await;
    let operation = move |state: Arc<AppState>| async move {
        let _membership = membership;
        if !state.bot_registry.is_bot(bot).await {
            return Err(AppError::NotFound("Bot not found".into()));
        }
        let channel = super::bots::community_room(&state, &input.channel_id).await?;
        let before = rights_in(&state, bot, &channel).await?;
        refuse_impossible(&state, bot, channel.channel_kind, input.rights)?;
        if input.rights > before {
            if !proven {
                return Err(AppError::Unauthorized("Step-up authentication required: present an X-Stepup-Token from POST /api/auth/stepup".into()));
            }
            super::bots::refuse_new_grant(&state, bot, &channel).await?;
        }
        give_rights(&state, actor, bot, &channel, input.rights).await?;
        Ok((channel.channel_kind, before, rights_in(&state, bot, &channel).await?))
    };
    let (kind, before, after) = match proof {
        Some(proof) => state.owner_bot_operation_stepped_up(auth, proof, operation).await,
        None => state.owner_bot_operation(auth, operation).await,
    }?;
    for event in log_lines(kind, before, after) {
        state.bot_policy.record(AuditEvent::new(bot, event).channel(&room).actor(actor)).await;
    }
    Ok(Json(json!({ "botUserId": bot, "channelId": room, "rights": after })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rename {
    bot_user_id: u64,
    name: String,
}

/// People call it by the new name at once. The name it was made with keeps working too:
/// that one never changes, so nobody else can take it and be called in its place.
async fn rename(State(state): State<Arc<AppState>>, auth: AuthUser, Json(input): Json<Rename>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let name = super::user::account_username(input.name.trim().trim_start_matches('@')).map_err(AppError::BadRequest)?;
    let (actor, bot, wanted) = (auth.user_id, input.bot_user_id, name.clone());
    // Claiming a name waits for GRANTS, as registration does.
    let grants = super::invites::GRANTS.lock().await;
    let changed = state.owner_bot_operation(auth, move |state| async move {
        let user = match state.bot_registry.is_bot(bot).await {
            true => state.wdb.get_user(bot).await?,
            false => None,
        }.ok_or_else(|| AppError::NotFound("Bot not found".into()))?;
        if user.username.eq_ignore_ascii_case(HERMES_BOT_USERNAME) {
            return Err(AppError::BadRequest("The server made this account itself, and it keeps its name".into()));
        }
        if !state.bot_registry.is_enabled(bot).await {
            return Err(AppError::Conflict("This AI is disconnected".into()));
        }
        if user.username == wanted {
            return Ok(None);
        }
        let accounts = state.wdb.list_users().await?;
        if let Holder::Gone(_) = holder(&state, &accounts, &wanted).await {
            return Err(AppError::Conflict(format!("@{wanted} is the name of an AI you disconnected. To use it again, disconnect this one and connect it again with that name")));
        }
        super::auth::refuse_taken_names_but(&state, Some(bot), &[(&wanted, "Name")]).await?;
        state.wdb.update_user(bot, UserUpdate { username: Some(wanted.clone()), ..Default::default() }).await?;
        crate::socketio::name_changed(&state, bot as i64, &wanted).await;
        Ok(Some(user.username))
    }).await;
    drop(grants);
    if let Some(old) = changed? {
        if let Some(io) = state.socket_io() {
            crate::socketio::emit_about_account(&state, &io, bot as i64, "user-renamed", &json!({ "dbUserId": bot, "username": name })).await;
        }
        state.bot_policy.record(AuditEvent::new(bot, "renamed").actor(actor).reason(&format!("@{old} → @{name}"))).await;
    }
    Ok(Json(json!({ "botUserId": bot, "name": name })))
}

/// Whose name this is.
pub(super) enum Holder {
    Nobody,
    /// An AI of the owner that was disconnected: it can be connected again.
    Gone(u64),
    Somebody,
}

pub(super) async fn holder(state: &AppState, accounts: &[User], name: &str) -> Holder {
    let has = |user: &&User| user.username.eq_ignore_ascii_case(name) || user.handle.as_deref().is_some_and(|handle| handle.eq_ignore_ascii_case(name));
    let mut gone = None;
    for user in accounts.iter().filter(has) {
        if gone.is_some() || !can_come_back(state, user).await {
            return Holder::Somebody;
        }
        gone = Some(user.user_id);
    }
    gone.map_or(Holder::Nobody, Holder::Gone)
}

/// Only an AI of the owner's own: a member's stays with that member, one that a member
/// pays for is not started again without them, and a ban is not lifted this way.
async fn can_come_back(state: &AppState, user: &User) -> bool {
    let bot = user.user_id;
    state.bot_registry.is_bot(bot).await
        && !state.bot_registry.is_enabled(bot).await
        && !user.username.eq_ignore_ascii_case(HERMES_BOT_USERNAME)
        && matches!(state.member_ais.of(bot), Ok(None))
        && matches!(crate::bot_sponsor::payer_of(state, bot), Ok(crate::bot_sponsor::Payer::Server))
        && !super::member_ai_connect::was_signed_in_by_a_keeper(state, bot).await
        && match state.get_blacklist().await {
            Some(blacklist) => blacklist.user_ban_line(bot as i64).await.is_none(),
            None => false,
        }
}

/// Give a disconnected AI a new key, under this name, in no community room and with no role, as
/// a new one starts. It is still in the private chats people had with it.
/// Call it under GRANTS and the writer of the membership gate.
pub(super) async fn wake_up(state: &Arc<AppState>, bot: u64, name: &str) -> Result<String> {
    // The key itself is dropped here. Only its fingerprint is used.
    Ok(wake_up_with_key(state, bot, name).await?.1)
}

async fn wake_up_with_key(state: &Arc<AppState>, bot: u64, name: &str) -> Result<(String, String)> {
    // It may have been an ordinary bot or an address before.
    state.bot_addresses.forget_bot(bot)?;
    state.bot_commands.forget(bot);
    leave_every_room(state, bot).await?;
    super::server_center::forget_bot_roles(state, bot).await.map_err(|error| AppError::Internal(format!("roles of a bot: {error}")))?;
    if state.wdb.get_user(bot).await?.is_some_and(|user| user.username != name) {
        super::auth::refuse_taken_names_but(state, Some(bot), &[(name, "Name")]).await?;
        state.wdb.update_user(bot, UserUpdate { username: Some(name.to_owned()), ..Default::default() }).await?;
    }
    let no_key = || AppError::Internal("a woken AI has no key".into());
    let key = state.bot_registry.rotate(bot).await?.ok_or_else(no_key)?;
    Ok((key, state.bot_registry.fingerprint(bot).await.ok_or_else(no_key)?))
}

/// The account of a bot or an address the owner just made, in no room yet.
pub(super) struct MadeAccount {
    pub(super) bot: u64,
    pub(super) key: String,
    pub(super) fingerprint: String,
    new: bool,
}

impl MadeAccount {
    /// Something after it failed: nobody gets its key, and what was new leaves nothing behind.
    pub(super) async fn take_back(self, state: &Arc<AppState>) {
        if let Err(error) = state.bot_registry.disable(self.bot).await {
            tracing::error!(%error, bot = self.bot, "a bot that was not finished keeps a key nobody has");
        }
        if let Err(error) = leave_every_room(state, self.bot).await {
            tracing::error!(%error, bot = self.bot, "a bot that was not finished is still in a room");
        }
        if let Err(error) = state.bot_addresses.forget_bot(self.bot) {
            tracing::warn!(%error, bot = self.bot, "an address that was not finished is still in bot_addresses.json; it is dead");
        }
        if self.new {
            super::bots::take_back(state, self.bot).await;
        }
    }
}

/// An account for a bot of the owner's under this name. The name of one that was removed is
/// not taken: that account comes back with a new key, as it does for an AI. But whoever gets that
/// key has nothing to do with the private chats the account is still in.
/// Call it under GRANTS and the writer of the membership gate.
pub(super) async fn make_account(state: &Arc<AppState>, name: &str) -> Result<MadeAccount> {
    state.member_ais.refresh();
    let accounts = state.wdb.list_users().await?;
    match holder(state, &accounts, name).await {
        Holder::Somebody => Err(AppError::BadRequest("Username already taken".into())),
        Holder::Gone(bot) => {
            if state.wdb.list_channels(Some(bot)).await?.iter().any(|channel| is_conversation(channel.channel_kind)) {
                return Err(AppError::BadRequest("This name has private chats from before. Take another one".into()));
            }
            let (key, fingerprint) = wake_up_with_key(state, bot, name).await?;
            Ok(MadeAccount { bot, key, fingerprint, new: false })
        }
        Holder::Nobody => {
            state.sync_name_rule().await;
            // Bots have no password: a random one, so that nobody can sign in as it.
            let dummy = bcrypt::hash(uuid::Uuid::new_v4().to_string(), bcrypt::DEFAULT_COST)?;
            let bot = state.wdb.create_user(name, Some(&name.to_lowercase()), &dummy).await?;
            state.member_ais.forget_reused(bot);
            let (key, record) = super::bots::first_key(state, bot).await?;
            let made = MadeAccount { bot, key, fingerprint: record.token_hash, new: true };
            // The number of a deleted account can come again.
            state.bot_commands.forget(bot);
            if let Err(error) = state.bot_addresses.forget_bot(bot) {
                made.take_back(state).await;
                return Err(error);
            }
            Ok(made)
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Disconnect {
    bot_user_id: u64,
}

async fn disconnect_ai(State(state): State<Arc<AppState>>, auth: AuthUser, Json(which): Json<Disconnect>) -> Result<Json<Value>> {
    require_owner(&state, &auth).await?;
    let rooms = end(&state, auth, Which::Bot(which.bot_user_id)).await?;
    Ok(Json(json!({ "botUserId": which.bot_user_id, "disconnected": true, "roomsLeft": rooms })))
}

pub(super) enum Which {
    Bot(u64),
    /// The id of a connection for a Project or the whole server.
    Connection(String),
}

/// End an AI of the owner: its key, its connection, its places in rooms, and its line in
/// every list of people. How many rooms it left. The caller has checked for the owner.
pub(super) async fn end(state: &Arc<AppState>, auth: AuthUser, which: Which) -> Result<usize> {
    let actor = auth.user_id;
    // As a retirement: no write of the AI is between its check and its commit.
    let membership = state.membership_gate.clone().write_owned().await;
    let (bot, project, rooms) = state.owner_bot_operation(auth, move |state| async move {
        let _membership = membership;
        let mut own: Vec<_> = state.ai_connections.all().await.into_iter().map(|(connection, _)| connection).collect();
        let bot = match which {
            Which::Bot(bot) => bot,
            Which::Connection(id) => own.iter().find(|connection| connection.id == id && connection.reach != Reach::OwnAi)
                .ok_or_else(|| AppError::NotFound("AI connection not found".into()))?.bot_user_id,
        };
        own.retain(|connection| connection.bot_user_id == bot);
        if !state.bot_registry.is_bot(bot).await {
            return Err(AppError::NotFound("Bot not found".into()));
        }
        let of_a_member = AppError::Conflict("This AI belongs to a member: retire it instead".into());
        match state.member_ais.of(bot) {
            Ok(None) => {}
            Ok(Some(_)) => return Err(of_a_member),
            // An address of the owner's says that it is theirs.
            Err(_) if own.iter().any(|connection| connection.reach != Reach::OwnAi) => {}
            Err(_) => return Err(super::member_ai::unreadable()),
        }
        if own.iter().any(|connection| connection.reach == Reach::OwnAi) {
            return Err(of_a_member);
        }
        // The key first: if anything after it fails, access has still ended.
        state.bot_registry.disable(bot).await?;
        super::bots::forget_what_it_was(&state, bot);
        let project = own.iter().find_map(|connection| match &connection.reach {
            Reach::Project(channel) => Some(channel.clone()),
            _ => None,
        });
        for connection in own {
            state.ai_connections.remove(&connection.id).await.map_err(super::ai_connect::internal)?;
        }
        Ok((bot, project, leave_every_room(&state, bot).await?))
    }).await?;
    // The locks are gone: the log may be busy.
    let line = AuditEvent::new(bot, "disabled").actor(actor);
    state.bot_policy.record(match &project { Some(channel) => line.channel(channel), None => line }).await;
    for room in &rooms {
        state.bot_policy.record(AuditEvent::new(bot, "channel_revoked").channel(room).actor(actor)).await;
    }
    tell_gone(state, bot).await;
    Ok(rooms.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_says_what_changed_and_nothing_else() {
        use Rights::*;
        for (before, after, lines) in [
            (None, None, vec![]),
            (None, Read, vec!["channel_granted", "read_only_set"]),
            (None, Answer, vec!["channel_granted"]),
            (None, Unasked, vec!["channel_granted", "unprompted_allowed"]),
            (Read, Read, vec![]),
            (Read, Answer, vec!["read_only_lifted"]),
            (Read, Unasked, vec!["read_only_lifted", "unprompted_allowed"]),
            (Answer, Read, vec!["read_only_set"]),
            (Unasked, Read, vec!["read_only_set", "unprompted_removed"]),
            (Unasked, Answer, vec!["unprompted_removed"]),
            (Unasked, None, vec!["channel_revoked"]),
        ] {
            assert_eq!(log_lines(ChannelKind::Text, before, after), lines, "{before:?} to {after:?}");
        }
        for (before, after, lines) in [
            (None, Read, vec!["channel_granted"]),
            (None, Answer, vec!["channel_granted", "announcements_allowed"]),
            (Read, Answer, vec!["announcements_allowed"]),
            (Answer, Read, vec!["announcements_removed"]),
            (Answer, Answer, vec![]),
            (Answer, None, vec!["channel_revoked"]),
        ] {
            assert_eq!(log_lines(ChannelKind::Announcement, before, after), lines, "{before:?} to {after:?}");
        }
    }

    #[test]
    fn the_steps_are_in_order() {
        assert!(Rights::None < Rights::Read && Rights::Read < Rights::Answer && Rights::Answer < Rights::Unasked);
    }
}
