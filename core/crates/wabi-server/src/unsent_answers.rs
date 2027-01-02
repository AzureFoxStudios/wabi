//! What the answers to one account take in memory until they are sent: 32 MB at most. When a newer
//! one goes above that, the oldest is cut off: by then its reader has a new line or left long ago.
//! Nobody has to wait or is refused for it, and somebody on a bad line keeps what is on its way.
//!
//! Files that are read piece by piece while they are sent take no memory and are not held here.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard, PoisonError, Weak},
};

use axum::{
    body::{Body, Bytes, HttpBody},
    http::{header::CONTENT_LENGTH, StatusCode},
    response::{IntoResponse, Response},
};
use futures::StreamExt;
use http_body_util::BodyExt;

const MOST: usize = 32 * 1024 * 1024;
/// Shorter ones are not worth counting.
const LARGE: u64 = 64 * 1024;
const PIECE: usize = 64 * 1024;

type Left = Mutex<State>;

enum State {
    /// What is left of an answer, and what all of it takes: that stays in memory until the last piece.
    Unsent(Bytes, usize),
    Sent,
    CutOff,
}

impl State {
    fn takes(&self) -> usize {
        if let Self::Unsent(_, whole) = self { *whole } else { 0 }
    }
}

#[derive(Default)]
pub struct UnsentAnswers(Mutex<HashMap<i64, VecDeque<Weak<Left>>>>);

fn locked<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(PoisonError::into_inner)
}

impl UnsentAnswers {
    pub async fn hold(&self, account: i64, response: Response) -> Response {
        // Only what lies in memory whole knows its size.
        if response.body().size_hint().exact().is_none_or(|bytes| bytes < LARGE) {
            return response;
        }
        let (mut parts, body) = response.into_parts();
        let Ok(body) = body.collect().await else { return StatusCode::INTERNAL_SERVER_ERROR.into_response() };
        let bytes = body.to_bytes();
        // So one that was cut off does not look like a whole one.
        parts.headers.insert(CONTENT_LENGTH, bytes.len().into());
        Response::from_parts(parts, pieces(self.answer(account, bytes, MOST)))
    }

    fn answer(&self, account: i64, bytes: Bytes, most: usize) -> Arc<Left> {
        let whole = bytes.len();
        let left = Arc::new(Mutex::new(State::Unsent(bytes, whole)));
        let mut accounts = locked(&self.0);
        accounts.entry(account).or_default().push_back(Arc::downgrade(&left));
        accounts.retain(|_, answers| {
            answers.retain(|answer| answer.strong_count() > 0);
            !answers.is_empty()
        });
        if let Some(answers) = accounts.get_mut(&account) {
            let mut sum: usize = answers.iter().filter_map(Weak::upgrade).map(|left| locked(&left).takes()).sum();
            while sum > most && answers.len() > 1 {
                let Some(oldest) = answers.pop_front() else { break };
                if let Some(left) = oldest.upgrade() {
                    let mut left = locked(&left);
                    if left.takes() > 0 {
                        sum -= left.takes();
                        *left = State::CutOff;
                        crate::limit_log::reached("answers that wait to be sent", Some(account));
                    }
                }
            }
        }
        left
    }
}

fn pieces(left: Arc<Left>) -> Body {
    let pieces = futures::stream::unfold(left, |left| async move {
        let piece = {
            let mut state = locked(&left);
            let State::Unsent(bytes, _) = &mut *state else {
                let cut_off = matches!(*state, State::CutOff);
                drop(state);
                return cut_off.then(|| (Err(std::io::Error::other("newer answers took the place of this one")), left));
            };
            // A copy: a piece that waits in the connection would keep all of the answer.
            let piece = Bytes::copy_from_slice(&bytes.split_to(PIECE.min(bytes.len())));
            if bytes.is_empty() {
                *state = State::Sent;
            }
            piece
        };
        Some((Ok(piece), left))
    });
    // Packing (gzip) asks once more after the last piece. `unfold` alone panics then, and the line breaks.
    Body::from_stream(pieces.fuse())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn an_answer_arrives_whole() {
        let answers = UnsentAnswers::default();
        let text = format!("[{}1]", "1,".repeat(500_000));
        let answer = answers.hold(1, text.clone().into_response()).await;
        assert_eq!(answer.headers()[CONTENT_LENGTH], text.len().to_string());
        assert_eq!(locked(&answers.0).len(), 1);
        assert_eq!(answer.into_body().collect().await.unwrap().to_bytes(), text);
        // What is short and what comes from a file piece by piece stay as they are.
        let pieces = futures::stream::iter([std::io::Result::Ok(text)]);
        for other in ["[]".into_response(), Body::from_stream(pieces).into_response()] {
            answers.hold(2, other).await;
        }
        assert!(!locked(&answers.0).contains_key(&2));
    }

    #[tokio::test]
    async fn the_oldest_gives_way_and_nobody_else_notices() {
        let answers = UnsentAnswers::default();
        let some = || Bytes::from(vec![b'a'; 1_000_000]);
        let bens = answers.answer(2, some(), 3_000_000);
        let mut annas: Vec<_> = (0..3).map(|_| answers.answer(1, some(), 3_000_000)).collect();
        let mut first = pieces(annas[0].clone());
        // One that is on its way counts whole until its last piece, because it takes the memory whole.
        for _ in 0..8 {
            assert!(first.frame().await.unwrap().is_ok());
        }
        assert!(annas.iter().all(|left| locked(left).takes() > 0));
        annas.push(answers.answer(1, some(), 3_000_000));
        assert!(first.collect().await.is_err());
        let whole: Vec<bool> = futures::future::join_all(annas.drain(..).map(|left| async { pieces(left).collect().await.is_ok() })).await;
        assert_eq!(whole, [false, true, true, true]);
        assert_eq!(pieces(bens).collect().await.unwrap().to_bytes().len(), 1_000_000);
        // A single one of any size goes, and what is done is forgotten.
        let large = answers.answer(3, Bytes::from(vec![b'a'; 5_000_000]), 3_000_000);
        assert_eq!(locked(&answers.0).len(), 1);
        assert_eq!(pieces(large).collect().await.unwrap().to_bytes().len(), 5_000_000);
    }
}
