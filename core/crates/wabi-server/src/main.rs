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
/// the server's memory was such leftovers. Two shared heaps keep it small.
/// What whoever runs the server set in `MALLOC_ARENA_MAX` or `GLIBC_TUNABLES`
/// still wins.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn hand_back_freed_memory() {
    let set = |name: &str, part: &str| std::env::var(name).is_ok_and(|value| value.contains(part));
    if !set("MALLOC_ARENA_MAX", "") && !set("GLIBC_TUNABLES", "glibc.malloc.arena_max") {
        // SAFETY: only changes the allocator's own setting, and no other
        // thread runs yet.
        unsafe { libc::mallopt(libc::M_ARENA_MAX, 2) };
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn hand_back_freed_memory() {}
