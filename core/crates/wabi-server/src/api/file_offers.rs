//! Who may send a person direct file offers (owner's answer to question 25:
//! anybody, friends first, or nobody). A direct file goes from one browser to
//! the other; the server only passes on the invitation, and only when the
//! person it is for accepts it from this sender.
//!
//! `<data_dir>/file_offer_policy.json`. Nothing saved: accepted friends.
//! Unreadable: no offer passes. Nobody but the person changes their choice.

use axum::{
    extract::{rejection::JsonRejection, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use wabidb::projections::friends::FriendState;

use crate::{
    auth_extractor::AuthUser,
    error::{AppError, Result},
    sidecar_store::{SidecarError, SidecarStore},
    state::AppState,
};

pub const FILE: &str = "file_offer_policy.json";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AllowFrom {
    Anybody,
    #[default]
    Friends,
    Nobody,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choices {
    /// Kept as text, so that one word this version does not know (from a newer
    /// one, or a slip) closes one account and not everybody's.
    #[serde(default)]
    users: BTreeMap<u64, String>,
}

/// How long an answer to an offer that was passed on still gets through, and
/// how many offers are remembered. A direct transfer is set up in seconds; a
/// long one may look for a new network path while it runs.
const REMEMBERED: Duration = Duration::from_secs(6 * 60 * 60);
const MOST_REMEMBERED: usize = 10_000;

/// The two accounts of a transfer, the smaller id first, and its id.
type Transfer = (i64, i64, String);

pub struct FileOffers {
    choices: SidecarStore<Choices>,
    /// Offers that were passed on. In memory only.
    passed: Mutex<HashMap<Transfer, Instant>>,
}

fn transfer(one: i64, other: i64, id: &str) -> Transfer {
    (one.min(other), one.max(other), id.to_owned())
}

impl FileOffers {
    pub fn open(data_dir: &str) -> Self {
        Self { choices: SidecarStore::open(data_dir, FILE), passed: Mutex::default() }
    }

    /// For Admin › Rules overview.
    pub fn file_is_damaged(&self) -> bool {
        self.choices.is_damaged()
    }

    /// An offer was passed on: the two may now set up this one transfer.
    pub fn remember(&self, sender: i64, target: i64, id: &str) {
        let mut passed = self.passed.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if passed.len() >= MOST_REMEMBERED {
            passed.retain(|_, since| since.elapsed() < REMEMBERED);
            if passed.len() >= MOST_REMEMBERED {
                if let Some(oldest) = passed.iter().min_by_key(|(_, since)| **since).map(|(key, _)| key.clone()) {
                    passed.remove(&oldest);
                }
            }
        }
        passed.insert(transfer(sender, target, id), Instant::now());
    }

    pub fn was_offered(&self, one: i64, other: i64, id: &str) -> bool {
        self.passed.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&transfer(one, other, id)).is_some_and(|since| since.elapsed() < REMEMBERED)
    }

    pub fn allow_from(&self, user_id: u64) -> std::result::Result<AllowFrom, SidecarError> {
        Ok(match self.choices.get()?.users.get(&user_id).map(String::as_str) {
            None => AllowFrom::default(),
            Some("anybody") => AllowFrom::Anybody,
            Some("friends") => AllowFrom::Friends,
            Some("nobody") => AllowFrom::Nobody,
            Some(other) => {
                tracing::warn!(user_id, choice = other, "unknown file offer choice: nobody");
                AllowFrom::Nobody
            }
        })
    }

    fn set(&self, user_id: u64, choice: AllowFrom) -> std::result::Result<(), SidecarError> {
        let word = match choice {
            AllowFrom::Anybody => "anybody",
            AllowFrom::Friends => "friends",
            AllowFrom::Nobody => "nobody",
        };
        self.choices.update(|choices| {
            choices.users.insert(user_id, word.to_owned());
        })
    }
}

/// May `sender` put a file offer in front of `target`? `Err` when that cannot
/// be told; it does not depend on who the target is, so it says nothing about
/// them. There is no list of blocked people in Wabi yet; it belongs here,
/// before the choice.
pub async fn may_offer(state: &AppState, sender: i64, target: i64) -> std::result::Result<bool, String> {
    // Read first, for every target alike.
    let choice = state.file_offers.allow_from(target.max(0) as u64).map_err(|error| error.to_string())?;
    if sender <= 0 || target <= 0 {
        return Ok(false);
    }
    if sender == target {
        return Ok(true);
    }
    match choice {
        AllowFrom::Anybody => Ok(true),
        AllowFrom::Nobody => Ok(false),
        AllowFrom::Friends => Ok(state.wdb.get_friend_relationship(sender as u64, target as u64).await
            .map_err(|error| error.to_string())?
            .is_some_and(|relationship| relationship.state == FriendState::Friends)),
    }
}

pub fn routes(state: Arc<AppState>) -> Router<Arc<AppState>> {
    Router::new().route("/me", get(read).put(change)).with_state(state)
}

async fn person(state: &AppState, auth: &AuthUser) -> Result<u64> {
    match u64::try_from(auth.user_id) {
        Ok(id) if id > 0 && !auth.is_guest && !auth.is_bot && !state.is_bot_user(id).await => Ok(id),
        _ => Err(AppError::Forbidden("A registered personal account is required".into())),
    }
}

fn unavailable(error: SidecarError) -> Response {
    tracing::error!(%error, "file offer choices");
    (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "The file offer setting could not be read or saved" }))).into_response()
}

async fn read(State(state): State<Arc<AppState>>, auth: AuthUser) -> Result<Response> {
    let id = person(&state, &auth).await?;
    Ok(match state.file_offers.allow_from(id) {
        Ok(choice) => Json(json!({ "allowFrom": choice })).into_response(),
        Err(error) => unavailable(error),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    allow_from: AllowFrom,
}

async fn change(
    State(state): State<Arc<AppState>>,
    auth: AuthUser,
    body: std::result::Result<Json<Change>, JsonRejection>,
) -> Result<Response> {
    let id = person(&state, &auth).await?;
    let Json(body) = body.map_err(|_| AppError::BadRequest("Choose anybody, friends or nobody".into()))?;
    let _credential = auth.admit_current(&state).await?;
    Ok(match state.file_offers.set(id, body.allow_from) {
        Ok(()) => Json(json!({ "allowFrom": body.allow_from })).into_response(),
        Err(error) => unavailable(error),
    })
}
