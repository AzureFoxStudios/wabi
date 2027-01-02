//! How fast one account may send live events (Socket.IO).
//!
//! The rate limit of ordinary requests is per address and never sees an event,
//! because the live connection answers before it. Here every account has one
//! budget for all its connections, in two lanes:
//!
//! - **Work** (a message, a saved board, a delete, everything that is not below)
//!   is never dropped for being too fast. It waits its turn, in the order it came;
//!   messages also end in that order. Only when far more is waiting than anybody
//!   writes (`WAITING`, `WAITING_BYTES`) is the next one refused, and the sender is
//!   told which one, so that the app keeps it.
//! - **Live** (what moves on a board, a cursor, who is typing) never waits and never
//!   holds up work. Too much of it is left out: the next one, or the saved board,
//!   takes its place.
//!
//! The wait comes before an event takes any lock, so it holds up nobody else.
//! Sound and picture of a call (`wabidb-media`) have their own, larger budget
//! (`socketio/call_security.rs`).

use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex, PoisonError,
    },
    time::Duration,
};
use tokio::{sync::oneshot, time::Instant};

/// Points that come back in a second, and the most that are saved up.
const WORK: (f64, f64) = (100.0, 600.0);
const LIVE: (f64, f64) = (400.0, 800.0);
/// What may wait of one account: events, and what they hold in memory. A saved
/// board may have 2 MB.
const WAITING: usize = 5_000;
const WAITING_BYTES: usize = 16 * 1024 * 1024;
/// And of everybody together.
const WAITING_BYTES_OF_ALL: usize = 256 * 1024 * 1024;
/// Not taken from an account by the others: this much, or one event of any size.
/// Otherwise a few accounts that keep the common queue full stop everybody's messages.
const OWN_SHARE: usize = 256 * 1024;
static BYTES_OF_ALL: AtomicUsize = AtomicUsize::new(0);
/// So much of an answer costs one point.
const ANSWER_BYTES_A_POINT: f64 = 64.0 * 1024.0;
/// One answer costs no more than this: whoever opens a page of long messages can write again soon.
const MOST_OF_AN_ANSWER: f64 = 400.0;

/// What a second costs in which the server looks for something: twice what comes back in one.
const POINTS_A_SECOND_OF_WORK: f64 = 2.0 * WORK.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Kind {
    /// Most events.
    Ordinary,
    /// Changes what others see at once.
    Told,
    /// A message: as `Told`, and one after the other.
    Message,
    /// Reads old messages or a whole board, one after the other. How long the answer is
    /// counts too (`EventBudget::answered`). Nobody needs it once the connection is gone.
    History,
    /// Everything the app shows at the start.
    Start,
    /// Moving things, cursors, typing.
    Live,
    /// Has a budget of its own.
    Media,
}

impl Kind {
    fn cost(self, bytes: usize) -> f64 {
        match self {
            Kind::Ordinary => 1.0,
            Kind::Message => 2.0,
            Kind::History => 3.0,
            Kind::Told => 4.0,
            Kind::Start => 30.0,
            Kind::Live => 1.0 + bytes as f64 / 8192.0,
            Kind::Media => 0.0,
        }
    }

    /// Whether it is of no use once the connection is gone. Work is done all the same:
    /// people close the app right after they wrote something.
    pub(crate) fn only_answers(self) -> bool {
        matches!(self, Kind::History | Kind::Start | Kind::Live)
    }
}

pub(crate) trait Weight {
    fn bytes(&self) -> usize;
    fn field(&self, _name: &str) -> Option<&str> {
        None
    }
}
impl Weight for Value {
    fn bytes(&self) -> usize {
        // What a parsed value takes, roughly.
        match self {
            Value::String(text) => 32 + text.len(),
            Value::Array(items) => 32 + items.iter().map(Weight::bytes).sum::<usize>(),
            Value::Object(fields) => 32 + fields.iter().map(|(name, value)| 48 + name.len() + value.bytes()).sum::<usize>(),
            _ => 32,
        }
    }
    fn field(&self, name: &str) -> Option<&str> {
        self.get(name)?.as_str().filter(|id| id.len() <= 200)
    }
}
/// An event that carries nothing.
impl Weight for () {
    fn bytes(&self) -> usize {
        32
    }
}
impl Weight for String {
    fn bytes(&self) -> usize {
        32 + self.len()
    }
}

/// One event as it comes in.
pub(crate) struct Event {
    pub(crate) kind: Kind,
    name: &'static str,
    pub(crate) bytes: usize,
    ids: Map<String, Value>,
}

impl Event {
    pub(crate) fn new(kind: Kind, name: &'static str, data: &impl Weight) -> Self {
        let bytes = data.bytes();
        let ids = ["channelId", "clientMessageId", "messageId", "boardId", "requestId", "saveId"].into_iter()
            .filter(|_| !matches!(kind, Kind::Live | Kind::Media) || name == "whiteboard:patch")
            .filter_map(|id| Some((id.to_owned(), json!(data.field(id)?))))
            .collect();
        Self { kind, name, bytes, ids }
    }

    /// What the sender hears when it was refused: always `rate-limited`, and the
    /// answer the app already understands for a message or a saved board.
    pub(crate) fn refusals(&self) -> Vec<(&'static str, Value)> {
        const TEXT: &str = "Too much was sent at once. This one was not done. Try again in a moment.";
        let with = |more: Value| {
            let mut answer = self.ids.clone();
            answer.extend(more.as_object().cloned().unwrap_or_default());
            Value::Object(answer)
        };
        let mut answers = vec![("rate-limited", with(json!({ "event": self.name, "error": TEXT })))];
        match self.name {
            "message" => answers.push(("message-error", with(json!({ "code": "rate_limited", "outcome": "rejected", "error": TEXT })))),
            "whiteboard:snapshot" | "whiteboard:save" => answers.push(("whiteboard:error", with(json!({ "code": "RATE_LIMITED", "message": TEXT })))),
            _ => {}
        }
        answers
    }

    /// What the sender hears when it was left out: only for a change on a board. An older app does not listen for it.
    pub(crate) fn left_out(&self) -> Option<(&'static str, Value)> {
        (self.name == "whiteboard:patch").then(|| ("whiteboard:left-out", Value::Object(self.ids.clone())))
    }
}

type Line = Mutex<Option<oneshot::Receiver<()>>>;

pub(crate) struct EventBudget {
    work: tokio::sync::Mutex<(f64, Instant)>,
    live: Mutex<(f64, Instant)>,
    waiting: Mutex<(usize, usize)>,
    /// What answers cost since the last turn.
    owed: Mutex<f64>,
    /// The last one in line for a turn, and the last message and the last page of old
    /// ones or board that is being done.
    turns: Line,
    messages: Line,
    pages: Line,
}

fn refilled((points, since): (f64, Instant), (rate, most): (f64, f64)) -> f64 {
    (points + since.elapsed().as_secs_f64() * rate).min(most)
}

fn step_in_line(line: &Line) -> (Option<oneshot::Receiver<()>>, oneshot::Sender<()>) {
    let (done, wait) = oneshot::channel();
    (line.lock().unwrap_or_else(PoisonError::into_inner).replace(wait), done)
}

/// What an event that waits takes up.
struct Place(Arc<EventBudget>, usize);
impl Drop for Place {
    fn drop(&mut self) {
        let mut waiting = self.0.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        waiting.0 -= 1;
        waiting.1 -= self.1;
        BYTES_OF_ALL.fetch_sub(self.1, Ordering::Relaxed);
    }
}

pub(crate) enum Entry {
    Goes(Option<Ticket>),
    LeftOut,
    Refused,
}

pub(crate) struct Ticket {
    place: Place,
    cost: f64,
    turn: (Option<oneshot::Receiver<()>>, oneshot::Sender<()>),
    /// Its place among the messages or the pages.
    alone: Option<(Option<oneshot::Receiver<()>>, oneshot::Sender<()>)>,
    page: bool,
}

impl EventBudget {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            work: tokio::sync::Mutex::new((WORK.1, now)),
            live: Mutex::new((LIVE.1, now)),
            waiting: Mutex::default(),
            turns: Line::default(),
            owed: Mutex::default(),
            messages: Line::default(),
            pages: Line::default(),
        }
    }

    /// Called while the connection is being read, so tickets have the order in which
    /// the events came.
    pub(crate) fn enter(self: &Arc<Self>, event: &Event) -> Entry {
        let cost = event.kind.cost(event.bytes);
        match event.kind {
            Kind::Media => return Entry::Goes(None),
            Kind::Live => {
                let mut live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
                let points = refilled(*live, LIVE);
                if points < cost {
                    return Entry::LeftOut;
                }
                *live = (points - cost, Instant::now());
                return Entry::Goes(None);
            }
            _ => {}
        }
        {
            let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
            let of_all = BYTES_OF_ALL.fetch_add(event.bytes, Ordering::Relaxed);
            let own_share = waiting.0 == 0 || waiting.1 + event.bytes <= OWN_SHARE;
            if waiting.0 >= WAITING || waiting.1 + event.bytes > WAITING_BYTES || (!own_share && of_all + event.bytes > WAITING_BYTES_OF_ALL) {
                BYTES_OF_ALL.fetch_sub(event.bytes, Ordering::Relaxed);
                return Entry::Refused;
            }
            waiting.0 += 1;
            waiting.1 += event.bytes;
        }
        Entry::Goes(Some(Ticket {
            place: Place(self.clone(), event.bytes),
            cost,
            turn: step_in_line(&self.turns),
            alone: match event.kind {
                Kind::Message => Some(step_in_line(&self.messages)),
                Kind::History => Some(step_in_line(&self.pages)),
                _ => None,
            },
            page: event.kind == Kind::History,
        }))
    }

    /// A page of this size was sent. The next work of this account waits for it.
    pub(crate) fn answered(&self, bytes: usize) {
        *self.owed.lock().unwrap_or_else(PoisonError::into_inner) += (bytes as f64 / ANSWER_BYTES_A_POINT).min(MOST_OF_AN_ANSWER);
    }

    /// The server looked so long for an answer.
    pub(crate) fn worked(&self, time: Duration) {
        *self.owed.lock().unwrap_or_else(PoisonError::into_inner) += time.as_secs_f64() * POINTS_A_SECOND_OF_WORK;
    }

    /// Wait until there are points for this and for the answers that were sent.
    async fn pay(&self, cost: f64) {
        let mut work = self.work.lock().await;
        let owed = std::mem::take(&mut *self.owed.lock().unwrap_or_else(PoisonError::into_inner));
        let points = refilled(*work, WORK) - owed;
        *work = (points, Instant::now());
        if points < cost {
            tokio::time::sleep(Duration::from_secs_f64((cost - points) / WORK.0)).await;
        }
        *work = (refilled(*work, WORK).max(cost) - cost, Instant::now());
    }

    fn at_rest(&self) -> bool {
        *self.owed.lock().unwrap_or_else(PoisonError::into_inner) <= 0.0
            && self.work.try_lock().is_ok_and(|work| refilled(*work, WORK) >= WORK.1)
            && refilled(*self.live.lock().unwrap_or_else(PoisonError::into_inner), LIVE) >= LIVE.1
    }
}

impl Ticket {
    /// Wait for the turn. Keep what comes back until the event is done: the next
    /// message of this account starts after it.
    pub(crate) async fn turn(self) -> impl Send {
        let Self { place, cost, turn: (before, next), alone, page } = self;
        // An error means that whoever stood before is gone.
        if let Some(before) = before {
            let _ = before.await;
        }
        place.0.pay(cost).await;
        drop(next);
        let done = match alone {
            Some((before, done)) => {
                if let Some(before) = before {
                    let _ = before.await;
                }
                if page {
                    // The one before was answered after this one had its turn.
                    place.0.pay(0.0).await;
                }
                Some(done)
            }
            None => None,
        };
        drop(place);
        done
    }
}

/// The budgets of the accounts that were connected lately. A new connection does
/// not bring a full one: an old one stays until it is full again.
#[derive(Clone, Default)]
pub struct EventBudgets(Arc<Mutex<HashMap<i64, Arc<EventBudget>>>>);

impl EventBudgets {
    pub(crate) fn of(&self, account: i64) -> Arc<EventBudget> {
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if !all.contains_key(&account) {
            all.retain(|_, budget| Arc::strong_count(budget) > 1 || !budget.at_rest());
        }
        all.entry(account).or_insert_with(|| Arc::new(EventBudget::new())).clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn take(budget: &Arc<EventBudget>, kind: Kind) -> bool {
        match budget.enter(&Event::new(kind, "test", &json!({}))) {
            Entry::Goes(Some(ticket)) => { ticket.turn().await; true }
            Entry::Goes(None) => true,
            _ => false,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn work_waits_its_turn_and_live_never_holds_it_up() {
        let budget = EventBudgets::default().of(7);
        let began = Instant::now();
        for _ in 0..600 {
            assert!(take(&budget, Kind::Ordinary).await);
        }
        assert!(began.elapsed() < Duration::from_millis(100), "ordinary use waited");
        for _ in 0..100 {
            assert!(take(&budget, Kind::Ordinary).await);
        }
        assert!(began.elapsed() >= Duration::from_millis(900), "nobody waited: {:?}", began.elapsed());
        tokio::time::sleep(Duration::from_secs(10)).await;
        let mut passed = 0;
        for _ in 0..5000 {
            passed += usize::from(take(&budget, Kind::Live).await);
        }
        // Each costs one point and a little for its size.
        assert!((750..=800).contains(&passed), "{passed} passed");
        let began = Instant::now();
        assert!(take(&budget, Kind::Told).await);
        assert_eq!(began.elapsed(), Duration::ZERO, "a save waited for what moves");
    }

    #[tokio::test(start_paused = true)]
    async fn old_messages_come_one_page_after_the_other_and_long_ones_cost_more() {
        let budget = EventBudgets::default().of(7);
        let page = || match budget.enter(&Event::new(Kind::History, "load-history", &json!({}))) {
            Entry::Goes(Some(ticket)) => ticket.turn(),
            _ => panic!("refused"),
        };
        let (first, second) = (page(), page());
        let first = first.await;
        let mut second = std::pin::pin!(second);
        assert!(tokio::time::timeout(Duration::from_secs(5), &mut second).await.is_err(), "two pages at once");
        // Other work goes on meanwhile.
        assert!(take(&budget, Kind::Message).await);
        budget.answered(50 * 1024);
        drop(first);
        drop(second.await);

        let began = Instant::now();
        for _ in 0..100 {
            drop(page().await);
            budget.answered(50 * 1024);
        }
        assert_eq!(began.elapsed(), Duration::ZERO, "usual pages waited");
        tokio::time::sleep(Duration::from_secs(10)).await;
        let began = Instant::now();
        for _ in 0..30 {
            drop(page().await);
            budget.answered(6 * 1024 * 1024);
        }
        assert!(began.elapsed() > Duration::from_secs(20), "{:?}", began.elapsed());

        // Asked for all at once they cost the same.
        tokio::time::sleep(Duration::from_secs(60)).await;
        let began = Instant::now();
        let mut pages = tokio::task::JoinSet::new();
        for page in (0..30).map(|_| page()) {
            let budget = budget.clone();
            pages.spawn(async move {
                let _page = page.await;
                tokio::time::sleep(Duration::from_millis(100)).await;
                budget.answered(6 * 1024 * 1024);
            });
        }
        pages.join_all().await;
        assert!(began.elapsed() > Duration::from_secs(20), "{:?}", began.elapsed());

        // One very long page does not keep this person from writing for long.
        tokio::time::sleep(Duration::from_secs(60)).await;
        drop(page().await);
        budget.answered(200 * 1024 * 1024);
        let began = Instant::now();
        assert!(take(&budget, Kind::Message).await);
        assert!(began.elapsed() < Duration::from_secs(5), "{:?}", began.elapsed());
    }

    #[tokio::test(start_paused = true)]
    async fn connecting_again_brings_no_full_bucket_and_others_have_their_own() {
        let budgets = EventBudgets::default();
        for _ in 0..20 {
            assert!(take(&budgets.of(7), Kind::Start).await);
        }
        let _other = budgets.of(8);
        let began = Instant::now();
        take(&budgets.of(7), Kind::Start).await;
        assert!(began.elapsed() >= Duration::from_millis(250));
        let began = Instant::now();
        take(&budgets.of(8), Kind::Start).await;
        assert_eq!(began.elapsed(), Duration::ZERO);
        tokio::time::sleep(Duration::from_secs(10)).await;
        budgets.of(9);
        assert!(!budgets.0.lock().unwrap().contains_key(&7), "a full bucket nobody uses is kept");
    }

    #[tokio::test(start_paused = true)]
    async fn what_waits_has_an_end_in_number_and_in_bytes_and_gives_its_place_back() {
        let budget = EventBudgets::default().of(7);
        let small = Event::new(Kind::Ordinary, "typing-like", &json!({}));
        let waiting: Vec<_> = (0..WAITING).map(|_| budget.enter(&small)).collect();
        assert!(waiting.iter().all(|entry| matches!(entry, Entry::Goes(Some(_)))));
        assert!(matches!(budget.enter(&small), Entry::Refused));
        drop(waiting);
        assert_eq!(*budget.waiting.lock().unwrap(), (0, 0));
        let board = json!({"boardId": "channel:a", "document": "x".repeat(2 * 1024 * 1024)});
        let save = Event::new(Kind::Told, "whiteboard:snapshot", &board);
        let mut kept = vec![];
        while let Entry::Goes(Some(ticket)) = budget.enter(&save) {
            kept.push(ticket);
        }
        assert_eq!(kept.len(), 7, "16 MB hold seven boards of a little over 2 MB");
        let told = save.refusals();
        assert_eq!(told[1].0, "whiteboard:error");
        assert_eq!((&told[1].1["boardId"], &told[1].1["code"]), (&json!("channel:a"), &json!("RATE_LIMITED")));
        assert!(!told[0].1.to_string().contains("xxx"));
        // One that says only what changed names itself, so the app knows which of its saves it was.
        let change = Event::new(Kind::Told, "whiteboard:save", &json!({"boardId": "channel:a", "saveId": "s1", "change": {}}));
        let told = change.refusals();
        assert_eq!((told[1].0, &told[1].1["saveId"], &told[1].1["code"]), ("whiteboard:error", &json!("s1"), &json!("RATE_LIMITED")));
        assert_eq!(Event::new(Kind::Live, "whiteboard:patch", &json!({"boardId": "channel:a", "patch": {}})).left_out(), Some(("whiteboard:left-out", json!({"boardId": "channel:a"}))));
        assert_eq!(Event::new(Kind::Live, "whiteboard:cursor", &json!({"boardId": "channel:a"})).left_out(), None);
        kept.remove(0).turn().await;
        assert!(matches!(budget.enter(&save), Entry::Goes(Some(_))));

        // A few accounts fill what everybody together may keep waiting. Somebody else still
        // writes, and saves a board. In this test, because the count is of the whole process.
        drop(kept);
        let budgets = EventBudgets::default();
        let mut full = vec![];
        for account in 100..120 {
            let theirs = budgets.of(account);
            for bytes in [2_000_000, 200_000, 20_000, 2_000, 200, 32] {
                while let Entry::Goes(Some(ticket)) = theirs.enter(&Event { bytes, ..Event::new(Kind::Start, "join", &()) }) {
                    full.push(ticket);
                    if full.len() > 20_000 { break; }
                }
            }
        }
        let other = budgets.of(7);
        let words = other.enter(&Event::new(Kind::Message, "message", &json!({"text": "hello"})));
        assert!(matches!(words, Entry::Goes(Some(_))), "a few accounts stop everybody's messages");
        assert!(matches!(budgets.of(8).enter(&save), Entry::Goes(Some(_))), "and saved boards");
    }
}
