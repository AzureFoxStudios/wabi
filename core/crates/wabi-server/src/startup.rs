//! Server startup: command line, configuration, background jobs, listener.
//!
//! The `wabi-server` executable is a thin wrapper around [`run`].

#[cfg(target_os = "linux")]
use crate::recovery_node;
use crate::{api, helper_client, listener, personal_planner, state};
use crate::nodes::NodeCapability;
use crate::state::AppState;
use clap::Parser;
use std::future::IntoFuture;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::signal;
use tracing::info;
use wabidb::engine::wabi_store::WabiStore;

use crate::config::{ServerConfig, ServerRole, TurnStartupConfig};
use crate::secrets::resolve_jwt_secret;

/// Wabi Node CLI arguments
#[derive(Parser, Debug)]
#[command(author, version, about = "Wabi self-hosted server")]
struct Args {
    /// Run only experimental recovery control/material stores from a private operator file
    #[arg(long, value_name = "FILE", conflicts_with_all = [
        "personal_planner", "build_info", "helper_mode", "desktop_managed",
        "primary_url", "pairing_token", "lan_reachable_at", "print_bound_address",
        "host", "port", "data_dir"
    ])]
    recovery_node_config: Option<std::path::PathBuf>,
    /// Private desktop Planner operation over stdin/stdout; opens no network listener
    #[arg(long, conflicts_with_all = ["helper_mode", "desktop_managed", "build_info"])]
    personal_planner: bool,
    /// Print compile-time build identity without opening data or starting the server
    #[arg(long)]
    build_info: bool,

    /// Server port
    #[arg(short, long, default_value = "3000")]
    port: u16,

    /// Server host
    #[arg(long, default_value = "0.0.0.0")]
    host: String,

    /// Data directory
    #[arg(long, default_value = "./data")]
    data_dir: String,

    /// Emit the reserved listener address as JSON for a supervising desktop app
    #[arg(long, conflicts_with = "helper_mode")]
    print_bound_address: bool,

    /// Shut down cleanly when the desktop supervisor closes its private stdin pipe
    #[arg(long, conflicts_with = "helper_mode")]
    shutdown_on_stdin_close: bool,

    /// Require a private first-owner capability and loopback during desktop setup
    #[arg(long, conflicts_with = "helper_mode")]
    desktop_managed: bool,

    /// Run this binary as a helper node instead of a primary server
    #[arg(long)]
    helper_mode: bool,

    /// URL of the primary Wabi server when running as helper
    #[arg(long)]
    primary_url: Option<String>,

    /// Pairing token to use when joining as a helper
    #[arg(long)]
    pairing_token: Option<String>,

    /// When in helper mode, optionally advertise a LAN-reachable bind address
    /// (e.g. 192.168.1.42:9999) so the authority can issue signed route tokens
    /// pointing LAN clients to this helper directly.
    #[arg(long, value_name = "HOST:PORT")]
    lan_reachable_at: Option<String>,
}

/// Maintenance: delete messages whose author has no corresponding user
/// record. These "ghost" messages render as `Unknown user` / `1` because the
/// author id (e.g. an early/test account) was never persisted as a profile.
/// Run with `WABI_PURGE_ORPHANS=1 wabi-server --data-dir ./data`.
async fn purge_orphaned_messages(data_dir: &str) -> anyhow::Result<()> {
    use crate::adapter::WdbAdapter;
    use wabidb::engine::wabi_store::WabiStore;

    info!("purge-orphans: opening store at {}", data_dir);
    let adapter = WdbAdapter::open(std::path::Path::new(data_dir)).await?;
    let channels = adapter.list_channels(None).await?;
    info!("purge-orphans: channels found = {}", channels.len());
    for ch in &channels {
        info!(
            "purge-orphans: channel_id={} name={:?}",
            ch.channel_id, ch.name
        );
    }
    let all = adapter.list_all_messages_typed().await?;
    info!(
        "purge-orphans: total messages in projection = {}",
        all.len()
    );
    let users = adapter.list_users().await?;
    info!("purge-orphans: total users = {}", users.len());
    for u in &users {
        info!(
            "purge-orphans: USER id={} username={:?}",
            u.user_id, u.username
        );
    }
    for m in &all {
        let author = adapter.get_user(m.author_user_id).await.ok().flatten();
        info!(
            "purge-orphans: ALL msg={} channel_id={} author_user_id={} has_author={} content={:?}",
            m.message_id,
            m.channel_id,
            m.author_user_id,
            author.is_some(),
            m.content.chars().take(20).collect::<String>()
        );
    }
    let mut purged = 0usize;
    for ch in channels {
        let msgs = adapter.list_messages_typed(&ch.channel_id, 100_000).await?;
        for m in msgs {
            let author = adapter.get_user(m.author_user_id).await.ok().flatten();
            let username = author
                .as_ref()
                .map(|u| u.username.clone())
                .unwrap_or_default();
            info!(
                "purge-orphans: chan={} msg={} author_user_id={} has_author={} username={:?}",
                ch.channel_id,
                m.message_id,
                m.author_user_id,
                author.is_some(),
                username
            );
            let has_author = author.is_some();
            if !has_author {
                info!(
                    "purge-orphans: deleting {} (author {}) in {}",
                    m.message_id, m.author_user_id, ch.channel_id
                );
                adapter.delete_message(&m.message_id, 75).await?;
                purged += 1;
            }
        }
    }
    info!("purge-orphans: done, purged {} message(s)", purged);
    Ok(())
}

async fn wait_for_shutdown(shutdown_on_stdin_close: bool) {
    let ctrl_c = async {
        signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    // A dedicated thread avoids Tokio's uncancellable blocking console read
    // keeping runtime shutdown alive when a signal wins the race.
    let supervisor_closed = async move {
        if !shutdown_on_stdin_close {
            return std::future::pending::<()>().await;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = std::thread::Builder::new()
            .name("wabi-supervisor-input".into())
            .spawn(move || {
                let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                let _ = tx.send(());
            });
        let _ = rx.await;
    };

    tokio::select! {
        _ = supervisor_closed => {
            info!("Desktop supervisor closed, starting graceful shutdown...");
        }
        _ = ctrl_c => {
            info!("Received Ctrl+C, starting graceful shutdown...");
        }
        _ = terminate => {
            info!("Received SIGTERM, starting graceful shutdown...");
        }
    }
}

/// Parse the command line and run the server until it is told to stop.
pub async fn run() -> anyhow::Result<()> {
    run_with_modules(Vec::new()).await
}

/// [`run`] for a host executable that carries domain modules
/// (`crate::domain_modules`). The stock `wabi-server` passes none.
///
/// Modules are loaded only by the normal server path. The helper,
/// recovery-node and Planner modes and the `WABI_PURGE_ORPHANS`
/// maintenance run open no module.
pub async fn run_with_modules(
    modules: Vec<crate::domain_modules::DomainModule>,
) -> anyhow::Result<()> {
    let args = Args::parse();
    // Dedicated opt-in before logging, maintenance, JWT, AppState/WabiDB and
    // upload setup. Recovery peers never become another community Authority.
    if let Some(path) = args.recovery_node_config.clone() {
        anyhow::ensure!(std::env::var_os("WABI_PURGE_ORPHANS").is_none(),
            "Recovery node mode cannot run Authority maintenance");
        anyhow::ensure!(std::env::var_os("WABI_SERVER_ROLE").is_none(),
            "Recovery node mode requires a dedicated role-free environment");
        #[cfg(target_os = "linux")]
        {
            recovery_node::run(path, wait_for_shutdown(args.shutdown_on_stdin_close)).await?;
            return Ok(());
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = path;
            anyhow::bail!("Recovery node mode is supported only on Linux");
        }
    }
    if args.personal_planner {
        return personal_planner::run(std::path::Path::new(&args.data_dir));
    }
    if args.build_info {
        println!("{}", api::public::build_identity());
        return Ok(());
    }

    // Initialize logging
    // Default: info level, file appender with daily rotation (max 7 days)
    let log_rotation_days: usize = std::env::var("WABI_LOG_RETENTION_DAYS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(7);
    let log_dir = std::env::var("WABI_LOG_DIR").unwrap_or_else(|_| "./logs".to_string());
    let _ = std::fs::create_dir_all(&log_dir);
    let file_appender = tracing_appender::rolling::daily(&log_dir, "wabi-server.log");
    let (non_blocking, _guard) = tracing_appender::non_blocking(file_appender);
    tracing_subscriber::fmt()
        .with_env_filter(log_filter(&std::env::var("RUST_LOG").unwrap_or_default()))
        .with_writer(non_blocking)
        .with_ansi(false)
        .with_target(false)
        .compact()
        .init();
    // Spawn a background task to prune rotated log files older than log_rotation_days
    let log_dir_clone = log_dir.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(86_400));
        loop {
            interval.tick().await;
            if let Ok(entries) = std::fs::read_dir(&log_dir_clone) {
                let cutoff = std::time::SystemTime::now()
                    .checked_sub(std::time::Duration::from_secs(
                        (log_rotation_days as u64).saturating_mul(86_400),
                    ))
                    .unwrap_or(std::time::SystemTime::now());
                for entry in entries.flatten() {
                    if let Ok(md) = entry.metadata() {
                        if md.is_file() && md.modified().map(|m| m <= cutoff).unwrap_or(false) {
                            let _ = std::fs::remove_file(entry.path());
                        }
                    }
                }
            }
        }
    });

    // The caller prints the reason of a failed start on the screen. The log
    // file must hold it too: it is where an operator looks afterwards.
    let ended = serve(args, modules).await;
    if let Err(error) = &ended {
        tracing::error!("Wabi stopped: {error:#}");
    }
    ended
}

/// The server itself, once logging is set up.
async fn serve(args: Args, modules: Vec<crate::domain_modules::DomainModule>) -> anyhow::Result<()> {
    // One-shot maintenance mode: purge messages whose author no longer
    // exists as a user (orphaned/ghost messages). Triggered via the
    // WABI_PURGE_ORPHANS env var so it doesn't disturb clap arg parsing.
    if std::env::var("WABI_PURGE_ORPHANS").is_ok() {
        let data_dir =
            std::env::var("WABI_PURGE_DATA_DIR").unwrap_or_else(|_| "./data".to_string());
        return purge_orphaned_messages(&data_dir).await;
    }

    info!("🚀 Wabi Node v{}", env!("CARGO_PKG_VERSION"));

    // --- Helper mode: outbound worker, no listening socket ---
    if args.helper_mode {
        let Some(primary_url) = args.primary_url else {
            tracing::error!("--primary-url is required when using --helper-mode");
            std::process::exit(1);
        };
        let display_name = std::env::var("HOSTNAME")
            .unwrap_or_else(|_| format!("wabi-helper-{}", uuid::Uuid::new_v4().simple()));
        let jwt_secret = resolve_jwt_secret(&args.data_dir)?;
        helper_client::run_helper(
            primary_url,
            args.pairing_token,
            display_name,
            vec![
                NodeCapability::CpuWorker,
                NodeCapability::ThumbnailWorker,
                NodeCapability::TranscodeWorker,
                NodeCapability::SearchIndexer,
                NodeCapability::MediaRelay,
            ],
            args.data_dir,
            args.lan_reachable_at,
            Some(jwt_secret),
        )
        .await;
        return Ok(());
    }

    // Regional anchors are intentionally stateless. Branch before resolving JWT
    // secrets, opening WabiDB, or creating upload/data directories. An anchor is
    // an HTTP gateway to one canonical authority, not a hidden second authority.
    let server_role = ServerRole::from_env();
    let desktop_bootstrap_token = if args.desktop_managed {
        anyhow::ensure!(
            server_role == ServerRole::Authority,
            "Desktop hosting requires the Authority role"
        );
        let token = std::env::var("WABI_DESKTOP_BOOTSTRAP_TOKEN").map_err(|_| {
            anyhow::anyhow!("Desktop supervisor did not supply a first-owner capability")
        })?;
        anyhow::ensure!(
            token.len() >= 32,
            "Desktop first-owner capability is invalid"
        );
        Some(token)
    } else {
        None
    };
    if server_role == ServerRole::Anchor {
        let authority_url = std::env::var("WABI_AUTHORITY_URL")
            .ok()
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!("WABI_AUTHORITY_URL is required when WABI_SERVER_ROLE=anchor")
            })?;
        let app = crate::anchor::create_anchor_router(authority_url.clone())?;
        let listener = TcpListener::from_std(listener::bind_configured(&args.host, args.port)?)?;
        let bound_addr = listener.local_addr()?;
        if args.print_bound_address {
            print_bound_address(bound_addr)?;
        }
        info!("📡 Starting stateless regional anchor on {}", bound_addr);
        info!("↪ Authority: {}", authority_url);
        axum::serve(
            answers_at_once(listener),
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(wait_for_shutdown(args.shutdown_on_stdin_close))
        .await?;
        info!("Anchor shut down gracefully");
        return Ok(());
    }

    let node_id = match std::env::var("WABI_NODE_ID") {
        Ok(value) => value,
        Err(std::env::VarError::NotPresent) => "node-1".to_string(),
        Err(error) => return Err(anyhow::anyhow!("WABI_NODE_ID is invalid: {error}")),
    };
    anyhow::ensure!(
        crate::config::valid_node_id(&node_id),
        "WABI_NODE_ID must be 1-64 ASCII letters, digits, hyphens or underscores and start with a letter or digit"
    );

    // Refuse a retired Authority before resolving/persisting JWT material,
    // creating upload directories, or opening any file-backed sidecar.
    state::ensure_authority_not_fenced(&args.data_dir)?;

    // Reserve the actual requested socket before storage/helpers are opened.
    // Port zero remains reserved; every helper sees the allocated port.
    let listener = TcpListener::from_std(listener::bind_configured(&args.host, args.port)?)?;
    let bound_addr = listener.local_addr()?;

    // Owner's answer 44: the break-glass and checkpoint routes get their own
    // door, bound to 127.0.0.1 only. When a secret is set and the door cannot
    // open on its port, refuse to start: the emergency commands are never
    // silently missing. Bound here, beside the main listener and before
    // storage opens, so a refusal leaves the data untouched.
    let operator_door = match operator_door_plan(
        std::env::var("WABI_OPERATOR_SECRET").ok().as_deref(),
        std::env::var_os("WABI_OPERATOR_PORT").as_deref(),
        bound_addr.port(),
    ) {
        OperatorDoor::Closed => None,
        OperatorDoor::Invalid(message) => anyhow::bail!(message),
        OperatorDoor::DefaultedConflict => anyhow::bail!(
            "Operator break-glass door cannot open on 127.0.0.1:{DEFAULT_OPERATOR_PORT}: it is the main port. \
             Set WABI_OPERATOR_PORT to a free port other than the main port, or unset WABI_OPERATOR_SECRET."
        ),
        OperatorDoor::Explicit(port) | OperatorDoor::Defaulted(port) => {
            let door = listener::bind_configured("127.0.0.1", port).map_err(|error| {
                anyhow::anyhow!(
                    "Operator break-glass door cannot open on 127.0.0.1:{port} ({error}). \
                     Set WABI_OPERATOR_PORT to a free port, or unset WABI_OPERATOR_SECRET."
                )
            })?;
            let door = TcpListener::from_std(door)?;
            let port = door.local_addr()?.port();
            // Owner's question T2, warn default: a weak secret still opens
            // the door; say once what to change, never the value.
            if let Some(warning) = std::env::var("WABI_OPERATOR_SECRET")
                .ok()
                .and_then(|secret| crate::api::operator::operator_secret_warning(&secret))
            {
                tracing::warn!("{warning}");
                // Tracing writes only to the log file; stderr is what
                // `docker logs` and a terminal show.
                eprintln!("{warning}");
            }
            Some((door, port))
        }
    };

    // Compute uploads_dir and blacklist_file before data_dir is consumed.
    // Accept both the legacy UPLOADS_DIR name and the WABI_-prefixed alias so
    // container configs don't silently fall back to data_dir/uploads (which is
    // usually not the mounted/served path).
    let uploads_dir = std::env::var("WABI_UPLOADS_DIR")
        .or_else(|_| std::env::var("UPLOADS_DIR"))
        .unwrap_or_else(|_| format!("{}/uploads", args.data_dir));
    let blacklist_file = std::env::var("WABI_BLACKLIST_FILE")
        .unwrap_or_else(|_| format!("{}/blacklist.txt", args.data_dir));
    let authority_url = std::env::var("WABI_AUTHORITY_URL").ok();

    let jwt_secret = resolve_jwt_secret(&args.data_dir)?;

    let turn = TurnStartupConfig::from_env().map_err(anyhow::Error::msg)?;
    if let Some(notice) = turn.startup_notice() {
        info!("{notice}");
    }

    let config = ServerConfig {
        host: args.host,
        port: bound_addr.port(),
        data_dir: args.data_dir,
        uploads_dir,
        jwt_secret: jwt_secret,
        turn_enabled: turn.enabled,
        turn_uri: turn.uri,
        turn_secret: turn.secret,
        node_id,
        is_primary: true,
        mesh_enabled: std::env::var("WABI_MESH_ENABLED")
            .ok()
            .and_then(|s| s.parse::<bool>().ok())
            .unwrap_or(false),
        mesh_peers: std::env::var("WABI_MESH_PEERS")
            .unwrap_or_default()
            .split(',')
            .filter_map(|s| {
                let s = s.trim();
                if s.is_empty() {
                    None
                } else {
                    Some(s.to_string())
                }
            })
            .collect(),
        server_role: server_role.clone(),
        authority_url: authority_url.clone(),
        admin_user_ids: std::env::var("WABI_ADMIN_USER_IDS")
            .unwrap_or_default()
            .split(',')
            .filter_map(|s| s.trim().parse::<i64>().ok())
            .collect(),
        blacklist_file,
        max_body_size: std::env::var("WABI_MAX_BODY_SIZE")
            .ok()
            .and_then(|s| s.parse::<usize>().ok()),
        lore: crate::config::LoreAddonConfig {
            enabled: std::env::var("WABI_LORE_ENABLED")
                .ok()
                .and_then(|s| s.parse::<bool>().ok())
                .unwrap_or(false),
            mode: std::env::var("WABI_LORE_MODE").unwrap_or_else(|_| "sidecar".into()),
            server_url: std::env::var("WABI_LORE_SERVER_URL")
                .unwrap_or_else(|_| "lore://localhost:10000".into()),
            binary_path: std::env::var("WABI_LORE_BINARY_PATH").unwrap_or_else(|_| "lore".into()),
            data_dir: std::env::var("WABI_LORE_DATA_DIR")
                .unwrap_or_else(|_| "/var/wabi/lore".into()),
            default_blob_max_size_mb: std::env::var("WABI_LORE_MAX_BLOB_MB")
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(1024),
            auto_create_repos: std::env::var("WABI_LORE_AUTO_CREATE")
                .ok()
                .and_then(|s| s.parse::<bool>().ok())
                .unwrap_or(true),
            recordings_channel_name: std::env::var("WABI_LORE_RECORDINGS_CHANNEL")
                .ok()
                .filter(|s| !s.is_empty()),
        },
    };

    // Ensure data directory exists
    std::fs::create_dir_all(&config.data_dir)?;

    // Ensure uploads directory exists
    std::fs::create_dir_all(&config.uploads_dir)?;

    info!("📡 Starting server on {}:{}", config.host, config.port);

    // Create application state
    let state = Arc::new(
        AppState::new_for_host(config.clone(), desktop_bootstrap_token, modules).await?,
    );
    if state.admin_peer_actions_granted().await {
        info!("staff_peer_actions: admins can act on other admins (owner switch is ON)");
    }
    if state.admins_may_delete_channels().await {
        info!("channel_deletion: admins may delete channels (owner setting)");
    }
    if !state.sync_name_rule().await {
        info!("account_names: look-alike names allowed, exact copies refused (owner setting)");
    }
    if state.bots_paused().await {
        info!("bots_paused: every bot is refused (the owner's switch is ON, or admin_policies.json cannot be read)");
    }
    // Create staging only after the missing-registry recovery guard inspects
    // uploads; an empty fresh instance must not look like lost upload history.
    std::fs::create_dir_all(format!("{}/.tmp", config.uploads_dir))?;
    if args.desktop_managed && state.needs_setup().await && !bound_addr.ip().is_loopback() {
        anyhow::bail!("Create the owner with local-only hosting before enabling LAN sharing");
    }

    // Auto-register the Hermes service bot on startup so cron jobs and
    // outbound deliveries can emit messages as this bot account.
    let hermes_state = state.clone();
    let hermes_operations = hermes_state.instance_operations.clone();
    hermes_operations.spawn(async move {
        match crate::api::bots::ensure_hermes_bot(&hermes_state).await {
            Ok(id) => tracing::info!("[bot:hermes] ready: {}", id),
            Err(e) => tracing::warn!("[bot:hermes] registration failed: {e}"),
        }
    });

    // Stale heartbeat detector: marks helpers offline if >120s since last heartbeat
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                let offline = state
                    .instance_operations
                    .run(
                        state
                            .node_registry
                            .mark_stale_nodes_offline(std::time::Duration::from_secs(120)),
                    )
                    .await;
                match offline {
                    Ok(nodes) => {
                        for node in nodes {
                            tracing::info!("[stale-detector] node {} marked offline", node.node_id);
                        }
                    }
                    Err(error) => {
                        tracing::error!("[stale-detector] node state could not be saved: {error}");
                    }
                }
            }
        });
    }

    // Stale job reaper: requeue jobs claimed by offline/helpers that vanished
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(300));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                let reaped =
                    state
                        .instance_operations
                        .run(state.job_queue.reap_stale_jobs(
                            &state.node_registry,
                            std::time::Duration::from_secs(600),
                        ))
                        .await;
                for job in reaped {
                    tracing::info!(
                        "[stale-job-reaper] job {} requeued (node vanished)",
                        job.job_id
                    );
                }
            }
        });
    }

    // Git backups of projects that changed.
    #[cfg(feature = "wabi-lore")]
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(300));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                crate::api::lore_backup::make_what_is_due(&state).await;
            }
        });
    }

    // Live room ephemeral reaper: evicts expired messages by TTL and enforces
    // the message cap for all live (session-only) channels every 5 seconds.
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                state
                    .instance_operations
                    .run(async {
                        let Some(io) = state.socket_io() else {
                            tracing::warn!(
                                "[live-reaper] SocketIo handle not available, skipping tick"
                            );
                            return;
                        };

                        // Snapshot the live channel set under the label lock.
                        let live_channels: Vec<String> = {
                            let labels = state.channel_auto_delete_label.read().await;
                            labels
                                .iter()
                                .filter(|(_, v)| v.as_str() == "live")
                                .map(|(k, _)| k.clone())
                                .collect()
                        };

                        for channel in &live_channels {
                            // Resolve per-channel TTL and cap.
                            let ttl = state
                                .live_channel_ttl_ms
                                .read()
                                .await
                                .get(channel)
                                .copied()
                                .unwrap_or(10 * 60 * 1000);
                            let cap = state
                                .live_channel_cap
                                .read()
                                .await
                                .get(channel)
                                .copied()
                                .unwrap_or(1000);
                            let now = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map(|d| d.as_millis() as i64)
                                .unwrap_or(0);

                            // Collect expired ids under a write lock, then drop lock and emit.
                            let expired_ids: Vec<String> = {
                                let mut session = state.session_messages.write().await;
                                let msgs = match session.get_mut(channel) {
                                    Some(msgs) => msgs,
                                    None => continue,
                                };
                                crate::state::reap_live_channel_buffer(msgs, ttl, cap, now)
                            };

                            // Emit message-deleted for each expired id (outside the lock).
                            for id in &expired_ids {
                                let payload =
                                    serde_json::json!({"channelId": channel, "messageId": id});
                                let _ = io
                                    .to(channel.clone())
                                    .emit("message-deleted", &payload)
                                    .await;
                            }

                            if !expired_ids.is_empty() {
                                tracing::debug!(
                                    "[live-reaper] channel {} evicted {} messages",
                                    channel,
                                    expired_ids.len()
                                );
                            }
                        }
                    })
                    .await;
            }
        });
    }

    // Durable retention sweep. Short policies need second-level precision;
    // the full channel scan still runs once a minute. Every pass uses the
    // persisted message timestamp so restart cannot extend a short timer.
    {
        let state = state.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut last_full_sweep: Option<std::time::Instant> = None;
            loop {
                interval.tick().await;
                state.instance_operations.run(async {
                    let full_sweep_due = last_full_sweep
                        .is_none_or(|last| last.elapsed() >= std::time::Duration::from_secs(60));
                    let channel_ids: Vec<String> = if full_sweep_due {
                        let channels = match state.wdb.list_channels(None).await {
                            Ok(channels) => channels,
                            Err(error) => {
                                tracing::warn!("[retention-reaper] failed to list channels: {error}");
                                return;
                            }
                        };
                        last_full_sweep = Some(std::time::Instant::now());
                        // Chats everyone deleted whose erase was cut short.
                        crate::conversation_erase::finish_pending(&state).await;
                        crate::upload_uses::sweep_waiting(&state).await;
                        let listed = channels
                            .into_iter()
                            .map(|channel| channel.channel_id)
                            .collect();
                        // Deleted DMs and groups drop out of the channel list;
                        // an exact retention entry still reaches them.
                        let sidecar_keys: Vec<String> = match api::retention_policy::all(&state.config.data_dir) {
                            Ok(entries) => entries.into_keys().collect(),
                            Err(error) => {
                                tracing::warn!("[retention-reaper] failed to read retention entries: {error}");
                                Vec::new()
                            }
                        };
                        api::retention_policy::sweep_ids(listed, sidecar_keys)
                    } else {
                        state
                            .fast_retention_channels
                            .read()
                            .await
                            .iter()
                            .cloned()
                            .collect()
                    };
                    // Said at the start; not again for every room.
                    if state.seen_files.waits_for("channel_retention.json") {
                        return;
                    }
                    let now_micros = chrono::Utc::now().timestamp_micros();
                    for channel_id in channel_ids {
                        if let Err(error) = api::retention_policy::sweep_expired_channel(
                            &state, &channel_id, now_micros, 1000,
                        ).await {
                            tracing::warn!(channel = %channel_id, "[retention-reaper] sweep failed: {error}");
                        }
                    }
                }).await;
            }
        });
    }

    // Initialize the Tailcat private-access transport: load persisted
    // settings and auto-respawn the listener if it was enabled before a
    // restart. Disabled (the default) = no subprocess, zero footprint.
    state.tailcat.init().await;

    // Spawn the periodic cleanup task for expired blacklist entries.
    // WABI_AUDIT_REPORT.md #6 + WABI_BAN_SYSTEM_MEMORY_FIX.md.
    // JoinHandle is dropped — the task runs until process exit. Future
    // work: store in AppState for graceful shutdown.
    let blacklist_arc = state.blacklist.read().await.clone();
    if let Some(mgr) = blacklist_arc {
        let _blacklist_cleanup_handle = crate::blacklist::spawn_blacklist_cleanup_loop(
            mgr,
            state.instance_operations.clone(),
        );
    }
    let _storage_watch = spawn_storage_watch(&state);
    crate::project_rules::spawn(state.clone());
    // Lists the disk refused (it was full, for example) are saved once it takes them again.
    let lists = state.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            lists.instance_operations.run(async { lists.seen_files.note() }).await;
            if lists.blob_registry.is_unsaved() || (lists.media_registry.is_unsaved() && !lists.media_registry.is_damaged()) {
                lists.instance_operations.run(async {
                    lists.blob_registry.save_again().await;
                    lists.media_registry.save_again().await;
                }).await;
            }
        }
    });
    let _timeout_repeat_handle = crate::api::livekit_removal::spawn_timeout_repeat_loop(&state);

    // WDB had a one-time "register the ingest key with the database"
    // call. WDB has no equivalent. The block was removed in the WDB
    // migration; ingest is handled by WdbAdapter::bootstrap_ingest_key
    // (a no-op stub for compat) and the WDB command pipeline.

    // WDB had a one-time "seed default channels" call. WDB creates
    // channels on demand via the create_channel endpoint. Block removed.

    // Initialize Lore addon service if enabled
    #[cfg(feature = "wabi-lore")]
    // Lore is compiled in, but the runtime switch (env → persisted → off) decides
    // whether this process tries to attach to the Lore service at all.
    let lore_addon_enabled = state
        .addon_enabled("lore", Some("WABI_LORE_ENABLED"), false)
        .await;
    #[cfg(feature = "wabi-lore")]
    if lore_addon_enabled {
        let lore_config = crate::lore::LoreConfig {
            enabled: true,
            mode: match config.lore.mode.as_str() {
                "embedded" => crate::lore::LoreMode::Embedded,
                "remote" => crate::lore::LoreMode::Remote,
                _ => crate::lore::LoreMode::Sidecar,
            },
            lore_server_url: config.lore.server_url.clone(),
            lore_binary_path: std::path::PathBuf::from(&config.lore.binary_path),
            lore_data_dir: std::path::PathBuf::from(&config.lore.data_dir),
            default_blob_max_size_mb: config.lore.default_blob_max_size_mb,
            recordings_channel_name: config
                .lore
                .recordings_channel_name
                .clone()
                .unwrap_or_else(|| "Recordings".into()),
        };
        let service = crate::lore::LoreService::new(lore_config);
        if let Err(e) = service.health_check().await {
            tracing::warn!("[lore] Health check failed: {} — Lore addon disabled", e);
        } else {
            // Rehydrate the in-memory repo index from durable WDB records so
            // Lore survives a restart (the index is not persisted on its own).
            if let Ok(records) = state.wdb.list_lore_repos().await {
                if !records.is_empty() {
                    let count = records.len();
                    service
                        .load_existing_repos(
                            records
                                .into_iter()
                                .map(|r| crate::lore::LoreRepoSeed {
                                    channel_id: r.channel_id,
                                    repo_name: r.repo_name,
                                    lore_server_url: r.lore_server_url,
                                    created_by: r.created_by,
                                    created_at_micros: r.created_at_micros,
                                })
                                .collect(),
                        )
                        .await;
                    tracing::info!("[lore] Rehydrated {} Lore repo(s) from WDB", count);
                }
            }
            let lore_service = Arc::new(service);
            state.set_lore_service(lore_service).await;
            tracing::info!("[lore] Lore addon initialized");
        }
    }

    // Build the full application router. Extracted into app_router.rs so
    // integration tests can exercise the static SPA fallback (it lives on
    // this router, not inside create_api_router). The Socket.IO layer is
    // created there too — it must be added before the router is finalised.
    let app = crate::app_router::build_app_router(state.clone());

    if let Some((_, port)) = &operator_door {
        let _ = state.operator_port.set(*port);
    }

    // This record is address discovery only; supervisors must still check
    // /readyz and /api/setup/status while observing child liveness.
    if args.print_bound_address {
        print_bound_address(bound_addr)?;
    }

    info!("✅ Server ready on {}", bound_addr);
    info!("🌐 Frontend: http://localhost:{}", config.port);
    info!("🔌 API: http://localhost:{}/api", config.port);
    let (door_stop, door_stopped) = tokio::sync::watch::channel(());
    let door_task = match operator_door {
        Some((door, port)) => {
            info!("🔧 Operator break-glass on 127.0.0.1:{port} (loopback only)");
            let router = crate::app_router::build_operator_router(state.clone());
            let mut stopped = door_stopped;
            Some(tokio::spawn(
                axum::serve(door, router.into_make_service_with_connect_info::<SocketAddr>())
                    .with_graceful_shutdown(async move {
                        // Fires when the main listener starts its graceful
                        // shutdown, or when that future is dropped.
                        let _ = stopped.changed().await;
                    })
                    .into_future(),
            ))
        }
        None => {
            info!("🔧 Operator break-glass is off: set WABI_OPERATOR_SECRET to serve it on 127.0.0.1 only");
            None
        }
    };

    let shutdown_state = state.clone();
    let (drain, draining) = tokio::sync::oneshot::channel::<()>();
    let serving = axum::serve(
        answers_at_once(listener),
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        wait_for_shutdown(args.shutdown_on_stdin_close).await;
        let _ = door_stop.send(());
        #[cfg(target_os = "linux")]
        if let Some(publisher) = &shutdown_state.recovery_publication {
            if let Err(error) = publisher.shutdown().await {
                tracing::error!("Recovery publication drain failed: {error}");
            }
        }
        // SocketIo owns SioState, which owns AppState. Remove this back
        // reference so runtime task teardown can drop the engine and its
        // lock after requests drain; close alone leaves an Arc cycle.
        let io = shutdown_state
            .sio
            .write()
            .expect("Socket.IO handle lock poisoned")
            .take();
        if let Some(io) = io {
            if tokio::time::timeout(std::time::Duration::from_secs(5), io.close())
                .await
                .is_err()
            {
                tracing::warn!("Socket.IO close exceeded 5 seconds during shutdown");
            }
        }
        shutdown_state.checkpoint_jobs.shutdown_peer_verification().await;
        shutdown_state.tailcat.shutdown().await;
        let _ = drain.send(());
    })
    .into_future();
    // Requests under way are finished, but one that never ends must not hold
    // the stop until the machine kills the server: then nothing below runs.
    let server_result = tokio::select! {
        result = serving => result,
        () = async {
            if draining.await.is_err() { std::future::pending::<()>().await; }
            tokio::time::sleep(DRAIN_AT_MOST).await;
        } => {
            tracing::warn!("Unfinished requests were cut off at the stop");
            Ok(())
        }
    };
    #[cfg(feature = "wabi-lore")]
    crate::api::lore::end_changes().await;
    // The door's stop signal was sent, or its sender dropped with the future.
    let door_result = match door_task {
        Some(mut task) => match tokio::time::timeout(std::time::Duration::from_secs(1), &mut task).await {
            Ok(result) => result.map_err(anyhow::Error::from).and_then(|r| r.map_err(anyhow::Error::from)),
            Err(_) => { task.abort(); Ok(()) }
        },
        None => Ok(()),
    };

    // Also drain after an unexpected serve error or a cancelled graceful
    // waiter. Retained supervision returns the actual repeated terminal
    // result; it must not report success merely because stop was requested.
    #[cfg(target_os = "linux")]
    let publication_result = match &state.recovery_publication {
        Some(publisher) => publisher.shutdown().await,
        None => Ok(()),
    };
    // A settings file made in the last minute is missed too if it is gone at the next start.
    state.seen_files.note();
    write_last_snapshot(&state).await;
    server_result?;
    door_result?;
    #[cfg(target_os = "linux")]
    publication_result?;

    info!("Server shut down gracefully");
    Ok(())
}

/// How long a stop waits for requests under way.
const DRAIN_AT_MOST: std::time::Duration = std::time::Duration::from_secs(4);

/// Write the storage engine's last snapshot, so that the next start does not
/// read the log since the one before. On a thread of its own, because leaving
/// the runtime would wait for a blocking task: a disk that does not answer
/// costs a longer next start, never a stop that hangs.
async fn write_last_snapshot(state: &Arc<AppState>) {
    let (done, written) = tokio::sync::oneshot::channel();
    let state = state.clone();
    let started = std::thread::Builder::new().name("wabi-last-snapshot".into()).spawn(move || {
        let _ = done.send(state.wdb.engine().write_last_snapshot());
    });
    if let Err(error) = started {
        tracing::warn!("The last snapshot was not written: {error}");
        return;
    }
    match tokio::time::timeout(std::time::Duration::from_secs(20), written).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(error))) => tracing::warn!("The last snapshot was not written: {error}"),
        Ok(Err(_)) | Err(_) => tracing::warn!("The last snapshot was not finished in time; the next start reads more of the log"),
    }
}

/// Default port of the operator door when `WABI_OPERATOR_PORT` is unset.
pub const DEFAULT_OPERATOR_PORT: u16 = 3091;

/// Where the operator door opens (owner's answer 44). Pure, so every case is
/// testable without binding anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OperatorDoor {
    /// No operator secret: no door.
    Closed,
    /// `WABI_OPERATOR_PORT` names the port.
    Explicit(u16),
    /// No `WABI_OPERATOR_PORT`: the default port.
    Defaulted(u16),
    /// No `WABI_OPERATOR_PORT`, and the default is the main port.
    DefaultedConflict,
    /// `WABI_OPERATOR_PORT` is malformed or the main port.
    Invalid(String),
}

pub fn operator_door_plan(
    secret: Option<&str>,
    port: Option<&std::ffi::OsStr>,
    main_port: u16,
) -> OperatorDoor {
    // A value that is set but is not valid UTF-8 is malformed, not unset: it
    // must refuse the start like any other bad value (choice for 44).
    let port = match port.map(|p| p.to_str().ok_or(p)) {
        None => None,
        Some(Ok(text)) => Some(text.trim()).filter(|p| !p.is_empty()),
        Some(Err(raw)) => {
            if secret.is_none_or(str::is_empty) {
                tracing::warn!(
                    "WABI_OPERATOR_PORT is set but WABI_OPERATOR_SECRET is not; the operator door stays closed"
                );
                return OperatorDoor::Closed;
            }
            return OperatorDoor::Invalid(format!(
                "WABI_OPERATOR_PORT must be a free port other than the main port (got {:?}, which is not valid text)",
                raw.to_string_lossy()
            ));
        }
    };
    if secret.is_none_or(str::is_empty) {
        if port.is_some() {
            tracing::warn!(
                "WABI_OPERATOR_PORT is set but WABI_OPERATOR_SECRET is not; the operator door stays closed"
            );
        }
        return OperatorDoor::Closed;
    }
    match port {
        None if main_port == DEFAULT_OPERATOR_PORT => OperatorDoor::DefaultedConflict,
        None => OperatorDoor::Defaulted(DEFAULT_OPERATOR_PORT),
        Some(value) => match value.parse::<u16>() {
            Ok(p) if p != 0 && p != main_port => OperatorDoor::Explicit(p),
            _ => OperatorDoor::Invalid(format!(
                "WABI_OPERATOR_PORT must be a free port other than the main port (got {value:?})"
            )),
        },
    }
}

/// What reaches the log file. The storage engine's warnings always do: a first
/// start that rebuilds, a full disk and a skipped commit are only said there.
/// A level the operator set for everything, or for `wabidb`, is left alone.
fn log_filter(rust_log: &str) -> tracing_subscriber::EnvFilter {
    let covers_engine = rust_log
        .split(',')
        .map(str::trim)
        .any(|part| !part.is_empty() && (!part.contains('=') || part.starts_with("wabidb")));
    let mut filter = tracing_subscriber::EnvFilter::builder().parse_lossy(rust_log);
    for directive in ["wabi_server=info", "tower_http=debug"] {
        filter = filter.add_directive(directive.parse().expect("a fixed log directive"));
    }
    if !covers_engine {
        filter = filter.add_directive("wabidb=warn".parse().expect("a fixed log directive"));
    }
    filter
}

/// Say that the database takes no more writes, on the screen and in the log, and
/// say it again: the disk may have been too full for the first line.
///
/// Writing does not start again by itself. After a write that failed half way
/// the running engine cannot know what reached the disk; a new start reads the
/// files and finds out.
fn spawn_storage_watch(state: &Arc<AppState>) -> tokio::task::JoinHandle<()> {
    let state = Arc::downgrade(state);
    tokio::spawn(async move {
        let mut said: Option<std::time::Instant> = None;
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let Some(state) = state.upgrade() else { return };
            let Some(reason) = state.wdb.engine().halt_reason() else { continue };
            if said.is_some_and(|at| at.elapsed() < std::time::Duration::from_secs(600)) {
                continue;
            }
            said = Some(std::time::Instant::now());
            let told = storage_stopped_text(&reason);
            tracing::error!("{told}");
            eprintln!("{told}");
        }
    })
}

fn storage_stopped_text(reason: &str) -> String {
    let reason = reason.replace("INTERNAL INVARIANT VIOLATED: ", "");
    format!(
        "Wabi takes no more messages or changes until it is restarted; reading still works. The database reported: {reason}. \
         If the disk is full, make room first. Then restart the server. Everything it had confirmed as saved is kept. \
         More: docs/deployment/BACKUP_AND_RECOVERY.md, \"After a full disk\"."
    )
}

/// The listener with `TCP_NODELAY` on every connection it accepts: each part of
/// an answer leaves at once, also a small one.
fn answers_at_once(
    listener: TcpListener,
) -> axum::serve::TapIo<TcpListener, fn(&mut tokio::net::TcpStream)> {
    fn at_once(connection: &mut tokio::net::TcpStream) {
        if let Err(error) = connection.set_nodelay(true) {
            tracing::debug!(%error, "TCP_NODELAY could not be set");
        }
    }
    axum::serve::ListenerExt::tap_io(listener, at_once as fn(&mut tokio::net::TcpStream))
}

#[cfg(test)]
mod answers_at_once_tests {
    use super::*;
    use axum::serve::Listener;

    /// Without it the system holds back the second part of a small answer until
    /// the first is confirmed, and a client may take 40 ms to confirm: a small
    /// picture took 46 ms instead of 2, and eight people writing at once got
    /// half as many messages through (docs/plans/2026-12-23-update-rehearsal.md).
    #[tokio::test]
    async fn an_accepted_connection_does_not_hold_small_answers_back() {
        let listener = TcpListener::from_std(listener::bind_configured("127.0.0.1", 0).unwrap()).unwrap();
        let address = listener.local_addr().unwrap();
        let mut listener = answers_at_once(listener);
        let client = tokio::spawn(tokio::net::TcpStream::connect(address));
        let (accepted, _) = Listener::accept(&mut listener).await;
        assert!(accepted.nodelay().unwrap());
        client.await.unwrap().unwrap();
    }
}

#[cfg(test)]
mod operator_door_tests {
    use super::{operator_door_plan, OperatorDoor};
    use std::ffi::OsStr;

    #[test]
    fn engine_warnings_reach_the_log_unless_the_operator_chose_a_level() {
        for (rust_log, expected) in
            [("", "wabidb=warn"), ("wabi_server=debug", "wabidb=warn"), ("wabidb=debug", "wabidb=debug")]
        {
            let filter = super::log_filter(rust_log).to_string();
            assert!(filter.split(',').any(|part| part == expected), "{rust_log:?}: {filter}");
        }
        assert!(!super::log_filter("debug").to_string().contains("wabidb"));
    }

    #[test]
    fn operator_door_plan_follows_answer_44() {
        let s = Some("secret");
        let p = |v: &'static str| Some(OsStr::new(v));
        assert_eq!(operator_door_plan(None, None, 3001), OperatorDoor::Closed);
        assert_eq!(operator_door_plan(None, p("4000"), 3001), OperatorDoor::Closed);
        assert_eq!(operator_door_plan(Some(""), p("4000"), 3001), OperatorDoor::Closed);
        assert_eq!(operator_door_plan(s, None, 3001), OperatorDoor::Defaulted(3091));
        assert_eq!(operator_door_plan(s, p(""), 3001), OperatorDoor::Defaulted(3091));
        assert_eq!(operator_door_plan(s, None, 3091), OperatorDoor::DefaultedConflict);
        assert_eq!(operator_door_plan(s, p("4001"), 3001), OperatorDoor::Explicit(4001));
        for bad in ["abc", "3001", "0", "65536", "-1"] {
            assert!(
                matches!(operator_door_plan(s, p(bad), 3001), OperatorDoor::Invalid(ref m) if m.contains("WABI_OPERATOR_PORT")),
                "{bad}"
            );
        }
    }

    /// A value that is set but is not valid UTF-8 is malformed: it refuses the
    /// start like any other bad value, and does not count as unset (which
    /// would open the door on the default port).
    #[cfg(unix)]
    #[test]
    fn operator_door_plan_refuses_a_port_that_is_not_text() {
        use std::os::unix::ffi::OsStrExt;
        let bad = OsStr::from_bytes(b"30\xff91");
        let plan = operator_door_plan(Some("secret"), Some(bad), 3001);
        assert!(
            matches!(plan, OperatorDoor::Invalid(ref m) if m.contains("WABI_OPERATOR_PORT")),
            "{plan:?}"
        );
    }
}

fn print_bound_address(address: SocketAddr) -> std::io::Result<()> {
    use std::io::Write;
    let record = serde_json::json!({
        "event": "wabi-listener-bound", "protocolVersion": 1,
        "pid": std::process::id(), "address": address.to_string(),
    });
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{record}")?;
    stdout.flush()
}
