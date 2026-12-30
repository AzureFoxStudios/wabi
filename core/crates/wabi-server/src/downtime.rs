//! The word that this server goes down for an update soon, and when to look again.
//!
//! The owner gives it in the app (`api/downtime.rs`), whoever runs the machine at the
//! operator door (`scripts/going-down.sh`). People get it over their open connection
//! (`socketio/downtime.rs`), an AI with the answer to its next call.
//!
//! In memory only: the restart it announces takes it away. If no restart comes, it ends
//! by itself at the time it named.

use axum::{extract::State, http::HeaderValue, response::Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::{Arc, PoisonError, RwLock, RwLockReadGuard};

use crate::state::AppState;

/// On every answer of `/api` while the notice stands, with the words of `Notice::words`.
pub const HEADER: &str = "x-wabi-notice";
/// The same words in an answer to an AI. A field and not a second text: programs that work
/// for an AI read the whole answer as one piece of JSON.
pub const FIELD: &str = "serverNotice";

const MINUTE: i64 = 60_000;
/// A notice is for the last hour. What comes later than that belongs in an announcement.
const LONGEST_LEAD: i64 = 3_600;
const SHORTEST_GAP: i64 = 10;
const LONGEST_GAP: i64 = 4 * 3_600;

/// What the owner or the machine asks for.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    /// The server stops so many seconds from now.
    in_seconds: i64,
    /// It is surely back so many seconds after that.
    for_seconds: i64,
}

pub const WRONG_PLAN: &str = "Say when: inSeconds from 0 to 3600, and forSeconds from 10 to 14400.";

/// Times in milliseconds since 1970.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Notice {
    starts_at: i64,
    /// A full minute, so that every clock and every sentence names the same time.
    back_by: i64,
}

impl Notice {
    fn new(plan: Plan, now: i64) -> Option<Self> {
        if !(0..=LONGEST_LEAD).contains(&plan.in_seconds) || !(SHORTEST_GAP..=LONGEST_GAP).contains(&plan.for_seconds) {
            return None;
        }
        let starts_at = now + plan.in_seconds * 1_000;
        let back = starts_at + plan.for_seconds * 1_000;
        Some(Self { starts_at, back_by: (back + MINUTE - 1).div_euclid(MINUTE) * MINUTE })
    }

    /// For an app. Its clock can be wrong, so it gets the server's as well.
    fn view(&self, now: i64) -> Value {
        json!({ "startsAt": self.starts_at, "backBy": self.back_by, "now": now })
    }

    /// For an AI, which may have no clock. Only the two times go into it: words that somebody
    /// could type here would reach every AI as if the server had said them.
    fn words(&self, now: i64) -> String {
        let clock = |at: i64| chrono::DateTime::from_timestamp_millis(at).map(|at| at.format("%H:%M UTC").to_string()).unwrap_or_default();
        let minutes = |at: i64| match (at - now + MINUTE / 2).div_euclid(MINUTE) {
            ..=1 => "about a minute".to_owned(),
            many => format!("about {many} minutes"),
        };
        let when = if self.starts_at <= now { "any moment now".to_owned() } else { format!("in {}", minutes(self.starts_at)) };
        format!(
            "This Wabi server goes down for an update {when} ({}) and is back by {}, {} from now. Finish or save what you are writing and start nothing long. If a call fails after that, wait and try again from {}. Before you send a write again, read whether it is already there.",
            clock(self.starts_at), clock(self.back_by), minutes(self.back_by), clock(self.back_by),
        )
    }
}

#[derive(Default)]
pub struct Downtime(RwLock<Option<Notice>>);

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Downtime {
    /// `None` for a plan outside the limits; the notice that stood before then still stands.
    pub(crate) fn plan(&self, plan: Plan) -> Option<Value> {
        let now = now();
        let notice = Notice::new(plan, now)?;
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = Some(notice);
        Some(notice.view(now))
    }

    pub(crate) fn call_off(&self) {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = None;
    }

    /// For somebody who sends it on: it cannot change while they hold this.
    pub(crate) fn held(&self) -> Held<'_> {
        Held(self.0.read().unwrap_or_else(PoisonError::into_inner))
    }

    /// What an AI is told, if anything.
    pub fn words(&self) -> Option<String> {
        let now = now();
        self.held().standing(now).map(|notice| notice.words(now))
    }
}

pub(crate) struct Held<'a>(RwLockReadGuard<'a, Option<Notice>>);

impl Held<'_> {
    fn standing(&self, now: i64) -> Option<Notice> {
        (*self.0).filter(|notice| now < notice.back_by)
    }

    /// For an app; `null` when no notice stands.
    pub(crate) fn view(&self) -> Value {
        let now = now();
        self.standing(now).map_or(Value::Null, |notice| notice.view(now))
    }
}

/// Puts the words into an answer to an AI: beside the result, or after what went wrong.
pub(crate) fn tell(words: Option<String>, answer: &mut Result<Value, String>) {
    let Some(words) = words else { return };
    match answer {
        Ok(Value::Object(parts)) => {
            parts.insert(FIELD.into(), words.into());
        }
        Ok(_) => {}
        Err(why) => *why = format!("{why}\n\n{words}"),
    }
}

/// For bots and helpers that use the API itself.
pub(crate) async fn header(State(state): State<Arc<AppState>>, mut response: Response) -> Response {
    if let Some(words) = state.downtime.words().and_then(|words| HeaderValue::from_str(&words).ok()) {
        response.headers_mut().insert(HEADER, words);
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-29 07:00:10 UTC.
    const NOW: i64 = 1_798_527_610_000;

    fn notice(in_seconds: i64, for_seconds: i64) -> Option<Notice> {
        Notice::new(Plan { in_seconds, for_seconds }, NOW)
    }

    #[test]
    fn back_by_is_a_full_minute_and_never_too_early() {
        for (wait, gap) in [(0, 10), (120, 60), (50, 60), (3_600, 14_400)] {
            let made = notice(wait, gap).unwrap();
            assert_eq!(made.back_by % MINUTE, 0);
            let promised = NOW + (wait + gap) * 1_000;
            assert!((promised..promised + MINUTE).contains(&made.back_by), "{wait} {gap}");
        }
    }

    #[test]
    fn a_plan_outside_the_limits_is_refused() {
        for (wait, gap) in [(-1, 60), (3_601, 60), (0, 9), (0, 14_401), (i64::MAX, i64::MAX)] {
            assert_eq!(notice(wait, gap), None, "{wait} {gap}");
        }
    }

    #[test]
    fn an_ai_hears_both_times_and_how_long_that_is() {
        let words = notice(170, 120).unwrap().words(NOW);
        assert!(words.starts_with("This Wabi server goes down for an update in about 3 minutes (07:03 UTC) and is back by 07:05 UTC, about 5 minutes from now."), "{words}");
        assert!(HeaderValue::from_str(&words).is_ok(), "it fits in a header");
        let words = notice(0, 60).unwrap().words(NOW + 5_000);
        assert!(words.contains("any moment now"), "{words}");
    }

    #[test]
    fn it_ends_at_the_time_it_named() {
        let downtime = Downtime(RwLock::new(notice(60, 60)));
        let back_by = notice(60, 60).unwrap().back_by;
        assert!(downtime.held().standing(back_by - 1).is_some());
        assert!(downtime.held().standing(back_by).is_none());
    }

    #[test]
    fn a_result_stays_one_piece_of_json() {
        let mut good = Ok(json!({"items": []}));
        tell(Some("Going down".into()), &mut good);
        assert_eq!(good, Ok(json!({"items": [], FIELD: "Going down"})));
        let mut bad = Err("No such card.".to_owned());
        tell(Some("Going down".into()), &mut bad);
        assert_eq!(bad, Err("No such card.\n\nGoing down".to_owned()));
        let mut quiet = Ok(json!({}));
        tell(None, &mut quiet);
        assert_eq!(quiet, Ok(json!({})));
    }
}
