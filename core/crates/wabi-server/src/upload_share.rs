//! How much of the disk the files of one person can take up: a part of what is free, half of it
//! unless the owner says otherwise. So there is always room left for everybody else.
//!
//! What a person has stored counts as if it were free still, so their share does not shrink while
//! they fill it. Counted is what lies on the disk, also a file that nobody can open any more, and
//! with it what they are sending right now. The files of a member's AIs count for the member.
//!
//! Asked only before something new comes in. What is stored stays, an upload that has begun goes
//! on until the server starts again, and the owner and admins are never asked. Other things on the
//! disk do not count: messages, documents, pages, and the files of Lore projects.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::OwnedMutexGuard;

use crate::{api::upload::UploadSession, error::{AppError, Result}, small_copies, state::AppState, upload_limits};

pub const KEY: &str = "upload_share";
/// The smallest file takes up this much on the usual disks.
const BLOCK: u64 = 4096;

/// Somebody at their limit gets the place of an upload of theirs for which nothing came so long.
const LEFT: Duration = Duration::from_secs(10 * 60);
/// How much more is asked for at a time while a file comes that did not say how large it is.
const MORE: u64 = 8 * 1024 * 1024;

/// Deleting helps: this server erases the files of deleted messages.
const FULL: AppError = AppError::TooMuch { status: StatusCode::INSUFFICIENT_STORAGE, code: "own_files_full",
    message: "With this, your files would take up more of this server's disk than one person can have. A smaller one may still fit, and nothing you sent before is lost. For more room, delete messages with files you no longer need, or ask the owner" };
/// It does not: this server keeps them, which is the usual setting.
const FULL_AND_KEPT: AppError = AppError::TooMuch { status: StatusCode::INSUFFICIENT_STORAGE, code: "own_files_full_kept",
    message: "With this, your files would take up more of this server's disk than one person can have. A smaller one may still fit, and nothing you sent before is lost. Deleting messages frees nothing on this server, so ask its owner for room" };

/// The owner's number.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Share {
    /// From 1 to 100. With 100 one person can fill all of it.
    pub percent: u32,
}

impl Share {
    pub const DEFAULT: Self = Self { percent: 50 };

    /// `None` when the number is missing or out of range.
    pub fn read(saved: &Value) -> Option<Self> {
        serde_json::from_value::<Self>(saved.clone()).ok().filter(|share| (1..=100).contains(&share.percent))
    }
}

/// The saved number. Nothing saved, or nothing that can be read, means the usual one: it holds as
/// well, and people can go on sending files.
pub async fn current(data_dir: &str) -> Share {
    let path = PathBuf::from(data_dir).join("admin_policies.json");
    let Ok(bytes) = tokio::fs::read(&path).await else { return Share::DEFAULT };
    crate::sidecar_store::from_object::<Map<String, Value>>(&bytes).ok()
        .and_then(|saved| saved.get(KEY).and_then(Share::read))
        .unwrap_or(Share::DEFAULT)
}

#[derive(Debug, Default, Clone, Copy)]
struct Bytes {
    /// All that comes.
    coming: u64,
    /// The part of it that lies on the disk already.
    there: u64,
}

/// What people are sending that is in no list yet, and who is being asked about.
#[derive(Debug, Default, Clone)]
pub struct Coming {
    bytes: Arc<Mutex<HashMap<i64, Bytes>>>,
    turns: Arc<Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>>,
}

/// Counts until it is dropped. Keep it until the file is listed.
#[must_use]
#[derive(Debug)]
pub struct Claim {
    all: Coming,
    who: Who,
    bytes: Bytes,
}

impl Coming {
    fn of(&self, person: i64) -> Bytes {
        self.bytes.lock().unwrap_or_else(PoisonError::into_inner).get(&person).copied().unwrap_or_default()
    }

    /// One question at a time for each person, so that two files do not refuse each other when one fits.
    async fn turn(&self, person: i64) -> OwnedMutexGuard<()> {
        let turn = {
            let mut all = self.turns.lock().unwrap_or_else(PoisonError::into_inner);
            all.retain(|_, turn| Arc::strong_count(turn) > 1);
            all.entry(person).or_default().clone()
        };
        turn.lock_owned().await
    }

    fn claim(&self, who: Who, coming: u64) -> Claim {
        let mut claim = Claim { all: self.clone(), who, bytes: Bytes::default() };
        claim.change(Bytes { coming, there: 0 });
        claim
    }
}

impl Claim {
    fn change(&mut self, to: Bytes) {
        let mut all = self.all.bytes.lock().unwrap_or_else(PoisonError::into_inner);
        let sum = all.entry(self.who.person).or_default();
        sum.coming = sum.coming.saturating_sub(self.bytes.coming).saturating_add(to.coming);
        sum.there = sum.there.saturating_sub(self.bytes.there).saturating_add(to.there);
        if sum.coming == 0 && sum.there == 0 {
            all.remove(&self.who.person);
        }
        self.bytes = to;
    }

    /// So much of the file has come. Asks again when that is more than was said.
    pub(crate) async fn arrived(&mut self, state: &AppState, size: u64) -> Result<()> {
        let there = on_disk(size);
        if there <= self.bytes.coming {
            self.change(Bytes { there, ..self.bytes });
            return Ok(());
        }
        let _turn = self.all.turn(self.who.person).await;
        self.change(Bytes { coming: there, there });
        check(state, &self.who, None).await?;
        check_blobs(state, &self.who).await?;
        self.change(Bytes { coming: there.saturating_add(MORE), there });
        Ok(())
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        self.change(Bytes::default());
    }
}

/// `stored`: on the disk already. `sent`: the part of an unfinished upload that is there too.
/// `coming`: all of what is unfinished, with `sent`. `room`: what is free above the reserve.
fn fits(percent: u32, room: u64, stored: u64, sent: u64, coming: u64) -> bool {
    let [room, stored, sent, coming] = [room, stored, sent, coming].map(u128::from);
    (stored + coming) * 100 <= (room + stored + sent) * u128::from(percent)
}

fn on_disk(bytes: u64) -> u64 {
    bytes.div_ceil(BLOCK).max(1).saturating_mul(BLOCK)
}

/// The person behind an account, and all accounts that count for them.
#[derive(Debug, Clone)]
pub(crate) struct Who {
    person: i64,
    accounts: HashSet<i64>,
}

impl Who {
    /// `None` for the owner and admins, who are not asked. An AI of theirs is, for its own files.
    async fn find(state: &AppState, account: i64) -> Option<Self> {
        if state.is_admin(account).await {
            return None;
        }
        let person = match crate::member_ai::behind(state, account).await {
            Ok(Some(ai)) if state.is_admin(ai.keeper as i64).await => return Some(Self { person: account, accounts: HashSet::from([account]) }),
            Ok(Some(ai)) => ai.keeper as i64,
            _ => account,
        };
        let ais = state.member_ais.all().unwrap_or_default();
        let mut accounts: HashSet<i64> = ais.iter().filter(|ai| ai.member_user_id as i64 == person)
            .filter_map(|ai| ai.bot_user_id).map(|bot| bot as i64).collect();
        accounts.extend([person, account]);
        Some(Self { person, accounts })
    }

    fn has(&self, account: i64) -> bool {
        self.accounts.contains(&account)
    }
}

async fn refusal(state: &AppState, who: &Who) -> AppError {
    crate::limit_log::reached("the part of the disk one person can fill", Some(who.person));
    if state.deleted_message_files_are_erased().await == Some(true) { FULL } else { FULL_AND_KEPT }
}

/// Whether what is stored and what is on its way fit into this person's share. `new`: the upload
/// that asks, which is in the list already.
async fn check(state: &AppState, who: &Who, new: Option<&str>) -> Result<()> {
    let Some(room) = upload_limits::free_room(Path::new(&state.config.uploads_dir)).await? else { return Ok(()) };
    let Share { percent } = current(&state.config.data_dir).await;
    // First what is unfinished, then what is stored: so nothing is missed that is listed in between.
    let one_piece = state.upload_state.coming.of(who.person);
    let mut open: Vec<UploadSession> = state.upload_state.sessions.read().await.values()
        .filter(|open| open.uploader_id.is_some_and(|by| who.has(by))).cloned().collect();
    let blobs = state.blob_registry.bytes_of(|by| who.has(by), on_disk).await;
    let files = state.upload_registry.sizes_of(|by| who.has(by)).await;
    // And nothing counts twice that is in both.
    let listed: HashSet<&str> = files.iter().map(|file| file.name.as_str()).collect();
    open.retain(|open| !listed.contains(format!("{}{}", open.upload_id, open.extension).as_str()));
    let sent = open.iter().fold(one_piece.there, |sum, open| sum.saturating_add(open.uploaded_bytes));
    let mut coming = open.iter().fold(one_piece.coming, |sum, open| sum.saturating_add(on_disk(open.file_size)));

    // As much as it can be, without a look at the disk.
    let most = files.iter().fold(blobs, |sum, file| {
        let copy = if state.small_copies.of(&file.name).is_some() { small_copies::MAX_BYTES as u64 } else { 0 };
        sum.saturating_add(on_disk(file.size)).saturating_add(copy)
    });
    if fits(percent, room, most, sent, coming) {
        return Ok(());
    }
    // It is close. Only a closed or lost file can have been gone, and nobody noted how large a small copy is.
    let uploads = PathBuf::from(&state.config.uploads_dir);
    let (mut stored, mut look) = (blobs, Vec::new());
    for file in &files {
        look.extend(state.small_copies.of(&file.name).map(|copy| state.small_copies.path(&file.name, &copy)));
        if file.closed {
            look.push(uploads.join(&file.name));
        } else {
            stored = stored.saturating_add(on_disk(file.size));
        }
    }
    let there = tokio::task::spawn_blocking(move || {
        look.iter().filter_map(|path| std::fs::symlink_metadata(path).ok()).fold(0u64, |sum, file| sum.saturating_add(on_disk(file.len())))
    }).await.map_err(std::io::Error::other)?;
    stored = stored.saturating_add(there);
    if fits(percent, room, stored, sent, coming) {
        return Ok(());
    }

    // An upload that somebody left would hold its place for a day. So the longest ones give theirs,
    // as many as it takes, and the first try of this file if its answer never arrived.
    let asks = new.and_then(|id| open.iter().find(|open| open.upload_id == id));
    let first_try = |open: &UploadSession| asks.is_some_and(|asks| open.is_first_try_of(asks));
    let mut left: Vec<&UploadSession> = open.iter()
        .filter(|open| Some(open.upload_id.as_str()) != new && (open.last_used.elapsed() >= LEFT || first_try(open)))
        .collect();
    left.sort_by_key(|open| (!first_try(open), open.last_used));
    let enough = left.iter().position(|open| {
        coming = coming.saturating_sub(on_disk(open.file_size));
        fits(percent, room, stored, sent, coming)
    });
    let Some(last) = enough else { return Err(refusal(state, who).await) };
    for open in &left[..=last] {
        if upload_limits::give_up(state, open, |now| now.last_used == open.last_used).await.is_none() {
            return Err(refusal(state, who).await);
        }
    }
    Ok(())
}

/// Files by fingerprint lie beside the database, which can be on another disk than the uploads.
async fn check_blobs(state: &AppState, who: &Who) -> Result<()> {
    let Some(room) = upload_limits::free_room(Path::new(&state.config.data_dir)).await? else { return Ok(()) };
    let Share { percent } = current(&state.config.data_dir).await;
    let Bytes { coming, there } = state.upload_state.coming.of(who.person);
    let stored = state.blob_registry.bytes_of(|by| who.has(by), on_disk).await;
    if fits(percent, room, stored, there, coming) { Ok(()) } else { Err(refusal(state, who).await) }
}

/// Somebody's turn to be asked about. Keep it from before the upload is in the list until it is admitted.
pub(crate) struct Turn {
    who: Who,
    _one_at_a_time: OwnedMutexGuard<()>,
}

/// `None` for whoever has no limit.
pub(crate) async fn turn(state: &AppState, account: i64) -> Option<Turn> {
    let who = Who::find(state, account).await?;
    Some(Turn { _one_at_a_time: state.upload_state.coming.turn(who.person).await, who })
}

impl Turn {
    /// The upload is in the list, where its whole size counts.
    pub(crate) async fn admit_upload(self, state: &AppState, id: &str) -> Result<()> {
        check(state, &self.who, Some(id)).await
    }
}

/// Ask before a file that comes in one piece is stored, and keep the answer until it is listed.
pub(crate) async fn admit_bytes(state: &AppState, account: i64, bytes: u64) -> Result<Option<Claim>> {
    upload_limits::require_room(Path::new(&state.config.uploads_dir), bytes).await?;
    let Some(turn) = turn(state, account).await else { return Ok(None) };
    let claim = state.upload_state.coming.claim(turn.who.clone(), on_disk(bytes));
    check(state, &turn.who, None).await?;
    Ok(Some(claim))
}

/// The same for a file by fingerprint, before its first byte. `bytes`: as many as it says it has.
/// Tell the answer how much has come (`Claim::arrived`).
pub(crate) async fn admit_blob(state: &AppState, account: i64, bytes: u64) -> Result<Option<Claim>> {
    upload_limits::require_room(Path::new(&state.config.data_dir), bytes).await?;
    let Some(turn) = turn(state, account).await else { return Ok(None) };
    let claim = state.upload_state.coming.claim(turn.who.clone(), on_disk(bytes));
    check(state, &turn.who, None).await?;
    check_blobs(state, &turn.who).await?;
    Ok(Some(claim))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn half_of_the_free_room_stays_half_while_it_fills() {
        // A disk with 1,000 free: 500 fit, however much of it is there already.
        for stored in [0, 100, 499, 500] {
            assert!(fits(50, 1_000 - stored, stored, 0, 500 - stored));
            assert!(!fits(50, 1_000 - stored, stored, 0, 501 - stored));
        }
        // Of an upload of 500, 200 have come.
        assert!(fits(50, 800, 0, 200, 500));
        assert!(!fits(50, 800, 0, 200, 501));
        // What others store makes it less, and then nothing more fits.
        assert!(!fits(50, 100, 500, 0, 1));
        assert!(fits(100, 100, 500, 0, 100) && !fits(100, 100, 500, 0, 101));
        // No sum is too large for it.
        assert!(fits(100, u64::MAX, u64::MAX, u64::MAX, u64::MAX));
    }

    #[test]
    fn the_number_is_from_1_to_100() {
        for percent in [1, 50, 100] {
            assert_eq!(Share::read(&json!({"percent": percent, "changedBy": 1})), Some(Share { percent }));
        }
        for wrong in [json!({"percent": 0}), json!({"percent": 101}), json!({"percent": 1.5}), json!({"percent": "50"}), json!({}), json!(50)] {
            assert_eq!(Share::read(&wrong), None, "{wrong}");
        }
    }

    #[test]
    fn what_is_on_its_way_counts_until_it_is_done() {
        let all = Coming::default();
        let who = |person| Who { person, accounts: HashSet::new() };
        let sum = |person| { let sum = all.of(person); (sum.coming, sum.there) };
        let (mut first, second) = (all.claim(who(1), 10), all.claim(who(1), 5));
        first.change(Bytes { coming: 20, there: 8 });
        assert_eq!((sum(1), sum(2)), ((25, 8), (0, 0)));
        drop(first);
        assert_eq!(sum(1), (5, 0));
        drop(second);
        assert!(all.bytes.lock().unwrap().is_empty());
    }

    #[test]
    fn a_small_file_counts_as_a_whole_block() {
        assert_eq!([0, 1, 4096, 4097].map(on_disk), [4096, 4096, 4096, 8192]);
    }
}
