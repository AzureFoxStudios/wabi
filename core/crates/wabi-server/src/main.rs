//! Wabi Server - Self-Hosted Server with API
//!
//! Single binary that serves:
//! - Embedded frontend static files
//! - HTTP API routes (auth, channels, messages, user)
//! - Health check endpoints
//! - WebSocket real-time communication
//!
//! Everything lives in the `wabi_server` library; see `startup.rs`.

fn main() -> anyhow::Result<()> {
    hand_back_freed_memory();
    run()
}

#[tokio::main]
async fn run() -> anyhow::Result<()> {
    wabi_server::startup::run().await
}

/// Runs before the first thread starts.
///
/// The C library on Linux gives nearly every thread its own heap and seldom
/// hands freed memory back. After one look into every room, more than half of
/// the server's memory was such leftovers. Two shared heaps, and large blocks
/// that go back at once, keep it small. A `MALLOC_*` variable set by whoever
/// runs the server still wins.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn hand_back_freed_memory() {
    for (variable, setting, value) in [
        ("MALLOC_ARENA_MAX", libc::M_ARENA_MAX, 2),
        ("MALLOC_MMAP_THRESHOLD_", libc::M_MMAP_THRESHOLD, 256 * 1024),
        ("MALLOC_TRIM_THRESHOLD_", libc::M_TRIM_THRESHOLD, 512 * 1024),
    ] {
        if std::env::var_os(variable).is_none() {
            // SAFETY: only changes the allocator's own settings, and no other
            // thread runs yet.
            unsafe { libc::mallopt(setting, value) };
        }
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn hand_back_freed_memory() {}
