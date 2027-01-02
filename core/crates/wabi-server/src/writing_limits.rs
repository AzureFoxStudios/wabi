//! How much one account writes in wikis, forums, projects, albums, meetings and calls and draws on boards. All of it is
//! kept in memory, and so are the old versions of a page and of a card.
//!
//! The owner and admins are never asked: they bring in whole wikis. For everybody else a title
//! and a text have a longest length, and there is so much to write in an hour, in all rooms
//! together. Counted like the writes of AIs (`crate::bot_surface_limits`): in memory, so a
//! restart begins the hour again. What is there stays as it is, however long: it is read,
//! sorted, made shorter and deleted as ever.

use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::{Duration, Instant},
};

use axum::http::StatusCode;
use wabidb::{engine::wabi_store::WabiStore, projections::messages::MessageRecord};

use crate::{
    error::{AppError, Result},
    state::AppState,
};

const MAX_TITLE_CHARS: usize = 300;
const MAX_TAGS: usize = 100;
const MAX_BODY_CHARS: usize = 200_000;
/// A caption, a comment on a picture, or what an incident is about: as long as a message.
const MAX_CAPTION_CHARS: usize = 20_000;
const MAX_LINK_CHARS: usize = 4_000;
const HOUR: Duration = Duration::from_secs(3600);
const MINUTE: Duration = Duration::from_secs(60);
const BYTES_AN_HOUR: usize = 20_000_000;
/// Shared documents, sheets and slides have an hour of their own: somebody brings in a whole folder.
const DOCUMENT_BYTES_AN_HOUR: usize = 100_000_000;
/// Now and then such a file is stored whole again: at every 32nd change, with a comment, or when it
/// is shared with somebody else. Whoever writes in a very large one for an hour stays below this.
const WHOLE_DOCUMENT_BYTES_AN_HOUR: usize = 2_000_000_000;
/// Taking somebody off such a file, locking cells or closing a comment stores it whole too. That goes
/// on when the hour is used up or the disk is nearly full, up to so much.
const TAKING_BACK_BYTES_AN_HOUR: usize = 200_000_000;
/// Layout, theme and profile page of an account are one record, usually a few thousand bytes. The
/// app stores it again with each change, so it has an hour of its own.
const MAX_SETTINGS_BYTES: usize = 256 * 1024;
const SETTINGS_BYTES_AN_HOUR: usize = 50_000_000;
/// Name, picture, bio and status of an account are one record, and each has a longest length.
const PROFILE_BYTES: usize = 5_000;
/// Messages and changes to them, in all rooms together: a hundred thousand short ones.
const MESSAGE_BYTES_AN_HOUR: usize = 50_000_000;
/// A message or settings above this leave room on the disk for shorter ones.
const LARGE_MESSAGE: usize = 128 * 1024;
/// What a save counts at least: a record is more than its words. So 2,000 saves an hour.
const LEAST_BYTES: usize = 10_000;
/// A message, a picture in an album or a signal in a call keeps no old versions, and somebody adds hundreds at once.
const LEAST_BYTES_OF_AN_ENTRY: usize = 500;

/// What the keys of all rooms of an account grow by: keys for about 3,000 devices. They are one file,
/// which stays in memory and is saved whole with each change.
const KEY_BYTES_AN_HOUR: usize = 2_000_000;

/// So a few hundred new groups an hour.
const GROUP_BYTES: usize = 40_000;
const GROUP_MEMBER_BYTES: usize = 1_000;

const LONG_TITLE: AppError = too_long("title_too_long", "A title, address or tag can have at most 300 characters");
const MANY_TAGS: AppError = too_long("too_many_tags", "A post can have at most 100 tags");
const LONG_BODY: AppError = too_long("body_too_long", "A page or post can have at most 200,000 characters. Divide it into several");
const LONG_CAPTION: AppError = too_long("caption_too_long", "A caption, comment or description can have at most 20,000 characters");
const LONG_LINK: AppError = too_long("link_too_long", "A link can have at most 4,000 characters. Upload the file itself instead");
const LONG_SETTINGS: AppError = too_long("settings_too_long", "Your settings take up too much room. Remove a layout or a theme of your own");
const ENOUGH: AppError = AppError::TooMuch { status: StatusCode::TOO_MANY_REQUESTS, code: "too_much_written",
    message: "You have written or drawn a great deal in the last hour. Wait a while, then save again" };

const fn too_long(code: &'static str, message: &'static str) -> AppError {
    AppError::TooMuch { status: StatusCode::BAD_REQUEST, code, message }
}

/// A page or a post as it is or will be: its text, and its title, tags and the like.
pub struct Words<'a> {
    pub names: Vec<&'a str>,
    pub body: &'a str,
}

impl Words<'_> {
    fn bytes(&self) -> usize {
        self.names.iter().map(|name| name.len()).sum::<usize>() + self.body.len()
    }
}

/// What each account wrote in the last hour, in bytes. The name is for the log (`limit_log`).
pub struct WritingBudget(&'static str, Mutex<HashMap<u64, VecDeque<(Instant, usize)>>>);

impl WritingBudget {
    pub fn named(name: &'static str) -> Self {
        Self(name, Mutex::default())
    }

    /// Check and count in one step, so many requests at once cannot share the rest.
    fn take(&self, account: u64, bytes: usize, most: usize, now: Instant) -> bool {
        let mut accounts = self.1.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        accounts.retain(|_, writes| {
            writes.retain(|(at, _)| now.saturating_duration_since(*at) < HOUR);
            !writes.is_empty()
        });
        let writes = accounts.entry(account).or_default();
        if writes.iter().map(|(_, bytes)| bytes).sum::<usize>() + bytes > most {
            crate::limit_log::reached(self.0, Some(account as i64));
            return false;
        }
        match writes.back_mut() {
            // A board saves itself every few seconds: one entry for a minute is enough.
            Some((at, sum)) if now.saturating_duration_since(*at) < MINUTE => *sum += bytes,
            _ => writes.push_back((now, bytes)),
        }
        true
    }

    /// Tests only: everything counted so far is an hour older.
    #[doc(hidden)]
    pub fn pass_an_hour_for_tests(&self) {
        self.1.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clear();
    }

    /// Tests only: this account wrote so much already.
    #[doc(hidden)]
    pub fn write_for_tests(&self, account: u64, bytes: usize) {
        self.take(account, bytes, usize::MAX, Instant::now());
    }
}

/// Ask right before a page or post is stored, after the checks of who may write there.
/// `before` is what it says until now. An edit counts that too, because a page keeps it as an
/// old version. The amount is used up even when the write then fails.
pub async fn admit(state: &AppState, account: i64, words: Words<'_>, before: Option<Words<'_>>) -> Result<()> {
    if state.is_admin(account).await {
        return Ok(());
    }
    let there = |name: &&str| before.as_ref().is_some_and(|before| before.names.contains(name));
    if words.names.iter().any(|name| name.chars().count() > MAX_TITLE_CHARS && !there(name)) {
        return Err(LONG_TITLE);
    }
    // With the title and the category.
    if words.names.len() > before.as_ref().map_or(0, |before| before.names.len()).max(MAX_TAGS + 2) {
        return Err(MANY_TAGS);
    }
    let longest = before.as_ref().map_or(0, |before| before.body.chars().count()).max(MAX_BODY_CHARS);
    if words.body.chars().count() > longest {
        return Err(LONG_BODY);
    }
    count(state, account, words.bytes() + before.as_ref().map_or(0, Words::bytes), LEAST_BYTES)
}

/// The same for something small that keeps no old versions: an album and its pictures, a work in
/// a gallery, a comment on it, an incident. The body is its caption, comment or description.
pub async fn admit_entry(state: &AppState, account: i64, words: Words<'_>, link: &str, before: Option<Words<'_>>) -> Result<()> {
    if state.is_admin(account).await {
        return Ok(());
    }
    let there = |name: &&str| before.as_ref().is_some_and(|before| before.names.contains(name));
    if words.names.iter().any(|name| name.chars().count() > MAX_TITLE_CHARS && !there(name)) {
        return Err(LONG_TITLE);
    }
    if words.body.chars().count() > before.as_ref().map_or(0, |before| before.body.chars().count()).max(MAX_CAPTION_CHARS) {
        return Err(LONG_CAPTION);
    }
    // An edit leaves the link as it is, and stores it once more.
    if before.is_none() && link.chars().count() > MAX_LINK_CHARS {
        return Err(LONG_LINK);
    }
    count(state, account, words.bytes() + link.len(), LEAST_BYTES_OF_AN_ENTRY)
}

/// The same for what has its own longest length already.
pub async fn admit_bytes(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if state.is_admin(account).await { Ok(()) } else { count(state, account, bytes, LEAST_BYTES_OF_AN_ENTRY) }
}

/// A signal in a call has an hour of its own: who wrote a great deal can still be called.
pub async fn admit_signal(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    let bytes = bytes.max(LEAST_BYTES_OF_AN_ENTRY);
    if state.is_admin(account).await || state.signal_budget.take(account as u64, bytes, BYTES_AN_HOUR, Instant::now()) {
        Ok(())
    } else {
        Err(ENOUGH)
    }
}

/// Ask right before the settings of an account are stored, for admins too: all of them are read
/// whole each time.
pub async fn admit_settings(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if bytes > MAX_SETTINGS_BYTES {
        let before = state.wdb.get_user_layout(account as u64).await?.map_or(0, |stored| stored.layout_json.len());
        if bytes > before {
            return Err(LONG_SETTINGS);
        }
    }
    admit_personal(state, account, bytes).await
}

/// The same for name, picture, bio and status, which are a record beside the settings.
pub async fn admit_profile(state: &AppState, account: i64) -> Result<()> {
    admit_personal(state, account, PROFILE_BYTES).await
}

async fn admit_personal(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if !state.settings_budget.take(account as u64, bytes, SETTINGS_BYTES_AN_HOUR, Instant::now()) {
        return Err(ENOUGH);
    }
    if bytes > LARGE_MESSAGE {
        crate::upload_limits::require_room(std::path::Path::new(&state.config.data_dir), bytes as u64).await?;
    }
    Ok(())
}

/// Ask right before a message is edited (`text` is the new one), pinned or its pin is taken off. All
/// of it is stored once more, with its files. A refusal is always `TooMuch`.
pub async fn admit_message_change(state: &AppState, account: i64, message_id: &str, text: Option<&str>) -> Result<()> {
    let words = text.map_or(0, str::len);
    let bytes = match state.wdb.get_message_typed(message_id).await {
        Ok(Some(mut message)) => {
            if text.is_some() {
                message.content.clear();
            }
            MessageRecord::from(message).stored_bytes() + words
        }
        // A Live message is only in memory. The store itself says when it cannot be read.
        Ok(None) | Err(_) => words,
    };
    admit_message(state, account, bytes).await
}

/// Ask right before a message is stored. A refusal is always `TooMuch`.
pub async fn admit_message(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if bytes > LARGE_MESSAGE {
        crate::upload_limits::require_room(std::path::Path::new(&state.config.data_dir), bytes as u64).await
            .map_err(|_| crate::upload_limits::NO_ROOM)?;
    }
    count_message(state, account, bytes).await
}

async fn count_message(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if state.is_admin(account).await || state.message_budget.take(account as u64, bytes.max(LEAST_BYTES_OF_AN_ENTRY), MESSAGE_BYTES_AN_HOUR, Instant::now()) {
        Ok(())
    } else {
        Err(ENOUGH)
    }
}

/// A new group stays in memory with everybody in it.
pub async fn admit_group(state: &AppState, account: i64, members: usize) -> Result<()> {
    admit_bytes(state, account, GROUP_BYTES + members * GROUP_MEMBER_BYTES).await
}

/// Ask right before somebody is added: everybody in the group is told who is in it now. Leaving and
/// removing are never refused.
pub async fn admit_group_member(state: &AppState, account: i64, members: usize) -> Result<()> {
    admit_bytes(state, account, LEAST_BYTES + members * GROUP_MEMBER_BYTES / 5).await
}

/// New keys for a room, with the messages of an hour. They take the place of the ones before, so a
/// full disk is no reason: nobody could write until they are there. A refusal is always `TooMuch`.
pub async fn admit_keys(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    count_message(state, account, bytes.max(LEAST_BYTES)).await
}

/// The bytes the stored keys grow by, for admins too: everybody waits for this file.
pub fn admit_more_keys(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if bytes == 0 || state.key_budget.take(account as u64, bytes, KEY_BYTES_AN_HOUR, Instant::now()) { Ok(()) } else { Err(ENOUGH) }
}

/// Count what was only known once it was stored. The next write of this account may be refused for it.
pub async fn was_written(state: &AppState, account: i64, bytes: usize) {
    if !state.is_admin(account).await {
        state.writing_budget.take(account as u64, bytes, usize::MAX, Instant::now());
    }
}

/// The same for a project card, whose fields have their own longest lengths. `bytes` is the
/// whole card as it will be: every save keeps one more copy of it.
pub async fn admit_card(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if state.is_admin(account).await { Ok(()) } else { count(state, account, bytes, LEAST_BYTES) }
}

/// The same for a board, where only what it grows by counts: a save replaces the one before, and
/// an open board saves itself all the time.
pub async fn admit_growth(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    if bytes == 0 || state.is_admin(account).await || state.writing_budget.take(account as u64, bytes, BYTES_AN_HOUR, Instant::now()) {
        Ok(())
    } else {
        Err(ENOUGH)
    }
}

/// What a shared document, sheet or presentation takes in.
pub async fn admit_document(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    admit_shared_file(state, &state.document_budget, account, bytes, DOCUMENT_BYTES_AN_HOUR).await
}

/// Ask right before such a file is stored whole again.
pub async fn admit_whole_document(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    admit_shared_file(state, &state.whole_document_budget, account, bytes, WHOLE_DOCUMENT_BYTES_AN_HOUR).await
}

/// The same when somebody takes something back: fewer people, fewer rights, a comment that is done.
pub async fn admit_taking_back(state: &AppState, account: i64, bytes: usize) -> Result<()> {
    match admit_whole_document(state, account, bytes).await {
        Err(_) if state.taking_back_budget.take(account as u64, bytes, TAKING_BACK_BYTES_AN_HOUR, Instant::now()) => Ok(()),
        admitted => admitted,
    }
}

async fn admit_shared_file(state: &AppState, budget: &WritingBudget, account: i64, bytes: usize, most: usize) -> Result<()> {
    crate::upload_limits::require_room(std::path::Path::new(&state.config.data_dir), bytes as u64).await?;
    if state.is_admin(account).await || budget.take(account as u64, bytes, most, Instant::now()) { Ok(()) } else { Err(ENOUGH) }
}

fn count(state: &AppState, account: i64, bytes: usize, least: usize) -> Result<()> {
    if state.writing_budget.take(account as u64, bytes.max(least), BYTES_AN_HOUR, Instant::now()) { Ok(()) } else { Err(ENOUGH) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_hour_holds_so_much_for_each_account() {
        let budget = WritingBudget::named("a test");
        let start = Instant::now();
        for _ in 0..BYTES_AN_HOUR / LEAST_BYTES {
            assert!(budget.take(1, LEAST_BYTES, BYTES_AN_HOUR, start));
        }
        assert!(!budget.take(1, 1, BYTES_AN_HOUR, start + Duration::from_secs(3599)));
        assert!(budget.take(2, BYTES_AN_HOUR, BYTES_AN_HOUR, start), "another account has its own");
        assert!(!budget.take(2, 1, BYTES_AN_HOUR, start));
        assert!(budget.take(1, BYTES_AN_HOUR, BYTES_AN_HOUR, start + HOUR));
        assert_eq!(budget.1.lock().unwrap().len(), 1, "what is over is forgotten");
    }
}
