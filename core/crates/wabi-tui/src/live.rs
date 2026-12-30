//! Socket.IO live feed — bridges server events into the app's `BgMsg` queue.
//!
//! Wire contract (verified against wabi-server `socketio/wiring.rs`):
//! - Handshake auth: `{ token: <jwt> }`; invalid tokens get `auth-failed`.
//! - After connect: emit `"join"` (username), then `"join-channel"` per room.
//!   Note: `join-channel` takes a bare string payload, not an object.
//! - Inbound `"message"`: `{"channelId": str, "message": {...view}}`.
//! - Inbound `"typing"`: `{"channelId": str, "usernames": [..]}`.
//!
//! Threading model (load-bearing): rust_engineio's sync transports call
//! `tokio::runtime::block_on` internally, which PANICS if invoked from a
//! thread already inside a tokio runtime — and under `#[tokio::main]` the
//! main thread IS a runtime worker. Therefore the `Client` is confined to
//! its own OS thread(s): connects happen on a dedicated thread, and all
//! outbound emits go through a command queue drained by an emitter thread.
//! Inbound events are forwarded to the app via `bg_tx.blocking_send`, and
//! the main loop stays the single mutator of app state.

use anyhow::{anyhow, Result};
use rust_socketio::{ClientBuilder, Event, Payload};
use serde_json::{json, Value};
use std::sync::mpsc::{channel, Sender};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tokio::sync::mpsc;

use crate::app::{BgMsg, Message};
use crate::room::Change;

/// Outbound commands sent to the emitter thread (which owns the Client).
pub(crate) enum LiveCmd {
    JoinChannel(String),
    Typing(String),
    /// Close the socket and end the emitter thread (local logout).
    Disconnect,
}

/// Shared connection health, readable cheaply from the render loop.
#[derive(Debug, Default)]
pub struct LiveHealth {
    connected: AtomicBool,
}

impl LiveHealth {
    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }
    fn set_connected(&self, v: bool) {
        self.connected.store(v, Ordering::Relaxed);
    }
}

/// Handle to a live socket. Cloneable; connect before first use.
#[derive(Clone)]
pub struct LiveClient {
    cmd_tx: Arc<Mutex<Option<Sender<LiveCmd>>>>,
    pub health: Arc<LiveHealth>,
}

impl std::fmt::Debug for LiveClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveClient")
            .field("connected", &self.health.is_connected())
            .finish()
    }
}

impl Default for LiveClient {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveClient {
    pub fn new() -> Self {
        Self {
            cmd_tx: Arc::new(Mutex::new(None)),
            health: Arc::new(LiveHealth::default()),
        }
    }

    /// Connect to `<server>/socket.io/` with JWT auth. MUST be called from a
    /// plain OS thread (never inside the tokio runtime) — see module docs.
    /// On success the socket joins the presence room (`join`) and one channel
    /// room, and an emitter thread takes ownership of outbound commands.
    pub fn connect(
        &self,
        base_url: &str,
        token: &str,
        username: &str,
        channel_id: &str,
        tx: mpsc::Sender<BgMsg>,
    ) -> Result<()> {
        let url = format!("{}/socket.io/", base_url.trim_end_matches('/'));
        let username = username.to_string();
        let join_channel = channel_id.to_string();
        let health = self.health.clone();

        let builder = ClientBuilder::new(url)
            .namespace("/")
            .auth(json!({ "token": token }))
            .on(Event::Connect, {
                let tx = tx.clone();
                let health = health.clone();
                move |_payload: Payload, client: rust_socketio::RawClient| {
                    health.set_connected(true);
                    // Safe here: callbacks run on the client's own thread.
                    // Presence join, then the requested channel room.
                    // join-channel takes a bare string payload.
                    if let Err(e) = client.emit("join", username.as_str()) {
                        tracing::warn!("live join failed: {e}");
                    }
                    if !join_channel.is_empty() {
                        if let Err(e) = client.emit("join-channel", join_channel.as_str()) {
                            tracing::warn!("live join-channel failed: {e}");
                        }
                    }
                    if tx.blocking_send(BgMsg::LiveConnected).is_err() {
                        tracing::warn!("bg channel closed; live event dropped");
                    }
                }
            })
            .on("auth-failed", {
                let tx = tx.clone();
                move |payload: Payload, _client: rust_socketio::RawClient| {
                    let reason = payload_value(&payload)
                        .and_then(|v| {
                            v.get("reason")
                                .and_then(|x| x.as_str())
                                .map(String::from)
                        })
                        .unwrap_or_else(|| "unknown".into());
                    tracing::warn!("live auth failed: {reason}");
                    // Server already disconnected us; stop the flap.
                    if tx.blocking_send(BgMsg::LiveAuthFailed(reason)).is_err() {
                        tracing::warn!("bg channel closed; live event dropped");
                    }
                }
            })
            .on(Event::Close, {
                let tx = tx.clone();
                let health = health.clone();
                move |payload: Payload, _client: rust_socketio::RawClient| {
                    health.set_connected(false);
                    let reason = payload_value(&payload)
                        .map(|v| v.to_string())
                        .unwrap_or_default();
                    if tx
                        .blocking_send(BgMsg::LiveDisconnected(format!("closed: {reason}")))
                        .is_err()
                    {
                        tracing::warn!("bg channel closed; live event dropped");
                    }
                }
            })
            .on("message", {
                let tx = tx.clone();
                move |payload: Payload, _client: rust_socketio::RawClient| {
                    if let Some(v) = payload_value(&payload) {
                        if let Some((ch, msg)) = parse_inbound_message(&v) {
                            if tx
                                .blocking_send(BgMsg::LiveMessage {
                                    channel_id: ch,
                                    message: msg,
                                })
                                .is_err()
                            {
                                tracing::warn!("bg channel closed; live event dropped");
                            }
                        }
                    }
                }
            })
            .on("message-deleted", on_change(&tx, |v| Some(Change::Gone(text_of(v, "messageId")?))))
            .on("message-edited", on_change(&tx, |v| {
                Some(Change::Edited { id: text_of(v, "messageId")?, text: text_of(v, "newText")? })
            }))
            .on("channel-messages-cleared", on_change(&tx, |_| Some(Change::Cleared)))
            .on("typing", {
                let tx = tx.clone();
                move |payload: Payload, _client: rust_socketio::RawClient| {
                    if let Some(v) = payload_value(&payload) {
                        let ch = v.get("channelId").and_then(|x| x.as_str()).unwrap_or("");
                        if let Some(u) = v.get("usernames").and_then(|x| x.as_array()) {
                            if let Some(name) = u.first().and_then(|x| x.as_str()) {
                                if !name.is_empty() && !ch.is_empty() {
                                    if tx
                                        .blocking_send(BgMsg::LiveTyping {
                                            channel_id: ch.to_string(),
                                            username: name.to_string(),
                                        })
                                        .is_err()
                                    {
                                        tracing::warn!(
                                            "bg channel closed; live event dropped"
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            });

        let client = builder.connect().map_err(|e| anyhow!("socket.io: {e}"))?;

        // Emitter thread owns the Client; app-side sends queue up as commands.
        let (cmd_tx, cmd_rx) = channel::<LiveCmd>();
        std::thread::spawn(move || {
            while let Ok(cmd) = cmd_rx.recv() {
                let res = match cmd {
                    LiveCmd::JoinChannel(id) => client.emit("join-channel", id.as_str()),
                    LiveCmd::Typing(id) => {
                        client.emit("typing", json!({ "channelId": id }))
                    }
                    LiveCmd::Disconnect => {
                        if let Err(e) = client.disconnect() {
                            tracing::warn!("live disconnect failed: {e}");
                        }
                        break;
                    }
                };
                if let Err(e) = res {
                    tracing::warn!("live emit failed: {e}");
                }
            }
        });
        *self.cmd_tx.lock().expect("live lock") = Some(cmd_tx);
        Ok(())
    }

    pub fn is_connected(&self) -> bool {
        self.health.is_connected()
    }

    /// Test-only: pretend a socket is up, with an emitter queue the test
    /// can watch. Returns the receiving end of that queue.
    #[cfg(test)]
    pub(crate) fn fake_connected_for_test(&self) -> std::sync::mpsc::Receiver<LiveCmd> {
        let (tx, rx) = channel::<LiveCmd>();
        *self.cmd_tx.lock().expect("live lock") = Some(tx);
        self.health.set_connected(true);
        rx
    }

    /// Test-only: whether an emitter queue (and so a socket) is still held.
    #[cfg(test)]
    pub(crate) fn holds_socket_for_test(&self) -> bool {
        self.cmd_tx.lock().expect("live lock").is_some()
    }

    /// Close our own socket (local logout or server switch), whether or not
    /// the server has been reached. Never blocks: the emitter thread that
    /// owns the Client disconnects it and exits.
    pub fn disconnect(&self) {
        if let Some(tx) = self.cmd_tx.lock().expect("live lock").take() {
            let _ = tx.send(LiveCmd::Disconnect);
        }
        self.health.set_connected(false);
    }

    /// Queue a channel-room join (no-op when offline; never blocks).
    pub fn join_channel(&self, channel_id: &str) {
        if !self.is_connected() {
            return;
        }
        if let Some(tx) = self.cmd_tx.lock().expect("live lock").as_ref() {
            let _ = tx.send(LiveCmd::JoinChannel(channel_id.to_string()));
        }
    }

    /// Announce typing in a channel (throttled by the caller; never blocks).
    pub fn send_typing(&self, channel_id: &str) {
        if !self.is_connected() {
            return;
        }
        if let Some(tx) = self.cmd_tx.lock().expect("live lock").as_ref() {
            let _ = tx.send(LiveCmd::Typing(channel_id.to_string()));
        }
    }
}

/// Normalize any payload shape into a single JSON value.
fn payload_value(p: &Payload) -> Option<Value> {
    match p {
        Payload::Text(values) => values.first().cloned(),
        Payload::Binary(_) => None,
        Payload::String(s) => Some(Value::String(s.clone())),
    }
}

/// Extract `(channel_id, Message)` from an inbound `message` event body.
fn parse_inbound_message(v: &Value) -> Option<(String, Message)> {
    let channel_id = v.get("channelId")?.as_str()?.to_string();
    let m = v.get("message")?;
    let id = m
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let text = m
        .get("text")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let sender_name = m
        .get("user")
        .and_then(|x| x.as_str())
        .unwrap_or("?")
        .to_string();
    let sender_id = m
        .get("userId")
        .and_then(|x| x.as_str())
        .and_then(parse_user_num)
        .unwrap_or(0);
    let timestamp = m
        .get("timestamp")
        .and_then(|x| x.as_i64())
        .or_else(|| m.get("bornAt").and_then(|x| x.as_i64()))
        .unwrap_or(0);
    let message_type = m
        .get("type")
        .and_then(|x| x.as_str())
        .unwrap_or("text")
        .to_string();
    if id.is_empty() {
        return None;
    }
    Some((
        channel_id.clone(),
        Message {
            id,
            channel_id,
            sender_id,
            sender_name,
            encrypted: crate::api::is_ciphertext(&text),
            text,
            timestamp,
            message_type,
            failed: false,
            file_names: Vec::new(),
        },
    ))
}

fn text_of(v: &Value, field: &str) -> Option<String> {
    v.get(field)?.as_str().map(str::to_string)
}

fn room_change(v: &Value, read: fn(&Value) -> Option<Change>) -> Option<BgMsg> {
    Some(BgMsg::LiveChange { channel_id: text_of(v, "channelId")?, change: read(v)? })
}

fn on_change(
    tx: &mpsc::Sender<BgMsg>,
    read: fn(&Value) -> Option<Change>,
) -> impl FnMut(Payload, rust_socketio::RawClient) + Send + Sync + 'static {
    let tx = tx.clone();
    move |payload, _client| {
        let Some(change) = payload_value(&payload).and_then(|v| room_change(&v, read)) else { return };
        if tx.blocking_send(change).is_err() {
            tracing::warn!("bg channel closed; live event dropped");
        }
    }
}

/// Server sends `userId` as `"user-123"` (stable id) or occasionally a raw
/// number string. Pull the numeric part; guests resolve to 0.
fn parse_user_num(s: &str) -> Option<i64> {
    s.strip_prefix("user-")
        .unwrap_or(s)
        .trim()
        .parse::<i64>()
        .ok()
        .or(Some(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disconnect_tells_the_emitter_to_close_and_drops_the_socket() {
        let live = LiveClient::new();
        let rx = live.fake_connected_for_test();
        live.disconnect();
        assert!(!live.is_connected());
        assert!(!live.holds_socket_for_test());
        assert!(matches!(rx.try_recv(), Ok(LiveCmd::Disconnect)));
        // Without a socket it is a harmless no-op.
        live.disconnect();
    }

    #[test]
    fn parse_user_num_strips_prefix_and_falls_back_to_guest() {
        assert_eq!(parse_user_num("user-123"), Some(123));
        assert_eq!(parse_user_num("45"), Some(45));
        assert_eq!(parse_user_num("user-0"), Some(0));
        // Unparseable ids resolve to guest 0 rather than dropping the event.
        assert_eq!(parse_user_num("device-abc"), Some(0));
    }

    #[test]
    fn parse_inbound_message_reads_the_wire_shape() {
        let v = serde_json::json!({
            "channelId": "ch_1",
            "message": {
                "id": "m1",
                "text": "hello",
                "user": "avery",
                "userId": "user-9",
                "timestamp": 1_700,
                "type": "text",
            }
        });
        let (ch, msg) = parse_inbound_message(&v).expect("parses");
        assert_eq!(ch, "ch_1");
        assert_eq!(msg.id, "m1");
        assert_eq!(msg.sender_name, "avery");
        assert_eq!(msg.sender_id, 9);
        assert_eq!(msg.timestamp, 1_700);
        assert!(!msg.encrypted);
        assert!(!msg.failed);
    }

    #[test]
    fn parse_inbound_message_accepts_born_at_and_marks_ciphertext() {
        let v = serde_json::json!({
            "channelId": "ch_2",
            "message": {
                "id": "m2",
                "text": "wabi-e2ee-v1:opaque",
                "user": "blake",
                "userId": "user-3",
                "bornAt": 1_800,
            }
        });
        let (_, msg) = parse_inbound_message(&v).expect("parses");
        assert_eq!(msg.timestamp, 1_800);
        assert_eq!(msg.message_type, "text");
        assert!(msg.encrypted);
    }

    #[test]
    fn a_change_without_its_room_or_message_is_ignored() {
        let gone = |v: &Value| Some(Change::Gone(text_of(v, "messageId")?));
        let read = room_change(&json!({ "channelId": "ch_1", "messageId": "m1" }), gone);
        assert!(matches!(read, Some(BgMsg::LiveChange { channel_id, change: Change::Gone(id) }) if channel_id == "ch_1" && id == "m1"));
        assert!(room_change(&json!({ "channelId": "ch_1" }), gone).is_none());
        assert!(room_change(&json!({ "messageId": "m1" }), gone).is_none());
    }

    #[test]
    fn parse_inbound_message_rejects_missing_id_or_channel() {
        let no_id = serde_json::json!({
            "channelId": "ch_1",
            "message": { "text": "x" }
        });
        assert!(parse_inbound_message(&no_id).is_none());
        let no_channel = serde_json::json!({ "message": { "id": "m", "text": "x" } });
        assert!(parse_inbound_message(&no_channel).is_none());
    }
}
