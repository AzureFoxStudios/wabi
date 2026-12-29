//! Says that the owner's table of AIs (`api/ai_list.rs`) reads differently now: which AIs
//! there are, who is signed in, what they may do, when one was used. The sending is in
//! `socketio/ai_table.rs`; this part is apart for the reason given in `room_news.rs`.

use std::sync::LazyLock;
use tokio::sync::watch;

/// One for the process: a needless signal only costs the owner's window one more look.
static NEWS: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::Sender::new(()));

/// Call it once the change can be read, or while readers still wait for it. It never waits.
pub(crate) fn changed() {
    NEWS.send_replace(());
}

pub(crate) fn listen() -> watch::Receiver<()> {
    NEWS.subscribe()
}
