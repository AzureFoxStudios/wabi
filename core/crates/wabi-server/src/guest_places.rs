//! How long a guest's place waits for them.
//!
//! A guest who loses the line, closes the tab or restarts the phone comes back
//! to the same account within 24 hours: as long as their sign-in lives anyway.
//! The minute sweep (`reap_disconnected_guests`) writes down when it first finds
//! a guest gone and ends the account once the time is over. It ends at once for
//! a guest who signed out, was signed out or banned, or when guest access closes.
//!
//! Only times are kept here, by account number. When the file cannot be read or
//! saved, the time starts again; nobody loses a place over that.

use crate::{
    auth_extractor::GUEST_REFRESH_TTL_SECONDS,
    sidecar_store::SidecarStore,
    state::AppState,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

pub(crate) const FILE: &str = "guest-places.json";
pub(crate) const WAITS_HOURS: i64 = GUEST_REFRESH_TTL_SECONDS / 3600;
const WAITS_MICROS: i64 = GUEST_REFRESH_TTL_SECONDS * 1_000_000;
/// Past this many the place of whoever has been away longest goes first.
const MOST_WAITING: usize = 500;
/// The time written down for somebody who ended their visit.
const OVER: i64 = 0;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Places {
    /// Since when each guest is away, in microseconds.
    away_since: BTreeMap<i64, i64>,
}

pub(crate) struct GuestPlaces(SidecarStore<Places>);

impl GuestPlaces {
    pub(crate) fn open(data_dir: &str) -> Self {
        Self(SidecarStore::open(data_dir, FILE))
    }

    pub(crate) fn file_is_damaged(&self) -> bool {
        self.0.is_damaged()
    }

    /// This guest signed out: nobody comes back for the place.
    pub(crate) fn visit_ended(&self, guest: i64) {
        self.change(|places| { places.away_since.insert(guest, OVER); });
    }

    pub(crate) fn is_over(&self, guest: i64) -> bool {
        self.0.get().is_ok_and(|places| places.away_since.get(&guest) == Some(&OVER))
    }

    /// The guests who are here and away now. Returns those whose time is over.
    pub(crate) fn look(&self, here: &HashSet<i64>, away: &HashSet<i64>, now: i64) -> Vec<i64> {
        let before = self.0.get().map(|places| places.away_since.clone()).unwrap_or_default();
        let after: BTreeMap<i64, i64> = away.iter()
            // A clock that was set back must not make anybody wait longer.
            .map(|guest| (*guest, before.get(guest).map_or(now, |since| (*since).min(now))))
            // Signed out, and the connection is still closing.
            .chain(here.iter().filter(|guest| before.get(guest) == Some(&OVER)).map(|guest| (*guest, OVER)))
            .collect();
        let mut by_time: Vec<(i64, i64)> = after.iter().filter(|(guest, _)| !here.contains(guest)).map(|(guest, since)| (*since, *guest)).collect();
        by_time.sort_unstable();
        let too_many = by_time.len().saturating_sub(MOST_WAITING);
        let over = by_time.iter().enumerate()
            .filter(|(place, (since, _))| *place < too_many || *since == OVER || now.saturating_sub(*since) >= WAITS_MICROS)
            .map(|(_, (_, guest))| *guest)
            .collect();
        if after != before { self.change(|places| places.away_since = after); }
        over
    }

    fn change(&self, change: impl FnOnce(&mut Places)) {
        if let Err(error) = self.0.update_or_replace(change) {
            tracing::warn!(%error, "since when guests are away could not be saved");
        }
    }
}

/// Whether nobody can come back to this guest's place: guest access is closed,
/// or every sign-in this guest had was ended.
pub(crate) async fn nobody_comes_back(app: &AppState, guest: &wabidb::domain::User) -> bool {
    use crate::guest_departure::{evaluate_at, now_micros, GuestStanding};
    let id = guest.user_id as i64;
    if app.guest_places.is_over(id) { return true; }
    if app.get_blacklist().await.is_some_and(|list| list.only_the_owner_gets_in()) { return false; }
    if evaluate_at(app, now_micros()).await == GuestStanding::Closed { return true; }
    if let Some(list) = app.get_blacklist().await {
        if list.is_user_banned(id).await.is_some() { return true; }
    }
    app.revocations.read().await.ended_everywhere_since(id, guest.created_at_micros / 1_000_000)
}

/// Staff end a guest's visit for good: signed out everywhere, and the account goes
/// at once. False when there is no such guest, also because they have just become a member.
pub(crate) async fn send_away(app: &std::sync::Arc<AppState>, guest: i64) -> wabidb::error::Result<bool> {
    use wabidb::engine::wabi_store::WabiStore;
    let still_a_guest = || async {
        Ok::<_, wabidb::error::WabiError>(guest > 0 && app.wdb.get_user(guest as u64).await?.is_some_and(|row| crate::guest_departure::is_guest_row(&row)))
    };
    if !still_a_guest().await? { return Ok(false); }
    app.revoke_user(guest).await?;
    app.guest_places.visit_ended(guest);
    let Some(live) = crate::socketio::live_state(app) else { return Ok(true) };
    // The closing connection ends the account itself and tells the others.
    for _ in 0..40 {
        if !live.connected_users.read().await.values().any(|user| user.db_user_id == Some(guest)) { break; }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    crate::socketio::end_guest(&live, guest).await;
    // Whoever kept the place in this very moment stays a member, signed out once. An account
    // that could not be deleted now goes with the next sweep: the visit is over all the same.
    Ok(app.wdb.get_user(guest as u64).await?.is_none_or(|row| crate::guest_departure::is_guest_row(&row)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600_000_000;

    fn places() -> (tempfile::TempDir, GuestPlaces) {
        let dir = tempfile::tempdir().unwrap();
        let places = GuestPlaces::open(dir.path().to_str().unwrap());
        (dir, places)
    }

    #[test]
    fn a_place_waits_a_day_from_when_somebody_left_also_over_a_restart() {
        let (dir, places) = places();
        let start = 1_000 * HOUR;
        assert!(places.look(&HashSet::new(), &HashSet::from([1, 2]), start).is_empty());
        // 2 came back after an hour and left again.
        assert!(places.look(&HashSet::new(), &HashSet::from([1]), start + HOUR).is_empty());
        assert!(places.look(&HashSet::new(), &HashSet::from([1, 2]), start + 2 * HOUR).is_empty());
        let places = GuestPlaces::open(dir.path().to_str().unwrap());
        assert!(places.look(&HashSet::new(), &HashSet::from([1, 2]), start + 24 * HOUR - 1).is_empty());
        assert_eq!(places.look(&HashSet::new(), &HashSet::from([1, 2]), start + 24 * HOUR), [1]);
        assert_eq!(places.look(&HashSet::new(), &HashSet::from([2]), start + 26 * HOUR), [2]);
    }

    #[test]
    fn whoever_signed_out_has_no_place_and_a_crowd_loses_the_longest_away() {
        let (_dir, places) = places();
        places.visit_ended(7);
        assert!(places.is_over(7) && !places.is_over(8));
        // The sweep may pass before the connection is closed.
        assert!(places.look(&HashSet::from([7]), &HashSet::from([8]), 9 * HOUR).is_empty());
        assert_eq!(places.look(&HashSet::new(), &HashSet::from([7, 8]), 9 * HOUR), [7]);
        let crowd: HashSet<i64> = (100..100 + MOST_WAITING as i64).collect();
        assert_eq!(places.look(&HashSet::new(), &crowd.iter().copied().chain([8]).collect(), 10 * HOUR), [8]);
    }

    #[test]
    fn a_damaged_file_starts_the_time_again() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE), "not json").unwrap();
        let places = GuestPlaces::open(dir.path().to_str().unwrap());
        assert!(places.file_is_damaged());
        assert!(places.look(&HashSet::new(), &HashSet::from([1]), HOUR).is_empty());
        assert!(!places.file_is_damaged());
        assert_eq!(places.look(&HashSet::new(), &HashSet::from([1]), 25 * HOUR), [1]);
    }
}
