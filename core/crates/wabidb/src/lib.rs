//! WabiDB: what a Wabi server stores, in one SQLite file.
//!
//! The server sends **commands** (`command`). The engine (`engine`) hands them
//! to the one thread that writes (`store::writer`), which checks them
//! (`projections::admission`), turns their events into rows (`projections`) and
//! saves them. Everybody else reads the rows, at any time and side by side.
//!
//! - A command that was answered is on the disk and in every read (test:
//!   `tests::store_flow::an_answered_change_is_there_for_everybody`). One that
//!   was refused left nothing behind (test:
//!   `tests::store_flow::a_failed_change_takes_nothing_with_it`).
//! - Changes are numbered without gaps, in the order they were saved
//!   (`commit_seq`). A number is never given twice (test:
//!   `tests::store_flow::numbers_go_on_after_a_restart`).
//! - One process owns a data folder at a time (test:
//!   `engine::process_lock_tests`).
//! - What is deleted is gone from the files too (test:
//!   `tests::store_flow::deleted_text_is_in_no_file`).
//!
//! `docs/architecture/STORAGE_FORMAT.md` describes the file and
//! `docs/architecture/PERSISTENCE_MODEL.md` what the server can rely on.
//!
//! Until the end of 2026 the engine kept a log of all events, with the tables
//! beside it. `import` brings such a folder over at the first start.

pub mod command;
pub mod commands;
pub mod domain;
pub mod domain_modules;
pub mod engine;
pub mod error;
pub mod fingerprint;
pub mod format;
mod import;
pub mod inspect;
pub mod projections;
pub mod storage;
pub mod store;
pub mod stream_identity;
#[cfg(test)]
mod tests;
