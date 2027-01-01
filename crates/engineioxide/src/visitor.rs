//! Whose connection this is, and what it takes of the server's memory. Only in Wabi's copy.
//!
//! The server puts a [`Visitor`] into the extensions of the request that opens a connection, and
//! says whose it is after the sign-in. Without one nothing here applies.

use std::{
    io,
    pin::Pin,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, MutexGuard, PoisonError,
    },
    task::{Context, Poll},
};

use bytes::Bytes;
use http::request::Parts;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_util::sync::CancellationToken;

/// What a websocket takes in before somebody signed in on it. That needs a few kilobytes.
const BEFORE_SIGN_IN: usize = 100_000;

/// All connections of one account together.
#[derive(Debug)]
pub struct Account {
    connections: AtomicUsize,
    waiting: AtomicUsize,
    most_waiting: usize,
    id: i64,
    full: fn(i64),
}

impl Account {
    /// `most_waiting`: so many bytes may wait to be sent. The connection that gets above that ends
    /// if more than a hundredth of it is its own, and `full` is called with the `id`.
    pub fn new(most_waiting: usize, id: i64, full: fn(i64)) -> Self {
        Self {
            connections: AtomicUsize::new(0),
            waiting: AtomicUsize::new(0),
            most_waiting,
            id,
            full,
        }
    }

    /// How many connections are open.
    pub fn connections(&self) -> usize {
        self.connections.load(Ordering::Relaxed)
    }

    /// How many bytes wait to be sent.
    pub fn waiting(&self) -> usize {
        self.waiting.load(Ordering::Relaxed)
    }
}

#[derive(Debug, Default)]
enum Who {
    #[default]
    Stranger,
    SignedIn(Arc<Account>),
    Gone,
}

/// Whose connection this is.
#[derive(Clone, Debug, Default)]
pub struct Visitor(Arc<Mutex<Who>>);

impl Visitor {
    pub(crate) fn of(request: &Parts) -> Option<Self> {
        request.extensions.get().cloned()
    }

    fn who(&self) -> MutexGuard<'_, Who> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Somebody signed in. `false`: the account has `most` connections already, or too many bytes
    /// of connections that ended have not gone out yet. Whoever signs in
    /// a second time on one connection counts for the first account.
    pub fn sign_in(&self, account: &Arc<Account>, most: usize) -> bool {
        let mut who = self.who();
        if let Who::Stranger = *who {
            let entered = account.connections.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |open| {
                (open < most && account.waiting() <= account.most_waiting).then_some(open + 1)
            });
            if entered.is_err() {
                return false;
            }
            *who = Who::SignedIn(account.clone());
        }
        true
    }

    pub(crate) fn leave(&self) {
        if let Who::SignedIn(account) = std::mem::replace(&mut *self.who(), Who::Gone) {
            account.connections.fetch_sub(1, Ordering::Relaxed);
        }
    }

    fn is_stranger(&self) -> bool {
        matches!(*self.who(), Who::Stranger)
    }

    fn account(&self) -> Option<Arc<Account>> {
        match &*self.who() {
            Who::SignedIn(account) => Some(account.clone()),
            _ => None,
        }
    }
}

/// What waits in one connection to be sent, or came in and is no whole message yet, counted for its account.
#[derive(Debug, Default)]
pub(crate) struct Queue {
    visitor: Option<Visitor>,
    /// What was counted for the account, and the account: it stays the same when the visitor goes.
    counted: Mutex<Option<(Arc<Account>, usize)>>,
    /// Cancelled when the account has too much waiting.
    pub(crate) over: CancellationToken,
}

impl Queue {
    pub(crate) fn new(visitor: Option<Visitor>) -> Self {
        Self { visitor, counted: Mutex::default(), over: CancellationToken::new() }
    }

    fn counted(&self) -> MutexGuard<'_, Option<(Arc<Account>, usize)>> {
        self.counted.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Call it before the packets go into the channel, so that they are never taken out first.
    pub(crate) fn add(&self, bytes: usize) {
        let Some(visitor) = &self.visitor else { return };
        let mut counted = self.counted();
        if counted.is_none() {
            *counted = visitor.account().map(|account| (account, 0));
        }
        if let Some((account, mine)) = &mut *counted {
            *mine += bytes;
            let all = account.waiting.fetch_add(bytes, Ordering::Relaxed) + bytes;
            // One that holds next to nothing goes on: it would end for what others let wait.
            let much = account.most_waiting / 100;
            if all > account.most_waiting && *mine > much && !self.over.is_cancelled() {
                self.over.cancel();
                (account.full)(account.id);
            }
        }
    }

    pub(crate) fn remove(&self, bytes: usize) {
        if let Some((account, mine)) = &mut *self.counted() {
            // What came before the sign-in was not counted.
            let bytes = bytes.min(*mine);
            *mine -= bytes;
            account.waiting.fetch_sub(bytes, Ordering::Relaxed);
        }
    }
}

/// Bytes that were taken out of the queue and are on their way: they count until this is dropped.
#[derive(Debug)]
pub(crate) struct Leaving(Arc<Queue>, usize);

impl Queue {
    pub(crate) fn leaving(self: &Arc<Self>, bytes: usize) -> Leaving {
        self.add(bytes);
        Leaving(self.clone(), bytes)
    }
    /// The same for the body of an answer: a connection keeps it until all of it is sent.
    pub(crate) fn body(self: &Arc<Self>, body: Bytes) -> Bytes {
        struct Counted(Bytes, #[allow(dead_code)] Leaving);
        impl AsRef<[u8]> for Counted {
            fn as_ref(&self) -> &[u8] {
                &self.0
            }
        }
        let leaving = self.leaving(body.len());
        Bytes::from_owner(Counted(body, leaving))
    }
}

impl Drop for Leaving {
    fn drop(&mut self) {
        self.0.remove(self.1);
    }
}

impl Drop for Queue {
    fn drop(&mut self) {
        self.remove(usize::MAX);
    }
}

/// A websocket's line. It takes in only little until somebody signed in on it, and then what has
/// not become a whole message counts for the account.
pub(crate) struct Line<S> {
    line: S,
    /// `None` once somebody is known.
    stranger: Option<Visitor>,
    taken: usize,
    arriving: Arc<Queue>,
}

impl<S> Line<S> {
    pub(crate) fn new(line: S, visitor: Option<Visitor>, arriving: Arc<Queue>) -> Self {
        Self { line, stranger: visitor, taken: 0, arriving }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Line<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let read = Pin::new(&mut self.line).poll_read(cx, buf);
        let came = buf.filled().len() - before;
        if self.stranger.as_ref().is_some_and(|visitor| !visitor.is_stranger()) {
            self.stranger = None;
        }
        if self.stranger.is_some() {
            self.taken += came;
            if self.taken > BEFORE_SIGN_IN {
                return Poll::Ready(Err(io::Error::other("nobody signed in")));
            }
        } else if came > 0 {
            self.arriving.add(came);
            if self.arriving.over.is_cancelled() {
                return Poll::Ready(Err(io::Error::other("too much is waiting")));
            }
        }
        read
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Line<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.line).poll_write(cx, bytes)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.line).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.line).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt};

    use super::*;

    #[test]
    fn an_account_has_so_many_connections() {
        let account = Arc::new(Account::new(100, 1, |_| ()));
        let visitors: Vec<Visitor> = (0..3).map(|_| Visitor::default()).collect();
        assert!(visitors[0].sign_in(&account, 2) && visitors[1].sign_in(&account, 2));
        assert!(!visitors[2].sign_in(&account, 2));
        assert!(visitors[1].sign_in(&account, 2), "once more on the same one");
        assert_eq!(account.connections(), 2);
        visitors[0].leave();
        visitors[0].leave();
        assert!(visitors[2].sign_in(&account, 2));
        assert_eq!(account.connections(), 2);
        assert!(visitors[0].sign_in(&account, 9) && account.connections() == 2, "it is over");
    }

    #[test]
    fn what_waits_is_counted_for_all_connections_of_an_account() {
        let account = Arc::new(Account::new(100, 1, |_| ()));
        let visitors = [Visitor::default(), Visitor::default()];
        let queues = visitors.clone().map(|visitor| Queue::new(Some(visitor)));
        queues[0].add(1_000);
        assert!(!queues[0].over.is_cancelled() && account.waiting() == 0, "nobody yet");
        for visitor in &visitors {
            assert!(visitor.sign_in(&account, 9));
        }
        queues[0].add(60);
        queues[1].add(40);
        assert!(!queues[1].over.is_cancelled());
        queues[1].add(1);
        assert!(queues[1].over.is_cancelled() && !queues[0].over.is_cancelled());
        let small = Queue::new(Some(visitors[0].clone()));
        small.add(1);
        assert!(!small.over.is_cancelled(), "it holds next to nothing");
        drop(small);
        queues[0].remove(1_000);
        assert_eq!(account.waiting(), 41);
        // Also when the visitor is gone before what waited.
        visitors[1].leave();
        queues[1].remove(1);
        assert_eq!(account.waiting(), 40);
        drop(queues);
        assert_eq!(account.waiting(), 0);
    }

    #[tokio::test]
    async fn bytes_count_until_they_are_sent_and_until_a_message_is_whole() {
        let account = Arc::new(Account::new(100, 1, |_| ()));
        let visitor = Visitor::default();
        assert!(visitor.sign_in(&account, 1));
        let queue = Arc::new(Queue::new(Some(visitor.clone())));
        let body = queue.body(Bytes::from(vec![1; 90]));
        let last = body.slice(80..);
        drop(body);
        assert_eq!((account.waiting(), last.len()), (90, 10), "a piece of it is still on its way");

        let (mut far, near) = duplex(1_000);
        let arriving = Arc::new(Queue::new(Some(visitor)));
        let mut line = Line::new(near, None, arriving.clone());
        far.write_all(&[1; 30]).await.unwrap();
        line.read_exact(&mut [0; 10]).await.unwrap();
        assert_eq!(account.waiting(), 100);
        arriving.remove(usize::MAX);
        assert!(line.read_exact(&mut [0; 20]).await.is_err(), "110 are too many");
        let later = Visitor::default();
        assert!(!later.sign_in(&account, 9));
        drop((last, arriving, line));
        assert_eq!(account.waiting(), 0);
        assert!(later.sign_in(&account, 9));
    }

    #[tokio::test]
    async fn a_stranger_sends_little_and_a_member_anything() {
        for signed_in in [false, true] {
            let visitor = Visitor::default();
            let (mut far, near) = duplex(1_000_000);
            let mut line = Line::new(near, Some(visitor.clone()), Arc::default());
            far.write_all(&vec![1; BEFORE_SIGN_IN]).await.unwrap();
            line.read_exact(&mut vec![0; BEFORE_SIGN_IN]).await.unwrap();
            if signed_in {
                visitor.sign_in(&Arc::new(Account::new(0, 1, |_| ())), 1);
            }
            far.write_all(&[1; 10]).await.unwrap();
            assert_eq!(line.read_exact(&mut [0; 10]).await.is_ok(), signed_in);
        }
    }
}
