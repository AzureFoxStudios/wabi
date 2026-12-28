//! API route handlers

pub mod addons;
pub mod admin;
pub mod albums;
pub mod auth;
pub mod blobs;
pub mod ai_connect;
mod ai_gallery;
mod ai_notifications;
pub(crate) mod ai_private_chat;
mod ai_workflow;
mod ai_tools;
mod ai_dispatch;
pub mod bot_sponsors;
pub mod bots;
pub mod cad;
pub mod calls;
pub mod channels;
pub mod community;
pub mod conversation_bots;
pub mod conversation_notes;
pub mod e2ee;
pub mod emoji;
pub mod field;
pub mod file_offers;
pub mod following;
pub mod forum;
mod forum_extras;
pub mod friends;
pub mod gallery;
pub mod incidents;
mod incoming_file;
pub mod jobs;
pub mod lan;
#[cfg(feature = "wabi-lore")]
pub mod lore;
#[cfg(feature = "wabi-lore")]
mod lore_auth;
#[cfg(feature = "wabi-lore")]
pub mod lore_backup;
pub mod livekit_removal;
pub mod media;
pub mod media_permissions;
pub(crate) mod voice_policy;
pub(crate) mod voice_self_state;
pub(crate) mod media_node_catalog;
pub mod member_ai;
pub mod member_ai_connect;
pub mod member_ai_log;
pub mod member_ai_rooms;
pub mod member_ai_wake;
pub mod messages;
pub mod nodes;
pub mod operator;
mod path_util;
pub mod payments;
pub mod places;
pub mod preview;
pub mod push;
pub mod privacy;
pub(crate) mod profile_page;
mod project_briefing;
mod project_decisions;
mod project_reviews;
mod project_search;
mod project_workroom;
pub mod project_tasks;
pub mod project_runs;
pub mod public;
pub mod retention_policy;
mod room_ai_accounts;
pub mod routes;
pub mod server_center;
pub mod server_rules;
pub mod staff_resets;
pub mod standby;
pub mod steam;
pub mod sync;
pub mod tailcat;
pub mod upload;
pub mod upload_links;
pub mod user;
pub mod whiteboard;
pub mod wiki;
mod wiki_lookup;

pub mod games;
pub mod invites;

pub mod boosters;
pub mod network_health;

pub mod service_access;

pub mod whiteboard_policy;
pub mod workspace;
pub(crate) mod workspace_crdt;
mod workspace_present;
