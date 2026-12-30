//! Whose AI an AI account is, and what follows from it.
//!
//! A registered member asks for an AI, the owner approves it once, and the member
//! is then its keeper. `MemberAis::of` is the one answer to "whose is it": an
//! entry names the keeper, and an AI without an entry is the server owner's. Who
//! pays (`crate::bot_sponsor`) follows from it.
//!
//! A member's AI goes only where its keeper can go (`require_keeper_here`), works
//! only while its keeper is in good standing and nobody paused it
//! (`require_working`), and staff act on it only when they outrank its keeper
//! (`staff_refusal`). None of this gives it anything: every rule for AI accounts
//! is asked about the account itself, elsewhere and first.
//!
//! `<data_dir>/bot_requests.json`. Missing: nobody has an AI of their own.
//! Unreadable at the start: every bot is refused, because it is not known whose
//! it is. Damaged or gone while the server runs: the AIs of members are refused.
//!
//! The questions here read memory under short locks and may be asked while a bot
//! credential is held. Only `refresh` looks at the file.

use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, PoisonError,
    },
    collections::HashSet,
    time::SystemTime,
};

use serde::{Deserialize, Serialize};
use wabidb::{domain::Channel, engine::wabi_store::WabiStore};

use crate::{
    bot_sponsor::is_member_in_good_standing,
    error::{AppError, Result},
    member_ai_wake::Wake,
    sidecar_store::{SidecarError, SidecarStore},
    state::{AppState, PeerAction},
};

pub const FILE: &str = "bot_requests.json";
pub const MAX_NOTE: usize = 280;
const MAX_NAME: usize = 32;

/// To a bot, whose key works again after the repair.
pub const BOTS_REFUSED_UNREADABLE: &str = "This server cannot read bot_requests.json, where it is written whose AI each bot is, so bots are refused until its owner repairs it";
/// To a person who asks, approves, pauses or retires.
pub const UNREADABLE: &str = "Members' AIs cannot be asked for or changed now: this server cannot read bot_requests.json. Nothing was changed";
pub const STAFF_UNREADABLE: &str = "It cannot be read whose AI this is, so only the server owner can act on it. Nothing was changed";
pub const PAUSED_BY_KEEPER: &str = "This AI is paused by its keeper. Nothing was deleted; it works again when the keeper resumes it.";
pub const PAUSED_BY_OWNER: &str = "This AI is paused by the server owner. Nothing was deleted; it works again when the owner resumes it.";
pub const RETIRED: &str = "This AI was retired by the server owner.";
pub const KEEPER_NOT_HERE: &str = "This AI's keeper cannot open this room, so the AI cannot either";
/// Does not say why: that is the keeper's business.
pub const KEEPER_CANNOT_WRITE: &str = "This AI's keeper cannot write here right now, so the AI cannot either";
pub const OWN_CONTROLS: &str = "This is your own AI: pause it instead";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Open,
    Approved,
    Denied,
    Retired,
}

/// One request, and the AI it became. Times are microseconds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub request_id: String,
    pub member_user_id: u64,
    /// The name the AI gets.
    pub username: String,
    pub note: String,
    pub status: Status,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_by: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_user_id: Option<u64>,
    #[serde(default)]
    pub paused_by_keeper: bool,
    #[serde(default)]
    pub paused_by_owner: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retired_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Wake::is_usual")]
    pub wake: Wake,
    /// Why the owner said no, for the member. An older server cannot read a file with a
    /// field it does not know, and would refuse every bot. So this is stored as a line of
    /// its own that looks like one more denied request (`ANSWER`).
    #[serde(skip)]
    pub answer: Option<String>,
}

/// `computer:<id>`: the account of the member's own computer, made without a request of its own
/// once the owner approved an AI of theirs. In the id, because an older server refuses a field
/// it does not know; to that server it is one more approved AI, which is safe.
const COMPUTER: &str = "computer:";

impl Request {
    pub fn is_computer(&self) -> bool {
        self.request_id.starts_with(COMPUTER)
    }
}

/// What a member may do about an account for their computer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComputerPlace {
    Has(u64),
    MayAdd,
    /// The owner has approved no AI of theirs, or none since they retired the computer.
    NeedsApproval,
}

/// Approved, and not one of those whose key is off. Such an AI is in no table of the owner's any
/// more, so nothing may rest on it.
fn stands(request: &Request, off: &HashSet<u64>) -> bool {
    request.status == Status::Approved && request.bot_user_id.is_some_and(|bot| !off.contains(&bot))
}

/// What a member's computer rests on: an AI of theirs that works as far as the owner goes.
fn carries(request: &Request, off: &HashSet<u64>) -> bool {
    !request.is_computer() && stands(request, off) && !request.paused_by_owner
}

/// One computer each. An approval of the owner stands behind it: an AI that the member keeps
/// and the owner did not pause or switch off, approved after any earlier computer was retired.
fn computer_place(requests: &[Request], member: u64, is_owner: bool, off: &HashSet<u64>) -> ComputerPlace {
    let own = || requests.iter().filter(move |request| request.member_user_id == member);
    if let Some(bot) = own().find(|request| request.is_computer() && request.status == Status::Approved).and_then(|request| request.bot_user_id) {
        return ComputerPlace::Has(bot);
    }
    let ended = own().filter(|request| request.is_computer()).filter_map(|request| request.retired_at).max().unwrap_or(0);
    let approved = own().any(|request| carries(request, off) && request.decided_at.unwrap_or(0) > ended);
    if is_owner || approved { ComputerPlace::MayAdd } else { ComputerPlace::NeedsApproval }
}

/// `answer:<request id>`: not a request, but what the owner answered to that one, in `note`.
const ANSWER: &str = "answer:";

/// Takes the lines with the owner's answers out and puts each into its request. One
/// without a denied request is dropped.
fn with_answers(lines: Vec<Request>) -> Vec<Request> {
    let (answers, mut requests): (Vec<_>, Vec<_>) = lines.into_iter().partition(|line| line.request_id.starts_with(ANSWER));
    for answer in answers {
        let of = &answer.request_id[ANSWER.len()..];
        if let Some(request) = requests.iter_mut().find(|request| request.request_id == of && request.status == Status::Denied) {
            request.answer = Some(answer.note);
        }
    }
    requests
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    #[serde(default)]
    requests: Vec<Request>,
}

/// `Stored` in which every line makes sense; anything else is a damaged file.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "Stored", into = "Stored")]
struct Requests(Vec<Request>);

impl From<Requests> for Stored {
    fn from(requests: Requests) -> Self {
        let mut lines = Vec::with_capacity(requests.0.len());
        for request in requests.0 {
            let answer = request.answer.clone().map(|note| Request { request_id: format!("{ANSWER}{}", request.request_id), note, ..request.clone() });
            lines.push(request);
            lines.extend(answer);
        }
        Self { requests: lines }
    }
}

impl TryFrom<Stored> for Requests {
    type Error = String;

    fn try_from(stored: Stored) -> std::result::Result<Self, String> {
        let (mut ids, mut bots, mut waiting) = (std::collections::HashSet::new(), std::collections::HashSet::new(), std::collections::HashSet::new());
        for request in &stored.requests {
            let has_ai = matches!(request.status, Status::Approved | Status::Retired);
            let good = !request.request_id.is_empty()
                && ids.insert(request.request_id.as_str())
                && request.member_user_id > 0
                && i64::try_from(request.member_user_id).is_ok()
                && (1..=MAX_NAME).contains(&request.username.chars().count())
                && request.note.chars().count() <= MAX_NOTE
                && request.answer.as_ref().is_none_or(|answer| answer.chars().count() <= MAX_NOTE)
                && has_ai == request.bot_user_id.is_some()
                && request.bot_user_id.is_none_or(|bot| bot > 0 && bot != request.member_user_id && bots.insert(bot))
                && (request.status != Status::Open || waiting.insert(request.member_user_id));
            if !good {
                return Err(format!("the request {:?} is damaged", request.request_id));
            }
        }
        Ok(Self(with_answers(stored.requests)))
    }
}

/// A member's AI, as every check needs it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MemberAi {
    pub keeper: u64,
    /// The account of the member's own computer, and no AI.
    pub computer: bool,
    pub retired: bool,
    pub wake: Wake,
    pub(crate) paused_by_keeper: bool,
    pub(crate) paused_by_owner: bool,
}

/// It cannot be told whose AI this is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unknown;

pub enum Refused {
    /// The member has a request waiting already.
    Waiting,
    NotFound,
    /// Not in the state the change needs.
    Decided,
}

type Changed<T> = std::result::Result<std::result::Result<T, Refused>, SidecarError>;

pub struct MemberAis {
    path: PathBuf,
    store: SidecarStore<Requests>,
    /// Size and time of the file when it was last looked at.
    seen: Mutex<Option<(u64, SystemTime)>>,
    /// It was damaged or taken away since it was last read well, or lost an AI.
    damaged: AtomicBool,
    /// AIs of members that were in the file and are not any more: an older copy
    /// was put in its place. They stay refused until they are back or a restart.
    lost: Mutex<HashSet<u64>>,
    /// AIs the owner paused while the file could not be read. Memory only, until it
    /// can be saved.
    held: Mutex<HashSet<u64>>,
    /// One decision about requests at a time, from its check to the saved answer.
    /// Taken after the membership gate and the credentials, never while a bot
    /// credential is held.
    pub deciding: tokio::sync::Mutex<()>,
}

impl MemberAis {
    pub fn open(data_dir: &str) -> Self {
        let path = Path::new(data_dir).join(FILE);
        let seen = stamp(&path);
        Self { store: SidecarStore::open(data_dir, FILE), path, seen: Mutex::new(seen), damaged: AtomicBool::new(false), lost: Default::default(), held: Default::default(), deciding: Default::default() }
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool {
        self.damaged.load(Ordering::Acquire) || self.store.is_damaged()
    }

    /// Notice that somebody changed, damaged, repaired or took away the file.
    /// Asked when a bot signs in and by the routes, before any lock.
    pub fn refresh(&self) {
        let mut seen = self.seen.lock().unwrap_or_else(PoisonError::into_inner);
        let now = stamp(&self.path);
        let known = self.store.get();
        // While something is wrong it is read every time: new permissions change
        // neither its size nor its time.
        if *seen == now && known.is_ok() && !self.damaged.load(Ordering::Acquire) {
            return;
        }
        // Gone, although there were requests: that would hand every AI to the owner.
        let gone = now.is_none() && known.as_ref().is_ok_and(|known| !known.0.is_empty());
        // Without a change nothing is written; the content is read again.
        let read = !gone && self.store.update(|_| ()).is_ok();
        let mut damaged = !read;
        if read {
            let mut lost = locked(&self.lost);
            lost.extend(known.iter().flat_map(|known| known.0.iter().filter_map(|request| request.bot_user_id)));
            if let Ok(found) = self.store.get() {
                lost.retain(|bot| !found.0.iter().any(|request| request.bot_user_id == Some(*bot)));
            }
            damaged = !lost.is_empty();
        }
        if damaged && !self.damaged.load(Ordering::Acquire) {
            tracing::error!(file = FILE, "cannot be read any more; the AIs of members are refused until it is repaired");
        }
        if self.damaged.swap(damaged, Ordering::AcqRel) != damaged || *seen != now {
            crate::ai_news::changed();
        }
        *seen = now;
        if !damaged {
            self.save_held();
        }
    }

    /// Save the pauses the owner set while that was not possible. One for a bot that
    /// turns out to be the owner's own is dropped.
    fn save_held(&self) {
        let mut held = locked(&self.held);
        if held.is_empty() {
            return;
        }
        let saved = self.store.update(|requests| {
            for request in requests.0.iter_mut().filter(|request| request.bot_user_id.is_some_and(|bot| held.contains(&bot))) {
                request.paused_by_owner = true;
            }
        });
        match saved {
            Ok(()) => held.clear(),
            Err(error) => tracing::error!(%error, "a pause of the owner could not be saved yet"),
        }
    }

    /// The owner pauses an AI while the file cannot be read.
    pub fn hold(&self, bot: u64) {
        locked(&self.held).insert(bot);
        crate::ai_news::changed();
    }

    /// This account was made a moment ago, so a line that names it comes from another
    /// time of this server: its database was restored and the number given out
    /// again. Called for every new bot, before anybody can use it.
    pub fn forget_reused(&self, bot: u64) {
        self.refresh();
        if !matches!(self.of(bot), Ok(Some(_))) {
            return;
        }
        tracing::warn!(bot, "bot_requests.json names an account that was only made now; that line is removed");
        if let Err(error) = self.store.update(|requests| requests.0.retain(|request| request.bot_user_id != Some(bot))) {
            tracing::error!(%error, bot, "that line could not be removed");
        }
    }

    /// Whose AI this account is: a member's, or `None` for the owner's own. Only
    /// for an account that is a bot.
    pub fn of(&self, bot: u64) -> std::result::Result<Option<MemberAi>, Unknown> {
        let found = self.store.get().map_err(|_| Unknown)?.0.iter().find(|request| request.bot_user_id == Some(bot)).map(|request| MemberAi {
            keeper: request.member_user_id,
            computer: request.is_computer(),
            retired: request.status == Status::Retired,
            wake: request.wake,
            paused_by_keeper: request.paused_by_keeper,
            paused_by_owner: request.paused_by_owner || locked(&self.held).contains(&bot),
        });
        if found.is_some() && self.damaged.load(Ordering::Acquire) || found.is_none() && locked(&self.lost).contains(&bot) {
            return Err(Unknown);
        }
        Ok(found)
    }

    /// Every request, oldest first.
    pub fn all(&self) -> std::result::Result<Vec<Request>, Unknown> {
        if self.damaged.load(Ordering::Acquire) {
            return Err(Unknown);
        }
        Ok(self.store.get().map_err(|_| Unknown)?.0.clone())
    }

    fn change<T>(&self, change: impl FnOnce(&mut Vec<Request>) -> std::result::Result<T, Refused>) -> Changed<T> {
        // A file that was taken away would be made anew with this one line in it.
        self.refresh();
        if self.damaged.load(Ordering::Acquire) {
            return Err(SidecarError::Unreadable("it was damaged or taken away".into()));
        }
        let saved = self.store.update(|requests| {
            let mut next = requests.0.clone();
            let answer = change(&mut next);
            // Never write what could not be read again.
            *requests = Requests::try_from(Stored { requests: next }).map_err(SidecarError::NotSaved)?;
            Ok(answer)
        });
        crate::ai_news::changed();
        saved?
    }

    pub fn ask(&self, member: u64, username: &str, note: &str) -> Changed<String> {
        self.change(|requests| {
            if requests.iter().any(|request| request.member_user_id == member && request.status == Status::Open) {
                return Err(Refused::Waiting);
            }
            let request_id = uuid::Uuid::new_v4().to_string();
            requests.push(Request {
                request_id: request_id.clone(),
                member_user_id: member,
                username: username.into(),
                note: note.into(),
                status: Status::Open,
                created_at: now(),
                decided_by: None,
                decided_at: None,
                bot_user_id: None,
                paused_by_keeper: false,
                paused_by_owner: false,
                retired_at: None,
                wake: Wake::default(),
                answer: None,
            });
            Ok(request_id)
        })
    }

    /// `off`: the bots whose key is switched off, here and below.
    pub fn computer_place(&self, member: u64, is_owner: bool, off: &HashSet<u64>) -> std::result::Result<ComputerPlace, Unknown> {
        Ok(computer_place(&self.all()?, member, is_owner, off))
    }

    /// Whether the computer a member has may report. It waits while the owner paused or switched off
    /// all of their AIs, and goes on by itself afterwards. The owner's own rests on nothing.
    pub fn computer_may_report(&self, member: u64, is_owner: bool, off: &HashSet<u64>) -> std::result::Result<bool, Unknown> {
        Ok(is_owner || self.all()?.iter().any(|request| request.member_user_id == member && carries(request, off)))
    }

    /// The account of the member's computer, made a moment ago. The rule is asked once more here.
    pub fn add_computer(&self, member: u64, username: &str, bot: u64, is_owner: bool, off: &HashSet<u64>) -> Changed<()> {
        self.change(|requests| {
            if computer_place(requests, member, is_owner, off) != ComputerPlace::MayAdd {
                return Err(Refused::Decided);
            }
            requests.push(Request {
                request_id: format!("{COMPUTER}{}", uuid::Uuid::new_v4()),
                member_user_id: member,
                username: username.into(),
                note: String::new(),
                status: Status::Approved,
                created_at: now(),
                decided_by: Some(member as i64),
                decided_at: Some(now()),
                bot_user_id: Some(bot),
                paused_by_keeper: false,
                paused_by_owner: false,
                retired_at: None,
                wake: Wake::default(),
                answer: None,
            });
            Ok(())
        })
    }

    /// The computer that has no approval behind it any more, when the owner retires `bot`.
    pub fn computer_ending_with(&self, bot: u64, off: &HashSet<u64>) -> Option<u64> {
        let requests = self.all().ok()?;
        let member = requests.iter().find(|request| request.bot_user_id == Some(bot) && !request.is_computer())?.member_user_id;
        let kept = |computer: bool| requests.iter().find(|request| {
            request.member_user_id == member && request.is_computer() == computer && stands(request, off) && request.bot_user_id != Some(bot)
        });
        if kept(false).is_some() { None } else { kept(true)?.bot_user_id }
    }

    /// The member takes their open request back: it is gone, as if never asked.
    pub fn withdraw(&self, member: u64, request_id: &str) -> Changed<()> {
        self.change(|requests| {
            let at = requests.iter().position(|request| request.request_id == request_id && request.member_user_id == member).ok_or(Refused::NotFound)?;
            if requests[at].status != Status::Open {
                return Err(Refused::Decided);
            }
            requests.remove(at);
            Ok(())
        })
    }

    /// Answer an open request: with the AI account it became, or with no and, if the
    /// owner gave one, the reason.
    pub fn decide(&self, request_id: &str, bot: Option<u64>, answer: Option<String>, actor: i64) -> Changed<()> {
        self.change(|requests| {
            let request = requests.iter_mut().find(|request| request.request_id == request_id).ok_or(Refused::NotFound)?;
            if request.status != Status::Open {
                return Err(Refused::Decided);
            }
            request.status = if bot.is_some() { Status::Approved } else { Status::Denied };
            request.bot_user_id = bot;
            request.answer = answer.filter(|_| bot.is_none());
            request.decided_by = Some(actor);
            request.decided_at = Some(now());
            Ok(())
        })
    }

    pub fn pause(&self, bot: u64, by_owner: bool, paused: bool) -> Changed<()> {
        self.change(|requests| {
            let request = working(requests, bot)?;
            *(if by_owner { &mut request.paused_by_owner } else { &mut request.paused_by_keeper }) = paused;
            Ok(())
        })
    }

    pub fn set_wake(&self, bot: u64, wake: Wake) -> Changed<()> {
        self.change(|requests| {
            working(requests, bot)?.wake = wake;
            Ok(())
        })
    }

    pub fn retire(&self, bot: u64) -> Changed<()> {
        self.change(|requests| {
            let request = working(requests, bot)?;
            request.status = Status::Retired;
            request.retired_at = Some(now());
            Ok(())
        })
    }
}

fn locked(ids: &Mutex<HashSet<u64>>) -> std::sync::MutexGuard<'_, HashSet<u64>> {
    ids.lock().unwrap_or_else(PoisonError::into_inner)
}

fn working(requests: &mut [Request], bot: u64) -> std::result::Result<&mut Request, Refused> {
    let request = requests.iter_mut().find(|request| request.bot_user_id == Some(bot)).ok_or(Refused::NotFound)?;
    if request.status == Status::Approved { Ok(request) } else { Err(Refused::Decided) }
}

/// `None` when there is no file.
fn stamp(path: &Path) -> Option<(u64, SystemTime)> {
    match std::fs::metadata(path) {
        Ok(found) => Some((found.len(), found.modified().unwrap_or(SystemTime::UNIX_EPOCH))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        // There, but closed to us.
        Err(_) => Some((u64::MAX, SystemTime::UNIX_EPOCH)),
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_micros()
}

/// The member's AI behind this account id. `None` for a person and for an AI of
/// the owner.
pub async fn behind(state: &AppState, account: i64) -> std::result::Result<Option<MemberAi>, Unknown> {
    if account <= 0 || !state.bot_registry.is_bot(account as u64).await {
        return Ok(None);
    }
    state.member_ais.of(account as u64)
}

/// Whether this is a member's AI that somebody paused. Everybody may be told that, and
/// not who did it. Reads memory.
pub fn is_paused(state: &AppState, bot: u64) -> bool {
    matches!(state.member_ais.of(bot), Ok(Some(ai)) if !ai.retired && (ai.paused_by_keeper || ai.paused_by_owner))
}

fn bots_refused(_: Unknown) -> AppError {
    AppError::ServiceUnavailable(BOTS_REFUSED_UNREADABLE.into())
}

/// Whether this bot may do anything at all now: refused while its keeper is
/// banned from the server, switched off or no registered person any more (401, as
/// for a banned bot), once it is retired, while it is paused, and while it cannot
/// be told whose it is. An AI of the owner passes. Asked at every request.
pub async fn require_working(state: &AppState, bot: u64) -> Result<()> {
    let Some(ai) = state.member_ais.of(bot).map_err(bots_refused)? else { return Ok(()) };
    let stopped = |why: &str| Err(AppError::Forbidden(why.into()));
    if ai.retired {
        return stopped(RETIRED);
    }
    if !is_member_in_good_standing(state, ai.keeper).await? {
        return Err(AppError::Unauthorized("Credential is no longer valid".into()));
    }
    if ai.paused_by_owner {
        return stopped(PAUSED_BY_OWNER);
    }
    if ai.paused_by_keeper {
        return stopped(PAUSED_BY_KEEPER);
    }
    Ok(())
}

/// Whether `error` is one of the answers above that a bot is told in words, also
/// on a route that lets visitors in.
pub fn is_told(error: &AppError) -> bool {
    match error {
        AppError::Forbidden(why) => [RETIRED, PAUSED_BY_OWNER, PAUSED_BY_KEEPER].contains(&why.as_str()),
        AppError::ServiceUnavailable(why) => why == BOTS_REFUSED_UNREADABLE,
        _ => false,
    }
}

/// For the account that wants to open `channel` and was let in for itself: a
/// member's AI also needs its keeper to be really in the room and able to open it.
/// Being staff is not being in it.
pub async fn require_keeper_here(state: &AppState, account: i64, channel: &Channel) -> Result<()> {
    let Some(ai) = behind(state, account).await.map_err(bots_refused)? else { return Ok(()) };
    let keeper = ai.keeper as i64;
    let room = channel.channel_id.as_str();
    let open = !ai.retired
        && is_member_in_good_standing(state, ai.keeper).await?
        && crate::channel_access::is_member(state, keeper, room).await?
        && match crate::channel_access::open_to_account(state, keeper, room).await {
            Ok(_) => true,
            Err(AppError::Forbidden(_) | AppError::NotFound(_)) => false,
            Err(error) => return Err(error),
        };
    if open { Ok(()) } else { Err(AppError::Forbidden(KEEPER_NOT_HERE.into())) }
}

/// Whether a list must leave this room out, because `account` is a member's AI
/// whose keeper cannot open it. Also when that cannot be told.
pub async fn room_is_closed(state: &AppState, account: i64, channel: &Channel) -> bool {
    require_keeper_here(state, account, channel).await.is_err()
}

/// `room_is_closed` for a caller that only has the room's id.
pub async fn room_id_is_closed(state: &AppState, account: i64, channel_id: &str) -> bool {
    match behind(state, account).await {
        Ok(None) => false,
        Err(Unknown) => true,
        Ok(Some(_)) => match state.wdb.get_channel(channel_id).await {
            Ok(Some(channel)) => room_is_closed(state, account, &channel).await,
            _ => true,
        },
    }
}

/// Why `actor` may not bring this account into a private chat, if so: only its
/// keeper opens a DM with a member's AI or adds it to a group.
pub async fn private_chat_refusal(state: &AppState, actor: u64, account: u64) -> Option<&'static str> {
    match behind(state, account as i64).await {
        Ok(None) => None,
        Ok(Some(ai)) if ai.keeper == actor => None,
        Ok(Some(_)) => Some("Only this AI's keeper can bring it into a private chat"),
        Err(Unknown) => Some("It cannot be read whose AI this is, so nobody can bring it into a private chat now"),
    }
}

/// Why this member of staff may not act on an account that is an AI.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StaffRefusal {
    /// Their own AI.
    Own,
    /// They do not outrank its keeper; the owner keeps the server's own AIs.
    Rank,
    Unknown,
}

impl StaffRefusal {
    pub fn text(self) -> &'static str {
        match self {
            Self::Own => OWN_CONTROLS,
            Self::Rank => "Only staff above this AI's keeper can act on it",
            Self::Unknown => STAFF_UNREADABLE,
        }
    }
}

/// An AI of the owner, and somebody else is asking.
pub async fn is_the_owners(state: &AppState, actor: i64, account: i64) -> bool {
    account > 0
        && state.bot_registry.is_bot(account as u64).await
        && matches!(state.member_ais.of(account as u64), Ok(None))
        && !state.is_owner(actor).await
}

/// Asked before the rank rules for people, which are then asked as well. `None`
/// for a person, and always for the owner. It reads the owner, so do not call it
/// while the owner's lock is held.
pub async fn staff_refusal(state: &AppState, actor: i64, account: i64) -> Option<StaffRefusal> {
    if account <= 0 || !state.bot_registry.is_bot(account as u64).await || state.is_owner(actor).await {
        return None;
    }
    state.member_ais.refresh();
    match state.member_ais.of(account as u64) {
        Err(Unknown) => Some(StaffRefusal::Unknown),
        Ok(None) => Some(StaffRefusal::Rank),
        Ok(Some(ai)) if ai.keeper as i64 == actor => Some(StaffRefusal::Own),
        Ok(Some(_)) => (!state.outranks(actor, account).await).then_some(StaffRefusal::Rank),
    }
}

/// `staff_refusal` for the actions the owner's "Admins can act on other admins"
/// switch covers: with it on, an admin also reaches the AI of another admin. Never
/// one of the owner's: those rank 0, so the rank rule alone would let staff through.
pub async fn staff_refusal_or_peer(state: &AppState, actor: i64, account: i64, peer: Option<PeerAction>) -> Option<StaffRefusal> {
    let refusal = staff_refusal(state, actor, account).await?;
    if let (StaffRefusal::Rank, Some(action)) = (refusal, peer) {
        if !is_the_owners(state, actor, account).await && state.outranks_or_peer(action, actor, account).await {
            return None;
        }
    }
    Some(refusal)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(id: &str, member: u64, status: &str, bot: Option<u64>) -> serde_json::Value {
        let mut line = serde_json::json!({"requestId": id, "memberUserId": member, "username": "robin", "note": "", "status": status, "createdAt": 1});
        if let Some(bot) = bot {
            line["botUserId"] = bot.into();
        }
        line
    }

    fn open(content: &str) -> (tempfile::TempDir, MemberAis) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE), content).unwrap();
        let ais = MemberAis::open(dir.path().to_str().unwrap());
        (dir, ais)
    }

    #[test]
    fn a_line_that_makes_no_sense_makes_the_file_unreadable() {
        let good = serde_json::json!({"requests": [line("a", 1, "open", None), line("b", 1, "approved", Some(5)), line("c", 2, "open", None)]});
        assert_eq!(open(&good.to_string()).1.of(5).unwrap().unwrap().keeper, 1);
        let mut odd = line("a", 1, "open", None);
        odd["more"] = 1.into();
        for lines in [
            vec![line("a", 1, "open", None), line("a", 2, "open", None)],
            vec![line("a", 1, "open", None), line("b", 1, "open", None)],
            vec![line("a", 1, "approved", Some(5)), line("b", 2, "retired", Some(5))],
            vec![line("a", 1, "approved", None)],
            vec![line("a", 1, "denied", Some(5))],
            vec![line("a", 5, "approved", Some(5))],
            vec![line("a", 0, "open", None)],
            vec![odd],
        ] {
            let ais = open(&serde_json::json!({"requests": lines}).to_string()).1;
            assert_eq!(ais.of(5), Err(Unknown), "{lines:?}");
            assert_eq!(ais.of(77), Err(Unknown));
        }
    }

    #[test]
    fn damage_and_loss_while_running_close_only_the_ais_of_members_until_the_repair() {
        let good = serde_json::json!({"requests": [line("b", 1, "approved", Some(5))]}).to_string();
        let (dir, ais) = open(&good);
        let path = dir.path().join(FILE);
        for damage in [Some("not json"), None] {
            match damage {
                Some(text) => std::fs::write(&path, text).unwrap(),
                None => std::fs::remove_file(&path).unwrap(),
            }
            ais.refresh();
            assert_eq!(ais.of(5), Err(Unknown), "{damage:?}");
            assert_eq!(ais.of(77), Ok(None));
            assert!(ais.all().is_err());
            assert!(ais.ask(3, "x", "").is_err() && ais.pause(5, false, true).is_err());
            assert_eq!(std::fs::read_to_string(&path).ok().as_deref(), damage, "never written over");
            std::fs::write(&path, &good).unwrap();
            ais.refresh();
            assert_eq!(ais.of(5).unwrap().unwrap().keeper, 1);
        }
    }

    #[test]
    fn a_missing_file_means_no_requests_and_the_new_one_is_private() {
        let dir = tempfile::tempdir().unwrap();
        let ais = MemberAis::open(dir.path().to_str().unwrap());
        assert_eq!((ais.of(5), ais.all().unwrap().len()), (Ok(None), 0));
        assert!(ais.ask(3, "x", "").unwrap().is_ok());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.path().join(FILE)).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
}
