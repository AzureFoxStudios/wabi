//! Wabi Server library crate.
//! The whole server lives here; `main.rs` only calls [`startup::run`].

pub mod adapter;
pub mod address_block;
pub mod addon_switches;
pub mod ai_spaces;
pub mod anchor;
pub mod api;
pub mod app_router;
pub mod auth_extractor;
pub(crate) mod auth_credentials;
pub(crate) mod auth_revocations;
pub(crate) mod recovery_codes;
pub mod blacklist;
pub mod blobs;
pub mod bootstrap_guard;
pub mod bot_delivery;
pub mod ai_connections;
pub(crate) mod ai_news;
pub mod ai_dispatch;
pub mod ai_seen;
pub mod project_presence;
pub mod project_rules;
pub mod bot_conversation;
pub mod bot_policy;
pub mod bot_registry;
pub mod bot_sponsor;
pub mod bot_surface_limits;
pub mod bot_work_log;
pub mod call_access;
pub mod channel_access;
pub mod conversation_erase;
pub mod conversation_hidden;
pub mod domain_modules;
pub mod downtime;
pub mod config;
pub mod community_roster;
pub mod community_setup;
pub mod device_proof;
pub mod error;
pub mod event_budget;
pub mod forum_extras;
pub mod forum_votes;
pub mod guest_departure;
pub(crate) mod guest_visibility;
pub mod helper_api;
pub mod instance_sidecars;
pub mod instance_operations;
pub mod instance_checkpoint;
pub mod checkpoint_jobs;
pub mod game_rooms;
#[cfg(target_os = "linux")]
pub mod recovery_peer_jobs;
#[cfg(target_os = "linux")]
pub mod recovery_node;
#[cfg(target_os = "linux")]
pub(crate) mod recovery_publication_jobs;
pub mod instance_archive;
pub(crate) mod helper_client;
pub mod jobs;
pub mod lan;
pub mod listener;
pub mod login_guard;
pub mod mdns;
pub mod media;
pub mod member_ai;
pub mod member_ai_use;
pub mod member_ai_wake;
pub(crate) mod message_content;
pub mod metrics;
pub mod named_accounts;
pub mod nodes;
pub mod owner_handover;
pub(crate) mod personal_planner;
pub mod private_file_removal;
pub mod push_store;
pub mod rate_limit;
pub(crate) mod room_news;
pub mod replication_transport;
pub mod secret_compare;
pub mod secrets;
pub mod seen_files;
pub mod sidecar_store;
pub mod small_copies;
pub mod small_files;
pub mod socketio;
pub mod standby;
pub mod startup;
pub mod state;
pub mod upload_links;
pub mod upload_registry;
pub mod upload_uses;
pub mod web_push;
pub mod websocket;
pub mod writing_limits;
// Test binaries only: the one wabi-consensus fork gate source, included
// rather than copied or exported. This crate's test child spawns and the
// flock acquisitions racing them go through it (see that file).
#[cfg(test)]
#[path = "../../wabi-consensus/src/fork_gate.rs"]
mod fork_gate;
// Test binaries only: the Engine.IO polling reader the integration tests use,
// included so the unit-test socket fixture reads the connect answer with the
// same code and the same deadline instead of a copy.
#[cfg(test)]
#[path = "../tests/fixtures/socket_connect.rs"]
mod socket_connect;
// Test binaries only: installs the stand-in `lore` program the API unit tests
// run, without this process ever holding it open for writing (see that file).
#[cfg(all(test, unix, feature = "wabi-lore"))]
#[path = "../tests/fixtures/fake_program.rs"]
mod fake_program;

#[cfg(feature = "wabi-lore")]
pub mod lore;
pub mod lore_roles;
