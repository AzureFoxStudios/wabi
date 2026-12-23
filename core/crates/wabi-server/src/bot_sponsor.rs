//! Whose paid AI a bot is, as far as the owner said so.
//!
//! The owner can mark a bot as paid for by one member. From then on a Project
//! Assistant request uses that bot only when this member asked for it, or while
//! they share the bot with that Project. The owner cannot share it in their place.
//! A bot without a mark is the server's own and works for every Project it is in.
//!
//! This covers Assistant requests and nothing else: a marked bot in a chat room
//! still answers there when it is called. Wabi sees no key and no bill, so the
//! mark says who may start work, not what that costs.
//!
//! `<data_dir>/bot_ai_sponsors.json`. Missing: no bot is marked. Unreadable: no
//! Assistant work starts on any bot, until the file is repaired or the owner
//! starts again (`reset`), which gives nobody a member's bot.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use wabidb::{engine::wabi_store::WabiStore, projections::channel_members::ChannelMembersProjection};

use crate::{
    error::{AppError, Result},
    sidecar_store::{SidecarError, SidecarStore},
    state::AppState,
};

pub const FILE: &str = "bot_ai_sponsors.json";
/// Projects one bot can be shared with.
const MAX_SHARES: usize = 256;

pub const UNREADABLE: &str = "Who pays for which bot cannot be read right now, so no Assistant work can start. The server owner can repair this on the Project's Assistant page";
pub const NOT_SHARED: &str = "This bot is marked as paid for by a member, who has not shared it with this Project";
/// What a request says that was stopped for this reason.
pub const WAITING: &str = "Waiting: the member who is marked as paying for this bot has not shared it with this Project";
/// The same for a request whose person can no longer take part.
pub const WAITING_FOR_PERSON: &str = "Waiting: the person who asked for this cannot take part in this Project right now";
pub const WAITING_UNREADABLE: &str = "Waiting: who pays for which bot cannot be read on this server right now";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Share {
    /// When the member joined the Project they shared the bot with. Leaving ends
    /// the share, also when they come back.
    joined_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mark {
    sponsor_user_id: u64,
    #[serde(default)]
    shared_projects: BTreeMap<String, Share>,
    changed_by: i64,
    changed_at: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Marks {
    #[serde(default)]
    bots: BTreeMap<u64, Mark>,
}

/// A mark as it is shown to the owner and to the member it names.
pub struct Shown {
    pub bot: u64,
    pub sponsor: u64,
    /// Every stored share, also one that has ended: the Project, and when the
    /// member had joined it.
    pub shares: Vec<(String, i64)>,
}

pub enum ShareRefusal {
    NotMarked,
    NotTheirs,
    TooMany,
}

pub struct BotSponsors(SidecarStore<Marks>);

impl BotSponsors {
    pub fn open(data_dir: &str) -> Self {
        Self(SidecarStore::open(data_dir, FILE))
    }

    pub fn sponsor_of(&self, bot: u64) -> std::result::Result<Option<u64>, SidecarError> {
        Ok(self.0.get()?.bots.get(&bot).map(|mark| mark.sponsor_user_id))
    }

    pub fn list(&self) -> std::result::Result<Vec<Shown>, SidecarError> {
        Ok(self.0.get()?.bots.iter().map(|(bot, mark)| Shown {
            bot: *bot,
            sponsor: mark.sponsor_user_id,
            shares: mark.shared_projects.iter().map(|(project, share)| (project.clone(), share.joined_at)).collect(),
        }).collect())
    }

    /// Mark a bot, or remove its mark. Another member starts with no share; the
    /// same member changes nothing. False when nothing changed.
    pub fn mark(&self, bot: u64, sponsor: Option<u64>, actor: i64) -> std::result::Result<bool, SidecarError> {
        self.0.update(|marks| {
            if marks.bots.get(&bot).map(|mark| mark.sponsor_user_id) == sponsor {
                return false;
            }
            match sponsor {
                Some(sponsor) => marks.bots.insert(bot, by(sponsor, actor)),
                None => marks.bots.remove(&bot),
            };
            true
        })
    }

    /// `sponsor` shares their bot with a Project they joined at `joined_at`.
    /// False when it was shared already.
    pub fn share(&self, bot: u64, sponsor: u64, project: &str, joined_at: i64) -> std::result::Result<std::result::Result<bool, ShareRefusal>, SidecarError> {
        self.0.update(|marks| {
            let mark = marks.bots.get_mut(&bot).ok_or(ShareRefusal::NotMarked)?;
            if mark.sponsor_user_id != sponsor {
                return Err(ShareRefusal::NotTheirs);
            }
            if mark.shared_projects.len() >= MAX_SHARES && !mark.shared_projects.contains_key(project) {
                return Err(ShareRefusal::TooMany);
            }
            let share = Share { joined_at };
            if mark.shared_projects.get(project) == Some(&share) {
                return Ok(false);
            }
            mark.shared_projects.insert(project.to_owned(), share);
            (mark.changed_by, mark.changed_at) = (sponsor as i64, now());
            Ok(true)
        })
    }

    /// False when there was no such share.
    pub fn withdraw(&self, bot: u64, project: &str, actor: i64) -> std::result::Result<bool, SidecarError> {
        self.0.update(|marks| {
            let Some(mark) = marks.bots.get_mut(&bot) else { return false };
            if mark.shared_projects.remove(project).is_none() {
                return false;
            }
            (mark.changed_by, mark.changed_at) = (actor, now());
            true
        })
    }

    /// The member was banned from the server: nothing of theirs stays shared,
    /// also when the ban is lifted later. A failure is logged; while the ban
    /// holds, `may_use` refuses anyway.
    pub fn end_shares_of(&self, member: i64) {
        let theirs = |mark: &Mark| mark.sponsor_user_id as i64 == member && !mark.shared_projects.is_empty();
        // Most people pay for no bot: no file is read for them.
        if self.0.get().is_ok_and(|marks| !marks.bots.values().any(theirs)) {
            return;
        }
        let ended = self.0.update(|marks| {
            for mark in marks.bots.values_mut().filter(|mark| theirs(mark)) {
                mark.shared_projects.clear();
                mark.changed_at = now();
            }
        });
        if let Err(error) = ended {
            tracing::error!(%error, "shares of a banned member's bots could not be ended");
        }
    }

    /// The owner's way out of a file that cannot be read. It is kept aside, and
    /// every bot there is becomes the owner's own, shared with nobody: whose they
    /// were is lost, so nobody else gets to use one. False when the file reads well.
    pub fn reset(&self, bots: impl IntoIterator<Item = u64>, owner: i64) -> std::result::Result<bool, SidecarError> {
        let bots = bots.into_iter().map(|bot| (bot, by(owner as u64, owner))).collect();
        self.0.replace_unreadable(Marks { bots })
    }

    /// The marked member and their share of `bot` with `project`; `None` for a
    /// bot without a mark.
    fn looked_up(&self, bot: u64, project: &str) -> std::result::Result<Option<(u64, Option<Share>)>, SidecarError> {
        Ok(self.0.get()?.bots.get(&bot).map(|mark| (mark.sponsor_user_id, mark.shared_projects.get(project).cloned())))
    }
}

fn by(sponsor: u64, actor: i64) -> Mark {
    Mark { sponsor_user_id: sponsor, shared_projects: BTreeMap::new(), changed_by: actor, changed_at: now() }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_micros()
}

pub fn unreadable(error: SidecarError) -> AppError {
    tracing::error!(%error, "bot sponsors");
    AppError::ServiceUnavailable(UNREADABLE.into())
}

/// A registered person whose account is on and who is not banned from the server.
pub async fn is_member_in_good_standing(state: &AppState, user: u64) -> Result<bool> {
    let Some(row) = state.wdb.get_user(user).await? else { return Ok(false) };
    if !row.is_active || crate::guest_departure::is_guest_row(&row) || state.bot_registry.is_bot(user).await {
        return Ok(false);
    }
    let bans = state.get_blacklist().await.ok_or_else(|| AppError::Internal("Ban enforcement unavailable".into()))?;
    Ok(bans.is_user_banned(user as i64).await.is_none())
}

/// When this person joined a room they are really in and can open now. Staff who
/// only see the room because they are staff are not in it.
pub async fn joined_at(state: &AppState, user: u64, room: &str) -> Result<Option<i64>> {
    match crate::channel_access::require_access(state, user as i64, room).await {
        Ok(_) => {}
        Err(AppError::Forbidden(_) | AppError::NotFound(_)) => return Ok(None),
        Err(error) => return Err(error),
    }
    Ok(ChannelMembersProjection::get_member(&state.wdb.engine().projection_state(), room, user)?.map(|member| member.joined_at_micros))
}

/// Whether Assistant work that `asked_by` asked for may use this bot in this
/// Project now. Call it under the membership gate and right before the write.
/// Reads memory; safe while a bot credential is held.
pub async fn may_use(state: &AppState, bot: u64, asked_by: u64, project: &str) -> Result<bool> {
    let Some((sponsor, share)) = state.bot_sponsors.looked_up(bot, project).map_err(unreadable)? else {
        return Ok(true);
    };
    if !is_member_in_good_standing(state, sponsor).await? {
        return Ok(false);
    }
    if sponsor == asked_by {
        return Ok(true);
    }
    let Some(share) = share else { return Ok(false) };
    Ok(joined_at(state, sponsor, project).await? == Some(share.joined_at)
        // Somebody banned meanwhile does not go on spending what a member pays.
        && is_member_in_good_standing(state, asked_by).await?)
}

/// Why nobody works for whoever asked any more, as a refusal: they are not in the
/// Project, may not write there, or are banned or switched off. The words name nobody.
pub async fn requester_is_out(state: &AppState, asked_by: u64, project: &str) -> Result<Option<AppError>> {
    match crate::channel_access::require_participation_of_other(state, asked_by as i64, project).await {
        Ok(_) if is_member_in_good_standing(state, asked_by).await? => Ok(None),
        Ok(_) => Ok(Some(AppError::Forbidden(WAITING_FOR_PERSON.into()))),
        Err(error @ (AppError::Forbidden(_) | AppError::NotFound(_))) => Ok(Some(error)),
        Err(error) => Err(error),
    }
}

/// Left the Project, banned from the server or switched off: not over by itself,
/// as a timeout is.
pub async fn requester_is_gone(state: &AppState, asked_by: u64, project: &str) -> Result<bool> {
    Ok(!crate::channel_access::is_member(state, asked_by as i64, project).await? || !is_member_in_good_standing(state, asked_by).await?)
}

/// `may_use`, as a refusal for the person who asks.
pub async fn require_may_use(state: &AppState, bot: u64, asked_by: u64, project: &str) -> Result<()> {
    if may_use(state, bot, asked_by, project).await? {
        Ok(())
    } else {
        Err(AppError::Forbidden(NOT_SHARED.into()))
    }
}

/// The Projects whose share counts now.
pub async fn live_projects(state: &AppState, shown: &Shown) -> Result<Vec<String>> {
    let mut live = Vec::new();
    if is_member_in_good_standing(state, shown.sponsor).await? {
        for (project, since) in &shown.shares {
            if joined_at(state, shown.sponsor, project).await? == Some(*since) {
                live.push(project.clone());
            }
        }
    }
    Ok(live)
}
