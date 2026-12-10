//! Read a Socket.IO namespace answer out of Engine.IO v4 polling batches.
//!
//! A polling body is any number of packets separated by U+001E, in any order.
//! The engine queues its first heartbeat ping (`2`) about one timer tick after
//! the session opens, so the poll that follows the connect POST can hold `2`
//! alone, `2` then `40…`, `40…` then `2`, or `40…` alone. A test client must
//! read every packet, answer every ping and keep every event.

#![allow(dead_code)] // each test target uses the parts its client needs

use serde_json::Value;

/// What one polling batch held while a client waited for its namespace answer.
#[derive(Debug, Default, PartialEq)]
pub struct ConnectBatch {
    /// The `40…` (accepted) or `44…` (refused) packet, verbatim, if it arrived.
    pub answer: Option<String>,
    /// Engine.IO pings in the batch; the caller answers each one with `3`.
    pub pings: usize,
}

/// Split one polling batch into packets. Events (`42…`) are appended to
/// `events` so later assertions still see them. Any packet other than a ping,
/// an event or the single namespace answer is a server fault and panics.
pub fn read_connect_batch(batch: &str, events: &mut Vec<Value>) -> ConnectBatch {
    let mut read = ConnectBatch::default();
    for packet in batch.split('\u{1e}') {
        if packet == "2" {
            read.pings += 1;
        } else if let Some(event) = packet.strip_prefix("42") {
            events.push(
                serde_json::from_str(event)
                    .unwrap_or_else(|error| panic!("bad event {packet:?} in {batch:?}: {error}")),
            );
        } else if packet.starts_with("40") || packet.starts_with("44") {
            assert!(
                read.answer.is_none(),
                "two namespace answers in one batch: {batch:?}"
            );
            read.answer = Some(packet.to_string());
        } else {
            panic!("unexpected packet {packet:?} while connecting: {batch:?}");
        }
    }
    read
}

/// The `sid` of an accepted (`40…`) answer.
pub fn accepted_socket_id(answer: &str) -> Option<String> {
    let payload = answer.strip_prefix("40")?;
    let connected: Value = serde_json::from_str(payload)
        .unwrap_or_else(|error| panic!("bad namespace answer {answer:?}: {error}"));
    Some(connected["sid"].as_str().expect("namespace answer without sid").into())
}
