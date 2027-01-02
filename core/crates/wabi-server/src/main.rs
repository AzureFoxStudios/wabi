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
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    wabi_server::freed_memory::share_heaps();
    run()
}

#[tokio::main]
async fn run() -> anyhow::Result<()> {
    wabi_server::startup::run().await
}
