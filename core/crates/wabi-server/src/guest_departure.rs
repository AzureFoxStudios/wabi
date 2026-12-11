//! Signing guests out when guest access closes (owner's answer to question 2).
//!
//! Guest access closes when the guest switch is off, the join mode is invite
//! or closed, raid mode is on, the server is desktop-hosted, or the join
//! setting cannot be read (the strict side). While closed, every guest account
//! is signed out: its tokens are revoked durably through the existing
//! per-account revocation (`AppState::revoke_user`), its sockets are cut with
//! the existing "auth-revoked" event, and its refresh is refused.
//!
//! The clock below lives in memory only. After a restart it is `Unknown`, so a
//! server that comes back while closed signs its guests out at once.

use std::sync::Arc;

use wabidb::engine::wabi_store::WabiStore;

use crate::state::AppState;

/// Where guest access stood the last time it was looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DepartureClock {
    /// Not looked at since this process started.
    Unknown,
    /// Guests admitted.
    Open,
    /// Closed with a grace time: guests are told and keep their session until
    /// `deadline_micros`. Nothing sets this yet; the closing choice does.
    Notice { deadline_micros: i64 },
    /// Closed and past any grace time. `rows_revoked` records that this
    /// process already revoked every guest account for this closing.
    Expired { rows_revoked: bool },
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

pub fn now_micros() -> i64 {
    chrono::Utc::now().timestamp_micros()
}

/// Read the join setting and move the clock. An unreadable or damaged
/// setting counts as closed.
pub(crate) async fn evaluate_at(app: &AppState, now_micros: i64) -> GuestStanding {
    let closed = match crate::api::auth::guest_admission_refusal(app) {
        Ok(None) => false,
        Ok(Some(_)) => true,
        Err(error) => {
            tracing::error!(%error, "[guest-departure] join setting unreadable; treating guest access as closed");
            true
        }
    };
    let mut clock = app.guest_departure_clock.lock().await;
    if !closed {
        *clock = DepartureClock::Open;
        return GuestStanding::Open;
    }
    match *clock {
        DepartureClock::Notice { deadline_micros } if now_micros < deadline_micros => {
            GuestStanding::Notice { deadline_micros }
        }
        DepartureClock::Expired { .. } => GuestStanding::Closed,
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
fn is_guest_row(user: &wabidb::domain::User) -> bool {
    user.password_hash.is_empty() && !user.is_bot
}

/// Sign every guest out if guest access is closed. Returns the number of guest
/// accounts revoked by this call. Registered accounts and bots are never
/// touched.
#[doc(hidden)]
pub async fn enforce_guest_admission_at(app: &Arc<AppState>, now_micros: i64) -> usize {
    if evaluate_at(app, now_micros).await != GuestStanding::Closed {
        return 0;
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

/// [`enforce_guest_admission_at`] with the wall clock.
pub async fn enforce_guest_admission(app: &Arc<AppState>) -> usize {
    enforce_guest_admission_at(app, now_micros()).await
}
