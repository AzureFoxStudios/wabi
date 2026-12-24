//! Signing guests out when guest access closes (owner's answer to question 2).
//!
//! Guest access closes when the guest switch is off, the join mode is invite
//! or closed, raid mode is on, the server is desktop-hosted, or the join
//! setting cannot be read (the strict side). While closed, every guest account
//! is signed out: its tokens are revoked durably through the existing
//! per-account revocation (`AppState::revoke_user`), its sockets are cut with
//! the existing "auth-revoked" event, and its refresh is refused.
//!
//! Whoever closes guest access may give guests notice instead: with that one
//! action they choose 1 to 60 minutes, guests are told when they will be signed
//! out ("guest-access-closing"), and keep their session until then, also while
//! they are away: a new one would be refused. The choice is not stored. A closing
//! nobody chose for (a hand-edited file, a restart) signs out at once.
//!
//! The clock below lives in memory only. After a restart it is `Unknown`, so a
//! server that comes back while closed signs its guests out at once.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

use crate::state::AppState;

/// Where guest access stood the last time it was looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DepartureClock {
    /// Not looked at since this process started.
    Unknown,
    /// Guests admitted.
    Open,
    /// Guests still admitted, and the closing being saved right now gives this
    /// much notice. Set before the save, so that whoever sees the server closed
    /// first (a refresh, the sweep) starts the notice instead of ending it.
    Closing { minutes: u32 },
    /// Closed with a grace time: guests are told and keep their session until
    /// `deadline_micros`. `ends` is the same moment on a clock nobody can set
    /// back; whichever comes first counts.
    Notice { deadline_micros: i64, ends: Instant },
    /// Closed and past any grace time. `rows_revoked` records that this
    /// process already revoked every guest account for this closing.
    Expired { rows_revoked: bool },
}

impl DepartureClock {
    fn notice(now_micros: i64, minutes: u32) -> Self {
        Self::Notice {
            deadline_micros: now_micros + i64::from(minutes) * 60_000_000,
            ends: Instant::now() + Duration::from_secs(u64::from(minutes) * 60),
        }
    }
}

impl Default for DepartureClock {
    fn default() -> Self {
        Self::Unknown
    }
}

/// What guest access means for guests already signed in, right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuestStanding {
    Open,
    Notice { deadline_micros: i64 },
    Closed,
}

/// What the person closing guest access chose for the guests inside.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Departure {
    SignOutNow,
    Notice { minutes: u32 },
}

/// What a save did to the guests inside. Not always what was chosen: guests who
/// were given an earlier time already keep that one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Applied {
    SignedOut,
    Notice { deadline_micros: i64 },
}

impl Applied {
    pub(crate) fn as_json(self) -> Value {
        match self {
            Self::SignedOut => json!({ "mode": "sign_out_now" }),
            Self::Notice { deadline_micros } => json!({
                "mode": "notice",
                "graceMinutes": ((deadline_micros - now_micros()).max(0) as u64).div_ceil(60_000_000),
                "signOutAt": sign_out_at(deadline_micros),
            }),
        }
    }
}

/// Read a choice as it arrived. `None` when none was sent. A choice that makes
/// no sense never holds up the closing: guests are then signed out at once.
pub(crate) fn parse_departure(mode: Option<&Value>, grace: Option<&Value>) -> Option<Departure> {
    if mode.is_none() && grace.is_none() {
        return None;
    }
    let minutes = grace.and_then(Value::as_u64).filter(|minutes| (1..=60).contains(minutes));
    Some(match (mode.and_then(Value::as_str), minutes) {
        (Some("notice"), Some(minutes)) => Departure::Notice { minutes: minutes as u32 },
        (Some("sign_out_now"), _) => Departure::SignOutNow,
        _ => {
            tracing::warn!("[guest-departure] unusable choice for the guests inside; they are signed out at once");
            Departure::SignOutNow
        }
    })
}

/// What `after_closing` needs to know about the moment before the save.
pub(crate) struct BeforeClosing {
    /// Guests were admitted until now.
    was_open: bool,
    /// This save put its notice on the clock, so it also takes it off.
    armed: bool,
    choice: Option<Departure>,
    /// One save at a time, so that none takes another's choice off the clock.
    turn: tokio::sync::OwnedMutexGuard<()>,
}

/// Call before saving a setting that may close guest access.
pub(crate) async fn before_closing(app: &AppState, choice: Option<Departure>) -> BeforeClosing {
    let turn = app.guest_closing_turn.clone().lock_owned().await;
    let was_open = evaluate_at(app, now_micros()).await == GuestStanding::Open;
    let mut armed = false;
    if let (true, Some(Departure::Notice { minutes })) = (was_open, choice) {
        let mut clock = app.guest_departure_clock.lock().await;
        if *clock == DepartureClock::Open {
            *clock = DepartureClock::Closing { minutes };
            armed = true;
        }
    }
    BeforeClosing { was_open, armed, choice, turn }
}

/// Call after that save, or after it failed: act on where guest access stands
/// now. Returns what it did to the guests inside, if anything.
pub(crate) async fn after_closing(app: &Arc<AppState>, before: BeforeClosing, saved: bool) -> Option<Applied> {
    let BeforeClosing { was_open, armed, choice, turn } = before;
    let now = now_micros();
    evaluate_at(app, now).await;
    let applied = {
        let mut clock = app.guest_departure_clock.lock().await;
        match (*clock, choice) {
            // Nothing closed after all: the choice ends with this action.
            (DepartureClock::Closing { .. }, _) if armed => {
                *clock = DepartureClock::Open;
                None
            }
            // Somebody asks for "now" while a notice runs.
            (DepartureClock::Notice { .. }, Some(Departure::SignOutNow)) if saved => {
                *clock = DepartureClock::Expired { rows_revoked: false };
                Some(Applied::SignedOut)
            }
            // Of two times the guests keep the earlier one.
            (DepartureClock::Notice { deadline_micros, .. }, Some(Departure::Notice { minutes })) if saved => {
                let chosen = now + i64::from(minutes) * 60_000_000;
                if chosen < deadline_micros {
                    *clock = DepartureClock::notice(now, minutes);
                }
                Some(Applied::Notice { deadline_micros: deadline_micros.min(chosen) })
            }
            (DepartureClock::Expired { .. }, _) if was_open => Some(Applied::SignedOut),
            _ => None,
        }
    };
    drop(turn);
    enforce_guest_admission(app).await;
    applied
}

/// While a notice runs, a guest who reloads or loses its connection keeps its
/// account: nobody could let it in again.
pub(crate) async fn keeps_absent_guests(app: &AppState, now_micros: i64) -> bool {
    match *app.guest_departure_clock.lock().await {
        DepartureClock::Closing { .. } => true,
        DepartureClock::Notice { deadline_micros, ends } => now_micros < deadline_micros && Instant::now() < ends,
        _ => false,
    }
}

fn sign_out_at(deadline_micros: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_micros(deadline_micros).map(|at| at.to_rfc3339())
}

fn notice_payload(app: &AppState, deadline_micros: i64) -> Value {
    json!({ "signOutAt": sign_out_at(deadline_micros), "registration": registration_now(app) })
}

/// The "guest-access-closing" event for a guest who connects while a notice
/// runs, if one does.
pub(crate) async fn running_notice(app: &AppState) -> Option<Value> {
    let clock = *app.guest_departure_clock.lock().await;
    match clock {
        DepartureClock::Notice { deadline_micros, .. } => Some(notice_payload(app, deadline_micros)),
        _ => None,
    }
}

/// Whether a guest who is told to leave can make an account instead, in the
/// words of the "guest-access-closing" event.
fn registration_now(app: &AppState) -> &'static str {
    let Ok(rule) = crate::api::auth::sign_up_rule(app) else { return "closed" };
    if rule.closed {
        return "closed";
    }
    match crate::api::server_center::raid_mode_active(&app.config.data_dir) {
        Err(_) => "closed",
        Ok(raid) if raid || rule.invite || rule.desktop => "invite",
        Ok(_) => "open",
    }
}

pub fn now_micros() -> i64 {
    chrono::Utc::now().timestamp_micros()
}

/// Read the join setting and move the clock. An unreadable or damaged
/// setting counts as closed.
pub(crate) async fn evaluate_at(app: &AppState, now_micros: i64) -> GuestStanding {
    // Read under the clock, so an older answer never overrules a newer one.
    let mut clock = app.guest_departure_clock.lock().await;
    let closed = match crate::api::auth::guest_admission_refusal(app) {
        Ok(None) => false,
        Ok(Some(_)) => true,
        Err(error) => {
            tracing::error!(%error, "[guest-departure] join setting unreadable; treating guest access as closed");
            true
        }
    };
    if !closed {
        // A save that has not reached the disk yet keeps its choice.
        if matches!(*clock, DepartureClock::Closing { .. }) {
            return GuestStanding::Open;
        }
        let taken_back = matches!(*clock, DepartureClock::Notice { .. });
        *clock = DepartureClock::Open;
        drop(clock);
        if let Some(io) = app.socket_io().filter(|_| taken_back) {
            crate::socketio::emit_to_guests(&io, "guest-access-closing", &json!({ "signOutAt": null })).await;
        }
        return GuestStanding::Open;
    }
    match *clock {
        DepartureClock::Notice { deadline_micros, ends } if now_micros < deadline_micros && Instant::now() < ends => {
            GuestStanding::Notice { deadline_micros }
        }
        DepartureClock::Expired { .. } => GuestStanding::Closed,
        DepartureClock::Closing { minutes } => {
            *clock = DepartureClock::notice(now_micros, minutes);
            GuestStanding::Notice { deadline_micros: now_micros + i64::from(minutes) * 60_000_000 }
        }
        DepartureClock::Unknown | DepartureClock::Open | DepartureClock::Notice { .. } => {
            *clock = DepartureClock::Expired { rows_revoked: false };
            GuestStanding::Closed
        }
    }
}

/// Called after a guest account is created. Marks guest access open, so a
/// later closing signs this guest out. If guest access closed while the
/// account was being made, the next pass revokes guest rows again; the guest
/// route also re-reads the setting itself (`admit_new_guest`).
pub(crate) async fn guest_admitted(app: &AppState) {
    if evaluate_at(app, now_micros()).await == GuestStanding::Closed {
        *app.guest_departure_clock.lock().await = DepartureClock::Expired { rows_revoked: false };
    }
}

/// The guest route's step after the account is made and before any token is
/// minted. Returns the refusal if the guest must not be signed in.
///
/// The join setting is read again here because a closing pass may have
/// listed accounts just before this one was committed and then recorded the
/// closing as done; the clock alone would then leave this guest signed in.
/// Any pass that ran its list after the commit sees this account itself, so
/// the two together leave no gap. An unreadable setting refuses.
#[doc(hidden)]
pub async fn admit_new_guest(app: &AppState, user_id: i64) -> crate::error::Result<Option<&'static str>> {
    guest_admitted(app).await;
    let refusal = match crate::api::auth::guest_admission_refusal(app) {
        Ok(None) => return Ok(None),
        Ok(Some(reason)) => Ok(Some(reason)),
        Err(error) => Err(error),
    };
    if let Err(error) = app.revoke_user(user_id).await {
        // No token is minted either way; the refused account holds none.
        tracing::error!(%error, user_id, "[guest-departure] could not revoke a guest refused at creation");
    }
    refusal
}

/// Is this account one the guest reaper treats as a guest? Same rule as
/// `reap_disconnected_guests_at`: no password hash. Bots are never guests.
pub(crate) fn is_guest_row(user: &wabidb::domain::User) -> bool {
    user.password_hash.is_empty() && !user.is_bot
}

/// Sign every guest out if guest access is closed. Returns the number of guest
/// accounts revoked by this call. Registered accounts and bots are never
/// touched.
#[doc(hidden)]
pub async fn enforce_guest_admission_at(app: &Arc<AppState>, now_micros: i64) -> usize {
    // Nobody joins while the server misses a file, which is no choice against guests: those
    // who have a sign-in go on afterwards. Until then none of them gets in.
    if app.get_blacklist().await.is_some_and(|list| list.only_the_owner_gets_in()) { return 0; }
    match evaluate_at(app, now_micros).await {
        GuestStanding::Open => return 0,
        GuestStanding::Notice { deadline_micros } => {
            // Told again on every pass: what a guest can do next may change.
            if let Some(io) = app.socket_io() {
                crate::socketio::emit_to_guests(&io, "guest-access-closing", &notice_payload(app, deadline_micros)).await;
            }
            return 0;
        }
        GuestStanding::Closed => {}
    }
    let rows_revoked = matches!(
        *app.guest_departure_clock.lock().await,
        DepartureClock::Expired { rows_revoked: true }
    );
    let mut revoked = 0;
    if !rows_revoked {
        match app.wdb.list_users().await {
            Ok(users) => {
                let mut complete = true;
                for user in users.iter().filter(|user| is_guest_row(user)) {
                    match app.revoke_user(user.user_id as i64).await {
                        Ok(()) => revoked += 1,
                        Err(error) => {
                            complete = false;
                            tracing::error!(%error, user_id = user.user_id, "[guest-departure] could not revoke guest sessions");
                        }
                    }
                }
                // Only a complete pass is recorded, and only if guest access
                // did not reopen meanwhile; a failed row is retried next pass.
                let mut clock = app.guest_departure_clock.lock().await;
                if complete && *clock == (DepartureClock::Expired { rows_revoked: false }) {
                    *clock = DepartureClock::Expired { rows_revoked: true };
                }
            }
            Err(error) => {
                tracing::error!(%error, "[guest-departure] list_users failed; guests not signed out this pass");
            }
        }
        if revoked > 0 {
            tracing::info!("[guest-departure] guest access is closed; signed out {revoked} guest account(s)");
        }
    }
    if let Some(io) = app.socket_io() {
        crate::socketio::disconnect_revoked_sockets(&io, &app.config.jwt_secret, &app.revocations).await;
    }
    revoked
}

/// [`enforce_guest_admission_at`] with the wall clock. While a notice runs it
/// also makes sure guests leave at the stated time, not at the next sweep.
pub async fn enforce_guest_admission(app: &Arc<AppState>) -> usize {
    let revoked = enforce_guest_admission_at(app, now_micros()).await;
    let wait = match *app.guest_departure_clock.lock().await {
        DepartureClock::Notice { deadline_micros, ends } => {
            let by_the_clock = Duration::from_micros((deadline_micros - now_micros()).max(0) as u64);
            by_the_clock.min(ends.saturating_duration_since(Instant::now()))
        }
        _ => return revoked,
    };
    // The sweep passes every minute; the last wait before the deadline is ours.
    if wait <= Duration::from_secs(60) {
        let app = Arc::downgrade(app);
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            if let Some(app) = app.upgrade() {
                let operations = app.instance_operations.clone();
                operations.run(async { enforce_guest_admission_at(&app, now_micros()).await; }).await;
            }
        });
    }
    revoked
}
