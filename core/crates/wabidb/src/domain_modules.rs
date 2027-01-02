//! Domain modules: projections and events supplied by a crate outside the
//! engine.
//!
//! A domain module is a named, versioned projection over its own event
//! types. The host passes its modules to
//! [`WabiDbEngine::open_with_modules`](crate::engine::WabiDbEngine::open_with_modules);
//! nothing in the engine names any particular module.
//!
//! What the engine guarantees a module:
//!
//! - **Its own namespace.** Event types are `<id>.<name>`, stream ids start
//!   with `<id>.`, and its indexes are stored as `domain.<id>.<index>`. A
//!   module cannot name a core event type or index.
//! - **Indexes that match its events.** Unlike the events of the server itself,
//!   a module's events are kept (table `module_events`), and the database says
//!   which version of the module built its indexes. A module that is new to the
//!   folder or changed its `version` has its indexes dropped and built again
//!   from all of its events when the engine opens. Bump `version` whenever
//!   `apply` would produce different indexes from the same events.
//! - **The same durability as core events.** A module's events go through
//!   the single writer; events and indexes are saved in one step, before the
//!   write returns.
//!
//! What it does not have yet: tables with columns (an index is an ordered map
//! of bytes), admission checks inside the writer, gap-free number series, and
//! command ids that survive a restart.
//!
//! An engine opened without a module keeps that module's events and indexes.

use crate::error::{Result, WabiError};
use crate::projections::handler::{DurableEvent, Projection};
use crate::store::{self, ProjectionState};
use rusqlite::params;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

/// Prefix of every domain index name in the projection state.
pub(crate) const INDEX_PREFIX: &str = "domain.";

/// The projection of one domain module. Called once per event, in the order
/// they were written, live and in a rebuild alike; it must depend on nothing
/// but the event and what it reads back through `indexes`.
pub trait DomainProjection: Send + Sync {
    fn apply(&self, event: &DurableEvent, indexes: &DomainIndexes<'_>) -> Result<()>;
}

/// A domain module as registered with the engine.
#[derive(Clone)]
pub struct DomainModule {
    /// Lower-case identifier: a letter, then up to 31 letters, digits or `_`.
    pub id: &'static str,
    /// Version of the projection logic. A change rebuilds this module's
    /// indexes from its events at the next open.
    pub version: u32,
    /// Every event type the module writes or has ever written, each starting
    /// with `<id>.`. Only listed types reach `apply`, in a rebuild too, so a
    /// type that is no longer written stays listed: removing it leaves those
    /// events out of the rebuilt indexes. (The events are kept; listing the
    /// type again and changing `version` brings them back.)
    pub event_types: &'static [&'static str],
    pub projection: Arc<dyn DomainProjection>,
}

impl std::fmt::Debug for DomainModule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DomainModule")
            .field("id", &self.id)
            .field("version", &self.version)
            .field("event_types", &self.event_types)
            .finish()
    }
}

fn invalid(reason: String) -> WabiError {
    WabiError::Validation { command: "register_domain_module".into(), reason }
}

fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && id.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '.')
}

/// Check a set of modules before anything is opened.
pub(crate) fn validate(modules: &[DomainModule]) -> Result<()> {
    let mut ids = HashSet::new();
    for module in modules {
        if !valid_id(module.id) {
            return Err(invalid(format!(
                "domain id {:?} must be a lower-case letter followed by up to 31 lower-case \
                 letters, digits or underscores",
                module.id
            )));
        }
        if !ids.insert(module.id) {
            return Err(invalid(format!("domain {:?} is registered twice", module.id)));
        }
        if module.event_types.is_empty() {
            return Err(invalid(format!("domain {:?} registers no event types", module.id)));
        }
        for event_type in module.event_types {
            if !owns(module.id, event_type) {
                return Err(invalid(format!(
                    "event type {event_type:?} of domain {:?} must be \"{}.<name>\" in lower-case \
                     letters, digits, underscores and dots",
                    module.id, module.id
                )));
            }
        }
    }
    Ok(())
}

/// Whether `name` (an event type or a stream id) belongs to domain `id`.
fn owns(id: &str, name: &str) -> bool {
    name.strip_prefix(id).and_then(|rest| rest.strip_prefix('.')).is_some_and(valid_name)
}

/// The name under which a domain's index is stored.
fn index_name(id: &str, index: &str) -> String {
    format!("{INDEX_PREFIX}{id}.{index}")
}

/// A module's view of the tables: its own indexes and nothing else. Index
/// names are lower-case letters, digits and underscores; an invalid name
/// panics, since it is a constant in the module's code.
pub struct DomainIndexes<'a> {
    state: &'a ProjectionState,
    id: &'a str,
}

impl DomainIndexes<'_> {
    fn name(&self, index: &str) -> String {
        assert!(
            !index.is_empty() && index.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_'),
            "invalid domain index name {index:?}"
        );
        index_name(self.id, index)
    }

    pub fn put(&self, index: &str, key: Vec<u8>, value: Vec<u8>) -> Result<()> {
        self.state.insert(&self.name(index), key, value)
    }

    /// Returns whether the key was present.
    pub fn delete(&self, index: &str, key: &[u8]) -> Result<bool> {
        self.state.remove(&self.name(index), key)
    }

    pub fn get(&self, index: &str, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.state.get(&self.name(index), key)
    }

    /// Every entry whose key starts with `prefix`, in key order.
    pub fn scan_prefix(&self, index: &str, prefix: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        let mut out = Vec::new();
        self.state.prefix_scan(&self.name(index), prefix, |k, v| out.push((k.to_vec(), v.to_vec())))?;
        Ok(out)
    }
}

/// Read access to one module's indexes from outside the projection, for
/// request handlers. A write is visible here as soon as it returns.
#[derive(Clone)]
pub struct DomainReader {
    pub(crate) state: Arc<ProjectionState>,
    pub(crate) id: &'static str,
}

impl DomainReader {
    fn view(&self) -> DomainIndexes<'_> {
        DomainIndexes { state: &self.state, id: self.id }
    }

    pub fn get(&self, index: &str, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.view().get(index, key)
    }

    /// Every entry whose key starts with `prefix`, in key order.
    pub fn scan_prefix(&self, index: &str, prefix: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        self.view().scan_prefix(index, prefix)
    }
}

/// One event a module asks the engine to write.
#[derive(Debug, Clone)]
pub struct DomainEvent {
    /// Must start with `<id>.`. A command may write at most one event per
    /// stream.
    pub stream_id: String,
    /// One of the module's registered event types.
    pub event_type: String,
    /// The event body. The engine keeps it and does not read it.
    pub payload: Vec<u8>,
}

/// Check that `events` may be written by domain `id`.
pub(crate) fn check_events(id: &str, registered: &[&str], events: &[DomainEvent]) -> Result<()> {
    let refuse = |reason: String| WabiError::Validation { command: format!("{id}.write"), reason };
    if events.is_empty() {
        return Err(refuse("a command must write at least one event".into()));
    }
    let mut streams = HashSet::new();
    for event in events {
        if !registered.contains(&event.event_type.as_str()) {
            return Err(refuse(format!("event type {:?} is not registered by this domain", event.event_type)));
        }
        if !owns(id, &event.stream_id) || !crate::stream_identity::is_safe_stream_id(&event.stream_id) {
            return Err(refuse(format!(
                "stream id {:?} must be \"{id}.<name>\" in lower-case letters, digits, underscores and dots",
                event.stream_id
            )));
        }
        if !streams.insert(event.stream_id.as_str()) {
            return Err(refuse(format!("two events for stream {:?} in one command", event.stream_id)));
        }
    }
    Ok(())
}

/// The engine-side handler wrapping a module's projection.
pub(crate) struct DomainHandler {
    module: DomainModule,
}

impl DomainHandler {
    pub(crate) fn new(module: DomainModule) -> Self {
        Self { module }
    }
}

impl Projection for DomainHandler {
    fn event_type(&self) -> &str {
        self.module.event_types[0]
    }

    fn event_types(&self) -> Vec<&str> {
        self.module.event_types.to_vec()
    }

    fn apply(&self, event: &DurableEvent, state: &ProjectionState) -> Result<()> {
        keep_event(state, self.module.id, event)?;
        self.module.projection.apply(event, &DomainIndexes { state, id: self.module.id })
    }
}

/// Keep an event of a module, so that its indexes can be made again.
pub(crate) fn keep_event(state: &ProjectionState, module: &str, event: &DurableEvent) -> Result<()> {
    state.write(|sql| {
        sql.prepare_cached(
            "INSERT INTO module_events (module, seq, stream, type, payload) VALUES (?1, ?2, ?3, ?4, ?5)",
        )
        .and_then(|mut statement| {
            statement.execute(params![
                module,
                event.commit_seq as i64,
                event.stream_id,
                event.event_type,
                event.payload
            ])
        })
        .map(drop)
        .map_err(store::sql_error)
    })
}

/// The events of all modules, in the order they were written. Only a server
/// with modules has the table.
const EVENTS_TABLE: &str = "
CREATE TABLE IF NOT EXISTS module_events (
    id INTEGER PRIMARY KEY,
    module TEXT NOT NULL,
    seq INTEGER NOT NULL,
    stream TEXT NOT NULL,
    type TEXT NOT NULL,
    payload BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS module_events_by_module ON module_events (module, id);
";

/// Make room for the events of modules, when there are any modules.
pub(crate) fn prepare(state: &ProjectionState, modules: &[DomainModule]) -> Result<()> {
    if modules.is_empty() {
        return Ok(());
    }
    state.write(|sql| sql.execute_batch(EVENTS_TABLE).map_err(store::sql_error))
}

/// Build the indexes of every module again that the database holds at another
/// version, or not at all. Runs before anybody else is let in, as one change.
pub(crate) fn bring_up_to_date(state: &ProjectionState, modules: &[DomainModule]) -> Result<()> {
    prepare(state, modules)?;
    for module in modules {
        let name = format!("module.{}", module.id);
        let built_by = state.read(|sql| store::schema::read_about::<i64>(sql, &name))?;
        if built_by == Some(i64::from(module.version)) {
            continue;
        }
        for table in state.table_names() {
            if table.starts_with(&index_name(module.id, "")) {
                state.clear_table(&table)?;
            }
        }
        let indexes = DomainIndexes { state, id: module.id };
        let (mut last, mut events) = (0i64, 0u64);
        while let Some((id, event)) = next_event(state, module.id, last)? {
            last = id;
            if module.event_types.contains(&event.event_type.as_str()) {
                module.projection.apply(&event, &indexes)?;
                events += 1;
            }
        }
        state.write(|sql| {
            store::schema::write_about(sql, &name, i64::from(module.version)).map_err(store::sql_error)
        })?;
        if events > 0 {
            tracing::info!("domain module {:?} is at version {} now, from {events} events", module.id, module.version);
        }
    }
    Ok(())
}

/// The modules with indexes in the database, with the versions that built them.
pub(crate) fn versions(state: &ProjectionState) -> Result<BTreeMap<String, u32>> {
    state.read(|sql| {
        sql.prepare("SELECT substr(name, 8), value FROM about WHERE name LIKE 'module.%'")
            .and_then(|mut query| query.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect())
            .map_err(store::sql_error)
    })
}

fn next_event(state: &ProjectionState, module: &str, after: i64) -> Result<Option<(i64, DurableEvent)>> {
    use rusqlite::OptionalExtension;
    state.read(|sql| {
        sql.prepare_cached(
            "SELECT id, seq, stream, type, payload FROM module_events WHERE module = ?1 AND id > ?2 ORDER BY id LIMIT 1",
        )
        .and_then(|mut statement| {
            statement
                .query_row(params![module, after], |row| {
                    let event = DurableEvent {
                        commit_seq: row.get::<_, i64>(1)? as u64,
                        stream_id: row.get(2)?,
                        event_type: row.get(3)?,
                        payload: row.get(4)?,
                    };
                    Ok((row.get(0)?, event))
                })
                .optional()
        })
        .map_err(store::sql_error)
    })
}
