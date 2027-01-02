# engineioxide 0.16.2, with repairs

This is the library that Wabi's live connection stands on, version 0.16.2 as published (MIT, see
`LICENSE`), with repairs that its authors made in later versions. The later versions need a newer Rust
and change how a connection is set up, so taking them is a step of its own. When Wabi takes
`socketioxide` 0.19 or later, delete this folder and its line in the root `Cargo.toml`.

| What | Since when upstream |
|---|---|
| The size of a websocket message and of a frame has a limit (`ws_max_message_size`, 3 MB) | 0.17.7 |
| Memory for a message grows with what has arrived, not with what was announced (`tokio-tungstenite` 0.29) | 0.17 |
| When a session ends, its websocket ends too, 10 seconds later at most | 0.17.2, 0.18 |
| The change from polling to a websocket has a time limit, as long as a client waits for a ping (45 seconds, upstream takes 10), so that a weak line gets its time. When it breaks before the client has stopped polling, the session goes on over polling, heartbeat included. When the websocket only falls silent, or the client had already stopped, the client misses a ping and connects anew, as before | 0.17.4, 0.18 |
| A polling request that is opened while the line changes is ended within a second. It would keep the change waiting until its time is over | only here, the JavaScript server does it too |
| A ping that is due while the line changes goes out right after it, not a whole round later, when the client has already given up | only here |
| Binary packets of one message have a limit, 256 KiB and 1,000 pieces (upstream more) | `socketioxide-parser-common` 0.17.2 |
| A session that has ended takes nothing in and gives nothing out, and leaves neither a polling request nor the server's shutdown waiting | only here |
| Only one websocket at a time may take over a session | only here, the JavaScript server does it too |
| A websocket takes in 100 kB before somebody signs in on it. An account has so many connections, and so many bytes may wait on them, both ways and until they are sent (`visitor.rs`, the numbers are in `live_accounts.rs` of `wabi-server`) | only here |
| One polling request at a time sends something; the next one waits, and when the session ends, both end. What they bring counts like the rest | only here, the JavaScript server refuses the second one |
| A long message goes out in frames of 64 KiB, because the websocket library keeps the room of the longest | only here |
| A polling request at the end of an upgrade can't stop the websocket's writer | 0.17.9 |
| A packet that begins with a letter of several bytes is refused, without a panic | 0.17.9 |
| `must_arrive`: when there is no place left in the queue of a session for something that matters, the session ends, so that the client comes back and loads what it missed. Upstream drops it, and nobody learns of it | only here |
| `may_be_left_out`: what a client can do without gets half of the queue at most | only here |

`git diff --no-index <the published crate>/src crates/engineioxide/src` shows every change.

---

### Engineioxide does the heavy lifting for [socketioxide](https://docs.rs/socketioxide/latest/socketioxide/), a socket.io server implementation in Rust which integrates with the [tower](https://docs.rs/tower/latest/tower/) stack.

You can still use engineioxide as a standalone crate to talk with an engine.io client.

### Supported Protocols
You can enable support for other engine.io protocol implementations through feature flags.
The latest protocol version (v4) is enabled by default.

To add support for the `v3` protocol version, adjust your dependency configuration accordingly:

```toml
[dependencies]
# Enables the `v3` protocol (`v4` is always enabled, as it's the default).
engineioxide = { version = "0.3.0", features = ["v3"] }
```

## Feature flags :
* `v3`: Enable the engine.io v3 protocol
* `tracing`: Enable tracing logs with the `tracing` crate

## Basic example with axum :
```rust
use bytes::Bytes;
use engineioxide::layer::EngineIoLayer;
use engineioxide::handler::EngineIoHandler;
use engineioxide::{Socket, DisconnectReason, Str};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use axum::routing::get;
// Global state, with axum it must be clonable
#[derive(Debug, Default, Clone)]
struct MyHandler {
    user_cnt: Arc<AtomicUsize>,
}

// Socket state
#[derive(Debug, Default)]
struct SocketState {
    id: Mutex<String>,
}

impl EngineIoHandler for MyHandler {
    type Data = SocketState;

    fn on_connect(self: Arc<Self>, socket: Arc<Socket<SocketState>>) {
        let cnt = self.user_cnt.fetch_add(1, Ordering::Relaxed) + 1;
        socket.emit(cnt.to_string()).ok();
    }
    fn on_disconnect(&self,
        socket: Arc<Socket<SocketState>>,
        reason: DisconnectReason
    ) {
        let cnt = self.user_cnt.fetch_sub(1, Ordering::Relaxed) - 1;
        socket.emit(cnt.to_string()).ok();
    }
    fn on_message(self: &Arc<Self>, msg: Str, socket: Arc<Socket<SocketState>>) {
        *socket.data.id.lock().unwrap() = msg.into(); // bind a provided user id to a socket
    }
    fn on_binary(self: &Arc<Self>, data: Bytes, socket: Arc<Socket<SocketState>>) { }
}

// Create a new engineio layer
let layer = EngineIoLayer::new(Arc::new(MyHandler::default()));

let app = axum::Router::<()>::new()
    .route("/", get(|| async { "Hello, World!" }))
    .layer(layer);

// Spawn the axum server

```
